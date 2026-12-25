// The jobs module (move/AGENTS.md): an item is one job or service a chat had running (`<session>#<name>`). A chat held
// (handed over, or stopped as its need moved away) has its jobs stopped and kept here (`keep`: what it takes to run
// each again, kept in `move/jobs.log`, a line a change: kept.ts `KeptLog`), so that a job runs on one station at a time; moving it starts it there, in its
// chat's directory as it is there (`move.job.start`), once its chat is there; moving it back stops it there and starts
// it here. A chat whose move failed, or that goes on here, has its kept jobs started again here (`startKept`).
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mayHaveRun } from "../mesh/peer.ts";
import type { CarriedJob } from "../replica/carry.ts";
import { log } from "../ops/log.ts";
import { KeptLog } from "./kept.ts";
import type { Arrive, Item, ItemState, Module } from "./module.ts";

type Json = any;

/// A job's item: `<session>#<name>`; a schedule's `<session>#<name>#<its id>`, so two of one name are two items and one is
/// the same however often it moves (host_sessions `job_item_of` says the same).
export const jobItemId = (j: { session: string; name: string; schedule?: { id?: string } }) =>
  j.schedule?.id !== undefined ? `${j.session}#${j.name}#${j.schedule.id}` : `${j.session}#${j.name}`;

/// A job as it is started again here or there by a move: a schedule's stopped copy of its id taken up again (store
/// `insertSchedule` `restore`), as it was left by its moving away; never one of another chat or kind. `lease` binds an
/// outbound move-in on the target station (omitted on local restore).
const restoring = (j: CarriedJob, lease?: string): CarriedJob => {
  if (j.schedule === undefined) return j;
  const { lease: _drop, ...sched } = j.schedule;
  return { ...j, schedule: { ...sched, restore: true, ...(lease !== undefined ? { lease } : {}) } };
};

export type JobsDeps = {
  data: string;
  /// The jobs and services of sessions `keys` up now, with what it takes to run each again; one stopped; one started in
  /// its session (throws why not).
  up: (keys: string[] | null, ws?: string) => (CarriedJob & { id: string })[];
  stop: (id: string, why: string) => Promise<void>;
  start: (job: CarriedJob) => Promise<void> | void;
  /// The chat item a session is of (chats.ts: the first of those sharing its home chat).
  chatOf: (session: string) => string;
  /// The workspace a session belongs to (live or handed over), or null when unknown.
  wsOf?: (session: string) => string | null;
  ask: (station: string, request: Json) => Promise<Json>;
  here: () => string;
};

/// What the module keeps of a job, by its item id: stopped here as its chat was held (`kept`), or moved (to which
/// station).
type Kept = { kept: CarriedJob; ws?: string } | { moved: CarriedJob; to: string; op?: string; ws?: string };
/// The file of before (every job kept and moved, one object): taken in as the log is first written.
type Before = { kept?: CarriedJob[]; moved?: { job: CarriedJob; to: string }[] };

export class JobsModule implements Module {
  readonly id = "jobs";
  readonly needs = ["chats"] as const;
  readonly #d: JobsDeps;
  /// Each job's, by its item id: a change writes that job's line alone.
  readonly #k: KeptLog<Kept>;
  /// The jobs kept here of each session (item ids): what a chat's going on here starts again, found by its keys.
  readonly #keptOf = new Map<string, Set<string>>();
  readonly #moving = new Set<string>();
  readonly #restoring = new Map<string, Promise<void>>();

  constructor(d: JobsDeps) {
    this.#d = d;
    this.#k = new KeptLog<Kept>(join(d.data, "move", "jobs.log"), {
      path: join(d.data, "move", "jobs.json"),
      records: (raw) => {
        const b = raw as Before;
        return [...(b.kept ?? []).map((j): [string, Kept] => [jobItemId(j), { kept: j }]), ...(b.moved ?? []).map((m): [string, Kept] => [jobItemId(m.job), { moved: m.job, to: m.to }])];
      },
    });
    for (const k of this.#k.values()) if ("kept" in k) this.#index(k.kept, true);
  }

  /// Once what it was asked to keep is on disk (kept.ts `settled`).
  settled(): Promise<void> {
    return this.#k.settled();
  }

  #index(j: CarriedJob, kept: boolean): void {
    const set = this.#keptOf.get(j.session) ?? new Set<string>();
    if (kept) set.add(jobItemId(j));
    else set.delete(jobItemId(j));
    if (set.size > 0) this.#keptOf.set(j.session, set);
    else this.#keptOf.delete(j.session);
  }
  #kept(id: string): CarriedJob | undefined {
    const k = this.#k.get(id);
    return k !== undefined && "kept" in k ? k.kept : undefined;
  }
  #moved(id: string): { job: CarriedJob; to: string; op?: string; ws?: string } | undefined {
    const k = this.#k.get(id);
    return k !== undefined && "moved" in k ? { job: k.moved, to: k.to, op: k.op, ws: k.ws } : undefined;
  }
  /// Job `j` kept here, stopped (`kept`), moved there, or neither: its line written.
  async #put(j: CarriedJob, as: { kept: true } | { to: string; op?: string } | null): Promise<void> {
    const id = jobItemId(j);
    this.#index(j, as !== null && "kept" in as);
    if (as === null) await this.#k.delete(id);
    else {
      const existingWs = this.#k.get(id)?.ws;
      const resolvedWs = this.#d.wsOf?.(j.session);
      const ws = resolvedWs !== undefined && resolvedWs !== null ? resolvedWs : existingWs;
      const wsField = ws !== undefined ? { ws } : {};
      await this.#k.set(id, "kept" in as ? { kept: j, ...wsField } : { moved: j, to: as.to, ...(as.op !== undefined ? { op: as.op } : {}), ...wsField });
    }
  }

  /// The jobs of `keys` up now stopped and kept (a chat held): each to be moved, or started here again.
  async keep(keys: string[], why: string): Promise<CarriedJob[]> {
    const up = this.#d.up(keys);
    const kept: CarriedJob[] = [];
    // (persist kept snapshot first so a DB-stopped job whose group cleanup fails is never lost from plan/retry;
    // propagate stop failure without swallowing)
    for (const j of up) {
      const { id: _, ...job } = j;
      if (this.#kept(jobItemId(job)) === undefined) await this.#put(job, { kept: true });
      await this.#d.stop(j.id, why);
      kept.push(job);
    }
    return kept;
  }

  /// The kept jobs of `keys` started here again (their chat goes on here): each let go of once it runs here, one not
  /// started kept, stopped, and said (the first of them thrown, once all were tried).
  async startKept(keys: string[]): Promise<void> {
    const mine = keys.flatMap((k) => [...(this.#keptOf.get(k) ?? [])].flatMap((id) => this.#kept(id) ?? []));
    let first: unknown = null;
    for (const j of mine) {
      try {
        await this.#restore(j);
      } catch (e) {
        log.warn("move", "a kept job not started again here: kept", { job: j.name, error: (e as Error).message });
        first ??= e;
      }
    }
    if (first !== null) throw first;
  }

  /// A single kept job started here again (Handover failure/restart recovery): no-op if not kept, single-flight per id.
  async startKeptOne(job: CarriedJob): Promise<void> {
    const kept = this.#kept(jobItemId(job));
    if (kept === undefined) return;
    await this.#restore(kept);
  }

  /// Kept job `j` started here again, then let go of: one not started stays kept (stopped), its failure thrown.
  /// Single-flight per item id; if the job is actually still running here (never stopped), drops the stale `kept`
  /// entry without starting a duplicate instance.
  async #restore(j: CarriedJob): Promise<void> {
    const id = jobItemId(j);
    const existing = this.#restoring.get(id);
    if (existing !== undefined) return await existing;
    const p = (async () => {
      if (this.#d.up([j.session]).some((u) => jobItemId(u) === id)) {
        await this.#put(j, null);
        return;
      }
      await this.#d.start(restoring(j));
      await this.#put(j, null);
    })();
    this.#restoring.set(id, p);
    try {
      await p;
    } finally {
      if (this.#restoring.get(id) === p) this.#restoring.delete(id);
    }
  }

  #startHere(j: CarriedJob): void {
    // (a start answers as it went, the jobs' program's: its refusal logged, as one thrown here was)
    const failed = (e: unknown) => log.warn("move", "a job not started again here", { job: j.name, error: (e as Error).message });
    try {
      void Promise.resolve(this.#d.start(restoring(j))).catch(failed);
    } catch (e) {
      failed(e);
    }
  }

  async plan(ws: string): Promise<Item[]> {
    const items: Item[] = [];
    const of = (j: CarriedJob) => ({ module: "jobs", id: jobItemId(j), label: `${j.name} (${j.command})`, needs: [{ module: "chats", id: this.#d.chatOf(j.session) }] });
    const seen = new Set<string>();
    const add = (j: CarriedJob) => {
      if (seen.has(jobItemId(j))) return;
      seen.add(jobItemId(j));
      items.push(of(j));
    };
    for (const j of this.#d.up(null, ws)) add(j);
    for (const k of this.#k.values()) {
      const job = "kept" in k ? k.kept : k.moved;
      const jobWs = k.ws ?? this.#d.wsOf?.(job.session) ?? null;
      if (jobWs !== null) {
        if (ws !== "" && jobWs !== ws) continue;
      } else if (this.#d.wsOf !== undefined && ws !== "") {
        continue;
      }
      add(job);
    }
    return items;
  }

  async move(item: Item, to: string): Promise<void> {
    // (its session's jobs up, by its key: the item's id is `<session>#<name>`)
    const session = item.id.slice(0, item.id.indexOf("#"));
    const kept = this.#kept(item.id);
    const live = this.#d.up([session]).find((j) => jobItemId(j) === item.id);
    const job = kept ?? live;
    if (job === undefined) throw new Error(`job ${item.label} is not kept here`);
    this.#moving.add(item.id);
    try {
      // (one still up here — or a kept schedule whose group may still be draining — stops/confirms first so a job
      // never runs on two stations)
      const wasUp = live !== undefined;
      const stopId = live?.id ?? kept?.schedule?.id;
      if (stopId !== undefined) await this.#d.stop(stopId, "it moves to another station with its chat");
      const { id: _, ...carried } = job as Json;
      const lease = carried.schedule !== undefined
        ? (typeof carried.schedule.lease === "string" && carried.schedule.lease !== "" ? carried.schedule.lease : randomUUID())
        : undefined;
      try {
        await this.#d.ask(to, { method: "move.job.start", job: restoring(carried, lease) });
      } catch (e) {
        // (refused there, or never asked, by no attempt that may have run there: it goes on here as it was, never stopped
        // on both. Any attempt asked with no answer, a refusal after it too, it may run there: kept here stopped, a move
        // asked again finding it there as it is, never run on both)
        if (!mayHaveRun(e)) {
          if (wasUp) this.#startHere(carried);
        } else {
          const keptJob = lease !== undefined ? { ...carried, schedule: { ...carried.schedule, lease } } : carried;
          await this.#put(keptJob, { kept: true });
        }
        throw e;
      }
      const movedJob = carried.schedule !== undefined ? (() => { const { lease: _drop, ...sched } = carried.schedule; return { ...carried, schedule: sched }; })() : carried;
      await this.#put(movedJob, { to, ...(lease !== undefined ? { op: lease } : {}) });
    } finally {
      this.#moving.delete(item.id);
    }
  }

  /// Stopped there and started here; one whose chat is still there (`stoppedFor`) is kept here, stopped, and starts
  /// as its chat comes (`resume`): a job never runs here before its chat's room is here.
  async back(item: Item, from: string, opts?: Arrive): Promise<void> {
    const m = this.#moved(item.id);
    if (m === undefined) throw new Error(`job ${item.label} did not move from here`);
    // (a schedule by its id alone, taken back as it is there now: its runs, slot and pause since; one stopped there by
    // its chat's people stays stopped; a station from before says nothing of it: as it went)
    const id = m.job.schedule?.id;
    // (its stop's own key, kept before it is asked: asked again, its answer lost, that station answers the same)
    const op = m.op ?? randomUUID();
    if (m.op === undefined) await this.#k.set(item.id, { moved: m.job, to: m.to, op, ...(m.ws !== undefined ? { ws: m.ws } : {}) });
    const said = await this.#d.ask(from, { method: "move.job.stop", session: m.job.session, name: m.job.name, ...(id !== undefined ? { id, op } : {}) }) as Json;
    if (id !== undefined && said?.gone === true) {
      await this.#put(m.job, null);
      return;
    }
    const now: CarriedJob = id !== undefined && typeof said?.job?.schedule?.json === "string" ? { ...m.job, schedule: { ...said.job.schedule, id } } : m.job;
    if (opts?.stoppedFor !== undefined) {
      await this.#put(now, { kept: true });
      return;
    }
    if (id === undefined) {
      await this.#put(now, null);
      this.#startHere(now);
      return;
    }
    // (a schedule let go of only once it runs here again: one not taken up here is kept, stopped, as it is now)
    try {
      await this.#d.start(restoring(now));
    } catch (e) {
      await this.#put(now, { kept: true });
      throw e;
    }
    await this.#put(now, null);
  }

  /// What it waited for is here (its chat came back): a job kept for it started here, once.
  async resume(item: Item): Promise<void> {
    const j = this.#kept(item.id);
    if (j === undefined) return;
    await this.#restore(j);
  }

  state(item: Item): ItemState {
    if (this.#moving.has(item.id)) return { state: "moving" };
    if (this.#moved(item.id) !== undefined) return { state: "there" };
    if (this.#kept(item.id) !== undefined) return { state: "stopped" };
    return { state: "here" };
  }

}

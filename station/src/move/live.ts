// Migrations as a part of the station (move/AGENTS.md): made of what the composition root gives (parts.ts), the
// workspace's connects once they are made, `handover.*` and `move.*` answered, station_move given, its card chosen.
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Fibers, wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { AdminApi, ControlPlane, Events, Key, Parts, Paths, Peers, Previous, Store } from "../services.ts";
import { Agents } from "../sessions/agents.ts";
import { chatCards } from "../replica/retire-asks.ts";
import { gitHere, gitRun } from "../replica/retire.ts";
import { ANSWER_SOON_MS, MoveAsks, moveTools } from "../tools/move.ts";
import { moveResults } from "./result.ts";
import { Moves } from "./station.ts";
import { moveRoutes } from "./routes.ts";
import { managesStation } from "../mesh/credential.ts";
import { personChainsOf, seenDevicesOf } from "../cloud/state.ts";
import { type BoxCert, type VaultReset, certOk, vaultResetOk } from "../vault/crypto.ts";
import { applyResetEntriesForMove } from "../vault/reset.ts";
import { plainStore } from "../vault/plain.ts";
import { vaultStore } from "../vault/store.ts";
import type { LockState } from "../../../shared/lock.ts";
import type { DatabaseSync } from "node:sqlite";
import type { JobRow, Store as StoreT } from "../store/store.ts";
import type { CarriedJob } from "../replica/carry.ts";

export function vaultResetOwnersOf(db: DatabaseSync, ws: string): string[] {
  const resetSubs: string[] = [];
  try {
    let after = "";
    while (true) {
      const rows = db.prepare("SELECT DISTINCT sub FROM vault_resets WHERE ws = ? AND sub > ? ORDER BY sub LIMIT 500").all(ws, after) as { sub: string }[];
      if (rows.length === 0) break;
      for (const r of rows) {
        resetSubs.push(r.sub);
        after = r.sub;
      }
      if (rows.length < 500) break;
    }
  } catch (e) {
    if (!(e instanceof Error ? e.message : String(e)).toLowerCase().includes("no such table")) throw e;
  }
  return resetSubs;
}

/// The groups of schedules a move back's stop is still ending here, by its `op`: the same stop asked again meanwhile
/// waits for it.
const DRAINING = new Map<string, Promise<unknown>>();

/// A job of `session` named `name` stopped as a move back asks it (`move.job.stop`); a schedule by its `id` alone (two of
/// one name are two), stopped and what it was kept together in one write by its `op` (store `stopScheduleForMove`), its
/// command's group ended after (`stop`); asked again (its answer lost, a restart between too) that stop's snapshot said,
/// nothing stopped again; one not up here (stopped by its chat's people, or none) said `gone`. A write that fails stops
/// nothing and is thrown. A station from before names no id: every job of the name.
export async function stopNamedIn(store: StoreT, stop: (id: string) => Promise<unknown>, session: string, name: string, id?: string, op?: string): Promise<{ job?: CarriedJob; gone?: boolean; state?: string }> {
  if (id !== undefined) {
    const done = store.stopScheduleForMove(session, id, op ?? "", (j) => {
      const { id: _, ...job } = carriedOfIn(store, j);
      return job;
    });
    if (done.kind === "gone") return done.state !== undefined ? { gone: true, state: done.state } : { gone: true };
    const invokeDrain = (): Promise<unknown> => {
      let ending: Promise<unknown>;
      try {
        ending = Promise.resolve(stop(id));
      } catch (e) {
        ending = Promise.reject(e);
      }
      if (op !== undefined && op !== "") {
        DRAINING.set(op, ending);
        void ending.catch(() => {}).finally(() => {
          if (DRAINING.get(op) === ending) DRAINING.delete(op);
        });
      }
      return ending;
    };
    if (done.kind === "replayed") {
      const inflight = op !== undefined && op !== "" ? DRAINING.get(op) : undefined;
      if (inflight !== undefined) {
        await inflight;
      } else {
        const cur = store.getJob(id);
        if (
          cur !== null &&
          cur.kind === "schedule" &&
          cur.state === "stopped" &&
          (op === undefined || op === "" || cur.moveLease === null || cur.moveLease === undefined || cur.moveLease === "" || cur.moveLease === op)
        ) {
          await invokeDrain();
        }
      }
      return { job: done.job as CarriedJob };
    }
    // (its command's group, if one runs, ended now, its stop kept already)
    await invokeDrain();
    return { job: done.job as CarriedJob };
  }
  for (const j of [...store.jobsUpOf([session]), ...store.pausedSchedulesOf([session])].filter((x) => x.name === name)) await stop(j.id);
  return {};
}

/// A job up here as a move carries it: a schedule with all it is (its paused, slot, runs, by its id).
function carriedOfIn(store: StoreT, j: JobRow): CarriedJob & { id: string } {
  const carried = { id: j.id, session: j.sessionKey, name: j.name, command: j.command, cwd: j.cwd, port: j.port, watch: j.watch };
  const kept = j.kind === "schedule" ? store.scheduleOf(j.id) : null;
  return kept === null
    ? carried
    : { ...carried, schedule: { json: kept.scheduleJson, prompt: kept.prompt, paused: kept.paused, lastSlot: kept.lastSlot, summary: kept.summary, id: j.id, runCount: kept.runCount, runs: store.scheduleRunsCarried(j.id) } };
}

type Json = any;

export const MovesLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const store = yield* Store;
    const bus = yield* Peers;
    const cloud = (yield* ControlPlane).state;
    const events = yield* Events;
    const parts = yield* Parts;
    const key = yield* Key;
    const agents = yield* Agents;
    const admin = yield* AdminApi;
    // (the station process handing over to this one: its move turns and hand-overs its own until it is gone)
    const previous = yield* Previous;
    const fibers = yield* Effect.acquireRelease(Effect.sync(() => new Fibers("move")), (f) => Effect.promise(() => f.close()));
    const roster = (ws: string) => {
      const m = cloud.membership(ws);
      if (m === null || !cloud.peersCurrent) return null;
      return m.peers.flatMap((p: Json) => (typeof p?.id === "string" ? [{ id: p.id as string, name: typeof p.name === "string" ? p.name : "", tasks: p.mode === "tasks" }] : []));
    };
    const hub = agents.hub;
    const wc = () => agents.workspaceConnects;
    // (a burst of changes, a file's progress among them, told once: what the app's page reads again, GET /move)
    let telling: (() => void) | null = null;
    const changed = () => {
      if (telling !== null) return;
      telling = fibers.after(500, () => { // timer: a debounce of a burst (each file's progress)
        telling = null;
        events.tell("move", { changed: true }, "move", {});
        // The same burst carries the chat's bytes or files. Keep those on this timer while it moves.
        if (moves.handover.moving().length > 0) events.overviewChanged("move");
        else events.overviewSoon("move");
      });
    };
    const moves = new Moves({
      data, store, fibers, roster, previous: previous.exited, previousPid: previous.pid,
      here: () => key.id,
      home: () => cloud.home(),
      ask: (station, request) => bus.ask(station, request),
      hub: {
        holdChat: (k, why, notice) => hub.holdChat(k, why, notice),
        releaseChat: (k) => hub.releaseChat(k),
        wakeChat: (k) => hub.wakeChat(k),
        busy: (k) => hub.busy(k),
        turnEnded: (k, signal) => hub.turnEnded(k, signal),
        drained: (c, ch, ts) => hub.drained(c, ch, ts),
        wsOf: (k) => hub.wsOf(k),
        cloudHere: (k) => hub.cloudHere(k),
        systemCards: hub.systemCards,
      },
      connects: {
        route: (id, ch, ts, to) => wc()!.route(id, ch, ts, to),
        describedFor: (id) => wc()?.describedFor(id) ?? null,
        learnOf: (known, station, d) => wc()?.learnOf(known, station, d),
        learnHubOf: (known, workspace, described, connectId) => wc()!.learnHubOf(known, workspace, described, connectId),
        kindOf: (id) => wc()?.kindOf(id) ?? null,
        own: () => wc()?.ownIds() ?? [],
        ownIn: (ws) => wc()?.ownKinds(ws) ?? [],
        runsOn: (id) => wc()?.runsOn(id) ?? null,
        movedAway: (ws) => wc()?.movedAway(ws) ?? [],
        move: (id, to, awaiting) => wc()!.move(id, to, null, undefined, undefined, awaiting ?? []),
        arrived: async (keys) => wc()?.arrived(keys),
      },
      jobs: {
        // (of sessions `keys`, a chat's: by their index; of a workspace, a plan's: every job up, once a plan)
        up: (keys, ws) => [...(keys !== null ? store.jobsUpOf(keys) : store.jobsUp()), ...store.pausedSchedulesOf(keys)]
          .filter((j) => !j.sessionKey.startsWith("remote:") && (keys !== null || ws === undefined || hub.ofWorkspace(j.sessionKey, ws)))
          .map((j) => carriedOfIn(store, j)),
        stop: async (id) => void (await agents.jobs.stop(id)),
        // (the jobs run in the reader, #6387: a start answers once it went, or with why not)
        start: async (j) => {
          const cwd = j.cwd ?? store.getSession(j.session)?.workspace ?? data;
          if (j.schedule !== undefined) agents.jobs.adoptSchedule(j.session, j.name, j.command, cwd, j.schedule);
          else await agents.jobs.start(j.session, j.name, j.command, cwd, j.port ?? null, j.watch === true);
        },
        // (a schedule by its id alone, said as it was before it stopped, so the station it goes back to takes it up as it
        // is now; one already stopped here, by its chat's people, said `stopped`; a station from before names none)
        stopNamed: (session, name, id, op) =>
          stopNamedIn(store, (jid) => (id !== undefined ? agents.jobs.drainScheduled(jid) : agents.jobs.stop(jid)), session, name, id, op),
      },
      profiles: () => (Array.isArray(agents.config.raw()?.profiles) ? agents.config.raw().profiles : []),
      consoleOnly: () => agents.sharing.isConsoleOnly(),
      // (not read yet: as its profile says)
      machineSignedIn: (runtime) => agents.accounts.machineLogins().find((l) => l.runtime === runtime)?.loggedIn ?? true,
      moveProfile: (id, to) => agents.sharing.moveProfile(id, to),
      shareMoves: {
        move: (id, to, made) => agents.sharing.moveProfile(id, to, undefined, made), unshare: (share, stations) => agents.sharing.unshareMoved(share, stations),
        lend: (id, to) => agents.sharing.lendTo(id, to), unlend: (share, to, made, widened) => agents.sharing.unlend(share, to, made, widened),
      },
      sessionsIn: (ws, after, limit) => store.sessionPageOfWs(cloud.home() === ws ? null : ws, cloud.home(), after, limit),
      reposDir: hub.reposDir(),
      clonesElsewhere: async () => (await hub.repoIndex.repos()).map((c) => c.path),
      git: gitRun,
      hasGit: gitHere,
      changed: () => changed(),
      overviewChanged: () => events.overviewChanged("move"),
      config: agents.config,
      keptSends: (threads) => {
        if (!agents.taken() || !hub.keptSendsRead()) throw new Error("station starting: kept sends not read yet");
        return admin.keptSends(threads);
      },
      keepSends: (sends, ws) => admin.keepSends(sends, ws),
      vault: {
        owners: (ws) => {
          const resetSubs = vaultResetOwnersOf(store.db, ws);
          return [...new Set([
            ...(store.db.prepare("SELECT DISTINCT owner FROM vault_plain WHERE ws = ? LIMIT 500").all(ws) as { owner: string }[]).map((r) => r.owner),
            ...vaultStore(store.db, previous.pid === null).vaults(ws).map((x) => x.owner),
            ...resetSubs,
          ])];
        },
        // (each session's owners, of the grants it holds: one read for a page of chats)
        grantOwners: (keys) => {
          const out = new Map<string, string[]>();
          for (const r of store.db.prepare("SELECT session, body FROM vault_grants WHERE session IN (SELECT value FROM json_each(?)) ORDER BY session, rowid LIMIT ?").all(JSON.stringify(keys), keys.length * 50) as { session: string; body: string }[]) {
            let o: unknown;
            try {
              o = JSON.parse(r.body)?.request?.owner;
            } catch {}
            if (typeof o !== "string") continue;
            const list = out.get(r.session) ?? [];
            if (!list.includes(o)) list.push(o);
            out.set(r.session, list);
          }
          for (const r of store.db.prepare("SELECT session, vault_owners FROM handed_over WHERE session IN (SELECT value FROM json_each(?)) AND vault_owners IS NOT NULL").all(JSON.stringify(keys)) as { session: string; vault_owners: string }[]) {
            let parsed: unknown;
            try { parsed = JSON.parse(r.vault_owners); } catch {}
            if (!Array.isArray(parsed)) continue;
            const list = out.get(r.session) ?? [];
            for (const o of parsed) {
              if (typeof o === "string" && o !== "" && !list.includes(o)) list.push(o);
            }
            if (list.length > 0) out.set(r.session, list);
          }
          return out;
        },
        plain: plainStore(store.db, () => seenDevicesOf(cloud).accounts()),
        vaults: (() => {
          const vs = vaultStore(store.db, previous.pid === null);
          const held = {
            version: () => vs.version(),
            vaults: (w: string) => vs.vaults(w),
            boxes: (w: string) => vs.boxes(w),
            resets: (w: string) => vs.resets(w),
            certOk: (l: LockState, c: BoxCert) => certOk(l, c) === null,
            resetOk: (l: LockState, r: VaultReset) => vaultResetOk(l, r) === null,
          };
          return {
            vaults: (w: string) => vs.vaults(w),
            vault: (w: string, id: string) => vs.vault(w, id),
            items: (w: string, v: string) => vs.items(w, v),
            item: (w: string, v: string, id: string) => vs.item(w, v, id),
            putVault: (v: Json) => vs.putVault(v),
            putItem: (i: Json) => vs.putItem(i),
            forgetItem: (w: string, v: string, id: string) => vs.forgetItem(w, v, id),
            forgetVault: (w: string, id: string) => vs.forgetVault(w, id),
            resets: (w: string, sub?: string) => vs.resets(w, sub),
            ownerSub: (w: string, owner: string) => {
              if (!owner.includes("@")) return owner;
              const lower = owner.toLowerCase();
              for (const [sub, email] of seenDevicesOf(cloud).members(w)) {
                if (email.toLowerCase() === lower && sub !== "") return sub;
              }
              return null;
            },
            ownerEmail: (w: string, ownerSub: string) => {
              const seen = seenDevicesOf(cloud).members(w).get(ownerSub);
              if (typeof seen === "string" && seen.includes("@")) return seen.toLowerCase();
              const at = w === cloud.home() ? null : w;
              const lockedEmail = cloud.locked(at)?.state?.members.get(ownerSub)?.email;
              if (typeof lockedEmail === "string" && lockedEmail.includes("@")) return lockedEmail.toLowerCase();
              try {
                const rows = store.db.prepare("SELECT body FROM vault_requests WHERE ws = ?").all(w) as { body: string }[];
                for (const r of rows) {
                  try {
                    const jb = JSON.parse(r.body) as Record<string, unknown>;
                    const rSub = typeof jb.sub === "string" ? jb.sub : "";
                    const rOwner = typeof jb.owner === "string" ? jb.owner.trim().toLowerCase() : "";
                    if (rSub === ownerSub && rOwner.includes("@")) return rOwner;
                  } catch { /* ignore malformed row */ }
                }
              } catch { /* ignore missing table */ }
              return null;
            },
            chainsFor: (roots: string[]) => {
              const pc = personChainsOf(cloud);
              const out: Record<string, unknown[]> = {};
              for (const r of roots) {
                const kept = pc.kept(r);
                if (kept !== null && kept.length > 0) out[r] = kept;
              }
              return out;
            },
            applyResets: (w: string, ownerSub: string, ownerEmail: string, resets: Json[], resetChains: Record<string, unknown[]>) => {
              const chainMap = new Map<string, unknown[]>();
              for (const [k, v] of Object.entries(resetChains)) {
                if (Array.isArray(v) && v.length > 0) chainMap.set(k, v);
              }
              return applyResetEntriesForMove(
                {
                  db: store.db,
                  vaults: vs,
                  cloud,
                  now: () => wall.now(),
                  tellReset: (rec, hash) => events.tell("vault-reset", { ...rec, hash }, `vault-reset\0${rec.ws}\0${rec.sub}\0${rec.gen}`, { workspace: rec.ws, subs: [rec.sub] }),
                  tellGrantsChanged: (ws) => events.tell("vault-grants-changed", {}, `vault-grants-changed\0${ws}`, { workspace: ws }),
                },
                w,
                ownerSub,
                ownerEmail,
                resets as VaultReset[],
                chainMap,
                held,
              );
            },
          };
        })(),
      },
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => moves.close()));
    const inWorkspace = (peer: string) => cloud.fullMemberships().some((m) => m.peers.some((p: Json) => p?.id === peer));
    const answers = moves.answers(inWorkspace);
    bus.on("handover.", answers);
    // (a station heard from again: what is owed to it of a hand-over is told now)
    bus.heard((peer) => {
      moves.handover.reached(peer);
      moves.heard(peer);
    });
    bus.on("move.", answers);
    // (a login home again, by any route: the share a trip made for it undone)
    agents.sharing.onHosted = (share, from) => void moves.shareCameHome(share, from).catch(() => {});
    // (the logins changed: what is stopped here for one looked at again, one that came by no move among them)
    const offLogins = agents.config.listen(() => moves.loginsChanged());
    yield* Effect.addFinalizer(() => Effect.sync(offLogins));
    // (a stopped chat switched onto another available login: release its stop immediately)
    hub.onSessionConfigured = (k) => moves.sessionConfigured(k);
    yield* Effect.addFinalizer(() => Effect.sync(() => { hub.onSessionConfigured = undefined; }));
    const asks = new MoveAsks({
      data, scheduler: moves.scheduler,
      here: () => key.id,
      wsOf: (session) => hub.wsOf(session),
      roster,
      cards: chatCards(hub as Json),
      notify: moveResults(bus, store, hub, (peer, ws) => roster(ws)?.some((p) => p.id === peer && !p.tasks && cloud.rigOf(peer, ws) === null) ?? false),
      ask: (station, request) => bus.ask(station, request),
      setWait: (w) => void (moves.wait = w),
      refusal: (ws, station) => moves.refusal(ws, station),
      room: (ws, station, ids) => moves.room(ws, station, ids),
      told: moves.told,
      soon: (what) => new Promise((resolve, reject) => {
        const off = wall.after(ANSWER_SOON_MS, () => resolve(null)); // timer: a deadline (a chat's station_move answers it is under way)
        what.then((value) => (off(), resolve({ value })), (e) => (off(), reject(e)));
      }),
    });
    bus.on("move.tool", async (peer, request, workspace) => {
      if (!inWorkspace(peer) || typeof workspace !== "string") throw new Error("not a station of this workspace");
      return asks.answer(peer, workspace, request);
    });
    parts.routes(moveRoutes({
      scheduler: moves.scheduler,
      order: () => moves.modules.map((m) => m.id),
      home: () => cloud.home(),
      name: (ws, id) => roster(ws)?.find((x) => x.id === id)?.name || null,
      station: (ws, v) => {
        const r = roster(ws)?.find((x) => x.id === v || x.name.toLowerCase() === v.toLowerCase() || (v.length >= 8 && x.id.startsWith(v)));
        return r === undefined ? null : { id: r.id, tasks: r.tasks || cloud.rigOf(r.id, ws) !== null };
      },
      here: () => key.id,
      rig: () => cloud.state?.rig !== undefined,
      refusal: (ws, station, lang) => moves.refusal(ws, station, lang),
      chatOf: (k) => moves.handover.chatOf(k),
    }));
    // (whether the app offers moving here: the switch; GET /move answers either way)
    // (whether it takes moves; the chats going from here now, each a device's chat page says so over its composer, shut)
    parts.overview(
      "move",
      (viewer) => {
        const ws = viewer.workspace ?? cloud.home();
        const chats = ws === null ? [] : moves.movingChats(ws);
        const failed = ws !== null && managesStation(viewer) ? moves.failedChats(ws) : [];
        return { offered: moves.on(), chats, ...(failed.length > 0 ? { failed } : {}) };
      },
      (viewer) => `${viewer.workspace ?? ""}:${managesStation(viewer) ? 1 : 0}`,
    );
    parts.cardChoice("move", { may: (viewer, card, at) => asks.may(viewer, card, at), chosen: (viewer, card, option, at, optionId) => asks.chosen(viewer, card, option, at, optionId) });
    // (station_move is an agent's only where moving is on here)
    parts.tools(moveTools(asks), () => moves.on());
    bus.whenAttached(() => void moves.start().catch((e) => log.warn("move", "the migrations did not go on", { error: (e as Error).message })));
  }),
);

// What waits here for a rig (a grant approved, `rig_outbox`'s revokes, settings, devices and adds) brought to it again
// when bringing it failed (FB-100). The rig tells as it comes on the mesh (`rig.hello`), but one that stayed on while a
// grant's one try failed (a stale connection, a relay's blip, its process handing over) says nothing more, and the grant
// waited for hours. So a failure is tried again with a backoff, for as long as something waits and at most
// `CARRY_FOR_MS`; and a sign that the rig is there (it told, it answered station_list, a chat asked again) brings at
// once. Nothing waiting, no timer runs.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { NOT_GIVEN } from "../cloud/state.ts";
import { NoLink, Refused as PeerRefused } from "../mesh/bus.ts";
import { RIG_BRING_MS, RIG_NOT_BROUGHT, type RigWait } from "../mesh/rig-gate.ts";
import { type Fibers, wall, within } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { Json } from "../store/store.ts";
import type { RigRequests } from "./requests.ts";

/// The waits between tries after a failure: then a minute apart.
export const CARRY_RETRY_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
/// How long failures are tried again before what waits is left to the rig's next word (`rig.hello`), station_list or
/// the chat asking again: as long as a rig tries to tell a station it changed (rig/module.ts `AGAIN_FOR_MS`).
export const CARRY_FOR_MS = 3_600_000;

export type CarryDeps = {
  /// Everything waiting for the rig brought, in order: whether nothing waits any more.
  bring(ws: string, rig: string): Promise<boolean>;
  /// Whether anything waits for the rig.
  waiting(ws: string, rig: string): boolean;
  after(ms: number, f: () => void): () => void;
  now(): number;
};

/// Failures being tried again since `since`; `over`: tried long enough, left to the rig's next word.
type Retry = { step: number; since: number; cancel: (() => void) | null; over: boolean };

export class RigCarry {
  readonly #d: CarryDeps;
  readonly #going = new Map<string, Promise<void>>();
  /// Asked again while it was being brought: brought once more after.
  readonly #again = new Set<string>();
  readonly #retries = new Map<string, Retry>();
  #closed = false;

  constructor(d: CarryDeps) {
    this.#d = d;
  }

  /// The rig is there (it told, or answered): what waits for it is brought now, and failing, tried again for another
  /// `CARRY_FOR_MS`.
  now(ws: string, rig: string): Promise<void> {
    const k = `${ws}\0${rig}`;
    if (this.#retries.get(k)?.over === true) this.#retries.delete(k);
    return this.#bring(ws, rig);
  }

  /// Something waiting for the rig got there by another way (a chat asked again): no retry is left armed for nothing.
  settled(ws: string, rig: string): void {
    if (!this.#d.waiting(ws, rig)) this.#clear(`${ws}\0${rig}`);
  }

  #bring(ws: string, rig: string): Promise<void> {
    const k = `${ws}\0${rig}`;
    const going = this.#going.get(k);
    if (going !== undefined) {
      this.#again.add(k);
      return going;
    }
    if (this.#closed) return Promise.resolve();
    if (!this.#d.waiting(ws, rig)) {
      this.#clear(k);
      return Promise.resolve();
    }
    const run = (async () => {
      do {
        this.#again.delete(k);
        let through = false;
        try {
          through = await this.#d.bring(ws, rig);
        } catch (error) {
          log.warn("rigs", "what waits for a rig was not brought", { rig: rig.slice(0, 12), error: (error as Error).message });
        }
        if (this.#closed) return;
        if (through || !this.#d.waiting(ws, rig)) this.#clear(k);
        else this.later(ws, rig);
      } while (this.#again.has(k));
    })().finally(() => {
      this.#going.delete(k);
      this.#again.delete(k);
    });
    this.#going.set(k, run);
    return run;
  }

  /// Bringing something to the rig failed: it is brought again after the next wait, unless one is armed already or
  /// failures were tried again long enough.
  later(ws: string, rig: string): void {
    if (this.#closed) return;
    const k = `${ws}\0${rig}`;
    let r = this.#retries.get(k);
    if (r?.cancel != null || r?.over === true) return;
    if (r === undefined) {
      r = { step: 0, since: this.#d.now(), cancel: null, over: false };
      this.#retries.set(k, r);
    }
    if (this.#d.now() - r.since >= CARRY_FOR_MS) {
      r.over = true;
      log.info("rigs", "a rig not reached for an hour: what waits for it is brought as it is next heard", { rig: rig.slice(0, 12) });
      return;
    }
    const wait = CARRY_RETRY_MS[Math.min(r.step, CARRY_RETRY_MS.length - 1)]!;
    r.step++;
    const armed = r;
    // timer: a retry after a failure, with a backoff, only while something waits for the rig
    armed.cancel = this.#d.after(wait, () => {
      armed.cancel = null;
      void this.#bring(ws, rig);
    });
  }

  /// The rig is no longer the workspace's: nothing is brought to it again by itself.
  forget(ws: string, rig: string): void {
    this.#clear(`${ws}\0${rig}`);
  }

  /// How many rigs have a retry armed.
  armed(): number {
    let n = 0;
    for (const r of this.#retries.values()) if (r.cancel !== null) n++;
    return n;
  }

  close(): void {
    this.#closed = true;
    for (const k of [...this.#retries.keys()]) this.#clear(k);
  }

  #clear(k: string): void {
    this.#retries.get(k)?.cancel?.();
    this.#retries.delete(k);
  }
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS rig_outbox (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  ws TEXT NOT NULL,
  rig TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rig_outbox_by_rig ON rig_outbox (ws, rig, n);`;

/// Peer refusals that mean the rig is still starting or waiting for its workspace roster / moved-lock state rather
/// than rejecting what its person signed: kept in `rig_outbox` / `rig_requests` and retried instead of dropped.
export function isTransientRigRefusal(message: string): boolean {
  return message === NOT_GIVEN
    || message === "workspace peer roster is not current; waiting for the control plane"
    || message === "waiting for workspace lock"
    || message === "waiting for owner's personal lock"
    || message === "station is starting"
    || message === "station busy"
    || message === "station stopping"
    || message === "devices unavailable"
    || message === "this rig is stopping: ask again once it is back"
    || message === "the rig is starting";
}

/// What a rig's person signed for it, kept until the rig took or refused it: brought in order, each gone once there.
export class RigOutbox {
  readonly #db: DatabaseSync;
  readonly #ask: (rig: string, request: Json) => Promise<Json>;
  readonly #failed: (ws: string, rig: string) => void;
  readonly #onRefused?: (ws: string, rig: string, kind: string, body: Json, error: string) => void;
  readonly #flushing = new Map<string, Promise<boolean>>();
  readonly #end: StatementSync;
  /// In-memory index of peers that currently have at least one queued `rig_outbox` row (peer -> workspaces),
  /// so inbound peer traffic and `station_list` wakeups skip SQLite when nothing waits for that peer.
  readonly #peers = new Map<string, Set<string>>();
  /// Timestamp (`ms`) of the first retryable failure per `revoke.carry` row so transient retries expire by
  /// elapsed wall/clock time (`#carryTtlMs`, default `CARRY_FOR_MS = 1h`) rather than raw flush count.
  readonly #carryFirstFailedAt = new Map<number, number>();
  readonly #now: () => number;
  readonly #carryTtlMs: number;

  /// `failed`: a flush that did not get through (brought again later).
  constructor(
    db: DatabaseSync,
    ask: (rig: string, request: Json) => Promise<Json>,
    failed: (ws: string, rig: string) => void,
    onRefused?: (ws: string, rig: string, kind: string, body: Json, error: string) => void,
    now: () => number = () => wall.now(),
    carryTtlMs = CARRY_FOR_MS,
  ) {
    this.#db = db;
    this.#ask = ask;
    this.#failed = failed;
    this.#onRefused = onRefused;
    this.#now = now;
    this.#carryTtlMs = Math.max(1, carryTtlMs);
    db.exec(SCHEMA);
    this.#end = db.prepare("SELECT 1 FROM rig_outbox WHERE ws = ? AND rig = ? AND kind IN ('revoke', 'release') LIMIT 1");
    for (const row of db.prepare("SELECT DISTINCT ws, rig FROM rig_outbox").all() as { ws: string; rig: string }[]) {
      this.#markPeer(row.ws, row.rig);
    }
  }

  #markPeer(ws: string, rig: string): void {
    let set = this.#peers.get(rig);
    if (set === undefined) {
      set = new Set<string>();
      this.#peers.set(rig, set);
    }
    set.add(ws);
  }

  #clearPeer(ws: string, rig: string): void {
    const set = this.#peers.get(rig);
    if (set === undefined) return;
    set.delete(ws);
    if (set.size === 0) this.#peers.delete(rig);
  }

  queue(ws: string, rig: string, kind: "revoke" | "revoke.carry" | "release" | "delegate.release" | "settings" | "added" | "device", body: Json): void {
    // The settings are whole each time: only the latest are brought.
    if (kind === "settings") this.#db.prepare("DELETE FROM rig_outbox WHERE ws = ? AND rig = ? AND kind = 'settings'").run(ws, rig);
    const serialized = JSON.stringify(body);
    if (kind === "revoke" || kind === "revoke.carry") {
      const reqId = typeof body?.signed?.body?.request === "string" ? body.signed.body.request : "";
      if (reqId !== "") {
        const existing = this.#db
          .prepare("SELECT n, body FROM rig_outbox WHERE ws = ? AND rig = ? AND kind = ? AND json_extract(body, '$.signed.body.request') = ? LIMIT 1")
          .get(ws, rig, kind, reqId) as { n: number; body: string } | undefined;
        if (existing !== undefined) {
          if (Array.isArray(body?.chain) && body.chain.length > 0 && existing.body !== serialized) {
            this.#db.prepare("UPDATE rig_outbox SET body = ? WHERE n = ?").run(serialized, existing.n);
            this.#carryFirstFailedAt.delete(existing.n);
          }
          this.#markPeer(ws, rig);
          return;
        }
      }
    }
    this.#db.prepare("INSERT INTO rig_outbox (ws, rig, kind, body) VALUES (?, ?, ?, ?)").run(ws, rig, kind, serialized);
    this.#markPeer(ws, rig);
  }

  queuedPairs(): { ws: string; rig: string }[] {
    const out: { ws: string; rig: string }[] = [];
    for (const [rig, workspaces] of this.#peers) {
      for (const ws of workspaces) out.push({ ws, rig });
    }
    return out;
  }

  workspacesFor(peer: string): string[] {
    const set = this.#peers.get(peer);
    return set === undefined ? [] : [...set];
  }

  has(ws: string, rig: string): boolean {
    return this.#db.prepare("SELECT 1 FROM rig_outbox WHERE ws = ? AND rig = ? LIMIT 1").get(ws, rig) !== undefined;
  }

  /// Whether an end of a grant (a revoke, a release) waits for the rig.
  hasEnd(ws: string, rig: string): boolean {
    return this.#end.get(ws, rig) !== undefined;
  }

  hasAdded(ws: string, rig: string): boolean {
    return this.#db.prepare("SELECT 1 FROM rig_outbox WHERE ws = ? AND rig = ? AND kind = 'added' LIMIT 1").get(ws, rig) !== undefined;
  }

  /// Whether a flush for the rig is under way.
  flushing(ws: string, rig: string): boolean {
    return this.#flushing.has(`${ws}\0${rig}`);
  }

  /// Whether everything waiting for the rig got there.
  flush(ws: string, rig: string): Promise<boolean> {
    const k = `${ws}\0${rig}`;
    let going = this.#flushing.get(k);
    if (going === undefined) {
      going = (async () => {
        const skipped = new Set<number>();
        let hadTransient = false;
        for (;;) {
          // Deliver `added` ahead of other queued messages so a rig in `rig-pinning` or `waiting` (which only accepts
          // `rig.added`/`rig.proof`) is never deadlocked behind an earlier `settings`/`revoke`/`device`/`release` row,
          // and order best-effort `revoke.carry` after `delegate.release` / primary rows so transient carry refusals
          // never head-of-line block other RPCs to the same peer.
          const rows = this.#db
            .prepare("SELECT n, kind, body FROM rig_outbox WHERE ws = ? AND rig = ? ORDER BY (kind != 'added'), (kind = 'revoke.carry'), n")
            .all(ws, rig) as { n: number; kind: string; body: string }[];
          const row = rows.find((r) => !skipped.has(r.n));
          if (row === undefined) {
            if (rows.length === 0) this.#clearPeer(ws, rig);
            return !hadTransient && rows.length === 0;
          }
          const parsed = JSON.parse(row.body) as Json;
          let accepted = false;
          try {
            await this.#ask(rig, { method: `rig.${row.kind}`, workspace: ws, ...parsed });
            accepted = true;
          } catch (error) {
            const isRefused = error instanceof PeerRefused;
            const msg = (error as Error).message;
            // Best-effort `revoke.carry` rows retry transiently (including roster lag `no such rig in this workspace`)
            // for up to `#carryTtlMs` (`CARRY_FOR_MS`) from their first retryable failure without blocking sibling rows.
            if (row.kind === "revoke.carry" && (!isRefused || isTransientRigRefusal(msg) || msg === "no such rig in this workspace")) {
              const now = this.#now();
              const firstAt = this.#carryFirstFailedAt.get(row.n) ?? now;
              if (now - firstAt >= this.#carryTtlMs) {
                this.#carryFirstFailedAt.delete(row.n);
                log.warn("rigs", "dropping revoke.carry after transient retry window elapsed", { rig: rig.slice(0, 12), elapsedMs: now - firstAt, error: msg });
                this.#db.prepare("DELETE FROM rig_outbox WHERE n = ? AND body = ?").run(row.n, row.body);
                continue;
              }
              this.#carryFirstFailedAt.set(row.n, firstAt);
              skipped.add(row.n);
              hadTransient = true;
              continue;
            }
            // Refused: it heard, and will not take it however often it is brought — except transient startup/waiting states.
            if (!isRefused || isTransientRigRefusal(msg)) return false;
            log.warn("rigs", "a rig refused what its person signed", { rig: rig.slice(0, 12), kind: row.kind, error: msg });
            this.#onRefused?.(ws, rig, row.kind, parsed, msg);
          }
          this.#carryFirstFailedAt.delete(row.n);
          if (accepted) {
            this.#db.prepare("DELETE FROM rig_outbox WHERE n = ?").run(row.n);
          } else {
            const res = this.#db.prepare("DELETE FROM rig_outbox WHERE n = ? AND body = ?").run(row.n, row.body);
            if (res.changes === 0) continue;
          }
        }
      })().finally(() => this.#flushing.delete(k));
      this.#flushing.set(k, going);
      void going.then((through) => {
        if (!through) this.#failed(ws, rig);
      });
    }
    return going;
  }
}

/// Everything waiting for a rig carried to it: what its person signed first, then the grants it has not taken (each
/// stopping at the first not reached), on `time`'s clock. `requests` is read as it is used (it is made after).
export function carrying(outbox: RigOutbox, requests: () => RigRequests, time: Fibers): RigCarry {
  const waiting = (ws: string, rig: string) => outbox.has(ws, rig) || requests().undelivered(ws, rig).length > 0;
  return new RigCarry({
    bring: async (ws, rig) => {
      // (one begun before this was asked for fails for what was so then: tried once more)
      const before = outbox.flushing(ws, rig);
      if (!(await outbox.flush(ws, rig)) && !(before && (await outbox.flush(ws, rig)))) return false;
      for (const r of requests().undelivered(ws, rig)) if (!(await requests().deliver(r))) return false;
      return !waiting(ws, rig);
    },
    waiting,
    after: (ms, f) => time.after(ms, f),
    now: () => time.now(),
  });
}

/// `Cloud.rigFirst`: a grant's end queued for a rig is brought before anything that needs a grant goes there. A queue
/// read and what was asked after it are in one step, so nothing asked after an end was queued goes first.
export function rigFirst(outbox: RigOutbox, carry: RigCarry, time: Fibers): (ws: string, rig: string, wait: RigWait) => Promise<void> | null {
  return (ws, rig, wait) => {
    if (!outbox.hasEnd(ws, rig)) return null;
    const left = (wait.until ??= time.now() + RIG_BRING_MS) - time.now();
    return (async () => {
      if (left <= 0) throw new NoLink(RIG_NOT_BROUGHT);
      // timer: a deadline (what waits for the rig was not brought in time)
      await within(time.clock, left, carry.now(ws, rig), () => new NoLink(RIG_NOT_BROUGHT));
      if (outbox.hasEnd(ws, rig)) throw new NoLink(RIG_NOT_BROUGHT);
    })();
  };
}

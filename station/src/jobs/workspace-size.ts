// A working chat's workspace on each station has a soft size limit. Measurements are shared and queued so many active
// chats do not walk the disk at once; links are not followed and hard links count once (sessions/footprint.ts).
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "effect";
import { Fibers } from "../ops/fibers.ts";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import { measuredUpTo } from "../sessions/footprint.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "../store/store.ts";

export const GIB = 1024 ** 3;
export const DEFAULT_LIMIT = 10 * GIB;
export const CHECK_MS = 5 * 60_000;
export const REMIND_MS = 60 * 60_000;

/// Recheck the chat when its workspace reading comes back: its turn or jobs may have ended meanwhile.
export function workspaceWorking(store: Pick<Store, "getSession" | "runningJobsAtLeast" | "lastTurn">,
  processState: (key: string) => string, key: string): boolean {
  const row = store.getSession(key);
  if (row === null) return false;
  return row.archivedAt === null && (row.running || processState(key) === "running"
    || store.runningJobsAtLeast(key, 1) || store.lastTurn(key)?.declared === "waiting");
}

/// The most of the sessions shown (the latest active first) a round looks at: what auto-archiving keeps shown, with room.
export const MEASURED_MOST = 1000;
const atWork = (jobs: string) => `SELECT s.key, s.workspace FROM (SELECT rowid AS rid, key, workspace, running, last_active_at
  FROM sessions INDEXED BY sessions_live WHERE archived_at IS NULL ORDER BY last_active_at DESC, rowid DESC LIMIT ?2) s
  WHERE s.running = 1 OR s.key IN (SELECT value FROM json_each(?1)) OR ${jobs}
    OR (SELECT declared FROM turns INDEXED BY turns_by_session WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1) = 'waiting'
  ORDER BY s.last_active_at DESC, s.rid DESC`;
/// The sessions shown that are at work (a turn running, its process running, a job of its running, or waiting on what
/// it started), each by its own index entries: a reader's (test/reference/ops-sessions.ts), off the main thread, where
/// it read every session shown and each one's latest turn, held up to 18 s on a station short of memory (2026-11-06).
export const SESSIONS_AT_WORK = atWork(`EXISTS (SELECT 1 FROM active_watch_jobs INDEXED BY active_watch_jobs_session WHERE session = s.key)
    OR EXISTS (SELECT 1 FROM active_other_jobs WHERE session = s.key)`);
/// The same on a store whose running jobs' lookup is still being prepared (store/active-jobs-upgrade.ts).
export const SESSIONS_AT_WORK_BEFORE_UPGRADE = atWork("EXISTS (SELECT 1 FROM jobs INDEXED BY jobs_by_session WHERE session_key = s.key AND state = 'running')");

/// Whether SESSIONS_AT_WORK_CANDIDATES answers as SESSIONS_AT_WORK does, and cheaply: both waits' lookups filled
/// (store/recover-waits.ts: `session_awake_deadlines` holds then every live session not running whose latest turn ended
/// waiting), and few running jobs, running sessions and open turns (an unrelated many fall back, as the bounded tests
/// read: never reading them through).
export const SESSIONS_AT_WORK_FAST_READY = `SELECT
  (SELECT complete FROM session_recover_wait_meta WHERE id = 1) = 1 AS rw_ready,
  (SELECT complete FROM session_awake_wait_meta WHERE id = 1) = 1 AS aw_ready,
  NOT EXISTS (SELECT 1 FROM active_watch_jobs INDEXED BY active_watch_jobs_session LIMIT 1 OFFSET 32) AS watch_small,
  NOT EXISTS (SELECT 1 FROM active_other_jobs LIMIT 1 OFFSET 32) AS other_small,
  NOT EXISTS (SELECT 1 FROM sessions INDEXED BY sessions_running WHERE running = 1 LIMIT 1 OFFSET 64) AS run_small,
  NOT EXISTS (SELECT 1 FROM turns INDEXED BY turns_ended WHERE ended_at IS NULL LIMIT 1 OFFSET 64) AS open_small`;
/// SESSIONS_AT_WORK read from the sessions that may be at work rather than from every session shown: those running,
/// `?1`, those with a running job, those waiting (an ended turn's by `session_awake_deadlines`, an open one's by
/// `turns_ended`), each checked as SESSIONS_AT_WORK checks it; then those of them among the latest `?2 + 1` shown, by
/// the `?2 + 1`th shown sought once from the oldest of them up (`sessions_live`). Read only where
/// SESSIONS_AT_WORK_FAST_READY says all its marks.
export const SESSIONS_AT_WORK_CANDIDATES = `WITH cand(key) AS (
  SELECT key FROM sessions INDEXED BY sessions_running WHERE running = 1
  UNION SELECT value FROM json_each(?1)
  UNION SELECT session FROM active_watch_jobs INDEXED BY active_watch_jobs_session
  UNION SELECT session FROM active_other_jobs
  UNION SELECT session FROM session_awake_deadlines
  UNION SELECT t.session_key FROM turns t INDEXED BY turns_ended
    WHERE t.ended_at IS NULL AND t.declared = 'waiting'
      AND t.rowid = (SELECT t2.rowid FROM turns t2 INDEXED BY turns_by_session
        WHERE t2.session_key = t.session_key ORDER BY t2.started_at DESC, t2.rowid DESC LIMIT 1)
), hit AS MATERIALIZED (
  SELECT s.rowid AS rid, s.key, s.workspace, s.last_active_at AS at FROM cand c CROSS JOIN sessions s ON s.key = c.key
  WHERE s.archived_at IS NULL AND (s.running = 1 OR s.key IN (SELECT value FROM json_each(?1))
    OR EXISTS (SELECT 1 FROM active_watch_jobs INDEXED BY active_watch_jobs_session WHERE session = s.key)
    OR EXISTS (SELECT 1 FROM active_other_jobs WHERE session = s.key)
    OR (SELECT declared FROM turns INDEXED BY turns_by_session WHERE session_key = s.key ORDER BY started_at DESC, rowid DESC LIMIT 1) = 'waiting')
), edge AS MATERIALIZED (SELECT at, rid FROM hit ORDER BY at, rid LIMIT 1
), bound AS MATERIALIZED (
  SELECT last_active_at AS at, rowid AS rid FROM sessions INDEXED BY sessions_live
  WHERE archived_at IS NULL AND (last_active_at, rowid) >= (SELECT at, rid FROM edge)
  ORDER BY last_active_at DESC, rowid DESC LIMIT 1 OFFSET ?2
)
SELECT h.key, h.workspace FROM hit h WHERE NOT EXISTS (SELECT 1 FROM bound b WHERE (h.at, h.rid) < (b.at, b.rid))
ORDER BY h.at DESC, h.rid DESC`;

const missingSchema = (error: unknown) => /no such (table|index): /.test(error instanceof Error ? error.message : "");

/// The sessions whose workspaces are measured this round: those at work (SESSIONS_AT_WORK); `processes`, those whose
/// process runs now.
export function workspaceSessionsToMeasure(db: DatabaseSync, processes: readonly string[], most = MEASURED_MOST): { key: string; workspace: string }[] {
  if (most <= 0) return [];
  const asked = JSON.stringify(processes);
  let rows: unknown[] | undefined;
  try {
    const ready = db.prepare(SESSIONS_AT_WORK_FAST_READY).get() as Record<string, unknown> | undefined;
    if (ready !== undefined && Object.values(ready).every((v) => v === 1)) rows = db.prepare(SESSIONS_AT_WORK_CANDIDATES).all(asked, most - 1);
  } catch (error) { if (!missingSchema(error)) throw error; }
  if (rows === undefined) {
    try { rows = db.prepare(SESSIONS_AT_WORK).all(asked, most); }
    catch (error) {
      if (!/no such table: active_(watch|other)_jobs/.test(error instanceof Error ? error.message : "")) throw error;
      rows = db.prepare(SESSIONS_AT_WORK_BEFORE_UPGRADE).all(asked, most);
    }
  }
  return rows.map((r) => ({ key: (r as { key: string }).key, workspace: (r as { workspace: string }).workspace }));
}

/// `truncated`: a lower bound for the walk's own limits (sessions/footprint.ts MEASURE_UP_TO), not the soft limit: walked
/// again only after CHECK_MS, as a complete one is.
export type WorkspaceSize = { bytes: number; complete: boolean; truncated?: true };
type Measurement = { size: WorkspaceSize | null; at: number; pending: boolean; limit: number };

/// A single asynchronous disk walk at a time, shared by local and incoming remote requests. A caller never waits for
/// the walk on an RPC: it asks again for the completed result. A fresh result is reused for CHECK_MS.
export class WorkspaceReader {
  readonly #now: () => number;
  readonly #read: (path: string, limit: number, signal: AbortSignal) => Promise<WorkspaceSize>;
  readonly #abort = new AbortController();
  readonly #entries = new Map<string, Measurement>();
  readonly #queue: string[] = [];
  readonly #idleWaiters: (() => void)[] = [];
  #running = false;

  constructor(now: () => number, read: (path: string, limit: number, signal: AbortSignal) => Promise<WorkspaceSize> = measuredUpTo) {
    this.#now = now;
    this.#read = read;
  }

  size(path: string, limit = DEFAULT_LIMIT): WorkspaceSize | null {
    if (this.#abort.signal.aborted) return null;
    this.#sweep();
    let entry = this.#entries.get(path);
    if (entry?.size && this.#now() - entry.at < CHECK_MS && (entry.size.complete || entry.size.truncated || entry.size.bytes > limit)) return entry.size;
    if (!entry) {
      entry = { size: null, at: 0, pending: false, limit };
      this.#entries.set(path, entry);
    }
    if (!entry.pending) {
      entry.pending = true;
      entry.limit = limit;
      this.#queue.push(path);
      void this.#next();
    }
    return null;
  }

  async #next(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      while (!this.#abort.signal.aborted && this.#queue.length > 0) {
        const path = this.#queue.shift()!;
        const entry = this.#entries.get(path)!;
        try {
          entry.size = await this.#read(path, entry.limit, this.#abort.signal);
          entry.at = this.#now();
        } catch (error) {
          entry.size = null;
          if (!this.#abort.signal.aborted) log.warn("workspace-size", "workspace not measured", { path, error: (error as Error).message });
        } finally {
          entry.pending = false;
        }
      }
      this.#sweep();
    } finally {
      this.#running = false;
      if (this.#queue.length === 0) {
        for (const resolve of this.#idleWaiters.splice(0)) resolve();
      }
    }
  }

  /// Resolves once the current measurement and all queued measurements finish (immediately when idle).
  idle(): Promise<void> {
    if (!this.#running && this.#queue.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  /// How many workspaces it keeps a measure of (or is measuring).
  get kept(): number {
    return this.#entries.size;
  }

  /// Lets go of what no round asked for again: a measure not under way and older than two rounds (a chat archived or
  /// deleted, a workspace moved, a remote one no longer followed), which would be measured again anyway.
  #sweep(): void {
    const now = this.#now();
    for (const [path, entry] of this.#entries) {
      if (!entry.pending && now - entry.at >= 2 * CHECK_MS) this.#entries.delete(path);
    }
  }

  close(): void {
    this.#abort.abort();
    this.#queue.length = 0;
    if (!this.#running) {
      for (const resolve of this.#idleWaiters.splice(0)) resolve();
    }
  }
}

/// `station` is empty for the session's own station, otherwise the target station's id.
export type WorkspaceReading = { session: string; station: string; name: string; path: string; bytes: number; complete: boolean };
type Limit = { bytes: number; over: boolean; told: number | null };
type Limits = Record<string, Limit>;

export type LimitFile = Pick<PrivateFile, "write" | "written">;

export type WorkspaceWatchOptions = {
  data: string;
  clock?: Clock.Clock;
  /// Ready measurements of working sessions. Missing or still-running measurements are omitted, not treated as zero.
  readings(): Promise<WorkspaceReading[]>;
  working(session: string): boolean;
  notify(session: string, text: string): void | Promise<void>;
  readLimitFile?: (path: string) => Promise<string>;
  createLimitFile?: (path: string) => LimitFile;
};

export class WorkspaceWatch {
  readonly #o: WorkspaceWatchOptions;
  readonly #fibers: Fibers;
  readonly #directory: string;
  readonly #limits = new Map<string, Limits>();
  readonly #files = new Map<string, LimitFile>();
  readonly #removing = new Map<string, Promise<void>>();
  readonly #forgotten = new Set<string>();
  readonly #pending = new Map<string, Set<() => void>>();
  #loaded = false;
  readonly #ready: Promise<void>;

  constructor(options: WorkspaceWatchOptions) {
    this.#o = options;
    this.#fibers = new Fibers("workspace-size", options.clock);
    this.#directory = join(options.data, "workspace-limits");
    this.#ready = this.#readAll();
  }

  /// Once every chat's limit is read (off the station's thread, as it starts): what is said of one before is the default.
  ready(): Promise<void> {
    return this.#ready;
  }

  start(): void {
    const tick = async () => {
      try { await this.look(); } finally { this.#fibers.after(CHECK_MS, tick); }
    };
    this.#fibers.after(60_000, tick);
  }

  async close(): Promise<void> {
    await this.#fibers.close();
    await this.#ready;
    await Promise.all([...this.#files.values()].map((file) => file.written()));
    while (this.#removing.size > 0) await Promise.all([...this.#removing.values()]);
    await Promise.all([...this.#files.values()].map((file) => file.written()));
  }

  /// An archived chat can be restored with its limit; a deleted chat has no settings left behind.
  forget(session: string): void {
    const name = this.#name(session);
    const file = join(this.#directory, name);
    this.#limits.delete(session);
    this.#read.delete(name);
    if (!this.#loaded) this.#forgotten.add(name);
    for (const cancel of this.#pending.get(session) ?? []) cancel();
    const pendingWrite = this.#files.get(file);
    this.#files.delete(file);
    const previousRemove = this.#removing.get(file);
    const removal = (async () => {
      if (previousRemove !== undefined) await previousRemove;
      if (pendingWrite !== undefined) await pendingWrite.written();
      if (this.#files.has(file)) return;
      await rm(file, { force: true }).catch((error) =>
        log.warn("workspace-size", "deleted chat's limit not removed", { session, error: (error as Error).message }));
    })().finally(() => {
      if (this.#removing.get(file) === removal) this.#removing.delete(file);
    });
    this.#removing.set(file, removal);
  }

  #name(session: string): string {
    return `${createHash("sha256").update(session).digest("hex")}.json`;
  }

  #file(session: string): string {
    return join(this.#directory, this.#name(session));
  }

  /// What each chat's file says, read off the station's thread as it starts: read on it at the first look after every
  /// update, these reads can hold up its other work. By file name; null: none could be read.
  readonly #read = new Map<string, string | null>();

  async #readAll(): Promise<void> {
    try {
      await mkdir(this.#directory, { recursive: true }).catch(() => undefined);
      const read = this.#o.readLimitFile ?? ((path: string) => readFile(path, "utf8"));
      for (const name of await readdir(this.#directory).catch(() => [] as string[])) {
        if (!name.endsWith(".json") || this.#read.has(name) || this.#forgotten.has(name)) continue;
        const text = await read(join(this.#directory, name)).catch(() => null);
        if (!this.#forgotten.has(name)) this.#read.set(name, text);
      }
    } finally {
      this.#loaded = true;
      this.#forgotten.clear();
    }
  }

  #of(session: string): Limits {
    let all = this.#limits.get(session);
    if (all) return all;
    all = Object.create(null) as Limits;
    try {
      const name = this.#name(session);
      const text = this.#read.get(name);
      this.#read.delete(name);
      // None read: none written (they are all read as it starts).
      if (text === undefined || text === null) throw new Error("none");
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [station, value] of Object.entries(parsed)) {
          if (!value || typeof value !== "object") continue;
          const limit = value as Partial<Limit>;
          if (!Number.isSafeInteger(limit.bytes) || limit.bytes! < GIB) continue;
          all[station] = { bytes: limit.bytes!, over: limit.over === true, told: typeof limit.told === "number" ? limit.told : null };
        }
      }
    } catch {}
    this.#limits.set(session, all);
    return all;
  }

  /// Written whole, off the station's thread, the latest only (ops/files.ts PrivateFile).
  async #save(session: string): Promise<void> {
    const file = this.#file(session);
    let removing: Promise<void> | undefined;
    while ((removing = this.#removing.get(file)) !== undefined) await removing;
    const all = this.#limits.get(session);
    if (all === undefined) return;
    let kept = this.#files.get(file);
    if (kept === undefined) this.#files.set(file, (kept = (this.#o.createLimitFile ?? ((p: string) => new PrivateFile(p)))(file)));
    await kept.write(JSON.stringify(all));
  }

  limit(session: string, station: string): number {
    if (!this.#loaded) return DEFAULT_LIMIT;
    return this.#of(session)[station || "local"]?.bytes ?? DEFAULT_LIMIT;
  }

  async setLimit(session: string, station: string, gib: number): Promise<number> {
    if (!Number.isSafeInteger(gib) || gib < 1 || gib > Math.floor(Number.MAX_SAFE_INTEGER / GIB)) {
      throw new Error("limit_gib must be a positive whole number of GiB");
    }
    const bytes = gib * GIB;
    if (!this.#loaded) {
      let cancelled = false;
      const cancel = () => { cancelled = true; };
      let waiters = this.#pending.get(session);
      if (!waiters) this.#pending.set(session, (waiters = new Set()));
      waiters.add(cancel);
      try {
        await this.#ready;
      } finally {
        waiters.delete(cancel);
        if (waiters.size === 0) this.#pending.delete(session);
      }
      if (cancelled) return bytes;
    }
    this.#of(session)[station || "local"] = { bytes, over: false, told: null };
    await this.#save(session);
    return bytes;
  }

  async look(): Promise<void> {
    await this.#ready;
    const readings = await this.#o.readings();
    for (const reading of readings) {
      try {
        await this.#consider(reading);
      } catch (error) {
        log.warn("workspace-size", "workspace notice not given", { session: reading.session, error: (error as Error).message });
      }
    }
  }

  async #consider(reading: WorkspaceReading): Promise<void> {
    if (!this.#o.working(reading.session)) return;
    const all = this.#of(reading.session);
    const key = reading.station || "local";
    const existing = all[key];
    const previous = existing ?? { bytes: DEFAULT_LIMIT, over: false, told: null };
    if (reading.bytes <= previous.bytes) {
      if (previous.over && reading.complete) {
        all[key] = { ...previous, over: false, told: null };
        await this.#save(reading.session);
      }
      return;
    }
    const now = this.#fibers.now();
    if (previous.over && previous.told !== null && now - previous.told < REMIND_MS) return;
    const station = reading.station ? `, station: ${JSON.stringify(reading.station)}` : "";
    const place = reading.station ? `on ${reading.name}` : "on this station";
    const gib = reading.bytes / GIB;
    const current = (reading.complete ? gib : Math.floor(gib * 10) / 10).toFixed(1);
    const limit = (previous.bytes / GIB).toFixed(0);
    const atLeast = reading.complete ? "" : "at least ";
    await this.#o.notify(reading.session, `Your workspace ${place} (${reading.path}) uses ${atLeast}${current} GiB, above its ${limit} GiB limit. Inspect it and clean what you are authorized to remove, or raise this workspace's limit with workspace_limit {limit_gib: <new whole GiB>${station}}. The station will remind you hourly while it remains over the limit; it does not delete files or stop work for this.`);
    // An agent may have raised the limit or deleted the chat while the notice was being delivered; keep its newer choice.
    if (this.#limits.get(reading.session) !== all || all[key] !== existing) return;
    all[key] = { ...previous, over: true, told: now };
    await this.#save(reading.session);
  }
}

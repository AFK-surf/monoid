// How well the main threads' prompts were read from the cache, added up by quarter hour, workspace, session, account,
// runtime, model and speed (usage_cache_15m), for GET /profiles/pace's cacheHours and cacheQuarters (Profile overview's
// 模型缓存).
//
// A session's quarters are made of its main calls (subagent = 0) alone, whole and afresh (`cacheOfSession`): each call's
// own numbers (what it took in, of it read from the cache), and its continuation of the main call before it in its
// session (the last before the quarters made, else the one before it among them), where both are of one runtime and
// model (model-key.ts `key`), both contexts held CACHE_FROM tokens and the later kept at least CACHE_KEPT_PCT of the
// earlier (not a compaction or a cleared context): the prefix it could have read (`expected`), what of it was sent again
// (`lost`, paid as the later call wrote it: an hour's cache write first, then five minutes', then plain input), and
// whether it was lost (`drop`) and why (another account, `switch`; after the cache's time, `ttl`; within it, `hot`).
//
// The database only notes which sessions to make again (usage_cache_dirty: a main call written, changed, moved or
// removed, by the triggers below, whichever process writes it); a bounded step makes them again (`usageCacheStep`; the
// Node station runs the reader's builder, stillfail-pion `--builder usage-cache`, the Pion station its own: one step,
// builders_usage `usage_cache_step`, the same statements and rules). A read takes the quarters kept of the sessions not
// noted and makes those noted in memory (profile-hours.ts `readCacheBuckets`), so what it says is what a step would have
// made. Nothing is kept past CACHE_KEEP_MS (web/public/privacy.html).
import type { DatabaseSync } from "node:sqlite";
import { key as modelKey } from "../../../client/core-ts/src/shapes/model-key.ts";
import { QUARTER_MS } from "./usage-15m.ts";

/// How far back the sessions are made as the statistic is installed (8 days: Profile overview's 7 days and the day
/// before them, store/profile-hours.ts PACE_HOURS).
export const CACHE_BACK_MS = 192 * 3_600_000;
/// The quarters kept: 22 hours past CACHE_BACK_MS, let go of at the latest CACHE_PRUNE_EVERY_MS later, never past 9 days
/// (web/public/privacy.html).
export const CACHE_KEEP_MS = CACHE_BACK_MS + 22 * 3_600_000;
/// How often a station that runs on lets go of what grew past CACHE_KEEP_MS when nothing woke it sooner.
export const CACHE_PRUNE_EVERY_MS = 3_600_000;
/// How long after calls are written the sessions they noted are made again (a burst made once).
export const CACHE_WAKE_AFTER_MS = 10_000;
/// A context smaller than this has no prefix worth counting.
export const CACHE_FROM = 10_000;
/// A context that kept less than this share of the one before (percent) was compacted or cleared: not a continuation.
export const CACHE_KEPT_PCT = 65;
/// Runtimes whose usage row adds up a whole turn's calls (its cache read may pass its context): their loss is what
/// they sent uncached past what the context grew by and a little slack (CACHE_TURN_SLACK). Antigravity CLI and Kiro
/// write one row at a turn's end (agents/agy.ts, kiro.ts `ending`), Grok Build one of its turn's model calls
/// (grok.ts `modelCalls`); Hermes, Cursor and Copilot as Antigravity's ACP and own-process drivers do. Devin writes
/// one a call (devin.ts) and Claude Code, Codex, DeepSeek Harness and Pi one a call: theirs are each call's own.
export const CACHE_TURN_RUNTIMES = ["agy", "grok", "cursor", "hermes", "copilot", "kiro"] as const;
export const CACHE_TURN_SLACK = 2_000;
/// How long a cache written for five minutes or for an hour lives (ms).
export const CACHE_TTL_SHORT_MS = 300_000;
export const CACHE_TTL_LONG_MS = 3_600_000;
/// How many noted sessions a step makes again (a read makes every one noted in memory).
export const CACHE_STEP_SESSIONS = 32;

export const CACHE_METRICS = ["records", "calls", "total_in", "cache_read", "cont", "drop_count", "drop_hot", "drop_ttl",
  "drop_switch", "expected_tok", "lost_tok", "lost_1h", "lost_5m", "lost_in"] as const;
const KEY = ["scope", "quarter", "session", "profile", "runtime", "model", "fast"] as const;
const CHANGED = ["id", "at", "session", "profile", "runtime", "model", "subagent", "fast", "context", "calls", "input",
  "cache_read", "cache_write", "cache_write_long"] as const;
/// A session's quarters take its workspace (sessions' `ws`, '' the home one's).
const moved = (key: string, ws: string) => `UPDATE usage_cache_15m SET scope = COALESCE(${ws}, '')
  WHERE session = ${key} AND scope <> COALESCE(${ws}, '');`;
const dirty = (session: string) => `INSERT OR IGNORE INTO usage_cache_dirty (session) VALUES (${session});`;

/// The statements that make the statistic (every one `IF NOT EXISTS`: the Pion station makes the same,
/// pion/station/packages/builders_usage `usage_cache_sql.pion`, and test/usage-cache.test.ts holds the two to one text).
/// Before it, an older make of it let go of: `USAGE_CACHE_DROP_OLD`.
export const USAGE_CACHE_SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_cache_15m (scope TEXT NOT NULL, quarter INTEGER NOT NULL, session TEXT NOT NULL,
  profile TEXT NOT NULL, runtime TEXT NOT NULL, model TEXT NOT NULL, fast INTEGER NOT NULL,
  ${CACHE_METRICS.map((m) => `${m} INTEGER NOT NULL`).join(", ")}, PRIMARY KEY (${KEY.join(", ")})) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS usage_cache_15m_quarter ON usage_cache_15m (quarter);
CREATE INDEX IF NOT EXISTS usage_cache_15m_session ON usage_cache_15m (session);
-- The sessions whose quarters are to be made again.
CREATE TABLE IF NOT EXISTS usage_cache_dirty (session TEXT PRIMARY KEY) WITHOUT ROWID;
-- from: the oldest call looked at (ms); after_at, after_rowid: the last usage row looked at, by the time index; until:
-- the calls from then on note their sessions as they are written; done: all looked at.
CREATE TABLE IF NOT EXISTS usage_cache_fill (id INTEGER PRIMARY KEY CHECK (id = 1), from_at INTEGER NOT NULL,
  after_at INTEGER, after_rowid INTEGER, until INTEGER NOT NULL, done INTEGER NOT NULL);
-- A main call put in place of another of its id (INSERT OR REPLACE, which removes it without its DELETE triggers) in
-- another session, or as no main call: the session it leaves.
CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_replace BEFORE INSERT ON usage BEGIN
  INSERT OR IGNORE INTO usage_cache_dirty (session) SELECT o.session FROM usage o
    WHERE o.id = NEW.id AND o.subagent = 0 AND (o.session IS NOT NEW.session OR NEW.subagent <> 0);
END;
CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_add AFTER INSERT ON usage WHEN NEW.subagent = 0 BEGIN ${dirty("NEW.session")} END;
CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_chg AFTER UPDATE OF ${CHANGED.join(", ")} ON usage
  WHEN OLD.subagent = 0 OR NEW.subagent = 0 BEGIN
  ${dirty("OLD.session")}
  ${dirty("NEW.session")}
END;
CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_del AFTER DELETE ON usage WHEN OLD.subagent = 0 BEGIN ${dirty("OLD.session")} END;
CREATE TRIGGER IF NOT EXISTS usage_cache_session_add AFTER INSERT ON sessions BEGIN ${moved("NEW.key", "NEW.ws")} END;
CREATE TRIGGER IF NOT EXISTS usage_cache_session_move AFTER UPDATE OF key, ws ON sessions
  WHEN OLD.key IS NOT NEW.key OR OLD.ws IS NOT NEW.ws BEGIN ${moved("NEW.key", "NEW.ws")} END;
`;

/// What any older make of the statistic left: let go of whole, to be made again (its sessions noted again by the fill).
export const USAGE_CACHE_DROP_OLD = `
${["usage_cache_take_add", "usage_cache_calls_add", "usage_cache_calls_drop", "usage_cache_calls_count", "usage_cache_calls_move",
  "usage_cache_calls_let", "usage_cache_calls_update", "usage_cache_add", "usage_cache_change", "usage_cache_drop",
  "usage_cache_session_add", "usage_cache_session_move", "usage_cache_dirty_replace", "usage_cache_dirty_add",
  "usage_cache_dirty_chg", "usage_cache_dirty_del"].map((t) => `DROP TRIGGER IF EXISTS ${t};`).join("\n")}
${["usage_cache_calls", "usage_cache_pairs", "usage_cache_15m", "usage_cache_take", "usage_cache_edge", "usage_cache_fill",
  "usage_cache_letting", "usage_cache_dirty"].map((t) => `DROP TABLE IF EXISTS ${t};`).join("\n")}
`;

/// Whether this make of the statistic is here (its sessions' queue is: no older make had one).
export const USAGE_CACHE_HAS = "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'usage_cache_dirty'";
export const hasUsageCache = (db: DatabaseSync): boolean => db.prepare(USAGE_CACHE_HAS).get() !== undefined;

/// Installs the statistic in one short write as the store opens, reading no call (an older make of it let go of first):
/// noted from now (`now`, ms), the sessions of the CACHE_BACK_MS before noted by `usageCacheStep`'s fill.
export function installUsageCache(db: DatabaseSync, now: number): void {
  if (hasUsageCache(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!hasUsageCache(db)) {
      db.exec(USAGE_CACHE_DROP_OLD);
      db.exec(USAGE_CACHE_SCHEMA);
      const any = db.prepare("SELECT 1 FROM usage LIMIT 1").get() !== undefined;
      db.prepare("INSERT OR IGNORE INTO usage_cache_fill (id, from_at, after_at, after_rowid, until, done) VALUES (1, ?, NULL, NULL, ?, ?)")
        .run(now - CACHE_BACK_MS, now, any ? 0 : 1);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/// The quarters of the sessions gone before them whose workspace was `from`: `to`'s from now on (usage-15m.ts
/// moveUsage15m; store.ts setSessionsWs, in its write, after the sessions moved).
export const MOVE_SCOPE = "UPDATE usage_cache_15m SET scope = ?1 WHERE scope = ?2";
export function moveUsageCache(db: DatabaseSync, from: string, to: string): void {
  if (from === to || !hasUsageCache(db)) return;
  db.prepare(MOVE_SCOPE).run(to, from);
}

/// The workspace a session's calls are counted in, read before its quarters go: its own ('' the home one's), else, a
/// session gone, where usage_15m counts its calls (usage-15m.ts `scopeOf`), else where its quarters already are, else ''.
export const SCOPE_READ = `SELECT COALESCE((SELECT COALESCE(ws, '') FROM sessions WHERE key = ?1),
  (SELECT scope FROM usage_15m INDEXED BY usage_15m_session WHERE session = ?1 LIMIT 1),
  (SELECT scope FROM usage_cache_15m INDEXED BY usage_cache_15m_session WHERE session = ?1 LIMIT 1), '') AS scope`;
/// The main call before `?2` (ms) in the session: its time, then the last of its calls of that time.
export const PREV_AT_READ = "SELECT MAX(at) AS prev_at FROM usage INDEXED BY usage_session WHERE session = ?1 AND subagent = 0 AND at < ?2";
const CALL = "id, at, profile, runtime, model, fast, calls, input, cache_read, cache_write, cache_write_long, context";
export const PREV_READ = `SELECT ${CALL} FROM usage INDEXED BY usage_session WHERE session = ?1 AND subagent = 0 AND at = ?2 ORDER BY id DESC LIMIT 1`;
/// The session's main calls from `?2` (ms) on, by time and id (those of one time alone sorted: the index gives the time).
export const CALLS_READ = `SELECT ${CALL} FROM usage INDEXED BY usage_session WHERE session = ?1 AND subagent = 0 AND at >= ?2 ORDER BY at, id`;
/// What a session's quarters are made of: in its write, let go of and put again, its note let go of.
export const SESSION_DROP = "DELETE FROM usage_cache_15m WHERE session = ?1";
export const SESSION_PUT = `INSERT INTO usage_cache_15m (${KEY.join(", ")}, ${CACHE_METRICS.join(", ")})
  VALUES (${[...KEY, ...CACHE_METRICS].map((_, i) => `?${i + 1}`).join(", ")})`;
export const SESSION_DONE = "DELETE FROM usage_cache_dirty WHERE session = ?1";
/// The sessions noted, in order: a step's `?1` of them, a read's all (`DIRTY_ALL_READ`).
export const DIRTY_READ = "SELECT session FROM usage_cache_dirty ORDER BY session LIMIT ?1";
export const DIRTY_ALL_READ = "SELECT session FROM usage_cache_dirty ORDER BY session";
/// Whether a session's quarters were made: the fill notes none such again (a session's quarters are made of all its
/// calls at once, and one written since is noted by its trigger).
export const SESSION_MADE = "SELECT 1 AS one FROM usage_cache_15m INDEXED BY usage_cache_15m_session WHERE session = ?1 LIMIT 1";
/// The usage rows of the fill, by the time index from where the last step stopped (`?1` the time of the last looked at,
/// the first time `from_at`; `?2` its rowid, the first time -1): those of that time after it, then those after that time
/// until `until` (`FILL_READ_ON`), each one seek of usage_at however many share a time (a row value's seek is not every
/// SQLite's: Node's reads it as a range of `at` alone).
export const FILL_READ_SAME = "SELECT rowid, at, session, subagent FROM usage INDEXED BY usage_at WHERE at = ?1 AND rowid > ?2 ORDER BY rowid LIMIT ?3";
export const FILL_READ_ON = "SELECT rowid, at, session, subagent FROM usage INDEXED BY usage_at WHERE at > ?1 AND at < ?2 ORDER BY at, rowid LIMIT ?3";
/// The quarters past CACHE_KEEP_MS let go of, whole (`?1` the last quarter let go of).
export const OLD_QUARTERS = "DELETE FROM usage_cache_15m INDEXED BY usage_cache_15m_quarter WHERE quarter <= ?1";

/// A row of usage_cache_15m: its key and its metrics in CACHE_METRICS' order.
export type CacheRow = {
  scope: string; quarter: number; session: string; profile: string; runtime: string; model: string; fast: number; m: number[];
};

type CallRow = {
  id: string; at: number; profile: string | null; runtime: string; model: string | null; fast: number; calls: number;
  input: number; cache_read: number; cache_write: number; cache_write_long: number; context: number | null;
};

const quarterOf = (at: number) => Math.floor(at / QUARTER_MS);
const turnRuntime = (r: string) => (CACHE_TURN_RUNTIMES as readonly string[]).includes(r);

/// A session's quarters from `fromMs` on (a quarter's first ms), made of its main calls alone (the module's head says
/// how), keyed by usage_cache_15m's key in its order. Pure: whatever order its calls were written in, the same; whether
/// written by a step or made for a read, the same for every quarter from `fromMs` on.
export function cacheOfSession(db: DatabaseSync, session: string, fromMs: number): CacheRow[] {
  const scope = (db.prepare(SCOPE_READ).get(session) as { scope: string }).scope;
  const prevAt = (db.prepare(PREV_AT_READ).get(session, fromMs) as { prev_at: number | null }).prev_at;
  let p = prevAt === null ? undefined : db.prepare(PREV_READ).get(session, prevAt) as CallRow | undefined;
  const calls = db.prepare(CALLS_READ).all(session, fromMs) as CallRow[];
  const out = new Map<string, CacheRow>();
  for (const c of calls) {
    const profile = c.profile ?? "";
    const model = c.model ?? "";
    const fast = c.fast !== 0 ? 1 : 0;
    const quarter = quarterOf(c.at);
    const k = `${quarter}\0${profile}\0${c.runtime}\0${model}\0${fast}`;
    let row = out.get(k);
    if (row === undefined) out.set(k, row = { scope, quarter, session, profile, runtime: c.runtime, model, fast, m: CACHE_METRICS.map(() => 0) });
    const m = row.m;
    m[0]! += 1; m[1]! += c.calls; m[2]! += c.input + c.cache_read + c.cache_write + c.cache_write_long; m[3]! += c.cache_read;
    const ctx = c.context ?? 0;
    const key = modelKey(model);
    if (p !== undefined && p.runtime === c.runtime && key !== "" && modelKey(p.model ?? "") === key) {
      const pctx = p.context ?? 0;
      if (pctx >= CACHE_FROM && ctx >= CACHE_FROM && ctx * 100 >= pctx * CACHE_KEPT_PCT) {
        const exp = Math.min(pctx, ctx);
        const re = Math.max(0, c.input + c.cache_write + c.cache_write_long - Math.max(0, ctx - pctx) - CACHE_TURN_SLACK);
        const turn = turnRuntime(c.runtime);
        const lost = turn ? Math.min(re, exp) : Math.max(0, exp - c.cache_read);
        const drop = turn ? re * 2 >= exp : c.cache_read * 2 < exp;
        const sw = profile !== (p.profile ?? "");
        const tl = c.at - p.at > (p.cache_write_long > 0 ? CACHE_TTL_LONG_MS : CACHE_TTL_SHORT_MS);
        // (what was sent again is paid as what the later call wrote: an hour's write first, five minutes' next, input last)
        const l1 = Math.min(lost, c.cache_write_long);
        const l5 = Math.min(Math.max(0, lost - l1), c.cache_write);
        m[4]! += 1;
        if (drop) { m[5]! += 1; if (sw) m[8]! += 1; else if (tl) m[7]! += 1; else m[6]! += 1; }
        m[9]! += exp; m[10]! += lost; m[11]! += l1; m[12]! += l5; m[13]! += Math.max(0, lost - l1 - l5);
      }
    }
    p = c;
  }
  return [...out.values()];
}

/// The first quarter kept at `now` (ms): those up to the one before it are let go of.
export const keptFrom = (now: number): number => quarterOf(now - CACHE_KEEP_MS) + 1;

/// A session's quarters made again and kept, in the caller's write: let go of, put again from the first quarter kept on,
/// its note let go of.
export function writeSession(db: DatabaseSync, session: string, now: number): void {
  const rows = cacheOfSession(db, session, keptFrom(now) * QUARTER_MS);
  db.prepare(SESSION_DROP).run(session);
  const put = db.prepare(SESSION_PUT);
  for (const r of rows) put.run(r.scope, r.quarter, r.session, r.profile, r.runtime, r.model, r.fast, ...r.m);
  db.prepare(SESSION_DONE).run(session);
}

export type UsageCacheStep = { done: boolean; noted: number; made: number };

/// One bounded step, in its own write: while the fill is under way, up to `limit` usage rows from before the statistic
/// was installed looked at, oldest first, their main calls' sessions noted; then up to min(`limit`,
/// CACHE_STEP_SESSIONS) noted sessions made again; then the quarters past CACHE_KEEP_MS before `now` let go of. Done
/// once all is looked at and none is left noted. The reference for builders_usage `usage_cache_step`, which the stations
/// run.
export function usageCacheStep(db: DatabaseSync, now: number, limit = 256): UsageCacheStep {
  if (!hasUsageCache(db)) return { done: true, noted: 0, made: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    const fill = db.prepare("SELECT from_at, after_at, after_rowid, until, done FROM usage_cache_fill WHERE id = 1").get() as
      { from_at: number; after_at: number | null; after_rowid: number | null; until: number; done: number } | undefined;
    let noted = 0;
    let filled = fill === undefined || fill.done === 1;
    if (!filled && fill !== undefined) {
      type Row = { rowid: number; at: number; session: string; subagent: number };
      const at = fill.after_at ?? fill.from_at;
      const rows = db.prepare(FILL_READ_SAME).all(at, fill.after_at === null ? -1 : fill.after_rowid, limit) as Row[];
      if (rows.length < limit) rows.push(...db.prepare(FILL_READ_ON).all(at, fill.until, limit - rows.length) as Row[]);
      const note = db.prepare("INSERT OR IGNORE INTO usage_cache_dirty (session) VALUES (?1)");
      const made = db.prepare(SESSION_MADE);
      for (const r of rows) {
        // (a session made since the fill began was made of all its calls: a long one is made once, not a page at a time)
        if (r.subagent !== 0 || made.get(r.session) !== undefined) continue;
        note.run(r.session);
        noted += 1;
      }
      const last = rows.at(-1);
      filled = rows.length < limit;
      db.prepare("UPDATE usage_cache_fill SET after_at = ?, after_rowid = ?, done = ? WHERE id = 1")
        .run(last?.at ?? fill.after_at, last?.rowid ?? fill.after_rowid, filled ? 1 : 0);
    }
    const most = Math.min(limit, CACHE_STEP_SESSIONS);
    const sessions = (db.prepare(DIRTY_READ).all(most) as { session: string }[]).map((r) => r.session);
    for (const s of sessions) writeSession(db, s, now);
    db.prepare(OLD_QUARTERS).run(keptFrom(now) - 1);
    db.exec("COMMIT");
    return { done: filled && sessions.length < most, noted, made: sessions.length };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/// What a read takes of the noted sessions: every one made in memory from the quarter `fromQuarter` on, and which they
/// are (`sessions`, as a JSON array for the read's `?2`): the quarters kept of those very sessions are not read, even
/// where a step made them again and let their note go meanwhile.
export function dirtyCache(db: DatabaseSync, fromQuarter: number): { rows: CacheRow[]; sessions: string } {
  const noted = (db.prepare(DIRTY_ALL_READ).all() as { session: string }[]).map((r) => r.session);
  const rows: CacheRow[] = [];
  for (const s of noted) rows.push(...cacheOfSession(db, s, fromQuarter * QUARTER_MS));
  return { rows, sessions: JSON.stringify(noted) };
}

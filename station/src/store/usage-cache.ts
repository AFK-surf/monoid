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
// removed, by the triggers below, whichever process writes it); a bounded step makes them again (builders_usage
// `usage_cache_step`: the Node station runs it as the reader's builder, stillfail-pion `--builder usage-cache`, the Pion
// station in process; test/reference/backfill/usage-cache.ts `usageCacheStep` is it in TypeScript, the same statements
// and rules, to compare it with). A read takes the quarters kept of the sessions not
// noted and makes those noted in memory (profile-hours.ts `readCacheBuckets`), so what it says is what a step would have
// made. Nothing is kept past CACHE_KEEP_MS (web/public/privacy.html).
import type { DatabaseSync } from "node:sqlite";
import { key as modelKey } from "../../../shared/shapes/model-key.ts";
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
export const CACHE_TURN_RUNTIMES = ["agy", "grok", "cursor", "hermes", "copilot", "kiro", "fx", "vibe", "acp"] as const;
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
/// A session noted to be made again whole: from where nothing says (`since_at` NULL), its note's count (`rev`) moved on.
const dirty = (session: string) => `INSERT INTO usage_cache_dirty (session, since_at, rev) VALUES (${session}, NULL, 1)
    ON CONFLICT (session) DO UPDATE SET since_at = NULL, rev = usage_cache_dirty.rev + 1;`;

/// The triggers that note a session (`usage_cache_dirty`), whichever process writes its calls. A main call put in place
/// of another of its id (INSERT OR REPLACE, which removes it without its DELETE triggers): the session it leaves made
/// again whole. A main call added: noted from its time on, unless made again whole already or noted from earlier, when
/// the note is not written at all (a main call's write costs no page more than a subagent's). One changed or removed:
/// whole. `rev` moves with every write of the note; a call added after it is told by the session's calls themselves.
const USAGE_CACHE_DIRTY_TRIGGERS = `CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_replace BEFORE INSERT ON usage BEGIN
  INSERT INTO usage_cache_dirty (session, since_at, rev) SELECT o.session, NULL, 1 FROM usage o
    WHERE o.id = NEW.id AND o.subagent = 0
    ON CONFLICT (session) DO UPDATE SET since_at = NULL, rev = usage_cache_dirty.rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_add AFTER INSERT ON usage WHEN NEW.subagent = 0 BEGIN
  INSERT INTO usage_cache_dirty (session, since_at, rev) VALUES (NEW.session, NEW.at, 1)
    ON CONFLICT (session) DO UPDATE SET since_at = excluded.since_at, rev = usage_cache_dirty.rev + 1
      WHERE usage_cache_dirty.since_at IS NOT NULL AND excluded.since_at < usage_cache_dirty.since_at;
END;
CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_chg AFTER UPDATE OF ${CHANGED.join(", ")} ON usage
  WHEN OLD.subagent = 0 OR NEW.subagent = 0 BEGIN
  ${dirty("OLD.session")}
  ${dirty("NEW.session")}
END;
CREATE TRIGGER IF NOT EXISTS usage_cache_dirty_del AFTER DELETE ON usage WHEN OLD.subagent = 0 BEGIN ${dirty("OLD.session")} END;`;

/// An older make of `usage_cache_dirty`'s triggers let go of and this one's made (`installUsageCache`'s upgrade, after
/// the table took `since_at` and `rev`).
export const USAGE_CACHE_DIRTY_UPGRADE = `
${["usage_cache_dirty_replace", "usage_cache_dirty_add", "usage_cache_dirty_chg", "usage_cache_dirty_del"]
  .map((t) => `DROP TRIGGER IF EXISTS ${t};`).join("\n")}
${USAGE_CACHE_DIRTY_TRIGGERS}
`;

/// The statements that make the statistic (every one `IF NOT EXISTS`: the Pion station makes the same,
/// pion/station/packages/builders_usage `usage_cache_sql.pion`, and test/usage-cache.test.ts holds the two to one text).
/// Before it, an older make of it let go of: `USAGE_CACHE_DROP_OLD`.
export const USAGE_CACHE_SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_cache_15m (scope TEXT NOT NULL, quarter INTEGER NOT NULL, session TEXT NOT NULL,
  profile TEXT NOT NULL, runtime TEXT NOT NULL, model TEXT NOT NULL, fast INTEGER NOT NULL,
  ${CACHE_METRICS.map((m) => `${m} INTEGER NOT NULL`).join(", ")}, PRIMARY KEY (${KEY.join(", ")})) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS usage_cache_15m_quarter ON usage_cache_15m (quarter);
CREATE INDEX IF NOT EXISTS usage_cache_15m_session ON usage_cache_15m (session);
-- The sessions whose quarters are to be made again: since_at, the earliest time a main call was added at since it was
-- noted, only added (its quarters before since_at's are as kept), NULL where any call was changed, replaced or removed
-- or nothing says (made again whole); rev, how often the note was written (a step tells another's write to it by it).
CREATE TABLE IF NOT EXISTS usage_cache_dirty (session TEXT PRIMARY KEY, since_at INTEGER, rev INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
-- until: when it was installed, the calls from then on noting their sessions as they are written, those of the
-- CACHE_BACK_MS before it looked at by the fill; after_at, after_rowid: the last usage row looked at, by the time index;
-- done: all looked at.
CREATE TABLE IF NOT EXISTS usage_cache_fill (id INTEGER PRIMARY KEY CHECK (id = 1), after_at INTEGER, after_rowid INTEGER,
  until INTEGER NOT NULL, done INTEGER NOT NULL);
${USAGE_CACHE_DIRTY_TRIGGERS}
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
/// Whether `usage_cache_dirty` has its column `?1` (`since_at`, `rev`: a make from before had neither).
export const DIRTY_HAS_COLUMN = "SELECT 1 AS one FROM pragma_table_info('usage_cache_dirty') WHERE name = ?1";
/// The columns an older `usage_cache_dirty` lacks, added: its notes made again whole (`since_at` NULL).
export const DIRTY_ADD_SINCE = "ALTER TABLE usage_cache_dirty ADD COLUMN since_at INTEGER";
export const DIRTY_ADD_REV = "ALTER TABLE usage_cache_dirty ADD COLUMN rev INTEGER NOT NULL DEFAULT 0";

const dirtyHas = (db: DatabaseSync, column: string) => db.prepare(DIRTY_HAS_COLUMN).get(column) !== undefined;

/// An older `usage_cache_dirty` (its session alone) given `since_at` and `rev` and its triggers made again, in one short
/// write; the sessions it noted made again whole.
function upgradeUsageCacheDirty(db: DatabaseSync): void {
  if (dirtyHas(db, "since_at") && dirtyHas(db, "rev")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!dirtyHas(db, "since_at")) db.exec(DIRTY_ADD_SINCE);
    if (!dirtyHas(db, "rev")) db.exec(DIRTY_ADD_REV);
    db.exec(USAGE_CACHE_DIRTY_UPGRADE);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/// Installs the statistic in one short write as the store opens, reading no call (an older make of it let go of first):
/// noted from now (`now`, ms), the sessions of the CACHE_BACK_MS before noted by the step's fill.
export function installUsageCache(db: DatabaseSync, now: number): void {
  if (hasUsageCache(db)) { upgradeUsageCacheDirty(db); return; }
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!hasUsageCache(db)) {
      db.exec(USAGE_CACHE_DROP_OLD);
      db.exec(USAGE_CACHE_SCHEMA);
      const any = db.prepare("SELECT 1 FROM usage LIMIT 1").get() !== undefined;
      db.prepare("INSERT OR IGNORE INTO usage_cache_fill (id, after_at, after_rowid, until, done) VALUES (1, NULL, NULL, ?, ?)")
        .run(now, any ? 0 : 1);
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
/// The sessions noted for a read (`dirtyCache`), each with its note's `since_at`, whether the fill is done (`fill`: none,
/// nothing to fill), the first quarter kept of it (`kept_q`: none, none kept) and whether it has a main call from `?1`
/// (ms) until its note's time (`before`), each by its index.
export const DIRTY_PLAN_READ = `SELECT d.session, d.since_at, (SELECT done FROM usage_cache_fill WHERE id = 1) AS fill,
  (SELECT MIN(k.quarter) FROM usage_cache_15m k INDEXED BY usage_cache_15m_session WHERE k.session = d.session) AS kept_q,
  EXISTS (SELECT 1 FROM usage u INDEXED BY usage_session WHERE u.session = d.session AND u.subagent = 0 AND u.at >= ?1
    AND u.at < d.since_at) AS before
  FROM usage_cache_dirty d ORDER BY d.session`;
/// A session's quarters kept from `?2` until `?3`, by its index.
export const KEPT_RANGE_READ = `SELECT scope, quarter, profile, runtime, model, fast, ${CACHE_METRICS.join(", ")}
  FROM usage_cache_15m INDEXED BY usage_cache_15m_session WHERE session = ?1 AND quarter >= ?2 AND quarter < ?3`;
/// Whether a session has a main call from `?2` until `?3` (ms), by its time index.
export const CALL_IN_RANGE = "SELECT 1 AS one FROM usage INDEXED BY usage_session WHERE session = ?1 AND subagent = 0 AND at >= ?2 AND at < ?3 LIMIT 1";
/// Whether a session's quarters were made: the fill notes none such again (a session's quarters are made of all its
/// calls at once, and one written since is noted by its trigger).
export const SESSION_MADE = "SELECT 1 AS one FROM usage_cache_15m INDEXED BY usage_cache_15m_session WHERE session = ?1 LIMIT 1";
/// The usage rows of the fill, by the time index from where the last step stopped (`?1` the time of the last looked at,
/// the first time `until` less CACHE_BACK_MS; `?2` its rowid, the first time -1): those of that time after it, then those after that time
/// until `until` (`FILL_READ_ON`), each one seek of usage_at however many share a time (a row value's seek is not every
/// SQLite's: Node's reads it as a range of `at` alone).
export const FILL_READ_SAME = "SELECT rowid, at, session, subagent FROM usage INDEXED BY usage_at WHERE at = ?1 AND rowid > ?2 ORDER BY rowid LIMIT ?3";
export const FILL_READ_ON = "SELECT rowid, at, session, subagent FROM usage INDEXED BY usage_at WHERE at > ?1 AND at < ?2 ORDER BY at, rowid LIMIT ?3";
/// Whether a step has anything to do (`?1` the last quarter to let go of): the fill under way, a session noted or a
/// quarter past CACHE_KEEP_MS. None: no step takes the writer's lock for nothing (a station's own writes, as it starts
/// and as people ask, never wait on one).
export const STEP_OWED = `SELECT EXISTS (SELECT 1 FROM usage_cache_fill WHERE id = 1 AND done = 0)
  OR EXISTS (SELECT 1 FROM usage_cache_dirty)
  OR EXISTS (SELECT 1 FROM usage_cache_15m INDEXED BY usage_cache_15m_quarter WHERE quarter <= ?1) AS owed`;
/// The quarters past CACHE_KEEP_MS let go of, whole (`?1` the last quarter let go of).
export const OLD_QUARTERS = "DELETE FROM usage_cache_15m INDEXED BY usage_cache_15m_quarter WHERE quarter <= ?1";

const CACHE_SUMS = `SUM(c.calls) AS calls, SUM(c.total_in) AS total_in, SUM(c.cache_read) AS cache_read, SUM(c.cont) AS cont,
    SUM(c.drop_count) AS drop_count, SUM(c.drop_hot) AS drop_hot, SUM(c.drop_ttl) AS drop_ttl, SUM(c.drop_switch) AS drop_switch,
    SUM(c.expected_tok) AS expected_tok, SUM(c.lost_tok) AS lost_tok, SUM(c.lost_1h) AS lost_1h, SUM(c.lost_5m) AS lost_5m,
    SUM(c.lost_in) AS lost_in`;
/// The cache statistic by hour, account, runtime, model and speed from the quarter `?1` on: a range of
/// usage_cache_15m_quarter, the quarters before it left alone, those of the sessions `?2` names (a JSON array:
/// `dirtyCache`, made in memory instead, by name so a step making one meanwhile never counts it twice)
/// left out.
const NOT_NOTED = "c.session NOT IN (SELECT value FROM json_each(?2))";
export const CACHE_RAW_READ = `SELECT c.quarter, c.scope, c.session, c.profile, c.runtime, c.model, c.fast, c.calls, c.total_in, c.cache_read, c.cont, c.drop_count, c.drop_hot, c.drop_ttl, c.drop_switch, c.expected_tok, c.lost_tok, c.lost_1h, c.lost_5m, c.lost_in FROM usage_cache_15m c INDEXED BY usage_cache_15m_quarter WHERE c.quarter >= ?1 AND c.profile <> '' AND c.records > 0`;

export const CACHE_HOURS_READ = `SELECT (CASE WHEN c.quarter >= 0 THEN c.quarter / 4 ELSE (c.quarter - 3) / 4 END) AS at, c.scope,
    c.profile, c.runtime, c.model, c.fast, ${CACHE_SUMS}
  FROM usage_cache_15m c INDEXED BY usage_cache_15m_quarter WHERE c.quarter >= ?1 AND c.profile <> '' AND c.records > 0 AND ${NOT_NOTED}
  GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6`;
/// The same by quarter, profile-hours.ts SPEED_QUARTER_HOURS' quarters alone.
export const CACHE_QUARTERS_READ = `SELECT c.quarter AS at, c.scope, c.profile, c.runtime, c.model, c.fast, ${CACHE_SUMS}
  FROM usage_cache_15m c INDEXED BY usage_cache_15m_quarter WHERE c.quarter >= ?1 AND c.profile <> '' AND c.records > 0 AND ${NOT_NOTED}
  GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6`;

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
  const modelKeys = new Map<string, string>();
  const keyOf = (m: string) => {
    if (m === "") return "";
    let k = modelKeys.get(m);
    if (k === undefined) modelKeys.set(m, k = modelKey(m));
    return k;
  };
  let pKey = p === undefined ? "" : keyOf(p.model ?? "");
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
    const key = keyOf(model);
    if (p !== undefined && p.runtime === c.runtime && key !== "" && pKey === key) {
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
    pKey = key;
  }
  return [...out.values()];
}

/// The first quarter kept at `now` (ms): those up to the one before it are let go of.
export const keptFrom = (now: number): number => quarterOf(now - CACHE_KEEP_MS) + 1;

type DirtyPlan = { session: string; since_at: number | null; fill: number | null; kept_q: number | null; before: number };

/// The quarter a read makes a noted session from (`fromQuarter`: whole). Only added to since it was noted (`since_at`)
/// where the fill is done, its quarters before since_at's are as kept: each depends on its own calls and the one before
/// them alone. So from since_at's quarter on, those before it read as kept, unless a quarter from `fromQuarter` on with
/// a main call is not kept (let go of past CACHE_KEEP_MS): then whole, as a step would make it.
function dirtyFrom(db: DatabaseSync, d: DirtyPlan, fromQuarter: number): number {
  if (d.since_at === null || (d.fill !== null && d.fill !== 1)) return fromQuarter;
  const startQ = quarterOf(d.since_at);
  if (startQ <= fromQuarter) return fromQuarter;
  if (d.before === 0 || (d.kept_q !== null && d.kept_q <= fromQuarter)) return startQ;
  const until = d.kept_q === null ? startQ : Math.min(d.kept_q, startQ);
  return db.prepare(CALL_IN_RANGE).get(d.session, fromQuarter * QUARTER_MS, until * QUARTER_MS) === undefined ? startQ : fromQuarter;
}

/// What a read takes of the noted sessions: every one made in memory from the quarter `fromQuarter` on, and which they
/// are (`sessions`, as a JSON array for the read's `?2`): the quarters kept of those very sessions are not read, even
/// where a step made them again and let their note go meanwhile. A session only added to since it was noted is made
/// from its note's quarter on alone, its quarters before read as kept (`dirtyFrom`): the same rows a whole make gives.
export function dirtyCache(db: DatabaseSync, fromQuarter: number): { rows: CacheRow[]; sessions: string } {
  const noted: DirtyPlan[] = dirtyHas(db, "since_at") && dirtyHas(db, "rev")
    ? db.prepare(DIRTY_PLAN_READ).all(fromQuarter * QUARTER_MS) as DirtyPlan[]
    : (db.prepare(DIRTY_ALL_READ).all() as { session: string }[])
      .map((r) => ({ session: r.session, since_at: null, fill: null, kept_q: null, before: 1 }));
  const rows: CacheRow[] = [];
  for (const d of noted) {
    const session = d.session;
    const from = dirtyFrom(db, d, fromQuarter);
    if (from > fromQuarter && d.kept_q !== null && d.kept_q < from) {
      for (const k of db.prepare(KEPT_RANGE_READ).all(session, fromQuarter, from) as Record<string, number | string>[]) {
        rows.push({ scope: k.scope as string, quarter: k.quarter as number, session, profile: k.profile as string,
          runtime: k.runtime as string, model: k.model as string, fast: k.fast as number, m: CACHE_METRICS.map((m) => k[m] as number) });
      }
    }
    rows.push(...cacheOfSession(db, session, from * QUARTER_MS));
  }
  return { rows, sessions: JSON.stringify(noted.map((r) => r.session)) };
}

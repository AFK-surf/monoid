// A job's runs (`job_runs`): each time it woke its agent (`stillfail-job notify`) or said what came of it
// (`stillfail-job report`, `job_manage` `report`), when, and what came of it: `running` till the turn its notice was
// handed to ends, then `changed` (its agent posted, or ended `all_done`), `noop` (it went back to waiting saying
// nothing) or `failed` (the turn failed, was stopped or cut off); a report says it outright, and a turn's end never
// overrides one. What woke it (`trigger_text`) is kept for a job's own read alone (`GET /jobs/:id`), never in a chat's
// view. Its newest JOB_RUNS_KEEP a job are kept, and they go with their job. A run is bound to the one turn its notice
// was handed to (`bindJobRuns`, as of `bound_at`), settled only as that turn ends; a turn ending with no state hands
// them to the next (`inheritJobRuns`). The same statements and words as the Pion package `job_runs`, which the turns'
// own statements run in production (sessions_actors `actor_store.pion`); this store runs them where those do not.

import type { DatabaseSync } from "node:sqlite";

/// How many runs a job keeps.
export const JOB_RUNS_KEEP = 200;
/// How long a run's summary is at most (UTF-16 units), and one taken of a post or `all_done`.
export const JOB_RUN_SUMMARY_MOST = 200;
export const JOB_RUN_SAID_MOST = 160;
/// The outcomes a report may say.
export const JOB_RUN_OUTCOMES: readonly string[] = ["changed", "ok", "noop", "failed"];

/// Its table and indexes, a statement each (`JOB_RUNS_SCHEMA`, the same).
export const JOB_RUNS_SCHEMA: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS job_runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, trigger_kind TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', trigger_text TEXT NOT NULL DEFAULT '', turn_id TEXT, bound_at INTEGER, history_entry INTEGER, message_seq INTEGER, exit_code INTEGER)",
  "CREATE INDEX IF NOT EXISTS job_runs_by_job ON job_runs (job_id, started_at DESC)",
  "CREATE INDEX IF NOT EXISTS job_runs_by_turn ON job_runs (turn_id) WHERE turn_id IS NOT NULL AND outcome = 'running'",
  // (what each move back's stop of a schedule did here, by the `op` its asker keeps: `moveJobStopSaid`)
  "CREATE TABLE IF NOT EXISTS move_job_stops (op TEXT PRIMARY KEY, session_key TEXT NOT NULL, job_id TEXT NOT NULL, snapshot TEXT NOT NULL, created_at INTEGER NOT NULL)",
];

const has = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);

// With outcome fixed, the index returns pending wakes in rowid order. Never build it over a large history at open.
const JOB_RUNS_UNBOUND_INDEX =
  "CREATE INDEX IF NOT EXISTS job_runs_unbound ON job_runs (outcome) WHERE outcome = 'running' AND turn_id IS NULL";
const JOB_RUNS_UNBOUND_INLINE_CAP = 512;

/// Per-session schedules newest-first (`schedule_jobs_of`, `schedule_carried_of`, `schedules_stop_of_session_in_tx`).
/// Built inline at open only through 512 jobs; larger existing DBs build it once in background via ReadIndexBuilder.
export const JOBS_SCHEDULE_BY_SESSION_INDEX =
  "CREATE INDEX IF NOT EXISTS jobs_schedule_by_session ON jobs (session_key, started_at DESC) WHERE kind = 'schedule'";
const JOBS_SCHEDULE_BY_SESSION_INLINE_CAP = 512;

function installUnbound(db: DatabaseSync): void {
  const ready = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'job_runs_unbound'").get() !== undefined ||
    db.prepare("SELECT 1 FROM job_runs LIMIT 1 OFFSET ?").get(JOB_RUNS_UNBOUND_INLINE_CAP) !== undefined;
  if (ready()) return;
  if (db.isTransaction) return db.exec(JOB_RUNS_UNBOUND_INDEX);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!ready()) db.exec(JOB_RUNS_UNBOUND_INDEX);
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

function installScheduleBySession(db: DatabaseSync): void {
  if (!has(db, "jobs", "started_at")) return;
  const ready = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'jobs_schedule_by_session'").get() !== undefined ||
    db.prepare("SELECT 1 FROM jobs LIMIT 1 OFFSET ?").get(JOBS_SCHEDULE_BY_SESSION_INLINE_CAP) !== undefined;
  if (ready()) return;
  if (db.isTransaction) return db.exec(JOBS_SCHEDULE_BY_SESSION_INDEX);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!ready()) db.exec(JOBS_SCHEDULE_BY_SESSION_INDEX);
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

/// The table, its indexes, and the job's own `kind`, `summary` and how many runs it had in all (`run_count`: its runs
/// kept are its newest JOB_RUNS_KEEP alone), and its schedule (`schedule_json`, `prompt`, `paused`, `next_run_at`,
/// `last_slot`, `jobs_schedule_due`) (a store from before has none of them).
export function installJobRuns(db: DatabaseSync): void {
  for (const s of JOB_RUNS_SCHEMA) db.exec(s);
  if (!has(db, "job_runs", "bound_at")) db.exec("ALTER TABLE job_runs ADD COLUMN bound_at INTEGER");
  if (!has(db, "jobs", "kind")) db.exec("ALTER TABLE jobs ADD COLUMN kind TEXT");
  if (!has(db, "jobs", "summary")) db.exec("ALTER TABLE jobs ADD COLUMN summary TEXT");
  if (!has(db, "jobs", "run_count")) db.exec("ALTER TABLE jobs ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0");
  // (a job's own schedule: job-schedule.ts)
  if (!has(db, "jobs", "schedule_json")) db.exec("ALTER TABLE jobs ADD COLUMN schedule_json TEXT");
  if (!has(db, "jobs", "prompt")) db.exec("ALTER TABLE jobs ADD COLUMN prompt TEXT");
  if (!has(db, "jobs", "paused")) db.exec("ALTER TABLE jobs ADD COLUMN paused INTEGER NOT NULL DEFAULT 0");
  if (!has(db, "jobs", "next_run_at")) db.exec("ALTER TABLE jobs ADD COLUMN next_run_at INTEGER");
  if (!has(db, "jobs", "last_slot")) db.exec("ALTER TABLE jobs ADD COLUMN last_slot TEXT");
  if (!has(db, "jobs", "move_lease")) db.exec("ALTER TABLE jobs ADD COLUMN move_lease TEXT");
  db.exec(JOBS_DUE_INDEX);
  db.exec(JOBS_PAUSED_INDEX);
  installUnbound(db);
  installScheduleBySession(db);
}

/// The index the station's one timer for schedules reads the next due by (`JOBS_DUE_INDEX`), and that read.
export const JOBS_DUE_INDEX =
  "CREATE INDEX IF NOT EXISTS jobs_schedule_due ON jobs (next_run_at) WHERE kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at IS NOT NULL";
/// The index a chat's paused schedules are counted by (`JOBS_PAUSED_INDEX`).
export const JOBS_PAUSED_INDEX = "CREATE INDEX IF NOT EXISTS jobs_schedule_paused ON jobs (session_key) WHERE kind = 'schedule' AND state = 'paused'";
export const JOBS_NEXT_DUE =
  "SELECT MIN(next_run_at) AS at FROM jobs INDEXED BY jobs_schedule_due WHERE kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at IS NOT NULL";

export const JOB_RUN_OPEN =
  "INSERT INTO job_runs (id, job_id, trigger_kind, started_at, ended_at, outcome, summary, trigger_text) VALUES (lower(hex(randomblob(8))), ?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING id";
export const JOB_RUN_COUNTED = "UPDATE jobs SET run_count = run_count + 1 WHERE id = ?1";
export const JOB_RUNS_TRIM =
  "DELETE FROM job_runs WHERE job_id = ?1 AND id NOT IN (SELECT id FROM job_runs INDEXED BY job_runs_by_job WHERE job_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT ?2)";
export const JOB_RUN_SETTLE =
  "UPDATE job_runs SET outcome = ?2, summary = ?3, message_seq = ?4, ended_at = ?5 WHERE id = ?1 AND outcome = 'running'";
const SESSION_THREADS = "SELECT thread FROM thread_sessions WHERE session = ?1 AND left_at IS NULL ORDER BY thread DESC LIMIT ?2";
// Probe for up to 17 agent posts. With 1 to 16, sort only those in the last POSTS_READ entries
// by n (the clock can go back). The offset gives the oldest allowed n, or accepts every n in a
// shorter thread. Recheck legacy times against the entry because a proposed time can be stale.
// With more posts or no index, walk the window newest first and stop at the first match. Each
// LIMIT skips its branch before opening the window. Fetch large text only after checking authors.
const POST_INDEXED =
  "SELECT n, at, text FROM (SELECT c.n AS n, c.at AS at, e.text AS text FROM (SELECT e.rowid AS rid, e.n AS n, e.at AS at FROM entries e INDEXED BY entries_agent_at WHERE e.thread = ?1 AND e.kind = 'message' AND e.author_kind = 'agent' AND e.at >= ?3 AND e.author = ?2 AND e.n >= COALESCE((SELECT n FROM entries WHERE thread = ?1 ORDER BY n DESC LIMIT 1 OFFSET ?4), e.n) ORDER BY e.n DESC LIMIT CASE WHEN NOT EXISTS (SELECT 1 FROM entries p INDEXED BY entries_agent_at WHERE p.thread = ?1 AND p.kind = 'message' AND p.author_kind = 'agent' AND p.at >= ?3 LIMIT 1 OFFSET 16) THEN ?5 ELSE 0 END) c CROSS JOIN entries e ON e.rowid = c.rid WHERE trim(COALESCE(e.text, '')) != '' LIMIT 1) UNION ALL SELECT n, at, text FROM (SELECT w.n AS n, e.at AS at, e.text AS text FROM (SELECT rowid AS rid, n, kind, author_kind, author FROM entries WHERE thread = ?1 ORDER BY n DESC LIMIT CASE WHEN EXISTS (SELECT 1 FROM entries p INDEXED BY entries_agent_at WHERE p.thread = ?1 AND p.kind = 'message' AND p.author_kind = 'agent' AND p.at >= ?3 LIMIT 1 OFFSET 16) THEN ?5 ELSE 0 END) w CROSS JOIN entries e ON e.rowid = w.rid WHERE w.kind = 'message' AND w.author_kind = 'agent' AND w.author = ?2 AND e.at >= ?3 AND trim(COALESCE(e.text, '')) != '' LIMIT 1) LIMIT 1";
const POST_LEGACY =
  "WITH probe(n) AS MATERIALIZED (SELECT n FROM (SELECT s.n AS n FROM legacy_agent_build s WHERE s.thread = ?1 AND s.at >= ?3 AND NOT EXISTS (SELECT 1 FROM legacy_agent_dirty d WHERE d.thread = s.thread AND d.n = s.n) UNION SELECT t.n AS n FROM legacy_agent_times t WHERE t.thread = ?1 AND t.at >= ?3) LIMIT 17) SELECT n, at, text FROM (SELECT c.n AS n, e.at AS at, e.text AS text FROM (SELECT e.rowid AS rid, e.n AS n FROM probe p CROSS JOIN entries e ON e.thread = ?1 AND e.n = p.n WHERE e.kind = 'message' AND e.author_kind = 'agent' AND e.author = ?2 AND e.n >= COALESCE((SELECT n FROM entries WHERE thread = ?1 ORDER BY n DESC LIMIT 1 OFFSET ?4), e.n) ORDER BY e.n DESC LIMIT CASE WHEN (SELECT count(*) FROM probe) BETWEEN 1 AND 16 THEN ?5 ELSE 0 END) c CROSS JOIN entries e ON e.rowid = c.rid WHERE e.at >= ?3 AND trim(COALESCE(e.text, '')) != '' LIMIT 1) UNION ALL SELECT n, at, text FROM (SELECT w.n AS n, e.at AS at, e.text AS text FROM (SELECT rowid AS rid, n, kind, author_kind, author FROM entries WHERE thread = ?1 ORDER BY n DESC LIMIT CASE WHEN (SELECT count(*) FROM probe) > 16 THEN ?5 ELSE 0 END) w CROSS JOIN entries e ON e.rowid = w.rid WHERE w.kind = 'message' AND w.author_kind = 'agent' AND w.author = ?2 AND e.at >= ?3 AND trim(COALESCE(e.text, '')) != '' LIMIT 1) LIMIT 1";
const POST_WINDOW =
  "SELECT w.n, e.at, e.text FROM (SELECT rowid AS rid, n, kind, author_kind, author FROM entries WHERE thread = ?1 ORDER BY n DESC LIMIT ?4) w CROSS JOIN entries e ON e.rowid = w.rid WHERE w.kind = 'message' AND w.author_kind = 'agent' AND w.author = ?2 AND e.at >= ?3 AND trim(COALESCE(e.text, '')) != '' LIMIT 1";

function postQuery(db: DatabaseSync): string {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE (type = 'index' AND name = 'entries_agent_at') OR (type = 'table' AND name = 'legacy_agent_meta')").all().map((r) => r.name);
  if (names.includes("entries_agent_at")) return POST_INDEXED;
  if (names.includes("legacy_agent_meta") && db.prepare("SELECT 1 FROM legacy_agent_meta WHERE id = 1 AND version = 1 AND scanned = 1 LIMIT 1").get()) return POST_LEGACY;
  return POST_WINDOW;
}

/// How many of a session's threads, newest first, its runs' posts are looked for in (its home thread besides), and how
/// far back in each (job_runs' THREADS_READ, POSTS_READ).
const THREADS_READ = 64;
const POSTS_READ = 400;

/// A run of job `jobId` begun at `at` by `trigger`, what woke it `text`, counted with the job's; its newest
/// JOB_RUNS_KEEP kept. Its id.
export function openJobRun(
  db: DatabaseSync,
  jobId: string,
  trigger: string,
  at: number,
  text: string,
  outcome = "running",
  summary = "",
  endedAt: number | null = null,
): string {
  const r = db.prepare(JOB_RUN_OPEN).get(jobId, trigger, at, endedAt, outcome, summary, text) as { id: string } | undefined;
  db.prepare(JOB_RUN_COUNTED).run(jobId);
  db.prepare(JOB_RUNS_TRIM).run(jobId, JOB_RUNS_KEEP);
  return r?.id ?? "";
}

/// Runs `runs`, still under way, handed to turn `turn` at `at`: bound to it as of the latest of when each began, when
/// the turn did and when it was handed, so nothing its agent said before it had it is its (job_runs `job_runs_bind_turn`).
export function bindJobRuns(db: DatabaseSync, runs: readonly string[], turn: string, at: number): void {
  if (turn === "") return;
  const bind = db.prepare("UPDATE job_runs SET turn_id = ?2, bound_at = MAX(started_at, COALESCE((SELECT t.started_at FROM turns t WHERE t.id = ?2), started_at), ?3) WHERE id = ?1 AND outcome = 'running'");
  for (const id of runs) if (id !== "") bind.run(id, turn, at);
}

/// Runs `runs` turn `turn` was handed and never read, handed back to wait for the next: bound to none again and under
/// way, what its end said of them, if it ended, taken back (`job_runs_unbind`). The jobs whose runs were, each once.
export function unbindJobRuns(db: DatabaseSync, runs: readonly string[], turn: string): string[] {
  const unbind = db.prepare("UPDATE job_runs SET turn_id = NULL, bound_at = NULL, outcome = 'running', summary = '', ended_at = NULL, message_seq = NULL WHERE id = ?1 AND turn_id = ?2 AND bound_at IS NOT NULL RETURNING job_id");
  const jobs: string[] = [];
  for (const id of runs) {
    if (id === "") continue;
    for (const r of unbind.all(id, turn) as { job_id: string }[]) if (!jobs.includes(r.job_id)) jobs.push(r.job_id);
  }
  return jobs;
}

/// Runs `runs`, under way and handed to no turn, whose notices a stop took before any turn began: failed, `why`
/// (`job_runs_stopped`).
export function stopJobRuns(db: DatabaseSync, runs: readonly string[], why: string, now: number): void {
  const stop = db.prepare("UPDATE job_runs SET outcome = 'failed', summary = ?2, ended_at = ?3 WHERE id = ?1 AND turn_id IS NULL AND outcome = 'running'");
  for (const id of runs) if (id !== "") stop.run(id, why, now);
}

/// Turn `turn` of session `key`, of `kind`, begins: the runs a turn of it before took and ended without settling are
/// its now, as of when they were first taken; a title's turn takes none (`job_runs_inherit`).
export function inheritJobRuns(db: DatabaseSync, key: string, turn: string, kind: string): void {
  if (kind === "title") return;
  db.prepare(
    "UPDATE job_runs SET turn_id = ?1 WHERE turn_id IS NOT NULL AND outcome = 'running' AND turn_id != ?1 AND EXISTS (SELECT 1 FROM turns t WHERE t.id = job_runs.turn_id AND t.session_key = ?2 AND t.ended_at IS NOT NULL)",
  ).run(turn, key);
}

/// What came of the runs turn `turn` took as it ends `outcome` (`job_runs_turn_ended`): one that failed, was stopped or
/// cut off, `failed` with why; one saying a state, `changed` with what its agent posted since each was taken (its place
/// where it is in the session's own chat) or its `all_done`, else `noop`; one saying none, nothing (the next takes
/// them). The jobs whose runs were settled, each once.
export function jobRunsTurnEnded(db: DatabaseSync, turn: string, outcome: string, detail: string | null, declared: string | null, now: number): string[] {
  const error = outcome === "failed" ? (detail !== null && detail !== "" ? detail : "failed") : outcome === "aborted" ? abortedWords(detail) : null;
  if (error === null && declared === null) return [];
  const open = db.prepare("SELECT id, job_id, COALESCE(bound_at, started_at) AS since FROM job_runs INDEXED BY job_runs_by_turn WHERE turn_id = ?1 AND outcome = 'running'").all(turn) as { id: string; job_id: string; since: number }[];
  if (open.length === 0) return [];
  const row = db.prepare("SELECT session_key, need FROM turns WHERE id = ?1").get(turn) as { session_key: string; need: string | null } | undefined;
  const key = row?.session_key ?? "";
  const said = new Map<number, [string, string, number | null]>();
  const jobs: string[] = [];
  const settle = db.prepare(JOB_RUN_SETTLE);
  for (const r of open) {
    const since = Number(r.since);
    let what = said.get(since);
    if (what === undefined) {
      if (error !== null) what = ["failed", jobRunSummaryOf(error, JOB_RUN_SUMMARY_MOST), null];
      else {
        const post = newestPostSince(db, key, since);
        if (post !== null) what = ["changed", jobRunSummaryOf(post.text, JOB_RUN_SAID_MOST), post.seq];
        else if (declared === "all_done" || declared === "final") what = ["changed", jobRunSummaryOf(row?.need ?? "", JOB_RUN_SAID_MOST), null];
        else what = ["noop", "", null];
      }
      said.set(since, what);
    }
    const changed = Number(settle.run(r.id, what[0], what[1], what[2], now).changes);
    if (changed > 0 && !jobs.includes(r.job_id)) jobs.push(r.job_id);
  }
  return jobs;
}

function abortedWords(detail: string | null): string {
  if (detail !== null && detail.startsWith("other: ")) return detail.slice("other: ".length);
  if (detail !== null && detail !== "" && detail !== "user") return detail;
  return "stopped";
}

/// The turns of session `key` a restart cut off as of `at` (`endCutOff`): the runs they took, failed.
export function jobRunsCutOff(db: DatabaseSync, key: string, at: number, now: number): string[] {
  const jobs: string[] = [];
  const cut = db.prepare("SELECT id FROM turns WHERE session_key = ?1 AND ended_at = ?2 AND outcome = 'aborted' AND detail = 'other: cut off by restart'").all(key, at) as { id: string }[];
  for (const t of cut) for (const j of jobRunsTurnEnded(db, t.id, "aborted", "other: cut off by restart", null, now)) if (!jobs.includes(j)) jobs.push(j);
  return jobs;
}

/// What session `key`'s agent last posted with words at or after `since`, in a thread it is in (its newest THREADS_READ
/// and its home thread, each by its newest POSTS_READ entries): its words, and its place where it is in the session's
/// own chat (its home thread), else none (`newest_post_since`).
function newestPostSince(db: DatabaseSync, key: string, since: number): { text: string; seq: number | null } | null {
  const home = (db.prepare("SELECT id FROM threads WHERE home = ?1 LIMIT 1").get(key) as { id: number } | undefined)?.id;
  const threads = (db.prepare(SESSION_THREADS).all(key, THREADS_READ) as { thread: number }[]).map((t) => Number(t.thread));
  if (home !== undefined && !threads.includes(Number(home))) threads.push(Number(home));
  if (threads.length === 0) return null;
  const sql = postQuery(db);
  const post = db.prepare(sql);
  const limits = sql === POST_WINDOW ? [POSTS_READ] : [POSTS_READ - 1, POSTS_READ];
  let best: { at: number; text: string } | null = null;
  let seq: number | null = null;
  for (const thread of threads) {
    const r = post.get(thread, key, since, ...limits) as { n: number; at: number; text: string } | undefined;
    if (r === undefined) continue;
    if (thread === Number(home)) seq = Number(r.n);
    if (best === null || Number(r.at) > best.at) best = { at: Number(r.at), text: r.text };
  }
  return best !== null ? { text: best.text, seq } : null;
}

/// What job `jobId` said came of its run, ended now (`job_run_report_in_tx`): an agent's settles a run its own turn
/// took (the session's turn under way), else one another took; the job's own (`cli`) one a turn took, else its one
/// run under way where no turn took any. A run no turn was handed yet is never settled by it: a run of its own instead.
/// False where the job is not there.
export function reportJobRun(db: DatabaseSync, jobId: string, outcome: string, summary: string, now: number, cli = false): boolean {
  const job = db.prepare("SELECT session_key FROM jobs WHERE id = ?1").get(jobId) as { session_key: string } | undefined;
  if (job === undefined) return false;
  const said = jobRunSummaryOf(summary, JOB_RUN_SUMMARY_MOST);
  let pick: string | undefined;
  if (!cli) {
    pick = (db.prepare(
      "SELECT r.id FROM job_runs r INDEXED BY job_runs_by_job WHERE r.job_id = ?1 AND r.outcome = 'running' AND r.turn_id = (SELECT id FROM turns WHERE session_key = ?2 AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1) ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1",
    ).get(jobId, job.session_key) as { id: string } | undefined)?.id;
  }
  pick ??= (db.prepare("SELECT id FROM job_runs INDEXED BY job_runs_by_job WHERE job_id = ?1 AND outcome = 'running' AND turn_id IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1").get(jobId) as { id: string } | undefined)?.id;
  if (pick === undefined && cli) {
    const open = db.prepare("SELECT id FROM job_runs INDEXED BY job_runs_by_job WHERE job_id = ?1 AND outcome = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 2").all(jobId) as { id: string }[];
    if (open.length === 1) pick = open[0].id;
  }
  if (pick !== undefined) {
    const changed = db.prepare("UPDATE job_runs SET outcome = ?2, summary = ?3, ended_at = COALESCE(ended_at, ?4), bound_at = NULL WHERE id = ?1 AND outcome = 'running'").run(pick, outcome, said, now);
    if (Number(changed.changes) > 0) return true;
  }
  openJobRun(db, jobId, "report", now, "", outcome, said, now);
  return true;
}

/// Job `jobId`'s own summary (what a person reads it is for), "" none. False where the job is not there.
export function setJobSummary(db: DatabaseSync, jobId: string, summary: string): boolean {
  const said = jobRunSummaryOf(summary, JOB_RUN_SAID_MOST);
  return Number(db.prepare("UPDATE jobs SET summary = ?2 WHERE id = ?1").run(jobId, said === "" ? null : said).changes) > 0;
}

/// A person's line of `text` (a post, a failure, a report): its marks of Markdown taken off, its first line with words,
/// up to its first sentence's end, at most `most` UTF-16 units (cut with "…").
export function jobRunSummaryOf(text: string, most: number): string {
  let line = "";
  for (const raw of text.split("\n")) {
    const plain = unmarked(raw);
    if (plain !== "") {
      line = plain;
      break;
    }
  }
  const cut = firstSentence(line);
  if (cut.length <= most) return cut;
  let end = most - 1;
  // (never half a surrogate pair)
  const c = cut.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return cut.slice(0, end).trim() + "…";
}

function unmarked(raw: string): string {
  let s = raw.trim();
  let again = true;
  while (again) {
    again = false;
    for (const lead of ["#", ">", "- ", "* ", "+ "]) {
      if (s.startsWith(lead)) {
        s = s.slice(lead.length).trim();
        again = true;
      }
    }
  }
  s = s.replaceAll("**", "").replaceAll("__", "").replaceAll("`", "");
  return s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
}

/// The marks a sentence ends with, where a summary is cut.
const SENTENCE_ENDS = [
  "。", // non-ui: a sentence's end, where a summary is cut
  "！", // non-ui: a sentence's end, where a summary is cut
  "？", // non-ui: a sentence's end, where a summary is cut
  ". ",
  "! ",
  "? ",
];

function firstSentence(line: string): string {
  let end = -1;
  for (const mark of SENTENCE_ENDS) {
    const at = line.indexOf(mark);
    if (at >= 0) {
      const stop = at + 1;
      if (end < 0 || stop < end) end = stop;
    }
  }
  return end >= 0 ? line.slice(0, end) : line;
}

// ── a job's own schedule (job_runs `schedule_store.pion`: the same statements) ──

/// How many due schedules one look fires at most (`SCHEDULES_FIRED_MOST`).
export const SCHEDULES_FIRED_MOST = 32;

/// What a fire (or a run asked by hand) started (`ScheduleFired`).
export type ScheduleFired = { jobId: string; session: string; name: string; mode: "wake" | "command"; prompt: string; command: string; runId: string; manual: boolean };

// A once's last fire: a wake's job over at once; a command's left running till its command ends (`ONCE_OVER`).
const ONCE_OVER = "state = CASE WHEN COALESCE(command, '') = '' THEN 'exited' ELSE state END, ended_at = CASE WHEN COALESCE(command, '') = '' THEN ?4 ELSE ended_at END, exit_code = CASE WHEN COALESCE(command, '') = '' THEN 0 ELSE exit_code END";

// Whether a once fired at its own time: the slot of its `atMs` taken (one of a schedule it had before is not).
const ONCE_FIRED = "COALESCE(last_slot = CAST(json_extract(schedule_json, '$.atMs') AS TEXT), 0)";

// A once's command run for its time (fired: the slot of its own time taken, no next) ended `?2`: its job over with it, in the write
// that settles its run, paused meanwhile or not (`ONCE_SETTLE`).
const ONCE_SETTLE = "UPDATE jobs SET state = 'exited', ended_at = ?3, exit_code = ?2, paused = 0 WHERE id = ?1 AND kind = 'schedule' AND state IN ('running', 'paused') AND next_run_at IS NULL AND json_extract(schedule_json, '$.type') = 'once' AND last_slot = CAST(json_extract(schedule_json, '$.atMs') AS TEXT)";
// (only a run its time fired, never one asked by hand)
const RUN_JOB = "SELECT job_id FROM job_runs WHERE id = ?1 AND trigger_kind = 'schedule'";
function onceSettle(db: DatabaseSync, runId: string, exitCode: number, now: number): void {
  const r = db.prepare(RUN_JOB).get(runId) as { job_id: string } | undefined;
  if (r !== undefined) db.prepare(ONCE_SETTLE).run(r.job_id, exitCode, now);
}

const FIRED_COLUMNS = "id, session_key, name, COALESCE(command, '') AS command, COALESCE(prompt, '') AS prompt, COALESCE(schedule_json, '') AS schedule_json";
type FiredRow = { id: string; session_key: string; name: string; command: string; prompt: string };
const firedOf = (r: FiredRow, runId: string, manual: boolean): ScheduleFired => ({
  jobId: r.id, session: r.session_key, name: r.name, mode: r.command.trim() === "" ? "wake" : "command", prompt: r.prompt, command: r.command, runId, manual,
});
const optText = (s: string): string | null => (s === "" ? null : s);

/// How many jobs a chat may have up at once, its schedules (paused ones too) among them (`JOBS_HELD_MOST`).
export const JOBS_HELD_MOST = 20;

/// How many paused schedules session `session` has, counted at most JOBS_HELD_MOST (`schedules_paused_of`): what a
/// chat's jobs up count beside its running ones (store.ts `jobsHeldFull`), a pause making no room.
export const SESSION_PAUSED_SCHEDULE_SQL = "SELECT 1 FROM jobs INDEXED BY jobs_schedule_paused WHERE session_key = ?1 AND kind = 'schedule' AND state = 'paused' LIMIT 1";

export function preparePausedSchedule(db: DatabaseSync) {
  try {
    return db.prepare(SESSION_PAUSED_SCHEDULE_SQL);
  } catch (error) {
    // A reader can still be on the schema from before schedules.
    if (error instanceof Error && /no such index: jobs_schedule_paused|no such column: kind/.test(error.message)) return null;
    throw error;
  }
}

export function sessionHasPausedSchedule(db: DatabaseSync, session: string): boolean {
  return preparePausedSchedule(db)?.get(session) !== undefined;
}

export function schedulesPausedOf(db: DatabaseSync, session: string): number {
  const r = db.prepare(SCHEDULES_PAUSED_SQL).get(session, JOBS_HELD_MOST) as { n: number };
  return Number(r.n);
}
export const SCHEDULES_PAUSED_SQL = "SELECT COUNT(*) AS n FROM (SELECT 1 FROM jobs INDEXED BY jobs_schedule_paused WHERE session_key = ?1 AND kind = 'schedule' AND state = 'paused' LIMIT ?2)";

/// Job `jobId` (its row kept already) made a schedule (`schedule_set_in_tx`).
export function setSchedule(db: DatabaseSync, jobId: string, specJson: string, prompt: string, nextRunAt: number | null): boolean {
  return Number(db.prepare("UPDATE jobs SET kind = 'schedule', schedule_json = ?2, prompt = ?3, paused = 0, next_run_at = ?4, watch = 1 WHERE id = ?1").run(jobId, specJson, optText(prompt), nextRunAt).changes) > 0;
}

/// Schedule `jobId` over, exited 0, no next run (`schedule_over_in_tx`: a once whose time passed on a move's way).
export function scheduleOver(db: DatabaseSync, jobId: string, now: number): boolean {
  return Number(db.prepare("UPDATE jobs SET state = 'exited', ended_at = ?2, exit_code = 0, next_run_at = NULL WHERE id = ?1 AND kind = 'schedule' AND state = 'running'").run(jobId, now).changes) > 0;
}

/// Schedule `jobId` paused (`schedule_pause_in_tx`).
export function pauseSchedule(db: DatabaseSync, jobId: string): boolean {
  return Number(db.prepare("UPDATE jobs SET state = 'paused', watch = 0, paused = 1, next_run_at = NULL WHERE id = ?1 AND kind = 'schedule' AND state = 'running'").run(jobId).changes) > 0;
}

/// Schedule `jobId` going on, next at `nextRunAt` (`schedule_resume_in_tx`). With none: a once fired already goes on
/// running till its command's end settles it (its code kept); one whose time passed unfired is over, exited 0.
export function resumeSchedule(db: DatabaseSync, jobId: string, nextRunAt: number | null, now: number): boolean {
  const r = nextRunAt !== null
    ? db.prepare("UPDATE jobs SET state = 'running', watch = 1, paused = 0, next_run_at = ?2 WHERE id = ?1 AND kind = 'schedule' AND state = 'paused'").run(jobId, nextRunAt)
    : db.prepare(`UPDATE jobs SET state = CASE WHEN ${ONCE_FIRED} THEN 'running' ELSE 'exited' END, watch = CASE WHEN ${ONCE_FIRED} THEN 1 ELSE watch END, paused = 0, next_run_at = NULL, ended_at = CASE WHEN ${ONCE_FIRED} THEN ended_at ELSE ?2 END, exit_code = CASE WHEN ${ONCE_FIRED} THEN exit_code ELSE 0 END WHERE id = ?1 AND kind = 'schedule' AND state = 'paused'`).run(jobId, now);
  return Number(r.changes) > 0;
}

/// Schedule `jobId` with a new schedule, prompt or both (`schedule_update_in_tx`).
export function updateSchedule(db: DatabaseSync, jobId: string, specJson: string | null, prompt: string | null, nextRunAt: number | null): boolean {
  let n = 0;
  if (specJson !== null) {
    // (a new rule's slots are its own: the last of the one before let go; the same rule in another zone keeps it, a
    // once fired keeping its own time's)
    n += Number(db.prepare("UPDATE jobs SET last_slot = CASE WHEN json_remove(schedule_json, '$.tz') = json_remove(?2, '$.tz') THEN last_slot ELSE NULL END, schedule_json = ?2, next_run_at = CASE WHEN state = 'running' THEN ?3 ELSE NULL END WHERE id = ?1 AND kind = 'schedule' AND state IN ('running', 'paused')").run(jobId, specJson, nextRunAt).changes);
  }
  if (prompt !== null) n += Number(db.prepare("UPDATE jobs SET prompt = ?2 WHERE id = ?1 AND kind = 'schedule' AND state IN ('running', 'paused')").run(jobId, optText(prompt)).changes);
  return n > 0;
}

/// Schedule `jobId` stopped (`schedule_stop_in_tx`).
export function stopSchedule(db: DatabaseSync, jobId: string, now: number): boolean {
  return Number(db.prepare("UPDATE jobs SET state = 'stopped', ended_at = ?2, paused = 0, next_run_at = NULL WHERE id = ?1 AND kind = 'schedule' AND state IN ('running', 'paused')").run(jobId, now).changes) > 0;
}

/// The schedules of session `session` stopped (`schedules_stop_of_session_in_tx`): the ids stopped.
export function stopSchedulesOf(db: DatabaseSync, session: string, now: number): string[] {
  return (db.prepare("UPDATE jobs SET state = 'stopped', ended_at = ?2, paused = 0, next_run_at = NULL WHERE session_key = ?1 AND kind = 'schedule' AND state IN ('running', 'paused') RETURNING id").all(session, now) as { id: string }[]).map((r) => r.id);
}

/// When the next running schedule is due (`schedule_next_due`; null: none is).
export function scheduleNextDue(db: DatabaseSync): number | null {
  const r = db.prepare(JOBS_NEXT_DUE).get() as { at: number | null } | undefined;
  return r?.at ?? null;
}

/// The running schedules due by `now` (`schedules_due`), a page at a time after `after` (their order: when due, then
/// as kept).
export function schedulesDue(db: DatabaseSync, now: number, after: { at: number; row: number } | null = null): { jobId: string; nextRunAt: number; specJson: string; row: number }[] {
  return (db.prepare("SELECT id, rowid AS row, next_run_at, COALESCE(schedule_json, '') AS schedule_json FROM jobs INDEXED BY jobs_schedule_due WHERE kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at IS NOT NULL AND next_run_at <= ?1 AND (next_run_at > ?2 OR (next_run_at = ?2 AND rowid > ?3)) ORDER BY next_run_at, rowid LIMIT ?4").all(now, after?.at ?? -1, after?.row ?? -1, SCHEDULES_FIRED_MOST) as { id: string; row: number; next_run_at: number; schedule_json: string }[])
    .map((r) => ({ jobId: r.id, nextRunAt: Number(r.next_run_at), specJson: r.schedule_json, row: Number(r.row) }));
}

/// Schedule `jobId` due as of `dueAt` fired for `slot` (`schedule_fire_in_tx`): null where it was taken or changed.
export function fireSchedule(db: DatabaseSync, jobId: string, dueAt: number, slot: string, next: number | null, now: number): ScheduleFired | null {
  const took = (next !== null
    ? db.prepare(`UPDATE jobs SET last_slot = ?2, next_run_at = ?5 WHERE id = ?1 AND kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at = ?3 AND next_run_at <= ?4 AND COALESCE(last_slot, '') <> ?2 RETURNING ${FIRED_COLUMNS}`).all(jobId, slot, dueAt, now, next)
    : db.prepare(`UPDATE jobs SET last_slot = ?2, next_run_at = NULL, ${ONCE_OVER} WHERE id = ?1 AND kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at = ?3 AND next_run_at <= ?4 AND COALESCE(last_slot, '') <> ?2 RETURNING ${FIRED_COLUMNS}`).all(jobId, slot, dueAt, now)) as FiredRow[];
  if (took.length === 0) {
    // (its slot taken already, as a clock set back or a move bringing it says: on to its next, never due again at once)
    if (next !== null) db.prepare("UPDATE jobs SET next_run_at = ?4 WHERE id = ?1 AND kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at = ?3 AND last_slot = ?2").run(jobId, slot, dueAt, next);
    else db.prepare(`UPDATE jobs SET next_run_at = NULL, ${ONCE_OVER} WHERE id = ?1 AND kind = 'schedule' AND state = 'running' AND paused = 0 AND next_run_at = ?3 AND last_slot = ?2`).run(jobId, slot, dueAt, now);
    return null;
  }
  const fired = firedOf(took[0], "", false);
  return { ...fired, runId: openJobRun(db, jobId, "schedule", now, fired.prompt) };
}

/// A due schedule whose next run cannot be read any more: its next run let go (`schedule_unreadable_in_tx`).
export function scheduleUnreadable(db: DatabaseSync, jobId: string): void {
  db.prepare("UPDATE jobs SET next_run_at = NULL WHERE id = ?1 AND kind = 'schedule' AND state = 'running'").run(jobId);
}

/// Schedule `jobId` run once now by hand (`schedule_trigger_in_tx`): null where it is no schedule running or paused.
export function triggerSchedule(db: DatabaseSync, jobId: string, now: number): ScheduleFired | null {
  const r = db.prepare(`SELECT ${FIRED_COLUMNS} FROM jobs WHERE id = ?1 AND kind = 'schedule' AND state IN ('running', 'paused')`).get(jobId) as FiredRow | undefined;
  if (r === undefined) return null;
  const fired = firedOf(r, "", true);
  return { ...fired, runId: openJobRun(db, jobId, "manual", now, fired.prompt) };
}

/// Run `runId` of a schedule's command ended `exitCode` (`schedule_run_exited_in_tx`), unless a report said first; a
/// once's job over with it in the same write.
export function scheduleRunExited(db: DatabaseSync, runId: string, exitCode: number, summary: string, now: number): boolean {
  const n = Number(db.prepare("UPDATE job_runs SET outcome = ?2, summary = ?3, exit_code = ?4, ended_at = ?5 WHERE id = ?1 AND outcome = 'running'").run(runId, exitCode === 0 ? "ok" : "failed", jobRunSummaryOf(summary, JOB_RUN_SUMMARY_MOST), exitCode, now).changes);
  if (n === 0) db.prepare("UPDATE job_runs SET exit_code = COALESCE(exit_code, ?2) WHERE id = ?1").run(runId, exitCode);
  onceSettle(db, runId, exitCode, now);
  return n > 0;
}

/// Run `runId` of a schedule's command with a prompt ended 0 (`schedule_run_waking_in_tx`): its agent to be woken, the
/// run left `running` for the turn it wakes, its code kept so a restart before that tells it again
/// (`scheduleWakesUntold`); a once's job over with it in the same write.
export function scheduleRunWaking(db: DatabaseSync, runId: string, now: number): void {
  db.prepare("UPDATE job_runs SET exit_code = 0 WHERE id = ?1 AND outcome = 'running'").run(runId);
  onceSettle(db, runId, 0, now);
}

/// Run `runId` of a schedule's command not started (`schedule_run_skipped_in_tx`): a once's job over with it (1 a
/// failed start, 0 one skipped).
export function scheduleRunSkipped(db: DatabaseSync, runId: string, outcome: string, summary: string, now: number): void {
  db.prepare("UPDATE job_runs SET outcome = ?2, summary = ?3, ended_at = ?4 WHERE id = ?1 AND outcome = 'running'").run(runId, outcome, jobRunSummaryOf(summary, JOB_RUN_SUMMARY_MOST), now);
  // (a once's own time skipped as a run asked by hand was under way: over, never left running with no time to come)
  onceSettle(db, runId, outcome === "failed" ? 1 : 0, now);
}

export const SCHEDULE_CUT_OFF_SQL =
  "UPDATE job_runs SET outcome = 'failed', summary = 'cut off by restart', ended_at = ?1 WHERE outcome = 'running' AND turn_id IS NULL AND exit_code IS NULL AND trigger_kind IN ('schedule', 'manual') AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = job_runs.job_id AND j.kind = 'schedule' AND COALESCE(j.command, '') <> '') RETURNING job_id, trigger_kind";

/// The runs of schedules' commands a restart cut off, their command not ended (a 0 with a prompt waits to be told:
/// `scheduleWakesUntold`): failed, a once's job over with them, exited -1 (`schedule_runs_cut_off_in_tx`). The jobs
/// whose runs were.
export function scheduleRunsCutOff(db: DatabaseSync, now: number): string[] {
  const rows = db.prepare(SCHEDULE_CUT_OFF_SQL).all(now) as { job_id: string; trigger_kind: string }[];
  const jobs = [...new Set(rows.map((r) => r.job_id))];
  for (const j of new Set(rows.filter((r) => r.trigger_kind === "schedule").map((r) => r.job_id))) db.prepare(ONCE_SETTLE).run(j, -1, now);
  return jobs;
}

/// What a schedule's agent is told as it is woken (`schedule_wake_text`).
export function scheduleWakeText(name: string, jobId: string, prompt: string, manual: boolean): string {
  return `Job "${name}" (${jobId})${manual ? " was run by hand: " : " is due: "}${prompt}`;
}

/// What a schedule's agent is told as its command failed (`schedule_failed_text`).
export function scheduleFailedText(name: string, jobId: string, exitCode: number, tail: string): string {
  return `Job "${name}" (${jobId}) failed (exit ${exitCode})${tail.trim() === "" ? "." : `:\n${tail.trim()}`}`;
}

/// How many of a schedule's runs a move carries (`SCHEDULE_RUNS_CARRIED`): all it keeps, newest first, within
/// SCHEDULE_RUNS_CARRIED_BYTES of what they say (a move's message is one line of the mesh's at most a MiB).
export const SCHEDULE_RUNS_CARRIED = JOB_RUNS_KEEP;
export const SCHEDULE_RUNS_CARRIED_BYTES = 256 * 1024;

/// A run as a move carries it (`schedule_runs_carried`): all a run says, so the panel there reads as here.
export type CarriedRun = {
  id: string; triggerKind: string; startedAt: number; endedAt: number | null; outcome: string; summary: string; exitCode: number | null;
  triggerText?: string; turnId?: string | null; boundAt?: number | null; historyEntry?: number | null; messageSeq?: number | null;
};

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/// Schedule `jobId`'s runs as a move carries them, newest first (`schedule_runs_carried`).
export function scheduleRunsCarried(db: DatabaseSync, jobId: string): CarriedRun[] {
  const rows = db.prepare("SELECT id, trigger_kind, started_at, ended_at, outcome, summary, exit_code, trigger_text, turn_id, bound_at, history_entry, message_seq FROM job_runs INDEXED BY job_runs_by_job WHERE job_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT ?2").all(jobId, SCHEDULE_RUNS_CARRIED) as Record<string, unknown>[];
  const out: CarriedRun[] = [];
  let bytes = 0;
  for (const r of rows) {
    const run: CarriedRun = {
      id: String(r.id), triggerKind: String(r.trigger_kind), startedAt: Number(r.started_at), endedAt: numOrNull(r.ended_at), outcome: String(r.outcome),
      summary: String(r.summary), exitCode: numOrNull(r.exit_code), triggerText: String(r.trigger_text ?? ""), turnId: (r.turn_id as string | null) ?? null,
      boundAt: numOrNull(r.bound_at), historyEntry: numOrNull(r.history_entry), messageSeq: numOrNull(r.message_seq),
    };
    bytes += Buffer.byteLength(JSON.stringify(run));
    if (bytes > SCHEDULE_RUNS_CARRIED_BYTES) break;
    out.push(run);
  }
  return out;
}

/// What a move brought of schedule `jobId`'s runs kept with it here (`schedule_runs_adopt_in_tx`): by their own ids,
/// once however often they come; one under way there said cut off by its move; its newest JOB_RUNS_KEEP kept.
export function scheduleRunsAdopt(db: DatabaseSync, jobId: string, runCount: number, runs: readonly CarriedRun[], now: number): void {
  const put = db.prepare("INSERT OR IGNORE INTO job_runs (id, job_id, trigger_kind, started_at, ended_at, outcome, summary, exit_code, trigger_text, turn_id, bound_at, history_entry, message_seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)");
  for (const r of runs) {
    if (typeof r?.id !== "string" || r.id === "") continue;
    const running = r.outcome === "running";
    put.run(
      r.id, jobId, r.triggerKind, r.startedAt, running ? now : r.endedAt, running ? "failed" : r.outcome, running ? "cut off by its move" : r.summary, r.exitCode,
      r.triggerText ?? "", r.turnId ?? null, r.boundAt ?? null, r.historyEntry ?? null, r.messageSeq ?? null,
    );
  }
  db.prepare("UPDATE jobs SET run_count = MAX(run_count, ?2) WHERE id = ?1").run(jobId, runCount);
  db.prepare(JOB_RUNS_TRIM).run(jobId, JOB_RUNS_KEEP);
}

export const SCHEDULE_WAKES_SQL =
  "SELECT r.rowid AS n, r.id AS run_id, r.trigger_kind, r.trigger_text, j.id, j.session_key, j.name, COALESCE(j.command, '') AS command FROM job_runs r CROSS JOIN jobs j ON j.id = r.job_id WHERE r.rowid > ?1 AND r.outcome = 'running' AND r.turn_id IS NULL AND r.trigger_kind IN ('schedule', 'manual') AND r.trigger_text <> '' AND j.kind = 'schedule' AND (COALESCE(j.command, '') = '' OR r.exit_code = 0) ORDER BY r.rowid LIMIT ?2";

/// How many runs one page of `scheduleWakesUntold` reads (`SCHEDULE_WAKES_PAGE`).
export const SCHEDULE_WAKES_PAGE = 200;

/// The runs of schedules to wake their agent, opened but handed to no turn yet (`schedule_wakes_untold`): a wake's, and
/// a command's ended 0 with a prompt; each with the words it woke with (`trigger_text`, as it fired, not as the
/// schedule's prompt reads since), every one, a page at a time.
export function scheduleWakesUntold(db: DatabaseSync): ScheduleFired[] {
  const page = db.prepare(SCHEDULE_WAKES_SQL);
  const out: ScheduleFired[] = [];
  let after = 0;
  for (;;) {
    const rows = page.all(after, SCHEDULE_WAKES_PAGE) as (Omit<FiredRow, "prompt"> & { n: number; run_id: string; trigger_kind: string; trigger_text: string })[];
    for (const r of rows) out.push(firedOf({ ...r, prompt: r.trigger_text }, r.run_id, r.trigger_kind === "manual"));
    if (rows.length < SCHEDULE_WAKES_PAGE) return out;
    after = Number(rows[rows.length - 1].n);
  }
}

// ── a move back's stop of a schedule (`move_job_stops`, schedule_store.pion the same) ──

/// How many move backs' stops are kept, the newest (`MOVE_JOB_STOPS_KEPT`).
export const MOVE_JOB_STOPS_KEPT = 4096;

/// What the stop of move back `op` of schedule `jobId` of `session` kept (its snapshot), null where it made none
/// (`move_job_stop_said`).
export function moveJobStopSaid(db: DatabaseSync, op: string, session: string, jobId: string): string | null {
  const r = db.prepare("SELECT snapshot FROM move_job_stops WHERE op = ?1 AND session_key = ?2 AND job_id = ?3").get(op, session, jobId) as { snapshot: string } | undefined;
  return r?.snapshot ?? null;
}

/// Schedule `jobId` of `session` stopped for move back `op` with `snapshot` kept beside, in the one write: false
/// (nothing written) where it is no schedule of that chat running or paused (`move_job_stop_in_tx`). The newest
/// MOVE_JOB_STOPS_KEPT kept.
export function moveJobStopIn(db: DatabaseSync, op: string, session: string, jobId: string, snapshot: string, now: number): boolean {
  const n = Number(
    db.prepare(
      "UPDATE jobs SET state = 'stopped', ended_at = ?3, paused = 0, next_run_at = NULL WHERE id = ?1 AND session_key = ?2 AND kind = 'schedule' AND state IN ('running', 'paused') AND (?4 = '' OR move_lease IS NULL OR move_lease = '' OR move_lease = ?4)",
    ).run(jobId, session, now, op).changes,
  );
  if (n === 0) return false;
  if (op !== "") {
    db.prepare("INSERT INTO move_job_stops (op, session_key, job_id, snapshot, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").run(op, session, jobId, snapshot, now);
    db.prepare("DELETE FROM move_job_stops WHERE rowid IN (SELECT rowid FROM move_job_stops ORDER BY rowid DESC LIMIT -1 OFFSET ?1)").run(MOVE_JOB_STOPS_KEPT);
  }
  return true;
}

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
];

const has = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);

/// The table, its indexes, and the job's own `kind`, `summary` and how many runs it had in all (`run_count`: its runs
/// kept are its newest JOB_RUNS_KEEP alone) (a store from before has none of them).
export function installJobRuns(db: DatabaseSync): void {
  for (const s of JOB_RUNS_SCHEMA) db.exec(s);
  if (!has(db, "job_runs", "bound_at")) db.exec("ALTER TABLE job_runs ADD COLUMN bound_at INTEGER");
  if (!has(db, "jobs", "kind")) db.exec("ALTER TABLE jobs ADD COLUMN kind TEXT");
  if (!has(db, "jobs", "summary")) db.exec("ALTER TABLE jobs ADD COLUMN summary TEXT");
  if (!has(db, "jobs", "run_count")) db.exec("ALTER TABLE jobs ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0");
}

export const JOB_RUN_OPEN =
  "INSERT INTO job_runs (id, job_id, trigger_kind, started_at, ended_at, outcome, summary, trigger_text) VALUES (lower(hex(randomblob(8))), ?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING id";
export const JOB_RUN_COUNTED = "UPDATE jobs SET run_count = run_count + 1 WHERE id = ?1";
export const JOB_RUNS_TRIM =
  "DELETE FROM job_runs WHERE job_id = ?1 AND id NOT IN (SELECT id FROM job_runs INDEXED BY job_runs_by_job WHERE job_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT ?2)";
export const JOB_RUN_SETTLE =
  "UPDATE job_runs SET outcome = ?2, summary = ?3, message_seq = ?4, ended_at = ?5 WHERE id = ?1 AND outcome = 'running'";
const SESSION_THREADS = "SELECT thread FROM thread_sessions WHERE session = ?1 AND left_at IS NULL ORDER BY thread DESC LIMIT ?2";
const POST_SINCE =
  "SELECT n, at, text FROM (SELECT n, at, text, kind, author_kind, author FROM entries WHERE thread = ?1 ORDER BY n DESC LIMIT ?4) WHERE kind = 'message' AND author_kind = 'agent' AND author = ?2 AND at >= ?3 AND trim(COALESCE(text, '')) != '' ORDER BY n DESC LIMIT 1";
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
  const post = db.prepare(POST_SINCE);
  let best: { at: number; text: string } | null = null;
  let seq: number | null = null;
  for (const thread of threads) {
    const r = post.get(thread, key, since, POSTS_READ) as { n: number; at: number; text: string } | undefined;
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

#!/usr/bin/env node
// A branch's run attempted again (GitHub's "Re-run jobs") goes through its gate (pipeline.yml) only where every job
// that failed or was cancelled before stopped before doing its work, or failed for GitHub or the network.
// A check that fails and passes on the same commit let something uncontrolled in. Find and remove it, never rerun green (the root
// AGENTS.md). Let through, a job of an attempt before:
//   - that never ran what it is for: no runner took it, or it has no steps;
//   - stopped at native.ts's exact missing-prebuild diagnostic, with no other failed step or failure in its log.
//     The native build or test never started. Supplying its artifact lets that work start on the next attempt;
//   - cancelled with its whole run (a push after it, by hand, a dead runner's queue given up), before a job's time;
//   - cancelled by GitHub after it had finished: every step done (success or skipped, each with its end, in order) and
//     `Complete job` succeeded, the job left idle IDLE_S or more before it was recorded ended (GitHub's runners leave
//     a job open after its last step now and then, on macOS, Windows and Linux alike: station-host-macos-build ended
//     its steps at 228 s and was cut at 301 s; station-host-sessions at 153 s, cancelled at 219 s). Its work ran whole
//     and passed. A job cut at its own limit is recorded a second or two after its last step;
//   - each of whose failed steps failed for GitHub's or the network's sake by what the log says within that step: its
//     lines (by their timestamps, between the step's start and end) say GitHub's or the network's failure (INFRA_LOG,
//     GIT_RPC, the runner's shutdown, or the runner timing out getting that very step's action: STALLED) and nothing
//     that is the change's own for certain (HARD_FAILED). A step of the job's setting up (INFRA_STEP) is judged as
//     one of its own: it is still this repository's code, which a change may break. What other steps said (a download
//     retried and done, a test summary's `failed: 0`) explains no step. Its log is read in that order: what is the change's for certain, then
//     GitHub's or the network's, then a check's summary of a failure (SOFT_FAILED: scripts/check.sh's `… FAILED`, which
//     it says of a step that met a 504 too).
// Never one that ran its time out: 285 s or more (a job's 5 minutes, less what its runner takes to cut it), or a limit
// said in its log (scripts/with-timeout.sh's, the job's own), unless its setting up took 120 s or more of it for
// GitHub's or the network's sake (said in its log, nothing of the change's beside it) and its own steps were left well
// short of the time (a checkout's SYN lost to github.com, 135 s on Linux's retries: #7395's check-station (1)). What
// cannot be read (a log gone) is not let through.
// The attempts' jobs are read from GitHub's API (GH_TOKEN, actions: read), or, for the tests, from
// GATE_RERUN_FIXTURE_DIR: attempt-<n>.json ({ run: { conclusion }, jobs: [...] }, the API's shapes) and
// logs/<job id>.txt.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Seconds a job may run before it counts as having run its time out (a job's 5 minutes, less the runner's cutting). */
export const RAN_OUT_S = 285;
/** The steps that only set a job up: the runner's own, the checkout, the caches and artifacts, the toolchains. Of this
 * repository's actions, those that only restore or save caches, install tools or fetch what was built: not apptools
 * (it builds chk from pion/tools/apptools, which a change may break) nor pion-ui (it builds the pionc a change to
 * pion/app/TOOLCHAIN pins, and prunes the CAS with it). It says what time a job spent setting up (STARVED_S), never
 * that a step of them failed for GitHub's sake: that is its log's to say, as for any step. */
export const INFRA_STEP =
  /^(Set up job|Complete job|Post |Checkout|Run actions\/(checkout|cache|upload-artifact|download-artifact|setup-node)|Run \.\/\.github\/actions\/(node|setup|setup-mac|setup-native-linux|apt|ensure-sqlite-dev|disk-mark|msvc|(?:mbui-)?moonbit|natives|pion-cas)(?:$|\s))/;
/** GitHub's or the network's failure, as a log says it. */
export const INFRA_LOG = [
  /\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
  /\bHTTP\/[0-9.]+ 50[234]\b|\bstatus(?: code)?:? 50[234]\b|\breturned (?:error: )?50[234]\b/i,
  /Runner lost communication|lost communication with the server/i,
  /TLS handshake timeout/i,
  /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up)\b.*\b(github\.com|githubusercontent\.com|results-receiver|nuget\.org|nodejs\.org)\b/,
  /\b(github\.com|githubusercontent\.com|results-receiver|nuget\.org|nodejs\.org)\b.*\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up)\b/,
  /Failed to connect to (github\.com|githubusercontent\.com|results-receiver|nuget\.org|nodejs\.org)\b/i,
  // (a self-hosted Mac's disk under setup-mac's floor before the job builds: .github/actions/setup-mac/disk-floor.sh)
  /runner disk low on \S+: .* The job stops before it builds/,
];
/** The runner asking GitHub for an action's download and the step's time running out with nothing said between: none
 * of the action ran (a step that ran and then timed out says its `Run` lines first). Names the step it was. */
const STALLED = /^Getting action download info\n##\[error\]The action '([^'\n]+)' has timed out after \d+ minutes?\.$/gm;
/** A line GitHub writes as a step begins: a step's lines in the second it begins in come from the first of these on. */
const STEP_BEGINS = /^(##\[group\]Run |##\[group\]Post |Post job cleanup\.|Prepare all required actions|Cleaning up orphan processes)/;
/** Git fetch RPC transport failures (408/502-504 or curl transport codes). Used only in the starved-setup branch so a
 * retried-and-succeeded checkout line cannot excuse a later own-step test failure. */
export const GIT_RPC = /\berror: RPC failed; (?:HTTP (?:408|50[234])\b|curl (?:16|18|28|35|52|55|56|92)\b)/i;
/** The runner shut down under the job: GitHub's, but only before the job's time (after it, the job ran out). */
const SHUTDOWN = /The runner has received a shutdown signal/i;
/** What is the change's own for certain, whatever else its log says: a limit reached, an assertion, a compiler's error, a
 * process a test file left running, a MoonBit test's failure. Never let through, a 504 beside it or not. */
export const HARD_FAILED = [
  /\bexit(ed)?( with)?( code)?:? 124\b/i,
  /\bnot done after\b/,
  /exceeded the maximum execution time/i,
  /AssertionError|ERR_ASSERTION/,
  /\berror(\[E\d+\]|: could not compile| TS\d+)/,
  /: left running after its tests/,
  /^\[[^\]]+\] test .+ failed/m,
];
/** A check's summary of a failure: the change's, unless GitHub's or the network's failure is said beside it. */
export const SOFT_FAILED = [/\bFAILED\b/, /\btest\b.*\bfailed\b/i, /^✖ /m, /^not ok \d/m];

/** native.ts's CI refusal before a build starts. Match the full diagnostic, including the same part and target twice. */
const MISSING_PREBUILD = /^native: ([a-z][a-z0-9-]*) ([a-z0-9]+(?:-[a-z0-9]+)+) [a-f0-9]{24} is not prebuilt: run the prebuild workflow on the branch, gh workflow run prebuild\.yml -R AFK-surf\/monoid --ref \S+ \(or on a Mac, node scripts\/native\.ts prebuild \1:\2\)$/;

/** Seconds of setting up that, with GitHub's or the network's failure in its log, leave a job that ran its time out
 * let through, its own steps having had less than its time (RAN_OUT_S less a minute). */
export const STARVED_S = 120;

/** Seconds a job GitHub recorded cancelled stood idle after its steps had all ended: each succeeded or was skipped and
 * says its start and end in order, `Complete job` (the runner's own last step) among them succeeded; else null. Read
 * from the job as the jobs' listing gives it. */
function idleAfter(job, steps) {
  if (steps.length === 0 || !steps.some((s) => s.name === "Complete job" && s.conclusion === "success")) return null;
  const t0 = Date.parse(job.started_at), end = Date.parse(job.completed_at);
  if (!Number.isFinite(t0) || !Number.isFinite(end)) return null;
  let at = t0;
  for (const s of steps) {
    if (s.conclusion !== "success" && s.conclusion !== "skipped") return null;
    const a = Date.parse(s.started_at), b = Date.parse(s.completed_at);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < at || b < a) return null;
    at = b;
  }
  return (end - at) / 1000;
}
/** The least idle time after its last step that is GitHub's open job, not a job cut at its own limit (cut there, its
 * end is recorded a second or two after its last step). The four seen idled 66 to 147 s (station-host-sessions 66 s,
 * station-host-macos-build 73 s, comma-pion-windows 147 s). */
export const IDLE_S = 30;

const seconds = (j) => (j.started_at && j.completed_at ? (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000 : 0);
const BAD = new Set(["failure", "timed_out", "cancelled"]);

/** Strips each log line's timestamp (`2026-11-17T09:20:19.1234567Z `), which GitHub writes before it. */
const lines = (log) => log.replace(/^\d{4}-\d\d-\d\dT[0-9:.]+Z /gm, "");

/** The log's lines, each with the time GitHub stamped it at (ms; a line it did not stamp takes the one before's). */
function stamped(log) {
  const out = [];
  let t = NaN;
  for (const raw of log.replace(/\r/g, "").split("\n")) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/.exec(raw);
    if (m) t = Date.parse(m[1]);
    if (m || raw !== "") out.push({ t, line: m ? m[2] : raw });
  }
  return out;
}
const sec = (ms) => Math.floor(ms / 1000);

/**
 * What the log says within the job's step i, by its lines' timestamps (the API gives a step's start and end to the
 * second): `wide`, every line of the seconds it ran in (what may hold the change's failure), and `own`, those less
 * what steps before and after it said in a second they share with it (what may excuse it). In the second it began, a
 * step that ran before it ended in, its lines are those from the first STEP_BEGINS on; in the second it ended, a step
 * after it began in, those before the next STEP_BEGINS. A shared second with no such line is left out of `own`. Null
 * where the step carries no times.
 */
function within(log, steps, i) {
  const a = Date.parse(steps[i].started_at), b = Date.parse(steps[i].completed_at);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const sa = sec(a), sb = sec(b);
  const ran = (s) => s.conclusion !== "skipped";
  const before = steps.some((s, k) => k < i && ran(s) && sec(Date.parse(s.completed_at)) === sa);
  const after = steps.some((s, k) => k > i && ran(s) && sec(Date.parse(s.started_at)) === sb);
  const wide = log.filter((l) => sec(l.t) >= sa && sec(l.t) <= sb);
  let own = wide;
  if (before) {
    const first = own.findIndex((l) => sec(l.t) === sa && STEP_BEGINS.test(l.line));
    own = own.filter((l, k) => sec(l.t) !== sa || (first >= 0 && k >= first));
  }
  if (after) {
    // (its own first line begins it where it began and ended in one second)
    const marks = own.flatMap((l, k) => (sec(l.t) === sb && STEP_BEGINS.test(l.line) ? [k] : []));
    const next = sa === sb && before ? marks[1] : marks[0];
    own = own.filter((l, k) => sec(l.t) !== sb || (next !== undefined && k < next));
  }
  const text = (ls) => ls.map((l) => l.line).join("\n");
  return { wide: text(wide), own: text(own) };
}

/** The first line of `text` one of `patterns` finds, cut to 160 characters. */
function said(text, patterns) {
  const p = patterns.find((q) => q.test(text));
  if (!p) return null;
  const one = text.split("\n").find((l) => p.test(l));
  return (one ?? text.match(p)?.[0] ?? String(p)).trim().slice(0, 160);
}

/** Whether the job's step i failed for GitHub's or the network's sake, by what the log says within it. */
function stepFailedFor(log, steps, i) {
  const name = steps[i].name;
  const w = within(log, steps, i);
  if (!w) return { ok: false, why: `${name} failed, and the API gives it no times to read its log by` };
  const hard = said(w.wide, HARD_FAILED);
  if (hard) return { ok: false, why: `${name} failed: ${hard}` };
  if ([...w.own.matchAll(STALLED)].some((m) => m[1] === name)) return { ok: true, why: `${name} timed out while the runner got its action's download, none of it run` };
  const infra = said(w.own, [...INFRA_LOG, GIT_RPC, SHUTDOWN]);
  if (infra) return { ok: true, why: `${name} failed for GitHub's or the network's sake: ${infra}` };
  const soft = said(w.wide, SOFT_FAILED);
  if (soft) return { ok: false, why: `${name} failed: ${soft}` };
  return { ok: false, why: `${name} failed, and its log says nothing of GitHub's or the network's within it` };
}

/**
 * Why a job of an attempt before is let through ({ ok: true, why }) or not ({ ok: false, why }).
 * @param job the API's job; @param run the attempt's run ({ conclusion }); @param log reads the job's log (null: gone).
 */
export async function judge(job, run, log) {
  const took = Math.round(seconds(job));
  if (!job.runner_name) return { ok: true, why: "no runner took it" };
  const steps = job.steps ?? [];
  // (GitHub records its open jobs cancelled; one timed out is cut at its own limit, whatever ran in it)
  const idle = job.conclusion === "cancelled" ? idleAfter(job, steps) : null;
  if (idle != null && idle >= IDLE_S) {
    return { ok: true, why: `every step passed and Complete job ended ${took - Math.round(idle)} s in; GitHub recorded it cancelled ${Math.round(idle)} s later` };
  }
  // (cancelled as its last step ended, its run not cancelled: cut at its own limit, its work done just in time or not)
  if (idle != null && run.conclusion !== "cancelled") {
    return { ok: false, why: `cancelled ${Math.round(idle)} s after its last step ended (${took} s in): cut at its own limit` };
  }
  if (job.conclusion === "timed_out" || took >= RAN_OUT_S) {
    const sum = (list) => Math.round(list.reduce((n, s) => n + seconds(s), 0));
    const infraTook = sum(steps.filter((s) => INFRA_STEP.test(s.name)));
    const ownTook = sum(steps.filter((s) => !INFRA_STEP.test(s.name)));
    if (job.conclusion !== "timed_out" && infraTook >= STARVED_S && ownTook < RAN_OUT_S - 60) {
      const text = await log();
      if (text != null) {
        // (GitHub's cut at the job's 5 minutes says it exceeded the maximum execution time: that alone is not the change's)
        const hard = HARD_FAILED.filter((p) => !/exceeded the maximum execution time/.test(p.source)).find((p) => p.test(lines(text)));
        // (what kept it setting up said within those steps, not elsewhere)
        const stampedLog = stamped(text);
        const setUp = steps.flatMap((s, k) => (INFRA_STEP.test(s.name) ? [within(stampedLog, steps, k)?.own ?? ""] : [])).join("\n");
        const infra = said(setUp, [...INFRA_LOG, GIT_RPC]);
        if (!hard && infra) return { ok: true, why: `setting up took ${infraTook} s (${infra}), leaving ${ownTook} s` };
      }
    }
    return { ok: false, why: `ran its time out (${took} s)` };
  }
  if (steps.length === 0) return { ok: true, why: "it ran no step" };
  const failed = steps.filter((s) => BAD.has(s.conclusion));
  if (failed.length === 0) return { ok: true, why: "none of its steps failed" };
  const names = failed.map((s) => s.name).join(", ");
  if (job.conclusion === "cancelled" && run.conclusion === "cancelled") {
    return { ok: true, why: `cancelled with its run after ${took} s (in ${names})` };
  }
  const text = await log();
  if (text == null) return { ok: false, why: `${names} failed, and its log cannot be read to say why` };
  const logLines = lines(text).split(/\r?\n/);
  const missing = logLines.find((line) => MISSING_PREBUILD.test(line));
  if (missing) {
    // Only the exact diagnostic and its exit-code wrapper can explain this failure. In particular, a network
    // error beside an unrelated test summary must not hide that summary.
    const other = logLines.find((line) => !MISSING_PREBUILD.test(line) &&
      (HARD_FAILED.some((p) => p.test(line)) || SOFT_FAILED.some((p) => p.test(line)) ||
        (/^(?:##\[error\]|::error::|\w*Error:|error:|fatal:)/i.test(line) && line !== "##[error]Process completed with exit code 1.")));
    if (job.conclusion !== "failure" || failed.length !== 1 || other) {
      return { ok: false, why: `${names} failed beside a missing prebuild: ${other || "another step failed or the job was cancelled"}` };
    }
    return { ok: true, why: `${names} stopped before its work: ${missing}` };
  }
  // Each failed step is let through only by what the log says within it; the job, only where every one is.
  const stampedLog = stamped(text);
  const verdicts = steps.flatMap((s, k) => (BAD.has(s.conclusion) ? [stepFailedFor(stampedLog, steps, k)] : []));
  const refused = verdicts.find((v) => !v.ok);
  if (refused) return refused;
  return { ok: true, why: verdicts.map((v) => v.why).join("; ") };
}

/** Where the attempts are read from: GitHub's API, or a test's directory. */
export function source(env = process.env) {
  if (env.GATE_RERUN_FIXTURE_DIR) {
    const dir = env.GATE_RERUN_FIXTURE_DIR;
    return {
      attempt: async (n) => JSON.parse(await readFile(join(dir, `attempt-${n}.json`), "utf8")),
      log: async (id) => readFile(join(dir, "logs", `${id}.txt`), "utf8").catch(() => null),
    };
  }
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  const id = env.GITHUB_RUN_ID;
  if (!token || !repo || !id) throw new Error("GH_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID are needed");
  const get = async (path, accept = "application/vnd.github+json") => {
    // (timer: a timeout, the job's own 2 minutes being what it has)
    const res = await fetch(`${api}${path}`, { headers: { authorization: `Bearer ${token}`, accept, "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
    return res;
  };
  return {
    attempt: async (n) => {
      const run = await (await get(`/repos/${repo}/actions/runs/${id}/attempts/${n}`)).json();
      const jobs = [];
      for (let page = 1; ; page++) {
        const got = await (await get(`/repos/${repo}/actions/runs/${id}/attempts/${n}/jobs?per_page=100&page=${page}`)).json();
        jobs.push(...got.jobs);
        if (got.jobs.length < 100 || jobs.length >= got.total_count) break;
      }
      return { run, jobs };
    },
    log: async (job) => get(`/repos/${repo}/actions/jobs/${job}/logs`, "application/vnd.github+json").then((r) => r.text(), () => null),
  };
}

/** Every attempt before this one judged; prints each job let through or not; whether all were. */
export async function check(env = process.env, out = console) {
  const attempt = Number(env.GITHUB_RUN_ATTEMPT || "1");
  if (!(attempt > 1)) return true;
  const from = source(env);
  const refused = [];
  for (let n = 1; n < attempt; n++) {
    const { run, jobs } = await from.attempt(n);
    for (const job of jobs) {
      // (the gate itself failed for the jobs it waits on: those are judged)
      if (!BAD.has(job.conclusion) || job.name === "gate") continue;
      const v = await judge(job, run, () => from.log(job.id));
      out.log(`attempt ${n}: ${job.name}: ${v.ok ? "let through" : "NOT let through"}: ${v.why}`);
      if (!v.ok) refused.push(`attempt ${n}: ${job.name}: ${v.why}`);
    }
  }
  if (refused.length === 0) return true;
  out.log(
    `::error::This run is attempt ${attempt}, and an attempt before it failed for what the change does, not for GitHub's or the network's sake:\n` +
      refused.map((r) => `  ${r}`).join("\n") +
      "\nA check that failed, or ran its time out, is never rerun green: find what let it fail, fix it in a new commit and push that (the root AGENTS.md).",
  );
  return false;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  check().then(
    (ok) => process.exit(ok ? 0 : 1),
    (e) => {
      console.log(`::error::the attempts before this one could not be read: ${e.message}`);
      process.exit(1);
    },
  );
}

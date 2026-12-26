// How long a run of the pipeline (.github/workflows/pipeline.yml) took, against what it should: the time from its
// first job starting to its last ending, the jobs on the way, and the longest steps. A run over its budget says so,
// and what to look at first: what got slower (a step, a missed cache, a test waiting in real time, a queue), fixed or
// the budget changed on purpose.
//   node scripts/ci-time.ts <run id> [attempt]   the run's times as text; exit 3 when over budget
//   node scripts/ci-time.ts <run id> [attempt] --json   the same, as JSON
//   node scripts/ci-time.ts <run id> <attempt> --released   `true` when that attempt's put or tui-put succeeded
// Reads the run through `gh api` (GH_TOKEN in CI). `.github/workflows/pipeline-after.yml` runs it on each main run of the
// pipeline once that run has ended (outside the pipeline's concurrency group, which the next run waits on), into its
// summary; a station's watch runs it on each run that ends and wakes an agent for one over budget.
import { execFileSync } from "node:child_process";

/** Seconds a run may take, from its first job starting to its last ending. */
export const BUDGET = {
  /** A branch: the check, and what main would deploy built beside it (2026-10-04: ~100 s with caches warm). */
  branch: 180,
  /** main, releasing nothing (docs, the site): the check (~40 s) and the tag. */
  main: 180,
  /** A branch or main that checked the Android app (check-android, its build, and check-android-lint beside it on
   * GitHub's runners): lint, which reads each module whole on one of their four cores, takes 240-250 s of Gradle on a
   * branch that changes the app, about 300 with its job's setup, and stays there as asked (2026-10-17: not the CI Mac's);
   * nothing deploys after it (2026-10-18, #607). */
  android: 330,
  /** main, releasing apps or the station: the check, the API, then the releases side by side (Android's the longest). */
  release: 480,
} as const;

const REPO = process.env.GITHUB_REPOSITORY ?? "AFK-surf/monoid";
const RELEASES = new Set(["station", "android", "desktop", "desktop-win", "static"]);

type Step = { name: string; started_at: string | null; completed_at: string | null };
type Job = { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null; steps?: Step[] };
type Run = { head_branch: string; head_sha: string; run_attempt: number; html_url: string; run_started_at: string };

const TRANSIENT_API_ERROR =
  /\bHTTP (?:50[0234]|429)\b|\b(?:50[0234] (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)|connection reset by peer|i\/o timeout|TLS handshake timeout|error connecting to api\.github\.com|ECONNRESET|ETIMEDOUT|socket hang up)\b/i;

export function retryApi<T>(fn: () => T, opts?: { attempts?: number; sleepMs?: (ms: number) => void }): T {
  const attempts = opts?.attempts ?? 4;
  const sleep = opts?.sleepMs ?? ((ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  });
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const msg = `${(err as { message?: string })?.message ?? ""}\n${(err as { stderr?: string })?.stderr ?? ""}`;
      if (i === attempts || !TRANSIENT_API_ERROR.test(msg)) throw err;
      sleep(i * 2000);
    }
  }
  throw lastErr;
}

const api = <T>(path: string): T =>
  retryApi(() => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 64 << 20 })));
const msOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const secsMs = (a: number, b: number) => Math.round((b - a) / 1000);

export function timing(id: string, attempt?: number, get: <T>(path: string) => T = api) {
  const n = attempt ?? get<Run>(`repos/${REPO}/actions/runs/${id}`).run_attempt;
  const run = get<Run>(`repos/${REPO}/actions/runs/${id}/attempts/${n}`);
  const runStartedAt = msOf(run.run_started_at);
  const jobs = jobsOf(id, n, get)
    .map((j) => ({ job: j, startMs: msOf(j.started_at), endMs: msOf(j.completed_at) }))
    .filter(
      // Ran (not skipped), and not the job measuring it; in an attempt after the first, ran in it: the jobs a re-run of the
      // failed ones keeps from before carry their old times, and the hours between the attempts were counted as the run's
      // (windows-station's second attempt, 576 s of which 180 s waiting for it to be asked, 2026-10-10).
      ({ job: j, startMs, endMs }) =>
        Number.isFinite(startMs) &&
        Number.isFinite(endMs) &&
        j.conclusion !== "skipped" &&
        j.name !== "timing" &&
        (n === 1 || !Number.isFinite(runStartedAt) || startMs >= runStartedAt),
    );
  if (jobs.length === 0) return undefined;
  let startMs = jobs[0]!.startMs;
  let endMs = jobs[0]!.endMs;
  for (const j of jobs) {
    if (j.startMs < startMs) startMs = j.startMs;
    if (j.endMs > endMs) endMs = j.endMs;
  }
  const branchKind = run.head_branch !== "main" ? "branch" : jobs.some(({ job: j }) => RELEASES.has(j.name)) ? "release" : "main";
  const kind =
    branchKind === "release" ? branchKind
    : jobs.some(({ job: j }) => j.name.startsWith("check-android")) ? "android"
    : branchKind;
  const steps = jobs
    .flatMap(({ job: j }) =>
      (j.steps ?? [])
        .map((s) => ({ job: j.name, step: s.name, startMs: msOf(s.started_at), endMs: msOf(s.completed_at) }))
        .filter((s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs))
        .map((s) => ({ job: s.job, step: s.step, seconds: secsMs(s.startMs, s.endMs) })),
    )
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 8);
  return {
    id,
    attempt: n,
    url: run.html_url,
    branch: run.head_branch,
    commit: run.head_sha.slice(0, 8),
    kind,
    seconds: secsMs(startMs, endMs),
    budget: BUDGET[kind],
    /** Waiting for a runner before the first job: not counted, said when it is long. */
    queued: Number.isFinite(runStartedAt) ? secsMs(runStartedAt, startMs) : 0,
    jobs: jobs
      .map(({ job: j, startMs: s, endMs: e }) => ({ name: j.name, conclusion: j.conclusion, from: secsMs(startMs, s), seconds: secsMs(s, e) }))
      .sort((a, b) => a.from - b.from),
    steps,
  };
}

/** Whether a pipeline attempt put a release out (one of its parts' `put-*`, or `tui-put`, succeeded; `put`, all
 * parts' at once, before them): what pipeline-after's release-prune waits for, as release-prune did inside the
 * pipeline (`needs: [put, tui-put]`). */
export function released(jobs: Pick<Job, "name" | "conclusion">[]) {
  return jobs.some((j) => (j.name === "put" || j.name.startsWith("put-") || j.name === "tui-put") && j.conclusion === "success");
}

/** Every job of a run's attempt, a page of 100 at a time (one call for the pipeline's ~70). */
export function jobsOf(id: string, attempt: number, get: <T>(path: string) => T = api) {
  const all: Job[] = [];
  for (let page = 1; ; page++) {
    const res = get<{ jobs: Job[]; total_count?: number }>(`repos/${REPO}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
    const jobs = res.jobs ?? [];
    all.push(...jobs);
    if (jobs.length < 100 || (typeof res.total_count === "number" && all.length >= res.total_count)) return all;
  }
}

export function text(t: NonNullable<ReturnType<typeof timing>>) {
  const over = t.seconds > t.budget;
  const lines = [
    `${over ? "OVER BUDGET" : "ok"}: run ${t.id} (attempt ${t.attempt}, ${t.kind}, ${t.branch} ${t.commit}) took ${t.seconds} s of ${t.budget} s` +
      (t.queued > 60 ? `, after ${t.queued} s waiting for a runner` : ""),
    t.url,
    "",
    "jobs (start → seconds):",
    ...t.jobs.map((j) => `  +${String(j.from).padStart(4)} s  ${String(j.seconds).padStart(4)} s  ${j.name}${j.conclusion === "success" ? "" : ` (${j.conclusion})`}`),
    "",
    "longest steps:",
    ...t.steps.map((s) => `  ${String(s.seconds).padStart(4)} s  ${s.job} › ${s.step}`),
  ];
  return lines.join("\n");
}

export type CliArgs =
  | { mode: "released"; id: string; attempt: number }
  | { mode: "timing"; id: string; attempt: number | undefined; json: boolean };

const positiveInt = (raw: string): number | null => {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
};

export function parseCli(argv: string[]): CliArgs | null {
  const [id, second, third, ...rest] = argv;
  if (!id || !/^[1-9]\d*$/.test(id) || rest.length > 0) return null;
  if (third === "--released") {
    const attempt = second ? positiveInt(second) : null;
    return attempt === null ? null : { mode: "released", id, attempt };
  }
  if (third === "--json") {
    const attempt = second ? positiveInt(second) : null;
    return attempt === null ? null : { mode: "timing", id, attempt, json: true };
  }
  if (third !== undefined) return null;
  if (second === undefined) return { mode: "timing", id, attempt: undefined, json: false };
  if (second === "--json") return { mode: "timing", id, attempt: undefined, json: true };
  const attempt = positiveInt(second);
  return attempt === null ? null : { mode: "timing", id, attempt, json: false };
}

if (import.meta.main) {
  const parsed = parseCli(process.argv.slice(2));
  if (!parsed) {
    console.error("usage: node scripts/ci-time.ts <run id> [attempt] [--json] | <run id> <attempt> --released");
    process.exit(2);
  }
  if (parsed.mode === "released") {
    console.log(String(released(jobsOf(parsed.id, parsed.attempt))));
    process.exit(0);
  }
  const t = timing(parsed.id, parsed.attempt);
  if (!t) {
    console.log(`run ${parsed.id}: no job ran`);
    process.exit(0);
  }
  console.log(parsed.json ? JSON.stringify(t) : text(t));
  if (t.seconds > t.budget) process.exit(3);
}

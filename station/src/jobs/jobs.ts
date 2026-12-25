// Background jobs: commands a session's agent starts that the station runs and keeps, apart from
// the agent's turns. Each runs in a process group of its own with its output in a log file; the agent hears when it
// ends, and whatever the job says on the way (`stillfail-job notify …`). A job with a port is a web service: kept up
// (started again when it ends, with a growing pause), and seen by the workspace's members through the station's
// /preview. Jobs outlive the station: a restart takes up what still runs, and starts again what does not (the machine
// restarted). They are not run under runners: their own groups and exit files are what lets them outlive it.
//
// Push, not poll: a job this station started is followed by its exit event; one an earlier station started (not its
// child) by its exit file appearing (a watch on jobs/exit), with a look at its leader once a second for the one end
// that writes no file (its shell killed) — Node has no exit event for a process that is not its child.
import { JOB_RUN_OUTCOMES, type ScheduleFired, scheduleFailedText, scheduleWakeText } from "../store/job-runs.ts";
import { nextRunAfter, parseSchedule, scheduleJson, scheduleOfJson } from "../store/job-schedule.ts";
import type { CarriedSchedule } from "../replica/carry.ts";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type FSWatcher, mkdirSync, readFileSync, watch } from "node:fs";
import { access, appendFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { Clock, Effect, Exit, Fiber, FiberSet, Schedule, Scope } from "effect";
import { startEnv } from "../ops/agent-env.ts";
import { applyGitIdentityEnv, resolveMemberEmail, resolveSessionGitEnv } from "../ops/git-identity.ts";
import { liveClock } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { JOB_LOG_CAP, rotateInPlace } from "../ops/storage.ts";
import { niced } from "../ops/nice.ts";
import { startLasting } from "../ops/processes.ts";
import { platform } from "../platform/index.ts";
import { type ColabAccount, type Sandbox, type SandboxPlace, isColab, sandboxCommand } from "../agents/sandbox.ts";
import { outputAt, tail } from "../read/jobs.ts";
import { ActorsProgram } from "../sessions/mb-actor.ts";
import type { JobEnd } from "../store/job-ends.ts";
import { type JobRow, type Json, type ProcessRow, type Store } from "../store/store.ts";
import { endGroup, groupAlive, pidAlive, signalGroup, stillOurs } from "../ops/group.ts";
import type { Pressure, Why } from "./admit.ts";
import { type Fence, fencedShell, jobFence } from "./linux-cgroup.ts";
import { productName } from "../ops/i18n.ts";

export { outputAt, tail };

/// A job's log, and what is left of it, kept this long after its job ended (`collect`).
export const JOB_LOGS_KEPT_MS = 14 * 24 * 3600_000;
/// How many of its files (or reads of the store) `collect` goes through before it gives the loop back once.
export const COLLECT_YIELD_EVERY = 32;
/// How many of a directory's files `collect` looks up in the store at once (one `jobsEnds` query each, as
/// stillfail-pion).
export const COLLECT_BATCH_SIZE = 500;
/// A job's files whose job the store no longer has (its session deleted, its record cleared) kept this long.
export const JOB_FILES_ORPHAN_MS = 3600_000;

/// A line of the station's own in a job's log, under its product's name.
const ownNote = (said: string): string => `[${productName()}] ${said}`;
/// What the sessions program puts before its own line there (sessions_jobs_live jobs.pion).
const PROGRAM_NOTE = "[still.fail] "; // brand: the program's own mark

/// How many lines job_log gives by default.
export const LOG_LINES = 50;
/// How many of a job's notices the pages get with it.
const NOTICES_SHOWN = 20;
/// A job stopped from the pages is told to its agent only if the agent was at work this lately: one idle longer is not
/// woken for it (the job's state shows it stopped when the agent next looks).
const AWAKE_MS = 5 * 60_000;
/// How long a stop waits for a job's group to end before it is killed, and then for its end to be taken in.
const STOP_GRACE_MS = 5000;
const STOP_SETTLE_MS = 3000;
/// How often a stopping job's group is looked at, once its leader is gone, for members it left behind.
export const STOP_LOOK_MS = 100;
/// How often a job an earlier station started is looked at (its end when it wrote no exit file).
const FOLLOW_LOOK_MS = 1000;
/// What /jobs/notify takes at most.
export const NOTIFY_BODY_LIMIT = 64 * 1024;

/// How a job's command runs: under a shell that writes its exit code to a file when it ends, so a station that did not
/// start it (it outlived the one that did) still learns how it ended.
// The exit code is written aside and moved into place: a watch on jobs/exit hears a file as it is made, and on Linux
// (inotify) a `>` made it empty before printf wrote it, so a job an earlier station started was read ended with no
// code (CI, 2026-11-17). The move makes it there whole or not at all.
// A SIGTERM trap exits 143 without writing the exit file so a machine shutdown/reboot signalling the process group
// does not persist a terminal exit code; killing only the inner command still writes 143.
export const WRAPPER = `trap 'exit 143' TERM; /bin/sh -c "$1"; code=$?; printf '%s' "$code" > "$2.tmp" && mv -f "$2.tmp" "$2"; exit "$code"`;
export const WINDOWS_UTF8_WRAPPER = `trap 'exit 143' TERM; command -v chcp.com >/dev/null 2>&1 && chcp.com 65001 >/dev/null 2>&1 || true; /bin/sh -c "$1"; code=$?; printf '%s' "$code" > "$2.tmp" && mv -f "$2.tmp" "$2"; exit "$code"`;

export function jobWrapperFor(windows = platform.os === "windows"): string {
  return windows ? WINDOWS_UTF8_WRAPPER : WRAPPER;
}

export function withWindowsUtf8Env(env: NodeJS.ProcessEnv, windows = platform.os === "windows"): NodeJS.ProcessEnv {
  if (!windows) return env;
  const has = (name: string) => Object.keys(env).some((k) => k.toLowerCase() === name.toLowerCase());
  const out: NodeJS.ProcessEnv = { ...env };
  if (!has("PYTHONUTF8")) out.PYTHONUTF8 = "1";
  if (!has("PYTHONIOENCODING")) out.PYTHONIOENCODING = "utf-8";
  return out;
}

/// A word for sh, as it is.
const quoted = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`;

export const JOB_COMMAND_NAME = "stillfail-job";

/// Tells a session's agent something (the hub's notify).
/// `run`: the job run a job's notify opened, which the turn its notice is handed to takes (store job-runs.ts).
export type Notify = (session: string, text: string, run?: string) => void;
/// A session's web service as members open it: its link (still.fail cloud's /o/ link of the session, naming the
/// service), when the station is in a workspace.
export type Link = (session: string, job: string) => string | null;

/// What the queue (jobs/admit.ts) measures of the machine: what the system says of its memory, and how long its input
/// has been idle (ms; none where it is not read: no person is seen at it).
export type Machine = { pressure(): Promise<Pressure | null>; inputIdle?(): Promise<number | null> };

export const liveMachine: Machine = {
  pressure: () => platform.memoryPressure(),
  inputIdle: () => platform.inputIdleMs(),
};

export type JobsOptions = {
  store: Store;
  /// The data directory: jobs live in its jobs/ (logs/, bin/, exit/).
  data: string;
  /// Mesh tasks can arrive before the agents' door opens during handover.
  waitForNotifyUrl?: boolean;
  notify: Notify;
  link: Link;
  /// The clock its timers run on (a TestClock in tests).
  clock?: Clock.Clock;
  monoNow?: () => number;
  /// What the queue measures (the machine's own by default).
  machine?: Machine;
  /// The program the hub's actors run in (sessions/hub.ts `program`): the jobs' too. None: one of their own.
  program?: ActorsProgram | null;
  /// How `collect` reads its files' jobs' ends (the readers', off the station's thread: read/pool.ts `jobsEnds`). None:
  /// the store's, on it (tests).
  jobsEnds?: (ids: readonly string[]) => Promise<Record<string, JobEnd>>;
  /// The station's home workspace (for resolving Git commit identity on home-workspace sessions whose row has no `ws`).
  homeWorkspace?: () => string | null;
  /// How this machine's jobs are fenced in memory-capped cgroup scopes (linux-cgroup.ts `jobFence`, probed once); null:
  /// not at all.
  fence?: () => Promise<Fence | null>;
  /// Overrides for process-group termination / liveness checks (tests).
  endGroup?: (pgid: number, graceMs: number) => Effect.Effect<void, Error>;
  groupAlive?: (pgid: number) => boolean;
  stillOurs?: (entry: ProcessRow) => Promise<boolean>;
  /// Whether the host OS is currently shutting down / rebooting (Linux systemd `stopping`).
  isSystemStopping?: () => Promise<boolean>;
  /// Current machine boot timestamp in epoch milliseconds (for discarding stale pre-reboot SIGTERM exit files).
  bootTimeMs?: () => Promise<number | null>;
};

/// What the program knows the jobs' shell by (as it knows an actor by its session).
const JOBS_KEY = "#jobs";

const hex = (n: number) => randomBytes(n).toString("hex");

/// JobRow as serde writes it (the token skipped, `sessionKey` as `session`).
export function jobJson(j: JobRow): Json {
  return {
    id: j.id, session: j.sessionKey, name: j.name, command: j.command, cwd: j.cwd, port: j.port, state: j.state, pgid: j.pgid,
    exitCode: j.exitCode, startedAt: j.startedAt, endedAt: j.endedAt, restarts: j.restarts, log: j.log, watch: j.watch,
    // Said only when so: what a station from before the queue answered has neither.
    ...(j.queued === true ? { queued: true } : {}),
    ...(j.screen === true ? { screen: true } : {}),
    ...(j.small === true ? { small: true } : {}),
    ...(j.kind === "schedule" ? { kind: "schedule" } : {}),
  };
}

/// Whether a job is the queue's: another station's task (jobs/remote.ts names them `remote_…`).
export const queues = (job: JobRow): boolean => job.id.startsWith("remote_");

/// A job as the pages show it: its record, what it said lately (newest first) and when its output last grew.
export async function shown(store: Store, job: JobRow): Promise<Json> {
  return shownNow(store, job, await outputAt(job.log));
}
/// The same with nothing waited for (`outputAt` read before): for what is kept in a transaction.
export function shownNow(store: Store, job: JobRow, at: Awaited<ReturnType<typeof outputAt>>): Json {
  const v = jobJson(job);
  v.notices = store.jobNotices(job.id, NOTICES_SHOWN);
  v.outputAt = at;
  return v;
}

/// The exit code a job's shell wrote when it ended, if it did.
async function readExitFile(path: string): Promise<number | null> {
  return await readFile(path, "utf8").then((t) => /^[+-]?\d+$/.test(t.trim()) ? Number(t.trim()) : null, () => null);
}

/// Parses `btime <seconds>` from Linux `/proc/stat` into epoch milliseconds.
export function parseProcStatBtimeMs(text: string): number | null {
  const m = /^btime\s+(\d+)/m.exec(text);
  if (m === null) return null;
  const sec = Number(m[1]);
  return Number.isSafeInteger(sec) && sec > 0 ? sec * 1000 : null;
}

async function defaultBootTimeMs(): Promise<number | null> {
  if (platform.os === "linux") {
    return await readFile("/proc/stat", "utf8").then(parseProcStatBtimeMs, () => null);
  }
  if (platform.os === "macos") {
    return await new Promise<number | null>((resolve) => {
      execFile("sysctl", ["-n", "kern.boottime"], { timeout: 2000, encoding: "utf8" }, (_error, stdout) => {
        const m = /\bsec\s*=\s*(\d+)/.exec(stdout ?? "");
        if (m === null) return resolve(null);
        const sec = Number(m[1]);
        resolve(Number.isSafeInteger(sec) && sec > 0 ? sec * 1000 : null);
      });
    });
  }
  return null;
}

async function defaultIsSystemStopping(): Promise<boolean> {
  if (platform.os !== "linux") return false;
  return await new Promise<boolean>((resolve) => {
    execFile("systemctl", ["is-system-running"], { timeout: 2000, encoding: "utf8" }, (_error, stdout) => {
      resolve((stdout ?? "").trim() === "stopping");
    });
  });
}

/// Where the claims that hold the screen are kept, in jobs/.
const SCREEN_FILE = "screen.json";

/// The claims an earlier station left holding the screen (what it wrote of them: none when there is nothing to read).
function heldClaims(path: string): Json[] {
  try {
    const kept: unknown = JSON.parse(readFileSync(path, "utf8")); // sync: read once, as Jobs is made, before the station serves
    if (!Array.isArray(kept)) return [];
    return kept.flatMap((c) =>
      typeof c?.job === "string" && Number.isInteger(c?.pid) && typeof c?.at === "number"
        ? [{ job: c.job, pid: c.pid, at: c.at, held: true, ...(typeof c?.since === "number" ? { since: c.since } : {}) }]
        : [],
    );
  } catch {
    return [];
  }
}

/// How a job is named to its agent.
/// What a schedule's command's group is recorded as (`processes.label`, a job's): its schedule told by it alone, so
/// a restart ends it before its schedule runs again (`relaunch`), and the jobs program's own sweep leaves it be.
const SCHEDULE_GROUP = "schedule: ";
/// How long a schedule still due after its look waits to be looked at again (`SCHEDULE_RETRY_MS`).
const SCHEDULE_RETRY_MS = 1000;
const scheduleGroupLabel = (jobId: string): string => `${SCHEDULE_GROUP}${jobId}`;
const scheduleGroupJob = (p: Pick<ProcessRow, "runtime" | "label">): string | null =>
  p.runtime === "job" && p.label.startsWith(SCHEDULE_GROUP) ? p.label.slice(SCHEDULE_GROUP.length) : null;

export function named(job: Pick<JobRow, "id" | "name" | "port">): string {
  return job.port !== null ? `Service "${job.name}" (${job.id}, port ${job.port})` : `Job "${job.name}" (${job.id})`;
}

/// What a job a chat had running on a station retired is told as, started again (or not) as the chat moved here, or
/// back on that station as its move did not go through (replica/retire.ts): the words of a restart's (`relaunch`), the
/// move in place of the restart. `job` is its record here once it was started, else what it was named by there.
export function movedSaid(why: string, job: Pick<JobRow, "name" | "port"> & { id?: string | null }, error: string | null): string {
  const what = typeof job.id === "string" && job.id !== "" ? named({ id: job.id, name: job.name, port: job.port }) : job.port !== null ? `Service "${job.name}" (port ${job.port})` : `Job "${job.name}"`;
  return error === null ? `${why}; ${what} was started again.` : `${why}; ${what} could not be started again: ${error}`;
}

/// A job's command as Node runs it, until its end is taken in by the program.
type Running = {
  pgid: number;
  /// Its leader (the wrapper shell) is gone.
  gone: Promise<void>;
  /// Its end is taken in (the program answered its `exited`).
  settled: Promise<void>;
  settle: () => void;
};

/// The station's background jobs. What they are and do (a start's checks, the queue, the screen, an end told and a
/// service started again, a stop, a restart's taking up) is the reader's (stillfail-pion `--sessions`,
/// stillfail-pion), as the pseudo-actor `#jobs` of the program the hub's actors run in (its own
/// where none is given: a rig's, a test's). This is what of them is the machine's, which the program asks for: a
/// command started in a group of its own and followed to its end, a signal sent, a log read, the memory and a person
/// at the machine looked at, the store; and what the station asks of them, said to the program.
export async function applyJobGitIdentity(
  data: string,
  store: Pick<Store, "getSession">,
  sessionKey: string,
  env: NodeJS.ProcessEnv,
  fallbackWorkspace?: string | null,
): Promise<void> {
  if (sessionKey.startsWith("remote:")) return;
  const row = store.getSession(sessionKey);
  const member = resolveMemberEmail(row?.createdBy);
  const workspace = row?.ws ?? fallbackWorkspace ?? null;
  if (workspace !== null) applyGitIdentityEnv(env, await resolveSessionGitEnv(data, workspace, member));
}

export class Jobs {
  readonly store: Store;
  private readonly readJobsEnds: (ids: readonly string[]) => Promise<Record<string, JobEnd>>;
  readonly dir: string;
  private readonly data: string;
  private readonly homeWorkspace: () => string | null;
  private readonly fence: () => Promise<Fence | null>;
  private notify: Notify;
  private link: Link;
  /// Where `stillfail-job notify` posts (the MCP endpoint's /jobs/notify).
  private notifyUrl = "";
  private notifyWait: PromiseWithResolvers<void> | null;
  // The actor must record failed starts before shutdown closes its program.
  private earlyStarts = new Set<Promise<Json>>();
  /// This station's sandboxes, by name and optional workspace (config.json's + default Colab sandboxes): where a sandbox's task runs.
  private sandboxes: (name: string, workspace?: string) => Sandbox | null = () => null;
  /// Usable Google Colab accounts for a workspace (profiles with `colab-auth.json` on disk).
  private colabAccounts: (workspace?: string) => ColabAccount[] = () => [];
  private onColabChange: (() => void) | null = null;
  private colabJobIds = new Set<string>();
  private running = new Map<string, Running>();
  private closing = false;
  // A sleep can stop the timer's clock while the schedule's wall clock advances.
  // The existing heartbeat checks their remaining times without reading the schedule index.
  checkSchedulesWallClock(): void {
    if (this.closing || this.scheduleWait === null || this.scheduleTargetAt === null ||
        this.scheduleArmedDelay === null || this.scheduleArmedMono === null) return;
    const remWall = this.scheduleTargetAt - this.store.now();
    const remMono = this.scheduleArmedDelay - (this.monoNow() - this.scheduleArmedMono);
    if (remWall <= 0 || Math.abs(remMono - remWall) > 15_000) this.rearmSchedules();
  }

  private clearScheduleWait(): void {
    this.scheduleWait = null;
    this.scheduleTargetAt = this.scheduleArmedDelay = this.scheduleArmedMono = null;
  }

  /// The one wait for the next schedule due (store/job-schedule.ts), armed again as schedules change and fire.
  private scheduleWait: Fiber.Fiber<void> | null = null;
  private scheduleTargetAt: number | null = null;
  private scheduleArmedDelay: number | null = null;
  private scheduleArmedMono: number | null = null;
  private readonly monoNow: () => number;
  private clock: Clock.Clock | undefined;
  /// The schedules whose command runs now (by job): its group and run, one at a time each.
  private scheduled = new Map<string, { pgid: number; runId: string; aborted?: boolean }>();
  /// Schedules whose command's group (a run of the process before, or one stopped here) is still being made to end:
  /// none of them runs again before it is gone (`runFired`).
  private endingGroups = new Map<string, Promise<void>>();
  /// Schedules whose last command group failed to exit after SIGKILL: kept blocked from starting a second run until cleared.
  private failedGroups = new Set<string>();
  /// Schedules whose last fire could not be written, by when each is looked at again (`fireDue`).
  private scheduleBackoff = new Map<string, number>();
  private scope: Scope.Closeable;
  /// Runs an effect as a fiber of these jobs' (a followed job's end): they end with it.
  private run: (effect: Effect.Effect<void>) => Promise<void>;
  /// Runs an effect on the jobs' clock but apart from them (a stop's grace goes on through a shutdown).
  private timed: (effect: Effect.Effect<void, Error>) => Promise<void>;
  private readonly endGroupFn: (pgid: number, graceMs: number) => Effect.Effect<void, Error>;
  private readonly groupAliveFn: (pgid: number) => boolean;
  private readonly stillOursFn: (entry: ProcessRow) => Promise<boolean>;
  private readonly isSystemStoppingFn: () => Promise<boolean>;
  private readonly bootTimeMsFn: () => Promise<number | null>;
  private stoppingIds = new Set<string>();
  /// What waits for an exit file to appear, by job id; the watch on jobs/exit that tells them.
  private exitHeard = new Map<string, () => void>();
  private exitWatch: FSWatcher | null = null;
  private machine: Machine;
  /// The program they run in, and whether it is theirs alone (no hub gave one).
  readonly program: ActorsProgram;
  private own: boolean;

  /// Where this station's sandboxes are found (sessions/agents.ts).
  setSandboxes(find: (name: string, workspace?: string) => Sandbox | null): void {
    this.sandboxes = find;
  }

  /// Where this station's usable Google Colab accounts are found per workspace (sessions/agents.ts).
  setColabAccounts(list: (workspace?: string) => ColabAccount[]): void {
    this.colabAccounts = list;
  }

  /// Notifies accounts when a Colab sandbox job starts or ends so the pool watcher attaches and overview updates.
  setOnColabChange(cb: () => void): void {
    this.onColabChange = cb;
  }

  constructor(options: JobsOptions) {
    this.notifyWait = options.waitForNotifyUrl === true ? Promise.withResolvers<void>() : null;
    this.store = options.store;
    // (looked up on each call, not bound once: a test may replace the store's)
    this.readJobsEnds = options.jobsEnds ?? (async (ids) => this.store.jobsEnds(ids));
    this.notify = options.notify;
    this.link = options.link;
    const dir = join(options.data, "jobs");
    this.dir = dir;
    this.data = options.data;
    this.homeWorkspace = options.homeWorkspace ?? (() => null);
    this.fence = options.fence ?? jobFence;
    for (const sub of ["logs", "bin", "exit"]) mkdirSync(join(dir, sub), { recursive: true }); // sync: once, as Jobs is made, before the station serves
    // `stillfail-job`, runnable by name from any shell or runtime (pion/cli: `notify`, `screen`, `show`; see
    // notifyEndpoint and screenEndpoint): the station's `stillfail-cli`, installed in each job's PATH.
    try {
      if (platform.installJobCommand(join(dir, "bin")) === null) log.warn("jobs", "no stillfail-cli: jobs have no stillfail-job");
    } catch (error) {
      log.warn("jobs", "could not install stillfail-job", { error: String(error) });
    }
    this.scope = Effect.runSync(Scope.make());
    const runtime = Scope.provide(FiberSet.makeRuntimePromise<never, void, never>(), this.scope);
    this.run = Effect.runSync(options.clock ? runtime.pipe(Effect.provideService(Clock.Clock, options.clock)) : runtime);
    const clock = options.clock;
    this.clock = clock;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.timed = (effect) => Effect.runPromise(clock ? effect.pipe(Effect.provideService(Clock.Clock, clock)) : effect);
    this.endGroupFn = options.endGroup ?? endGroup;
    this.groupAliveFn = options.groupAlive ?? groupAlive;
    this.stillOursFn = options.stillOurs ?? stillOurs;
    this.isSystemStoppingFn = options.isSystemStopping ?? defaultIsSystemStopping;
    this.bootTimeMsFn = options.bootTimeMs ?? defaultBootTimeMs;
    this.machine = options.machine ?? liveMachine;
    const given = options.program ?? null;
    const program = given ?? ActorsProgram.open(options.data, clock ?? liveClock);
    // (the program is built for every system the station runs on: a checkout that did not build it runs no job)
    if (program === null) throw new Error("the station's reader is not built here (pion/station/scripts/build.sh): no job can run");
    this.program = program;
    this.own = given === null;
    program.shell({ key: JOBS_KEY, runtime: "claude", asked: (f, args) => this.asked(f, args), told: (f, args) => this.told(f, args) });
    // The claims an earlier station left holding the screen: theirs still.
    void this.call("claims", [heldClaims(join(dir, SCREEN_FILE))]);
  }

  /// Asks the program's jobs `method`.
  private async call(method: string, args: Json[]): Promise<Json> {
    return await this.program.call(JOBS_KEY, method, args);
  }

  /// Where `stillfail-job notify` posts, once the endpoint listens.
  setNotifyUrl(url: string): void {
    this.notifyUrl = url;
    this.releaseNotifyWait();
  }

  releaseNotifyWait(): void {
    this.notifyWait?.resolve();
    this.notifyWait = null;
  }

  /// Who hears that a remote task's job changed (it ended, or said something): Remote, which tells the station that
  /// asked for it.
  private remoteHeard: ((job: JobRow) => void)[] = [];

  /// `f` whenever a remote task's job ends or says something.
  onRemote(f: (job: JobRow) => void): void {
    this.remoteHeard.push(f);
  }

  private remoteChanged(id: string): void {
    if (!id.startsWith("remote_")) return;
    const job = this.store.getJob(id);
    if (!job) return;
    for (const f of this.remoteHeard) {
      try {
        f(job);
      } catch (error) {
        log.warn("jobs", "remote task change not heard", { job: id, error: (error as Error).message });
      }
    }
  }

  /// A remote task's notices are kept by its job and returned to the source station by Remote, not told here.
  private tell(job: JobRow, text: string): void {
    if (job.sessionKey.startsWith("remote:")) return this.remoteChanged(job.id);
    this.say(job.sessionKey, text);
  }

  /// A word of the jobs' for a session's agent from outside them (its chat moved here with jobs started again,
  /// replica/retire.ts `movedSaid`): told as a job's end is, which wakes it.
  say(session: string, text: string, run?: string): void {
    try {
      this.notify(session, text, run);
    } catch (error) {
      log.warn("jobs", "job notice not given", { session, error: (error as Error).message });
    }
  }

  /// What the program asks of the station for its jobs.
  private async asked(f: string, args: Json[]): Promise<Json> {
    if (f.startsWith("store.")) {
      const method = f.slice("store.".length);
      const store = this.store as unknown as Record<string, (...a: Json[]) => Json>;
      if (typeof store[method] !== "function") throw new Error(`no store method ${method}`);
      const said = store[method]!(...args) ?? null;
      // (its end kept: it is no longer up from here on, though the program has yet to answer `exited`, its notice
      // and the queue still to come. Left up till then, `collect` kept its log and took its exit file, 2026-11-18)
      if (method === "jobEnded" && typeof args[0] === "string") this.running.delete(args[0]);
      return said;
    }
    const [a, b, c, d, e, g, h, i, k] = args;
    switch (f) {
      case "node.isDir":
        return await stat(a).then((s) => s.isDirectory(), () => false);
      case "node.newJob":
        return this.made(a, b, c, d, e, g, h, i, k);
      case "node.spawn":
        return await this.spawn(this.store.getJob(a)!, b === true, c ?? {});
      case "node.notify":
        this.say(a, b, typeof c === "string" && c !== "" ? c : undefined);
        return null;
      case "node.remoteChanged":
        this.remoteChanged(a);
        return null;
      case "node.pressure":
        return await this.machine.pressure().catch(() => null);
      case "node.inputIdle":
        return this.machine.inputIdle === undefined ? null : await this.machine.inputIdle();
      case "node.pidAlive":
        return pidAlive(a);
      case "node.keepClaims":
        await this.keepClaims(a);
        return null;
      case "node.tail":
        return await tail(a, b);
      case "node.lost":
        return await access(this.lostFile(a)).then(() => true, () => false);
      case "node.append":
        // (the program names no product but still.fail: its own line goes under this station's)
        await appendFile(a, typeof b === "string" && b.startsWith(PROGRAM_NOTE) ? ownNote(b.slice(PROGRAM_NOTE.length)) : b);
        return null;
      case "node.signal":
        signalGroup(a, b);
        return null;
      case "node.grace": {
        const running = this.running.get(a);
        if (running) await this.timed(this.grace(running));
        return null;
      }
      case "node.endLeftBehind": {
        const entry = this.leftBehind(a);
        if (entry) {
          if (await stillOurs(entry)) {
            log.warn("jobs", "ending a job an earlier station left running", { job: b, pgid: entry.pgid });
            try {
              await this.timed(this.endGroupFn(entry.pgid, STOP_GRACE_MS));
            } catch (error) {
              log.warn("jobs", "left-behind job group did not exit", { job: b, pgid: entry.pgid, error: (error as Error).message });
              return null;
            }
          }
          this.store.forgetProcess(entry.pgid);
        }
        return null;
      }
      case "node.recordedGroups": {
        const recorded = this.store.listProcesses().filter((p) => p.runtime === "job" && scheduleGroupJob(p) === null);
        // Each group asked after together, none waited on (stillOurs starts a process).
        return await Promise.all(recorded.map(async (p) => ({ pgid: p.pgid, label: p.label, ours: await stillOurs(p) })));
      }
      case "node.follow":
        this.follow(this.store.getJob(a)!, b);
        return null;
      case "node.readExit":
        return await this.readExitForRelaunch(a);
    }
    throw new Error(`no jobs' ask ${f}`);
  }

  /// What the program tells the station of its jobs, needing no answer.
  private told(f: string, args: Json[]): void {
    if (f === "log") {
      const [level, message, fields] = args;
      (level === "warn" ? log.warn : level === "error" ? log.error : log.info)("jobs", message, fields ?? {});
    } else if (f === "node.endGroup") {
      void this.timed(this.endGroupFn(args[0], STOP_GRACE_MS)).catch((e) => log.warn("jobs", "endGroup failed", { pgid: args[0], error: (e as Error).message }));
    }
  }

  /// Starts a job for `session`: `command` run by sh in `cwd`; a web service when it has a port. `checked`: its caller
  /// looked at `cwd` already (ops/places.ts), which is not looked at again here.
  start(session: string, name: string, command: string, cwd: string, port: number | null, watch: boolean, checked = false): Promise<JobRow> {
    return this.startId(session, name, command, cwd, port, watch, null, checked);
  }

  /// A remote task supplies a stable id. Its caller serializes starts; an existing record is never spawned again.
  /// `queue`: it waits in the station's queue (stillfail-pion) when there is no room for it now; `screen`: it uses the
  /// screen, one such at a time. `sandbox`: a sandbox's task, run in the chat's sandbox there (agents/sandbox.ts),
  /// never queued here: it takes nothing of this machine's.
  async startId(
    session: string, name: string, command: string, cwd: string, port: number | null, watch: boolean, id: string | null, checked = false,
    queue: { screen: boolean; small?: boolean } | null = null, sandbox: SandboxPlace | null = null,
  ): Promise<JobRow> {
    if (this.closing) throw new Error("the station is stopping");
    const start = this.call("startId", [session, name, command, cwd, port, watch, id, checked, queue, sandbox]);
    if (this.notifyWait !== null) this.earlyStarts.add(start);
    try {
      const job = await start;
      if (job === null) throw new Error("the station is stopping");
      return job as JobRow;
    } finally {
      this.earlyStarts.delete(start);
    }
  }

  /// A job's record, made and kept (what the program checked it may be).
  private made(
    session: string, name: string, command: string, cwd: string, port: number | null, watch: boolean, id: string | null,
    queue: { screen: boolean; small?: boolean } | null, sandbox: SandboxPlace | null,
  ): JobRow {
    const jobId = id ?? `job_${hex(4)}`;
    const shownName = name.trim() === "" ? (command.trim().split(/\s+/)[0] || "job") : [...name.trim()].slice(0, 60).join("");
    const job: JobRow = {
      log: join(this.dir, "logs", `${jobId}.log`),
      id: jobId,
      sessionKey: session,
      name: shownName,
      command,
      cwd,
      port,
      token: hex(16),
      state: "running",
      pgid: null,
      exitCode: null,
      startedAt: this.store.now(),
      endedAt: null,
      restarts: 0,
      watch,
      ...(queue !== null ? { queued: true, screen: queue.screen } : {}),
      ...(queue?.small === true ? { small: true } : {}),
      ...(sandbox !== null ? { sandbox } : {}),
    };
    // (a chat's 20, its schedules paused or not among them, counted in the write that keeps it: never one past)
    this.store.insertJob(job, { heldMost: true });
    return job;
  }

  /// What the station's memory watch (jobs/memory.ts) read of the memory on its own look: what the queue goes by as a
  /// task asks to start, the queue looking at it itself only while one waits.
  memorySeen(pressure: Pressure | null): void {
    void this.call("memorySeen", [pressure]);
  }

  /// A waiting task's place in line (1: the next), what blocks it, and what the queue measured (the memory's pressure);
  /// null for one not waiting. If it could start but another is ahead, `why` is null. Waiting for the screen, who has
  /// it.
  async queueOf(id: string): Promise<{ place: number; why: Why | null; holder?: string; decision: { memoryPressure: Pressure | null } } | null> {
    return await this.call("queueOf", [id]);
  }

  /// Who has the screen, for one waiting for it (not `except`, a job of its own): the task's name, the chat it is
  /// for and since when; a person using it; none when it is free.
  async screenHolder(except: string | null = null): Promise<string | null> {
    return await this.call("screenHolder", [except]);
  }

  /// `stillfail-job screen`: process `pid` of the job with this token asks for the screen (`take`, again each second
  /// while it waits) or gives it back (`give`). Whether it has it now, or where it is in line and who has it.
  async screenAsked(token: string, ask: "take" | "give", pid: number): Promise<{ screen: "yours" } | { screen: "waiting"; place: number; who: string | null } | { screen: "given" }> {
    return await this.call("screenAsked", [token, ask, pid]);
  }

  /// The claims that hold the screen, written down for the next station (in place: a reader never sees half of it).
  private async keepClaims(held: Json[]): Promise<void> {
    const path = join(this.dir, SCREEN_FILE);
    try {
      await writeFile(`${path}.${process.pid}`, JSON.stringify(held) + "\n");
      await rename(`${path}.${process.pid}`, path);
    } catch (error) {
      log.warn("jobs", "who has the screen not written down", { error: (error as Error).message });
    }
  }

  /// Where a job's exit code is written when it ends.
  exitFile(id: string): string {
    return join(this.dir, "exit", id);
  }

  /// Where a fenced job's scope says it ran there (linux-cgroup.ts FENCE).
  private scopeFile(id: string): string {
    return join(this.dir, "exit", `${id}.scope`);
  }

  /// Where the sandbox bridge says a job's connection to its sandbox was lost (agents/sandbox-bridge.mjs `lostFile`).
  private lostFile(id: string): string {
    return join(this.dir, "exit", `${id}.lost`);
  }

  private track(id: string, pgid: number, gone: Promise<void>): Running {
    let settle = () => {};
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const running: Running = { pgid, gone, settled, settle };
    this.running.set(id, running);
    return running;
  }

  /// How many jobs run here now.
  runningCount(): number {
    return this.running.size;
  }

  /// Whether its process is still the station's to end: so until its end is taken in (`ended`), after the store says it ended.
  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /// Reads a job's exit file during `relaunch()`. If a non-remote running job has a stale `143` (SIGTERM) exit file
  /// written before the current machine boot, deletes it and returns null so the job is relaunched.
  private async readExitForRelaunch(id: string): Promise<number | null> {
    const path = this.exitFile(id);
    const code = await readExitFile(path);
    if (code !== 143 || id.startsWith("remote_")) return code;
    const job = this.store.getJob(id);
    if (job === null || job.state !== "running" || job.sessionKey.startsWith("remote:")) return code;
    const [st, bootMs] = await Promise.all([
      stat(path).catch(() => null),
      this.bootTimeMsFn().catch(() => null),
    ]);
    if (st !== null && bootMs !== null && st.mtimeMs < bootMs) {
      await rm(path, { force: true }).catch(() => undefined);
      return null;
    }
    return code;
  }

  /// Its end said to the program, which takes it in (its record, its agent told, a service started again).
  private ended(id: string, running: Running, code: number | null, ranMs: number): Effect.Effect<void> {
    return Effect.promise(async () => {
      let skipFinalize = false;
      try {
        if (this.closing && !this.stoppingIds.has(id)) {
          skipFinalize = true;
        } else if ((code === 143 || code === null) && !id.startsWith("remote_")) {
          const job = this.store.getJob(id);
          if (job !== null && job.state === "running" && !job.sessionKey.startsWith("remote:") && !this.stoppingIds.has(id)) {
            if (await this.isSystemStoppingFn().catch(() => false)) {
              skipFinalize = true;
              await rm(this.exitFile(id), { force: true }).catch(() => undefined);
            }
          }
        }
        if (!skipFinalize) {
          await this.call("exited", [id, running.pgid, code, ranMs]);
        }
      } catch (error) {
        log.warn("jobs", "a job's end not taken in", { job: id, error: (error as Error).message });
      } finally {
        if (this.running.get(id) === running) this.running.delete(id);
        running.settle();
      }
      if (skipFinalize) return;
      // Its shell ended, and what it started and left running in its group was told to end (the program's SIGTERM):
      // what does not is made to, as a stop does. Left, they went on as orphans of nobody's (ppid 1) for good.
      if (!this.closing && this.groupAliveFn(running.pgid)) {
        await this.timed(this.endGroupFn(running.pgid, STOP_GRACE_MS)).catch((e) => log.warn("jobs", "endGroup failed", { job: id, pgid: running.pgid, error: (e as Error).message }));
      }
      const job = this.store.getJob(id);
      if (job !== null) await this.capLog(job.log);
      const sb = job?.sandbox !== undefined ? this.sandboxes(job.sandbox.sandbox, job.sandbox.workspace) : null;
      if (this.colabJobIds.delete(id) || (sb !== null && isColab(sb))) this.onColabChange?.();
    });
  }

  /// A job's log held to JOB_LOG_CAP where it is (its shell appends to it: `exec >>`), what it had kept in `<log>.1`.
  private async capLog(path: string): Promise<boolean> {
    if (!path.startsWith(this.dir + sep)) return false;
    try {
      return await rotateInPlace(path, JOB_LOG_CAP);
    } catch (error) {
      log.warn("jobs", "a job's log not held to its bound", { log: path, error: (error as Error).message });
      return false;
    }
  }

  /// The logs of the jobs up held to their bound (ops/storage.ts Upkeep), and the files of jobs long over or gone
  /// collected (`collect`).
  async upkeep(now: number): Promise<{ capped: number; collected: string[] }> {
    let capped = 0;
    for (const job of this.store.jobsUp()) if (await this.capLog(job.log)) capped++;
    return { capped, collected: await this.collect(now) };
  }

  /// The files in jobs/logs and jobs/exit of a job the store no longer has, unchanged for JOB_FILES_ORPHAN_MS (its
  /// session deleted: 1,702 logs, 1.0 GB, on a station, 2026-11-15), and the log of a job that ended JOB_LOGS_KEPT_MS
  /// ago, removed: its record stays, its log reads as empty (job_log). Of one up (running, or a service to start again)
  /// nothing. The job ids whose files went.
  async collect(now: number): Promise<string[]> {
    const gone = new Set<string>();
    const up = new Set(this.store.jobsUp().map((j) => j.id));
    const looked = new Map<string, { state: string; endedAt: number | null } | null>();
    // (each read of the store is synchronous: so many files, all kept, made no await at all, and 1,043 reads held the
    // main thread 4.5 s, 2026-11-18; one read each, `getJob`, ran 26 slow queries of up to 11 s in a row on 0.1.11116:
    // the jobs of COLLECT_BATCH_SIZE files are read at once, and the loop given back every COLLECT_YIELD_EVERY files)
    let since = 0;
    const idOf = (name: string, sub: "logs" | "exit") => (sub === "logs" ? /^(.+?)\.log(\.1(\.tmp)?)?$/.exec(name)?.[1] : /^(.+?)(\.(lost|scope|tmp))?$/.exec(name)?.[1]) ?? null;
    const isUp = (id: string) => up.has(id) || this.running.has(id);
    for (const sub of ["logs", "exit"] as const) {
      const dir = join(this.dir, sub);
      const names = await readdir(dir).catch(() => [] as string[]);
      // Visit nearby job_ends keys together, even across batch boundaries.
      names.sort();
      for (let offset = 0; offset < names.length; offset += COLLECT_BATCH_SIZE) {
        const end = Math.min(offset + COLLECT_BATCH_SIZE, names.length);
        if (offset > 0) {
          since = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const need: string[] = [];
        const asked = new Set<string>();
        for (let i = offset; i < end; i++) {
          const id = idOf(names[i]!, sub);
          if (id === null || isUp(id) || looked.has(id) || asked.has(id)) continue;
          asked.add(id);
          need.push(id);
        }
        if (need.length > 0) {
          let found: Record<string, { state: string; endedAt: number | null }>;
          try {
            found = await this.readJobsEnds(need);
          } catch (error) {
            // (the store could not say: nothing of these files is removed, and they are looked at again next time)
            log.warn("jobs", "jobs' ends not read: their files kept for now", { jobs: need.length, error: (error as Error).message });
            continue;
          }
          for (const id of need) looked.set(id, Object.hasOwn(found, id) ? found[id]! : null);
        }
        for (let i = offset; i < end; i++) {
          if (++since >= COLLECT_YIELD_EVERY) {
            since = 0;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          const name = names[i]!;
          const id = idOf(name, sub);
          if (id === null || isUp(id) || !looked.has(id)) continue;
          const job = looked.get(id)!;
          const file = join(dir, name);
          if (job === null) {
            const st = await lstat(file).catch(() => null);
            if (st === null || now - st.mtimeMs < JOB_FILES_ORPHAN_MS) continue;
          } else if (job.state === "running" || job.endedAt === null || now - job.endedAt < JOB_LOGS_KEPT_MS) continue;
          // (started again while the loop was given back)
          if (isUp(id)) continue;
          await rm(file, { force: true }).catch(() => undefined);
          gone.add(id);
        }
      }
    }
    if (gone.size > 0) log.info("jobs", "files of jobs long over or gone removed", { jobs: gone.size });
    return [...gone];
  }

  /// Runs a job's command, and follows it to its end: its group. `extra`: variables it is given besides (the queue's
  /// CPUs).
  private async spawn(job: JobRow, restarted: boolean, extra: Record<string, string> = {}): Promise<number> {
    if (this.notifyWait !== null) await this.notifyWait.promise;
    if (this.closing) throw new Error("the station is stopping");
    // Made (or found) here, so a log that cannot be written is said now; the shell opens it itself (below).
    await (await open(job.log, "a")).close();
    const exit = this.exitFile(job.id);
    await rm(exit, { force: true });
    await rm(`${exit}.tmp`, { force: true });
    await rm(this.lostFile(job.id), { force: true });
    await rm(this.scopeFile(job.id), { force: true });
    // With the variables the station's owners set for what it starts for its agents (ops/agent-env.ts).
    const env: NodeJS.ProcessEnv = withWindowsUtf8Env({ ...platform.prependPath(startEnv(), join(this.dir, "bin")), ...extra });
    await applyJobGitIdentity(this.data, this.store, job.sessionKey, env, this.homeWorkspace());
    env.STILLFAIL_JOB_ID = job.id;
    env.STILLFAIL_JOB_TOKEN = job.token;
    env.STILLFAIL_JOB_NOTIFY = this.notifyUrl;
    // Web services of the workspace's other stations, through the same door (mesh/peer-http.ts).
    if (this.notifyUrl !== "") env.STILLFAIL_PEER_HTTP = this.notifyUrl.replace(/\/jobs\/notify$/, "/peer");
    if (job.port !== null) env.PORT = String(job.port);
    // A group of its own (detached: pgid = its pid; on Windows the job of the runner it runs under), not ended with the
    // station. The shell appends to the log itself: Git's sh on Windows cannot write to a file Node opened for
    // appending (its handle may only append). Lower than the station (ops/nice.ts): nice runs the shell in its own
    // process, the pid the same.
    const shell: [string, string[]] = [await platform.posixShellSoon(env), ["-c", `exec >>"$3" 2>&1; ${jobWrapperFor()}`, JOB_COMMAND_NAME, job.command, exit, job.log]];
    // A sandbox's task (agents/sandbox.ts): its command runs there through the bridge, which the shell here runs
    // in its place: its output comes back to the log here, its exit code to the exit file here.
    let colabJob = false;
    if (job.sandbox !== undefined) {
      const ws = job.sandbox.workspace;
      const sandbox = this.sandboxes(job.sandbox.sandbox, ws);
      if (sandbox === null) throw new Error(`no sandbox ${job.sandbox.sandbox} in this station's config.json any more`);
      const door = Number(new URL(this.notifyUrl || "http://127.0.0.1:0").port);
      colabJob = isColab(sandbox);
      const accounts = colabJob ? this.colabAccounts(ws) : [];
      shell[1][3] = sandboxCommand(this.data, sandbox, job.sandbox, job.command, job.cwd, door > 0 ? [door] : [], this.lostFile(job.id), process.execPath, accounts);
    }
    // Where `stillfail-job screen` asks for the screen: this machine's, which a sandbox's commands do not have (and
    // their processes are not this machine's to look at).
    else if (this.notifyUrl !== "") env.STILLFAIL_JOB_SCREEN = this.notifyUrl.replace(/\/notify$/, "/screen");
    // On this machine (not a sandbox's), fenced in a memory-capped cgroup scope where the station can (linux-cgroup.ts).
    const fence = job.sandbox === undefined ? await this.fence() : null;
    const started = fence !== null ? fencedShell(shell, fence, this.scopeFile(job.id)) : shell;
    const child = startLasting(...niced(...started), {
      cwd: job.cwd, env, stdio: "ignore",
    });
    child.on("error", () => {});
    const pgid = child.pid;
    if (pgid === undefined) throw new Error("the job ended before it started");
    this.store.recordProcess(pgid, this.store.now(), "job", `job: ${job.name}`);
    this.store.jobStarted(job.id, pgid, restarted);
    if (colabJob) {
      this.colabJobIds.add(job.id);
      this.onColabChange?.();
    }
    // another station's chat's task, begun: remembered past it and its session (the workspace's card counts them)
    if (!restarted && job.sessionKey.startsWith("remote:")) this.store.noteRemoteRun(job.id, job.sessionKey, this.store.now());
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    const running = this.track(job.id, pgid, exited.then(() => undefined));
    const began = this.store.now();
    void this.run(Effect.promise(() => exited).pipe(Effect.flatMap((code) => this.ended(job.id, running, code, this.store.now() - began)))).catch(() => undefined);
    return pgid;
  }

  /// The end of a job an earlier station started (not this one's child): its exit file appearing (heard from the watch
  /// on jobs/exit), or its leader gone (looked at once a second: that end writes no file and has no event). The file is
  /// looked for once a second too only where the directory is not watched (four jobs followed on a station,
  /// 2026-10-25). Every look at the file is off the main thread; one asked while another is out is made once that one
  /// comes back, so a write it may have missed is not.
  private leaderGone(id: string, pgid: number): Effect.Effect<void> {
    const exit = this.exitFile(id);
    const there = () => access(exit).then(() => true, () => false);
    const heard = Effect.callback<void>((resume) => {
      let done = false;
      let looking = false;
      let again = false;
      const look = (): void => {
        if (done) return;
        if (looking) {
          again = true;
          return;
        }
        looking = true;
        void there().then((is) => {
          looking = false;
          if (done) return;
          if (is) {
            done = true;
            resume(Effect.void);
          } else if (again) {
            again = false;
            look();
          }
        });
      };
      this.exitHeard.set(id, look);
      this.watchExits();
      // Written before the watch began: no event tells it.
      look();
      return Effect.sync(() => {
        done = true;
        if (this.exitHeard.get(id) === look) this.exitHeard.delete(id);
      });
    });
    const looked = Effect.promise(async () => !pidAlive(pgid) || (this.exitWatch === null && (await there()))).pipe(
      Effect.repeat({ schedule: Schedule.spaced(FOLLOW_LOOK_MS), until: (gone) => gone }),
      Effect.asVoid,
    );
    return Effect.race(looked, heard);
  }

  /// The watch on jobs/exit (one for all followed jobs), while any is followed.
  private watchExits(): void {
    if (this.exitWatch !== null) return;
    try {
      // No name: the system let events go or ran them together (an overflowed inotify queue, FSEvents' coalescing), so
      // every job followed looks again.
      this.exitWatch = watch(join(this.dir, "exit"), (_event, file) => {
        if (file) this.exitHeard.get(file.toString())?.();
        else for (const look of [...this.exitHeard.values()]) look();
      });
      this.exitWatch.unref();
      this.exitWatch.on("error", () => {});
    } catch {
      // Not watched: the look once a second still finds it.
    }
  }

  /// Follows a job an earlier station started (it went on through the restart) to its end.
  private follow(job: JobRow, pgid: number): void {
    let heard = () => {};
    const gone = new Promise<void>((resolve) => (heard = resolve));
    const running = this.track(job.id, pgid, gone);
    const began = this.store.now() - Math.max(0, this.store.now() - job.startedAt);
    const id = job.id;
    void this.run(
      this.leaderGone(id, pgid).pipe(
        Effect.andThen(Effect.sync(() => heard())),
        // What its shell wrote, if it did.
        Effect.andThen(Effect.promise(() => readExitFile(this.exitFile(id)))),
        Effect.flatMap((code) => this.ended(id, running, code, this.store.now() - began)),
      ),
    ).catch(() => undefined);
  }

  /// A stop's wait for a job's end: its leader's comes as an event; members it left behind have none, and are looked at
  /// within the grace. Killed if not ended by then, and its end taken in.
  private grace(running: Running): Effect.Effect<void> {
    return Effect.gen(function* () {
      yield* Effect.promise(() => running.gone).pipe(
        Effect.andThen(
          Effect.repeat(Effect.sync(() => groupAlive(running.pgid)), {
            schedule: Schedule.spaced(STOP_LOOK_MS),
            until: (alive) => !alive,
          }),
        ),
        Effect.timeoutOption(STOP_GRACE_MS),
      );
      if (groupAlive(running.pgid)) signalGroup(running.pgid, "SIGKILL");
      yield* Effect.promise(() => running.settled).pipe(Effect.timeoutOption(STOP_SETTLE_MS));
    });
  }

  /// Stops a job: its process group asked to end, then made to.
  async stop(id: string): Promise<JobRow> {
    const own = this.store.getJob(id);
    if (own?.kind === "schedule") return await this.endSchedule(id);
    this.stoppingIds.add(id);
    try {
      const job = await this.call("stop", [id]);
      return (job ?? this.store.getJob(id)) as JobRow;
    } finally {
      this.stoppingIds.delete(id);
    }
  }

  /// The record of a job's group an earlier station started (not one this station follows).
  private leftBehind(pgid: number): ProcessRow | null {
    for (const r of this.running.values()) if (r.pgid === pgid) return null;
    const entry = this.store.processByGroup(pgid);
    return entry?.runtime === "job" ? entry : null;
  }

  /// Stops a job for someone on the pages: its agent is told who did (it did not ask for it), if it was at work within
  /// AWAKE; an idle one is not woken for it.
  async stopFor(id: string, who: string): Promise<JobRow> {
    const job = await this.stop(id);
    if (this.awake(job.sessionKey)) this.tell(job, `${named(job)} was stopped by ${who} from still.fail's page.`);
    return job;
  }

  /// Stops every job and service that runs or waits to start again, `why` written at the end of each one's log: the
  /// station left its workspace, and does no work outside one; or it starts already out of it, and what an earlier
  /// station left running (it ended before it could stop them) is ended. Agents are not told (no turn runs meanwhile,
  /// and telling them once it is back would wake them all); a job's state and log say it when one looks. `only`: those
  /// of some sessions alone (a station retired from one workspace stops that one's chats' jobs: replica/retire.ts).
  async stopAll(why: string, only: (job: JobRow) => boolean = () => true): Promise<void> {
    for (const job of this.store.jobsUp().filter(only)) {
      log.warn("jobs", "stopping a job", { job: job.id, why });
      try {
        await this.stop(job.id);
      } catch (error) {
        log.warn("jobs", "job not stopped", { job: job.id, error: (error as Error).message });
        continue;
      }
      await appendFile(job.log, `\n${ownNote(`stopped: ${why}`)}\n`).catch(() => undefined);
    }
  }

  /// Takes a session's jobs that are over off its record (the pages' 清掉已结束的), their logs with them: the ids gone.
  async clearEnded(session: string): Promise<string[]> {
    const gone = this.store.clearEndedJobs(session);
    await Promise.all(gone.map(async ([id, file]) => {
      if (file.startsWith(this.dir + sep)) await rm(file, { force: true });
      await rm(this.exitFile(id), { force: true });
      await rm(`${this.exitFile(id)}.tmp`, { force: true });
      await rm(this.scopeFile(id), { force: true });
    }));
    return gone.map(([id]) => id);
  }

  /// Whether a session's agent is in a turn, or was within AWAKE.
  private awake(session: string): boolean {
    const s = this.store.getSession(session);
    return s !== null && (s.running || this.store.now() - s.lastActiveAt < AWAKE_MS);
  }

  /// After a start of the station: what still runs is followed again; what ended meanwhile is told as ended; what was
  /// running and is gone without a word (the machine restarted, or an older station ended it) runs again, and its agent
  /// is told; a service waiting to start again starts. Groups of jobs no longer running are ended.
  async relaunch(): Promise<void> {
    // (the groups of schedules' commands the process before left running: ended, no run of theirs again till gone)
    for (const p of this.store.listProcesses()) {
      const id = scheduleGroupJob(p);
      if (id === null) continue;
      if (!(await this.stillOursFn(p))) {
        this.store.forgetProcess(p.pgid);
        continue;
      }
      log.warn("jobs", "ending a schedule's command an earlier station left running", { job: id, pgid: p.pgid });
      void this.endingGroup(id, p.pgid).catch((e) => log.warn("jobs", "leftover schedule group did not exit", { job: id, pgid: p.pgid, error: (e as Error).message }));
    }
    await this.call("relaunch", []);
    // (what the process before ran of a schedule's command ended with it: its runs failed, cut off; then the next due)
    this.store.scheduleRunsCutOff();
    // (the wakes it opened and never told, it ending first: told now, each once by its run)
    for (const f of this.store.scheduleWakesUntold()) {
      try {
        this.notify(f.session, scheduleWakeText(f.name, f.jobId, f.prompt, f.manual), f.runId);
      } catch (error) {
        log.warn("jobs", "a schedule's wake not told again", { job: f.jobId, error: (error as Error).message });
      }
    }
    this.rearmSchedules();
  }

  // ── schedules (store/job-schedule.ts): no process between runs, one wait for the next due ──

  /// A job on its own schedule (`job_start` with `schedule`): `command` run once at each time ("" none: its agent woken
  /// with `prompt`). Refused, saying why, where its schedule cannot be read.
  startSchedule(session: string, name: string, command: string, cwd: string, schedule: string, tz: string, prompt: string, summary = ""): JobRow {
    if (this.closing) throw new Error("the station is stopping");
    if (this.store.jobsHeldFull(session)) throw new Error("this chat has 20 jobs already");
    const now = this.store.now();
    // (a command of blanks is none: a wake, as every read of it says)
    command = command.trim();
    const spec = parseSchedule(schedule, tz, command === "" ? "wake" : "command", now);
    if ("error" in spec) throw new Error(spec.error);
    const next = nextRunAfter(spec, now);
    if (next === null) throw new Error("that schedule never runs");
    // (named by what it is for, else its schedule: never its prompt, which no list of jobs carries)
    const shownName = name.trim() !== "" ? name : summary.trim() !== "" ? [...summary.trim()].slice(0, 40).join("") : schedule.trim() || "schedule";
    const job = this.scheduleRow(session, shownName, command, cwd, `job_${hex(4)}`);
    this.store.insertSchedule(job, scheduleJson(spec), prompt, next, { summary, heldMost: true });
    this.rearmSchedules();
    return this.store.getJob(job.id) ?? job;
  }

  /// A schedule a move brought here (move/jobs.ts, `CarriedJob.schedule`): kept as it was there, by its id there where
  /// that is free here (store `insertSchedule`: one running or paused here of it taken as it is, a move asked again; one
  /// stopped here taken up again with what it brings where `restore`, it moving back or a move undone), its runs and slot
  /// with it, its next run the next time to come from now, paused where it was; a once whose time passed on its way
  /// over, never run at once.
  adoptSchedule(session: string, name: string, command: string, cwd: string, carried: CarriedSchedule): JobRow {
    const spec = scheduleOfJson(carried.json);
    if (spec === null) throw new Error("its schedule cannot be read here");
    const now = this.store.now();
    const next = nextRunAfter(spec, now);
    const job = this.scheduleRow(session, name, command.trim(), cwd, carried.id ?? `job_${hex(4)}`);
    this.store.insertSchedule(job, scheduleJson(spec), carried.prompt, next, {
      summary: carried.summary, paused: carried.paused, lastSlot: carried.lastSlot, runCount: carried.runCount, runs: carried.runs, over: next === null,
      restore: carried.restore === true, heldMost: true, moveLease: carried.lease ?? null,
    });
    this.rearmSchedules();
    return this.store.getJob(job.id) ?? job;
  }

  /// A schedule's row as it is first kept (`made`'s, with no process).
  private scheduleRow(session: string, name: string, command: string, cwd: string, id: string): JobRow {
    return {
      log: join(this.dir, "logs", `${id}.log`), id, sessionKey: session, name: [...name.trim()].slice(0, 60).join("") || "schedule", command, cwd, port: null,
      token: hex(16), state: "running", pgid: null, exitCode: null, startedAt: this.store.now(), endedAt: null, restarts: 0, watch: true,
    };
  }

  /// Schedule `id` paused, resumed, run now (`trigger`) or changed (`update`: a new schedule, zone, prompt), as its
  /// agent's job_manage or a person's page asks. Throws why not. `withRun`: written with a run now (`triggerSchedule`).
  manageSchedule(id: string, action: "pause" | "resume" | "trigger" | "update", change: { schedule?: string; tz?: string; prompt?: string } = {}, withRun?: () => void): JobRow {
    const job = this.store.getJob(id);
    if (job === null) throw new Error(`no job ${id}`);
    if (job.kind !== "schedule") throw new Error(`${named(job)} runs on no schedule`);
    if (job.state !== "running" && job.state !== "paused") throw new Error(`${named(job)} is ${job.state}`);
    const now = this.store.now();
    const kept = this.store.scheduleOf(id);
    const spec = scheduleOfJson(kept?.scheduleJson);
    if (action === "pause") {
      if (job.state === "paused") return job;
      this.store.pauseSchedule(id);
    } else if (action === "resume") {
      if (job.state === "running") return job;
      this.store.resumeSchedule(id, spec !== null ? nextRunAfter(spec, now) : null);
    } else if (action === "trigger") {
      const fired = this.store.triggerSchedule(id, withRun);
      if (fired !== null) this.runFired(fired);
    } else {
      let json: string | null = null;
      let next: number | null = null;
      if (change.schedule === undefined && change.tz !== undefined && spec !== null && spec.type !== "cron") {
        // (a zone alone for an interval or a time once: the same instants, read in it)
        const zoned = parseSchedule("every 1d", change.tz, spec.mode, now);
        if ("error" in zoned) throw new Error(zoned.error);
        const made = { ...spec, tz: zoned.tz };
        json = scheduleJson(made);
        next = nextRunAfter(made, now);
      } else if (change.schedule !== undefined || change.tz !== undefined) {
        const given = change.schedule ?? (spec?.type === "cron" ? spec.expr : "");
        if (given.trim() === "") throw new Error("give the schedule anew with its zone");
        const made = parseSchedule(given, change.tz ?? spec?.tz ?? "UTC", job.command.trim() === "" ? "wake" : "command", now);
        if ("error" in made) throw new Error(made.error);
        json = scheduleJson(made);
        next = nextRunAfter(made, now);
      }
      if (change.prompt !== undefined && change.prompt.trim() === "" && job.command.trim() === "") throw new Error("a wake schedule requires a prompt");
      this.store.updateSchedule(id, json, change.prompt ?? null, next);
    }
    this.rearmSchedules();
    return this.store.getJob(id) ?? job;
  }

  /// Schedule `id` stopped (`job_stop`, a person's page, its chat archived): its command's run, if one runs, ended.
  private async endSchedule(id: string): Promise<JobRow> {
    this.store.stopSchedule(id);
    await this.drainScheduled(id);
    return this.store.getJob(id) as JobRow;
  }

  /// Ends schedule `id`'s active command group (and any restart-leftover group) without writing a stop to the store
  /// (already committed by `stopScheduleForMove`). Verifies `stillOurs` before signalling persisted PGIDs and propagates
  /// group-termination failures (never swallows).
  async drainScheduled(id: string): Promise<void> {
    await this.endScheduled(id);
    const leftover = this.endingGroups.get(id);
    if (leftover !== undefined) await leftover;
    for (const p of this.store.listProcesses()) {
      if (scheduleGroupJob(p) !== id) continue;
      if (!(await this.stillOursFn(p))) {
        this.store.forgetProcess(p.pgid);
        continue;
      }
      if (this.groupAliveFn(p.pgid)) await this.endingGroup(id, p.pgid, true);
      else this.store.forgetProcess(p.pgid);
    }
    this.failedGroups.delete(id);
    this.rearmSchedules();
  }

  /// The schedules of session `key` stopped (its chat archived or deleted).
  async endSchedulesOf(key: string): Promise<void> {
    for (const id of this.store.stopSchedulesOf(key)) {
      await this.endScheduled(id).catch((e) => log.warn("jobs", "schedule group did not exit", { job: id, error: (e as Error).message }));
    }
    this.rearmSchedules();
  }

  /// Whether a run's stop was asked while it ran (read again after an await: never narrowed away).
  private scheduledAborted(entry: { aborted?: boolean }): boolean {
    return entry.aborted === true;
  }

  /// Schedule `id`'s command's run, if one is under way, ended: one not started yet never starts (`aborted`), one
  /// started its group ended (never a group of none: pgid 0 would be the station's own).
  private async endScheduled(id: string): Promise<void> {
    const running = this.scheduled.get(id);
    if (running === undefined) return;
    running.aborted = true;
    if (running.pgid > 0) await this.endingGroup(id, running.pgid, false);
  }

  /// Schedule `id`'s command's group `pgid` made to end, the schedule run again by no fire till it is gone; forgotten as
  /// a job's process only once confirmed exited (`forget`). Rejects if termination fails or the group remains alive.
  private endingGroup(id: string, pgid: number, forget = true): Promise<void> {
    const before = this.endingGroups.get(id) ?? Promise.resolve();
    const ending = before.catch(() => undefined).then(() => this.timed(this.endGroupFn(pgid, STOP_GRACE_MS))).then(
      () => {
        if (forget) this.store.forgetProcess(pgid);
        this.failedGroups.delete(id);
      },
      (err) => {
        this.failedGroups.add(id);
        throw err;
      },
    );
    void ending.catch(() => undefined).finally(() => {
      if (this.endingGroups.get(id) === ending) {
        this.endingGroups.delete(id);
        // (what came due meanwhile, held back, fired now)
        this.rearmSchedules();
      }
    });
    this.endingGroups.set(id, ending);
    return ending;
  }

  /// The one wait for the next schedule due, armed again: none where none is; at least `retry` where one is due already
  /// (a look left it due: its write failed, so it is never looked at again at once).
  rearmSchedules(retry = 0): void {
    const old = this.scheduleWait;
    this.clearScheduleWait();
    if (old !== null) Effect.runFork(Fiber.interrupt(old));
    if (this.closing) return;
    const at = this.store.scheduleNextDue();
    if (at === null) return;
    const now = this.store.now();
    const delay = at <= now ? retry : at - now;
    this.scheduleTargetAt = now + delay;
    this.scheduleArmedDelay = delay;
    this.scheduleArmedMono = this.monoNow();
    const wait = Effect.sleep(delay).pipe(Effect.andThen(Effect.sync(() => this.fireDue()))); // timer: next scheduled job wall-clock trigger
    this.scheduleWait = Effect.runFork(this.clock ? wait.pipe(Effect.provideService(Clock.Clock, this.clock)) : wait);
  }

  private fireDue(): void {
    this.clearScheduleWait();
    if (this.closing) return;
    let full = false;
    try {
      // (held back: one whose last command's group is still made to end, its time taken as it ends: `endingGroup`; one
      // whose last fire could not be written, till its retry, the others due fired meanwhile)
      const now = this.store.now();
      const held = new Set([...this.endingGroups.keys(), ...this.failedGroups]);
      for (const [id, at] of this.scheduleBackoff) {
        if (at > now) held.add(id);
        else this.scheduleBackoff.delete(id);
      }
      const look = this.store.fireSchedulesDue(held);
      for (const id of look.failed) this.scheduleBackoff.set(id, now + SCHEDULE_RETRY_MS);
      full = look.full;
      for (const f of look.fired) this.runFired(f);
    } catch (error) {
      log.warn("jobs", "schedules not fired", { error: (error as Error).message });
    }
    // (more due than one look fires: looked at again at once; one still due held back or its write failed: after
    // SCHEDULE_RETRY_MS, never at once)
    this.rearmSchedules(full ? 0 : SCHEDULE_RETRY_MS);
  }

  /// What a fire started: its agent woken with the prompt, its run handed to the turn it wakes (`wake`); or its command
  /// run once, never two at a time (`command`).
  private runFired(f: ScheduleFired): void {
    if (f.mode === "wake") {
      this.notify(f.session, scheduleWakeText(f.name, f.jobId, f.prompt, f.manual), f.runId);
      return;
    }
    // (never two at a time: nor while the group of the one before is still being made to end or failed SIGKILL)
    if (this.scheduled.has(f.jobId) || this.endingGroups.has(f.jobId) || this.failedGroups.has(f.jobId)) {
      this.store.scheduleRunSkipped(f.jobId, f.runId, "noop", "its run before is still under way");
      return;
    }
    const job = this.store.getJob(f.jobId);
    if (job === null) return;
    void this.runScheduled(job, f).catch((error) => {
      this.scheduled.delete(f.jobId);
      const why = (error as Error).message;
      this.store.scheduleRunSkipped(f.jobId, f.runId, "failed", why);
      // (its command could not start, its directory gone or the like: its agent told, as of a failed run)
      if (this.store.getJob(f.jobId)?.state !== "stopped") this.notify(f.session, scheduleFailedText(f.name, f.jobId, 1, why));
    });
  }

  /// Schedule `job`'s command run once for `f`, in a group of its own, writing to its log: its run said `ok` as it
  /// exits 0 (its agent woken only where it has a prompt), `failed` with its output's end otherwise, its agent told.
  private async runScheduled(job: JobRow, f: ScheduleFired): Promise<void> {
    const entry: { pgid: number; runId: string; aborted?: boolean } = { pgid: 0, runId: f.runId };
    this.scheduled.set(job.id, entry);
    await (await open(job.log, "a")).close();
    const env: NodeJS.ProcessEnv = { ...platform.prependPath(startEnv(), join(this.dir, "bin")) };
    await applyJobGitIdentity(this.data, this.store, job.sessionKey, env, this.homeWorkspace());
    env.STILLFAIL_JOB_ID = job.id;
    env.STILLFAIL_JOB_TOKEN = job.token;
    env.STILLFAIL_JOB_NOTIFY = this.notifyUrl;
    const sh = await platform.posixShellSoon(env);
    // (its command a shell's own, as a job's: never its words or its log as the command's arguments; fenced in a
    // memory-capped scope as a job's is where the station can, linux-cgroup.ts)
    // (the shape of a job's own shell, `-c <script> <name> <command> <exit> <log>`, which a fence wraps: its exit file
    // written only where its scope was killed, its code read off its process)
    const exitAt = join(this.dir, "exit", `${job.id}.run`);
    await mkdir(dirname(exitAt), { recursive: true });
    await rm(exitAt, { force: true });
    const shell: [string, string[]] = [sh, ["-c", 'exec >>"$3" 2>&1; /bin/sh -c "$1"', JOB_COMMAND_NAME, job.command, exitAt, job.log]];
    const fence = await this.fence();
    const started = fence !== null ? fencedShell(shell, fence, this.scopeFile(job.id)) : shell;
    // (stopped, or the station stopping, while it was being made ready, after its last wait: never started; from here
    // to its group kept nothing waits)
    if (this.scheduledAborted(entry) || this.closing || this.store.getJob(job.id)?.state === "stopped") {
      this.scheduled.delete(job.id);
      this.store.scheduleRunSkipped(job.id, f.runId, "failed", "stopped before it started");
      return;
    }
    const child = startLasting(...niced(...started), { cwd: job.cwd, env, stdio: "ignore" });
    child.on("error", () => {});
    const pgid = child.pid;
    if (pgid === undefined) throw new Error("its command ended before it started");
    entry.pgid = pgid;
    // (its group kept as its schedule's: one a restart finds left behind is ended before it runs again, `relaunch`)
    this.store.recordProcess(pgid, this.store.now(), "job", scheduleGroupLabel(job.id));
    const code = await new Promise<number>((resolve) => child.once("exit", (c, signal) => resolve(c ?? (signal !== null ? 128 : 1))));
    // (what its shell left running in its group made to end, as a job's end does, before it may run again)
    if (groupAlive(pgid)) await this.endingGroup(job.id, pgid, false);
    this.store.forgetProcess(pgid);
    await rm(exitAt, { force: true });
    this.scheduled.delete(job.id);
    const stopped = this.scheduledAborted(entry) || this.store.getJob(job.id)?.state === "stopped";
    const said = code === 0 ? "" : await tail(job.log, 8).catch(() => "");
    // (a run stopped wakes nobody, whatever its command said as it ended)
    if (code === 0 && f.prompt.trim() !== "" && !stopped) {
      this.store.scheduleRunWaking(job.id, f.runId);
      this.notify(job.sessionKey, scheduleWakeText(job.name, job.id, f.prompt, f.manual), f.runId);
      return;
    }
    this.store.scheduleRunExited(job.id, f.runId, code, code === 0 ? "" : said);
    if (code !== 0 && !stopped) this.notify(job.sessionKey, scheduleFailedText(job.name, job.id, code, said));
  }

  /// The station stops: its jobs go on (the next station takes them up); what followed them and the services' restart
  /// pauses end here.
  async shutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.rearmSchedules();
    this.releaseNotifyWait();
    // (what is let go of let go of even where the program could not be asked: a program of its own left running else)
    try {
      await this.call("shutdown", []);
      await Promise.allSettled(this.earlyStarts);
    } finally {
      this.exitWatch?.close();
      this.exitWatch = null;
      await Effect.runPromise(Scope.close(this.scope, Exit.void));
      if (this.own) await this.program.close();
    }
  }

  /// `stillfail-job notify`: the job with this token tells its agent something.
  async notified(token: string, text: string): Promise<void> {
    await this.call("notified", [token, text]);
  }

  /// A job as the agent reads it: a service with its link.
  view(job: JobRow): Json {
    const v = jobJson(job);
    if (job.port !== null) v.link = this.link(job.sessionKey, job.id);
    return v;
  }
}

/// POST /jobs/notify on the MCP endpoint (server.rs `answer_mcp`): a job's `stillfail-job notify`, its token as the
/// bearer, its words as the body (at most 64 KiB). The HTTP wiring is the server's: it gives the authorization header
/// and the body read so far (more than the limit is refused).
export async function notifyEndpoint(jobs: Jobs, authorization: string | undefined, body: Buffer | string): Promise<{ status: number; body: Json }> {
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  if (bytes.length > NOTIFY_BODY_LIMIT) return { status: 400, body: { error: "length limit exceeded" } };
  try {
    await jobs.notified(token, new TextDecoder("utf-8").decode(bytes));
    return { status: 200, body: { ok: true } };
  } catch (error) {
    return { status: 400, body: { error: (error as Error).message } };
  }
}

/// POST /jobs/report on the MCP endpoint: a job's `stillfail-job report`, its token as the bearer as notify's,
/// `{outcome?, summary}` or its words as the body: what came of its run (store job-runs.ts `reportJobRun`).
export async function reportEndpoint(jobs: Jobs, authorization: string | undefined, body: Buffer | string): Promise<{ status: number; body: Json }> {
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  if (bytes.length > NOTIFY_BODY_LIMIT) return { status: 400, body: { error: "length limit exceeded" } };
  const job = token === "" ? null : jobs.store.jobByToken(token);
  if (job === null) return { status: 400, body: { error: "unknown job token" } };
  const text = new TextDecoder("utf-8").decode(bytes);
  let outcome = "changed";
  let summary = text.trim();
  try {
    const j = JSON.parse(text) as unknown;
    if (j !== null && typeof j === "object" && !Array.isArray(j)) {
      const o = j as Record<string, unknown>;
      outcome = typeof o.outcome === "string" && o.outcome !== "" ? o.outcome : "changed";
      summary = typeof o.summary === "string" ? o.summary.trim() : "";
    }
  } catch {}
  if (!JOB_RUN_OUTCOMES.includes(outcome)) return { status: 400, body: { error: "outcome is changed, ok, noop or failed" } };
  if (summary === "") return { status: 400, body: { error: "empty report" } };
  jobs.store.reportJobRun(job.id, outcome, summary, true);
  return { status: 200, body: { ok: true } };
}

/// POST /jobs/screen on the MCP endpoint: a job's `stillfail-job screen`, its token as the bearer, `take <pid>` or
/// `give <pid>` as the body (`Jobs.screenAsked`): `{screen: "yours"}`, `{screen: "waiting", place}`, `{screen:
/// "given"}`, or `{error}`.
export async function screenEndpoint(jobs: Jobs, authorization: string | undefined, body: Buffer | string): Promise<{ status: number; body: Json }> {
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  const asked = /^(take|give) ([0-9]{1,10})\s*$/.exec(typeof body === "string" ? body : body.toString("utf8"));
  if (asked === null) return { status: 400, body: { error: "take <pid> or give <pid>" } };
  try {
    return { status: 200, body: await jobs.screenAsked(token, asked[1] as "take" | "give", Number(asked[2])) };
  } catch (error) {
    return { status: 400, body: { error: (error as Error).message } };
  }
}

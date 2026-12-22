// The station's Chrome as a process ("The station's browser"): found on the machine, started as
// a normal browser on a profile of its own with a DevTools port, found again by a station process that did not start
// it (it outlives a handover, as jobs do), and ended. What it is used for is browser.ts's.
//
// It is started as a person's browser would be, so that sites let it sign in: no --enable-automation, no
// --remote-debugging-pipe; headless, so that it opens no window on the machine at all (its tabs are seen and driven
// from people's apps; headful only when asked). Two things still tell a site it is
// driven, and are undone: Chrome says navigator.webdriver = true of any browser it lets be debugged (undone by
// --disable-blink-features=AutomationControlled), and a headless one says HeadlessChrome in its user agent (given
// the headful one's). With either, Google refuses to sign in ("This browser or app may not be secure"; checked on
// Chrome 155, 2026-10-17). Without them, headless, in its default context or one made over DevTools (a chat's:
// browsers.ts), Google's sign-in goes on to its next step (Chrome 156, 2026-10-31; a browser embedding Chromium, CEF
// 156 off-screen, was refused there).
import { createServer } from "node:net";
import { lstat, mkdir, readFile, readlink, rm, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { Clock, Effect } from "effect";
import { liveClock, wall } from "../ops/fibers.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import { startLasting } from "../ops/processes.ts";
import { niced } from "../ops/nice.ts";
import { agentScopes, dropMarker, markerMissing } from "../jobs/agent-scope.ts";
import { platform } from "../platform/index.ts";
import { endGroup, groupAlive, pidAlive, startTimeOf } from "../ops/group.ts";
import { type Cdp, connectCdp } from "./cdp.ts";

/// A Chrome that runs: its DevTools (`port`, the browser's WebSocket `ws`), the program, how it was started.
export type Running = {
  /// Its process (group), when this station started it; null for one found without a record of it.
  pid: number | null;
  /// When `pid` started (ms), to tell it from a later process given the same pid.
  started: number | null;
  port: number;
  ws: string;
  binary: string;
  headless: boolean;
  userAgent: string;
};

/// What browser.ts asks of the machine: separate so its tests can be given a Chrome of their own making.
/// A start that failed after its process was spawned, and whose process's end could not be confirmed: the process (so
/// whoever started it ends it again, and holds what it uses until then).
export class ChromeLeftRunning extends Error {
  readonly running: Running;
  constructor(message: string, running: Running) {
    super(message);
    this.running = running;
  }
}

/// What ending a spawned start's group asks of the machine (a test's own).
export type GroupOps = {
  groupOutlivesLeader: boolean;
  groupAlive(pid: number): boolean;
  pidAlive(pid: number): boolean;
  signalGroup(pid: number): void;
  sleep(ms: number): Promise<void>;
};

const machineGroupOps: GroupOps = {
  get groupOutlivesLeader() {
    return platform.groupOutlivesLeader;
  },
  groupAlive,
  pidAlive,
  signalGroup: (pid) => platform.signalGroup(pid, "SIGKILL"),
  sleep: (ms) => wall.sleep(ms),
};

/// Ends what one spawn of Chrome started: its group, not only the process spawned (a launcher that ended may leave
/// Chrome running in it). One end a spawn, shared by every way out of its start: once its group was found empty it is
/// never looked at or signalled again (its id may be another's since). Signalled only while its id is surely its own:
/// its leader not yet ended, or ended with members of its group still there (an id is not given to another while any
/// of its group is). A leader ended whose pid runs again is of unknown standing: never signalled, its end not confirmed
/// (`unknown`: told on by no pid, so nothing later signals it either). Where a group does not outlive its leader
/// (Windows), a leader ended is the end. `running`: its own group, still there.
export type SpawnEnd = "ended" | "running" | "unknown";
export function spawnedEnder(pid: number | null, leaderEnded: () => boolean, ops: GroupOps = machineGroupOps): () => Promise<SpawnEnd> {
  let end: Promise<SpawnEnd> | null = null;
  return () =>
    (end ??= (async (): Promise<SpawnEnd> => {
      if (pid === null) return "ended";
      if (leaderEnded() && !ops.groupOutlivesLeader) return "ended";
      if (leaderEnded() && ops.pidAlive(pid)) return "unknown";
      if (!ops.groupAlive(pid)) return "ended";
      ops.signalGroup(pid);
      for (let waited = 0; waited < KILL_WAIT_MS && ops.groupAlive(pid); waited += LOOK_MS) await ops.sleep(LOOK_MS); // timer: waiting for OS reaping after SIGKILL
      return ops.groupAlive(pid) ? "running" : "ended";
    })());
}

/// A start's failure whose spawn did not end (`end`): its own group, with its pid, ended again by whoever holds it; one
/// of unknown standing with none, so it is never signalled, its end confirmed only by none holding its profile (as one
/// found without a record is: browser.ts `quit`).
export function spawnLeft(why: string, end: Exclude<SpawnEnd, "ended">, running: Running): ChromeLeftRunning {
  const own = end === "running";
  return new ChromeLeftRunning(`${why}; and the Chrome it started (pid ${running.pid}) ${own ? "did not end" : "could not be told ended"}`, own ? running : { ...running, pid: null, started: null });
}

export interface ChromeHost {
  /// The station's Chrome when it runs already (started by an earlier station process), else null.
  find(): Promise<Running | null>;
  /// Starts it.
  launch(): Promise<Running>;
  /// Whether there is a Chrome here to start (none: taken to be).
  installed?(): boolean;
  /// Makes sure it has ended (asked to close first by the caller): waits a little for it, then ends its group.
  kill(running: Running): Promise<void>;
  connect(url: string): Promise<Cdp>;
  /// Its state.json, shared with the browser that uses it (one writer of the file in this process); none: the
  /// browser keeps its own.
  state?: BrowserState;
  /// The processes holding its profile now (empty: none), or null where the machine cannot say: how an end is
  /// confirmed (account-browsers.ts).
  holders?(): Promise<number[] | null>;
}

/// `DevToolsActivePort` (written by Chrome into its profile): the port on the first line, the browser's path on the
/// second.
export function parseActivePort(text: string): { port: number; path: string } | null {
  const [first, second] = text.split(/\r?\n/);
  const port = Number(first);
  const path = second?.trim() ?? "";
  if (!/^\d+$/.test(first ?? "") || !Number.isInteger(port) || port <= 0 || port > 65535 || !path.startsWith("/devtools/browser/")) return null;
  return { port, path };
}

/// Chrome's command line. `port` 0: any free one (said in DevToolsActivePort).
export function chromeArgs(o: { profile: string; port: number; headless: boolean; userAgent?: string; extra?: readonly string[] }): string[] {
  return [
    `--user-data-dir=${o.profile}`,
    `--remote-debugging-port=${o.port}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Chrome says navigator.webdriver of a browser it lets be debugged; sites (Google's sign-in) refuse such a one.
    "--disable-blink-features=AutomationControlled",
    // Started again after it died, it opens as it was without asking.
    "--hide-crash-restore-bubble",
    // A tab a person watches is drawn while its window is covered, and the agents' tabs run at speed behind others.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    // Headful (when asked), no window of its own as it starts: one would make it the machine's front app, over what the
    // person there is doing (its tabs come in windows opened behind: gate.ts BEHIND; measured on a Mac, Edge 156,
    // 2026-10-29). Explicit 1280x900 gives headful tabs a consistent desktop size under virtual displays (e.g. Xvfb).
    // Headless, drawn at twice its CSS pixels, as on a Retina screen: its one screen's scale is 1 otherwise, and Chrome
    // casts a tab at that whatever scale the tab is laid out at, so a phone's or a Retina window's view of it came as
    // a picture of half its pixels, drawn twice as large (a captcha could not be read: Peng Xiao, 2026-11-17). A
    // viewer's bounds still cap what is cast. Without --screen-info, headless Chrome's default 800x600 physical screen
    // divides by DPR 2 to 400x300 CSS pixels (smaller than the 1280x900 window); {2880x1800} yields a 1440x900 @2x screen.
    ...(o.headless ? ["--headless=new", "--window-size=1280,900", "--force-device-scale-factor=2", "--screen-info={2880x1800}"] : ["--no-startup-window", "--window-size=1280,900"]),
    ...(o.userAgent ? [`--user-agent=${o.userAgent}`] : []),
    ...(o.extra ?? []),
  ];
}

/// Parses `STILLFAIL_BROWSER_HEADLESS` into a boolean, or undefined when unset/blank/unrecognized.
export function parseHeadlessEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  return undefined;
}

/// Resolves browser `binary` and `headless` settings from `config.json` and environment variables, matching Pion's
/// `chrome_headless_for` / `chrome_binary_for` precedence:
/// 1. explicit boolean `config.browser.headless`
/// 2. `STILLFAIL_BROWSER_HEADLESS` environment variable
/// 3. default `true`
export function resolveBrowserSettings(rawConfig: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv = process.env): { binary?: string; headless: boolean } {
  const browser = rawConfig && typeof rawConfig.browser === "object" && rawConfig.browser !== null ? (rawConfig.browser as Record<string, unknown>) : undefined;
  const rawBinary = typeof browser?.binary === "string" ? browser.binary.trim() : "";
  const headless = typeof browser?.headless === "boolean" ? browser.headless : (parseHeadlessEnv(env.STILLFAIL_BROWSER_HEADLESS) ?? true);
  return rawBinary !== "" ? { binary: rawBinary, headless } : { headless };
}

/// What an account's own Chrome (account-browsers.ts) is started with beside `chromeArgs`: its disk cache held to
/// 64 MiB (a profile kept for ever in an account's home grows its cache without end otherwise), and names looked up by
/// the system's resolver (getaddrinfo, which follows /etc/gai.conf) rather than Chrome's own.
export const ACCOUNT_CHROME_ARGS = ["--disk-cache-size=67108864", "--disable-features=AsyncDns"] as const;

/// The user agent a headless Chrome is given: its own, as the headful one says it.
export const headfulAgent = (agent: string): string => agent.replace(/HeadlessChrome\//g, "Chrome/");

/// Chromium's exit code when ProcessSingleton refuses to open a profile directory (`RESULT_CODE_PROFILE_IN_USE`).
export const PROFILE_IN_USE_EXIT = 21;

/// Files Chrome places in its profile directory to hold the POSIX ProcessSingleton lock.
export const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

/// Parses Chrome's `SingletonLock` symlink target (`<hostname>-<pid>`), splitting on the last `-` so hostnames with
/// hyphens parse cleanly.
export function parseSingletonLock(target: string): { host: string; pid: number } | null {
  const dash = target.lastIndexOf("-");
  if (dash <= 0) return null;
  const host = target.slice(0, dash);
  const rawPid = target.slice(dash + 1);
  if (!/^[1-9]\d*$/.test(rawPid)) return null;
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { host, pid };
}

/// How long Chrome is given to come up (its DevToolsActivePort), and to end once asked.
const START_MS = 30_000;
const GIVEN_PORT_MS = 10_000;
const VERSION_MS = 3_000;
const RECLAIM_PROBE_MS = 10_000;
const END_MS = 5_000;
const KILL_WAIT_MS = 2_000;
const LOOK_MS = 100;

/// What is kept in <data>/browser/state.json: the Chrome started last (while it runs), its port (asked for again, so
/// what agents were told stays right across a restart), when it was last used, and the user agent a headless one is
/// given (per program, as it was when read).
export type State = {
  running?: Running;
  port?: number;
  lastUse?: number;
  headlessAgent?: { binary: string; mtimeMs: number; agent: string };
};

export async function readState(dir: string): Promise<State> {
  try {
    const s = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
    return s && typeof s === "object" ? s : {};
  } catch {
    return {};
  }
}

/// <data>/browser/state.json, read and changed off the station's thread: each change read, made and written whole in
/// turn, after the one before, so none is lost to another made at once (Chrome's start, its end, its last use noted).
export class BrowserState {
  readonly dir: string;
  #queue: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    this.dir = dir;
  }

  /// What it says, once what was changed before is written.
  async read(): Promise<State> {
    await this.#queue;
    return readState(this.dir);
  }

  change(change: (s: State) => State): Promise<void> {
    const next = this.#queue.then(async () => {
      const s = change(await readState(this.dir));
      await writePrivateSoon(join(this.dir, "state.json"), JSON.stringify(s, null, 2) + "\n");
    });
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /// Once every change asked is written (or failed).
  written(): Promise<void> {
    return this.#queue;
  }
}

/// Whether a port of 127.0.0.1 is free to be listened on.
function free(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/// The browser's DevTools as it says them at `port`: its WebSocket and user agent; null when nothing answers there.
async function version(port: number, timeoutMs = VERSION_MS): Promise<{ ws: string; agent: string } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const v = (await res.json()) as any;
    return typeof v?.webSocketDebuggerUrl === "string" ? { ws: v.webSocketDebuggerUrl, agent: String(v["User-Agent"] ?? "") } : null;
  } catch {
    return null;
  }
}

/// Whether a recorded process is still the one recorded.
async function stillThere(r: Running): Promise<boolean> {
  if (r.pid === null) return false;
  const started = await startTimeOf(r.pid);
  return started !== null && (r.started === null || Math.abs(started - r.started) < 5000) && groupAlive(r.pid);
}

/// How long which Chrome is here is taken to stay as it was last looked for.
const BROWSERS_MS = 10_000;

/// Command and arguments used to launch Chrome: interactive per-account/login Chrome runs at normal priority
/// (`lowerPriority = false`), while the shared background station Chrome yields CPU via `nice` (`lowerPriority = true`).
export function chromeLaunchCommand(binary: string, args: string[], lowerPriority: boolean): [string, string[]] {
  return lowerPriority ? niced(binary, args) : [binary, args];
}

export type ChromeOptions = {
  /// <data>/browser: the profile in it, and state.json.
  dir: string;
  /// The program (else the machine's best: platform.browsers).
  binary?: string;
  /// Headless (the default: no window on the machine), or headful.
  headless?: boolean;
  /// Dynamic browser settings resolver evaluated per launch/installed check; overrides static `binary` / `headless` when defined.
  resolve?: () => { binary?: string; headless?: boolean };
  /// Its profile (else <dir>/profile): an account's own (account-browsers.ts).
  profile?: string;
  /// Given to Chrome beside `chromeArgs`.
  extraArgs?: readonly string[];
  /// Whether to lower Chrome's CPU priority via `nice` (defaults to true for shared station Chrome, false for interactive account/login Chrome).
  nice?: boolean;
  /// How long a start is given to open its DevTools port (tests' shorter; else START_MS).
  startMs?: number;
};

export function chromeHost(o: ChromeOptions): ChromeHost {
  const profile = o.profile ?? join(o.dir, "profile");
  const activePort = join(profile, "DevToolsActivePort");
  const state = new BrowserState(o.dir);
  const resolved = (): { binary?: string; headless?: boolean } => {
    const dyn = o.resolve?.();
    const binary = dyn?.binary ?? o.binary;
    const headless = dyn?.headless ?? o.headless;
    return {
      ...(binary !== undefined ? { binary } : {}),
      ...(headless !== undefined ? { headless } : {}),
    };
  };
  // Which Chrome is here: looked for once as the station starts, before it serves; looked for again off the main
  // thread as it is started, and as whether there is one is asked over BROWSERS_MS after the last look (the answer
  // given meanwhile is the last look's). A program given needs no look.
  let best: { at: number; binary: string | undefined } | null = resolved().binary !== undefined ? null : { at: wall.now(), binary: platform.browsers(process.env)[0] }; // sync: read once, before the station serves
  let looking: Promise<string | undefined> | null = null;
  const look = (): Promise<string | undefined> =>
    (looking ??= platform.browsersSoon(process.env)
      .then((found) => (best = { at: wall.now(), binary: found[0] }).binary, () => (best = best && { at: wall.now(), binary: best.binary })?.binary)
      .finally(() => (looking = null)));
  const readActive = async () => {
    try {
      return parseActivePort(await readFile(activePort, "utf8"));
    } catch {
      return null;
    }
  };

  async function find(timeoutMs = VERSION_MS): Promise<Running | null> {
    // Where it said it is (DevToolsActivePort: written when it chose its port), else where it was recorded (one given
    // its port writes none).
    const recorded = (await state.read()).running;
    const active = (await readActive()) ?? (recorded ? { port: recorded.port, path: new URL(recorded.ws).pathname } : null);
    if (active === null) return null;
    const v = await version(active.port, timeoutMs);
    // What answers there is this profile's Chrome (its browser's path is the one it said), not another program given
    // the port since.
    if (v === null || new URL(v.ws).pathname !== active.path) return null;
    const known = recorded && recorded.port === active.port && (await stillThere(recorded)) ? recorded : null;
    return {
      pid: known?.pid ?? null,
      started: known?.started ?? null,
      port: active.port,
      ws: v.ws,
      binary: known?.binary ?? recorded?.binary ?? "",
      headless: known?.headless ?? /HeadlessChrome/.test(v.agent),
      userAgent: v.agent,
    };
  }

  async function hasSingletonFiles(): Promise<boolean> {
    for (const name of SINGLETON_FILES) {
      try {
        await lstat(join(profile, name));
        return true;
      } catch {}
    }
    return false;
  }

  async function clearSingletonFiles(): Promise<boolean> {
    let removed = false;
    for (const name of SINGLETON_FILES) {
      const p = join(profile, name);
      try {
        await lstat(p);
      } catch {
        continue;
      }
      await rm(p, { force: true });
      removed = true;
    }
    return removed;
  }

  async function endPids(pids: number[]): Promise<boolean> {
    if (pids.length === 0) return true;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    for (let waited = 0; waited < END_MS && pids.some(pidAlive); waited += LOOK_MS) await wall.sleep(LOOK_MS); // timer: polling external Chrome processes to exit
    const stubborn = pids.filter(pidAlive);
    if (stubborn.length > 0) {
      for (const pid of stubborn) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      for (let waited = 0; waited < KILL_WAIT_MS && stubborn.some(pidAlive); waited += LOOK_MS) await wall.sleep(LOOK_MS); // timer: waiting for OS reaping after SIGKILL
    }
    return !pids.some(pidAlive);
  }

  /// Stops any unreachable Chrome still holding `profile` (never touching unrelated Chrome profiles) and removes stale
  /// `Singleton*` files only once no local process holds `profile`. Returns true when something was reclaimed.
  async function reclaimProfile(recorded?: Running): Promise<boolean> {
    let reclaimed = false;
    const clearRecorded = async () => {
      if (recorded === undefined) return;
      await state.change((s) => {
        if (s.running === undefined || s.running.pid !== recorded.pid || s.running.port !== recorded.port) return s;
        const { running: _, ...rest } = s;
        return rest;
      });
    };
    if (recorded && recorded.pid !== null && (await stillThere(recorded))) {
      log.warn("browser", "stopping recorded unreachable Chrome before launching", { pid: recorded.pid, profile });
      await Effect.runPromise(endGroup(recorded.pid, END_MS).pipe(Effect.provideService(Clock.Clock, liveClock)));
      for (let waited = 0; waited < KILL_WAIT_MS && groupAlive(recorded.pid); waited += LOOK_MS) await wall.sleep(LOOK_MS); // timer: waiting for OS reaping after endGroup
      if (groupAlive(recorded.pid)) {
        log.warn("browser", "recorded unreachable Chrome did not exit; keeping its lock files", { pid: recorded.pid, profile });
        return false;
      }
      reclaimed = true;
    }
    const pids = await platform.chromeProfilePids(profile);
    if (pids === null) {
      // Cannot inspect the process table: only unlink SingletonLock when it names this host and a dead pid.
      const lockTarget = await readlink(join(profile, "SingletonLock")).catch(() => null);
      const lock = lockTarget === null ? null : parseSingletonLock(lockTarget);
      if (lock !== null && lock.host === hostname() && !pidAlive(lock.pid)) {
        if (await clearSingletonFiles()) reclaimed = true;
      }
      if (reclaimed) await clearRecorded();
      return reclaimed;
    }
    if (pids.length > 0) {
      log.warn("browser", "stopping unreachable Chrome holding the profile", { pids, profile });
      const ended = await endPids(pids);
      if (!ended) {
        log.warn("browser", "unreachable Chrome holding the profile did not exit; keeping its lock files", { pids: pids.filter(pidAlive), profile });
        return false;
      }
      reclaimed = true;
    }
    if (await clearSingletonFiles()) {
      log.warn("browser", "removed stale Chrome singleton lock files", { profile });
      reclaimed = true;
    }
    await clearRecorded();
    return reclaimed;
  }

  /// `retried`: started again for its user agent; `anyPort`: the port it had last time was not had; `recovered`:
  /// already reclaimed a profile lock once on exit 21; `due`: started again as before after its cgroup scope's shell
  /// never ran, the first start's deadline (on `wall.mono`), which this one keeps: none is spawned past it.
  async function launch(retried = false, anyPort = false, recovered = false, due?: number): Promise<Running> {
    const cfg = resolved();
    const binary = cfg.binary ?? (await look());
    if (binary === undefined) throw new Error("There is no Chrome on this machine: install Google Chrome (or Chromium or Edge) and ask again.");
    const headless = cfg.headless ?? true;
    await mkdir(profile, { recursive: true });
    const had = await state.read();
    if ((had.running !== undefined && (await stillThere(had.running))) || (await hasSingletonFiles())) {
      // Give a sluggish Chrome (for example right after sleep/wake) a longer probe window before reclaiming its
      // profile; a dead DevTools port refuses immediately with ECONNREFUSED.
      const existing = await find(RECLAIM_PROBE_MS);
      if (existing !== null) return existing;
      await reclaimProfile(had.running);
    }
    await rm(activePort, { force: true });
    const port = !anyPort && had.port !== undefined && (await free(had.port)) ? had.port : 0;
    let mtimeMs = 0;
    try {
      mtimeMs = (await stat(binary)).mtimeMs;
    } catch {}
    const known = had.headlessAgent;
    const agent = headless && known && known.binary === binary && known.mtimeMs === mtimeMs ? known.agent : undefined;
    // Shared background station Chrome runs niced so software rendering does not starve the station; interactive
    // per-account/login Chrome (`o.profile` set) runs at normal priority to avoid interactive sign-in timing stalls.
    const launchArgs = chromeArgs({ profile, port, headless, userAgent: agent, extra: o.extraArgs });
    const [program, given] = chromeLaunchCommand(binary, launchArgs, o.nice ?? o.profile === undefined);
    // (in the agents' cgroup scope where there is one: jobs/agent-scope.ts)
    const scoped = agentScopes.start(o.dir, "chrome", program, given, process.env);
    // (one started again as before is spawned only within its first start's time: asked here, nothing awaited between)
    if (due !== undefined && wall.mono() >= due) throw new Error(`Chrome (${binary}) did not open its DevTools port within ${(o.startMs ?? START_MS) / 1000} s`);
    const child = startLasting(scoped.command, scoped.args, { cwd: o.dir, stdio: "ignore", env: scoped.env });
    // (one deadline on the monotonic clock from its start, kept by a start again as before; the port it had is given
    // its own time from this spawn)
    const spawned = wall.mono();
    const by = due ?? spawned + (o.startMs ?? START_MS);
    let ended: number | null | undefined;
    child.once("exit", (code) => (ended = code));
    child.once("error", () => (ended = -1));
    const pid = child.pid ?? null;
    let started: number | null = null;
    // (from its spawn on, every way out but its start's success ends what it spawned, confirmed: one whose end is not
    // is told with its process, `ChromeLeftRunning`, never let go of unseen)
    const endSpawned = spawnedEnder(pid, () => ended !== undefined);
    const ends = async (why: string): Promise<void> => {
      const end = await endSpawned();
      if (end !== "ended") throw spawnLeft(why, end, { pid, started, port: 0, ws: "", binary, headless, userAgent: "" });
    };
    try {
      started = pid === null ? null : await startTimeOf(pid);
      // Chrome's own time: looked at until it answers at its port (given; or chosen, and said in DevToolsActivePort,
      // which Chrome writes only then), or ends.
      let at = port === 0 ? null : port;
      let v: { ws: string; agent: string } | null = null;
      while (v === null) {
        if (ended !== undefined) {
          // (what it left in its group ended first, confirmed, before it is started again or refused)
          await ends(`Chrome (${binary}) ended as it started (exit ${ended})`);
          // Its scope's shell never ran: started again as before (its own restarts below are for a Chrome that ran),
          // within this start's time, which the new one keeps and checks again right before it spawns.
          if ((await markerMissing(scoped.marker)) && wall.mono() < by) {
            agentScopes.fellBack("chrome", `exit ${ended}`);
            return launch(retried, anyPort, recovered, by);
          }
          if (ended === PROFILE_IN_USE_EXIT && !recovered) {
            const existing = await find(RECLAIM_PROBE_MS);
            if (existing !== null) return existing;
            log.warn("browser", "Chrome exited with profile-in-use (21); reclaiming profile lock and retrying", { binary, profile });
            if (await reclaimProfile(had.running)) return launch(retried, anyPort, true);
          }
          throw new Error(`Chrome (${binary}) ended as it started (exit ${ended}); is this profile open in another Chrome? ${profile}`);
        }
        // The port it had is not answered on (taken meanwhile): any other, then.
        if (port !== 0 && wall.mono() - spawned >= GIVEN_PORT_MS) {
          log.warn("browser", "Chrome did not answer on the port it had; starting it on another", { port });
          await ends(`Chrome (${binary}) did not answer on the port it had`);
          return launch(retried, true, recovered);
        }
        if (wall.mono() >= by) throw new Error(`Chrome (${binary}) did not open its DevTools port within ${(o.startMs ?? START_MS) / 1000} s`);
        await wall.sleep(LOOK_MS);
        at ??= (await readActive())?.port ?? null;
        if (at !== null) v = await version(at);
      }
      const said = v;
      const running: Running = { pid, started, port: at!, ws: said.ws, binary, headless, userAgent: said.agent };
      // A headless Chrome names itself in its user agent: started again with the headful one's, kept for next time.
      if (headless && agent === undefined && /HeadlessChrome/.test(said.agent) && !retried) {
        await state.change((s) => ({ ...s, headlessAgent: { binary, mtimeMs, agent: headfulAgent(said.agent) } }));
        await closeAndKill(running);
        await ends("Chrome was started again for its user agent");
        return launch(true, anyPort, recovered);
      }
      await state.change((s) => ({ ...s, running, port: running.port }));
      log.info("browser", "Chrome started", { binary, port: running.port, pid, headless });
      return running;
    } catch (e) {
      // (a start under it that failed told its own; this one's process ended first, confirmed)
      if (e instanceof ChromeLeftRunning) throw e;
      await ends((e as Error).message);
      throw e;
    } finally {
      await dropMarker(scoped.marker);
    }
  }

  async function closeAndKill(running: Running) {
    try {
      const cdp = await connectCdp(running.ws);
      await cdp.send("Browser.close").catch(() => {});
      cdp.close();
    } catch {}
    await kill(running);
  }

  async function kill(running: Running) {
    if (running.pid !== null && (await stillThere(running))) {
      for (let waited = 0; waited < END_MS && groupAlive(running.pid); waited += LOOK_MS) await wall.sleep(LOOK_MS);
      if (groupAlive(running.pid)) {
        await Effect.runPromise(endGroup(running.pid, END_MS).pipe(Effect.provideService(Clock.Clock, liveClock)));
        for (let waited = 0; waited < KILL_WAIT_MS && groupAlive(running.pid); waited += LOOK_MS) await wall.sleep(LOOK_MS); // timer: waiting for OS reaping after endGroup
      }
    }
    // Its record and its DevToolsActivePort (Chrome takes that away when it ends well; one killed leaves it), unless
    // they are already another's (one started since).
    await state.change((s) => {
      if (s.running === undefined || s.running.pid !== running.pid || s.running.port !== running.port) return s;
      const { running: _, ...rest } = s;
      return rest;
    });
    if ((await readActive())?.port === running.port && (await version(running.port)) === null) await rm(activePort, { force: true });
  }

  return {
    find: () => find(),
    installed() {
      if (resolved().binary !== undefined) return true;
      if (best === null) {
        void look();
        return true;
      }
      if (wall.now() - best.at >= BROWSERS_MS) void look();
      return best.binary !== undefined;
    },
    launch: () => launch(),
    kill,
    connect: connectCdp,
    state,
    holders: () => platform.chromeProfilePids(profile),
  };
}

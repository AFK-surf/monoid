// still.fail Helper (station/native/helper §4): the station's macOS app for what macOS
// grants an app (Screen Recording, Accessibility), so that a grant, which takes effect only once the process holding
// it starts again, restarts this app and never the station. LaunchServices starts it (`open -n -g`), which makes it its
// own responsible process: the one macOS asks about, the one a person drags into System Settings. A process the
// station started would be the launcher's.
//
// A person's programs on this Mac share one app: their stations and the still.fail app, whoever needs it first putting
// it in `~/Library/Application Support/<its name>/` (still.fail Helper, monoid Helper: one a product; Install.swift, run
// as the release's own copy with `install`, says how: the newest version stays, and one is never replaced under a
// running app). None of them is its owner, so a station stopping lets go of it and leaves it running; it ends by itself
// once nobody is connected. A checkout's app,
// signed by no team, is one station's alone: copied to <data>/helper, anew when its code changed, ended with the station.
//
// The station talks to it on a Unix socket beside it, each connection
// one request: a JSON line with the token in `token` there (0600; the app reads it there too, so the app macOS
// starts again itself after a grant, its Quit & Reopen, finds the station), answered with a JSON line, or with a
// stream (`screen.view`). One app a directory: a lock there ends any second one.
//
// The station watches the app it started (a connection held open, `watch`): when the app ends without being asked
// (macOS's Quit & Reopen when it did not reopen it, a crash), the station waits a moment for it to come back by itself
// (its own restart, macOS's reopen), then starts it again; `onBack` is told either way (the desktop puts its window up
// again when a grant is still missing). The app tells on that connection what changes meanwhile (a grant: `listen`).
//
// A refusal is an Error with the answer's fields (`code`, and what the op adds).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Clock, Duration, Effect } from "effect";
import { liveClock } from "../ops/fibers.ts";
import { productName } from "../ops/i18n.ts";
import { PRODUCTS, STILLFAIL } from "../../../client/i18n/brand.ts";
import { log } from "../ops/log.ts";
import { platform } from "../platform/index.ts";

export const HELPER_APP = "still.fail Helper.app";
/// The Helper's name as System Settings lists it, the station's product's (monoid Helper). A release holds the app once
/// for each product (scripts/native.ts `helper`): one identifier and one signer, which macOS keeps grants by, so a
/// station that changes product keeps them.
export const helperName = (): string => `${productName()} Helper`;
/// How long a started app has to answer, at most.
const START_MS = 15_000;
/// How long an app that ended is given to come back by itself before the station starts it.
const COMING_BACK_MS = 3_000;
/// Started again this many times within REVIVALS_MS without staying up: the station stops trying (until it is needed).
const REVIVALS = 5;
const REVIVALS_MS = 60_000;
const LOCK_POLL_MS = 25;
/// Allows Daemon.swift's screen lock and privacy curtain teardown (up to 2 s) before escalating to SIGKILL.
const EVICT_WAIT_TERM_MS = 2_500;
const EVICT_WAIT_KILL_MS = 500;
const QUIT_WAIT_MS = 2_000;

export type LockRead = { state: "missing" } | { state: "ok"; text: string } | { state: "unsafe" };
export type EvictResult = "clear" | "still-held";
/// `other`: another product's, from before the station changed cloud (it says which app it is).
type HelloInfo = { status: "up"; pid: number | null; other: boolean } | { status: "down" } | { status: "busy"; error: string };

export function parseLockPid(raw: string): number {
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 1 && n <= 2147483647 ? n : 0;
}

export function helperProcessMatches(exe: string, cmd: string, dir: string, realDir: string): boolean {
  const e = exe.trim();
  const c = cmd.trim();
  if (!e || !e.endsWith("/stillfail-helper")) return false;
  const prefix = (d: string) => (d ? (d.endsWith("/") ? d : `${d}/`) : "");
  const p1 = prefix(dir);
  const p2 = prefix(realDir);
  const inDir = Boolean((p1 && e.startsWith(p1)) || (p2 && p2 !== p1 && e.startsWith(p2)));
  if (!inDir || !c.startsWith(e)) return false;
  const rest = c.slice(e.length);
  if (rest.length > 0 && rest[0] !== " " && rest[0] !== "\t") return false;
  const args = rest.trim();
  return args !== "status" && !args.startsWith("status ") && !args.startsWith("status\t");
}

function execOutput(cmd: string, args: string[], timeoutMs = 2_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (error, stdout) => resolve(error ? null : String(stdout)));
  });
}

function defaultIsLive(pid: number): boolean {
  if (pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function defaultSendSignal(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function readLockNoFollow(lockPath: string): Promise<LockRead> {
  let st;
  try {
    st = await lstat(lockPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unsafe" };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { state: "unsafe" };
  let fh;
  try {
    fh = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unsafe" };
  }
  try {
    const buf = Buffer.alloc(64);
    const { bytesRead } = await fh.read(buf, 0, 64, 0);
    return { state: "ok", text: buf.subarray(0, bytesRead).toString("utf8") };
  } catch {
    return { state: "unsafe" };
  } finally {
    await fh.close();
  }
}

export interface EvictOps {
  os?: string;
  selfPid?: number;
  realDir?: string;
  readLock?: () => Promise<LockRead>;
  psComm?: (pid: number) => Promise<string | null>;
  psCmd?: (pid: number) => Promise<string | null>;
  isLive?: (pid: number) => boolean;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => boolean;
  isCancelled?: () => boolean;
  clock?: Clock.Clock;
}

export interface WaitExitOps {
  os?: string;
  selfPid?: number;
  realDir?: string;
  maxMs?: number;
  readLock?: () => Promise<LockRead>;
  psComm?: (pid: number) => Promise<string | null>;
  psCmd?: (pid: number) => Promise<string | null>;
  isLive?: (pid: number) => boolean;
  isCancelled?: () => boolean;
  clock?: Clock.Clock;
}

type OwnedState = "owned" | "other" | "unknown";

async function isOwnedHelper(
  pid: number,
  dir: string,
  realDir: string,
  psComm: (pid: number) => Promise<string | null>,
  psCmd: (pid: number) => Promise<string | null>,
): Promise<OwnedState> {
  const exe = await psComm(pid);
  if (exe === null) return "unknown";
  const cmd = await psCmd(pid);
  if (cmd === null) return "unknown";
  return helperProcessMatches(exe, cmd, dir, realDir) ? "owned" : "other";
}

async function waitPidExit(
  pid: number,
  isLive: (pid: number) => boolean,
  isCancelled: () => boolean,
  clock: Clock.Clock,
  maxMs: number,
): Promise<void> {
  const deadline = clock.currentTimeMillisUnsafe() + maxMs;
  while (clock.currentTimeMillisUnsafe() < deadline && !isCancelled()) {
    if (!isLive(pid)) return;
    await Effect.runPromise(clock.sleep(Duration.millis(LOCK_POLL_MS)));
  }
}

export async function waitHelperExit(pid: number, dir: string, ops: WaitExitOps = {}): Promise<void> {
  const os = ops.os ?? platform.os;
  const selfPid = ops.selfPid ?? process.pid;
  const isCancelled = ops.isCancelled ?? (() => false);
  if (os !== "macos" || isCancelled() || pid <= 1 || pid === selfPid) return;
  const readLock = ops.readLock ?? (() => readLockNoFollow(join(dir, "helper.lock")));
  if ((await readLock()).state !== "ok" || isCancelled()) return;
  const isLive = ops.isLive ?? defaultIsLive;
  if (!isLive(pid)) return;
  const realDir = ops.realDir ?? (await realpath(dir).catch(() => dir));
  const psComm = ops.psComm ?? ((p: number) => execOutput("/bin/ps", ["-ww", "-p", String(p), "-o", "comm="]));
  const psCmd = ops.psCmd ?? ((p: number) => execOutput("/bin/ps", ["-ww", "-p", String(p), "-o", "command="]));
  if ((await isOwnedHelper(pid, dir, realDir, psComm, psCmd)) !== "owned" || isCancelled()) return;
  await waitPidExit(pid, isLive, isCancelled, ops.clock ?? liveClock, ops.maxMs ?? QUIT_WAIT_MS);
}

export async function evictOrphanHelper(dir: string, ops: EvictOps = {}): Promise<EvictResult> {
  const os = ops.os ?? platform.os;
  const isCancelled = ops.isCancelled ?? (() => false);
  if (os !== "macos" || isCancelled()) return "clear";
  const readLock = ops.readLock ?? (() => readLockNoFollow(join(dir, "helper.lock")));
  const lock = await readLock();
  if (lock.state === "missing") return "clear";
  if (lock.state === "unsafe") return "still-held";
  const selfPid = ops.selfPid ?? process.pid;
  const isLive = ops.isLive ?? defaultIsLive;
  const pid = parseLockPid(lock.text);
  if (pid <= 1 || pid === selfPid || !isLive(pid)) return "clear";
  const realDir = ops.realDir ?? (await realpath(dir).catch(() => dir));
  const psComm = ops.psComm ?? ((p: number) => execOutput("/bin/ps", ["-ww", "-p", String(p), "-o", "comm="]));
  const psCmd = ops.psCmd ?? ((p: number) => execOutput("/bin/ps", ["-ww", "-p", String(p), "-o", "command="]));
  const owned = await isOwnedHelper(pid, dir, realDir, psComm, psCmd);
  if (isCancelled()) return isLive(pid) ? "still-held" : "clear";
  if (owned === "unknown") return isLive(pid) ? "still-held" : "clear";
  if (owned === "other") return "clear";
  const sendSignal = ops.sendSignal ?? defaultSendSignal;
  const clock = ops.clock ?? liveClock;
  log.warn("helper", "ending an unresponsive still.fail Helper holding its lock", { pid });
  sendSignal(pid, "SIGTERM");
  await waitPidExit(pid, isLive, isCancelled, clock, EVICT_WAIT_TERM_MS);
  if (isCancelled()) return isLive(pid) ? "still-held" : "clear";
  if (isLive(pid)) {
    const recheck = await isOwnedHelper(pid, dir, realDir, psComm, psCmd);
    if (recheck === "unknown") return isLive(pid) ? "still-held" : "clear";
    if (recheck === "other") return "clear";
    sendSignal(pid, "SIGKILL");
    await waitPidExit(pid, isLive, isCancelled, clock, EVICT_WAIT_KILL_MS);
  }
  return isLive(pid) ? "still-held" : "clear";
}

/// The release's helper app: STILLFAIL_HELPER, or beside the station's code in a release (`release`), the one of the name
/// of the product whose cloud the station is in as it is asked.
export function helperApp(env: NodeJS.ProcessEnv = process.env, release = dirname(fileURLToPath(import.meta.url))): (() => string) | null {
  const there = (p: string | undefined): p is string => !!p && existsSync(join(p, "Contents/Info.plist")); // sync: once, as the station starts
  const given = env.STILLFAIL_HELPER;
  if (there(given)) return () => given;
  const apps = readdirSync(release).filter((f) => f.endsWith(" Helper.app") && there(join(release, f))); // sync: once, as the station starts
  if (apps.length === 0) return null;
  const app = (name: string) => apps.find((f) => f === name);
  return () => join(release, app(`${helperName()}.app`) ?? app(HELPER_APP) ?? apps[0]!);
}

/// How the app is started: by LaunchServices, a new instance, in the background, with its socket path (the auth token
/// is read by the helper from `<dir>/token` mode 0600, never passed via `--env` or argv).
export type Launch = (app: string, env: Record<string, string>) => Promise<void>;
export const openApp: Launch = (app, env) =>
  new Promise((resolve, reject) => {
    const args = ["-n", "-g", ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]), app];
    execFile("open", args, { timeout: START_MS }, (error, _stdout, stderr) => (error ? reject(launchFailed(error, stderr)) : resolve()));
  });

/// Why `open` failed, as it said it, without its command line (the error goes to the station's log).
export function launchFailed(error: { signal?: NodeJS.Signals | string | null }, stderr: string): Error {
  return new Error(stderr.trim() || (error.signal ? `open was ended (${error.signal})` : "open failed"));
}

/// The files that say an installed copy is the release's: its code and its signature.
const CODE = ["Contents/MacOS/stillfail-helper", "Contents/Info.plist", "Contents/_CodeSignature/CodeResources"];

/// The release's app copied into `dir`, unless the copy there is the same; whether it was copied. Off the station's
/// thread: its code is megabytes, compared at every start of the app.
export async function install(app: string, dir: string): Promise<{ path: string; replaced: boolean; hadExisting: boolean }> {
  const path = join(dir, basename(app));
  // If an existing installed `.app` is itself a symlink (from an older install), force replacing it with a real
  // directory copy so `Bundle.main.bundleURL.deletingLastPathComponent()` resolves to `dir` where `token` lives.
  const existing = await lstat(path).then((s) => ({ exists: true, isLink: s.isSymbolicLink() }), () => ({ exists: false, isLink: false }));
  const same = existing.isLink
    ? [false]
    : await Promise.all(CODE.map(async (f) => {
        try {
          const [ours, there] = await Promise.all([readFile(join(app, f)), readFile(join(path, f))]);
          return ours.equals(there);
        } catch {
          return false;
        }
      }));
  if (!same.includes(false)) {
    return { path, replaced: false, hadExisting: existing.exists };
  }
  await mkdir(dir, { recursive: true });
  const staging = join(dir, `.staging-${randomBytes(4).toString("hex")}`);
  // Dereference a top-level symlinked `.app` so the installed bundle is a real directory inside `dir`, keeping
  // `Bundle.main.bundleURL.deletingLastPathComponent()` equal to `dir` while preserving internal bundle symlinks.
  const source = await realpath(app);
  await cp(source, staging, { recursive: true, verbatimSymlinks: true });
  const old = `${path}.old-${randomBytes(4).toString("hex")}`;
  await rename(path, old).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  await rename(staging, path);
  await rm(old, { recursive: true, force: true });
  return { path, replaced: true, hadExisting: existing.exists };
}

/// Where each product's Helper would be in `dir`, but `path`.
const otherApps = (dir: string, path?: string): string[] => [STILLFAIL, ...PRODUCTS.map((p) => p.product)].map((p) => join(dir, `${p.name} Helper.app`)).filter((app) => app !== path);

/// Takes the other products' Helpers out of `dir`, from before the station changed cloud, now that `path` is there (all
/// of them where the station's is the shared one). No
/// other name is ever looked at: what a person keeps there is theirs. One still running says which it is (`HelloInfo`
/// `other`), so nothing depends on its app being there.
async function dropOthers(dir: string, path?: string): Promise<void> {
  for (const other of otherApps(dir, path)) {
    await rm(other, { recursive: true, force: true }).catch((error) => log.warn("helper", "another product's Helper not taken away", { app: other, error: (error as Error).message }));
  }
}

/// Where a person's programs share the app, and the app there, as the release's copy put it; null for a copy that is
/// this station's alone.
export type Share = (app: string) => Promise<{ dir: string; app: string } | null>;
export const shareApp: Share = (app) =>
  new Promise((resolve, reject) => {
    execFile(join(app, "Contents/MacOS/stillfail-helper"), ["install"], { timeout: START_MS }, (error, stdout) => {
      let said: { shared?: boolean; dir?: string; app?: string; error?: string } = {};
      try {
        said = JSON.parse(stdout);
      } catch {}
      if (said.shared === true && said.dir && said.app) resolve({ dir: said.dir, app: said.app });
      else if (said.shared === false) resolve(null);
      else reject(new Error(said.error ?? (error?.signal ? `still.fail Helper's install was ended (${error.signal})` : "still.fail Helper was not put in its place")));
    });
  });

export class HelperApp {
  readonly #app: () => string;
  /// This station's own directory for it: used where the app is not shared, and by stations from before it was.
  readonly dir: string;
  readonly #launch: Launch;
  readonly #share: Share | null;
  /// Where the shared app is, once it was put there (its socket and token beside it).
  #shared: string | null = null;
  /// How long the app is given to answer, to come back, and how often it is asked meanwhile (a TestClock in tests).
  readonly #clock: Clock.Clock;
  readonly #evict: () => Promise<EvictResult>;
  readonly #waitExit: (pid: number) => Promise<void>;
  #token: string | null;
  #starting: Promise<void> | null = null;
  #watch: net.Socket | null = null;
  /// The watching connection being opened: whoever else wants the app watched meanwhile waits for it.
  #opening: Promise<void> | null = null;
  #quitting = false;
  /// Where the release's copy was installed by this process (compared with it, or copied), once it was.
  #installed: string | null = null;
  /// True when `install()` replaced an existing bundle until the new Helper finishes starting.
  #pendingRestart = false;
  #revivals: number[] = [];
  readonly #backs = new Set<() => void>();
  readonly #listeners = new Set<(event: Record<string, unknown>) => void>();

  constructor(options: {
    /// The release's app; asked at each start, as its name is the product's.
    app: string | (() => string);
    dir: string;
    launch?: Launch;
    share?: Share;
    onBack?: () => void;
    clock?: Clock.Clock;
    evict?: () => Promise<EvictResult>;
    waitExit?: (pid: number) => Promise<void>;
  }) {
    const given = options.app;
    this.#app = typeof given === "string" ? () => given : given;
    this.dir = options.dir;
    this.#launch = options.launch ?? openApp;
    this.#share = options.share ?? null;
    this.#clock = options.clock ?? liveClock;
    this.#evict = options.evict ?? (() => evictOrphanHelper(this.dir, { clock: this.#clock, isCancelled: () => this.#quitting }));
    this.#waitExit = options.waitExit ?? ((pid) => waitHelperExit(pid, this.dir, { clock: this.#clock, isCancelled: () => this.#quitting }));
    if (options.onBack) this.#backs.add(options.onBack);
    try {
      this.#token = readFileSync(join(options.dir, "token"), "utf8").trim() || null; // sync: once, as the station starts
    } catch {
      this.#token = null;
    }
  }

  get socket(): string {
    return join(this.#shared ?? this.dir, "helper.sock");
  }

  /// A request's answer (`op` and its fields), the app started first when it is not up.
  async request(op: Record<string, unknown>): Promise<any> {
    await this.ensure();
    return this.#ask(op);
  }

  /// A connection for a stream (`screen.view`): its request written, the rest the caller's.
  async connect(op: Record<string, unknown>): Promise<net.Socket> {
    await this.ensure();
    const socket = await this.#dial();
    socket.write(`${JSON.stringify({ ...op, token: this.#token })}\n`);
    return socket;
  }

  /// Told when the app came back after it ended by itself; the returned function stops it.
  onBack(listener: () => void): () => void {
    this.#backs.add(listener);
    return () => void this.#backs.delete(listener);
  }

  /// Told what the app says changed (`{event: "grants"}`: a grant, as its window saw it).
  listen(listener: (event: Record<string, unknown>) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /// The running app's process, null when none answers.
  async pid(): Promise<number | null> {
    if (this.#token === null) return null;
    return this.#ask({ op: "hello" }).then((a) => (typeof a?.pid === "number" ? a.pid : null), () => null);
  }

  /// Until the app answering is not process `pid` (it started itself again, for a grant), at most `ms`.
  async restarted(pid: number, ms = START_MS): Promise<void> {
    const until = this.#clock.currentTimeMillisUnsafe() + ms;
    for (;;) {
      const now = await this.pid();
      if (now !== null && now !== pid) return;
      if (this.#clock.currentTimeMillisUnsafe() > until) throw new Error("still.fail Helper did not start again");
      await this.#sleep(100);
    }
  }

  /// Whether it is back after a view's `restart`, to be asked once more. `pid`: the process that said so, which answers
  /// until it goes (putting a waiting version in place takes it a moment); one from before it was said has gone already.
  async again(pid: number | undefined): Promise<boolean> {
    try {
      await (pid === undefined ? this.back() : this.restarted(pid));
      return true;
    } catch (error) {
      log.warn("helper", "still.fail Helper did not come back", { error: (error as Error).message });
      return false;
    }
  }

  /// The app up and answering: started (or started again) when not.
  ensure(): Promise<void> {
    this.#quitting = false;
    this.#starting ??= this.#ensure()
      .then(() => this.#watching())
      .finally(() => (this.#starting = null));
    return this.#starting;
  }

  /// The app watched: its end (not asked for) starts it again. One connection at a time: the app coming back opened it
  /// from the revival and from a request's `ensure` at once, and the second, never `#watch`, outlived `quit` (a test's
  /// process never ended) and started its own revival as it closed (the app started twice, its window put up twice).
  #watching(): Promise<void> {
    if (this.#watch !== null) return Promise.resolve();
    this.#opening ??= this.#openWatch().finally(() => (this.#opening = null));
    return this.#opening;
  }

  async #openWatch() {
    const socket = await this.#dial();
    // The station stopped while it opened: nothing to watch for.
    if (this.#quitting) {
      socket.destroy();
      return;
    }
    this.#watch = socket;
    socket.on("error", () => {});
    // Read (its answer, then what it tells): a socket not read never hears that the other end went.
    let carry = "";
    let answered = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      carry += chunk;
      for (let at = carry.indexOf("\n"); at >= 0; at = carry.indexOf("\n")) {
        const line = carry.slice(0, at);
        carry = carry.slice(at + 1);
        if (!answered) {
          answered = true;
          continue;
        }
        try {
          const event = JSON.parse(line);
          for (const listener of this.#listeners) listener(event);
        } catch {}
      }
    });
    socket.on("close", () => {
      if (this.#watch === socket) this.#watch = null;
      if (!this.#quitting) void this.#revive();
    });
    socket.write(`${JSON.stringify({ op: "watch", token: this.#token })}\n`);
  }

  /// The app ended by itself: back by itself in a moment, or started again.
  async #revive() {
    if (this.#quitting) return;
    const now = this.#clock.currentTimeMillisUnsafe();
    this.#revivals = [...this.#revivals.filter((t) => now - t < REVIVALS_MS), now];
    if (this.#revivals.length > REVIVALS) {
      log.warn("helper", "still.fail Helper keeps ending; not started again until it is needed");
      return;
    }
    try {
      await this.back(COMING_BACK_MS).catch(async () => {
        if (this.#quitting) return;
        log.info("helper", "still.fail Helper ended; starting it again");
        await this.ensure();
      });
      if (this.#quitting) return;
      await this.#watching();
      if (this.#quitting) return;
      for (const back of this.#backs) back();
    } catch (error) {
      if (!this.#quitting) log.warn("helper", "still.fail Helper not started again", { error: (error as Error).message });
    }
  }

  async #ensure() {
    if (this.#quitting) throw new Error("still.fail Helper is stopping");
    let path: string;
    const app = this.#app();
    // (another name than the one installed: the station is in another product's cloud since)
    if (this.#installed !== null && basename(this.#installed) === basename(app)) {
      path = this.#installed;
    } else if (await this.#sharing(app)) {
      path = this.#installed!;
    } else {
      const installed = await install(app, this.dir);
      path = installed.path;
      await dropOthers(this.dir, path);
      this.#installed = path;
      this.#pendingRestart = installed.replaced && installed.hadExisting;
      if (this.#quitting) throw new Error("still.fail Helper is stopping");
    }
    const info = await this.#helloInfo();
    if (info.status === "busy") throw new Error(info.error);
    // Its code or its product changed: the one running is the old one.
    if (info.status === "up" && (this.#pendingRestart || (info.other && this.#shared === null))) {
      if (this.#quitting) throw new Error("still.fail Helper is stopping");
      let quitSent = true;
      await this.#ask({ op: "quit" }).catch(() => {
        quitSent = false;
      });
      if (!quitSent && this.#quitting) throw new Error("still.fail Helper is stopping");
      if (info.pid !== null && info.pid > 1) await this.#waitExit(info.pid);
    } else if (info.status === "up") {
      return;
    }
    if (this.#quitting) throw new Error("still.fail Helper is stopping");
    // The token stays what it is: an app started by macOS itself reads it beside it.
    if (this.#token === null) {
      const token = randomBytes(32).toString("hex");
      await writeFile(join(this.dir, "token"), token, { mode: 0o600 });
      this.#token = token;
    }
    // A Helper holding the lock and not answering is ended only where it is this station's own: the shared one may serve
    // another of the person's programs. (A socket left there refuses, and the app puts its own over it; the shared one's
    // may be another program's start's.)
    if (this.#shared === null) {
      if (this.#quitting) throw new Error("still.fail Helper is stopping");
      if ((await this.#evict()) === "still-held") throw new Error("still.fail Helper is still holding its lock");
      if (this.#quitting) throw new Error("still.fail Helper is stopping");
      await rm(this.socket, { force: true });
    }
    if (this.#quitting) throw new Error("still.fail Helper is stopping");
    log.info("helper", "starting still.fail Helper", { app: path });
    try {
      await this.#launch(path, { STILLFAIL_HELPER_SOCKET: this.socket });
      await this.back();
    } catch (error) {
      // The shared app may be gone (its directory taken away): put there again the next time it is needed.
      if (this.#shared !== null) this.#installed = null;
      throw error;
    }
    this.#pendingRestart = false;
  }

  /// The app a person's programs share, put in its place where it is not there or older; false where this one is the
  /// station's alone. Asked once a process, and again once it did not start.
  async #sharing(app: string): Promise<boolean> {
    const at = this.#share === null ? null : await this.#share(app);
    if (at === null) return false;
    const token = (await readFile(join(at.dir, "token"), "utf8")).trim();
    if (this.#shared === null) await this.#leaveOwn();
    // (another product's directory than before: what was heard was the other one's, which stays up for whoever has it)
    else if (this.#shared !== at.dir) this.#watch?.destroy();
    this.#token = token;
    this.#shared = at.dir;
    this.#installed = at.app;
    return true;
  }

  /// The app a station from before it was shared had for itself: ended, and its copy taken away (its token and socket
  /// stay, small, for such a station come back).
  async #leaveOwn(): Promise<void> {
    const there = await Promise.all(otherApps(this.dir).map((own) => lstat(own).then(() => true, () => false)));
    if (!there.includes(true)) return;
    if (await this.#hello()) await this.#ask({ op: "quit" }).catch(() => {});
    await dropOthers(this.dir);
  }

  /// Until it answers again (started, or starting itself again for a grant), at most `ms`.
  async back(ms = START_MS): Promise<void> {
    const until = this.#clock.currentTimeMillisUnsafe() + ms;
    for (;;) {
      if (this.#quitting) throw new Error("still.fail Helper is stopping");
      const info = await this.#helloInfo();
      if (info.status === "up" && !info.other) return;
      if (this.#clock.currentTimeMillisUnsafe() > until) throw new Error("still.fail Helper did not start");
      await this.#sleep(100);
      if (this.#quitting) throw new Error("still.fail Helper is stopping");
    }
  }

  #sleep(ms: number): Promise<void> {
    return Effect.runPromise(this.#clock.sleep(Duration.millis(ms)));
  }

  async #helloInfo(): Promise<HelloInfo> {
    // (No socket there: the connection is refused at once.)
    if (this.#token === null) return { status: "down" };
    let socket: net.Socket;
    try {
      socket = await this.#dial();
    } catch {
      return { status: "down" };
    }
    try {
      const answer = await this.#askOnSocket(socket, { op: "hello" });
      if (answer?.ok !== true) return { status: "busy", error: "still.fail Helper returned an unexpected hello reply" };
      const other = typeof answer.app === "string" && basename(answer.app) !== basename(this.#app());
      return { status: "up", pid: typeof answer.pid === "number" ? answer.pid : null, other };
    } catch (error) {
      return { status: "busy", error: (error as Error).message || "still.fail Helper did not answer in time" };
    }
  }

  async #hello(): Promise<boolean> {
    return (await this.#helloInfo()).status === "up";
  }

  #dial(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socket);
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(socket);
      });
      socket.once("error", reject);
    });
  }

  #askOnSocket(socket: net.Socket, op: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      let got = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        // A long answer (a listing) comes in many parts: only the new part is looked through.
        const from = got.length;
        got += chunk;
        const at = got.indexOf("\n", from);
        if (at < 0) return;
        socket.destroy();
        try {
          const answer = JSON.parse(got.slice(0, at));
          if (typeof answer?.error === "string") reject(Object.assign(new Error(answer.error), answer));
          else resolve(answer);
        } catch (e) {
          reject(e as Error);
        }
      });
      socket.on("error", reject);
      socket.on("close", () => reject(new Error("still.fail Helper closed the connection")));
      socket.write(`${JSON.stringify({ ...op, token: this.#token })}\n`);
    });
  }

  /// One request on a connection of its own: its answer line.
  async #ask(op: Record<string, unknown>): Promise<any> {
    const socket = await this.#dial();
    return this.#askOnSocket(socket, op);
  }

  /// The station stopping: an app of its own ends too (started again when next needed); the shared one is let go of.
  async quit() {
    this.#quitting = true;
    await this.#starting?.catch(() => {});
    // One being opened is let go as it opens (`#openWatch`).
    await this.#opening?.catch(() => {});
    if (this.#shared === null && (await this.#hello())) await this.#ask({ op: "quit" }).catch(() => {});
    this.#watch?.destroy();
    this.#watch = null;
  }
}

// Agent processes kept by runners (native/runner §1): each claude or codex process is the
// child of a `stillfail-runner` that outlives this station, restarting or crashing. Starting one gives a handle; a
// station starting finds those of before (<data>/run/runners/*.json) and takes them up again where it stopped reading:
// what it has handled is acknowledged line by line, so nothing is read twice and nothing is lost.
//
// On Windows the runner's socket is a named pipe (`\\.\pipe\…`, its `socket`), which is not a file: opening it, even
// to see it is there, is a connection, and the runner keeps one at a time. So it is never looked at but to attach.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { Socket } from "node:net";
import { join, resolve } from "node:path";
import { niced } from "../ops/nice.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { platform } from "../platform/index.ts";
import { runnerBinary, runnerBinarySoon } from "../platform/processes.ts";
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { wrapCgroupSpawn } from "../ops/agent-env.ts";
import { agentScopes, dropMarker, markerMissing } from "../jobs/agent-scope.ts";

export type RunnerInfo = {
  id: string;
  runner: number;
  pid: number;
  pgid: number;
  startedAt: number;
  program: string;
  args: string[];
  socket: string;
  /// It gives back stdout's disk only up to an ack's `keep` (one from before gives back up to the ack).
  keeps?: boolean;
  /// A terminal's (`pty`): its program on a pseudo-terminal (terminals/), and the size it started with.
  pty?: boolean;
  cols?: number;
  rows?: number;
};

export type Exit = { code: number | null; signal: string | null };

/// The runner binary: STILLFAIL_RUNNER, else beside the station's code in a release, else where cargo built it.
export { runnerBinary, runnerBinarySoon };

export const runnersDir = (data: string) => join(data, "run", "runners");

/// A person's terminal's runner (terminals/), not an agent's: its id's start. What takes up agents' runners leaves it.
export const TERMINAL_RUNNER = "term-";
export const isTerminalRunner = (id: string) => id.startsWith(TERMINAL_RUNNER);

/// Whether a runner of before (its info file there, itself alive) still keeps its process: its socket there (one on its
/// way out has removed it), looked at off the station's thread. A pipe cannot be looked at (see above): the info file,
/// which goes with it, says so then.
export const listeningSoon = async (info: RunnerInfo) => !platform.runnerSocketVisible || (await access(info.socket).then(() => true, () => false));

/// A program named by its command (not a path) that `env`'s PATH does not have: the runtime is not installed there.
export class CommandMissing extends Error {
  readonly command: string;
  constructor(command: string) {
    super(`the runner did not start: ${command} is not on PATH`);
    this.command = command;
  }
}

/// How long a runner has to say it is ready (`startRunner`).
const RUNNER_READY_MS = 30_000;
/// Maximum byte length of a single runner ready/wire JSON frame (matches Pion `runner_socket.pion` 1 MiB cap).
export const MAX_RUNNER_FRAME_BYTES = 1 << 20;

/// Starts `program` under a runner, its environment `env` (the agent's whole environment), in `cwd`.
/// `pty`: the program on a pseudo-terminal of that size (a person's terminal, terminals/), not on pipes.
/// `dir`: where its files are kept, for a runner that is not the hub's to take up (a model server's, model-servers.ts);
/// default: the agents' runners (`runnersDir`). `wanted`: whether it is still wanted (its caller not let go, its
/// caller's deadline not passed), checked immediately before each spawn, including the cgroup fallback.
export async function startRunner(data: string, id: string, program: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, pty?: { cols: number; rows: number }, dir: string = runnersDir(data), wanted: () => boolean = () => true): Promise<RunnerInfo> {
  // Looked for as the runner would (its PATH is `env`'s): one not there is told apart from a runner that failed.
  env = await withShellCommand(program, env);
  if (!/[\\/]/.test(program) && (await platform.findCommandSoon(program, env)) === null) return Promise.reject(new CommandMissing(program));
  const cgroup = wrapCgroupSpawn(program, args, env);
  program = cgroup.program;
  args = cgroup.args;
  env = cgroup.env;
  const binary = await runnerBinarySoon();
  // Lower than the station (ops/nice.ts), the runtime it starts and what that starts too.
  const [command, given] = niced(binary, ["--dir", dir, "--id", id, "--cwd", cwd, ...(pty ? ["--pty", `${pty.cols}x${pty.rows}`] : []), "--", program, ...args]);
  const scoped = agentScopes.start(dir, id, command, given, env);
  const key = runnerKey(dir, id);
  startingRunners.set(key, (startingRunners.get(key) ?? 0) + 1);
  try {
    while (true) {
      const sweeping = sweepingRunners.get(key);
      if (sweeping === undefined) break;
      await sweeping;
    }
    // (its marker beside the runner's files, whose directory the runner would make itself: as it would, 0700)
    if (scoped.marker !== null) await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    try {
      if (!wanted()) throw new Error(`runner ${id} not started: the station's agents were let go`);
      return await runnerStarted(scoped.command, scoped.args, scoped.env, scoped.marker !== null);
    } catch (error) {
      // (one that ended without a ready line, or never started, whose scope's shell never ran: started again as before)
      if (!endedUnready.has(error as Error) || scoped.marker === null || !(await markerMissing(scoped.marker))) throw error;
      // (asked last, with nothing awaited between it and the spawn: one let go while its marker was looked at is not)
      if (!wanted()) throw error;
      agentScopes.fellBack(`runner ${id}`, (error as Error).message);
      return await runnerStarted(command, given, env, false);
    } finally {
      await dropMarker(scoped.marker);
    }
  } finally {
    const left = (startingRunners.get(key) ?? 1) - 1;
    if (left <= 0) startingRunners.delete(key);
    else startingRunners.set(key, left);
  }
}

/// What a runner that ended before it said it was ready (or never started) was refused with: its process gone, its stdout
/// read to its end.
const endedUnready = new WeakSet<Error>();

/// Spawns a runner and waits for its ready line. `exits`: a runner that fails is told only once it has exited too
/// (a scope's start, which may be started again: jobs/agent-scope.ts).
function runnerStarted(command: string, given: string[], env: NodeJS.ProcessEnv, exits: boolean): Promise<RunnerInfo> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, given, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let out = "";
    let outBytes = 0;
    let err = "";
    let settled = false;
    let exited = false;
    let ended = false;
    const settle = (then: () => void) => {
      if (settled) return;
      settled = true;
      stop();
      then();
    };
    // A runner that never says it is ready nor lets go of its stdout (stuck as it starts, or its output held by what it
    // started) is given up: a session's start waited on one forever (FB-34).
    // timer: deadline for stillfail-runner to report ready
    const stop = wall.after(RUNNER_READY_MS, () => settle(() => {
      try { child.kill("SIGKILL"); } catch {}
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(new Error(`the runner did not start within ${RUNNER_READY_MS / 1000}s`));
    }));
    // (heard first: one not started (ENFILE, EMFILE) has no streams, and its error told to none ends the station)
    child.on("error", (error) => settle(() => {
      endedUnready.add(error);
      reject(error);
    }));
    child.stdout?.on("data", (b: Buffer | string) => {
      if (settled) return;
      outBytes += typeof b === "string" ? Buffer.byteLength(b) : b.length;
      if (outBytes > MAX_RUNNER_FRAME_BYTES) {
        settle(() => {
          try { child.kill("SIGKILL"); } catch {}
          child.stdout?.destroy();
          child.stderr?.destroy();
          reject(new Error("oversized runner ready frame"));
        });
        return;
      }
      out += b;
    });
    child.stderr?.on("data", (b) => (err += b));
    // The ready line comes before the runner lets go of its stdout; a runner that fails says why and exits non-zero.
    // A ready line read wins over an exit heard first.
    const failed = () => {
      if (!ended) return;
      for (const raw of out.split("\n")) {
        const line = raw.trim();
        if (!line.startsWith("{")) continue;
        try {
          const ready = JSON.parse(line);
          if (ready !== null && typeof ready === "object" && !Array.isArray(ready) && (ready as { ready?: unknown }).ready) {
            return settle(() => resolve(ready as RunnerInfo));
          }
        } catch {}
      }
      if (exited || !exits) settle(() => {
        const error = new Error(`the runner did not start: ${err.trim() || out.trim()}`);
        if (exited) endedUnready.add(error);
        reject(error);
      });
    };
    child.stdout?.on("end", () => {
      ended = true;
      failed();
    });
    child.once("exit", () => {
      exited = true;
      failed();
    });
    child.unref();
  });
}

/// Runners of before this station, alive now: their info files, those whose runner is alive, read without holding the
/// station's thread: what is looked at every few seconds (jobs/memory.ts, resources/watch.ts). Their files are some 10 kB each (a command's arguments), and
/// on a machine short of memory twenty runners took up to 5 s to read on the thread (2026-10-25).
export async function liveRunners(data: string, options: { strict?: boolean; dir?: string } = {}): Promise<RunnerInfo[]> {
  const dir = options.dir ?? runnersDir(data);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    // Recovery must not mistake an unreadable directory for no runners and start a second owner for their threads.
    if (options.strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
  const read = await Promise.all(names.filter((f) => f.endsWith(".json")).map((f) => readFile(join(dir, f), "utf8").catch(() => null)));
  return read.flatMap((text) => (text === null ? [] : alive(() => text)));
}

/// Runner `id`'s, its file alone (read off the station's thread), if its runner is alive.
export async function runnerOf(data: string, id: string): Promise<RunnerInfo | undefined> {
  const text = await readFile(join(runnersDir(data), `${id}.json`), "utf8").catch(() => null);
  return text === null ? undefined : alive(() => text)[0];
}

/// What an info file says, if its runner is alive.
function alive(text: () => string): RunnerInfo[] {
  try {
    const info = JSON.parse(text()) as RunnerInfo;
    process.kill(info.runner, 0);
    return [info];
  } catch {
    return [];
  }
}

/// How far a process's start as the system tells it may be past the `startedAt` its runner wrote (native/runner
/// `STARTED_SLACK_MS`): clocks read two ways, and ps says whole seconds.
const STARTED_SLACK_MS = 60_000;

/// Whether the runner an info file names is alive and is that runner (native/runner `live_runner`): its pid there, and
/// not started after the runner said it had (a pid gone long ago reused by another process).
export async function liveRunner(info: RunnerInfo): Promise<boolean> {
  if (!Number.isSafeInteger(info.runner) || info.runner <= 0) return false;
  try {
    process.kill(info.runner, 0);
  } catch {
    // Gone (or another user's process of that pid: not our runner).
    return false;
  }
  const started = await platform.startTimeOf(info.runner).catch(() => null);
  return started === null || typeof info.startedAt !== "number" || started <= info.startedAt + STARTED_SLACK_MS;
}

/// The files kept for a runner, including the station's recorded launch identity and agent scope marker.
/// `.json` goes last so a dead runner's metadata stays on disk until its socket and logs are gone.
const RUNNER_FILES = [".out", ".err", ".sock", ".who", ".scope", ".json"];
/// A runner's files with no info file beside them this long are left over (one starting writes its info file last).
export const RUNNER_LEFT_MS = 5 * 60_000;

const runnerKey = (dir: string, id: string) => `${resolve(dir)}\0${id}`;
/// Runners being started or swept now, by resolved directory and id: `sweepRunners` skips an id being started, and
/// `startRunner` waits for an in-flight removal of the same id to finish before spawning.
const startingRunners = new Map<string, number>();
const sweepingRunners = new Map<string, Promise<void>>();

function parseRunnerFile(text: string): RunnerInfo | null {
  try {
    const info = JSON.parse(text) as RunnerInfo;
    return info !== null && typeof info === "object" && typeof info.runner === "number" ? info : null;
  } catch {
    return null;
  }
}

export type SweepOptions = {
  /// Returns true while the station owns or claims runner `id`, so `sweepRunners` skips it.
  owned?: (id: string) => boolean;
  /// Test hook called right before acquiring the per-runner sweep lock.
  beforeRemove?: (id: string) => void | Promise<void>;
  /// Test hook called while holding the per-runner sweep lock, right before unlinking.
  duringRemove?: (id: string) => void | Promise<void>;
};

/// Conservative cap matching `pion/runner/packages/stillfail_runner/src/unix.pion`.
const MAX_DIRECT_SOCK_BYTES = 96;

/// Unlinks ONLY the deterministically derived out-of-dir short socket for `(dir, id)` inside
/// `/tmp/sf-r-<euid>`, verifying the parent dir is a non-symlink `0700` dir owned by `euid`
/// and the target is a Unix socket (`S_IFSOCK`). Never trusts `.json`'s `socket` field.
async function unlinkDerivedShortSocket(dir: string, id: string): Promise<void> {
  if (!platform.runnerSocketVisible || typeof process.geteuid !== "function" || id.length === 0) return;
  const directSock = join(dir, `${id}.sock`);
  if (Buffer.byteLength(directSock) < MAX_DIRECT_SOCK_BYTES) return;
  const euid = process.geteuid();
  const shortDir = `/tmp/sf-r-${euid}`;
  const dirStat = await lstat(shortDir).catch(() => null);
  if (dirStat === null || !dirStat.isDirectory() || dirStat.uid !== euid || (dirStat.mode & 0o777) !== 0o700) return;
  const canonical = await realpath(dir).catch(() => dir);
  const hash = createHash("sha256").update(canonical).update("\0").update(id).digest("hex").slice(0, 24);
  const sock = join(shortDir, `${hash}.sock`);
  const sockStat = await lstat(sock).catch(() => null);
  if (sockStat === null || !sockStat.isSocket()) return;
  await rm(sock, { force: true }).catch(() => undefined);
}

/// The files of runners gone (killed, crashed, the machine restarted: a runner removes its own only when it ends well)
/// removed: an info file whose runner is not alive, with its output, errors and socket; and output, errors, sockets and
/// half-written info files with no info file, unchanged for RUNNER_LEFT_MS. Chats' runners have ids of their own each
/// time (`claude-chat_…-<random>`), so nothing ever started again under one of them to clear it: 1.1 GB of them on a
/// station (2026-11-15). The ids removed. `orphan` ends a runner alive that nobody holds, saying whether it did (the
/// hub's `endOrphan`: a runner left so went on for good), which then goes with its files.
export async function sweepRunners(data: string, now: number, orphan?: (info: RunnerInfo) => Promise<boolean>, dir: string = runnersDir(data), options?: SweepOptions): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const owned = options?.owned;
  const infos = new Set(names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)));
  const gone = new Set<string>();
  const sweptInfos = new Set<string>();
  const runUnderSweep = async (key: string, fn: () => Promise<boolean>): Promise<boolean> => {
    if (startingRunners.has(key) || sweepingRunners.has(key)) return false;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    sweepingRunners.set(key, gate);
    try {
      return await fn();
    } finally {
      sweepingRunners.delete(key);
      release();
    }
  };
  const unlinkAll = async (id: string) => {
    await unlinkDerivedShortSocket(dir, id);
    for (const ext of RUNNER_FILES) await rm(join(dir, `${id}${ext}`), { force: true }).catch(() => undefined);
  };
  for (const id of infos) {
    const key = runnerKey(dir, id);
    if (startingRunners.has(key) || owned?.(id)) continue;
    const infoPath = join(dir, `${id}.json`);
    const text = await readFile(infoPath, "utf8").catch(() => null);
    if (text === null) continue;
    const info = parseRunnerFile(text);
    if (info === null) {
      // One that does not read: left over only once it has stood unchanged a while.
      const st = await lstat(infoPath).catch(() => null);
      if (st !== null && now - st.mtimeMs >= RUNNER_LEFT_MS) {
        await options?.beforeRemove?.(id);
        const removed = await runUnderSweep(key, async () => {
          if (owned?.(id)) return false;
          const freshStat = await lstat(infoPath).catch(() => null);
          if (freshStat === null || now - freshStat.mtimeMs < RUNNER_LEFT_MS) return false;
          const freshText = await readFile(infoPath, "utf8").catch(() => null);
          if (freshText === null || parseRunnerFile(freshText) !== null) return false;
          await options?.duringRemove?.(id);
          await unlinkAll(id);
          return true;
        });
        if (removed) {
          gone.add(id);
          sweptInfos.add(id);
        }
      }
      continue;
    }
    if (!(await liveRunner(info))) {
      await options?.beforeRemove?.(id);
      const removed = await runUnderSweep(key, async () => {
        if (owned?.(id)) return false;
        const freshText = await readFile(infoPath, "utf8").catch(() => null);
        if (freshText === null) return false;
        const fresh = parseRunnerFile(freshText);
        if (fresh === null || fresh.runner !== info.runner || fresh.startedAt !== info.startedAt) return false;
        await options?.duringRemove?.(id);
        await unlinkAll(id);
        return true;
      });
      if (removed) {
        gone.add(id);
        sweptInfos.add(id);
      }
    } else if (orphan !== undefined && !isTerminalRunner(id) && !startingRunners.has(key) && !owned?.(id)) {
      await options?.beforeRemove?.(id);
      const removed = await runUnderSweep(key, async () => {
        if (owned?.(id)) return false;
        const beforeText = await readFile(infoPath, "utf8").catch(() => null);
        if (beforeText === null) return false;
        const before = parseRunnerFile(beforeText);
        if (before === null || before.runner !== info.runner || before.startedAt !== info.startedAt) return false;
        if (!(await orphan(info).catch(() => false))) return false;
        const freshText = await readFile(infoPath, "utf8").catch(() => null);
        if (freshText === null) {
          await options?.duringRemove?.(id);
          await rm(join(dir, `${id}.who`), { force: true }).catch(() => undefined);
          await rm(join(dir, `${id}.scope`), { force: true }).catch(() => undefined);
          return true;
        }
        const fresh = parseRunnerFile(freshText);
        if (fresh === null || fresh.runner !== info.runner || fresh.startedAt !== info.startedAt) return false;
        await options?.duringRemove?.(id);
        await unlinkAll(id);
        return true;
      });
      if (removed) {
        gone.add(id);
        sweptInfos.add(id);
      }
    }
  }
  for (const name of names) {
    const ext = RUNNER_FILES.find((e) => e !== ".json" && name.endsWith(e)) ?? (name.endsWith(".tmp") ? ".tmp" : null);
    if (ext === null) continue;
    const id = name.slice(0, -ext.length);
    const runner = id.endsWith(".json") ? id.slice(0, -5) : id;
    if (infos.has(id) || infos.has(runner) || sweptInfos.has(runner)) continue;
    const key = runnerKey(dir, runner);
    if (startingRunners.has(key) || owned?.(runner)) continue;
    const path = join(dir, name);
    const st = await lstat(path).catch(() => null);
    if (st === null || now - st.mtimeMs < RUNNER_LEFT_MS) continue;
    await options?.beforeRemove?.(runner);
    const removed = await runUnderSweep(key, async () => {
      if (owned?.(runner)) return false;
      if ((await lstat(join(dir, `${runner}.json`)).catch(() => null)) !== null) return false;
      const freshStat = await lstat(path).catch(() => null);
      if (freshStat === null || now - freshStat.mtimeMs < RUNNER_LEFT_MS) return false;
      await options?.duringRemove?.(runner);
      await rm(path, { force: true }).catch(() => undefined);
      return true;
    });
    if (removed) gone.add(id);
  }
  if (gone.size > 0) log.info("agents::runner", "runners gone, their files removed", { count: gone.size });
  return [...gone];
}

/// Connections being let go: each one closed on this side and read to its end, so its runner has taken every ack sent on
/// it (a runner reads a connection's messages in order up to its end). One dropped instead could be ended by the next
/// station's attach with its last acks unread, and those lines handled again by it.
const leaving = new Set<Promise<void>>();

export function leave(left: Promise<void>) {
  leaving.add(left);
  void left.finally(() => leaving.delete(left));
}

/// Once every connection let go so far has reached its end.
export async function allLeft() {
  while (leaving.size > 0) await Promise.all(leaving);
}

/// Whole lines of bytes that come a piece at a time: a runner's messages of 64 KB (`RunnerConnection`), an output read
/// again a part at a time (process.ts `linesWithin`). A line's pieces are kept as they came and joined once at its end,
/// and a newline is looked for only in the piece that came. Joined again with each piece and searched from its start, a
/// line of L bytes copied and scanned L²/(2·64 KB) bytes on the main thread: a `thread/resume` reply of 160 MB on one
/// line, some 200 GB, and stations killed by the launcher one after another as they took it up (2026-11-13).
export class Lines {
  private parts: Buffer[] = [];
  private size = 0;

  /// The lines `bytes` ends, in order, without their newline; what it leaves of one is held for the next piece.
  take(bytes: Buffer): Buffer[] {
    const lines: Buffer[] = [];
    let from = 0;
    for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, from)) {
      const last = bytes.subarray(from, i);
      if (this.parts.length === 0) lines.push(last);
      else {
        this.parts.push(last);
        lines.push(Buffer.concat(this.parts, this.size + last.length));
        this.drop();
      }
      from = i + 1;
    }
    if (from < bytes.length) {
      this.parts.push(bytes.subarray(from));
      this.size += bytes.length - from;
    }
    return lines;
  }

  /// Lets go of what is held of a line: the next piece begins one.
  drop() {
    this.parts = [];
    this.size = 0;
  }
}

/// A connection to one runner: what the agent says, line by line, from where this station last acknowledged.
export class RunnerConnection {
  readonly info: RunnerInfo;
  private socket: Socket;
  private carry = "";
  private lines: Record<"out" | "err", Lines> = { out: new Lines(), err: new Lines() };
  /// Where each stream's next line starts, as the runner counts bytes.
  private at: Record<"out" | "err", number> = { out: -1, err: -1 };
  private acked: Record<"out" | "err", number> = { out: 0, err: 0 };
  /// Up to where of stdout the runner may give the disk back (native/runner `punch`), told with each ack: what a station
  /// reads again after a crash begins there (process.ts `readFrom`). Null: up to what was acknowledged.
  keep: number | null = null;
  private queue: Promise<void> = Promise.resolve();
  private left = false;
  readonly exited: Promise<Exit>;
  private exit!: (e: Exit) => void;
  /// Once its socket closed (the runner gone, or another station attached to it); its errors are heard, so one never
  /// goes unhandled.
  readonly closed: Promise<void>;
  /// True once the station sent the attach request. False if it closed the socket first.
  readonly opened: Promise<boolean>;

  /// `line` is called for each whole line in order, one at a time (a promise is waited for); once it is done, the line
  /// is acknowledged.
  constructor(info: RunnerInfo, line: (stream: "out" | "err", text: string, from: number, to: number) => void | Promise<void>, wanted: () => boolean = () => true) {
    this.info = info;
    this.exited = new Promise((resolve) => (this.exit = resolve));
    this.socket = new Socket();
    this.closed = new Promise((resolve) => this.socket.once("close", () => resolve()));
    this.opened = new Promise((resolve) => {
      this.socket.once("connect", () => {
        if (!wanted()) {
          this.socket.destroy();
          resolve(false);
          return;
        }
        this.send({ op: "attach" });
        resolve(true);
      });
      this.socket.once("close", () => resolve(false));
    });
    this.socket.on("error", () => {});
    // The runner drops its previous connection as soon as it accepts a new one.
    if (wanted()) this.socket.connect(info.socket);
    else this.socket.destroy();
    this.socket.on("data", (chunk) => {
      if (this.left) return;
      this.carry += chunk.toString("utf8");
      for (let i = this.carry.indexOf("\n"); i >= 0; i = this.carry.indexOf("\n")) {
        const raw = this.carry.slice(0, i);
        this.carry = this.carry.slice(i + 1);
        if (Buffer.byteLength(raw) > MAX_RUNNER_FRAME_BYTES) return this.failWire("oversized runner frame");
        let message: unknown;
        try {
          message = JSON.parse(raw);
        } catch {
          return this.failWire("malformed JSON frame");
        }
        if (message === null || typeof message !== "object" || Array.isArray(message)) {
          return this.failWire("non-object runner frame");
        }
        const frame = message as Record<string, unknown>;
        if (frame.op === "out") {
          if (
            (frame.stream !== "out" && frame.stream !== "err") ||
            typeof frame.at !== "number" ||
            !Number.isSafeInteger(frame.at) ||
            frame.at < 0 ||
            typeof frame.data !== "string"
          ) {
            return this.failWire("invalid runner output frame");
          }
          this.data(frame.stream, frame.at, Buffer.from(frame.data, "base64"), line);
        } else if (frame.op === "exit") {
          const code = typeof frame.code === "number" ? frame.code : null;
          const signal = typeof frame.signal === "string" ? frame.signal : null;
          this.queue = this.queue.then(() => this.exit({ code, signal }));
        }
      }
      if (Buffer.byteLength(this.carry) > MAX_RUNNER_FRAME_BYTES) return this.failWire("oversized runner frame");
    });
  }

  private failWire(why: string) {
    if (this.left) return;
    this.left = true;
    this.carry = "";
    log.warn("agents::runner", "runner socket sent an invalid frame; closing", { id: this.info.id, why });
    this.socket.destroy();
  }

  private data(stream: "out" | "err", at: number, bytes: Buffer, line: (s: "out" | "err", t: string, from: number, to: number) => void | Promise<void>) {
    if (this.at[stream] < 0) this.at[stream] = at;
    for (const whole of this.lines[stream].take(bytes)) {
      const text = whole.toString("utf8");
      const start = this.at[stream];
      this.at[stream] += whole.length + 1;
      const end = this.at[stream];
      this.queue = this.queue.then(async () => {
        try {
          await line(stream, text, start, end);
          this.acked[stream] = end;
          this.send({ op: "ack", out: this.acked.out, err: this.acked.err, ...(this.keep !== null ? { keep: this.keep } : {}) });
        } catch (error) {
          log.warn("agents::runner", "runner line handler failed", { id: this.info.id, stream, error: (error as Error)?.message ?? String(error) });
        }
      });
    }
  }

  private send(message: unknown) {
    if (this.socket.writable) this.socket.write(JSON.stringify(message) + "\n");
  }

  write(text: string) {
    this.send({ op: "write", data: Buffer.from(text).toString("base64") });
  }

  closeStdin() {
    this.send({ op: "close_stdin" });
  }

  signal(signal: "TERM" | "KILL" | "INT", group = true) {
    this.send({ op: "signal", signal, group });
  }

  /// Read to the end: the runner cleans up and goes.
  done() {
    this.send({ op: "done" });
    this.socket.end();
  }

  /// This station lets go (stopping, handing over): the runner keeps the agent for the next one. Its side is closed and
  /// what comes meanwhile is not handled; resolved once the runner, having read to the end, closed it too (or was gone).
  /// A pipe has no closing of one side: it is asked to (`leave`), and closes once it has read up to there.
  detach(): Promise<void> {
    this.left = true;
    if (this.socket.destroyed) return Promise.resolve();
    const closed = new Promise<void>((resolve) => this.socket.once("close", () => resolve()));
    if (platform.runnerSaysLeave) this.send({ op: "leave" });
    this.socket.end();
    return closed;
  }
}

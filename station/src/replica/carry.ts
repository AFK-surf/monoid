// What of a workspace's chats goes along beside their copy as a station is retired from it (retire.ts; replica/AGENTS.md),
// or a chat handed over (handover.ts): their agents' transcripts and each session's own directory (its room: the
// workspace, and an archived one's packed workspace beside it), gathered on the station they leave and put in place on
// the one they go to. Nothing in it is changed on the way: each file is taken by its bytes (by their hash, as a copy's
// files are) and put at the same place under the other station's data directory. A checkout's own repository (`.git` a
// directory) goes as its files; a linked worktree's is git's to make again there (retire.ts `rebuildGits`), from what
// the index says of it. What a build or an install makes again (footprint.ts `rebuildableSoon`), and what git ignores,
// stays behind. Only what is under the data directory's `sessions/` and `transcripts*/` goes, or is put, and what of an
// Antigravity CLI conversation the CLI keeps in a profile's home there (`cliKept`): the station's transcript alone does
// not take it up.
//
// The gathering, the placing and the preview are the reader's (`--builder replica-carry --keep-open`,
// stillfail-pion), reusing at most one idle process across sequential asks (concurrent or cancelled asks stay on
// isolated processes), so none of their walking, hashing, git or linking is on the main thread; a cancel ends it
// at once. The program is built for every system a station runs on: there is no gathering in
// TypeScript to fall back to (the one it replaced, station/test/carry-reference.ts, is the tests' only, which the
// program is compared with: station/test/mb-replica-carry.test.ts).
//
// A station has a million files under `sessions/`: none of it is one object. Each session's files are a list of their
// own on disk (a line each), and what goes along is an index of the lists (`CarryIndex`); the main thread reads the
// index and streams the lists, and what goes between the two stations is a list's piece at a time (retire.ts).
import type { CarriedRun } from "../store/job-runs.ts";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AGY_CLI, agyKept } from "../agents/agy-kept.ts";
import { claudeProject } from "../read/transcript.ts";
import { validSingleFilename } from "./carry-paths.ts";
import { HASH } from "./format.ts";
import { wall } from "../ops/fibers.ts";
import { MbProcess, readerBinary } from "../read/mb-reader.ts";
import { readerTelemetry } from "../read/reader-telemetry.ts";
import { BUILTIN_SKILLS, FEEDBACK_SKILL, RETIRED_SKILLS } from "../sessions/agent-home.ts";

export { sessionRoomOfPath, validSingleFilename } from "./carry-paths.ts";

/// A file that goes along, a line of its session's list: where it is (under the station's data directory), its bytes'
/// hash, how big, its mode and time; a symbolic link its target instead (nothing to send).
export type CarriedFile = { path: string; hash: string; size: number; mode: number; mtimeMs: number } | { path: string; link: string };
/// A linked git worktree of a working directory (its `.git` a file naming its repository elsewhere): where it is, the
/// remote it came from, its branch (null: detached), its commit, and its commits no remote has (a bundle's hash; null:
/// none).
export type CarriedGit = { dir: string; remote: string; branch: string | null; head: string; bundle: string | null; localAdmin?: string; localCommon?: string };
/// A session whose things go along: its key, its working directory, its room (null: not in the station's layout, so
/// nothing of its directory goes); its list (the hash of its file, the name it is sent by), how many files and bytes
/// it names; `at`: where the list is on the station it was gathered on.
export type CarriedSession = { key: string; workspace: string; room: string | null; list: string; files: number; bytes: number; at: string };
/// A job or service a session had running as its chats stopped: what it takes to run it again on the station the chats
/// go to, as one runs again after its station restarted (jobs.ts `relaunch`): where it ran, its port (a web service),
/// whether it is a watch (retire.ts `#startJobs`). One gathered by a station from before has only its name and command,
/// and is not started again there (its agent is told it did not move).
/// A job on its own schedule says it (`schedule`: its kept schedule, prompt, whether paused, its slot taken last and what
/// it is for), and goes on there from its next time to come (jobs.ts `adoptSchedule`), never here after.
export type CarriedJob = {
  session: string; name: string; command: string; cwd?: string; port?: number | null; watch?: boolean;
  schedule?: CarriedSchedule;
};
/// `id` the job's there (kept here where free, so it is the same job wherever it runs: a move asked again finds it),
/// `runCount` and `runs` its history (store/job-runs.ts `CarriedRun`, its newest few).
/// `restore`: one stopped here of that id (left as it moved away, then moved back or rolled back) is taken up again with
/// what this carries, never one of another chat or kind; else only one running or paused here is taken as it is (the
/// same move asked again).
export type CarriedSchedule = {
  json: string; prompt: string; paused: boolean; lastSlot: string | null; summary: string;
  id?: string; runCount?: number; runs?: CarriedRun[]; restore?: boolean; lease?: string | null;
};
/// What of a workspace's agent home goes along (its MEMORY.md, presets.json and the skills people or agents made: not
/// the station's own, nor those of the deployment linked beside them): where it is on the station gathered on, and its
/// list as a session's (retire.ts merges it into the agent home there, agent-carry.ts).
export type CarriedHome = { dir: string; list: string; files: number; bytes: number; at: string };
/// What goes along with a workspace's chats, all but the files: `dataDir` the retired station's; each session and its
/// list; the linked worktrees; the sessions whose directory is not the station's own (a person's project), which stays;
/// the jobs that were running; where each worktree's bundle is on the station gathered on; its agent home (none in an
/// index of a station from before, or where it has none).
export type CarryIndex = { v: 2; dataDir: string; sessions: CarriedSession[]; gits: CarriedGit[]; skipped: string[]; jobs: CarriedJob[]; bundles: Record<string, string>; files: number; bytes: number; agent?: CarriedHome | null };
/// What a gathering answers (the rest is on disk): where its index is, and how much it names.
/// `unreadable`: the files (and directories) of what goes that this station could not read: none goes left out silently,
/// what gathered them says so (the first few; `unreadableCount` all of them).
export type Gathered = { index: string; files: number; bytes: number; gits: number; skipped: number; unreadable?: string[]; unreadableCount?: number };
/// What a placing answers: how many it put, how many it lacked the bytes of, how many were in place already.
export type Placed = { placed: number; missing: number; kept: number };
/// A sizing of rooms (move/sizes.ts): what a move would send of each session, by the gathering's own walk (the same
/// rules, so the same files), each file's size added and nothing hashed, listed or written; at most `most` entries a
/// session, past which what it found is said as at least (`complete` false). `places`: the other station's side, the
/// places a session's things would go to here (its room, its transcripts' files and directories), sized by the same
/// walk, no database read.
export type Sizing = { most: number; places?: SizedPlaces[] };
export type SizedPlaces = { key: string; room: string | null; transcripts: string[] };
/// A session sized: its bytes, whether all of it was walked, and where its things are (here: what the other station is
/// asked to size of its own).
/// `transcriptBytes`: of `bytes`, what the runtimes ran by (its transcripts, an Antigravity CLI's own store), which a move
/// asks about before taking a gigabyte of (move/chats.ts `HISTORY_ASK_BYTES`).
export type Sized = SizedPlaces & { bytes: number; transcriptBytes?: number; files: number; complete: boolean };
/// The most of a session's transcripts' places a sizing names (more are left out of the other station's sizing, which
/// then says less there: the move is never refused for them).
export const SIZED_TRANSCRIPTS = 64;
/// What a retirement of a workspace would take of its sessions here (retire.ts `preview`).
export type Counted = { chats: number; archived: number; outside: number };

/// Verify `path` is strictly under `root`, has no empty/`.`/`..`/NUL segments, no existing intermediate symlink,
/// and its real parent stays within `realpath(root)`. Returns resolved path or throws.
export async function safePlaceUnder(root: string, path: string): Promise<string> {
  if (root.includes("\0") || path.includes("\0")) throw new Error("unsafe path containing NUL byte");
  const resolvedRoot = resolve(root);
  const resolvedPath = resolve(path);
  const rel = relative(resolvedRoot, resolvedPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`unsafe path outside root: ${resolvedPath}`);
  const parts = rel.split(sep);
  for (const seg of parts) {
    if (seg === "" || seg === "." || seg === "..") throw new Error(`unsafe path segment in: ${resolvedPath}`);
  }
  let cur = resolvedRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    const st = await lstat(cur).catch(() => null);
    if (st === null) break;
    if (st.isSymbolicLink()) throw new Error(`unsafe path: intermediate directory is a symlink: ${cur}`);
    if (!st.isDirectory()) throw new Error(`unsafe path: intermediate component is not a directory: ${cur}`);
  }
  const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
  let realParent = dirname(resolvedPath);
  const tail: string[] = [];
  for (let at = realParent; ; at = dirname(at)) {
    const r = await realpath(at).catch(() => null);
    if (r !== null) {
      realParent = join(r, ...tail.reverse());
      break;
    }
    if (dirname(at) === at) break;
    tail.push(at.slice(dirname(at).length + 1));
  }
  const relReal = relative(realRoot, realParent);
  if (relReal.startsWith("..") || isAbsolute(relReal)) throw new Error(`unsafe path: resolved parent escapes root: ${resolvedPath}`);
  return resolvedPath;
}

/// Verify `<dir>/<name>` is a single regular file strictly inside `dir` (no traversal, no symlink).
export async function safeSingleFileIn(dir: string, name: string, requireHash = false): Promise<string | null> {
  if (requireHash ? !HASH.test(name) : !validSingleFilename(name)) return null;
  const resolvedDir = resolve(dir);
  const candidate = join(resolvedDir, name);
  const st = await lstat(candidate).catch(() => null);
  if (st === null || !st.isFile()) return null;
  const realDir = await realpath(resolvedDir).catch(() => resolvedDir);
  const realFile = await realpath(candidate).catch(() => null);
  if (realFile === null) return null;
  const rel = relative(realDir, realFile);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return candidate;
}

/// Whether `path` is one that goes along, or is put: under `dataDir`'s `sessions/` or a `transcripts*/` of it, or what
/// an Antigravity CLI keeps of its conversations in a profile's home there (`cliKept`).
export function carriedPlace(dataDir: string, path: string): boolean {
  const rel = relative(dataDir, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return parts.length > 1 && (parts[0] === "sessions" || parts[0]!.startsWith("transcripts") || cliKept(parts));
}

/// The directories of a profile's home (`homes/<profile>/`, agents/agy.ts `geminiDir`) where an Antigravity CLI keeps
/// a conversation by its id, which `session/load` takes it up from: its database (`conversations/<id>.db`, with its
/// `-wal`), its `brain/<id>/` and `annotations/<id>.pbtxt`. The station's transcript of it
/// (`transcripts/agy/`) is only what it read: a chat moved without these went on to "trajectory not found"
/// (2026-11-16). What a placing puts there it puts at the same profile's id; the profile it runs on there brings it
/// into its own home as it takes the conversation up (agy.ts `agyBringIn`).
export const CLI_KEPT = ["conversations", "brain", "annotations"] as const;
/// Whether the parts of a path under the data directory are in one of `CLI_KEPT` of a profile's home.
export const cliKept = (parts: readonly string[]): boolean =>
  parts.length >= 7 && parts[0] === "homes" && AGY_CLI.every((p, i) => parts[i + 2] === p) && (CLI_KEPT as readonly string[]).includes(parts[5]!);
/// What of conversation `id` of the Antigravity CLI of profile `profile` would go along (`cliKept`), under `dataDir`
/// (agy-kept.ts `agyKept`): the files (its database, its `-wal`, its annotations: the `-shm` is made again), and the
/// directory that goes whole. Empty for an id or a profile that is not one path segment.
export function cliKeptOf(dataDir: string, profile: string, id: string): { files: string[]; dirs: string[] } {
  const kept = ONE_SEGMENT.test(profile) ? agyKept(join(dataDir, "homes", profile), id) : null;
  if (kept === null) return { files: [], dirs: [] };
  return { files: [kept.db[0]!, kept.db[1]!, kept.annotations], dirs: [kept.brain] };
}
/// (a path segment of its own: no separator, never `.` or `..`)
const ONE_SEGMENT = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/;

/// Where a gathering keeps its index and its lists, in `scratch`.
export const indexFile = (scratch: string) => join(scratch, "index.json");
export const listFile = (scratch: string, key: string) => join(scratch, "lists", `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.jsonl`);

/// The agent home's skills that are the station's own, which it writes again at every start: none of them goes along.
const OWN_SKILLS = [...BUILTIN_SKILLS, FEEDBACK_SKILL, ...RETIRED_SKILLS];

/// How long an idle `--builder replica-carry --keep-open` process is kept before being let go.
export const CARRY_IDLE_MS = 30_000;

const MISSING_CARRY_BINARY_ERROR = "the station's reader (stillfail-pion) is not here: its files cannot be gathered or placed";

type CarryWorker = {
  child: MbProcess;
  binary: string;
  exited: boolean;
  closed: Promise<void>;
};

type IdleCarryWorker = {
  worker: CarryWorker;
  cancelTimer: () => void;
  detach: () => void;
};

type ActiveCarryHandle = {
  worker: CarryWorker;
  abort: (reason: Error) => void;
};

/// Reuses at most one idle `--builder replica-carry --keep-open` worker across sequential asks
/// (avoiding repeated `stillfail-pion` + `Shell::start()` cold starts across handover steps and
/// different `dataDir`s, since carry never accesses `self.dir`). Concurrent and cancelled asks
/// stay strictly isolated to one child, and a cancel resolves only after its child has exited.
export class CarryProgram {
  readonly #binary: (() => string) | null;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #idleMs: number;
  readonly #maxLineBytes: number | undefined;
  #idle: IdleCarryWorker | null = null;
  readonly #active = new Set<ActiveCarryHandle>();
  readonly #liveWorkers = new Set<CarryWorker>();
  #closed = false;
  /// How many `--builder replica-carry` processes this instance has spawned (tests/benchmarks).
  started = 0;

  constructor(options: {
    binary?: string | (() => string);
    after?: (ms: number, f: () => void) => () => void;
    idleMs?: number;
    maxLineBytes?: number;
  } = {}) {
    this.#binary = typeof options.binary === "string"
      ? () => options.binary as string
      : (options.binary ?? null);
    this.#after = options.after ?? wall.after;
    this.#idleMs = options.idleMs ?? CARRY_IDLE_MS;
    this.#maxLineBytes = options.maxLineBytes;
  }

  /// Whether any carry worker (active or idle) is currently running.
  get running(): boolean {
    return this.#idle !== null || this.#active.size > 0;
  }

  /// Whether an idle worker is parked waiting for the next ask.
  get hasIdle(): boolean {
    return this.#idle !== null;
  }

  #resolveBinary(override?: string): string {
    if (override !== undefined) return override;
    if (this.#binary !== null) return this.#binary();
    try {
      return readerBinary();
    } catch {
      throw new Error(MISSING_CARRY_BINARY_ERROR);
    }
  }

  #spawn(binary: string, shellDir: string): CarryWorker {
    const child = new MbProcess(
      binary,
      ["--builder", "replica-carry", "--sep", sep, "--keep-open", "--shell-dir", shellDir],
      { jsonLinesOnly: true, maxLineBytes: this.#maxLineBytes },
    );
    this.started++;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    const worker: CarryWorker = { child, binary, exited: false, closed };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      worker.exited = true;
      this.#liveWorkers.delete(worker);
      resolveClosed();
    };
    this.#liveWorkers.add(worker);
    // Keep a process-lifetime 'error' sink so async spawn failures (e.g. ENOENT racing with abort/close)
    // can never surface as an uncaught Node EventEmitter 'error' crash after per-request listeners detach,
    // and settle `closed` when the child never spawned (pid === null, where Node may never emit 'close').
    child.on("error", () => {
      if (child.pid === null) finish();
    });
    child.once("exit", finish);
    return worker;
  }

  #takeIdle(binary: string): CarryWorker | null {
    const entry = this.#idle;
    if (entry === null) return null;
    this.#idle = null;
    entry.cancelTimer();
    entry.detach();
    if (entry.worker.exited) return null;
    // Reuse key is strictly `binary`: client/shell only reads `self.dir` in adb.rs/storage.rs,
    // never in replica-carry's fs.*/crypto.random/proc.run calls.
    if (entry.worker.binary !== binary) {
      entry.worker.child.ref(true);
      void entry.worker.child.terminate();
      return null;
    }
    entry.worker.child.ref(true);
    return entry.worker;
  }

  #parkIdle(worker: CarryWorker): void {
    if (this.#closed || worker.exited || this.#idle !== null) {
      worker.child.kill();
      return;
    }
    const { child } = worker;
    const drop = () => {
      if (this.#idle?.worker !== worker) return;
      const entry = this.#idle;
      this.#idle = null;
      entry.cancelTimer();
      entry.detach();
    };
    const onUnexpectedOutput = () => {
      if (this.#idle?.worker !== worker) return;
      drop();
      child.kill();
    };
    const onExit = () => drop();
    const onError = () => drop();
    const detach = () => {
      child.off("message", onUnexpectedOutput);
      child.off("malformed", onUnexpectedOutput);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.on("message", onUnexpectedOutput);
    child.on("malformed", onUnexpectedOutput);
    child.on("exit", onExit);
    child.on("error", onError);
    child.ref(false);
    // timer: a deadline (an idle carry program let go)
    const cancelTimer = this.#after(this.#idleMs, () => {
      if (this.#idle?.worker === worker) this.#letGoIdle();
    });
    this.#idle = { worker, cancelTimer, detach };
  }

  #letGoIdle(): number {
    const entry = this.#idle;
    if (entry === null) return 0;
    this.#idle = null;
    entry.cancelTimer();
    entry.detach();
    if (entry.worker.exited) return 0;
    // (waited for by the process as it ends: not left behind it)
    entry.worker.child.ref(true);
    void entry.worker.child.terminate();
    return 1;
  }

  /// Lets go of any idle worker at once: 1 if one was parked, else 0.
  trimIdle(): number {
    if (this.#closed) return 0;
    return this.#letGoIdle();
  }

  /// Stops idle and active workers and waits until every worker spawned by this program has finished closing.
  async close(): Promise<void> {
    this.#closed = true;
    this.#letGoIdle();
    const stopErr = new Error("station stopping");
    for (const handle of [...this.#active]) handle.abort(stopErr);
    const pending = [...this.#liveWorkers];
    for (const worker of pending) {
      if (!worker.exited) worker.child.ref(true);
    }
    if (pending.length > 0) await Promise.all(pending.map((w) => w.closed));
  }

  run<T>(
    asked: Record<string, unknown> & { dataDir: string },
    signal?: AbortSignal,
    binary?: string,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error("called off"));
    if (this.#closed) return Promise.reject(new Error("station stopping"));
    let resolved: string;
    try {
      resolved = this.#resolveBinary(binary);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    return this.#run<T>(resolved, asked, signal, true, wall.now());
  }

  #run<T>(
    binary: string,
    asked: Record<string, unknown> & { dataDir: string },
    signal: AbortSignal | undefined,
    allowReuse: boolean,
    logicalStartedAt: number,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error("called off"));
    if (this.#closed) return Promise.reject(new Error("station stopping"));

    const reusedWorker = allowReuse ? this.#takeIdle(binary) : null;
    const reused = reusedWorker !== null;
    let worker: CarryWorker;
    try {
      worker = reusedWorker ?? this.#spawn(binary, join(asked.dataDir, "shell"));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    const p = worker.child;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onSignalAbort);
        p.off("message", onMessage);
        p.off("malformed", onMalformed);
        p.off("error", onError);
        p.off("exit", onExit);
        this.#active.delete(handle);
      };
      const killAndSettle = (reason: unknown, recordFail: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        p.kill();
        if (recordFail) readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, false);
        void worker.closed.then(() => reject(reason));
      };
      // Wait for child exit before rejecting so callers (and setup-env.mjs leftover checks)
      // never observe a cancelled worker still alive after the promise settles.
      const onSignalAbort = () => killAndSettle(new Error("called off"), false);
      const handle: ActiveCarryHandle = {
        worker,
        abort: (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          void p.terminate();
          void worker.closed.then(() => reject(err));
        },
      };
      const onMessage = (raw: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          p.kill();
          readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, false);
          void worker.closed.then(() => reject(new Error("the gathering's program sent a malformed message")));
          return;
        }
        const m = raw as { answer?: T; error?: unknown };
        if (m.error !== undefined) {
          readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, false);
          if (typeof m.error === "string") {
            this.#parkIdle(worker);
            reject(new Error(m.error));
          } else {
            p.kill();
            void worker.closed.then(() => reject(new Error("the gathering's program sent a malformed error")));
          }
          return;
        }
        if (!("answer" in m)) {
          p.kill();
          readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, false);
          void worker.closed.then(() => reject(new Error("the gathering's program sent a malformed message")));
          return;
        }
        readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, true);
        this.#parkIdle(worker);
        resolve(m.answer as T);
      };
      const onMalformed = (err: Error) => killAndSettle(err, true);
      const failOrRetry = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (reused && !signal?.aborted && !this.#closed) {
          // A parked worker may have exited just before reuse (e.g. OS kill or one-shot binary);
          // retry once on a fresh process.
          this.#run<T>(binary, asked, signal, false, logicalStartedAt).then(resolve, reject);
          return;
        }
        readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, false);
        reject(error);
      };
      const onError = (e: Error) => failOrRetry(e);
      const onExit = (code: number) => failOrRetry(new Error(`the gathering's program ended saying nothing (${code})`));

      this.#active.add(handle);
      signal?.addEventListener("abort", onSignalAbort, { once: true });
      p.on("message", onMessage);
      p.on("malformed", onMalformed);
      p.on("error", onError);
      p.on("exit", onExit);
      try {
        p.postMessage(asked);
      } catch (error) {
        killAndSettle(error instanceof Error ? error : new Error(String(error)), true);
      }
    });
  }
}

let shared: CarryProgram | null = null;
let beforeExitHooked = false;

/// The shared `--builder replica-carry --keep-open` worker manager, created at its first ask.
/// On `beforeExit`, any parked idle worker is cleanly terminated so short-lived CLI runs and test files exit promptly.
export function carryProgram(): CarryProgram {
  if (shared === null) {
    shared = new CarryProgram();
    if (!beforeExitHooked) {
      beforeExitHooked = true;
      process.on("beforeExit", () => void shared?.trimIdle());
    }
  }
  return shared;
}

/// The shared carry worker manager, if one has been created (used by memory trim and shutdown).
export function peekCarryProgram(): CarryProgram | null {
  return shared;
}

/// Stops the shared carry worker (if created) and resets the singleton so subsequent tests/stations start clean.
export async function closeCarryProgram(): Promise<void> {
  const current = shared;
  if (current === null) return;
  shared = null;
  await current.close();
}

/// One ask of the program (`--builder replica-carry --keep-open`): its answer, or its error; ended at once where
/// `signal` says (a cancel: "called off", settled only after its child exits). `binary`: the program (readerBinary
/// unless a test says; `null` fails with MISSING_CARRY_BINARY_ERROR).
export function inProgram<T>(
  asked: Record<string, unknown> & { dataDir: string },
  signal?: AbortSignal,
  binary?: string | null,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error("called off"));
  if (binary === null) return Promise.reject(new Error(MISSING_CARRY_BINARY_ERROR));
  let resolved: string;
  if (binary !== undefined) {
    resolved = binary;
  } else {
    try {
      resolved = readerBinary();
    } catch {
      return Promise.reject(new Error(MISSING_CARRY_BINARY_ERROR));
    }
  }
  return carryProgram().run<T>(asked, signal, resolved);
}

export const gatherSoon = (
  dataDir: string,
  db: string,
  ws: string,
  home: boolean,
  scratch: string,
  signal?: AbortSignal,
  agent: string | null = null,
  keys: readonly string[] | null = null,
  /// None of what the runtimes ran by (a chat moved alone, move/chats.ts `history`): it goes on afresh there.
  noHistory = false,
) => inProgram<Gathered>({ op: "gather", dataDir, db, ws, home, scratch, agent, keys, own: OWN_SKILLS, ...(noHistory ? { noHistory: true } : {}) }, signal);

export type PlaceAuth = {
  allowedRooms?: Record<string, string>;
  allowedWorkspaces?: Record<string, string>;
  allowedTranscripts?: readonly string[];
  skipUnallowedTranscripts?: boolean;
};

export const placeSoon = (
  dataDir: string,
  index: string,
  from: string,
  made: string | null = null,
  aside: string | null = null,
  placed: string | null = null,
  projects = false,
  auth?: PlaceAuth,
) =>
  inProgram<Placed>(
    {
      op: "place",
      dataDir,
      index,
      from,
      made,
      aside,
      placed,
      projects,
      ...(auth?.allowedRooms !== undefined ? { allowedRooms: auth.allowedRooms } : {}),
      ...(auth?.allowedWorkspaces !== undefined ? { allowedWorkspaces: auth.allowedWorkspaces } : {}),
      ...(auth?.allowedTranscripts !== undefined ? { allowedTranscripts: [...auth.allowedTranscripts] } : {}),
      ...(auth?.skipUnallowedTranscripts === true ? { skipUnallowedTranscripts: true } : {}),
    },
  );

export const sizesSoon = (
  dataDir: string,
  db: string,
  keys: readonly string[],
  sizing: Sizing,
) => inProgram<Sized[]>({ op: "sizes", dataDir, db, keys, sizing, own: OWN_SKILLS });

export const previewSoon = (
  dataDir: string,
  db: string,
  ws: string,
  home: boolean,
) => inProgram<Counted>({ op: "preview", dataDir, db, ws, home });

export type RuntimeTranscriptEntry = { key: string; runtime: string; id: string; profile: string | null; oldWorkspace?: string | null };

/// Derive authoritative allowed transcript target paths under `dataDir` from verified `(runtime, profile, id)` entries.
/// Shared by Handover (`handover.ts`) and Retire (`retire.ts`) so carry lists never self-authorize transcript paths.
export async function deriveAllowedTranscripts(
  dataDir: string,
  entries: readonly RuntimeTranscriptEntry[],
  allowedWorkspacesMap: Readonly<Record<string, string>>,
): Promise<{ allowedTranscripts: string[]; claudeNullProject: boolean }> {
  const out = new Set<string>();
  let claudeNullProject = false;
  for (const e of entries) {
    if (!validSingleFilename(e.runtime) || !validSingleFilename(e.id)) continue;
    if (e.runtime === "claude") {
      const wsCandidates: string[] = [];
      const wsPath = allowedWorkspacesMap[e.key];
      if (wsPath) {
        wsCandidates.push(wsPath);
        const realWs = await realpath(wsPath).catch(() => wsPath);
        if (realWs !== wsPath) wsCandidates.push(realWs);
      }
      if (typeof e.oldWorkspace === "string" && e.oldWorkspace !== "") wsCandidates.push(e.oldWorkspace);
      if (wsCandidates.length > 0) {
        const projs = new Set(wsCandidates.map((w) => claudeProject(w)).filter((p): p is string => p !== null));
        if (projs.size === 0) claudeNullProject = true;
        for (const proj of projs) {
          for (const base of ["transcripts", "transcripts-old"]) {
            const dirP = join(dataDir, base, "claude", proj);
            out.add(join(dirP, `${e.id}.jsonl`));
            out.add(join(dirP, `${e.id}.jsonl.zst`));
            out.add(join(dirP, e.id));
          }
        }
      }
    } else if (e.runtime === "mar") {
      if (/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(e.id)) out.add(`mar-id:${e.id}`);
    } else if (e.runtime === "agy") {
      out.add(join(dataDir, "transcripts", "agy", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "agy", `${e.id}.jsonl.zst`));
      if (e.profile !== null && validSingleFilename(e.profile)) {
        const kept = cliKeptOf(dataDir, e.profile, e.id);
        for (const f of kept.files) out.add(f);
        for (const d of kept.dirs) out.add(d);
      }
    } else if (e.runtime === "codex") {
      out.add(join(dataDir, "transcripts", "codex", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "codex", `${e.id}.jsonl.zst`));
      out.add(join(dataDir, "transcripts", "codex", e.id));
      out.add(`codex-id:${e.id}`);
    } else if (e.runtime === "grok") {
      out.add(join(dataDir, "transcripts", "grok", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "grok", `${e.id}.jsonl.zst`));
      out.add(`grok-id:${e.id}`);
    } else if (e.runtime === "dsh") {
      out.add(join(dataDir, "transcripts", "dsh", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "dsh", `${e.id}.jsonl.zst`));
      out.add(`dsh-id:${e.id}`);
    } else {
      out.add(join(dataDir, "transcripts", e.runtime, `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", e.runtime, `${e.id}.jsonl.zst`));
      out.add(join(dataDir, "transcripts", e.runtime, `${e.id}.json`));
      out.add(join(dataDir, "transcripts", e.runtime, e.id));
    }
  }
  return { allowedTranscripts: [...out], claudeNullProject };
}

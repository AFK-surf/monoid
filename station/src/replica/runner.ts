// Where the export's work runs: a process of its own as the station runs (the reader, stillfail-pion's
// src/replica), so none of its reads, hashing, compressing or writing is on the main thread; the TypeScript it is held
// to line by line in the test's thread in tests (test/reference/replica-work.ts `InlineRunner`).
import { sep } from "node:path";
import { wall } from "../ops/fibers.ts";
import { MbProcess, readerBinary } from "../read/mb-reader.ts";
import { cpuMsOf, readerTelemetry } from "../read/reader-telemetry.ts";
import type { Passed, Places, Told } from "./export.ts";

/// A pass, and whether the station has no chat of its own (a copy is taken back only into such a one).
export type WorkPassed = Passed & { empty: boolean };

/// What a pass spent its time on and counted, as the process says it beside its answer (builders_replica
/// `pass_diag.pion`): whole milliseconds, counts, byte totals, flags and how the transcripts were looked at, never a
/// path or a name. Telemetry alone (copies.ts's `replica.export` span and slow-pass line).
export type ReplicaPassDiag = {
  trMode: "none" | "sessions" | "sweep";
  dbMs: number;
  trDiscoverMs: number;
  trSqlMs: number;
  trPackMs: number;
  writeMs: number;
  foldMs: number;
  gcMs: number;
  trTrunc: boolean;
  trResume: boolean;
  trSealedHits: number;
  trSealedCount: number;
  trPackFailed: number;
  trFilesPacked: number;
  trBytesRead: number;
  trChunksCached: number;
  trChunksWritten: number;
  trLooks: number;
  trRowsAsked: number;
};

const DIAG_NUMBERS = ["dbMs", "trDiscoverMs", "trSqlMs", "trPackMs", "writeMs", "foldMs", "gcMs", "trSealedHits", "trSealedCount", "trPackFailed", "trFilesPacked", "trBytesRead", "trChunksCached", "trChunksWritten", "trLooks", "trRowsAsked"] as const;
const DIAG_FLAGS = ["trTrunc", "trResume"] as const;

/// A pass's diag as said, only what it may hold: each number whole, a safe integer (an OTLP int64) and not below 0
/// (0 otherwise), each flag a boolean, the mode one of the three; nothing else of it is kept. None where none was said.
export function cleanPassDiag(said: unknown): ReplicaPassDiag | undefined {
  if (said === null || typeof said !== "object" || Array.isArray(said)) return undefined;
  const d = said as Record<string, unknown>;
  const mode = d.trMode === "sessions" || d.trMode === "sweep" ? d.trMode : "none";
  const out: Record<string, unknown> = { trMode: mode };
  for (const k of DIAG_NUMBERS) {
    const n = d[k];
    const whole = typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    out[k] = whole <= Number.MAX_SAFE_INTEGER ? whole : 0;
  }
  for (const k of DIAG_FLAGS) out[k] = d[k] === true;
  return out as ReplicaPassDiag;
}

/// Each pass's diag, beside it rather than in it: what a pass is (its keys, what it serializes to) stays as it was.
const passDiags = new WeakMap<WorkPassed, ReplicaPassDiag>();

/// What `p` spent its time on, where its process said (a pass of the program; none of a test's own runner).
export function passDiagOf(p: WorkPassed): ReplicaPassDiag | undefined {
  return passDiags.get(p);
}

export type Asked =
  | { type: "places"; places: Places }
  | { type: "pass"; told: Told }
  | { type: "newGenerations"; after: number }
  | { type: "sources"; hashes: string[] }
  | { type: "close" };

export interface Runner {
  places(places: Places): Promise<void>;
  pass(told: Told): Promise<WorkPassed>;
  newGenerations(after: number): Promise<void>;
  sources(hashes: string[]): Promise<Record<string, string>>;
  /// `graceMs` 0: kill the process at once (a process handover, where the next process exports what was left).
  close(graceMs?: number): Promise<void>;
}

export type RunnerOptions = {
  db: string;
  replica: string;
  dataDir: string;
  origin: string;
  chunkBytes?: number;
  transcriptPassFiles?: number;
  transcriptPassBytes?: number;
  transcriptPassDeletes?: number;
  chunkGcGraceMs?: number;
};

/// What the work runs in: the reader's process, or a test's own, asked and answering a message each,
/// `{id, answer}` or `{id, error}`.
type Thread = {
  on(event: "message", f: (m: { id: number; answer?: unknown; error?: string }) => void): unknown;
  on(event: "error", f: (e: Error) => void): unknown;
  on(event: "exit", f: (code: number) => void): unknown;
  postMessage(m: unknown): void;
  kill?(): void;
  terminate?(): Promise<number>;
};

/// The work in the program (`--builder replica-export`).
export function exportThread(o: RunnerOptions, binary?: string): Thread {
  const args = ["--builder", "replica-export", "--db", o.db, "--replica", o.replica, "--data-dir", o.dataDir, "--origin", o.origin, "--sep", sep, "--compact-heads", "--compact-disk-heads", "--ipc-reuse-files"];
  if (o.chunkBytes !== undefined) args.push("--chunk-bytes", String(o.chunkBytes));
  if (o.transcriptPassFiles !== undefined) args.push("--transcript-pass-files", String(o.transcriptPassFiles));
  if (o.transcriptPassBytes !== undefined) args.push("--transcript-pass-bytes", String(o.transcriptPassBytes));
  if (o.transcriptPassDeletes !== undefined) args.push("--transcript-pass-deletes", String(o.transcriptPassDeletes));
  if (o.chunkGcGraceMs !== undefined) args.push("--chunk-gc-grace-ms", String(o.chunkGcGraceMs));
  if (typeof binary === "string") {
    return new MbProcess(binary, args);
  }
  const sel = binary ?? readerBinary();
  return new MbProcess(sel, args);
}

/// The work in a process of its own, started again (told the workspaces again) at the next thing asked once
/// it ended: what asked meanwhile failed, and its caller tries again with a backoff (copies.ts `#pass`). Each ask says
/// the time (`now`): the program's clock is the station's.
export class ProgramRunner implements Runner {
  readonly #o: RunnerOptions;
  readonly #start: (o: RunnerOptions, binary?: string) => Thread;
  readonly #isDefaultStart: boolean;
  readonly #closeGraceMs: number;
  #worker: Thread | null = null;
  #closing: Thread | null = null;
  readonly #waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; at: number; close?: boolean; pass?: boolean }>();
  /// Each workspace's head `files` as the process last answered them in a pass (`--ipc-reuse-files`): a head saying
  /// `filesSame` is given these back, the very object, so its 40k names are neither sent nor parsed again. The process
  /// keeps the same (the last pass's workspaces alone), so this goes with it: emptied whenever it ends.
  #prevFiles = new Map<string, Record<string, number>>();
  #next = 0;
  #places: Places | null = null;
  #closed = false;

  constructor(o: RunnerOptions, start: (o: RunnerOptions) => Thread = exportThread, closeGraceMs = 2_000) {
    this.#o = o;
    this.#start = start;
    this.#isDefaultStart = start === exportThread;
    this.#closeGraceMs = closeGraceMs;
  }

  #begin(resolved?: string): Thread {
    if (this.#worker !== null) return this.#worker;
    const worker = this.#isDefaultStart ? exportThread(this.#o, resolved) : this.#start(this.#o);
    worker.on("message", (m: { id: number; answer?: unknown; error?: string; cpuMs?: number; diag?: unknown }) => {
      const w = this.#waiting.get(m.id);
      this.#waiting.delete(m.id);
      const told = (ok: boolean) => {
        if (w !== undefined && !w.close && worker instanceof MbProcess) {
          readerTelemetry.recordCall(worker.engine, worker.mode, wall.now() - w.at, ok, cpuMsOf(m));
        }
      };
      if (m.error !== undefined) {
        told(false);
        w?.reject(new Error(m.error));
      } else if (w?.pass === true) {
        let answer;
        try {
          answer = this.#filesBack(m.answer as WorkPassed);
        } catch (e) {
          // (the process holds files this side lost: it is ended, and the next one says every head whole)
          told(false);
          w.reject(e as Error);
          fail(e as Error);
          worker.kill?.();
          return;
        }
        told(true);
        const diag = cleanPassDiag(m.diag);
        if (diag !== undefined && answer !== null && typeof answer === "object") passDiags.set(answer, diag);
        w.resolve(answer);
      } else {
        told(true);
        w?.resolve(m.answer);
      }
    });
    const fail = (e: Error) => {
      if (this.#worker !== worker && this.#closing !== worker) return;
      if (this.#worker === worker) this.#worker = null;
      if (this.#closing === worker) this.#closing = null;
      this.#prevFiles = new Map();
      const now = wall.now();
      for (const w of this.#waiting.values()) {
        if (!this.#closed && worker instanceof MbProcess) {
          readerTelemetry.recordCall(worker.engine, worker.mode, now - w.at, false);
        }
        w.reject(e);
      }
      this.#waiting.clear();
    };
    worker.on("error", (e) => fail(new Error(`the copies' thread failed: ${e.message}`)));
    worker.on("exit", (code) => fail(new Error(`the copies' thread ended (${code})`)));
    this.#worker = worker;
    if (this.#places !== null) worker.postMessage({ type: "places", places: this.#places, id: ++this.#next, now: wall.now() });
    return worker;
  }

  /// `passed` with each head saying `filesSame` given the `files` the process said for its workspace before (in the
  /// head's own order), and what it said now kept for the next. A head saying `filesSame` of a workspace this side
  /// holds none of throws: the pass is refused, never read as having no files.
  #filesBack(passed: WorkPassed): WorkPassed {
    const heads = (passed?.heads ?? {}) as Record<string, Record<string, unknown>>;
    const next = new Map<string, Record<string, number>>();
    for (const ws of Object.keys(heads)) {
      const head = heads[ws];
      if (head === null || typeof head !== "object") continue;
      if (head.filesSame === true) {
        const prev = this.#prevFiles.get(ws);
        if (prev === undefined) throw new Error(`the copies' thread said the files of ${ws} were as before, but none were kept`);
        const whole: Record<string, unknown> = {};
        for (const k of Object.keys(head)) {
          if (k === "filesSame") whole.files = prev;
          else whole[k] = head[k];
        }
        heads[ws] = whole;
        next.set(ws, prev);
      } else if (head.files !== null && typeof head.files === "object" && !Array.isArray(head.files)) {
        next.set(ws, head.files as Record<string, number>);
      }
    }
    this.#prevFiles = next;
    return passed;
  }

  #sendAsk<T>(worker: Thread, m: Asked): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("the copies' thread is closed"));
    const id = ++this.#next;
    const at = wall.now();
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, m.type === "pass" ? { resolve, reject, at, pass: true } : { resolve, reject, at });
      worker.postMessage({ ...m, id, now: at });
    });
  }

  #ask<T>(m: Asked): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("the copies' thread is closed"));
    if (this.#worker !== null) return this.#sendAsk(this.#worker, m);
    if (!this.#isDefaultStart) return this.#sendAsk(this.#begin(), m);
    let sync;
    try {
      sync = readerBinary();
    } catch (e) {
      return Promise.reject(e);
    }
    return this.#sendAsk(this.#begin(sync), m);
  }

  places(places: Places) {
    this.#places = places;
    return this.#ask<void>({ type: "places", places });
  }
  pass(told: Told) {
    return this.#ask<WorkPassed>({ type: "pass", told });
  }
  newGenerations(after: number) {
    return this.#ask<void>({ type: "newGenerations", after });
  }
  sources(hashes: string[]) {
    return this.#ask<Record<string, string>>({ type: "sources", hashes });
  }
  async close(graceMs = this.#closeGraceMs) {
    this.#closed = true;
    const worker = this.#worker;
    this.#worker = null;
    if (worker === null) {
      // (a close waiting on a pass under way leaves its files for its answer)
      if (this.#closing === null) this.#prevFiles = new Map();
      return;
    }
    this.#closing = worker;
    if (graceMs <= 0) {
      try {
        worker.kill?.();
      } finally {
        if (this.#closing === worker) this.#closing = null;
        this.#prevFiles = new Map();
        const err = new Error("the copies' thread is closed");
        for (const w of this.#waiting.values()) w.reject(err);
        this.#waiting.clear();
      }
      return;
    }
    const id = ++this.#next;
    const ack = new Promise<void>((resolve, reject) => {
      const at = wall.now();
      this.#waiting.set(id, { resolve, reject, at, close: true });
      try {
        worker.postMessage({ type: "close", id, now: at });
      } catch (e) {
        this.#waiting.delete(id);
        reject(e as Error);
      }
    });
    let stop = () => {};
    const timedOut = Symbol("timeout");
    const timer = new Promise<typeof timedOut>((resolve) => {
      stop = wall.after(graceMs, () => resolve(timedOut)); // timer: a timeout waiting for the export process to close
    });
    try {
      const res = await Promise.race([ack.catch(() => timedOut), timer]);
      if (res === timedOut && this.#closing === worker) {
        worker.kill?.();
      }
    } finally {
      stop();
      if (this.#closing === worker) this.#closing = null;
      this.#prevFiles = new Map();
      const err = new Error("the copies' thread is closed");
      for (const w of this.#waiting.values()) w.reject(err);
      this.#waiting.clear();
    }
  }
}

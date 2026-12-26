// The station's reader (`stillfail-pion`) asked straight, with no station between: one program on a data directory
// (`--data`), a line an ask and its answer; and its builders, which make the indexes its reads take. A test gives each
// read whole: the time it is read at, and what a station keeps of itself beside (`Beside`).
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";

/// The reader this run was given, or null (../../prereq.ts `readerSkip` says what a test does without it).
export const readerBinary: string | null = process.env.STILLFAIL_PION_READER || null;

/// What a station tells a reader of itself once, before the reads that go by it: its people's names, the sessions at
/// work with their runtimes, and its clients' keys.
export type Beside = { names: [string, string][]; processes: [string, string][]; clientKeys: [string, string][] };

/// What a statement ran of the database since the last take (the reader's `meter`), by its fingerprint.
export type Statement = { fp: string; text: string; calls: number; steps: number; stepsMax: number; fullscan: number; sorts: number; autoindex: number; misses: number };
export type Meter = { entries: Statement[]; other: { calls: number } };

type Said = { id?: number; text?: string; body?: Buffer; error?: string; done?: boolean; groups?: unknown[]; answer?: unknown };

/// A program of the reader's: a line of JSON given it, each answer a line, one naming `bytes` followed by as many.
export class Program {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #ended: Promise<void>;
  #waiting: { id: number | undefined; resolve: (said: Said) => void; reject: (error: Error) => void } | null = null;
  #kept = Buffer.alloc(0);
  #head: (Said & { bytes: number }) | null = null;
  #stderr = "";
  #gone = false;
  constructor(args: string[], binary = readerBinary) {
    if (binary === null) throw new Error("no reader given (STILLFAIL_PION_READER)");
    this.#child = spawn(binary, args);
    this.#child.stdout.on("data", (bytes: Buffer) => this.#heard(bytes));
    this.#child.stderr.on("data", (bytes: Buffer) => void (this.#stderr = (this.#stderr + bytes).slice(-4000)));
    // (one that ended takes no line more: its `close` says so)
    this.#child.stdin.on("error", () => {});
    this.#ended = new Promise((resolve) => {
      const end = (why: string) => {
        this.#gone = true;
        this.#waiting?.reject(new Error(`the reader ended: ${why} ${this.#stderr}`));
        this.#waiting = null;
        resolve();
      };
      this.#child.once("error", (error) => end(error.message));
      this.#child.once("close", (code, signal) => end(String(code ?? signal)));
    });
  }
  #heard(bytes: Buffer): void {
    this.#kept = Buffer.concat([this.#kept, bytes]);
    for (;;) {
      if (this.#head !== null) {
        if (this.#kept.length < this.#head.bytes) return;
        const said = { ...this.#head, body: this.#kept.subarray(0, this.#head.bytes) };
        this.#kept = this.#kept.subarray(this.#head.bytes);
        this.#head = null;
        this.#say(said);
        continue;
      }
      const end = this.#kept.indexOf(10);
      if (end < 0) return;
      const said = JSON.parse(this.#kept.subarray(0, end).toString()) as Said & { bytes?: number };
      this.#kept = this.#kept.subarray(end + 1);
      if (typeof said.bytes === "number") this.#head = { ...said, bytes: said.bytes };
      // (said once by itself as it is ready, which answers nothing)
      else if (!("ready" in said)) this.#say(said);
    }
  }
  #say(said: Said): void {
    const waiting = this.#waiting;
    // (what the search says of its own between answers, an index it would have made, is no answer to an ask by its id)
    if (waiting?.id !== undefined && said.id === undefined) return;
    this.#waiting = null;
    waiting?.resolve(said);
  }
  /// One ask at a time: its answer is the next line.
  ask(line: { id?: number; [more: string]: unknown }): Promise<Said> {
    if (this.#waiting !== null) throw new Error("the reader is still answering");
    if (this.#gone) return Promise.reject(new Error(`the reader ended ${this.#stderr}`));
    return new Promise((resolve, reject) => {
      this.#waiting = { id: line.id, resolve, reject };
      this.#child.stdin.write(`${JSON.stringify(line)}\n`);
    });
  }
  async close(): Promise<void> {
    this.#child.stdin.end();
    await this.#ended;
  }
}

/// A program of the reader's whose lines are taken as they come: a line of JSON given it, the next one it says.
export class Lines {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #said: AsyncIterator<string>;
  #stderr = "";
  constructor(binary: string, args: string[]) {
    this.#child = spawn(binary, args);
    this.#child.stderr.on("data", (bytes: Buffer) => void (this.#stderr = (this.#stderr + bytes).slice(-4000)));
    this.#child.stdin.on("error", () => {});
    this.#said = createInterface({ input: this.#child.stdout })[Symbol.asyncIterator]();
  }
  send(line: unknown): void {
    this.#child.stdin.write(`${JSON.stringify(line)}\n`);
  }
  async next(): Promise<any> {
    const { value, done } = await this.#said.next();
    if (done === true) throw new Error(`the program ended ${this.#stderr}`);
    return JSON.parse(value);
  }
  async close(): Promise<void> {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    const ended = once(this.#child, "exit");
    this.#child.stdin.end();
    await ended;
  }
}

export class Reader {
  readonly #program: Program;
  #beside: Beside | null;
  #next = 0;
  constructor(data: string, beside: Beside = { names: [], processes: [], clientKeys: [] }) {
    this.#program = new Program(["--data", data, "--sep", sep]);
    this.#beside = beside;
  }
  async read(op: string, args: unknown, lang = "en"): Promise<string> {
    const ask = { id: this.#next++, op, args, lang, ...this.#beside };
    this.#beside = null;
    const said = await this.#program.ask(ask);
    if (said.id !== ask.id) throw new Error(`${op}: asked ${ask.id}, answered ${JSON.stringify(said)}`);
    if (said.error !== undefined) throw new Error(said.error);
    return said.body !== undefined ? said.body.toString() : said.text ?? "";
  }
  /// What the reader's statements ran since the last take; `cold` lets its cache go after, so the next read's misses
  /// are the pages it touches.
  async meter(o: { take?: boolean; cold?: boolean } = {}): Promise<Meter> {
    return JSON.parse(await this.read("meter", { take: o.take === true, cold: o.cold === true }));
  }
  close(): Promise<void> {
    return this.#program.close();
  }
}

/// The station's search of its chats (`--builder search`), asked straight.
export class Search {
  readonly #program: Program;
  #next = 0;
  constructor(data: string) {
    this.#program = new Program(["--builder", "search", "--db", join(data, "stillfail.db"), "--data", data, "--sep", sep]);
  }
  async query(query: string, asker: object, options: object): Promise<unknown[]> {
    const said = await this.#program.ask({ type: "query", id: this.#next++, query, asker, ...options } as { id: number });
    if (said.error !== undefined) throw new Error(said.error);
    return said.groups ?? [];
  }
  close(): Promise<void> {
    return this.#program.close();
  }
}

/// Has the builder `kind` make each of `asks` in the store of `data`, a batch at a time until it says done.
export async function built(data: string, kind: string, asks: readonly { [more: string]: unknown }[]): Promise<void> {
  const program = new Program(["--builder", kind, "--db", join(data, "stillfail.db")]);
  try {
    for (const ask of asks) {
      for (;;) {
        const said = await program.ask(ask);
        if (said.error !== undefined) throw new Error(`${kind}: ${said.error}`);
        if (said.done === true) break;
      }
    }
  } finally {
    await program.close();
  }
}

// A station's side of `stillfail-runner` (pion/runner), as a test speaks it: starts a runner, attaches to it, reads its
// program's lines and acknowledges each, and lets go of it for the next station. Only what the wire asks: a runner's
// files are `<data>/run/runners/<id>.json` and the like, its socket a Unix one or, on Windows, a named pipe.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type RunnerInfo = { id: string; runner: number; pid: number; pgid: number; startedAt: number; program: string; args: string[]; socket: string };
export type Exit = { code: number | null; signal: string | null };

const WINDOWS = process.platform === "win32";
const RUNNER_NAME = WINDOWS ? "stillfail-runner.exe" : "stillfail-runner";

/// The runner a test starts: what `scripts/native.ts run runner` gives (STILLFAIL_RUNNER), else this checkout's build.
export function runnerBinary(): string {
  const found = process.env.STILLFAIL_RUNNER || fileURLToPath(new URL(`../../../native/runner/target/release/${RUNNER_NAME}`, import.meta.url));
  if (!existsSync(found)) throw new Error(`no ${RUNNER_NAME} at ${found}: run under \`node ../scripts/native.ts run runner -- …\``);
  return found;
}

export const runnersDir = (data: string) => join(data, "run", "runners");

/// Starts `program` under `binary` in `cwd`, resolved with what the runner says of itself once it is ready. `given`
/// up before that, the start is ended, and what it started with it (pion/runner's: until it is ready); refused then once
/// none of them holds its output any more.
export function startRunner(data: string, id: string, program: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, binary = runnerBinary(), given?: AbortSignal): Promise<RunnerInfo> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["--dir", runnersDir(data), "--id", id, "--cwd", cwd, "--", program, ...args], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    let err = "";
    child.once("error", reject);
    const end = () => void child.kill("SIGKILL");
    given?.addEventListener("abort", end, { once: true });
    child.stdout.on("data", (b: Buffer) => (out += b.toString("utf8")));
    child.stderr.on("data", (b: Buffer) => (err += b.toString("utf8")));
    // (the runner lets go of its stdout once it said it is ready; one that fails says why and exits)
    child.stdout.once("end", () => {
      given?.removeEventListener("abort", end);
      const line = out.split("\n").find((l) => l.startsWith("{"));
      const ready = line === undefined ? null : (JSON.parse(line) as RunnerInfo & { ready?: boolean });
      if (ready?.ready) resolve(ready);
      else reject(new Error(`the runner did not start: ${err.trim() || out.trim()}`));
    });
    child.unref();
  });
}

/// The info files of runners under `data`, those whose runner is alive: read between a test's steps, in an `until`.
export function existingRunners(data: string): RunnerInfo[] {
  const dir = runnersDir(data);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        const info = JSON.parse(readFileSync(join(dir, f), "utf8")) as RunnerInfo;
        process.kill(info.runner, 0);
        return [info];
      } catch {
        return [];
      }
    });
}

/// Runner `id`, found as the next station finds it: by its info file alone, its socket never opened (a pipe takes one
/// connection at a time, so a look at it is an attach).
export const findRunner = (data: string, id: string): RunnerInfo | undefined => existingRunners(data).find((info) => info.id === id);

type Stream = "out" | "err";

/// One connection to a runner: each whole line in order, acknowledged once `line` returned.
export class RunnerConnection {
  /// How its program ended; refused where the connection is lost before the runner said so. Neither once it let go.
  readonly exited: Promise<Exit>;
  /// Why the connection was lost, once it was.
  lost?: Error;
  private readonly socket = new Socket();
  private readonly at: Record<Stream, number> = { out: -1, err: -1 };
  private readonly acked: Record<Stream, number> = { out: 0, err: 0 };
  private readonly held: Record<Stream, Buffer> = { out: Buffer.alloc(0), err: Buffer.alloc(0) };
  private said = Buffer.alloc(0);
  private left = false;

  constructor(info: RunnerInfo, line: (stream: Stream, text: string) => void) {
    let exit!: (e: Exit) => void;
    let refuse!: (e: Error) => void;
    let ended = false;
    this.exited = new Promise((resolve, reject) => ([exit, refuse] = [resolve, reject]));
    // (one nobody waits for is in `lost`)
    this.exited.catch(() => {});
    let why: Error | undefined;
    this.socket.on("error", (e) => (why = e));
    this.socket.once("close", () => {
      if (this.left || ended) return;
      this.lost = new Error(`the connection to runner ${info.id} was lost before its program ended: ${why?.message ?? "closed"}`, { cause: why });
      refuse(this.lost);
    });
    this.socket.once("connect", () => this.send({ op: "attach" }));
    this.socket.connect(info.socket);
    this.socket.on("data", (chunk: Buffer) => {
      if (this.left) return;
      this.said = Buffer.concat([this.said, chunk]);
      for (let end = this.said.indexOf(10); end >= 0; end = this.said.indexOf(10)) {
        const message = JSON.parse(this.said.subarray(0, end).toString("utf8"));
        this.said = this.said.subarray(end + 1);
        if (message.op === "out") this.heard(message.stream, message.at, Buffer.from(message.data, "base64"), line);
        else if (message.op === "exit") {
          ended = true;
          exit({ code: message.code, signal: message.signal });
        }
      }
    });
  }

  private heard(stream: Stream, at: number, bytes: Buffer, line: (stream: Stream, text: string) => void) {
    if (this.at[stream] < 0) this.at[stream] = at;
    this.held[stream] = Buffer.concat([this.held[stream], bytes]);
    for (let end = this.held[stream].indexOf(10); end >= 0; end = this.held[stream].indexOf(10)) {
      const text = this.held[stream].subarray(0, end).toString("utf8");
      this.held[stream] = this.held[stream].subarray(end + 1);
      line(stream, text);
      this.at[stream] += end + 1;
      this.acked[stream] = this.at[stream];
      this.send({ op: "ack", out: this.acked.out, err: this.acked.err });
    }
  }

  private send(message: unknown) {
    if (this.socket.writable) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  write(text: string) {
    this.send({ op: "write", data: Buffer.from(text).toString("base64") });
  }

  signal(signal: "TERM" | "KILL" | "INT") {
    this.send({ op: "signal", signal, group: true });
  }

  /// Read to the end: the runner cleans up and goes.
  done() {
    this.send({ op: "done" });
    this.socket.end();
  }

  /// Closed at once, whatever is under way: a test that is over has no more use of it.
  close() {
    this.left = true;
    this.socket.destroy();
  }

  /// Lets go, the runner keeping its program for the next station: resolved once the runner, having read to the end,
  /// closed it too. A pipe has no closing of one side: it is asked to (`leave`).
  detach(): Promise<void> {
    this.left = true;
    if (this.socket.destroyed) return Promise.resolve();
    const closed = new Promise<void>((resolve) => this.socket.once("close", () => resolve()));
    if (WINDOWS) this.send({ op: "leave" });
    this.socket.end();
    return closed;
  }
}

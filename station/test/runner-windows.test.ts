// runner.test.ts's case on Windows, where the runner's socket is a named pipe: agents are Node scripts (no sh, no
// fifos); a station lets go (`leave`, a pipe having no one-way close) and the next reads on where it acknowledged; and
// ending an agent takes what it started with it (its job). The Pion station reads the same pipes in
// station-host/tests/e2e `windows_turns.mjs`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { RunnerConnection, type RunnerInfo, existingRunners, findRunner, runnerBinary, startRunner } from "./support/agents/runner.ts";

/// A minute at most for a case, as `within` gives those of station-host's `windows_station.mjs`: one that hangs fails
/// alone, and what it started is ended after it (`Runners`).
const windows = { skip: process.platform !== "win32" && "Windows only", timeout: 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/// Looks every 20 ms until `f` holds, 30 s at most; refused at once where the connection it waits on (`by`) is lost.
const until = async (f: () => boolean, by?: RunnerConnection) => {
  const late = performance.now() + 30_000;
  while (!f()) {
    if (by?.lost) throw by.lost;
    if (performance.now() > late) throw new Error(`not in 30 s: ${f}`);
    await sleep(20);
  }
};
const node = (script: string): [string, string[]] => [process.execPath, ["-e", script]];
const powershell = (command: string) => {
  for (const shell of ["pwsh.exe", "powershell.exe"]) {
    try {
      return execFileSync(shell, ["-NoProfile", "-Command", command], { encoding: "utf8", timeout: 15_000 }).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && shell === "pwsh.exe") continue;
      throw error;
    }
  }
  throw new Error("no PowerShell executable found");
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/// Back once no runner of `data` is left.
const none = (data: string) => until(() => existingRunners(data).length === 0);

/// The runners one test starts and its connections to them. However the test ends, its connections are closed, each
/// runner of its own still running is ended, its agent and what that started with it (their job is the runner's), and
/// all are gone before the next test.
class Runners {
  readonly data = mkdtempSync(join(tmpdir(), "runner-test-"));
  private readonly over = new AbortController();
  private readonly started: { start: Promise<RunnerInfo>; binary: string }[] = [];
  private readonly connections: RunnerConnection[] = [];

  constructor(t: TestContext) {
    t.after(() => this.end(), { timeout: 60_000 });
  }

  start(id: string, [program, args]: [string, string[]], binary = runnerBinary()): Promise<RunnerInfo> {
    const start = startRunner(this.data, id, program, args, process.env, this.data, binary, this.over.signal);
    this.started.push({ start, binary });
    return start;
  }

  attach(info: RunnerInfo, line: (stream: "out" | "err", text: string) => void): RunnerConnection {
    const connection = new RunnerConnection(info, line);
    this.connections.push(connection);
    return connection;
  }

  /// Whether `info`'s runner still runs, and is that one: its file, in this test's own directory, still names it as it
  /// said itself (it goes as the runner does), and its pid is of a process of the program started. A pid Windows gave
  /// to another since is none of this test's.
  private runs(info: RunnerInfo, binary: string): boolean {
    const kept = findRunner(this.data, info.id);
    if (kept?.runner !== info.runner || kept.startedAt !== info.startedAt || kept.socket !== info.socket) return false;
    const all: { pid: number; command: string }[] = JSON.parse(execFileSync(runnerBinary(), ["--ps"], { encoding: "utf8", maxBuffer: 1 << 24, timeout: 15_000 }));
    const path = all.find((one) => one.pid === info.runner)?.command;
    return path !== undefined && existsSync(path) && realpathSync.native(path).toLowerCase() === realpathSync.native(binary).toLowerCase();
  }

  private async end() {
    for (const connection of this.connections) connection.close();
    // (a start not ready yet ends here, with what it started)
    this.over.abort();
    const failed: unknown[] = [];
    for (const { start, binary } of this.started) {
      const info = await start.catch(() => undefined);
      if (!info || !this.runs(info, binary)) continue;
      try {
        process.kill(info.runner, "SIGKILL");
        await until(() => !alive(info.runner) && !alive(info.pid));
      } catch (error) {
        failed.push(error);
      }
    }
    if (failed.length > 0) throw new AggregateError(failed, "a runner of this test was not ended");
  }
}

test("a connection lost before the program ended refuses its exit; one let go, or read to its end, does not", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "runner-test-"));
  const at = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\runner-test-${process.pid}-${name}` : join(dir, name));
  /// A runner's side, which says `said` to who attaches and closes.
  const runner = async (name: string, said: string): Promise<RunnerInfo> => {
    const server: Server = createServer((socket) => void socket.once("data", () => socket.end(said)));
    t.after(() => void server.close());
    await new Promise<void>((listening) => server.listen(at(name), listening));
    return { id: name, runner: 0, pid: 0, pgid: 0, startedAt: 0, program: "", args: [], socket: at(name) };
  };
  const cut = new RunnerConnection(await runner("cut", ""), () => {});
  await assert.rejects(cut.exited, /the connection to runner cut was lost before its program ended: closed/);
  await assert.rejects(until(() => false, cut), (error) => error === cut.lost);
  const nobody = new RunnerConnection({ ...(await runner("there", "")), id: "none", socket: at("none") }, () => {});
  await assert.rejects(nobody.exited, /the connection to runner none was lost before its program ended: .*ENOENT/);
  const ended = new RunnerConnection(await runner("ended", '{"op":"exit","code":3,"signal":null}\n'), () => {});
  assert.deepEqual(await ended.exited, { code: 3, signal: null });
  const left = new RunnerConnection(await runner("left", ""), () => {});
  await left.detach();
  assert.deepEqual([ended.lost, left.lost], [undefined, undefined]);
});

test("lines in order; a station that lets go and comes back reads on where it acknowledged", windows, async (t) => {
  const runners = new Runners(t);
  const data = runners.data;
  const go = join(data, "go");
  const said = join(data, "said");
  // Says two lines; once let go (`go` there), four more and marks them said; then echoes a line it is sent, then exits 3.
  const script = `
    const fs = require("fs");
    console.log("line1"); console.log("line2");
    const wait = () => fs.existsSync(${JSON.stringify(go)}) ? more() : setTimeout(wait, 20);
    const more = () => {
      for (const i of [3, 4, 5, 6]) console.log("line" + i);
      fs.writeFileSync(${JSON.stringify(said)}, "");
      process.stdin.once("data", (b) => { console.log("got:" + String(b).trim()); console.error("oops"); process.exit(3); });
    };
    wait();`;
  const info = await runners.start("t1", node(script));
  assert.equal(info.id, "t1");
  assert.match(info.socket, /^\\\\\.\\pipe\\stillfail-runner-/);

  const first: string[] = [];
  const a = runners.attach(info, (stream, text) => void (stream === "out" && first.push(text)));
  await until(() => first.length === 2, a);
  await a.detach();

  writeFileSync(go, "");
  await until(() => existsSync(said));
  assert.equal(existingRunners(data).length, 1, "the runner outlives the connection");
  assert.equal(findRunner(data, "t1")?.runner, info.runner, "found again without opening its pipe");
  const second: string[] = [];
  const b = runners.attach(info, (stream, text) => void second.push(`${stream}:${text.replace(/\r$/, "")}`));
  await until(() => second.includes("out:line6"), b);
  b.write("hello\n");
  const exit = await b.exited;
  assert.deepEqual(exit, { code: 3, signal: null });
  const all = [...first.map((l) => l.replace(/\r$/, "")), ...second.filter((l) => l.startsWith("out:")).map((l) => l.slice(4))];
  assert.deepEqual(all, ["line1", "line2", "line3", "line4", "line5", "line6", "got:hello"], "no line twice, none lost");
  assert.ok(second.includes("err:oops"));
  b.done();
  await none(data);
});

test("killing an agent ends what it started too", windows, async (t) => {
  const runners = new Runners(t);
  // Starts a Node that lives on, says its pid, and waits.
  const script = `
    const { spawn } = require("child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    console.log(child.pid);
    setInterval(() => {}, 1000);`;
  const lines: string[] = [];
  const info = await runners.start("k1", node(script));
  const c = runners.attach(info, (stream, text) => void (stream === "out" && lines.push(text)));
  await until(() => lines.length === 1, c);
  const grandchild = Number(lines[0]);
  assert.ok(alive(grandchild));
  c.signal("TERM");
  assert.deepEqual(await c.exited, { code: null, signal: "TERM" });
  c.done();
  await until(() => !alive(grandchild));
  await none(runners.data);
});

test("runners run from a copy beside the data, which the desktop installer's sweep of its directory leaves be", windows, async (t) => {
  const runners = new Runners(t);
  const data = runners.data;
  // A release's directory of its own, as the desktop app's is to its installer.
  const release = join(data, "release");
  mkdirSync(release);
  const shipped = join(release, "stillfail-runner.exe");
  copyFileSync(runnerBinary(), shipped);
  // Windows on ARM64's runner links ghostty-vt.dll beside it, as its release has it (scripts/station-bundle.sh)
  const dll = join(dirname(runnerBinary()), "ghostty-vt.dll");
  const withDll = existsSync(dll);
  if (withDll) copyFileSync(dll, join(release, "ghostty-vt.dll"));
  // The copy a station makes under its data, named by what it holds (host_sessions `runner_copies.pion`; that another
  // release's goes and one in use stays is runner_copies_test.pion's).
  const bin = join(data, "run", "bin");
  const hash = createHash("sha256").update(readFileSync(shipped));
  if (withDll) hash.update(readFileSync(dll));
  const name = `stillfail-runner-${hash.digest("hex").slice(0, 16)}`;
  const home = withDll ? join(bin, name) : bin;
  const copy = withDll ? join(home, "stillfail-runner.exe") : join(home, `${name}.exe`);
  mkdirSync(home, { recursive: true });
  copyFileSync(shipped, copy);
  if (withDll) copyFileSync(dll, join(home, "ghostty-vt.dll"));
  const info = await runners.start("c1", node("setInterval(() => {}, 1000)"), copy);
  // Query the runner's executable path and run electron-builder's NSIS installer sweep (allowOnlyOneInstallerInstance.nsh,
  // KILL_PROCESS) via Get-Process (native Win32 query without WMI/CIM, avoiding ~30 s cold Get-CimInstance on windows-11-arm).
  const releasePs = release.replace(/'/g, "''");
  const runnerExe = powershell(
    `$ErrorActionPreference = 'Stop'; ` +
    `$exe = (Get-Process -Id ${info.runner} -ErrorAction Stop).Path; ` +
    `Get-Process -ErrorAction SilentlyContinue | Where-Object { ` +
      `try { $_.Path -and $_.Path.StartsWith('${releasePs}', [System.StringComparison]::OrdinalIgnoreCase) } catch { $false } ` +
    `} | Stop-Process -ErrorAction Stop; ` +
    `Write-Output $exe`,
  );
  assert.ok(runnerExe.toLowerCase().startsWith(bin.toLowerCase()), "the runner runs from its copy");
  // (with its DLL, in a directory of its own)
  if (withDll) assert.ok(existsSync(join(dirname(runnerExe), "ghostty-vt.dll")), "the runner's DLL is beside its copy");
  assert.ok(alive(info.runner) && alive(info.pid), "runner and agent outlive the sweep");
  assert.equal(findRunner(data, "c1")?.runner, info.runner, "a station after the update finds it");

  const c = runners.attach(info, () => {});
  process.kill(info.pid);
  await c.exited;
  c.done();
  await none(data);
});

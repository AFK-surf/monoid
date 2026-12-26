// runner.test.ts's case on Windows, where the runner's socket is a named pipe: agents are Node scripts (no sh, no
// fifos); a station lets go (`leave`, a pipe having no one-way close) and the next reads on where it acknowledged; and
// ending an agent takes what it started with it (its job). The Pion station reads the same pipes in
// station-host/tests/e2e `windows_turns.mjs`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { RunnerConnection, existingRunners, findRunner, runnerBinary, startRunner } from "./support/agents/runner.ts";

const skip = process.platform !== "win32" && "Windows only";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/// Looks every 20 ms until `f` holds (no deadline: it happens, whatever the machine's speed, or the test hangs).
const until = async (f: () => boolean) => {
  while (!f()) await sleep(20);
};
const node = (script: string) => [process.execPath, ["-e", script]] as const;
const powershell = (command: string) => {
  for (const shell of ["pwsh.exe", "powershell.exe"]) {
    try {
      return execFileSync(shell, ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim();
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

test("lines in order; a station that lets go and comes back reads on where it acknowledged", { skip }, async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-test-"));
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
  const [program, args] = node(script);
  const info = await startRunner(data, "t1", program, [...args], process.env, data);
  assert.equal(info.id, "t1");
  assert.match(info.socket, /^\\\\\.\\pipe\\stillfail-runner-/);

  const first: string[] = [];
  const a = new RunnerConnection(info, (stream, text) => void (stream === "out" && first.push(text)));
  await until(() => first.length === 2);
  await a.detach();

  writeFileSync(go, "");
  await until(() => existsSync(said));
  assert.equal(existingRunners(data).length, 1, "the runner outlives the connection");
  assert.equal(findRunner(data, "t1")?.runner, info.runner, "found again without opening its pipe");
  const second: string[] = [];
  const b = new RunnerConnection(info, (stream, text) => void second.push(`${stream}:${text.replace(/\r$/, "")}`));
  await until(() => second.includes("out:line6"));
  b.write("hello\n");
  const exit = await b.exited;
  assert.deepEqual(exit, { code: 3, signal: null });
  const all = [...first.map((l) => l.replace(/\r$/, "")), ...second.filter((l) => l.startsWith("out:")).map((l) => l.slice(4))];
  assert.deepEqual(all, ["line1", "line2", "line3", "line4", "line5", "line6", "got:hello"], "no line twice, none lost");
  assert.ok(second.includes("err:oops"));
  b.done();
  await until(() => existingRunners(data).length === 0);
});

test("killing an agent ends what it started too", { skip }, async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-test-"));
  // Starts a Node that lives on, says its pid, and waits.
  const script = `
    const { spawn } = require("child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    console.log(child.pid);
    setInterval(() => {}, 1000);`;
  const [program, args] = node(script);
  const lines: string[] = [];
  const info = await startRunner(data, "k1", program, [...args], process.env, data);
  const c = new RunnerConnection(info, (stream, text) => void (stream === "out" && lines.push(text)));
  await until(() => lines.length === 1);
  const grandchild = Number(lines[0]);
  assert.ok(alive(grandchild));
  c.signal("TERM");
  assert.deepEqual(await c.exited, { code: null, signal: "TERM" });
  c.done();
  await until(() => !alive(grandchild));
  await until(() => existingRunners(data).length === 0);
});

test("runners run from a copy beside the data, which the desktop installer's sweep of its directory leaves be", { skip }, async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-test-"));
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
  const [program, args] = node("setInterval(() => {}, 1000)");
  const info = await startRunner(data, "c1", program, [...args], process.env, data, copy);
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

  const c = new RunnerConnection(info, () => {});
  process.kill(info.pid);
  await c.exited;
  c.done();
  await until(() => existingRunners(data).length === 0);
});

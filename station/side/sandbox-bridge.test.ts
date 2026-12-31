// The sandbox bridge's heartbeat (pion/station-host/host_sessions/src/sandbox_bridge.pion host side and
// assets/agents/sandbox-bridge.mjs remote side) on real time, so beside the checks (`pnpm test:side` /
// `scripts/side.sh station`): a connection that breaks without either end being told (the far side's input never
// ends) ends the program there within its silence, and the host side says the connection was lost.
// `pion/station-host/tests/r2-regressions.test.ts`, `station/test/colab-sandbox.test.ts`, and
// `pion/station-host/host_sessions/src/colab_sandbox_tx_test.pion` cover the rest.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type ProcessRow, same, unix, validPid } from "../test/left-running.ts";
import { mbStationBinary } from "../test/mb-harness.ts";

const BRIDGE = fileURLToPath(new URL("../assets/agents/sandbox-bridge.mjs", import.meta.url));
/// What it says and exits with then, which the station reads (pion/station-main station_drivers).
const CONNECTION_LOST = "sandbox: the connection to the sandbox was lost";
const LOST_EXIT = 75;
const TIMEOUT_MS = 15_000;

function stationBinary(): string {
  const fromMb = mbStationBinary();
  if (fromMb !== null) return fromMb;
  const fromEnv = process.env.STILLFAIL_STATION_PION;
  if (fromEnv !== undefined && fromEnv !== "") {
    if (!existsSync(fromEnv)) throw new Error(`STILLFAIL_STATION_PION does not exist: ${fromEnv}`);
    return fromEnv;
  }
  throw new Error(
    "stillfail-station-pion is required (set STILLFAIL_MB_STATION_BIN or STILLFAIL_STATION_PION, or run via `pnpm test:side` / `sh scripts/side.sh station`)",
  );
}

const BIN = stationBinary();
const dir = mkdtempSync("/tmp/sbx-side-");
const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

type OwnedTarget = { pid: number; marker: string; row?: ProcessRow };
type ProcessIo = Pick<ReturnType<typeof unix>, "read" | "owns">;

function testProcessIo(): ProcessIo | null {
  const mark = process.env.STILLFAIL_TEST_FILE;
  return mark !== undefined && mark !== "" ? unix(mark) : null;
}

function parsePositivePid(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    assert.fail(`expected positive integer PID, got ${JSON.stringify(raw)}`);
  }
  const pid = Number(trimmed);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    assert.fail(`expected safe positive integer PID, got ${JSON.stringify(raw)}`);
  }
  return pid;
}

function readCommand(pid: number): string | null {
  const r = spawnSync("/bin/ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
  });
  if (r.status !== 0) return null;
  const cmd = r.stdout.trim();
  return cmd === "" ? null : cmd;
}

function verifyOwned(
  target: OwnedTarget,
  io: ProcessIo | null,
  readCmd: (pid: number) => string | null = readCommand,
): { ok: true; row?: ProcessRow } | null {
  const { pid, marker, row } = target;
  if (!validPid(pid) || pid === process.pid || pid === process.ppid) return null;
  const now = io ? io.read(pid) : undefined;
  if (io && (!now || (row && !same(row, now)))) return null;
  if (io && !io.owns(pid)) return null;
  const cmd = readCmd(pid);
  if (cmd === null || !cmd.includes(marker)) return null;
  return { ok: true, row: now };
}

function signalOwned(
  target: OwnedTarget,
  signals: readonly NodeJS.Signals[],
  io: ProcessIo | null,
  kill: (pid: number, signal: NodeJS.Signals) => void = (p, s) => process.kill(p, s),
  readCmd: (pid: number) => string | null = readCommand,
): boolean {
  if (!Number.isSafeInteger(target.pid) || target.pid <= 0) return false;
  if (!verifyOwned(target, io, readCmd)) return false;
  for (const sig of signals) {
    try {
      kill(target.pid, sig);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw err;
    }
  }
  return true;
}

async function withTimeout<T>(what: string, promise: Promise<T>, timeoutMs = TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new assert.AssertionError({ message: `timed out after ${timeoutMs}ms waiting for ${what}` })),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

let activeChild: ChildProcess | null = null;
const trackedTargets = new Set<OwnedTarget>();
after(async () => {
  const io = testProcessIo();
  if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
    const c = activeChild;
    const closed = new Promise<void>((resolve) => c.once("close", () => resolve()));
    try {
      c.kill("SIGKILL");
    } catch {}
    await withTimeout("bridge child cleanup", closed, 5_000).catch(() => {});
  }
  for (const target of trackedTargets) {
    try {
      signalOwned(target, ["SIGCONT", "SIGKILL"], io);
    } catch {}
  }
  trackedTargets.clear();
  rmSync(dir, { recursive: true, force: true });
});

const alive = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (what: string, check: () => boolean, timeoutMs = TIMEOUT_MS) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("parsePositivePid and signalOwned reject invalid or unowned PIDs without signaling", () => {
  const sent: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const fakeKill = (pid: number, signal: NodeJS.Signals) => {
    sent.push({ pid, signal });
  };
  for (const raw of ["", "   ", "0", "-1", "NaN", "01", "1.5", "12px", "9007199254740993"]) {
    assert.throws(
      () => {
        const pid = parsePositivePid(raw);
        signalOwned({ pid, marker: dir }, ["SIGCONT", "SIGKILL"], null, fakeKill, () => dir);
      },
      assert.AssertionError,
      `expected ${JSON.stringify(raw)} to be rejected`,
    );
  }
  assert.equal(parsePositivePid("42\n"), 42);
  assert.equal(alive(0), false);
  assert.equal(alive(-1), false);
  assert.equal(alive(Number.NaN), false);
  for (const bad of [0, -1, 1, Number.NaN, Number.POSITIVE_INFINITY, process.pid, process.ppid]) {
    assert.equal(signalOwned({ pid: bad, marker: dir }, ["SIGCONT", "SIGKILL"], null, fakeKill, () => dir), false);
  }
  const sampleRow: ProcessRow = { pid: 4242, ppid: process.pid, pgid: 4242, start: "100" };
  const wrongMarker = signalOwned({ pid: 4242, marker: dir }, ["SIGCONT", "SIGKILL"], null, fakeKill, () => "unrelated");
  assert.equal(wrongMarker, false);
  const notOwnedIo: ProcessIo = { read: () => sampleRow, owns: () => false };
  assert.equal(signalOwned({ pid: 4242, marker: dir, row: sampleRow }, ["SIGCONT", "SIGKILL"], notOwnedIo, fakeKill, () => dir), false);
  const reusedIo: ProcessIo = { read: () => ({ ...sampleRow, start: "200" }), owns: () => true };
  assert.equal(signalOwned({ pid: 4242, marker: dir, row: sampleRow }, ["SIGCONT", "SIGKILL"], reusedIo, fakeKill, () => dir), false);
  assert.deepEqual(sent, []);
});

test("a connection gone silent ends the program in the sandbox, and is said here to be lost", async () => {
  // A stand-in ssh whose stream can be held: the far side detached with its stdio through a relay here, which the test
  // stops (SIGSTOP), as a network that drops packets without closing anything.
  const ssh = join(dir, "ssh");
  const sshPidFile = join(dir, "ssh.pid");
  const sshPidTmp = `${sshPidFile}.tmp`;
  writeFileSync(
    ssh,
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(sshPidTmp)}, String(process.pid) + "\\n");
renameSync(${JSON.stringify(sshPidTmp)}, ${JSON.stringify(sshPidFile)});
const far = spawn("/bin/sh", ["-c", process.argv.at(-1)], { detached: true, stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(far.stdin);
far.stdin.on("error", () => {});
far.stdout.pipe(process.stdout);
far.on("exit", (code) => process.exit(code ?? 1));
`,
  );
  chmodSync(ssh, 0o755);
  const sinkFile = join(dir, "sink");
  writeFileSync(sinkFile, "");
  const pidFile = join(dir, "pid");
  const pidTmp = `${pidFile}.tmp`;
  const spec = {
    ssh: [ssh, "s-x.ws@host"],
    root: { path: dir },
    program: "/bin/sh",
    args: ["-c", `echo $$ > ${shQuote(pidTmp)} && mv ${shQuote(pidTmp)} ${shQuote(pidFile)} && echo ready && exec tail -f ${shQuote(sinkFile)}`],
    cwd: dir,
    ports: [],
    silentMs: 900,
  };
  const io = testProcessIo();
  const child = spawn(BIN, [BRIDGE, "host", JSON.stringify(spec)], { stdio: ["pipe", "pipe", "pipe"] });
  activeChild = child;
  let out = "";
  let err = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (err += b));
  let closed = false;
  const ended = new Promise<number | null>((r) => child.on("close", (code) => ((closed = true), r(code))));
  // Held once its output has come here, not once it wrote its pid there: that it started comes before its output, and
  // held before it came, the side here never knew it started and said the sandbox was not reached (255, 41444453924).
  // The bridge ended before it came: said, not waited for.
  await until("program output 'ready' or bridge exit", () => out.includes("ready") || closed);
  if (!out.includes("ready")) {
    const code = await withTimeout("early bridge exit", ended);
    assert.fail(`the bridge ended (${code}) before the program's output came: ${err}`);
  }
  const pid = parsePositivePid(readFileSync(pidFile, "utf8"));
  const sshPid = parsePositivePid(readFileSync(sshPidFile, "utf8"));
  const farVerified = verifyOwned({ pid, marker: sinkFile }, io);
  assert.ok(farVerified, `remote pid ${pid} failed ownership check`);
  const farTarget: OwnedTarget = { pid, marker: sinkFile, row: farVerified.row };
  trackedTargets.add(farTarget);
  const sshVerified = verifyOwned({ pid: sshPid, marker: ssh }, io);
  assert.ok(sshVerified, `fake ssh pid ${sshPid} failed ownership check`);
  const sshTarget: OwnedTarget = { pid: sshPid, marker: ssh, row: sshVerified.row };
  trackedTargets.add(sshTarget);
  assert.ok(signalOwned(sshTarget, ["SIGSTOP"], io), `refused to SIGSTOP unverified ssh pid ${sshPid}`);
  await until("remote program exit after silence", () => !alive(pid));
  trackedTargets.delete(farTarget);
  const exitCode = await withTimeout("bridge exit after silence", ended);
  assert.equal(exitCode, LOST_EXIT);
  trackedTargets.delete(sshTarget);
  assert.ok(err.includes(CONNECTION_LOST), err);
});

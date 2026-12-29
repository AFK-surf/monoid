// The sandbox bridge's heartbeat (pion/station-host/host_sessions/src/sandbox_bridge.pion host side and
// assets/agents/sandbox-bridge.mjs remote side) on real time, so beside the checks (`pnpm test:side` /
// `scripts/side.sh station`): a connection that breaks without either end being told (the far side's input never
// ends) ends the program there within its silence, and the host side says the connection was lost.
// `pion/station-host/tests/r2-regressions.test.ts`, `station/test/colab-sandbox.test.ts`, and
// `pion/station-host/host_sessions/src/colab_sandbox_tx_test.pion` cover the rest.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mbStationBinary } from "../test/mb-harness.ts";

const BRIDGE = fileURLToPath(new URL("../assets/agents/sandbox-bridge.mjs", import.meta.url));
/// What it says and exits with then, which the station reads (pion/station-main station_drivers).
const CONNECTION_LOST = "sandbox: the connection to the sandbox was lost";
const LOST_EXIT = 75;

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
const trackedPids = new Set<number>();
after(() => {
  for (const pid of trackedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (what: string, check: () => boolean, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("a connection gone silent ends the program in the sandbox, and is said here to be lost", async () => {
  // A stand-in ssh whose stream can be held: the far side detached with its stdio through a relay here, which the test
  // stops (SIGSTOP), as a network that drops packets without closing anything.
  const ssh = join(dir, "ssh");
  writeFileSync(
    ssh,
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(join(dir, "ssh.pid"))}, String(process.pid));
const far = spawn("/bin/sh", ["-c", process.argv.at(-1)], { detached: true, stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(far.stdin);
far.stdin.on("error", () => {});
far.stdout.pipe(process.stdout);
far.on("exit", (code) => process.exit(code ?? 1));
`,
  );
  chmodSync(ssh, 0o755);
  const pidFile = join(dir, "pid");
  const spec = {
    ssh: [ssh, "s-x.ws@host"],
    root: { path: dir },
    program: "/bin/sh",
    args: ["-c", `echo $$ > ${pidFile}; echo ready; exec tail -f /dev/null`],
    cwd: dir,
    ports: [],
    silentMs: 900,
  };
  const child = spawn(BIN, [BRIDGE, "host", JSON.stringify(spec)], { stdio: ["pipe", "pipe", "pipe"] });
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
  if (!out.includes("ready")) assert.fail(`the bridge ended (${await ended}) before the program's output came: ${err}`);
  const pid = Number(readFileSync(pidFile, "utf8"));
  const sshPid = Number(readFileSync(join(dir, "ssh.pid"), "utf8"));
  trackedPids.add(pid);
  trackedPids.add(sshPid);
  process.kill(sshPid, "SIGSTOP");
  await until("remote program exit after silence", () => !alive(pid));
  trackedPids.delete(pid);
  assert.equal(await ended, LOST_EXIT);
  trackedPids.delete(sshPid);
  assert.ok(err.includes(CONNECTION_LOST), err);
});

// Wave 3 · Track W3-A2 (G3 gate, target <= 15s):
// Real-process closed-loop E2E for `stillfail-station-pion` with DEFAULT startup (no STILLFAIL_PION_SESSIONS_HOST env):
// 1. Spawns real `stillfail-station-pion` with default env and verifies
//    a real `stillfail-pion --sessions` child process is spawned automatically and reaches `workerReady=true`.
// 2. Targeted single-owner routing: creates 2 sessions on separate threads, posts to thread 1,
//    verifies session 1 is kicked and unrelated session 2 is NOT woken.
// 3. `/mcp` real wiring: `chat_list`, `chat_state` (ActorsHost Invariant 6), `#jobs` `job_start`
//    (verifying stdout written to log & returned by `job_log`, `job_list` `trackedByWorker=true`,
//    and `job_stop`).
// 4. `#remote` security boundaries:
//    - Unauthorized peer rejected BEFORE landing/RemoteHost;
//    - Authorized peer `sync.put` with malicious `landed: "/etc/passwd"` + non-Colab sandbox rejected;
//    - Authorized peer `sync.put` landing dir remains clean (`0` leftover `.zst` files).
// 5. Real async hot handover (`handover` control op -> real worker snapshot in `<data>/run/handover.json`
//    -> old `--sessions` worker exits BEFORE S1 exits -> S2 takes over, unlinks `handover.json`,
//    keeps live job PID alive and visible in S2's `job_list`).
// 6. Invariant 4 fail-stop: `SIGKILL` to `workerPid2` causes S2 to exit cleanly with code `70`.
// 7. Fail-fast opt-out: `STILLFAIL_PION_SESSIONS_HOST=0` exits non-zero immediately with zero `--sessions` worker.
//
// Zero PII: uses strictly fictional identities (`lin@example.com`, `ws-sessions-e2e`).
// Safe PID hygiene: confirmed-exited PIDs are removed from cleanup sets before `after()`.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection, type Endpoint, type Stream } from "../src/mesh/endpoint.ts";

const PEER_BYTES_ALPN = Buffer.from("stillfail/station/2");
const ADMIN_ALPN = Buffer.from("stillfail/admin/1");

const root = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
const liveChildren = new Set<ChildProcess>();
const endpoints: Endpoint[] = [];
const liveExtraPids = new Set<number>();

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pion-sessions-e2e-${tag}-`));
  dirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function readProcCmdline(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      return null;
    }
  }
  const r = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const out = r.stdout.trim();
  return out.length > 0 ? out : null;
}

function collectOwnedRunnerTargets(dataDir: string, ownedDirs: readonly string[]): Array<{ pid: number; killGroup: boolean }> {
  const runnersDir = join(dataDir, "run", "runners");
  if (!existsSync(runnersDir)) return [];
  const needles: string[] = [];
  for (const d of ownedDirs) {
    needles.push(d);
    try {
      const rp = realpathSync(d);
      if (rp !== d) needles.push(rp);
    } catch {}
  }
  const targets: Array<{ pid: number; killGroup: boolean }> = [];
  for (const name of readdirSync(runnersDir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const info = JSON.parse(readFileSync(join(runnersDir, name), "utf8")) as {
        runner?: unknown;
        pid?: unknown;
        pgid?: unknown;
      };
      const entries: Array<{ v: unknown; killGroup: boolean }> = [
        { v: info.runner, killGroup: false },
        { v: info.pid, killGroup: false },
        { v: info.pgid, killGroup: true },
      ];
      for (const { v, killGroup } of entries) {
        if (typeof v !== "number" || !Number.isInteger(v) || v <= 1) continue;
        if (v === process.pid || v === process.ppid) continue;
        // Verify process identity via command line containing one of this test's unique temp dirs
        // so a stale runner.json whose PID wrapped and was reused by another process is never killed.
        const cmd = readProcCmdline(v);
        if (cmd && needles.some((d) => cmd.includes(d))) {
          targets.push({ pid: v, killGroup });
        }
      }
    } catch {}
  }
  return targets;
}

function findSessionsWorkerChildPid(parentPid: number): number | null {
  if (process.platform === "linux") {
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          const closeParen = stat.lastIndexOf(")");
          if (closeParen < 0) continue;
          const fields = stat.slice(closeParen + 2).split(" ");
          const ppid = Number(fields[1]);
          if (ppid !== parentPid) continue;
          const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
          if (cmd.includes("stillfail-pion") && cmd.includes("--sessions")) {
            return pid;
          }
        } catch {}
      }
    } catch {}
    return null;
  }
  const r = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
  if (r.status !== 0) return null;
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    if (Number(m[2]) === parentPid && m[3]!.includes("stillfail-pion") && m[3]!.includes("--sessions")) {
      return Number(m[1]);
    }
  }
  return null;
}

async function until<T>(
  what: string,
  fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  ms = 8_000,
): Promise<T> {
  const end = Date.now() + ms;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for ${what}${lastErr ? `: ${(lastErr as Error).message}` : ""}`);
}

function resolveStationPionBinary(): string {
  const envBin = process.env.STILLFAIL_STATION_PION;
  if (envBin && existsSync(envBin)) return envBin;
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const candidate = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  assert.ok(existsSync(candidate), `stillfail-station-pion not found at ${candidate}; set STILLFAIL_STATION_PION or build it first`);
  return candidate;
}

function resolvePionReaderBinary(): string {
  const envBin = process.env.STILLFAIL_PION_READER;
  if (envBin && existsSync(envBin)) return envBin;
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const buildPath = join(root, "pion/station/_build", `stillfail-pion-${target}`);
  if (existsSync(buildPath)) return buildPath;
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "pion-reader", target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? "stillfail-pion.exe" : "stillfail-pion");
  assert.ok(existsSync(candidate), `stillfail-pion not found at ${candidate}`);
  return candidate;
}

function resolveMeshAddon() {
  let path = process.env.STILLFAIL_MESH_NATIVE;
  if (!path || !existsSync(path)) {
    const target = process.platform === "darwin" ? "darwin-arm64"
      : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "mesh", target], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    path = join(dir, "mesh.node");
  }
  assert.ok(existsSync(path), `mesh.node not found at ${path}`);
  return loadAddon([path]);
}

class LineReader {
  private stream: Stream;
  private buf = Buffer.alloc(0);
  constructor(stream: Stream) {
    this.stream = stream;
  }
  async line(): Promise<any> {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const raw = this.buf.subarray(0, nl).toString("utf8").trim();
        this.buf = this.buf.subarray(nl + 1);
        return JSON.parse(raw);
      }
      const chunk = await this.stream.read();
      if (chunk === null) throw new Error("unexpected EOF waiting for JSON line");
      this.buf = Buffer.concat([this.buf, chunk]);
    }
  }
  async rest(): Promise<Buffer> {
    const parts: Buffer[] = this.buf.length > 0 ? [this.buf] : [];
    this.buf = Buffer.alloc(0);
    for (;;) {
      const chunk = await this.stream.read();
      if (chunk === null) break;
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }
}

async function writeLine(stream: Stream, obj: unknown): Promise<void> {
  await stream.write(Buffer.from(JSON.stringify(obj) + "\n", "utf8"));
}

function makeGrantKeysAndSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  const grantKeys = {
    keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, kid: "k1" }],
  };
  const signMemberJwt = (ws: string, device: string) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        iss: "stillfail-cloud",
        ws,
        device,
        sub: "user-lin",
        email: "lin@example.com",
        name: "Lin",
        role: "owner",
        iat: nowSec - 10,
        exp: nowSec + 3600,
        sid: "sid-sessions-e2e",
      }),
    ).toString("base64url");
    const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  return { grantKeys, signMemberJwt };
}

function httpCall(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

interface DaemonHandle {
  child: ChildProcess;
  ctrl: Duplex;
  messages: Record<string, unknown>[];
  stderr: () => string;
  meshAddr: () => string | null;
  mcpPort: () => number | null;
  sendCtrl: (obj: Record<string, unknown>) => void;
  waitExit: (ms?: number) => Promise<number | null>;
}

function startStation(
  bin: string,
  data: string,
  pionReaderBin: string,
  extraEnv: Record<string, string> = {},
): DaemonHandle {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_NO_DISCOVERY: "1",
    STILLFAIL_NO_DHT: "1",
    STILLFAIL_PION_READER: pionReaderBin,
  };
  delete env.STILLFAIL_PION_SESSIONS_HOST;
  Object.assign(env, extraEnv);
  const child = spawn(
    bin,
    ["run", "--whole-daemon", "--data", data, "--port", "0", "--control-fd", "5"],
    {
      stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe"],
      env,
    },
  );
  liveChildren.add(child);
  const ctrl = (child.stdio as unknown[])[5] as Duplex;
  const messages: Record<string, unknown>[] = [];
  let ctrlBuf = "";
  ctrl.on("data", (chunk: Buffer) => {
    ctrlBuf += chunk.toString("utf8");
    let nl = ctrlBuf.indexOf("\n");
    while (nl >= 0) {
      const line = ctrlBuf.slice(0, nl).trim();
      ctrlBuf = ctrlBuf.slice(nl + 1);
      if (line) {
        try { messages.push(JSON.parse(line)); } catch {}
      }
      nl = ctrlBuf.indexOf("\n");
    }
  });
  let errText = "";
  child.stderr?.on("data", (c: Buffer) => { errText += c.toString("utf8"); });
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => {
      liveChildren.delete(child);
      resolve(code);
    });
  });
  return {
    child,
    ctrl,
    messages,
    stderr: () => errText,
    meshAddr: () => {
      const m = /sockets=\["(127\.0\.0\.1:\d+)"/.exec(errText);
      return m ? m[1]! : null;
    },
    mcpPort: () => {
      for (const m of messages) {
        if (m.serving === "mcp" && typeof m.port === "number" && m.port > 0) return m.port;
      }
      return null;
    },
    sendCtrl: (obj) => { ctrl.write(JSON.stringify(obj) + "\n"); },
    waitExit: (ms = 8_000) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        exitPromise.finally(() => { if (timer !== undefined) clearTimeout(timer); }),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`station did not exit in ${ms}ms; stderr:\n${errText}`)), ms);
          timer.unref();
        }),
      ]);
    },
  };
}

async function openAdminConn(ep: Endpoint, stationId: string, addr: string, credential: string) {
  const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, ADMIN_ALPN);
  const ctrl = await conn.openBi();
  await writeLine(ctrl, { credential });
  const ctrlReader = new LineReader(ctrl);
  const helloReply = await ctrlReader.line();
  return { conn, ctrl, ctrlReader, helloReply };
}

async function adminCall(
  conn: Connection,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<{ status: number; body: string }> {
  const stream = await conn.openBi();
  await writeLine(stream, { method, path, headers });
  if (body && body.length > 0) await stream.write(body);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.ok(head && typeof head.status === "number", `expected admin head, got ${JSON.stringify(head)}`);
  const respBody = await reader.rest();
  return { status: head.status, body: respBody.toString("utf8") };
}

async function peerRpcRaw(
  ep: Endpoint,
  stationId: string,
  addr: string,
  workspace: string,
  request: Record<string, unknown>,
  binaryTail?: Buffer,
): Promise<Record<string, unknown>> {
  const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, PEER_BYTES_ALPN);
  try {
    const stream = await conn.openBi();
    const env: Record<string, unknown> = { workspace, request };
    if (binaryTail) env.bytes = true;
    await stream.write(Buffer.from(JSON.stringify(env) + "\n"));
    if (binaryTail && binaryTail.length > 0) await stream.write(binaryTail);
    await stream.finish();
    const chunks: Buffer[] = [];
    for (;;) {
      const c = await stream.read();
      if (c === null) break;
      chunks.push(c);
    }
    const all = Buffer.concat(chunks);
    const nl = all.indexOf(10);
    const headerStr = (nl >= 0 ? all.subarray(0, nl) : all).toString("utf8").trim();
    return JSON.parse(headerStr);
  } finally {
    await conn.close(0, "done");
  }
}

after(async () => {
  // Collect live extra PIDs (workers, background jobs) AND any identity-verified detached
  // `stillfail-runner` + child processes recorded under this test's own `<data>/run/runners/*.json` files.
  const targets = new Map<number, boolean>();
  for (const p of liveExtraPids) {
    if (p > 1 && p !== process.pid && p !== process.ppid) targets.set(p, true);
  }
  liveExtraPids.clear();
  for (const d of dirs) {
    for (const t of collectOwnedRunnerTargets(d, dirs)) {
      targets.set(t.pid, (targets.get(t.pid) ?? false) || t.killGroup);
    }
  }
  const killedPids: Array<{ pid: number; killGroup: boolean }> = [];
  for (const [p, killGroup] of targets) {
    if (isAlive(p) || (killGroup && isGroupAlive(p))) {
      killedPids.push({ pid: p, killGroup });
      if (killGroup) {
        try { process.kill(-p, "SIGKILL"); } catch {}
      }
      try { process.kill(p, "SIGKILL"); } catch {}
    }
  }
  const childExits: Promise<void>[] = [];
  for (const c of Array.from(liveChildren)) {
    liveChildren.delete(c);
    if (c.exitCode === null && c.signalCode === null) {
      childExits.push(new Promise<void>((resolve) => c.once("exit", () => resolve())));
      try { if (c.pid) process.kill(-c.pid, "SIGKILL"); } catch {}
      try { c.kill("SIGKILL"); } catch {}
    }
  }
  // Wait for every killed process/group to finish exiting before `after()` returns so `setup-env.mjs`'s
  // `process.on("exit")` orphan detector never races with asynchronous kernel teardown.
  if (killedPids.length > 0) {
    await until(
      "cleanup pids exited",
      () => killedPids.every(({ pid, killGroup }) => !isAlive(pid) && (!killGroup || !isGroupAlive(pid))),
      3_000,
    ).catch(() => {});
  }
  if (childExits.length > 0) {
    await Promise.race([Promise.allSettled(childExits), new Promise<void>((r) => setTimeout(r, 3_000))]);
  }
  const toClose = endpoints.splice(0);
  if (toClose.length > 0) {
    await Promise.race([
      Promise.allSettled(toClose.map((ep) => ep.close())),
      new Promise<void>((r) => setTimeout(r, 2000)),
    ]);
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  }
});

function resolveRunnerBinary(): string | null {
  const fromEnv = process.env.STILLFAIL_RUNNER?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const local = join(root, "station/native/runner/target/release/stillfail-runner");
  if (existsSync(local)) return local;
  const home = process.env.HOME ?? "";
  if (home) {
    const cacheDir = join(home, ".cache/stillfail-native/runner");
    if (existsSync(cacheDir)) {
      for (const entry of readdirSync(cacheDir)) {
        const cand = join(cacheDir, entry, "stillfail-runner");
        if (existsSync(cand)) return cand;
      }
    }
  }
  return null;
}

test("W3-A2 G3: default stillfail-station-pion (no env flag) auto-spawns stillfail-pion --sessions closed loop, handover, and fail-stop exit 70", { skip: process.platform === "win32" }, async () => {
  const t0 = Date.now();
  const stationBin = resolveStationPionBinary();
  const pionReaderBin = resolvePionReaderBinary();
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();

  const ws = "ws-sessions-e2e";
  const data = freshDir("data");
  const driveRoot = join(data, "drive");
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(driveRoot, { recursive: true });

  const stationSeed = randomBytes(32);
  const peerSeed = randomBytes(32);
  const rogueSeed = randomBytes(32);
  const memberSeed = randomBytes(32);

  const tmpStationEp = await addon.bind({ secretKey: stationSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = tmpStationEp.id();
  await tmpStationEp.close();

  const peerEp = await addon.bind({ secretKey: peerSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const rogueEp = await addon.bind({ secretKey: rogueSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const memberEp = await addon.bind({ secretKey: memberSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(peerEp, rogueEp, memberEp);

  writeFileSync(join(data, "mesh/secret.key"), stationSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: ws,
      workspace_name: "Sessions Host E2E",
      name: "pion-sessions-e2e",
      relay_url: "",
      relay_urls: [],
      grant_keys: grantKeys,
      peers: [{ id: peerEp.id(), name: "peer-e2e" }],
      revocations: [],
    }),
    { mode: 0o600 },
  );
  const runnerBin = resolveRunnerBinary();
  assert.ok(runnerBin, "stillfail-runner binary is required (never silently skip real runner turn E2E)");
  const mockBinDir = freshDir("mock-bin");
  const mockClaudePath = join(mockBinDir, "claude");
  // Deterministic mock Claude CLI wrapped by real `stillfail-runner`:
  // reads the `encode_runtime_prompt` JSON line on stdin, extracts `thread="..."` from the
  // `node.pendingAndFormat` `<message>` envelope, posts reply via `/mcp` `chat_post`, emits
  // standard Claude stream-json `assistant` + `result`, and exits cleanly!
  writeFileSync(
    mockClaudePath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const http = require("node:http");
const dbg = ${JSON.stringify(join(data, "mock-claude.log"))};
const log = (s) => { try { fs.appendFileSync(dbg, s + "\\n"); } catch {} };
log("start argv=" + JSON.stringify(process.argv));
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = process.env.STILLFAIL_MCP_URL || "";
const mcpIdx = process.argv.indexOf("--mcp-config");
if (!mcpUrl && mcpIdx >= 0 && process.argv[mcpIdx + 1]) {
  try {
    const cfg = JSON.parse(process.argv[mcpIdx + 1]);
    mcpUrl = cfg?.mcpServers?.stillfail?.url || "";
  } catch (e) { log("mcp parse err=" + e.message); }
}
const mcpToken = process.env.STILLFAIL_MCP_TOKEN || "";
log("mcpUrl=" + mcpUrl + " hasTok=" + (mcpToken.length > 0));
function postMcp(name, args) {
  if (!mcpUrl || !mcpToken) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new URL(mcpUrl);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = http.request({
      hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + mcpToken, host: u.host, "content-length": Buffer.byteLength(body) },
    }, (res) => {
      let resp = "";
      res.on("data", (c) => resp += c);
      res.on("end", () => { log("mcp " + name + " status=" + res.statusCode + " body=" + resp); resolve(); });
    });
    req.on("error", (e) => { log("mcp err=" + e.message); resolve(); });
    req.end(body);
  });
}
let waitingSteerTo = "";
rl.on("line", async (line) => {
  log("stdin=" + line);
  try {
    const msg = JSON.parse(line);
    const text = String(msg?.message?.content?.[0]?.text || msg?.message?.content || "");
    if (waitingSteerTo) {
      log("received_steer=" + text);
      await postMcp("chat_post", { to: waitingSteerTo, text: "steered-ok: " + text });
      await postMcp("chat_state", { kind: "all_done", done: "handled steer" });
      waitingSteerTo = "";
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "steered" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "steered", session_id: "mock-rt-sid" }) + "\\n");
      return;
    }
    const m = /thread="([^"]+)"/.exec(text);
    const to = m ? m[1] : "";
    log("parsed to=" + to);
    if (text.includes("STEER_WAIT_TURN") && to) {
      waitingSteerTo = to;
      log("waiting_for_steer");
      return;
    }
    if (text.includes("NO_STATE_TURN") && to) {
      // Intentionally omit kind/chat_state so worker exercises node.cardAsks on turn end!
      await postMcp("chat_post", { to, text: "no-state-reply" });
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "no-state-done" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "no-state-done", session_id: "mock-rt-sid" }) + "\\n");
      return;
    }
    if (!to) {
      // Nudge follow-up (after NO_STATE_TURN): record state cleanly and finish turn!
      await postMcp("chat_state", { kind: "all_done", done: "nudged turn closed cleanly" });
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "nudged-done" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "nudged-done", session_id: "mock-rt-sid" }) + "\\n");
      return;
    }
    await postMcp("chat_post", { to, text: "hello from real runner turn" });
    await postMcp("chat_state", { kind: "all_done", done: "replied in mock claude turn" });
    process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "mock-rt-sid" }) + "\\n");
  } catch (e) { log("line err=" + e.message); }
});
`,
    { mode: 0o755 },
  );
  chmodSync(mockClaudePath, 0o755);

  const profileHome = join(data, "profiles", "p-e2e-claude");
  mkdirSync(profileHome, { recursive: true });
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      engine: "pion",
      driveRoots: [driveRoot],
      profiles: [
        { id: "p-e2e-claude", runtime: "claude", enabled: true, home: profileHome },
      ],
      sandboxes: [{ name: "local-docker", kind: "docker" }],
    }) + "\n",
  );

  // 1. Start station #1 with default env (no STILLFAIL_PION_SESSIONS_HOST; pure async startup, zero nested pump_one!).
  const runnerEnv: Record<string, string> = {
    PATH: `${mockBinDir}:${process.env.PATH ?? ""}`,
    ...(runnerBin ? { STILLFAIL_RUNNER: runnerBin } : {}),
  };
  const s1 = startStation(stationBin, data, pionReaderBin, runnerEnv);
  let step = "s1_startup";
  let s2: DaemonHandle | undefined;
  try {
    await until("s1 ready", () => s1.messages.some((m) => m.ready === true));
    const addr1 = await until("s1 mesh addr", () => s1.meshAddr());
    const mcpPort1 = await until("s1 mcp port", () => s1.mcpPort());
    assert.ok(s1.child.pid && s1.child.pid > 1);

    const workerPid1 = await until("s1 stillfail-pion --sessions child", () => findSessionsWorkerChildPid(s1.child.pid!));
    liveExtraPids.add(workerPid1);
    assert.equal(isAlive(workerPid1), true);
    // 2. Targeted single-owner routing: 2 sessions on separate threads; posting to thread 1 wakes ONLY session 1!
    step = "openAdminConn1";
    const memberJwt = signMemberJwt(ws, memberEp.id());
    const { conn: adminConn1, helloReply } = await openAdminConn(memberEp, stationId, addr1, memberJwt);
    assert.ok(helloReply && !helloReply.error && helloReply.ok !== false, `admin hello failed: ${JSON.stringify(helloReply)}`);

    step = "status1";
    const status1 = await adminCall(adminConn1, "GET", "/status");
    assert.equal(status1.status, 200, status1.body);
    const statusJson1 = JSON.parse(status1.body);
    assert.equal(statusJson1.edge?.sessionsHost?.enabled, true, status1.body);
    assert.equal(statusJson1.edge?.sessionsHost?.phase, "ready", status1.body);
    assert.equal(statusJson1.edge?.sessionsHost?.workerReady, true, status1.body);

    step = "createSessions";
    const create1 = await adminCall(adminConn1, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ title: "Sessions Host E2E Chat 1", runtime: "claude" })));
    const create2 = await adminCall(adminConn1, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ title: "Sessions Host E2E Chat 2", runtime: "claude" })));
    assert.ok(create1.status === 200 || create1.status === 201, create1.body);
    assert.ok(create2.status === 200 || create2.status === 201, create2.body);
    const s1Obj = JSON.parse(create1.body);
    const s2Obj = JSON.parse(create2.body);
    const sessionKey1: string = s1Obj.key;
    const sessionKey2: string = s2Obj.key;
    const threadId1: number = s1Obj.threadId ?? s1Obj.thread;

    const beforeMsgStatus = JSON.parse((await adminCall(adminConn1, "GET", "/status")).body);
    const k1Before = beforeMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey1] ?? 0;
    const k2Before = beforeMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey2] ?? 0;

    step = "postMessageToThread1Only";
    const msgResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "hello thread 1 only" })));
    assert.ok(msgResp.status === 200 || msgResp.status === 201, msgResp.body);

    const afterMsgStatus = JSON.parse((await adminCall(adminConn1, "GET", "/status")).body);
    const k1After = afterMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey1] ?? 0;
    const k2After = afterMsgStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey2] ?? 0;
    assert.equal(k1After, k1Before + 1, `expected session 1 kicked once (${k1Before} -> ${k1After})`);
    assert.equal(k2After, k2Before, `unrelated session 2 MUST NOT be woken (${k2Before} -> ${k2After})`);

    // Mandatory REAL agent turn closed loop (no conditional skip!):
    // `--sessions` -> `node.pendingAndFormat` -> `store.markDelivered` -> `node.open` -> real `stillfail-runner`
    // -> mock `claude` -> `/mcp` `chat_post` -> assistant reply persisted in `entries` + `turns` row recorded!
    step = "realRunnerTurnClosedLoop";
    await until("real runner turn posted assistant reply into entries", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      try {
        const row = dbTurn.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text LIKE '%hello from real runner turn%' LIMIT 1").get(threadId1) as { text: string } | undefined;
        return !!row;
      } finally {
        dbTurn.close();
      }
    }, 6_000);
    const turn1Row = await until("real runner turn ended with ended_at IS NOT NULL and outcome=completed", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      try {
        const trow = dbTurn.prepare("SELECT id, ended_at, outcome, declared FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1").get(sessionKey1) as { id: string; ended_at: number | null; outcome: string | null; declared: string | null } | undefined;
        return trow && trow.id && trow.ended_at !== null && trow.outcome === "completed" ? trow : null;
      } finally {
        dbTurn.close();
      }
    }, 4_000);
    assert.equal(turn1Row.declared, "all_done", `turn1 ${turn1Row.id} expected declared=all_done`);

    // Adversarial E2E 1 (Opus R4 P0 regression guard): mock agent calls `chat_post` WITHOUT `kind`/`chat_state`
    // and exits -> verifies `node.cardAsks` completes turn cleanly and records `turns.ended_at IS NOT NULL`!
    step = "noStateTurnCardAsks";
    const noStateResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "NO_STATE_TURN" })));
    assert.ok(noStateResp.status === 200 || noStateResp.status === 201, noStateResp.body);
    await until("no-state turn replied and ended_at recorded via node.cardAsks (+ nudge settled)", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      try {
        const msg = dbTurn.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text LIKE '%no-state-reply%' LIMIT 1").get(threadId1);
        const rows = dbTurn.prepare("SELECT id, kind, ended_at, outcome FROM turns WHERE session_key = ? AND id != ? ORDER BY started_at ASC").all(sessionKey1, turn1Row.id) as Array<{ id: string; kind: string; ended_at: number | null; outcome: string | null }>;
        return !!msg && rows.length >= 2 && rows.every((r) => r.ended_at !== null && r.outcome === "completed");
      } finally {
        dbTurn.close();
      }
    }, 6_000);

    // Adversarial E2E 2 (Opus R4 P0 regression guard): send a second message (`steer`) while a turn is in progress
    // -> verifies `node.timed` succeeds and steer delivers the EXACT payload text to the running mock agent!
    step = "inFlightSteerNodeTimed";
    const steerStartResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "STEER_WAIT_TURN" })));
    assert.ok(steerStartResp.status === 200 || steerStartResp.status === 201, steerStartResp.body);
    await until("mock agent entered waiting_for_steer", () => {
      const p = join(data, "mock-claude.log");
      return existsSync(p) && readFileSync(p, "utf8").includes("waiting_for_steer");
    }, 5_000);
    const steerMsgResp = await adminCall(adminConn1, "POST", `/threads/${threadId1}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "steer-followup-payload" })));
    assert.ok(steerMsgResp.status === 200 || steerMsgResp.status === 201, steerMsgResp.body);
    await until("in-flight steer delivered exact payload via node.timed and replied", () => {
      const dbTurn = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      try {
        const msg = dbTurn.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'agent' AND text LIKE '%steered-ok:%steer-followup-payload%' LIMIT 1").get(threadId1);
        return !!msg;
      } finally {
        dbTurn.close();
      }
    }, 6_000);

    const afterTurnStatus = JSON.parse((await adminCall(adminConn1, "GET", "/status")).body);
    assert.equal(afterTurnStatus.edge?.sessionsHost?.kickedCounts?.[sessionKey2] ?? 0, k2Before, "unrelated session 2 must still never be woken");
    // Regression guard: `node.open` must return `"profile"` so Turn 1 -> NO_STATE_TURN -> nudge -> STEER_WAIT_TURN
    // all reuse the SAME warm runner without spurious stale-profile disposes!
    assert.equal(
      s1.stderr().includes("ending the process from before the session was changed"),
      false,
      `warm runner must not be spuriously disposed between turns; stderr:\n${s1.stderr()}`,
    );
    const mockClaudeLog = readFileSync(join(data, "mock-claude.log"), "utf8");
    const mockStarts = (mockClaudeLog.match(/start argv=/g) ?? []).length;
    assert.equal(mockStarts, 1, `expected single warm mock-claude process across all turns, got ${mockStarts}; log:\n${mockClaudeLog}`);

    // 3. `/mcp` real wiring: `chat_list`, `chat_state` (refuses when no active turn!), `#jobs` start/log/list/stop,
    //    and cross-workspace `job_log`/`job_stop` authorization denial!
    step = "mcpTools";
    const db1 = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const tokRow = db1.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey1) as { token: string } | undefined;
    const tokRow2 = db1.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey2) as { token: string } | undefined;
    db1.close();
    assert.ok(tokRow?.token, "expected Bearer token for created session 1");
    assert.ok(tokRow2?.token, "expected Bearer token for created session 2");

    const mcpCallWithToken = async (port: number, token: string, name: string, args: Record<string, unknown>) =>
      httpCall(
        port,
        "POST",
        "/mcp",
        {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          host: `127.0.0.1:${port}`,
        },
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      );
    const mcpCall = (port: number, name: string, args: Record<string, unknown>) =>
      mcpCallWithToken(port, tokRow!.token, name, args);

    const mcpList = await mcpCall(mcpPort1, "chat_list", {});
    assert.equal(mcpList.status, 200, mcpList.body);
    assert.ok(mcpList.body.includes("Sessions Host E2E Chat 1"), mcpList.body);

    // `/mcp` `chat_state` on idle session (no active turn) MUST return error — never fabricate turn or fake Recorded state!
    const idleState = await mcpCallWithToken(mcpPort1, tokRow2!.token, "chat_state", { kind: "waiting", for: "idle test", seconds: 60 });
    assert.equal(idleState.status, 200, idleState.body);
    assert.ok(idleState.body.includes('"isError":true'), `expected chat_state without active turn to fail, got: ${idleState.body}`);

    // Bypass host pre-check with an explicit non-matching turn ID -> MUST hit worker `Ok(Bool(false))` and return distinct worker message!
    const falseState = await mcpCallWithToken(mcpPort1, tokRow2!.token, "chat_state", { turn: "nonexistent-turn-id", kind: "waiting", for: "worker false test", seconds: 60 });
    assert.equal(falseState.status, 200, falseState.body);
    assert.ok(falseState.body.includes('"isError":true') && falseState.body.includes("worker rejected chat_state: no active turn matched"), `expected worker Ok(Bool(false)) rejection, got: ${falseState.body}`);

    const survivorRunLog = join(data, "survivor-runs.log");
    // Runs until the test makes `survivor-stop` (at most 30 s), then writes a last line and exits 5.
    const survivorStop = join(data, "survivor-stop");
    const survivorCmd = `echo run >> ${JSON.stringify(survivorRunLog)} && echo hello-from-sessions-jobs && i=0; while [ ! -e ${JSON.stringify(survivorStop)} ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done; echo survivor-done; exit 5`;
    const jobStart1 = await mcpCall(mcpPort1, "job_start", { command: survivorCmd, name: "e2e-survivor" });
    assert.equal(jobStart1.status, 200, jobStart1.body);
    assert.ok(!jobStart1.body.includes('"isError":true'), `jobStart1 error: ${jobStart1.body}`);
    const jobStart2 = await mcpCall(mcpPort1, "job_start", { command: "sleep 30", name: "e2e-stop-me" });
    assert.equal(jobStart2.status, 200, jobStart2.body);
    assert.ok(!jobStart2.body.includes('"isError":true'), `jobStart2 error: ${jobStart2.body}`);

    const dbJobs = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const survivorRow = dbJobs.prepare("SELECT id, pgid FROM jobs WHERE name = ? ORDER BY started_at DESC LIMIT 1").get("e2e-survivor") as { id: string; pgid: number } | undefined;
    const stopRow = dbJobs.prepare("SELECT id, pgid FROM jobs WHERE name = ? ORDER BY started_at DESC LIMIT 1").get("e2e-stop-me") as { id: string; pgid: number } | undefined;
    dbJobs.close();
    assert.ok(survivorRow && survivorRow.pgid > 1, "expected live survivor job pgid");
    assert.ok(stopRow && stopRow.pgid > 1, "expected live stop-me job pgid");
    liveExtraPids.add(survivorRow!.pgid);
    liveExtraPids.add(stopRow!.pgid);

    // Cross-workspace authorization: move session 2 to `ws-other`, verify session 2 CANNOT `job_log` or `job_stop` session 1's job!
    step = "crossWorkspaceJobAuth";
    const dbWs = new DatabaseSync(join(data, "stillfail.db"));
    dbWs.prepare("UPDATE sessions SET ws = 'ws-other' WHERE key = ?").run(sessionKey2);
    dbWs.close();
    const xwsLog = await mcpCallWithToken(mcpPort1, tokRow2!.token, "job_log", { id: survivorRow!.id, lines: 10 });
    assert.equal(xwsLog.status, 200, xwsLog.body);
    assert.ok(xwsLog.body.includes('"isError":true') && xwsLog.body.includes("another workspace"), `expected cross-ws job_log refusal: ${xwsLog.body}`);
    const xwsStop = await mcpCallWithToken(mcpPort1, tokRow2!.token, "job_stop", { id: survivorRow!.id });
    assert.equal(xwsStop.status, 200, xwsStop.body);
    assert.ok(xwsStop.body.includes('"isError":true') && xwsStop.body.includes("another workspace"), `expected cross-ws job_stop refusal: ${xwsStop.body}`);
    assert.equal(isAlive(survivorRow!.pgid), true, "cross-ws job_stop must not have killed survivor job");

    // Wait for `#jobs` stdout to flush to the job log file and verify via `/mcp` `job_log`!
    step = "jobLogAndStop";
    await until("job_log contains stdout line", async () => {
      const logRes = await mcpCall(mcpPort1, "job_log", { id: survivorRow!.id, lines: 20 });
      return logRes.status === 200 && logRes.body.includes("hello-from-sessions-jobs");
    });

    const jobListRes = await mcpCall(mcpPort1, "job_list", {});
    assert.equal(jobListRes.status, 200, jobListRes.body);
    assert.ok(jobListRes.body.includes("trackedByWorker"), jobListRes.body);

    const stopRes = await mcpCall(mcpPort1, "job_stop", { id: stopRow!.id });
    assert.equal(stopRes.status, 200, stopRes.body);
    await until("stop-me job exited", () => !isAlive(stopRow!.pgid));
    liveExtraPids.delete(stopRow!.pgid);

    // 4. `#remote` security boundaries: unauthorized rogue peer rejected BEFORE RemoteHost;
    //    authorized peer malicious `landed` + non-Colab sandbox rejected; zero leftover landing files.
    step = "remoteSecurity";
    const rogueResp = await peerRpcRaw(rogueEp, stationId, addr1, ws, { method: "sync.put", session: sessionKey1, mirror: "m1" }, Buffer.from("rogue"));
    assert.ok(typeof rogueResp.error === "string" && rogueResp.error.length > 0, `expected rogue peer refusal, got: ${JSON.stringify(rogueResp)}`);

    const nonColabResp = await peerRpcRaw(
      peerEp,
      stationId,
      addr1,
      ws,
      { method: "sync.put", sandbox: "local-docker", landed: "/etc/passwd", session: sessionKey1, mirror: "m1" },
      Buffer.from("fake-zst"),
    );
    assert.ok(typeof nonColabResp.error === "string" && nonColabResp.error.includes("cannot be called from another station"), `expected non-Colab sandbox refusal, got: ${JSON.stringify(nonColabResp)}`);

    const landingRootDir = join(data, "run", "landing");
    assert.equal(existsSync(landingRootDir), true, "expected <data>/run/landing to exist");
    assert.equal(statSync(landingRootDir).mode & 0o777, 0o700, "expected <data>/run/landing mode 0700");
    const landingPidDir = join(landingRootDir, String(s1.child.pid));
    if (existsSync(landingPidDir)) {
      assert.equal(readdirSync(landingPidDir).length, 0, "landing dir must have zero leftover files");
    }

    await adminConn1.close(0, "handover");

    // 5. Real async hot handover: S1 writes real worker snapshot -> stops old worker -> exits 0 -> S2 takes over.
    step = "asyncHandover";
    const handoverPath = join(data, "run", "handover.json");
    s1.sendCtrl({ op: "handover" });
    await until("unified handover.json written", () => existsSync(handoverPath));
    const hoRaw = readFileSync(handoverPath, "utf8");
    const hoParsed = JSON.parse(hoRaw);
    assert.ok(Array.isArray(hoParsed.sessions), `handover.json missing sessions array: ${hoRaw}`);
    const snap1 = hoParsed.sessions.find((s: any) => s && s.key === sessionKey1);
    assert.ok(snap1 && typeof snap1 === "object", `handover.json missing real snapshot for ${sessionKey1}: ${hoRaw}`);

    // S1 exits cleanly on its own once `finish_async_handover` runs AFTER old worker `ProcExit`!
    const s1Exit = await s1.waitExit();
    assert.equal(s1Exit, 0, `s1 should exit 0 after async handover, got ${s1Exit}; stderr:\n${s1.stderr()}`);
    assert.equal(isAlive(workerPid1), false, "old --sessions worker MUST already be exited before S1 exits");
    liveExtraPids.delete(workerPid1);
    assert.equal(isAlive(survivorRow!.pgid), true, "live background job PID must survive S1 handover exit");

    // Start S2 on the same data dir; verify S2 adopts snapshots, unlinks handover.json, and sees survivor job!
    step = "s2Takeover";
    const s2Handle = startStation(stationBin, data, pionReaderBin);
    s2 = s2Handle;
    await until("s2 ready", () => s2Handle.messages.some((m) => m.ready === true));
    const addr2 = await until("s2 mesh addr", () => s2Handle.meshAddr());
    const mcpPort2 = await until("s2 mcp port", () => s2Handle.mcpPort());
    assert.ok(s2Handle.child.pid && s2Handle.child.pid > 1);
    const workerPid2 = await until("s2 stillfail-pion --sessions child", () => findSessionsWorkerChildPid(s2Handle.child.pid!));
    liveExtraPids.add(workerPid2);
    assert.notEqual(workerPid2, workerPid1);
    await until("handover.json unlinked after s2 takeover", () => !existsSync(handoverPath));
    assert.equal(isAlive(survivorRow!.pgid), true, "live background job PID must remain alive after S2 takeover");

    const s2JobList = await mcpCall(mcpPort2, "job_list", {});
    assert.equal(s2JobList.status, 200, s2JobList.body);
    const s2JobsParsed = JSON.parse(JSON.parse(s2JobList.body).result.content[0].text) as Array<{ name: string; state: string; trackedByWorker: boolean }>;
    const survivorView = s2JobsParsed.find((j) => j.name === "e2e-survivor");
    assert.ok(survivorView && survivorView.state === "running" && survivorView.trackedByWorker === true, `S2 job_list missing survivor: ${s2JobList.body}`);
    // Regression guard (#9427 + W3-A2): S2 MUST adopt the surviving job PGID via `node.recordedGroups`
    // + `node.follow` with restarts === 0, NEVER re-spawning the user command a second time!
    const dbAfterTakeover = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const adoptedSurvivor = dbAfterTakeover.prepare("SELECT pgid, restarts FROM jobs WHERE id = ?").get(survivorRow!.id) as { pgid: number; restarts: number } | undefined;
    dbAfterTakeover.close();
    assert.equal(adoptedSurvivor?.pgid, survivorRow!.pgid, "S2 must follow surviving job pgid without double-spawning");
    assert.equal(adoptedSurvivor?.restarts, 0, "S2 must adopt live survivor job with restarts=0");
    const runLines = readFileSync(survivorRunLog, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(runLines.length, 1, `survivor job command MUST have run exactly once across handover, got ${runLines.length}`);

    // The survivor's end after the takeover: S2 follows it (`node.follow`), reads the code its shell wrote to the
    // exit file and ends it in `#jobs`; the output it wrote after S1 left is in its log (no pipe to S1 broke).
    step = "followedSurvivorEnds";
    writeFileSync(survivorStop, "");
    const survivorEnded = await until("S2 ends the followed survivor job", () => {
      const dbEnd = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      try {
        const row = dbEnd.prepare("SELECT state, exit_code FROM jobs WHERE id = ?").get(survivorRow!.id) as { state: string; exit_code: number | null } | undefined;
        return row && row.state !== "running" ? row : null;
      } finally {
        dbEnd.close();
      }
    }, 10_000);
    assert.equal(survivorEnded.state, "exited", JSON.stringify(survivorEnded));
    assert.equal(survivorEnded.exit_code, 5, JSON.stringify(survivorEnded));
    const survivorLog = await mcpCall(mcpPort2, "job_log", { id: survivorRow!.id, lines: 20 });
    assert.ok(survivorLog.status === 200 && survivorLog.body.includes("survivor-done"), survivorLog.body);
    liveExtraPids.delete(survivorRow!.pgid);

    const { conn: adminConn2 } = await openAdminConn(memberEp, stationId, addr2, memberJwt);
    const status2 = await adminCall(adminConn2, "GET", "/status");
    assert.equal(status2.status, 200, status2.body);
    assert.equal(JSON.parse(status2.body).edge?.sessionsHost?.workerReady, true, status2.body);
    await adminConn2.close(0, "fail-stop-test");

    // 6. Invariant 4 fail-stop: SIGKILL workerPid2 -> S2 exits cleanly with exit code 70!
    step = "failStop70";
    process.kill(workerPid2, "SIGKILL");
    const s2Exit = await s2.waitExit();
    assert.equal(s2Exit, 70, `expected fail-stop exit code 70 on worker SIGKILL, got ${s2Exit}; stderr:\n${s2.stderr()}`);
    await until("workerPid2 reaped", () => !isAlive(workerPid2));
    liveExtraPids.delete(workerPid2);

    const elapsedMs = Date.now() - t0;
    console.log(`[W3-A1 G3 E2E] passed in ${elapsedMs} ms (worker1=${workerPid1}, worker2=${workerPid2}, survivorJob=${survivorRow!.pgid})`);
  } catch (err) {
    const mockLogPath = join(data, "mock-claude.log");
    const mockLog = existsSync(mockLogPath) ? readFileSync(mockLogPath, "utf8") : "(no mock-claude.log)";
    let turnsDump = "(no db)";
    try {
      const dbDbg = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      turnsDump = JSON.stringify(dbDbg.prepare("SELECT id, session_key, kind, started_at, ended_at, outcome, declared FROM turns").all());
      dbDbg.close();
    } catch {}
    console.error(`[W3-A2 G3 E2E] failed at step=${step}; turns=${turnsDump}\nmockLog:\n${mockLog}\ns1.stderr:\n${s1.stderr()}\ns2.messages=${JSON.stringify(s2?.messages ?? [])}\ns2.stderr:\n${s2?.stderr() ?? "(no s2)"}`);
    throw err;
  }
});

test("W3-A2 fail-fast: STILLFAIL_PION_SESSIONS_HOST=0 exits non-zero immediately with zero --sessions worker", { skip: process.platform === "win32" }, async () => {
  const t0 = Date.now();
  const stationBin = resolveStationPionBinary();
  const pionReaderBin = resolvePionReaderBinary();
  const data = freshDir("optout");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion" }) + "\n");

  const s = startStation(stationBin, data, pionReaderBin, { STILLFAIL_PION_SESSIONS_HOST: "0" });
  const exitCode = await s.waitExit(5_000);
  assert.equal(exitCode, 1, `expected fail-fast exit code 1 for STILLFAIL_PION_SESSIONS_HOST=0, got ${exitCode}; stderr:\n${s.stderr()}`);
  assert.ok(s.stderr().includes("no longer supported"), `expected clear fail-fast message, got stderr:\n${s.stderr()}`);
  if (s.child.pid) {
    assert.equal(findSessionsWorkerChildPid(s.child.pid), null, "fail-fast opt-out must not spawn --sessions worker");
  }
  console.log(`[W3-A2 fail-fast] passed in ${Date.now() - t0} ms`);
});

test("W3-A1 R8 SQLite: node.notice selects active thread with latest delivery over newer-joined and left threads", { timeout: 15_000 }, async () => {
  const stationBin = resolveStationPionBinary();
  const r = spawnSync(stationBin, ["--smoke-sessions-host-sqlite"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 0, `smoke-sessions-host-sqlite failed: stdout=${r.stdout} stderr=${r.stderr}`);
  const parsed = JSON.parse(r.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sessions_host_notice_sqlite, true);
});

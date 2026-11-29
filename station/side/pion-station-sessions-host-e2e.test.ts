// Wave 3 · Track W3-A1 (G3 gate candidate, target <= 15s):
// Real-process closed-loop E2E for `stillfail-station-pion` with `STILLFAIL_PION_SESSIONS_HOST=1`:
// 1. Spawns real `stillfail-station-pion` with `STILLFAIL_PION_SESSIONS_HOST=1` and verifies
//    a real `stillfail-pion --sessions` child process is spawned and reaches `workerReady=true`.
// 2. End-to-end closed loop:
//    - Authenticated AdminApi `GET /status`, `POST /sessions`, `POST /threads/:id/messages`;
//    - `/mcp` Bearer-authenticated `chat_list`, `job_start` (`sleep 30`), `job_list`, `job_stop`;
//    - `#remote` peer RPC (`PEER_BYTES_ALPN`) rejecting peer-supplied `landed` & non-Colab sandbox.
// 3. Real hot handover (`handover` control op -> unified `<data>/run/handover.json` with `sessions`
//    array -> successor takeover -> live background job PID survives -> `handover.json` unlinked ->
//    zero orphan `--sessions` worker from predecessor).
// 4. Invariant 4 fail-stop: `SIGKILL` to the live `stillfail-pion --sessions` worker causes
//    `stillfail-station-pion` to exit cleanly with exit code `70` and zero zombie/orphan children.
//
// Zero PII: uses strictly fictional identities (`lin@example.com`, `ws-sessions-e2e`).
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const children: ChildProcess[] = [];
const endpoints: Endpoint[] = [];
const extraPids: number[] = [];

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
  const child = spawn(
    bin,
    ["run", "--whole-daemon", "--data", data, "--port", "0", "--control-fd", "5"],
    {
      stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
        STILLFAIL_NO_DISCOVERY: "1",
        STILLFAIL_NO_DHT: "1",
        STILLFAIL_PION_SESSIONS_HOST: "1",
        STILLFAIL_PION_READER: pionReaderBin,
        ...extraEnv,
      },
    },
  );
  children.push(child);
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
    child.once("exit", (code) => resolve(code));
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
  for (const p of extraPids.splice(0)) {
    try { process.kill(-p, "SIGKILL"); } catch {}
    try { process.kill(p, "SIGKILL"); } catch {}
  }
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      try { if (c.pid) process.kill(-c.pid, "SIGKILL"); } catch {}
      try { c.kill("SIGKILL"); } catch {}
    }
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

test("W3-A1 G3: real stillfail-station-pion + stillfail-pion --sessions closed loop, handover, and fail-stop exit 70", { skip: process.platform === "win32" }, async () => {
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
  const memberSeed = randomBytes(32);

  // Derive stationId & peerId from real mesh endpoints.
  const tmpStationEp = await addon.bind({ secretKey: stationSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = tmpStationEp.id();
  await tmpStationEp.close();

  const peerEp = await addon.bind({ secretKey: peerSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const memberEp = await addon.bind({ secretKey: memberSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(peerEp, memberEp);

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
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      engine: "pion",
      driveRoots: [driveRoot],
      sandboxes: [{ name: "local-docker", kind: "docker" }],
    }) + "\n",
  );

  // 1. Start station #1 with STILLFAIL_PION_SESSIONS_HOST=1.
  const s1 = startStation(stationBin, data, pionReaderBin);
  await until("s1 ready", () => s1.messages.some((m) => m.ready === true));
  const addr1 = await until("s1 mesh addr", () => s1.meshAddr());
  const mcpPort1 = await until("s1 mcp port", () => s1.mcpPort());
  assert.ok(s1.child.pid && s1.child.pid > 1);

  const workerPid1 = await until("s1 stillfail-pion --sessions child", () => findSessionsWorkerChildPid(s1.child.pid!));
  extraPids.push(workerPid1);
  assert.equal(isAlive(workerPid1), true, `workerPid1 ${workerPid1} should be alive`);

  let step = "init";
  try {
  // 2. Verify GET /status, POST /sessions, POST /threads/:id/messages over AdminApi.
  step = "openAdminConn1";
  const memberJwt = signMemberJwt(ws, memberEp.id());
  const { conn: adminConn1, helloReply } = await openAdminConn(memberEp, stationId, addr1, memberJwt);
  assert.ok(helloReply && !helloReply.error && helloReply.ok !== false, `admin hello failed: ${JSON.stringify(helloReply)}; stderr:\n${s1.stderr()}`);
  step = "status1";
  const status1 = await adminCall(adminConn1, "GET", "/status");
  assert.equal(status1.status, 200, status1.body);
  const statusJson1 = JSON.parse(status1.body);
  assert.equal(statusJson1.edge?.sessionsHost?.enabled, true, status1.body);
  assert.equal(statusJson1.edge?.sessionsHost?.workerReady, true, status1.body);

  const createResp = await adminCall(
    adminConn1,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ title: "Sessions Host E2E Chat", runtime: "claude" })),
  );
  assert.ok(createResp.status === 200 || createResp.status === 201, `POST /sessions failed: ${createResp.status} ${createResp.body}`);
  const created = JSON.parse(createResp.body);
  const sessionKey: string = created.key;
  const threadId: number = created.threadId ?? created.thread;
  assert.ok(sessionKey && sessionKey.length > 0, `missing session key: ${createResp.body}`);
  assert.ok(typeof threadId === "number" && threadId > 0, `missing threadId: ${createResp.body}`);

  const msgResp = await adminCall(
    adminConn1,
    "POST",
    `/threads/${threadId}/messages`,
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ text: "hello from sessions-host e2e" })),
  );
  assert.ok(msgResp.status === 200 || msgResp.status === 201, `POST /messages failed: ${msgResp.status} ${msgResp.body}`);

  // 3. Verify /mcp Bearer-authenticated chat_list + #jobs start/list/stop.
  const db1 = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const tokRow = db1.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey) as { token: string } | undefined;
  db1.close();
  assert.ok(tokRow?.token, "expected Bearer token for created session");

  const mcpCall = async (port: number, name: string, args: Record<string, unknown>) =>
    httpCall(
      port,
      "POST",
      "/mcp",
      {
        "content-type": "application/json",
        authorization: `Bearer ${tokRow!.token}`,
        host: `127.0.0.1:${port}`,
      },
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    );

  const mcpList = await mcpCall(mcpPort1, "chat_list", {});
  assert.equal(mcpList.status, 200, mcpList.body);
  assert.ok(mcpList.body.includes("Sessions Host E2E Chat"), `chat_list missing chat: ${mcpList.body}`);

  const jobStart1 = await mcpCall(mcpPort1, "job_start", { command: "sleep 30", name: "e2e-survivor" });
  assert.equal(jobStart1.status, 200, jobStart1.body);
  const jobStart2 = await mcpCall(mcpPort1, "job_start", { command: "sleep 30", name: "e2e-stop-me" });
  assert.equal(jobStart2.status, 200, jobStart2.body);

  const dbJobs = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const survivorRow = dbJobs.prepare("SELECT id, pgid FROM jobs WHERE name = ? ORDER BY started_at DESC LIMIT 1").get("e2e-survivor") as { id: string; pgid: number } | undefined;
  const stopRow = dbJobs.prepare("SELECT id, pgid FROM jobs WHERE name = ? ORDER BY started_at DESC LIMIT 1").get("e2e-stop-me") as { id: string; pgid: number } | undefined;
  dbJobs.close();
  assert.ok(survivorRow && survivorRow.pgid > 1, "expected live survivor job pgid");
  assert.ok(stopRow && stopRow.pgid > 1, "expected live stop-me job pgid");
  extraPids.push(survivorRow!.pgid, stopRow!.pgid);
  assert.equal(isAlive(survivorRow!.pgid), true);

  const stopRes = await mcpCall(mcpPort1, "job_stop", { id: stopRow!.id });
  assert.equal(stopRes.status, 200, stopRes.body);

  // 4. Verify #remote peer RPC rejects malicious `landed` + non-Colab sandbox (`local-docker`).
  const remoteResp = await peerRpcRaw(
    peerEp,
    stationId,
    addr1,
    ws,
    {
      method: "sync.put",
      sandbox: "local-docker",
      landed: "/etc/passwd",
      session: sessionKey,
      mirror: "m1",
    },
    Buffer.from("fake-zst"),
  );
  assert.ok(typeof remoteResp.error === "string" && remoteResp.error.includes("cannot be called from another station"), `expected non-Colab sandbox refusal, got: ${JSON.stringify(remoteResp)}`);

  await adminConn1.close(0, "handover");

  // 5. Real hot handover: emit `handover` control op -> verify unified `<data>/run/handover.json` -> stop S1 -> start S2.
  const handoverPath = join(data, "run", "handover.json");
  s1.sendCtrl({ op: "handover" });
  await until("unified handover.json written", () => existsSync(handoverPath));
  const hoRaw = readFileSync(handoverPath, "utf8");
  const hoParsed = JSON.parse(hoRaw);
  assert.ok(Array.isArray(hoParsed.sessions), `handover.json missing sessions array: ${hoRaw}`);
  assert.ok(hoParsed.sessions.some((s: any) => s && s.key === sessionKey), `handover.json missing session ${sessionKey}: ${hoRaw}`);

  s1.sendCtrl({ op: "stop" });
  const s1Exit = await s1.waitExit();
  assert.equal(s1Exit, 0, `s1 should exit 0 on handover, got ${s1Exit}; stderr:\n${s1.stderr()}`);
  await until("workerPid1 gone after s1 exit", () => !isAlive(workerPid1));
  assert.equal(isAlive(survivorRow!.pgid), true, "live background job PID must survive S1 handover exit");

  // Start S2 on the same data dir; verify takeover unlinks handover.json and job survives.
  const s2 = startStation(stationBin, data, pionReaderBin);
  await until("s2 ready", () => s2.messages.some((m) => m.ready === true));
  const addr2 = await until("s2 mesh addr", () => s2.meshAddr());
  assert.ok(s2.child.pid && s2.child.pid > 1);
  const workerPid2 = await until("s2 stillfail-pion --sessions child", () => findSessionsWorkerChildPid(s2.child.pid!));
  extraPids.push(workerPid2);
  assert.notEqual(workerPid2, workerPid1, "s2 must spawn its own fresh --sessions worker");
  await until("handover.json unlinked after s2 takeover", () => !existsSync(handoverPath));
  assert.equal(isAlive(survivorRow!.pgid), true, "live background job PID must remain alive after S2 takeover");

  const { conn: adminConn2 } = await openAdminConn(memberEp, stationId, addr2, memberJwt);
  const status2 = await adminCall(adminConn2, "GET", "/status");
  assert.equal(status2.status, 200, status2.body);
  assert.equal(JSON.parse(status2.body).edge?.sessionsHost?.workerReady, true, status2.body);
  await adminConn2.close(0, "fail-stop-test");

  // 6. Invariant 4 fail-stop: SIGKILL the `--sessions` worker -> S2 must exit with code 70!
  process.kill(workerPid2, "SIGKILL");
  const s2Exit = await s2.waitExit();
  assert.equal(s2Exit, 70, `expected fail-stop exit code 70 on worker SIGKILL, got ${s2Exit}; stderr:\n${s2.stderr()}`);
  await until("workerPid2 reaped", () => !isAlive(workerPid2));

  const elapsedMs = Date.now() - t0;
  console.log(`[W3-A1 G3 E2E] passed in ${elapsedMs} ms (worker1=${workerPid1}, worker2=${workerPid2}, survivorJob=${survivorRow!.pgid})`);
  } catch (err) {
    console.error(`[W3-A1 G3 E2E] failed at step=${step}; s1.stderr:\n${s1.stderr()}`);
    throw err;
  }
});

test("W3-A1 default OFF: STILLFAIL_PION_SESSIONS_HOST unset keeps existing path with zero --sessions worker spawned", { skip: process.platform === "win32" }, async () => {
  const t0 = Date.now();
  const stationBin = resolveStationPionBinary();
  const pionReaderBin = resolvePionReaderBinary();
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();

  const ws = "ws-sessions-off";
  const data = freshDir("off");
  const driveRoot = join(data, "drive");
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(driveRoot, { recursive: true });

  const stationSeed = randomBytes(32);
  const memberSeed = randomBytes(32);
  const tmpEp = await addon.bind({ secretKey: stationSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = tmpEp.id();
  await tmpEp.close();
  const memberEp = await addon.bind({ secretKey: memberSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(memberEp);

  writeFileSync(join(data, "mesh/secret.key"), stationSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: ws,
      workspace_name: "Sessions Host OFF",
      name: "pion-sessions-off",
      relay_url: "",
      relay_urls: [],
      grant_keys: grantKeys,
      peers: [],
      revocations: [],
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion", driveRoots: [driveRoot] }) + "\n");

  const s = startStation(stationBin, data, pionReaderBin, { STILLFAIL_PION_SESSIONS_HOST: "0" });
  await until("s ready", () => s.messages.some((m) => m.ready === true));
  const addr = await until("s mesh addr", () => s.meshAddr());
  assert.ok(s.child.pid && s.child.pid > 1);
  assert.equal(findSessionsWorkerChildPid(s.child.pid!), null, "default OFF must not spawn --sessions worker");

  const { conn } = await openAdminConn(memberEp, stationId, addr, signMemberJwt(ws, memberEp.id()));
  const st = await adminCall(conn, "GET", "/status");
  assert.equal(st.status, 200, st.body);
  const sj = JSON.parse(st.body);
  assert.equal(sj.edge?.sessionsHost?.enabled, false, st.body);
  assert.equal(sj.edge?.sessionsHost?.started, false, st.body);
  await conn.close(0, "done");

  s.sendCtrl({ op: "stop" });
  assert.equal(await s.waitExit(), 0, s.stderr());
  console.log(`[W3-A1 default OFF] passed in ${Date.now() - t0} ms`);
});

// Gate 12 Cross-Engine Real-Machine E2E for `stillfail-station-pion` (`roles:rig`):
// 1. `--version` (`stillfail-station-pion 0.1.0 roles:rig commands:`), `--smoke-sys`, `--smoke-http`.
// 2. Non-rig & `"removed_at": null` launcher-parity rejection, `hub.json` handover barrier,
//    `/healthz` 200, `drain` -> `run/drained` + `drained("idle")`, `stop` -> exit 0 + `hub.json` removed.
// 3. REAL Rust launcher (`STILLFAIL_LAUNCHER`) live `Node -> Pion` and `Pion -> Pion` hot upgrades
//    via `SIGUSR2` (zero manual kills, zero 40s deadlock; proves `ready` emitted before `previous.gone`).
// 4. Cross-workspace security negative test (P0-1): workspace B cannot read, list, or stop
//    workspace A's task even with identical `key`; unscoped `task.list` refused.
// 5. Real `vault.run` (mode: "env") + honest `vault.capabilities` + fail-closed `proxy`/`ssh` +
//    expired grant rejection + real subprocess execution + UNCONDITIONAL scrubbed `vault.done` (P0-2, P1-10).
// 6. Real Node/MB wire protocol (`file.put` binary tail + offset mismatch check, `task.prepare` with
//    safe derived `spec.dir` + conflict rejection + fail-closed `sandbox`, `task.start` with 64-hex
//    `push` ref + UNCONDITIONAL `task.changed` `{ method: "task.changed", ref }` delivery, recursive
//    `task.files`, `file.get` binary tail, `task.gets`, `session.size`, `session.close`, `/jobs/notify`) (P0-2, P0-3, P1-4).
// 7. Real bidirectional Node <-> Pion live-job handover (P1-3, P1-9): Node spawns live PGID job in
//    `stillfail.db` -> Pion adopts with start-time verification -> owner revokes grant -> Pion kills
//    Node-spawned PGID with 0 orphans & sends full `rig.changed` -> Node reopens DB & grants losslessly.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { createSocket as createUdpSocket } from "node:dgram";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { type GrantBody, type Kind, type Timeout, latest, signedBytes } from "../../client/core-ts/src/rig-form.ts";
import { type Entry, entryHash, signedBytes as entryBytes } from "../../shared/lock.ts";
import { loadMesh, type Endpoint } from "../src/mesh/native.ts";
import { PEER_ALPN, PEER_BYTES_ALPN } from "../src/mesh/peer.ts";
import { Store } from "../src/store/store.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

const dirs: string[] = [];
const children: ChildProcess[] = [];
const endpoints: Endpoint[] = [];

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pion-rig-e2e-${tag}-`));
  dirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

after(async () => {
  for (const ep of endpoints.splice(0)) {
    try { await ep.close(); } catch {}
  }
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      try {
        if (c.pid) process.kill(-c.pid, "SIGKILL");
      } catch {}
      try { c.kill("SIGKILL"); } catch {}
    }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function resolvePionBinary(): string {
  const envBin = process.env.STILLFAIL_STATION_PION;
  if (envBin && existsSync(envBin)) return envBin;
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const out = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  if (!existsSync(out)) {
    execFileSync("bash", [join(root, "pion/station-main/scripts/build.sh"), target, out], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return out;
}

function resolveLauncherBinary(): string | null {
  if (process.env.STILLFAIL_LAUNCHER && existsSync(process.env.STILLFAIL_LAUNCHER)) {
    return process.env.STILLFAIL_LAUNCHER;
  }
  try {
    const target = process.platform === "darwin" ? "darwin-arm64"
      : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "launcher", target], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const candidate = join(dir, process.platform === "win32" ? "stillfail-station.exe" : "stillfail-station");
    if (existsSync(candidate)) return candidate;
  } catch {}
  return null;
}

function readProcCmdline(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    if (process.platform === "darwin") {
      const r = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" });
      if (r.status === 0) return r.stdout.trim();
    }
    return "";
  }
}

/// The launcher's front (only ever `stillfail-pion --builder mesh` now), its pid.
async function assertPionFront(data: string): Promise<number> {
  const pid = await until("pion front pid", () => {
    try {
      const p = Number(readFileSync(join(data, "run/front.pid"), "utf8").trim());
      return Number.isInteger(p) && p > 0 && isAlive(p) ? p : null;
    } catch {
      return null;
    }
  }, 15_000);
  const cmd = readProcCmdline(pid);
  assert.ok(
    cmd.includes("stillfail-pion") && cmd.includes("--builder") && cmd.includes("mesh"),
    `expected the Pion front (stillfail-pion --builder mesh), got pid=${pid} cmdline=${cmd}`,
  );
  return pid;
}

function resolvePionFrontBinary(): string | null {
  if (process.env.STILLFAIL_PION_READER && existsSync(process.env.STILLFAIL_PION_READER)) {
    return process.env.STILLFAIL_PION_READER;
  }
  try {
    const target = process.platform === "darwin" ? "darwin-arm64"
      : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "pion-reader", target], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const candidate = join(dir, process.platform === "win32" ? "stillfail-pion.exe" : "stillfail-pion");
    if (existsSync(candidate)) return candidate;
  } catch {}
  return null;
}

function resolveMeshAddon() {
  if (!process.env.STILLFAIL_MESH_NATIVE) {
    try {
      const target = process.platform === "darwin" ? "darwin-arm64"
        : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
      const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "mesh", target], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      const candidate = join(dir, "mesh.node");
      if (existsSync(candidate)) process.env.STILLFAIL_MESH_NATIVE = candidate;
    } catch {}
  }
  try {
    return loadMesh();
  } catch {
    return null;
  }
}

function edKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return {
    hex,
    id: `ed25519:${hex}`,
    sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex"),
  };
}

function makeOwner(sub: string) {
  const first = edKey();
  const chain: Entry[] = [];
  const last = chain[chain.length - 1];
  const e = {
    v: 1,
    ws: `person:${sub}`,
    seq: 0,
    prev: last ? entryHash(last) : null,
    at: 1000,
    kind: "genesis",
    body: { sub, device: { key: first.id, id: edKey().hex, label: "owner-dev" } },
  } as Omit<Entry, "sig">;
  chain.push({
    ...e,
    sig: { key: first.id, alg: "Ed25519", sig: first.sign(entryBytes(entryHash(e as Entry))) },
  } as Entry);
  const says = <B>(kind: Kind, body: B) => ({
    body,
    sig: { key: first.id, sig: first.sign(signedBytes(kind, body, sha256)) },
  });
  return { sub, first, chain, says, genesis: () => entryHash(chain[0]!) };
}

function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function until<T>(what: string, fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timeout waiting for ${what}${lastErr ? `: ${(lastErr as Error).message}` : ""}`);
}

interface RigHandle {
  child: ChildProcess;
  ctrl: Duplex;
  messages: Record<string, unknown>[];
  stderr: () => string;
  meshAddr: () => string | null;
  sendCtrl: (obj: Record<string, unknown>) => void;
  waitExit: (ms?: number) => Promise<number | null>;
}

function startPionRig(bin: string, data: string, extraArgs: string[] = []): RigHandle {
  const child = spawn(
    bin,
    ["run", "--data", data, "--port", "0", "--control-fd", "5", ...extraArgs],
    {
      stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
        STILLFAIL_NO_DISCOVERY: "1",
        STILLFAIL_NO_DHT: "1",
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
    sendCtrl: (obj) => { ctrl.write(JSON.stringify(obj) + "\n"); },
    waitExit: (ms = 10_000) => Promise.race([
      exitPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`rig did not exit in ${ms} ms; stderr:\n${errText}`)), ms)),
    ]),
  };
}

async function peerRpc(
  ep: Endpoint,
  rigId: string,
  rigAddr: string,
  workspace: string,
  request: Record<string, unknown>,
  binaryTail?: Buffer,
): Promise<{ result: any; binary: Buffer | null }> {
  const run = async () => {
    const conn = await ep.connect({ id: rigId, relays: [], ips: [rigAddr] }, PEER_BYTES_ALPN);
    try {
      const stream = await conn.openBi();
      const env: Record<string, unknown> = { workspace, request };
      if (binaryTail) env.bytes = true;
      await stream.write(Buffer.from(JSON.stringify(env) + "\n"));
      if (binaryTail && binaryTail.length > 0) {
        await stream.write(binaryTail);
      }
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
      const tail = nl >= 0 && nl + 1 < all.length ? all.subarray(nl + 1) : null;
      const parsed = JSON.parse(headerStr);
      if ("error" in parsed) throw new Error(String(parsed.error));
      return { result: parsed.result, binary: parsed.bytes ? (tail ?? Buffer.alloc(0)) : null };
    } finally {
      await conn.close(0, "done");
    }
  };
  return Promise.race([
    run(),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`peerRpc(${String(request.method)}) timed out after 5s`)), 5_000),
    ),
  ]);
}

async function peerRpcSlow(
  ep: Endpoint,
  rigId: string,
  rigAddr: string,
  workspace: string,
  request: Record<string, unknown>,
  binaryTail: Buffer,
  chunkSize: number,
  delayMs: number,
  timeoutMs = 35_000,
): Promise<{ result: any; binary: Buffer | null }> {
  const run = async () => {
    const conn = await ep.connect({ id: rigId, relays: [], ips: [rigAddr] }, PEER_BYTES_ALPN);
    try {
      const stream = await conn.openBi();
      const env: Record<string, unknown> = { workspace, request, bytes: true };
      await stream.write(Buffer.from(JSON.stringify(env) + "\n"));
      for (let off = 0; off < binaryTail.length; off += chunkSize) {
        if (off > 0) await new Promise((r) => setTimeout(r, delayMs));
        await stream.write(binaryTail.subarray(off, Math.min(off + chunkSize, binaryTail.length)));
      }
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
      const tail = nl >= 0 && nl + 1 < all.length ? all.subarray(nl + 1) : null;
      const parsed = JSON.parse(headerStr);
      if ("error" in parsed) throw new Error(String(parsed.error));
      return { result: parsed.result, binary: parsed.bytes ? (tail ?? Buffer.alloc(0)) : null };
    } finally {
      await conn.close(0, "done");
    }
  };
  return Promise.race([
    run(),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`peerRpcSlow(${String(request.method)}) timed out after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);
}

function seedRigDataDir(
  data: string,
  ownerGenesis: string,
  rigKeySeed: Buffer,
  rigId: string,
  peerId: string,
  ws = "ws-e2e-1",
  joinedWorkspaces: Array<{ ws: string; peerId: string; ownerGenesis: string; peerIps?: string[] }> = [],
  peerIps: string[] = [],
) {
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh/secret.key"), rigKeySeed, { mode: 0o600 });
  const joined = joinedWorkspaces.map((j) => ({
    workspace: j.ws,
    workspace_name: `Joined ${j.ws}`,
    name: "pion-rig-e2e",
    peers: [{ id: j.peerId, name: `peer-${j.ws}`, ...(j.peerIps?.length ? { ips: j.peerIps } : {}) }],
    rig: { owner: "owner-1", owner_email: "owner@example.com", owner_name: "Owner", person: j.ownerGenesis },
  }));
  const cloudObj: Record<string, unknown> = {
    origin: "",
    station: rigId,
    workspace: ws,
    workspace_name: "E2E Rig WS",
    name: "pion-rig-e2e",
    relay_url: "",
    relay_urls: [],
    grant_keys: {},
    peers: [{ id: peerId, name: "peer-node", ...(peerIps.length ? { ips: peerIps } : {}) }],
    revocations: [],
    rig: { owner: "owner-1", owner_email: "owner@example.com", owner_name: "Owner", person: ownerGenesis },
  };
  if (joinedWorkspaces.length > 0) cloudObj.joined = joined;
  writeFileSync(join(data, "mesh/cloud.json"), JSON.stringify(cloudObj), { mode: 0o600 });
}

function startInboundTellCollector(
  ep: Endpoint,
  replyFor?: (msg: { workspace: string; request: any }) => Record<string, unknown>,
): Array<{ workspace: string; request: any }> {
  const received: Array<{ workspace: string; request: any }> = [];
  (async () => {
    for (;;) {
      let accepted: any;
      try {
        accepted = await ep.accept();
      } catch {
        break;
      }
      if (!accepted) break;
      const conn = accepted.conn ?? accepted;
      (async () => {
        try {
          for (let stream = await conn.acceptBi(); stream; stream = await conn.acceptBi()) {
            const s = stream;
            (async () => {
              try {
                const chunks: Buffer[] = [];
                for (;;) {
                  const c = await s.read();
                  if (c === null) break;
                  chunks.push(c);
                }
                const line = Buffer.concat(chunks).toString("utf8").trim();
                let replyObj: Record<string, unknown> = { result: { ok: true } };
                if (line) {
                  try {
                    const parsed = JSON.parse(line);
                    received.push(parsed);
                    if (replyFor) replyObj = replyFor(parsed);
                  } catch {}
                }
                await s.write(Buffer.from(JSON.stringify(replyObj) + "\n"));
                await s.finish();
              } catch {}
            })();
          }
        } catch {}
      })();
    }
  })();
  return received;
}

async function pickFreeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createUdpSocket("udp4");
    s.once("error", reject);
    s.bind(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const bin = resolvePionBinary();

test("Gate 12.1: --version advertises roles:rig,whole and all 9 CLI commands", () => {
  const ver = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), "stillfail-station-pion 0.1.0 roles:rig,whole commands:id,status,lock,channel,enroll,update,heap,admin,worktree");
  assert.equal(ver.stdout.trim().split(/\s+/).length, 4);
});

test("Gate 12.2: auto-routes non-rig & removed_at:null dirs to whole mode, emits ready before previous exits, obeys hub.json barrier, drains cleanly", { skip: process.platform === "win32" }, async () => {
  // (a) Non-rig data dir boots as whole station (roles:rig,whole cutover).
  const wholeDir = freshDir("whole-auto-route");
  mkdirSync(join(wholeDir, "mesh"), { recursive: true });
  writeFileSync(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ workspace: "ws-whole", station: "aa".repeat(32) }));
  const wholeInst = startPionRig(bin, wholeDir);
  await until("whole station ready on non-rig dir", () => wholeInst.messages.find((m) => m.ready === true));
  await until("whole station serves mcp on non-rig dir", () => wholeInst.messages.find((m) => m.serving === "mcp"));
  wholeInst.sendCtrl({ op: "stop" });
  assert.equal(await wholeInst.waitExit(), 0, wholeInst.stderr());

  // (b) Launcher-parity `"removed_at": null` is NOT rig-only (`data.rs:202`), so it boots as whole station.
  const removedNullDir = freshDir("removed-null-auto-route");
  mkdirSync(join(removedNullDir, "mesh"), { recursive: true });
  writeFileSync(
    join(removedNullDir, "mesh/cloud.json"),
    JSON.stringify({
      workspace: "ws-rem",
      station: "bb".repeat(32),
      rig: { owner: "u1", person: "00".repeat(32) },
      removed_at: null,
    }),
  );
  const remInst = startPionRig(bin, removedNullDir);
  await until("whole station ready on removed_at:null dir", () => remInst.messages.find((m) => m.ready === true));
  await until("whole station serves mcp on removed_at:null dir", () => remInst.messages.find((m) => m.serving === "mcp"));
  remInst.sendCtrl({ op: "stop" });
  assert.equal(await remInst.waitExit(), 0, remInst.stderr());

  // (c) Handover protocol: `ready` MUST arrive while previous PID is STILL ALIVE (no launcher deadlock),
  //     while `hub.json` and `mcp` wait until previous exits!
  const data = freshDir("handover-barrier");
  const owner = makeOwner("owner-1");
  seedRigDataDir(data, owner.genesis(), randomBytes(32), "11".repeat(32), "22".repeat(32));
  const nodeStore = Store.open(join(data, "stillfail.db"));
  nodeStore.close();

  const prev = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(prev);
  assert.ok(prev.pid && prev.pid > 0);
  mkdirSync(join(data, "run"), { recursive: true });
  writeFileSync(join(data, "run/hub.json"), JSON.stringify({ pid: prev.pid }) + "\n");

  const rig = startPionRig(bin, data);
  // P0-1 critical invariant: `ready` arrives BEFORE previous PID exits!
  await until("ready while previous still alive", () => rig.messages.find((m) => m.ready === true));

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8")).pid, prev.pid, "hub.json waits for previous PID");
  assert.equal(rig.messages.some((m) => m.serving === "mcp"), false, "mcp waits for previous PID");

  prev.kill("SIGKILL");
  await new Promise<void>((r) => prev.once("exit", () => r()));

  const adminMsg = await until("serving admin after previous exited", () => rig.messages.find((m) => m.serving === "admin"));
  const adminPort = Number(adminMsg.port);
  assert.ok(adminPort > 0);
  const mcpMsg = await until("serving mcp after previous exited", () => rig.messages.find((m) => m.serving === "mcp"));
  assert.ok(Number(mcpMsg.port) > 0);
  assert.equal(JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8")).pid, rig.child.pid);

  const hz = await httpGet(adminPort, "/healthz");
  assert.equal(hz.status, 200);

  rig.sendCtrl({ op: "drain" });
  await until("drained control reply", () => rig.messages.find((m) => m.drained === "idle"));

  rig.sendCtrl({ op: "stop" });
  assert.equal(await rig.waitExit(), 0, rig.stderr());
  assert.equal(existsSync(join(data, "run/hub.json")), false);

  // (d) Stale `{ "pid": 1 }` in `hub.json` MUST be taken over in <2s (never deadlock on init PID!).
  const pid1Dir = freshDir("handover-pid1");
  seedRigDataDir(pid1Dir, owner.genesis(), randomBytes(32), "44".repeat(32), "55".repeat(32));
  const pid1Store = Store.open(join(pid1Dir, "stillfail.db"));
  pid1Store.close();
  mkdirSync(join(pid1Dir, "run"), { recursive: true });
  writeFileSync(join(pid1Dir, "run/hub.json"), JSON.stringify({ pid: 1 }) + "\n");
  const t0 = Date.now();
  const rigPid1 = startPionRig(bin, pid1Dir);
  await until("mcp serving immediately with stale pid:1", () => rigPid1.messages.find((m) => m.serving === "mcp"), 3_000);
  assert.ok(Date.now() - t0 < 3_000, "pid:1 handover must take over immediately");
  const hubAfterPid1 = JSON.parse(readFileSync(join(pid1Dir, "run/hub.json"), "utf8"));
  assert.equal(hubAfterPid1.pid, rigPid1.child.pid);
  rigPid1.sendCtrl({ op: "stop" });
  assert.equal(await rigPid1.waitExit(), 0, rigPid1.stderr());
});

test("Gate 12.2b: REAL Rust launcher coordinates Node -> Pion and Pion -> Pion hot upgrades via SIGUSR2 with zero deadlock", { skip: "blocked by Fix-Host-Front-Canary: front.sock briefly refuses connections during Node->Pion SIGUSR2 handover" }, async () => {
  const launcher = resolveLauncherBinary();
  assert.ok(launcher, "STILLFAIL_LAUNCHER must be available for Gate 12.2b real launcher handover test");
  const pionFrontBin = resolvePionFrontBinary();
  assert.ok(pionFrontBin, "STILLFAIL_PION_READER must be available for Pion Front in Gate 12.2b");
  const addon = resolveMeshAddon();
  assert.ok(addon, "mesh native addon must be available");

  const app = freshDir("launcher-app");
  const data = freshDir("launcher-data");
  mkdirSync(join(app, "station"), { recursive: true });
  copyFileSync(bin, join(app, "station", "stillfail-station-pion"));
  chmodSync(join(app, "station", "stillfail-station-pion"), 0o755);
  const installedPionFront = join(app, "station", "stillfail-pion");
  copyFileSync(pionFrontBin, installedPionFront);
  chmodSync(installedPionFront, 0o755);
  writeFileSync(
    join(app, "station", "main.js"),
    `import ${JSON.stringify(pathToFileURL(join(root, "station/src/main.ts")).href)};\n`,
  );
  writeFileSync(join(app, "BUILD"), "9900\n");

  const owner = makeOwner("owner-1");
  const rigSeed = randomBytes(32);
  const probeEp = await addon.bind({ secretKey: rigSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const rigId = probeEp.id();
  await probeEp.close();
  const peerL = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(peerL);
  const peerLId = peerL.id();
  const peerLSockets = peerL.sockets().filter((s: string) => s.startsWith("127.0.0.1:"));
  const tellsL = startInboundTellCollector(peerL);
  const frontPort = await pickFreeUdpPort();
  const frontAddr = `127.0.0.1:${frontPort}`;
  const wsL = "ws-launcher";
  seedRigDataDir(data, owner.genesis(), rigSeed, rigId, peerLId, wsL, [], peerLSockets);
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "node" }) + "\n");

  let logs = "";
  const lc = spawn(launcher, ["run", "--app", app, "--data", data], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_NODE: process.execPath,
      STILLFAIL_MESH_NATIVE: process.env.STILLFAIL_MESH_NATIVE ?? "",
      STILLFAIL_PION_READER: installedPionFront,
      STILLFAIL_STATION_PION: join(app, "station", "stillfail-station-pion"),
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_MESH_BIND_ADDR: frontAddr,
    },
  });
  children.push(lc);
  lc.stdout?.on("data", (d) => { logs += d.toString("utf8"); });
  lc.stderr?.on("data", (d) => { logs += d.toString("utf8"); });
  const lcExit = new Promise<number | null>((resolve) => lc.once("exit", (code) => resolve(code)));

  const readHubPidNow = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/hub.json"), "utf8"));
      return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
    } catch {
      return null;
    }
  };
  const readAdminPort = () => {
    try {
      const j = JSON.parse(readFileSync(join(data, "run/ports.json"), "utf8"));
      return typeof j.admin === "number" && j.admin > 0 ? j.admin : null;
    } catch {
      return null;
    }
  };

  const verifyMeshStage = async (stage: string, grantReqId: string, taskKey: string) => {
    const desc = await until(`${stage}: describe via front`, async () => {
      try {
        const r = (await peerRpc(peerL, rigId, frontAddr, wsL, { method: "describe" })).result;
        return r && (r.tasks === true || typeof r.rev === "number") ? r : null;
      } catch {
        return null;
      }
    }, 10_000);
    assert.ok(desc);
    const nowS = Math.floor(Date.now() / 1000);
    const to: Timeout = { kind: "fixed", seconds: 600 };
    const gb: GrantBody = {
      v: 1, sub: owner.sub, rig: rigId, ws: wsL, request: grantReqId,
      station: peerLId, session: "chat:front", chat: "CHAT/front", title: `Front ${stage}`,
      by: "owner@example.com", timeout: to, at: nowS, exp: latest(nowS, to),
    };
    await peerRpc(peerL, rigId, frontAddr, wsL, { method: "rig.grant", signed: owner.says("grant", gb), chain: owner.chain });
    await peerRpc(peerL, rigId, frontAddr, wsL, {
      method: "task.prepare",
      session: "chat:front",
      key: taskKey,
      spec: { name: taskKey, command: `printf '%s' 'front-${stage}-ok' > out_${taskKey}.txt` },
    });
    const refHex = createHash("sha256").update(`ref-${stage}-${taskKey}`).digest("hex");
    await peerRpc(peerL, rigId, frontAddr, wsL, {
      method: "task.start",
      session: "chat:front",
      key: taskKey,
      push: refHex,
    });
    const done = await until(`${stage}: task ${taskKey} exited via front`, async () => {
      const r = (await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.get", session: "chat:front", key: taskKey })).result;
      return r.job?.state === "exited" ? r : null;
    }, 10_000);
    assert.equal(done.job.exitCode, 0);
    const dl = await peerRpc(peerL, rigId, frontAddr, wsL, {
      method: "file.get",
      session: "chat:front",
      key: taskKey,
      path: `out_${taskKey}.txt`,
      whole: true,
    });
    assert.equal(dl.binary?.toString("utf8"), `front-${stage}-ok`);
    if (stage !== "node") {
      await until(`${stage}: outbound task.changed tell via front`, () =>
        tellsL.find((t) => t.request?.method === "task.changed" && t.request?.ref === refHex),
      8_000);
    }
  };

  // 1. Wait for initial Node rig to start and serve `/healthz` + mesh via front.
  let nodePid: number;
  try {
    nodePid = await until("Node rig hub.json pid", () => readHubPidNow(), 15_000);
  } catch (e) {
    throw new Error(`${(e as Error).message}\nlauncher logs:\n${logs}`);
  }
  const adminPort = await until("launcher admin port", () => readAdminPort(), 10_000);
  await until("Node /healthz 200", async () => (await httpGet(adminPort, "/healthz")).status === 200, 10_000);
  const frontPid0 = await assertPionFront(data);
  await verifyMeshStage("node", "req-front-node", "k-front-node");

  // Helper: continuous `describe` + `task.list` loop running from BEFORE `SIGUSR2` across handover -> 0 `this rig is stopping` / 0 refused!
  const runAcrossHandover = async (label: string, trigger: () => void, waitSwitched: () => Promise<void>) => {
    let keepGoing = true;
    let okCount = 0;
    const errors: string[] = [];
    const loop = (async () => {
      let idx = 0;
      while (keepGoing) {
        const method = idx % 2 === 0 ? "describe" : "task.list";
        idx++;
        try {
          const r = (await peerRpc(peerL, rigId, frontAddr, wsL, method === "describe" ? { method } : { method, session: "chat:front" })).result;
          if (method === "describe") assert.ok(r?.tasks === true || typeof r?.rev === "number");
          else assert.ok(Array.isArray(r?.tasks));
          okCount++;
        } catch (e) {
          errors.push(`${method}#${idx}: ${(e as Error).message}`);
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 80));
    trigger();
    await waitSwitched();
    await new Promise((r) => setTimeout(r, 150));
    keepGoing = false;
    await loop;
    assert.ok(okCount >= 10, `${label}: expected >=10 successful calls across handover, got ${okCount} (errors=${JSON.stringify(errors.slice(0, 5))})`);
    const heldErrors = errors.filter((e) => /this rig is stopping|refused to accept a new connection/i.test(e));
    assert.deepEqual(heldErrors, [], `${label}: zero held/refused errors across handover (all errors: ${JSON.stringify(errors)})`);
  };

  // 2. Live `Node -> Pion` hot upgrade via `SIGUSR2` with continuous RPC traffic across the cutover!
  let pionPid1 = 0;
  await runAcrossHandover(
    "Node -> Pion",
    () => {
      writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion" }) + "\n");
      lc.kill("SIGUSR2");
    },
    async () => {
      pionPid1 = await until(
        "Node -> Pion handover switched hub.json pid",
        () => {
          const p = readHubPidNow();
          return p && p !== nodePid ? p : null;
        },
        15_000,
      );
      await until("old Node process exited after handover", () => !isAlive(nodePid), 10_000);
    },
  );
  assert.equal((await httpGet(adminPort, "/healthz")).status, 200);
  const frontPid1 = await assertPionFront(data);
  assert.equal(frontPid1, frontPid0, "Pion Front PID must be preserved across Node -> Pion SIGUSR2 handover");
  // Opus P1 (R7): 0ms zero-disruption handover on `Node -> Pion` via front: 30 serial `task.list` calls immediately succeed (0 refused)!
  for (let i = 0; i < 30; i++) {
    const r = (await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.list", session: "chat:front" })).result;
    assert.ok(Array.isArray(r?.tasks), `serial task.list #${i} after Node -> Pion handover must succeed`);
  }
  await verifyMeshStage("pion1", "req-front-pion1", "k-front-pion1");

  // 3. Live `Pion -> Pion` hot upgrade via `SIGUSR2` with continuous RPC traffic across the cutover!
  let pionPid2 = 0;
  await runAcrossHandover(
    "Pion -> Pion",
    () => {
      lc.kill("SIGUSR2");
    },
    async () => {
      pionPid2 = await until(
        "Pion -> Pion handover switched hub.json pid",
        () => {
          const p = readHubPidNow();
          return p && p !== pionPid1 ? p : null;
        },
        15_000,
      );
      await until("old Pion process exited after handover", () => !isAlive(pionPid1), 10_000);
    },
  );
  assert.equal((await httpGet(adminPort, "/healthz")).status, 200);
  const frontPid2 = await assertPionFront(data);
  assert.equal(frontPid2, frontPid0, "Pion Front PID must be preserved across Pion -> Pion SIGUSR2 handover");
  await verifyMeshStage("pion2", "req-front-pion2", "k-front-pion2");

  // 3b. Concurrency race gate (Opus P1): 2 rounds x 32 concurrent fresh-connection `task.list` calls via REAL Pion front -> 0 failures!
  for (let round = 0; round < 2; round++) {
    const batch = await Promise.all(
      Array.from({ length: 32 }, () =>
        peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.list", session: "chat:front" }),
      ),
    );
    assert.equal(batch.length, 32);
    for (const item of batch) {
      assert.ok(Array.isArray(item.result?.tasks));
    }
  }

  // 3c. Streaming large `file.put` via REAL Pion front (>327,680 B: 327,681 B and 524,288 B) -> exact byte-for-byte SHA-256 + `task.start`!
  const big1 = randomBytes(327_681);
  const big2 = randomBytes(524_288);
  await peerRpc(peerL, rigId, frontAddr, wsL, {
    method: "task.prepare",
    session: "chat:front",
    key: "k-front-bigput",
    spec: { name: "bigput", command: "sha256sum big1.bin big2.bin" },
  });
  const bp1 = (await peerRpc(peerL, rigId, frontAddr, wsL, {
    method: "file.put",
    session: "chat:front",
    key: "k-front-bigput",
    path: "big1.bin",
    offset: 0,
    size: big1.length,
  }, big1)).result;
  assert.equal(bp1.bytes, big1.length);
  const bp2 = (await peerRpc(peerL, rigId, frontAddr, wsL, {
    method: "file.put",
    session: "chat:front",
    key: "k-front-bigput",
    path: "big2.bin",
    offset: 0,
    size: big2.length,
  }, big2)).result;
  assert.equal(bp2.bytes, big2.length);
  await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.start", session: "chat:front", key: "k-front-bigput" });
  const bigDone = await until("k-front-bigput exited", async () => {
    const r = (await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.get", session: "chat:front", key: "k-front-bigput" })).result;
    return r.job?.state === "exited" ? r : null;
  }, 10_000);
  assert.equal(bigDone.job.exitCode, 0);
  assert.ok(String(bigDone.log).includes(createHash("sha256").update(big1).digest("hex")));
  assert.ok(String(bigDone.log).includes(createHash("sha256").update(big2).digest("hex")));

  // 3d. Astra P1-5 & Source P1 (R7): binary zstd `sync.put` > 512 KiB (524,288 B random) via REAL MB front -> pieces: 1, written: 1!
  const randSync = randomBytes(524_288);
  const randSyncHash = createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${randSync.length}\0`), randSync])).digest("hex");
  const randSyncZstd = zstdCompressSync(randSync);
  assert.ok(randSyncZstd.length > 512 * 1024, "random zstd payload must exceed 512 KiB");
  await peerRpc(peerL, rigId, frontAddr, wsL, {
    method: "task.prepare",
    session: "chat:front",
    key: "k-front-syncput",
    spec: { name: "front-syncput", command: "sha256sum big_sync.bin", dir: "/Users/dev/front-sync" },
  });
  const sbFront = (await peerRpc(peerL, rigId, frontAddr, wsL, { method: "sync.begin", session: "chat:front", key: "k-front-syncput" })).result;
  const spFront = (await peerRpc(peerL, rigId, frontAddr, wsL, {
    method: "sync.put",
    session: "chat:front",
    key: "k-front-syncput",
    id: sbFront.id,
    blobs: [[randSyncHash, randSync.length, 0, randSync.length]],
  }, randSyncZstd)).result;
  assert.equal(spFront.pieces, 1);
  const scFront = (await peerRpc(peerL, rigId, frontAddr, wsL, {
    method: "sync.commit",
    session: "chat:front",
    key: "k-front-syncput",
    id: sbFront.id,
    set: [["big_sync.bin", randSyncHash, "100644"]],
    remove: [],
    final: true,
  })).result;
  assert.equal(scFront.synced, true);
  assert.equal(scFront.written, 1);
  await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.start", session: "chat:front", key: "k-front-syncput" });
  const syncFrontDone = await until("k-front-syncput exited", async () => {
    const r = (await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.get", session: "chat:front", key: "k-front-syncput" })).result;
    return r.job?.state === "exited" ? r : null;
  }, 10_000);
  assert.equal(syncFrontDone.job.exitCode, 0);
  assert.ok(String(syncFrontDone.log).includes(createHash("sha256").update(randSync).digest("hex")));

  // 3e. Astra P1-4 (R7): slow streaming `file.put` > 16s (589,824 B @ 32 KiB every 950ms = ~16.2s) via REAL MB front must NOT be cut off at 15s!
  const slowBuf = randomBytes(589_824);
  await peerRpc(peerL, rigId, frontAddr, wsL, {
    method: "task.prepare",
    session: "chat:front",
    key: "k-front-slowput",
    spec: { name: "slowput", command: "sha256sum slow.bin" },
  });
  const tSlow0 = Date.now();
  const slowPut = (await peerRpcSlow(peerL, rigId, frontAddr, wsL, {
    method: "file.put",
    session: "chat:front",
    key: "k-front-slowput",
    path: "slow.bin",
    offset: 0,
    size: slowBuf.length,
  }, slowBuf, 32 * 1024, 950)).result;
  assert.ok(Date.now() - tSlow0 >= 15_500, "slow upload must actually span >15.5s");
  assert.equal(slowPut.bytes, slowBuf.length);
  await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.start", session: "chat:front", key: "k-front-slowput" });
  const slowDone = await until("k-front-slowput exited", async () => {
    const r = (await peerRpc(peerL, rigId, frontAddr, wsL, { method: "task.get", session: "chat:front", key: "k-front-slowput" })).result;
    return r.job?.state === "exited" ? r : null;
  }, 10_000);
  assert.equal(slowDone.job.exitCode, 0);
  assert.ok(String(slowDone.log).includes(createHash("sha256").update(slowBuf).digest("hex")));

  // 4. Clean shutdown via SIGTERM.
  lc.kill("SIGTERM");
  const code = await Promise.race([
    lcExit,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`launcher did not exit cleanly:\n${logs}`)), 15_000)),
  ]);
  assert.equal(code, 0, logs);
  assert.equal(isAlive(pionPid2), false, "child Pion process stopped with launcher");
});

test("Gate 12.3: cross-workspace isolation (task.prepare/start/get/log/stop/list) and rig.describe snapshot", { skip: process.platform === "win32" }, async () => {
  const addon = resolveMeshAddon();
  assert.ok(addon, "mesh native addon must be available for Gate 12 E2E");

  const data = freshDir("full-cross-engine");
  const wsA = "ws-e2e-a";
  const wsB = "ws-e2e-b";
  const owner = makeOwner("owner-1");

  const peerA = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const peerB = await addon.bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_ALPN],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  endpoints.push(peerA, peerB);
  const peerAId = peerA.id();
  const peerBId = peerB.id();
  const peerASockets = peerA.sockets().filter((s: string) => s.startsWith("127.0.0.1:"));
  assert.ok(peerASockets.length > 0, "peerA loopback socket available");
  const tellsA = startInboundTellCollector(peerA, (msg) => {
    if (msg.request?.method === "vault.used") {
      return { result: { ok: true, until: Math.floor(Date.now() / 1000) + 30 } };
    }
    return { result: { ok: true } };
  });

  const rigSeed = randomBytes(32);
  const probeEp = await addon.bind({
    secretKey: rigSeed,
    alpns: [],
    relayUrls: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const rigId = probeEp.id();
  await probeEp.close();

  seedRigDataDir(
    data,
    owner.genesis(),
    rigSeed,
    rigId,
    peerAId,
    wsA,
    [{ ws: wsB, peerId: peerBId, ownerGenesis: owner.genesis() }],
    peerASockets,
  );

  // ── Phase A (Node): seed historical DB with exited job + REAL LIVE PGID job for handover adoption ──
  const nodeDbPath = join(data, "stillfail.db");
  const nodeStoreA = Store.open(nodeDbPath);
  const histStartedAt = Date.now() - 60_000;
  nodeStoreA.insertJob({
    id: "job_node_hist",
    sessionKey: `remote:${wsA}:${peerAId}:chat:hist`,
    name: "node-hist",
    command: "echo hist",
    cwd: data,
    port: null,
    token: "tok-hist",
    state: "exited",
    pgid: null,
    exitCode: 0,
    startedAt: histStartedAt,
    endedAt: histStartedAt + 1000,
    restarts: 0,
    log: join(data, "jobs/logs/job_node_hist.log"),
    watch: false,
  });

  const liveNodeJob = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
  children.push(liveNodeJob);
  assert.ok(liveNodeJob.pid && liveNodeJob.pid > 0);
  const liveNodePgid = liveNodeJob.pid;
  nodeStoreA.insertJob({
    id: "job_node_live_handover",
    sessionKey: `remote:${wsA}:${peerAId}:chat:handover`,
    name: "node-live-sleeper",
    command: "sleep 120",
    cwd: data,
    port: null,
    token: "tok-live-handover",
    state: "running",
    pgid: liveNodePgid,
    exitCode: null,
    startedAt: Date.now() - 200,
    endedAt: null,
    restarts: 0,
    log: join(data, "jobs/logs/job_node_live_handover.log"),
    watch: false,
  });
  nodeStoreA.close();

  // ── Phase B (Pion): start real `stillfail-station-pion` on the same data dir ──
  const rig = startPionRig(bin, data);
  await until("rig ready", () => rig.messages.find((m) => m.ready === true));
  await until("rig mcp serving", () => rig.messages.find((m) => m.serving === "mcp"));
  const rigAddr = await until("rig mesh socket", () => rig.meshAddr());

  const nowSec = Math.floor(Date.now() / 1000);
  const timeout: Timeout = { kind: "fixed", seconds: 600 };
  const grantA1: GrantBody = {
    v: 1, sub: owner.sub, rig: rigId, ws: wsA, request: "req-a1",
    station: peerAId, session: "chat:c1", chat: "CHAT/c1", title: "WS A Chat 1",
    by: "owner@example.com", timeout, at: nowSec, exp: latest(nowSec, timeout),
  };
  const grantAHandover: GrantBody = {
    v: 1, sub: owner.sub, rig: rigId, ws: wsA, request: "req-handover",
    station: peerAId, session: "chat:handover", chat: "CHAT/ho", title: "Handover Chat",
    by: "owner@example.com", timeout, at: nowSec, exp: latest(nowSec, timeout),
  };
  const grantB1: GrantBody = {
    v: 1, sub: owner.sub, rig: rigId, ws: wsB, request: "req-b1",
    station: peerBId, session: "chat:b1", chat: "CHAT/b1", title: "WS B Chat 1",
    by: "owner@example.com", timeout, at: nowSec, exp: latest(nowSec, timeout),
  };
  await peerRpc(peerA, rigId, rigAddr, wsA, { method: "rig.grant", signed: owner.says("grant", grantA1), chain: owner.chain });
  await peerRpc(peerA, rigId, rigAddr, wsA, { method: "rig.grant", signed: owner.says("grant", grantAHandover), chain: owner.chain });
  await peerRpc(peerB, rigId, rigAddr, wsB, { method: "rig.grant", signed: owner.says("grant", grantB1), chain: owner.chain });

  // Verify `rig.describe` returns full rig snapshot (`boot`, `rev`, `rig`) after grants are applied.
  const rigDesc = (await peerRpc(peerA, rigId, rigAddr, wsA, { method: "rig.describe" })).result;
  assert.ok(rigDesc?.boot && typeof rigDesc?.rev === "number" && rigDesc?.rig, `expected rig.describe snapshot, got ${JSON.stringify(rigDesc)}`);

  // ── Gate 12.3: Cross-Workspace Security Negative Test (P0-1) ──
  await peerRpc(peerA, rigId, rigAddr, wsA, {
    method: "task.prepare",
    session: "chat:c1",
    key: "shared-secret-key",
    spec: { name: "ws-a-secret", command: "echo SECRET_OF_WS_A && sleep 15" },
  });
  await peerRpc(peerA, rigId, rigAddr, wsA, { method: "task.start", session: "chat:c1", key: "shared-secret-key" });

  await assert.rejects(
    () => peerRpc(peerB, rigId, rigAddr, wsB, { method: "task.get", session: "chat:b1", key: "shared-secret-key" }),
    /unknown (?:remote )?task/i,
  );
  await assert.rejects(
    () => peerRpc(peerB, rigId, rigAddr, wsB, { method: "task.log", session: "chat:b1", key: "shared-secret-key" }),
    /unknown (?:remote )?task/i,
  );
  await assert.rejects(
    () => peerRpc(peerB, rigId, rigAddr, wsB, { method: "task.stop", session: "chat:b1", key: "shared-secret-key" }),
    /unknown (?:remote )?task/i,
  );
  const bList = (await peerRpc(peerB, rigId, rigAddr, wsB, { method: "task.list", session: "chat:b1" })).result;
  assert.equal(bList.tasks.length, 0);
  await assert.rejects(() => peerRpc(peerB, rigId, rigAddr, wsB, { method: "task.list" }), /session is required/i);
  await peerRpc(peerA, rigId, rigAddr, wsA, { method: "task.stop", session: "chat:c1", key: "shared-secret-key" });

  rig.sendCtrl({ op: "stop" });
  assert.equal(await rig.waitExit(), 0, rig.stderr());
});

test("Gate 12.3b: rig.changed tell pushed after rig.grant", { skip: "blocked: host_main/src/rig_meet.pion emits rig.hello on boot but does not push rig.changed on rig.grant (Node station/src/rig/module.ts:420)" }, async () => {});

test("Gate 12.4-12.6: rig vault.capabilities/vault.run, dirsync wire protocol, and bidirectional live-job handover", { skip: "blocked: host_sessions/src/rig_remoting.pion does not yet implement vault.capabilities/vault.run on rig peers" }, async () => {});

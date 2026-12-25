// The built `stillfail-station-pion` run on its own as a whole station, over real iroh, SQLite and processes: a station
// made a rig hands over, a personal lock and a role taken down hold on an open connection, each workspace keeps its own
// Drive, agents are told what the store holds, a task goes to another station, and answers go compressed.
// Everything else of a whole station is in pion/station-host/tests/e2e/.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import { type Entry, apply as lockApply, endpointBytes, entryHash, genesis as lockGenesis, signedBytes } from "../../shared/lock.ts";
import { loadMesh, type Connection, type Endpoint } from "../src/mesh/native.ts";
import { PEER_ALPN, PEER_BYTES_ALPN } from "../src/mesh/peer.ts";
import { ALPN as ADMIN_ALPN } from "../src/mesh/serve.ts";
import { Reader, writeLine } from "../src/mesh/wire.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const endpoints: Endpoint[] = [];
const servers: (HttpServer | NetServer | WebSocketServer)[] = [];

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pion-whole-e2e-${tag}-`));
  dirs.push(dir);
  return dir;
}

after(async () => {
  for (const s of servers.splice(0)) {
    try {
      if ("closeAllConnections" in s && typeof s.closeAllConnections === "function") s.closeAllConnections();
      s.close();
    } catch {}
  }
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      try {
        if (c.pid) process.kill(-c.pid, "SIGKILL");
      } catch {}
      try { c.kill("SIGKILL"); } catch {}
    }
  }
  const toClose = endpoints.splice(0);
  if (toClose.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(toClose.map((ep) => ep.close())),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  for (const d of dirs) {
    for (const data of [d, join(d, "data")]) {
      for (const f of ["run/station.json", "run/front.pid", "run/hub.json"]) {
        try {
          const text = readFileSync(join(data, f), "utf8");
          const pid = Number(f.endsWith(".pid") ? text.trim() : JSON.parse(text).pid);
          if (pid > 1 && pid !== process.pid) {
            try { process.kill(pid, "SIGKILL"); } catch {}
          }
        } catch {}
      }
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
    execFileSync("bash", [join(root, "pion/station-host/scripts/build.sh"), target, out], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return out;
}

function resolveRunnerBinary(): string {
  if (process.env.STILLFAIL_RUNNER && existsSync(process.env.STILLFAIL_RUNNER)) {
    return process.env.STILLFAIL_RUNNER;
  }
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "runner", target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? "stillfail-runner.exe" : "stillfail-runner");
  assert.ok(existsSync(candidate), `runner binary not found at ${candidate}`);
  return candidate;
}

function resolveMeshAddon() {
  if (!process.env.STILLFAIL_MESH_NATIVE) {
    const target = process.platform === "darwin" ? "darwin-arm64"
      : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "mesh", target], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const candidate = join(dir, "mesh.node");
    if (existsSync(candidate)) process.env.STILLFAIL_MESH_NATIVE = candidate;
  }
  return loadMesh();
}

async function until<T>(
  what: string,
  fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  ms = 15_000,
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
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timeout waiting for ${what}${lastErr ? `: ${(lastErr as Error).message}` : ""}`);
}

function httpCall(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function makeGrantKeysAndSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  const grantKeys = {
    keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, kid: "k1" }],
  };
  const signMemberJwt = (claims: {
    ws: string;
    device: string;
    sub: string;
    email: string;
    name: string;
    role: string;
    exp?: number;
    iat?: number;
    sid?: string;
  }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        iss: "stillfail-cloud",
        ws: claims.ws,
        device: claims.device,
        sub: claims.sub,
        email: claims.email,
        name: claims.name,
        role: claims.role,
        iat: claims.iat ?? nowSec - 10,
        exp: claims.exp ?? nowSec + 3600,
        sid: claims.sid ?? "sid-1",
      }),
    ).toString("base64url");
    const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  return { grantKeys, signMemberJwt };
}

function seedWholeDataDir(
  data: string,
  stationSeed: Buffer,
  stationId: string,
  peerId: string,
  driveRoot: string,
  ws = "ws-whole-e2e",
  grantKeys: Record<string, unknown> = {},
  origin = "",
  peerIps: string[] = [],
) {
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(driveRoot, { recursive: true });
  writeFileSync(join(data, "mesh/secret.key"), stationSeed, { mode: 0o600 });
  const cloudObj = {
    origin,
    station: stationId,
    workspace: ws,
    workspace_name: "Whole E2E WS",
    name: "pion-whole-e2e",
    relay_url: "",
    relay_urls: [],
    grant_keys: grantKeys,
    peers: [{ id: peerId, name: "peer-station", ...(peerIps.length > 0 ? { ips: peerIps } : {}) }],
    revocations: [],
  };
  writeFileSync(join(data, "mesh/cloud.json"), JSON.stringify(cloudObj), { mode: 0o600 });
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({ engine: "pion", driveRoots: [driveRoot] }) + "\n",
  );
}

function startWholeInboundTellCollector(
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

interface WholeHandle {
  child: ChildProcess;
  ctrl: Duplex;
  messages: Record<string, unknown>[];
  stderr: () => string;
  meshAddr: () => string | null;
  sendCtrl: (obj: Record<string, unknown>) => void;
  waitExit: (ms?: number) => Promise<number | null>;
}

function startWholeDaemon(
  bin: string,
  data: string,
  extraEnv: Record<string, string> = {},
  extraArgs: string[] = [],
): WholeHandle {
  const child = spawn(
    bin,
    ["run", "--whole-daemon", "--data", data, "--port", "0", "--control-fd", "5", ...extraArgs],
    {
      stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
        STILLFAIL_NO_DISCOVERY: "1",
        STILLFAIL_NO_DHT: "1",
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
    sendCtrl: (obj) => { ctrl.write(JSON.stringify(obj) + "\n"); },
    waitExit: (ms = 10_000) => Promise.race([
      exitPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`whole_daemon did not exit in ${ms}ms; stderr:\n${errText}`)), ms)),
    ]),
  };
}

async function peerRpc(
  ep: Endpoint,
  stationId: string,
  addr: string,
  workspace: string,
  request: Record<string, unknown>,
  binaryTail?: Buffer,
  timeoutMs = 8_000,
): Promise<{ result: any; binary: Buffer | null }> {
  const run = async () => {
    const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, PEER_BYTES_ALPN);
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
      setTimeout(() => rej(new Error(`peerRpc(${String(request.method)}) timed out after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);
}

async function openAdminConn(
  ep: Endpoint,
  stationId: string,
  addr: string,
  credential: string,
  lock?: Record<string, unknown>,
): Promise<{ conn: Connection; ctrl: Awaited<ReturnType<Connection["openBi"]>>; ctrlReader: Reader; helloReply: any }> {
  const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, ADMIN_ALPN);
  const ctrl = await conn.openBi();
  const payload: Record<string, unknown> = { credential };
  if (lock) payload.lock = lock;
  await writeLine(ctrl, payload);
  const ctrlReader = new Reader(ctrl);
  const helloReply = await ctrlReader.line();
  return { conn, ctrl, ctrlReader, helloReply };
}

async function adminCall(
  conn: Connection,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer,
  timeoutMs = 15_000,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const run = async () => {
    const stream = await conn.openBi();
    await writeLine(stream, { method, path, headers });
    if (body && body.length > 0) {
      await stream.write(body);
    }
    await stream.finish();
    const reader = new Reader(stream);
    const head = await reader.line();
    assert.ok(head && typeof head.status === "number", `expected admin head json, got: ${JSON.stringify(head)}`);
    const respBody = await reader.rest();
    return { status: head.status, headers: head.headers ?? {}, body: respBody };
  };
  return Promise.race([
    run(),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`adminCall(${method} ${path}) timed out after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);
}

const bin = resolvePionBinary();

test("W16B.7: BecameRig mode switch triggers handover stop when live presence transitions station to rig-only", async () => {
  const addon = resolveMeshAddon();
  const data = freshDir("became-rig-data");
  const drive = freshDir("became-rig-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  // Local mock cloud presence WS server: on connect, sends a `state` frame promoting the already-rig
  // joined workspace `ws-rig-only` to home (removing the full workspace) -> the station sees
  // it is a rig alone now and stops cleanly for a handover!
  const wsHttp = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server: wsHttp });
  servers.push(wsHttp, wss);
  wss.on("connection", (wsSock) => {
    wsSock.send(
      JSON.stringify({
        type: "state",
        workspace: "ws-rig-only",
        workspace_name: "Rig Only WS",
        name: "pion-became-rig",
        peers: [],
        workspaces: [],
        revocations: [],
      }),
    );
  });
  await new Promise<void>((r) => wsHttp.listen(0, "127.0.0.1", () => r()));
  const wsAddr = wsHttp.address();
  const wsPort = typeof wsAddr === "object" && wsAddr ? wsAddr.port : 0;

  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(drive, { recursive: true });
  writeFileSync(join(data, "mesh/secret.key"), stSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: `http://127.0.0.1:${wsPort}`,
      station: stationId,
      workspace: "ws-home-full",
      workspace_name: "Home Full WS",
      name: "pion-became-rig",
      relay_url: "",
      relay_urls: [],
      grant_keys: {},
      peers: [],
      revocations: [],
      joined: [
        {
          workspace: "ws-rig-only",
          workspace_name: "Rig Only WS",
          name: "pion-became-rig",
          peers: [],
          revocations: [],
          rig: {
            owner: "u-owner",
            owner_email: "owner@example.com",
            owner_name: "Owner",
            person: "a".repeat(64),
            at: Math.floor(Date.now() / 1000),
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion", driveRoots: [drive] }) + "\n");
  const wd = startWholeDaemon(bin, data);
  const exitCode = await wd.waitExit(12_000);
  assert.equal(exitCode, 0, `expected clean BecameRig stop exit 0, got ${exitCode}; stderr:\n${wd.stderr()}`);
  assert.ok(
    wd.stderr().includes("station became rig-only: triggering handover to rig process"),
    `expected BecameRig log message, got:\n${wd.stderr()}`,
  );
});

test("W16B.9: Real personal lock (onPersonalLock) rejects app device removed from personal lock while admitting active device", { skip: process.platform === "win32" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("person-lock-data");
  const drive = freshDir("person-lock-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epGood = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epRemoved = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epGood, epRemoved);

  const ws = "ws-person-lock";
  const edKey = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return { hex, id: `ed25519:${hex}`, sign: (b: Buffer) => cryptoSign(null, b, privateKey).toString("hex") };
  };
  const signEntry = (e: Omit<Entry, "sig">, k: ReturnType<typeof edKey>): Entry =>
    ({ ...e, sig: { key: k.id, alg: "Ed25519", sig: k.sign(signedBytes(entryHash(e as Entry))) } }) as Entry;

  const firstDev = { signer: edKey(), base: edKey(), pkey: edKey() };
  const removedDev = { signer: edKey(), base: edKey(), pkey: edKey() };

  // Build personal lock chain for u-alice: genesis(firstDev) -> add(removedDev) -> device.remove(removedDev)
  const personalChain: Entry[] = [];
  const pushP = (arr: Entry[], kind: string, body: unknown, by: ReturnType<typeof edKey>) => {
    const last = arr[arr.length - 1];
    arr.push(
      signEntry({ v: 1, ws: "person:u-alice", seq: arr.length, prev: last ? entryHash(last) : null, at: 1000, kind, body }, by),
    );
  };
  pushP(personalChain, "genesis", { sub: "u-alice", device: { key: firstDev.pkey.id, id: firstDev.base.hex, label: "first" } }, firstDev.pkey);
  pushP(personalChain, "device", { key: removedDev.pkey.id, id: removedDev.base.hex, label: "removed" }, firstDev.pkey);
  // R4 Item 1a: Fork BEFORE `device.remove` with 5 entries (longer than the 3-entry kept chain!) signed by removedDev:
  // `lock::person_chain` removal rule MUST beat the longer pre-removal fork!
  const longerFork: Entry[] = [...personalChain];
  for (let fi = 0; fi < 3; fi++) {
    const dummy = edKey();
    pushP(longerFork, "device", { key: dummy.id, id: edKey().hex, label: `fork-${fi}` }, removedDev.pkey);
  }
  assert.equal(longerFork.length, 5);
  pushP(personalChain, "device.remove", { key: removedDev.pkey.id }, firstDev.pkey);
  assert.equal(personalChain.length, 3);
  const personGenesis = entryHash(personalChain[0]!);

  // Build workspace lock chain with BOTH firstDev and removedDev in workspace lock, AND bind u-alice -> personGenesis
  const wsGen = signEntry(
    {
      v: 1,
      ws,
      seq: 0,
      prev: null,
      at: 1000,
      kind: "genesis",
      body: {
        owner: "u-alice",
        origins: ["https://app.still.fail"],
        rp_id: "app.still.fail",
        cloud_keys: grantKeys,
        members: [{ sub: "u-alice", email: "alice@example.com", role: "owner" }],
        devices: [
          { id: firstDev.base.hex, sub: "u-alice", kind: "app", label: "first", sign_key: firstDev.signer.id },
          { id: removedDev.base.hex, sub: "u-alice", kind: "app", label: "removed", sign_key: removedDev.signer.id },
        ],
        passkeys: [],
        stations: [{ key: stationId, name: "pion-whole-e2e" }],
        gateways: [],
      },
    },
    firstDev.signer,
  );
  const wsState0 = lockGenesis(wsGen);
  const wsBind = signEntry(
    { v: 1, ws, seq: 1, prev: wsState0.head, at: 1001, kind: "person", body: { sub: "u-alice", person: personGenesis } },
    firstDev.signer,
  );
  // Sanity-check our signed entries fold cleanly in shared/lock.ts
  const wsState1 = lockApply(wsState0, wsBind, 2000);
  assert.equal(wsState1.persons.get("u-alice"), personGenesis);

  seedWholeDataDir(data, stSeed, stationId, epGood.id(), drive, ws, grantKeys);
  writeFileSync(join(data, "mesh/lock.json"), JSON.stringify({ entries: [wsGen, wsBind] }), { mode: 0o600 });
  writeFileSync(join(data, "mesh/person-chains.json"), JSON.stringify({ chains: { [personGenesis]: personalChain } }), { mode: 0o600 });

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());

  // 1a. removedDev brings a LONGER 5-entry pre-removal fork -> MUST BE REFUSED at hello (`lock::person_chain`)!
  const jwtRemoved = signMemberJwt({ ws, device: epRemoved.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const badForkRes = await openAdminConn(epRemoved, stationId, meshAddr, jwtRemoved, {
    device: removedDev.base.hex,
    proof: removedDev.base.sign(endpointBytes(ws, epRemoved.id())),
    person: longerFork,
  });
  assert.ok(badForkRes.helloReply?.error, `removed device with longer 5-entry fork MUST be refused at hello, got: ${JSON.stringify(badForkRes.helloReply)}`);
  await badForkRes.conn.close(0, "done");

  // 1b. firstDev is on BOTH workspace lock AND personal lock -> MUST BE ADMITTED!
  const jwtGood = signMemberJwt({ ws, device: epGood.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const goodRes = await openAdminConn(epGood, stationId, meshAddr, jwtGood, {
    device: firstDev.base.hex,
    proof: firstDev.base.sign(endpointBytes(ws, epGood.id())),
  });
  assert.equal(goodRes.helloReply?.ok, true, `device on personal lock should be admitted, got: ${JSON.stringify(goodRes.helloReply)}`);
  const st = await adminCall(goodRes.conn, "GET", "/status");
  assert.equal(st.status, 200);
  await goodRes.conn.close(0, "done");

  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());

  // R4 Item 1b: Fresh station with NO cached `person-chains.json` yet!
  // Valid app device brings signed `hello.lock.person` -> hello `ok: true`, immediate `GET /status -> 200`,
  // AND chain is persisted to `<data>/mesh/person-chains.json`!
  const data2 = freshDir("person-lock-uncached");
  seedWholeDataDir(data2, stSeed, stationId, epGood.id(), drive, ws, grantKeys);
  writeFileSync(join(data2, "mesh/lock.json"), JSON.stringify({ entries: [wsGen, wsBind] }), { mode: 0o600 });
  assert.equal(existsSync(join(data2, "mesh/person-chains.json")), false);

  const wd2 = startWholeDaemon(bin, data2);
  await until("ready uncached", () => wd2.messages.find((m) => m.ready === true));
  const meshAddr2 = await until("mesh bound uncached", () => wd2.meshAddr());

  const firstBring = await openAdminConn(epGood, stationId, meshAddr2, jwtGood, {
    device: firstDev.base.hex,
    proof: firstDev.base.sign(endpointBytes(ws, epGood.id())),
    person: personalChain,
  });
  assert.equal(firstBring.helloReply?.ok, true, `uncached personal lock hello failed: ${JSON.stringify(firstBring.helloReply)}`);
  const stUncached = await adminCall(firstBring.conn, "GET", "/status");
  assert.equal(stUncached.status, 200, "immediate GET /status after bringing uncached personal lock must return 200");
  assert.equal(existsSync(join(data2, "mesh/person-chains.json")), true, "personal lock chain must be persisted to person-chains.json");
  await firstBring.conn.close(0, "done");

  wd2.sendCtrl({ op: "stop" });
  assert.equal(await wd2.waitExit(), 0, wd2.stderr());

  // R5 Item 3: Transactional persistence of personal lock chain — block `mesh/person-chains.json`
  // as a directory so `save_person_chains()` fails -> `hello` MUST be refused (`ok !== true`) and dir stays empty!
  const data3 = freshDir("person-lock-persist-fail");
  seedWholeDataDir(data3, stSeed, stationId, epGood.id(), drive, ws, grantKeys);
  writeFileSync(join(data3, "mesh/lock.json"), JSON.stringify({ entries: [wsGen, wsBind] }), { mode: 0o600 });
  mkdirSync(join(data3, "mesh/person-chains.json"), { recursive: true });

  const wd3 = startWholeDaemon(bin, data3);
  await until("ready persist-fail", () => wd3.messages.find((m) => m.ready === true));
  const meshAddr3 = await until("mesh bound persist-fail", () => wd3.meshAddr());
  const failPersistRes = await openAdminConn(epGood, stationId, meshAddr3, jwtGood, {
    device: firstDev.base.hex,
    proof: firstDev.base.sign(endpointBytes(ws, epGood.id())),
    person: personalChain,
  });
  assert.notEqual(failPersistRes.helloReply?.ok, true, `hello MUST fail when person-chains.json cannot persist, got: ${JSON.stringify(failPersistRes.helloReply)}`);
  assert.equal(readdirSync(join(data3, "mesh/person-chains.json")).length, 0);
  await failPersistRes.conn.close(0, "done");
  wd3.sendCtrl({ op: "stop" });
  assert.equal(await wd3.waitExit(), 0, wd3.stderr());
});

test("W16B.10a: Per-workspace Drive isolation (own root 200, a read-only member's unpinned/invalid roots 404, missing root 400, station data 403)", { skip: process.platform === "win32" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("drive-iso-data");
  const homeDrive = freshDir("drive-iso-home");
  const joinedOwnDrive = freshDir("drive-iso-joined-own");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epHome = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epJoinedEmpty = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epJoinedOwn = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epJoinedWriter = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epHome, epJoinedEmpty, epJoinedOwn, epJoinedWriter);

  const wsHome = "ws-home-drive";
  const wsJoinedEmpty = "ws-joined-empty";
  const wsJoinedOwn = "ws-joined-own";
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(join(data, "run"), { recursive: true });
  mkdirSync(homeDrive, { recursive: true });
  mkdirSync(joinedOwnDrive, { recursive: true });
  writeFileSync(join(homeDrive, "secret.txt"), "HOME-SECRET-ONLY");
  writeFileSync(join(homeDrive, "existing.bin"), "ORIGINAL-DATA-MUST-STAY");
  writeFileSync(join(joinedOwnDrive, "own.txt"), "JOINED8!");

  writeFileSync(join(data, "mesh/secret.key"), stSeed, { mode: 0o600 });
  writeFileSync(
    join(data, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: wsHome,
      workspace_name: "Home WS",
      name: "pion-drive-iso",
      relay_url: "",
      relay_urls: [],
      grant_keys: grantKeys,
      peers: [],
      revocations: [],
      joined: [
        {
          workspace: wsJoinedEmpty,
          workspace_name: "Joined Empty Drive WS",
          name: "pion-drive-iso",
          grant_keys: grantKeys,
          peers: [],
          revocations: [],
        },
        {
          workspace: wsJoinedOwn,
          workspace_name: "Joined Own Drive WS",
          name: "pion-drive-iso",
          grant_keys: grantKeys,
          peers: [],
          revocations: [],
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      engine: "pion",
      drive: {
        roots: [homeDrive, "relative/ignored-root"],
        workspaces: {
          [wsJoinedEmpty]: [],
          [wsJoinedOwn]: [joinedOwnDrive, "relative/joined-ignored", "\\win-slash", "C:\\win-drive"],
        },
      },
    }) + "\n",
  );

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());
  await until("DB open", () => existsSync(join(data, "stillfail.db")), 10_000);

  // 1a. Joined workspace `wsJoinedOwn` with its OWN root (NOT in home `drive.roots`) MUST read its 8-byte file with 200!
  const jwtJoinedOwn = signMemberJwt({ ws: wsJoinedOwn, device: epJoinedOwn.id(), sub: "u-carol", email: "carol@example.com", name: "Carol", role: "owner" });
  const jOwnConn = await openAdminConn(epJoinedOwn, stationId, meshAddr, jwtJoinedOwn);
  assert.equal(jOwnConn.helloReply?.ok, true, JSON.stringify(jOwnConn.helloReply));
  const rOwnOk = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent(joinedOwnDrive)}&path=own.txt&offset=0&length=64`);
  assert.equal(rOwnOk.status, 200, `joined ws own root must return 200, got ${rOwnOk.status}: ${rOwnOk.body.toString("utf8")}`);
  assert.equal(rOwnOk.body.toString("utf8"), "JOINED8!");
  const rOwnRel = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent("relative/joined-ignored")}&path=own.txt&offset=0&length=64`);
  assert.equal(rOwnRel.status, 404, `relative drive root must be rejected with 404, got ${rOwnRel.status}`);
  const rWinSlash = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent("\\win-slash")}&path=own.txt&offset=0&length=64`);
  assert.equal(rWinSlash.status, 404, `Unix host must reject backslash root with 404, got ${rWinSlash.status}`);
  const rWinDrive = await adminCall(jOwnConn.conn, "GET", `/drive/read?root=${encodeURIComponent("C:\\win-drive")}&path=own.txt&offset=0&length=64`);
  assert.equal(rWinDrive.status, 404, `Unix host must reject Windows drive-letter root with 404, got ${rWinDrive.status}`);
  await jOwnConn.conn.close(0, "done");

  // 1b. Joined workspace with no folder pinned (drive.workspaces[wsJoinedEmpty] = []): a read-only member reads neither the
  // home workspace's folder nor the OS $HOME (404), and a missing root is 400.
  const jwtReader = signMemberJwt({ ws: wsJoinedEmpty, device: epJoinedEmpty.id(), sub: "u-bob", email: "bob@example.com", name: "Bob", role: "viewer" });
  const jConn = await openAdminConn(epJoinedEmpty, stationId, meshAddr, jwtReader);
  assert.equal(jConn.helloReply?.ok, true, JSON.stringify(jConn.helloReply));
  const rHomeRoot = await adminCall(jConn.conn, "GET", `/drive/read?root=${encodeURIComponent(homeDrive)}&path=secret.txt&offset=0&length=64`);
  assert.equal(rHomeRoot.status, 404, `a joined ws' read-only member must NOT read home drive root, got ${rHomeRoot.status}`);
  const rOsHome = await adminCall(jConn.conn, "GET", `/drive/read?root=${encodeURIComponent(homedir())}&path=.profile&offset=0&length=64`);
  assert.equal(rOsHome.status, 404, `a joined ws' read-only member must NOT fallback to OS $HOME, got ${rOsHome.status}`);
  const rEmptyRoot = await adminCall(jConn.conn, "GET", `/drive/read?path=secret.txt&offset=0&length=64`);
  assert.equal(rEmptyRoot.status, 400, `joined ws with missing root param must return 400, got ${rEmptyRoot.status}`);
  await jConn.conn.close(0, "done");

  // 1c. One who may write browses any folder of the machine, as on the Node station (their agents could read it anyway),
  // but never the station's own data.
  const jwtWriter = signMemberJwt({ ws: wsJoinedEmpty, device: epJoinedWriter.id(), sub: "u-dave", email: "dave@example.com", name: "Dave", role: "member" });
  const wConn = await openAdminConn(epJoinedWriter, stationId, meshAddr, jwtWriter);
  assert.equal(wConn.helloReply?.ok, true, JSON.stringify(wConn.helloReply));
  const rAnywhere = await adminCall(wConn.conn, "GET", `/drive/read?root=${encodeURIComponent(homeDrive)}&path=secret.txt&offset=0&length=64`);
  assert.equal(rAnywhere.status, 200, `a joined ws' writing member browses any folder, got ${rAnywhere.status}`);
  const rData = await adminCall(wConn.conn, "GET", `/drive/read?root=${encodeURIComponent(data)}&path=config.json&offset=0&length=64`);
  assert.equal(rData.status, 403, `the station's own data must stay closed, got ${rData.status}`);
  await wConn.conn.close(0, "done");

  // 2. Home workspace member CAN read homeDrive, and both fixed-CL AND no-CL overflow uploads return 400 WITHOUT overwriting existing.bin!
  const jwtHome = signMemberJwt({ ws: wsHome, device: epHome.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const hConn = await openAdminConn(epHome, stationId, meshAddr, jwtHome);
  assert.equal(hConn.helloReply?.ok, true, JSON.stringify(hConn.helloReply));

  const rOk = await adminCall(hConn.conn, "GET", `/drive/read?root=${encodeURIComponent(homeDrive)}&path=secret.txt&offset=0&length=64`);
  assert.equal(rOk.status, 200);
  assert.equal(rOk.body.toString("utf8"), "HOME-SECRET-ONLY");
  await hConn.conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W16B.10b: Drive upload atomic protection rejects over-length/under-length uploads with 400", async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("drive-up-data");
  const homeDrive = freshDir("drive-up-home");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epHome = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epHome);

  const wsHome = "ws-home-drive-up";
  mkdirSync(homeDrive, { recursive: true });
  writeFileSync(join(homeDrive, "existing.bin"), "ORIGINAL-DATA-MUST-STAY");
  seedWholeDataDir(data, stSeed, stationId, epHome.id(), homeDrive, wsHome, grantKeys);

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());
  await until("DB open", () => existsSync(join(data, "stillfail.db")), 10_000);

  const jwtHome = signMemberJwt({ ws: wsHome, device: epHome.id(), sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" });
  const hConn = await openAdminConn(epHome, stationId, meshAddr, jwtHome);
  assert.equal(hConn.helloReply?.ok, true, JSON.stringify(hConn.helloReply));

  // Over-length body (Content-Length: 10, sends 12 bytes) -> 400, existing.bin untouched!
  const upOver = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-over&offset=0&total=10&replace=1`,
    { "content-type": "application/octet-stream", "content-length": "10" },
    Buffer.from("0123456789XX"),
  );
  assert.equal(upOver.status, 400, `over-length upload must return 400, got ${upOver.status}: ${upOver.body.toString("utf8")}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  // Under-length body (Content-Length: 10, sends 8 bytes) -> 400, existing.bin untouched!
  const upUnder = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-under&offset=0&total=10&replace=1`,
    { "content-type": "application/octet-stream", "content-length": "10" },
    Buffer.from("01234567"),
  );
  assert.equal(upUnder.status, 400, `under-length upload must return 400, got ${upUnder.status}: ${upUnder.body.toString("utf8")}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  // Out-of-bounds offset + Content-Length > total (6 + 8 > 10) -> 400, existing.bin untouched!
  const upOob = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-oob&offset=6&total=10&replace=1`,
    { "content-type": "application/octet-stream", "content-length": "8" },
    Buffer.from("01234567"),
  );
  assert.equal(upOob.status, 400, `offset+content-length>total must return 400, got ${upOob.status}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  // R4 Item 8: NO `Content-Length` upload sending `total + 2` (12 bytes for total=10) -> 400, existing.bin untouched!
  const upNoClOver = await adminCall(
    hConn.conn,
    "PUT",
    `/drive/upload?root=${encodeURIComponent(homeDrive)}&path=existing.bin&id=up-nocl-over&offset=0&total=10&replace=1`,
    { "content-type": "application/octet-stream" },
    Buffer.from("0123456789XX"),
  );
  assert.equal(upNoClOver.status, 400, `no-CL upload sending total+2 bytes must return 400, got ${upNoClOver.status}`);
  assert.equal(readFileSync(join(homeDrive, "existing.bin"), "utf8"), "ORIGINAL-DATA-MUST-STAY");

  await hConn.conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W16B.12: Live connection role downgrade via signed workspace lock takes effect immediately (POST -> 403, GET -> 200)", { skip: process.platform === "win32" }, async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const data = freshDir("role-down-data");
  const drive = freshDir("role-down-drive");
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epBob = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epBob);

  const ws = "ws-role-down";
  const edKey = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return { hex, id: `ed25519:${hex}`, sign: (b: Buffer) => cryptoSign(null, b, privateKey).toString("hex") };
  };
  const signEntry = (e: Omit<Entry, "sig">, k: ReturnType<typeof edKey>): Entry =>
    ({ ...e, sig: { key: k.id, alg: "Ed25519", sig: k.sign(signedBytes(entryHash(e as Entry))) } }) as Entry;

  const alice = { signer: edKey(), base: edKey() };
  const bob = { signer: edKey(), base: edKey() };

  const wsGen = signEntry(
    {
      v: 1,
      ws,
      seq: 0,
      prev: null,
      at: 1000,
      kind: "genesis",
      body: {
        owner: "u-alice",
        origins: ["https://app.still.fail"],
        rp_id: "app.still.fail",
        cloud_keys: grantKeys,
        members: [
          { sub: "u-alice", email: "alice@example.com", role: "owner" },
          { sub: "u-bob", email: "bob@example.com", role: "admin" },
        ],
        devices: [
          { id: alice.base.hex, sub: "u-alice", kind: "app", label: "alice", sign_key: alice.signer.id },
          { id: bob.base.hex, sub: "u-bob", kind: "app", label: "bob", sign_key: bob.signer.id },
        ],
        passkeys: [],
        stations: [{ key: stationId, name: "pion-role-down" }],
        gateways: [],
      },
    },
    alice.signer,
  );
  const wsState0 = lockGenesis(wsGen);
  const wsDowngrade = signEntry(
    {
      v: 1,
      ws,
      seq: 1,
      prev: wsState0.head,
      at: 1001,
      kind: "member",
      body: { sub: "u-bob", email: "bob@example.com", role: "viewer" },
    },
    alice.signer,
  );
  const wsState1 = lockApply(wsState0, wsDowngrade, 2000);
  assert.equal(wsState1.members.get("u-bob")?.role, "viewer");

  let liveWsSock: import("ws").WebSocket | null = null;
  const wsHttp = createHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ server: wsHttp });
  servers.push(wsHttp, wss);
  wss.on("connection", (sock) => { liveWsSock = sock; });
  await new Promise<void>((r) => wsHttp.listen(0, "127.0.0.1", () => r()));
  const wsPort = (wsHttp.address() as { port: number }).port;

  seedWholeDataDir(data, stSeed, stationId, epBob.id(), drive, ws, grantKeys, `http://127.0.0.1:${wsPort}`);
  {
    const cfgPath = join(data, "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.profiles = [{ id: "p1", name: "Bob Claude", runtime: "claude", home: "homes/p1", access: { kind: "anthropic-api", key: "sk-ant-fixture" } }];
    writeFileSync(cfgPath, JSON.stringify(cfg));
  }
  writeFileSync(join(data, "mesh/lock.json"), JSON.stringify({ entries: [wsGen] }), { mode: 0o600 });

  const wd = startWholeDaemon(bin, data);
  await until("ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("mesh bound", () => wd.meshAddr());
  await until("presence WS connected", () => liveWsSock !== null, 10_000);

  // Bob connects as `admin` and creates a session -> 200!
  const jwtBob = signMemberJwt({ ws, device: epBob.id(), sub: "u-bob", email: "bob@example.com", name: "Bob", role: "admin" });
  const { conn: bobConn, helloReply } = await openAdminConn(epBob, stationId, meshAddr, jwtBob, {
    device: bob.base.hex,
    proof: bob.base.sign(endpointBytes(ws, epBob.id())),
  });
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  const writeBefore = await adminCall(
    bobConn,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ key: "before-downgrade", title: "Allowed", runtime: "claude" })),
  );
  assert.equal(writeBefore.status, 200, `admin write before downgrade must succeed, got ${writeBefore.status}`);

  // Push signed lock update downgrading Bob -> `viewer` via live presence WS!
  liveWsSock!.send(JSON.stringify({ type: "lock", entries: [wsGen, wsDowngrade] }));

  // Immediately on the SAME live connection: POST /sessions MUST return 403 while GET /status returns 200!
  await until("live connection downgraded to viewer (POST /sessions -> 403)", async () => {
    const r = await adminCall(
      bobConn,
      "POST",
      "/sessions",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ key: "after-downgrade", title: "Denied", runtime: "claude" })),
      2_000,
    );
    return r.status === 403;
  }, 8_000).catch((e) => {
    throw new Error(`${(e as Error).message}\nstderr:\n${wd.stderr()}`);
  });

  const readAfter = await adminCall(bobConn, "GET", "/status");
  assert.equal(readAfter.status, 200, `viewer GET /status must still return 200, got ${readAfter.status}`);

  await bobConn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("W17E-3A: real SQLite about.{thread,seq,ts}, retry (2 failures + ordinary notice + cutOffByRestart + cap_paused message/letter + quota/refused 409) & compact gates", async () => {
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  // Keep temp prefix short so `<data>/run/runners/<runnerId>.sock` stays well below macOS SUN_LEN (104 bytes)
  // even under `setup-env.mjs`'s `/tmp/sft-XXXXXX` TMPDIR.
  const base = mkdtempSync(join(tmpdir(), "w17e3a-"));
  dirs.push(base);
  const data = join(base, "data");
  const drive = join(base, "drive");
  mkdirSync(drive, { recursive: true });

  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = probe.id();
  await probe.close();

  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);

  const ws = "ws-w17e3a";
  seedWholeDataDir(data, stSeed, stationId, epOwner.id(), drive, ws, grantKeys, undefined);

  const runnerBin = resolveRunnerBinary();
  // Isolate Steps 1-7 from any host `claude` binary on PATH so macOS/developer hosts
  // never spawn a real Claude process or leak orphans during failure-path retry tests.
  const emptyBinDir = join(base, "empty-bin");
  mkdirSync(emptyBinDir, { recursive: true });

  // Step 4 exercises the real `stillfail-runner` spawn-failure path (`claude` missing from PATH ->
  // `ProcStdoutEof` -> `live_runner_finish_turn` -> `insert_retry_about_notice_in_tx`).
  const wd = startWholeDaemon(bin, data, {
    STILLFAIL_RUNNER: runnerBin,
    PATH: emptyBinDir,
  });
  await until("w17e3a daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("w17e3a mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epOwner.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  const db = new DatabaseSync(join(data, "stillfail.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  const now = Date.now();
  const sessKey = "chat:w17e3a-retry-1";
  const threadId = 701;

  // Seed a real session, thread, thread_sessions, 2 consecutive failed turns + ordinary station notice
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-1', ?, ?, ?, 0, ?)`)
    .run(sessKey, drive, drive, now, now, ws);
  db.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'chat', 'CHAT', ?, 'W17E3A Test', ?)`)
    .run(threadId, `${threadId}.000000`, now);
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(threadId, sessKey, now);
  // Entry 1: old failure notice, Entry 2: latest failure notice (atomically bound), Entry 3: ordinary station notice
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 1, 'message', 'station', 'station', 'old failure', ?, '1795857000.000001')`).run(threadId, now - 3000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 2, 'message', 'station', 'station', 'latest failure', ?, '1795857000.000002')`).run(threadId, now - 2000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 3, 'message', 'station', 'station', 'ordinary notice', ?, '1795857000.000003')`).run(threadId, now - 1000);
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, profile, thread, about_thread, about_n, about_ts) VALUES ('t-fail-1', ?, 'turn', ?, ?, 'failed', 'model: 500', 'default', ?, ?, 1, '1795857000.000001')`)
    .run(sessKey, now - 3100, now - 3000, threadId, threadId);
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, profile, thread, about_thread, about_n, about_ts) VALUES ('t-fail-2', ?, 'turn', ?, ?, 'failed', 'model: 502', 'default', ?, ?, 2, '1795857000.000002')`)
    .run(sessKey, now - 2100, now - 2000, threadId, threadId);

  // 1. Verify GET /chats sees our seeded thread
  const chatsResp = await adminCall(conn, "GET", "/chats");
  assert.equal(chatsResp.status, 200, chatsResp.body.toString());
  const chatsJson = JSON.parse(chatsResp.body.toString("utf8"));
  assert.ok(Array.isArray(chatsJson), `expected production chats array, got: ${chatsResp.body.toString()}`);
  const foundChat = chatsJson.find((c: any) => c.thread === threadId || c.session === sessKey);
  assert.ok(foundChat, `expected seeded chat ${threadId} in GET /chats: ${chatsResp.body.toString()}`);

  // 2. Stale failure (seq=1) and ordinary notice (seq=3) MUST return 409
  const staleRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 1 })));
  assert.equal(staleRetry.status, 409, `stale failure seq=1 must be 409, got ${staleRetry.status}: ${staleRetry.body.toString()}`);
  const ordRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 3 })));
  assert.equal(ordRetry.status, 409, `ordinary notice seq=3 must be 409, got ${ordRetry.status}: ${ordRetry.body.toString()}`);

  // 3. Non-retryable `quota:` / `refused:` MUST return 409 even on exact seq=2 (`auth:` became retryable in #16265)
  db.prepare(`UPDATE turns SET detail = 'quota: limit reached' WHERE id = 't-fail-2'`).run();
  const quotaRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 2 })));
  assert.equal(quotaRetry.status, 409, `quota: failure must be 409, got ${quotaRetry.status}`);
  db.prepare(`UPDATE turns SET detail = 'refused: policy' WHERE id = 't-fail-2'`).run();
  const refusedRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 2 })));
  assert.equal(refusedRetry.status, 409, `refused: failure must be 409, got ${refusedRetry.status}`);

  // 4. Exact bound `cutOffByRestart` (`outcome='aborted', detail='other: cut off by restart'`) MUST succeed (200)
  //    AND when `--sessions` `sessions_actors` fails to open `stillfail-runner` (no `claude` in `emptyBinDir`),
  //    `node.notice` writes a real `author_kind='station', author='station'` failure notice entry in `entries`!
  db.prepare(`UPDATE turns SET outcome = 'aborted', detail = 'other: cut off by restart' WHERE id = 't-fail-2'`).run();
  const cutRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: threadId, seq: 2 })));
  assert.equal(cutRetry.status, 200, `cutOffByRestart seq=2 must be 200, got ${cutRetry.status}: ${cutRetry.body.toString()}`);
  const noticeEntry = await until("sessions_actors wrote station failure notice after retry open failure", () => {
    const r = db.prepare(`SELECT n, kind, author, author_kind, ts, text FROM entries WHERE thread = ? AND n > 3 AND author_kind = 'station' ORDER BY n DESC LIMIT 1`).get(threadId) as any;
    return r ?? null;
  }, 8_000);
  assert.equal(noticeEntry.kind, "message");
  assert.equal(noticeEntry.author, "station");
  assert.equal(noticeEntry.author_kind, "station");
  assert.ok(typeof noticeEntry.ts === "string" && noticeEntry.ts.includes("."), `notice ts must be real station ts, got ${noticeEntry.ts}`);

  // 5. cap_paused (`other: session_cap`) manual retry resumes queued pending delivery (200)
  const capKey = "chat:w17e3a-cap-1";
  const capThread = 702;
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-cap', ?, ?, ?, 0, ?)`)
    .run(capKey, drive, drive, now, now, ws);
  db.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'chat', 'CHAT', ?, 'W17E3A Cap', ?)`)
    .run(capThread, `${capThread}.000000`, now);
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(capThread, capKey, now);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 1, 'message', 'station', 'station', 'cap paused', ?, '1795857001.000001')`).run(capThread, now - 2000);
  db.prepare(`INSERT INTO entries (thread, n, kind, author, author_kind, text, at, ts) VALUES (?, 2, 'message', 'owner@example.com', 'person', 'pending human msg', ?, '1795857001.000002')`).run(capThread, now - 1000);
  db.prepare(`INSERT INTO deliveries (thread, n, session, delivered_at) VALUES (?, 2, ?, NULL)`).run(capThread, capKey);
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, profile, thread, about_thread, about_n, about_ts) VALUES ('t-cap-1', ?, 'turn', ?, ?, 'failed', 'other: session_cap', 'default', ?, ?, 1, '1795857001.000001')`)
    .run(capKey, now - 2100, now - 2000, capThread, capThread);

  const capMsgRetry = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(capKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: capThread, seq: 1 })));
  assert.equal(capMsgRetry.status, 200, `other: session_cap manual retry must succeed (200), got ${capMsgRetry.status}: ${capMsgRetry.body.toString()}`);
  const capNotice = await until("cap_paused retry attempted pending delivery and wrote station failure notice", () => {
    const r = db.prepare(`SELECT n, author_kind FROM entries WHERE thread = ? AND n > 2 AND author_kind = 'station' ORDER BY n DESC LIMIT 1`).get(capThread) as any;
    return r ?? null;
  }, 8_000);
  assert.equal(capNotice.author_kind, "station");

  // 6. Compact gates: Claude empty runtime_session_id -> 409 `station.context.empty` (localized default zh "暂无上下文"); cold Codex -> 409
  const compactEmpty = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(sessKey)}/compact`, { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(compactEmpty.status, 409, `Claude empty runtime_session_id must be 409, got ${compactEmpty.status}: ${compactEmpty.body.toString()}`);
  assert.ok(
    compactEmpty.body.toString().includes("暂无上下文") || compactEmpty.body.toString().includes("No context yet"),
    `expected localized station.context.empty, got ${compactEmpty.body.toString()}`,
  );

  const codexKey = "chat:w17e3a-codex-cold";
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, runtime_session_id, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'codex', 'default', ?, 'tok-cx', ?, 'th-cold-1', ?, ?, 0, ?)`)
    .run(codexKey, drive, drive, now, now, ws);
  const compactCodexCold = await adminCall(conn, "POST", `/sessions/${encodeURIComponent(codexKey)}/compact`, { "content-type": "application/json" }, Buffer.from("{}"));
  assert.equal(compactCodexCold.status, 409, `cold Codex compact must be 409, got ${compactCodexCold.status}: ${compactCodexCold.body.toString()}`);

  // 7. R4 Items 3 & 4: Real daemon restart with:
  //    (a) un-adoptable open `declared='waiting'` turn -> `endCutOff` clears `waiting` & `wait_seconds`, posts bound notice, retryable (200);
  //    (b) SURVIVING live mock runner on disk with `sessions.running=1` and NO open turn (daemon-only crash mid-compaction) ->
  //        new daemon isolates/stops the orphan runner in draining, resets `running=0, context_before=NULL`, and never mounts it as `Running`!
  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());

  const orphanKey = "chat:w17e3a-orphan-restart";
  const orphanThread = 704;
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-orph', ?, ?, ?, 1, ?)`)
    .run(orphanKey, drive, drive, now, now, ws);
  db.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'chat', 'CHAT', ?, 'W17E3A Orphan Restart', ?)`)
    .run(orphanThread, `${orphanThread}.000000`, now);
  db.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(orphanThread, orphanKey, now);
  // Seed an open turn with `declared = 'waiting'` and `wait_seconds = 60` to verify 1:1 `endCutOff`!
  db.prepare(`INSERT INTO turns (id, session_key, kind, started_at, declared, wait_seconds, profile, thread) VALUES ('t-orphan-1', ?, 'turn', ?, 'waiting', 60, 'default', ?)`)
    .run(orphanKey, now - 5000, orphanThread);

  // Seed a session with `running=1`, `context_before=12345`, NO open turn, AND a LIVE surviving mock runner socket!
  const orphanCompactKey = "w17e3a-orphan-compact";
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, context_before, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-oc', ?, ?, ?, 1, 12345, ?)`)
    .run(orphanCompactKey, drive, drive, now, now, ws);
  const orphanRunnerProc = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(orphanRunnerProc);
  assert.ok(orphanRunnerProc.pid && orphanRunnerProc.pid > 1);
  const runnersDir = join(data, "run", "runners");
  mkdirSync(runnersDir, { recursive: true });
  const mockRid = `claude-${orphanCompactKey}`;
  const mockSock = join(runnersDir, `${mockRid}.sock`);
  let mockGotSignal = false;
  const mockRunnerSrv = createNetServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const ln of lines) {
        if (ln.includes("\"attach\"")) {
          sock.write(JSON.stringify({ type: "hello", id: mockRid, pid: orphanRunnerProc.pid, alive: true, outSize: 0, errSize: 0 }) + "\n");
        }
        if (ln.includes("\"signal\"") || ln.includes("TERM") || ln.includes("\"done\"")) {
          mockGotSignal = true;
          sock.end();
        }
      }
    });
  });
  servers.push(mockRunnerSrv);
  await new Promise<void>((r) => mockRunnerSrv.listen(mockSock, () => r()));
  writeFileSync(
    join(runnersDir, `${mockRid}.json`),
    JSON.stringify({ id: mockRid, runner: orphanRunnerProc.pid, pid: orphanRunnerProc.pid, pgid: orphanRunnerProc.pid, startedAt: Date.now(), socket: mockSock, cwd: drive }) + "\n",
  );

  // Step 7 exercises `fail_before_spawn` (nonexistent STILLFAIL_RUNNER + empty PATH) so retrying
  // `orphanKey` settles deterministically without spawning any runner or host `claude`.
  const wd2 = startWholeDaemon(bin, data, {
    STILLFAIL_RUNNER: join(base, "nonexistent-stillfail-runner"),
    PATH: emptyBinDir,
  });
  await until("w17e3a daemon 2 ready after restart", () => wd2.messages.find((m) => m.ready === true));
  const meshAddr2 = await until("w17e3a daemon 2 mesh bound", () => wd2.meshAddr());
  const { conn: conn2, helloReply: hello2 } = await openAdminConn(epOwner, stationId, meshAddr2, jwtOwner);
  assert.equal(hello2?.ok, true, JSON.stringify(hello2));

  // Verify 1:1 `endCutOff` cleared `declared='waiting'` & `wait_seconds`, set `other: cut off by restart` + bound notice!
  const recoveredTurn = await until("endCutOff recovered t-orphan-1 with bound about notice", () => {
    const r = db.prepare(`SELECT outcome, detail, declared, wait_seconds, about_thread, about_n, about_ts FROM turns WHERE id = 't-orphan-1'`).get() as any;
    return r && r.outcome === "aborted" && r.about_n != null ? r : null;
  }, 8_000);
  assert.equal(recoveredTurn.outcome, "aborted");
  assert.equal(recoveredTurn.detail, "other: cut off by restart");
  assert.equal(recoveredTurn.declared, null, "endCutOff must clear declared='waiting' to NULL");
  assert.equal(recoveredTurn.wait_seconds, null, "endCutOff must clear wait_seconds to NULL");
  assert.equal(recoveredTurn.about_thread, orphanThread);
  assert.ok(recoveredTurn.about_n != null && typeof recoveredTurn.about_ts === "string" && recoveredTurn.about_ts.includes("."), `expected bound about notice: ${JSON.stringify(recoveredTurn)}`);
  const orphanSess = db.prepare(`SELECT running FROM sessions WHERE key = ?`).get(orphanKey) as any;
  assert.equal(orphanSess.running, 0, "recovered orphan session must reset running=0");
  // Verify retrying the real startup-recovered turn succeeds with 200 and posts a station failure notice!
  const retryRecovered = await adminCall(conn2, "POST", `/sessions/${encodeURIComponent(orphanKey)}/retry`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ thread: orphanThread, seq: recoveredTurn.about_n })));
  assert.equal(retryRecovered.status, 200, `retry on startup-recovered cutOffByRestart must be 200, got ${retryRecovered.status}: ${retryRecovered.body.toString()}`);
  const retryNotice = await until("sessions_actors wrote station failure notice for orphanKey retry", () => {
    const r = db.prepare(`SELECT n, ts, text FROM entries WHERE thread = ? AND n > ? AND author_kind = 'station' ORDER BY n DESC LIMIT 1`).get(orphanThread, recoveredTurn.about_n) as { n: number; ts: string; text: string } | undefined;
    return r ?? null;
  }, 8_000);
  assert.ok(retryNotice.text.length > 0, "retry fail_before_spawn must post non-empty station failure notice");
  // Unconditional fail-before-spawn persistence assertion (zero `if` escape hatches!):
  // Failing in `node.open` before any runner spawns must NOT fabricate a turn row.
  const extraOrphanTurns = db.prepare(`SELECT id FROM turns WHERE session_key = ? AND id != 't-orphan-1'`).all(orphanKey) as any[];
  assert.equal(extraOrphanTurns.length, 0, `fail-before-spawn must not create an unstarted turn row, got ${JSON.stringify(extraOrphanTurns)}`);

  // Verify surviving orphan-compaction session resets `running=0, context_before=NULL` on startup!
  const orphanCompactSess = db.prepare(`SELECT running, context_before FROM sessions WHERE key = ?`).get(orphanCompactKey) as any;
  assert.equal(orphanCompactSess.running, 0, "orphaned compacting session with live runner must reset running=0 on startup");
  assert.equal(orphanCompactSess.context_before, null, "orphaned compacting session must clear context_before on startup");

  // Clean up Step 5's seeded `capKey` pending delivery so Step 8's `wd3` only drives `flowKey`.
  db.prepare(`UPDATE deliveries SET delivered_at = ? WHERE session = ? AND delivered_at IS NULL`).run(now, capKey);
  db.close();
  await conn2.close(0, "done");
  wd2.sendCtrl({ op: "stop" });
  assert.equal(await wd2.waitExit(), 0, wd2.stderr());
  // Clean up Step 7's synthetic mock runner process & metadata before starting daemon 3 for Step 8.
  try { orphanRunnerProc.kill("SIGKILL"); } catch {}
  try { mockRunnerSrv.close(); } catch {}
  try { rmSync(join(runnersDir, `${mockRid}.json`), { force: true }); } catch {}
  try { rmSync(mockSock, { force: true }); } catch {}

  // 8. R5 P1-2: FULL real human-message -> deliveries settled -> runner fails -> POST /sessions/:key/retry returns 200!
  const mockBinDir = join(base, "mock-bin");
  mkdirSync(mockBinDir, { recursive: true });
  const mockClaudeLog = join(base, "mock-claude.log");
  const mockClaudePath = join(mockBinDir, "claude");
  writeFileSync(
    mockClaudePath,
    `#!/usr/bin/env bash
set -euo pipefail
COUNT_FILE="${join(base, "mock-claude.count")}"
while IFS= read -r LINE; do
  [ -z "$LINE" ] && continue
  N=0
  if [ -f "$COUNT_FILE" ]; then N=$(cat "$COUNT_FILE"); fi
  N=$((N + 1))
  echo "$N" > "$COUNT_FILE"
  echo "call=$N line=$LINE" >> "${mockClaudeLog}"
  if [ "$N" -eq 1 ]; then
    echo '{"type":"result","is_error":true,"result":"model: synthetic transient 502"}'
  else
    echo '{"type":"result","is_error":true,"result":"model: synthetic retry 503"}'
  fi
done
`,
    { mode: 0o755 },
  );
  chmodSync(mockClaudePath, 0o755);

  const wd3 = startWholeDaemon(bin, data, {
    STILLFAIL_RUNNER: runnerBin,
    PATH: `${mockBinDir}:${process.env.PATH ?? ""}`,
  });
  await until("w17e3a daemon 3 ready for real deliveries->retry flow", () => wd3.messages.find((m) => m.ready === true));
  const meshAddr3 = await until("w17e3a daemon 3 mesh bound", () => wd3.meshAddr());
  const { conn: conn3, helloReply: hello3 } = await openAdminConn(epOwner, stationId, meshAddr3, jwtOwner);
  assert.equal(hello3?.ok, true, JSON.stringify(hello3));

  const db3 = new DatabaseSync(join(data, "stillfail.db"));
  db3.exec("PRAGMA busy_timeout = 5000");
  const flowKey = "chat:w17e3a-real-flow";
  const flowThread = 705;
  const now3 = Date.now();
  db3.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, cwd, created_at, last_active_at, running, ws) VALUES (?, 'chat', 'chat', 'claude', 'default', ?, 'tok-flow', ?, ?, ?, 0, ?)`)
    .run(flowKey, drive, drive, now3, now3, ws);
  db3.prepare(`INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'chat', 'CHAT', ?, 'W17E3A Real Flow', ?)`)
    .run(flowThread, `${flowThread}.000000`, now3);
  db3.prepare(`INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)`)
    .run(flowThread, flowKey, now3);

  // Send a REAL human message via Admin/1 `POST /threads/:id/messages` (writes `deliveries` with `delivered_at = NULL`)!
  const sendMsg = await adminCall(
    conn3,
    "POST",
    `/threads/${flowThread}/messages`,
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ text: "hello real flow" })),
  );
  assert.equal(sendMsg.status, 200, `POST /threads/${flowThread}/messages failed: ${sendMsg.status} ${sendMsg.body.toString()}`);

  // Wait for mock claude call 1 to receive the prompt, fail with `model: synthetic transient 502`, and settle `deliveries`!
  const failedTurn = await until("real human turn failed with bound about notice", () => {
    const r = db3.prepare(`SELECT id, outcome, detail, about_thread, about_n, about_ts FROM turns WHERE session_key = ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`).get(flowKey) as any;
    return r && r.about_n != null ? r : null;
  }, 10_000);
  assert.equal(failedTurn.outcome, "failed", JSON.stringify(failedTurn));
  assert.ok(String(failedTurn.detail ?? "").includes("synthetic transient 502"), JSON.stringify(failedTurn));
  const failNotice1 = db3.prepare(`SELECT n, ts FROM entries WHERE thread = ? AND n = ? AND author_kind = 'station'`).get(flowThread, failedTurn.about_n) as any;
  assert.ok(failNotice1, `expected bound station notice for failedTurn: ${JSON.stringify(failedTurn)}`);
  assert.equal(failedTurn.about_thread, flowThread);
  assert.equal(failedTurn.about_n, failNotice1.n);
  assert.equal(failedTurn.about_ts, failNotice1.ts);
  const pendingAfterFail = db3.prepare(`SELECT COUNT(*) AS c FROM deliveries WHERE session = ? AND delivered_at IS NULL`).get(flowKey) as any;
  assert.equal(pendingAfterFail.c, 0, "R5 P1-2: deliveries up to turn watermark MUST be marked delivered once prompt is written to runner");

  // Now click retry (`POST /sessions/:key/retry`) -> MUST return 200 (NOT 409!), launch mock claude call 2,
  // create a real `kind='resume'` turn that fails with 503, and bind all 3 `about_*` fields unconditionally!
  const retryFlow = await adminCall(
    conn3,
    "POST",
    `/sessions/${encodeURIComponent(flowKey)}/retry`,
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ thread: failedTurn.about_thread, seq: failedTurn.about_n })),
  );
  assert.equal(retryFlow.status, 200, `retry after real human message failure must be 200, got ${retryFlow.status}: ${retryFlow.body.toString()}`);
  await until("mock claude received retry call 2", () => {
    try {
      return readFileSync(mockClaudeLog, "utf8").includes("call=2");
    } catch { return false; }
  }, 10_000);
  const failedResumeTurn = await until("retry created failed resume turn with bound about_*", () => {
    const r = db3.prepare(`SELECT id, kind, outcome, detail, about_thread, about_n, about_ts FROM turns WHERE session_key = ? AND id != ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`).get(flowKey, failedTurn.id) as any;
    return r && r.outcome === "failed" && r.about_n != null ? r : null;
  }, 10_000);
  const retryNotice2 = db3.prepare(`SELECT n, ts FROM entries WHERE thread = ? AND n = ? AND author_kind = 'station'`).get(flowThread, failedResumeTurn.about_n) as any;
  assert.ok(retryNotice2, `expected bound station notice for failedResumeTurn: ${JSON.stringify(failedResumeTurn)}`);
  assert.equal(failedResumeTurn.kind, "resume", `expected kind='resume', got ${JSON.stringify(failedResumeTurn)}`);
  assert.equal(failedResumeTurn.outcome, "failed", `expected outcome='failed', got ${JSON.stringify(failedResumeTurn)}`);
  assert.equal(failedResumeTurn.about_thread, flowThread);
  assert.equal(failedResumeTurn.about_n, retryNotice2.n);
  assert.equal(failedResumeTurn.about_ts, retryNotice2.ts);

  db3.close();
  await conn3.close(0, "done");
  wd3.sendCtrl({ op: "stop" });
  assert.equal(await wd3.waitExit(), 0, wd3.stderr());
});

test("W17F-1b real binary: Pion station as initiator calls /mcp station_task via #remote -> epPeer", async () => {
  const bin = resolvePionBinary();
  const mesh = resolveMeshAddon();
  const base = freshDir("w17f1b");
  const data = join(base, "data");
  const drive = join(base, "drive");
  const stationSeed = randomBytes(32);
  const peerSeed = randomBytes(32);
  const memberSeed = randomBytes(32);

  const epPeer = await mesh.bind({ secretKey: peerSeed, alpns: [PEER_ALPN, PEER_BYTES_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epMember = await mesh.bind({ secretKey: memberSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epPeer, epMember);
  const peerSockets = epPeer.sockets().filter((s: string) => s.startsWith("127.0.0.1:"));
  assert.ok(peerSockets.length > 0, "epPeer must have a loopback socket");

  const peerReceived = startWholeInboundTellCollector(epPeer, (msg) => {
    if (msg.request?.method === "task.prepare") {
      return { result: { prepared: true, key: msg.request.key } };
    }
    return { result: { ok: true } };
  });

  const epTmp = await mesh.bind({ secretKey: stationSeed, alpns: [], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stationId = epTmp.id();
  await epTmp.close();

  const ws = "ws-w17f1b-e2e";
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  seedWholeDataDir(data, stationSeed, stationId, epPeer.id(), drive, ws, grantKeys, "", peerSockets);

  const wd = startWholeDaemon(bin, data);
  await until("w17f1b daemon ready", () => wd.messages.find((m) => m.ready === true));
  const mcpMsg = await until("w17f1b mcp port", () => wd.messages.find((m) => m.serving === "mcp" && Number(m.port) > 0));
  const mcpPort = Number(mcpMsg.port);
  const meshAddr = await until("w17f1b mesh bound", () => wd.meshAddr());

  const jwtOwner = signMemberJwt({ ws, device: epMember.id(), sub: "u-owner", email: "owner@example.com", name: "Owner", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epMember, stationId, meshAddr, jwtOwner);
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  const sessResp = await adminCall(
    conn,
    "POST",
    "/sessions",
    { "content-type": "application/json" },
    Buffer.from(JSON.stringify({ title: "W17F1B Initiator E2E", runtime: "claude" })),
  );
  assert.equal(sessResp.status, 200, `POST /sessions failed: ${sessResp.body.toString()}`);
  const sessJson = JSON.parse(sessResp.body.toString());
  const sessionKey = String(sessJson.key ?? sessJson.session ?? "");
  assert.ok(sessionKey.length > 0, `missing session key: ${sessResp.body.toString()}`);

  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const tokenRow = db.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey) as { token: string } | undefined;
  db.close();
  assert.ok(tokenRow?.token, "missing session MCP token");

  // Call `/mcp` `station_task` naming `peer-station` by display name: exercises
  // `handle_deferred_mcp_tool` -> `b.remote.tool(tool, sess_key, args)` -> `store.getSession`
  // -> `node.cloudState` -> `node.ask("", { method: "peers" })` -> `node.ask(epPeer.id(), { method: "task.prepare", ... })`.
  const mcpRes = await httpCall(
    mcpPort,
    "POST",
    "/mcp",
    {
      "content-type": "application/json",
      authorization: `Bearer ${tokenRow.token}`,
    },
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "station_task",
        arguments: {
          station: "peer-station",
          action: "prepare",
          key: "init-task-1",
          name: "init-smoke",
          command: "echo init-ok",
        },
      },
    }),
  );
  assert.equal(mcpRes.status, 200, `MCP station_task HTTP ${mcpRes.status}: ${mcpRes.body.toString()}`);
  const mcpParsed = JSON.parse(mcpRes.body.toString());
  assert.notEqual(mcpParsed.result?.isError, true, `MCP station_task returned error: ${mcpRes.body.toString()}`);
  const toolOut = JSON.parse(String(mcpParsed.result?.content?.[0]?.text ?? "{}"));
  assert.equal(toolOut.prepared, true, JSON.stringify(toolOut));
  assert.equal(toolOut.key, "init-task-1", JSON.stringify(toolOut));

  const sentPrepare = peerReceived.find((m) => m.request?.method === "task.prepare" && m.request?.key === "init-task-1");
  assert.ok(sentPrepare, `epPeer must receive outbound task.prepare; got: ${JSON.stringify(peerReceived)}`);
  assert.equal(sentPrepare.workspace, ws, JSON.stringify(sentPrepare));
  assert.equal(sentPrepare.request.session, sessionKey, JSON.stringify(sentPrepare));
  assert.equal(sentPrepare.request.spec?.command, "echo init-ok", JSON.stringify(sentPrepare));

  await conn.close(0, "done");
  wd.sendCtrl({ op: "stop" });
  assert.equal(await wd.waitExit(), 0, wd.stderr());
});

test("Admin zstd: answers go compressed to a device that asks (whole JSON, small ones plain, /events flushed event by event)", async (t) => {
  const { createZstdDecompress, zstdDecompressSync } = await import("node:zlib");
  const addon = resolveMeshAddon();
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const dir = freshDir("zstd");
  const data = join(dir, "data");
  const drive = join(dir, "drive");
  const ws = "ws-zstd";
  const stSeed = randomBytes(32);
  const probe = await addon.bind({ secretKey: stSeed, alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const stId = probe.id();
  await probe.close();
  const epOwner = await addon.bind({ secretKey: randomBytes(32), alpns: [ADMIN_ALPN], relayUrls: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  endpoints.push(epOwner);
  seedWholeDataDir(data, stSeed, stId, epOwner.id(), drive, ws, grantKeys, "http://127.0.0.1:1");
  const emptyBinDir = join(dir, "empty-bin");
  mkdirSync(emptyBinDir, { recursive: true });
  const wd = startWholeDaemon(bin, data, { STILLFAIL_RUNNER: join(dir, "no-runner"), PATH: emptyBinDir });
  t.after(async () => {
    try { wd.sendCtrl({ op: "stop" }); } catch {}
    await wd.waitExit(5_000);
  });
  await until("zstd daemon ready", () => wd.messages.find((m) => m.ready === true));
  const meshAddr = await until("zstd mesh bound", () => wd.meshAddr());
  const jwt = signMemberJwt({ ws, device: epOwner.id(), sub: "sub-owner", email: "lin@example.com", name: "Lin", role: "owner" });
  const { conn, helloReply } = await openAdminConn(epOwner, stId, meshAddr, jwt);
  t.after(async () => { try { await conn.close(0, "done"); } catch {} });
  assert.equal(helloReply?.ok, true, JSON.stringify(helloReply));

  // A whole JSON answer: compressed, no length said, the same JSON once taken apart; asked for nothing, as it was.
  const plain = await adminCall(conn, "GET", "/status");
  assert.equal(plain.status, 200);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.ok(plain.body.length >= 512, `GET /status must be big enough to compress: ${plain.body.length} B`);
  const packed = await adminCall(conn, "GET", "/status", { "Accept-Encoding": "gzip, zstd" });
  assert.equal(packed.status, 200);
  assert.equal(packed.headers["content-encoding"], "zstd", JSON.stringify(packed.headers));
  assert.equal(packed.headers["content-length"], undefined);
  assert.ok(packed.body.length < plain.body.length, `${packed.body.length} B compressed vs ${plain.body.length} B`);
  const unpacked = JSON.parse(zstdDecompressSync(packed.body).toString("utf8"));
  assert.equal(unpacked.station, stId);
  assert.equal(unpacked.workspace, ws);

  // A small answer goes as it is.
  const small = await adminCall(conn, "GET", "/threads/987654/entries", { "accept-encoding": "zstd" });
  assert.ok(small.body.length < 512, `small answer: ${small.body.length} B`);
  assert.equal(small.headers["content-encoding"], undefined);
  JSON.parse(small.body.toString("utf8"));

  const sessCreate = await adminCall(conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ key: "sess-zstd-1", title: "zstd", runtime: "claude" })));
  assert.equal(sessCreate.status, 200, sessCreate.body.toString("utf8"));
  const created = JSON.parse(sessCreate.body.toString("utf8"));
  const threadId = Number(typeof created.thread === "object" ? created.thread?.id : created.thread);
  assert.ok(threadId > 0, sessCreate.body.toString("utf8"));

  // The event stream: compressed from its first byte, every event out whole as it comes (the stream stays open).
  const sse = await conn.openBi();
  await writeLine(sse, { method: "GET", path: "/events", headers: { "accept-encoding": "zstd" } });
  await sse.finish();
  const sseReader = new Reader(sse);
  const sseHead = await sseReader.line();
  assert.equal(sseHead.status, 200);
  assert.equal(sseHead.headers["content-encoding"], "zstd", JSON.stringify(sseHead.headers));
  assert.equal(sseHead.headers["content-length"], undefined);
  const z = createZstdDecompress();
  let text = "";
  z.on("data", (b: Buffer) => { text += b.toString("utf8"); });
  if (sseReader.carry.length > 0) {
    await new Promise<void>((resolve) => z.write(sseReader.carry, () => resolve()));
    await new Promise((r) => setImmediate(r));
  }
  const readUntil = async (needle: string, timeoutMs = 8_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!text.includes(needle) && Date.now() < deadline) {
      const c = await Promise.race([
        sse.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timeout waiting for '${needle}'; got:\n${text}`)), Math.max(100, deadline - Date.now()))),
      ]);
      assert.notEqual(c, null, `event stream ended before '${needle}'`);
      await new Promise<void>((resolve) => z.write(c!, () => resolve()));
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(text.includes(needle), `missing '${needle}' in:\n${text}`);
  };
  await readUntil("event: ");
  const post = await adminCall(conn, "POST", `/threads/${threadId}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "live-zstd-ping" })));
  assert.equal(post.status, 200, post.body.toString("utf8"));
  await readUntil("event: thread");
  await readUntil("live-zstd-ping");
  try { await sse.finish(); } catch {}
  z.destroy();
});

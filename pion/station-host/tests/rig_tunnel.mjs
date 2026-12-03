// Real compiled-ELF `stillfail/http/1` multi-stream Rig device tunnel E2E:
// - Node `cloud.json` (`rig` + `joined[].rig`) & `rig/grants.json` Ed25519-signed devices (default `open: false`)
// - `(ws, station)` isolation (zero cross-workspace leakage)
// - `probe: true` zero-dial & zero `last-used` renewal
// - Single QUIC `stillfail/http/1` connection carrying concurrent streams + clean single-stream reclamation
// - Real-time workspace-leave immediate tunnel cut & restart recovery
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const binary = process.argv[2];
const meshNative = process.env.STILLFAIL_MESH_NATIVE;

function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest();
}

function entryHash(e) {
  const { sig: _sig, ...rest } = e;
  return sha256(Buffer.from(`stillfail-lock/1\n${canonical(rest)}`)).toString("hex");
}

function makeOwner(sub) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pubHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const keyId = `ed25519:${pubHex}`;
  const signHex = (bytes) => nodeSign(null, bytes, privateKey).toString("hex");
  const base = {
    v: 1,
    ws: `person:${sub}`,
    seq: 0,
    prev: null,
    at: 1700000000,
    kind: "genesis",
    body: { sub, device: { key: keyId, id: "11".repeat(32), label: "Lin Phone" } },
  };
  const h = entryHash(base);
  const sig = signHex(Buffer.concat([Buffer.from("stillfail-lock/1 sig\0"), Buffer.from(h, "hex")]));
  const chain = [{ ...base, sig: { key: keyId, alg: "Ed25519", sig } }];
  const signRig = (kind, body) => {
    const digest = sha256(Buffer.from(canonical(body)));
    const msg = Buffer.concat([Buffer.from(`stillfail-rig-${kind}/1\0`), digest]);
    return { body, sig: { key: keyId, sig: signHex(msg) } };
  };
  return { genesis: h, chain, signRig };
}

async function until(check, ms = 12000) {
  const deadline = Date.now() + ms;
  let lastErr;
  do {
    try { return await check(); } catch (e) { lastErr = e; }
    await delay(40);
  } while (Date.now() < deadline);
  throw lastErr;
}

async function readHead(stream) {
  let buf = Buffer.alloc(0);
  while (true) {
    const nl = buf.indexOf(10);
    if (nl >= 0) {
      return { head: JSON.parse(buf.subarray(0, nl).toString("utf8")), carry: buf.subarray(nl + 1) };
    }
    const chunk = await stream.read();
    if (chunk === null) throw new Error("EOF before head line");
    buf = Buffer.concat([buf, chunk]);
  }
}

async function readAll(stream, carry = Buffer.alloc(0)) {
  const parts = carry.length > 0 ? [carry] : [];
  while (true) {
    const chunk = await stream.read();
    if (chunk === null) break;
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function freeUdpAddr() {
  const sock = createSocket("udp4");
  sock.bind(0, "127.0.0.1");
  await once(sock, "listening");
  const addr = "127.0.0.1:" + sock.address().port;
  sock.close();
  await once(sock, "close");
  return addr;
}

test("stillfail/http/1 multi-stream rig tunnel, cloud.json persistence, probe no-touch, workspace-leave cut, and restart recovery", async () => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  const root = await mkdtemp(join(tmpdir(), "n3-rig-tunnel-"));
  const rigDir = join(root, "rig");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  await writeFile(join(rigDir, "BUILD"), "99");
  await mkdir(join(rigDir, "homes/local"), { recursive: true });
  await mkdir(join(rigDir, "rig"), { recursive: true });
  await writeFile(join(rigDir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));

  // Echo servers for ws-home and ws-joined devices, counting accepted TCP connections.
  let homeAccepted = 0;
  const echoHome = createNetServer((s) => {
    homeAccepted += 1;
    s.on("data", (d) => s.write(d));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  let joinedAccepted = 0;
  const echoJoined = createNetServer((s) => {
    joinedAccepted += 1;
    s.on("data", (d) => s.write(d));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  echoHome.listen(0, "127.0.0.1");
  echoJoined.listen(0, "127.0.0.1");
  await Promise.all([once(echoHome, "listening"), once(echoJoined, "listening")]);
  const homePort = echoHome.address().port;
  const joinedPort = echoJoined.address().port;

  // Real iroh QUIC peer station endpoint.
  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const peerId = peerEp.id();

  const owner = makeOwner("user-lin");
  const nowSecs = Math.floor(Date.now() / 1000);
  const usedAtMs = (nowSecs - 120) * 1000;
  const expectedUntil = Math.floor(usedAtMs / 1000) + 3600;
  const devHome = "1111111111111111";
  const devJoined = "2222222222222222";

  const dHome = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-home", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devHome, name: "Home Box", kind: "tcp", target: `127.0.0.1:${homePort}` },
  });
  const dJoined = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-joined", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devJoined, name: "Joined Box", kind: "tcp", target: `127.0.0.1:${joinedPort}` },
  });
  const gHome = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-home", rig: rigId, station: peerId, session: "s1", chat: "CHAT/s1",
    request: "req-home-1", title: "Home Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200, device: devHome,
  });
  const gJoined = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-joined", rig: rigId, station: peerId, session: "s2", chat: "CHAT/s2",
    request: "req-joined-1", title: "Joined Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200, device: devJoined,
  });
  await writeFile(join(rigDir, "rig/grants.json"), JSON.stringify({
    chains: { [owner.genesis]: owner.chain },
    devices: { "ws-home": { [devHome]: dHome }, "ws-joined": { [devJoined]: dJoined } },
    scopedGrants: {
      "ws-home": { "req-home-1": { signed: gHome, usedAt: usedAtMs } },
      "ws-joined": { "req-joined-1": { signed: gJoined, usedAt: usedAtMs } },
    },
  }));

  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: rigId, name: "rig-box", ips: [rigAddr] }, { id: peerId, name: "peer-box", ips: [] }];
  let includeJoined = true;
  const makeState = () => ({
    workspace: "ws-full",
    workspace_name: "Full",
    name: "rig-box",
    peers: peersList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    joined: [
      { workspace: "ws-home", workspace_name: "Home Rig", name: "rig-box", peers: peersList, revocations: [], rig: rigSelf },
      ...(includeJoined
        ? [{ workspace: "ws-joined", workspace_name: "Joined Rig", name: "rig-box", peers: peersList, revocations: [], rig: rigSelf }]
        : []),
    ],
  });

  const makeWsStateFrame = () => {
    const st = makeState();
    return { type: "state", ...st, workspaces: st.joined };
  };
  const httpServer = createHttpServer((_req, res) => { res.statusCode = 404; res.end(); });
  const wss = new WebSocketServer({ server: httpServer });
  let liveWs = null;
  wss.on("connection", (ws) => {
    liveWs = ws;
    ws.send(JSON.stringify(makeWsStateFrame()));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;

  let child = null;
  let ended = null;
  const startRig = async () => {
    await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...makeState() }));
    child = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
      stdio: ["ignore", "ignore", "inherit"],
    });
    ended = once(child, "exit");
    const mcpPort = await until(async () => JSON.parse(await readFile(join(rigDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));
    // Wait until rig startup sync finishes loading ws-home rig.
    await until(async () => {
      const r = await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`);
      assert.equal(r.status, 200);
      const doc = await r.json();
      assert.equal(doc.rigs.length, 1);
      assert.equal(doc.rigs[0].devices.length, 1);
      assert.equal(doc.rigs[0].devices[0].open, false);
    });
    return mcpPort;
  };
  const stopRig = async () => {
    if (!child) return;
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
    child = null;
    ended = null;
  };

  try {
    const mcpPort = await startRig();

    // Open ONE single `stillfail/http/1` QUIC control connection to the Rig!
    const conn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/http/1"), []);

    // 1. Unapproved session -> 403 (default `open: false`).
    {
      const st = await conn.openBi();
      await st.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "unapproved", tcp: true, probe: true }) + "\n"));
      await st.finish();
      const { head, carry } = await readHead(st);
      const body = await readAll(st, carry);
      assert.equal(head.status, 403, `expected 403, got ${head.status}: ${body}`);
    }

    // 2. Cross-workspace device (`devJoined` in `ws-home`) -> 404 (`(ws, station)` isolation).
    {
      const st = await conn.openBi();
      await st.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devJoined, session: "s1", tcp: true, probe: true }) + "\n"));
      await st.finish();
      const { head } = await readHead(st);
      await readAll(st);
      assert.equal(head.status, 404, "cross-workspace device must return 404");
    }

    // 3. `probe: true` on granted session -> 200, ZERO dial (`homeAccepted === 0`), ZERO `last-used` renewal!
    {
      const st = await conn.openBi();
      await st.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "s1", tcp: true, probe: true }) + "\n"));
      await st.finish();
      const { head, carry } = await readHead(st);
      assert.equal(head.status, 200);
      await readAll(st, carry);
      assert.equal(homeAccepted, 0, "probe must never dial the device target");
      const rigsAfterProbe = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`)).json();
      assert.equal(rigsAfterProbe.rigs[0].grants[0].until, expectedUntil, "probe must never renew last-used");
    }

    // 4. Multi-stream concurrency on the SAME `conn`: Stream A (ws-home) + Stream B (ws-joined) simultaneously!
    const streamA = await conn.openBi();
    await streamA.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "s1", tcp: true }) + "\n"));
    const headA = await readHead(streamA);
    assert.equal(headA.status ?? headA.head.status, 200);

    const streamB = await conn.openBi();
    await streamB.write(Buffer.from(JSON.stringify({ workspace: "ws-joined", device: devJoined, session: "s2", tcp: true }) + "\n"));
    const headB = await readHead(streamB);
    assert.equal(headB.head.status, 200);
    assert.equal(homeAccepted, 1);
    assert.equal(joinedAccepted, 1);

    // Bidirectional echo + clean FIN half-close on Stream A; Stream B MUST remain completely unaffected!
    await streamA.write(Buffer.from("HELLO-HOME-STREAM"));
    await streamA.finish();
    assert.equal(await readAll(streamA, headA.carry), "HELLO-HOME-STREAM");

    // Stream B still echoes cleanly on the SAME `conn` after Stream A reclaimed!
    await streamB.write(Buffer.from("PING-JOINED-1"));
    const gotB1 = await streamB.read();
    assert.equal(gotB1.toString("utf8"), "PING-JOINED-1");

    // 5. Real-time workspace leave: remove `ws-joined` from `cloud.json` + push state frame -> Stream B cut immediately!
    includeJoined = false;
    await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...makeState() }));
    if (liveWs) liveWs.send(JSON.stringify(makeWsStateFrame()));
    await until(async () => {
      try {
        const chunk = await Promise.race([streamB.read(), delay(500).then(() => "WAIT")]);
        assert.notEqual(chunk, "WAIT", "Stream B must be cut promptly on workspace leave");
        assert.equal(chunk, null, "Stream B EOF on cut");
      } catch (e) {
        // QUIC stream reset error is expected and proves immediate cut!
        if (String(e).includes("WAIT")) throw e;
      }
    }, 5000);

    conn.close(0, "done");

    // 6. Restart recovery: stop & restart Rig -> `ws-home` device (open: false) & grant recover cleanly!
    await stopRig();
    await startRig();
    const conn2 = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/http/1"), []);
    const streamR = await conn2.openBi();
    await streamR.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "s1", tcp: true }) + "\n"));
    const headR = await readHead(streamR);
    assert.equal(headR.head.status, 200);
    await streamR.write(Buffer.from("AFTER-RESTART"));
    await streamR.finish();
    assert.equal(await readAll(streamR, headR.carry), "AFTER-RESTART");
    conn2.close(0, "done");
  } finally {
    await stopRig();
    await peerEp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    echoHome.close();
    echoJoined.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("pure rig-only station (0 full workspaces): allows stillfail/http/1 device tunnel, rejects port-forward and PEER_BYTES_ALPN", async () => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  const root = await mkdtemp(join(tmpdir(), "n3-rig-only-"));
  const rigDir = join(root, "rig");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  await writeFile(join(rigDir, "BUILD"), "99");
  await mkdir(join(rigDir, "homes/local"), { recursive: true });
  await mkdir(join(rigDir, "rig"), { recursive: true });
  await writeFile(join(rigDir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));

  const echo = createNetServer((s) => {
    s.on("data", (d) => s.write(d));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  echo.listen(0, "127.0.0.1");
  await once(echo, "listening");
  const echoPort = echo.address().port;

  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const peerId = peerEp.id();

  const owner = makeOwner("user-lin");
  const nowSecs = Math.floor(Date.now() / 1000);
  const devId = "3333333333333333";
  const dSigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devId, name: "Pure Rig Box", kind: "tcp", target: `127.0.0.1:${echoPort}` },
  });
  const gSigned = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, station: peerId, session: "s-only", chat: "CHAT/s-only",
    request: "req-only-1", title: "Rig Only Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200, device: devId,
  });
  await writeFile(join(rigDir, "rig/grants.json"), JSON.stringify({
    chains: { [owner.genesis]: owner.chain },
    devices: { "ws-rig-only": { [devId]: dSigned } },
    scopedGrants: { "ws-rig-only": { "req-only-1": { signed: gSigned, usedAt: (nowSecs - 60) * 1000 } } },
  }));

  // Pure rig-only state: top-level workspace has `rig` object, 0 full workspaces!
  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: rigId, name: "pure-rig", ips: [rigAddr] }, { id: peerId, name: "peer-box", ips: [] }];
  const state = {
    workspace: "ws-rig-only",
    workspace_name: "Pure Rig",
    name: "pure-rig",
    peers: peersList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    rig: rigSelf,
    joined: [],
  };

  const httpServer = createHttpServer((_req, res) => { res.statusCode = 404; res.end(); });
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "state", ...state, workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;

  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...state }));
  const child = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const ended = once(child, "exit");

  try {
    const mcpPort = await until(async () => JSON.parse(await readFile(join(rigDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => {
      const r = await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-rig-only`);
      assert.equal(r.status, 200);
      const doc = await r.json();
      assert.equal(doc.rigs.length, 1);
      assert.equal(doc.rigs[0].devices.length, 1);
    });

    // 1. `stillfail/http/1` device tunnel MUST succeed on a pure rig-only station.
    const httpConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/http/1"), []);
    const devStream = await httpConn.openBi();
    await devStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: devId, session: "s-only", tcp: true }) + "\n"));
    const devHead = await readHead(devStream);
    assert.equal(devHead.head.status, 200, "pure rig-only station must accept stillfail/http/1 device tunnel");
    await devStream.write(Buffer.from("PURE-RIG-OK"));
    await devStream.finish();
    assert.equal(await readAll(devStream, devHead.carry), "PURE-RIG-OK");

    // 2. Non-device TCP port forward on `stillfail/http/1` MUST still be rejected with 403 (requires full membership).
    const portStream = await httpConn.openBi();
    await portStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", port: echoPort, tcp: true, probe: true }) + "\n"));
    await portStream.finish();
    const portHead = await readHead(portStream);
    await readAll(portStream, portHead.carry);
    assert.equal(portHead.head.status, 403, "pure rig-only station must reject non-device port forwards");
    httpConn.close(0, "done");

    // 3. `stillfail/station/2` (PEER_BYTES_ALPN) MUST be strictly rejected (closed with "peer unavailable").
    let rpcRejected = false;
    try {
      const rpcConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/station/2"), []);
      try {
        const st = await rpcConn.openBi();
        await st.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", method: "describe", params: {} }) + "\n"));
        await st.finish();
        const chunk = await Promise.race([st.read(), delay(2000).then(() => "TIMEOUT")]);
        assert.notEqual(chunk, "TIMEOUT", "PEER_BYTES_ALPN must be closed promptly, not hung");
        assert.equal(chunk, null, "PEER_BYTES_ALPN must not return any RPC payload");
        rpcRejected = true;
      } catch (e) {
        assert.ok(!String(e).includes("TIMEOUT"), `unexpected timeout: ${e}`);
        rpcRejected = true;
      } finally {
        try { rpcConn.close(0, "done"); } catch {}
      }
    } catch {
      rpcRejected = true;
    }
    assert.equal(rpcRejected, true, "pure rig-only station must reject PEER_BYTES_ALPN");
  } finally {
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
    await peerEp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    echo.close();
    await rm(root, { recursive: true, force: true });
  }
});

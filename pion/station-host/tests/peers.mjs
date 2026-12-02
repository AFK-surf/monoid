// Two compiled hosts share a control plane and describe each other over local
// iroh. Only the QUIC response carries the other station's build number.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const { WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const binary = process.argv[2];

async function until(check) {
  const deadline = Date.now() + 12000;
  let reason;
  do {
    try { return await check(); } catch (e) { reason = e; }
    await delay(40);
  } while (Date.now() < deadline);
  throw reason;
}

test("station_list describes an admitted peer over QUIC and loses it after shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "n3-peer-"));
  const server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const sockets = new WebSocketServer({ server });
  const live = new Set();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const peers = [];
    for (const [name, build] of [["alpha", "41"], ["beta", "42"]]) {
      const dir = join(root, name);
      const id = execFileSync(binary, ["id", "--data", dir], { encoding: "utf8" }).trim();
      const socket = createSocket("udp4");
      socket.bind(0, "127.0.0.1");
      await once(socket, "listening");
      const addr = "127.0.0.1:" + socket.address().port;
      socket.close();
      await once(socket, "close");
      await writeFile(join(dir, "BUILD"), build);
      await mkdir(join(dir, "homes/local"), { recursive: true });
      await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
      peers.push({ id, name, ips: [addr], dir });
    }
    const rows = peers.map(({ id, name, ips }) => ({ id, name, ips }));
    const place = (peer) => ({ workspace: "team", workspace_name: "Team", name: peer.name, peers: rows, relay_urls: [], relay_url: "", revocations: [], grant_keys: null });
    sockets.on("connection", (ws, req) => {
      const peer = peers.find((p) => p.id === req.headers["x-stillfail-station"]);
      if (!peer) return ws.close();
      ws.send(JSON.stringify({ type: "state", ...place(peer) }));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
    });
    for (const p of peers) {
      await writeFile(join(p.dir, "mesh/cloud.json"), JSON.stringify({ origin, station: p.id, ...place(p) }));
      p.child = spawn(binary, ["run", "--data", p.dir, "--app", p.dir], {
        env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: p.ips[0] },
        stdio: ["ignore", "ignore", "inherit"],
      });
      live.add(p);
      p.ended = once(p.child, "exit");
      p.ended.then(() => live.delete(p));
      p.port = await until(async () => JSON.parse(await readFile(join(p.dir, "run/mcp.json"))).port);
      await until(async () => assert.equal(JSON.parse(await readFile(join(p.dir, "run/presence.json"))).online, true));
    }
    const [alpha, beta] = peers;
    async function request(path, body, token) {
      const reply = await fetch("http://127.0.0.1:" + alpha.port + path, {
        method: "POST", signal: AbortSignal.timeout(8000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(reply.status, 200);
      return reply.json();
    }
    await request("/admin-api/sessions", { title: "Peer test", runtime: "claude", profile: "local" });
    const db = new DatabaseSync(join(alpha.dir, "stillfail.db"));
    let token;
    try { ({ token } = db.prepare("SELECT token FROM sessions LIMIT 1").get()); } finally { db.close(); }
    const describe = async () => (await request("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 1,
      params: { name: "station_list", arguments: { station: "beta" } } }, token)).result;
    await until(async () => {
      const result = await describe();
      assert.ok(!result.isError, result.content[0].text);
      const station = JSON.parse(result.content[0].text);
      assert.equal(station.id, beta.id);
      assert.equal(station.version, "0.1.42");
    });
    await until(async () => {
      const { result } = await request("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 2,
        params: { name: "search", arguments: { query: "Peer test", kinds: ["chat"] } } }, token);
      assert.ok(!result.isError, result.content[0].text);
      assert.match(result.content[0].text, /Peer test/);
    });
    beta.child.kill("SIGTERM");
    assert.deepEqual(await beta.ended, [0, null]);
    assert.equal((await describe()).isError, true);
  } finally {
    const children = [...live];
    for (const p of children) p.child.kill("SIGTERM");
    const deadline = setTimeout(() => { for (const p of live) p.child.kill("SIGKILL"); }, 5000);
    const exits = await Promise.all(children.map((p) => p.ended));
    clearTimeout(deadline);
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.close();
    await rm(root, { recursive: true, force: true });
    for (const status of exits) assert.deepEqual(status, [0, null]);
  }
});

test("SIGTERM exits promptly while cloud HTTP requests hang", async () => {
  const root = await mkdtemp(join(tmpdir(), "n3-http-cancel-"));
  const stalled = new Set();
  let seenHttp;
  const httpSeen = new Promise((resolve) => { seenHttp = resolve; });
  const server = createServer((req, _res) => {
    stalled.add(req.socket);
    req.socket.once("close", () => stalled.delete(req.socket));
    seenHttp(req.url);
  });
  const sockets = new WebSocketServer({ server });
  let child;
  let ended;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const dir = join(root, "alpha");
    const id = execFileSync(binary, ["id", "--data", dir], { encoding: "utf8" }).trim();
    const udp = createSocket("udp4");
    udp.bind(0, "127.0.0.1");
    await once(udp, "listening");
    const addr = "127.0.0.1:" + udp.address().port;
    udp.close();
    await once(udp, "close");
    await writeFile(join(dir, "BUILD"), "41");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
    const place = { workspace: "team", workspace_name: "Team", name: "alpha", peers: [{ id, name: "alpha", ips: [addr] }], relay_urls: [], relay_url: "", revocations: [], grant_keys: null };
    sockets.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "state", ...place }));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
    });
    await writeFile(join(dir, "mesh/cloud.json"), JSON.stringify({ origin, station: id, ...place }));
    child = spawn(binary, ["run", "--data", dir, "--app", dir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: addr },
      stdio: ["ignore", "ignore", "inherit"],
    });
    ended = once(child, "exit");
    await until(async () => assert.equal(JSON.parse(await readFile(join(dir, "run/presence.json"))).online, true));
    // Wait until the background release-feed/catalog watcher has an active stalled HTTP request in flight.
    const url = await Promise.race([httpSeen, delay(5000).then(() => { throw new Error("expected cloud HTTP request"); })]);
    assert.match(url, /^\/(releases\/station(?:-beta)?\.json|v1\/models)$/);
    const t0 = Date.now();
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    const status = await ended;
    clearTimeout(killTimer);
    const elapsedMs = Date.now() - t0;
    assert.deepEqual(status, [0, null], `expected clean SIGTERM exit, got ${JSON.stringify(status)} after ${elapsedMs}ms`);
    assert.ok(elapsedMs < 4000, `expected shutdown well below 10s HTTP timeout, took ${elapsedMs}ms`);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await ended;
    }
    for (const sock of stalled) sock.destroy();
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

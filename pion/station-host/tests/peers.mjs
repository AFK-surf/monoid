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

test("peers serve chats, skills, search, load and queued tasks over QUIC", async () => {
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
    const sampleHome = join(root, "home");
    await mkdir(sampleHome);
    await writeFile(join(sampleHome, "reference.txt"), "Peer Search Marker\n");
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
      const profiles = [{ id: "local", runtime: "claude", home: "homes/local" }];
      if (name === "beta") {
        profiles.push({ id: "colab", access: { kind: "service", service: "colab" }, home: "homes/colab" });
        await mkdir(join(dir, "homes/colab"), { recursive: true });
        await writeFile(join(dir, "homes/colab/colab-auth.json"), "{}");
        await mkdir(join(dir, "agent/skills/peer-contract"), { recursive: true });
        await writeFile(join(dir, "agent/skills/peer-contract/SKILL.md"), "---\nname: peer-contract\ndescription: Peer test\n---\nSample peer skill\n");
        await writeFile(join(dir, "agent/skills/peer-contract/reference.md"), "Sample reference file\n");
      }
      await writeFile(join(dir, "config.json"), JSON.stringify({ profiles, acceptAutoChats: name === "beta" }));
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
    const boot = async (p) => {
      p.child = spawn(binary, ["run", "--data", p.dir, "--app", p.dir], {
        env: { ...process.env, HOME: sampleHome, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: p.ips[0] },
        stdio: ["ignore", "ignore", "inherit"],
      });
      live.add(p);
      p.ended = once(p.child, "exit");
      p.ended.then(() => live.delete(p));
      p.port = await until(async () => JSON.parse(await readFile(join(p.dir, "run/mcp.json"))).port);
      await until(async () => assert.equal(JSON.parse(await readFile(join(p.dir, "run/presence.json"))).online, true));
    };
    for (const p of peers) {
      await writeFile(join(p.dir, "mesh/cloud.json"), JSON.stringify({ origin, station: p.id, ...place(p) }));
      await boot(p);
    }
    const [alpha, beta] = peers;
    async function request(path, body, token, host = alpha) {
      const reply = await fetch("http://127.0.0.1:" + host.port + path, {
        method: "POST", signal: AbortSignal.timeout(8000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(reply.status, 200);
      return reply.json();
    }
    await request("/admin-api/sessions", { title: "Peer test", runtime: "claude", profile: "local" });
    await request("/admin-api/sessions", { title: "Remote contract chat", runtime: "claude", profile: "local" }, null, beta);
    await request("/admin-api/sessions", { title: "Empty transcript", runtime: "claude", profile: "local" }, null, beta);
    const transcript = join(beta.dir, "transcripts", "agy");
    await mkdir(transcript, { recursive: true });
    await writeFile(join(transcript, "peer-history.jsonl"), [
      { type: "user", text: "Read the fixture" },
      { type: "thinking", text: "思".repeat(110) },
      { type: "tool", id: "read-1", name: "read_file", args: { path: "fixture.md" }, result: "Found fixture" },
      { type: "assistant", text: "Done" },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const betaDb = new DatabaseSync(join(beta.dir, "stillfail.db"), { timeout: 5000 });
    let betaChat;
    let emptyChat;
    try {
      betaChat = betaDb.prepare("SELECT key,token FROM sessions WHERE title=?").get("Remote contract chat");
      emptyChat = betaDb.prepare("SELECT key FROM sessions WHERE title=?").get("Empty transcript").key;
      betaDb.prepare("UPDATE sessions SET runtime='agy',runtime_session_id='peer-history',model='fixture-model' WHERE key=?").run(betaChat.key);
      const thread = betaDb.prepare("SELECT id FROM threads WHERE home=?").get(betaChat.key).id;
      betaDb.prepare("INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at) VALUES(?,1,'1.000000','message','person','lin@example.com','Peer message marker',1)").run(thread);
      betaDb.prepare("INSERT INTO sessions(key,connect,scope,title,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('chat:other','ember','chat:other','Private other workspace','claude','local',?,'isolated-token',1,1,'other')").run(beta.dir);
      betaDb.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at,home) VALUES('chat','CHAT','9.000000','Private other workspace',1,'chat:other')").run();
    } finally { betaDb.close(); }
    const db = new DatabaseSync(join(alpha.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token;
    try { ({ token } = db.prepare("SELECT token FROM sessions LIMIT 1").get()); } finally { db.close(); }
    const mcpUrl = `http://127.0.0.1:${alpha.port}/mcp`;
    const mcpHttp = (body, auth = token) => fetch(mcpUrl, {
      method: "POST", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: "Bearer " + auth } : {}) },
      body,
    });
    for (const method of ["initialize", "tools/list"]) {
      const response = await mcpHttp(JSON.stringify({ jsonrpc: "2.0", id: 1, method }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/json");
      const { result } = await response.json();
      if (method === "initialize") assert.equal(result.serverInfo.name, "still.fail");
      else assert.ok(result.tools.some((tool) => tool.name === "chat_list"));
    }
    for (const [auth, status] of [[null, 401], [token, 400]]) {
      const response = await mcpHttp("{", auth);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.ok((await response.json()).error);
    }
    const notification = await mcpHttp(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    assert.equal(notification.status, 202);
    assert.equal(notification.headers.get("content-type"), null);
    assert.equal(await notification.text(), "");
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(mcpUrl, { method, signal: AbortSignal.timeout(8000) });
      assert.equal(response.status, 405);
    }
    const mcp = async (name, args) => {
      const response = await request("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 1,
        params: { name, arguments: args } }, token);
      assert.ok(response.result, JSON.stringify(response));
      return response.result;
    };
    const call = async (name, args) => {
      const result = await mcp(name, args);
      assert.ok(!result.isError, result.content[0].text);
      return result.content[0].text;
    };
    const describe = () => mcp("station_list", { station: "beta" });
    await until(async () => {
      const result = await describe();
      assert.ok(!result.isError, result.content[0].text);
      const station = JSON.parse(result.content[0].text);
      assert.equal(station.id, beta.id);
      assert.equal(station.version, "0.1.42");
      assert.equal(station.acceptAutoChats, true);
      assert.ok(station.load.checkedAt > 0);
      assert.ok(station.load.cpus > 0);
      assert.ok(station.load.memory.totalBytes > 0);
      assert.ok(station.load.disk.freeBytes > 0);
      assert.deepEqual(station.sandboxes.find((box) => box.name === "colab-t4"),
        { name: "colab-t4", kind: "colab", gpu: "T4", accounts: 1 });
    });
    const directory = JSON.parse(await call("station_list", {}));
    assert.ok(directory.stations.find((row) => row.id === beta.id).load.checkedAt > 0);
    const colabId = `sandbox:${beta.id}:colab-t4`;
    assert.equal(directory.stations.find((row) => row.id === colabId).accounts, 1);
    assert.equal(JSON.parse(await call("station_list", { station: colabId })).gpu, "T4");
    const list = await call("chat_list", { station: "beta", compact: true });
    assert.match(list, /CHAT\/[^ ]+ "Remote contract chat" \[unclassified\]/);
    assert.doesNotMatch(list, /Private other workspace/);
    assert.match(await call("search", { station: "beta", query: "Remote contract chat", kinds: ["chat"] }), /Remote contract chat/);
    assert.match(await call("search", { station: "beta", query: "Peer Search Marker" }), /reference\.txt/);
    assert.match(await call("skill_read", { station: "beta", name: "peer-contract" }), /Sample peer skill/);
    assert.match(await call("skill_read", { station: "beta", name: "peer-contract", file: "REFERENCE" }), /Sample reference file/);
    const betaLink = `${origin}/o/team/${beta.id}/${encodeURIComponent(betaChat.key)}`;
    assert.match(await call("chat_read", { chat: betaLink }), /Peer message marker/);
    const history = await call("session_history", { chat: betaLink, limit: 4, max_chars: 100 });
    assert.ok(history.startsWith(`Session ${betaChat.key} (agy, fixture-model): entries #1–#4 of 5. Older ones: before=1.`), history);
    assert.match(history, /#1 thinking:\n思{100}… \(10 more characters\)/u);
    assert.match(history, /#2 tool_call read_file:[\s\S]*fixture\.md/);
    assert.match(history, /#3 tool_result:\nFound fixture/);
    assert.match(await call("session_history", { chat: betaLink, before: 1 }), /entries #0–#0 of 5\.[\s\S]*#0 user:\nRead the fixture/);
    assert.match(await call("session_history", { chat: `${betaLink}?history=${encodeURIComponent(betaChat.key)}&entry=1`, limit: 2 }), /entries #1–#2 of 5\./);
    assert.equal(await call("session_history", { chat: `${origin}/o/team/${beta.id}/${encodeURIComponent(emptyChat)}` }), `Session ${emptyChat} has no execution history yet.`);
    const otherLink = `${origin}/o/team/${beta.id}/chat%3Aother`;
    assert.equal((await mcp("chat_read", { chat: otherLink })).isError, true);
    assert.equal((await mcp("session_history", { chat: otherLink })).isError, true);
    assert.equal((await mcp("chat_archive", { chat: otherLink })).isError, true);
    assert.match(await call("chat_archive", { chat: betaLink }), /^Archived /);
    assert.match(await call("chat_archive", { chat: betaLink }), /^Already archived/);

    const fifo = join(beta.dir, "normal-task");
    execFileSync("mkfifo", [fifo]);
    const task = (args) => call("station_task", { station: "beta", ...args }).then(JSON.parse);
    const normal = await task({ action: "run", key: "blocked-normal", name: "Normal task", command: `cat "${fifo}"` });
    assert.equal(normal.job.state, "running");
    assert.ok(normal.job.pgid > 0);
    const smallFifo = join(beta.dir, "small-task");
    execFileSync("mkfifo", [smallFifo]);
    const small = await task({ action: "run", key: "canary-small", name: "Small task", command: `cat "${smallFifo}"`, small: true });
    assert.notEqual(small.job.queued, true);
    await until(async () => {
      const running = await task({ action: "get", key: "canary-small" });
      assert.ok(running.job.pgid > 0);
    });
    const waiting = await task({ action: "run", key: "second-small", name: "Queued small task", command: "printf 'second small task ran\\n'", small: true });
    assert.equal(waiting.job.queued, true);
    assert.equal(waiting.queue.why, "small");
    assert.equal(waiting.queue.place, 1);
    assert.ok(waiting.queue.load.checkedAt > 0);
    const persisted = new DatabaseSync(join(beta.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row = persisted.prepare("SELECT state, queued, screen, small, pgid, ran_at FROM jobs WHERE id=?").get(waiting.job.id);
      assert.equal(row.state, "running");
      assert.equal(row.queued, 1);
      assert.equal(row.small, 1);
      assert.equal(row.pgid, null);
      assert.equal(row.ran_at, null);
    } finally { persisted.close(); }
    beta.child.kill("SIGTERM");
    assert.deepEqual(await beta.ended, [0, null]);
    await boot(beta);
    await until(async () => {
      assert.equal((await task({ action: "get", key: "second-small" })).job.queued, true);
      assert.ok((await task({ action: "get", key: "canary-small" })).job.pgid > 0);
    });
    await writeFile(smallFifo, "");
    await until(async () => {
      const result = await task({ action: "get", key: "second-small" });
      assert.equal(result.job.state, "exited");
      assert.equal(result.job.exitCode, 0);
    });
    const complete = new DatabaseSync(join(beta.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row = complete.prepare("SELECT state, queued, screen, small, ran_at, started_at FROM jobs WHERE id=?").get(waiting.job.id);
      assert.equal(row.state, "exited");
      assert.equal(row.queued, 0);
      assert.equal(row.small, 1);
      assert.equal(row.screen, 0);
      assert.equal(row.ran_at, row.started_at);
      assert.ok(row.ran_at > 0);
    } finally { complete.close(); }
    await writeFile(fifo,"");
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
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    const status = await ended;
    clearTimeout(killTimer);
    assert.deepEqual(status, [0, null], `expected clean SIGTERM exit, got ${JSON.stringify(status)}`);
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

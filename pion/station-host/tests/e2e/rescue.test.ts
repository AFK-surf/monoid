// station_rescue between two hosts of one workspace (rescue/client.ts, trust.ts, jobs/remote.ts `stationRescue`):
// B's machine runs the real `stillfail-rescue` beside its station; B's host binds that rescue's id with its own key in
// `describe` and writes the trust snapshot the rescue admits A by; A learns the binding from station_list, verified
// by B's signature (as Node's `verifyRescueBinding` checks it), and an agent on A calls B's rescue over
// `stillfail/rescue/1` on a connection of its own: `ping`, a refusal while B's station still answers, and a forced
// `exec` with its reason. Under scripts/native.ts run (mesh runner), with the rescue's binary (STILLFAIL_RESCUE_BIN).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { verifyRescueBinding } from "../../../../station/test/support/rescue/binding.ts";
import { makeGrantKeysAndSigner } from "./member-door.ts";
import { children, closers, createMeshPortScanner, given, launch, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();
const rescueBin = process.env.STILLFAIL_RESCUE_BIN ?? "";

async function plane(stateOf: (station: string) => object) {
  const sockets = new Map<WebSocket, string>();
  const server = httpServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}")); });
  const wss = new WebSocketServer({ noServer: true });
  const send = (ws: WebSocket, station: string) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(station) })); };
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    const station = String(req.headers["x-stillfail-station"] ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, station);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      send(ws, station);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { for (const s of sockets.keys()) s.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, push: () => { for (const [ws, st] of sockets) send(ws, st); } };
}

function tool(port: number, token: string, name: string, args: object): Promise<{ text: string; error: boolean }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        if (res.statusCode !== 200) {
          reject(new Error(`POST /mcp (${name}) failed with HTTP ${res.statusCode}: ${raw}`));
          return;
        }
        let j: any;
        try {
          j = JSON.parse(raw);
        } catch (err) {
          reject(new Error(`POST /mcp (${name}) returned invalid JSON (HTTP ${res.statusCode}): ${raw}`, { cause: err }));
          return;
        }
        if (j?.result == null) {
          reject(new Error(`POST /mcp (${name}) missing result (HTTP ${res.statusCode}): ${raw}`));
          return;
        }
        resolve({ text: (j.result.content ?? []).map((c: any) => c.text ?? "").join("\n"), error: j.result.isError === true });
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  });
}

test("an agent calls another station's rescue through the binding its station signed", { skip: skip || (rescueBin === "" || !existsSync(rescueBin) ? "no stillfail-rescue (STILLFAIL_RESCUE_BIN)" : false), timeout: 90_000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en" }), stationDir({ language: "en" })];
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(s.id) }));
  }
  // B's rescue, its own key and its direct addresses as it writes them, beside B's station.
  const rescue = spawn(rescueBin, ["run", "--data", b.data], { stdio: "ignore", env: { ...process.env, HOME: b.data } });
  children.push(rescue);
  const rescueId = await given("B's rescue id", () => (existsSync(join(b.data, "rescue", "node_id")) ? readFileSync(join(b.data, "rescue", "node_id"), "utf8").trim() : null), () => "");
  await given("B's rescue addresses", () => existsSync(join(b.data, "rescue", "direct_addrs.json")), () => "");
  const env = { PATH: process.env.PATH!, STILLFAIL_MESH_BIND_ADDR: "0.0.0.0:0" };
  const [sa, sb] = [await launch(a.data, a.app, env), await launch(b.data, b.app, env)];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;
  try {
    // (bound on every address, so the rescue's private ones are reached: meshPort() reads the full stream before err() truncates)
    const [pa, pb] = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    for (const s of [a, b]) await given("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
    // B's trust snapshot admits A in the workspace, as the rescue reads it.
    const trust = await given("B's trust snapshot", () => {
      const t = readJson(join(b.data, "rescue", "trust.json"));
      return t?.workspaces?.[0]?.allowedPeers?.includes(a.id) ? t : null;
    }, detail);
    assert.deepEqual([trust.v, trust.stationId, trust.workspaces[0].id, trust.workspaces[0].rig], [1, b.id, "w1", false]);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const now = Date.now();
    try {
      db.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('rescue-chat','chat','rescue-chat','Rescue','lin','claude','cc',?,'rescue-token',?,?,'w1')").run(a.data, now, now);
    } finally { db.close(); }
    // Before A heard B describe itself there is no binding to go by.
    const early = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "ping" });
    assert.equal(early.error, true, early.text);
    assert.match(early.text, /no verified rescueId cached for b/);
    const listed = await tool(sa.door, "rescue-token", "station_list", {});
    const row = JSON.parse(listed.text).stations.find((s: any) => s.id === b.id);
    assert.equal(row?.rescueId, rescueId, listed.text);
    assert.ok(verifyRescueBinding(b.id, row.rescueId, row.rescueBindSig), "B's binding is B's own signature");
    await given("A keeps B's verified binding", () => readJson(join(a.data, "rescue", "peers.json"))?.peers?.some((x: any) => x.stationId === b.id && x.rescueId === rescueId), detail);
    const ping = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "ping" });
    assert.equal(ping.error, false, ping.text + "\n" + detail());
    const pinged = JSON.parse(ping.text);
    assert.deepEqual([pinged.stationId, pinged.rescueId, pinged.action], [b.id, rescueId, "ping"]);
    assert.equal(typeof pinged.result?.os, "string", ping.text);
    // A command while B's station still answers: refused; forced with a reason, run by the rescue.
    const refused = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "exec", command: "echo rescued" });
    assert.equal(refused.error, true, refused.text);
    assert.match(refused.text, /primary station b is reachable/);
    const forced = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "exec", command: "echo rescued", force: true, reason: "e2e" });
    assert.equal(forced.error, false, forced.text + "\n" + detail());
    const ran = JSON.parse(forced.text);
    assert.deepEqual([ran.force, ran.reason], [true, "e2e"]);
    assert.match(JSON.stringify(ran.result), /rescued/);
    // This station itself is refused.
    const self = await tool(sa.door, "rescue-token", "station_rescue", { station: "a", action: "ping" });
    assert.deepEqual([self.error, self.text], [true, "station_rescue cannot target this station itself"]);
  } finally {
    await sa.stop();
    await sb.stop();
    rescue.kill("SIGTERM");
  }
});

test("createMeshPortScanner captures all bind addresses across split and interleaved streams", () => {
  const cases: Array<[string, number]> = [
    [`mesh listening station=a sockets=["127.0.0.1:41001"]\n`, 41001],
    [`mesh listening station=a sockets=["0.0.0.0:42001"]\n`, 42001],
    [`mesh listening station=a sockets=["[::1]:43001"]\n`, 43001],
    [`mesh listening station=a sockets=["[::]:44001"]\n`, 44001],
    [`mesh listening station=a sockets=["127.0.0.1:41001","[::]:41002"]\n`, 41001],
    [`mesh listening station=a sockets=["[::]:41002","127.0.0.1:41001"]\n`, 41001],
    [`mesh listening station=a sockets=["0.0.0.0:42001","[::]:42002"]\n`, 42001],
    [`mesh listening station=a sockets=["[::]:42002","0.0.0.0:42001"]\n`, 42001],
    [`mesh listening station=a sockets=["[::]:43002","[::1]:43001"]\n`, 43001],
    // Written before another thread's line had its own end.
    [`agents' door open url=http://127.0.0.1:39707/mcpmesh listening station=a sockets=["127.0.0.1:41003","[::]:41004"]\n\n`, 41003],
  ];
  for (const [line, expected] of cases) {
    const s = createMeshPortScanner();
    assert.equal(s.port(), null);
    s.stderr(line);
    assert.equal(s.port(), expected, line);
  }

  // Split across every single byte boundary on a multi-socket line with IPv6 brackets.
  const splitLine = `mesh listening station=abc123 sockets=["[::]:45002","0.0.0.0:45001"]\n`;
  const byByte = createMeshPortScanner();
  for (const ch of splitLine) byByte.stderr(ch);
  assert.equal(byByte.port(), 45001);

  // Interleave stdout and stderr mid-line so neither stream clobbers the other's tail buffer.
  const interleaved = createMeshPortScanner();
  interleaved.stdout(`mesh listening station=a sockets=["0.0.0.0:46001",`);
  assert.equal(interleaved.port(), null);
  interleaved.stderr(`mesh listening station=a sockets=["[::`);
  assert.equal(interleaved.port(), null);
  interleaved.stderr(`1]:46002"]\n`);
  assert.equal(interleaved.port(), 46002);
  interleaved.stdout(`"127.0.0.1:46003"]\n`);
  assert.equal(interleaved.port(), 46003);

  // Appending >10 KB after mesh listening (simulating WARN store: sql steps pushing it out of err()'s 3000B tail) keeps the port,
  // and a non-matching sockets list does not clear it.
  const flooded = createMeshPortScanner();
  flooded.stderr(`mesh listening station=a sockets=["0.0.0.0:47001"]`);
  assert.equal(flooded.port(), 47001);
  // A newer match on stdout must not be reverted when stderr finishes its earlier line.
  flooded.stdout(`mesh listening station=a sockets=["[::]:47002"]\n`);
  assert.equal(flooded.port(), 47002);
  flooded.stderr(` trailing\n`);
  assert.equal(flooded.port(), 47002);
  flooded.stderr("WARN store: sql steps " + "x".repeat(12_000) + "\n");
  flooded.stderr(`mesh listening station=a sockets=["[fe80::1]:47003"]\n`);
  flooded.stderr(`mesh listening station=a sockets=[]\n`);
  assert.equal(flooded.port(), 47002);

  // A subsequent mesh listening line updates to the newest port.
  flooded.stdout(`mesh listening station=a sockets=["0.0.0.0:48001"]\n`);
  assert.equal(flooded.port(), 48001);
});

// Real-process E2E for Track Parity-6B Slice 1:
// - Lock 7 member routes (GET /lock/devices, /lock/logs, /lock/heads, POST /lock/given, GET/PUT/DELETE /lock/device-keys)
// - Logins & Machine-Logins 8 member routes + cross-station login.call / login.told Peer RPC
// - MCP parameter closure (station_version wait until/clear, phone_use reask/done)
// - Read-only viewer (403) and cross-workspace isolation
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function mcpCall(port: number, token: string, id: number, name: string, args: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(payload) } },
      (res) => {
        let out = "";
        res.on("data", (d) => (out += d));
        res.on("end", () => {
          try {
            resolve(JSON.parse(out).result);
          } catch {
            reject(new Error(out));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const profile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };

test("Slice 1 parity: Lock 7 routes, Logins/Machine-Logins 8 routes, login.call/login.told Peer RPC, and MCP params", { skip, timeout: 120_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [profile], connects: [] });
  const b = stationDir({ language: "en", profiles: [profile], connects: [] });
  const peers = [
    { id: a.id, name: "a", ips: [] as string[] },
    { id: b.id, name: "b", ips: [] as string[] },
  ];
  const joined = [{ workspace: "w2", workspace_name: "Other", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }];
  const p = await plane((req) => {
    const isB = req.station === b.id;
    return {
      workspace: "w1",
      workspace_name: "Team",
      name: isB ? "b" : "a",
      peers,
      grant_keys: grantKeys,
      ...(isB ? {} : { joined, workspaces: joined }),
    };
  });
  for (const [st, name, extra] of [[a, "a", { joined }], [b, "b", {}]] as const) {
    mkdirSync(join(st.data, "mesh"), { recursive: true });
    writeFileSync(
      join(st.data, "mesh", "cloud.json"),
      JSON.stringify({ origin: p.origin, station: st.id, relay_url: "", relay_urls: [], revocations: [], workspace: "w1", workspace_name: "Team", name, peers, grant_keys: grantKeys, ...extra }),
    );
  }
  const sa = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out-a"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const sb = await launch(b.data, b.app, { PATH: binOf("b-reply"), FAKE_OUT: fresh("out-b"), FAKE_STATION: "b", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [epOwner, epMember, epViewer, epW2] = [await bind(), await bind(), await bind(), await bind()];
  const detail = () => `A:\n${sa.err()}\nB:\n${sb.err()}`;
  try {
    const pa = await given("A's mesh", () => sa.meshPort(), detail);
    const pb = await given("B's mesh", () => sb.meshPort(), detail);
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, detail);
    await given("B online", () => readJson(join(b.data, "run", "presence.json"))?.online === true, detail);
    for (const st of [a, b]) await given("peer ips synced", () => readJson(join(st.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);

    const owner = (await openAdminConn(epOwner, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epOwner.id(), "owner", { sub: "u_alice", email: "alice@example.com" }))).conn;
    const member = (await openAdminConn(epMember, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epMember.id(), "member", { sub: "u_bob", email: "bob@example.com" }))).conn;
    const viewer = (await openAdminConn(epViewer, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epViewer.id(), "viewer", { sub: "u_view", email: "view@example.com" }))).conn;
    const w2Owner = (await openAdminConn(epW2, a.id, `127.0.0.1:${pa}`, signMemberJwt("w2", epW2.id(), "owner", { sub: "u_carol", email: "carol@example.com" }))).conn;

    const call = async (conn: Connection, method: string, path: string, body?: unknown) => {
      const r = await adminCall(conn, method, path, body === undefined ? {} : { "content-type": "application/json" }, body === undefined ? undefined : json(body));
      return { status: r.status, body: r.body, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() };
    };

    // 1. Lock 7 member routes + capability advertisement
    const lockGet = await call(owner, "GET", "/lock");
    assert.equal(lockGet.status, 200, lockGet.body);
    for (const cap of ["devices", "device-keys", "logs", "heads"]) {
      assert.ok(lockGet.json.serves.includes(cap), `GET /lock serves missing ${cap}: ${lockGet.body}`);
    }
    const personGet = await call(owner, "GET", "/lock/person");
    assert.equal(personGet.status, 200, personGet.body);
    assert.ok(personGet.json.serves.includes("device-keys"), personGet.body);
    assert.ok(personGet.json.serves.includes("logs"), personGet.body);

    const ownerDevs = await call(owner, "GET", "/lock/devices");
    assert.equal(ownerDevs.status, 200, ownerDevs.body);
    const ownerSubs = (ownerDevs.json.devices as any[]).map((d) => d.sub).sort();
    assert.deepEqual(ownerSubs, ["u_alice", "u_bob", "u_view"], "owner sees all w1 devices, not w2");

    const memberDevs = await call(member, "GET", "/lock/devices");
    assert.equal(memberDevs.status, 200, memberDevs.body);
    assert.deepEqual((memberDevs.json.devices as any[]).map((d) => d.sub), ["u_bob"], "non-manager sees only own devices");

    const w2Devs = await call(w2Owner, "GET", "/lock/devices");
    assert.equal(w2Devs.status, 200, w2Devs.body);
    assert.deepEqual((w2Devs.json.devices as any[]).map((d) => d.sub), ["u_carol"], "w2 isolated from w1");

    assert.deepEqual((await call(owner, "GET", "/lock/logs")).json, { chains: [] });
    assert.deepEqual((await call(owner, "GET", "/lock/heads")).json, { logs: [], bodies: [], lacking: [] });
    assert.deepEqual((await call(owner, "POST", "/lock/given", { logs: ["a"], bodies: ["b"] })).json, { chains: [], bodies: [] });
    assert.equal((await call(owner, "GET", "/lock/given")).status, 405);

    assert.deepEqual((await call(owner, "GET", "/lock/device-keys")).json, { devices: [], revoked: [] });
    assert.equal((await call(owner, "PUT", "/lock/device-keys", {})).status, 403, "PUT without proof must 403");
    assert.equal((await call(owner, "DELETE", "/lock/device-keys", {})).status, 403, "DELETE without proof must 403");

    // 2. Logins & Machine-Logins member routes + read-only 403 enforcement
    assert.equal((await call(viewer, "POST", "/logins", { runtime: "claude" })).status, 403, "viewer POST /logins 403");
    assert.equal((await call(viewer, "DELETE", "/logins/x")).status, 403, "viewer DELETE /logins/:p 403");
    assert.equal((await call(viewer, "POST", "/logins/x/code", { code: "abc" })).status, 403, "viewer POST /logins/:p/code 403");
    assert.equal((await call(viewer, "POST", "/logins/x/browser")).status, 403, "viewer POST /logins/:p/browser 403");

    assert.equal((await call(owner, "DELETE", "/logins/no-such")).status, 404);
    assert.equal((await call(owner, "POST", "/logins/no-such/code", { code: "abc" })).status, 404);
    assert.equal((await call(owner, "POST", "/logins/no-such/browser")).status, 404);

    for (const sub of ["again", "code", "browser", "callback"]) {
      assert.equal((await call(viewer, "POST", `/machine-logins/x/${sub}`, {})).status, 403, `viewer /machine-logins/:p/${sub} 403`);
    }
    assert.equal((await call(owner, "POST", "/machine-logins/no-such/again")).status, 404);
    assert.equal((await call(owner, "POST", "/machine-logins/no-such/code")).status, 404);
    assert.equal((await call(owner, "POST", "/machine-logins/no-such/browser")).status, 404);
    assert.equal((await call(owner, "POST", "/machine-logins/no-such/callback", {})).status, 400);
    assert.equal((await call(owner, "POST", "/machine-logins/no-such/callback", { method: "GET", path: "/cb" })).status, 404);

    // 3. Session + MCP: station_version wait (until/clear), phone_use (reask/done), and cross-station login.call / login.told
    const made = await call(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Parity" });
    assert.equal(made.status, 200, made.body);
    const key = made.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
    db.close();
    const mcpPort = (await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, detail)) as number;

    const waitSet = await mcpCall(mcpPort, token, 1, "station_version", { action: "wait", until: ["pr:10307", "version:0.1.99"] });
    assert.equal(waitSet.isError, undefined, JSON.stringify(waitSet));
    assert.ok(waitSet.content[0].text.includes("autoWhen"), waitSet.content[0].text);
    const waitClr = await mcpCall(mcpPort, token, 2, "station_version", { action: "wait", clear: true });
    assert.equal(waitClr.isError, undefined, JSON.stringify(waitClr));
    assert.ok(!waitClr.content[0].text.includes("autoWhen"), waitClr.content[0].text);

    // P1-6: phone_use reask with no prior request fails; fresh ask creates pending request + card; reask reuses requestId & closes old card; done revokes & closes card.
    const phoneReaskMissing = await mcpCall(mcpPort, token, 3, "phone_use", { reason: "debug app", reask: true });
    assert.equal(phoneReaskMissing.isError, true, `reask without prior request must fail: ${JSON.stringify(phoneReaskMissing)}`);
    const phoneAsk = await mcpCall(mcpPort, token, 4, "phone_use", { reason: "debug app" });
    assert.equal(phoneAsk.isError, undefined, JSON.stringify(phoneAsk));
    const askParsed = JSON.parse(phoneAsk.content[0].text) as { requestId: string; status: string };
    assert.equal(askParsed.status, "pending");
    assert.ok(askParsed.requestId, "expected requestId");
    const phoneReask = await mcpCall(mcpPort, token, 5, "phone_use", { reason: "debug app", reask: true });
    assert.equal(phoneReask.isError, undefined, JSON.stringify(phoneReask));
    const reaskParsed = JSON.parse(phoneReask.content[0].text) as { requestId: string; reask: boolean };
    assert.equal(reaskParsed.requestId, askParsed.requestId, "reask must preserve original requestId");
    assert.equal(reaskParsed.reask, true);
    const phoneDone = await mcpCall(mcpPort, token, 6, "phone_use", { done: true });
    assert.equal(phoneDone.isError, undefined, JSON.stringify(phoneDone));
    {
      const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const openCards = (dbCheck.prepare("SELECT COUNT(*) AS n FROM entries WHERE author = ? AND card LIKE '%\"type\":\"adb\"%' AND NOT EXISTS (SELECT 1 FROM closed_cards c WHERE c.thread = entries.thread AND c.n = entries.n)").get(key) as { n: number }).n;
      const liveReqs = (dbCheck.prepare("SELECT COUNT(*) AS n FROM adb_requests WHERE session = ? AND status IN ('pending','granted')").get(key) as { n: number }).n;
      dbCheck.close();
      assert.equal(openCards, 0, "done must close all pending adb cards");
      assert.equal(liveReqs, 0, "done must end all pending/granted adb_requests");
    }

    // P2-4: Cross-station login.call -> runs on B, stays active while card is posted, then exits and delivers login.told(ended=true) to A!
    const remoteLogin = await mcpCall(mcpPort, token, 7, "login", { station: "b", command: "sh -c 'echo starting; sleep 3; echo finished'" });
    assert.equal(remoteLogin.isError, undefined, JSON.stringify(remoteLogin));
    const headText = (remoteLogin.content[0].text as string).split("\n\nScreen:")[0];
    const remoteHead = JSON.parse(headText) as { id: string; state: string };
    assert.ok(remoteHead.id, `expected login id from station B: ${remoteLogin.content[0].text}`);
    assert.ok(!["done", "failed", "cancelled"].includes(remoteHead.state), `expected active remote login before exit, got ${remoteHead.state}: ${headText}`);
    // Insert a pending login card for (remoteHead.id, station=B) in A's DB; login.told(ended=true) from B must close it in closed_cards!
    {
      const dbWrite = new DatabaseSync(join(a.data, "stillfail.db"));
      const th = (dbWrite.prepare("SELECT thread FROM thread_sessions WHERE session = ? LIMIT 1").get(key) as { thread: number }).thread;
      const maxN = (dbWrite.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM entries WHERE thread = ?").get(th) as { n: number }).n;
      const loginCard = JSON.stringify({ type: "login", login: remoteHead.id, station: b.id });
      dbWrite.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, card, at) VALUES(?, ?, 'message', ?, 'agent', ?, 'sign in', ?, ?)").run(th, maxN + 1, `${Date.now()}.9`, key, loginCard, Date.now());
      dbWrite.close();
    }
    const cardClosed = await given("login.told(ended=true) closed remote login card on A", () => {
      const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const row = dbCheck.prepare("SELECT COUNT(*) AS n FROM closed_cards c JOIN entries e ON e.thread = c.thread AND e.n = c.n WHERE e.author = ? AND e.card LIKE ?").get(key, `%"login":"${remoteHead.id}"%`) as { n: number };
      dbCheck.close();
      return row.n > 0 ? row.n : null;
    }, detail);
    assert.ok(cardClosed && cardClosed > 0, "expected login.told(ended=true) from B to close login card on A");
  } finally {
    await epOwner.close().catch(() => {});
    await epMember.close().catch(() => {});
    await epViewer.close().catch(() => {});
    await epW2.close().catch(() => {});
    await sa.stop().catch(() => {});
    await sb.stop().catch(() => {});
  }
});

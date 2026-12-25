// Real-process E2E for Track Parity-6B Slice 1:
// - Lock 7 member routes (GET /lock/devices, /lock/logs, /lock/heads, POST /lock/given, GET/PUT/DELETE /lock/device-keys)
// - Logins & Machine-Logins 8 member routes + cross-station login.call / login.told Peer RPC
// - MCP parameter closure (station_version wait until/clear, phone_use reask/done)
// - Read-only viewer (403) and cross-workspace isolation
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Cloud } from "../../../../station/src/cloud/state.ts";
import { loadAddon, type Connection } from "../../../../station/test/support/mesh/endpoint.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, peerCall, servePeer } from "../../../../station/src/mesh/peer.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, promptsIn, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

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
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  // Another station of w1, played by the test: it asks A and B what only the other's own station may.
  const epRogue = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [PEER_BYTES_ALPN, PEER_ALPN], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const peers = [
    { id: a.id, name: "a", ips: [] as string[] },
    { id: b.id, name: "b", ips: [] as string[] },
    { id: epRogue.id() as string, name: "rogue", ips: epRogue.sockets().filter((x: string) => x.startsWith("127.0.0.1:")) },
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
  // (an installed station: its release in the data directory, its build known, as `station_version` asks)
  const app = join(a.data, "app");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "BUILD"), "1300\n");
  writeFileSync(join(app, "CHANNEL"), "beta\n");
  const outA = fresh("out-a");
  const sa = await launch(a.data, app, { PATH: binOf("a-reply"), FAKE_OUT: outA, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const sb = await launch(b.data, b.app, { PATH: binOf("b-reply"), FAKE_OUT: fresh("out-b"), FAKE_STATION: "b", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const rogueCloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "w1", workspace_name: "Team", name: "rogue", station: epRogue.id(), peers, revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });
  const rogueServedId = "roguelogin01";
  const rogueConns: Connection[] = [];
  void (async () => {
    for (;;) {
      const conn = await epRogue.accept();
      if (!conn) return;
      rogueConns.push(conn);
      void servePeer(conn, rogueCloud, {
        handle: async (_ws: string, _peer: string, req: any) => {
          if (req.method === "describe") return { protocol: 1, version: "0.1.99", tasks: false, peerPool: true };
          if (req.method === "login.call") return { text: JSON.stringify({ id: rogueServedId, state: "running" }) };
          throw new Error(`unexpected peer method ${req.method}`);
        },
      } as any).catch(() => {});
    }
  })();
  const rogueCall = peerCall(epRogue, rogueCloud, (id) => ({ id, ips: peers.find((x) => x.id === id)?.ips ?? [] }));
  const rogue = (station: string, request: Record<string, unknown>) => rogueCall(station, "w1", { workspace: "w1", ...request });
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [epOwner, epMember, epViewer, epW2] = [await bind(), await bind(), await bind(), await bind()];
  const detail = () => `A:\n${sa.err()}\nB:\n${sb.err()}`;
  let loginGate: string | null = null;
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

    assert.equal((await call(owner, "DELETE", "/logins/no-such")).status, 404);
    assert.equal((await call(owner, "POST", "/logins/no-such/code", { code: "abc" })).status, 404);

    for (const sub of ["again", "code", "callback"]) {
      assert.equal((await call(viewer, "POST", `/machine-logins/x/${sub}`, {})).status, 403, `viewer /machine-logins/:p/${sub} 403`);
    }
    assert.equal((await call(owner, "POST", "/machine-logins/no-such/again")).status, 404);
    assert.equal((await call(owner, "POST", "/machine-logins/no-such/code")).status, 404);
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

    // P1-5 R3: phone_use uses host_devices' canonical `adb.request` card format; reask reuses request id; done revokes & closes card.
    const phoneReaskMissing = await mcpCall(mcpPort, token, 3, "phone_use", { reason: "debug app", reask: true });
    assert.equal(phoneReaskMissing.isError, true, `reask without prior request must fail: ${JSON.stringify(phoneReaskMissing)}`);
    const phoneAsk = await mcpCall(mcpPort, token, 4, "phone_use", { reason: "debug app" });
    assert.equal(phoneAsk.isError, undefined, JSON.stringify(phoneAsk));
    const askParsed = JSON.parse(phoneAsk.content[0].text) as { id?: string; request?: string; status?: string };
    const reqId = askParsed.id ?? askParsed.request ?? "";
    assert.ok(reqId, `expected host_devices phone request id: ${phoneAsk.content[0].text}`);
    {
      const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const cards = dbCheck.prepare("SELECT card FROM entries WHERE author = ? AND card LIKE '%\"adb\":%'").all(key) as { card: string }[];
      dbCheck.close();
      assert.equal(cards.length, 1, `expected exactly ONE canonical host_devices adb.request card, got ${cards.length}`);
      assert.ok(cards[0]!.card.includes(`"request":"${reqId}"`), `expected canonical adb.request card: ${cards[0]!.card}`);
    }
    const phoneReask = await mcpCall(mcpPort, token, 5, "phone_use", { reason: "debug app", reask: true });
    assert.equal(phoneReask.isError, undefined, JSON.stringify(phoneReask));
    const reaskParsed = JSON.parse(phoneReask.content[0].text) as { request: string; reask: boolean };
    assert.equal(reaskParsed.request, reqId, "reask must preserve original request id");
    assert.equal(reaskParsed.reask, true);
    const phoneDone = await mcpCall(mcpPort, token, 6, "phone_use", { done: true });
    assert.equal(phoneDone.isError, undefined, JSON.stringify(phoneDone));
    {
      const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const openRows = dbCheck.prepare("SELECT thread, n, kind, author_kind, author, card FROM entries WHERE kind = 'message' AND author = ? AND card LIKE '%\"adb\":%' AND NOT EXISTS (SELECT 1 FROM closed_cards c WHERE c.thread = entries.thread AND c.n = entries.n)").all(key);
      const liveReqs = (dbCheck.prepare("SELECT COUNT(*) AS n FROM adb_requests WHERE session = ? AND status IN ('pending','granted')").get(key) as { n: number }).n;
      dbCheck.close();
      assert.equal(openRows.length, 0, `done must close all pending adb cards; phoneDone=${phoneDone.content[0].text} openRows=${JSON.stringify(openRows)}`);
      assert.equal(liveReqs, 0, "done must end all pending/granted adb_requests");
    }
    // (a request handed back before it was granted ends as denied, grants.ts `#end`; its card says so once the station's
    // card outbox is taken in, after the answer)
    await given("the card says how its request ended", () => {
      const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const n = (dbCheck.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind = 'edit' AND card LIKE ? AND card LIKE '%\"status\":\"denied\"%'").get(`%${reqId}%`) as { n: number }).n;
      dbCheck.close();
      return n > 0;
    }, detail);

    // P2-4 + R3: Cross-station login.call (exits non-zero -> failed) -> POST /machine-logins/:id/again on B -> new id registered on A -> exits -> login.told closes new card on A!
    const made2 = await call(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Parity Other" });
    assert.equal(made2.status, 200, made2.body);
    const key2 = made2.json.key as string;
    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const token2 = (db2.prepare("SELECT token FROM sessions WHERE key = ?").get(key2) as { token: string }).token;
    db2.close();
    const ownerB = (await openAdminConn(epOwner, b.id, `127.0.0.1:${pb}`, signMemberJwt("w1", epOwner.id(), "owner", { sub: "u_alice", email: "alice@example.com" }))).conn;
    // (each run of the command waits at the gate until the test lets it fail)
    const gate = join(fresh("login-gate"), "gate");
    loginGate = gate;
    execFileSync("mkfifo", [gate]);
    const gatedCmd = `sh -c 'echo $$ >> "${gate}.pids"; echo fail; read go < "${gate}"; exit 1'`;
    const remoteFail = await mcpCall(mcpPort, token, 7, "login", { station: "b", command: gatedCmd });
    assert.equal(remoteFail.isError, undefined, JSON.stringify(remoteFail));
    const failHead = JSON.parse((remoteFail.content[0].text as string).split("\n\nScreen:")[0]) as { id: string; state: string };
    assert.ok(failHead.id && !["done", "failed", "cancelled"].includes(failHead.state), `expected active failing login: ${remoteFail.content[0].text}`);
    // A login is acted on by the station and chat that began it alone, and one asked for names its command or its id.
    await assert.rejects(rogue(b.id, { method: "login.call", session: key, args: {} }), /command/i);
    await assert.rejects(rogue(b.id, { method: "login.call", session: key, args: { id: failHead.id, cancel: true } }), new RegExp(`no login ${failHead.id}`));
    // Another chat on the same initiating station cannot act on A's login on B (rejected by A before dialing B).
    const otherChatAct = await mcpCall(mcpPort, token2, 8, "login", { station: "b", id: failHead.id, cancel: true });
    assert.equal(otherChatAct.isError, true, `other chat on A must not act on login: ${JSON.stringify(otherChatAct)}`);
    assert.match(String(otherChatAct.content?.[0]?.text ?? ""), new RegExp(`no login ${failHead.id}`));
    // Same initiating station, same workspace, DIFFERENT session on B's own login.call gate: must be refused, while
    // the originating session can cancel it.
    const rogueStart = await rogue(b.id, { method: "login.call", session: key, args: { command: gatedCmd } }) as { text: string };
    const rogueLoginId = (JSON.parse(rogueStart.text.split("\n\nScreen:")[0]) as { id: string }).id;
    assert.ok(rogueLoginId, `expected login id started by rogue: ${rogueStart.text}`);
    await assert.rejects(rogue(b.id, { method: "login.call", session: key2, args: { id: rogueLoginId, cancel: true } }), new RegExp(`no login ${rogueLoginId}`));
    const rogueCancelled = await rogue(b.id, { method: "login.call", session: key, args: { id: rogueLoginId, cancel: true } }) as { text: string };
    assert.equal((JSON.parse(rogueCancelled.text.split("\n\nScreen:")[0]) as { state: string }).state, "cancelled");
    await writeFile(gate, "\n");
    // Wait until B marks failHead.id as failed, then trigger POST /machine-logins/:id/again on B!
    await given("remote login failed on B", async () => {
      const r = await call(ownerB, "GET", `/machine-logins/${failHead.id}`);
      return r.status === 200 && r.json?.state === "failed" ? true : null;
    }, detail);
    const againRes = await call(ownerB, "POST", `/machine-logins/${failHead.id}/again`);
    assert.equal(againRes.status, 200, againRes.body);
    const againId = againRes.json.id as string;
    assert.ok(againId && againId !== failHead.id, `expected new login id from again: ${againRes.body}`);
    // Insert a pending login card for the NEW againId on A; when againId finishes on B, login.told must close it on A!
    {
      const dbWrite = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const th = (dbWrite.prepare("SELECT thread FROM thread_sessions WHERE session = ? LIMIT 1").get(key) as { thread: number }).thread;
      const loginCard = JSON.stringify({ type: "login", login: againId, station: b.id });
      // One statement: the station writes entries of this thread meanwhile, and would take the number between a read and a write.
      dbWrite.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, card, at) SELECT ?1, COALESCE(MAX(n), 0) + 1, 'message', ?2, 'agent', ?3, 'sign in again', ?4, ?5 FROM entries WHERE thread = ?1").run(th, `${Date.now()}.9`, key, loginCard, Date.now());
      dbWrite.close();
    }
    // Only the station a login runs on tells of it: another's word of it, or of a new one put in its place, is refused,
    // closes no card and is never told the agent.
    const forged = "FORGED word of a login";
    for (const said of [{ login: againId }, { login: failHead.id }, { login: "forged0001", from: againId }]) {
      await assert.rejects(rogue(a.id, { method: "login.told", session: key, ended: true, text: forged, ...said }), /no such login of this station's/, JSON.stringify(said));
    }
    // Even the station running the login cannot deliver login.told to another chat on A.
    const onRogue = await mcpCall(mcpPort, token, 9, "login", { station: "rogue", command: "fake-login" });
    assert.equal(onRogue.isError, undefined, JSON.stringify(onRogue));
    await assert.rejects(rogue(a.id, { method: "login.told", session: key2, login: rogueServedId, ended: true, text: forged }), /no such login of this station's/);
    await rogue(a.id, { method: "login.told", session: key, login: rogueServedId, ended: true, text: "rogue login ended" });
    const closedCards = () => {
      const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const row = dbCheck.prepare("SELECT COUNT(*) AS n FROM closed_cards c JOIN entries e ON e.thread = c.thread AND e.n = c.n WHERE e.author = ? AND e.card LIKE ?").get(key, `%"login":"${againId}"%`) as { n: number };
      dbCheck.close();
      return row.n;
    };
    assert.equal(closedCards(), 0, "a forged end closes no card");
    await writeFile(gate, "\n");
    const cardClosed = await given("login.told(ended=true) closed again replacement login card on A", () => closedCards() || null, detail);
    assert.ok(cardClosed && cardClosed > 0, "expected login.told(ended=true) for again replacement id to close card on A");
    // (told in the order it came: once B's own word of the end is with the agent, a forged one would be too)
    const told = await given("B's word of the end told A's agent", () => {
      const all = promptsIn(outA).join("\n");
      return all.includes(againId) ? all : null;
    }, detail);
    assert.ok(!told.includes(forged), `a forged word reached the agent: ${told}`);
  } finally {
    if (loginGate) {
      for (let i = 0; i < 4; i++) {
        try {
          const fd = openSync(loginGate, constants.O_WRONLY | constants.O_NONBLOCK);
          try { writeSync(fd, "\n"); } finally { closeSync(fd); }
        } catch {
          break;
        }
      }
      const pidsFile = `${loginGate}.pids`;
      if (existsSync(pidsFile)) {
        for (const raw of readFileSync(pidsFile, "utf8").trim().split(/\s+/)) {
          const pid = Number(raw);
          if (Number.isInteger(pid) && pid > 1) {
            try { process.kill(pid, "SIGKILL"); } catch {}
          }
        }
      }
    }
    rogueCall.close?.();
    for (const c of rogueConns) c.close(0, "");
    await epRogue.close().catch(() => {});
    await epOwner.close().catch(() => {});
    await epMember.close().catch(() => {});
    await epViewer.close().catch(() => {});
    await epW2.close().catch(() => {});
    await sa.stop().catch(() => {});
    await sb.stop().catch(() => {});
  }
});

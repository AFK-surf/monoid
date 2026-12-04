// What a member reads and writes over the member door of a station in two workspaces (api/admin.ts, mesh/served.ts):
// on a fresh store, a chat made over the door reads back whole (`/sessions/:key`, `/threads/:id`, `/chats`); a job,
// a chat or a thread of the other workspace is none for them, its log too; `GET /status` names their workspace and
// counts its connects alone; a keyed write is answered once and its answer says so (`stillfail-idempotent`), a read or
// a route that keeps no key says nothing of it. Under scripts/native.ts run (mesh runner), as overview-workspaces.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// A request over the member door, its head's headers too.
async function ask(conn: Connection, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + path, headers: bytes ? { "content-type": "application/json", ...headers } : headers });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return { status: head.status as number, headers: (head.headers ?? {}) as Record<string, string>, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

test("a member reads their own workspace's chats, jobs and status on a fresh store, none of the other's; a keyed write is answered once", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [
      { id: "s1", kind: "slack", enabled: true, bind: { runtime: "claude", profile: "p" }, slack: { appToken: "xapp-1-fixture", botToken: "xoxb-fixture" } },
      { id: "f2", workspace: "w2", kind: "feishu", enabled: false, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_fixture", appSecret: "fixture" } },
      { id: "f3", workspace: "w2", kind: "feishu", enabled: true, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_other", appSecret: "fixture" } },
    ],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:9" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [homeEp, joinedEp] = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const home = (await openAdminConn(homeEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", homeEp.id()))).conn;
    const joined = (await openAdminConn(joinedEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", joinedEp.id(), "member"))).conn;

    // A chat made over the door on a store that never had one reads back whole.
    const made = await ask(home, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Home chat" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    for (const path of [`/sessions/${encodeURIComponent(key)}`, `/threads/${thread}`, "/chats"]) {
      const r = await ask(home, "GET", path);
      assert.equal(r.status, 200, `${path}: ${r.text}`);
    }
    assert.ok((await ask(home, "GET", "/chats")).text.includes("Home chat"), "the chat listed for its workspace");
    assert.ok(!(await ask(joined, "GET", "/chats")).text.includes("Home chat"), "and not for the other's");

    // A job of the home's chat: read by the home's member, none for the other workspace's, its log neither.
    const db = new DatabaseSync(join(a.data, "stillfail.db"));
    db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES ('job-home', ?, 'build', 'true', '/tmp', 'tok-home', 'exited', ?, '/tmp/none.log')").run(key, Date.now());
    db.close();
    assert.notEqual((await ask(home, "GET", "/jobs/job-home")).status, 404, "the home's member reads its job");
    for (const path of ["/jobs/job-home", "/jobs/job-home/log", `/sessions/${encodeURIComponent(key)}`, `/threads/${thread}`]) {
      const r = await ask(joined, "GET", path);
      assert.equal(r.status, 404, `another workspace's ${path} is none for them: ${r.text}`);
    }
    const written = await ask(joined, "POST", `/threads/${thread}/messages`, { "idempotency-key": "x1" }, { text: "not theirs" });
    assert.equal(written.status, 404, `another workspace's thread takes no message: ${written.text}`);

    // Each member's status: their workspace's name and connects alone.
    const sh = await ask(home, "GET", "/status");
    const sj = await ask(joined, "GET", "/status");
    assert.equal(sh.status, 200, sh.text);
    assert.equal(sj.status, 200, sj.text);
    assert.deepEqual([sh.json.workspace, sh.json.workspaceName, sh.json.edge.connects.enabledInConfig, sh.json.edge.connects.total], ["w1", "Home", 1, 1], sh.text);
    assert.deepEqual([sj.json.workspace, sj.json.workspaceName, sj.json.edge.connects.enabledInConfig, sj.json.edge.connects.total], ["w2", "Joined", 1, 2], sj.text);

    // A keyed write answered once, and said to be; a read and a route that keeps no key say nothing of it.
    const first = await ask(home, "POST", `/threads/${thread}/messages`, { "idempotency-key": "k1" }, { text: "once" });
    const again = await ask(home, "POST", `/threads/${thread}/messages`, { "idempotency-key": "k1" }, { text: "once" });
    assert.equal(first.status, 200, first.text);
    assert.equal(again.text, first.text, "the retry gets the first answer");
    assert.equal(first.headers["stillfail-idempotent"], "1", JSON.stringify(first.headers));
    assert.equal(again.headers["stillfail-idempotent"], "1");
    // (said with the station's build, or a core takes it for a station from before builds were said: oldest.ts)
    assert.match(first.headers["stillfail-build"] ?? "", /^0\.\d+\.\d+$/, JSON.stringify(first.headers));
    const rows = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const n = (rows.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND text = 'once'").get(thread) as { c: number }).c;
    rows.close();
    assert.equal(n, 1, "written once");
    assert.equal((await ask(home, "GET", "/rigs")).headers["stillfail-idempotent"], undefined, "a route that keeps no key says nothing of it");
  } finally {
    await homeEp.close();
    await joinedEp.close();
    await station.stop();
  }
});

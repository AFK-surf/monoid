// A chat relayed to a connect's channel and to the Slack thread of a message's link (api/routes/hub.ts
// `/threads/:id/relay`, sessions/relay.ts), over the member door and the station's own, against a stand-in of Slack's
// API (STILLFAIL_SLACK_API): the places listed as Node lists them, the note's mentions said as Slack mentions, the
// conversation begun there kept as the chat's agent's, the chat it came from told. Under scripts/native.ts run (mesh
// runner), as connects-routes.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { closers, stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, http } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Asked = { path: string; auth: string; form: URLSearchParams; json: any };

/// Slack's and Feishu's APIs as the routes ask them, each call kept.
async function platforms() {
  const asked: Asked[] = [];
  const said: Record<string, (a: Asked) => unknown> = {};
  const body = (req: IncomingMessage) => new Promise<string>((resolve) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => resolve(b)); });
  const server = createServer(async (req, res) => {
    const text = await body(req);
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    const path = (req.url ?? "").split("?")[0]!;
    const a: Asked = { path, auth: String(req.headers.authorization ?? ""), form: new URLSearchParams(text), json };
    asked.push(a);
    const answer = said[path]?.(a) ?? { ok: false, error: "unknown_method" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, asked, said, of: (path: string) => asked.filter((a) => a.path === path) };
}

test("a chat relayed to a Slack channel and to a message's thread: listed, posted and kept as Node does", { skip, timeout: 90000 }, async () => {
  const p0 = await platforms();
  const s = p0.said;
  s["/api/auth.test"] = () => ({ ok: true, team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user_id: "UBOT", user: "bot", bot_id: "B1" });
  s["/api/users.info"] = () => ({ ok: true, user: { real_name: "Mock Bot", profile: { display_name: "Mock Bot" } } });
  s["/api/apps.connections.open"] = () => ({ ok: true, url: "ws://127.0.0.1:1/never" });
  s["/api/users.conversations"] = () => ({ ok: true, channels: [{ id: "C2", name: "ops", is_private: true }, { id: "C1", name: "general" }], response_metadata: { next_cursor: "" } });
  s["/api/conversations.members"] = () => ({ ok: true, members: ["U1", "U2", "UBOT"], response_metadata: { next_cursor: "" } });
  s["/api/users.list"] = () => ({ ok: true, members: [
    { id: "U1", name: "amy", profile: { display_name: "Amy", real_name: "Amy Lin" } },
    { id: "U2", name: "zed", profile: { display_name: "zed", real_name: "Zed" } },
    { id: "UBOT", is_bot: true, profile: { display_name: "Mock Bot" } },
  ], response_metadata: { next_cursor: "" } });
  s["/api/users.lookupByEmail"] = (a) => (a.form.get("email") === "lin@example.com" ? { ok: true, user: { id: "U9" } } : { ok: false, error: "users_not_found" });
  let n = 0;
  s["/api/chat.postMessage"] = () => ({ ok: true, ts: `1700000000.00010${n++}` });

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const pl = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: pl.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: `${p0.origin}/api` });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const joined = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "user-mo", email: "mo@example.com" }));
    assert.ok(owner.helloReply.ok && joined.helloReply.ok);
    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const rows = (sql: string, ...args: (string | number)[]) => { const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true }); const r = d.prepare(sql).all(...args).map((x: any) => ({ ...x })); d.close(); return r; };

    assert.equal((await ask(owner, "POST", "/connects", { slack: { appToken: "xapp-good", botToken: "xoxb-good" }, bind: { runtime: "claude", profile: "p" } })).json.id, "mock-bot");
    const opened = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Plan" });
    assert.equal(opened.status, 200, opened.text);
    const thread = opened.json.thread.id as number;

    // Where it can go: the connect's channels, its bot as config.json has it, the preferred one.
    const places = await ask(owner, "GET", `/threads/${thread}/relay`);
    assert.equal(places.status, 200, places.text);
    assert.deepEqual(places.json.connects, [{
      id: "mock-bot", kind: "slack", name: "Mock Bot", team: "Acme", botImage: null, teamId: "T1", preferred: true,
      places: [{ id: "C1", name: "general", kind: "channel" }, { id: "C2", name: "ops", kind: "channel", private: true }],
    }]);
    assert.equal((await ask(joined, "GET", `/threads/${thread}/relay`)).status, 404, "another workspace's chat is none of theirs");
    assert.equal((await ask(owner, "GET", `/threads/${thread}/relay/people`)).status, 400, "nowhere picked");
    const people = await ask(owner, "GET", `/threads/${thread}/relay/people?connect=mock-bot&channel=C1`);
    assert.deepEqual(people.json.people, [{ id: "U1", name: "Amy", aka: "Amy Lin" }, { id: "U2", name: "zed" }]);

    // Relayed to #general with a note mentioning Amy: posted there as the relayer, kept as the chat's agent's.
    const relayed = await ask(owner, "POST", `/threads/${thread}/relay`, { connect: "mock-bot", channel: "C1", note: "@Amy please look; mail@amy stays" });
    assert.equal(relayed.status, 200, relayed.text);
    assert.equal(relayed.json.to, "C1/1700000000.000100");
    assert.equal(relayed.json.place, "#general");
    assert.equal(relayed.json.link, "https://acme.slack.com/archives/C1/p1700000000000100");
    const posted = p0.of("/api/chat.postMessage")[0]!.form;
    assert.equal(posted.get("channel"), "C1");
    assert.match(posted.get("text")!, /^<@U9> relayed the still\.fail chat \[Plan\]\(http/);
    assert.ok(posted.get("text")!.endsWith("\n\n<@U1> please look; mail@amy stays"), posted.get("text")!);
    const there = relayed.json.thread as number;
    const key = opened.json.key as string;
    assert.deepEqual(rows("SELECT session, connect FROM thread_sessions WHERE thread = ?", there), [{ session: key, connect: "mock-bot" }]);
    assert.deepEqual(rows("SELECT surface, channel, thread_ts FROM threads WHERE id = ?", there), [{ surface: "slack:T1", channel: "C1", thread_ts: "1700000000.000100" }]);
    const opening = rows("SELECT author_kind, ts, notice FROM entries WHERE thread = ?", there)[0] as any;
    assert.equal(opening.author_kind, "station");
    assert.equal(opening.ts, "1700000000.000100");
    assert.equal(JSON.parse(opening.notice).key, "station.relay.opening");
    assert.ok(rows("SELECT text FROM entries WHERE thread = ?", thread).some((r: any) => String(r.text).startsWith("↗ Lin relayed this chat to [#general](https://acme.slack.com/archives/C1/p1700000000000100)")), "the chat it came from is told");
    assert.equal(rows("SELECT channel FROM relayed_to WHERE connect = 'mock-bot'").length, 1);
    // The notice wakes the chat's agent (no person wrote): its process starts and takes the notice as a turn's prompt.
    await given("the agent woken by the relay's notice", () => existsSync(join(out, "started")) && readdirSync(out).some((f) => f.startsWith("post-")), station.err);
    assert.match(readFileSync(join(out, "started"), "utf8"), /^a new \S+\n/);

    // Relayed there before: listed first. A message's link: its thread, once.
    const again = await ask(owner, "GET", `/threads/${thread}/relay`);
    assert.equal(again.json.connects[0].places[0].id, "C1");
    assert.equal(typeof again.json.connects[0].places[0].used, "number");
    const link = await http(station.door, `/admin-api/threads/${thread}/relay`, { body: { link: "https://acme.slack.com/archives/C2/p1700000000000200?thread_ts=1700000000.000150" } });
    assert.equal(link.status, 200, link.text);
    assert.equal(link.json.to, "C2/1700000000.000150");
    assert.equal(p0.of("/api/chat.postMessage").at(-1)!.form.get("thread_ts"), "1700000000.000150", "posted in that thread");
    const twice = await http(station.door, `/admin-api/threads/${thread}/relay`, { body: { link: "https://acme.slack.com/archives/C2/p1700000000000150" } });
    assert.equal(twice.status, 400);
    assert.equal(twice.json.error, "this chat's agent is in that thread already");
    assert.equal((await ask(owner, "POST", `/threads/${thread}/relay`, { link: "https://other.slack.com/archives/C2/p1700000000000150" })).status, 400);
  } finally {
    for (const ep of eps) ep.close?.();
    await station.stop();
  }
});

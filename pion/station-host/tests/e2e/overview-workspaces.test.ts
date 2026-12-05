// The overview a station in two workspaces tells each member over its member door (api/overview.ts: what is of the
// viewer's workspace alone), asked (`GET /overview`) and told on a stream coming back (`GET /events?since=`): a member
// of the home workspace and one of the workspace the station joined each see their own connects, chats counted, mesh
// name and the stations a shared profile names, none of the other's; and what each is told goes through the real
// core's `Overview` shape (present.ts `decorate`, conform.ts) with nothing dropped, a disabled Feishu connect that names
// no way among it. Under scripts/native.ts run (mesh runner), as whole-move-workspaces.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { conformTy } from "../../../../client/core-ts/src/conform.ts";
import * as present from "../../../../client/core-ts/src/present.ts";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

// (a station of the home workspace alone, never reached: named by the share, told of it, shown to the home's members)
const ELSEWHERE = "e".repeat(64);

/// The first `event: overview` a member's stream coming back from `since` is told, as it was sent.
async function resumedOverview(conn: Connection, since: string): Promise<any> {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: `/admin/api/events?since=${encodeURIComponent(since)}`, headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, JSON.stringify(head));
  let text = "";
  for (;;) {
    const at = text.indexOf("event: overview\ndata: ");
    const end = at >= 0 ? text.indexOf("\n\n", at) : -1;
    if (end >= 0) return JSON.parse(text.slice(at + "event: overview\ndata: ".length, end));
    const chunk = await reader.chunk();
    if (chunk === null) throw new Error(`the stream ended before its overview: ${text.slice(0, 400)}`);
    text += chunk.toString("utf8");
  }
}

/// Where the log is as a member's stream opens fresh.
async function logAt(conn: Connection): Promise<string> {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  await reader.line();
  let text = "";
  for (;;) {
    const id = /(?:^|\n)id: (\S+)\n/.exec(text)?.[1];
    if (id !== undefined) return id;
    const chunk = await reader.chunk();
    if (chunk === null) throw new Error("the stream ended before saying where its log is");
    text += chunk.toString("utf8");
  }
}

/// An overview as the core makes it its value: decorated and put through its shape; what it dropped of the connects.
function throughCore(o: any): { shaped: any; dropped: number } {
  const c = { now: Date.now(), offsetMin: 0 };
  const r: any = conformTy("Overview", present.decorate({ topic: "overview", station: "w/s" }, structuredClone(o), c));
  assert.ok("ok" in r, `the core refuses the overview: ${r.error}`);
  return { shaped: r.ok, dropped: o.connects.length - r.ok.connects.length };
}

test("each member's overview, asked and told on a stream coming back, is of their workspace alone and goes through the core whole", { skip, timeout: 45000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const slack = { id: "s1", kind: "slack", enabled: true, mode: "single-session", bind: { runtime: "claude", profile: "p" }, slack: { appToken: "xapp-1-fixture-app-token", botToken: "xoxb-fixture-bot-token" } };
  const feishu = { id: "f2", workspace: "w2", kind: "feishu", enabled: false, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_fixture", appSecret: "fixture" } };
  const a = stationDir({
    language: "en",
    acceptAutoChats: true,
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"], share: { id: "sh-0123456789", allow: null } }],
    connects: [slack, feishu, { id: "g3", ws: "w2", kind: "feishu", enabled: false, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_other", appSecret: "fixture" } }],
  });
  mkdirSync(join(a.data, "share"), { recursive: true });
  writeFileSync(join(a.data, "share", "state.json"), JSON.stringify({ hosted: { "sh-0123456789": { version: 1, hash: "", kind: "profile", name: "p", allow: null, told: { [ELSEWHERE]: 1 } } }, borrowed: {}, moved: {}, autoPeers: {} }));
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers: [...peers, { id: ELSEWHERE, name: "elsewhere", ips: ["127.0.0.1:9"] }], grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [homeEp, joinedEp] = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const home = await openAdminConn(homeEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", homeEp.id()));
    const joined = await openAdminConn(joinedEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", joinedEp.id(), "member"));
    assert.ok(home.helloReply.ok && joined.helloReply.ok, JSON.stringify([home.helloReply, joined.helloReply]));
    // A chat of the joined workspace: counted for its members alone.
    const made = await adminCall(joined.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "p" })));
    assert.equal(made.status, 200, made.body);
    const asked = async (conn: Connection) => {
      const r = await adminCall(conn, "GET", "/overview");
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body);
    };
    // (the share actor has heard the workspaces' stations once the home's member is shown the station elsewhere)
    const homeView = await given("the workspaces' stations heard", async () => {
      const o = await asked(home.conn);
      return o.profiles[0]?.share?.users?.includes(ELSEWHERE) ? o : null;
    }, station.err);
    const joinedView = await asked(joined.conn);
    const since = [await logAt(home.conn), await logAt(joined.conn)];
    const told = [await resumedOverview(home.conn, since[0]!), await resumedOverview(joined.conn, since[1]!)];
    for (const [who, o, mine, theirs, name, chats] of [
      ["home, asked", homeView, ["s1"], "f2, g3", "Home", 0],
      ["joined, asked", joinedView, ["f2", "g3"], "s1", "Joined", 1],
      ["home, told", told[0], ["s1"], "f2, g3", "Home", 0],
      ["joined, told", told[1], ["f2", "g3"], "s1", "Joined", 1],
    ] as const) {
      const ids = o.connects.map((c: any) => c.id);
      assert.deepEqual(ids, mine, `${who}: its own workspace's connects alone (one named by \`ws\` too), never ${theirs}`);
      assert.equal(o.mesh.workspaceId, name === "Home" ? "w1" : "w2", `${who}: its workspace's mesh`);
      assert.equal(o.mesh.workspaceName, name, `${who}: its workspace's name`);
      assert.equal(o.counts.sessions, chats, `${who}: the chats of its workspace counted`);
      assert.equal(o.counts.running + o.counts.warm, 0, `${who}: nothing at work`);
      const share = o.profiles[0].share;
      assert.equal(share.users.includes(ELSEWHERE), name === "Home", `${who}: a station of the home workspace alone shown to its members`);
      assert.deepEqual(o.profiles[0].usedBy, mine, `${who}: the connects a profile runs, of its own workspace alone`);
      assert.equal(o.autoChats.enabled, true, `${who}: takes chats assigned automatically, as config.json says`);
      assert.deepEqual(o.features, ["terminal", "projects", "stationMove"], `${who}: advertises graduated features including projects`);
      assert.equal(o.autoChats.canEdit, name === "Home", `${who}: only the station's managers change it (the joined member is no manager)`);
      const { shaped, dropped } = throughCore(o);
      assert.equal(dropped, 0, `${who}: the core keeps every connect`);
      assert.deepEqual(shaped.connects.map((c: any) => c.id), mine, `${who}: as it was sent`);
    }
    const f2 = joinedView.connects[0];
    assert.equal(f2.mode, "multi-session", "a connect naming no way is multi-session, as Node says it");
    assert.deepEqual(f2.slack, { appToken: "", botToken: "" }, "another kind's Slack tokens empty");
    assert.equal(f2.connection.state, "disabled", "disabled as config.json says");
    const s1 = homeView.connects[0];
    assert.equal(s1.mode, "single-session");
    assert.ok(!JSON.stringify(s1.slack).includes("fixture-bot-token") && s1.slack.botToken.startsWith("xoxb-"), `a Slack connect's tokens masked: ${JSON.stringify(s1.slack)}`);
  } finally {
    await homeEp.close();
    await joinedEp.close();
    await station.stop();
  }
});

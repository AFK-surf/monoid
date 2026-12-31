// The overview a station in two workspaces tells each member over its member door (api/overview.ts: what is of the
// viewer's workspace alone), asked (`GET /overview`) and told on a stream coming back (`GET /events?since=`): a member
// of the home workspace and one of the workspace the station joined each see their own connects, chats counted, mesh
// name and the stations a shared profile names, none of the other's; and what each is told goes through the real
// cores' `Overview` shape (core-shown.ts, conform.ts) with nothing dropped, a disabled Feishu connect that names
// no way among it. Under scripts/native.ts run (mesh runner), as whole-move-workspaces.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { join } from "node:path";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { loadAddon, type Connection } from "../../../../station/test/support/mesh/endpoint.ts";
import { conformTy } from "../../../../shared/conform.ts";
import { asCoreShows } from "./core-shown.ts";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, http, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

// (a station of the home workspace alone, never reached: named by the share, told of it, shown to the home's members)
const ELSEWHERE = "e".repeat(64);

/// Resolves once the station took in that `ep`'s device left: what of its asks waited is told to the sessions actor
/// before the line is written, so whatever is asked of the actor from here on finds their slots free.
const left = (station: { said: () => string; err: () => string }, ep: { id: () => string }) =>
  given("the device's connection ended", () => station.said().split("\n").some((l) => l.includes("a device's connection ended") && l.includes(ep.id().slice(0, 12))), station.err);

/// `p`, or an error saying `msg()` as things stand once `ms` ran out.
async function withTimeout<T>(p: Promise<T>, ms: number, msg: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(msg())), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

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

/// An overview as a core shows it (`core-shown.ts`: what the core makes of it defaulted), put through its shape; what
/// it dropped of the connects.
function throughCore(o: any): { shaped: any; dropped: number } {
  const r: any = conformTy("Overview", asCoreShows("Overview", structuredClone(o)));
  assert.ok("ok" in r, `the core refuses the overview: ${r.error}`);
  return { shaped: r.ok, dropped: o.connects.length - r.ok.connects.length };
}

describe("overview workspaces", { concurrency: 2 }, () => {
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
      assert.deepEqual(o.features, ["terminal", "projects", "folders", "stationMove", "scheduling", "schedulingPropose", "plugins", "memberMentions", "mergedEntry", "lightMove", "chatModelHandoff", "authActions", "moveSkipModules", "retryWaiting", "rateLimitActions", "handoffActiveJobs", "sessionAgyFileInput", "undismiss"], `${who}: advertises graduated features including projects, the scheduler, plugins, and member mentions`);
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

test("old v13 store without session_count_meta backfills in background and waits on GET /overview without blocking /jobs", { skip, timeout: 45000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    autoArchiveDays: 0,
    slackArchiveDays: 0,
    connects: [
      { id: "s1", kind: "slack", enabled: false, mode: "multi-session", bind: { runtime: "claude", profile: "p" } },
      { id: "f1", kind: "feishu", enabled: false, mode: "multi-session", bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_old", appSecret: "sec_old" } },
    ],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  // First start initializes the real v13 schema; stop, seed 40 sessions, and drop session_count_* to simulate upgrade.
  const initStation = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  await given("init mesh listening", () => initStation.meshPort(), initStation.err);
  await initStation.stop();
  const dbPath = join(a.data, "stillfail.db");
  const seeded = new DatabaseSync(dbPath, { timeout: 5000 });
  seeded.exec(
    "DROP TRIGGER IF EXISTS session_count_seen_add; DROP TRIGGER IF EXISTS session_count_seen_drop;" +
    "DROP TRIGGER IF EXISTS session_count_before_add; DROP TRIGGER IF EXISTS session_count_add;" +
    "DROP TRIGGER IF EXISTS session_count_before_change; DROP TRIGGER IF EXISTS session_count_change;" +
    "DROP TRIGGER IF EXISTS session_count_drop;" +
    "DROP TABLE IF EXISTS session_count_meta; DROP TABLE IF EXISTS session_count_seen;" +
    "DROP TABLE IF EXISTS session_count_replaced; DROP TABLE IF EXISTS session_count_groups;" +
    "DROP TABLE IF EXISTS session_count_totals;" +
    "PRAGMA wal_checkpoint(TRUNCATE);",
  );
  seeded.close();
  // Keep a clean empty v13 template DB (without session_count_*) for sub-cases 3 & 4 below.
  const templateDbPath = join(fresh("v13-tpl"), "stillfail.db");
  copyFileSync(dbPath, templateDbPath);
  // Run the three independent upgrade-backfill stations in parallel once templateDbPath is ready.
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const runPrimary = async () => {
  const seededRows = new DatabaseSync(dbPath, { timeout: 5000 });
  for (let i = 0; i < 40; i++) {
    seededRows.prepare(
      "INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES(?,'s1','thread','claude','p','/w',?,?,?,'w1')",
    ).run(`old-${i}`, `tok-${i}`, i + 1, i + 1);
  }
  seededRows.close();
  // Hold a write lock before launch so the background worker cannot install until unlocked.
  const holder = new DatabaseSync(dbPath, { timeout: 5000 });
  holder.exec("BEGIN IMMEDIATE");
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const cleanupFns: Array<() => void | Promise<void>> = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    const home = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id()));
    assert.ok(home.helloReply.ok);
    // 1. P2 disconnect-cleanup negative control + P1 pre-write admission checks:
    //    Send 33 concurrent GET /overview from epDrop (cap=32); the 33rd immediately gets 503.
    const epDrop = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const dropConn = await openAdminConn(epDrop, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", epDrop.id()));
    const droppedReqs = Array.from({ length: 33 }, () => adminCall(dropConn.conn, "GET", "/overview").catch(() => null));
    const overflow = await Promise.race(droppedReqs);
    assert.equal(overflow?.status, 503, `33rd parked GET /overview must hit cap=32 with 503: ${overflow?.body}`);
    //    While queue is full (32/32): member POST /comma/connects must reject BEFORE writing (503, 0 connects added).
    const fullComma = await adminCall(
      home.conn,
      "POST",
      "/comma/connects",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ line: "comma http://127.0.0.1:9999 testtoken1234", bind: { runtime: "claude" } })),
    );
    assert.equal(fullComma.status, 503, `queue-full member POST /comma/connects must be 503 before write: ${fullComma.body}`);
    //    While locked: local POST /admin-api/comma/connects must also reject BEFORE writing (503, 0 connects added).
    const localComma = await http(station.door, "/admin-api/comma/connects", {
      body: { line: "comma http://127.0.0.1:9999 testtoken1234", bind: { runtime: "claude" } },
    });
    assert.equal(localComma.status, 503, `locked local POST /admin-api/comma/connects must be 503 before write: ${localComma.text}`);
    //    P1-2: While locked, local PUT /admin-api/connects/s1 must reject BEFORE writing (503, s1 not renamed).
    const localPutConnect = await http(station.door, "/admin-api/connects/s1", {
      method: "PUT",
      body: { name: "updated-while-locked" },
    });
    assert.equal(localPutConnect.status, 503, `locked local PUT /admin-api/connects/s1 must be 503 before write: ${localPutConnect.text}`);
    //    R8 P1: While locked, local PUT /admin-api/feishu/connects/f1/secret must reject BEFORE writing (503, secret unchanged).
    const localFeishuSecret = await http(station.door, "/admin-api/feishu/connects/f1/secret", {
      method: "PUT",
      body: { appSecret: "sec_new" },
    });
    assert.equal(localFeishuSecret.status, 503, `locked local PUT /admin-api/feishu/connects/f1/secret must be 503 before write: ${localFeishuSecret.text}`);
    assert.equal(
      (readJson(join(a.data, "config.json")).connects as Array<any>).find((c) => c.id === "f1")?.feishu?.appSecret,
      "sec_old",
      "rejected PUT /feishu/connects/f1/secret must not overwrite config.json",
    );
    //    P2: Independent validation POST /admin-api/slack/verify does NOT return overview -> must still return 200 while locked!
    const localSlackVerify = await http(station.door, "/admin-api/slack/verify", { body: {} });
    assert.equal(localSlackVerify.status, 200, `locked POST /admin-api/slack/verify must stay 200: ${localSlackVerify.text}`);
    assert.ok(Array.isArray(localSlackVerify.json?.errors) && localSlackVerify.json.errors.length > 0, `slack/verify errors: ${localSlackVerify.text}`);
    //    Close epDrop (MemberNote::Gone -> profiles.gone(token) immediately frees 32 -> 0 before unlock),
    //    then confirm home.conn's requests are admitted and parked (would fail with 503 if profiles.gone(token) were removed).
    await epDrop.close();
    await Promise.all(droppedReqs);
    await left(station, epDrop);
    // 1b. P1-1 + R8 P2-2:
    //     First verify an async POST /profiles whose member disconnects mid-probe releases its slot and does NOT park on completion;
    //     then verify a live async POST /profiles with paused probe holds its reserved slot while 32 GETs try to fill the queue.
    let goneArrived!: () => void;
    let releaseGone!: () => void;
    const goneSeen = new Promise<void>((r) => { goneArrived = r; });
    const goneGate = new Promise<void>((r) => { releaseGone = r; });
    let revArrived!: () => void;
    let releaseRev!: () => void;
    const revSeen = new Promise<void>((r) => { revArrived = r; });
    const revGate = new Promise<void>((r) => { releaseRev = r; });
    const mockApi = createServer(async (req, res) => {
      const auth = String(req.headers["x-api-key"] ?? req.headers["authorization"] ?? "");
      if (auth.includes("sk-gone")) {
        goneArrived();
        await goneGate;
      } else if (auth.includes("sk-review")) {
        revArrived();
        await revGate;
      }
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ data: [{ id: "deepseek-chat" }] }));
    });
    await new Promise<void>((r) => mockApi.listen(0, "127.0.0.1", () => r()));
    cleanupFns.push(() => { releaseGone(); releaseRev(); mockApi.closeAllConnections(); mockApi.close(); });
    const mockPort = (mockApi.address() as { port: number }).port;
    const epGone = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const goneConn = await openAdminConn(epGone, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", epGone.id()));
    const goneProfBody = Buffer.from(JSON.stringify({ name: "GoneProf", runtime: "claude", access: { kind: "api-provider", provider: "custom", protocol: "anthropic", endpoint: `http://127.0.0.1:${mockPort}`, key: "sk-gone" } }));
    const goneProfReq = adminCall(
      goneConn.conn,
      "POST",
      "/profiles",
      { "content-type": "application/json", "idempotency-key": "r10-gone-prof-key" },
      goneProfBody,
    ).catch(() => null);
    await goneSeen;
    // 31 of 32 GETs fill the queue beside the slot GoneProf holds: the one refused says all 32 reached the actor.
    const epFill = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    let epFillClosed: Promise<void> | null = null;
    const closeEpFill = () => (epFillClosed ??= epFill.close());
    cleanupFns.push(closeEpFill);
    const fillConn = await openAdminConn(epFill, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", epFill.id()));
    let settledFill = 0;
    const fillReqs = Array.from({ length: 32 }, () => adminCall(fillConn.conn, "GET", "/overview").then((r) => { settledFill++; return r; }).catch(() => null));
    const fillOverflow = await Promise.race(fillReqs);
    assert.equal(fillOverflow?.status, 503, `32nd GET while GoneProf's async POST /profiles holds 1 reserved slot must hit 503: ${fillOverflow?.body}`);
    // (a DELETE of no connect takes no slot: refused 503 while none is free, else 400)
    const noConnect = () => adminCall(home.conn, "DELETE", "/connects/none-such");
    await epGone.close();
    await goneProfReq;
    await left(station, epGone);
    const heldByGone = await noConnect();
    assert.equal(heldByGone.status, 503, `GoneProf keeps its slot until its probe ends, its member gone: ${heldByGone.body}`);
    releaseGone();
    // GoneProf ends without parking: its slot comes free while the 31 GETs stay parked (parked for nobody, it never would).
    await given("GoneProf's slot free", async () => (await noConnect()).status === 400, station.err);
    // Now start live Review profile: it takes that slot, the only one free.
    const reviewProfilePromise = adminCall(
      home.conn,
      "POST",
      "/profiles",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ name: "Review", runtime: "claude", access: { kind: "api-provider", provider: "custom", protocol: "anthropic", endpoint: `http://127.0.0.1:${mockPort}`, key: "sk-review" } })),
    );
    reviewProfilePromise.catch(() => {});
    await revSeen;
    const revOverflow = await adminCall(home.conn, "GET", "/overview");
    assert.equal(revOverflow.status, 503, `32nd GET while async POST /profiles holds 1 reserved slot must hit 503: ${revOverflow.body}`);
    assert.equal(settledFill, 1, `exactly 1 of 32 fill GETs should overflow 503 (GoneProf must leak 0 parked slots), got ${settledFill}`);
    releaseRev();
    await given("Review written", () => ((readJson(join(a.data, "config.json")).profiles ?? []) as Array<{ id: string }>).some((p) => p.id === "review"), station.err);
    await closeEpFill();
    await Promise.all(fillReqs);
    await left(station, epFill);
    mockApi.closeAllConnections();
    await new Promise<void>((r) => mockApi.close(() => r()));
    // 2. While STILL locked, send member GET /overview, local GET /admin-api/overview, PUT /auto-chats, POST /profiles, and POST /comma/connects (P1-1).
    //    All must park (not settle before COMMIT, not 503) while both member GET /jobs and local GET /admin-api/jobs still answer 200 immediately.
    let commaSettled = false;
    let localOverviewSettled = false;
    const overviewPromise = adminCall(home.conn, "GET", "/overview");
    const localOverviewPromise = http(station.door, "/admin-api/overview").then((r) => { localOverviewSettled = true; return r; });
    const autoChatsPromise = adminCall(home.conn, "PUT", "/auto-chats", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ enabled: true })));
    const createProfilePromise = adminCall(
      home.conn,
      "POST",
      "/profiles",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ name: "Ordinary", runtime: "claude", access: { kind: "env" } })),
    );
    const createCommaPromise = adminCall(
      home.conn,
      "POST",
      "/comma/connects",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ line: "comma http://127.0.0.1:9999 testtoken1234", bind: { runtime: "claude" } })),
    ).then((r) => { commaSettled = true; return r; });
    for (const pending of [overviewPromise, localOverviewPromise, autoChatsPromise, createProfilePromise, createCommaPromise]) {
      pending.catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 120));
    const jobs = await adminCall(home.conn, "GET", "/jobs");
    assert.equal(jobs.status, 200, jobs.body);
    const localJobs = await http(station.door, "/admin-api/jobs");
    assert.equal(localJobs.status, 200, localJobs.text);
    assert.equal(localOverviewSettled, false, "local GET /admin-api/overview must stay parked while DB write lock is held (no premature 503)");
    assert.equal(commaSettled, false, "POST /comma/connects must stay parked while DB write lock is held (no premature 503)");
    // Release write lock so background run_session_counts_worker completes install + backfill and drains all parked asks.
    holder.exec("COMMIT");
    const [ov, localOv, ac, prof, comma, reviewProf] = await Promise.all([overviewPromise, localOverviewPromise, autoChatsPromise, createProfilePromise, createCommaPromise, reviewProfilePromise]);
    assert.equal(localOv.status, 200, localOv.text);
    assert.equal(localOv.json?.counts?.sessions, 40, `local overview counts.sessions == 40, got ${localOv.text}`);
    assert.equal(ov.status, 200, ov.body);
    const parsed = JSON.parse(ov.body);
    assert.equal(parsed.counts.sessions, 40, `overview counts.sessions == 40, got ${ov.body}`);
    const s1After = ((parsed.connects ?? []) as Array<{ id: string; name?: string }>).find((c) => c.id === "s1");
    assert.notEqual(s1After?.name, "updated-while-locked", `rejected local PUT /admin-api/connects/s1 must not persist rename: ${ov.body}`);
    assert.equal(reviewProf.status, 200, `async POST /profiles with reserved slot must succeed with 200 (never 503): ${reviewProf.body}`);
    const reviewJson = JSON.parse(reviewProf.body);
    assert.equal(reviewJson.id, "review", `async POST /profiles id: ${reviewProf.body}`);
    assert.ok(Array.isArray(reviewJson.overview?.profiles), `async POST /profiles overview.profiles: ${reviewProf.body}`);
    assert.equal(ac.status, 200, ac.body);
    const acJson = JSON.parse(ac.body);
    assert.equal(acJson.autoChats?.enabled, true, `PUT /auto-chats must return full autoChats after backfill: ${ac.body}`);
    assert.equal(acJson.autoChats?.canEdit, true, `PUT /auto-chats canEdit: ${ac.body}`);
    assert.equal(prof.status, 200, prof.body);
    const profJson = JSON.parse(prof.body);
    assert.ok(typeof profJson.id === "string" && profJson.id.length > 0, `POST /profiles id: ${prof.body}`);
    assert.ok(Array.isArray(profJson.overview?.profiles), `POST /profiles must return overview.profiles array after backfill: ${prof.body}`);
    assert.equal(comma.status, 200, comma.body);
    const commaJson = JSON.parse(comma.body);
    assert.equal(commaJson.id, "comma", `POST /comma/connects id: ${comma.body}`);
    const commaConnects = (commaJson.overview?.connects ?? []) as Array<{ id: string }>;
    assert.deepEqual(commaConnects.filter((c) => c.id.startsWith("comma")).map((c) => c.id), ["comma"], `exactly one comma connect created: ${comma.body}`);
    // R9 P1: Retry GoneProf with the original idempotency-key on a fresh connection -> must immediately settle with 200 & original id (never hang or create goneprof-2).
    const retryGoneProf = await withTimeout(
      adminCall(home.conn, "POST", "/profiles", { "content-type": "application/json", "idempotency-key": "r10-gone-prof-key" }, goneProfBody),
      2000,
      () => "idempotent retry of GoneProf hung after disconnect",
    );
    assert.equal(retryGoneProf.status, 200, `idempotent retry of GoneProf must return 200: ${retryGoneProf.body}`);
    const retryGoneJson = JSON.parse(retryGoneProf.body);
    assert.equal(retryGoneJson.id, "goneprof", `idempotent retry must return original id: ${retryGoneProf.body}`);
    const goneIds = ((readJson(join(a.data, "config.json")).profiles ?? []) as Array<{ id: string }>).map((p) => p.id).filter((id) => id.startsWith("goneprof"));
    assert.deepEqual(goneIds, ["goneprof"], `config.json must contain exactly one goneprof profile, got ${JSON.stringify(goneIds)}`);
    const checkDb = new DatabaseSync(dbPath, { timeout: 5000 });
    checkDb.exec("PRAGMA busy_timeout = 5000");
    const meta = checkDb.prepare("SELECT version, complete FROM session_count_meta WHERE id = 1").get() as any;
    assert.equal(meta?.version, 1);
    assert.equal(meta?.complete, 1);
    // R8 P2-1 + R9 P2-2: Missing session_count_groups table must reject POST /profiles BEFORE writing (500, exact before/after ID list unchanged).
    const beforeNoGroupsIds = ((readJson(join(a.data, "config.json")).profiles ?? []) as Array<{ id: string }>).map((p) => p.id);
    checkDb.exec("DROP TABLE session_count_groups");
    const noGroupsProf = await adminCall(
      home.conn,
      "POST",
      "/profiles",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ name: "NoGroups", runtime: "claude", access: { kind: "env" } })),
    );
    assert.equal(noGroupsProf.status, 500, `missing session_count_groups POST /profiles must be 500 before write: ${noGroupsProf.body}`);
    assert.match(noGroupsProf.body, /session_count_groups/);
    const afterNoGroupsIds = ((readJson(join(a.data, "config.json")).profiles ?? []) as Array<{ id: string }>).map((p) => p.id);
    assert.deepEqual(afterNoGroupsIds, beforeNoGroupsIds, "rejected POST /profiles when session_count_groups is missing must persist 0 profiles");
    // R9 P2-1: Missing session_count_meta id=1 row must reject POST /profiles BEFORE writing (500, 0 profiles persisted).
    checkDb.exec("DELETE FROM session_count_meta WHERE id = 1");
    const noMarkerProf = await adminCall(
      home.conn,
      "POST",
      "/profiles",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ name: "Marker", runtime: "claude", access: { kind: "env" } })),
    );
    assert.equal(noMarkerProf.status, 500, `missing session_count_meta row POST /profiles must be 500 before write: ${noMarkerProf.body}`);
    assert.match(noMarkerProf.body, /version marker is missing/);
    const afterMarkerIds = ((readJson(join(a.data, "config.json")).profiles ?? []) as Array<{ id: string }>).map((p) => p.id);
    assert.deepEqual(afterMarkerIds, beforeNoGroupsIds, "rejected POST /profiles when session_count_meta row is missing must persist 0 profiles");
    // Permanent error (version=2): GET /overview, PUT /auto-chats, and POST /profiles must all return HTTP 500 (never 200 {}).
    checkDb.exec("INSERT INTO session_count_meta(id, version, complete) VALUES(1, 2, 1)");
    checkDb.close();
    const errGet = await adminCall(home.conn, "GET", "/overview");
    assert.equal(errGet.status, 500, `version=2 GET /overview must be 500: ${errGet.body}`);
    const errAc = await adminCall(home.conn, "PUT", "/auto-chats", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ enabled: false })));
    assert.equal(errAc.status, 500, `version=2 PUT /auto-chats must be 500: ${errAc.body}`);
    const errProf = await adminCall(
      home.conn,
      "POST",
      "/profiles",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ name: "Second", runtime: "claude", access: { kind: "env" } })),
    );
    assert.equal(errProf.status, 500, `version=2 POST /profiles must be 500: ${errProf.body}`);
  } finally {
    for (const fn of cleanupFns) { try { await fn(); } catch {} }
    try { holder.exec("ROLLBACK"); } catch {}
    holder.close();
    await ep.close();
    await station.stop();
  }
  };
  // 3. P1-2: Permanent worker DDL failure (pre-existing session_count_seen) must fail both parked GET and subsequent GET with 500 (never hang).
  const runB = async () => {
  const b = stationDir({ language: "en", connects: [] });
  const bMem = { workspace: "w1", workspace_name: "Home", name: "b", peers: [{ id: b.id, name: "b", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const pb = await plane(() => ({ ...bMem, workspaces: [] }));
  mkdirSync(join(b.data, "mesh"), { recursive: true });
  writeFileSync(join(b.data, "mesh", "cloud.json"), JSON.stringify({ ...bMem, station: b.id, origin: pb.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const dbPathB = join(b.data, "stillfail.db");
  copyFileSync(templateDbPath, dbPathB);
  const holderB = new DatabaseSync(dbPathB, { timeout: 5000 });
  holderB.exec("BEGIN IMMEDIATE");
  const stationB = await launch(b.data, b.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "b", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const epB = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const portB = await given("stationB mesh listening", () => stationB.meshPort(), stationB.err);
    const connB = await openAdminConn(epB, b.id, `127.0.0.1:${portB}`, signMemberJwt("w1", epB.id()));
    const firstGet = adminCall(connB.conn, "GET", "/overview");
    await new Promise((r) => setTimeout(r, 80));
    holderB.exec("CREATE TABLE session_count_seen (bad INTEGER); COMMIT");
    const firstRes = await firstGet;
    assert.equal(firstRes.status, 500, `first parked GET after worker DDL failure must be 500: ${firstRes.body}`);
    assert.match(firstRes.body, /session_count_seen/);
    const secondRes = await withTimeout(
      adminCall(connB.conn, "GET", "/overview"),
      2000,
      () => "second GET /overview hung after permanent worker failure",
    );
    assert.equal(secondRes.status, 500, `second GET after worker DDL failure must immediately be 500: ${secondRes.body}`);
    assert.match(secondRes.body, /session_count_seen/);
  } finally {
    try { holderB.exec("ROLLBACK"); } catch {}
    holderB.close();
    await epB.close();
    await stationB.stop();
  }
  };
  // 4. R11 P1: 31 parked GET /overview + concurrent member PUT/DELETE /connects/:id must reserve slot in ConnectsDoor::later
  // so every 503-rejected PUT/DELETE leaves config.json completely untouched (no post-write 503).
  const runC = async () => {
  const cConnects = ["c1", "c2", "c3", "c4", "c5", "c6"].map((id, idx) => ({
    id,
    type: "slack",
    botToken: `xoxb-test-${idx}`,
    appToken: `xapp-test-${idx}`,
    requireMention: true,
    bind: { runtime: "claude" },
  }));
  const c = stationDir({ language: "en", connects: cConnects });
  const cMem = { workspace: "w1", workspace_name: "Home", name: "c", peers: [{ id: c.id, name: "c", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const pc = await plane(() => ({ ...cMem, workspaces: [] }));
  mkdirSync(join(c.data, "mesh"), { recursive: true });
  writeFileSync(join(c.data, "mesh", "cloud.json"), JSON.stringify({ ...cMem, station: c.id, origin: pc.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const dbPathC = join(c.data, "stillfail.db");
  copyFileSync(templateDbPath, dbPathC);
  // The Bot API as a new Telegram connect asks it about its token: answered that the token is wrong, once `refuseBot`.
  let botAsked!: () => void;
  let refuseBot!: () => void;
  const botSeen = new Promise<void>((r) => { botAsked = r; });
  const botGate = new Promise<void>((r) => { refuseBot = r; });
  const botApi = createServer(async (_req, res) => {
    botAsked();
    await botGate;
    res.writeHead(401, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
  });
  await new Promise<void>((r) => botApi.listen(0, "127.0.0.1", () => r()));
  const botUrl = `http://127.0.0.1:${(botApi.address() as { port: number }).port}`;
  const holderC = new DatabaseSync(dbPathC, { timeout: 5000 });
  holderC.exec("BEGIN IMMEDIATE");
  const stationC = await launch(c.data, c.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "c", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_TELEGRAM_API_URL: botUrl });
  const epC = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const portC = await given("stationC mesh listening", () => stationC.meshPort(), stationC.err);
    const connC = await openAdminConn(epC, c.id, `127.0.0.1:${portC}`, signMemberJwt("w1", epC.id()));
    // Each request comes on a stream of its own, so the order sent is not the order they reach the actor in. A Telegram
    // connect being added holds one slot while 32 GETs ask for the 31 left: the one refused says all 32 reached the
    // actor and 31 are parked. The connect is then refused, its slot let go before its answer: one slot is free.
    const adding = adminCall(
      connC.conn,
      "POST",
      "/telegram/connects",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ bind: { runtime: "claude" }, telegram: { botToken: `123456789:${"A".repeat(35)}` } })),
    );
    adding.catch(() => {});
    await Promise.race([botSeen, adding.then((r) => { throw new Error(`POST /telegram/connects answered before its bot was asked: ${r.status} ${r.body}`); })]);
    const parkedGets = Array.from({ length: 32 }, () => {
      const p = adminCall(connC.conn, "GET", "/overview");
      p.catch(() => {});
      return p;
    });
    const overflowC = await Promise.race(parkedGets);
    assert.equal(overflowC.status, 503, `32nd GET while a connect being added holds 1 slot must hit 503: ${overflowC.body}`);
    refuseBot();
    const added = await adding;
    assert.equal(added.status, 400, `a connect with a wrong bot token must be refused: ${added.body}`);
    const putIds = ["c1", "c2", "c3"];
    const delIds = ["c4", "c5", "c6"];
    const answeredBeforeCommit: number[] = [];
    let resolveFive503!: () => void;
    const five503Ready = new Promise<void>((resolve) => { resolveFive503 = resolve; });
    const trackWrite = (p: Promise<{ status: number; body: string }>) =>
      p.then((r) => {
        answeredBeforeCommit.push(r.status);
        if (answeredBeforeCommit.filter((status) => status === 503).length === 5) resolveFive503();
        return r;
      });
    const putPromises = putIds.map((id, idx) =>
      trackWrite(adminCall(
        connC.conn,
        "PUT",
        `/connects/${id}`,
        { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ id, type: "slack", botToken: `xoxb-test-${idx}`, appToken: `xapp-test-${idx}`, requireMention: false, bind: { runtime: "claude" } })),
      )),
    );
    const delPromises = delIds.map((id) => trackWrite(adminCall(connC.conn, "DELETE", `/connects/${id}`)));
    for (const pending of [...putPromises, ...delPromises]) {
      pending.catch(() => {});
    }
    await withTimeout(
      five503Ready,
      5000,
      () => `expected 5 concurrent writes to be rejected 503 before COMMIT, got ${answeredBeforeCommit.filter((status) => status === 503).length} (answered: ${JSON.stringify(answeredBeforeCommit)})`,
    );
    holderC.exec("COMMIT");
    const [getRes, putRes, delRes] = await Promise.all([
      Promise.all(parkedGets),
      Promise.all(putPromises),
      Promise.all(delPromises),
    ]);
    assert.deepEqual(getRes.map((r) => r.status).sort(), [...Array.from({ length: 31 }, () => 200), 503], "the 31 parked GETs are answered, the one refused above stays the only one");
    const allWrites = [...putRes, ...delRes];
    assert.equal(allWrites.filter((r) => r.status === 200).length, 1, `exactly 1 concurrent write should claim the 32nd slot: ${JSON.stringify(allWrites.map((r) => r.status))}`);
    assert.equal(allWrites.filter((r) => r.status === 503).length, 5, `remaining 5 concurrent writes must be rejected 503: ${JSON.stringify(allWrites.map((r) => r.status))}`);
    const afterConnects = (readJson(join(c.data, "config.json")).connects ?? []) as Array<{ id: string; requireMention?: boolean }>;
    const byId = new Map(afterConnects.map((x) => [x.id, x]));
    putIds.forEach((id, i) => {
      const entry = byId.get(id);
      assert.ok(entry, `PUT connect ${id} must still exist`);
      if (putRes[i].status === 503) {
        assert.equal(entry!.requireMention, true, `503-rejected PUT /connects/${id} must NOT mutate config.json`);
      } else {
        assert.equal(entry!.requireMention, false, `200-accepted PUT /connects/${id} must persist requireMention=false`);
      }
    });
    delIds.forEach((id, i) => {
      const entry = byId.get(id);
      if (delRes[i].status === 503) {
        assert.ok(entry, `503-rejected DELETE /connects/${id} must NOT delete connect from config.json`);
      } else {
        assert.equal(entry, undefined, `200-accepted DELETE /connects/${id} must delete connect from config.json`);
      }
    });
  } finally {
    refuseBot();
    botApi.closeAllConnections();
    botApi.close();
    try { holderC.exec("ROLLBACK"); } catch {}
    holderC.close();
    await epC.close();
    await stationC.stop();
  }
  };
  await Promise.all([runPrimary(), runB(), runC()]);
});
});

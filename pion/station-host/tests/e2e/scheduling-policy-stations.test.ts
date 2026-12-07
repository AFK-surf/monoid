// A workspace's scheduling policy between two real hosts (host_sessions scheduling_door.pion, scheduling_sync.pion,
// host_mesh hub_sched.pion): written by an owner's device on one, kept level on the other with no clock, over loopback
// iroh alone and through a hub of the test's that keeps the stations' `scheduling_policy` STATE records; and what the
// policy then decides over the two stations as they really describe themselves (their accounts' sessions counted by
// real turns under way): a chat stays on the main station while it has a session free, goes to the standby once it is
// full or away, and is refused rather than run across egress groups. Under scripts/native.ts run (mesh runner), as
// ways-told.test.ts.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, closers, fresh, given, http, launch, type Launched, readJson, rows, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();

const KIND = "scheduling_policy";
const policyOf = (rule: string) => ({
  version: 1, mode: "enforce",
  pools: [{ name: "edge", labels: { zone: "edge" } }],
  rules: [{ id: rule, match: { kind: "chat_placement" }, tiers: [{ name: "edge", pool: "edge" }, { name: "any" }], spilloverOn: ["any"] }],
});

type Item = { kind: string; key: string; from: string; seq: number; value: any; deleted: boolean };

/// The control plane of the test's and, at `/hub`, a hub that keeps STATE as Monoid Hub does for this kind: a put is
/// kept under its key, answered with its sequence and told to the workspace's other stations; a sync answers what was
/// kept after a sequence. A station's ask of another is carried to it and its reply back, and one asked of every
/// station at once (`fanout.ask`: the directory's `describe`) answered once each replied, as the hub carries them.
async function plane(stateOf: (station: string) => object, withHub: boolean) {
  const presence = new Map<WebSocket, string>();
  const hubs = new Map<WebSocket, string>();
  const items = new Map<string, Item>();
  const puts: Item[] = [];
  const syncs: { station: string; kinds: string[]; afterSeq: number }[] = [];
  const asked = new Map<string, { from: WebSocket; id: string; fan?: { id: string; answers: Record<string, object>; left: number }; station?: string }>();
  let seq = 0;
  let asks = 0;
  let hubUrl = "";
  const server = httpServer(async (req, res) => {
    for await (const _ of req) void _;
    if (req.method === "POST" && req.url === "/v1/stations/hub/token") {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        hub_url: hubUrl, token: "test-hub-token", expires_at: Math.floor(Date.now() / 1000) + 1200, workspaces: ["w1"],
      }));
    }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const wss = new WebSocketServer({ noServer: true });
  const state = (station: string) => ({ type: "state", relay_urls: [], revocations: [], ...stateOf(station), ...(withHub ? { hub: { url: hubUrl, workspaces: ["w1"] } } : {}) });
  const send = (ws: WebSocket, station: string) => { if (ws.readyState === 1) ws.send(JSON.stringify(state(station))); };
  server.on("upgrade", (req, socket, head) => {
    if (req.url?.startsWith("/v1/stations/connect")) {
      const station = String(req.headers["x-stillfail-station"] ?? "");
      return void wss.handleUpgrade(req, socket, head, (ws) => {
        presence.set(ws, station);
        ws.on("close", () => presence.delete(ws));
        ws.on("error", () => presence.delete(ws));
        ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
        send(ws, station);
      });
    }
    if (!withHub || !req.url?.startsWith("/hub")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("close", () => hubs.delete(ws));
      ws.on("error", () => hubs.delete(ws));
      ws.on("message", (m, bin) => {
        if (bin) return;
        const f = JSON.parse(String(m));
        const say = (frame: object) => { if (ws.readyState === 1) ws.send(JSON.stringify(frame)); };
        if (f.type === "hello") {
          hubs.set(ws, f.station);
          say({ type: "welcome", protocol: 1, hubId: "test", station: f.station, epoch: f.epoch, caps: ["streams-v1"] });
        } else if (f.type === "ping") say({ type: "pong", id: f.id });
        else if (f.type === "state.sync") {
          syncs.push({ station: hubs.get(ws) ?? "", kinds: f.kinds ?? [], afterSeq: f.afterSeq });
          const kept = [...items.values()].filter((i) => i.seq > f.afterSeq && (f.kinds ?? []).includes(i.kind));
          say({ type: "state.sync.ok", id: f.id, workspace: f.workspace, full: f.full === true, headSeq: seq, items: kept });
        } else if (f.type === "state.put") {
          const from = hubs.get(ws) ?? "";
          const item: Item = { kind: f.kind, key: f.key, from, seq: ++seq, value: f.value, deleted: false };
          items.set(`${f.kind}\n${f.key}`, item);
          puts.push(item);
          say({ type: "state.put.ok", id: f.id, seq: item.seq });
          for (const [other] of hubs) if (other !== ws && other.readyState === 1) other.send(JSON.stringify({ type: "state.event", workspace: f.workspace, ...item }));
        } else if (f.type === "ask") {
          const to = [...hubs].find(([, st]) => st === f.to)?.[0];
          if (to === undefined || to.readyState !== 1) return say({ type: "ask.err", id: f.id, code: "no_link", error: "not linked to that station" });
          const id = `q${++asks}`;
          asked.set(id, { from: ws, id: f.id });
          to.send(JSON.stringify({ type: "ask.in", id, workspace: f.workspace, from: hubs.get(ws) ?? "", request: f.request }));
        } else if (f.type === "fanout.ask") {
          const others = [...hubs].filter(([other]) => other !== ws && other.readyState === 1);
          const fan = { id: f.id as string, answers: {} as Record<string, object>, left: others.length };
          if (others.length === 0) return say({ type: "fanout.ask.ok", id: f.id, answers: {} });
          for (const [other, station] of others) {
            const id = `q${++asks}`;
            asked.set(id, { from: ws, id: f.id, fan, station });
            other.send(JSON.stringify({ type: "ask.in", id, workspace: f.workspace, from: hubs.get(ws) ?? "", request: f.request }));
          }
        } else if (f.type === "reply") {
          const q = asked.get(f.id);
          asked.delete(f.id);
          if (q === undefined || q.from.readyState !== 1) return;
          if (q.fan !== undefined) {
            q.fan.answers[q.station!] = f.error === undefined ? { ok: f.result } : { error: String(f.error) };
            if (--q.fan.left === 0) q.from.send(JSON.stringify({ type: "fanout.ask.ok", id: q.fan.id, answers: q.fan.answers }));
          } else q.from.send(JSON.stringify(f.error === undefined ? { type: "ask.ok", id: q.id, result: f.result } : { type: "ask.err", id: q.id, code: "refused", error: String(f.error) }));
        } else if (f.type === "tell") say({ type: "tell.err", id: f.id, code: "no_link", error: "not linked to that station" });
      });
      ws.send(JSON.stringify({ type: "challenge", nonce: `sched-${randomBytes(6).toString("hex")}` }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const authority = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  hubUrl = `ws://${authority}/hub`;
  closers.push(() => {
    for (const s of [...presence.keys(), ...hubs.keys()]) s.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  const push = () => { for (const [ws, st] of presence) send(ws, st); };
  const recordsOf = (station: string) => puts.filter((i) => i.kind === KIND && i.key === station);
  /// What `station` said of itself to the hub, each time it changed: its `describe` records.
  const describesOf = (station: string) => puts.filter((i) => i.kind === "describe" && i.key === station).map((i) => i.value);
  return { origin: `http://${authority}`, state, push, puts, syncs, recordsOf, describesOf, onHub: (station: string) => [...hubs.values()].includes(station) };
}

/// A fake Claude Code whose every turn stays under way until `<out>/release` is there (then ends as answered).
function heldClaude(dir: string) {
  writeFileSync(join(dir, "claude"), `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do case "$1" in --session-id|--resume) sid="$2"; shift ;; esac; shift; done
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  while [ ! -f "$FAKE_OUT/release" ]; do sleep 0.1; done
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`);
  chmodSync(join(dir, "claude"), 0o755);
}

/// Two hosts of workspace w1 and an owner's device, with what a test does to them. `configs`: each station's
/// config.json; `held`: their turns stay under way until released.
async function workspace(withHub: boolean, configs: [object, object] = [{}, {}], held = false) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en", ...configs[0] }), stationDir({ language: "en", ...configs[1] })];
  const out = fresh("out");
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const p = await plane((st) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys }), withHub);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    const { type: _type, ...kept } = p.state(s.id) as Record<string, unknown>;
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", ...kept }));
  }
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const device = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const running: Launched[] = [];
  const start = async (s: typeof a) => {
    const name = s === a ? "a" : "b";
    const bin = binOf(`${name}-reply`);
    if (held) heldClaude(bin);
    const up = await launch(s.data, s.app, { PATH: bin, FAKE_OUT: out, FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    running.push(up);
    const port = await given(`${name}'s mesh`, () => up.meshPort(), up.err);
    peers[s === a ? 0 : 1]!.ips = [`127.0.0.1:${port}`];
    p.push();
    await given(`${name} online at the plane`, () => readJson(join(s.data, "run", "presence.json"))?.online === true, up.err);
    return { up, port };
  };
  /// A member's connection to a station: an owner's unless `role` says otherwise.
  const door = async (s: typeof a, port: number, role = "owner") => {
    const to = await openAdminConn(device, s.id, `127.0.0.1:${port}`, signMemberJwt("w1", device.id(), role));
    assert.ok(to.helloReply.ok, JSON.stringify(to.helloReply));
    return to.conn;
  };
  const stopAll = async () => {
    await device.close();
    for (const up of running) await up.stop();
  };
  return { a, b, p, out, start, door, stopAll, detail: () => running.map((up, i) => `[${i}] ${up.err()}`).join("\n") };
}

const kept = async (conn: Connection) => {
  const r = await adminCall(conn, "GET", "/scheduling/policy");
  assert.equal(r.status, 200, r.body);
  return JSON.parse(r.body) as { epoch: number; policyHash: string; policy: any };
};
const write = (conn: Connection, policy: object, expectedEpoch?: number) =>
  adminCall(conn, "PUT", "/scheduling/policy", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ policy, ...(expectedEpoch === undefined ? {} : { expectedEpoch }) })));

test("a scheduling policy an owner writes on one station stands on the other, and a station back from a stop catches up (iroh alone)", { skip, timeout: 90_000 }, async () => {
  const w = await workspace(false);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    assert.deepEqual([(await kept(toA)).epoch, (await kept(toB)).epoch], [0, 0], "none kept at first");
    // Only an owner or admin writes it.
    const member = await w.door(w.a, ra.port, "member");
    assert.equal((await write(member, policyOf("first"))).status, 403);

    const put = await write(toA, policyOf("first"));
    assert.equal(put.status, 200, put.body);
    const first = JSON.parse(put.body);
    assert.equal(first.epoch, 1);
    assert.match(first.policyHash, /^[0-9a-f]{64}$/);
    const onB = await given("B keeps A's policy", async () => { const k = await kept(toB); return k.epoch === 1 ? k : null; }, w.detail);
    assert.deepEqual([onB.policyHash, onB.policy], [first.policyHash, first.policy], "the same policy by epoch and hash");
    // A write that read an older epoch is refused, whichever station it is made on.
    const stale = await write(toB, policyOf("stale"), 0);
    assert.equal(stale.status, 409, stale.body);

    // B stops; the policy is written again on A meanwhile; B, started again, is brought level.
    await rb.up.stop();
    const again = await write(toA, policyOf("second"), 1);
    assert.equal(again.status, 200, again.body);
    const second = JSON.parse(again.body);
    assert.equal(second.epoch, 2);
    const rb2 = await w.start(w.b);
    const toB2 = await w.door(w.b, rb2.port);
    assert.equal((await kept(toB2)).epoch <= 2, true);
    const caught = await given("B caught up after its stop", async () => { const k = await kept(toB2); return k.epoch === 2 ? k : null; }, w.detail, 40_000);
    assert.deepEqual([caught.policyHash, caught.policy.rules[0].id], [second.policyHash, "second"]);
    // And the other way: a write on B stands on A.
    const third = JSON.parse((await write(toB2, policyOf("third"), 2)).body);
    assert.equal(third.epoch, 3);
    await given("A keeps B's policy", async () => (await kept(toA)).policyHash === third.policyHash, w.detail);
  } finally {
    await w.stopAll();
  }
});

test("each station puts the policy it keeps on the hub under its own id, and one started while the writer is away reads it from the hub", { skip, timeout: 90_000 }, async () => {
  const w = await workspace(true);
  try {
    // A alone, on the hub: the policy an owner writes is put under A's id, as `sched.policy` carries it.
    const ra = await w.start(w.a);
    await given("A on the hub", () => w.p.onHub(w.a.id), w.detail);
    const toA = await w.door(w.a, ra.port);
    const first = JSON.parse((await write(toA, policyOf("hub-first"))).body);
    assert.equal(first.epoch, 1);
    const recA = await given("A's record on the hub", () => w.p.recordsOf(w.a.id)[0], w.detail);
    assert.deepEqual([recA.from, recA.value.epoch, recA.value.policyHash], [w.a.id, 1, first.policyHash]);
    assert.deepEqual(recA.value.policy, first.policy, "the normalized policy as the station keeps it");
    assert.deepEqual(Object.keys(recA.value), ["epoch", "policyHash", "policy"]);
    assert.ok(w.p.syncs.some((s) => s.station === w.a.id && s.kinds.includes(KIND)), "a welcome's sync asks for the kind");

    // A stops. B starts with nobody to ask over iroh: the hub's STATE alone brings it level, and it puts its own record.
    await ra.up.stop();
    const rb = await w.start(w.b);
    const toB = await w.door(w.b, rb.port);
    const onB = await given("B took the policy from the hub", async () => { const k = await kept(toB); return k.epoch === 1 ? k : null; }, w.detail, 40_000);
    assert.deepEqual([onB.policyHash, onB.policy], [first.policyHash, first.policy]);
    const recB = await given("B's own record on the hub", () => w.p.recordsOf(w.b.id)[0], w.detail);
    assert.deepEqual([recB.from, recB.value.epoch, recB.value.policyHash], [w.b.id, 1, first.policyHash]);

    // B writes the next one while A is away; A, back, puts what it kept on its new connection, reads B's newer record
    // and puts that one.
    const second = JSON.parse((await write(toB, policyOf("hub-second"), 1)).body);
    assert.equal(second.epoch, 2);
    await given("B's second record", () => w.p.recordsOf(w.b.id).some((r) => r.value.epoch === 2), w.detail);
    const ra2 = await w.start(w.a);
    const toA2 = await w.door(w.a, ra2.port);
    const caught = await given("A caught up", async () => { const k = await kept(toA2); return k.epoch === 2 ? k : null; }, w.detail, 40_000);
    assert.equal(caught.policyHash, second.policyHash);
    await given("A's record of the second", () => w.p.recordsOf(w.a.id).some((r) => r.value.epoch === 2 && r.value.policyHash === second.policyHash), w.detail);
    // No loop: a station puts a policy once a connection, however many records of it the hub tells it.
    const marks = (station: string) => w.p.recordsOf(station).map((r) => r.value.epoch);
    assert.deepEqual(marks(w.b.id), [1, 2], `B's puts: ${JSON.stringify(marks(w.b.id))}`);
    assert.deepEqual(marks(w.a.id).filter((e) => e === 2), [2], `A's puts: ${JSON.stringify(marks(w.a.id))}`);
    assert.ok(marks(w.a.id).filter((e) => e === 1).length <= 2, "A's first policy: once on each of its two connections at most");
    assert.ok(w.p.puts.every((i) => i.kind !== KIND || i.key === i.from), "never under another station's key");
  } finally {
    await w.stopAll();
  }
});

const mainFirst = {
  version: 1, mode: "enforce",
  pools: [{ name: "main", labels: { role: "main" } }, { name: "standby", labels: { role: "standby" } }],
  rules: [{ id: "main-first", match: { kind: "chat_placement" }, tiers: [{ name: "main", pool: "main" }, { name: "standby", pool: "standby" }], spilloverOn: ["any"] }],
};
const subscription = (id: string) => ({ id, name: id, runtime: "claude", home: `homes/${id}`, access: { kind: "subscription" }, maxConcurrentSessions: 8, egressGroup: "egress-east", models: ["claude-opus-5-5"] });
const stationOf = (role: string, account: string) => ({ maxNudges: 0, scheduling: { labels: { role }, egressGroup: "egress-east" }, profiles: [subscription(account)] });

test("a chat is placed on the main station while its account has a session free, on the standby once it is full or away, and nowhere across egress groups", { skip, timeout: 120_000 }, async () => {
  const w = await workspace(true, [stationOf("main", "acct-main"), stationOf("standby", "acct-standby")], true);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    assert.equal((await write(toA, mainFirst)).status, 200);
    await given("the standby keeps the policy", async () => (await kept(toB)).epoch === 1, w.detail);
    // What the standby station's scheduler decides for a new chat, over the stations as they describe themselves now.
    const decide = async (conn: Connection = toB) => {
      const r = await adminCall(conn, "POST", "/scheduling/explain", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ request: { kind: "chat_placement", runtime: "claude", key: "chat-1" } })));
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body) as { decision: { action: string; selected: null | { targetId: string; accountId: string } }; trace: { filteredOut: { targetId: string; accountId: string | null; code: string; detail: string }[] } };
    };
    const placed = async (conn: Connection = toB) => (await decide(conn)).decision.selected?.targetId ?? "(none)";
    const summaryOf = (station: string) => w.p.describesOf(station).at(-1)?.scheduling?.accountSummary;
    // Each station says its accounts by a summary with no account's id: one subscription of the east, none of its 8
    // sessions taken.
    const idle = [{ runtime: "claude", billing: "prepaid", egressGroup: "egress-east", usableCount: 1, maxConcurrent: 8, activeSessions: 0 }];
    assert.deepEqual(await given("the main station's summary", () => summaryOf(w.a.id), w.detail), idle);
    assert.deepEqual(await given("the standby's summary", () => summaryOf(w.b.id), w.detail), idle);
    assert.ok(!JSON.stringify(w.p.describesOf(w.a.id)).includes("acct-main"), "no account id leaves the station");
    await given("placed on the main station", async () => (await placed()) === w.a.id, w.detail);
    assert.equal(await placed(toA), w.a.id, "the main station decides the same");

    // Seven chats on the main station, their turns under way: 7 of 8, the chat still goes there.
    const begin = async () => {
      const made = await http(ra.up.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "acct-main" } });
      assert.equal(made.status, 200, made.text);
      const thread: number = made.json.thread?.id ?? made.json.thread?.thread?.id;
      const sent = await http(ra.up.door, `/admin-api/threads/${thread}/messages`, { body: { text: "hold a session" } });
      assert.ok(sent.status < 300, sent.text);
    };
    const running = () => rows<{ n: number }>(w.a.data, "SELECT COUNT(*) AS n FROM sessions WHERE running = 1")[0]!.n;
    for (let i = 0; i < 7; i++) await begin();
    await given("seven turns under way", () => running() === 7, w.detail);
    await given("7 of 8 said", () => summaryOf(w.a.id)?.[0]?.activeSessions === 7, () => `${JSON.stringify(summaryOf(w.a.id))}\n${w.detail()}`);
    assert.equal(await placed(), w.a.id, "7 of 8: the chat stays on the main station, the busier one");

    // The eighth: full. The next chat goes to the standby, the main station refused for its account's cap.
    await begin();
    await given("8 of 8 said", () => summaryOf(w.a.id)?.[0]?.activeSessions === 8, () => `${JSON.stringify(summaryOf(w.a.id))}\n${w.detail()}`);
    const spilled = await given("placed on the standby", async () => { const d = await decide(); return d.decision.selected?.targetId === w.b.id ? d : null; }, w.detail);
    const why = spilled.trace.filteredOut.find((f) => f.code === "GLOBAL_CAP_REACHED");
    assert.ok(why !== undefined && why.detail.startsWith("8/8 "), JSON.stringify(spilled.trace.filteredOut));
    assert.equal(await placed(toA), w.b.id, "the main station itself sends the chat away");
    // (told to the hub as the count changed, turns begun together told together: never more than once a turn, and
    // never the same count twice)
    const counts = w.p.describesOf(w.a.id).map((d) => d.scheduling?.accountSummary?.[0]?.activeSessions).filter((n) => typeof n === "number") as number[];
    assert.ok(counts[0] === 0 && counts.at(-1) === 8 && counts.every((n, i) => i === 0 || n > counts[i - 1]!), `each describe a new count, rising to 8: ${JSON.stringify(counts)}`);

    // The standby moves to another egress group while its account stays bound to the east: no station may run the
    // chat, and it is refused rather than run across egress groups.
    const moved = await adminCall(toB, "PUT", "/scheduling/station", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ scheduling: { labels: { role: "standby" }, egressGroup: "egress-west" } })));
    assert.equal(moved.status, 200, moved.body);
    const refused = await given("refused across egress groups", async () => { const d = await decide(); return d.decision.action === "reject" ? d : null; }, w.detail);
    assert.equal(refused.decision.selected, null);
    assert.ok(refused.trace.filteredOut.some((f) => f.targetId === w.b.id && f.code === "EGRESS_MISMATCH"), JSON.stringify(refused.trace.filteredOut));
    const back = await adminCall(toB, "PUT", "/scheduling/station", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ scheduling: { labels: { role: "standby" }, egressGroup: "egress-east" } })));
    assert.equal(back.status, 200, back.body);
    await given("the standby again, back in the east", async () => (await placed()) === w.b.id, w.detail);

    // The turns end: the main station has its sessions back and takes chats again.
    writeFileSync(join(w.out, "release"), "1");
    await given("the turns ended", () => running() === 0, w.detail);
    await given("placed on the main station again", async () => (await placed()) === w.a.id, w.detail);

    // The main station away: the standby.
    await ra.up.stop();
    await given("placed on the standby while the main station is away", async () => (await placed()) === w.b.id, w.detail, 40_000);
  } finally {
    await w.stopAll();
  }
});

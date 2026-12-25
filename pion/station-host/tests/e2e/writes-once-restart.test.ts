// A member's keyed write sent again to the process after the one that took it (host_mesh `member_writes_store.pion`):
// what it did is not done twice, whatever ended that process. Each case asks over the member door, waits for the
// effect itself (a row, a call at Slack's stand-in, a file), ends the station, starts it on the same data and sends
// the same request under the same key. Under scripts/native.ts run (mesh runner), as connects-relay.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, closers, fresh, given, launch, plane, readJson, rows, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Answered = { status: number; text: string; json: any };
type SlackSays = (form: URLSearchParams) => unknown | "never";

/// Slack's API as the writes ask it: each call kept, one said `"never"` left without an answer.
async function slackStandIn(over: Record<string, SlackSays> = {}) {
  const calls: { method: string; form: URLSearchParams }[] = [];
  let ts = 0;
  const said: Record<string, SlackSays> = {
    "auth.test": () => ({ ok: true, team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user_id: "UBOT", user: "bot", bot_id: "B1" }),
    "users.info": () => ({ ok: true, user: { real_name: "Mock Bot", profile: { display_name: "Mock Bot" } } }),
    "apps.connections.open": () => ({ ok: true, url: "ws://127.0.0.1:1/never" }),
    "users.conversations": () => ({ ok: true, channels: [{ id: "C1", name: "general" }], response_metadata: { next_cursor: "" } }),
    "users.lookupByEmail": () => ({ ok: false, error: "users_not_found" }),
    "chat.postMessage": () => ({ ok: true, ts: `1700000000.00010${ts++}` }),
    "team.info": () => ({ ok: true, team: { name: "Five", domain: "five" } }),
    ...over,
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const method = (req.url ?? "").split("?")[0]!.replace(/^\/api\//, "");
      const form = new URLSearchParams(body);
      calls.push({ method, form });
      const answer = said[method]?.(form) ?? { ok: false, error: "unknown_method" };
      if (answer === "never") return;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { server.closeAllConnections(); server.close(); });
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    said,
    of: (method: string) => calls.filter((c) => c.method === method),
  };
}

const MOCK_CONNECT = { bind: { runtime: "claude" }, slack: { appToken: "xapp-1-fixture", botToken: "xoxb-fixture" } };

/// A station and the one member who asks it, before and after `again`.
async function rig(config: object = {}, slackApi = "http://127.0.0.1:1/api") {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    ...config,
  });
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: slackApi };
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const start = async () => {
    const station = await launch(a.data, a.app, env);
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const door = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-lin", email: "lin@example.com", name: "Lin" }));
    assert.ok(door.helloReply.ok);
    return { station, door };
  };
  let now = await start();
  const ask = async (method: string, path: string, body?: unknown, key = ""): Promise<Answered> => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(now.door.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(key === "" ? {} : { "idempotency-key": key }), ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  return {
    data: a.data,
    ask,
    err: () => now.station.err(),
    station: () => now.station,
    /// The station ended (killed, or stopped as a hand-over stops it) and the next started on its data.
    /// `meanwhile` runs with neither process there.
    again: async (how: "kill" | "stop", meanwhile = () => {}) => {
      await now.station[how]();
      // (a killed station closes nothing: its asker's end is let go here, not at QUIC's idle timeout)
      now.door.conn.close(0, "gone");
      meanwhile();
      now = await start();
    },
    close: async () => {
      await ep.close();
      await now.station.stop();
    },
  };
}

type Rig = Awaited<ReturnType<typeof rig>>;

async function chatOf(r: Rig): Promise<{ key: string; thread: number }> {
  const made = await r.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
  assert.equal(made.status, 200, made.text);
  return { key: made.json.key, thread: made.json.thread.id };
}

const unknown = (a: Answered, words: string) => {
  assert.equal(a.status, 409, a.text);
  assert.equal(a.json.code, "outcome_unknown", a.text);
  assert.equal(a.json.errorCode?.key, words, a.text);
  assert.ok(String(a.json.error).length > 0, a.text);
};

/// A write whose effect came but whose answer never did, its station ended meanwhile.
async function cutShort(r: Rig, how: "kill" | "stop", asked: () => Promise<Answered>, came: () => boolean) {
  void asked().catch(() => null);
  await given("the write's effect", came, r.err);
  await r.again(how);
}

test("run now, answered and then killed: one run, the same answer", { skip, timeout: 60000 }, async () => {
  const r = await rig();
  try {
    const { key } = await chatOf(r);
    const db = new DatabaseSync(join(r.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log, kind, prompt, paused, schedule_json) VALUES ('sch-1', ?, 'daily', '', '/tmp', 'tok-sch', 'paused', ?, '/tmp/none.log', 'schedule', 'look again', 1, ?)")
      .run(key, Date.now(), JSON.stringify({ kind: "cron", expr: "0 9 * * *", tz: "UTC", mode: "wake" }));
    db.close();
    const runs = () => rows<{ n: number }>(r.data, "SELECT COUNT(*) AS n FROM job_runs WHERE job_id = 'sch-1'")[0]!.n;
    const first = await r.ask("POST", "/jobs/sch-1/trigger", {}, "run-now-1");
    assert.equal(first.status, 200, first.text);
    assert.equal(runs(), 1);
    await r.again("kill");
    const second = await r.ask("POST", "/jobs/sch-1/trigger", {}, "run-now-1");
    assert.equal(runs(), 1, "one press runs it once");
    assert.deepEqual([second.status, second.text], [first.status, first.text]);
    assert.equal((await r.ask("POST", "/jobs/sch-1/trigger", {}, "run-now-2")).status, 200);
    assert.equal(runs(), 2, "pressed again (a new key), it runs again");
  } finally {
    await r.close();
  }
});

async function relayRig(over: Record<string, SlackSays>) {
  const slack = await slackStandIn(over);
  const r = await rig({}, slack.api);
  const made = await r.ask("POST", "/connects", MOCK_CONNECT);
  assert.equal(made.status, 200, made.text);
  const { thread } = await chatOf(r);
  const relay = (key: string) => r.ask("POST", `/threads/${thread}/relay`, { connect: made.json.id, channel: "C1" }, key);
  return { slack, r, relay, posts: () => slack.of("chat.postMessage").length };
}

for (const how of ["kill", "stop"] as const) {
  test(`a relay Slack took and never answered, the station's end a ${how}: posted once, said unknown`, { skip, timeout: 60000 }, async () => {
    const { slack, r, relay, posts } = await relayRig({ "chat.postMessage": () => "never" });
    try {
      await cutShort(r, how, () => relay("relay-1"), () => posts() === 1);
      slack.said["chat.postMessage"] = () => ({ ok: true, ts: "1700000000.000200" });
      const second = await relay("relay-1");
      assert.equal(posts(), 1, "posted once");
      unknown(second, "station.outcomeUnknown.relay");
      const anew = await relay("relay-2");
      assert.equal(anew.status, 200, anew.text);
      assert.equal(posts(), 2, "asked again by the person (a new key), it is posted");
    } finally {
      await r.close();
    }
  });
}

test("a relay kept and answered, then killed: posted once, the same answer", { skip, timeout: 60000 }, async () => {
  const { r, relay, posts } = await relayRig({});
  try {
    const first = await relay("relay-1");
    assert.equal(first.status, 200, first.text);
    await r.again("kill");
    const second = await relay("relay-1");
    assert.equal(posts(), 1, "posted once");
    assert.deepEqual([second.status, second.json.thread, second.json.to], [200, first.json.thread, first.json.to], second.text);
  } finally {
    await r.close();
  }
});

test("a relay Slack refused, sent again to the next process: posted then", { skip, timeout: 60000 }, async () => {
  const { slack, r, relay, posts } = await relayRig({ "chat.postMessage": () => ({ ok: false, error: "not_in_channel" }) });
  try {
    const first = await relay("relay-1");
    assert.equal(first.status, 400, first.text);
    await r.again("kill");
    slack.said["chat.postMessage"] = () => ({ ok: true, ts: "1700000000.000200" });
    const second = await relay("relay-1");
    assert.equal(second.status, 200, second.text);
    assert.equal(posts(), 2);
  } finally {
    await r.close();
  }
});

const CONFIG_TOKEN = { accessToken: "xoxe.xoxp-fixture", refreshToken: "xoxe-1-fixture", expiresAt: Date.now() + 3_600_000, teamId: "T1", by: "lin@example.com" };
const APP_MADE = { ok: true, app_id: "A1", credentials: { client_id: "1.2", client_secret: "fixture-client-secret" } };

test("a Slack app made and never answered, then killed: made once, said unknown", { skip, timeout: 60000 }, async () => {
  const slack = await slackStandIn({ "apps.manifest.create": () => "never" });
  const r = await rig({ slackConfigTokens: [CONFIG_TOKEN] }, slack.api);
  const make = (key: string) => r.ask("POST", "/slack/apps", { team: "T1", settings: { name: "Helper" } }, key);
  const made = () => slack.of("apps.manifest.create").length;
  try {
    await cutShort(r, "kill", () => make("app-1"), () => made() === 1);
    slack.said["apps.manifest.create"] = () => APP_MADE;
    const second = await make("app-1");
    assert.equal(made(), 1, "made once");
    unknown(second, "station.outcomeUnknown.slackApp");
    const anew = await make("app-2");
    assert.equal(anew.status, 200, anew.text);
    // Answered and kept: the same answer from the next process, and no secret of the app's in the store's table.
    await r.again("kill");
    const replay = await make("app-2");
    assert.deepEqual([replay.status, replay.text], [anew.status, anew.text]);
    assert.equal(made(), 2);
    const kept = JSON.stringify(rows(r.data, "SELECT * FROM kept_writes"));
    assert.ok(!kept.includes("fixture-client-secret") && !kept.includes("xoxe"), kept);
  } finally {
    await r.close();
  }
});

test("a Slack configuration token rotated and never answered, then killed: rotated once, said unknown", { skip, timeout: 60000 }, async () => {
  const slack = await slackStandIn({ "tooling.tokens.rotate": () => "never" });
  const r = await rig({}, slack.api);
  const add = (key: string) => r.ask("POST", "/slack/config-tokens", { refreshToken: "xoxe-1-fixture" }, key);
  const rotated = () => slack.of("tooling.tokens.rotate").length;
  try {
    await cutShort(r, "kill", () => add("token-1"), () => rotated() === 1);
    // (Slack takes a refresh token once: the one the first call spent is refused now)
    slack.said["tooling.tokens.rotate"] = () => ({ ok: false, error: "invalid_refresh_token" });
    const second = await add("token-1");
    assert.equal(rotated(), 1, "rotated once");
    unknown(second, "station.outcomeUnknown.slackToken");
    slack.said["tooling.tokens.rotate"] = () => ({ ok: true, token: "xoxe.xoxp-next", refresh_token: "xoxe-1-next", exp: 2_000_000_000, team_id: "T5" });
    const anew = await add("token-2");
    assert.equal(anew.status, 200, anew.text);
    const kept = JSON.stringify(rows(r.data, "SELECT * FROM kept_writes"));
    assert.ok(!kept.includes("xoxe"), kept);
  } finally {
    await r.close();
  }
});

test("a restart asked, then killed: the next process is not told to restart again", { skip, timeout: 60000 }, async () => {
  const r = await rig();
  const told = () => r.station().channelSaid().filter((m: any) => m.restartFront === true).length;
  try {
    const first = await r.ask("POST", "/station/restart", {}, "restart-1");
    assert.equal(first.status, 202, first.text);
    await given("the launcher told", () => told() === 1, r.err);
    await r.again("kill");
    const second = await r.ask("POST", "/station/restart", {}, "restart-1");
    assert.deepEqual([second.status, second.text], [first.status, first.text]);
    const anew = await r.ask("POST", "/station/restart", {}, "restart-2");
    assert.equal(anew.status, 202, anew.text);
    // (its channel read to the end: nothing it said is still on the way)
    const ended = once(r.station().child, "close");
    await r.station().stop();
    await ended;
    assert.equal(told(), 1, "told by the new key alone");
  } finally {
    await r.close();
  }
});

async function driveRig() {
  const root = fresh("drive-root");
  writeFileSync(join(root, "report.txt"), "old\n");
  const r = await rig({ drive: { roots: [root] } });
  const file = join(root, "report.txt");
  const remove = (key: string) => r.ask("POST", "/drive/remove", { root, path: "report.txt", permanent: true }, key);
  return { r, file, remove };
}

test("a file removed for good, then killed, another put in its place: the new one stays", { skip, timeout: 60000 }, async () => {
  const { r, file, remove } = await driveRig();
  try {
    const first = await remove("rm-1");
    assert.equal(first.status, 200, first.text);
    await r.again("kill");
    writeFileSync(file, "new\n");
    const second = await remove("rm-1");
    assert.ok(existsSync(file) && readFileSync(file, "utf8") === "new\n", "the new file stays");
    assert.deepEqual([second.status, second.text], [first.status, first.text]);
    assert.equal((await remove("rm-2")).status, 200);
    assert.ok(!existsSync(file), "asked again (a new key), it goes");
  } finally {
    await r.close();
  }
});

/// The store as a process ended between the two leaves it: the removal begun under `key`, with no answer.
const begunRemoval = (r: Rig, key: string) => {
  const db = new DatabaseSync(join(r.data, "stillfail.db"), { timeout: 5000 });
  db.prepare("INSERT INTO kept_writes (viewer, workspace, path, key, at, status, body) VALUES ('lin@example.com', 'w1', 'POST /drive/remove', ?, ?, 0, '')").run(key, Date.now());
  db.close();
};

test("a removal begun and never answered, the file gone: said done", { skip, timeout: 60000 }, async () => {
  const { r, file, remove } = await driveRig();
  try {
    await r.again("kill", () => { begunRemoval(r, "rm-1"); unlinkSync(file); });
    const second = await remove("rm-1");
    assert.deepEqual([second.status, second.json], [200, { ok: true }], second.text);
  } finally {
    await r.close();
  }
});

test("a removal begun and never answered, a file there: left there, said unknown", { skip, timeout: 60000 }, async () => {
  const { r, file, remove } = await driveRig();
  try {
    await r.again("kill", () => begunRemoval(r, "rm-1"));
    unknown(await remove("rm-1"), "station.outcomeUnknown.driveRemove");
    assert.ok(existsSync(file), "nothing removed");
    assert.equal((await remove("rm-2")).status, 200);
    assert.ok(!existsSync(file), "asked again (a new key), it goes");
  } finally {
    await r.close();
  }
});

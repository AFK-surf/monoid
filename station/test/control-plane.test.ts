// The station's control plane (src/cloud/plane.ts, provider.ts): still.fail cloud's as it always was — its paths,
// tags, both header names and cloud.json unchanged — and Comma's (contract v1 §1–3, §6–7), each against a fake control
// plane that checks every signature. Then which credentials each takes, and a viewer's reads.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Fiber, Layer, Stream, SubscriptionRef } from "effect";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { NOTIFY_MAX_BYTES, makeControlPlane, packNotifyBatches, packNotifyPosts } from "../src/cloud/plane.ts";
import { ROSTER_GRACE_MS, applyState, failureText, lapse } from "../src/cloud/presence.ts";
import { COMMA, STILLFAIL, providerOf, telemetryOrigin } from "../src/cloud/provider.ts";
import { Cloud } from "../src/cloud/state.ts";
import { verifyMember } from "../src/mesh/credential.ts";
import { readOnlyMay } from "../src/api/admin.ts";
import { HANDOVER_FLUSH_MS, stationLog } from "../src/ops/log-export.ts";
import { ControlPlane, DarkWake, Key, Paths, StationConfig, Up } from "../src/services.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";

/// Looks every 20 ms until `what` holds: what comes over real connections has no event here. No deadline (it comes,
/// however slow the machine, or the test hangs).
const until = async (what: () => boolean) => {
  while (!what()) await new Promise((r) => setTimeout(r, 20));
};

/// Enrolled with `provider` in a fake control plane, its plane made and its presence socket held (unless `held` is false:
/// a socket that writes cloud.json as the fake tells it would race a test that points cloud.json elsewhere).
async function enrolled(t: { after(f: () => unknown): void }, provider: "stillfail" | "comma", gateways: string[] = [], held = true) {
  const fake = new FakeControlPlane({ provider, gateways });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "plane-"));
  const said = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", provider);
  } finally {
    console.log = said;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const plane = makeControlPlane({ state, changes: Stream.never, key, up });
  const presence = held ? Effect.runFork(plane.presence) : null;
  t.after(async () => {
    if (presence !== null) await Effect.runPromise(Fiber.interrupt(presence));
    state.close();
    await fake.close();
  });
  return { fake, origin, data, state, key, plane };
}

test("the roster is reached a while after its socket ends, and taken on past that until the station is removed", () => {
  const data = mkdtempSync(join(tmpdir(), "roster-"));
  const s = new Cloud(data);
  const timers: { ms: number; f: () => void }[] = [];
  const after = (ms: number, f: () => void) => timers.push({ ms, f });
  applyState(s, JSON.stringify({ type: "state", peers: [] }));
  assert.equal(s.peersCurrent, true);
  assert.equal(s.reached, true);
  let told = 0;
  const unlisten = s.listen(() => told++);
  // The socket ends: reached until the grace is over with no roster since; the roster is still taken after it.
  lapse(s, after);
  assert.equal(s.reached, true);
  assert.equal(timers[0]!.ms, ROSTER_GRACE_MS);
  timers.shift()!.f();
  assert.equal(s.reached, false);
  assert.equal(s.peersCurrent, true);
  // Told as a fresh roster is: the overview says the station is cut off.
  assert.equal(told, 1);
  unlisten();
  // Back within it: the fresh roster keeps it reached past the old socket's grace.
  applyState(s, JSON.stringify({ type: "state", peers: [] }));
  lapse(s, after);
  applyState(s, JSON.stringify({ type: "state", peers: [] }));
  timers.shift()!.f();
  assert.equal(s.reached, true);
  // Removed: not taken at all, at once.
  s.state = { removed_at: 1 } as any;
  lapse(s, after);
  assert.equal(s.peersCurrent, false);
  assert.equal(s.reached, false);
  assert.equal(timers.length, 0);
  s.close();
});

test("still.fail cloud: enrollment, presence, notices, traces and releases as they always were", async (t) => {
  const { fake, origin, data, state, key, plane } = await enrolled(t, "stillfail");
  const enrolledAt = fake.asked.find((a) => a.path === "/v1/stations/enroll")!;
  assert.deepEqual(enrolledAt.verified, ["stillfail"]);
  // cloud.json as before: no provider, no gateways.
  const file = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8"));
  assert.deepEqual(Object.keys(file), ["origin", "station", "workspace", "workspace_name", "name", "relay_url", "relay_urls", "grant_keys", "peers", "revocations"]);
  assert.equal(state.provider(), "stillfail");

  await until(() => state.reached);
  // Started again before the cloud is heard: the roster it said last is taken, not shown as reached.
  const again = new Cloud(data);
  assert.deepEqual([again.peersCurrent, again.reached], [true, false]);
  again.close();
  const connected = fake.asked.find((a) => a.path === "/v1/stations/connect")!;
  // Signed under its name alone.
  assert.deepEqual(connected.verified, ["stillfail"]);
  assert.equal(connected.headers["x-ember-version"], undefined);
  assert.equal(state.state!.gateway_keys, undefined);

  await Effect.runPromise(plane.notify([{ email: "a@x", title: "t", body: "b" } as any]));
  const notified = fake.asked.find((a) => a.path === "/v1/stations/notify")!;
  assert.deepEqual(notified.verified, ["stillfail-station-notify-v1"]);
  assert.deepEqual(JSON.parse(notified.body.toString()), { notices: [{ email: "a@x", title: "t", body: "b" }] });
  // A notice's own words as a code (`noticeCode`) go to still.fail cloud, which says them in each device's language.
  const coded = { to: ["a@x"], kind: "failed", text: "t", noticeCode: { key: "station.notice.failedWhy", args: { why: "x" } }, at: 1 };
  await Effect.runPromise(plane.notify([coded as any]));
  const sent = fake.asked.filter((a) => a.path === "/v1/stations/notify");
  assert.equal(sent.at(-1)!.body.toString(), JSON.stringify({ notices: [coded] }));

  await Effect.runPromise(plane.traces([{ name: "span" }]));
  const traced = fake.asked.find((a) => a.path === "/v1/telemetry/traces")!;
  assert.deepEqual(traced.verified, ["stillfail-station-telemetry-v1"]);
  assert.equal(JSON.parse(traced.body.toString()).resourceSpans[0].resource.attributes[1].value.stringValue, key.id);

  assert.equal(plane.releaseBase(), origin);
  assert.deepEqual(plane.credential(), STILLFAIL.credential);
});

test("Comma: enrollment, presence with gateways, notices, no traces, releases under /stations", async (t) => {
  const gateway = "ab".repeat(32);
  const { fake, origin, data, state, plane } = await enrolled(t, "comma", [gateway]);
  assert.deepEqual(fake.asked.find((a) => a.path === "/v1/comma/stations/enroll")!.verified, ["comma"]);
  const file = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8"));
  assert.equal(file.provider, "comma");
  assert.deepEqual(file.gateway_keys, [gateway]);
  assert.equal(state.provider(), "comma");

  await until(() => state.reached);
  const connected = fake.asked.find((a) => a.path === "/v1/comma/stations/connect")!;
  assert.deepEqual(connected.verified, ["comma"]);
  assert.equal(connected.headers["x-ember-signature"], undefined, "Comma is sent the still.fail headers only");
  assert.equal(state.state!.workspace, "ws1");

  // The gateways as the presence socket says them, kept in cloud.json.
  fake.gateways = ["cd".repeat(32)];
  fake.push(state.state!.station);
  await until(() => state.state!.gateway_keys?.[0] === "cd".repeat(32));
  assert.deepEqual(JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8")).gateway_keys, ["cd".repeat(32)]);

  await Effect.runPromise(plane.notify([{ email: "a@x" } as any]));
  const notified = fake.asked.find((a) => a.path === "/v1/comma/stations/notify")!;
  assert.deepEqual(notified.verified, ["comma-station-notify-v1"]);
  assert.equal(notified.headers["x-ember-station"], undefined);
  // Comma's validator is not ours to read: a notice goes to it as it always did, without a `noticeCode`, byte for byte.
  const coded = { to: ["a@x"], kind: "failed", text: "t", noticeCode: { key: "station.notice.failedWhy", args: { why: "x" } }, at: 1 };
  await Effect.runPromise(plane.notify([coded as any, { to: ["b@x"], kind: "done", text: "u", at: 2 } as any]));
  const sent = fake.asked.filter((a) => a.path === "/v1/comma/stations/notify");
  assert.equal(sent.at(-1)!.body.toString(), JSON.stringify({ notices: [{ to: ["a@x"], kind: "failed", text: "t", at: 1 }, { to: ["b@x"], kind: "done", text: "u", at: 2 }] }));

  const before = fake.asked.length;
  await Effect.runPromise(plane.traces([{ name: "span" }]));
  assert.equal(fake.asked.length, before, "Comma takes no traces");

  assert.equal(plane.releaseBase(), `${origin}/stations`);
  assert.deepEqual(plane.credential(), COMMA.credential);
});

test("a cloud.json without a provider is still.fail cloud's; one naming another is that one's", () => {
  assert.equal(providerOf(undefined), "stillfail");
  assert.equal(providerOf("stillfail"), "stillfail");
  assert.equal(providerOf("comma"), "comma");
  assert.equal(providerOf("other"), "stillfail");
});

test("telemetryOrigin routes moved still.fail origins directly to monoid while preserving custom origins", () => {
  assert.equal(telemetryOrigin("https://app.still.fail"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://app.still.fail/"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://app.youdid.wtf"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://ember.3720.org"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://app.monoid.build"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(telemetryOrigin("https://cloud.selfhosted.example/"), "https://cloud.selfhosted.example");
});

test("each provider's credentials are taken only where it is the control plane", async () => {
  const fake = new FakeControlPlane({ provider: "comma" });
  const device = "d".repeat(64);
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: "usr_1", email: "a@x", name: "A", ws: "ws1", role: "viewer", device, sid: "s1", iat: now, exp: now + 3600 };
  const keys = { keys: [fake.grant.jwk] };
  const comma = fake.grant.credential({ typ: "comma-member+jwt" }, { ...claims, iss: "comma" });
  const stillfail = fake.grant.credential({ typ: "stillfail-member+jwt" }, { ...claims, iss: "stillfail-cloud" });
  assert.equal(verifyMember(comma, keys, "ws1", device, [], COMMA.credential).viewer.role, "viewer");
  assert.throws(() => verifyMember(comma, keys, "ws1", device, []), /not a member's credential/);
  assert.equal(verifyMember(stillfail, keys, "ws1", device, []).viewer.email, "a@x");
  assert.throws(() => verifyMember(stillfail, keys, "ws1", device, [], COMMA.credential), /not a member's credential/);
  // Its type but another issuer.
  const forged = fake.grant.credential({ typ: "comma-member+jwt" }, { ...claims, iss: "stillfail-cloud" });
  assert.throws(() => verifyMember(forged, keys, "ws1", device, [], COMMA.credential), /not issued/);
  // Revoked by its Comma session.
  assert.throws(() => verifyMember(comma, keys, "ws1", device, [{ kind: "sid", id: "s1", at: now }], COMMA.credential), /revoked/);
});

test("a viewer reads and keeps their own marks, and changes nothing else", () => {
  assert.ok(readOnlyMay({ method: "GET", path: "/chats" }));
  for (const path of ["/screens/desktop/views/end", "/screens/desktop/views/v1/end", "/screens/desktop/views/v1/watch"]) assert.equal(readOnlyMay({ method: "POST", path }), false, path);
  assert.ok(readOnlyMay({ method: "GET", path: "/events" }));
  assert.ok(readOnlyMay({ method: "PUT", path: "/threads/3/read" }));
  // A list read with what the client holds.
  assert.ok(readOnlyMay({ method: "POST", path: "/changed/threads" }));
  assert.ok(readOnlyMay({ method: "POST", path: "/batch" }));
  assert.ok(!readOnlyMay({ method: "POST", path: "/changed/usage" }));
  assert.ok(!readOnlyMay({ method: "POST", path: "/threads/3/messages" }));
  assert.ok(!readOnlyMay({ method: "POST", path: "/sessions" }));
  assert.ok(!readOnlyMay({ method: "PUT", path: "/threads/3/title" }));
  assert.ok(!readOnlyMay({ method: "PUT", path: "/tools/access" }));
  assert.ok(!readOnlyMay({ method: "DELETE", path: "/sessions/k" }));
});

test("a presence socket no address of the cloud took says each address's error, not an empty one", () => {
  // As Node fails a connect when every address it tried failed (autoSelectFamily): an AggregateError with no message.
  const all = Object.assign(new AggregateError([
    Object.assign(new Error("connect ETIMEDOUT 104.21.0.1:443"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("connect EHOSTUNREACH 2606:4700::1:443"), { code: "EHOSTUNREACH" }),
  ]), { code: "ETIMEDOUT" });
  assert.equal(all.message, "");
  assert.equal(failureText(all), "connect ETIMEDOUT 104.21.0.1:443; connect EHOSTUNREACH 2606:4700::1:443");
  assert.equal(failureText(new Error("still.fail cloud answered 502")), "still.fail cloud answered 502");
});

test("telemetry preserves Retry-After on HTTP 429 responses", async (t) => {
  const { createServer } = await import("node:http");
  const { data, key } = await enrolled(t, "stillfail");
  const server = createServer((_req, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "45" });
    res.end(JSON.stringify({ error: "rate_limited" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  const state = new Cloud(data);
  state.state = { ...state.state!, origin: `http://127.0.0.1:${addr.port}` };
  t.after(() => state.close());
  const up = Effect.runSync(SubscriptionRef.make(true));
  const plane = makeControlPlane({ state, changes: Stream.never, key, up });
  await assert.rejects(
    Effect.runPromise(plane.traces([{ name: "span" }])),
    (err: any) => err?.status === 429 && err?.retryAfterMs === 45_000 && /answered 429/.test(err?.message ?? ""),
  );
});

test("ControlPlane layer flushes and detaches stationLog before closing CloudTransport", async (t) => {
  const { createServer } = await import("node:http");
  const { data } = await enrolled(t, "stillfail");
  const received: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/v1/telemetry/logs") {
        const doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        for (const r of doc.resourceLogs[0].scopeLogs[0].logRecords) received.push(r.body.stringValue);
      }
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  const cloudFile = join(data, "mesh", "cloud.json");
  const cloudJson = JSON.parse(readFileSync(cloudFile, "utf8"));
  cloudJson.origin = `http://127.0.0.1:${addr.port}`;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(cloudFile, JSON.stringify(cloudJson));

  const base = Layer.mergeAll(
    Layer.succeed(Paths, { data, app: data }),
    DarkWake.layer, Up.layer,
  );
  const full = ControlPlane.layer.pipe(
    Layer.provide(Layer.mergeAll(base, Key.layer.pipe(Layer.provide(base)), StationConfig.layer.pipe(Layer.provide(base)))),
  );
  let plane!: ReturnType<typeof makeControlPlane>;
  t.after(() => {
    stationLog.configure({ enabled: () => false, station: () => null, version: () => "", home: "" });
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      plane = yield* ControlPlane;
      stationLog.configure({ enabled: () => true, station: () => plane.state.state?.station ?? null, version: () => "0.1.0", home: data });
      stationLog.sendWith((body) => Effect.runPromise(plane.logs(body)), plane);
      stationLog.add({ ms: 1_000, level: "INFO", at: "station", message: "stopping before close", fields: {} });
    }).pipe(Effect.provide(full)),
  );
  // Closing the ControlPlane scope runs LIFO finalizers: stationLog must flush BEFORE CloudState closes CloudTransport.
  assert.deepEqual(received, ["stopping before close"]);
  // Confirm CloudTransport really closed (direct plane.logs now fails), while stationLog was cleanly detached.
  await assert.rejects(Effect.runPromise(plane.logs("{}")), /cloud transport closed/);
  stationLog.add({ ms: 2_000, level: "INFO", at: "station", message: "after detach", fields: {} });
  await stationLog.flush();
  assert.deepEqual(received, ["stopping before close"]);
});

test("ControlPlane.notify splits >20 recipients per notice and >50 notices per POST to match Cloud limits", async (t) => {
  const { fake, plane } = await enrolled(t, "stillfail");
  const makeNotice = (session: string, seq: number, recipients: number) => ({
    to: Array.from({ length: recipients }, (_, i) => `u${i}@example.com`),
    kind: "done",
    session,
    thread: 1,
    seq,
    title: "Build",
    by: "agent",
    text: "finished",
    at: 1_000,
  });

  // 1) Single notice with 45 recipients -> 1 POST with 3 notices (20, 20, 5), fields preserved.
  const start1 = fake.asked.length;
  await Effect.runPromise(plane.notify([makeNotice("s1", 7, 45)]));
  const posts1 = fake.asked.slice(start1).filter((a) => a.path === "/v1/stations/notify");
  assert.equal(posts1.length, 1);
  const body1 = JSON.parse(posts1[0]!.body.toString());
  assert.equal(body1.workspace, undefined);
  assert.equal(body1.notices.length, 3);
  assert.deepEqual(body1.notices.map((n: any) => n.to.length), [20, 20, 5]);
  assert.deepEqual(body1.notices.flatMap((n: any) => n.to), Array.from({ length: 45 }, (_, i) => `u${i}@example.com`));
  for (const n of body1.notices) {
    assert.deepEqual([n.session, n.seq, n.kind, n.text], ["s1", 7, "done", "finished"]);
  }

  // 2) Combined: 30 notices * 45 recipients -> 90 expanded notices -> 2 POSTs (50, 40), workspace preserved.
  const start2 = fake.asked.length;
  const many = Array.from({ length: 30 }, (_, i) => makeNotice(`s-${i}`, i, 45));
  await Effect.runPromise(plane.notify(many, "01J00000000000000000000001"));
  const posts2 = fake.asked.slice(start2).filter((a) => a.path === "/v1/stations/notify");
  assert.equal(posts2.length, 2);
  let totalNotices = 0;
  let totalRecipients = 0;
  for (const p of posts2) {
    const body = JSON.parse(p.body.toString());
    assert.equal(body.workspace, "01J00000000000000000000001");
    assert.ok(body.notices.length > 0 && body.notices.length <= 50);
    totalNotices += body.notices.length;
    for (const n of body.notices) {
      assert.ok(n.to.length > 0 && n.to.length <= 20);
      totalRecipients += n.to.length;
    }
  }
  assert.equal(totalNotices, 90);
  assert.equal(totalRecipients, 30 * 45);

  // 3) Manager-only notice (empty `to`) preserved; empty input sends 0 POSTs.
  const start3 = fake.asked.length;
  await Effect.runPromise(plane.notify([{ to: [], audience: "managers", kind: "billed", session: "billed:claude", thread: 0, seq: null, title: "ws", by: "Claude", text: "api", at: 1_000 }]));
  assert.equal(fake.asked.slice(start3).filter((a) => a.path === "/v1/stations/notify").length, 1);

  const start4 = fake.asked.length;
  await Effect.runPromise(plane.notify([]));
  assert.equal(fake.asked.slice(start4).filter((a) => a.path === "/v1/stations/notify").length, 0);
});

/// A control plane that takes telemetry and never answers; `closed` counts requests whose client went away.
async function hungTelemetry(t: { after(f: () => unknown): void }) {
  const { createServer } = await import("node:http");
  const asked: string[] = [];
  let closed = 0;
  const server = createServer((req, res) => {
    asked.push(req.url ?? "");
    res.on("close", () => closed++);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, asked, closed: () => closed };
}

test("telemetry in flight is aborted by its caller's signal", async (t) => {
  const { data, key } = await enrolled(t, "stillfail", [], false);
  const hung = await hungTelemetry(t);
  // (in cloud.json: a Cloud reads it again as it changes, so an origin set in memory alone does not hold)
  const cloudFile = join(data, "mesh", "cloud.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(cloudFile, JSON.stringify({ ...JSON.parse(readFileSync(cloudFile, "utf8")), origin: hung.origin }));
  const state = new Cloud(data);
  t.after(() => state.close());
  const plane = makeControlPlane({ state, changes: Stream.never, key, up: Effect.runSync(SubscriptionRef.make(true)) });
  for (const [path, send] of [
    ["/v1/telemetry/logs", (signal: AbortSignal) => plane.logs("{}", signal)],
    ["/v1/telemetry/traces", (signal: AbortSignal) => plane.traces([{ name: "span" }], signal)],
  ] as const) {
    const abort = new AbortController();
    const sent = Effect.runPromise(send(abort.signal));
    await until(() => hung.asked.includes(path));
    const before = hung.closed();
    abort.abort(new Error("let go"));
    await assert.rejects(sent, /let go/);
    // The request itself is gone, not only its answer let go.
    await until(() => hung.closed() > before);
  }
});

test("ControlPlane layer handed over detaches stationLog within HANDOVER_FLUSH_MS and aborts its hung batch", async (t) => {
  const { data } = await enrolled(t, "stillfail", [], false);
  const hung = await hungTelemetry(t);
  const cloudFile = join(data, "mesh", "cloud.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(cloudFile, JSON.stringify({ ...JSON.parse(readFileSync(cloudFile, "utf8")), origin: hung.origin }));
  const base = Layer.mergeAll(Layer.succeed(Paths, { data, app: data }), DarkWake.layer, Up.layer);
  const full = ControlPlane.layer.pipe(
    Layer.provide(Layer.mergeAll(base, Key.layer.pipe(Layer.provide(base)), StationConfig.layer.pipe(Layer.provide(base)))),
  );
  t.after(() => {
    stationLog.configure({ enabled: () => false, station: () => null, version: () => "", home: "" });
  });
  let released = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      stationLog.configure({ enabled: () => true, station: () => plane.state.state?.station ?? null, version: () => "0.1.0", home: data });
      stationLog.sendWith((body, signal) => Effect.runPromise(plane.logs(body, signal)), plane);
      stationLog.add({ ms: 1_000, level: "INFO", at: "station", message: "handing over", fields: {} });
      plane.retirePresence(true);
      assert.equal(plane.handedOver(), true);
      yield* Effect.addFinalizer(() => Effect.sync(() => void (released = performance.now())));
    }).pipe(Effect.scoped, Effect.provide(full)),
  );
  const took = performance.now() - released;
  assert.ok(took >= HANDOVER_FLUSH_MS - 50 && took < HANDOVER_FLUSH_MS + 1_000, `the plane's scope closed in ${took} ms`);
  assert.deepEqual(hung.asked, ["/v1/telemetry/logs"]);
  await until(() => hung.closed() === 1);
  // Detached, a later flush waits on nothing and sends nothing (the singleton is never shut down: other tests reuse it).
  const started = performance.now();
  await stationLog.flush();
  assert.ok(performance.now() - started < 100, `flush took ${performance.now() - started} ms`);
  assert.deepEqual(hung.asked, ["/v1/telemetry/logs"]);
});

const coded = (session: string, why: string, text = "x") => ({ to: ["a@example.com"], kind: "failed", session, thread: 1, seq: 2, title: "t", by: "", text, noticeCode: { key: "station.notice.failedWhy", args: { why } }, at: 5 });

test("still.fail's notices go in posts of at most 256 KiB; a notice alone over has its code dropped; Comma's go by count", async (t) => {
  const { fake, plane } = await enrolled(t, "stillfail");
  // 50 notices that are 12 KiB each with their codes: 600 KiB, more than one body (but under one without the codes).
  const fat = "x".repeat(3000);
  const many = Array.from({ length: 50 }, (_, i) => coded(`s${i}`, "你".repeat(1000), fat));
  assert.ok(Buffer.byteLength(JSON.stringify({ notices: many })) > NOTIFY_MAX_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify({ notices: many.map(({ noticeCode: _, ...rest }) => rest) })) < NOTIFY_MAX_BYTES, "under 256 KiB without codes");
  const start = fake.asked.length;
  await Effect.runPromise(plane.notify(many));
  const posts = fake.asked.slice(start).filter((a) => a.path === "/v1/stations/notify");
  assert.ok(posts.length > 1, `several posts: ${posts.length}`);
  let total = 0;
  for (const p of posts) {
    assert.ok(p.body.length <= NOTIFY_MAX_BYTES, String(p.body.length));
    const body = JSON.parse(p.body.toString());
    assert.ok(body.notices.length <= 50);
    assert.ok(body.notices.every((n: any) => n.noticeCode !== undefined), "the codes kept where they fit");
    total += body.notices.length;
  }
  assert.equal(total, 50);
  // A notice that alone is over 256 KiB with its code is sent without it, its text as always.
  const batches = packNotifyBatches([coded("big", "y".repeat(270_000), "text")]);
  assert.equal(batches.length, 1);
  assert.equal("noticeCode" in batches[0]![0]!, false);
  assert.equal(batches[0]![0]!.text, "text");
  assert.deepEqual(packNotifyBatches([]), []);
  // The bytes are those of the body, a workspace's too.
  for (const b of packNotifyBatches(many, "01J00000000000000000000001")) assert.ok(Buffer.byteLength(JSON.stringify({ notices: b, workspace: "01J00000000000000000000001" })) <= NOTIFY_MAX_BYTES);
});

test("a notice that fits a body of its own keeps its code beside a first post's dismissals: they are made a post of their own", () => {
  const frame = Buffer.byteLength(JSON.stringify({ notices: [] }));
  const room = NOTIFY_MAX_BYTES - frame - Buffer.byteLength(JSON.stringify(coded("a", "x", ""))) - 5;
  const one = coded("a", "x", "y".repeat(room));
  assert.equal(Buffer.byteLength(JSON.stringify({ notices: [one] })), NOTIFY_MAX_BYTES - 5, "5 bytes under a body of its own");
  const dismiss = [{ to: ["a@example.com"], session: "z".repeat(1000), at: 3 }];
  const batches = packNotifyBatches([one], undefined, dismiss);
  assert.equal(batches.length, 2, "the dismissals alone first, the notice in a body of its own");
  assert.equal(batches[0]!.length, 0);
  assert.equal("noticeCode" in batches[1]![0]!, true, "its code kept");
  assert.ok(Buffer.byteLength(JSON.stringify({ notices: batches[0], dismiss })) <= NOTIFY_MAX_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify({ notices: batches[1] })) <= NOTIFY_MAX_BYTES);
  // with none to go first, it is one post; a notice over a body even alone loses its code and goes with them
  assert.equal(packNotifyBatches([one]).length, 1);
  const over = packNotifyBatches([coded("b", "y".repeat(270_000), "t")], undefined, dismiss);
  assert.equal(over.length, 1);
  assert.equal("noticeCode" in over[0]![0]!, false);
});

test("the dismissals that go with the first post count in its 256 KiB; Comma's plane sends none", async (t) => {
  const { fake, plane } = await enrolled(t, "stillfail");
  // Two notices of 130 KB fit one body alone (260 KB), not beside 10 KB of dismissals.
  const two = [coded("a", "x", "y".repeat(130_000)), coded("b", "x", "y".repeat(130_000))];
  assert.equal(packNotifyBatches(two).length, 1);
  const dismiss = [{ to: ["a@example.com"], session: "z".repeat(10_000), at: 3 }];
  const batches = packNotifyBatches(two, undefined, dismiss);
  assert.equal(batches.length, 2, "the first post is full with its dismissals");
  const start = fake.asked.length;
  await Effect.runPromise(plane.notify(two, undefined, dismiss));
  const posts = fake.asked.slice(start).filter((a) => a.path === "/v1/stations/notify");
  assert.equal(posts.length, 2);
  for (const p of posts) assert.ok(p.body.length <= NOTIFY_MAX_BYTES, String(p.body.length));
  assert.deepEqual(posts.map((p) => "dismiss" in JSON.parse(p.body.toString())), [true, false]);
  // Dismissals alone still make a post; none at all make none.
  assert.deepEqual(packNotifyBatches([], undefined, dismiss), [[]]);
  assert.deepEqual(packNotifyBatches([]), []);
});

test("50 worst-case dismissals (20 people of 300 characters each) go in posts of at most 256 KiB, none lost, none over 20 people", async (t) => {
  const { fake, plane } = await enrolled(t, "stillfail");
  const email = (i: number, k: number) => `${"e".repeat(300)}${String(i).padStart(3, "0")}${String(k).padStart(3, "0")}@x.co`.slice(-300);
  const dismiss = Array.from({ length: 49 }, (_, i) => ({ to: Array.from({ length: 20 }, (_, k) => email(i, k)), session: `c${i}`, at: 3, resumed: true as const }));
  assert.ok(Buffer.byteLength(JSON.stringify({ notices: [], dismiss })) > NOTIFY_MAX_BYTES, "over a body together");
  // (and a dismissal of more than 20 people is said in entries of 20, as cloud reads no more of one)
  dismiss.push({ to: Array.from({ length: 45 }, (_, k) => `p${k}@example.com`), session: "wide", at: 3, resumed: true });
  const start = fake.asked.length;
  await Effect.runPromise(plane.notify([], undefined, dismiss));
  const posts = fake.asked.slice(start).filter((a) => a.path === "/v1/stations/notify");
  assert.ok(posts.length > 1);
  const sent: any[] = [];
  for (const p of posts) {
    assert.ok(p.body.length <= NOTIFY_MAX_BYTES, String(p.body.length));
    const body = JSON.parse(p.body.toString());
    assert.ok(body.dismiss.length <= 50);
    sent.push(...body.dismiss);
  }
  assert.ok(sent.every((d) => d.to.length <= 20));
  const recipients = (session: string) => sent.filter((d) => d.session === session).flatMap((d) => d.to);
  for (let i = 0; i < 49; i++) assert.equal(recipients(`c${i}`).length, 20, `c${i}`);
  assert.equal(recipients("wide").length, 45);
  const withNotices = packNotifyPosts([coded("n", "x", "y".repeat(100_000))], undefined, dismiss);
  for (const post of withNotices) assert.ok(Buffer.byteLength(JSON.stringify(post)) <= NOTIFY_MAX_BYTES);
  assert.equal(withNotices.flatMap((p) => p.notices).length, 1);
});

test("Comma's notices go by count alone, each without its code", async (t) => {
  const { fake, plane } = await enrolled(t, "comma");
  const many = Array.from({ length: 50 }, (_, i) => coded(`s${i}`, "你".repeat(1000), "x".repeat(3000)));
  const start = fake.asked.length;
  await Effect.runPromise(plane.notify(many));
  const posts = fake.asked.slice(start).filter((a) => a.path === "/v1/comma/stations/notify");
  assert.equal(posts.length, 1, "by count: 50 in one post, however large");
  const body = JSON.parse(posts[0]!.body.toString());
  assert.equal(body.notices.length, 50);
  assert.ok(body.notices.every((n: any) => !("noticeCode" in n)));
});

test("a station enrolled in another control plane between two posts has the rest of its notices not sent there", async (t) => {
  const { fake, plane, state } = await enrolled(t, "stillfail");
  const real = state.request;
  let posts = 0;
  state.request = async (url, init) => {
    const r = await real(url, init);
    // After the first post, cloud.json says Comma.
    if (String(url).endsWith("/v1/stations/notify") && ++posts === 1) state.state = { ...state.state!, provider: "comma" } as any;
    return r;
  };
  const many = Array.from({ length: 51 }, (_, i) => coded(`s${i}`, "z"));
  const start = fake.asked.length;
  await assert.rejects(Effect.runPromise(plane.notify(many)), /enrollment changed during notify/);
  const sent = fake.asked.slice(start).filter((a) => a.path.endsWith("/notify"));
  assert.equal(sent.length, 1, "only the first batch");
  assert.equal(sent[0]!.path, "/v1/stations/notify");
  assert.equal(JSON.parse(sent[0]!.body.toString()).notices.length, 50);
  // Not enrolled at all: the error as before.
  state.state = null;
  await assert.rejects(Effect.runPromise(plane.notify([coded("s", "z")])), /this station is not in/);
});

test("the rest of a station's notices is not sent once its workspace changed or it was removed between two posts; none where it already was", async (t) => {
  const { fake, plane, state } = await enrolled(t, "stillfail");
  const real = state.request;
  let change: (() => void) | null = null;
  let posts = 0;
  state.request = async (url, init) => {
    const r = await real(url, init);
    if (String(url).endsWith("/v1/stations/notify") && ++posts === 1) change?.();
    return r;
  };
  const many = Array.from({ length: 51 }, (_, i) => coded(`s${i}`, "z"));
  const sent = () => fake.asked.filter((a) => a.path === "/v1/stations/notify").length;
  const was = { ...state.state! };
  // (a) only its workspace changes after the first post: the second is not sent.
  change = () => { state.state = { ...was, workspace: "01J00000000000000000000009" } as any; };
  let before = sent();
  await assert.rejects(Effect.runPromise(plane.notify(many)), /enrollment changed during notify/);
  assert.equal(sent() - before, 1);
  // (b) removed after the first post.
  state.state = { ...was } as any;
  posts = 0;
  change = () => { state.state = { ...was, removed_at: 5 } as any; };
  before = sent();
  await assert.rejects(Effect.runPromise(plane.notify(many)), /enrollment changed during notify/);
  assert.equal(sent() - before, 1);
  // (c) removed before: none sent. A home notice's body still has no `workspace`.
  state.state = { ...was, removed_at: 5 } as any;
  posts = 0;
  change = null;
  before = sent();
  await assert.rejects(Effect.runPromise(plane.notify(many)), /removed from its workspace/);
  assert.equal(sent() - before, 0);
  state.state = { ...was } as any;
  await Effect.runPromise(plane.notify([coded("home", "z")]));
  assert.equal("workspace" in JSON.parse(fake.asked.filter((a) => a.path === "/v1/stations/notify").at(-1)!.body.toString()), false);
});

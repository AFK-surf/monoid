// The Hub WebSocket's keepalive on a TestClock (hub-wire.ts `#keepalive`, 1:1 with hub_wire.pion `heartbeat_k`): a
// wake that comes late (a tab in the background, the machine asleep) never closes a healthy socket on its silence
// alone; it sends a probe, and only two wakes in a row with nothing heard (the second HUB_PROBE_GRACE_MS after the
// first) give it up. No wake judges anything before the Hub's welcome; HUB_HANDSHAKE_MS bounds the handshake alone.
import test from "node:test";
import assert from "node:assert/strict";
import { Effect, Queue } from "effect";
import type { WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HUB_HANDSHAKE_MS, HUB_PING_MS, HUB_PROBE_GRACE_MS, HubStationWire, makeClientHubPqKey } from "../src/station/hub-wire.ts";
import { StationsSync } from "../src/station/sync.ts";
import type { StationWire } from "../src/station/wire.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { Wake } from "../src/wake.ts";

const WS = "workspace";
const URL = "ws://127.0.0.1/v1/hub/ws";
const ST = new StationAddr(WS, "station");
const KEY = makeClientHubPqKey(new Uint8Array(32));

/// A Hub that answers the handshake (unless `welcome` is false) and, while `pongs`, every ping; what the client sent.
function hub(t: import("node:test").TestContext, opts: { welcome?: boolean; fallback?: boolean } = {}) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  t.after(() => runner.shutdown());
  const state = { pongs: true, welcome: opts.welcome !== false, dials: 0, sent: [] as Record<string, unknown>[], inbox: null as Queue.Queue<WsFrame | null> | null };
  const tell = (frame: object) => { if (state.inbox !== null) Queue.offerUnsafe(state.inbox, JSON.stringify(frame)); };
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.gen(function* () {
    state.dials++;
    const inbox = yield* Queue.unbounded<WsFrame | null>();
    state.inbox = inbox;
    Queue.offerUnsafe(inbox, JSON.stringify({ type: "challenge", nonce: "n" }));
    return {
      take: Queue.take(inbox),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame !== "string") return;
        const msg = JSON.parse(frame) as Record<string, unknown>;
        state.sent.push(msg);
        if (msg.type === "hello" && state.welcome) Queue.offerUnsafe(inbox, JSON.stringify({ type: "welcome", caps: ["streams-v1"] }));
        if (msg.type === "client.stations") {
          Queue.offerUnsafe(inbox, JSON.stringify({ type: "client.stations.ok", id: msg.id, workspace: WS, stations: [{ station: "station", status: "online" }] }));
        }
        if (msg.type === "ping" && state.pongs) Queue.offerUnsafe(inbox, JSON.stringify({ type: "pong", id: msg.id }));
      }),
    };
  });
  const viaIroh: StationWire = {
    request: () => opts.fallback ? Effect.succeed({ status: 200, headers: [], body: { take: Effect.never }, via: "iroh" }) : Effect.die("no iroh in this test"),
  };
  const wire = new HubStationWire(viaIroh, { host, runner, hubFor: () => ({ url: URL, fallback: opts.fallback === true }), pqKey: KEY, credential: () => undefined });
  t.after(() => wire.closeAll());
  const pings = () => state.sent.filter((m) => m.type === "ping").length;
  const online = () => wire.hubStatus(WS)?.online === true;
  return { host, runner, wire, state, tell, pings, online };
}

async function connected(h: ReturnType<typeof hub>): Promise<void> {
  h.runner.fork(Effect.ignore(h.wire.hubOnline(ST)));
  assert.ok(await h.host.time.passUntil(1_000, h.online), "the Hub handshake completes");
}

/// A wake that comes `late` ms after it was due: the machine's clock (`monotonicMs`) runs on by that much first.
async function lateWake(h: ReturnType<typeof hub>, ms: number, late: number): Promise<void> {
  h.host.advance(late);
  await h.host.time.pass(ms);
}

for (const late of [35_000, 65_000]) {
  test(`a keepalive wake ${(HUB_PING_MS + late) / 1000}s after the last frame sends a probe and keeps the socket`, async (t) => {
    const h = hub(t);
    h.state.pongs = false;
    await connected(h);
    const before = h.pings();
    await lateWake(h, HUB_PING_MS, late);
    assert.equal(h.online(), true, "a late wake alone never closes a healthy socket");
    assert.equal(h.state.dials, 1);
    assert.equal(h.pings(), before + 1, "it sends a probe ping instead");
  });
}

test("a pong to the probe keeps the socket for good", async (t) => {
  const h = hub(t);
  await connected(h);
  for (let i = 0; i < 6; i++) await lateWake(h, HUB_PING_MS, 65_000);
  assert.equal(h.online(), true);
  assert.equal(h.state.dials, 1);
  assert.equal(h.pings(), 6, "one probe a wake, each answered");
});

test("any frame heard clears the suspicion: the next wake starts afresh", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  await h.host.time.pass(HUB_PING_MS); // probe 1, unanswered
  await h.host.time.pass(HUB_PING_MS); // probe 2: suspect, the grace window
  assert.equal(h.pings(), 2);
  assert.equal(h.online(), true);
  // (something else the Hub says, inside the grace window)
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 1 });
  await h.host.time.pass(HUB_PROBE_GRACE_MS);
  assert.equal(h.online(), true, "heard within the grace: alive");
  assert.equal(h.pings(), 3, "a fresh probe, at the normal interval after it");
  await h.host.time.pass(HUB_PING_MS - HUB_PROBE_GRACE_MS - 1);
  assert.equal(h.pings(), 3);
});

test("two wakes in a row with nothing heard give the socket up, the second HUB_PROBE_GRACE_MS after the first", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  await h.host.time.pass(HUB_PING_MS); // probe sent
  assert.equal(h.pings(), 1);
  await h.host.time.pass(HUB_PING_MS); // unanswered for a whole wake: suspect, probe again
  assert.equal(h.online(), true, "one unanswered wake is only a suspicion");
  assert.equal(h.pings(), 2);
  await h.host.time.pass(HUB_PROBE_GRACE_MS - 1);
  assert.equal(h.online(), true);
  await h.host.time.pass(1);
  assert.equal(h.online(), false, "still nothing heard after the grace: hub_down");
  assert.equal(h.pings(), 2, "no third probe");
});

test("no probe and no judgement before the welcome; the handshake alone is bounded by HUB_HANDSHAKE_MS", async (t) => {
  const h = hub(t, { welcome: false });
  h.runner.fork(Effect.ignore(h.wire.hubOnline(ST)));
  await flush();
  assert.equal(h.state.dials, 1);
  assert.ok(h.state.sent.some((m) => m.type === "hello"));
  await h.host.time.pass(HUB_HANDSHAKE_MS - 10);
  assert.equal(h.pings(), 0, "no probe while the handshake goes on");
  assert.equal(h.wire.hubStatus(WS)?.reconnecting, true, "the handshake is still under way");
  await h.host.time.pass(20);
  assert.equal(h.pings(), 0);
  assert.equal(h.wire.hubStatus(WS)?.reconnecting, false, "the handshake given up at its deadline");
});

test("the Hub is alive for a stream it carries (`hubAlive`) while heard or a probe is out, not once a probe went unanswered a whole wake; any frame heard brings it back", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  assert.equal(h.wire.hubAlive(ST), false, "no socket yet");
  await connected(h);
  assert.equal(h.wire.hubAlive(ST), true, "welcomed, the station on its roster");
  assert.equal(h.wire.hubAlive(new StationAddr(WS, "other")), false, "a station not on its roster");
  await h.host.time.pass(HUB_PING_MS); // probe 1 out
  assert.equal(h.wire.hubAlive(ST), true, "a probe out is no suspicion yet");
  await h.host.time.pass(HUB_PING_MS); // probe 1 unanswered a whole wake: suspect
  assert.equal(h.online(), true);
  assert.equal(h.wire.hubAlive(ST), false, "under suspicion: what a stream it carries may have missed is read");
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 1 });
  await flush();
  assert.equal(h.wire.hubAlive(ST), true, "heard again");
});

test("noteWake(checks) interrupts the idle keepalive sleep to probe at once and closes after HUB_PROBE_GRACE_MS if silent", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  assert.equal(h.pings(), 0);
  // Foreground/wake check while socket is silent: probes immediately instead of waiting HUB_PING_MS.
  h.wire.noteWake(false, true);
  await flush();
  assert.equal(h.pings(), 1, "checks wake sends a probe ping immediately");
  assert.equal(h.online(), true);
  await h.host.time.pass(HUB_PROBE_GRACE_MS - 1);
  assert.equal(h.online(), true, "stays online until HUB_PROBE_GRACE_MS elapses");
  await h.host.time.pass(1);
  assert.equal(h.online(), false, "silent socket closes after HUB_PROBE_GRACE_MS instead of 55s");
});

test("noteWake(checks) keeps the socket when a frame arrives within HUB_PROBE_GRACE_MS", async (t) => {
  const h = hub(t);
  h.state.pongs = false;
  await connected(h);
  h.wire.noteWake(false, true);
  await flush();
  assert.equal(h.pings(), 1);
  h.tell({ type: "client.life", workspace: WS, station: "station", status: "online", at: 2 });
  await h.host.time.pass(HUB_PROBE_GRACE_MS);
  assert.equal(h.online(), true, "frame heard inside grace clears wake probe suspicion");
});

test("noteWake(suspect) tears down a half-open Hub socket immediately on network change and redials", async (t) => {
  const h = hub(t);
  await connected(h);
  assert.equal(h.online(), true);
  assert.equal(h.state.dials, 1);
  // Hold the redial's welcome so we observe the immediate teardown + fresh dial cleanly.
  h.state.welcome = false;
  h.wire.noteWake(true, false);
  assert.equal(h.online(), false, "suspect wake closes stale Hub socket synchronously");
  assert.ok(await h.host.time.passUntil(1_000, () => h.state.dials === 2), "suspect wake immediately redials a fresh Hub socket");
});

test("Sync.onWake after >=30s away probes the Hub WebSocket without closing a healthy socket; network switch resets immediately", async (t) => {
  const h = hub(t);
  await connected(h);
  assert.equal(h.state.dials, 1);
  assert.equal(h.pings(), 0);
  const sync = new StationsSync(
    {
      host: h.host,
      runner: h.runner,
      tracer: { always: () => ({ set: () => {}, end: () => {} }) },
      data: { onLogChange: () => {} },
      store: { authGen: { onBoundary: () => {}, onWorkspaceDigestSeeded: () => {} } },
      scheduler: {},
    } as never,
    h.wire,
  );
  // 1) Long background away (31s > STREAM_AWAY_MS) without network change: probe immediately, keep healthy socket open.
  sync.onWake(new Wake(h.host.monotonicMs(), 31_000, false, false));
  await flush();
  assert.equal(h.pings(), 1, "away >= 30s wake sends a liveness probe");
  assert.equal(h.state.dials, 1, "healthy Hub socket is not torn down on away silence alone");
  assert.equal(h.online(), true);
  // 2) Explicit network change resets synchronously and redials immediately.
  h.state.welcome = false;
  sync.onWake(new Wake(h.host.monotonicMs(), 0, true, false));
  assert.equal(h.online(), false, "network switch closes stale Hub socket synchronously");
  assert.ok(await h.host.time.passUntil(1_000, () => h.state.dials === 2), "network switch redials immediately");
});

test("noteWake(suspect) with an active fallback stream stops retry after close so it does not overlap direct redial", async (t) => {
  const h = hub(t, { welcome: false, fallback: true });
  const stream = h.runner.fork(Effect.scoped(Effect.andThen(h.wire.request(ST, { method: "GET", path: "/events", headers: [] }, new Uint8Array(0)), Effect.never)));
  t.after(() => h.runner.interrupt(stream));
  // Initial handshake times out -> falls back to viaIroh stream with active reconnect() scope (#fallbacks > 0).
  await h.host.time.pass(HUB_HANDSHAKE_MS + 100);
  const dialsBefore = h.state.dials;
  // Network switch while fallback retry is armed: closes & stops retry, then forks one direct redial.
  h.wire.noteWake(true, false);
  await h.host.time.pass(1_500);
  assert.equal(h.state.dials, dialsBefore + 1, "only one direct redial ran while handshake was in flight");
});

import test from "node:test";
import assert from "node:assert/strict";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Deferred, Effect, Queue, Scope } from "effect";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import {
  HUB_CLIENT_REQ_MAX_BYTES,
  HubStationWire,
  fromBase64,
  hubClientHelloSignMessage,
  isClientHubIrohOnly,
  makeClientHubPqKey,
  normalizeHubUrl,
  toBase64,
  type WorkspaceHubConfig,
} from "../src/station/hub-wire.ts";
import type { Inner } from "../src/core.ts";
import { OLDEST_STATION, stationTooOld } from "../src/station/oldest.ts";
import { BULK, Requests } from "../src/station/requests.ts";
import { Tracer } from "../src/trace.ts";
import * as present from "../src/present.ts";
import { readAll, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import type { Host, TextSocket } from "../src/host.ts";
import { utf8 } from "../src/util.ts";

class InMemoryClientHub {
  readonly sockets: {
    inbox: Queue.Queue<string | null>;
    sent: any[];
    nonce: string;
    closed: boolean;
  }[] = [];
  readonly stations = new Map<string, Set<string>>();
  onClientReq: ((frame: any, reply: (f: any) => void) => void) | null = null;
  verifiedHello = 0;

  setOnline(ws: string, list: string[]) {
    this.stations.set(ws, new Set(list));
  }

  pushToAll(frame: any) {
    const text = JSON.stringify(frame);
    for (const s of this.sockets) {
      if (!s.closed) Queue.offerUnsafe(s.inbox, text);
    }
  }

  host(): Host {
    const self = this;
    const storage = new Map<string, Uint8Array>();
    let t = 1_700_000_000_000;
    return {
      nowMs: () => t,
      monotonicMs: () => t,
      utcOffsetMin: () => 0,
      randomBytes: (buf: Uint8Array) => {
        for (let i = 0; i < buf.length; i++) buf[i] = (i * 31 + 7) & 0xff;
      },
      storageGet: (k: string) => Effect.succeed(storage.get(k) ?? null),
      storageSet: (k: string, v: Uint8Array) => Effect.sync(() => { storage.set(k, v); }),
      storageDelete: (k: string) => Effect.sync(() => { storage.delete(k); }),
      websocketDuplex: (_url: string, _protocols: string[]): Effect.Effect<TextSocket, any, Scope.Scope> =>
        Effect.gen(function* () {
          const inbox = yield* Queue.unbounded<string | null>();
          const rec = { inbox, sent: [] as any[], nonce: `nonce-${self.sockets.length + 1}`, closed: false };
          self.sockets.push(rec);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              rec.closed = true;
              Queue.offerUnsafe(inbox, null);
            }),
          );
          const reply = (f: any) => {
            if (!rec.closed) Queue.offerUnsafe(inbox, JSON.stringify(f));
          };
          reply({ type: "challenge", nonce: rec.nonce });
          return {
            take: Queue.take(inbox),
            send: (text: string) =>
              Effect.sync(() => {
                const frame = JSON.parse(text);
                rec.sent.push(frame);
                if (frame.type === "hello") {
                  assert.equal(frame.role, "client");
                  const msg = hubClientHelloSignMessage(rec.nonce, frame.station, frame.workspaces);
                  const ok = ml_dsa87.verify(fromBase64(frame.signature), utf8(msg), fromBase64(frame.publicKey));
                  assert.equal(ok, true, "Hub verified real ML-DSA-87 client signature");
                  self.verifiedHello++;
                  reply({
                    type: "welcome",
                    protocol: 1,
                    hubId: "test-hub",
                    station: frame.station,
                    epoch: 0,
                    role: "client",
                    account: frame.account,
                    readOnly: frame.readOnly === true,
                  });
                } else if (frame.type === "client.stations") {
                  const list = [...(self.stations.get(frame.workspace) ?? [])].map((id) => ({
                    station: id,
                    status: "online",
                    mode: "resident",
                    epoch: 1,
                  }));
                  reply({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: list });
                } else if (frame.type === "client.req") {
                  if (self.onClientReq) self.onClientReq(frame, reply);
                  else reply({ type: "client.res.err", id: frame.id, code: "no_link", error: "unhandled" });
                } else if (frame.type === "ping") {
                  reply({ type: "pong", id: frame.id });
                }
              }),
          };
        }),
    } as unknown as Host;
  }
}

function makeFallbackWire() {
  const calls: { station: string; method: string; path: string }[] = [];
  const wire: StationWire = {
    request(station, head, _body) {
      calls.push({ station: station.station, method: head.method, path: head.path });
      let done = false;
      const reply: WireReply = {
        status: 200,
        headers: [["content-type", "application/json"]],
        body: {
          take: Effect.sync(() => {
            if (done) return null;
            done = true;
            return utf8(JSON.stringify({ fallback: true, station: station.station, path: head.path }));
          }),
        },
        via: "direct",
      };
      return Effect.succeed(reply);
    },
  };
  return { wire, calls };
}

test("HubStationWire: multiplexes 50 stations over 1 single ML-DSA-87 Hub WS with focus-gated live streaming", async () => {
  const mockHub = new InMemoryClientHub();
  const stationIds = Array.from({ length: 50 }, (_, i) => `st-${String(i).padStart(2, "0")}`);
  mockHub.setOnline("ws-50", stationIds);
  mockHub.onClientReq = (frame, reply) => {
    if (frame.path === "/admin/api/huge") {
      reply({ type: "client.res.err", id: frame.id, code: "too_large", error: "too large" });
      return;
    }
    const reqBody = frame.bodyB64 ? new TextDecoder().decode(fromBase64(frame.bodyB64)) : "";
    const out = utf8(JSON.stringify({ viaHub: true, to: frame.to, path: frame.path, reqBody }));
    reply({
      type: "client.res",
      id: frame.id,
      status: 200,
      headers: [["content-type", "application/json"]],
      bodyB64: toBase64(out),
    });
  };

  const { wire: fallbackWire, calls: fallbackCalls } = makeFallbackWire();
  const seed = new Uint8Array(32).fill(42);
  const pqKey = makeClientHubPqKey(seed);
  const runner = new Runner();

  let lockOn = false;
  const hubWire = new HubStationWire(fallbackWire, {
    host: mockHub.host(),
    runner,
    pqKey,
    hubFor: (ws): WorkspaceHubConfig | null =>
      ws === "ws-50" ? { url: "wss://hub.example.test/v1/hub/ws", account: "lin@example.com" } : null,
    lockActive: (ws) => ws === "ws-50" && lockOn,
  });

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
        // 1. Open 50 parallel `/admin/api/events` streams — station 00 is focused on sess-9 + host, 01..49 are background.
        const streams: WireReply[] = [];
        for (let i = 0; i < 50; i++) {
          const addr = new StationAddr("ws-50", stationIds[i]!);
          const path = i === 0
            ? "/admin/api/events?running=1&spare=1&open=sess-9&host=1&overviewPatch=1"
            : "/admin/api/events?running=1&spare=1&overviewPatch=1";
          const rep = yield* hubWire.request(addr, { method: "GET", path, headers: [["accept", "text/event-stream"]] }, new Uint8Array(0));
          assert.equal(rep.via, "hub");
          streams.push(rep);
          // Drain initial `retry:` + `made` chunks.
          const c1 = yield* rep.body.take;
          const c2 = yield* rep.body.take;
          assert.ok(new TextDecoder().decode(c1!).includes("retry: 3000"));
          assert.ok(new TextDecoder().decode(c2!).includes("event: made"));
        }

        // Verify ALL 50 stations share ONE single Hub WebSocket with 1 ML-DSA-87 handshake!
        assert.equal(mockHub.sockets.length, 1);
        assert.equal(mockHub.verifiedHello, 1);
        assert.equal(hubWire.linkStats().dials, 1);
        assert.equal(hubWire.linkStats().links, 1);
        assert.equal(fallbackCalls.length, 0);

        // 2. Verify RPC multiplexing across multiple stations on that same 1 WS.
        const rpc = yield* hubWire.request(
          new StationAddr("ws-50", "st-17"),
          { method: "POST", path: "/admin/api/threads/1/messages", headers: [["content-type", "application/json"]] },
          utf8('{"text":"hi"}'),
        );
        assert.equal(rpc.via, "hub");
        const rpcJson = JSON.parse(new TextDecoder().decode(yield* readAll(rpc.body)));
        assert.equal(rpcJson.viaHub, true);
        assert.equal(rpcJson.to, "st-17");
        assert.equal(rpcJson.reqBody, '{"text":"hi"}');
        assert.equal(mockHub.sockets.length, 1, "still 1 single Hub WS");

        // 3. Push workspace event to st-25 and live event to focused st-00 (open:sess-9).
        mockHub.pushToAll({ type: "client.event", workspace: "ws-50", station: "st-25", event: "thread", eventId: "2.1", data: { id: 9 } });
        mockHub.pushToAll({ type: "client.live", workspace: "ws-50", station: "st-00", channel: "open:sess-9", event: "live", data: { key: "sess-9", delta: "abc" } });

        const ev25 = new TextDecoder().decode((yield* streams[25]!.body.take)!);
        assert.ok(ev25.includes("id: 2.1\nevent: thread\n"));
        const live0 = new TextDecoder().decode((yield* streams[0]!.body.take)!);
        assert.ok(live0.includes("event: live\n") && live0.includes('"delta":"abc"'));

        // 4. Verify focus frame was sent for st-00 open=["sess-9"], host=true.
        yield* Effect.yieldNow;
        const focusFrames = mockHub.sockets[0]!.sent.filter((f) => f.type === "client.focus");
        assert.ok(focusFrames.some((f) => f.station === "st-00" && f.host === true && f.open.includes("sess-9")));

        // 5. Transparent fallbacks to MeshWire:
        // (a) too_large from Hub
        const huge = yield* hubWire.request(new StationAddr("ws-50", "st-00"), { method: "GET", path: "/admin/api/huge", headers: [] }, new Uint8Array(0));
        assert.equal(huge.via, "direct");
        // (b) BULK header
        const bulk = yield* hubWire.request(new StationAddr("ws-50", "st-00"), { method: "GET", path: "/admin/api/file", headers: [[BULK, "1"]] }, new Uint8Array(0));
        assert.equal(bulk.via, "direct");
        // (c) /lock route
        const lockReq = yield* hubWire.request(new StationAddr("ws-50", "st-00"), { method: "GET", path: "/admin/api/lock", headers: [] }, new Uint8Array(0));
        assert.equal(lockReq.via, "direct");
        // (d) workspace lock active -> direct iroh
        lockOn = true;
        const lockedReq = yield* hubWire.request(new StationAddr("ws-50", "st-00"), { method: "GET", path: "/admin/api/chats", headers: [] }, new Uint8Array(0));
        assert.equal(lockedReq.via, "direct");
        lockOn = false;
        // (e) workspace without Hub -> direct iroh
        const noHubReq = yield* hubWire.request(new StationAddr("ws-other", "st-99"), { method: "GET", path: "/admin/api/chats", headers: [] }, new Uint8Array(0));
        assert.equal(noHubReq.via, "direct");

        assert.equal(fallbackCalls.length, 5);
        const way = hubWire.way(new StationAddr("ws-50", "st-00"));
        assert.deepEqual(way, { path: "hub", relay: "hub.example.test" });
        const linkNet = hubWire.net(new StationAddr("ws-50", "st-00"));
        assert.equal(linkNet?.path, "hub");
        assert.equal(linkNet?.relay, "hub.example.test");
        assert.ok((linkNet?.rxBytes ?? 0) > 0 && (linkNet?.txBytes ?? 0) > 0);
        assert.ok(typeof linkNet?.rttMs === "number" && linkNet.rttMs >= 1);
      }),
    ),
    );
  } finally {
    hubWire.closeAll();
    runner.shutdown();
  }
});

test("hub-wire helpers: base64/base64url round-trip, URL normalization, iroh-only classification, and present.way/net", () => {
  const sample = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(fromBase64(toBase64(sample)), sample);
  assert.deepEqual(fromBase64(toBase64(sample, true)), sample);
  assert.equal(normalizeHubUrl("https://hub.still.fail"), "wss://hub.still.fail/v1/hub/ws");
  assert.equal(normalizeHubUrl("http://127.0.0.1:4100"), "ws://127.0.0.1:4100/v1/hub/ws");
  assert.equal(normalizeHubUrl("http://evil.example.com"), null);
  assert.equal(isClientHubIrohOnly({ method: "GET", path: "/admin/api/chats", headers: [] }, 0), false);
  assert.equal(isClientHubIrohOnly({ method: "POST", path: "/admin/api/chats", headers: [] }, HUB_CLIENT_REQ_MAX_BYTES + 1), true);
  assert.equal(isClientHubIrohOnly({ method: "GET", path: "/admin/api/drive/read?path=a", headers: [] }, 0), true);

  assert.deepEqual(present.way({ path: "hub", relay: "hub.monoid.build" }, () => null), {
    path: "Hub hub.monoid.build",
    via: "direct",
  });
  assert.deepEqual(present.way({ path: "hub", relay: null }, () => null), {
    path: "Hub",
    via: "direct",
  });
  const shown = present.net(
    { path: "hub", relay: "hub.monoid.build", rttMs: 18, rxBytes: 12000, txBytes: 4000, samples: [{ rttMs: 18, rxBps: 84000, txBps: 12000 }], measured: null, lan: [] },
    () => null,
  );
  assert.equal(shown.path, "Hub hub.monoid.build");
  assert.equal(shown.via, "direct");
  assert.deepEqual(shown.rtt, { text: "18 ms", level: "ok" });
});

test("HubStationWire: attaches fetchCredential on client.req and refreshes once on credential refusal", async () => {
  const mockHub = new InMemoryClientHub();
  mockHub.setOnline("ws-cred", ["st-01"]);
  const seenCreds: (string | undefined)[] = [];
  const fetchCalls: { ws: string; device: string; fresh: boolean }[] = [];
  mockHub.onClientReq = (frame, reply) => {
    seenCreds.push(frame.credential);
    if (frame.credential === "cred-stale") {
      reply({ type: "client.res.err", id: frame.id, code: "refused", error: "invalid member credential: credential expired" });
    } else {
      reply({ type: "client.res", id: frame.id, status: 200, headers: [], bodyB64: toBase64(utf8('{"ok":true}')) });
    }
  };

  const runner = new Runner();
  const { wire: inner, calls: fallbackCalls } = makeFallbackWire();
  const pqKey = makeClientHubPqKey(new Uint8Array(32).fill(5));
  const hubWire = new HubStationWire(inner, {
    host: mockHub.host(),
    runner,
    pqKey,
    hubFor: (ws) => (ws === "ws-cred" ? { url: "wss://hub.example.test/v1/hub/ws", token: "tok", fallback: false } : null),
    fetchCredential: (ws, device, fresh) =>
      Effect.sync(() => {
        fetchCalls.push({ ws, device, fresh });
        return fresh ? "cred-fresh" : "cred-stale";
      }),
  });

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const res = yield* hubWire.request(new StationAddr("ws-cred", "st-01"), { method: "GET", path: "/admin/api/overview", headers: [] }, new Uint8Array(0));
          assert.equal(res.status, 200);
          assert.equal(res.via, "hub");
        }),
      ),
    );
    assert.deepEqual(seenCreds, ["cred-stale", "cred-fresh"]);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0]!.device, pqKey.pkSha256);
    assert.equal(fetchCalls[0]!.fresh, false);
    assert.equal(fetchCalls[1]!.fresh, true);
    assert.equal(fallbackCalls.length, 0);
  } finally {
    hubWire.closeAll();
    runner.shutdown();
  }
});

test("HubStationWire: a reopened stream of a station that already has one does not take the focus", async () => {
  // Every station card asks for host samples, and a station's stream is reopened (the new one before the old one goes):
  // giving the one focus to whichever stream opened last moved it between stations several times a second.
  const mockHub = new InMemoryClientHub();
  mockHub.setOnline("ws-1", ["st-a", "st-b"]);
  const runner = new Runner();
  const { wire: inner } = makeFallbackWire();
  const hubWire = new HubStationWire(inner, {
    host: mockHub.host(),
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(7)),
    hubFor: (ws) => (ws === "ws-1" ? { url: "wss://hub.example.test/v1/hub/ws", account: "lin@example.com" } : null),
  });
  const open = (station: string) =>
    Effect.gen(function* () {
      const rep = yield* hubWire.request(new StationAddr("ws-1", station), { method: "GET", path: "/admin/api/events?running=1&host=1", headers: [] }, new Uint8Array(0));
      yield* rep.body.take;
      yield* rep.body.take;
      yield* Effect.yieldNow;
    });
  const focused = () => mockHub.sockets[0]!.sent.filter((f) => f.type === "client.focus").map((f) => f.station);
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* open("st-a");
          yield* open("st-b");
          assert.equal(focused().at(-1), "st-b");
          const before = focused().length;
          // st-a's stream reopened (handover: the new one opens while the old one is still open), then the old one goes.
          yield* Effect.scoped(open("st-a"));
          yield* Effect.yieldNow;
          yield* open("st-a");
          assert.equal(focused().at(-1), "st-b");
          assert.equal(focused().length, before, "no client.focus sent for another station's reopen");
        }),
      ),
    );
  } finally {
    hubWire.closeAll();
    runner.shutdown();
  }
});

test("HubStationWire: O(1) station dispatch and focus handoff when a focused stream closes", async () => {
  const mockHub = new InMemoryClientHub();
  const stationIds = Array.from({ length: 100 }, (_, i) => `st-${String(i).padStart(3, "0")}`);
  mockHub.setOnline("ws-100", stationIds);
  const runner = new Runner();
  const { wire: inner } = makeFallbackWire();
  const pqKey = makeClientHubPqKey(new Uint8Array(32).fill(9));
  const hubWire = new HubStationWire(inner, {
    host: mockHub.host(),
    runner,
    pqKey,
    hubFor: (ws) => (ws === "ws-100" ? { url: "wss://hub.example.test/v1/hub/ws", account: "lin@example.com" } : null),
  });

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Open 99 background streams + 1 focused stream on st-000.
          const streams: WireReply[] = [];
          for (let i = 0; i < 100; i++) {
            const path = i === 0 ? "/admin/api/events?running=1&open=s-0" : "/admin/api/events?running=1";
            const rep = yield* hubWire.request(new StationAddr("ws-100", stationIds[i]!), { method: "GET", path, headers: [] }, new Uint8Array(0));
            yield* rep.body.take;
            yield* rep.body.take;
            streams.push(rep);
          }
          // Open a second focused stream on st-050 inside an inner scope, then close it.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const s50 = yield* hubWire.request(
                new StationAddr("ws-100", "st-050"),
                { method: "GET", path: "/admin/api/events?running=1&open=s-50&host=1", headers: [] },
                new Uint8Array(0),
              );
              yield* s50.body.take;
              yield* s50.body.take;
              yield* Effect.yieldNow;
              const focusFrames = mockHub.sockets[0]!.sent.filter((f) => f.type === "client.focus");
              const last = focusFrames[focusFrames.length - 1];
              assert.equal(last?.station, "st-050");
              assert.deepEqual(last?.open, ["s-50"]);
              assert.equal(last?.host, true);
            }),
          );
          yield* Effect.yieldNow;
          // After inner scope closes, focus reverts cleanly to st-000 without rescanning 99 idle subs.
          const focusFrames = mockHub.sockets[0]!.sent.filter((f) => f.type === "client.focus");
          const reverted = focusFrames[focusFrames.length - 1];
          assert.equal(reverted?.station, "st-000");
          assert.deepEqual(reverted?.open, ["s-0"]);
          assert.equal(reverted?.host, false);

          // Dispatch to st-099 delivers cleanly to stream 99.
          mockHub.pushToAll({ type: "client.event", workspace: "ws-100", station: "st-099", event: "thread", eventId: "99.1", data: { ok: 99 } });
          const ev99 = new TextDecoder().decode((yield* streams[99]!.body.take)!);
          assert.ok(ev99.includes("id: 99.1\nevent: thread\n") && ev99.includes('"ok":99'));
        }),
      ),
    );
  } finally {
    hubWire.closeAll();
    runner.shutdown();
  }
});

test("HubStationWire: Requests.stream over Hub is not rejected as station_too_old while old RPCs still are", async () => {
  const mockHub = new InMemoryClientHub();
  mockHub.setOnline("ws-stream", ["st-ok", "st-old"]);
  mockHub.onClientReq = (frame, reply) => {
    const build = frame.to === "st-old" ? `0.1.${OLDEST_STATION - 1}` : `0.1.${OLDEST_STATION}`;
    reply({
      type: "client.res",
      id: frame.id,
      status: 200,
      headers: [
        ["content-type", "application/json"],
        ["stillfail-idempotent", "1"],
        ["stillfail-build", build],
      ],
      bodyB64: toBase64(utf8('{"ok":true}')),
    });
  };

  const host = mockHub.host();
  const runner = new Runner();
  const tracer = new Tracer(host, runner, 1);
  const status = {
    begin: () => ({ end: () => {}, received: () => {} }),
    received: () => {},
  };
  const core = {
    host,
    runner,
    tracer,
    workspaces: { ofStation: () => ({ status }) },
  } as unknown as Inner;

  const { wire: inner } = makeFallbackWire();
  const hubWire = new HubStationWire(inner, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(11)),
    hubFor: (ws) => (ws === "ws-stream" ? { url: "wss://hub.example.test/v1/hub/ws", token: "tok", fallback: false } : null),
  });
  const requests = new Requests(core, hubWire);

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const okAddr = new StationAddr("ws-stream", "st-ok");
          const path = "/events?running=1&spare=1&overviewPatch=1";
          const opened = yield* requests.stream(okAddr, path, null);
          assert.equal(opened.via, "hub");
          assert.equal(stationTooOld(opened.headers, path), null);

          const c1 = new TextDecoder().decode((yield* opened.body.take)!);
          const c2 = new TextDecoder().decode((yield* opened.body.take)!);
          assert.ok(c1.includes("retry: 3000"));
          assert.ok(c2.includes("event: made"));

          mockHub.pushToAll({ type: "client.event", workspace: "ws-stream", station: "st-ok", event: "thread", eventId: "7.1", data: { id: 7 } });
          const c3 = new TextDecoder().decode((yield* opened.body.take)!);
          assert.ok(c3.includes("id: 7.1\nevent: thread\n"));

          // Real RPCs through Hub still enforce stationTooOld from the station's own headers.
          const oldRes = yield* Effect.result(
            requests.exchange(new StationAddr("ws-stream", "st-old"), "GET", "/sessions", [], new Uint8Array(0), true, null),
          );
          assert.equal(oldRes._tag, "Failure");
          assert.equal(oldRes.failure.code, "station_too_old");
          assert.equal(oldRes.failure.status, 426);
        }),
      ),
    );
  } finally {
    hubWire.closeAll();
    runner.shutdown();
  }
});

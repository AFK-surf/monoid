import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HubClient,
  HubDown,
  generateHubPqKey,
  nodeDial,
  type HubDial,
  type HubSocketEvents,
} from "../src/mesh/hub-client.ts";

function fakeClock() {
  let now = 10_000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const after = (ms: number, fn: () => void) => {
    const id = ++seq;
    timers.set(id, { at: now + Math.max(0, ms), fn });
    return () => {
      timers.delete(id);
    };
  };
  const advance = (ms: number) => {
    now += ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, t] of timers) {
        if (t.at <= now && t.at < nextAt) {
          nextAt = t.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = timers.get(nextId)!;
      timers.delete(nextId);
      entry.fn();
    }
  };
  return { now: () => now, after, advance, pending: () => timers.size };
}

function makeWelcomedHarness(opts: { tokenProvider?: () => Promise<any> } = {}) {
  const clock = fakeClock();
  const sockets: {
    events: HubSocketEvents;
    sent: (string | Uint8Array)[];
    closed: number;
    failNextSend: boolean;
  }[] = [];
  const dial: HubDial = (_url, on) => {
    const rec = { events: on, sent: [] as (string | Uint8Array)[], closed: 0, failNextSend: false };
    sockets.push(rec);
    return {
      send(frame) {
        if (rec.failNextSend) throw new HubDown("socket backlogged");
        rec.sent.push(frame);
      },
      close() {
        rec.closed++;
      },
    };
  };
  const client = new HubClient({
    url: "wss://hub.test/ws",
    station: "st-1",
    workspaces: () => ["ws-1"],
    cursorPath: null,
    pqKey: generateHubPqKey(),
    dial,
    after: clock.after,
    now: clock.now,
    pingMs: 1_000,
    ...(opts.tokenProvider ? { tokenProvider: opts.tokenProvider } : { token: "tok-1" }),
  });
  const welcomeCurrent = () => {
    const s = sockets.at(-1)!;
    s.events.open();
    s.events.message(JSON.stringify({ type: "challenge", nonce: "n1" }));
    s.events.message(JSON.stringify({ type: "welcome", protocol: 1, hubId: "h1", station: "st-1", epoch: 1, caps: [] }));
    assert.equal(client.connected(), true);
    return s;
  };
  return { client, clock, sockets, welcomeCurrent };
}

test("HubClient.#open schedules reconnect on synchronous dial throw", () => {
  const clock = fakeClock();
  let calls = 0;
  const dial: HubDial = () => {
    calls++;
    if (calls === 1) throw new Error("Invalid URL");
    return { send() {}, close() {} };
  };
  const client = new HubClient({
    url: "wss://hub.test/ws",
    station: "st-1",
    workspaces: () => ["ws-1"],
    cursorPath: null,
    pqKey: generateHubPqKey(),
    dial,
    after: clock.after,
    now: clock.now,
  });
  assert.doesNotThrow(() => client.start());
  assert.equal(calls, 1);
  clock.advance(1_000);
  assert.equal(calls, 2);
  client.stop();
});

test("HubClient.#open does not wedge #socket when dial invokes on.close synchronously", () => {
  const clock = fakeClock();
  let calls = 0;
  const dial: HubDial = (_url, on) => {
    calls++;
    if (calls === 1) on.close(1006, "immediate refuse");
    return { send() {}, close() {} };
  };
  const client = new HubClient({
    url: "wss://hub.test/ws",
    station: "st-1",
    workspaces: () => ["ws-1"],
    cursorPath: null,
    pqKey: generateHubPqKey(),
    dial,
    after: clock.after,
    now: clock.now,
  });
  client.start();
  assert.equal(calls, 1);
  clock.advance(1_000);
  assert.equal(calls, 2);
  client.stop();
});

test("HubClient drops and reconnects cleanly when #write fails in keepalive, pong, hello, inbox ack, or ask reply", async () => {
  // 1. Keepalive ping send failure drops socket instead of throwing out of timer callback.
  {
    const { client, clock, sockets, welcomeCurrent } = makeWelcomedHarness();
    client.start();
    const s1 = welcomeCurrent();
    s1.failNextSend = true;
    assert.doesNotThrow(() => clock.advance(1_000));
    assert.equal(client.connected(), false);
    assert.equal(s1.closed, 1);
    clock.advance(1_000);
    assert.equal(sockets.length, 2);
    client.stop();
  }

  // 2. Pong send failure on inbound ping drops socket instead of throwing out of message listener.
  {
    const { client, clock, sockets, welcomeCurrent } = makeWelcomedHarness();
    client.start();
    const s1 = welcomeCurrent();
    s1.failNextSend = true;
    assert.doesNotThrow(() => s1.events.message(JSON.stringify({ type: "ping", id: "p-srv" })));
    assert.equal(client.connected(), false);
    assert.equal(s1.closed, 1);
    clock.advance(1_000);
    assert.equal(sockets.length, 2);
    client.stop();
  }

  // 3. Async hello send failure after tokenProvider resolves drops socket without unhandled rejection.
  {
    let resolveToken!: (v: any) => void;
    const { client, sockets } = makeWelcomedHarness({
      tokenProvider: () => new Promise((r) => (resolveToken = r)),
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      client.start();
      const s1 = sockets[0]!;
      s1.events.open();
      s1.events.message(JSON.stringify({ type: "challenge", nonce: "n-async" }));
      s1.failNextSend = true;
      resolveToken({ token: "jwt-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, workspaces: ["ws-1"] });
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(unhandled.length, 0);
      assert.equal(s1.closed, 1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      client.stop();
    }
  }

  // 4. Inbox ack write failure drops socket cleanly without unhandled rejection.
  {
    const { client, welcomeCurrent } = makeWelcomedHarness();
    client.onInboxMsg(async () => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      client.start();
      const s1 = welcomeCurrent();
      s1.failNextSend = true;
      s1.events.message(JSON.stringify({ type: "inbox.msg", seq: 1, msgId: "m1", from: "st-2", workspace: "ws-1", request: { method: "ping" } }));
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(unhandled.length, 0);
      assert.equal(client.connected(), false);
      assert.equal(s1.closed, 1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      client.stop();
    }
  }

  // 5. Ask reply too_large fallback write failure drops socket without unhandled rejection.
  {
    const { client, welcomeCurrent } = makeWelcomedHarness();
    client.onAskIn(async () => ({ big: "x".repeat(2 * 1024 * 1024) }));
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      client.start();
      const s1 = welcomeCurrent();
      s1.failNextSend = true;
      s1.events.message(JSON.stringify({ type: "ask.in", id: "a1", from: "st-2", workspace: "ws-1", request: { method: "huge" } }));
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(unhandled.length, 0);
      assert.equal(client.connected(), false);
      assert.equal(s1.closed, 1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      client.stop();
    }
  }
});

test("nodeDial ignores late open and message events after close()", (t) => {
  const origWs = globalThis.WebSocket;
  let lastWs: FakeGlobalWs | null = null;
  class FakeGlobalWs extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    binaryType = "blob";
    constructor(_url: string) {
      super();
      lastWs = this;
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeGlobalWs as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = origWs;
  });

  let opens = 0;
  let messages = 0;
  let closes = 0;
  const sock = nodeDial("ws://127.0.0.1:1/ws", {
    open: () => opens++,
    message: () => messages++,
    close: () => closes++,
  });
  sock.close();
  assert.equal(closes, 1);

  // Late open/message events arriving after close() must be ignored.
  lastWs!.dispatchEvent(new Event("open"));
  lastWs!.dispatchEvent(new MessageEvent("message", { data: "late" }));
  assert.equal(opens, 0);
  assert.equal(messages, 0);
});

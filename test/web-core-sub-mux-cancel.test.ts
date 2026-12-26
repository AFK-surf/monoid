import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkerSubMux } from "../web/src/core/pion-sub-mux.ts";

test("WorkerSubMux rewrites cancel to the tab's in-flight call core ID without leaking routes", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);

  const tab1Call = mux.inbound(1, { id: 10, call: "terminal.view", params: { view: "v1" } })[0]!.id as number;
  const tab2Call = mux.inbound(2, { id: 10, call: "terminal.view", params: { view: "v2" } })[0]!.id as number;
  assert.notEqual(tab1Call, tab2Call);
  assert.equal(mux.routed, 2);

  // Cancel must target tab 1's existing core call ID, never allocate a new route or disturb tab 2.
  assert.deepEqual(mux.inbound(1, { id: 10, cancel: true }), [{ id: tab1Call, cancel: true }]);
  assert.equal(mux.routed, 2);

  // Duplicate cancel for the same call is a no-op and leaks nothing.
  assert.deepEqual(mux.inbound(1, { id: 10, cancel: true }), []);
  assert.equal(mux.routed, 2);

  // In-flight progress and the terminal cancelled error still route back to tab 1 and clean up.
  assert.deepEqual(mux.outbound({ id: tab1Call, value: { chunk: "last" } }), {
    client: 1,
    msg: { id: 10, value: { chunk: "last" } },
  });
  assert.deepEqual(mux.outbound({ id: tab1Call, error: { code: "cancelled", message: "cancelled" } }), {
    client: 1,
    msg: { id: 10, error: { code: "cancelled", message: "cancelled" } },
  });
  assert.equal(mux.routed, 1);

  // Tab 2's call with the same local ID can still be cancelled independently.
  assert.deepEqual(mux.inbound(2, { id: 10, cancel: true }), [{ id: tab2Call, cancel: true }]);
  assert.deepEqual(mux.outbound({ id: tab2Call, error: { code: "cancelled", message: "cancelled" } }), {
    client: 2,
    msg: { id: 10, error: { code: "cancelled", message: "cancelled" } },
  });
  assert.equal(mux.routed, 0);
});

test("WorkerSubMux drops cancels for unknown, completed, subscription, disconnected, or cleared IDs", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);

  // Never existed.
  assert.deepEqual(mux.inbound(1, { id: 99, cancel: true }), []);
  assert.equal(mux.routed, 0);

  // Completed call cannot be cancelled afterwards.
  const doneId = mux.inbound(1, { id: 1, call: "chat.send" })[0]!.id as number;
  assert.deepEqual(mux.outbound({ id: doneId, ok: true }), { client: 1, msg: { id: 1, ok: true } });
  assert.deepEqual(mux.inbound(1, { id: 1, cancel: true }), []);
  assert.equal(mux.routed, 0);

  // Subscription IDs are not calls; cancel must neither touch the subscription nor leak a route.
  const subId = mux.inbound(1, { id: 2, subscribe: { topic: "chat", station: "ws/st-1", thread: 1 } })[0]!.id as number;
  assert.deepEqual(mux.inbound(1, { id: 2, cancel: true }), []);
  assert.equal(mux.routed, 1);
  assert.deepEqual(mux.outbound({ id: subId, value: { ok: 1 } }), { client: 1, msg: { id: 2, value: { ok: 1 } } });

  // Disconnecting or clearing forgets active calls so later cancels after reconnect are ignored.
  mux.inbound(1, { id: 3, call: "screen.view" });
  mux.disconnect(1);
  mux.connect(1);
  assert.deepEqual(mux.inbound(1, { id: 3, cancel: true }), []);
  assert.equal(mux.routed, 0);

  mux.inbound(1, { id: 4, call: "preview.open" });
  mux.clear();
  mux.connect(1);
  assert.deepEqual(mux.inbound(1, { id: 4, cancel: true }), []);
  assert.equal(mux.routed, 0);
});

test("WorkerSubMux preserves a reused local call ID when an earlier cancelled call finishes late", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);

  const first = mux.inbound(1, { id: 7, call: "terminal.view" })[0]!.id as number;
  assert.deepEqual(mux.inbound(1, { id: 7, cancel: true }), [{ id: first, cancel: true }]);

  // Before the core replies to `first`, the tab starts another call under the same local ID.
  const second = mux.inbound(1, { id: 7, call: "terminal.view" })[0]!.id as number;
  assert.notEqual(second, first);

  // Late terminal error from `first` must NOT clear `second` from active calls.
  assert.deepEqual(mux.outbound({ id: first, error: { code: "cancelled" } }), {
    client: 1,
    msg: { id: 7, error: { code: "cancelled" } },
  });
  assert.equal(mux.routed, 1);

  assert.deepEqual(mux.inbound(1, { id: 7, cancel: true }), [{ id: second, cancel: true }]);
  assert.deepEqual(mux.outbound({ id: second, error: { code: "cancelled" } }), {
    client: 1,
    msg: { id: 7, error: { code: "cancelled" } },
  });
  assert.equal(mux.routed, 0);
});

test("WorkerSubMux releases composer.add picked IDs when a cancelled call errors", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);

  const callId = mux.inbound(1, { id: 5, call: "composer.add" }, [41, 42])[0]!.id as number;

  assert.deepEqual(mux.inbound(1, { id: 5, cancel: true }), [{ id: callId, cancel: true }]);
  assert.deepEqual(mux.outbound({ id: callId, error: { code: "cancelled" } }), {
    client: 1,
    msg: { id: 5, error: { code: "cancelled" } },
    release: [41, 42],
  });
  assert.equal(mux.routed, 0);
});

test("WorkerSubMux strips outbound `from` for call IDs and for keeping subscriptions whose local ID was reused", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);

  const base = mux.inbound(1, { id: 10, subscribe: { topic: "chats", scope: "ws-1" }, keyed: true })[0]!.id as number;
  const derived = mux.inbound(1, {
    id: 11,
    subscribe: { topic: "chats", scope: "ws-1" },
    keyed: true,
    from: 10,
  })[0]!.id as number;
  const callId = mux.inbound(1, { id: 12, call: "chat.send" })[0]!.id as number;

  // Outbound `from` referencing a call (not a subscription) must be stripped.
  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: callId }), {
    client: 1,
    msg: { id: 11, delta: [] },
  });

  // Unsubscribe `base` with `keep: true`: while local ID 10 is not reused, `from: base` still maps to 10.
  mux.inbound(1, { id: 10, unsubscribe: true, keep: true });
  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: base }), {
    client: 1,
    msg: { id: 11, delta: [], from: 10 },
  });

  // Once the tab opens a new subscription under local ID 10, `from: base` refers to the old keeping subscription and must be stripped.
  const replaced = mux.inbound(1, { id: 10, subscribe: { topic: "chats", scope: "ws-1" }, keyed: true })[0]!.id as number;
  assert.notEqual(replaced, base);
  assert.notEqual(replaced, derived);
  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: base }), {
    client: 1,
    msg: { id: 11, delta: [] },
  });

  // A fresh derived subscription using `from: 10` targets `replaced` on inbound and rewrites `from: replaced` back to 10 on outbound.
  const freshDerivedFrames = mux.inbound(1, {
    id: 13,
    subscribe: { topic: "chats", scope: "ws-1" },
    keyed: true,
    from: 10,
  });
  assert.equal(freshDerivedFrames.length, 1);
  assert.equal(freshDerivedFrames[0]!.from, replaced);
  const freshDerived = freshDerivedFrames[0]!.id as number;
  assert.equal(new Set([base, derived, replaced, freshDerived]).size, 4);
  assert.deepEqual(mux.outbound({ id: freshDerived, delta: [], from: replaced }), {
    client: 1,
    msg: { id: 13, delta: [], from: 10 },
  });
});

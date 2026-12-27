import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkerSubMux } from "../web/src/core/pion-sub-mux.ts";

function subscribe(mux: WorkerSubMux, client: number, localId: number, extra: Record<string, unknown> = {}): number {
  const out = mux.inbound(client, { id: localId, subscribe: { name: "chat", chat: "c1" }, ...extra });
  return out[out.length - 1]!.id as number;
}

test("WorkerSubMux routes a keep-unsubscribe's in-flight frames and its version word, then forgets it", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const core = subscribe(mux, 1, 7);
  assert.deepEqual(mux.inbound(1, { id: 7, unsubscribe: true, keep: true }), [{ id: core, unsubscribe: true, keep: true }]);

  // A delta already on its way, then the core's version word: both reach the tab under its own ID, in order.
  assert.deepEqual(mux.outbound({ id: core, delta: [{ op: "set" }] }), { client: 1, msg: { id: 7, delta: [{ op: "set" }] } });
  assert.deepEqual(mux.outbound({ id: core, v: "tok1" }), { client: 1, msg: { id: 7, v: "tok1" } });
  assert.equal(mux.routed, 0);
  // Anything later for it has no tab waiting.
  assert.equal(mux.outbound({ id: core, delta: [] }), undefined);
});

test("WorkerSubMux routes a keep-unsubscribe's null version (a topic that keeps nothing)", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const core = subscribe(mux, 1, 3);
  mux.inbound(1, { id: 3, unsubscribe: true, keep: true });
  assert.deepEqual(mux.outbound({ id: core, v: null }), { client: 1, msg: { id: 3, v: null } });
  assert.equal(mux.routed, 0);
  assert.equal(mux.outbound({ id: core, v: null }), undefined);
});

test("WorkerSubMux forgets a plain unsubscribe at once", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const a = subscribe(mux, 1, 1);
  const b = subscribe(mux, 1, 2);
  assert.deepEqual(mux.inbound(1, { id: 1, unsubscribe: true }), [{ id: a, unsubscribe: true }]);
  assert.deepEqual(mux.inbound(1, { id: 2, unsubscribe: true, keep: false }), [{ id: b, unsubscribe: true, keep: false }]);
  assert.equal(mux.routed, 0);
  assert.equal(mux.outbound({ id: a, v: "tok" }), undefined);
  assert.equal(mux.outbound({ id: b, delta: [] }), undefined);
  // Unsubscribing what is not subscribed sends nothing.
  assert.deepEqual(mux.inbound(1, { id: 1, unsubscribe: true }), []);
});

test("WorkerSubMux says a subscription read ahead is shown under its own core ID, and routes nothing new", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  subscribe(mux, 2, 4);
  const core = subscribe(mux, 1, 4, { ahead: true });
  assert.deepEqual(mux.inbound(1, { id: 4, shown: true }), [{ id: core, shown: true }]);
  assert.equal(mux.routed, 2);
  // Let go of, or never asked: nothing to show.
  mux.inbound(1, { id: 4, unsubscribe: true });
  assert.deepEqual(mux.inbound(1, { id: 4, shown: true }), []);
  assert.deepEqual(mux.inbound(1, { id: 9, shown: true }), []);
  assert.equal(mux.routed, 1);
});

test("WorkerSubMux keeps two tabs' keep-unsubscribes and resubscribes of one local ID apart", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const t1 = subscribe(mux, 1, 1);
  const t2 = subscribe(mux, 2, 1);
  assert.notEqual(t1, t2);
  mux.inbound(1, { id: 1, unsubscribe: true, keep: true });
  mux.inbound(2, { id: 1, unsubscribe: true, keep: true });
  // Each tab asks again under the same local ID before its version word came.
  const t1b = subscribe(mux, 1, 1);
  const t2b = subscribe(mux, 2, 1);
  assert.equal(new Set([t1, t2, t1b, t2b]).size, 4);

  assert.deepEqual(mux.outbound({ id: t2, v: "tok2" }), { client: 2, msg: { id: 1, v: "tok2" } });
  assert.deepEqual(mux.outbound({ id: t1, v: "tok1" }), { client: 1, msg: { id: 1, v: "tok1" } });
  assert.deepEqual(mux.outbound({ id: t1b, value: 1 }), { client: 1, msg: { id: 1, value: 1 } });
  assert.deepEqual(mux.outbound({ id: t2b, value: 2 }), { client: 2, msg: { id: 1, value: 2 } });
  assert.equal(mux.routed, 2);
});

test("WorkerSubMux rewrites a subscription's `from` both ways within one tab and strips any other", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const base1 = subscribe(mux, 1, 10);
  const base2 = subscribe(mux, 2, 10);

  const asked = mux.inbound(1, { id: 11, subscribe: { name: "chat" }, from: 10 });
  assert.equal(asked.length, 1);
  const derived = asked[0]!.id as number;
  assert.equal(asked[0]!.from, base1);
  // A `from` the tab never subscribed (or not a number) never reaches the core.
  const stray = mux.inbound(1, { id: 12, subscribe: { name: "chat" }, from: 99 })[0]!;
  assert.equal("from" in stray, false);
  const odd = mux.inbound(1, { id: 13, subscribe: { name: "chat" }, from: "10" })[0]!;
  assert.equal("from" in odd, false);

  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: base1 }), { client: 1, msg: { id: 11, delta: [], from: 10 } });
  // A `from` naming another tab's subscription, or nothing routed, is stripped.
  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: base2 }), { client: 1, msg: { id: 11, delta: [] } });
  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: 12345 }), { client: 1, msg: { id: 11, delta: [] } });
});

test("WorkerSubMux routes calls once and hands back a refused composer's picked files", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const ok = mux.inbound(1, { id: 5, call: "chat.send" })[0]!.id as number;
  const refused = mux.inbound(1, { id: 6, call: "composer.add" }, [41, 42])[0]!.id as number;
  assert.deepEqual(mux.outbound({ id: ok, ok: true }), { client: 1, msg: { id: 5, ok: true } });
  assert.equal(mux.outbound({ id: ok, ok: true }), undefined);
  assert.deepEqual(mux.outbound({ id: refused, error: "no" }), { client: 1, msg: { id: 6, error: "no" }, release: [41, 42] });
  assert.equal(mux.routed, 0);
});

test("WorkerSubMux releases orphaned composer.add picked files on error after disconnect and forgets them on ok or clear", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const rejected = mux.inbound(1, { id: 6, call: "composer.add" }, [41, 42])[0]!.id as number;
  const accepted = mux.inbound(1, { id: 7, call: "composer.add" }, [43])[0]!.id as number;
  const plain = mux.inbound(1, { id: 8, call: "chat.send" })[0]!.id as number;
  assert.equal(mux.routed, 3);

  assert.deepEqual(mux.disconnect(1), []);
  assert.equal(mux.routed, 0);

  // Non-terminal frames do not clear or release orphaned entries.
  assert.equal(mux.outbound({ id: rejected, progress: 1 }), undefined);
  // Error returns only the release list and clears the entry.
  assert.deepEqual(mux.outbound({ id: rejected, error: "no" }), { release: [41, 42] });
  assert.equal(mux.outbound({ id: rejected, error: "no" }), undefined);
  // Ok clears the entry without releasing (core now owns the Blobs).
  assert.equal(mux.outbound({ id: accepted, ok: true }), undefined);
  assert.equal(mux.outbound({ id: accepted, error: "late" }), undefined);
  // Plain calls without picked files stay ignored.
  assert.equal(mux.outbound({ id: plain, error: "no" }), undefined);

  // clear() also drops orphaned entries.
  mux.connect(2);
  const cleared = mux.inbound(2, { id: 1, call: "composer.add" }, [99])[0]!.id as number;
  mux.disconnect(2);
  mux.clear();
  assert.equal(mux.outbound({ id: cleared, error: "no" }), undefined);
});

test("WorkerSubMux lets go of a tab's subscriptions, calls and keeping subscriptions as it disconnects", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const live = subscribe(mux, 1, 1);
  const kept = subscribe(mux, 1, 2);
  mux.inbound(1, { id: 2, unsubscribe: true, keep: true });
  const call = mux.inbound(1, { id: 3, call: "chat.send" })[0]!.id as number;
  const other = subscribe(mux, 2, 1);

  assert.deepEqual(mux.disconnect(1), [{ id: live, unsubscribe: true }]);
  for (const id of [live, kept, call]) assert.equal(mux.outbound({ id, v: "tok", ok: true }), undefined);
  assert.deepEqual(mux.outbound({ id: other, value: 0 }), { client: 2, msg: { id: 1, value: 0 } });
  assert.equal(mux.routed, 1);
  assert.deepEqual(mux.disconnect(1), []);
  // A replaced subscription is let go of before the one asked under its local ID.
  const again = mux.inbound(2, { id: 1, subscribe: { name: "chat" } });
  assert.deepEqual(again[0], { id: other, unsubscribe: true });
  assert.equal(again.length, 2);
});

function chatOpen(mux: WorkerSubMux, client: number, id: number, attrs: unknown): Record<string, unknown> {
  const out = mux.inbound(client, { id, call: "client.metric", params: { kind: "chat_open", duration_ms: 5, attrs } });
  assert.equal(out.length, 1);
  return out[0]!;
}

function openIdOf(msg: Record<string, unknown>): unknown {
  return ((msg.params as Record<string, unknown>).attrs as Record<string, unknown>).open_id;
}

test("WorkerSubMux rewrites a chat_open metric's open_id to its subscription's core ID without touching the tab's message", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.allocate();
  const core = subscribe(mux, 1, 451);
  assert.notEqual(core, 451);
  const attrs = { cancelled: false, open_id: 451, core_kind: "pion" };
  const params = { kind: "chat_open", duration_ms: 5, attrs };
  const msg = { id: 452, call: "client.metric", params };
  const [sent] = mux.inbound(1, msg);
  assert.deepEqual(sent!.params, { kind: "chat_open", duration_ms: 5, attrs: { cancelled: false, open_id: core, core_kind: "pion" } });
  assert.deepEqual(msg, { id: 452, call: "client.metric", params: { kind: "chat_open", duration_ms: 5, attrs: { cancelled: false, open_id: 451, core_kind: "pion" } } });
  assert.equal(msg.params, params);
  assert.equal(params.attrs, attrs);
});

test("WorkerSubMux rewrites a cancelled chat_open timed after its subscription was let go of", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const plain = subscribe(mux, 1, 1);
  const kept = subscribe(mux, 1, 2);
  const replaced = subscribe(mux, 1, 3);
  mux.inbound(1, { id: 1, unsubscribe: true });
  mux.inbound(1, { id: 2, unsubscribe: true, keep: true });
  // Asked again under local ID 3: the metric names the subscription now live, the latest under that ID.
  const replacing = subscribe(mux, 1, 3);
  assert.equal(openIdOf(chatOpen(mux, 1, 10, { cancelled: true, open_id: 1 })), plain);
  assert.equal(openIdOf(chatOpen(mux, 1, 11, { cancelled: true, open_id: 2 })), kept);
  assert.equal(openIdOf(chatOpen(mux, 1, 12, { cancelled: true, open_id: 3 })), replacing);
  assert.notEqual(replacing, replaced);
  // Once let go of, the latest subscription under that ID is the one remembered.
  mux.inbound(1, { id: 3, unsubscribe: true });
  assert.equal(openIdOf(chatOpen(mux, 1, 13, { cancelled: true, open_id: 3 })), replacing);
});

test("WorkerSubMux keeps two tabs' chat_open metrics of one local ID apart", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const t1 = subscribe(mux, 1, 1);
  const t2 = subscribe(mux, 2, 1);
  assert.equal(openIdOf(chatOpen(mux, 2, 5, { open_id: 1 })), t2);
  assert.equal(openIdOf(chatOpen(mux, 1, 5, { open_id: 1 })), t1);
  mux.inbound(1, { id: 1, unsubscribe: true });
  assert.equal(openIdOf(chatOpen(mux, 1, 6, { cancelled: true, open_id: 1 })), t1);
  assert.equal(openIdOf(chatOpen(mux, 2, 6, { open_id: 1 })), t2);
});

test("WorkerSubMux sets an unknown chat_open open_id to 0 and passes every other metric as it is", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const other = subscribe(mux, 2, 1);
  // Tab 1 naming another tab's local or core ID, or none it asked under.
  assert.equal(openIdOf(chatOpen(mux, 1, 1, { open_id: 1 })), 0);
  assert.equal(openIdOf(chatOpen(mux, 1, 2, { open_id: other })), 0);
  assert.equal(openIdOf(chatOpen(mux, 1, 3, { open_id: 0 })), 0);

  const asIs = [
    { kind: "chat_open", attrs: { open_id: -4 } },
    { kind: "chat_open", attrs: { open_id: Number.NaN } },
    { kind: "chat_open", attrs: { open_id: "1" } },
    { kind: "chat_open", attrs: { cancelled: true } },
    { kind: "chat_open" },
    { kind: "chat_open", attrs: null },
    { kind: "chat_open", attrs: [1] },
    { kind: "first_page", attrs: { open_id: 1 } },
    { kind: "interaction", attrs: { open_id: 1 } },
    { kind: "hang_summary", attrs: { open_id: 1 } },
  ];
  let id = 10;
  for (const params of asIs) {
    const [sent] = mux.inbound(2, { id: ++id, call: "client.metric", params });
    assert.equal(sent!.params, params);
  }
  for (const params of [null, [1], "chat_open"]) {
    const [sent] = mux.inbound(2, { id: ++id, call: "client.metric", params });
    assert.equal(sent!.params, params);
  }
  // Another call's open_id is never read.
  const params = { kind: "chat_open", attrs: { open_id: 1 } };
  assert.equal(mux.inbound(2, { id: ++id, call: "chat.send", params })[0]!.params, params);
});

test("WorkerSubMux forgets a tab's let-go subscriptions as it disconnects, clears, or passes 32", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  subscribe(mux, 1, 1);
  mux.inbound(1, { id: 1, unsubscribe: true });
  mux.disconnect(1);
  mux.connect(1);
  assert.equal(openIdOf(chatOpen(mux, 1, 2, { open_id: 1 })), 0);

  subscribe(mux, 1, 1);
  mux.inbound(1, { id: 1, unsubscribe: true });
  mux.clear();
  mux.connect(1);
  assert.equal(openIdOf(chatOpen(mux, 1, 2, { open_id: 1 })), 0);

  const cores: number[] = [];
  for (let local = 1; local <= 33; local++) {
    cores.push(subscribe(mux, 1, local));
    mux.inbound(1, { id: local, unsubscribe: true });
  }
  assert.equal(openIdOf(chatOpen(mux, 1, 100, { cancelled: true, open_id: 1 })), 0);
  for (let local = 2; local <= 33; local++) {
    assert.equal(openIdOf(chatOpen(mux, 1, 100 + local, { cancelled: true, open_id: local })), cores[local - 1]);
  }
  // Letting go of an ID again moves it to the newest, so the oldest left goes first.
  subscribe(mux, 1, 2);
  mux.inbound(1, { id: 2, unsubscribe: true });
  const extra = subscribe(mux, 1, 50);
  mux.inbound(1, { id: 50, unsubscribe: true });
  assert.equal(openIdOf(chatOpen(mux, 1, 200, { open_id: 3 })), 0);
  assert.notEqual(openIdOf(chatOpen(mux, 1, 201, { open_id: 2 })), 0);
  assert.equal(openIdOf(chatOpen(mux, 1, 202, { open_id: 50 })), extra);
  // Replacing a live subscription under its local ID lets nothing remembered go.
  subscribe(mux, 1, 60);
  subscribe(mux, 1, 60);
  assert.equal(openIdOf(chatOpen(mux, 1, 203, { open_id: 4 })), cores[3]);
});

function accountsMux(mux = new WorkerSubMux()) {
  const topics = [1, 2, 3].map((client) => {
    mux.connect(client);
    return subscribe(mux, client, 1, { subscribe: { topic: "accounts" } });
  });
  const list = (subs: string[], tab = 1) =>
    mux.outbound({ id: topics[tab - 1], value: subs.map((sub) => ({ sub })) })!.msg!;
  const leave = (id: number, account: string, tab = 1, call = "auth.signOut") =>
    mux.inbound(tab, { id, call, params: { account } })[0]!.id as number;
  return { mux, topics, list, leave };
}

test("only accounts values carry the leader's order, even across tabs and a clock step back", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100 });
  const { mux, topics, list } = accountsMux();
  assert.deepEqual(list(["a"]).accountsAt, [100, 0]);
  assert.deepEqual(list(["a"], 2).accountsAt, [100, 1]);
  t.mock.timers.setTime(50);
  assert.deepEqual(list([]).accountsAt, [100, 2]);
  t.mock.timers.setTime(150);
  assert.deepEqual(list([], 3).accountsAt, [150, 0]);
  assert.equal(mux.outbound({ id: topics[0], error: {} })!.msg!.accountsAt, undefined);
  assert.equal(mux.outbound({ id: subscribe(mux, 1, 2), value: [] })!.msg!.accountsAt, undefined);
});

for (const call of ["auth.signOut", "auth.deleteAccount"]) {
  test(call + " reaches all tabs, including after the caller disconnects", () => {
    for (const replyFirst of [true, false]) {
      const { mux, list, leave } = accountsMux();
      list(["a"]);
      const id = leave(42, "a", 1, call);
      mux.disconnect(1);
      if (replyFirst) assert.equal(mux.outbound({ id, ok: {} }), undefined);
      assert.equal(list([], 2).signedOut, true);
      if (!replyFirst) assert.equal(mux.outbound({ id, ok: {} }), undefined);
      assert.equal(list([], 3).signedOut, true);
      assert.equal(list(["b"], 2).signedOut, false);
      assert.equal(list([], 3).signedOut, false);
    }
  });
}

test("a partial sign-out cannot hide the last account's expiry before or after the reply", () => {
  for (const order of ["reply first", "reply second", "reply last"]) {
    const { mux, list, leave } = accountsMux();
    list(["a", "b"]);
    const id = leave(42, "a");
    if (order === "reply first") mux.outbound({ id, ok: {} });
    assert.equal(list(["b"]).signedOut, false);
    if (order === "reply second") mux.outbound({ id, ok: {} });
    assert.equal(list([], 2).signedOut, false);
    if (order === "reply last") mux.outbound({ id, ok: {} });
    assert.equal(list([], 3).signedOut, false);
  }
});

test("signing out an absent account cannot hide the current account's expiry", () => {
  for (const replyFirst of [true, false]) {
    const { mux, list, leave } = accountsMux();
    list(["b"]);
    const id = leave(42, "a");
    if (replyFirst) mux.outbound({ id, ok: null });
    assert.equal(list([], 2).signedOut, false);
    if (!replyFirst) mux.outbound({ id, ok: null });
    assert.equal(list([], 3).signedOut, false);
  }
});

test("an untargeted sign-out reply after a new account list cannot hide expiry", () => {
  const { mux, list } = accountsMux();
  list(["a"]);
  const id = mux.inbound(1, { id: 42, call: "auth.signOut" })[0]!.id;
  list(["b"], 2);
  mux.outbound({ id, ok: null });
  assert.equal(list([], 3).signedOut, false);
});

test("a reply and the remaining list do not erase a concurrent sign-out", () => {
  for (const tab of [1, 2]) {
    for (const result of [{ ok: {} }, { error: {} }]) {
      const { mux, list, leave } = accountsMux();
      list(["a", "b"]);
      const first = leave(42, "a");
      const second = leave(tab === 1 ? 43 : 42, "b", tab);
      mux.outbound({ id: first, ...result });
      assert.equal(list(["b"]).signedOut, false);
      assert.equal(list([], 3).signedOut, true);
      mux.outbound({ id: second, ok: {} });
      assert.equal(list([], 2).signedOut, true);
    }
  }
});

test("a refusal, rejoin or fatal leaves no pending sign-out in the next accounts frame", () => {
  for (const end of ["error", "rejoin", "fatal"]) {
    const { mux, list, leave } = accountsMux();
    list(["a"]);
    const id = leave(42, "a");
    if (end === "error") {
      mux.disconnect(1);
      mux.outbound({ id, error: {} });
    } else {
      mux.clear();
    }
    const next = end === "error" ? list : accountsMux(end === "fatal" ? new WorkerSubMux() : mux).list;
    next(["a"], 2);
    assert.equal(next([], 2).signedOut, false);
  }
});

test("account targets can be nested and an untargeted call stays pending globally", () => {
  const { mux, topics, leave, list } = accountsMux();
  leave(42, "b");
  mux.outbound({ id: topics[0], value: [{ account: { sub: "b" } }] });
  assert.equal(list([], 2).signedOut, true);
  list(["c"]);
  mux.inbound(1, { id: 43, call: "auth.signOut" });
  assert.equal(list([], 3).signedOut, true);
});

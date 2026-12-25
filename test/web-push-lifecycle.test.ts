import assert from "node:assert/strict";
import test from "node:test";
import { PushSubscriber } from "../web/src/app/push.ts";

test("empty or invalid VAPID keys never call subscribe and nullish subscriptions never call give", async () => {
  const given: string[] = [];
  let subscribeCalls = 0;
  let seenKey: number[] = [];
  const keys: Array<string | null> = ["", "   ", undefined as unknown as null, "AQIDBAU"];
  const subs: Array<unknown> = [undefined, null, { endpoint: "https://push.example/ok" }];
  let keyIdx = 0;
  let subIdx = 0;
  const hooks: { online?: () => void } = {};

  const p = new PushSubscriber({
    allowed: () => true,
    key: async () => keys[Math.min(keyIdx++, keys.length - 1)]!,
    subscribe: async (key) => {
      subscribeCalls++;
      seenKey = Array.from(key);
      return subs[Math.min(subIdx++, subs.length - 1)];
    },
    give: (token) => given.push(token),
    onOnline: (fn) => { hooks.online = fn; },
  });

  // Empty string, whitespace, and undefined VAPID keys must fail before calling subscribe().
  await p.subscribe();
  assert.equal(subscribeCalls, 0, "empty VAPID key must not call subscribe()");
  assert.equal(p.waiting, true);

  await p.subscribe();
  assert.equal(subscribeCalls, 0, "whitespace VAPID key must not call subscribe()");
  assert.equal(p.waiting, true);

  await p.subscribe();
  assert.equal(subscribeCalls, 0, "undefined VAPID key must not call subscribe()");
  assert.equal(p.waiting, true);

  // Valid unpadded base64url key (5 bytes -> 7 chars) reaches subscribe(), but undefined/null results must not call give().
  await p.subscribe();
  assert.equal(subscribeCalls, 1);
  assert.deepEqual(seenKey, [1, 2, 3, 4, 5]);
  assert.deepEqual(given, [], "undefined subscription must not call give()");
  assert.equal(p.waiting, true);

  await p.subscribe();
  assert.equal(subscribeCalls, 2);
  assert.deepEqual(given, [], "null subscription must not call give()");
  assert.equal(p.waiting, true);

  // Valid subscription succeeds via online retry.
  hooks.online?.();
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(p.waiting, false);
  assert.deepEqual(given, [JSON.stringify({ endpoint: "https://push.example/ok" })]);
});

test("throwing allowed() settles cleanly without unhandled rejection or retry loop", async () => {
  let shouldThrow = true;
  let keyCalls = 0;
  let scheduledCount = 0;
  const hooks: { retryFn?: () => void } = {};

  const p = new PushSubscriber({
    allowed: () => {
      if (shouldThrow) throw new Error("SecurityError");
      return true;
    },
    key: async () => {
      keyCalls++;
      return null;
    },
    subscribe: async () => ({ endpoint: "https://push.example/1" }),
    give: () => undefined,
    onOnline: () => undefined,
    schedule: (fn) => {
      scheduledCount++;
      hooks.retryFn = fn;
      return () => undefined;
    },
  });

  await assert.doesNotReject(() => p.subscribe());
  assert.equal(p.waiting, false);
  assert.equal(keyCalls, 0);
  assert.equal(scheduledCount, 0);

  // Now fail once while allowed, enter waiting + schedule backoff, then throw from allowed() on retry.
  shouldThrow = false;
  await p.subscribe();
  assert.equal(p.waiting, true);
  assert.equal(scheduledCount, 1);
  assert.ok(hooks.retryFn);

  shouldThrow = true;
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    hooks.retryFn();
    await new Promise<void>((done) => setImmediate(done));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  assert.deepEqual(rejections, [], "throwing allowed() inside scheduled retry must not cause unhandledRejection");
  assert.equal(p.waiting, false, "throwing allowed() must clear waiting state");
  assert.equal(scheduledCount, 1, "throwing allowed() must not schedule another retry");
});

test("revoking permission mid-flight stops without subscribing, giving token, or scheduling backoff", async () => {
  // Case A: revoked while key() is pending.
  let allowedA = true;
  let subCallsA = 0;
  let givenA = 0;
  let scheduledA = 0;
  const keyA = Promise.withResolvers<string>();
  const pA = new PushSubscriber({
    allowed: () => allowedA,
    key: () => keyA.promise,
    subscribe: async () => {
      subCallsA++;
      return { endpoint: "https://push.example/a" };
    },
    give: () => { givenA++; },
    onOnline: () => undefined,
    schedule: () => {
      scheduledA++;
      return () => undefined;
    },
  });
  const runA = pA.subscribe();
  allowedA = false;
  keyA.resolve("AQID");
  await runA;
  assert.equal(subCallsA, 0, "revoked permission during key() must skip subscribe()");
  assert.equal(givenA, 0);
  assert.equal(pA.waiting, false);
  assert.equal(scheduledA, 0);

  // Case B: revoked while subscribe() rejects with NotAllowedError.
  let allowedB = true;
  let scheduledB = 0;
  const subB = Promise.withResolvers<unknown>();
  const pB = new PushSubscriber({
    allowed: () => allowedB,
    key: async () => "AQID",
    subscribe: () => subB.promise,
    give: () => undefined,
    onOnline: () => undefined,
    schedule: () => {
      scheduledB++;
      return () => undefined;
    },
  });
  const runB = pB.subscribe();
  await Promise.resolve();
  allowedB = false;
  subB.reject(new Error("NotAllowedError"));
  await runB;
  assert.equal(pB.waiting, false, "rejected subscribe() after permission revoke must not enter waiting state");
  assert.equal(scheduledB, 0, "rejected subscribe() after permission revoke must not schedule backoff");

  // Case C: revoked right before subscribe() resolves.
  let allowedC = true;
  let givenC = 0;
  const subC = Promise.withResolvers<unknown>();
  const pC = new PushSubscriber({
    allowed: () => allowedC,
    key: async () => "AQID",
    subscribe: () => subC.promise,
    give: () => { givenC++; },
    onOnline: () => undefined,
  });
  const runC = pC.subscribe();
  await Promise.resolve();
  allowedC = false;
  subC.resolve({ endpoint: "https://push.example/c" });
  await runC;
  assert.equal(givenC, 0, "revoked permission during subscribe() must not deliver token");
  assert.equal(pC.waiting, false);
});

test("concurrent subscribe awaits the follow-up attempt and throwing schedule does not reject", async () => {
  const key1 = Promise.withResolvers<string>();
  const key2 = Promise.withResolvers<string>();
  const given: string[] = [];
  let calls = 0;
  const p = new PushSubscriber({
    allowed: () => true,
    key: () => (++calls === 1 ? key1.promise : key2.promise),
    subscribe: async (key) => ({ endpoint: `https://push.example/${key[0]}` }),
    give: (t) => given.push(t),
    onOnline: () => undefined,
  });

  const first = p.subscribe();
  const second = p.subscribe();
  let secondSettled = false;
  void second.then(() => { secondSettled = true; });

  key1.resolve("AQID");
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(calls, 2, "follow-up attempt must start after first completes");
  assert.equal(secondSettled, false, "second subscribe() must wait until the follow-up attempt completes");

  key2.resolve("BAUG");
  await Promise.all([first, second]);
  assert.equal(secondSettled, true);
  assert.deepEqual(given, [
    JSON.stringify({ endpoint: "https://push.example/1" }),
    JSON.stringify({ endpoint: "https://push.example/4" }),
  ]);

  // Throwing schedule() must not reject subscribe() or block online recovery.
  const hooks2: { online?: () => void } = {};
  let failOnce = true;
  const recovered: string[] = [];
  const p2 = new PushSubscriber({
    allowed: () => true,
    key: async () => {
      if (failOnce) {
        failOnce = false;
        return null;
      }
      return "AQID";
    },
    subscribe: async () => ({ endpoint: "https://push.example/recovered" }),
    give: (t) => recovered.push(t),
    onOnline: (fn) => { hooks2.online = fn; },
    schedule: () => { throw new Error("scheduler failed"); },
  });
  await assert.doesNotReject(() => p2.subscribe());
  assert.equal(p2.waiting, true);
  hooks2.online?.();
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(p2.waiting, false);
  assert.deepEqual(recovered, [JSON.stringify({ endpoint: "https://push.example/recovered" })]);
});

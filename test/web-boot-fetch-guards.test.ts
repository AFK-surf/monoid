import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fetchWithProgress, retryBoot, retryUrl, waitBounded, waitOnline } from "../web/src/app/boot-fetch.ts";

function patchGlobals(t: TestContext, values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

test("retryUrl inserts the cache-busting query before any fragment and ignores non-positive or NaN attempts", () => {
  assert.equal(retryUrl("/mbui/app.js#v1", 1), "/mbui/app.js?r=1#v1");
  assert.equal(retryUrl("/mbui/app.js?b=1#v1", 2), "/mbui/app.js?b=1&r=2#v1");
  assert.equal(retryUrl("/mbui/app.js#?foo=1", 1), "/mbui/app.js?r=1#?foo=1");
  assert.equal(retryUrl("/mbui/app.js", Number.NaN), "/mbui/app.js");
});

test("fetchWithProgress cleans up stall timer and caller abort listener if response.body.getReader throws", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const callerAc = new AbortController();
  let added = 0;
  let removed = 0;
  const origAdd = callerAc.signal.addEventListener.bind(callerAc.signal);
  const origRemove = callerAc.signal.removeEventListener.bind(callerAc.signal);
  callerAc.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    added++;
    return origAdd(...args);
  }) as AbortSignal["addEventListener"];
  callerAc.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    removed++;
    return origRemove(...args);
  }) as AbortSignal["removeEventListener"];

  const captured: { signal?: AbortSignal | null } = {};
  await assert.rejects(
    fetchWithProgress("/mbui/core.wasm?b=1", {
      stallMs: 500,
      init: { signal: callerAc.signal },
      fetch: async (_url, init) => {
        captured.signal = init?.signal ?? null;
        const r = new Response(Uint8Array.of(1, 2, 3), { status: 200 });
        r.body!.getReader(); // lock body so fetchWithProgress getReader() throws
        return r;
      },
    }),
    TypeError,
  );
  assert.equal(added, 1);
  assert.equal(removed, 1, "caller abort listener must be removed when getReader throws");
  t.mock.timers.tick(500);
  assert.equal(captured.signal?.aborted, false, "stall timer must be disarmed when getReader throws");
});

test("fetchWithProgress aborts the underlying fetch signal when the consumer cancels the body stream", async () => {
  const captured: { signal?: AbortSignal | null } = {};
  const res = await fetchWithProgress("/mbui/core.wasm?b=2", {
    stallMs: 0,
    fetch: async (_url, init) => {
      captured.signal = init?.signal ?? null;
      return new Response(new ReadableStream<Uint8Array>({
        pull() { return new Promise<void>(() => {}); },
      }), { status: 200 });
    },
  });
  assert.equal(captured.signal?.aborted, false);
  await res.body!.cancel(new Error("consumer-cancelled"));
  assert.equal(captured.signal?.aborted, true, "cancelling response body must abort underlying fetch signal");
  assert.match(String(captured.signal?.reason), /consumer-cancelled/);
});

test("waitOnline resolves immediately for non-positive budgets, tolerates missing removeEventListener, and cleans up if addEventListener throws", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let addCalls = 0;
  patchGlobals(t, {
    navigator: { onLine: false },
    addEventListener: () => { addCalls++; },
    removeEventListener: undefined,
  });
  let zeroResolved = false;
  let negResolved = false;
  const p0 = waitOnline(0).then(() => { zeroResolved = true; });
  const pNeg = waitOnline(-10).then(() => { negResolved = true; });
  await Promise.resolve();
  assert.equal(addCalls, 0, "non-positive maxMs must resolve immediately without subscribing");
  assert.equal(zeroResolved, true, "waitOnline(0) must resolve without waiting for a timer");
  assert.equal(negResolved, true, "waitOnline(-10) must resolve without waiting for a timer");
  await Promise.all([p0, pNeg]);

  const listeners: (() => void)[] = [];
  patchGlobals(t, {
    navigator: { onLine: false },
    addEventListener: (_type: string, fn: () => void) => { listeners.push(fn); },
    removeEventListener: undefined,
  });
  let resolvedWithoutRemove = false;
  const waiting = waitOnline(500).then(() => { resolvedWithoutRemove = true; });
  assert.equal(listeners.length, 1);
  listeners[0]!();
  await waiting;
  assert.equal(resolvedWithoutRemove, true);

  patchGlobals(t, {
    navigator: { onLine: false },
    addEventListener: () => { throw new Error("listener blocked"); },
    removeEventListener: undefined,
  });
  await waitOnline(500);
  t.mock.timers.tick(500);
});

test("retryBoot runs attempt 0 on empty delays and waitBounded handles Infinity without 32-bit timer overflow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const calls: number[] = [];
  const value = await retryBoot(async (attempt) => {
    calls.push(attempt);
    return "ok";
  }, { delays: [] });
  assert.equal(value, "ok");
  assert.deepEqual(calls, [0]);

  const deferred: { resolve?: () => void } = {};
  const pending = new Promise<void>((resolve) => { deferred.resolve = resolve; });
  let outcome: boolean | null = null;
  const bounded = waitBounded(pending, Number.POSITIVE_INFINITY).then((r) => { outcome = r; });
  t.mock.timers.tick(1000);
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.equal(outcome, null, "Infinity budget must not overflow setTimeout and time out early");
  deferred.resolve!();
  await bounded;
  assert.equal(outcome, true);
});

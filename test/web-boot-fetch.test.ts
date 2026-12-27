import assert from "node:assert/strict";
import test from "node:test";
import { BootHttpError, fetchWithProgress, retryBoot } from "../web/src/app/boot-fetch.ts";

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

async function flushEventTurn(): Promise<void> {
  await flushMicrotasks();
  await new Promise<void>((r) => setImmediate(r));
  await flushMicrotasks();
}

test("fetchWithProgress aborts and cancels a stalled body stream even when the stream ignores AbortSignal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelledReason: unknown = null;
  let cancelled = false;
  let attempts = 0;

  const fakeFetch: typeof globalThis.fetch = async () => {
    attempts++;
    if (attempts === 1) {
      let sentFirst = false;
      // Simulates a Service Worker or detached stream that ignores fetch's AbortSignal after headers arrive.
      const stalled = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (!sentFirst) {
            sentFirst = true;
            ctrl.enqueue(Uint8Array.of(1, 2));
            return;
          }
          return new Promise<void>(() => {});
        },
        cancel(reason) {
          cancelled = true;
          cancelledReason = reason;
        },
      });
      return new Response(stalled, { status: 200, headers: { "content-length": "4" } });
    }
    return new Response(Uint8Array.of(1, 2, 3, 4), { status: 200, headers: { "content-length": "4" } });
  };

  let settled = false;
  let resultBytes: Uint8Array | null = null;
  let resultErr: unknown = null;
  const run = retryBoot(
    async () => {
      const res = await fetchWithProgress("/mbui/core.wasm?b=1", { stallMs: 500, fetch: fakeFetch });
      return new Uint8Array(await res.arrayBuffer());
    },
    { delays: [0, 0], sleep: async () => undefined, waitForOnline: async () => undefined },
  ).then(
    (bytes) => {
      settled = true;
      resultBytes = bytes;
    },
    (err: unknown) => {
      settled = true;
      resultErr = err;
    },
  );

  await flushEventTurn();
  assert.equal(attempts, 1);
  assert.equal(settled, false);

  t.mock.timers.tick(500);
  await flushEventTurn();
  await flushEventTurn();

  assert.equal(settled, true, "stalled stream must abort and allow retryBoot to recover");
  await run;
  assert.equal(resultErr, null);
  assert.equal(cancelled, true, "underlying stalled stream reader must be cancelled");
  assert.match(String(cancelledReason), /stalled after 500ms/);
  assert.equal(attempts, 2);
  assert.deepEqual([...(resultBytes ?? [])], [1, 2, 3, 4]);
});

test("fetchWithProgress honors caller init.signal during headers and body reads and removes its listener on finish", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // 1. Abort during headers.
  const headerAc = new AbortController();
  let fetchSawAbort = false;
  let rejectHeader: ((err: Error) => void) | null = null;
  t.after(() => { rejectHeader?.(new Error("test cleanup")); });
  const headerRun = fetchWithProgress("/mbui/core.wasm?b=1", {
    stallMs: 20_000,
    init: { signal: headerAc.signal },
    fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
      rejectHeader = reject;
      init?.signal?.addEventListener("abort", () => {
        fetchSawAbort = true;
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    }),
  });
  let headerSettled = false;
  let headerErr: unknown = null;
  void headerRun.catch((err: unknown) => {
    headerSettled = true;
    headerErr = err;
  });
  await flushMicrotasks();
  headerAc.abort(new Error("caller-header-abort"));
  await flushMicrotasks();
  assert.equal(fetchSawAbort, true, "caller signal must abort inner fetch signal");
  assert.equal(headerSettled, true);
  assert.match(String(headerErr), /caller-header-abort/);

  // 2. Abort mid-body on a stream that ignores fetch's signal.
  const bodyAc = new AbortController();
  let bodyCancelled = false;
  const res = await fetchWithProgress("/mbui/core.wasm?b=2", {
    stallMs: 20_000,
    init: { signal: bodyAc.signal },
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      pull() { return new Promise<void>(() => {}); },
      cancel() { bodyCancelled = true; },
    }), { status: 200 }),
  });
  let bodySettled = false;
  let bodyErr: unknown = null;
  const reading = res.arrayBuffer().then(
    () => { bodySettled = true; },
    (err: unknown) => { bodySettled = true; bodyErr = err; },
  );
  await flushMicrotasks();
  bodyAc.abort(new Error("caller-body-abort"));
  await flushMicrotasks(10);
  assert.equal(bodySettled, true, "caller signal abort must reject body read immediately");
  await reading;
  assert.equal(bodyCancelled, true);
  assert.match(String(bodyErr), /caller-body-abort/);

  // 3. Abort listener is removed after normal completion.
  const liveAc = new AbortController();
  let added = 0;
  let removed = 0;
  const origAdd = liveAc.signal.addEventListener.bind(liveAc.signal);
  const origRemove = liveAc.signal.removeEventListener.bind(liveAc.signal);
  liveAc.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    added++;
    return origAdd(...args);
  }) as AbortSignal["addEventListener"];
  liveAc.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    removed++;
    return origRemove(...args);
  }) as AbortSignal["removeEventListener"];

  const okRes = await fetchWithProgress("/mbui/core.wasm?b=3", {
    stallMs: 20_000,
    init: { signal: liveAc.signal },
    fetch: async () => new Response(Uint8Array.of(9, 8), { status: 200 }),
  });
  assert.deepEqual([...new Uint8Array(await okRes.arrayBuffer())], [9, 8]);
  assert.equal(added, 1);
  assert.equal(removed, 1, "caller signal listener must be removed after stream completes");

  // 4. Already-aborted caller signal cancels response body and throws immediately.
  const preAborted = new AbortController();
  preAborted.abort(new Error("already-aborted"));
  let preAbortedCancelled = false;
  await assert.rejects(
    fetchWithProgress("/mbui/core.wasm?b=3b", {
      stallMs: 20_000,
      init: { signal: preAborted.signal },
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        cancel() { preAbortedCancelled = true; },
      }), { status: 200 }),
    }),
    /already-aborted/,
  );
  assert.equal(preAbortedCancelled, true);
});

test("fetchWithProgress resets stall budget after slow headers and fails immediately if stall expires before first pull", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // 1. Slow headers (450ms) followed by 100ms before reading must still succeed when stallMs is 500ms.
  let resolveHeaders!: (r: Response) => void;
  const slowHeaderFetch = fetchWithProgress("/mbui/core.wasm?b=4", {
    stallMs: 500,
    fetch: () => new Promise<Response>((resolve) => { resolveHeaders = resolve; }),
  });
  t.mock.timers.tick(450);
  resolveHeaders(new Response(Uint8Array.of(7, 6), { status: 200 }));
  const okRes = await slowHeaderFetch;
  t.mock.timers.tick(100);
  assert.deepEqual([...new Uint8Array(await okRes.arrayBuffer())], [7, 6]);

  // 2. If stallMs elapses after headers arrive before any pull, reading fails immediately without re-arming.
  let prePullCancelled = false;
  const res = await fetchWithProgress("/mbui/core.wasm?b=5", {
    stallMs: 500,
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      pull() { return new Promise<void>(() => {}); },
      cancel() { prePullCancelled = true; },
    }), { status: 200 }),
  });
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(prePullCancelled, true);
  let prePullSettled = false;
  let prePullErr: unknown = null;
  const prePullRead = res.arrayBuffer().then(
    () => { prePullSettled = true; },
    (err: unknown) => { prePullSettled = true; prePullErr = err; },
  );
  await flushMicrotasks(10);
  assert.equal(prePullSettled, true, "pre-pull stall must reject body read immediately");
  await prePullRead;
  assert.match(String(prePullErr), /stalled after 500ms/);
});

test("fetchWithProgress cancels the underlying reader when onProgress throws", async () => {
  let cancelled = false;
  const res = await fetchWithProgress("/mbui/core.wasm?b=6", {
    stallMs: 0,
    onProgress: () => { throw new Error("progress callback failed"); },
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      pull(ctrl) { ctrl.enqueue(Uint8Array.of(1, 2, 3)); },
      cancel() { cancelled = true; },
    }), { status: 200 }),
  });
  await assert.rejects(res.arrayBuffer(), /progress callback failed/);
  assert.equal(cancelled, true, "underlying reader must be cancelled when onProgress throws");
});

test("fetchWithProgress catches body.cancel() rejections on non-2xx responses without unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    await assert.rejects(
      fetchWithProgress("/mbui/core.wasm?b=7", {
        stallMs: 0,
        fetch: async () => {
          const r = new Response(new ReadableStream<Uint8Array>({
            cancel() { return Promise.reject(new Error("cancel boom")); },
          }), { status: 503 });
          return r;
        },
      }),
      (err: unknown) => err instanceof BootHttpError && err.status === 503,
    );
    await flushMicrotasks();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

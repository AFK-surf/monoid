import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { EgressLook, WAIT_MS } from "../src/api/egress.ts";
import { wall } from "../src/ops/fibers.ts";

const drain = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("EgressLook.follow aborts in-flight trace fetch, cancels its timeout timer, and makes stop idempotent", async (t) => {
  let beat: (() => void) | null = null;
  let intervalCancels = 0;
  let timeoutCancels = 0;
  let seenWaitMs = 0;
  let fetchCalls = 0;
  let fetchSignal: AbortSignal | undefined;

  const every = mock.method(wall, "every", (_ms: number, f: () => void) => {
    beat = f;
    return () => {
      intervalCancels++;
    };
  });
  const after = mock.method(wall, "after", (ms: number, _f: () => void) => {
    seenWaitMs = ms;
    return () => {
      timeoutCancels++;
    };
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((_url: unknown, init?: { signal?: AbortSignal }) => {
    fetchCalls++;
    fetchSignal = init?.signal;
    return new Promise((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    after.mock.restore();
    every.mock.restore();
  });

  const look = new EgressLook();
  const stop = look.follow();
  await drain();

  assert.equal(fetchCalls, 1);
  assert.equal(seenWaitMs, WAIT_MS);
  assert.ok(fetchSignal, "trace fetch must receive an AbortSignal");
  assert.equal(fetchSignal.aborted, false);
  assert.equal(timeoutCancels, 0);

  stop();
  stop();
  await drain();

  assert.equal(intervalCancels, 1, "stop() must cancel the interval exactly once");
  assert.equal(fetchSignal.aborted, true, "stop() must abort the in-flight trace fetch");
  assert.equal(timeoutCancels, 1, "stop() must clear the trace timeout timer");

  assert.ok(beat, "wall.every beat callback must be registered");
  (beat as () => void)();
  await drain();
  assert.equal(fetchCalls, 1, "stray beat after stop() must not start another fetch");
});

test("EgressLook.follow ignores late ask resolution after stop() and allows later look()", async (t) => {
  const every = mock.method(wall, "every", () => () => {});
  t.after(() => every.mock.restore());

  let resolveFirst!: (text: string) => void;
  let call = 0;
  const look = new EgressLook(() => {
    call++;
    if (call === 1) {
      return new Promise<string>((resolve) => {
        resolveFirst = resolve;
      });
    }
    return Promise.resolve("loc=JP\ncolo=NRT\n");
  });

  const stop = look.follow();
  assert.equal(call, 1);
  stop();

  resolveFirst("loc=US\ncolo=SEA\n");
  await drain();
  assert.equal(look.now(), null, "late trace reply after stop() must not update seen egress");

  await look.look();
  assert.deepEqual(look.now(), { country: "JP", colo: "NRT" }, "subsequent look() must work cleanly");
});

test("EgressLook cancels unread non-2xx response bodies in default trace fetch", async (t) => {
  let bodyCancels = 0;
  let timeoutCancels = 0;
  const after = mock.method(wall, "after", () => () => {
    timeoutCancels++;
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    ({
      ok: false,
      status: 503,
      body: {
        cancel: async () => {
          bodyCancels++;
        },
      },
      text: async () => {
        throw new Error("must not read non-2xx body");
      },
    }) as unknown as Response) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    after.mock.restore();
  });

  const look = new EgressLook();
  await look.look();

  assert.equal(bodyCancels, 1, "non-2xx response body must be cancelled");
  assert.equal(timeoutCancels, 1, "timeout timer must be cancelled");
  assert.equal(look.now(), null);
});

test("EgressLook rejects trace responses larger than 64 KiB, cancels the stream, and keeps last-good egress", async (t) => {
  let streamCancels = 0;
  let responseIndex = 0;
  const after = mock.method(wall, "after", () => () => {});
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    responseIndex++;
    if (responseIndex === 1) {
      return new Response("loc=US\ncolo=SEA\n", { status: 200 });
    }
    let pushed = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pushed++;
        controller.enqueue(new Uint8Array(32 * 1024).fill(0x61));
        if (pushed >= 4) controller.close();
      },
      cancel() {
        streamCancels++;
      },
    });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    after.mock.restore();
  });

  const look = new EgressLook();
  await look.look();
  assert.deepEqual(look.now(), { country: "US", colo: "SEA" });

  await look.look();
  assert.equal(streamCancels, 1, "oversized trace body stream must be cancelled");
  assert.deepEqual(look.now(), { country: "US", colo: "SEA" }, "oversized response must retain last-good egress");
});

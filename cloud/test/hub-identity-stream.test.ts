import assert from "node:assert/strict";
import test from "node:test";
import { b64urlEncode, fetchHubIdentityKeys, readRequestBytes } from "../src/hub-identity.ts";

/** Flush pending microtasks without real timers or sleeps. */
async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function validIdentityKeyB64(): string {
  return b64urlEncode(new Uint8Array(2592).fill(7));
}

function makeTrackedStream(opts: {
  chunks?: Uint8Array[];
  failRead?: Error;
  cancelReject?: Error;
  cancelMicrotasks?: number;
}) {
  let pullCount = 0;
  let cancelCalled = 0;
  let cancelSettled = false;
  const chunks = opts.chunks ?? [];
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pullCount++;
        if (pullCount <= chunks.length) {
          controller.enqueue(chunks[pullCount - 1]!);
          return;
        }
        if (opts.failRead) {
          controller.error(opts.failRead);
          return;
        }
        controller.close();
      },
      async cancel() {
        cancelCalled++;
        const ticks = opts.cancelMicrotasks ?? 0;
        for (let i = 0; i < ticks; i++) await Promise.resolve();
        cancelSettled = true;
        if (opts.cancelReject) throw opts.cancelReject;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pullCount() {
      return pullCount;
    },
    get cancelCalled() {
      return cancelCalled;
    },
    get cancelSettled() {
      return cancelSettled;
    },
  };
}

function makeRequest(stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request {
  return new Request("https://cloud.example/v1/hub/load", {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit);
}

test("readRequestBytes cancels unread request body when content-length exceeds maxBytes", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const oversized = makeTrackedStream({
    chunks: [new Uint8Array(32)],
    cancelMicrotasks: 4,
  });
  await assert.rejects(
    () => readRequestBytes(makeRequest(oversized.stream, { "content-length": "9999" }), 64),
    { message: "body_too_large" },
  );
  assert.equal(oversized.pullCount, 0, "must not pull chunks when content-length exceeds limit");
  assert.equal(oversized.cancelCalled, 1, "must cancel unread request body");
  assert.equal(oversized.cancelSettled, true, "must await body cancel before rejecting");

  const failingCancel = makeTrackedStream({
    chunks: [new Uint8Array(32)],
    cancelReject: new Error("cancel_boom"),
  });
  await assert.rejects(
    () => readRequestBytes(makeRequest(failingCancel.stream, { "content-length": "9999" }), 64),
    { message: "body_too_large" },
  );
  await flushMicrotasks();
  assert.equal(failingCancel.cancelCalled, 1);
  assert.deepEqual(unhandled, []);
});

test("readRequestBytes awaits reader.cancel before releasing lock and guards cancel rejections on stream overflow", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const slowCancel = makeTrackedStream({
    chunks: [new Uint8Array(40), new Uint8Array(40)],
    cancelMicrotasks: 4,
  });
  await assert.rejects(() => readRequestBytes(makeRequest(slowCancel.stream), 64), {
    message: "body_too_large",
  });
  assert.equal(slowCancel.cancelCalled, 1);
  assert.equal(slowCancel.cancelSettled, true, "must await reader.cancel() before returning");
  assert.equal(slowCancel.stream.locked, false, "must release reader lock after cancel");

  const failingCancel = makeTrackedStream({
    chunks: [new Uint8Array(40), new Uint8Array(40)],
    cancelReject: new Error("stream_cancel_failed"),
  });
  await assert.rejects(() => readRequestBytes(makeRequest(failingCancel.stream), 64), {
    message: "body_too_large",
  });
  await flushMicrotasks();
  assert.equal(failingCancel.cancelCalled, 1);
  assert.equal(failingCancel.stream.locked, false);
  assert.deepEqual(unhandled, [], "reader.cancel() rejection must not escape as unhandledRejection");
});

test("readRequestBytes releases lock cleanly when stream reading errors", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const errored = makeTrackedStream({
    chunks: [new Uint8Array(16)],
    failRead: new Error("socket_reset"),
  });
  await assert.rejects(() => readRequestBytes(makeRequest(errored.stream), 64), {
    message: "socket_reset",
  });
  await flushMicrotasks();
  assert.equal(errored.stream.locked, false);
  assert.deepEqual(unhandled, []);
});

test("fetchHubIdentityKeys awaits and guards response.body.cancel on non-200 and non-JSON responses", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    process.off("unhandledRejection", onUnhandled);
  });

  // Non-200 with async cancel
  const badStatus = makeTrackedStream({ chunks: [new Uint8Array(16)], cancelMicrotasks: 4 });
  globalThis.fetch = async () => new Response(badStatus.stream, { status: 503 });
  assert.equal(await fetchHubIdentityKeys("https://hub.example"), null);
  assert.equal(badStatus.cancelCalled, 1);
  assert.equal(badStatus.cancelSettled, true, "must await non-200 response body cancel");

  // Non-200 with rejecting cancel
  const badStatusReject = makeTrackedStream({ chunks: [new Uint8Array(16)], cancelReject: new Error("cancel_503") });
  globalThis.fetch = async () => new Response(badStatusReject.stream, { status: 502 });
  assert.equal(await fetchHubIdentityKeys("https://hub.example"), null);
  await flushMicrotasks();
  assert.equal(badStatusReject.cancelCalled, 1);
  assert.deepEqual(unhandled, [], "non-200 cancel error must not escape as unhandledRejection");

  // Non-JSON content-type with async and rejecting cancel
  const badType = makeTrackedStream({ chunks: [new Uint8Array(16)], cancelMicrotasks: 4 });
  globalThis.fetch = async () => new Response(badType.stream, { status: 200, headers: { "content-type": "text/html" } });
  assert.equal(await fetchHubIdentityKeys("https://hub.example"), null);
  assert.equal(badType.cancelCalled, 1);
  assert.equal(badType.cancelSettled, true, "must await non-JSON response body cancel");

  const badTypeReject = makeTrackedStream({ chunks: [new Uint8Array(16)], cancelReject: new Error("cancel_html") });
  globalThis.fetch = async () => new Response(badTypeReject.stream, { status: 200, headers: { "content-type": "text/plain" } });
  assert.equal(await fetchHubIdentityKeys("https://hub.example"), null);
  await flushMicrotasks();
  assert.equal(badTypeReject.cancelCalled, 1);
  assert.deepEqual(unhandled, [], "non-JSON cancel error must not escape as unhandledRejection");
});

test("fetchHubIdentityKeys cancels oversized content-length responses without pulling chunks", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    process.off("unhandledRejection", onUnhandled);
  });

  const huge = makeTrackedStream({ chunks: [new Uint8Array(2048)], cancelMicrotasks: 4 });
  globalThis.fetch = async () =>
    new Response(huge.stream, {
      status: 200,
      headers: { "content-type": "application/json", "content-length": "999999" },
    });
  assert.equal(await fetchHubIdentityKeys("https://hub.example"), null);
  assert.equal(huge.pullCount, 0, "must cancel oversized identity doc before pulling chunks");
  assert.equal(huge.cancelCalled, 1);
  assert.equal(huge.cancelSettled, true);

  await flushMicrotasks();
  assert.deepEqual(unhandled, []);
});

test("fetchHubIdentityKeys rejects invalid UTF-8 bytes and accepts valid UTF-8 identity documents", async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  // Invalid UTF-8 byte (0xFF) inside a JSON key id must be rejected instead of replaced with U+FFFD
  const pubKey = validIdentityKeyB64();
  const prefix = new TextEncoder().encode(`{"keys":[{"kid":"hub-`);
  const suffix = new TextEncoder().encode(`-1","alg":"ML-DSA-87","use":"sig","public_key":"${pubKey}"}]}`);
  const corrupt = new Uint8Array(prefix.length + 1 + suffix.length);
  corrupt.set(prefix, 0);
  corrupt[prefix.length] = 0xff;
  corrupt.set(suffix, prefix.length + 1);
  globalThis.fetch = async () =>
    new Response(corrupt, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  assert.equal(await fetchHubIdentityKeys("https://hub.example"), null);

  // Valid UTF-8 document still parses cleanly
  const validDoc = JSON.stringify({
    keys: [{ kid: "hub-1", alg: "ML-DSA-87", use: "sig", public_key: pubKey }],
  });
  globalThis.fetch = async () =>
    new Response(validDoc, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  const keys = await fetchHubIdentityKeys("https://hub.example");
  assert.ok(keys instanceof Map);
  assert.equal(keys.get("hub-1"), pubKey);
});

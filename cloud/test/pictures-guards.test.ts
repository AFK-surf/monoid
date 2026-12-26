import assert from "node:assert/strict";
import test from "node:test";
import { servePicture } from "../src/pictures.ts";

const SLACK = "https://avatars.slack-edge.com/2026-09-27/1_ab_72.jpg";
const asked = (url = SLACK) => new Request(`https://app.still.fail/v1/pictures?url=${encodeURIComponent(url)}`);

test("servePicture() aborts stalled response headers and partial body reads with 502 no-store and releases the reader lock", async () => {
  // 1. Controllable abort while waiting for upstream response headers.
  const headerAbort = new AbortController();
  let headerSignalSeen: AbortSignal | undefined;
  let headerWaiting!: () => void;
  const headerReached = new Promise<void>((resolve) => {
    headerWaiting = resolve;
  });
  const headerPending = servePicture(
    asked(),
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        headerSignalSeen = init.signal ?? undefined;
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        headerWaiting();
      }),
    headerAbort.signal,
  );
  await headerReached;
  assert.equal(headerSignalSeen, headerAbort.signal);
  headerAbort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  const headerRes = await headerPending;
  assert.equal(headerRes.status, 502);
  assert.deepEqual(await headerRes.json(), { error: "unreachable" });
  assert.equal(headerRes.headers.get("cache-control"), "no-store");

  // 2. Controllable abort mid-stream after partial body bytes arrive on a real ReadableStream.
  const bodyAbort = new AbortController();
  let reads = 0;
  let cancelled = false;
  let stalled!: () => void;
  const secondPullReached = new Promise<void>((resolve) => {
    stalled = resolve;
  });
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (reads++ === 0) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          return;
        }
        stalled();
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const bodyPending = servePicture(
    asked(),
    async () => new Response(body, { status: 200, headers: { "content-type": "image/png" } }),
    bodyAbort.signal,
  );
  await secondPullReached;
  bodyAbort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  const bodyRes = await bodyPending;
  assert.equal(bodyRes.status, 502);
  assert.deepEqual(await bodyRes.json(), { error: "unreachable" });
  assert.equal(bodyRes.headers.get("cache-control"), "no-store");
  assert.equal(cancelled, true, "stalled stream must be cancelled on abort");
  assert.equal(body.locked, false, "reader lock must be released on body abort");
});

test("servePicture() does not force subrequest caching of unvalidated empty responses, so the same URL recovers", async () => {
  const cfSubrequestCache = new Map<string, { status: number; type: string; body: Uint8Array }>();
  let upstreamCalls = 0;
  const get = async (url: string, init: RequestInit) => {
    const cf = (init as { cf?: { cacheEverything?: boolean; cacheTtl?: number } }).cf;
    const cached = cf?.cacheEverything ? cfSubrequestCache.get(url) : undefined;
    if (cached) {
      return new Response(new Uint8Array(cached.body), {
        status: cached.status,
        headers: { "content-type": cached.type },
      });
    }
    upstreamCalls++;
    const body = upstreamCalls === 1 ? new Uint8Array(0) : new Uint8Array([0xff, 0xd8, 0xff]);
    if (cf?.cacheEverything && (cf.cacheTtl ?? 0) > 0) {
      cfSubrequestCache.set(url, { status: 200, type: "image/jpeg", body });
    }
    return new Response(new Uint8Array(body), { status: 200, headers: { "content-type": "image/jpeg" } });
  };

  const first = await servePicture(asked(), get);
  assert.equal(first.status, 404);
  assert.deepEqual(await first.json(), { error: "not_found" });
  assert.equal(first.headers.get("cache-control"), "no-store");

  const recovered = await servePicture(asked(), get);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("content-type"), "image/jpeg");
  assert.equal(recovered.headers.get("cache-control"), "public, max-age=86400");
  assert.deepEqual([...new Uint8Array(await recovered.arrayBuffer())], [0xff, 0xd8, 0xff]);
  assert.equal(upstreamCalls, 2);
  assert.equal(cfSubrequestCache.size, 0);
});

test("servePicture() rejects empty, malformed, and +xml image MIME subtypes and cancels unread bodies", async () => {
  for (const badType of ["image/", "image/foo bar", "image/png+xml", "image/x+xml", "image/svg+xml"]) {
    let reads = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (reads++ === 0) controller.enqueue(new Uint8Array([1, 2, 3]));
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const res = await servePicture(asked(), async () => new Response(body, { status: 200, headers: { "content-type": badType } }));
    assert.equal(res.status, 404, `content-type=${badType}`);
    assert.deepEqual(await res.json(), { error: "not_found" });
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(reads, 0, `unread body must not be read for ${badType}`);
    assert.equal(cancelled, true, `unread body must be cancelled for ${badType}`);
  }

  for (const okType of ["image/webp", "image/avif", "image/vnd.microsoft.icon"]) {
    const res = await servePicture(
      asked(),
      async () => new Response(new Uint8Array([9, 8]), { status: 200, headers: { "content-type": `${okType}; charset=binary` } }),
    );
    assert.equal(res.status, 200, `content-type=${okType}`);
    assert.equal(res.headers.get("content-type"), okType);
  }
});

test("servePicture() rejects empty 0-byte 200 image bodies with 404 no-store instead of caching them", async () => {
  const emptyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(0));
      controller.close();
    },
  });
  const responses = [
    new Response(null, { status: 200, headers: { "content-type": "image/png" } }),
    new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "image/jpeg" } }),
    new Response(emptyStream, { status: 200, headers: { "content-type": "image/webp" } }),
  ];

  for (const upstream of responses) {
    const res = await servePicture(asked(), async () => upstream);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "not_found" });
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
});

test("servePicture() returns 502 no-store on real stream errors, releases the reader lock, and preserves mixed empty-chunk byte order", async () => {
  let reads = 0;
  const errored = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (reads++ === 0) controller.enqueue(new Uint8Array([1, 2, 3]));
        else controller.error(new Error("stream read failed"));
      },
    },
    { highWaterMark: 0 },
  );

  const failed = await servePicture(asked(), async () => new Response(errored, { status: 200, headers: { "content-type": "image/png" } }));
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "unreachable" });
  assert.equal(failed.headers.get("cache-control"), "no-store");
  assert.equal(errored.locked, false);

  const mixed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(0));
      controller.enqueue(new Uint8Array([4, 5]));
      controller.enqueue(new Uint8Array(0));
      controller.enqueue(new Uint8Array([6]));
      controller.close();
    },
  });
  const ok = await servePicture(asked(), async () => new Response(mixed, { status: 200, headers: { "content-type": "image/png" } }));
  assert.equal(ok.status, 200);
  assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [4, 5, 6]);
});

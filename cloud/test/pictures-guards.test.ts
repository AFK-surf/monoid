import assert from "node:assert/strict";
import test from "node:test";
import { servePicture } from "../src/pictures.ts";

const SLACK = "https://avatars.slack-edge.com/2026-09-27/1_ab_72.jpg";
const asked = (url = SLACK) => new Request(`https://app.still.fail/v1/pictures?url=${encodeURIComponent(url)}`);

test("servePicture() passes an AbortSignal timeout to the upstream fetch", async () => {
  let seenSignal: AbortSignal | null | undefined;
  const res = await servePicture(asked(), async (_url, init) => {
    seenSignal = init.signal;
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  });
  assert.equal(res.status, 200);
  assert.ok(seenSignal instanceof AbortSignal, "expected an AbortSignal timeout on upstream fetch");
  assert.equal(seenSignal.aborted, false);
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

test("servePicture() cancels the reader when streaming throws and tolerates empty chunks", async () => {
  let cancelled = false;
  let released = false;
  const fakeResponse = {
    status: 200,
    headers: new Headers({ "content-type": "image/png" }),
    body: {
      getReader() {
        let reads = 0;
        return {
          async read() {
            if (reads++ === 0) return { done: false, value: new Uint8Array([1, 2, 3]) };
            throw new Error("stream read failed");
          },
          async cancel() {
            cancelled = true;
          },
          releaseLock() {
            released = true;
          },
        };
      },
    },
  } as unknown as Response;

  const failed = await servePicture(asked(), async () => fakeResponse);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "unreachable" });
  assert.equal(cancelled, true);
  assert.equal(released, true);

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

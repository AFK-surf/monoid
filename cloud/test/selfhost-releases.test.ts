// Self-hosted releases bucket (selfhost/releases.ts): directory listing for cloud move, transient error propagation for
// retryRead, body cancellation on HEAD/PUT/empty ranges, and ranged GET behavior.
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { join } from "node:path";
import type { ReleasesEnv } from "../selfhost/releases.ts";
import { retryRead } from "../src/releases.ts";

type ListResult = {
  objects: { key: string }[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes?: string[];
};

type ReleasesLike = {
  head(key: string): Promise<{ size: number; httpEtag: string } | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<{ body: ReadableStream<Uint8Array>; size: number; httpEtag: string } | null>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<ListResult>;
  put(key: string, value: Uint8Array | ArrayBuffer | string): Promise<{ key: string } | null>;
};

type ReleasesModule = {
  Releases: new (ctx: unknown, env: ReleasesEnv) => ReleasesLike;
  validKey: (key: string) => boolean;
};

let loaded: Promise<ReleasesModule> | undefined;

/** Loads selfhost/releases.ts with a tiny WorkerEntrypoint stub for cloudflare:workers. */
function loadReleases(): Promise<ReleasesModule> {
  return (loaded ??= (async () => {
    const out = await build({
      entryPoints: [join(import.meta.dirname, "..", "selfhost", "releases.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      target: "es2024",
      plugins: [{
        name: "cf-workers-stub",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
            loader: "js",
          }));
        },
      }],
    });
    const code = out.outputFiles[0]!.text;
    return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as Promise<ReleasesModule>;
  })());
}

/** A tracked body stream: records how many chunks were pulled and whether it was cancelled. */
function trackedStream(chunks: (string | Uint8Array)[]) {
  const enc = new TextEncoder();
  const encoded = chunks.map((c) => (typeof c === "string" ? enc.encode(c) : c));
  let index = 0;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= encoded.length) {
        controller.close();
        return;
      }
      pulled++;
      controller.enqueue(encoded[index++]!);
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, get pulled() { return pulled; }, get cancelled() { return cancelled; } };
}

function makeBucket(handler: (request: Request) => Response | Promise<Response>) {
  return loadReleases().then(({ Releases }) => {
    const FILES = { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(input instanceof Request ? input : new Request(input, init))) } as unknown as Fetcher;
    return new Releases({}, { FILES });
  });
}

test("list() walks workerd disk directory listings recursively with prefix filtering and cursor pagination", async () => {
  const seen: string[] = [];
  const listings: Record<string, { name: string; type: string }[]> = {
    "/": [
      { name: "icons", type: "directory" },
      { name: "other", type: "directory" },
      { name: "station.json", type: "file" },
    ],
    "/icons/": [
      { name: "b.png", type: "file" },
      { name: ".hidden.png", type: "file" },
      { name: "bad name.png", type: "file" },
      { name: "a.png", type: "file" },
      { name: "sub", type: "directory" },
      { name: "link.png", type: "symlink" },
    ],
    "/icons/sub/": [
      { name: "c.png", type: "file" },
    ],
    "/other/": [
      { name: "x.png", type: "file" },
    ],
  };

  const bucket = await makeBucket((request) => {
    const path = new URL(request.url).pathname;
    seen.push(path);
    const dir = listings[path];
    if (dir) return new Response(JSON.stringify(dir), { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/station.json/") return new Response("{\"v\":1}", { status: 200, headers: { "content-type": "application/octet-stream" } });
    return new Response("Not Found", { status: 404 });
  });

  // Prefix ending in "/": walks icons/ and its subdirectories, sorts keys, skips dotfiles & invalid names, avoids other/.
  const allIcons = await bucket.list({ prefix: "icons/" });
  assert.deepEqual(allIcons.objects.map((o) => o.key), ["icons/a.png", "icons/b.png", "icons/sub/c.png"]);
  assert.equal(allIcons.truncated, false);
  assert.equal(allIcons.cursor, undefined);
  assert.ok(!seen.includes("/other/"), "must not walk unrelated sibling directories");

  // Pagination with limit + cursor (mirrors cloud/src/move.ts GET /v1/admin/move/icons).
  const page1 = await bucket.list({ prefix: "icons/", limit: 2 });
  assert.deepEqual(page1.objects.map((o) => o.key), ["icons/a.png", "icons/b.png"]);
  assert.equal(page1.truncated, true);
  assert.equal(page1.cursor, "icons/b.png");

  const page2 = await bucket.list({ prefix: "icons/", limit: 2, cursor: page1.cursor });
  assert.deepEqual(page2.objects.map((o) => o.key), ["icons/sub/c.png"]);
  assert.equal(page2.truncated, false);
  assert.equal(page2.cursor, undefined);

  // Non-slash filename prefix narrows results and skips non-matching subdirs, while descending matching subdirs.
  seen.length = 0;
  const filtered = await bucket.list({ prefix: "icons/b" });
  assert.deepEqual(filtered.objects.map((o) => o.key), ["icons/b.png"]);
  assert.ok(!seen.includes("/icons/sub/"), "must skip subdirectories that cannot match the prefix");
  const subPrefix = await bucket.list({ prefix: "icons/su" });
  assert.deepEqual(subPrefix.objects.map((o) => o.key), ["icons/sub/c.png"]);

  // Empty prefix lists entire bucket recursively in lexicographical order.
  const everything = await bucket.list();
  assert.deepEqual(everything.objects.map((o) => o.key), ["icons/a.png", "icons/b.png", "icons/sub/c.png", "other/x.png", "station.json"]);

  // Missing directory, invalid prefixes, and a regular file queried with trailing slash return empty without throwing.
  for (const prefix of ["missing/", "../secret/", ".hidden/", "icons//sub/", "station.json/"]) {
    const empty = await bucket.list({ prefix });
    assert.deepEqual(empty.objects, [], prefix);
    assert.equal(empty.truncated, false, prefix);
  }
});

test("list() throws on transient 5xx/408/429 directory errors and cancels the error body", async () => {
  for (const status of [500, 502, 503, 408, 429]) {
    const tracked = trackedStream(["backend error"]);
    const bucket = await makeBucket(() => new Response(tracked.stream, { status }));
    await assert.rejects(() => bucket.list({ prefix: "icons/" }), new RegExp(String(status)));
    assert.equal(tracked.cancelled, true, `status ${status} must cancel response body`);
  }
});

test("head() and get() throw on transient 5xx/408/429 errors instead of masking outages as null (404)", async () => {
  for (const status of [500, 502, 503, 504, 408, 429]) {
    const headBody = trackedStream(["err"]);
    const getBody = trackedStream(["err"]);
    let call = 0;
    const bucket = await makeBucket(() => new Response(call++ === 0 ? headBody.stream : getBody.stream, { status }));
    await assert.rejects(() => bucket.head("station.json"), new RegExp(String(status)));
    await assert.rejects(() => bucket.get("station.json"), new RegExp(String(status)));
    assert.equal(headBody.cancelled, true, `head ${status} must cancel body`);
    assert.equal(getBody.cancelled, true, `get ${status} must cancel body`);
  }

  // 404 and non-.json directory JSON listings still return null and cancel their bodies.
  const missingBody = trackedStream(["Not Found"]);
  const dirBody = trackedStream(['[{"name":"a.png","type":"file"}]']);
  const bucket = await makeBucket((req) => {
    const p = new URL(req.url).pathname;
    if (p === "/missing.bin") return new Response(missingBody.stream, { status: 404 });
    return new Response(dirBody.stream, { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.equal(await bucket.get("missing.bin"), null);
  assert.equal(missingBody.cancelled, true);
  assert.equal(await bucket.get("icons"), null);
  assert.equal(dirBody.cancelled, true);
});

test("head() and put() cancel response bodies on both success and failure", async () => {
  const headSuccess = trackedStream(["ignored"]);
  const putSuccess = trackedStream(["ok"]);
  const putFailure = trackedStream(["disk full"]);
  const bucket = await makeBucket((req) => {
    const p = new URL(req.url).pathname;
    if (req.method === "HEAD") return new Response(headSuccess.stream, { status: 200, headers: { "content-length": "12", "last-modified": "Fri, 25 Dec 2026 00:00:00 GMT" } });
    if (p === "/icons/ok.png") return new Response(putSuccess.stream, { status: 200 });
    return new Response(putFailure.stream, { status: 507 });
  });

  const meta = await bucket.head("icons/ok.png");
  assert.equal(meta?.size, 12);
  assert.equal(headSuccess.cancelled, true, "head() must cancel response body");

  const stored = await bucket.put("icons/ok.png", "PNG");
  assert.deepEqual(stored, { key: "icons/ok.png" });
  assert.equal(putSuccess.cancelled, true, "put() must cancel response body on success");

  await assert.rejects(() => bucket.put("icons/fail.png", "PNG"), /507/);
  assert.equal(putFailure.cancelled, true, "put() must cancel response body on error");
});

test("get() handles missing or invalid content-length, negative/empty ranges, early stop, and 0-byte files", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1. Missing content-length with range must still slice bytes instead of clamping end to 0.
    const noLengthStream = trackedStream(["0123", "4567", "89ab", "cdef"]);
    const noLengthBucket = await makeBucket(() => new Response(noLengthStream.stream, { status: 200, headers: { "content-type": "application/octet-stream" } }));
    const rangedNoLen = await noLengthBucket.get("data.bin", { range: { offset: 3, length: 6 } });
    assert.ok(rangedNoLen);
    assert.equal(await new Response(rangedNoLen.body).text(), "345678");
    assert.equal(rangedNoLen.size, 6);
    assert.equal(noLengthStream.pulled, 3, "must stop reading after range end without pulling chunk 4");
    assert.equal(noLengthStream.cancelled, true, "must cancel underlying stream after range end");

    // 2. Malformed content-length never yields NaN size or "NaN-..." ETag.
    const badLenBucket = await makeBucket(() => new Response("abcdef", { status: 200, headers: { "content-length": "not-a-number" } }));
    const badHead = await badLenBucket.head("data.bin");
    assert.equal(badHead?.size, 0);
    assert.equal(badHead?.httpEtag, '"0-0"');
    const badRange = await badLenBucket.get("data.bin", { range: { offset: 1, length: 3 } });
    assert.ok(badRange);
    assert.equal(badRange.httpEtag, '"0-0"');
    assert.equal(await new Response(badRange.body).text(), "bcd");

    // 3. Negative offset clamps to 0; negative length or out-of-bounds range returns empty and cancels body immediately.
    const negOffsetBucket = await makeBucket(() => new Response("0123456789", { status: 200, headers: { "content-length": "10" } }));
    const negOffset = await negOffsetBucket.get("data.bin", { range: { offset: -5, length: 3 } });
    assert.ok(negOffset);
    assert.equal(negOffset.size, 3);
    assert.equal(await new Response(negOffset.body).text(), "012");

    const negLenStream = trackedStream(["0123456789"]);
    const negLenBucket = await makeBucket(() => new Response(negLenStream.stream, { status: 200, headers: { "content-length": "10" } }));
    const negLen = await negLenBucket.get("data.bin", { range: { offset: 2, length: -5 } });
    assert.ok(negLen);
    assert.equal(negLen.size, 0);
    assert.equal(await new Response(negLen.body).text(), "");
    assert.equal(negLenStream.pulled, 0, "empty range must not pull disk chunks");
    assert.equal(negLenStream.cancelled, true, "empty range must cancel underlying body");

    const oobStream = trackedStream(["0123456789"]);
    const oobBucket = await makeBucket(() => new Response(oobStream.stream, { status: 200, headers: { "content-length": "10" } }));
    const oob = await oobBucket.get("data.bin", { range: { offset: 50, length: 5 } });
    assert.ok(oob);
    assert.equal(oob.size, 0);
    assert.equal(await new Response(oob.body).text(), "");
    assert.equal(oobStream.pulled, 0);
    assert.equal(oobStream.cancelled, true);

    // 4. Downstream early cancel propagates to the underlying FILES response stream.
    const cancelStream = trackedStream(["aaaa", "bbbb"]);
    const cancelBucket = await makeBucket(() => new Response(cancelStream.stream, { status: 200, headers: { "content-length": "8" } }));
    const partial = await cancelBucket.get("data.bin", { range: { offset: 0, length: 8 } });
    assert.ok(partial);
    await partial.body.cancel();
    assert.equal(cancelStream.cancelled, true);

    // 5. 0-byte file with null body returns an empty object instead of null (404).
    const emptyBucket = await makeBucket(() => new Response(null, { status: 200, headers: { "content-length": "0" } }));
    const emptyObj = await emptyBucket.get("empty.txt");
    assert.ok(emptyObj);
    assert.equal(emptyObj.size, 0);
    assert.equal(await new Response(emptyObj.body).text(), "");

    assert.deepEqual(unhandled, [], "ranged reads must not produce unhandled rejections");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("retryRead retries once on transient 503 errors from head(), get(), and list() instead of accepting 404/empty", async () => {
  const attempts = new Map<string, number>();
  const bucket = await makeBucket((req) => {
    const key = `${req.method} ${new URL(req.url).pathname}`;
    const n = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, n);
    if (n === 1) return new Response("busy", { status: 503 });
    if (new URL(req.url).pathname === "/icons/") {
      return new Response(JSON.stringify([{ name: "a.png", type: "file" }]), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(req.method === "HEAD" ? null : '{"v":1}', { status: 200, headers: { "content-length": "7", "content-type": "application/octet-stream" } });
  });

  const head = await retryRead(() => bucket.head("station.json"));
  assert.equal(head.ok, true);
  assert.equal(head.value?.size, 7);

  const got = await retryRead(() => bucket.get("station.json"));
  assert.equal(got.ok, true);
  assert.equal(await new Response(got.value!.body).text(), '{"v":1}');

  const listed = await retryRead(() => bucket.list({ prefix: "icons/" }));
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.objects, [{ key: "icons/a.png" }]);
});

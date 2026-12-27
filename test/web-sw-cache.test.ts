// Service Worker immutable asset caching (`web/public/sw.js`):
// caches versioned `/mbui/*?b=...` and hashed `/assets/*`, bypasses cache on `&r=` retry and repairs canonical key,
// enforces strict persistence gates (status/type/redirect/no-store/MIME/ETag skew), evicts older `?b=` on
// `{ stillfailBuild }` message, retains 2 newest Vite asset hashes, and fails open on Cache Storage errors.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { appPackage, buildJson } from "../web/build-assets.ts";
import { loadCoreWords } from "../web/src/core/pion-words.ts";

const SW = readFileSync(new URL("../web/public/sw.js", import.meta.url), "utf8");

function makeBasicResponse(body: string, init: ResponseInit & { redirected?: boolean } = {}): Response {
  const { redirected = false, ...respInit } = init;
  const res = new Response(body, respInit);
  Object.defineProperty(res, "type", { value: "basic" });
  Object.defineProperty(res, "redirected", { value: redirected });
  const origClone = res.clone.bind(res);
  res.clone = () => {
    const cloned = origClone();
    Object.defineProperty(cloned, "type", { value: "basic" });
    Object.defineProperty(cloned, "redirected", { value: redirected });
    return cloned;
  };
  return res;
}

interface FakeWindowClient {
  id: string;
  postMessage: (msg: unknown, transfer?: unknown[]) => void;
}

function makeSwEnv(opts: {
  fetchImpl?: (req: Request) => Promise<Response>;
  throwCache?: boolean;
  initialCaches?: Record<string, Map<string, Response>>;
  clients?: FakeWindowClient[];
} = {}) {
  const handlers = new Map<string, (e: unknown) => void>();
  const store = new Map<string, Map<string, Response>>(
    Object.entries(opts.initialCaches ?? {}),
  );
  const clientList = opts.clients ?? [];
  let nextTimerId = 1;
  const activeTimers = new Map<number, () => void>();
  const fakeSetTimeout = (fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
    const id = nextTimerId++;
    activeTimers.set(id, () => fn(...args));
    return id;
  };
  const fakeClearTimeout = (id: number | undefined) => {
    if (id !== undefined) activeTimers.delete(id);
  };
  const cacheApi = {
    open: async (name: string) => {
      if (opts.throwCache) throw new Error("QuotaExceededError");
      let bucket = store.get(name);
      if (!bucket) {
        bucket = new Map();
        store.set(name, bucket);
      }
      return {
        match: async (key: string | Request) => {
          const url = typeof key === "string" ? key : key.url;
          const hit = bucket!.get(url);
          return hit ? hit.clone() : undefined;
        },
        put: async (key: string | Request, response: Response) => {
          const url = typeof key === "string" ? key : key.url;
          bucket!.set(url, response);
        },
        keys: async () => Array.from(bucket!.keys(), (url) => ({ url })),
        delete: async (key: string | { url: string }) => {
          const url = typeof key === "string" ? key : key.url;
          return bucket!.delete(url);
        },
      };
    },
    keys: async () => {
      if (opts.throwCache) throw new Error("CacheStorage disabled");
      return Array.from(store.keys());
    },
    delete: async (name: string) => {
      if (opts.throwCache) throw new Error("CacheStorage disabled");
      return store.delete(name);
    },
  };

  const self = {
    addEventListener: (name: string, fn: (e: unknown) => void) => handlers.set(name, fn),
    clients: {
      claim: async () => undefined,
      matchAll: async () => clientList.map((c) => ({ id: c.id, postMessage: c.postMessage })),
      get: async (id: string) => {
        const hit = clientList.find((c) => c.id === id);
        return hit ? { id: hit.id, postMessage: hit.postMessage } : undefined;
      },
    },
    skipWaiting: () => undefined,
    location: { origin: "https://app.example" },
  };

  vm.runInNewContext(SW, {
    self,
    caches: cacheApi,
    fetch: opts.fetchImpl ?? (async () => makeBasicResponse("ok")),
    URL,
    Response,
    ReadableStream,
    TextDecoder,
    MessageChannel,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });

  return {
    store,
    activeTimers,
    async activate() {
      let pending: Promise<unknown> = Promise.resolve();
      handlers.get("activate")!({ waitUntil: (p: Promise<unknown>) => { pending = p; } });
      await pending;
    },
    async dispatchMessage(data: unknown) {
      const waited: Promise<unknown>[] = [];
      handlers.get("message")!({
        data,
        ports: [],
        waitUntil: (p: Promise<unknown>) => { waited.push(p); },
      });
      await Promise.all(waited);
    },
    async dispatchFetch(
      request: Request,
      meta: { clientId?: string; resultingClientId?: string } = {},
    ): Promise<{ intercepted: boolean; response?: Response }> {
      let responded: Promise<Response> | null = null;
      const waited: Promise<unknown>[] = [];
      handlers.get("fetch")!({
        request,
        clientId: meta.clientId,
        resultingClientId: meta.resultingClientId,
        respondWith: (p: Promise<Response>) => { responded = p; },
        waitUntil: (p: Promise<unknown>) => { waited.push(p); },
      });
      if (!responded) return { intercepted: false };
      const response = await responded;
      await Promise.all(waited);
      return { intercepted: true, response };
    },
  };
}

test("each Wasm file keeps two builds, including a late cold write after the page has booted", async () => {
  const names = ["core", "core.hot", "core.cold", "stillfail_web", "stillfail_web.hot", "stillfail_web.cold"];
  const urls = names.map(name => `https://app.example/mbui/${name}.wasm?b=`);
  const bucket = new Map<string, Response>();
  for (const url of urls) {
    for (const version of ["v1", "v2", "v2&h=old", "v3", "v4"]) bucket.set(url + version, makeBasicResponse(version));
  }
  const other = "https://other.example/mbui/core.cold.wasm?b=v1";
  bucket.set(other, makeBasicResponse("other"));
  const sw = makeSwEnv({
    initialCaches: { "stillfail-assets-v1": bucket },
    fetchImpl: async () => makeBasicResponse("v5", { headers: { "content-type": "application/wasm" } }),
  });
  const versions = (url: string) => [...bucket.keys()].filter(k => k.startsWith(url)).map(k => k.slice(url.length));
  await sw.dispatchMessage({ stillfailBuild: "v2" });
  for (const url of urls) {
    assert.deepEqual(versions(url), ["v2&h=old", "v4"]);
    await sw.dispatchFetch(new Request(url + "v5"));
    assert.deepEqual(versions(url), ["v4", "v5"]);
  }
  await sw.dispatchMessage({ stillfailBuild: "v6" });
  for (const url of urls) assert.deepEqual(versions(url), ["v4", "v5"]);
  assert.ok(bucket.has(other));
});

test("the core caches one verified catalog per language and rejects new words under an old version", async (t) => {
  // The cloud module uses Cloudflare's Request and Response types. Run it in Node with a static asset binding.
  const { serveWeb } = await import(new URL("../cloud/src/web.ts", import.meta.url).href);
  const origin = "https://app.example";
  const dir = mkdtempSync(join(tmpdir(), "core-words-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = "core-words-en.txt";
  const rows = "\x1ekey\x1fcurrent\x1f";
  const body = "en 1\n" + rows;
  writeFileSync(join(dir, "core.wasm"), "core");
  writeFileSync(join(dir, name), body.replace("current", "old"));
  const old = appPackage(dir)!;
  writeFileSync(join(dir, name), body);
  const app = appPackage(dir)!;
  const build = buildJson("0.1.42", null, app);
  const assets = (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === "/build.json") return new Response(build);
    assert.equal(path, "/mbui/" + name + ".br");
    return new Response(brotliCompressSync(body));
  };
  const network: string[] = [];
  const sw = makeSwEnv({
    fetchImpl: async (req) => {
      network.push(req.url);
      const res: Response = await serveWeb(req, { PUBLIC_ORIGIN: origin }, assets);
      assert.equal(res.headers.get("content-encoding"), "br");
      const current = new URL(req.url).searchParams.get("b") === app.version;
      assert.match(res.headers.get("cache-control")!, current ? /immutable/ : /no-store/);
      // A browser decodes the response before the service worker reads it.
      const text = brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString();
      return makeBasicResponse(text, { status: res.status, headers: res.headers });
    },
  });
  const fetch: typeof globalThis.fetch = async (url) => {
    const result = await sw.dispatchFetch(new Request(url, { headers: { "accept-encoding": "br" } }));
    assert.ok(result.intercepted && result.response);
    return result.response;
  };
  const read = (pkg: typeof app) => loadCoreWords(
    `${origin}/mbui/core.wasm?b=${pkg.version}&h=${pkg.wasmHashes["core.wasm"]}`, "en",
    { hashes: pkg.coreWordHashes, fetch, retry: { delays: [0, 0] } },
  );
  const key = (pkg: typeof app) => `${origin}/mbui/${name}?b=${pkg.version}&h=${pkg.coreWordHashes[name]}`;
  assert.equal(new TextDecoder().decode(await read(app)), rows);
  await sw.dispatchMessage({ stillfailBuild: app.version });
  assert.equal(new TextDecoder().decode(await read(app)), rows);
  assert.deepEqual(network, [key(app)]);
  const bucket = sw.store.get("stillfail-assets-v1")!;
  assert.deepEqual([...bucket.keys()], [key(app)]);

  await assert.rejects(read(old), /Wrong hash for core-words-en.txt/);
  assert.deepEqual(network, [key(app), key(old), key(old) + "&r=1"]);
  assert.deepEqual([...bucket.keys()], [key(app)]);
  assert.equal(new TextDecoder().decode(await read(app)), rows);
  assert.equal(network.length, 3);
});

test("sw.js caches immutable assets cache-first, evicts old ?b= on stillfailBuild, and retains 2 newest Vite hashes", async () => {
  let networkCalls = 0;
  const sw = makeSwEnv({
    fetchImpl: async (req) => {
      networkCalls++;
      const url = new URL(req.url);
      if (url.pathname.endsWith(".wasm")) {
        const b = url.searchParams.get("b");
        return makeBasicResponse(`wasm:${b}`, { headers: { "content-type": "application/wasm", etag: `"etag-${b}"` } });
      }
      if (url.pathname.endsWith(".css")) {
        return makeBasicResponse(`css:${url.pathname}`, { headers: { "content-type": "text/css" } });
      }
      return makeBasicResponse(`js:${url.pathname}`, { headers: { "content-type": "text/javascript" } });
    },
  });

  // Seed v1
  const v1 = await sw.dispatchFetch(new Request("https://app.example/mbui/stillfail_web.wasm?b=v1"));
  assert.equal(v1.intercepted, true);
  assert.equal(await v1.response!.text(), "wasm:v1");
  assert.equal(networkCalls, 1);

  // Second request for v1 hits cache (no network call)
  const v1Hit = await sw.dispatchFetch(new Request("https://app.example/mbui/stillfail_web.wasm?b=v1"));
  assert.equal(await v1Hit.response!.text(), "wasm:v1");
  assert.equal(networkCalls, 1);

  // Fetching v2 does NOT immediately evict v1 (avoids concurrent tab races)
  const v2 = await sw.dispatchFetch(new Request("https://app.example/mbui/stillfail_web.wasm?b=v2"));
  assert.equal(await v2.response!.text(), "wasm:v2");
  assert.equal(networkCalls, 2);
  const bucket = sw.store.get("stillfail-assets-v1")!;
  assert.equal(bucket.has("https://app.example/mbui/stillfail_web.wasm?b=v1"), true);
  assert.equal(bucket.has("https://app.example/mbui/stillfail_web.wasm?b=v2"), true);

  // After v2 boots cleanly and posts `{ stillfailBuild: "v2" }`, WASM retains 2 newest versions (v1 + v2);
  // a 3rd version (v3) then evicts v1 while keeping v2 + v3. Non-WASM /mbui/ assets still keep only activeBuild.
  await sw.dispatchMessage({ stillfailBuild: "v2" });
  assert.equal(bucket.has("https://app.example/mbui/stillfail_web.wasm?b=v1"), true, "prior WASM retained as delta baseline");
  assert.equal(bucket.has("https://app.example/mbui/stillfail_web.wasm?b=v2"), true);
  await sw.dispatchFetch(new Request("https://app.example/mbui/stillfail_web.wasm?b=v3"));
  await sw.dispatchMessage({ stillfailBuild: "v3" });
  assert.equal(bucket.has("https://app.example/mbui/stillfail_web.wasm?b=v1"), false, "oldest 3rd WASM version must be evicted");
  assert.equal(bucket.has("https://app.example/mbui/stillfail_web.wasm?b=v2"), true);
  assert.equal(bucket.has("https://app.example/mbui/stillfail_web.wasm?b=v3"), true);

  // Hashed Vite asset is cached, served cache-first, and retains 2 newest hashes per (prefix, ext)
  const worker1 = await sw.dispatchFetch(new Request("https://app.example/assets/worker-abcd1234.js"));
  assert.equal(await worker1.response!.text(), "js:/assets/worker-abcd1234.js");
  assert.equal(networkCalls, 4);
  const worker1Hit = await sw.dispatchFetch(new Request("https://app.example/assets/worker-abcd1234.js"));
  assert.equal(await worker1Hit.response!.text(), "js:/assets/worker-abcd1234.js");
  assert.equal(networkCalls, 4);

  await sw.dispatchFetch(new Request("https://app.example/assets/worker-11111111.js"));
  await sw.dispatchFetch(new Request("https://app.example/assets/index-11111111.js"));
  await sw.dispatchFetch(new Request("https://app.example/assets/worker-11111111.css"));
  // With 2 hashes (abcd1234, 11111111), both are retained
  assert.equal(bucket.has("https://app.example/assets/worker-abcd1234.js"), true);
  assert.equal(bucket.has("https://app.example/assets/worker-11111111.js"), true);

  // Adding a 3rd hash (22222222) evicts the oldest (abcd1234) and keeps the 2 newest (11111111, 22222222)
  await sw.dispatchFetch(new Request("https://app.example/assets/worker-22222222.js"));
  assert.equal(bucket.has("https://app.example/assets/worker-abcd1234.js"), false, "oldest 3rd worker hash must be evicted");
  assert.equal(bucket.has("https://app.example/assets/worker-11111111.js"), true, "prior hash retained for concurrent tabs");
  assert.equal(bucket.has("https://app.example/assets/worker-22222222.js"), true);
  assert.equal(bucket.has("https://app.example/assets/index-11111111.js"), true, "different prefix must stay cached");
  assert.equal(bucket.has("https://app.example/assets/worker-11111111.css"), true, "different extension must stay cached");
});

test("sw.js &r= retry bypasses bad cache, repairs canonical key, and enforces strict persistence gates", async () => {
  const poisoned = new Map<string, Response>([
    ["https://app.example/mbui/core.wasm?b=v1", makeBasicResponse("corrupt-bytes", { headers: { "content-type": "application/wasm", etag: '"bad"' } })],
  ]);
  let fetches = 0;
  const sw = makeSwEnv({
    initialCaches: { "stillfail-assets-v1": poisoned },
    fetchImpl: async (req) => {
      fetches++;
      const url = new URL(req.url);
      if (url.pathname === "/mbui/core.wasm" && url.searchParams.get("b") === "v1") {
        return makeBasicResponse("good-wasm-bytes", { headers: { "content-type": "application/wasm", etag: '"good-v1"' } });
      }
      if (url.pathname === "/mbui/core.wasm" && url.searchParams.get("b") === "v2") {
        // Unchanged core.wasm across deploy has the same ETag as v1 and must still be cached under ?b=v2
        return makeBasicResponse("good-wasm-bytes", { headers: { "content-type": "application/wasm", etag: '"good-v1"' } });
      }
      if (url.pathname === "/mbui/redir.js") {
        return makeBasicResponse("js", { redirected: true, headers: { "content-type": "text/javascript" } });
      }
      if (url.pathname === "/mbui/nostore.js") {
        return makeBasicResponse("js", { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
      }
      if (url.pathname === "/mbui/wrongmime.wasm") {
        return makeBasicResponse("oops", { headers: { "content-type": "text/plain" } });
      }
      if (url.pathname === "/mbui/words-ja.txt") {
        return makeBasicResponse("words", { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      if (url.pathname === "/mbui/words-ko.txt") {
        return makeBasicResponse("<!doctype html>", { headers: { "content-type": "text/html" } });
      }
      if (url.pathname === "/mbui/wrongmime.mjs") {
        return makeBasicResponse("oops", { headers: { "content-type": "text/plain" } });
      }
      return makeBasicResponse("ok", { headers: { "content-type": "text/javascript" } });
    },
  });

  // Explicit retry (&r=1) skips poisoned cache, hits network, and overwrites canonical key
  const retried = await sw.dispatchFetch(new Request("https://app.example/mbui/core.wasm?b=v1&r=1"));
  assert.equal(await retried.response!.text(), "good-wasm-bytes");
  assert.equal(fetches, 1);

  // Subsequent ordinary request hits the repaired canonical cache entry (no network fetch)
  const repaired = await sw.dispatchFetch(new Request("https://app.example/mbui/core.wasm?b=v1"));
  assert.equal(await repaired.response!.text(), "good-wasm-bytes");
  assert.equal(fetches, 1);

  // Follower tab reporting stillfailBuild: "v2" before core.wasm?b=v2 is fetched must keep single v1 entry
  const bucket = sw.store.get("stillfail-assets-v1")!;
  await sw.dispatchMessage({ stillfailBuild: "v2" });
  assert.equal(bucket.has("https://app.example/mbui/core.wasm?b=v1"), true, "keep v1 when v2 is not yet cached");

  // Unchanged core.wasm?b=v2 with same ETag IS cached; WASM retains 2 versions (v1 + v2), non-WASM evicts older build
  await sw.dispatchFetch(new Request("https://app.example/mbui/core.wasm?b=v2"));
  assert.equal(bucket.has("https://app.example/mbui/core.wasm?b=v2"), true);
  await sw.dispatchMessage({ stillfailBuild: "v2" });
  assert.equal(bucket.has("https://app.example/mbui/core.wasm?b=v1"), true);
  assert.equal(bucket.has("https://app.example/mbui/core.wasm?b=v2"), true);

  // A language's words are kept, so it opens offline
  await sw.dispatchFetch(new Request("https://app.example/mbui/words-ja.txt?b=v1"));
  assert.equal(bucket.has("https://app.example/mbui/words-ja.txt?b=v1"), true);

  // Strict persistence gates: redirected, no-store, and wrong MIME must NOT be cached
  for (const badUrl of [
    "https://app.example/mbui/redir.js?b=v1",
    "https://app.example/mbui/nostore.js?b=v1",
    "https://app.example/mbui/wrongmime.wasm?b=v1",
    "https://app.example/mbui/wrongmime.mjs?b=v1",
    "https://app.example/mbui/words-ko.txt?b=v1",
  ]) {
    await sw.dispatchFetch(new Request(badUrl));
    assert.equal(bucket.has(badUrl), false, `must refuse to cache ${badUrl}`);
  }
});

test("sw.js never intercepts or caches HTML navigation, API, /__drive, Range, unversioned, 404, or HTML error responses", async () => {
  const sw = makeSwEnv({
    fetchImpl: async (req) => {
      const url = new URL(req.url);
      if (url.pathname.includes("missing")) return makeBasicResponse("Not found", { status: 404 });
      if (url.pathname.includes("html-fallback")) {
        return makeBasicResponse("<!doctype html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return makeBasicResponse("ok", { status: 200, headers: { "content-type": "text/javascript" } });
    },
  });

  const navReq = new Request("https://app.example/w/1/chats");
  Object.defineProperty(navReq, "mode", { value: "navigate" });
  const nonIntercepted = [
    navReq,
    new Request("https://app.example/"),
    new Request("https://app.example/v1/me"),
    new Request("https://app.example/admin/users"),
    new Request("https://app.example/sw.js"),
    new Request("https://app.example/mbui/app.js"),
    new Request("https://app.example/mbui/app.js?b="),
    new Request("https://app.example/mbui/core.wasm.br?b=v1"),
    new Request("https://app.example/assets/main.js"),
    new Request("https://app.example/mbui/core.wasm?b=v1", { headers: { range: "bytes=0-100" } }),
    new Request("https://app.example/mbui/core.wasm?b=v1", { method: "POST" }),
  ];
  for (const req of nonIntercepted) {
    const res = await sw.dispatchFetch(req);
    assert.equal(res.intercepted, false, `must not intercept ${req.method} ${req.url}`);
  }

  const drive = await sw.dispatchFetch(new Request("https://app.example/__drive/tok?n=0"));
  assert.equal(drive.intercepted, true);
  assert.equal(sw.store.size, 0);

  const r404 = await sw.dispatchFetch(new Request("https://app.example/mbui/missing.js?b=v1"));
  assert.equal(r404.response!.status, 404);
  const rHtml = await sw.dispatchFetch(new Request("https://app.example/mbui/html-fallback.js?b=v1"));
  assert.equal(rHtml.response!.status, 200);
  const bucket = sw.store.get("stillfail-assets-v1");
  assert.equal(bucket?.size ?? 0, 0, "404 and HTML responses must not be cached");
});

test("sw.js fails open to network when Cache Storage throws and cleans old cache versions on activate", async () => {
  const swFailOpen = makeSwEnv({
    throwCache: true,
    fetchImpl: async () => makeBasicResponse("network-body", { headers: { "content-type": "application/wasm" } }),
  });
  const res = await swFailOpen.dispatchFetch(new Request("https://app.example/mbui/core.wasm?b=v1"));
  assert.equal(res.intercepted, true);
  assert.equal(await res.response!.text(), "network-body");

  const swActivate = makeSwEnv({
    initialCaches: {
      "stillfail-assets-v0": new Map(),
      "stillfail-assets-v1": new Map(),
      "other-cache": new Map(),
    },
  });
  await swActivate.activate();
  assert.equal(swActivate.store.has("stillfail-assets-v0"), false);
  assert.equal(swActivate.store.has("stillfail-assets-v1"), true);
  assert.equal(swActivate.store.has("other-cache"), true);
});

function driveResponder(id: string, files: Record<string, Uint8Array>, asked: string[]): FakeWindowClient {
  return {
    id,
    postMessage(msg, transfer) {
      asked.push(id);
      const port = (transfer?.[0] as MessagePort | undefined);
      const req = msg as { token?: string; offset?: number; length?: number };
      const data = req.token ? files[req.token] : undefined;
      if (!data) {
        port?.postMessage({ unknown: true });
        return;
      }
      const start = req.offset ?? 0;
      const slice = data.slice(start, start + (req.length ?? 0));
      port?.postMessage({ bytes: slice.buffer }, [slice.buffer]);
    },
  };
}

test("sw.js /__drive rejects missing or malformed ?n= and ignores invalid Range: bytes=-", async () => {
  const payload = new TextEncoder().encode("0123456789");
  const asked: string[] = [];
  const sw = makeSwEnv({
    clients: [driveResponder("tab-1", { tok: payload }, asked)],
  });

  for (const badUrl of [
    "https://app.example/__drive/tok",
    "https://app.example/__drive/tok?n=",
    "https://app.example/__drive/tok?n=%20",
    "https://app.example/__drive/tok?n=-1",
    "https://app.example/__drive/tok?n=1.5",
    "https://app.example/__drive/tok?n=1e2",
  ]) {
    const res = await sw.dispatchFetch(new Request(badUrl));
    assert.equal(res.intercepted, true);
    assert.equal(res.response!.status, 400, `expected 400 for ${badUrl}`);
  }

  // RFC 9110 §14.1.2: "bytes=-" has neither start nor suffix length; ignore the invalid Range and stream full 200.
  const invalidRange = await sw.dispatchFetch(
    new Request("https://app.example/__drive/tok?n=10", { headers: { range: "bytes=-" } }),
    { clientId: "tab-1" },
  );
  assert.equal(invalidRange.intercepted, true);
  assert.equal(invalidRange.response!.status, 200);
  assert.equal(invalidRange.response!.headers.get("content-range"), null);
  assert.equal(invalidRange.response!.headers.get("content-length"), "10");
  assert.equal(await invalidRange.response!.text(), "0123456789");

  // Valid ranges still return 206 Partial Content (explicit start-end, open-ended start-, and suffix -N).
  const sliceRange = await sw.dispatchFetch(
    new Request("https://app.example/__drive/tok?n=10", { headers: { range: "bytes=2-5" } }),
    { clientId: "tab-1" },
  );
  assert.equal(sliceRange.response!.status, 206);
  assert.equal(sliceRange.response!.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(await sliceRange.response!.text(), "2345");

  const openRange = await sw.dispatchFetch(
    new Request("https://app.example/__drive/tok?n=10", { headers: { range: "bytes=6-" } }),
    { clientId: "tab-1" },
  );
  assert.equal(openRange.response!.status, 206);
  assert.equal(openRange.response!.headers.get("content-range"), "bytes 6-9/10");
  assert.equal(await openRange.response!.text(), "6789");

  const suffixRange = await sw.dispatchFetch(
    new Request("https://app.example/__drive/tok?n=10", { headers: { range: "bytes=-3" } }),
    { clientId: "tab-1" },
  );
  assert.equal(suffixRange.response!.status, 206);
  assert.equal(suffixRange.response!.headers.get("content-range"), "bytes 7-9/10");
  assert.equal(await suffixRange.response!.text(), "789");

  const zeroSuffix = await sw.dispatchFetch(
    new Request("https://app.example/__drive/tok?n=10", { headers: { range: "bytes=-0" } }),
    { clientId: "tab-1" },
  );
  assert.equal(zeroSuffix.response!.status, 416);
  assert.equal(zeroSuffix.response!.headers.get("content-range"), "bytes */10");
  assert.equal(sw.activeTimers.size, 0);
});

test("sw.js /__drive falls back to other windows when requesting client answers unknown or throws on postMessage", async () => {
  const payload = new TextEncoder().encode("hello!");
  const askedUnknown: string[] = [];
  const swUnknown = makeSwEnv({
    clients: [
      driveResponder("tab-2", {}, askedUnknown),
      driveResponder("tab-1", { tok: payload }, askedUnknown),
    ],
  });
  const resUnknown = await swUnknown.dispatchFetch(
    new Request("https://app.example/__drive/tok?n=6"),
    { clientId: "tab-2" },
  );
  assert.equal(resUnknown.response!.status, 200);
  assert.equal(await resUnknown.response!.text(), "hello!");
  // tab-2 was tried first and skipped on fallback (not asked twice).
  assert.deepEqual(askedUnknown, ["tab-2", "tab-1"]);
  assert.equal(swUnknown.activeTimers.size, 0);

  const askedThrow: string[] = [];
  const throwingTab: FakeWindowClient = {
    id: "tab-dead",
    postMessage() {
      askedThrow.push("tab-dead");
      throw new Error("Client is closed");
    },
  };
  const swThrow = makeSwEnv({
    clients: [
      throwingTab,
      driveResponder("tab-1", { tok: payload }, askedThrow),
    ],
  });
  const resThrow = await swThrow.dispatchFetch(
    new Request("https://app.example/__drive/tok?n=6"),
    { clientId: "tab-dead" },
  );
  assert.equal(resThrow.response!.status, 200);
  assert.equal(await resThrow.response!.text(), "hello!");
  assert.deepEqual(askedThrow, ["tab-dead", "tab-1"]);
  assert.equal(swThrow.activeTimers.size, 0, "throwing postMessage must clear its 60s timeout");
});

// Service Worker SFDELTA1 binary delta reconstruction (`web/public/sw.js`):
// verifies real `scripts/delta.ts` (`makeTreeFromBuffer`) patches are applied via native `DecompressionStream`,
// unchanged hashes reuse cached bytes with zero network transfer, every failure mode (404, corrupt patch, SHA-256
// mismatch, `&r=` retry) fails open to full fetch, and `warmUrls` seeds Cache Storage with `only-if-cached` only.
// The decoder is invar's (web/vendor/invar-wasm-delta.mjs, inlined by scripts/build-sw.mjs): web/public/sw.js is held
// to what its sources make, and the decoder's refusals (inflation budget, path table) fail open here too.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { deflateRawSync } from "node:zlib";
import { makeTreeFromBuffer } from "../scripts/delta.ts";
import { applyWasmDelta } from "../web/vendor/invar-wasm-delta.mjs";

const SW = readFileSync(new URL("../web/public/sw.js", import.meta.url), "utf8");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function makeBasicResponse(body: Uint8Array | string, init: ResponseInit & { redirected?: boolean } = {}): Response {
  const { redirected = false, ...respInit } = init;
  const payload = typeof body === "string" ? body : new Uint8Array(body);
  const res = new Response(payload, respInit);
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

/** Deterministic pseudo-WASM bytes: shared structured blocks + version-specific mutations. */
function makePseudoWasm(seed: number, size = 128 * 1024): Uint8Array {
  const buf = new Uint8Array(size);
  let state = 0x12345678;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  // Mutate a few slices per version so bsdiff produces a compact real patch.
  for (let off = 1024; off < size - 64; off += 16384) {
    for (let j = 0; j < 32; j++) {
      buf[off + j] = (buf[off + j]! ^ ((seed * 37 + j * 13) & 0xff)) & 0xff;
    }
  }
  return buf;
}

function makeDeltaBytes(fileName: string, oldBytes: Uint8Array, newBytes: Uint8Array): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "sf-sw-delta-"));
  try {
    const newPath = join(dir, fileName);
    const outPath = join(dir, "patch.delta");
    writeFileSync(newPath, newBytes);
    makeTreeFromBuffer([fileName], [{ at: 0, len: oldBytes.length }], Buffer.from(oldBytes), newPath, outPath);
    return new Uint8Array(readFileSync(outPath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeSwEnv(opts: {
  fetchImpl: (input: Request | string, init?: RequestInit) => Promise<Response>;
  initialCache?: Map<string, Response>;
  broadcasts?: unknown[];
  cold?: unknown[];
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
}) {
  const handlers = new Map<string, (e: unknown) => void>();
  const store = new Map<string, Map<string, Response>>();
  if (opts.initialCache) store.set("stillfail-assets-v1", opts.initialCache);
  const cacheApi = {
    open: async (name: string) => {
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
    keys: async () => Array.from(store.keys()),
    delete: async (name: string) => store.delete(name),
  };

  const self = {
    addEventListener: (name: string, fn: (e: unknown) => void) => handlers.set(name, fn),
    clients: { claim: async () => undefined, matchAll: async () => [], get: async () => undefined },
    skipWaiting: () => undefined,
    location: { origin: "https://app.example" },
  };

  const FakeBroadcastChannel = opts.broadcasts
    ? class {
        name: string;
        constructor(name: string) { this.name = name; }
        postMessage(msg: unknown) {
          if (this.name === "stillfail-boot-progress") opts.broadcasts!.push(msg);
          if (this.name === "stillfail-cold-progress") opts.cold?.push(msg);
        }
        close() {}
      }
    : undefined;

  vm.runInNewContext(SW, {
    self,
    caches: cacheApi,
    fetch: opts.fetchImpl,
    URL,
    Request,
    Response,
    ReadableStream,
    DecompressionStream,
    TextDecoder,
    AbortController,
    MessageChannel,
    ...(FakeBroadcastChannel ? { BroadcastChannel: FakeBroadcastChannel } : {}),
    crypto: globalThis.crypto,
    setTimeout: opts.timers?.setTimeout ?? setTimeout,
    clearTimeout: opts.timers?.clearTimeout ?? clearTimeout,
  });

  return {
    store,
    async dispatchMessage(data: unknown) {
      const waited: Promise<unknown>[] = [];
      handlers.get("message")!({
        data,
        ports: [],
        waitUntil: (p: Promise<unknown>) => { waited.push(p); },
      });
      await Promise.all(waited);
    },
    async dispatchFetch(request: Request): Promise<{ intercepted: boolean; response?: Response }> {
      let responded: Promise<Response> | null = null;
      const waited: Promise<unknown>[] = [];
      handlers.get("fetch")!({
        request,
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

test("sw.js reconstructs stillfail_web.wasm and core.wasm from real SFDELTA1 patches and caches canonical key", async () => {
  const oldApp = makePseudoWasm(1);
  const newApp = makePseudoWasm(2);
  const oldAppSha = sha256(oldApp);
  const newAppSha = sha256(newApp);
  const appDelta = makeDeltaBytes("stillfail_web.wasm", oldApp, newApp);

  const oldCore = makePseudoWasm(10);
  const newCore = makePseudoWasm(11);
  const oldCoreSha = sha256(oldCore);
  const newCoreSha = sha256(newCore);
  const coreDelta = makeDeltaBytes("core.wasm", oldCore, newCore);

  const expectedAppDeltaPath = `/releases/web-deltas/stillfail_web-${oldAppSha.slice(0, 16)}-to-${newAppSha.slice(0, 16)}.delta`;
  const expectedCoreDeltaPath = `/releases/web-deltas/core-${oldCoreSha.slice(0, 16)}-to-${newCoreSha.slice(0, 16)}.delta`;

  const initialCache = new Map<string, Response>([
    [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${oldAppSha}`, makeBasicResponse(oldApp, { headers: { "content-type": "application/wasm" } })],
    // Seed core.wasm without `&h=` to verify SW hashes old cached bytes as fallback base.
    ["https://app.example/mbui/core.wasm?b=v1", makeBasicResponse(oldCore, { headers: { "content-type": "application/wasm" } })],
  ]);

  const fetched: string[] = [];
  const sw = makeSwEnv({
    initialCache,
    fetchImpl: async (input) => {
      const url = typeof input === "string" ? input : input.url;
      fetched.push(new URL(url).pathname);
      if (new URL(url).pathname === expectedAppDeltaPath) {
        return makeBasicResponse(appDelta, { headers: { "content-type": "application/octet-stream" } });
      }
      if (new URL(url).pathname === expectedCoreDeltaPath) {
        return makeBasicResponse(coreDelta, { headers: { "content-type": "application/octet-stream" } });
      }
      throw new Error(`unexpected full fetch: ${url}`);
    },
  });

  // Patch hit for stillfail_web.wasm
  const appUrl = `https://app.example/mbui/stillfail_web.wasm?b=v2&h=${newAppSha}`;
  const res1 = await sw.dispatchFetch(new Request(appUrl));
  assert.equal(res1.intercepted, true);
  assert.equal(res1.response!.headers.get("content-type"), "application/wasm");
  assert.deepEqual(new Uint8Array(await res1.response!.arrayBuffer()), newApp);
  assert.deepEqual(fetched, [expectedAppDeltaPath]);

  // Subsequent request hits Cache Storage directly (zero network calls)
  const res1Cached = await sw.dispatchFetch(new Request(appUrl));
  assert.deepEqual(new Uint8Array(await res1Cached.response!.arrayBuffer()), newApp);
  assert.deepEqual(fetched, [expectedAppDeltaPath]);

  // Patch hit for core.wasm when prior cache entry had no `&h=` param
  const coreUrl = `https://app.example/mbui/core.wasm?b=v2&h=${newCoreSha}`;
  const res2 = await sw.dispatchFetch(new Request(coreUrl));
  assert.equal(res2.intercepted, true);
  assert.deepEqual(new Uint8Array(await res2.response!.arrayBuffer()), newCore);
  assert.deepEqual(fetched, [expectedAppDeltaPath, expectedCoreDeltaPath]);
});

test("sw.js reuses unchanged WASM across deploys with zero network transfer when SHA-256 matches", async () => {
  const bytes = makePseudoWasm(5, 32 * 1024);
  const hash = sha256(bytes);
  const initialCache = new Map<string, Response>([
    [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${hash}`, makeBasicResponse(bytes, { headers: { "content-type": "application/wasm" } })],
  ]);
  let networkCalls = 0;
  const sw = makeSwEnv({
    initialCache,
    fetchImpl: async () => {
      networkCalls++;
      throw new Error("must not hit network when hash is unchanged");
    },
  });

  const targetUrl = `https://app.example/mbui/stillfail_web.wasm?b=v2&h=${hash}`;
  const res = await sw.dispatchFetch(new Request(targetUrl));
  assert.equal(res.intercepted, true);
  assert.equal(networkCalls, 0);
  assert.deepEqual(new Uint8Array(await res.response!.arrayBuffer()), bytes);
  assert.equal(sw.store.get("stillfail-assets-v1")!.has(targetUrl), true);
});

test("sw.js fails open to full fetch on delta 404, corrupt delta, SHA-256 mismatch, and explicit &r= retry", async () => {
  const oldBytes = makePseudoWasm(20, 32 * 1024);
  const newBytes = makePseudoWasm(21, 32 * 1024);
  const wrongBytes = makePseudoWasm(22, 32 * 1024);
  const oldSha = sha256(oldBytes);
  const newSha = sha256(newBytes);
  const wrongDelta = makeDeltaBytes("stillfail_web.wasm", oldBytes, wrongBytes);

  for (const mode of ["404", "corrupt", "sha-mismatch", "retry"] as const) {
    const initialCache = new Map<string, Response>([
      [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${oldSha}`, makeBasicResponse(oldBytes, { headers: { "content-type": "application/wasm" } })],
    ]);
    const fetched: string[] = [];
    const broadcasts: { delta?: boolean; deltaReady?: boolean }[] = [];
    const sw = makeSwEnv({
      initialCache,
      broadcasts,
      fetchImpl: async (input) => {
        const url = new URL(typeof input === "string" ? input : input.url);
        fetched.push(url.pathname + url.search);
        if (url.pathname.startsWith("/releases/web-deltas/")) {
          if (mode === "404") return makeBasicResponse("missing", { status: 404 });
          if (mode === "corrupt") return makeBasicResponse(Uint8Array.of(0x53, 0x46, 0x44, 0x45, 0xff, 0xff, 0xff, 0xff), { status: 200 });
          if (mode === "sha-mismatch") return makeBasicResponse(wrongDelta, { status: 200 });
          throw new Error("retry must never request delta");
        }
        return makeBasicResponse(newBytes, { status: 200, headers: { "content-type": "application/wasm" } });
      },
    });

    const reqUrl = mode === "retry"
      ? `https://app.example/mbui/stillfail_web.wasm?b=v2&h=${newSha}&r=1`
      : `https://app.example/mbui/stillfail_web.wasm?b=v2&h=${newSha}`;
    const res = await sw.dispatchFetch(new Request(reqUrl));
    assert.equal(res.intercepted, true, mode);
    assert.deepEqual(new Uint8Array(await res.response!.arrayBuffer()), newBytes, mode);
    assert.ok(broadcasts.every((message) => message.delta === true && message.deltaReady === undefined), mode);
    assert.equal(broadcasts.length > 0, mode === "corrupt" || mode === "sha-mismatch", mode);
    if (mode === "retry") {
      assert.equal(fetched.length, 1, "retry bypasses delta completely");
      assert.ok(fetched[0]!.startsWith("/mbui/stillfail_web.wasm"), mode);
    } else {
      assert.equal(fetched.length, 2, mode);
      assert.ok(fetched[0]!.startsWith("/releases/web-deltas/"), mode);
      assert.ok(fetched[1]!.startsWith("/mbui/stillfail_web.wasm"), mode);
    }
  }
});

test("sw.js warmUrls seeds Cache Storage using only-if-cached without triggering network requests", async () => {
  const appBytes = makePseudoWasm(30, 8192);
  const appSha = sha256(appBytes);
  const seenInits: { url: string; cache: RequestCache | undefined; mode: RequestMode | undefined }[] = [];

  const sw = makeSwEnv({
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      seenInits.push({ url, cache: init?.cache, mode: init?.mode });
      assert.equal(init?.cache, "only-if-cached");
      assert.equal(init?.mode, "same-origin");
      if (url.includes("stillfail_web.wasm")) {
        return makeBasicResponse(appBytes, { status: 200, headers: { "content-type": "application/wasm" } });
      }
      throw new TypeError("cache miss");
    },
  });

  const appUrl = `/mbui/stillfail_web.wasm?b=v1&h=${appSha}`;
  const coreUrl = `/mbui/core.wasm?b=v1&h=${"a".repeat(64)}`;
  await sw.dispatchMessage({
    stillfailBuild: "v1",
    warmUrls: [appUrl, coreUrl, "https://evil.example/mbui/core.wasm?b=v1"],
  });

  assert.equal(seenInits.length, 2, "cross-origin warmUrl must be ignored");
  const bucket = sw.store.get("stillfail-assets-v1")!;
  assert.equal(bucket.has(`https://app.example${appUrl}`), true, "HTTP cache hit must be seeded into Cache Storage");
  assert.equal(bucket.has(`https://app.example${coreUrl}`), false, "HTTP cache miss must be silently ignored");
});

test("sw.js broadcasts delta progress, aborts on 15s body stall to fail open, and links event.request.signal abort", async (t) => {
  const oldBytes = makePseudoWasm(40, 128 * 1024);
  const newBytes = makePseudoWasm(41, 128 * 1024);
  const oldSha = sha256(oldBytes);
  const newSha = sha256(newBytes);
  const deltaBytes = makeDeltaBytes("stillfail_web.wasm", oldBytes, newBytes);

  // 1) Streaming delta broadcasts progress on stillfail-boot-progress
  const broadcasts: unknown[] = [];
  const swProg = makeSwEnv({
    initialCache: new Map([
      [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${oldSha}`, makeBasicResponse(oldBytes, { headers: { "content-type": "application/wasm" } })],
    ]),
    broadcasts,
    fetchImpl: async () => {
      const mid = Math.floor(deltaBytes.byteLength / 2);
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(deltaBytes.subarray(0, mid));
          ctrl.enqueue(deltaBytes.subarray(mid));
          ctrl.close();
        },
      });
      const res = new Response(stream, {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": String(deltaBytes.byteLength) },
      });
      Object.defineProperty(res, "type", { value: "basic" });
      Object.defineProperty(res, "redirected", { value: false });
      return res;
    },
  });
  const reqUrl = `https://app.example/mbui/stillfail_web.wasm?b=v2&h=${newSha}`;
  const okRes = await swProg.dispatchFetch(new Request(reqUrl));
  assert.deepEqual(new Uint8Array(await okRes.response!.arrayBuffer()), newBytes);
  assert.ok(broadcasts.length >= 2, "must broadcast delta progress and verified readiness");
  assert.deepEqual(structuredClone(broadcasts.at(-2)), {
    channel: "app",
    url: reqUrl,
    build: "v2",
    delta: true,
    loaded: deltaBytes.byteLength,
    total: deltaBytes.byteLength,
  });
  assert.deepEqual(structuredClone(broadcasts.at(-1)), {
    channel: "app",
    url: reqUrl,
    build: "v2",
    delta: true,
    deltaReady: true,
    loaded: newBytes.byteLength,
    total: newBytes.byteLength,
  });

  // 2) Delta body stall triggers 15s abort and seamlessly falls back to full WASM fetch
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fetchedPaths: string[] = [];
  const swStall = makeSwEnv({
    initialCache: new Map([
      [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${oldSha}`, makeBasicResponse(oldBytes, { headers: { "content-type": "application/wasm" } })],
    ]),
    timers: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    fetchImpl: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      fetchedPaths.push(url.pathname);
      if (url.pathname.startsWith("/releases/web-deltas/")) {
        const stalled = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(deltaBytes.subarray(0, 16));
            init?.signal?.addEventListener("abort", () => ctrl.error(new Error("stalled")));
          },
        });
        const res = new Response(stalled, { status: 200, headers: { "content-type": "application/octet-stream" } });
        Object.defineProperty(res, "type", { value: "basic" });
        Object.defineProperty(res, "redirected", { value: false });
        return res;
      }
      return makeBasicResponse(newBytes, { status: 200, headers: { "content-type": "application/wasm" } });
    },
  });
  const pendingStall = swStall.dispatchFetch(new Request(`https://app.example/mbui/stillfail_web.wasm?b=v2&h=${newSha}`));
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(15_000);
  const fallbackRes = await pendingStall;
  assert.deepEqual(new Uint8Array(await fallbackRes.response!.arrayBuffer()), newBytes);
  assert.equal(fetchedPaths.length, 2);
  assert.ok(fetchedPaths[0]!.startsWith("/releases/web-deltas/"));
  assert.equal(fetchedPaths[1], "/mbui/stillfail_web.wasm");

  // 3) event.request.signal abort propagates to abort the in-flight delta fetch
  let deltaAborted = false;
  const swCancel = makeSwEnv({
    initialCache: new Map([
      [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${oldSha}`, makeBasicResponse(oldBytes, { headers: { "content-type": "application/wasm" } })],
    ]),
    fetchImpl: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname.startsWith("/releases/web-deltas/")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            deltaAborted = true;
            reject(new Error("delta cancelled"));
          });
        });
      }
      return makeBasicResponse(newBytes, { status: 200, headers: { "content-type": "application/wasm" } });
    },
  });
  const reqCtrl = new AbortController();
  const req = new Request(`https://app.example/mbui/stillfail_web.wasm?b=v2&h=${newSha}`, { signal: reqCtrl.signal });
  const pendingCancel = swCancel.dispatchFetch(req);
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  reqCtrl.abort();
  await pendingCancel;
  assert.equal(deltaAborted, true, "aborting page request must abort in-flight delta fetch");
});

for (const part of ["core.hot", "core.cold", "stillfail_web.hot", "stillfail_web.cold"]) {
  test(`sw.js reconstructs only ${part}.wasm, reuses a verified older hash and announces only hot progress`, async () => {
    const before = makePseudoWasm(1, 16384), next = makePseudoWasm(2, 16384);
    const delta = makeDeltaBytes(part + ".wasm", before, next);
    const base = `https://app.example/mbui/${part}.wasm`;
    const old = base + "?b=v1&h=" + sha256(before), key = base + "?b=v2&h=" + sha256(next);
    const cache = new Map([
      [old, makeBasicResponse(before)],
      [key.replace("app.example", "other.example"), makeBasicResponse(next)],
      [key.replace(part, "core"), makeBasicResponse(next)],
    ]);
    const requests: string[] = [];
    const broadcasts: { url: string; channel: string; deltaReady?: boolean; loaded: number }[] = [];
    const cold: unknown[] = [];
    const sw = makeSwEnv({
      initialCache: cache, broadcasts, cold,
      fetchImpl: async input => {
        requests.push(typeof input === "string" ? input : input.url);
        return makeBasicResponse(delta);
      },
    });
    const read = async (url: string) => new Uint8Array(await (await sw.dispatchFetch(new Request(url))).response!.arrayBuffer());
    assert.deepEqual(await read(key), next);
    assert.deepEqual(await read(key), next);
    assert.deepEqual(await read(old.replace("v1", "v3")), before, "also consider the older of two cached hashes");
    assert.equal(cache.has(old), false);
    assert.ok(cache.has(key));
    assert.deepEqual(requests, [`https://app.example/releases/web-deltas/${part}-${sha256(before).slice(0, 16)}-to-${sha256(next).slice(0, 16)}.delta`]);
    if (part.endsWith(".cold")) {
      assert.deepEqual(broadcasts, [], "an old page listening on the boot channel sees no cold progress or deltaReady");
      assert.deepEqual(structuredClone(cold), [{ url: key, loaded: delta.length }]);
    } else {
      assert.deepEqual(cold, []);
      assert.ok(broadcasts.every(m => m.url === key && m.channel === (part === "core.hot" ? "core" : "app")));
      assert.deepEqual(broadcasts.map(m => [m.loaded, !!m.deltaReady]), [[delta.length, false], [next.length, true]]);
    }
  });

  test(`sw.js verifies the full ${part} fallback and bypasses both hits and deltas on retry`, async () => {
    const before = Uint8Array.of(1), next = Uint8Array.of(2);
    const url = `https://app.example/mbui/${part}.wasm`;
    const key = url + "?b=v2&h=" + sha256(next);
    const patch = `https://app.example/releases/web-deltas/${part}-${sha256(before).slice(0, 16)}-to-${sha256(next).slice(0, 16)}.delta`;
    const response = (bytes: Uint8Array) => makeBasicResponse(bytes, { headers: { "content-type": "application/wasm" } });
    const requests: string[] = [];
    const cache = new Map([[url + "?b=v1&h=" + sha256(before), response(before)]]);
    const sw = makeSwEnv({
      initialCache: cache,
      fetchImpl: async input => {
        const target = typeof input === "string" ? input : input.url;
        requests.push(target);
        if (target === patch) return makeBasicResponse("invalid patch");
        return response(requests.length === 2 ? before : next);
      },
    });
    await sw.dispatchFetch(new Request(key));
    assert.equal(cache.has(key), false);
    await sw.dispatchFetch(new Request(key));
    assert.ok(cache.has(key));
    await sw.dispatchFetch(new Request(key));
    assert.deepEqual(requests, [patch, key, patch, key]);
    await sw.dispatchFetch(new Request(key, { cache: "reload" }));
    await sw.dispatchFetch(new Request(key + "&r=1"));
    assert.ok(!cache.has(key + "&r=1"));
    assert.deepEqual(requests.slice(4), [key, key + "&r=1"]);
    cache.delete(key);
    await sw.dispatchFetch(new Request(key + "&r=2"));
    cache.delete(key);
    await sw.dispatchFetch(new Request(key, { cache: "reload" }));
    assert.deepEqual(requests.slice(6), [key + "&r=2", key]);
    assert.ok(cache.has(key));
  });
}

test("sw.js refuses to cache full WASM with mismatched SHA-256 and retains 2 WASM versions across slow-tab stillfailBuild", async () => {
  const goodBytes = makePseudoWasm(50, 16 * 1024);
  const badBytes = makePseudoWasm(51, 16 * 1024);
  const goodSha = sha256(goodBytes);

  const sw = makeSwEnv({
    fetchImpl: async () => makeBasicResponse(badBytes, { status: 200, headers: { "content-type": "application/wasm" } }),
  });
  const url = `https://app.example/mbui/stillfail_web.wasm?b=v1&h=${goodSha}`;
  const res = await sw.dispatchFetch(new Request(url));
  assert.deepEqual(new Uint8Array(await res.response!.arrayBuffer()), badBytes);
  assert.equal(sw.store.get("stillfail-assets-v1")?.has(url) ?? false, false, "mismatched full WASM must not be cached");

  // Slow tab sending older stillfailBuild: "v1" must not evict newer v2 WASM
  const v1Url = `https://app.example/mbui/stillfail_web.wasm?b=v1&h=${goodSha}`;
  const v2Url = `https://app.example/mbui/stillfail_web.wasm?b=v2&h=${sha256(badBytes)}`;
  const bucket = new Map<string, Response>([
    [v1Url, makeBasicResponse(goodBytes, { headers: { "content-type": "application/wasm" } })],
    [v2Url, makeBasicResponse(badBytes, { headers: { "content-type": "application/wasm" } })],
  ]);
  const swRetain = makeSwEnv({ initialCache: bucket, fetchImpl: async () => makeBasicResponse("") });
  await swRetain.dispatchMessage({ stillfailBuild: "v1" });
  assert.equal(bucket.has(v1Url), true);
  assert.equal(bucket.has(v2Url), true, "slow old tab must not evict newer WASM version");
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** The other modules the worker inlines (scripts/build-sw.mjs INLINED): the push words' renderer and what it imports. */
const SW_MODULES = ["web/src/push-notice.ts", "shared/plain.ts", "client/i18n/brand.ts"];
const buildSw = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [join(cwd, "scripts/build-sw.mjs"), ...args], { encoding: "utf8" });

test("web/public/sw.js is what build-sw.mjs makes of web/src/sw.js and the vendored decoder, and --check catches drift", () => {
  const ok = buildSw(ROOT, "--check");
  assert.equal(ok.status, 0, ok.stderr);
  const sw = readFileSync(join(ROOT, "web/public/sw.js"), "utf8");
  assert.doesNotMatch(sw, /^\s*(?:import|export)\b/m, "a classic worker has no import or export");
  assert.doesNotMatch(sw, /applySfDelta1|inflateRawChunk|DELTA_MAGIC/, "the hand-written decoder is gone");

  const dir = mkdtempSync(join(tmpdir(), "sf-build-sw-"));
  try {
    for (const f of ["scripts/build-sw.mjs", "web/src/sw.js", "web/vendor/invar-wasm-delta.mjs", "web/public/sw.js", ...SW_MODULES]) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      copyFileSync(join(ROOT, f), join(dir, f));
    }
    writeFileSync(join(dir, "web/public/sw.js"), `${sw}// edited by hand\n`);
    const drift = buildSw(dir, "--check");
    assert.equal(drift.status, 1);
    assert.match(drift.stderr, /web\/public\/sw\.js is not what/);

    // --sync-from takes an invar checkout's decoder and makes the worker anew from it.
    const invarWeb = join(dir, "invar-web");
    mkdirSync(invarWeb);
    const vendored = readFileSync(join(ROOT, "web/vendor/invar-wasm-delta.mjs"), "utf8");
    writeFileSync(join(invarWeb, "wasm-delta.mjs"), `${vendored}// a newer invar\n`);
    const sync = buildSw(dir, "--sync-from", invarWeb);
    assert.equal(sync.status, 0, sync.stderr);
    assert.equal(readFileSync(join(dir, "web/vendor/invar-wasm-delta.mjs"), "utf8"), `${vendored}// a newer invar\n`);
    assert.match(readFileSync(join(dir, "web/public/sw.js"), "utf8"), /\/\/ a newer invar\n/);
    assert.equal(buildSw(dir, "--check").status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("build-sw.mjs refuses --check with --sync-from and a decoder its rewrite would change, and then writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-build-sw-"));
  try {
    const files = ["scripts/build-sw.mjs", "web/src/sw.js", "web/vendor/invar-wasm-delta.mjs", "web/public/sw.js", ...SW_MODULES];
    for (const f of files) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      copyFileSync(join(ROOT, f), join(dir, f));
    }
    const before = () => files.map((f) => readFileSync(join(dir, f), "utf8"));
    const kept = before();
    const vendored = kept[2];
    const invarWeb = join(dir, "invar-web");
    mkdirSync(invarWeb);
    const refuse = (decoder: string, why: RegExp, ...args: string[]) => {
      writeFileSync(join(invarWeb, "wasm-delta.mjs"), decoder);
      const run = buildSw(dir, ...args, "--sync-from", invarWeb);
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, why);
      assert.deepEqual(before(), kept, "nothing written");
    };

    refuse(`${vendored}// a newer invar\n`, /--check and --sync-from cannot be used together/, "--check");
    // A line of a multi-line template literal that starts with `export`: stripping it would change the string.
    refuse(`${vendored}export function banner() {\n  return \`one\nexport const two = 2;\n\`;\n}\n`,
      /cannot be inlined/);
    // A block comment's line that starts with `export` names nothing the module exports.
    refuse(`${vendored}/*\nexport function retired() {}\n*/\n`, /cannot be inlined/);
    // An `export` that does not start its line is left in the worker, which a classic script cannot run.
    refuse(`${vendored}const late = 1; export { late };\n`, /cannot be inlined: Unexpected token 'export'/);

    // The same in the worker's own source fails the classic-script parse of what it makes.
    writeFileSync(join(dir, "web/src/sw.js"), `${readFileSync(join(ROOT, "web/src/sw.js"), "utf8")}const late = 1; export { late };\n`);
    const made = buildSw(dir);
    assert.equal(made.status, 1, made.stderr);
    assert.match(made.stderr, /web\/public\/sw\.js as made is not a classic script/);
    assert.equal(readFileSync(join(dir, "web/public/sw.js"), "utf8"), kept[3], "nothing written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("build-sw.mjs inlines the push words' renderer and its imports as the worker's own, sees one's change as drift, and refuses an import it does not list", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-build-sw-"));
  try {
    for (const f of ["scripts/build-sw.mjs", "web/src/sw.js", "web/vendor/invar-wasm-delta.mjs", "web/public/sw.js", ...SW_MODULES]) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      copyFileSync(join(ROOT, f), join(dir, f));
    }
    const sw = readFileSync(join(ROOT, "web/public/sw.js"), "utf8");
    assert.match(sw, /function pushBody\(/);
    assert.match(sw, /function plainText\(/);
    assert.match(sw, /function branded\(/);
    assert.doesNotMatch(sw, /:\s*(?:string|Record<)|\bas string\b|export type|interface Product/, "types stripped");
    // a change to a module the worker inlines is drift until the worker is made again
    writeFileSync(join(dir, "shared/plain.ts"), `${readFileSync(join(ROOT, "shared/plain.ts"), "utf8")}// changed\n`);
    const drift = buildSw(dir, "--check");
    assert.equal(drift.status, 1);
    assert.match(drift.stderr, /web\/public\/sw\.js is not what/);
    assert.equal(buildSw(dir).status, 0);
    assert.equal(buildSw(dir, "--check").status, 0);
    // an import of a module the script does not list is refused
    writeFileSync(join(dir, "web/src/sw.js"), `import { x } from "./other.ts";\n${readFileSync(join(ROOT, "web/src/sw.js"), "utf8")}`);
    const refused = buildSw(dir);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /imports "\.\/other\.ts", which this script does not inline/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invar's applyWasmDelta round-trips scripts/delta.ts patches", async () => {
  const oldBytes = makePseudoWasm(60, 96 * 1024);
  const newBytes = makePseudoWasm(61, 96 * 1024);
  const delta = makeDeltaBytes("stillfail_web.wasm", oldBytes, newBytes);
  const made = await applyWasmDelta(oldBytes, delta, { expectedSha256: sha256(newBytes) });
  assert.deepEqual(new Uint8Array(made), newBytes);
  await assert.rejects(applyWasmDelta(oldBytes, delta, { expectedSha256: sha256(oldBytes) }), /Wrong output SHA-256/);
  await assert.rejects(applyWasmDelta(newBytes, delta, { expectedSha256: sha256(newBytes) }), /Wrong base/);
});

/** An SFDELTA1 patch of one file whose control stream is `blocks`, each deflated alone. */
function craftDelta(oldBytes: Uint8Array, madeSize: number, blocks: Uint8Array[]): Uint8Array {
  const name = Buffer.from("stillfail_web.wasm");
  const head = Buffer.alloc(8 + 4 + 2 + name.length + 4 + 8 + 32 + 4 + 8);
  let p = head.write("SFDELTA1", 0, "latin1");
  p = head.writeUInt32LE(1, p);
  p = head.writeUInt16LE(name.length, p);
  p += name.copy(head, p);
  p = head.writeUInt32LE(0, p);
  p = head.writeBigUInt64LE(BigInt(oldBytes.length), p);
  p += createHash("sha256").update(oldBytes).digest().copy(head, p);
  p = head.writeUInt32LE(0, p);
  head.writeBigUInt64LE(BigInt(madeSize), p);
  const parts: Buffer[] = [head];
  for (const raw of blocks) {
    const packed = deflateRawSync(raw);
    const len = Buffer.alloc(8);
    len.writeUInt32LE(raw.length, 0);
    len.writeUInt32LE(packed.length, 4);
    parts.push(len, packed);
  }
  parts.push(Buffer.alloc(8));
  return new Uint8Array(Buffer.concat(parts));
}

test("sw.js refuses an inflation bomb and a path table leaving the tree, and fails open to the full fetch", async () => {
  const oldBytes = makePseudoWasm(70, 8 * 1024);
  const newBytes = makePseudoWasm(71, 8 * 1024);
  const newSha = sha256(newBytes);
  const good = makeDeltaBytes("stillfail_web.wasm", oldBytes, newBytes);
  assert.deepEqual(new Uint8Array(await applyWasmDelta(oldBytes, good, { expectedSha256: newSha })), newBytes);

  // Records that make nothing (all zero) inflate past 2 * made_size + 24 KiB long before any output is wrong.
  const bomb = craftDelta(oldBytes, newBytes.length, [new Uint8Array(32 * 1024), new Uint8Array(32 * 1024)]);
  await assert.rejects(applyWasmDelta(oldBytes, bomb, { expectedSha256: newSha }), /inflation budget/);
  // The same real patch, its one path (same length) naming a file outside the tree.
  const escape = new Uint8Array(good);
  const at = Buffer.from(escape).indexOf("stillfail_web.wasm");
  escape.set(Buffer.from("../web/stillfail.w"), at);
  await assert.rejects(applyWasmDelta(oldBytes, escape, { expectedSha256: newSha }), /Invalid delta path/);

  for (const [mode, delta] of [["inflation bomb", bomb], ["path escape", escape]] as const) {
    const fetched: string[] = [];
    const broadcasts: { deltaReady?: boolean }[] = [];
    const sw = makeSwEnv({
      initialCache: new Map([
        [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${sha256(oldBytes)}`, makeBasicResponse(oldBytes, { headers: { "content-type": "application/wasm" } })],
      ]),
      broadcasts,
      fetchImpl: async (input) => {
        const url = new URL(typeof input === "string" ? input : input.url);
        fetched.push(url.pathname);
        if (url.pathname.startsWith("/releases/web-deltas/")) return makeBasicResponse(delta, { status: 200 });
        return makeBasicResponse(newBytes, { status: 200, headers: { "content-type": "application/wasm" } });
      },
    });
    const url = `https://app.example/mbui/stillfail_web.wasm?b=v2&h=${newSha}`;
    const res = await sw.dispatchFetch(new Request(url));
    assert.deepEqual(new Uint8Array(await res.response!.arrayBuffer()), newBytes, mode);
    const deltaPath = `/releases/web-deltas/stillfail_web-${sha256(oldBytes).slice(0, 16)}-to-${newSha.slice(0, 16)}.delta`;
    assert.deepEqual(fetched, [deltaPath, "/mbui/stillfail_web.wasm"], mode);
    assert.ok(broadcasts.every((m) => !("deltaReady" in m)), `${mode}: no deltaReady after a refused patch`);
    const kept = sw.store.get("stillfail-assets-v1")!.get(url);
    assert.ok(kept, `${mode}: the full WASM is cached`);
    assert.deepEqual(new Uint8Array(await kept.clone().arrayBuffer()), newBytes, `${mode}: the cache holds the full WASM`);
  }
});

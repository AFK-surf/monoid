import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadPionCoreArtifacts, startPionWeb } from "../web/src/core/pion-worker.ts";
import { WebStorage } from "../web/src/core/web-idb.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

interface MockCoreHooks {
  onWake?: () => bigint | Promise<bigint>;
  onStop?: () => void | Promise<void>;
  onSend?: (json: string) => void;
  instantiateError?: Error;
}

const CORE_WASM_URL = "https://example.test/core.wasm";

function setupMockWasmCore(t: TestContext, hooks: MockCoreHooks = {}) {
  t.mock.method(console, "error", () => {});
  const memory = new WebAssembly.Memory({ initial: 2 });
  let top = 4096n;
  let capturedImports: Record<string, (...args: never[]) => unknown> = {};
  const fakeCoreMod = { __fakePionCoreMod: true } as unknown as WebAssembly.Module;

  const runtimeKey = `__mockPionRuntime_${Math.random().toString(36).slice(2)}`;
  const g = globalThis as Record<string, unknown>;
  g[runtimeKey] = () => ({
    imports: {
      pion_rt: {
        pion_ptr_alloc(size: bigint) {
          const at = top;
          top += (size + 7n) & ~7n;
          return at;
        },
        pion_ptr_free() {},
        pion_rc_inc() {},
        pion_rc_dec() {},
      },
    },
    bindExports() {},
  });
  t.after(() => {
    delete g[runtimeKey];
  });

  const exports = {
    memory,
    pion_core_runtime_start() {
      return 1;
    },
    pion_core_runtime_send(jsonPtr: bigint, jsonLen: bigint) {
      const json = decoder.decode(new Uint8Array(memory.buffer, Number(jsonPtr), Number(jsonLen)));
      hooks.onSend?.(json);
    },
    pion_core_runtime_on_wake() {
      return hooks.onWake ? hooks.onWake() : -1n;
    },
    pion_core_runtime_stop() {
      return hooks.onStop?.();
    },
  };

  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(CORE_WASM_URL)) {
      return new Response(new Uint8Array([0, 97, 115, 109]), {
        headers: { "content-type": "application/wasm" },
      });
    }
    return origFetch(input, init);
  });

  const origCompileStreaming = WebAssembly.compileStreaming;
  t.mock.method(WebAssembly, "compileStreaming", async (source: Response | PromiseLike<Response>) => {
    const resp = await source;
    if (resp.headers.get("content-type") === "application/wasm") {
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.length === 4 && bytes[0] === 0 && bytes[1] === 97) return fakeCoreMod;
      return origCompile(bytes);
    }
    return origCompileStreaming(resp);
  });

  const origCompile = WebAssembly.compile;
  t.mock.method(WebAssembly, "compile", async (bytes: BufferSource) => {
    const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (u8.length === 4 && u8[0] === 0 && u8[1] === 97) return fakeCoreMod;
    return origCompile(bytes);
  });

  const origImports = WebAssembly.Module.imports;
  t.mock.method(WebAssembly.Module, "imports", (mod: WebAssembly.Module) => {
    if (mod === fakeCoreMod) return [];
    return origImports(mod);
  });

  const ws = WebAssembly as unknown as {
    Suspending?: unknown;
    promising?: unknown;
  };
  const origSuspending = ws.Suspending;
  const origPromising = ws.promising;
  ws.Suspending = class {
    fn: Function;
    constructor(fn: Function) {
      this.fn = fn;
    }
  };
  ws.promising = (fn: Function) => fn;
  t.after(() => {
    ws.Suspending = origSuspending;
    ws.promising = origPromising;
  });

  const origInstantiate = WebAssembly.instantiate;
  t.mock.method(WebAssembly, "instantiate", async (mod: WebAssembly.Module | BufferSource, imports?: WebAssembly.Imports) => {
    if (mod === fakeCoreMod) {
      const rt = imports?.pion_rt as Record<string, (...args: never[]) => unknown> | undefined;
      if (rt) capturedImports = rt;
      if (hooks.instantiateError) throw hooks.instantiateError;
      return { exports } as unknown as WebAssembly.Instance;
    }
    return origInstantiate(mod as WebAssembly.Module, imports);
  });

  function writeText(offset: number, text: string): [bigint, bigint] {
    const bytes = encoder.encode(text);
    new Uint8Array(memory.buffer, offset, bytes.length).set(bytes);
    return [BigInt(offset), BigInt(bytes.length)];
  }

  function emitFromCore(frame: unknown) {
    const [ptr, len] = writeText(512, JSON.stringify(frame));
    (capturedImports.mb_core_emit as (p: bigint, l: bigint, b: bigint, bl: bigint) => number)(ptr, len, 0n, 0n);
  }

  async function readPickedViaSecure(dir: string, workerId: number): Promise<{ kind: number; text: string; body: Uint8Array } | null> {
    const [dirPtr, dirLen] = writeText(1024, dir);
    (capturedImports.pion_core_secure_open as (p: bigint, l: bigint) => number)(dirPtr, dirLen);
    (capturedImports.pion_core_picked_read as (id: bigint, file: number, s: bigint, e: bigint) => void)(7n, workerId, 0n, 16n);
    await settled();
    const outLenPtr = 2048n;
    const framePtr = (capturedImports.pion_core_secure_take as (out: bigint) => bigint)(outLenPtr);
    if (!framePtr) return null;
    const frameLen = Number(new DataView(memory.buffer, Number(outLenPtr), 8).getBigInt64(0, true));
    const buf = new Uint8Array(memory.buffer, Number(framePtr), frameLen).slice();
    const head = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const kind = buf[8]!;
    const textLen = head.getUint32(9, true);
    const text = decoder.decode(buf.subarray(13, 13 + textLen));
    const body = buf.subarray(13 + textLen);
    return { kind, text, body };
  }

  return {
    rtUrl: `data:text/javascript,export const createPionRuntime = () => globalThis[${JSON.stringify(runtimeKey)}]()`,
    emitFromCore,
    readPickedViaSecure,
  };
}

test("scheduleWake chunks delays above the signed 32-bit setTimeout limit instead of spinning", async (t) => {
  let armLongWake = false;
  let wakeCount = 0;
  const { rtUrl } = setupMockWasmCore(t, {
    onWake() {
      wakeCount++;
      if (!armLongWake) return -1n;
      armLongWake = false;
      // 6 ms past 0x7fffffff (2147483647)
      return 0x80000005n;
    },
  });

  const web = await startPionWeb({
    emit: () => {},
    testChannel: true,
    onFatal: (_reason, error) => { throw error; },
    dir: "wake-chunk-core",
    origin: "https://example.test",
    urls: { wasmUrl: CORE_WASM_URL, rtUrl },
  });
  await settled();
  const baseWakes = wakeCount;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    delays.push(delay ?? 0);
    return origSetTimeout(fn, delay, ...rest);
  }) as typeof setTimeout;
  t.after(() => {
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
  });

  armLongWake = true;
  const client = web.connect();
  web.receive(client, { id: 1, call: "client.ping" });
  await settled();

  assert.equal(wakeCount, baseWakes + 1);
  assert.deepEqual(delays, [0x7fffffff]);

  // Must not have fired early after 1000 ms.
  t.mock.timers.tick(1000);
  await settled();
  assert.equal(wakeCount, baseWakes + 1);

  // Finishing the first 0x7fffffff chunk arms the 6 ms remainder without waking early.
  t.mock.timers.tick(0x7fffffff - 1000);
  await settled();
  assert.equal(wakeCount, baseWakes + 1);
  assert.deepEqual(delays, [0x7fffffff, 6]);

  // Advancing the final 6 ms triggers the scheduled wake.
  t.mock.timers.tick(6);
  await settled();
  assert.equal(wakeCount, baseWakes + 2);

  await web.stop();
});

test("concurrent stop() callers await the same in-flight shutdown completion", async (t) => {
  const stopGate = Promise.withResolvers<void>();
  let stopCalls = 0;
  const { rtUrl } = setupMockWasmCore(t, {
    onStop() {
      stopCalls++;
      return stopGate.promise;
    },
  });

  const web = await startPionWeb({
    emit: () => {},
    testChannel: true,
    onFatal: (_reason, error) => { throw error; },
    dir: "stop-race-core",
    origin: "https://example.test",
    urls: { wasmUrl: CORE_WASM_URL, rtUrl },
  });

  let firstDone = false;
  let secondDone = false;
  const p1 = web.stop().then(() => { firstDone = true; });
  const p2 = web.stop().then(() => { secondDone = true; });
  await settled();

  assert.equal(firstDone, false);
  assert.equal(secondDone, false, "second stop() caller must wait for in-flight shutdown");

  stopGate.resolve();
  await Promise.all([p1, p2]);
  assert.equal(firstDone, true);
  assert.equal(secondDone, true);
  assert.equal(stopCalls, 1);
});

test("startPionWeb closes WebStorage when Wasm instantiation fails before core.start", async (t) => {
  let storageCloseCount = 0;
  const origClose = WebStorage.prototype.close;
  t.mock.method(WebStorage.prototype, "close", async function (this: WebStorage) {
    storageCloseCount++;
    return origClose.call(this);
  });

  const { rtUrl } = setupMockWasmCore(t, {
    instantiateError: new Error("wasm instantiate failed"),
  });

  await assert.rejects(
    startPionWeb({
      emit: () => {},
      testChannel: true,
      onFatal: () => {},
      dir: "init-fail-core",
      origin: "https://example.test",
      urls: { wasmUrl: CORE_WASM_URL, rtUrl },
    }),
    /wasm instantiate failed/,
  );

  assert.equal(storageCloseCount, 1);
});

test("malformed composer.add still releases picked blobs when the core replies with an error", async (t) => {
  const sent: Record<string, unknown>[] = [];
  const { rtUrl, emitFromCore, readPickedViaSecure } = setupMockWasmCore(t, {
    onSend(json) {
      sent.push(JSON.parse(json) as Record<string, unknown>);
    },
  });

  const web = await startPionWeb({
    emit: () => {},
    testChannel: true,
    onFatal: (_reason, error) => { throw error; },
    dir: "composer-malformed",
    origin: "https://example.test",
    urls: { wasmUrl: CORE_WASM_URL, rtUrl },
  });

  const client = web.connect();
  web.receive(
    client,
    { id: 10, call: "composer.add", params: { files: "not-an-array" } },
    undefined,
    [[1, new Blob(["secret"])]],
  );
  await settled();

  const forwarded = sent.find((m) => m.call === "composer.add");
  assert.ok(forwarded && typeof forwarded.id === "number");
  emitFromCore({ id: forwarded.id, error: "invalid files" });

  const read = await readPickedViaSecure("composer-malformed", 1);
  assert.ok(read);
  assert.equal(read.kind, 2);
  assert.equal(read.text, "picked.read: not found");

  await web.stop();
});

test("composer.add without a numeric id does not leak composer-owned picked blobs", async (t) => {
  const { rtUrl, readPickedViaSecure } = setupMockWasmCore(t);

  const web = await startPionWeb({
    emit: () => {},
    testChannel: true,
    onFatal: (_reason, error) => { throw error; },
    dir: "composer-no-id",
    origin: "https://example.test",
    urls: { wasmUrl: CORE_WASM_URL, rtUrl },
  });

  const client = web.connect();
  web.receive(
    client,
    { call: "composer.add", params: { files: [{ blob: { hostFile: 1 } }] } },
    undefined,
    [[1, new Blob(["orphan"])]],
  );
  await settled();
  web.disconnect(client);

  const read = await readPickedViaSecure("composer-no-id", 1);
  assert.ok(read);
  assert.equal(read.kind, 2);
  assert.equal(read.text, "picked.read: not found");

  await web.stop();
});

test("loadPionCoreArtifacts throttles small chunks after a 0-byte event and recovers after backward clock jump", async (t) => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);

  const chunks = [
    { delayMs: 0, bytes: new Uint8Array(0) },
    { delayMs: 10, bytes: new Uint8Array(100) },
    { delayMs: -5000, bytes: new Uint8Array(100) },
    { delayMs: 10, bytes: new Uint8Array(800) },
  ];
  let idx = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = chunks[idx++];
        if (!next) {
          controller.close();
          return;
        }
        now += next.delayMs;
        controller.enqueue(next.bytes);
      },
    },
    { highWaterMark: 0 },
  );

  const reported: [number, number | undefined][] = [];
  await loadPionCoreArtifacts(
    { wasmUrl: CORE_WASM_URL, rtUrl: "https://example.test/rt.mjs" },
    {
      fetch: async () => new Response(body, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "1000",
        },
      }),
      compile: async () => ({} as WebAssembly.Module),
      importModule: async () => ({ createPionRuntime: (() => {}) as never }),
      onProgress: (loaded, total) => reported.push([loaded, total]),
    },
  );

  // 0-byte initial event emitted, +10ms 100-byte chunk throttled, backward clock jump emits 200, completion emits 1000.
  assert.deepEqual(reported, [
    [0, 1000],
    [200, 1000],
    [1000, 1000],
  ]);
});

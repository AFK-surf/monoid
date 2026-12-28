import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { interLatin, preloadApp } from "../web/src/app/boot.ts";
import { pageEntries } from "../web/src/app/split-app.ts";
import { warmAfterView } from "../web/src/app/warm-core.ts";
import { CoreDownloadError, CoreWasmError, instantiateSplitWasm } from "../web/src/core/core-split.ts";
import { loadHotWasm, loadWasmPart } from "../web/src/core/split-fetch.ts";
import { hasPionJSPI, type JSPI } from "../web/src/core/pion-host.ts";
import { appFile, appWasmName, CORE_RELOAD, coreWasmName } from "../web/src/core/wasm-assets.ts";

// Binaryen 134's ABI in miniature. run(x) calls the host once, then calls table[0].
// The cold module imports that table and replaces the placeholder with x => x + 1.
const js = WebAssembly as unknown as JSPI;
const magic = [0, 97, 115, 109, 1, 0, 0, 0];
const name = (s: string) => [s.length, ...new TextEncoder().encode(s)];
const section = (id: number, body: number[]) => [id, body.length, ...body];
const type = section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]);
const table = name("__indirect_function_table");
const fill = section(9, [1, 0, 0x41, 0, 0x0b, 1, 0]);
const names = ["run", "web_frame", "web_text", "web_key_physical", "web_idle_prewarm"];
const hot = (slot = "0") => new WebAssembly.Module(new Uint8Array([
  ...magic, ...type,
  ...section(2, [2, ...name("deferred.deferred"), ...name(slot), 0, 0, ...name("pion_rt"), ...name("once"), 0, 0]),
  ...section(3, [1, 0]), ...section(4, [1, 0x70, 0, 1]),
  ...section(7, [1 + names.length, ...table, 1, 0, ...names.flatMap(n => [...name(n), 0, 2])]), ...fill,
  ...section(10, [1, 11, 0, 0x20, 0, 0x10, 1, 0x41, 0, 0x11, 0, 0, 0x0b]),
]));
const cold = new Uint8Array([
  ...magic, ...type,
  ...section(2, [1, ...name("primary"), ...table, 1, 0x70, 0, 1]),
  ...section(3, [1, 0]), ...fill,
  ...section(10, [1, 7, 0, 0x20, 0, 0x41, 1, 0x6a, 0x0b]),
]);
const url = "https://app.example/mbui/core.cold.wasm?b=v1&h=" + createHash("sha256").update(cold).digest("hex");

test("the split script accepts Binaryen 134 with or without its release tag", { skip: process.platform === "win32" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "split-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const split = join(dir, "wasm-split");
  const script = fileURLToPath(new URL("../pion/app/scripts/split-web-core.sh", import.meta.url));
  writeFileSync(split, '#!/bin/sh\nif [ "$1" = --version ]; then echo "$VERSION"; else echo "$@"; fi\n', { mode: 0o755 });
  const run = (version: string, ...args: string[]) => spawnSync("sh", [script, dir, ...args, "--instrument", join(dir, "out.wasm")], {
    env: { ...process.env, WASM_SPLIT: split, VERSION: "wasm-split version " + version }, encoding: "utf8",
  });
  for (const version of ["134", "134 (version_134.a)"]) {
    const result = run(version);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /core\.wasm .*--instrument/);
    const page = run(version, "--app");
    assert.equal(page.status, 0, page.stderr);
    assert.match(page.stdout, /stillfail_web\.wasm .*--instrument/);
  }
  for (const version of ["125", "1340", "134beta"]) assert.equal(run(version).status, 1);
});

test("one release selects both hot modules only at the Beta origin with JSPI and all six digests", t => {
  const globals = globalThis as Record<string, unknown>;
  const beta = "https://app.youdid.wtf";
  const hashes: Record<string, string> = {};
  for (const stem of ["core", "stillfail_web"]) {
    for (const part of ["", ".hot", ".cold"]) hashes[stem + part + ".wasm"] = "a".repeat(64);
  }
  Object.assign(globals, { __WASM_SPLIT__: "beta", __APP_WASM_HASHES__: hashes });
  t.after(() => {
    for (const key of ["__WASM_SPLIT__", "__APP_WASM_HASHES__", "location"]) delete globals[key];
  });
  const files = (jspi = true) => [appWasmName(jspi), coreWasmName(jspi)];
  const whole = ["stillfail_web.wasm", "core.wasm"];
  const hot = ["stillfail_web.hot.wasm", "core.hot.wasm"];
  assert.deepEqual(files(), whole);
  for (const origin of ["https://app.still.fail", "https://app.monoid.build", "https://app.monoid.zone",
    "https://alias.youdid.wtf", beta + ".example", beta + ":444", "http://app.youdid.wtf", "http://localhost:3000"]) {
    globals.location = new URL(origin + "/?beta=on");
    assert.deepEqual(files(), whole, origin);
  }
  globals.location = new URL(beta);
  assert.deepEqual(files(false), whole);
  assert.deepEqual(files(), hot);
  for (const name of Object.keys(hashes)) {
    hashes[name] = "g".repeat(64);
    assert.deepEqual(files(), whole, name);
    delete hashes[name];
    assert.deepEqual(files(), whole, name);
    hashes[name] = "a".repeat(64);
  }
  globals.__WASM_SPLIT__ = "off";
  assert.deepEqual(files(), whole);
  globals.__WASM_SPLIT__ = "local";
  assert.deepEqual(files(), whole);
  for (const host of ["localhost", "127.0.0.1", "[::1]", "localhost.example", "127.0.0.10"]) {
    globals.location = new URL("http://" + host + ":8100");
    assert.deepEqual(files(), host.endsWith("example") || host.endsWith(".10") ? whole : hot, host);
  }
});

test("only a complete split package and JSPI select the hot core on loopback", t => {
  const globals = globalThis as Record<string, unknown>;
  const hashes: Record<string, string> = { "core.wasm": "a".repeat(64) };
  Object.assign(globals, { __APP_WASM_HASHES__: hashes, __WASM_SPLIT__: "local", location: new URL("http://localhost") });
  t.after(() => { delete globals.__APP_WASM_HASHES__; delete globals.__WASM_SPLIT__; delete globals.location; });
  assert.equal(coreWasmName(true), "core.wasm");
  hashes["core.hot.wasm"] = "b".repeat(64);
  hashes["core.cold.wasm"] = "short";
  assert.equal(coreWasmName(true), "core.wasm");
  hashes["core.cold.wasm"] = "c".repeat(64);
  assert.equal(appFile(coreWasmName(false), "v1"), "/mbui/core.wasm?b=v1&h=" + "a".repeat(64));
  assert.equal(appFile(coreWasmName(true), "v1"), "/mbui/core.hot.wasm?b=v1&h=" + "b".repeat(64));
  assert.equal(appFile("core.cold.wasm", "v1"), "/mbui/core.cold.wasm?b=v1&h=" + "c".repeat(64));
});

test("the page preloads only the selected Wasm and skips a hot part that may need a reload", async t => {
  const hashes: Record<string, string> = { "stillfail_web.wasm": "a".repeat(64) };
  Object.assign(globalThis, { __APP_WASM_HASHES__: hashes, __APP_VERSION__: "v1", __WASM_SPLIT__: "local", location: new URL("http://localhost") });
  t.after(() => {
    for (const key of ["__APP_WASM_HASHES__", "__APP_VERSION__", "__mbWasmHash", "__WASM_SPLIT__", "location"]) Reflect.deleteProperty(globalThis, key);
  });
  assert.equal(appWasmName(true), "stillfail_web.wasm");
  hashes["stillfail_web.hot.wasm"] = "b".repeat(64);
  assert.equal(appWasmName(true), "stillfail_web.wasm");
  hashes["stillfail_web.cold.wasm"] = "c".repeat(64);
  assert.equal(appFile(appWasmName(false)), "/mbui/stillfail_web.wasm?b=v1&h=" + hashes["stillfail_web.wasm"]);
  assert.equal(appFile(appWasmName(true)), "/mbui/stillfail_web.hot.wasm?b=v1&h=" + hashes["stillfail_web.hot.wasm"]);
  const original = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const wasm = WebAssembly;
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "caches", original);
    else Reflect.deleteProperty(globalThis, "caches");
    Object.assign(globalThis, { WebAssembly: wasm });
  });
  async function hints(match?: () => Promise<Response | undefined>) {
    const links: HTMLLinkElement[] = [];
    const calls: unknown[][] = [];
    Object.defineProperty(globalThis, "caches", { configurable: true,
      value: match && { match(...args: unknown[]) { calls.push(args); return match(); } },
    });
    preloadApp({
      createElement() { return {}; },
      head: { appendChild(link: HTMLLinkElement) { links.push(link); } },
    } as unknown as Document);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(links.some(link => link.href === appFile("host.js")));
    if (match) assert.deepEqual(calls, [["http://localhost/mbui/stillfail_web.hot.wasm", { cacheName: CORE_RELOAD }]]);
    assert.deepEqual(links.filter(link => link.href === interLatin), [{ ...hint, href: interLatin }]);
    return links.filter(link => link.as === "fetch" && link.href !== interLatin);
  }
  const hint = { rel: "preload", as: "fetch", crossOrigin: "anonymous" };
  Object.assign(globalThis, { WebAssembly: Object.create(wasm, { Suspending: { value: undefined } }) });
  assert.deepEqual(await hints(), [{ ...hint, href: appFile("stillfail_web.wasm") }]);
  Object.assign(globalThis, { WebAssembly: Object.create(wasm, { Suspending: { value() {} }, promising: { value() {} } }) });
  assert.deepEqual(await hints(), []);
  assert.deepEqual(await hints(async () => new Response(null)), []);
  assert.deepEqual(await hints(async () => { throw Error("storage denied"); }), []);
  assert.deepEqual(await hints(async () => undefined), [{ ...hint, href: appFile("stillfail_web.hot.wasm") }]);
});

test("a suspended page keeps input and its borrowed strings in order, then redraws once", { skip: !hasPionJSPI() }, async () => {
  const seen: number[] = [];
  const pending = Promise.withResolvers<WebAssembly.Module>();
  const draw = Promise.withResolvers<void>();
  const imports = { pion_rt: { once(x: number) { seen.push(x); return x; } } };
  const rt = { imports, rawFree(ptr: number) { seen.push(-ptr); } };
  const bridge = { enter: (fn: Function, ...args: unknown[]) => fn(...args), dead: () => null };
  const idle: ((n: number) => number)[] = [];
  const host = {
    stop: () => assert.fail("unexpected stop"),
    requestFrame() { seen.push(0); draw.resolve(); },
    setIdlePrewarm(step: (n: number) => number) { idle.push(step); seen.push(10); },
  };
  const split = await instantiateSplitWasm(hot(), imports, js, () => pending.promise);
  const page = pageEntries(rt, bridge, host, split, () => assert.fail("unexpected failure"));
  const { web_text, web_key_physical, web_frame } = page.exports as Record<"web_text" | "web_key_physical" | "web_frame", Function>;
  const warming = page.warm();
  web_text(4);
  rt.rawFree(4);
  web_key_physical(5);
  rt.rawFree(5);
  web_frame(1);
  web_frame(2);
  assert.deepEqual(seen, [4]);
  assert.equal(idle.length, 0);
  pending.resolve(new WebAssembly.Module(cold));
  await Promise.all([warming, draw.promise]);
  assert.deepEqual(seen, [4, -4, 5, -5, 0, 10]);
  assert.equal(web_text(6), 7);
  assert.equal(idle[0]!(9), 1);
  assert.deepEqual(seen, [4, -4, 5, -5, 0, 10, 6, 9]);
});

test("a rejected page prefetch waits for demand before stopping input and offering reload", { skip: !hasPionJSPI() }, async () => {
  const events: string[] = [];
  const failed = Promise.withResolvers<void>();
  const imports = { pion_rt: { once(x: number) { events.push("call"); return x; } } };
  const split = await instantiateSplitWasm(hot(), imports, js, async () => {
    events.push("fetch");
    throw new CoreWasmError("bad digest");
  });
  const page = pageEntries({ imports, rawFree() {} }, { enter: (fn, ...args) => fn(...args), dead: () => null }, {
    stop() { events.push("stop"); }, requestFrame() {}, setIdlePrewarm() {},
  }, split, () => { events.push("reload"); failed.resolve(); });
  await page.warm();
  assert.deepEqual(events, ["fetch"]);
  const send = page.exports.web_text as Function;
  send(1);
  send(2);
  await failed.promise;
  send(3);
  assert.deepEqual(events, ["fetch", "call", "stop", "reload"]);
});

test("a dead bridge stops queued input, redraw and prewarm after JSPI resumes", { skip: !hasPionJSPI() }, async () => {
  const events: number[] = [];
  const imports = { pion_rt: { once(x: number) { events.push(x); return x; } } };
  const pending = Promise.withResolvers<WebAssembly.Module>();
  const split = await instantiateSplitWasm(hot(), imports, js, () => pending.promise);
  let dead = false;
  const page = pageEntries({ imports, rawFree() {} }, { enter: (fn, ...args) => fn(...args), dead: () => dead }, {
    stop() {}, requestFrame() { events.push(-1); }, setIdlePrewarm() { events.push(-2); },
  }, split, () => assert.fail("unexpected reload"));
  const start = page.start(split.instance.exports.run as () => number);
  (page.exports.web_text as Function)(2);
  (page.exports.web_frame as Function)(3);
  const warming = page.warm();
  dead = true;
  pending.resolve(new WebAssembly.Module(cold));
  await Promise.all([start, warming]);
  (page.exports.web_text as Function)(4);
  assert.deepEqual(events, [0]);
});

test("the worker trusts matching bytes across builds even if they cannot be cached", async () => {
  const load = (body: number[] | Uint8Array, cache: string, status = 200) =>
    loadWasmPart(url, { fetch: async () => new Response(new Uint8Array(body), { status, headers: { "cache-control": cache } }) });
  assert.ok(await load(cold, "public, immutable") instanceof WebAssembly.Module);
  assert.ok(await load(cold, "private, no-store") instanceof WebAssembly.Module);
  await assert.rejects(load(magic, "no-store"), CoreWasmError);
  await assert.rejects(load(magic, "immutable"), CoreWasmError);
  await assert.rejects(load(cold, "no-store", 404), CoreWasmError);
});

function reloadMarkers(t: TestContext) {
  const globals = globalThis as Record<string, unknown>;
  const original = Object.getOwnPropertyDescriptor(globals, "caches");
  const failed = new Set<string>();
  const markers = {
    match: (key: string) => failed.has(key) ? new Response(null) : undefined,
    open: (name: string) => {
      assert.equal(name, CORE_RELOAD);
      return { put: (key: string) => failed.add(key), delete: (key: string) => failed.delete(key) };
    },
  };
  Object.defineProperty(globals, "caches", { value: markers, configurable: true });
  t.after(() => { if (original) Object.defineProperty(globals, "caches", original); else delete globals.caches; });
  return failed;
}

test("only a rejected part bypasses both caches on the next load, until it verifies", async t => {
  const failed = reloadMarkers(t);
  const modes: (RequestCache | undefined)[] = [];
  const load = (part: string, body: number[] | Uint8Array) => loadWasmPart(part, {
    fetch: async (_, init) => {
      modes.push(init?.cache);
      return new Response(new Uint8Array(body), { headers: { "cache-control": "public, immutable" } });
    },
  });
  await assert.rejects(load(url, magic), CoreWasmError);
  await load(url.replace("cold", "hot"), cold);
  await assert.rejects(load(url, magic), CoreWasmError);
  await load(url, cold);
  await load(url, cold);
  assert.deepEqual(modes, [undefined, undefined, "reload", "reload", undefined]);
  assert.equal(failed.size, 0);
});

const wasmHeaders = { "Content-Type": "Application/Wasm; charset=binary" };

test("the compiler starts before the last byte and the digest covers the whole stream", async t => {
  const compile = t.mock.method(WebAssembly, "compileStreaming");
  const hash = t.mock.method(crypto.subtle, "digest");
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const writer = body.writable.getWriter();
  const load = loadWasmPart(url, { stallMs: 0, fetch: async () => new Response(body.readable, { headers: wasmHeaders }) });
  await writer.write(cold.slice(0, 8));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(compile.mock.callCount(), 1);
  assert.equal(hash.mock.callCount(), 0);
  await writer.write(cold.slice(8));
  await writer.close();
  assert.ok(await load instanceof WebAssembly.Module);
  assert.equal(hash.mock.callCount(), 1);
});

for (const failure of ["mismatch", "rejection"]) {
  test(`a digest ${failure} discards an already compiled part`, async t => {
    const failed = reloadMarkers(t);
    const stream = WebAssembly.compileStreaming;
    const compiled = Promise.withResolvers<void>();
    t.mock.method(WebAssembly, "compileStreaming", async (response: Response) => {
      const module = await stream(response);
      compiled.resolve();
      return module;
    });
    t.mock.method(crypto.subtle, "digest", async () => {
      await compiled.promise;
      if (failure === "rejection") throw Error("digest failed");
      return new ArrayBuffer(32);
    });
    const fetch = t.mock.fn(async () => new Response(cold, { headers: wasmHeaders }));
    await assert.rejects(loadWasmPart(url, { fetch }, { delays: [0, 0] }),
      error => error instanceof CoreWasmError && error.kind === "digest");
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual([...failed], ["https://app.example/mbui/core.cold.wasm"]);
  });
}

test("a failed streaming compile reports compile only after the digest matches", async t => {
  const failed = reloadMarkers(t);
  const bad = Uint8Array.of(1);
  const hash = createHash("sha256").update(bad).digest("hex");
  for (const kind of ["digest", "compile"]) {
    failed.clear();
    const part = kind === "digest" ? url : url.replace(/h=.*/, "h=" + hash);
    const fetch = t.mock.fn(async () => new Response(bad, { headers: wasmHeaders }));
    await assert.rejects(loadWasmPart(part, { fetch }, { delays: [0, 0] }),
      error => error instanceof CoreWasmError && error.kind === kind);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual([...failed], ["https://app.example/mbui/core.cold.wasm"]);
  }
});

test("an interrupted stream retries the download and leaves no reload marker", async t => {
  const failed = reloadMarkers(t);
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async input => {
    urls.push(String(input));
    const broken = new ReadableStream({ start(controller) { controller.error(new TypeError("offline")); } });
    return new Response(urls.length === 2 ? cold : broken, { headers: wasmHeaders });
  };
  assert.ok(await loadWasmPart(url, { fetch }, { delays: [0, 0] }) instanceof WebAssembly.Module);
  assert.deepEqual(urls, [url, url + "&r=1"]);
  await assert.rejects(loadWasmPart(url, { fetch }, { delays: [0] }), CoreDownloadError);
  assert.equal(failed.size, 0);
});

test("the buffer fallback verifies before compilation", async t => {
  const streaming = Object.getOwnPropertyDescriptor(WebAssembly, "compileStreaming")!;
  const stream = t.mock.method(WebAssembly, "compileStreaming");
  const compile = t.mock.method(WebAssembly, "compile");
  const load = (body: Uint8Array<ArrayBuffer> | null) => loadWasmPart(url, {
    fetch: async () => new Response(body, { headers: { "Content-Type": body ? "application/octet-stream" : "application/wasm" } }),
  });
  await assert.rejects(load(new Uint8Array(magic)), CoreWasmError);
  await assert.rejects(load(null), CoreWasmError);
  assert.equal(compile.mock.callCount(), 0);
  assert.ok(await load(cold) instanceof WebAssembly.Module);
  assert.equal(compile.mock.callCount(), 1);
  assert.equal(stream.mock.callCount(), 0);
  t.after(() => { Object.defineProperty(WebAssembly, "compileStreaming", streaming); });
  Reflect.deleteProperty(WebAssembly, "compileStreaming");
  assert.ok(await loadWasmPart(url, { fetch: async () => new Response(cold, { headers: wasmHeaders }) }) instanceof WebAssembly.Module);
  assert.equal(compile.mock.callCount(), 2);
});

for (const phase of ["demand", "overlap", "idle"]) {
  test(`the first call resumes once and shares one cold install (${phase})`, { skip: !hasPionJSPI() }, async () => {
    const entered: number[] = [];
    const imports = { pion_rt: { once(x: number) { entered.push(x); return x; } } };
    const pending = Promise.withResolvers<WebAssembly.Module>();
    let loads = 0;
    const { instance, warm } = await instantiateSplitWasm(hot(), imports, js, () => { loads++; return pending.promise; });
    const run = js.promising(instance.exports.run as (x: number) => number);
    const table = instance.exports.__indirect_function_table as WebAssembly.Table;
    const stub = table.get(0);
    assert.equal(loads, 0);
    const prefetch = phase === "demand" ? null : warm();
    if (phase === "idle") {
      pending.resolve(new WebAssembly.Module(cold));
      await prefetch;
      assert.notEqual(table.get(0), stub);
    }
    const result = run(6);
    assert.deepEqual(entered, [6]);
    assert.equal(loads, 1);
    if (phase !== "idle") pending.resolve(new WebAssembly.Module(cold));
    assert.equal(await result, 7);
    await prefetch;
    await warm();
    assert.notEqual(table.get(0), stub);
    assert.equal(await run(8), 9);
    assert.deepEqual(entered, [6, 8]);
    assert.equal(loads, 1);
  });
}

test("a hot download reports the final stage only, without the URL, body or browser exception", async () => {
  const invalid = Uint8Array.of(1);
  const cases = [
    ["network", () => { throw new TypeError("offline at https://app.example/private"); }, true],
    ["http", () => new Response("private", { status: 503 }), true],
    ["http", () => new Response("private", { status: 404 }), false],
    ["digest", () => new Response(invalid), false],
    ["compile", () => new Response(invalid), false],
  ] as const;
  for (const [kind, fetch, transient] of cases) {
    const reports: string[] = [];
    const hash = createHash("sha256").update(kind === "compile" ? invalid : cold).digest("hex");
    const hotUrl = "https://app.example/mbui/core.hot.wasm?b=private&h=" + hash;
    const load = loadHotWasm(hotUrl, code => reports.push(code), { fetch: async () => fetch() }, { delays: [0, 0] });
    await assert.rejects(load, error => error instanceof CoreWasmError && (error instanceof CoreDownloadError) === transient);
    assert.deepEqual(reports, ["hot.demand." + kind]);
  }
});

test("one failed install reports once when real calls join the prefetch", { skip: !hasPionJSPI() }, async () => {
  const reports: string[] = [];
  const imports = { pion_rt: { once: (x: number) => x } };
  const pending = Promise.withResolvers<WebAssembly.Module>();
  let calls = 0;
  const { instance, warm } = await instantiateSplitWasm(hot(), imports, js, () => {
    calls++;
    return pending.promise;
  }, code => reports.push(code));
  const run = js.promising(instance.exports.run as (x: number) => number);
  const idle = Promise.all([warm(), warm()]);
  const demands = [run(1), run(2)].map(p => assert.rejects(p, CoreWasmError));
  pending.reject(new CoreWasmError("private", "digest"));
  await Promise.all([idle, ...demands]);
  assert.equal(calls, 1);
  assert.deepEqual(reports, ["cold.demand.digest"]);
});

test("link and slot failures are distinct and never include the slot", { skip: !hasPionJSPI() }, async () => {
  const reports: string[] = [];
  const report = (code: string) => reports.push(code);
  const imports = { pion_rt: { once: (x: number) => x } };
  const wrong = async () => new WebAssembly.Module(new Uint8Array(magic));
  await assert.rejects(instantiateSplitWasm(hot(), {}, js, wrong, report), CoreWasmError);
  await assert.rejects(instantiateSplitWasm(hot("bad"), imports, js, wrong, report), CoreWasmError);
  const link = await instantiateSplitWasm(hot(), imports, js, async () => hot(), report);
  await Promise.all([link.warm(), link.warm()]);
  await assert.rejects(js.promising(link.instance.exports.run as (x: number) => number)(1), CoreWasmError);
  const slot = await instantiateSplitWasm(hot(), imports, js, wrong, report);
  const run = js.promising(slot.instance.exports.run as (x: number) => number);
  await Promise.all([run(1), run(2)].map(p => assert.rejects(p, CoreWasmError)));
  assert.deepEqual(reports, ["hot.demand.link", "hot.demand.slot", "cold.idle.link", "cold.demand.link", "cold.demand.slot"]);
});

test("a missed idle fetch can retry on demand, but a wrong module never resumes the entry", { skip: !hasPionJSPI() }, async () => {
  let calls = 0;
  const reports: string[] = [];
  const imports = { pion_rt: { once: (x: number) => x } };
  const { instance, warm } = await instantiateSplitWasm(hot(), imports, js, () => loadWasmPart(url, {
    fetch: async () => {
      if (++calls === 1) throw new TypeError("offline");
      return new Response(cold);
    },
  }, { delays: [0] }), code => reports.push(code));
  await warm();
  assert.equal(await js.promising(instance.exports.run as (x: number) => number)(7), 8);
  assert.equal(calls, 2);
  assert.deepEqual(reports, ["cold.idle.network"]);
  const wrong = async () => new WebAssembly.Module(new Uint8Array(magic));
  await assert.rejects(instantiateSplitWasm(hot("other"), imports, js, wrong), CoreWasmError);
  const broken = await instantiateSplitWasm(hot(), imports, js, wrong);
  await assert.rejects(js.promising(broken.instance.exports.run as (x: number) => number)(7), CoreWasmError);
});

test("a bad idle response fails only the first real call, without downloading it twice", { skip: !hasPionJSPI() }, async () => {
  let loads = 0, calls = 0;
  const imports = { pion_rt: { once(x: number) { calls++; return x; } } };
  const { instance, warm } = await instantiateSplitWasm(hot(), imports, js, async () => {
    loads++;
    throw new CoreWasmError("wrong digest");
  });
  await warm();
  assert.equal(calls, 0);
  await assert.rejects(js.promising(instance.exports.run as (x: number) => number)(7), CoreWasmError);
  assert.equal(calls, 1);
  assert.equal(loads, 1);
});

function warmFrames(t: TestContext) {
  const frames: FrameRequestCallback[] = [], idle: (() => void)[] = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.assign(globalThis, {
    requestAnimationFrame: (cb: FrameRequestCallback) => frames.push(cb),
    requestIdleCallback: (cb: () => void) => idle.push(cb),
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    Reflect.deleteProperty(globalThis, "requestIdleCallback");
  });
  return { frames, idle };
}

test("idle prefetch waits for the visible ground and the list's paint, even when the worker answers late", t => {
  const { frames, idle } = warmFrames(t);
  let calls = 0;
  for (const order of ["reply first", "visible first", "no list"]) {
    const view = warmAfterView(() => { calls++; }, { pathname: "/", search: "" });
    if (order !== "no list") view.sent({ id: 8, subscribe: { topic: "chats" } });
    if (order === "reply first") view.received({ id: 8, value: {} });
    assert.equal(frames.length, 0);
    view.visible();
    view.received({ id: 10, value: {} });
    t.mock.timers.runAll();
    if (order === "visible first") {
      assert.equal(frames.length, 0);
      view.received({ id: 8, value: {} });
    }
    view.received({ id: 8, value: {} });
    frames.shift()!(0);
    assert.equal(idle.length, 0);
    frames.shift()!(1);
    idle.shift()!();
    assert.equal(frames.length + idle.length, 0);
  }
  assert.equal(calls, 3);
});

test("a direct chat waits for its drawn messages, even if the sidebar answers before the chat subscribes", t => {
  const { frames, idle } = warmFrames(t);
  const chat = { station: "ws/maple", session: "a/b" };
  for (const [pathname, end] of [["/o/ws/maple/a%2Fb", false], ["/w/ws/s/maple/chats/a%2Fb/", true]] as const) {
    let calls = 0;
    const where = new URL(pathname + "?message=9&web=1", "https://example.com");
    const view = warmAfterView(() => { calls++; }, where);
    where.pathname = "/";
    if (!end) view.visible();
    t.mock.timers.runAll();
    view.sent({ id: 13, subscribe: { topic: "chats" } });
    view.received({ id: 13, value: {} });
    const focus = (chat: object) => view.sent({ call: "client.focus", params: { chat } });
    focus({ ...chat, station: "other/maple", end });
    focus({ ...chat, session: "other", end });
    view.sent({ id: 22, call: "link.parse" });
    view.received({ id: 22, value: {} }); // call progress
    t.mock.timers.tick(14000);
    view.received({ id: 22, ok: { opens: "item", workspace: "ws", station: "maple", session: "a/b" } });
    view.sent({ id: 35, subscribe: { topic: "chat", ...chat } });
    view.sent({ id: 36, subscribe: { topic: "chats" } });
    view.received({ id: 35, value: {} });
    view.received({ id: 36, value: {} });
    focus(chat); // window handoff, no sight yet
    view.sent({ call: "client.metric", params: { kind: "chat_open" } });
    t.mock.timers.runAll();
    assert.equal(frames.length + idle.length, 0);
    focus({ ...chat, end });
    if (end) {
      assert.equal(frames.length, 0);
      view.visible();
    }
    focus({ ...chat, end: !end });
    frames.shift()!(0);
    assert.equal(idle.length, 0);
    frames.shift()!(1);
    assert.equal(calls, 0);
    idle.shift()!();
    assert.equal(calls, 1);
    assert.equal(frames.length + idle.length, 0);
  }
});

test("a page without a specific chat in front keeps its three-second fallback", t => {
  const { frames } = warmFrames(t);
  for (const url of ["/w/ws/s/maple/chats", "/o/ws/maple/profile%3Ap", "/o/ws/maple/key?service=x", "/o/ws/maple/key?history=h"]) {
    warmAfterView(() => {}, new URL(url, "https://example.com")).visible();
  }
  t.mock.timers.tick(2999);
  assert.equal(frames.length, 0);
  t.mock.timers.tick(1);
  assert.equal(frames.length, 4);
});

function directView(t: TestContext) {
  const { frames, idle } = warmFrames(t);
  let calls = 0;
  function start(deferIfBusy?: (retry: () => void) => boolean) {
    const view = warmAfterView(() => { calls++; }, { pathname: "/o/ws/maple/a", search: "" }, deferIfBusy);
    view.visible();
    return view;
  }
  function paint(expected: number) {
    frames.shift()!(0);
    assert.equal(idle.length, 0);
    frames.shift()!(1);
    idle.shift()!();
    assert.equal(calls, expected);
    assert.equal(frames.length + idle.length, 0);
  }
  return { start, paint, frames };
}

test("a moved link waits for the resolved station and session, including a late subscription", t => {
  const { start, paint, frames } = directView(t);
  const view = start();
  const moved = { station: "ws/birch", session: "17" };
  view.sent({ id: 1, call: "link.parse" });
  view.received({ id: 1, ok: { opens: "chat", workspace: "ws", station: "birch", chat: "17" } });
  t.mock.timers.tick(3000);
  view.sent({ id: 2, subscribe: { topic: "chat", ...moved } });
  paint(0); // the fallback expired, but the reader subscribed before it could run
  view.received({ id: 2, value: {} });
  view.sent({ call: "client.focus", params: { left: { station: "ws/maple", session: "a" } } });
  t.mock.timers.tick(28000);
  assert.equal(frames.length, 0);
  view.sent({ call: "client.focus", params: { chat: { ...moved, end: false } } });
  paint(1);
});

test("leaving a slow target or drawing another chat allows prefetch without the original sight", t => {
  const { start, paint, frames } = directView(t);
  const chat = { station: "ws/maple", session: "a" };
  const other = { ...chat, session: "b" };
  const first = start();
  first.sent({ id: 1, subscribe: { topic: "chat", ...chat } });
  first.sent({ call: "client.focus", params: { chat: other } });
  assert.equal(frames.length, 0);
  first.sent({ call: "client.focus", params: { chat: { ...other, end: false } } });
  first.sent({ call: "client.focus", params: { left: chat } });
  paint(1);
  const second = start();
  second.sent({ id: 2, call: "link.parse" });
  second.received({ id: 2, ok: { opens: "item", workspace: "ws", station: "maple", session: "a" } });
  second.sent({ call: "client.focus", params: { left: chat } });
  t.mock.timers.runAll();
  paint(2);
});

test("a hidden chat can warm after its frames resume without a second focus", t => {
  const { start, paint, frames } = directView(t);
  const doc = { visibilityState: "hidden" };
  Object.assign(globalThis, { document: doc });
  t.after(() => { Reflect.deleteProperty(globalThis, "document"); });
  const view = start();
  view.sent({ id: 1, subscribe: { topic: "chat", station: "ws/maple", session: "a" } });
  view.received({ id: 1, waiting: true });
  t.mock.timers.runAll();
  assert.equal(frames.length, 0);
  view.received({ id: 1, value: {} });
  doc.visibilityState = "visible";
  paint(1);
});

test("signed-out, inaccessible, invalid and failed chat links still warm once", t => {
  const { start, paint, frames } = directView(t);
  const login = start();
  login.sent({ id: 1, subscribe: { topic: "accounts" } });
  login.received({ id: 1, value: [] });
  t.mock.timers.tick(2999);
  assert.equal(frames.length, 0);
  t.mock.timers.tick(1);
  paint(1);
  const denied = start();
  denied.sent({ id: 2, call: "link.parse" });
  denied.received({ id: 2, ok: { opens: "item", workspace: "ws", station: "maple", session: "a" } });
  t.mock.timers.tick(2999);
  assert.equal(frames.length, 0);
  t.mock.timers.tick(1);
  paint(2);
  const bad = start();
  bad.sent({ id: 3, subscribe: { topic: "chat", station: "ws/maple", session: "a" } });
  bad.received({ id: 3, error: "deleted" });
  paint(3);
  let count = 3;
  for (const result of [{ ok: null }, { error: "invalid" }, { ok: { opens: "login" } }]) {
    const view = start();
    view.sent({ id: 4, subscribe: { topic: "chats" } });
    view.received({ id: 4, value: [] });
    assert.equal(frames.length, 0);
    view.sent({ id: 5, call: "link.parse" });
    view.received({ id: 5, ...result });
    paint(++count);
  }
});

test("an idle browser cannot time out a link while JSPI suspends the frame opening it", { skip: !hasPionJSPI() }, async t => {
  const { start, paint, frames } = directView(t);
  const pending = Promise.withResolvers<WebAssembly.Module>();
  const draw = Promise.withResolvers<void>();
  const imports = { pion_rt: { once(x: number) { return x; } } };
  const split = await instantiateSplitWasm(hot(), imports, js, () => pending.promise);
  const page = pageEntries({ imports, rawFree() {} }, { enter: (fn, ...args) => fn(...args), dead: () => null }, {
    stop() {}, requestFrame() { draw.resolve(); }, setIdlePrewarm() {},
  }, split, () => assert.fail("unexpected failure"));
  const view = start(page.deferIfBusy);
  const chat = { station: "ws/maple", session: "a" };
  view.sent({ id: 1, call: "link.parse" });
  view.received({ id: 1, ok: { opens: "item", workspace: "ws", station: "maple", session: "a" } });
  const frame = page.exports.web_frame as Function;
  frame(1);
  frame(2);
  t.mock.timers.tick(3000);
  paint(0);
  pending.resolve(new WebAssembly.Module(cold));
  await draw.promise;
  view.sent({ id: 2, subscribe: { topic: "chat", ...chat } });
  t.mock.timers.tick(28000);
  assert.equal(frames.length, 0);
  view.sent({ call: "client.focus", params: { chat: { ...chat, end: true } } });
  paint(1);
});

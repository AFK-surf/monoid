import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { warmAfterView } from "../web/src/app/warm-core.ts";
import { CoreWasmError, instantiateSplitCore } from "../web/src/core/core-split.ts";
import { loadCorePart } from "../web/src/core/pion-worker.ts";
import { hasPionJSPI, type JSPI } from "../web/src/core/pion-host.ts";
import { appFile, coreWasmName } from "../web/src/core/wasm-assets.ts";

// Binaryen 134's ABI in miniature. run(x) calls the host once, then calls table[0].
// The cold module imports that table and replaces the placeholder with x => x + 1.
const js = WebAssembly as unknown as JSPI;
const magic = [0, 97, 115, 109, 1, 0, 0, 0];
const name = (s: string) => [s.length, ...new TextEncoder().encode(s)];
const section = (id: number, body: number[]) => [id, body.length, ...body];
const type = section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]);
const table = name("__indirect_function_table");
const fill = section(9, [1, 0, 0x41, 0, 0x0b, 1, 0]);
const hot = (slot = "0") => new WebAssembly.Module(new Uint8Array([
  ...magic, ...type,
  ...section(2, [2, ...name("deferred.deferred"), ...name(slot), 0, 0, ...name("pion_rt"), ...name("once"), 0, 0]),
  ...section(3, [1, 0]), ...section(4, [1, 0x70, 0, 1]),
  ...section(7, [2, ...table, 1, 0, ...name("run"), 0, 2]), ...fill,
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
  const run = (version: string) => spawnSync("sh", [script, dir, "--instrument", join(dir, "out.wasm")], {
    env: { ...process.env, WASM_SPLIT: split, VERSION: "wasm-split version " + version }, encoding: "utf8",
  });
  for (const version of ["134", "134 (version_134.a)"]) {
    const result = run(version);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--instrument/);
  }
  for (const version of ["125", "1340", "134beta"]) assert.equal(run(version).status, 1);
});

test("only a complete split package and JSPI select the hot core", t => {
  const globals = globalThis as Record<string, unknown>;
  const hashes: Record<string, string> = { "core.wasm": "a".repeat(64) };
  globals.__APP_WASM_HASHES__ = hashes;
  t.after(() => { delete globals.__APP_WASM_HASHES__; });
  assert.equal(coreWasmName(true), "core.wasm");
  hashes["core.hot.wasm"] = "b".repeat(64);
  hashes["core.cold.wasm"] = "short";
  assert.equal(coreWasmName(true), "core.wasm");
  hashes["core.cold.wasm"] = "c".repeat(64);
  assert.equal(appFile(coreWasmName(false), "v1"), "/mbui/core.wasm?b=v1&h=" + "a".repeat(64));
  assert.equal(appFile(coreWasmName(true), "v1"), "/mbui/core.hot.wasm?b=v1&h=" + "b".repeat(64));
  assert.equal(appFile("core.cold.wasm", "v1"), "/mbui/core.cold.wasm?b=v1&h=" + "c".repeat(64));
});

test("the worker trusts matching bytes across builds even if they cannot be cached", async () => {
  const load = (body: number[] | Uint8Array, cache: string, status = 200) =>
    loadCorePart(url, { fetch: async () => new Response(new Uint8Array(body), { status, headers: { "cache-control": cache } }) });
  assert.ok(await load(cold, "public, immutable") instanceof WebAssembly.Module);
  assert.ok(await load(cold, "private, no-store") instanceof WebAssembly.Module);
  await assert.rejects(load(magic, "no-store"), CoreWasmError);
  await assert.rejects(load(magic, "immutable"), CoreWasmError);
  await assert.rejects(load(cold, "no-store", 404), CoreWasmError);
});

test("only a rejected part bypasses both caches on the next load, until it verifies", async t => {
  const globals = globalThis as Record<string, unknown>;
  const original = Object.getOwnPropertyDescriptor(globals, "caches");
  const failed = new Set<string>();
  const markers = {
    match: (key: string) => failed.has(key) ? new Response(null) : undefined,
    open: () => ({ put: (key: string) => failed.add(key), delete: (key: string) => failed.delete(key) }),
  };
  Object.defineProperty(globals, "caches", { value: markers, configurable: true });
  t.after(() => { if (original) Object.defineProperty(globals, "caches", original); else delete globals.caches; });
  const modes: (RequestCache | undefined)[] = [];
  const load = (part: string, body: number[] | Uint8Array) => loadCorePart(part, {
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

for (const phase of ["demand", "overlap", "idle"]) {
  test(`the first call resumes once and shares one cold install (${phase})`, { skip: !hasPionJSPI() }, async () => {
    const entered: number[] = [];
    const imports = { pion_rt: { once(x: number) { entered.push(x); return x; } } };
    const pending = Promise.withResolvers<WebAssembly.Module>();
    let loads = 0;
    const { instance, warm } = await instantiateSplitCore(hot(), imports, js, () => { loads++; return pending.promise; });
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

test("a missed idle fetch can retry on demand, but a wrong module never resumes the entry", { skip: !hasPionJSPI() }, async () => {
  let calls = 0;
  const imports = { pion_rt: { once: (x: number) => x } };
  const { instance, warm } = await instantiateSplitCore(hot(), imports, js, () => loadCorePart(url, {
    fetch: async () => {
      if (++calls === 1) throw new TypeError("offline");
      return new Response(cold);
    },
  }, { delays: [0] }));
  await warm();
  assert.equal(await js.promising(instance.exports.run as (x: number) => number)(7), 8);
  assert.equal(calls, 2);
  const wrong = async () => new WebAssembly.Module(new Uint8Array(magic));
  await assert.rejects(instantiateSplitCore(hot("other"), imports, js, wrong), CoreWasmError);
  const broken = await instantiateSplitCore(hot(), imports, js, wrong);
  await assert.rejects(js.promising(broken.instance.exports.run as (x: number) => number)(7), CoreWasmError);
});

test("a bad idle response fails only the first real call, without downloading it twice", { skip: !hasPionJSPI() }, async () => {
  let loads = 0, calls = 0;
  const imports = { pion_rt: { once(x: number) { calls++; return x; } } };
  const { instance, warm } = await instantiateSplitCore(hot(), imports, js, async () => {
    loads++;
    throw new CoreWasmError("wrong digest");
  });
  await warm();
  assert.equal(calls, 0);
  await assert.rejects(js.promising(instance.exports.run as (x: number) => number)(7), CoreWasmError);
  assert.equal(calls, 1);
  assert.equal(loads, 1);
});

test("idle prefetch waits for the visible ground and the list's paint, even when the worker answers late", t => {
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
  let calls = 0;
  for (const order of ["reply first", "visible first", "no list"]) {
    const view = warmAfterView(() => { calls++; });
    if (order !== "no list") view.sent({ id: 8, subscribe: { topic: "chats" } });
    if (order === "reply first") view.received(8);
    assert.equal(frames.length, 0);
    view.visible();
    view.received(10);
    t.mock.timers.runAll();
    if (order === "visible first") {
      assert.equal(frames.length, 0);
      view.received(8);
    }
    view.received(8);
    frames.shift()!(0);
    assert.equal(idle.length, 0);
    frames.shift()!(1);
    idle.shift()!();
    assert.equal(frames.length + idle.length, 0);
  }
  assert.equal(calls, 3);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { checkShutdown } from "../web/src/core/pion-directory.ts";
import type { loadAsyncPionCore } from "../web/src/core/pion-host.ts";

const host = readFileSync(new URL("../web/src/core/pion-host.ts", import.meta.url), "utf8");
const source = stripTypeScriptTypes(host.replace(/^import .*$/gm, "").replaceAll("export ", ""));

// Isolate the mock JSPI exports from Node's WebAssembly and control each suspension without timers.
async function fixture(globals: Record<string, unknown> = {}) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const log: string[] = [], waits: bigint[] = [], traps: unknown[] = [];
  let ptr = 8n, now = 0;
  const api = {
    pion_ptr_alloc(n: bigint) { const p = ptr; ptr += n; return p },
    pion_ptr_free() {}, pion_rc_inc() {}, pion_rc_dec() {},
  };
  const imports = api as typeof api & { mb_core_queued_word(): bigint; mb_core_open_waiting(): bigint; mb_core_taken_wait_ms(): bigint };
  const hooks = { send: async () => {}, wake: async () => {} };
  const exports = {
    memory,
    pion_core_runtime_start() { log.push("start"); return 1 },
    async pion_core_runtime_send(p: bigint, n: bigint) {
      log.push(new TextDecoder().decode(new Uint8Array(memory.buffer, Number(p), Number(n))));
      waits.push(imports.mb_core_taken_wait_ms());
      await hooks.send();
    },
    async pion_core_runtime_on_wake() {
      log.push("wake");
      assert.equal(imports.mb_core_taken_wait_ms(), 0n);
      await hooks.wake();
      return 7n;
    },
    pion_core_runtime_stop() { log.push("stop") },
  };
  const load: typeof loadAsyncPionCore = runInNewContext(source + "\nloadAsyncPionCore", {
    ...globals, TextEncoder, TextDecoder, Promise, checkShutdown, pionCapabilities: () => ({}),
    Date: { now: () => 100 }, performance: { now: () => now },
    WebAssembly: {
      RuntimeError: WebAssembly.RuntimeError, Module: { imports: () => [] },
      instantiate: async () => ({ exports }), Suspending: class {}, promising: (fn: Function) => fn,
    },
  });
  const core = await load({} as WebAssembly.Module, () => ({ imports: { pion_rt: api }, bindExports() {} }),
    () => {}, () => ({}), error => traps.push(error));
  const word = Number(imports.mb_core_queued_word());
  const waiting = () => new DataView(memory.buffer).getBigInt64(word, true);
  await core.start("", "", false);
  log.length = 0;
  return { core, log, waits, waiting, hooks, traps, advance: (ms: number) => now += ms, taken: imports.mb_core_taken_wait_ms, opening: imports.mb_core_open_waiting };
}

const sub = (id: number, topic = "chat", from?: number) => JSON.stringify({ id, subscribe: { topic }, from });
const win = (id: number) => JSON.stringify({ id, call: "chat.window", params: {} });
const prefs = (params: unknown) => JSON.stringify({ id: 4, call: "prefs.set", params });
const stations = sub(1, "stations"), jobs = sub(2, "chatJobs");

test("a suspended wake admits a second wake after eight sends and coalesces callers", async () => {
  const { core, hooks, log, waiting } = await fixture();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  hooks.wake = () => { entered.resolve(); return resume.promise };
  const first = core.onWake();
  await entered.promise;
  const next = core.onWake();
  assert.notEqual(first, next);
  const messages = Array.from({ length: 10 }, (_, i) => String(i));
  const sends = messages.map(m => core.send(m));
  assert.equal(core.onWake(), next);
  assert.equal(waiting(), 10n);
  assert.deepEqual(log, ["wake"]);
  resume.resolve();
  await Promise.all(sends);
  assert.equal(await first, 7n);
  assert.equal(await next, 7n);
  assert.deepEqual(log, ["wake", ...messages.slice(0, 8), "wake", "8", "9"]);
  assert.equal(waiting(), 0n);
});

test("only chats being opened are counted as such, until each is taken", async () => {
  const { core, hooks, waiting, opening } = await fixture();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  hooks.wake = () => { entered.resolve(); return resume.promise };
  const wake = core.onWake();
  await entered.promise;
  const typed = JSON.stringify({ id: 9, call: "composer.put", params: {} });
  const sends = [core.send(stations), core.send(typed), core.send(win(3))];
  assert.equal(opening(), 0n);
  sends.push(core.send(sub(4)), core.send(sub(5), new Uint8Array([1])), core.send(sub(6)));
  assert.equal(opening(), 2n);
  assert.equal(waiting(), 6n);
  const counts: bigint[] = [];
  hooks.send = async () => { counts.push(opening()) };
  resume.resolve();
  await Promise.all([wake, ...sends]);
  assert.equal(counts[0], 2n);
  assert.equal(counts.at(-1), 0n);
  assert.equal(opening(), 0n);
});

test("send completions share a wake and each reordered send reports its own queue time", async () => {
  const { core, log, waiting, advance, waits, taken } = await fixture();
  const a = core.send(stations, undefined, 75).then(core.onWake);
  advance(6);
  const b = core.send(sub(2)).then(core.onWake);
  advance(3);
  assert.equal(waiting(), 2n);
  assert.deepEqual(await Promise.all([a, b]), [7n, 7n]);
  assert.deepEqual(log, [sub(2), stations, "wake"]);
  assert.deepEqual(waits, [3n, 34n]);
  assert.equal(taken(), 0n);
});

test("each window and chat pair passes the same background work at most four times", async () => {
  const { core, log } = await fixture();
  const background = [stations, jobs, '{"id":3,"call":"inbox.keep"}', prefs({ fill: false, barsBy: {}, screenGamepadMouse: "on" })];
  const pairs = [10, 20, 30, 40, 50].flatMap(id => [win(id), sub(id + 1)]);
  await Promise.all([...background, ...pairs].map(m => core.send(m)));
  assert.deepEqual(log, [...pairs.slice(0, 8), ...background, ...pairs.slice(8)]);
});

test("a window moves only with its immediate chat and both must clear every dependency", async () => {
  const { core, log } = await fixture();
  for (const messages of [
    [stations, win(3)], [stations, win(3), jobs, sub(4)], [stations, sub(1)], [stations, sub(3, "chat", 1)],
    [sub(1, "stations", 3), sub(3)], [stations, win(1), sub(4)], [sub(1, "stations", 3), win(3), sub(4)],
    [stations, win(3), sub(1)], [stations, win(3), sub(4, "chat", 1)], [stations, win(3), sub(3)],
    [stations, win(3), sub(4, "chat", 3)],
  ]) {
    log.length = 0;
    await Promise.all(messages.map(m => core.send(m)));
    assert.deepEqual(log, messages[2] === jobs ? [stations, win(3), sub(4), jobs] : messages);
  }
});

test("only the safe suffix can move past a barrier", async () => {
  const { core, log } = await fixture();
  const other = { subscribe: { topic: "other" } };
  for (const value of [
    { id: 3, call: "migrate", params: { accounts: [] } },
    "", "{", '{"subscribe":', "null", "[]", [other], other, { ...other, id: -1 }, { ...other, id: 0.5 },
    { ...other, id: 2 ** 53 }, { ...other, id: "3" }, { ...other, id: 3, from: null }, { ...other, id: 3, from: -1 },
    { ...other, id: 3, cancel: false }, { ...other, id: 3, unsubscribe: null }, { ...other, id: 3, call: "inbox.keep" },
    { id: 3, subscribe: { topic: "" } }, { id: 3, subscribe: [] }, { id: 3, subscribe: { topic: 1 } },
    { id: 3, call: "chat.window", params: [] }, { id: 3, call: "inbox.keep", from: 1 }, { id: 3, call: "send" },
    { ...other, id: 3, padding: "a".repeat(4096) }, prefs({}), prefs({ fill: true }), prefs({ appearance: {}, fill: 1 }),
    prefs({ appearance: {}, chatTabs: [] }), prefs({ fonts: "a\nb" }), prefs({ language: "en" }),
    '{"id":4,"call":"prefs.set","params":{"fonts":1,"fonts":2}}', '{"id":3,"id":4,"call":"inbox.keep"}',
  ]) {
    const barrier = typeof value === "string" ? value : JSON.stringify(value);
    log.length = 0;
    await Promise.all([stations, barrier, jobs, win(5), sub(6)].map(m => core.send(m)));
    assert.deepEqual(log, [stations, barrier, win(5), sub(6), jobs]);
  }
  for (const bytes of [new Uint8Array(), Uint8Array.of(1)]) {
    log.length = 0;
    await Promise.all([core.send(stations), core.send(jobs, bytes), core.send(sub(3))]);
    assert.deepEqual(log, [stations, jobs, sub(3)]);
  }
});

test("a trap drains sends, clears the queued word and settles the pending wake", async () => {
  const { core, log, hooks, waiting, taken, traps } = await fixture();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  hooks.send = () => { entered.resolve(); return resume.promise };
  const first = core.send("first");
  await entered.promise;
  const wake = core.onWake();
  const sends = Promise.allSettled([first, core.send(stations), core.send(sub(3))]);
  assert.equal(waiting(), 2n);
  const error = new Error("trap");
  resume.reject(error);
  assert.deepEqual(await sends, Array(3).fill({ status: "rejected", reason: error }));
  assert.equal(await wake, -1n);
  await assert.rejects(core.send("later"), error);
  assert.equal(await core.onWake(), -1n);
  assert.deepEqual(traps, [error]);
  assert.deepEqual(log, ["first"]);
  assert.equal(waiting(), 0n);
  assert.equal(taken(), 0n);
});

test("stop follows queued sends and invalidates old wakes across restart", async () => {
  const { core, log } = await fixture();
  const old = core.onWake, send = core.send(stations), pending = old(), stop = core.stop();
  assert.equal(core.stop(), stop);
  assert.equal(core.onWake(), pending);
  await Promise.all([send, stop]);
  assert.equal(await pending, -1n);
  await core.start("", "", false);
  assert.equal(await old(), -1n);
  assert.equal(await core.onWake(), 7n);
  assert.deepEqual(log, [stations, "stop", "start", "wake"]);
});

test("a page send runs between the first two of ten microtask-chained wakes", async () => {
  const { core, log, hooks } = await fixture({ MessageChannel });
  const page = new MessageChannel();
  const sent = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
  page.port1.onmessage = () => {
    page.port1.close();
    page.port2.close();
    sent.resolve(core.send(sub(99)));
  };
  let steps = 0;
  hooks.wake = async () => {
    if (++steps === 1) page.port2.postMessage(0);
    if (steps < 10) queueMicrotask(() => void core.onWake());
    else finished.resolve();
  };
  await core.onWake();
  await Promise.all([sent.promise, finished.promise]);
  assert.deepEqual(log, ["wake", sub(99), ...Array(9).fill("wake")]);
});

test("stop during a yielded turn closes both ports and allows a fresh wake after restart", async () => {
  const closed: Promise<void>[] = [];
  const incoming = Promise.withResolvers<void>();
  class ObservedChannel extends MessageChannel {
    constructor() {
      super();
      for (const port of [this.port1, this.port2]) {
        closed.push(new Promise(resolve => port.addEventListener("close", () => resolve(), { once: true })));
      }
      incoming.resolve();
    }
  }
  const { core, log, hooks } = await fixture({ MessageChannel: ObservedChannel });
  const next = Promise.withResolvers<bigint>();
  hooks.wake = async () => { queueMicrotask(() => next.resolve(core.onWake())); };
  const first = core.onWake();
  await incoming.promise;
  await core.stop();
  assert.equal(await first, 7n);
  assert.equal(await next.promise, -1n);
  await Promise.all(closed);
  assert.equal(closed.length, 2);
  hooks.wake = async () => {};
  await core.start("", "", false);
  assert.equal(await core.onWake(), 7n);
  assert.deepEqual(log, ["wake", "stop", "start", "wake"]);
});

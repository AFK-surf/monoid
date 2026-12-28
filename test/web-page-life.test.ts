import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test, { type TestContext } from "node:test";
import { createContext, runInContext } from "node:vm";
import { bootApp, bootCore, bootIsTerminal } from "../web/src/app/boot.ts";
import { ClientErrors, fatalText, isNoise, thrownText, WEB_FATAL } from "../web/src/app/client-error.ts";
import { CoreWorker } from "../web/src/app/core-worker.ts";
import { DriveHeld, prepareCoreMessage } from "../web/src/app/drive-held.ts";
import { createHostBackendTracker } from "../web/src/app/host-backend.ts";
import { pageLife } from "../web/src/app/page-life.ts";
import { connectCore } from "../web/src/core/client.ts";

// Run the app's worker setup through its first start, before the host loads.
const core = readFileSync(new URL("../web/src/app/core.ts", import.meta.url), "utf8");
const worker = readFileSync(new URL("../web/src/app/boot-worker.ts", import.meta.url), "utf8");
const preload = stripTypeScriptTypes(worker.replace(/^import .*$/gm, "").replaceAll("export ", "")
  .replaceAll("import.meta.url", JSON.stringify(import.meta.url)));
const setup = stripTypeScriptTypes(core.slice(0, core.indexOf("\nstartWorker();") + "\nstartWorker();".length)
  .replace(/^import .*$/gm, ""));

type EarlyWorker = { onmessage(data: unknown): void; onerror(event: { message: string }): void; ready(): void };
function page(heldFile: (id: number) => Blob | null = () => null, beforeStart?: (worker: EarlyWorker) => void) {
  const window = new EventTarget(), document = new EventTarget();
  const events: unknown[] = [];
  const workers: Worker[] = [];
  let fail = false;
  class Worker {
    ready!: () => void;
    onmessage!: (data: unknown) => void;
    onerror!: (event: { message: string }) => void;
    constructor() {
      if (fail) throw new Error("worker unavailable");
      workers.push(this);
    }
    postMessage(message: unknown) { events.push(structuredClone(message)); }
    terminate() { events.push("terminate"); }
  }
  const host = {
    heldFile,
    post(_channel: string, json: string, bytes?: Uint8Array) {
      events.push(JSON.parse(json));
      if (bytes) events.push(bytes);
    },
  };
  const context = createContext({
    BUILT_AT: 1, BETA: false, Error, URL, navigator: {}, document, Worker, CoreWorker, pageLife,
    addEventListener: window.addEventListener.bind(window), installWebReports() {}, handedOn: () => [],
    ClientErrors, fatalText, isNoise, thrownText, WEB_FATAL, createHostBackendTracker, bootApp, bootCore, bootIsTerminal, bootFailed() {},
    prepareCoreMessage, queueMicrotask, AbortController, Uint8Array, bootChannelDone: () => events.push("ready"),
    DriveHeld: class extends DriveHeld { override clear() { super.clear(); events.push("clear"); } },
    ScreenPeripherals: class { stop() { events.push("stop"); } fromCore() {} fromApp() {} },
    ReferralClaimer: class {
      reset() { events.push("reset"); }
      heard() { return false; }
      want() { events.push("claim"); }
    },
    workerPage(worker: Worker, receive: (data: unknown) => void, _progress: unknown, ready: () => void) {
      worker.onmessage = receive;
      worker.ready = ready;
      return worker;
    },
    __mbhost: beforeStart ? undefined : host,
  });
  runInContext(preload, context);
  if (beforeStart) {
    // Retrying the import must reuse the first worker.
    runInContext("preloadWorker(); preloadWorker();", context);
    beforeStart(workers[0]!);
  }
  const app = runInContext(setup + "\nglobalThis.__mbcore", context);
  events.length = 0;
  return {
    workers, events, app, fail: () => { fail = true; },
    loadHost() { context.__mbhost = host; runInContext("flushCorePosts()", context); },
    isReady: () => runInContext("cores.isReady", context),
    hide: (persisted = true) => window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted })),
    show: (persisted = true) => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted })),
    freeze: () => document.dispatchEvent(new Event("freeze")), resume: () => document.dispatchEvent(new Event("resume")),
    hidden: () => document.dispatchEvent(new Event("visibilitychange")),
  };
}

test("a failed import, pagehide or freeze releases a worker that core.ts has not taken", () => {
  const window = new EventTarget(), document = new EventTarget();
  let stopped = 0;
  const context = createContext({
    BUILT_AT: 1, BETA: false, URL, AbortController, document, addEventListener: window.addEventListener.bind(window),
    Worker: class { terminate() { stopped++; } }, workerPage: (worker: unknown) => worker,
  });
  const boot = runInContext(preload + "\n({ preloadWorker, cancelWorkerPreload })", context);
  boot.preloadWorker();
  boot.cancelWorkerPreload();
  boot.cancelWorkerPreload();
  assert.equal(stopped, 1);
  boot.preloadWorker();
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(stopped, 2);
  boot.preloadWorker();
  document.dispatchEvent(new Event("freeze"));
  assert.equal(stopped, 3);
});

function browserValue(t: TestContext, name: string, value: unknown) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, name, prior);
    else Reflect.deleteProperty(globalThis, name);
  });
}

function tabStorage(t: TestContext) {
  const entries = new Map<string, string>();
  browserValue(t, "sessionStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  return entries;
}

test("only a healthy worker gets the last terminal split fault, once, after ready", async t => {
  const entries = tabStorage(t);
  const p = page();
  const first = p.workers[0]!;
  const fault = (message: string) => ({ fault: { name: "WasmSplit", message, stack: "private" } });
  const call = (message: string, id: number) => ({ id, call: "client.error", params: { source: "wasm_split", message } });
  first.ready();
  first.onmessage(fault("core.cold.idle.digest"));
  first.onmessage(fault("core.cold.idle.digest https://app.example/private"));
  first.onmessage(fault("core.cold.demand.digest"));
  assert.deepEqual(p.events, ["ready", call("core.cold.idle.digest", 2 ** 31 + 1)]);
  assert.deepEqual([...entries.values()], ["core.cold.demand.digest"]);
  first.onmessage({ fatal: "failed" });
  p.app.start();
  first.onmessage(fault("core.hot.demand.link"));
  first.ready();
  assert.deepEqual([...entries.values()], ["core.cold.demand.digest"]);
  p.events.length = 0;
  p.workers[1]!.ready();
  p.workers[1]!.ready();
  const ready = ["ready", call("core.cold.demand.digest", 2 ** 31 + 2), "ready"];
  assert.deepEqual(p.events, ready);
  await Promise.resolve();
  assert.deepEqual(p.events, [...ready, "claim"]);
  assert.equal(entries.size, 0);
});

test("a lightweight page also waits for the replacement worker before reporting a hot failure", t => {
  const entries = tabStorage(t);
  const events = new EventTarget();
  const reports: unknown[] = [];
  let worker: TabWorker;
  class TabWorker {
    constructor() { worker = this; }
    onmessage!: (event: { data: unknown }) => void;
    postMessage({ withBytes }: { withBytes?: { call?: string; params?: unknown } }) {
      if (withBytes?.call === "client.error") reports.push(withBytes.params);
    }
    terminate() {}
  }
  browserValue(t, "document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true }));
  browserValue(t, "addEventListener", events.addEventListener.bind(events));
  browserValue(t, "Worker", TabWorker);
  const failed = connectCore();
  worker!.onmessage({ data: { fault: { name: "WasmSplit", message: "core.hot.demand.compile" } } });
  failed.close();
  const healthy = connectCore();
  assert.deepEqual([...entries.values()], ["core.hot.demand.compile"]);
  assert.deepEqual(reports, []);
  worker!.onmessage({ data: { coreReady: true } });
  worker!.onmessage({ data: { coreReady: true } });
  assert.deepEqual(reports, [{ source: "wasm_split", message: "core.hot.demand.compile" }]);
  assert.equal(entries.size, 0);
  healthy.close();
});

test("the same worker delivers early auth, readiness and bytes before live messages reach the host", async () => {
  const auth = { id: 0, auth: { account: "one" } };
  const bytes = Uint8Array.of(1, 2);
  const p = page(undefined, (w) => {
    w.onmessage(auth);
    w.ready();
    w.onmessage({ id: 1, bytes });
  });
  assert.equal(p.workers.length, 1);
  await Promise.resolve();
  assert.equal(p.isReady(), true);
  assert.deepEqual(p.events, ["ready"]);
  p.workers[0]!.onmessage({ id: 2 });
  p.loadHost();
  p.workers[0]!.onmessage({ id: 3 });
  assert.deepEqual(p.events, ["ready", auth, { id: 1 }, bytes, { id: 2 }, { id: 3 }]);
  await Promise.resolve();
  assert.equal(p.events.at(-1), "claim");
  p.freeze();
  assert.deepEqual(p.events.slice(-2), ["stop", "terminate"]);
});

for (const failure of ["fatal", "error"]) {
  test(`an early worker ${failure} reaches the host in order and lets the app restart`, async () => {
    const p = page(undefined, (w) => {
      w.onmessage({ auth: true });
      w.ready();
      if (failure === "error") w.onerror({ message: "failed" });
      else w.onmessage({ fatal: "failed" });
    });
    await Promise.resolve();
    assert.equal(p.isReady(), false);
    p.loadHost();
    await Promise.resolve();
    assert.deepEqual(p.events, ["ready", "terminate", { auth: true }, { fatal: "failed" }]);
    p.app.start();
    assert.equal(p.workers.length, 2);
  });
}

for (const order of ["freeze", "cache", "resume first", "pageshow first"]) {
  test(`the app releases its worker and joins once when the page returns (${order})`, () => {
    const p = page();
    const old = p.workers[0]!;
    p.hidden();
    p.show();
    assert.deepEqual(p.events, []);
    if (order === "freeze" || order === "resume first") p.freeze();
    if (order !== "freeze") p.hide();
    if (order === "pageshow first") p.freeze();
    assert.deepEqual(p.events, ["stop", "terminate"]);
    p.app.start();
    p.show(false);
    if (order === "resume first") p.resume();
    if (order === "pageshow first") p.show();
    assert.equal(p.workers.length, 1);
    if (order === "freeze" || order === "pageshow first") p.resume();
    else p.show();
    p.resume();
    p.show();
    old.onerror({ message: "late" });
    old.onmessage({ fatal: "late" });
    old.onmessage({ rejoin: true });
    assert.equal(p.workers.length, 2);
    const { rejoinId } = (p.events as unknown[])[3] as { rejoinId: string };
    assert.ok(typeof rejoinId === "string" && rejoinId.length > 0);
    assert.deepEqual(p.events, ["stop", "terminate", "reset", { rejoin: true, rejoinId }, { join: true, rejoinId }]);
  });
}

test("ordinary navigation keeps the app's goodbye and does not restart the worker", () => {
  const p = page();
  p.hide(false);
  p.show(false);
  assert.deepEqual(p.events, ["stop", { bye: true }]);
  assert.equal(p.workers.length, 1);
});

test("a drive upload can retry with the same file after another tab takes the core lock", async () => {
  const files = new Map([[7, new Blob(["abc"])]]);
  const p = page((id) => {
    const file = files.get(id) ?? null;
    files.delete(id);
    return file;
  });
  const blob = { hostFile: 7, size: 3, type: "" };
  const part = { call: "drive.upload.part", params: { blob, offset: 0, length: 1 } };
  p.app.send(JSON.stringify({ id: 1, ...part }), null);
  assert.equal(files.size, 0);
  p.workers[0]!.onmessage({ fatal: "core lock taken by another tab" });
  // core.pion's restart stops and starts the worker together. The person retries later.
  p.app.stop();
  p.app.start();
  await Promise.resolve();
  assert.equal(p.workers.length, 2);
  const retry = { id: 2, ...part };
  p.app.send(JSON.stringify(retry), null);
  const sent = p.events.at(-1) as { withBytes: unknown; pickedFiles: [number, Blob][] };
  assert.deepEqual(sent.withBytes, retry);
  assert.equal(await sent.pickedFiles[0]![1].text(), "abc");
  p.app.send(JSON.stringify({ id: 3, call: "drive.upload.release", params: { blob } }), null);
  p.app.send(JSON.stringify({ id: 4, ...part }), null);
  assert.deepEqual(p.events.at(-1), { id: 4, call: part.call, params: { offset: 0, length: 1 } });
});

test("stopping after a worker failure releases held uploads if no replacement starts", async () => {
  const p = page();
  p.workers[0]!.onmessage({ fatal: "core lock taken by another tab" });
  p.app.stop();
  await Promise.resolve();
  assert.ok(p.events.includes("clear"));
});

test("a failed restart tells the app once and a stop during suspension cancels restart", () => {
  const p = page();
  p.freeze();
  p.fail();
  p.resume();
  p.resume();
  assert.deepEqual(p.events, ["stop", "terminate", { fatal: "worker unavailable" }]);
  const stopped = page();
  stopped.hide();
  stopped.app.stop();
  stopped.show();
  assert.equal(stopped.workers.length, 1);
  assert.ok(stopped.events.includes("clear"));
  assert.ok(!stopped.events.some((event) => typeof event === "object"));
});

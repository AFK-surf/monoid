import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { ClientErrors, fatalText, isNoise, thrownText, WEB_FATAL } from "../web/src/app/client-error.ts";
import { CoreWorker } from "../web/src/app/core-worker.ts";
import { DriveHeld, prepareCoreMessage } from "../web/src/app/drive-held.ts";
import { createHostBackendTracker } from "../web/src/app/host-backend.ts";
import { pageLife } from "../web/src/app/page-life.ts";

// Run the app's worker setup through its first start, before the host loads.
const core = readFileSync(new URL("../web/src/app/core.ts", import.meta.url), "utf8");
const setup = stripTypeScriptTypes(core.slice(0, core.indexOf("\nstartWorker();") + "\nstartWorker();".length)
  .replace(/^import .*$/gm, "").replaceAll("import.meta.url", JSON.stringify(import.meta.url)));

function page(heldFile: (id: number) => Blob | null = () => null) {
  const window = new EventTarget(), document = new EventTarget();
  const events: unknown[] = [];
  const workers: Worker[] = [];
  let fail = false;
  class Worker {
    onmessage!: (data: unknown) => void;
    onerror!: (event: { message: string }) => void;
    constructor() {
      if (fail) throw new Error("worker unavailable");
      workers.push(this);
    }
    postMessage(message: unknown) { events.push(structuredClone(message)); }
    terminate() { events.push("terminate"); }
  }
  const app = runInNewContext(setup + "\nglobalThis.__mbcore", {
    BUILT_AT: 1, BETA: false, Error, URL, navigator: {}, document, Worker, CoreWorker, pageLife,
    addEventListener: window.addEventListener.bind(window), installWebReports() {}, handedOn: () => [],
    ClientErrors, fatalText, isNoise, thrownText, WEB_FATAL, createHostBackendTracker, bootFailed() {},
    prepareCoreMessage, queueMicrotask,
    DriveHeld: class extends DriveHeld { override clear() { super.clear(); events.push("clear"); } },
    ScreenPeripherals: class { stop() { events.push("stop"); } fromCore() {} fromApp() {} },
    ReferralClaimer: class { reset() { events.push("reset"); } heard() { return false; } },
    workerPage(worker: Worker, receive: (data: unknown) => void) { worker.onmessage = receive; return worker; },
    __mbhost: { heldFile, post(_channel: string, json: string) { events.push(JSON.parse(json)); } },
  });
  events.length = 0;
  return {
    workers, events, app, fail: () => { fail = true; },
    hide: (persisted = true) => window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted })),
    show: (persisted = true) => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted })),
    freeze: () => document.dispatchEvent(new Event("freeze")), resume: () => document.dispatchEvent(new Event("resume")),
    hidden: () => document.dispatchEvent(new Event("visibilitychange")),
  };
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

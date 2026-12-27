import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

function page() {
  const window = new EventTarget(), document = new EventTarget();
  const channels: Channel[] = [];
  class Channel {
    name: string;
    replies: unknown[] = [];
    closed = false;
    onmessage?: (event: { data: unknown }) => void;
    constructor(name: string) { this.name = name; channels.push(this); }
    postMessage(data: unknown) { this.replies.push(structuredClone(data)); }
    close() { this.closed = true; }
  }
  const received: unknown[] = [], sent: unknown[] = [], progress: [number, number | undefined][] = [];
  const ready: number[] = [];
  const worker = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage: (data: unknown) => sent.push(data), terminate() {},
  };
  const source = readFileSync(new URL("../web/src/core/worker-page.ts", import.meta.url), "utf8");
  const port = runInNewContext(stripTypeScriptTypes(source.replace(/^import .*$/gm, "").replaceAll("export ", ""))
    + "\nworkerPage(worker, receive, onProgress, onReady)", {
    worker, receive: (data: unknown) => received.push(data),
    onProgress: (loaded: number, total?: number) => progress.push([loaded, total]),
    onReady: () => ready.push(received.length),
    Date: { now: () => 1010 }, BUILT_AT: 7, BroadcastChannel: Channel, document,
    addEventListener: window.addEventListener.bind(window), AbortController,
  });
  return {
    port, sent, received, progress, ready, channels, say: (data: unknown) => worker.onmessage?.({ data }),
    hide: () => window.dispatchEvent(new Event("pagehide")), show: () => window.dispatchEvent(new Event("pageshow")),
    freeze: () => document.dispatchEvent(new Event("freeze")), resume: () => document.dispatchEvent(new Event("resume")),
  };
}

test("the idle request stays off the app's message channel and stops with its worker", () => {
  const p = page();
  p.port.warmCore();
  p.say({ fatal: "core-wasm" });
  p.port.warmCore();
  assert.deepEqual(structuredClone(p.sent), [{ warmCore: true }]);
  assert.deepEqual(p.received, [{ fatal: "core-wasm" }]);
});

test("the worker's page answers only the small probe and keeps internal messages out of the app", () => {
  const p = page();
  p.port.postMessage({ join: true });
  assert.deepEqual(p.sent, [{ join: true }]);
  assert.equal(p.channels.length, 0);
  p.say({ coreHolder: "mine" });
  const channel = p.channels[0]!;
  assert.equal(channel.name, "stillfail-page-7-mine");
  channel.onmessage!({ data: { reply: "other" } });
  channel.onmessage!({ data: { ask: { value: "ignored" } } });
  channel.onmessage!({ data: { ask: "once" } });
  assert.deepEqual(channel.replies, [{ reply: "once" }]);
  const message = { bytes: Uint8Array.of(1), value: 1 };
  p.say(message);
  p.say({ rejoin: true });
  assert.deepEqual(p.received, [message, { rejoin: true }]);
  assert.equal(p.received[0], message);
});

test("a page in the back/forward cache answers only after both resume and pageshow", () => {
  const p = page();
  p.hide();
  p.say({ coreHolder: "mine" });
  p.freeze();
  p.resume();
  assert.equal(p.channels.length, 0);
  p.show();
  const before = p.channels[0]!;
  const ask = before.onmessage!;
  p.freeze();
  assert.equal(before.closed, true);
  ask({ data: { ask: "stale" } });
  assert.deepEqual(before.replies, []);
  p.resume();
  p.show();
  assert.equal(p.channels.length, 2);
  p.channels[1]!.onmessage!({ data: { ask: "again" } });
  assert.deepEqual(p.channels[1]!.replies, [{ reply: "again" }]);
  p.hide();
  assert.equal(p.channels[1]!.closed, true);
});

for (const end of ["terminate", "fatal", "retired"]) {
  test(`a page cannot answer for an old worker after ${end}`, () => {
    const p = page();
    p.say({ coreHolder: "old" });
    if (end === "terminate") p.port.terminate();
    else p.say({ [end]: true });
    p.hide();
    p.show();
    p.say({ coreHolder: "late" });
    assert.equal(p.channels.length, 1);
    assert.equal(p.channels[0]!.closed, true);
    assert.deepEqual(p.received, end === "terminate" ? [] : [{ [end]: true }]);
  });
}

test("workerPage routes bootProgress to onProgress and never leaks it to receive", () => {
  const p = page();
  p.say({ bootProgress: { loaded: 1024, total: 4096 } });
  p.say({ bootProgress: { loaded: 2048 } });
  assert.deepEqual(p.progress, [[1024, 4096], [2048, undefined]]);
  assert.deepEqual(p.received, []);
});

test("workerPage reports initial core readiness and reports rejoin before it is received", () => {
  const p = page();
  p.say({ coreReady: true });
  assert.deepEqual(p.ready, [0]);
  assert.deepEqual(p.received, []);
  p.say({ auth: true });
  p.say({ rejoin: true });
  assert.deepEqual(p.ready, [0, 1]);
  assert.deepEqual(p.received, [{ auth: true }, { rejoin: true }]);
});

test("the page timestamps only core requests and keeps the payload intact", () => {
  const p = page();
  for (const control of [{ join: true }, { bye: true }]) {
    p.port.postMessage(control);
    assert.equal(p.sent.pop(), control);
  }
  const payload = Object.freeze({ id: 1, subscribe: "chat" });
  const wrapped = Object.freeze({ withBytes: payload, bytes: Uint8Array.of(7), pickedFiles: [[1, new Blob()]] });
  p.port.postMessage(payload);
  p.port.postMessage(wrapped);
  assert.deepEqual(structuredClone(p.sent), [{ withBytes: payload, sentAt: 1010 }, { ...wrapped, sentAt: 1010 }]);
});

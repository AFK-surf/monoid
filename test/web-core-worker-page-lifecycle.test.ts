import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

type ChannelOpts = {
  throwOnOpen?: (name: string) => boolean;
  throwOnClose?: boolean;
  throwOnPost?: boolean;
};

type PortLike = {
  postMessage(message: unknown): void;
  terminate(): void;
};

function makePage(opts: {
  channel?: ChannelOpts;
  onReady?: (port: PortLike) => void;
} = {}) {
  const windowTarget = new EventTarget();
  const documentTarget = new EventTarget();
  const channels: MockChannel[] = [];
  class MockChannel {
    name: string;
    replies: unknown[] = [];
    closed = false;
    closeCalls = 0;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(name: string) {
      if (opts.channel?.throwOnOpen?.(name)) throw new Error("channel open failed");
      this.name = name;
      channels.push(this);
    }
    postMessage(data: unknown) {
      if (opts.channel?.throwOnPost) throw new Error("InvalidStateError");
      this.replies.push(structuredClone(data));
    }
    close() {
      this.closeCalls++;
      this.closed = true;
      if (opts.channel?.throwOnClose) throw new Error("close failed");
    }
  }
  const received: unknown[] = [];
  const sent: unknown[] = [];
  const progress: [number, number | undefined][] = [];
  let terminated = 0;
  let portRef: PortLike | null = null;
  const worker = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: (() => {}) as ((event: unknown) => void) | null,
    postMessage(data: unknown) { sent.push(structuredClone(data)); },
    terminate() { terminated++; },
  };
  const source = readFileSync(new URL("../web/src/core/worker-page.ts", import.meta.url), "utf8");
  const port = runInNewContext(
    stripTypeScriptTypes(source.replace(/^import .*$/gm, "").replaceAll("export ", ""))
      + "\nworkerPage(worker, receive, onProgress, onReady)",
    {
      worker,
      receive: (data: unknown) => received.push(structuredClone(data)),
      onProgress: (loaded: number, total?: number) => progress.push([loaded, total]),
      onReady: () => opts.onReady?.(portRef!),
      Date: { now: () => 2020 },
      BUILT_AT: 9,
      BroadcastChannel: MockChannel,
      document: documentTarget,
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      AbortController,
    },
  ) as PortLike;
  portRef = port;
  return {
    port,
    worker,
    channels,
    received,
    sent,
    progress,
    terminated: () => terminated,
    say: (data: unknown) => worker.onmessage?.({ data }),
    hide: () => windowTarget.dispatchEvent(new Event("pagehide")),
    show: () => windowTarget.dispatchEvent(new Event("pageshow")),
  };
}

test("workerPage replaces the probe channel when coreHolder changes and closes it on empty holder", () => {
  const p = makePage();
  p.say({ coreHolder: "tab-1" });
  assert.equal(p.channels.length, 1);
  assert.equal(p.channels[0]!.name, "stillfail-page-9-tab-1");

  // Re-announcing the same tab does not churn the open channel.
  p.say({ coreHolder: "tab-1" });
  assert.equal(p.channels.length, 1);
  assert.equal(p.channels[0]!.closed, false);

  // Switching to a new coreHolder closes the old channel, clears its handler, and opens the new one.
  p.say({ coreHolder: "tab-2" });
  assert.equal(p.channels.length, 2);
  assert.equal(p.channels[0]!.closed, true);
  assert.equal(p.channels[0]!.onmessage, null);
  assert.equal(p.channels[1]!.name, "stillfail-page-9-tab-2");
  p.channels[1]!.onmessage!({ data: { ask: "probe-2" } });
  assert.deepEqual(p.channels[1]!.replies, [{ reply: "probe-2" }]);

  // An empty coreHolder closes the active channel without opening another.
  p.say({ coreHolder: "" });
  assert.equal(p.channels.length, 2);
  assert.equal(p.channels[1]!.closed, true);
  assert.equal(p.channels[1]!.onmessage, null);
});

test("workerPage closes the previous probe channel even if opening the replacement throws", () => {
  const p = makePage({
    channel: { throwOnOpen: (name) => name.endsWith("-tab-2") },
  });
  p.say({ coreHolder: "tab-1" });
  assert.equal(p.channels.length, 1);
  assert.equal(p.channels[0]!.closed, false);

  p.say({ coreHolder: "tab-2" });
  assert.equal(p.channels.length, 1);
  assert.equal(p.channels[0]!.closed, true);
  assert.equal(p.channels[0]!.onmessage, null);
});

test("workerPage isolates channel close and probe postMessage errors during teardown and probes", () => {
  const p = makePage({
    channel: { throwOnClose: true, throwOnPost: true },
  });
  p.say({ coreHolder: "tab-1" });
  const ch = p.channels[0]!;

  // A postMessage error on a closing channel must not escape uncaught from onmessage.
  assert.doesNotThrow(() => ch.onmessage!({ data: { ask: "ping" } }));

  // A close() throw must not skip detaching worker handlers or terminating the worker.
  assert.doesNotThrow(() => p.port.terminate());
  assert.equal(ch.onmessage, null);
  assert.equal(p.worker.onmessage, null);
  assert.equal(p.worker.onerror, null);
  assert.equal(p.terminated(), 1);
});

test("workerPage skips receive when onReady terminates on rejoin", () => {
  const p = makePage({
    onReady: (port) => port.terminate(),
  });
  p.say({ rejoin: true });
  assert.equal(p.terminated(), 1);
  assert.deepEqual(p.received, []);
});

test("workerPage terminate is idempotent and drops postMessage after termination", () => {
  const p = makePage();
  p.port.postMessage({ id: 1, call: "chat.send" });
  assert.equal(p.sent.length, 1);

  p.port.terminate();
  p.port.terminate();
  assert.equal(p.terminated(), 1);

  p.port.postMessage({ id: 2, call: "chat.send" });
  p.port.postMessage({ bye: true });
  assert.equal(p.sent.length, 1);
});

test("workerPage sanitizes non-finite bootProgress numbers without leaking them to receive", () => {
  const p = makePage();
  p.say({ bootProgress: { loaded: Number.NaN, total: 100 } });
  p.say({ bootProgress: { loaded: Number.POSITIVE_INFINITY, total: 100 } });
  p.say({ bootProgress: { loaded: 512, total: Number.NaN } });
  p.say({ bootProgress: { loaded: 1024, total: Number.POSITIVE_INFINITY } });
  p.say({ bootProgress: { loaded: 2048, total: 4096 } });

  assert.deepEqual(p.progress, [
    [512, undefined],
    [1024, undefined],
    [2048, 4096],
  ]);
  assert.deepEqual(p.received, []);
});

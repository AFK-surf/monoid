import assert from "node:assert/strict";
import { test } from "node:test";
import { connectCore, CoreClient, CoreError, WAKE_ANSWER_MS, type Channel, type Opener } from "../web/src/core/client.ts";

class TestWorkers {
  opened: {
    sent: unknown[];
    closed: boolean;
    closeCount: number;
    throwOnPost: null | ((message: unknown) => Error | null);
    reply: (data: unknown) => void;
    fail: (reason: string) => void;
  }[] = [];

  opener: Opener = (onMessage, onFail) => {
    const worker = {
      sent: [] as unknown[],
      closed: false,
      closeCount: 0,
      throwOnPost: null as null | ((message: unknown) => Error | null),
      reply: (data: unknown) => onMessage(data),
      fail: onFail,
    };
    this.opened.push(worker);
    const channel: Channel = {
      post: (message) => {
        const err = worker.throwOnPost?.(message) ?? null;
        if (err) throw err;
        worker.sent.push(structuredClone(message));
      },
      close: () => {
        worker.closed = true;
        worker.closeCount++;
      },
    };
    return channel;
  };

  get last() {
    const worker = this.opened.at(-1);
    assert.ok(worker);
    return worker;
  }
}

test("wake recovers and restarts a silent worker even when posting bye throws", () => {
  const workers = new TestWorkers();
  const wakeTimers: (() => void)[] = [];
  const faults: Error[] = [];
  const client = new CoreClient(workers.opener, {
    schedule: (ms, run) => {
      if (ms === WAKE_ANSWER_MS) wakeTimers.push(run);
      else run();
    },
    onFault: (error) => faults.push(error),
  });

  client.subscribe({ topic: "accounts" }, () => undefined, () => undefined);
  // Mark the first worker as up.
  workers.last.reply({ id: 1, value: [] });

  client.wake(5000);
  assert.equal(wakeTimers.length, 1);

  const dead = workers.last;
  dead.throwOnPost = () => new Error("worker port dead");

  // Silent wake timer must still close and replace the broken worker instead of throwing.
  assert.doesNotThrow(() => wakeTimers.shift()!());
  assert.equal(dead.closed, true);
  assert.equal(workers.opened.length, 2);
  assert.equal(faults.length, 1);
  assert.deepEqual(workers.last.sent, [{ id: 1, subscribe: { topic: "accounts" }, keyed: true }]);
  client.close();
});

test("suspend and unsubscribe finish cleanly even when channel.post throws on a dead worker", () => {
  const workers = new TestWorkers();
  const client = new CoreClient(workers.opener, {
    schedule: (_ms, run) => run(),
    endWithPage: true,
  });

  const unsub = client.subscribe({ topic: "accounts" }, () => undefined, () => undefined);
  client.subscribe({ topic: "workspaces" }, () => undefined, () => undefined);

  const first = workers.last;
  first.throwOnPost = () => new Error("broken port");

  // Unsubscribe must not throw and must remove the subscription locally.
  assert.doesNotThrow(() => unsub());

  // Suspend must still close the dead channel and mark the client left so resume reconnects.
  assert.doesNotThrow(() => client.suspend("leave"));
  assert.equal(first.closed, true);

  client.resume();
  assert.equal(workers.opened.length, 2);
  assert.deepEqual(workers.last.sent, [{ id: 2, subscribe: { topic: "workspaces" }, keyed: true }]);
  client.close();
});

test("connect continues subscribing remaining topics and flushing queued calls when one subscribe post throws", async () => {
  const workers = new TestWorkers();
  const retries: (() => void)[] = [];
  let interceptNext = false;
  const dynamicOpener: Opener = (onMessage, onFail) => {
    const ch = workers.opener(onMessage, onFail);
    if (interceptNext) {
      interceptNext = false;
      workers.last.throwOnPost = (msg) => {
        const topic = (msg as { subscribe?: { topic?: string } }).subscribe?.topic;
        return topic === "workspaces" ? new Error("bad subscription frame") : null;
      };
    }
    return ch;
  };
  const client = new CoreClient(dynamicOpener, {
    schedule: (_ms, run) => {
      retries.push(run);
    },
  });

  const errorsA: CoreError[] = [];
  const errorsB: CoreError[] = [];
  const errorsC: CoreError[] = [];
  client.subscribe({ topic: "accounts" }, () => undefined, (e) => errorsA.push(e));
  client.subscribe({ topic: "workspaces" }, () => undefined, (e) => errorsB.push(e));
  client.subscribe({ topic: "downloads" }, () => undefined, (e) => errorsC.push(e));

  workers.last.fail("gone");
  const queuedCall = client.call("auth.begin", { redirect_uri: "https://example.invalid/cb" });
  interceptNext = true;

  assert.doesNotThrow(() => retries.shift()!());
  assert.equal(errorsA.length, 0);
  assert.equal(errorsB.length, 1);
  assert.equal(errorsC.length, 0);

  const sentTopics = workers.last.sent
    .map((m) => (m as { subscribe?: { topic?: string } }).subscribe?.topic)
    .filter(Boolean);
  assert.deepEqual(sentTopics, ["accounts", "downloads"]);

  const sentCall = workers.last.sent.find((m) => (m as { call?: string }).call === "auth.begin") as { id: number } | undefined;
  assert.ok(sentCall, "queued call must still be sent after a subscription post fails");
  workers.last.reply({ id: sentCall.id, ok: { started: true } });
  assert.deepEqual(await queuedCall, { started: true });
  client.close();
});

test("stale retry timers from before suspend and resume cannot fire early and bypass backoff", () => {
  const workers = new TestWorkers();
  const scheduled: { ms: number; run: () => void }[] = [];
  const client = new CoreClient(workers.opener, {
    schedule: (ms, run) => {
      scheduled.push({ ms, run });
    },
    endWithPage: true,
  });

  // Worker 1 fails -> retry T1 (0ms).
  workers.last.fail("fail-1");
  assert.equal(scheduled.length, 1);
  scheduled.shift()!.run();
  assert.equal(workers.opened.length, 2);

  // Worker 2 fails -> retry T2 (1000ms).
  workers.last.fail("fail-2");
  const staleTimer = scheduled.shift()!;
  assert.equal(staleTimer.ms, 1000);

  // Page leaves and comes back before T2 fires -> opens Worker 3, which fails -> retry T3 (2000ms).
  client.suspend("leave");
  client.resume();
  assert.equal(workers.opened.length, 3);
  workers.last.fail("fail-3");
  const currentTimer = scheduled.shift()!;
  assert.equal(currentTimer.ms, 2000);

  // Firing stale T2 must be ignored instead of bypassing T3's backoff.
  staleTimer.run();
  assert.equal(workers.opened.length, 3);

  // Firing current T3 opens Worker 4.
  currentTimer.run();
  assert.equal(workers.opened.length, 4);
  client.close();
});

test("resume and suspend are no-ops after close and close is idempotent", () => {
  const workers = new TestWorkers();
  const client = new CoreClient(workers.opener, {
    schedule: (_ms, run) => run(),
    endWithPage: true,
  });
  void client.focus({ visible: true }).catch(() => undefined);
  const first = workers.last;

  client.close();
  client.close();
  assert.equal(first.closeCount, 1);

  let callAttemptsAfterClose = 0;
  const origCall = client.call.bind(client);
  client.call = (...args) => {
    callAttemptsAfterClose++;
    return origCall(...args);
  };

  client.resume();
  client.suspend("leave");
  client.resume();
  assert.equal(workers.opened.length, 1);
  assert.equal(callAttemptsAfterClose, 0, "resume after close must not trigger refocus calls");
});

test("connectCore removes all global, document, pageLife, and connection listeners when closed", (t) => {
  function trackedTarget<T extends Record<string, unknown> = Record<string, never>>(extra: T = {} as T) {
    const target = new EventTarget();
    const listeners = new Set<string>();
    let seq = 0;
    const byFn = new Map<EventListenerOrEventListenerObject, string>();
    const origAdd = target.addEventListener.bind(target);
    const origRemove = target.removeEventListener.bind(target);
    const addEventListener: EventTarget["addEventListener"] = (type, listener, options) => {
      if (!listener) return;
      const signal = typeof options === "object" && options !== null ? options.signal : undefined;
      if (signal?.aborted) return;
      const key = `${type}:${++seq}`;
      listeners.add(key);
      byFn.set(listener, key);
      signal?.addEventListener("abort", () => {
        listeners.delete(key);
      }, { once: true });
      return origAdd(type, listener, options);
    };
    const removeEventListener: EventTarget["removeEventListener"] = (type, listener, options) => {
      if (listener) {
        const key = byFn.get(listener);
        if (key) listeners.delete(key);
      }
      return origRemove(type, listener, options);
    };
    return Object.assign(target, extra, {
      addEventListener,
      removeEventListener,
      activeCount: () => listeners.size,
    });
  }

  const page = trackedTarget();
  const doc = trackedTarget({ visibilityState: "visible", hasFocus: () => true });
  const conn = trackedTarget({ type: "wifi" });
  const workers: FakeTabWorker[] = [];
  class FakeTabWorker {
    closed = false;
    sent: unknown[] = [];
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: ((e: { message: string }) => void) | null = null;
    constructor() {
      workers.push(this);
    }
    postMessage(msg: unknown) {
      this.sent.push(msg);
    }
    terminate() {
      this.closed = true;
    }
  }

  const origNavConn = Object.getOwnPropertyDescriptor(globalThis.navigator, "connection");
  const saved: [string, PropertyDescriptor | undefined][] = [];
  for (const [name, value] of Object.entries({
    Worker: FakeTabWorker,
    document: doc,
    addEventListener: page.addEventListener,
    removeEventListener: page.removeEventListener,
  })) {
    saved.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  Object.defineProperty(globalThis.navigator, "connection", { configurable: true, value: conn });
  t.after(() => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else Reflect.deleteProperty(globalThis, name);
    }
    if (origNavConn) Object.defineProperty(globalThis.navigator, "connection", origNavConn);
    else Reflect.deleteProperty(globalThis.navigator, "connection");
  });

  const client = connectCore();
  assert.ok(page.activeCount() > 0);
  assert.ok(doc.activeCount() > 0);
  assert.ok(conn.activeCount() > 0);

  client.close();
  assert.equal(page.activeCount(), 0, "window/pageLife listeners must be removed on close()");
  assert.equal(doc.activeCount(), 0, "document/pageLife listeners must be removed on close()");
  assert.equal(conn.activeCount(), 0, "navigator.connection listener must be removed on close()");

  // Firing events after close must not spawn new workers or throw.
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
  page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  page.dispatchEvent(new Event("online"));
  conn.type = "cellular";
  conn.dispatchEvent(new Event("change"));
  assert.equal(workers.length, 1);
});

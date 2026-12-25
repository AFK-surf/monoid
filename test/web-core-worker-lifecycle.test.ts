import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { createRetryableLoader } from "../web/src/app/boot-fetch.ts";

const source = (name: string) => readFileSync(new URL(`../web/src/core/${name}.ts`, import.meta.url), "utf8");
const workerCode = stripTypeScriptTypes(source("worker")
  .replace(/^import .* from "\.\/worker-page\.ts";$/m, () => source("worker-page").replaceAll("export ", ""))
  .replace(/^import .*$/gm, "")
  .replaceAll("import.meta.env.DEV", "false"));

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const CORE_LOCK = "stillfail-core";

interface HarnessOptions {
  tabWatchErrors?: ReadonlySet<string>;
}

function createWorker(t: TestContext, id: string, options: HarnessOptions = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const sent: unknown[] = [];
  const page: unknown[] = [];
  const received: unknown[] = [];
  const disconnected: number[] = [];
  const closedPostErrors: string[] = [];
  let connectCalls = 0;
  let stopCalls = 0;
  let scopeClosed = false;
  let nextClient = 0;
  let emit!: (client: number, message: unknown) => void;
  let coreLockCallback: (() => Promise<void> | void) | null = null;

  const start = Promise.withResolvers<void>();
  const coreLock = Promise.withResolvers<void>();
  const tabLock = Promise.withResolvers<void>();
  const remoteTabs = new Map<string, PromiseWithResolvers<void>>();
  const channels = new Map<string, MockBroadcastChannel>();

  class MockBroadcastChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    name: string;
    closed = false;
    constructor(name: string) {
      this.name = name;
      channels.set(name, this);
    }
    postMessage(message: unknown) {
      if (this.closed) {
        closedPostErrors.push(this.name);
        throw new Error(`InvalidStateError: BroadcastChannel ${this.name} is closed`);
      }
      sent.push(structuredClone(message));
    }
    close() {
      this.closed = true;
    }
  }

  const scope = {
    BUILT_AT: 1,
    CORE_LOCK,
    createRetryableLoader,
    crypto: { randomUUID: () => id },
    BroadcastChannel: MockBroadcastChannel,
    Date,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    console: { ...console, error() {} },
    WebAssembly,
    addEventListener() {},
    close() {
      scopeClosed = true;
    },
    onmessage: (_event: { data: unknown }) => {},
    postMessage(message: unknown) {
      page.push(structuredClone(message));
    },
    startPionWeb({ emit: send }: { emit: typeof emit }) {
      emit = send;
      return start.promise.then(() => ({
        connect: () => {
          connectCalls++;
          return ++nextClient;
        },
        receive: (_client: number, message: unknown) => {
          received.push(structuredClone(message));
        },
        disconnect: (client: number) => {
          disconnected.push(client);
        },
        stop: async () => {
          stopCalls++;
        },
      }));
    },
    navigator: {
      locks: {
        query: async () => ({ held: [] }),
        request(name: string, maybeOptions: unknown, maybeRun?: unknown) {
          const run = (typeof maybeOptions === "function" ? maybeOptions : maybeRun) as () => unknown;
          if (name === `stillfail-tab-${id}`) {
            Promise.resolve(run()).then(() => tabLock.resolve(), tabLock.reject);
            return tabLock.promise;
          }
          if (name.startsWith("stillfail-tab-")) {
            const remoteId = name.slice("stillfail-tab-".length);
            if (options.tabWatchErrors?.has(remoteId)) {
              return Promise.reject(new Error(`tab lock rejected for ${remoteId}`));
            }
            let waiter = remoteTabs.get(remoteId);
            if (!waiter) {
              waiter = Promise.withResolvers<void>();
              remoteTabs.set(remoteId, waiter);
            }
            return waiter.promise.then(() => run());
          }
          if (name === CORE_LOCK) {
            coreLockCallback = run as () => Promise<void> | void;
            return coreLock.promise;
          }
          return Promise.resolve();
        },
      },
    },
  };

  runInNewContext(workerCode, scope);

  return {
    id,
    sent,
    page,
    received,
    disconnected,
    closedPostErrors,
    get connectCalls() {
      return connectCalls;
    },
    get stopCalls() {
      return stopCalls;
    },
    get scopeClosed() {
      return scopeClosed;
    },
    grant() {
      assert.ok(coreLockCallback, "worker must request CORE_LOCK before grant");
      Promise.resolve()
        .then(() => coreLockCallback!())
        .then(coreLock.resolve, coreLock.reject);
    },
    ready() {
      start.resolve();
    },
    failStart(error: Error) {
      start.reject(error);
    },
    lose(error: unknown = { name: "AbortError" }) {
      coreLock.reject(error);
    },
    post(data: unknown) {
      scope.onmessage({ data });
    },
    send(data: unknown, channelName = "stillfail-core-1") {
      channels.get(channelName)?.onmessage?.({ data });
    },
    retire() {
      channels.get("stillfail-core-builds")?.onmessage?.({ data: { built: 2 } });
    },
    reply(client: number, message: unknown) {
      emit(client, message);
    },
    exitRemote(remoteId: string) {
      let waiter = remoteTabs.get(remoteId);
      if (!waiter) {
        waiter = Promise.withResolvers<void>();
        remoteTabs.set(remoteId, waiter);
      }
      waiter.resolve();
    },
  };
}

test("a leader booting the core ignores a late leader broadcast instead of diverting queued messages", async (t) => {
  const a = createWorker(t, "a");
  a.post({ id: 1, call: "before-grant" });
  a.grant();
  await settled();

  assert.deepEqual(a.page, [{ coreHolder: "a" }]);

  // A delayed broadcast from the previous leader arrives while startPionWeb is still pending.
  a.send({ leader: "old-leader" });
  a.post({ id: 2, call: "during-boot" });
  await settled();

  assert.deepEqual(a.page, [{ coreHolder: "a" }]);
  assert.deepEqual(
    a.sent.filter((m) => typeof m === "object" && m !== null && "up" in m),
    [],
  );

  a.ready();
  await settled();

  assert.deepEqual(a.page, [{ coreHolder: "a" }, { coreReady: true }]);
  assert.deepEqual(a.received, [
    { id: 1, call: "before-grant" },
    { id: 2, call: "during-boot" },
  ]);
});

test("a former follower taking over stops relaying to and from the dead leader while starting", async (t) => {
  const b = createWorker(t, "b");
  b.send({ leader: "old-leader" });
  assert.deepEqual(b.page, [{ coreReady: true }]);

  b.grant();
  await settled();
  const sentBeforeBootTraffic = b.sent.length;

  b.post({ id: 9, call: "during-takeover-boot" });
  b.send({ from: "old-leader", to: "b", down: { stale: true } });
  await settled();

  assert.deepEqual(b.sent.slice(sentBeforeBootTraffic), []);
  assert.deepEqual(b.page, [{ coreReady: true }, { coreHolder: "b" }]);

  b.ready();
  await settled();

  assert.deepEqual(b.page, [{ coreReady: true }, { coreHolder: "b" }, { rejoin: true }]);
  assert.equal(b.connectCalls, 1);
  assert.deepEqual(b.received, []);
});

for (const reason of ["fatal", "retire"] as const) {
  test(`a core that finishes starting after ${reason} is stopped immediately`, async (t) => {
    const a = createWorker(t, "a");
    a.grant();
    await settled();

    if (reason === "fatal") a.lose();
    else a.retire();
    await settled();

    assert.equal(a.scopeClosed, true);
    assert.equal(a.stopCalls, 0);

    a.ready();
    await settled();

    assert.equal(a.stopCalls, 1);
    assert.deepEqual(a.closedPostErrors, []);
    assert.equal(
      a.sent.some((m) => typeof m === "object" && m !== null && "leader" in m),
      false,
    );
  });
}

test("a failed core start reports fatal once without a duplicate fault from lost", async (t) => {
  const a = createWorker(t, "a");
  a.grant();
  await settled();

  a.failStart(new Error("wasm failed"));
  await settled();

  assert.deepEqual(a.page, [
    { coreHolder: "a" },
    { fatal: "core failed to start: Error: wasm failed" },
  ]);
  assert.equal(a.scopeClosed, true);
});

test("a retired worker ignores a late core lock error instead of posting fault", async (t) => {
  const a = createWorker(t, "a");
  a.grant();
  await settled();

  a.retire();
  a.lose(new Error("lock backend closed"));
  await settled();

  assert.deepEqual(a.page, [{ coreHolder: "a" }, { retired: true }]);
});

test("remote tab lock watch rejection does not trigger unhandled rejection or fault", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const a = createWorker(t, "a", {
    tabWatchErrors: new Set(["remote-join", "remote-msg"]),
  });
  a.grant();
  a.ready();
  await settled();

  a.send({ from: "remote-join", to: "a", up: { join: true } });
  a.send({ from: "remote-msg", to: "a", up: { ping: 1 } });
  await settled();

  assert.deepEqual(unhandled, []);
  assert.equal(
    a.page.some((m) => typeof m === "object" && m !== null && "fault" in m),
    false,
  );
});

test("post-shutdown build announcements, core emissions, and remote tab exits do not touch closed channels or stopped core", async (t) => {
  const a = createWorker(t, "a");
  a.grant();
  a.ready();
  await settled();

  a.send({ from: "remote-live", to: "a", up: { join: true } });
  await settled();

  a.retire();
  await settled();

  assert.doesNotThrow(() => a.send({ built: 0 }, "stillfail-core-builds"));
  a.reply(1, { lateDown: true });
  a.exitRemote("remote-live");
  await settled();

  assert.deepEqual(a.closedPostErrors, []);
  assert.deepEqual(a.disconnected, []);
});

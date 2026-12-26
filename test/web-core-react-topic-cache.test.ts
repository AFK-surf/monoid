import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";

const reactSource = stripTypeScriptTypes(
  readFileSync(new URL("../web/src/core/react.ts", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "")
    .replaceAll("export ", "")
    .replace("(import.meta as { env?: { DEV?: boolean } }).env?.DEV", "false"),
);

interface SubRecord {
  topic: unknown;
  onValue: (value: unknown) => void;
  onError: (error: unknown) => void;
  onWait: () => void;
  unsubscribed: number;
}

interface HarnessOptions {
  throwOnDeviceCall?: Error;
  onSubscribe?: (callIndex: number, rec: SubRecord) => (() => void) | void;
  inBones?: boolean;
}

function loadReactModule(t: TestContext, opts: HarnessOptions = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const subs: SubRecord[] = [];
  let subCalls = 0;
  let lastSubscribe!: (listener: () => void) => () => void;
  let lastSnapshot!: () => unknown;

  const mockClient = {
    call(method: string) {
      if (method === "client.device" && opts.throwOnDeviceCall) {
        throw opts.throwOnDeviceCall;
      }
      return Promise.resolve();
    },
    subscribe(
      topic: unknown,
      onValue: (value: unknown) => void,
      onError: (error: unknown) => void,
      onWait: () => void,
    ) {
      const idx = ++subCalls;
      const rec: SubRecord = { topic, onValue, onError, onWait, unsubscribed: 0 };
      const customUnsub = opts.onSubscribe?.(idx, rec);
      subs.push(rec);
      return () => {
        rec.unsubscribed++;
        customUnsub?.();
      };
    },
  };

  const scope = {
    BUILT_AT: 1,
    __BUILD__: "0.1.1",
    InBones: Symbol("InBones"),
    navigator: { userAgent: "test-agent", language: "en-US" },
    setTimeout,
    clearTimeout,
    connectCore: () => mockClient,
    useContext: () => opts.inBones ?? false,
    useCallback: <T extends Function>(fn: T) => fn,
    useSyncExternalStore: (subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown) => {
      lastSubscribe = subscribe;
      lastSnapshot = getSnapshot;
      return getSnapshot();
    },
  };

  const exports = runInNewContext(
    `${reactSource}\n({ core, topicKey, useTopic })`,
    scope,
  ) as {
    core: () => typeof mockClient;
    topicKey: (topic: Record<string, unknown>) => string;
    useTopic: (topic: Record<string, unknown> | null) => unknown;
  };

  function mount(topic: Record<string, unknown> | null, listener: () => void) {
    const initial = structuredClone(exports.useTopic(topic));
    const sub = lastSubscribe;
    const snapFn = lastSnapshot;
    const snap = () => structuredClone(snapFn());
    const cleanup = sub(listener);
    return { initial, snapshot: snap, cleanup };
  }

  return { ...exports, subs, mockClient, mount };
}

test("topicKey ignores undefined properties and distinguishes undefined from null", (t) => {
  const { topicKey } = loadReactModule(t);

  assert.equal(
    topicKey({ topic: "chat", id: "1", workspace: undefined }),
    topicKey({ topic: "chat", id: "1" }),
  );
  assert.notEqual(
    topicKey({ topic: "chat", id: "1", workspace: undefined }),
    topicKey({ topic: "chat", id: "1", workspace: null }),
  );
  assert.equal(
    topicKey({ id: "1", topic: "chat" }),
    topicKey({ topic: "chat", id: "1" }),
  );
});

test("listen rolls back listener and entry when core().subscribe throws synchronously", (t) => {
  const { mount, subs } = loadReactModule(t, {
    onSubscribe(idx) {
      if (idx === 1) throw new Error("subscribe failed");
    },
  });

  let l1Calls = 0;
  let l2Calls = 0;
  assert.throws(
    () => mount({ topic: "job", id: "j1" }, () => { l1Calls++; }),
    /subscribe failed/,
  );

  const m2 = mount({ topic: "job", id: "j1" }, () => { l2Calls++; });
  assert.equal(subs.length, 1);
  subs[0]!.onValue({ ok: true });

  assert.equal(l1Calls, 0, "failed subscriber must not remain attached");
  assert.equal(l2Calls, 1);
  assert.deepEqual(m2.snapshot(), { value: { ok: true }, error: null, loading: false });

  m2.cleanup();
  t.mock.timers.tick(30_000);
  assert.equal(subs[0]!.unsubscribed, 1, "entry must expire once healthy subscriber unmounts");
});

test("stale cleanup invoked twice after eviction cannot delete a newer live entry", (t) => {
  const { mount, subs } = loadReactModule(t);

  const m1 = mount({ topic: "job", id: "j2" }, () => {});
  m1.cleanup();
  t.mock.timers.tick(30_000);
  assert.equal(subs[0]!.unsubscribed, 1);

  const m2 = mount({ topic: "job", id: "j2" }, () => {});
  subs[1]!.onValue({ v: 2 });
  assert.deepEqual(m2.snapshot(), { value: { v: 2 }, error: null, loading: false });

  // Stale cleanup from evicted m1 must be a no-op and leave m2 cached.
  m1.cleanup();
  t.mock.timers.tick(30_000);

  assert.deepEqual(m2.snapshot(), { value: { v: 2 }, error: null, loading: false });
  assert.equal(subs[1]!.unsubscribed, 0);
  m2.cleanup();
});

test("linger evicts the cached entry even when unsubscribe throws", (t) => {
  const { mount, subs } = loadReactModule(t, {
    onSubscribe(idx) {
      if (idx === 1) {
        return () => {
          throw new Error("unsubscribe boom");
        };
      }
      return undefined;
    },
  });

  const m1 = mount({ topic: "job", id: "j3" }, () => {});
  subs[0]!.onValue({ v: 1 });
  m1.cleanup();

  assert.doesNotThrow(() => t.mock.timers.tick(30_000));
  assert.equal(subs[0]!.unsubscribed, 1);

  // A new mount must create a fresh subscription and start loading instead of returning stale { v: 1 }.
  const m2 = mount({ topic: "job", id: "j3" }, () => {});
  assert.equal(subs.length, 2);
  assert.deepEqual(m2.snapshot(), { value: undefined, error: null, loading: true });
  m2.cleanup();
});

test("update isolates throwing listeners and ignores late callbacks on evicted entries", (t) => {
  const { mount, subs } = loadReactModule(t);

  let l2Calls = 0;
  const m1 = mount({ topic: "job", id: "j4" }, () => {
    throw new Error("listener render boom");
  });
  const m2 = mount({ topic: "job", id: "j4" }, () => {
    l2Calls++;
  });

  assert.doesNotThrow(() => subs[0]!.onValue({ n: 1 }));
  assert.equal(l2Calls, 1, "remaining listeners must still be notified when one listener throws");

  m1.cleanup();
  m2.cleanup();
  t.mock.timers.tick(30_000);

  // New live entry created after eviction.
  const m3 = mount({ topic: "job", id: "j4" }, () => {});
  assert.equal(subs.length, 2);

  // Late callback from evicted entry #1 must be ignored.
  subs[0]!.onValue({ stale: true });
  assert.deepEqual(m3.snapshot(), { value: undefined, error: null, loading: true });
  assert.equal(l2Calls, 1);
  m3.cleanup();
});

test("core() survives synchronous client.device throw without failing initialization", (t) => {
  const { core, mockClient } = loadReactModule(t, {
    throwOnDeviceCall: new Error("device call threw"),
  });

  assert.equal(core(), mockClient);
});

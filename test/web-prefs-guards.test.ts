import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import type { Prefs } from "../web/src/prefs.ts";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

interface PrefsModule {
  prefs(): Prefs;
  setPrefs(patch: Record<string, unknown>): void;
  onPrefs(fn: () => void): () => void;
}

interface FakeStorage {
  data: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface HarnessOptions {
  initialStorage?: Record<string, string>;
  throwOnSetItem?: (key: string) => boolean;
  coreThrows?: () => Error | null;
  subscribeImpl?: (
    topic: unknown,
    onValue: (value: unknown) => void,
    onError: (error: unknown) => void,
  ) => () => void;
  callImpl?: (method: string, params: unknown) => Promise<unknown>;
}

interface Harness {
  mod: PrefsModule;
  storage: FakeStorage;
  subscribeCount(): number;
  emit(value: unknown): void;
  calls: { method: string; params: unknown }[];
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let cachedTranspiled: string | null = null;
function transpiledPrefs(): string {
  if (cachedTranspiled !== null) return cachedTranspiled;
  const source = readFileSync(new URL("../web/src/prefs.ts", import.meta.url), "utf8");
  cachedTranspiled = ts.transpileModule(source, {
    fileName: "web/src/prefs.ts",
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  return cachedTranspiled;
}

function loadPrefs(opts: HarnessOptions = {}): Harness {
  const data = new Map<string, string>(Object.entries(opts.initialStorage ?? {}));
  const storage: FakeStorage = {
    data,
    getItem(key: string): string | null {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      if (opts.throwOnSetItem?.(key)) throw new Error(`quota exceeded for ${key}`);
      data.set(key, String(value));
    },
    removeItem(key: string): void {
      data.delete(key);
    },
  };

  let subscribers: ((value: unknown) => void)[] = [];
  let subCount = 0;
  const calls: { method: string; params: unknown }[] = [];

  const coreStub = {
    subscribe(
      topic: unknown,
      onValue: (value: unknown) => void,
      onError: (error: unknown) => void,
    ): () => void {
      subCount++;
      if (opts.subscribeImpl) return opts.subscribeImpl(topic, onValue, onError);
      subscribers.push(onValue);
      return () => {
        subscribers = subscribers.filter((fn) => fn !== onValue);
      };
    },
    call(method: string, params: unknown): Promise<unknown> {
      calls.push({ method, params });
      if (opts.callImpl) return opts.callImpl(method, params);
      return Promise.resolve({ ok: true });
    },
  };

  const mockRequire = (spec: string): unknown => {
    if (spec === "preact/compat") {
      return {
        useSyncExternalStore: (_sub: unknown, snap: () => unknown) => snap(),
      };
    }
    if (spec === "./core/react.ts") {
      return {
        core: () => {
          const err = opts.coreThrows?.();
          if (err) throw err;
          return coreStub;
        },
      };
    }
    throw new Error(`Unexpected require(${spec})`);
  };

  const exportsObj: Record<string, unknown> = {};
  const runModule = new Function("exports", "require", "window", "localStorage", transpiledPrefs());
  runModule(exportsObj, mockRequire, {}, storage);

  return {
    mod: exportsObj as unknown as PrefsModule,
    storage,
    subscribeCount: () => subCount,
    emit(value: unknown) {
      for (const fn of [...subscribers]) fn(value);
    },
    calls,
  };
}

test("setPrefs does not leak sending counter when core.call throws synchronously", async () => {
  let shouldThrow = true;
  const h = loadPrefs({
    callImpl: () => {
      if (shouldThrow) throw new Error("core not ready");
      return Promise.resolve({ ok: true });
    },
  });

  assert.doesNotThrow(() => h.mod.setPrefs({ appearance: "dark" }));
  assert.equal(h.mod.prefs().appearance, "dark");

  h.emit({ appearance: "light" });
  assert.equal(h.mod.prefs().appearance, "light");

  // Interleaved: one in-flight call plus one sync-throwing call must still flush waiting when the first settles.
  const gate = deferred<unknown>();
  let callIndex = 0;
  const h2 = loadPrefs({
    callImpl: () => {
      callIndex++;
      if (callIndex === 1) return gate.promise;
      throw new Error("worker restarting");
    },
  });

  h2.mod.setPrefs({ appearance: "dark" });
  h2.emit({ appearance: "light" });
  assert.equal(h2.mod.prefs().appearance, "dark");

  assert.doesNotThrow(() => h2.mod.setPrefs({ onlyMine: true }));
  gate.resolve({ ok: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h2.mod.prefs().appearance, "light");
});

test("listen retries after a transient core throw and stays single-subscribed on sync delivery", () => {
  let ready = false;
  const h = loadPrefs({
    coreThrows: () => (ready ? null : new Error("booting")),
  });

  assert.doesNotThrow(() => h.mod.prefs());
  assert.equal(h.subscribeCount(), 0);

  ready = true;
  h.mod.prefs();
  assert.equal(h.subscribeCount(), 1);
  h.emit({ appearance: "dark" });
  assert.equal(h.mod.prefs().appearance, "dark");

  // Re-entrant prefs() inside a synchronous subscribe callback must not subscribe twice.
  let subCalls = 0;
  let modRef: PrefsModule | null = null;
  const hSync = loadPrefs({
    subscribeImpl: (_topic, onValue) => {
      subCalls++;
      onValue({ appearance: "light" });
      modRef?.prefs();
      return () => {};
    },
  });
  modRef = hSync.mod;
  hSync.mod.onPrefs(() => {
    hSync.mod.prefs();
  });
  assert.equal(subCalls, 1);
  assert.equal(hSync.mod.prefs().appearance, "light");
});

test("copied and fromCore ignore non-object payloads, preserve nested defaults, and sanitize appearance", () => {
  const hPrim = loadPrefs({
    initialStorage: { "stillfail.prefs": JSON.stringify("corrupted") },
  });
  const primPrefs = hPrim.mod.prefs() as unknown as Record<string, unknown>;
  assert.equal(primPrefs["0"], undefined);
  assert.equal(primPrefs.appearance, "system");

  const hArr = loadPrefs({
    initialStorage: { "stillfail.prefs": JSON.stringify(["a", "b"]) },
  });
  const arrPrefs = hArr.mod.prefs() as unknown as Record<string, unknown>;
  assert.equal(arrPrefs["0"], undefined);

  const hPartial = loadPrefs({
    initialStorage: {
      "stillfail.prefs": JSON.stringify({
        device: { app: "web" },
        reader: null,
        typography: null,
        bars: null,
        listFilter: null,
        experimentalItems: "invalid",
        appearance: "invalid-theme",
      }),
    },
  });
  const p = hPartial.mod.prefs();
  assert.deepEqual(p.device, { app: "web", phone: false, handoff: false });
  assert.equal(p.reader.size, 16);
  assert.equal(p.typography.textSize, 100);
  assert.equal(p.bars.current, 0);
  assert.deepEqual(p.listFilter, {});
  assert.deepEqual(p.experimentalItems, []);
  assert.equal(p.appearance, "system");

  hPartial.emit(["not-an-object"]);
  assert.equal((hPartial.mod.prefs() as unknown as Record<string, unknown>)["0"], undefined);

  hPartial.emit({ appearance: null, device: null, listFilter: null });
  assert.equal(hPartial.mod.prefs().appearance, "system");
  assert.deepEqual(hPartial.mod.prefs().device, { app: "", phone: false, handoff: false });
  assert.deepEqual(hPartial.mod.prefs().listFilter, {});
  assert.equal(hPartial.storage.getItem("stillfail.appearance"), null);
});

test("setPrefs restores defaults on null reset, drops null tombstones in new maps, and ignores undefined", () => {
  const h = loadPrefs({
    initialStorage: {
      "stillfail.prefs": JSON.stringify({
        appearance: "dark",
        onlyMine: true,
        listFilter: { ws1: "mine" },
        workspace: "ws1",
      }),
      "stillfail.appearance": "dark",
    },
  });

  h.mod.setPrefs({ appearance: null, onlyMine: null, listFilter: null, workspace: null });
  const afterReset = h.mod.prefs();
  assert.equal(afterReset.appearance, "system");
  assert.equal(afterReset.onlyMine, false);
  assert.deepEqual(afterReset.listFilter, {});
  assert.equal(afterReset.workspace, undefined);
  assert.equal(h.storage.getItem("stillfail.appearance"), null);

  h.mod.setPrefs({ classicByAccount: { a: true, b: null } });
  assert.deepEqual(h.mod.prefs().classicByAccount, { a: true });

  h.mod.setPrefs({ appearance: "dark" });
  h.mod.setPrefs({ appearance: undefined });
  assert.equal(h.mod.prefs().appearance, "dark");
});

test("keep still updates appearance and motion keys when copying full prefs fails", () => {
  const h = loadPrefs({
    throwOnSetItem: (key) => key === "stillfail.prefs",
  });

  h.mod.setPrefs({ appearance: "dark", motion: "reduce" });
  assert.equal(h.storage.getItem("stillfail.appearance"), "dark");
  assert.equal(h.storage.getItem("stillfail.motion"), "reduce");

  h.mod.setPrefs({ appearance: "system", motion: null });
  assert.equal(h.storage.getItem("stillfail.appearance"), null);
  assert.equal(h.storage.getItem("stillfail.motion"), null);
});

test("keep isolates throwing watchers and skips listeners unsubscribed mid-notification", () => {
  const h = loadPrefs();
  const seen: string[] = [];

  h.mod.onPrefs(() => {
    seen.push("w1");
    throw new Error("watcher failed");
  });
  let stopW3: () => void = () => {};
  h.mod.onPrefs(() => {
    seen.push("w2");
    stopW3();
  });
  stopW3 = h.mod.onPrefs(() => {
    seen.push("w3");
  });
  h.mod.onPrefs(() => {
    seen.push("w4");
  });

  assert.doesNotThrow(() => h.mod.setPrefs({ onlyMine: true }));
  assert.deepEqual(seen, ["w1", "w2", "w4"]);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

type Ts = typeof import("typescript");
const ts = createRequire(import.meta.url)("typescript") as Ts;

interface CorePageModule {
  takeSignedIn(): Promise<void>;
  accounts(): Promise<{ sub: string; email: string }[]>;
  signInHere(): string;
}

interface LoadOptions {
  handedOn?: () => unknown;
  kept?: (accounts: unknown) => void;
  coreThrows?: () => Error | null;
  call?: (method: string, params: unknown) => Promise<unknown>;
  subscribe?: (
    topic: unknown,
    onValue: (value: unknown) => void,
    onError: (err: unknown) => void,
  ) => () => void;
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
function transpiledPagesCore(): string {
  if (cachedTranspiled !== null) return cachedTranspiled;
  const source = readFileSync(new URL("../web/src/pages/core.ts", import.meta.url), "utf8");
  cachedTranspiled = ts.transpileModule(source, {
    fileName: "web/src/pages/core.ts",
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  return cachedTranspiled;
}

function loadPagesCore(opts: LoadOptions = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const keptCalls: unknown[] = [];
  const queuedMicrotasks: (() => void)[] = [];

  const coreStub = {
    call(method: string, params: unknown): Promise<unknown> {
      calls.push({ method, params });
      if (opts.call) return opts.call(method, params);
      return Promise.resolve({ ok: true });
    },
    subscribe(
      topic: unknown,
      onValue: (value: unknown) => void,
      onError: (err: unknown) => void,
    ): () => void {
      if (opts.subscribe) return opts.subscribe(topic, onValue, onError);
      return () => {};
    },
  };

  const mockRequire = (spec: string): unknown => {
    if (spec === "@stillfail/ui/i18n.ts") return { addWords() {} };
    if (spec === "../core/react.ts") {
      return {
        core: () => {
          const err = opts.coreThrows?.();
          if (err) throw err;
          return coreStub;
        },
      };
    }
    if (spec === "../login/handed.ts") {
      return {
        handedOn: opts.handedOn ?? (() => []),
        kept: (list: unknown) => {
          keptCalls.push(list);
          opts.kept?.(list);
        },
      };
    }
    if (spec === "../login/return-to.ts") return { signInFrom: () => "/login?return_to=here" };
    if (spec === "../i18n.ts") return {};
    if (spec.endsWith(".json")) return { default: {} };
    throw new Error(`Unexpected require(${spec})`);
  };

  const exportsObj: Record<string, unknown> = {};
  const runModule = new Function("exports", "require", "location", "queueMicrotask", transpiledPagesCore());
  runModule(
    exportsObj,
    mockRequire,
    { pathname: "/", search: "", hash: "" },
    (fn: () => void) => { queuedMicrotasks.push(fn); },
  );

  return {
    mod: exportsObj as unknown as CorePageModule,
    calls,
    keptCalls,
    flushMicrotasks() {
      while (queuedMicrotasks.length > 0) {
        const fn = queuedMicrotasks.shift()!;
        fn();
      }
    },
  };
}

test("takeSignedIn does not reject when kept throws after migrate succeeds", async () => {
  const h = loadPagesCore({
    handedOn: () => [{ sub: "sub-1", email: "a@example.com" }],
    kept: () => { throw new Error("storage denied"); },
  });

  await assert.doesNotReject(() => h.mod.takeSignedIn());
  assert.equal(h.calls.length, 1);
  assert.equal(h.keptCalls.length, 1);
});

test("takeSignedIn handles synchronous throws from handedOn, core, and core.call", async () => {
  const hHanded = loadPagesCore({
    handedOn: () => { throw new Error("storage blocked"); },
  });
  await assert.doesNotReject(() => hHanded.mod.takeSignedIn());
  assert.equal(hHanded.calls.length, 0);

  const hCore = loadPagesCore({
    handedOn: () => [{ sub: "sub-1", email: "a@example.com" }],
    coreThrows: () => new Error("worker unavailable"),
  });
  await assert.doesNotReject(() => hCore.mod.takeSignedIn());
  assert.equal(hCore.keptCalls.length, 0);

  const hCall = loadPagesCore({
    handedOn: () => [{ sub: "sub-1", email: "a@example.com" }],
    call: () => { throw new Error("sync call failure"); },
  });
  await assert.doesNotReject(() => hCall.mod.takeSignedIn());
  assert.equal(hCall.keptCalls.length, 0);
});

test("takeSignedIn deduplicates concurrent migrations and allows a later call", async () => {
  const gate = deferred<unknown>();
  let callNum = 0;
  let list = [{ sub: "sub-1", email: "a@example.com" }];
  const h = loadPagesCore({
    handedOn: () => list,
    kept: () => { list = []; },
    call: () => {
      callNum++;
      return callNum === 1 ? gate.promise : Promise.resolve({ ok: true });
    },
  });

  const p1 = h.mod.takeSignedIn();
  const p2 = h.mod.takeSignedIn();
  assert.equal(h.calls.length, 1, "concurrent takeSignedIn calls must share one migrate RPC");

  gate.resolve({ ok: true });
  await Promise.all([p1, p2]);
  assert.equal(h.keptCalls.length, 1);

  // Subsequent sign-in hands on a new account and triggers a fresh migration.
  list = [{ sub: "sub-2", email: "b@example.com" }];
  await h.mod.takeSignedIn();
  assert.equal(h.calls.length, 2);
});

test("accounts handles sync subscribe callbacks, double emissions, throwing stop, and early subscribe throws", async () => {
  // 1. Synchronous callback followed by subscribe throwing before returning stop must not throw ReferenceError.
  const hSyncThrow = loadPagesCore({
    subscribe: (_topic, onValue) => {
      onValue([{ sub: "sub-1", email: "a@example.com" }]);
      throw new Error("late subscribe error");
    },
  });
  const res1 = await hSyncThrow.mod.accounts();
  assert.deepEqual(res1, [{ sub: "sub-1", email: "a@example.com" }]);
  assert.doesNotThrow(() => hSyncThrow.flushMicrotasks());

  // 2. Duplicate emissions before microtask flush must call stop() only once.
  let stopCount = 0;
  const hDup = loadPagesCore({
    subscribe: (_topic, onValue, onError) => {
      onValue([{ sub: "sub-1", email: "a@example.com" }]);
      onValue([{ sub: "sub-2", email: "b@example.com" }]);
      onError(new Error("late"));
      return () => { stopCount++; };
    },
  });
  const res2 = await hDup.mod.accounts();
  assert.deepEqual(res2, [{ sub: "sub-1", email: "a@example.com" }]);
  assert.doesNotThrow(() => hDup.flushMicrotasks());
  assert.equal(stopCount, 1);

  // 3. Throwing stop() must not escape queued microtask.
  const hStopThrow = loadPagesCore({
    subscribe: (_topic, onValue) => {
      onValue([]);
      return () => { throw new Error("stop failed"); };
    },
  });
  assert.deepEqual(await hStopThrow.mod.accounts(), []);
  assert.doesNotThrow(() => hStopThrow.flushMicrotasks());

  // 4. Synchronous throw before any callback still rejects cleanly.
  const hEarlyThrow = loadPagesCore({
    subscribe: () => { throw new Error("core dead"); },
  });
  await assert.rejects(() => hEarlyThrow.mod.accounts(), /core dead/);
});

test("accounts filters malformed or blank-sub entries and normalizes email", async () => {
  const h = loadPagesCore({
    subscribe: (_topic, onValue) => {
      onValue([
        null,
        "bad",
        { sub: "", email: "empty@example.com" },
        { sub: "   ", email: "blank@example.com" },
        { sub: "sub-1", email: 123 },
        { sub: "sub-2", email: "ok@example.com" },
      ]);
      return () => {};
    },
  });

  const got = await h.mod.accounts();
  h.flushMicrotasks();
  assert.deepEqual(got, [
    { sub: "sub-1", email: "" },
    { sub: "sub-2", email: "ok@example.com" },
  ]);
});

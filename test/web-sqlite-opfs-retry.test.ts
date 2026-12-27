// OPFS SAH pool lock-steal retry, error classification, and sign-out cleanup tests
// (web/src/core/sqlite.ts, web/src/core/pion-sqlite.ts, web/src/core/pion-shell.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { retryBoot } from "../web/src/app/boot-fetch.ts";
import type { PionMemory } from "../web/src/core/pion-host.ts";
import { pionShell } from "../web/src/core/pion-shell.ts";
import { pionSqliteOwner } from "../web/src/core/pion-sqlite.ts";
import {
  isPermanentOpfsUnavailableError,
  isTransientOpfsLockError,
  OPFS_LOCK_RETRY_DELAYS,
  type LoadedWasmSqlite,
  type LoadSqliteOptions,
} from "../web/src/core/sqlite.ts";

const source = readFileSync(new URL("../web/src/core/sqlite.ts", import.meta.url), "utf8");
const adapter = stripTypeScriptTypes(source.slice(source.indexOf("export async function loadSqlite"))
  .replace(/^export /gm, "")
  .replace('import("@sqlite.org/sqlite-wasm")', "module"));

type InstallOpts = {
  name?: string;
  directory?: string;
  initialCapacity?: number;
  preserveOnInitFailure?: boolean;
  forceReinitIfPreviouslyFailed?: boolean;
};

function makeFakePool(initialFiles: string[] = []) {
  const files = new Set<string>(initialFiles);
  let paused = false;
  let pauseCalls = 0;
  let unpauseCalls = 0;
  let unpauseFailures = 0;
  return {
    files,
    get paused() { return paused; },
    get pauseCalls() { return pauseCalls; },
    get unpauseCalls() { return unpauseCalls; },
    failNextUnpauses(n: number) { unpauseFailures = n; },
    getFileNames: () => [...files],
    getCapacity: () => 12,
    reserveMinimumCapacity: async () => 12,
    unlink: (path: string) => files.delete(path),
    isPaused: () => paused,
    pauseVfs() {
      pauseCalls++;
      paused = true;
    },
    async unpauseVfs() {
      unpauseCalls++;
      if (unpauseFailures > 0) {
        unpauseFailures--;
        throw new DOMException("SyncAccessHandle locked", "NoModificationAllowedError");
      }
      paused = false;
    },
    OpfsSAHPoolDb: class {
      readonly path: string;
      constructor(path: string) { this.path = path; files.add(path); }
      exec() {}
      close() {}
    },
  };
}

async function runLoadSqlite(
  installOpfsSAHPoolVfs: (opts: InstallOpts) => Promise<unknown>,
  requirePool = false,
  options: LoadSqliteOptions = {},
  navigatorOverride?: unknown,
): Promise<LoadedWasmSqlite> {
  return runInNewContext(adapter + "\nloadSqlite(requirePool, options)", {
    requirePool,
    options,
    module: {
      default: async () => ({
        installOpfsSAHPoolVfs,
        oo1: { DB: class { close() {} } },
      }),
    },
    retryBoot,
    wasmCapiOf: () => undefined,
    navigator: navigatorOverride,
    performance: { now: () => 0 },
    console: { error() {} },
  });
}

test("classifies transient SAH pool lock errors separately from permanent OPFS unavailability", () => {
  assert.equal(isTransientOpfsLockError(new DOMException("locked", "NoModificationAllowedError")), true);
  assert.equal(isTransientOpfsLockError(new DOMException("stale", "InvalidStateError")), true);
  assert.equal(isTransientOpfsLockError(new Error("Access Handles cannot be created if there is another open Access Handle")), true);
  assert.equal(isTransientOpfsLockError(new Error("outer", { cause: new DOMException("locked", "NoModificationAllowedError") })), true);

  assert.equal(isPermanentOpfsUnavailableError(new DOMException("locked", "NoModificationAllowedError")), false);
  assert.equal(isPermanentOpfsUnavailableError(new DOMException("stale", "InvalidStateError")), false);

  for (const permanent of [
    new DOMException("private browsing", "SecurityError"),
    new DOMException("unsupported", "NotSupportedError"),
    new TypeError("navigator.storage.getDirectory is not a function"),
    new Error("Missing required OPFS APIs."),
    new Error("The local OPFS API is too old for opfs-sahpool"),
    new Error("OPFS unavailable"),
    new Error("wrapped", { cause: new DOMException("blocked", "SecurityError") }),
  ]) {
    assert.equal(isTransientOpfsLockError(permanent), false, String(permanent));
    assert.equal(isPermanentOpfsUnavailableError(permanent), true, String(permanent));
  }

  const quota = new DOMException("disk full", "QuotaExceededError");
  assert.equal(isTransientOpfsLockError(quota), false);
  assert.equal(isPermanentOpfsUnavailableError(quota), false);
});

test("retries transient NoModificationAllowedError with bounded backoff and preserves OPFS storage on init failure", async () => {
  const pool = makeFakePool(["/account-lin.sqlite3"]);
  const seenOpts: InstallOpts[] = [];
  const slept: number[] = [];
  let attempts = 0;

  const sqlite = await runLoadSqlite(async (opts) => {
    seenOpts.push(opts);
    attempts++;
    if (attempts <= 2) throw new DOMException("Access handle locked by previous tab", "NoModificationAllowedError");
    if (attempts === 3) throw new DOMException("Handle transitioning", "InvalidStateError");
    return pool;
  }, false, {
    delays: OPFS_LOCK_RETRY_DELAYS,
    sleep: async (ms) => { slept.push(ms); },
  });

  assert.equal(sqlite.hasPool, true);
  assert.equal(sqlite.opfsUnavailable, false);
  assert.equal(attempts, 4);
  assert.deepEqual(slept, OPFS_LOCK_RETRY_DELAYS.slice(0, 3));
  for (const opts of seenOpts) {
    assert.equal(opts.preserveOnInitFailure, true);
    assert.equal(opts.forceReinitIfPreviouslyFailed, true);
  }
});

test("rethrows transient SAH lock contention after retries are exhausted instead of silently degrading to :memory:", async () => {
  const slept: number[] = [];
  let attempts = 0;
  const delays = [10, 20, 40];

  await assert.rejects(
    () => runLoadSqlite(async () => {
      attempts++;
      throw new DOMException("still locked", "NoModificationAllowedError");
    }, false, {
      delays,
      sleep: async (ms) => { slept.push(ms); },
    }),
    (err: unknown) => err instanceof DOMException && err.name === "NoModificationAllowedError",
  );

  assert.equal(attempts, delays.length + 1);
  assert.deepEqual(slept, delays);
});

test("degrades immediately to :memory: without retries on permanent SecurityError and NotSupportedError", async () => {
  for (const err of [
    new DOMException("Private window", "SecurityError"),
    new DOMException("No OPFS", "NotSupportedError"),
    new Error("Missing required OPFS APIs."),
  ]) {
    let attempts = 0;
    const slept: number[] = [];
    const sqlite = await runLoadSqlite(async () => {
      attempts++;
      throw err;
    }, false, {
      delays: [10, 20],
      sleep: async (ms) => { slept.push(ms); },
    });

    assert.equal(sqlite.hasPool, false, err.message);
    assert.equal(sqlite.opfsUnavailable, true, err.message);
    assert.equal(attempts, 1, err.message);
    assert.deepEqual(slept, [], err.message);
  }
});

test("unlinkPersisted removes persisted OPFS account files after a non-permanent fallback and handles repeated sign-outs", async () => {
  const pool = makeFakePool([
    "/account-lin.sqlite3",
    "/account-lin.sqlite3-journal",
    "/account-lin.sqlite3-wal",
    "/account-alice.sqlite3",
  ]);
  const slept: number[] = [];
  let installCalls = 0;

  const nav = {
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async (name: string) => {
          assert.equal(name, "stillfail-core");
          return {};
        },
      }),
    },
  };

  const sqlite = await runLoadSqlite(async () => {
    installCalls++;
    // Initial open fails with a non-permanent error so loadSqlite falls back to :memory:.
    if (installCalls === 1) throw new DOMException("temporary quota", "QuotaExceededError");
    // First cleanup attempt hits transient contention before succeeding.
    if (installCalls === 2) throw new DOMException("still releasing", "NoModificationAllowedError");
    return pool;
  }, false, {
    delays: [15, 30],
    sleep: async (ms) => { slept.push(ms); },
  }, nav);

  assert.equal(sqlite.hasPool, false);
  assert.equal(sqlite.opfsUnavailable, false);

  await sqlite.unlinkPersisted(["/account-lin.sqlite3", "/account-lin.sqlite3-journal", "/account-lin.sqlite3-wal"]);
  assert.deepEqual([...pool.files], ["/account-alice.sqlite3"]);
  assert.equal(pool.paused, true);
  assert.equal(pool.pauseCalls, 1);
  assert.deepEqual(slept, [15]);

  // Second cleanup in the same session unpauses the cached pool (retrying transient contention) and pauses again.
  pool.failNextUnpauses(1);
  await sqlite.unlinkPersisted(["/account-alice.sqlite3", "/account-alice.sqlite3-journal", "/account-alice.sqlite3-wal"]);
  assert.deepEqual([...pool.files], []);
  assert.equal(pool.paused, true);
  assert.equal(pool.unpauseCalls, 2);
  assert.equal(pool.pauseCalls, 2);
  assert.deepEqual(slept, [15, 15]);
});

test("unlinkPersisted is a no-op when OPFS directory does not exist and rejects when cleanup lock never clears", async () => {
  let installCalls = 0;
  const missingDirNav = {
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async () => { throw new DOMException("absent", "NotFoundError"); },
      }),
    },
  };
  const noDirSqlite = await runLoadSqlite(async () => {
    installCalls++;
    throw new DOMException("quota", "QuotaExceededError");
  }, false, { delays: [5], sleep: async () => {} }, missingDirNav);
  await noDirSqlite.unlinkPersisted(["/account-lin.sqlite3"]);
  assert.equal(installCalls, 1, "must not create OPFS pool when stillfail-core directory is absent");

  const existingDirNav = {
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async () => ({}),
      }),
    },
  };
  let calls = 0;
  const lockedSqlite = await runLoadSqlite(async () => {
    calls++;
    if (calls === 1) throw new DOMException("quota", "QuotaExceededError");
    throw new DOMException("held by another tab", "NoModificationAllowedError");
  }, false, { delays: [5, 10], sleep: async () => {} }, existingDirNav);
  await assert.rejects(
    () => lockedSqlite.unlinkPersisted(["/account-lin.sqlite3"]),
    (err: unknown) => err instanceof DOMException && err.name === "NoModificationAllowedError",
  );
  assert.equal(calls, 4);
});

function fakeMemory(suspending = true): { mem: PionMemory; dirPtr: bigint; dirLen: bigint } {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
  const dirBytes = new TextEncoder().encode("stillfail-core");
  view(16n, BigInt(dirBytes.length)).set(dirBytes);
  const mem: PionMemory = {
    suspending,
    view,
    free() {},
    alloc: () => 1024n,
    cstr(ptr) {
      const tail = new Uint8Array(memory.buffer, Number(ptr));
      return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
    },
    answer(bytes, out) {
      new DataView(memory.buffer, Number(out), 8).setBigInt64(0, BigInt(bytes?.length ?? 0), true);
      if (!bytes) return 0n;
      view(544n, BigInt(bytes.length)).set(bytes);
      return 544n;
    },
  };
  return { mem, dirPtr: 16n, dirLen: BigInt(dirBytes.length) };
}

function stubLoadedSqlite(overrides: Partial<LoadedWasmSqlite>): LoadedWasmSqlite {
  const noopDb = {
    exec() {},
    prepare() { throw new Error("unused"); },
    changes: () => 0,
    close() {},
  };
  return {
    hasPool: false,
    opfsUnavailable: false,
    journal: "truncate",
    slots: 2,
    open: async () => noopDb,
    memory: () => noopDb,
    unlink: () => false,
    unlinkPersisted: async () => {},
    pause() {},
    capi: {
      progressHandler() {},
      stmtStatus: () => 0,
      cacheMisses: () => 0,
      stmtReadonly: () => true,
      autocommit: () => true,
    },
    ...overrides,
  };
}

test("pionSqliteOwner.deleteDatabase removes persisted OPFS files in :memory: fallback unless OPFS is permanently unavailable", async () => {
  const deletedPaths: string[][] = [];
  let finishDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => { finishDelete = resolve; });

  const owner = pionSqliteOwner("stillfail-core", async () => stubLoadedSqlite({
    hasPool: false,
    opfsUnavailable: false,
    async unlinkPersisted(paths) {
      deletedPaths.push([...paths]);
      await deleteGate;
    },
  }));
  owner.bind(async () => {}, () => {});
  const held = await owner.startHeld();
  const { mem, dirPtr, dirLen } = fakeMemory(true);
  const dirImports = owner.imports(mem, { sync() {}, read: () => undefined });
  assert.notEqual(dirImports.pion_core_dir_owner_lock_acquire(dirPtr, dirLen), 0n);

  const deletion = owner.deleteDatabase(mem, "stillfail-core", "account-lin");
  assert.ok(deletion instanceof Promise, "non-permanent fallback deleteDatabase must run async OPFS cleanup");
  assert.deepEqual(deletedPaths, [["/account-lin.sqlite3", "/account-lin.sqlite3-journal", "/account-lin.sqlite3-wal"]]);

  // Closing the owner waits for in-flight persisted deletion before releasing the directory lock.
  let closed = false;
  const closing = held.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  finishDelete();
  await deletion;
  await closing;
  assert.equal(closed, true);
});

test("pionSqliteOwner.deleteDatabase returns synchronously as a no-op when OPFS is permanently unavailable", async () => {
  let unlinkCalled = false;
  const owner = pionSqliteOwner("stillfail-core", async () => stubLoadedSqlite({
    hasPool: false,
    opfsUnavailable: true,
    async unlinkPersisted() { unlinkCalled = true; },
  }));
  owner.bind(async () => {}, () => {});
  const held = await owner.startHeld();
  const { mem, dirPtr, dirLen } = fakeMemory(false);
  const dirImports = owner.imports(mem, { sync() {}, read: () => undefined });
  assert.notEqual(dirImports.pion_core_dir_owner_lock_acquire(dirPtr, dirLen), 0n);

  const result = owner.deleteDatabase(mem, "stillfail-core", "account-lin");
  assert.equal(result, undefined);
  assert.equal(unlinkCalled, false);
  await held.close();
});

test("pionShell awaits async sql.delete under JSPI, serializes concurrent ops, and rejects without JSPI", async () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const runCase = (suspending: boolean, deleteFn: () => Promise<void>) => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
    const length = () => new DataView(memory.buffer, 512, 8);
    const shell = pionShell({
      suspending,
      view,
      free() {},
      alloc: () => 1024n,
      cstr(ptr) {
        const tail = new Uint8Array(memory.buffer, Number(ptr));
        return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
      },
      answer(bytes, out) {
        length().setBigInt64(0, BigInt(bytes?.length ?? 0), true);
        if (!bytes) return 0n;
        view(544n, BigInt(bytes.length)).set(bytes);
        return 544n;
      },
    }, "x", {
      get: () => undefined,
      set: () => {},
      delete: () => {},
    }, () => { throw new Error("unexpected open"); }, {
      totalCalls: 0,
      totalUs: 0,
      turn: () => ({}),
      table: () => ({}),
    }, () => {}, undefined, {
      deleteDatabase: deleteFn,
    });
    const sh = shell.imports;
    view(8n, 2n).set(encode("x\0"));
    assert.equal(sh.bsh_start(8n), 1);
    const ask = (op: string, args: unknown) => {
      const opBytes = encode(op + "\0");
      const argBytes = encode(JSON.stringify(args));
      view(64n, BigInt(opBytes.length)).set(opBytes);
      view(128n, BigInt(argBytes.length)).set(argBytes);
      const raw = sh.bsh_ask(64n, 128n, BigInt(argBytes.length), 512n);
      const decodePtr = (ptr: bigint) => JSON.parse(new TextDecoder().decode(view(ptr, length().getBigInt64(0, true))));
      return raw instanceof Promise ? raw.then(decodePtr) : decodePtr(raw);
    };
    return { ask, stop: sh.bsh_stop };
  };

  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const asyncShell = runCase(true, () => pending);
  const del = asyncShell.ask("sql.delete", { name: "account-lin" });
  assert.ok(del instanceof Promise);
  assert.deepEqual(asyncShell.ask("sql.open", { name: "account-lin" }), { error: "Database open in progress" });
  finish();
  assert.deepEqual(await del, { value: null });
  asyncShell.stop();

  const syncShell = runCase(false, () => Promise.resolve());
  assert.deepEqual(syncShell.ask("sql.delete", { name: "account-lin" }), {
    error: "Asynchronous database deletes require JSPI",
  });
  syncShell.stop();
});

// Run the actual worker entry with an independently controlled Wasm loader and SQLite pool.
const workerText = readFileSync(new URL("../web/src/core/pion-worker.ts", import.meta.url), "utf8");
const startWorker = stripTypeScriptTypes(workerText.slice(workerText.indexOf("export async function startPionWeb"))
  .replace("export ", "") + "\nstartPionWeb({ urls: {} })");

function startWithPool() {
  const events: string[] = [];
  const pool = Promise.withResolvers<LoadedWasmSqlite>();
  const wasm = Promise.withResolvers<void>();
  const instance = Promise.withResolvers<void>();
  const owner = pionSqliteOwner("stillfail-core", () => { events.push("pool"); return pool.promise; });
  const startHeld = owner.startHeld;
  owner.startHeld = async () => {
    const held = await startHeld();
    const close = held.close;
    held.close = () => { events.push("close"); return close(); };
    return held;
  };
  const sqlite = stubLoadedSqlite({ hasPool: true, pause() { events.push("pause"); } });
  const boot: Promise<{ stop(): Promise<void> }> = runInNewContext(startWorker, {
    TextEncoder, WEB_METER: {}, pionCrypto: {}, pionZstd: {}, prefetchCoreWords() {},
    WebStorage: class { async close() { events.push("storage"); } },
    WorkerSubMux: class { clear() {} }, FocusWindowMux: class { clear() {} },
    pionSqliteOwner: () => owner,
    pionShell: () => ({ shutdown() { events.push("shutdown"); } }),
    async loadPionCoreArtifacts() {
      events.push("wasm");
      await wasm.promise;
      return [{}, {}];
    },
    async loadAsyncPionCore(_mod: unknown, _rt: unknown, _emit: unknown, imports: Function) {
      imports(() => {}, {}, {});
      events.push("instantiate");
      await instance.promise;
      return {
        async start() { events.push("start"); return true; },
        async onWake() { return -1n; },
        async stop() { events.push("stop"); },
      };
    },
  });
  return { boot, pool, sqlite, wasm, instance, events };
}

test("the SQLite pool opens during the Wasm download and both must finish before core.start", async () => {
  const { boot, wasm, instance, pool, sqlite, events } = startWithPool();
  assert.deepEqual([...events].sort(), ["pool", "wasm"]);
  wasm.resolve();
  instance.resolve();
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(events.slice(2), ["instantiate"]);
  pool.resolve(sqlite);
  const web = await boot;
  assert.deepEqual(events.slice(2), ["instantiate", "start"]);
  await web.stop();
  assert.deepEqual(events.slice(4), ["close", "stop", "shutdown", "pause", "storage"]);
});

for (const failure of ["download", "instantiate", "pool", "both"]) {
  test(`worker startup cleans up both sides before rejecting (failed: ${failure})`, async () => {
    const { boot, wasm, instance, pool, sqlite, events } = startWithPool();
    assert.deepEqual([...events].sort(), ["pool", "wasm"]);
    const error = new Error(failure);
    const rejected = assert.rejects(boot, e => e === error);
    if (failure === "pool" || failure === "both") pool.reject(failure === "both" ? new Error("pool") : error);
    else if (failure === "download") wasm.reject(error);
    else pool.resolve(sqlite);
    await new Promise<void>(done => setImmediate(done));
    assert.equal(events.includes("storage"), false);
    if (failure === "download") pool.resolve(sqlite);
    else {
      wasm.resolve();
      await new Promise<void>(done => setImmediate(done));
      if (failure === "pool") instance.resolve();
      else instance.reject(error);
    }
    await rejected;
    assert.ok(!events.includes("start"));
    assert.deepEqual(events.slice(2), [
      ...(failure === "download" ? [] : ["instantiate"]),
      ...(failure === "download" || failure === "instantiate" ? ["close"] : []),
      ...(failure === "pool" ? ["stop"] : []),
      ...(failure === "download" ? [] : ["shutdown"]),
      ...(failure === "download" || failure === "instantiate" ? ["pause"] : []),
      "storage",
    ]);
  });
}

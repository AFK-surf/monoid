import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { retryBoot } from "../web/src/app/boot-fetch.ts";
import type { PionMemory } from "../web/src/core/pion-host.ts";
import { pionSqliteOwner } from "../web/src/core/pion-sqlite.ts";
import type { LoadedWasmSqlite, LoadSqliteOptions } from "../web/src/core/sqlite.ts";

const sqliteSource = readFileSync(new URL("../web/src/core/sqlite.ts", import.meta.url), "utf8");
const sqliteAdapter = stripTypeScriptTypes(
  sqliteSource
    .slice(sqliteSource.indexOf("export async function loadSqlite"))
    .replace(/^export /gm, "")
    .replace('import("@sqlite.org/sqlite-wasm")', "module"),
);

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

async function runLoadSqlite(
  installOpfsSAHPoolVfs: (opts: Record<string, unknown>) => Promise<unknown>,
  requirePool = false,
  options: LoadSqliteOptions = {},
  navigatorOverride?: unknown,
): Promise<LoadedWasmSqlite> {
  return runInNewContext(sqliteAdapter + "\nloadSqlite(requirePool, options)", {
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

function fakeNavWithDir() {
  return {
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async () => ({}),
      }),
    },
  };
}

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
    prepare() {
      throw new Error("unused");
    },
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

test("unlinkPersisted serializes overlapping fallback cleanups so pauseVfs never races an active unlink", async () => {
  const files = new Set(["/account-a.sqlite3", "/account-b.sqlite3"]);
  let paused = false;
  let activeCleanup = 0;
  let maxConcurrent = 0;
  let pausedUnlinkCalls = 0;
  let installCalls = 0;
  const firstInstallGate = deferred();
  const secondUnpauseGate = deferred();
  const events: string[] = [];

  const pool = {
    getFileNames: () => [...files],
    getCapacity: () => 12,
    reserveMinimumCapacity: async () => 12,
    isPaused: () => paused,
    async unpauseVfs() {
      events.push("unpause:start");
      await secondUnpauseGate.promise;
      paused = false;
      events.push("unpause:end");
    },
    unlink(path: string) {
      if (paused) pausedUnlinkCalls++;
      events.push(`unlink:${path}`);
      return files.delete(path);
    },
    pauseVfs() {
      events.push("pause");
      paused = true;
      activeCleanup--;
    },
    OpfsSAHPoolDb: class {
      exec() {}
      close() {}
    },
  };

  const sqlite = await runLoadSqlite(
    async () => {
      installCalls++;
      if (installCalls === 1) throw new DOMException("quota", "QuotaExceededError");
      activeCleanup++;
      maxConcurrent = Math.max(maxConcurrent, activeCleanup);
      events.push(`install:${installCalls}`);
      if (installCalls === 2) await firstInstallGate.promise;
      return pool;
    },
    false,
    { delays: [5], sleep: async () => {} },
    fakeNavWithDir(),
  );

  const first = sqlite.unlinkPersisted(["/account-a.sqlite3"]);
  const second = sqlite.unlinkPersisted(["/account-b.sqlite3"]);
  await flushMicrotasks();

  // Second cleanup must wait until the first cleanup finishes and pauses the VFS.
  assert.equal(installCalls, 2);
  assert.equal(maxConcurrent, 1);

  firstInstallGate.resolve();
  await first;
  await flushMicrotasks();

  assert.equal(installCalls, 3);
  assert.equal(paused, true);
  secondUnpauseGate.resolve();
  await second;

  assert.equal(maxConcurrent, 1);
  assert.equal(pausedUnlinkCalls, 0);
  assert.deepEqual([...files], []);
  assert.equal(paused, true);
  assert.deepEqual(events, [
    "install:2",
    "unlink:/account-a.sqlite3",
    "pause",
    "install:3",
    "unpause:start",
    "unpause:end",
    "unlink:/account-b.sqlite3",
    "pause",
  ]);
});

test("unlinkPersisted keeps the queue healthy for later cleanups after an earlier failure", async () => {
  const files = new Set(["/account-a.sqlite3", "/account-b.sqlite3"]);
  let paused = false;
  let installCalls = 0;
  const pool = {
    getFileNames: () => [...files],
    getCapacity: () => 12,
    reserveMinimumCapacity: async () => 12,
    isPaused: () => paused,
    async unpauseVfs() {
      paused = false;
    },
    unlink(path: string) {
      return files.delete(path);
    },
    pauseVfs() {
      paused = true;
    },
    OpfsSAHPoolDb: class {
      exec() {}
      close() {}
    },
  };

  const sqlite = await runLoadSqlite(
    async () => {
      installCalls++;
      if (installCalls === 1) throw new DOMException("quota", "QuotaExceededError");
      if (installCalls <= 3) throw new DOMException("locked", "NoModificationAllowedError");
      return pool;
    },
    false,
    { delays: [5], sleep: async () => {} },
    fakeNavWithDir(),
  );

  const first = sqlite.unlinkPersisted(["/account-a.sqlite3"]);
  const second = sqlite.unlinkPersisted(["/account-b.sqlite3"]);

  await assert.rejects(
    () => first,
    (err: unknown) => err instanceof DOMException && err.name === "NoModificationAllowedError",
  );
  await second;
  assert.deepEqual([...files], ["/account-a.sqlite3"]);
  assert.equal(paused, true);
});

test("unlinkPersisted with a live pool serializes behind an in-flight open", async () => {
  const files = new Set(["/account-b.sqlite3"]);
  const reserveGate = deferred();
  const events: string[] = [];
  let reserveCalls = 0;

  const pool = {
    getFileNames: () => [...files],
    getCapacity: () => 12,
    async reserveMinimumCapacity() {
      reserveCalls++;
      if (reserveCalls >= 1) {
        events.push("reserve:start");
        await reserveGate.promise;
        events.push("reserve:end");
      }
      return 12;
    },
    unlink(path: string) {
      events.push(`unlink:${path}`);
      return files.delete(path);
    },
    pauseVfs() {},
    OpfsSAHPoolDb: class {
      readonly path: string;
      constructor(path: string) {
        this.path = path;
        events.push(`open:${path}`);
        files.add(path);
      }
      exec() {}
      close() {}
    },
  };

  const sqlite = await runLoadSqlite(async () => pool, false, { delays: [5], sleep: async () => {} });

  const opening = sqlite.open("/account-a.sqlite3");
  const unlinking = sqlite.unlinkPersisted(["/account-b.sqlite3"]);
  await flushMicrotasks();

  // unlinkPersisted must wait on the pool queue behind open().
  assert.equal(files.has("/account-b.sqlite3"), true);
  assert.equal(sqlite.freeCapacity?.(), 0);

  reserveGate.resolve();
  await Promise.all([opening, unlinking]);

  assert.equal(files.has("/account-b.sqlite3"), false);
  assert.deepEqual(events, [
    "reserve:start",
    "reserve:end",
    "open:/account-a.sqlite3",
    "unlink:/account-b.sqlite3",
  ]);
  assert.ok((sqlite.freeCapacity?.() ?? 0) > 0);
});

test("pionSqliteOwner.close waits for all overlapping fallback deletions even if a later delete settles first", async () => {
  const gateA = deferred();
  const gateB = deferred();
  let pauseCalls = 0;

  const owner = pionSqliteOwner("stillfail-core", async () =>
    stubLoadedSqlite({
      hasPool: false,
      opfsUnavailable: false,
      pause() {
        pauseCalls++;
      },
      async unlinkPersisted(paths) {
        if (paths[0] === "/account-a.sqlite3") await gateA.promise;
        else await gateB.promise;
      },
    }),
  );
  owner.bind(async () => {}, () => {});
  const held = await owner.startHeld();
  const { mem, dirPtr, dirLen } = fakeMemory(true);
  const dirImports = owner.imports(mem, { sync() {}, read: () => undefined });
  assert.notEqual(dirImports.pion_core_dir_owner_lock_acquire(dirPtr, dirLen), 0n);

  const deleteA = owner.deleteDatabase(mem, "stillfail-core", "account-a");
  const deleteB = owner.deleteDatabase(mem, "stillfail-core", "account-b");
  assert.ok(deleteA instanceof Promise);
  assert.ok(deleteB instanceof Promise);

  // Finish the second delete first while the first delete is still in flight.
  gateB.resolve();
  await deleteB;

  let closed = false;
  const closing = held.close().then(() => {
    closed = true;
  });
  await flushMicrotasks();

  assert.equal(closed, false, "close must wait for earlier in-flight deleteA");
  assert.equal(pauseCalls, 0, "pause must not run while deleteA is still active");

  gateA.resolve();
  await deleteA;
  await closing;

  assert.equal(closed, true);
  assert.equal(pauseCalls, 1);
});

test("pionSqliteOwner.close drains late-rejecting deletions and run() syncs inMemory and drains all deletions", async () => {
  // Subcase A: earlier delete rejects after later delete succeeded.
  const gateA = deferred();
  const gateB = deferred();
  let pauseA = 0;
  const ownerA = pionSqliteOwner("stillfail-core", async () =>
    stubLoadedSqlite({
      hasPool: false,
      opfsUnavailable: false,
      pause() {
        pauseA++;
      },
      async unlinkPersisted(paths) {
        if (paths[0] === "/account-a.sqlite3") await gateA.promise;
        else await gateB.promise;
      },
    }),
  );
  ownerA.bind(async () => {}, () => {});
  const heldA = await ownerA.startHeld();
  const { mem: memA, dirPtr: ptrA, dirLen: lenA } = fakeMemory(true);
  assert.notEqual(ownerA.imports(memA, { sync() {}, read: () => undefined }).pion_core_dir_owner_lock_acquire(ptrA, lenA), 0n);

  const delA1 = ownerA.deleteDatabase(memA, "stillfail-core", "account-a");
  const delA2 = ownerA.deleteDatabase(memA, "stillfail-core", "account-b");
  assert.ok(delA1 instanceof Promise && delA2 instanceof Promise);
  const rejectCheck = assert.rejects(() => delA1, /opfs busy/);

  gateB.resolve();
  await delA2;

  let closedA = false;
  const closingA = heldA.close().then(() => {
    closedA = true;
  });
  await flushMicrotasks();
  assert.equal(closedA, false);
  assert.equal(pauseA, 0);

  gateA.reject(new Error("opfs busy"));
  await rejectCheck;
  await closingA;
  assert.equal(closedA, true);
  assert.equal(pauseA, 1);

  // Subcase B: owner.run() handles hasPool=false consistently and drains overlapping deletes.
  const runGate1 = deferred();
  const runGate2 = deferred();
  let runPauses = 0;
  let memoryOpens = 0;
  const origLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
  Object.defineProperty(globalThis.navigator, "locks", {
    configurable: true,
    value: {
      request(_name: string, _opts: unknown, cb: (lock: object) => Promise<unknown>) {
        return cb({});
      },
    },
  });
  try {
    const ownerB = pionSqliteOwner("stillfail-core", async () =>
      stubLoadedSqlite({
        hasPool: false,
        opfsUnavailable: false,
        memory() {
          memoryOpens++;
          return {
            exec() {},
            prepare() {
              throw new Error("unused");
            },
            changes: () => 0,
            close() {},
          };
        },
        pause() {
          runPauses++;
        },
        async unlinkPersisted(paths) {
          if (paths[0] === "/account-a.sqlite3") await runGate1.promise;
          else await runGate2.promise;
        },
      }),
    );
    ownerB.bind(async () => {}, () => {});
    const { mem: memB, dirPtr: ptrB, dirLen: lenB } = fakeMemory(true);
    let del1!: Promise<void>;
    let del2!: Promise<void>;
    let runDone = false;
    const running = ownerB.run(async () => {
      assert.notEqual(ownerB.imports(memB, { sync() {}, read: () => undefined }).pion_core_dir_owner_lock_acquire(ptrB, lenB), 0n);
      const db = await ownerB.open("account-a");
      db.close();
      assert.equal(memoryOpens, 1);
      const p1 = ownerB.deleteDatabase(memB, "stillfail-core", "account-a");
      const p2 = ownerB.deleteDatabase(memB, "stillfail-core", "account-b");
      assert.ok(p1 instanceof Promise && p2 instanceof Promise);
      del1 = p1;
      del2 = p2;
      runGate2.resolve();
      await del2;
      return "ok";
    });
    void running.then(() => {
      runDone = true;
    });
    await flushMicrotasks();
    assert.equal(runDone, false, "run() must wait for earlier in-flight delete before pausing");
    assert.equal(runPauses, 0);

    runGate1.resolve();
    await del1;
    const res = await running;
    assert.deepEqual(res, { held: true, value: "ok" });
    assert.equal(runPauses, 1);
  } finally {
    if (origLocks) Object.defineProperty(globalThis.navigator, "locks", origLocks);
    else delete (globalThis.navigator as { locks?: unknown }).locks;
  }
});

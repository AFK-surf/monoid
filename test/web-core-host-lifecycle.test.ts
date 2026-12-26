import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadAsyncPionCore, loadPionCore, PendingStorage, type PionMemory } from "../web/src/core/pion-host.ts";

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

interface FixtureOpts {
  onSend?: (j: bigint, jl: bigint, b: bigint, bl: bigint) => void | Promise<void>;
  onWake?: () => bigint | Promise<bigint>;
  onAlloc?: (size: bigint, defaultAlloc: (size: bigint) => bigint) => bigint;
  onFree?: (ptr: bigint) => void;
}

function setupWasmMocks(t: TestContext, memory: WebAssembly.Memory, exports: Record<string, unknown>, jspi: boolean) {
  const fakeMod = { __fakeHostMod: true } as unknown as WebAssembly.Module;
  t.mock.method(WebAssembly.Module, "imports", () => []);
  t.mock.method(WebAssembly, "instantiate", async () => ({ exports: { memory, ...exports } }) as unknown as WebAssembly.Instance);
  if (jspi) {
    const ws = WebAssembly as unknown as { Suspending?: unknown; promising?: unknown };
    const origSuspending = ws.Suspending;
    const origPromising = ws.promising;
    ws.Suspending = class {
      fn: Function;
      constructor(fn: Function) {
        this.fn = fn;
      }
    };
    ws.promising = (fn: Function) => fn;
    t.after(() => {
      ws.Suspending = origSuspending;
      ws.promising = origPromising;
    });
  }
  return fakeMod;
}

async function createAsyncFixture(t: TestContext, opts: FixtureOpts = {}) {
  const memory = new WebAssembly.Memory({ initial: 2 });
  let top = 1024n;
  const defaultAlloc = (size: bigint) => {
    const at = top;
    top += (size + 7n) & ~7n;
    return at;
  };
  let imports!: Record<string, (...args: never[]) => unknown>;
  const api = {
    pion_ptr_alloc(size: bigint) {
      return opts.onAlloc ? opts.onAlloc(size, defaultAlloc) : defaultAlloc(size);
    },
    pion_ptr_free(ptr: bigint) {
      opts.onFree?.(ptr);
    },
    pion_rc_inc() {},
    pion_rc_dec() {},
  };
  const exports = {
    pion_core_runtime_start: () => 1,
    pion_core_runtime_send: (j: bigint, jl: bigint, b: bigint, bl: bigint) => opts.onSend?.(j, jl, b, bl),
    pion_core_runtime_on_wake: () => (opts.onWake ? opts.onWake() : -1n),
    pion_core_runtime_stop: () => {},
  };
  const mod = setupWasmMocks(t, memory, exports, true);
  const traps: unknown[] = [];
  let capturedMem!: PionMemory;
  const core = await loadAsyncPionCore(
    mod,
    () => ({
      imports: { pion_rt: (imports = api as unknown as typeof imports) as unknown as WebAssembly.ModuleImports & typeof api },
      bindExports() {},
    }),
    () => {},
    (_view, mem) => {
      capturedMem = mem;
      return {
        bsh_wait() { return 0; },
        bsh_ask() { return 0n; },
        pion_core_accounts_sync_dir() { return 0; },
        pion_core_accounts_read() { return 0; },
        pion_core_accounts_write_atomic() { return 0; },
        pion_core_accounts_remove_atomic() { return 0; },
      };
    },
    error => traps.push(error),
  );
  await core.start("", "", false);
  return { core, memory, imports, mem: capturedMem, traps };
}

test("borrow does not re-enter pion_ptr_free on a trapped Wasm core and preserves the original trap error", async (t) => {
  let trapped = false;
  let freeAfterTrap = 0;
  const trapErr = new WebAssembly.RuntimeError("wasm unreachable");

  const { core, traps } = await createAsyncFixture(t, {
    onSend() {
      trapped = true;
      throw trapErr;
    },
    onFree() {
      if (trapped) {
        freeAfterTrap++;
        throw new Error("pion_ptr_free re-entered trapped instance");
      }
    },
  });

  await assert.rejects(core.send("hello", new Uint8Array([1, 2])), (err) => err === trapErr);
  assert.equal(freeAfterTrap, 0, "trapped async Wasm instance must not be re-entered via pion_ptr_free");
  assert.deepEqual(traps, [trapErr]);

  // Also verify synchronous loadPionCore does not call pion_ptr_free on WebAssembly.RuntimeError.
  let syncTrapped = false;
  let syncFreeAfterTrap = 0;
  const syncTrapErr = new WebAssembly.RuntimeError("sync trap");
  const memory = new WebAssembly.Memory({ initial: 2 });
  let top = 1024n;
  const syncMod = setupWasmMocks(
    t,
    memory,
    {
      pion_core_runtime_start: () => 1,
      pion_core_runtime_send() {
        syncTrapped = true;
        throw syncTrapErr;
      },
      pion_core_runtime_on_wake: () => -1n,
      pion_core_runtime_stop: () => {},
    },
    false,
  );
  const syncCore = await loadPionCore(
    syncMod,
    () => ({
      imports: {
        pion_rt: {
          pion_ptr_alloc(size: bigint) {
            const at = top;
            top += (size + 7n) & ~7n;
            return at;
          },
          pion_ptr_free() {
            if (syncTrapped) {
              syncFreeAfterTrap++;
              throw new Error("sync free masked trap");
            }
          },
          pion_rc_inc() {},
          pion_rc_dec() {},
        },
      },
      bindExports() {},
    }),
    () => {},
    () => ({}),
  );
  assert.throws(() => syncCore.send("hello", new Uint8Array([1])), (err) => err === syncTrapErr);
  assert.equal(syncFreeAfterTrap, 0, "trapped sync Wasm instance must not be re-entered via pion_ptr_free");
});

test("mem.answer leaves outLen zeroed on alloc/copy failure, frees bad allocation, and survives memory.grow", async (t) => {
  const freed: bigint[] = [];
  let mode: "ok" | "oom" | "oob" | "grow" = "ok";
  let memory!: WebAssembly.Memory;
  const badPtr = 10_000_000n;

  const fixture = await createAsyncFixture(t, {
    onAlloc(size, defaultAlloc) {
      if (mode === "oom") throw new Error("oom");
      if (mode === "oob") return badPtr;
      if (mode === "grow") memory.grow(1);
      return defaultAlloc(size);
    },
    onFree(ptr) {
      freed.push(ptr);
    },
  });
  memory = fixture.memory;
  const outLenPtr = 64n;
  const readOutLen = () => new DataView(memory.buffer).getBigInt64(Number(outLenPtr), true);
  new DataView(memory.buffer).setBigInt64(Number(outLenPtr), 0n, true);

  // Case A: alloc throws -> outLen must remain 0n.
  mode = "oom";
  assert.throws(() => fixture.mem.answer(new Uint8Array([1, 2, 3]), outLenPtr), /oom/);
  assert.equal(readOutLen(), 0n, "outLen must not be written before alloc succeeds");

  // Case B: view().set() throws -> badPtr is freed and outLen remains 0n.
  mode = "oob";
  assert.throws(() => fixture.mem.answer(new Uint8Array([1, 2, 3]), outLenPtr), RangeError);
  assert.deepEqual(freed, [badPtr]);
  assert.equal(readOutLen(), 0n, "outLen must remain 0n when copy fails");

  // Case C: alloc grows memory -> answer writes outLen in the grown buffer and copies bytes.
  mode = "grow";
  const ptr = fixture.mem.answer(new Uint8Array([4, 5]), outLenPtr);
  assert.ok(ptr > 0n);
  assert.equal(readOutLen(), 2n);
  assert.deepEqual(Array.from(fixture.mem.view(ptr, 2n)), [4, 5]);
});

test("PendingStorage.stop restores stop depth when run throws or rejects before running action", async () => {
  const storage = new PendingStorage();

  // Synchronous throw from run
  assert.throws(
    () => storage.stop(() => { throw new Error("scheduler unavailable"); }, async () => {}),
    /scheduler unavailable/,
  );

  // Rejected promise from run before action runs
  await assert.rejects(
    storage.stop(() => Promise.reject(new Error("queue rejected")), async () => {}),
    /queue rejected/,
  );

  // A subsequent issued + delivered call must still be removed cleanly (stop depth back to 0).
  const alreadyHandled = Promise.reject(new Error("already delivered failure"));
  alreadyHandled.catch(() => {});
  storage.issued(alreadyHandled);
  storage.delivered(alreadyHandled);

  // A healthy stop must succeed without surfacing the already-delivered call.
  await storage.stop(action => action(), async () => {});
});

test("loadAsyncPionCore.send rejects immediately after trap without mutating Wasm queued counters", async (t) => {
  const trapErr = new Error("live failure");
  const { core, memory, imports } = await createAsyncFixture(t, {
    onSend() {
      throw trapErr;
    },
  });

  const queuedWord = Number((imports.mb_core_queued_word as () => bigint)());
  const readWaiting = () => new DataView(memory.buffer).getBigInt64(queuedWord, true);

  await assert.rejects(core.send("first"), (err) => err === trapErr);
  assert.equal(core.isTrapped(), true);
  assert.equal(readWaiting(), 0n);

  // After trap, send() must reject immediately without incrementing waiting/openWaiting or writing Wasm memory.
  const late = core.send('{"id":7,"subscribe":{"topic":"chat"}}');
  assert.equal(readWaiting(), 0n, "trapped core must not mutate Wasm queued word on send()");
  assert.equal((imports.mb_core_open_waiting as () => bigint)(), 0n, "trapped core must not increment openWaiting on send()");
  await assert.rejects(late, (err) => err === trapErr);
});

test("pump recovers cleanly instead of deadlocking when MessageChannel throws during yieldTurn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const origMessageChannel = globalThis.MessageChannel;
  (globalThis as unknown as { MessageChannel: unknown }).MessageChannel = class {
    constructor() {
      throw new Error("MessageChannel unavailable");
    }
  };
  t.after(() => {
    (globalThis as unknown as { MessageChannel: unknown }).MessageChannel = origMessageChannel;
  });

  let wakeSteps = 0;
  let sendCount = 0;
  let core!: Awaited<ReturnType<typeof createAsyncFixture>>["core"];
  const fixture = await createAsyncFixture(t, {
    onWake() {
      wakeSteps++;
      if (wakeSteps === 1) {
        // Schedule a second wake with no queued tasks so pump() calls yieldTurn().
        queueMicrotask(() => void core.onWake());
      }
      return 7n;
    },
    onSend() {
      sendCount++;
    },
  });
  core = fixture.core;

  const firstWake = core.onWake();
  await settled();
  t.mock.timers.tick(0);
  await settled();

  let sendDone = false;
  const sendPromise = core.send("after-yield").then(() => { sendDone = true; });
  await settled();
  t.mock.timers.tick(0);
  await settled();

  assert.equal(await firstWake, 7n);
  assert.equal(wakeSteps, 2, "second wake must still run after MessageChannel throws");
  assert.equal(sendDone, true, "pump must not stay stuck with pumping=true");
  await sendPromise;
  assert.equal(sendCount, 1);
  assert.deepEqual(unhandled, []);
});

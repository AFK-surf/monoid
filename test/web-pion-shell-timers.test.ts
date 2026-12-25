import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PendingStorage } from "../web/src/core/pion-host.ts";
import { pionShell, type Database, type PionShellOptions } from "../web/src/core/pion-shell.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
const encode = (text: string) => new TextEncoder().encode(text);
const unused = (): never => { throw new Error("unexpected host operation"); };

function fakeTimers(t: TestContext) {
  let now = 0n;
  let nextId = 1;
  type Entry = { id: number; at: bigint; fn: () => void };
  const active = new Map<number, Entry>();
  const requestedDelays: number[] = [];
  const cleared: number[] = [];

  t.mock.method(globalThis, "setTimeout", (fn: (...args: unknown[]) => void, delay?: number) => {
    const raw = Number(delay ?? 0);
    requestedDelays.push(raw);
    // Match V8/Node/WHATWG 32-bit signed timeout overflow: values above 2^31 - 1 clamp to 1 ms.
    const effective = !Number.isFinite(raw) || raw > MAX_TIMEOUT_MS || raw < 1 ? 1n : BigInt(Math.trunc(raw));
    const id = nextId++;
    active.set(id, { id, at: now + effective, fn: () => fn() });
    return id as unknown as ReturnType<typeof setTimeout>;
  });

  t.mock.method(globalThis, "clearTimeout", (handle: ReturnType<typeof setTimeout> | undefined) => {
    const id = handle as unknown as number;
    if (active.delete(id)) cleared.push(id);
  });

  return {
    requestedDelays,
    cleared,
    activeCount: () => active.size,
    now: () => now,
    advance(ms: bigint) {
      const target = now + ms;
      for (;;) {
        let soonest: Entry | undefined;
        for (const entry of active.values()) {
          if (entry.at <= target && (!soonest || entry.at < soonest.at || (entry.at === soonest.at && entry.id < soonest.id))) {
            soonest = entry;
          }
        }
        if (!soonest) break;
        active.delete(soonest.id);
        now = soonest.at;
        soonest.fn();
      }
      now = target;
    },
  };
}

function makeHost(opts?: {
  suspending?: boolean;
  get?: (key: string) => Uint8Array | undefined | Promise<Uint8Array | undefined>;
  open?: (name: string) => Database | Promise<Database>;
  options?: PionShellOptions;
}) {
  const suspending = opts?.suspending ?? true;
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
  const length = () => new DataView(memory.buffer, 512, 8);
  const pending = new PendingStorage();
  const shell = pionShell(
    {
      suspending,
      view,
      free: unused,
      alloc: () => 1024n,
      cstr(ptr) {
        const tail = new Uint8Array(memory.buffer, Number(ptr));
        return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
      },
      answer(bytes, out) {
        assert.equal(out, 512n);
        length().setBigInt64(0, BigInt(bytes?.length ?? 0), true);
        if (!bytes) return 0n;
        view(544n, BigInt(bytes.length)).set(bytes);
        return 544n;
      },
    },
    "x",
    { get: opts?.get ?? unused, set: unused, delete: unused },
    opts?.open ?? unused,
    { totalCalls: 0, totalUs: 0, turn: unused, table: unused },
    () => {},
    suspending ? pending : undefined,
    opts?.options,
  );
  const sh = shell.imports;
  view(8n, 24n).set(encode("x\0storage.get\0"));
  const start = () => assert.equal(sh.bsh_start(8n), 1);
  start();
  return {
    start,
    stop: sh.bsh_stop,
    wait: (ms = 0n) => sh.bsh_wait(ms, 512n),
    storageGet(id: bigint) {
      const args = encode(JSON.stringify({ key: "k" }));
      view(48n, BigInt(args.length)).set(args);
      sh.bsh_call(id, 10n, 48n, BigInt(args.length), 0n, 0n, 0);
    },
    ask(op: string, args: object) {
      const opBytes = encode(op + "\0");
      const argBytes = encode(JSON.stringify(args));
      view(1024n, BigInt(opBytes.length)).set(opBytes);
      view(1088n, BigInt(argBytes.length)).set(argBytes);
      const ptr = sh.bsh_ask(1024n, 1088n, BigInt(argBytes.length), 512n);
      assert.equal(typeof ptr, "bigint");
      const size = length().getBigInt64(0, true);
      return JSON.parse(new TextDecoder().decode(view(ptr as bigint, size)));
    },
    take(ptr: bigint) {
      assert.ok(ptr !== 0n);
      const size = length().getBigInt64(0, true);
      const bytes = view(ptr, size);
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const id = header.getBigUint64(0, true);
      const flag = bytes[8];
      const end = 13 + header.getUint32(9, true);
      const text = new TextDecoder().decode(bytes.subarray(13, end));
      return { id, flag, text, payload: flag === 1 ? [...bytes.subarray(end)] : undefined };
    },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

test("bsh_wait chunks delays beyond 32-bit setTimeout limit without premature wake", async (t) => {
  const timers = fakeTimers(t);
  const h = makeHost();

  const delay = BigInt(MAX_TIMEOUT_MS) + 1n;
  const pending = h.wait(delay);
  assert.ok(pending instanceof Promise);

  let settled = false;
  let result: bigint | undefined;
  void pending.then((ptr) => {
    settled = true;
    result = ptr;
  });

  assert.deepEqual(timers.requestedDelays, [MAX_TIMEOUT_MS]);
  assert.equal(timers.activeCount(), 1);

  // Advancing 1 ms must not wake prematurely (regression: overflowed setTimeout clamped to 1 ms).
  timers.advance(1n);
  await flushMicrotasks();
  assert.equal(settled, false, "bsh_wait woke prematurely after 1 ms on 32-bit timeout overflow");

  // Advancing to MAX_TIMEOUT_MS arms the second chunk (1 ms) without resolving yet.
  timers.advance(BigInt(MAX_TIMEOUT_MS - 1));
  await flushMicrotasks();
  assert.equal(settled, false, "bsh_wait resolved before remaining 1 ms chunk elapsed");
  assert.deepEqual(timers.requestedDelays, [MAX_TIMEOUT_MS, 1]);
  assert.equal(timers.activeCount(), 1);

  // Final 1 ms completes the exact requested wait.
  timers.advance(1n);
  await flushMicrotasks();
  assert.equal(settled, true);
  assert.equal(result, 0n);
  assert.equal(timers.activeCount(), 0);
});

test("bsh_wait cancels multi-chunk and INT64_MAX timers cleanly on early reply or shutdown", async (t) => {
  const timers = fakeTimers(t);
  let resolveRead!: (v: Uint8Array | undefined) => void;
  const h = makeHost({
    get: () => new Promise<Uint8Array | undefined>((r) => { resolveRead = r; }),
  });

  // Case 1: 5,000,000,000 ms wait interrupted by an async reply during chunk #2.
  h.storageGet(42n);
  const waitReply = h.wait(5_000_000_000n);
  assert.ok(waitReply instanceof Promise);
  assert.deepEqual(timers.requestedDelays, [MAX_TIMEOUT_MS]);

  timers.advance(BigInt(MAX_TIMEOUT_MS));
  await flushMicrotasks();
  assert.deepEqual(timers.requestedDelays, [MAX_TIMEOUT_MS, MAX_TIMEOUT_MS]);
  assert.equal(timers.activeCount(), 1);

  resolveRead(Uint8Array.of(9, 8));
  const ptr = await waitReply;
  assert.deepEqual(h.take(ptr), { id: 42n, flag: 1, text: "{}", payload: [9, 8] });
  assert.equal(timers.activeCount(), 0, "expected active chunk timer to be cleared when reply arrives");

  // Advancing far into the future must not fire any leftover timer.
  timers.advance(10_000_000_000n);
  await flushMicrotasks();
  assert.equal(h.wait(0n), 0n);

  // Case 2: INT64_MAX wait interrupted by bsh_stop() during chunk #2, then restarted cleanly.
  const beforeMax = timers.requestedDelays.length;
  const maxWait = h.wait(0x7fffffffffffffffn);
  assert.ok(maxWait instanceof Promise);
  assert.deepEqual(timers.requestedDelays.slice(beforeMax), [MAX_TIMEOUT_MS]);

  timers.advance(BigInt(MAX_TIMEOUT_MS));
  await flushMicrotasks();
  assert.deepEqual(timers.requestedDelays.slice(beforeMax), [MAX_TIMEOUT_MS, MAX_TIMEOUT_MS]);
  assert.equal(timers.activeCount(), 1);

  h.stop();
  assert.equal(await maxWait, 0n);
  assert.equal(timers.activeCount(), 0, "expected INT64_MAX active chunk timer to be cleared on stop");

  h.start();
  const afterRestart = h.wait(50n);
  assert.ok(afterRestart instanceof Promise);
  timers.advance(50n);
  assert.equal(await afterRestart, 0n);
  assert.equal(timers.activeCount(), 0);
});

test("bsh_wait on a stopped shell returns 0n without arming an orphan timer", async (t) => {
  const timers = fakeTimers(t);
  const h = makeHost();

  h.stop();
  const stoppedWait = h.wait(5000n);
  assert.equal(stoppedWait, 0n, "expected stopped shell wait to return 0n synchronously");
  assert.equal(timers.activeCount(), 0, "expected no timer to be armed on a stopped shell");

  // Restarting and waiting again must not fail with Concurrent shell wait.
  h.start();
  const nextWait = h.wait(100n);
  assert.ok(nextWait instanceof Promise);
  timers.advance(100n);
  assert.equal(await nextWait, 0n);
  assert.equal(timers.activeCount(), 0);
});

test("shutdown records failed db.close() so restart refuses reopening poisoned SAH pool database", () => {
  const fakeDb = (failClose: boolean): Database => ({
    beginStep: unused,
    endStep: unused,
    stepPreempted: undefined,
    execWithin: unused,
    exec: unused,
    run: unused,
    all: unused,
    runWithin: unused,
    allWithin: unused,
    inTransaction: () => false,
    close() {
      if (failClose) throw new Error("close boom");
    },
  });

  let opens = 0;
  const h = makeHost({
    suspending: false,
    open: () => fakeDb(++opens === 1),
    options: {
      deleteDatabase: () => {},
    },
  });

  assert.deepEqual(h.ask("sql.open", { name: "account-alice" }), { value: { id: 1 } });
  assert.throws(() => h.stop(), /close boom/);

  h.start();
  assert.deepEqual(h.ask("sql.open", { name: "account-alice" }), { error: "Database close failed" });
  assert.deepEqual(h.ask("sql.delete", { name: "account-alice" }), { error: "Database close failed" });
  assert.equal(opens, 1);
  h.stop();
});

test("async sql.delete without JSPI rejects synchronously without unhandled promise rejection", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => { process.off("unhandledRejection", onUnhandled); });

  let rejectDelete!: (err: Error) => void;
  const h = makeHost({
    suspending: false,
    options: {
      deleteDatabase: () => new Promise<void>((_, reject) => { rejectDelete = reject; }),
    },
  });

  assert.deepEqual(h.ask("sql.delete", { name: "account-bob" }), {
    error: "Asynchronous database deletes require JSPI",
  });
  rejectDelete(new Error("late delete failure"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  h.stop();
});

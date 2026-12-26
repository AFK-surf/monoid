import assert from "node:assert/strict";
import test from "node:test";
import { Told, TOLD_EVERY_MS, TOLD_SILENT_MS } from "../src/move/told.ts";
import type { Fibers } from "../src/ops/fibers.ts";

interface ScheduledTimer {
  id: number;
  at: number;
  every?: number;
  fn: () => void | Promise<void>;
  stopped: boolean;
  stopCalls: number;
  fired: boolean;
}

function fakeFibers() {
  let now = 0;
  let nextId = 0;
  const timers: ScheduledTimer[] = [];

  const fibers = {
    now: () => now,
    after(ms: number, fn: () => void | Promise<void>) {
      const t: ScheduledTimer = { id: ++nextId, at: now + ms, fn, stopped: false, stopCalls: 0, fired: false };
      timers.push(t);
      return () => {
        t.stopCalls++;
        t.stopped = true;
      };
    },
    every(ms: number, fn: () => void | Promise<void>) {
      const t: ScheduledTimer = { id: ++nextId, at: now + ms, every: ms, fn, stopped: false, stopCalls: 0, fired: false };
      timers.push(t);
      return () => {
        t.stopCalls++;
        t.stopped = true;
      };
    },
  } as unknown as Fibers;

  async function advance(ms: number): Promise<void> {
    const target = now + ms;
    while (true) {
      let next: ScheduledTimer | undefined;
      for (const t of timers) {
        if (t.stopped) continue;
        if (t.every === undefined && t.fired) continue;
        if (t.at <= target && (next === undefined || t.at < next.at)) next = t;
      }
      if (!next) break;
      now = next.at;
      if (next.every !== undefined) {
        next.at += next.every;
      } else {
        next.fired = true;
      }
      await next.fn();
      await Promise.resolve();
    }
    now = target;
  }

  return { fibers, timers, advance, setNow: (ms: number) => { now = ms; } };
}

test("#tellEnd removes fired retry timers from #stops instead of leaking them until close()", async () => {
  const clock = fakeFibers();
  let tellAttempts = 0;
  const told = new Told({
    fibers: clock.fibers,
    ask: async () => {
      tellAttempts++;
      if (tellAttempts <= 4) throw new Error("transient peer error");
      return { ok: true };
    },
  });

  told.run("origin", "step-1", async () => ({ done: true }));
  await told.settle();
  assert.equal(tellAttempts, 1);

  // Fire 4 retries until the 5th attempt succeeds.
  await clock.advance(60 * 60_000);
  assert.equal(tellAttempts, 5);

  const retryTimers = clock.timers.filter((t) => t.every === undefined);
  assert.equal(retryTimers.length, 4);
  assert.ok(retryTimers.every((t) => t.fired));

  // Closing after retries fired must not still hold and invoke their stale stop callbacks.
  told.close();
  assert.deepEqual(
    retryTimers.map((t) => t.stopCalls),
    [0, 0, 0, 0],
  );
});

test("#askAgain handles synchronous throws in make() and ask() on both initial ask and silence retry", async () => {
  const clock = fakeFibers();
  let askCalls = 0;
  const told = new Told({
    fibers: clock.fibers,
    ask: async (_to, req) => {
      askCalls++;
      if (askCalls === 1) return { under: true, told: req.told };
      return { ok: true };
    },
  });

  // 1. Initial synchronous throw in make() rejects cleanly and does not leak waiter.
  await assert.rejects(
    told.asked("peer", "sync-init", () => { throw new Error("sync make init boom"); }),
    /sync make init boom/,
  );
  // Advance past HEARD_AGAIN_MS and call reached(): leaked waiter must not exist.
  clock.setNow(TOLD_SILENT_MS);
  told.reached("peer");
  assert.equal(askCalls, 0);

  // 2. Synchronous throw on silence retry rejects the pending asked() promise instead of hanging.
  let makeCount = 0;
  const pending = told.asked("peer", "sync-retry", () => {
    makeCount++;
    if (makeCount === 2) throw new Error("sync make retry boom");
    return { method: "move.step", told: "sync-retry" };
  });
  await Promise.resolve();
  assert.equal(askCalls, 1);

  await clock.advance(TOLD_SILENT_MS);
  await assert.rejects(pending, /sync make retry boom/);
  told.close();
});

test("duplicate asked() for the same (to, key) settles and cancels the replaced waiter", async () => {
  const clock = fakeFibers();
  const told = new Told({
    fibers: clock.fibers,
    ask: async (_to, req) => ({ under: true, told: req.told }),
  });

  const p1 = told.asked("peer", "dup-key", () => ({ method: "move.step", told: "dup-key" }));
  await Promise.resolve();
  const firstTimer = clock.timers[0]!;
  assert.equal(firstTimer.stopped, false);

  const p2 = told.asked("peer", "dup-key", () => ({ method: "move.step", told: "dup-key" }));
  await assert.rejects(p1, /replaced/);
  assert.equal(firstTimer.stopped, true);

  await Promise.resolve();
  told.heard("peer", { told: "dup-key", ended: true, result: { ok: 2 } });
  assert.deepEqual(await p2, { ok: 2 });
  told.close();
});

test("heard() isolates throwing/re-entrant progress callbacks and reached() skips active asking waiters", async () => {
  const clock = fakeFibers();
  const askResolvers: Array<(v: unknown) => void> = [];
  const told = new Told({
    fibers: clock.fibers,
    ask: (_to, _req) => new Promise((r) => { askResolvers.push(r); }),
  });

  // 1. Throwing progress callback does not break heard() or skip re-arming the silence timer.
  const p1 = told.asked(
    "peer",
    "prog-throw",
    () => ({ method: "move.step", told: "prog-throw" }),
    () => { throw new Error("progress boom"); },
  );
  askResolvers.shift()!({ under: true, told: "prog-throw" });
  await Promise.resolve();
  const beforeTimers = clock.timers.length;
  assert.deepEqual(told.heard("peer", { told: "prog-throw", progress: { done: 1 } }), { ok: true });
  assert.equal(clock.timers.length, beforeTimers + 1);
  told.heard("peer", { told: "prog-throw", ended: true, result: "ok1" });
  assert.equal(await p1, "ok1");

  // 2. Re-entrant letGo() inside progress callback must not re-arm a dead silence timer.
  const p2 = told.asked(
    "peer",
    "prog-letgo",
    () => ({ method: "move.step", told: "prog-letgo" }),
    () => { told.letGo("peer", "prog-letgo", new Error("aborted")); },
  );
  askResolvers.shift()!({ under: true, told: "prog-letgo" });
  await Promise.resolve();
  const timersBeforeLetGo = clock.timers.length;
  assert.deepEqual(told.heard("peer", { told: "prog-letgo", progress: { done: 2 } }), { ok: true });
  await assert.rejects(p2, /aborted/);
  assert.equal(clock.timers.length, timersBeforeLetGo);

  // 3. reached() while w.asking === true must not stamp w.heard and suppress the next reached().
  const p3 = told.asked("peer", "reach-asking", () => ({ method: "move.step", told: "reach-asking" }));
  assert.equal(askResolvers.length, 1);
  clock.setNow(2 * TOLD_EVERY_MS);
  told.reached("peer"); // w.asking is true -> no-op, must not update w.heard to now!
  askResolvers.shift()!({ under: true, told: "reach-asking" });
  await Promise.resolve();
  // Calling reached() immediately now that w.asking is false should trigger a fresh ask!
  told.reached("peer");
  assert.equal(askResolvers.length, 1);
  told.heard("peer", { told: "reach-asking", ended: true, result: "ok3" });
  assert.equal(await p3, "ok3");
  told.close();
});

test("run() evicts oldest ended step instead of a newly finished long-running step, and beat stops after close()", async () => {
  const clock = fakeFibers();
  const asks: unknown[] = [];
  const told = new Told({
    fibers: clock.fibers,
    ask: async (_to, req) => {
      asks.push(req);
      return { ok: true };
    },
  });

  // Start long-running S0 first, keep it running while 256 quick steps finish.
  let finishS0!: (v: unknown) => void;
  const s0Promise = new Promise((r) => { finishS0 = r; });
  told.run("origin", "S0", () => s0Promise);

  for (let i = 1; i <= 256; i++) {
    told.run("origin", `S${i}`, async () => ({ id: i }));
  }
  // Wait for S1..S256 to finish while S0 is still running.
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));

  // Finish S0, then run and finish S257 (forcing one eviction past ENDED_MOST=256).
  finishS0({ id: 0 });
  await told.settle();
  told.run("origin", "S257", async () => ({ id: 257 }));
  await told.settle();

  // Asking S0 again must return S0's cached ended result (not re-run work!).
  let s0ReRan = false;
  const replay = told.run("origin", "S0", async () => {
    s0ReRan = true;
    return { id: "rerun" };
  });
  assert.equal(s0ReRan, false);
  assert.deepEqual(replay, { id: 0 });

  // Beat whose measure() resolves after close() must not send a stray move.told RPC.
  let resolveMeasure!: (v: unknown) => void;
  const measureGate = new Promise((r) => { resolveMeasure = r; });
  let finishSlow!: (v: unknown) => void;
  const slowGate = new Promise((r) => { finishSlow = r; });
  told.run("origin", "slow-beat", () => slowGate, { measure: () => measureGate });

  const asksBeforeClose = asks.length;
  // Trigger one beat so measure() is awaiting, then close() before measure() resolves.
  const beatPromise = clock.advance(TOLD_EVERY_MS);
  await Promise.resolve();
  told.close();
  resolveMeasure({ done: 99 });
  await beatPromise;
  finishSlow({ done: true });
  await told.settle();

  assert.equal(asks.length, asksBeforeClose);
});

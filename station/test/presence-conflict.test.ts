// Two stations on one key (a copy of a station's data on another machine): still.fail cloud closes each one's presence
// socket as the other's connects (4000 replaced), and before, each connected again within a second and replaced the
// other, the log full of it and `stillfail status` saying all was normal (2026-11-16). Now three sockets replaced in a
// row before they held a heartbeat are another station on this key: said once, presence.json and status say it, and
// it waits a minute before it connects again; a socket that holds a heartbeat ends it (not its open: the other would
// replace it a moment later).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Clock, Duration, Effect, Exit, Fiber, Scope, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { enroll, status } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import * as presenceTs from "../src/cloud/presence.ts";
import { Cloud } from "../src/cloud/state.ts";
import type { Control } from "../src/ops/launcher.ts";
import { createStationShutdown } from "../src/ops/shutdown.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";

/// (as presence.ts says them; written out so this file reads on the code from before them, where it fails as it should)
const CONFLICT_BACKOFF_MS = 60_000;
const REPLACED_IN_A_ROW = 3;

/// What comes over real sockets has no event here: looked at every 5 ms, no deadline.
const until = async (what: () => boolean) => {
  while (!what()) await new Promise((r) => setTimeout(r, 5));
};

/// A TestClock whose waits are said as they begin: `asleep(ms)` takes the next one begun, failing where it is not of
/// `ms`; `adjust` moves the clock on.
function testClock() {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const begun: number[] = [];
  let heard: (() => void) | null = null;
  const wrapped: Clock.Clock = {
    ...clock,
    sleep: (d) =>
      Effect.suspend(() => {
        begun.push(Duration.toMillis(d));
        heard?.();
        return clock.sleep(d);
      }),
  };
  let seen = 0;
  const asleep = async (ms: number, what: string) => {
    while (seen === begun.length) await new Promise<void>((r) => (heard = r));
    heard = null;
    assert.equal(begun[seen++], ms, what);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return { clock: wrapped, asleep, adjust: (ms: number) => Effect.runPromise(clock.adjust(ms)), close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

test("a station whose sockets are replaced again and again by another on its key says so, waits a minute, and is normal once a socket holds", async (t) => {
  const fake = new FakeControlPlane({ provider: "stillfail" });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "presence-conflict-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  // The heartbeats the test gives: one beat of each socket's when it says.
  const beats: (() => void)[] = [];
  const every = (_ms: number, f: () => void) => {
    beats.push(f);
    return () => {};
  };
  const time = testClock();
  const fiber = Effect.runFork(presenceTs.presence({ cloud: { state, changes: Stream.never }, key, up, spec, every }).pipe(Effect.provideService(Clock.Clock, time.clock)));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  const presenceJson = () => {
    try {
      return JSON.parse(readFileSync(join(data, "run", "presence.json"), "utf8"));
    } catch {
      return null;
    }
  };
  // Running, as `stillfail status` reads it: station.json naming this process.
  mkdirSync(join(data, "run"), { recursive: true });
  writeFileSync(join(data, "run", "station.json"), JSON.stringify({ pid: process.pid, version: "0.1.2" }));
  const working = () => status(data).split("\n").at(-1)!;

  fake.replacing = true;
  // Replaced once and twice: a station's own sockets do as much (a new one, a handover's).
  await time.asleep(1000, "after the first socket replaced");
  assert.notEqual(presenceJson()?.conflict, true);
  await time.adjust(1000);
  await time.asleep(2000, "after the second");
  assert.notEqual(presenceJson()?.conflict, true);
  await time.adjust(2000);
  // The third in a row: another station uses this key. A minute, not 4 s.
  await time.asleep(CONFLICT_BACKOFF_MS, `after ${REPLACED_IN_A_ROW} replaced in a row: another station on this key`);
  assert.equal(fake.sockets.length, 3);
  // (written off the main thread, in the order said)
  await until(() => presenceJson()?.conflict === true);
  assert.equal(presenceJson()?.online, false);
  assert.match(presenceJson()?.error, /another station is using this station's key/);
  assert.match(working(), /^工作：异常（另一台机器或进程正在用这个 station 的同一份密钥/);
  // Replaced again: a minute again.
  await time.adjust(CONFLICT_BACKOFF_MS);
  await time.asleep(CONFLICT_BACKOFF_MS, "replaced once more while the other runs");
  assert.equal(fake.sockets.length, 4);
  // The other stopped: the next socket opens, and is not taken for normal before it held.
  fake.replacing = false;
  await time.adjust(CONFLICT_BACKOFF_MS);
  await until(() => fake.sockets.length === 5 && presenceJson()?.online === true && beats.length === 5);
  assert.equal(presenceJson()?.conflict, true, "open, but not yet held");
  assert.match(working(), /^工作：异常（另一台机器或进程正在用这个 station 的同一份密钥/);
  // Its first heartbeat answered: normal.
  beats[4]!();
  await until(() => presenceJson()?.conflict !== true);
  assert.equal(presenceJson()?.online, true);
  assert.equal(presenceJson()?.error, null);
  assert.equal(working(), "工作：正常（已连接 Slack，运行 agent 和任务）");
});

test("a station's own sockets replaced, or ones that held, are no conflict", () => {
  const told: boolean[] = [];
  assert.equal(presenceTs.CONFLICT_BACKOFF_MS, CONFLICT_BACKOFF_MS);
  assert.equal(presenceTs.REPLACED_IN_A_ROW, REPLACED_IN_A_ROW);
  const r = new presenceTs.Replaced((c: boolean) => told.push(c));
  // A new socket of its own replacing the one before, twice (a handover): no conflict.
  r.ended(4000, false);
  r.ended(4000, false);
  r.ended(1006, false);
  r.ended(4000, false);
  r.ended(4000, false);
  assert.equal(r.conflict, false);
  // One that held a heartbeat before it was replaced starts the count again.
  r.ended(4000, true);
  r.ended(4000, false);
  r.ended(4000, false);
  assert.equal(r.conflict, false);
  // A socket that broke (no code) neither counts nor starts it again.
  r.ended(null, false);
  r.ended(4000, false);
  assert.equal(r.conflict, true);
  assert.deepEqual(told, [true]);
  // Said once while it lasts.
  r.ended(4000, false);
  assert.deepEqual(told, [true]);
  r.steady();
  assert.equal(r.conflict, false);
  assert.deepEqual(told, [true, false]);
});

test("changing cloud.state.origin disconnects the old presence socket and reconnects immediately to the new origin", async (t) => {
  const fakeA = new FakeControlPlane({ provider: "stillfail" });
  const fakeB = new FakeControlPlane({ provider: "stillfail" });
  const originA = await fakeA.start();
  const originB = await fakeB.start();
  const data = mkdtempSync(join(tmpdir(), "presence-origin-switch-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, originA, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  const every = (_ms: number, _f: () => void) => () => {};
  const time = testClock();
  const fiber = Effect.runFork(presenceTs.presence({ cloud: { state, changes: Stream.never }, key, up, spec, every }).pipe(Effect.provideService(Clock.Clock, time.clock)));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fakeA.close();
    await fakeB.close();
    rmSync(data, { recursive: true, force: true });
  });

  await until(() => fakeA.sockets.length === 1);
  assert.equal(fakeB.sockets.length, 0);
  // Switching origin must reconnect to fakeB immediately (no TestClock adjust needed).
  state.update((s) => { s.origin = originB; });
  await until(() => fakeB.sockets.length === 1);
  assert.equal(fakeA.sockets.length, 1);
  await Effect.runPromise(SubscriptionRef.set(up, false));
  await until(() => fakeB.sockets[0]!.readyState === 3);
  await time.adjust(CONFLICT_BACKOFF_MS);
  assert.equal(fakeB.sockets.length, 1);
});

test("changing cloud.state.origin while presence is sleeping in backoff reconnects immediately", async (t) => {
  const fakeA = new FakeControlPlane({ provider: "stillfail" });
  const fakeB = new FakeControlPlane({ provider: "stillfail" });
  const originA = await fakeA.start();
  const originB = await fakeB.start();
  const data = mkdtempSync(join(tmpdir(), "presence-origin-backoff-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, originA, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  // Close fakeA before starting presence so the first connect fails and presence enters backoff sleep.
  await fakeA.close();
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  const every = (_ms: number, _f: () => void) => () => {};
  const time = testClock();
  let attempts = 0;
  const fiber = Effect.runFork(presenceTs.presence({ cloud: { state, changes: Stream.never }, key, up, spec: () => { attempts++; return spec(); }, every }).pipe(Effect.provideService(Clock.Clock, time.clock)));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fakeB.close();
    rmSync(data, { recursive: true, force: true });
  });

  // Give the failed connect attempt a moment to enter Effect.sleep(backoff) on TestClock.
  await until(() => existsSync(join(data, "run", "presence.json")));
  assert.equal(fakeB.sockets.length, 0);
  await time.asleep(1000, "failed connect");
  await Effect.runPromise(SubscriptionRef.set(up, false));
  assert.equal(attempts, 1);
  await time.adjust(1000);
  assert.equal(attempts, 1);
  assert.equal(fakeB.sockets.length, 0);
  await Effect.runPromise(SubscriptionRef.set(up, true));
  await time.asleep(1000, "resumed after going down");
  // Switching origin must wake presence from backoff sleep immediately without advancing TestClock.
  state.update((s) => { s.origin = originB; });
  await until(() => fakeB.sockets.length === 1);
});

test("handover leaves the successor's presence intact even with writes queued", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "presence-handover-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "run"));
  const path = join(data, "run", "presence.json");
  let handedOver = false;
  const write = presenceTs.presenceWriter(data, () => handedOver);
  await write(true, null);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).online, true);
  const queued = write(false, "replaced");
  handedOver = true;
  const next = JSON.stringify({ online: true, at: 42 });
  writeFileSync(path, next);
  await queued;
  await write(false, "stopping");
  assert.equal(readFileSync(path, "utf8"), next);
});

test("a handing-over plane closes its socket and leaves presence.json to the next process", async (t) => {
  const fake = new FakeControlPlane({ provider: "stillfail" });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "presence-handing-over-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const plane = makeControlPlane({ state, changes: Stream.never, key, up });
  const time = testClock();
  const fiber = Effect.runFork(plane.presence.pipe(Effect.provideService(Clock.Clock, time.clock)));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  const path = join(data, "run", "presence.json");
  await until(() => fake.sockets.length === 1 && existsSync(path) && JSON.parse(readFileSync(path, "utf8")).online === true);
  const next = JSON.stringify({ online: true, at: 42, error: null }) + "\n";
  writeFileSync(path, next);
  plane.retirePresence(true);
  await until(() => fake.sockets[0]!.readyState === 3);
  await time.adjust(CONFLICT_BACKOFF_MS);
  assert.equal(fake.sockets.length, 1, "no socket again while handing over");
  assert.equal(readFileSync(path, "utf8"), next);
  assert.equal(SubscriptionRef.getUnsafe(up), true, "external up stays true while handing over");
});

test("retirePresence while sleeping in backoff prevents reconnects and keeps external up true", async (t) => {
  const fakeA = new FakeControlPlane({ provider: "stillfail" });
  const fakeB = new FakeControlPlane({ provider: "stillfail" });
  const originA = await fakeA.start();
  const originB = await fakeB.start();
  const data = mkdtempSync(join(tmpdir(), "presence-retire-backoff-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, originA, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  await fakeA.close();
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const plane = makeControlPlane({ state, changes: Stream.never, key, up });
  const time = testClock();
  const fiber = Effect.runFork(plane.presence.pipe(Effect.provideService(Clock.Clock, time.clock)));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fakeB.close();
    rmSync(data, { recursive: true, force: true });
  });

  await until(() => existsSync(join(data, "run", "presence.json")));
  await time.asleep(1000, "failed connect");
  const path = join(data, "run", "presence.json");
  const next = JSON.stringify({ online: true, at: 42, error: null }) + "\n";
  writeFileSync(path, next);
  plane.retirePresence(true);
  await time.adjust(CONFLICT_BACKOFF_MS);
  state.update((s) => { s.origin = originB; });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(fakeB.sockets.length, 0, "no reconnect after retirePresence during backoff");
  assert.equal(readFileSync(path, "utf8"), next);
  assert.equal(SubscriptionRef.getUnsafe(up), true, "external up stays true after retirePresence");
});

function fakeControl() {
  const handlers = new Map<string, (() => void)[]>();
  const control: Pick<Control, "on"> = {
    on(op, f) {
      handlers.set(op, [...(handlers.get(op) ?? []), f]);
    },
  };
  const emit = (op: "handover" | "stop" | "drain" | "hup") => {
    for (const f of handlers.get(op) ?? []) f();
  };
  return { control, emit };
}

test("createStationShutdown orders retire, markHandover, carry, and stop across handover, carry errors, and stop", async () => {
  // Handover: retire(true) -> markHandover() -> carry(), then stop once carry resolves.
  {
    const events: string[] = [];
    let resolveCarry!: () => void;
    const carryPending = new Promise<void>((r) => { resolveCarry = r; });
    const { control, emit } = fakeControl();
    const shutdown = createStationShutdown({
      retire: (handover) => events.push(`retire(${handover})`),
      markHandover: () => events.push("markHandover"),
      carry: () => {
        events.push("carry");
        return carryPending;
      },
      onCarryError: () => events.push("onCarryError"),
      beforeRetire: (why, exitCode) => events.push(`beforeRetire(${why},${exitCode})`),
      interruptAndExit: () => events.push("interruptAndExit"),
    });
    shutdown.bind(control);

    emit("handover");
    await Promise.resolve();
    assert.deepEqual(events, ["retire(true)", "markHandover", "carry"]);
    assert.equal(shutdown.stopping, false);

    resolveCarry();
    await carryPending;
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(events, [
      "retire(true)",
      "markHandover",
      "carry",
      "beforeRetire(handed over to the next station process,0)",
      "retire(false)",
      "interruptAndExit",
    ]);
    assert.equal(shutdown.stopping, true);
  }

  // Handover with carry rejection: onCarryError receives the error and stop still runs.
  {
    const events: string[] = [];
    const boom = new Error("carry failed");
    const caught: unknown[] = [];
    const shutdown = createStationShutdown({
      retire: (handover) => events.push(`retire(${handover})`),
      markHandover: () => events.push("markHandover"),
      carry: () => {
        events.push("carry");
        return Promise.reject(boom);
      },
      onCarryError: (error) => {
        caught.push(error);
        events.push("onCarryError");
      },
      beforeRetire: (why, exitCode) => events.push(`beforeRetire(${why},${exitCode})`),
      interruptAndExit: () => events.push("interruptAndExit"),
    });

    await shutdown.handover();
    assert.deepEqual(caught, [boom]);
    assert.deepEqual(events, [
      "retire(true)",
      "markHandover",
      "carry",
      "onCarryError",
      "beforeRetire(handed over to the next station process,0)",
      "retire(false)",
      "interruptAndExit",
    ]);
    assert.equal(shutdown.stopping, true);
  }

  // Stop is idempotent; a handover after stop still retires and marks handover, skips carry, and does not re-enter stop.
  {
    const events: string[] = [];
    const { control, emit } = fakeControl();
    const shutdown = createStationShutdown({
      retire: (handover) => events.push(`retire(${handover})`),
      markHandover: () => events.push("markHandover"),
      carry: () => {
        events.push("carry");
        return Promise.resolve();
      },
      onCarryError: () => events.push("onCarryError"),
      beforeRetire: (why, exitCode) => events.push(`beforeRetire(${why},${exitCode})`),
      interruptAndExit: () => events.push("interruptAndExit"),
    });
    shutdown.bind(control);

    emit("stop");
    emit("stop");
    assert.equal(shutdown.stopping, true);
    assert.deepEqual(events, [
      "beforeRetire(asked to stop,0)",
      "retire(false)",
      "interruptAndExit",
    ]);

    emit("handover");
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(events, [
      "beforeRetire(asked to stop,0)",
      "retire(false)",
      "interruptAndExit",
      "retire(true)",
      "markHandover",
    ]);
  }
});

test("createStationShutdown wired to makeControlPlane retires presence before carry and before stopping", async (t) => {
  // Handover: closes the live presence socket and preserves successor presence.json while carry is still pending.
  {
    const fake = new FakeControlPlane({ provider: "stillfail" });
    const origin = await fake.start();
    const data = mkdtempSync(join(tmpdir(), "presence-shutdown-handover-"));
    const quiet = console.log;
    console.log = () => {};
    try {
      await enroll(data, origin, "tok", "stillfail");
    } finally {
      console.log = quiet;
    }
    const state = new Cloud(data);
    const key = loadKey(data);
    const up = Effect.runSync(SubscriptionRef.make(true));
    const plane = makeControlPlane({ state, changes: Stream.never, key, up });
    const time = testClock();
    mkdirSync(join(data, "run"), { recursive: true });
    const changes = watch(join(data, "run"), { persistent: false });
    const path = join(data, "run", "presence.json");
    const publishedOnline = () => new Promise<void>((resolve) => {
      const check = () => {
        if (!existsSync(path)) return;
        try {
          if (JSON.parse(readFileSync(path, "utf8")).online !== true) return;
        } catch {
          return;
        }
        changes.off("change", check);
        resolve();
      };
      changes.on("change", check);
      check();
    });
    const fiber = Effect.runFork(plane.presence.pipe(Effect.provideService(Clock.Clock, time.clock)));
    t.after(async () => {
      changes.close();
      await Effect.runPromise(Fiber.interrupt(fiber));
      await time.close();
      state.close();
      await fake.close();
      rmSync(data, { recursive: true, force: true });
    });

    await Promise.all([fake.when(() => fake.sockets.length === 1), publishedOnline()]);
    const next = JSON.stringify({ online: true, at: 99, error: null }) + "\n";
    writeFileSync(path, next);

    let resolveCarry!: () => void;
    const carryPending = new Promise<void>((r) => { resolveCarry = r; });
    let resolveInterrupted!: () => void;
    const interrupted = new Promise<void>((r) => { resolveInterrupted = r; });
    let markedHandover = false;
    let interrupts = 0;
    const { control, emit } = fakeControl();
    const shutdown = createStationShutdown({
      retire: (handover) => plane.retirePresence(handover),
      markHandover: () => { markedHandover = true; },
      carry: () => carryPending,
      onCarryError: (error) => { throw error; },
      beforeRetire: () => {},
      interruptAndExit: () => {
        interrupts++;
        Effect.runFork(Fiber.interrupt(fiber));
        resolveInterrupted();
      },
    });
    shutdown.bind(control);

    emit("handover");
    await fake.when(() => fake.sockets[0]!.readyState === 3);
    assert.equal(markedHandover, true);
    assert.equal(readFileSync(path, "utf8"), next);
    assert.equal(SubscriptionRef.getUnsafe(up), true);
    assert.equal(interrupts, 0);
    assert.equal(shutdown.stopping, false);

    resolveCarry();
    await interrupted;
    assert.equal(interrupts, 1);
    assert.equal(shutdown.stopping, true);
    await time.adjust(CONFLICT_BACKOFF_MS);
    assert.equal(fake.sockets.length, 1);
    assert.equal(readFileSync(path, "utf8"), next);
    assert.equal(SubscriptionRef.getUnsafe(up), true);
  }

  // Stop: retires presence via retire(false) before interrupting the presence fiber while keeping external up true.
  {
    const fake = new FakeControlPlane({ provider: "stillfail" });
    const origin = await fake.start();
    const data = mkdtempSync(join(tmpdir(), "presence-shutdown-stop-"));
    const quiet = console.log;
    console.log = () => {};
    try {
      await enroll(data, origin, "tok", "stillfail");
    } finally {
      console.log = quiet;
    }
    const state = new Cloud(data);
    const key = loadKey(data);
    const up = Effect.runSync(SubscriptionRef.make(true));
    const plane = makeControlPlane({ state, changes: Stream.never, key, up });
    const time = testClock();
    mkdirSync(join(data, "run"), { recursive: true });
    const changes = watch(join(data, "run"), { persistent: false });
    const path = join(data, "run", "presence.json");
    const publishedOnline = () => new Promise<void>((resolve) => {
      const check = () => {
        if (!existsSync(path)) return;
        try {
          if (JSON.parse(readFileSync(path, "utf8")).online !== true) return;
        } catch {
          return;
        }
        changes.off("change", check);
        resolve();
      };
      changes.on("change", check);
      check();
    });
    const fiber = Effect.runFork(plane.presence.pipe(Effect.provideService(Clock.Clock, time.clock)));
    t.after(async () => {
      changes.close();
      await Effect.runPromise(Fiber.interrupt(fiber));
      await time.close();
      state.close();
      await fake.close();
      rmSync(data, { recursive: true, force: true });
    });

    await Promise.all([fake.when(() => fake.sockets.length === 1), publishedOnline()]);

    const events: string[] = [];
    const { control, emit } = fakeControl();
    const shutdown = createStationShutdown({
      retire: (handover) => {
        events.push(`retire(${handover})`);
        plane.retirePresence(handover);
      },
      markHandover: () => events.push("markHandover"),
      carry: () => Promise.resolve(),
      onCarryError: (error) => { throw error; },
      beforeRetire: (why, exitCode) => events.push(`beforeRetire(${why},${exitCode})`),
      interruptAndExit: () => {
        events.push("interruptAndExit");
        Effect.runFork(Fiber.interrupt(fiber));
      },
    });
    shutdown.bind(control);

    emit("stop");
    assert.equal(shutdown.stopping, true);
    assert.deepEqual(events, [
      "beforeRetire(asked to stop,0)",
      "retire(false)",
      "interruptAndExit",
    ]);
    await fake.when(() => fake.sockets[0]!.readyState === 3);
    await time.adjust(CONFLICT_BACKOFF_MS);
    assert.equal(fake.sockets.length, 1);
    assert.equal(SubscriptionRef.getUnsafe(up), true);
  }
});

test("dark wake publishes offline, then reconnects without advancing the clock", async (t) => {
  const fake = new FakeControlPlane({ provider: "stillfail" });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "presence-dark-wake-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", "stillfail");
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const paused = Effect.runSync(SubscriptionRef.make(false));
  const plane = makeControlPlane({ state, changes: Stream.never, key, up, paused });
  const time = testClock();
  mkdirSync(join(data, "run"), { recursive: true });
  const changes = watch(join(data, "run"), { persistent: false });
  const path = join(data, "run", "presence.json");
  const published = (online: boolean) => new Promise<void>((resolve) => {
    const check = () => {
      if (!existsSync(path) || JSON.parse(readFileSync(path, "utf8")).online !== online) return;
      changes.off("change", check);
      resolve();
    };
    changes.on("change", check);
    check();
  });
  const fiber = Effect.runFork(plane.presence.pipe(Effect.provideService(Clock.Clock, time.clock)));
  t.after(async () => {
    changes.close();
    await Effect.runPromise(Fiber.interrupt(fiber));
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  await Promise.all([fake.when(() => fake.sockets.length === 1), published(true)]);
  await Effect.runPromise(SubscriptionRef.set(paused, true));
  await Promise.all([fake.when(() => fake.sockets[0]!.readyState === 3), published(false)]);
  const status = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(status.error, "station paused during macOS dark wake");
  assert.ok(!status.conflict);
  await time.adjust(CONFLICT_BACKOFF_MS);
  assert.equal(fake.sockets.length, 1);
  await Effect.runPromise(SubscriptionRef.set(paused, false));
  await fake.when(() => fake.sockets.length === 2);
});

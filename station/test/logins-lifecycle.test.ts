import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import xterm from "@xterm/headless";
import { Fibers } from "../src/ops/fibers.ts";
import { Logins, Refused } from "../src/logins/index.ts";
import type { LoginPages } from "../src/logins/pages.ts";
import { LoginRun, QUIET_MS } from "../src/logins/run.ts";
import { platform } from "../src/platform/index.ts";
import { holding as updatesHolding } from "../src/updates/holds.ts";
import { testClock } from "./hub-fakes.ts";

const STARTER = { by: { email: "owner@example.test", name: "Owner" }, workspace: "ws-1" };

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `${prefix}-`));
}

async function flushTurns(count = 6): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
  }
}

async function flushXtermCycle(): Promise<void> {
  const probe = new xterm.Terminal({ cols: 80, rows: 10, allowProposedApi: true });
  try {
    await new Promise<void>((done) => probe.write("x", done));
    await new Promise<void>((done) => probe.write("", done));
  } finally {
    probe.dispose();
  }
}

function spyFibersAfter(fibers: Fibers) {
  const orig = fibers.after.bind(fibers);
  const active = new Map<number, number>();
  let nextId = 1;
  fibers.after = ((ms: number, f: () => void | Promise<unknown>) => {
    const id = nextId++;
    active.set(id, ms);
    const stop = orig(ms, () => {
      active.delete(id);
      return f();
    });
    return () => {
      active.delete(id);
      stop();
    };
  }) as typeof fibers.after;
  return {
    activeDelays: () => [...active.values()],
    restore: () => {
      fibers.after = orig;
    },
  };
}

test("LoginRun.start(): cancelling while awaiting started(child) stops the child and leaks no timers or post-end changed event", async () => {
  const dir = tempDir("login-cancel-spawn");
  const time = testClock();
  const fibers = new Fibers("login-cancel-spawn", time.clock);
  const spy = spyFibersAfter(fibers);
  const origRunnableSoon = platform.runnableSoon;
  const origTerminalSoon = platform.terminalSoon;

  let changedCount = 0;
  let changedAfterCancel = 0;
  let cancelled = false;
  const run = new LoginRun({
    id: "cancel-spawn",
    command: [process.execPath, "-e", 'const net = require("node:net"); const s = net.createServer().listen(0, "127.0.0.1"); process.on("SIGTERM", () => { s.close(); process.exit(0); });'],
    env: { PATH: process.env.PATH ?? "" },
    cwd: dir,
    shims: dir,
    opened: join(dir, "cancel-spawn.opened"),
    fibers,
    lang: "en",
    changed: () => {
      changedCount += 1;
      if (cancelled) changedAfterCancel += 1;
    },
    drawn: () => {},
  });

  try {
    platform.terminalSoon = async () => null;
    platform.runnableSoon = async (file, args, env) => {
      const resolved = await origRunnableSoon.call(platform, file, args, env);
      // Wait for start()'s continuation to call startCommand(), assign #child, and await started(child),
      // then cancel before the libuv "spawn" event fires.
      queueMicrotask(() => {
        queueMicrotask(() => {
          cancelled = true;
          run.cancel();
        });
      });
      return resolved;
    };

    await run.start();
    // Wait until the cancelled child exits (or fail after flushing if it leaked).
    for (let i = 0; i < 40; i++) {
      if ((await run.pids()).length === 0) break;
      await flushTurns(2);
    }

    assert.equal(run.state, "cancelled");
    assert.equal(changedAfterCancel, 1, "only the cancel() transition itself should emit changed(), not a second start() callback");
    assert.equal(changedCount, 1);
    assert.deepEqual(spy.activeDelays(), [], "cancelling mid-spawn must not leak timeout, stall, or kill timers");
    assert.deepEqual(await run.pids(), [], "cancelled child must exit");
  } finally {
    platform.runnableSoon = origRunnableSoon;
    platform.terminalSoon = origTerminalSoon;
    spy.restore();
    run.close();
    await fibers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LoginRun.output(): cancel() before xterm write callback fires suppresses stale drawn() callbacks", async () => {
  const dir = tempDir("login-xterm-cancel");
  const time = testClock();
  const fibers = new Fibers("login-xterm-cancel", time.clock);
  let drawnCount = 0;

  const run = new LoginRun({
    id: "xterm-cancel",
    command: ["fake-cli", "login"],
    env: {},
    cwd: dir,
    shims: dir,
    opened: join(dir, "xterm-cancel.opened"),
    fibers,
    lang: "en",
    changed: () => {},
    drawn: () => {
      drawnCount += 1;
    },
  });

  try {
    run.output("Continue? [Y/n] ");
    run.cancel();
    const drawnAtCancel = drawnCount;
    await flushXtermCycle();
    await flushTurns();
    assert.equal(drawnCount, drawnAtCancel, "queued xterm write callback must not emit drawn() after cancel()");
  } finally {
    run.close();
    await fibers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LoginRun.#settled(): newer output arriving during async echo probe discards stale waiting state and does not wake nextQuiet early", async () => {
  const dir = tempDir("login-settled-race");
  const time = testClock();
  const fibers = new Fibers("login-settled-race", time.clock);
  const origEchoes = platform.echoes;

  const firstDrawn = Promise.withResolvers<void>();
  const run = new LoginRun({
    id: "settled-race",
    command: ["fake-cli", "login"],
    env: {},
    cwd: dir,
    shims: dir,
    opened: join(dir, "settled-race.opened"),
    fibers,
    lang: "en",
    changed: () => {},
    drawn: () => {
      if (run.screen().rows.join("\n").includes("Continue?")) firstDrawn.resolve();
    },
  });

  const probeStarted = Promise.withResolvers<void>();
  const releaseProbe = Promise.withResolvers<void>();
  let probeCalls = 0;
  run.pids = async () => {
    probeCalls += 1;
    if (probeCalls === 1) {
      probeStarted.resolve();
      await releaseProbe.promise;
    }
    return [100, 101];
  };

  try {
    platform.echoes = async () => true;
    run.output("Continue? [Y/n] ");
    await firstDrawn.promise;

    // Trigger #settled(), which suspends inside await this.pids().
    await time.adjust(QUIET_MS);
    await probeStarted.promise;

    let quietWoken = false;
    const waitingQuiet = run.nextQuiet().then(() => { quietWoken = true; });
    run.output("\r\nDownloading token...\r\n");
    await flushXtermCycle();

    // Release the stale probe from before the new output arrived.
    releaseProbe.resolve();
    await flushTurns();

    assert.equal(run.waiting, false, "stale #settled() must not restore waiting=true after newer output arrived");
    assert.equal(quietWoken, false, "stale #settled() must not wake nextQuiet() before the newer output goes quiet");

    // Once the newer output actually goes quiet, nextQuiet() resolves cleanly.
    await time.adjust(QUIET_MS);
    await waitingQuiet;
    assert.equal(quietWoken, true);
    assert.equal(run.waiting, false);
  } finally {
    releaseProbe.resolve();
    platform.echoes = origEchoes;
    run.close();
    await fibers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LoginRun.input(): throwing stdin.write does not throw out of input()", async () => {
  const dir = tempDir("login-write-throw");
  const time = testClock();
  const fibers = new Fibers("login-write-throw", time.clock);
  const origTerminalSoon = platform.terminalSoon;

  const run = new LoginRun({
    id: "write-sync-throw",
    command: [process.execPath, "-e", 'const net = require("node:net"); const s = net.createServer().listen(0, "127.0.0.1"); process.on("SIGTERM", () => { s.close(); process.exit(0); });'],
    env: { PATH: process.env.PATH ?? "" },
    cwd: dir,
    shims: dir,
    opened: join(dir, "write-sync-throw.opened"),
    fibers,
    lang: "en",
    changed: () => {},
    drawn: () => {},
  });

  try {
    platform.terminalSoon = async () => null;
    await run.start();
    const pids = await run.pids();
    assert.ok(pids.length >= 1, "expected live child");
    const { Socket } = await import("node:net");
    const origWrite = Socket.prototype.write;
    Socket.prototype.write = function throwingWrite() {
      throw new Error("write EPIPE");
    } as typeof Socket.prototype.write;
    try {
      assert.doesNotThrow(() => run.input({ text: "yes" }), "input() must guard synchronous stdin.write throws");
      assert.doesNotThrow(() => run.input({ key: "Enter" }), "input() key write must guard synchronous stdin.write throws");
    } finally {
      Socket.prototype.write = origWrite;
    }
  } finally {
    platform.terminalSoon = origTerminalSoon;
    run.close();
    await fibers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Logins.start(): rejects starts after or during close() with zero leaked holds, and cleans up failed start entries", async () => {
  const dir = tempDir("logins-close-start");
  const time = testClock();
  const origTerminalSoon = platform.terminalSoon;

  try {
    platform.terminalSoon = async () => null;

    // (a) start() after close() must reject and leave no update hold or entry.
    {
      const logins = new Logins({ data: join(dir, "a"), clock: time.clock, env: () => ({ PATH: process.env.PATH ?? "" }) });
      try {
        await logins.ready();
        await logins.close();
        await assert.rejects(
          () => logins.start([process.execPath, "-e", "process.exit(0)"], STARTER),
          (err: unknown) => err instanceof Refused && err.status === 409,
          "start() after close() must be refused",
        );
        assert.equal(updatesHolding(), 0, "refused start() after close() must not leak holdUpdates()");
        assert.deepEqual(logins.logins(), []);
      } finally {
        await logins.close();
      }
    }

    // (b) close() racing an in-flight start() must leave no live entry or update hold.
    {
      const logins = new Logins({ data: join(dir, "b"), clock: time.clock, env: () => ({ PATH: process.env.PATH ?? "" }) });
      try {
        await logins.ready();
        const starting = logins.start(
          [process.execPath, "-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));"],
          STARTER,
        );
        const closing = logins.close();
        await assert.rejects(
          () => starting,
          (err: unknown) => err instanceof Refused && err.status === 409,
          "start() interrupted by close() must reject instead of spawning on a closed Logins",
        );
        await closing;
        assert.equal(updatesHolding(), 0, "start() interrupted by close() must release holdUpdates()");
        assert.deepEqual(logins.logins(), []);
      } finally {
        await logins.close();
      }
    }

    // (c) Unexpected throw from LoginRun.start() must remove the broken entry so retry starts fresh.
    {
      const logins = new Logins({ data: join(dir, "c"), clock: time.clock, env: () => ({ PATH: process.env.PATH ?? "" }) });
      await logins.ready();
      let failOnce = true;
      platform.terminalSoon = async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("pty setup failed");
        }
        return null;
      };
      try {
        await assert.rejects(
          () => logins.start([process.execPath, "-e", "process.exit(0)"], STARTER),
          /pty setup failed/,
        );
        assert.equal(updatesHolding(), 0, "failed start() must release holdUpdates()");
        assert.deepEqual(logins.logins(), [], "failed start() must remove broken entry instead of leaving a dead starting entry");

        const retried = await logins.start([process.execPath, "-e", "process.exit(0)"], STARTER);
        assert.ok(retried.id, "retry after failed start() must create a fresh login");
      } finally {
        await logins.close();
      }
    }
  } finally {
    platform.terminalSoon = origTerminalSoon;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Logins: close() unsubscribes pages.changes, drawn() isolates throwing subscribers, and follow() cleans up on initial throw", async () => {
  const dir = tempDir("logins-listeners");
  const time = testClock();
  const origTerminalSoon = platform.terminalSoon;
  const pageListeners = new Set<(key: string) => void>();
  const fakePages = {
    changes: (fn: (key: string) => void) => {
      pageListeners.add(fn);
      return () => {
        pageListeners.delete(fn);
      };
    },
    can: () => false,
    screenOf: () => null,
    close: async () => {},
  } as unknown as LoginPages;

  const logins = new Logins({
    data: dir,
    clock: time.clock,
    env: () => ({ PATH: process.env.PATH ?? "" }),
    pages: fakePages,
  });

  try {
    platform.terminalSoon = async () => null;
    await logins.ready();
    assert.equal(pageListeners.size, 1, "Logins must subscribe to pages.changes");

    const started = await logins.start(
      [process.execPath, "-e", 'const net = require("node:net"); const s = net.createServer().listen(0, "127.0.0.1"); process.stdin.on("data", () => { process.stdout.write("HELLO_SCREEN\\n"); }); process.on("SIGTERM", () => { s.close(); process.exit(0); });'],
      STARTER,
    );

    // Initial-throw follow() must not stay registered.
    let initialThrowCalls = 0;
    assert.throws(() => {
      logins.follow(started.id, () => {
        initialThrowCalls += 1;
        throw new Error("initial render failed");
      });
    }, /initial render failed/);

    // Subsequent-throw subscriber must not block a healthy subscriber.
    let badCalls = 0;
    const healthySeen: string[] = [];
    const healthyReady = Promise.withResolvers<void>();
    logins.follow(started.id, () => {
      badCalls += 1;
      if (badCalls >= 2) throw new Error("subscriber boom");
    });
    logins.follow(started.id, (scr) => {
      const text = scr.rows.join("\n");
      healthySeen.push(text);
      if (text.includes("HELLO_SCREEN")) healthyReady.resolve();
    });

    logins.input(started.id, { text: "go\n" });
    await healthyReady.promise;

    assert.equal(initialThrowCalls, 1, "follow() callback that threw on initial call must be removed");
    assert.ok(healthySeen.some((s) => s.includes("HELLO_SCREEN")), "healthy subscriber must still receive screen updates after another subscriber throws");

    await logins.close();
    assert.equal(pageListeners.size, 0, "Logins.close() must unsubscribe its pages.changes listener");
  } finally {
    platform.terminalSoon = origTerminalSoon;
    await logins.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

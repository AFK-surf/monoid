// List/reconnect sync reads (`sessions`, `threads`) are classified as `bounded` while slow `changed` ops
// (`chats`/`sessions`/`threads`) and `policyChecks` stay `bulk` so they cannot starve `interactive` reads;
// default 3-slot `Readers` strictly reserves the 3rd slot for `interactive` reads even when slow `bulk`
// (`recentConnectPeople`) and slow `bounded` (`threads`) occupy the first two slots; `background: true` stays `bulk`;
// concurrent `threads` reads coalesce strictly per real `Viewer` scope; and `waitWarm` waits for `moved.slots[0]`
// ready or fails open.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Viewer } from "../src/mesh/credential.ts";
import { wall } from "../src/ops/fibers.ts";
import { MbReader, type Ask } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";

function makeViewer(overrides: Partial<Viewer> = {}): Viewer {
  return {
    sub: "u-lin",
    email: "lin@example.com",
    name: "Lin",
    role: "owner",
    workspace: "ws-1",
    device: "dev-1",
    home: true,
    ...overrides,
  };
}

function writeIdleStub(dir: string): string {
  const stub = join(dir, "stub-reader.cjs");
  writeFileSync(stub, "#!/usr/bin/env node\nprocess.stdin.resume();\n", "utf8");
  chmodSync(stub, 0o755);
  return stub;
}

function movedHarness(t: TestContext, size?: number, slowOps: ReadonlySet<string> = new Set(["usageWorkload", "outflowChats", "outflowUsage"])) {
  const dir = mkdtempSync(join(tmpdir(), "read-pool-bounded-lists-"));
  const stub = writeIdleStub(dir);
  const readers = size === undefined ? new Readers(dir) : new Readers(dir, size);
  readers.mbReader = stub;
  t.after(() => {
    readers.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = 0;
  const starts: { ask: Ask; at: number }[] = [];
  const running: { ask: Ask; end: number; reply: () => void }[] = [];
  const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  t.mock.method(wall, "now", () => now);
  t.mock.method(wall, "after", (ms: number, fn: () => void) => {
    const entry = { at: now + ms, fn, cancelled: false };
    timers.push(entry);
    return () => { entry.cancelled = true; };
  });
  t.mock.method(MbReader.prototype, "postMessage", function (this: MbReader, ask: Ask) {
    const cost = slowOps.has(ask.op) ? 5000 : 1;
    starts.push({ ask, at: now });
    const viewer = (ask.args as { viewer?: Viewer } | undefined)?.viewer;
    running.push({
      ask,
      end: now + cost,
      reply: () =>
        this.emit("message", {
          id: ask.id,
          text: JSON.stringify({
            op: ask.op,
            id: ask.id,
            email: viewer?.email ?? null,
            sub: viewer?.sub ?? null,
          }),
        }),
    });
  });
  function drain() {
    while (running.length > 0 || timers.some((tm) => !tm.cancelled)) {
      const nextRun = running.length > 0 ? running.reduce((a, b) => (a.end <= b.end ? a : b)) : null;
      const activeTimers = timers.filter((tm) => !tm.cancelled);
      const nextTimer = activeTimers.length > 0 ? activeTimers.reduce((a, b) => (a.at <= b.at ? a : b)) : null;
      if (nextRun !== null && (nextTimer === null || nextRun.end <= nextTimer.at)) {
        running.splice(running.indexOf(nextRun), 1);
        now = nextRun.end;
        nextRun.reply();
      } else if (nextTimer !== null) {
        nextTimer.cancelled = true;
        now = Math.max(now, nextTimer.at);
        nextTimer.fn();
      }
    }
  }
  return { readers, starts, running, timers, drain };
}

test("sessions and threads are bounded, while changed(chats/sessions/threads) and policyChecks stay bulk", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  // Occupy the single bulk slot with a 5000ms aggregate.
  const slowBulk = readers.read("usageWorkload", { viewer }, "en");
  // Queue slow sync ops that must NOT borrow the reserved interactive slot.
  const changedThreads = readers.read("changed", { op: "threads", args: { viewer } }, "en");
  const changedSessions = readers.read("changed", { op: "sessions", args: { viewer } }, "en");
  const changedChats = readers.read("changed", { op: "chats", args: { viewer } }, "en");
  const policyChecks = readers.read("policyChecks", { viewer }, "en");
  // Interactive and bounded reads queued AFTER them still take the reserved slot immediately.
  const interactiveThread = readers.read("thread", { viewer, id: "1" }, "en");
  const interactiveChats = readers.read("chats", { viewer }, "en");
  const sessions = readers.read("sessions", { viewer }, "en");
  const threads = readers.read("threads", { viewer, session: null }, "en");

  drain();
  await Promise.all([
    slowBulk,
    changedThreads,
    changedSessions,
    changedChats,
    policyChecks,
    interactiveThread,
    interactiveChats,
    sessions,
    threads,
  ]);

  const startOf = (pred: (ask: Ask) => boolean) => starts.find((s) => pred(s.ask));

  for (const [label, entry] of [
    ["thread (interactive)", startOf((a) => a.op === "thread")],
    ["chats (interactive)", startOf((a) => a.op === "chats")],
    ["sessions (bounded)", startOf((a) => a.op === "sessions")],
    ["threads (bounded)", startOf((a) => a.op === "threads")],
  ] as const) {
    assert.ok(entry, `${label} started`);
    assert.ok(entry.at < 100, `${label} took the reserved slot immediately instead of waiting behind bulk (started at ${entry.at}ms)`);
  }

  for (const [label, entry] of [
    ["changed(threads)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "threads")],
    ["changed(sessions)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "sessions")],
    ["changed(chats)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "chats")],
    ["policyChecks", startOf((a) => a.op === "policyChecks")],
  ] as const) {
    assert.ok(entry, `${label} started`);
    assert.ok(entry.at >= 5000, `${label} must stay bulk and never borrow the reserved interactive slot (started at ${entry.at}ms)`);
  }
});

test("interactive reads still preempt queued bounded sessions and threads when both slots are busy", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  // Occupy both slots: 1 bulk + 1 interactive.
  const slowBulk = readers.read("usageWorkload", { viewer }, "en");
  const firstInteractive = readers.read("session", { viewer, key: "s1" }, "en");
  // Queue bounded reads BEFORE a second interactive read.
  const queuedSessions = readers.read("sessions", { viewer }, "en");
  const queuedThreads = readers.read("threads", { viewer, session: null }, "en");
  const laterInteractive = readers.read("chatMarks", { viewer }, "en");

  drain();
  await Promise.all([slowBulk, firstInteractive, queuedSessions, queuedThreads, laterInteractive]);

  const idxMarks = starts.findIndex((s) => s.ask.op === "chatMarks");
  const idxSessions = starts.findIndex((s) => s.ask.op === "sessions");
  const idxThreads = starts.findIndex((s) => s.ask.op === "threads");
  assert.ok(idxMarks > 0 && idxSessions > 0 && idxThreads > 0);
  assert.ok(idxMarks < idxSessions && idxMarks < idxThreads, `interactive chatMarks (${idxMarks}) must run before bounded sessions (${idxSessions}) and threads (${idxThreads})`);
});

test("background sessions and threads reads remain bulk and yield behind foreground bulk reads", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  const slowBulk = readers.read("usageWorkload", { viewer }, "en");
  const bgSessions = readers.read("sessions", { viewer }, "en", { background: true });
  const bgThreads = readers.read("threads", { viewer, session: null }, "en", { background: true });

  drain();
  await Promise.all([slowBulk, bgSessions, bgThreads]);

  const bgSessionsStart = starts.find((s) => s.ask.op === "sessions")!;
  const bgThreadsStart = starts.find((s) => s.ask.op === "threads")!;
  assert.ok(bgSessionsStart.at >= 5000, `background sessions must wait for bulk slot (started at ${bgSessionsStart.at}ms)`);
  assert.ok(bgThreadsStart.at >= 5000, `background threads must wait for bulk slot (started at ${bgThreadsStart.at}ms)`);
});

test("threads coalescing isolates viewers differing only by email or sub and coalesces same user across devices", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  // Same workspace, home, role, name — differing ONLY by email.
  const viewerEmailA = makeViewer({ sub: "u-shared", email: "lin@example.com", name: "Lin", role: "member", device: "dev-1" });
  const viewerEmailB = makeViewer({ sub: "u-shared", email: "bob@example.com", name: "Lin", role: "member", device: "dev-2" });
  // Same workspace, home, role, email, name — differing ONLY by sub.
  const viewerSubB = makeViewer({ sub: "u-other", email: "lin@example.com", name: "Lin", role: "member", device: "dev-3" });
  // Same user as viewerEmailA on a second device (different device/lockId/lockDevice) — MUST coalesce.
  const viewerSameUserOtherDevice = makeViewer({
    sub: "u-shared",
    email: "lin@example.com",
    name: "Lin",
    role: "member",
    device: "dev-mobile",
    lockId: "lock-mobile",
    lockDevice: { base: "b64-base", proof: "b64-proof" },
  });

  const abortFirst = new AbortController();
  const r1 = readers.read("threads", { viewer: viewerEmailA, session: null, lang: "en" }, "en", { signal: abortFirst.signal });
  const rSameUserOtherDev = readers.read("threads", { viewer: viewerSameUserOtherDevice, session: null, lang: "en" }, "en");
  const rDiffEmail = readers.read("threads", { viewer: viewerEmailB, session: null, lang: "en" }, "en");
  const rDiffSub = readers.read("threads", { viewer: viewerSubB, session: null, lang: "en" }, "en");

  // Aborting one coalesced waiter must not cancel the shared underlying read for the second device.
  abortFirst.abort();
  await assert.rejects(r1, /read cancelled/);

  drain();
  const [ansOtherDev, ansDiffEmail, ansDiffSub] = await Promise.all([rSameUserOtherDev, rDiffEmail, rDiffSub]);
  assert.equal(JSON.parse(ansOtherDev).email, "lin@example.com");
  assert.equal(JSON.parse(ansOtherDev).sub, "u-shared");
  assert.equal(JSON.parse(ansDiffEmail).email, "bob@example.com");
  assert.equal(JSON.parse(ansDiffSub).sub, "u-other");

  const threadStarts = starts.filter((s) => s.ask.op === "threads");
  assert.equal(
    threadStarts.length,
    3,
    "same user across two devices coalesced into 1, while distinct email and distinct sub each ran their own read",
  );
});

test("threads coalescing fails safe to uncoalesced reads on unknown keys or invalid types", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = makeViewer();

  const rExtraArg1 = readers.read("threads", { viewer, session: null, extra: "x" }, "en");
  const rExtraArg2 = readers.read("threads", { viewer, session: null, extra: "x" }, "en");
  const rExtraViewer1 = readers.read("threads", { viewer: { ...viewer, unexpected: "v1" }, session: null }, "en");
  const rExtraViewer2 = readers.read("threads", { viewer: { ...viewer, unexpected: "v1" }, session: null }, "en");

  drain();
  await Promise.all([rExtraArg1, rExtraArg2, rExtraViewer1, rExtraViewer2]);

  const threadStarts = starts.filter((s) => s.ask.op === "threads");
  assert.equal(threadStarts.length, 4, "unknown keys in args or viewer must bypass coalescing (fail-safe)");
});

test("default Readers(dir) without STILLFAIL_READERS reserves 3rd slot strictly for interactive during slow bulk + slow bounded", async (t) => {
  const prev = process.env.STILLFAIL_READERS;
  delete process.env.STILLFAIL_READERS;
  t.after(() => {
    if (prev === undefined) delete process.env.STILLFAIL_READERS;
    else process.env.STILLFAIL_READERS = prev;
  });

  const { readers, starts, drain } = movedHarness(
    t,
    undefined,
    new Set(["recentConnectPeople", "threads", "sessions"]),
  );
  const viewer = makeViewer();

  // Slot A: slow bulk (5000ms). Slot B: slow bounded `threads` (5000ms) — reproduces the real st-3f3288 combination.
  const slowBulk = readers.read("recentConnectPeople", { viewer }, "en");
  const slowBounded = readers.read("threads", { viewer, session: null }, "en");
  // Additional bounded and bulk reads must NOT take the 3rd interactive-reserved slot.
  const queuedBounded = readers.read("sessions", { viewer }, "en");
  const queuedBulk = readers.read("changed", { op: "threads", args: { viewer } }, "en");
  // Interactive reads arriving while both bulk + bounded are running take slot C immediately (0ms).
  const interactiveJob = readers.read("job", { id: "j-1" }, "en");
  const interactiveMarks = readers.read("chatMarks", { viewer }, "en");
  const interactiveShared = readers.read("sharedOf", { viewer, thread: 1 }, "en");

  drain();
  await Promise.all([
    slowBulk,
    slowBounded,
    queuedBounded,
    queuedBulk,
    interactiveJob,
    interactiveMarks,
    interactiveShared,
  ]);

  const jobStart = starts.find((s) => s.ask.op === "job")!;
  const marksStart = starts.find((s) => s.ask.op === "chatMarks")!;
  const sharedStart = starts.find((s) => s.ask.op === "sharedOf")!;
  const queuedSessionsStart = starts.find((s) => s.ask.op === "sessions")!;
  const queuedChangedThreadsStart = starts.find((s) => s.ask.op === "changed" && (s.ask.args as { op?: string })?.op === "threads")!;

  assert.equal(jobStart.at, 0, `first interactive read must take reserved 3rd slot at 0ms (started at ${jobStart.at}ms)`);
  assert.ok(marksStart.at < 50, `interactive chatMarks must start immediately on 3rd slot (started at ${marksStart.at}ms)`);
  assert.ok(sharedStart.at < 50, `interactive sharedOf must start immediately on 3rd slot (started at ${sharedStart.at}ms)`);
  assert.ok(queuedSessionsStart.at >= 5000, `queued bounded sessions must not steal 3rd interactive slot (started at ${queuedSessionsStart.at}ms)`);
  assert.ok(queuedChangedThreadsStart.at >= 5000, `queued bulk changed(threads) must not steal 3rd interactive slot (started at ${queuedChangedThreadsStart.at}ms)`);
});

test("waitWarm resolves on slots[0] ready and cleans up timer, and fails open on timeout or exit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "read-pool-wait-warm-"));
  const stub = writeIdleStub(dir);
  const readers = new Readers(dir);
  readers.mbReader = stub;
  const readersExit = new Readers(dir);
  readersExit.mbReader = stub;
  let exitWorker: MbReader | null = null;
  t.after(async () => {
    readers.close();
    readersExit.close();
    if (exitWorker !== null) await exitWorker.terminate();
    rmSync(dir, { recursive: true, force: true });
  });

  let now = 0;
  const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  t.mock.method(wall, "now", () => now);
  t.mock.method(wall, "after", (ms: number, fn: () => void) => {
    const entry = { at: now + ms, fn, cancelled: false };
    timers.push(entry);
    return () => { entry.cancelled = true; };
  });

  // Case 1: timeout fail-open when ready never arrives.
  readers.warm();
  let timedOut = false;
  const pTimeout = readers.waitWarm(2000).then(() => { timedOut = true; });
  await Promise.resolve();
  assert.equal(timedOut, false, "waitWarm waits while slots[0] is not ready");
  assert.equal(timers.filter((tm) => !tm.cancelled).length, 1, "one deadline timer armed");
  now = 2000;
  timers[0]!.fn();
  await pTimeout;
  assert.equal(timedOut, true, "waitWarm resolves fail-open on timeout");
  assert.equal(timers.filter((tm) => !tm.cancelled).length, 0, "deadline timer cleaned up on timeout");

  // Case 2: resolves immediately when slots[0] emits ready and cancels deadline timer.
  let becameReady = false;
  const pReady = readers.waitWarm(2000).then(() => { becameReady = true; });
  await Promise.resolve();
  assert.equal(becameReady, false, "waitWarm waits before ready message");
  assert.equal(timers.filter((tm) => !tm.cancelled).length, 1, "one deadline timer armed");
  const movedSlots = (readers as unknown as { moved: { slots: { worker: MbReader }[] } }).moved.slots;
  assert.equal(movedSlots.length, 1, "warm started slots[0]");
  movedSlots[0]!.worker.emit("message", { ready: { loadedMs: 1, openedMs: 1, slowUs: 200_000 } });
  await pReady;
  assert.equal(becameReady, true, "waitWarm resolves immediately when slots[0] emits ready");
  assert.equal(timers.filter((tm) => !tm.cancelled).length, 0, "deadline timer cancelled on ready (no leak)");

  // Case 3: already ready resolves immediately without arming any timer.
  const beforeTimers = timers.length;
  await readers.waitWarm(2000);
  assert.equal(timers.length, beforeTimers, "already-ready waitWarm arms no timer");

  // Case 4: early worker exit resolves waitWarm fail-open immediately and cancels deadline timer.
  readersExit.warm();
  let exitedEarly = false;
  const pExit = readersExit.waitWarm(2000).then(() => { exitedEarly = true; });
  await Promise.resolve();
  assert.equal(exitedEarly, false, "waitWarm waits before worker exit");
  assert.equal(timers.filter((tm) => !tm.cancelled).length, 1, "one deadline timer armed before exit");
  const exitSlots = (readersExit as unknown as { moved: { slots: { worker: MbReader }[] } }).moved.slots;
  assert.equal(exitSlots.length, 1, "warm started slots[0] for exit case");
  exitWorker = exitSlots[0]!.worker;
  exitWorker.emit("exit", 1);
  await pExit;
  assert.equal(exitedEarly, true, "waitWarm resolves fail-open immediately when slots[0] exits");
  assert.equal(timers.filter((tm) => !tm.cancelled).length, 0, "deadline timer cancelled on exit (no leak)");
});

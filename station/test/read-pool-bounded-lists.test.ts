// List/reconnect sync reads (`sessions`, `threads`, `changed` for chats/sessions/threads, `policyChecks`) are
// classified as `bounded` so they borrow the reserved `moved` reader slot during slow `bulk` aggregates without
// preempting `interactive` reads, while `background: true` stays `bulk` and concurrent identical `threads` reads
// coalesce into one underlying reader call.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { MbReader, type Ask } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";

function movedHarness(t: TestContext, size = 2) {
  const dir = mkdtempSync(join(tmpdir(), "read-pool-bounded-lists-"));
  const readers = new Readers(dir, size);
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
    const cost = ask.op === "usageWorkload" || ask.op === "outflowChats" ? 5000 : 1;
    starts.push({ ask, at: now });
    running.push({
      ask,
      end: now + cost,
      reply: () => this.emit("message", { id: ask.id, text: JSON.stringify({ op: ask.op, id: ask.id }) }),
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
  return { readers, starts, running, drain };
}

test("bounded list sync reads borrow the reserved moved slot during a slow bulk aggregate", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = { workspace: "ws-1", home: true, member: "lin@example.com", role: "owner" };

  const slowBulk = readers.read("usageWorkload", { viewer }, "en");
  const waitingBulk = readers.read("outflowChats", { viewer }, "en");
  const sessions = readers.read("sessions", { viewer }, "en");
  const threads = readers.read("threads", { viewer, session: null }, "en");
  const changedThreads = readers.read("changed", { op: "threads", args: { viewer } }, "en");
  const changedSessions = readers.read("changed", { op: "sessions", args: { viewer } }, "en");
  const changedChats = readers.read("changed", { op: "chats", args: { viewer } }, "en");
  const policyChecks = readers.read("policyChecks", { viewer }, "en");

  drain();
  await Promise.all([slowBulk, waitingBulk, sessions, threads, changedThreads, changedSessions, changedChats, policyChecks]);

  const startOf = (pred: (ask: Ask) => boolean) => starts.find((s) => pred(s.ask));
  const bulkStart = startOf((a) => a.op === "outflowChats")!;
  assert.equal(bulkStart.at, 5000, "second bulk read waits behind the first 5000ms bulk read");

  for (const [label, entry] of [
    ["sessions", startOf((a) => a.op === "sessions")],
    ["threads", startOf((a) => a.op === "threads")],
    ["changed(threads)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "threads")],
    ["changed(sessions)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "sessions")],
    ["changed(chats)", startOf((a) => a.op === "changed" && (a.args as { op?: string })?.op === "chats")],
    ["policyChecks", startOf((a) => a.op === "policyChecks")],
  ] as const) {
    assert.ok(entry, `${label} started`);
    assert.ok(entry.at < 100, `${label} borrowed reserved slot immediately instead of waiting behind bulk (started at ${entry.at}ms)`);
  }
});

test("interactive reads still preempt queued bounded list reads when both slots are busy", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewer = { workspace: "ws-1", home: true, member: "lin@example.com", role: "owner" };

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
  const viewer = { workspace: "ws-1", home: true, member: "lin@example.com", role: "owner" };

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

test("concurrent identical threads reads coalesce into one reader call and isolate single-caller abort", async (t) => {
  const { readers, starts, drain } = movedHarness(t, 2);
  const viewerA = { workspace: "ws-1", home: true, member: "lin@example.com", role: "owner" };
  const viewerB = { workspace: "ws-1", home: true, member: "bob@example.com", role: "member" };

  const abortFirst = new AbortController();
  const r1 = readers.read("threads", { viewer: viewerA, session: null, lang: "en" }, "en", { signal: abortFirst.signal });
  const r2 = readers.read("threads", { viewer: viewerA, session: null, lang: "en" }, "en");
  const rDifferentViewer = readers.read("threads", { viewer: viewerB, session: null, lang: "en" }, "en");

  // Aborting one coalesced waiter must not cancel the shared underlying read for r2.
  abortFirst.abort();
  await assert.rejects(r1, /read cancelled/);

  drain();
  const [ans2, ansB] = await Promise.all([r2, rDifferentViewer]);
  assert.equal(JSON.parse(ans2).op, "threads");
  assert.equal(JSON.parse(ansB).op, "threads");

  const threadStarts = starts.filter((s) => s.ask.op === "threads");
  assert.equal(threadStarts.length, 2, "two identical viewerA reads coalesced into 1, plus 1 for distinct viewerB");
});

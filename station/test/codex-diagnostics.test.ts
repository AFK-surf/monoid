// Deterministic unit tests for Codex turn observability diagnostics (FB-173):
// - `method == "error"` with `willRetry: true` is logged (truncated) and tracked on the turn without dropping or aborting.
// - `method == "error"` with `willRetry: false` logs `codex turn error` with `profile`.
// - `turn/start`, `turn/interrupt`, and `endTurn` (on retry / abort / fail / >= 60s) emit structured metrics
//   (`serviceTier`, `elapsedMs`, `firstOutputMs`, `lastEventAgeMs`, `phase`, `retryCount`, `lastRetryError`)
//   without leaking user prompt text.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CodexDriver } from "../src/agents/codex.ts";
import type { OpenOptions, Profile, RuntimeEvent } from "../src/agents/runtime.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { tempDir } from "./temp-dir.ts";
import { testClock } from "./hub-fakes.ts";

const data = tempDir(process.platform === "win32" ? join(tmpdir(), "cxdiag-") : "/tmp/cxdiag-");
const skills = join(data, "skills");
mkdirSync(skills, { recursive: true });
const bundle = join(data, "cert.pem");
writeFileSync(bundle, "");

// Dedicated fake codex app-server script supporting retryable error notifications and gated interrupt.
const fakeCodexPath = join(data, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
const fakeCodexMjs = join(data, "fake-codex.mjs");
writeFileSync(
  fakeCodexMjs,
  `import readline from "node:readline";
import fs from "node:fs";
const say = (msg) => fs.writeSync(1, JSON.stringify(msg) + "\\n");
const notify = (method, params) => say({ method, params });
let seq = 0;
let held = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    say({ id: msg.id, result: { userAgent: "stillfail/0.170.0" } });
  } else if (msg.method === "thread/start") {
    say({ id: msg.id, result: { thread: { id: "thr-" + (++seq), path: "" } } });
  } else if (msg.method === "mcpServerStatus/list") {
    say({ id: msg.id, result: { data: [{ name: "stillfail", runtimeStatus: "connected" }], nextCursor: null } });
  } else if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const turnId = "turn-" + (++seq);
    const text = msg.params?.input?.[0]?.text ?? "";
    say({ id: msg.id, result: { turn: { id: turnId } } });
    notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
    if (text.includes("RETRY_THEN_OK")) {
      const longMsg = "upstream 429 " + "x".repeat(400);
      notify("error", { threadId, willRetry: true, error: { message: longMsg, codexErrorInfo: "rateLimit" } });
      notify("error", { threadId, willRetry: true, error: { message: "upstream 502 bad gateway" } });
      notify("error", { threadId, willRetry: false, error: { message: "non-retryable notice" } });
      const itemId = "it-" + (++seq);
      notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } });
      notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: "ok after retry" });
      notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: itemId } });
      notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [] } });
    } else if (text.includes("HOLD_AFTER_RETRY")) {
      notify("error", { threadId, willRetry: true, error: { message: "stream disconnected retrying" } });
      const itemId = "it-" + (++seq);
      notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } });
      notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: "partial" });
      held = { threadId, turnId, itemId };
    } else if (text.includes("HOLD_LONG_OK")) {
      const itemId = "it-" + (++seq);
      notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } });
      notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: "long-ok" });
      held = { threadId, turnId, itemId, mode: "finish" };
    } else if (text.includes("STALL_BEFORE_OUTPUT")) {
      held = { threadId, turnId, itemId: null, mode: "stall" };
    } else if (text.includes("DELAYED_FIRST_OUTPUT")) {
      notify("error", { threadId, willRetry: true, error: { message: "slow upstream" } });
      held = { threadId, turnId, itemId: null, mode: "delayed" };
    } else {
      const itemId = "it-" + (++seq);
      notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } });
      notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: "quick" });
      notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: itemId } });
      notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [] } });
    }
  } else if (msg.method === "turn/steer") {
    say({ id: msg.id, result: {} });
    if (held && held.threadId === msg.params.threadId) {
      const { threadId, turnId, itemId, mode } = held;
      held = null;
      if (mode === "delayed") {
        const delayedItemId = "it-" + (++seq);
        notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: delayedItemId, text: "" } });
        notify("item/agentMessage/delta", { threadId, turnId, itemId: delayedItemId, delta: "delayed" });
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: delayedItemId } });
      } else if (itemId) {
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: itemId } });
      }
      notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [] } });
    }
  } else if (msg.method === "turn/interrupt") {
    say({ id: msg.id, result: {} });
    if (held && held.threadId === msg.params.threadId) {
      const { threadId, turnId, itemId } = held;
      held = null;
      if (itemId) notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: itemId } });
      notify("turn/completed", { threadId, turn: { id: turnId, status: "interrupted", items: [] } });
    }
  } else if (msg.method === "thread/unsubscribe") {
    say({ id: msg.id, result: {} });
  }
});
`,
);
if (process.platform === "win32") {
  writeFileSync(fakeCodexPath, `@echo off\r\n"${process.execPath}" "${fakeCodexMjs}" %*\r\n`);
} else {
  writeFileSync(fakeCodexPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeCodexMjs}" "$@"\n`);
  chmodSync(fakeCodexPath, 0o755);
}

const clock = testClock();
const fibers = new Fibers("test::codex-diag", clock.clock);
const drivers: CodexDriver[] = [];

after(async () => {
  hearLines(null);
  await Promise.all(drivers.map((d) => d.shutdown()));
  await fibers.close();
  rmSync(data, { recursive: true, force: true });
});

function listen() {
  const events: RuntimeEvent[] = [];
  let next: PromiseWithResolvers<void> | undefined;
  const push = (e: RuntimeEvent) => {
    events.push(e);
    next?.resolve();
    next = undefined;
  };
  const until = async (what: (events: RuntimeEvent[]) => boolean) => {
    while (!what(events)) await (next ??= Promise.withResolvers<void>()).promise;
  };
  return { events, push, until };
}

test("Codex diagnostics log willRetry errors, turn start, interrupt, and turn end without leaking user prompt", async () => {
  const captured: Line[] = [];
  hearLines((line) => captured.push(line));

  const d = new CodexDriver({
    data,
    command: fakeCodexPath,
    hostSkills: skills,
    caBundle: bundle,
    clock: fibers.clock,
    installedVersion: async () => null,
    speed: () => "fast",
  });
  drivers.push(d);

  const profile: Profile = {
    id: "cx-diag",
    runtime: "codex",
    home: join(data, "home-diag"),
    access: { kind: "subscription" },
    model: "gpt-6.3-astra",
  };
  const opts: OpenOptions = {
    key: "chat:diag:1",
    profile,
    cwd: data,
    instructions: "be brief",
    mcpToken: "secret-mcp-token",
    mcpUrl: "http://127.0.0.1:4750/mcp",
    route: "r",
    effort: "high",
  };

  const sink = listen();
  const session = await d.open(opts, sink.push);

  // 1. Retrying error notifications are logged, truncated, counted, and do not abort the turn.
  const secretPrompt = "RETRY_THEN_OK TOP_SECRET_USER_MESSAGE_999";
  await session.prompt(secretPrompt);
  await sink.until((evs) => evs.some((e) => e.type === "turnEnded"));

  const started = captured.find((l) => l.at === "agents::codex" && l.message === "codex turn started");
  assert.ok(started, "codex turn started should be logged");
  assert.equal(started.fields.profile, "cx-diag");
  assert.equal(started.fields.serviceTier, "fast");
  assert.equal(started.fields.model, "gpt-6.3-astra");
  assert.equal(started.fields.effort, "high");

  const retries = captured.filter((l) => l.at === "agents::codex" && l.message === "codex retrying turn error");
  assert.equal(retries.length, 2, "both willRetry=true errors must be logged");
  assert.equal(retries[0]!.fields.willRetry, true);
  assert.equal(retries[0]!.fields.profile, "cx-diag");
  assert.ok(typeof retries[0]!.fields.error === "string" && retries[0]!.fields.error.length <= 300, "retry error must be truncated to <= 300 chars");

  const nonRetry = captured.find((l) => l.at === "agents::codex" && l.message === "codex turn error");
  assert.ok(nonRetry, "non-retryable error must still be logged");
  assert.equal(nonRetry.fields.profile, "cx-diag");

  const endedRetry = captured.find((l) => l.at === "agents::codex" && l.message === "codex turn ended");
  assert.ok(endedRetry, "turn with retries must log codex turn ended");
  assert.equal(endedRetry.level, "WARN");
  assert.equal(endedRetry.fields.outcome, "completed");
  assert.equal(endedRetry.fields.retryCount, 2);
  assert.equal(endedRetry.fields.serviceTier, "fast");
  assert.ok(String(endedRetry.fields.lastRetryError).includes("502 bad gateway"));
  assert.equal(typeof endedRetry.fields.elapsedMs, "number");
  assert.equal(typeof endedRetry.fields.firstOutputMs, "number");
  assert.equal(typeof endedRetry.fields.lastEventAgeMs, "number");

  // 2. Short clean turn (< 60s, 0 retries) must NOT log `codex turn ended`.
  const beforeClean = captured.length;
  await session.prompt("QUICK_CLEAN");
  await sink.until((evs) => evs.filter((e) => e.type === "turnEnded").length >= 2);
  const cleanEnded = captured.slice(beforeClean).filter((l) => l.at === "agents::codex" && l.message === "codex turn ended");
  assert.equal(cleanEnded.length, 0, "short normal turn should not spam codex turn ended");

  // 3. Interrupted turn logs `codex turn interrupted` and `codex turn ended` with diagnostic fields.
  const beforeAbort = captured.length;
  await session.prompt("HOLD_AFTER_RETRY");
  await sink.until((evs) => evs.some((e) => e.type === "live" && e.event.kind === "delta" && e.event.text === "partial"));
  await clock.adjust(5_000);
  await session.abort();
  await sink.until((evs) => evs.filter((e) => e.type === "turnEnded").length >= 3);

  const abortLogs = captured.slice(beforeAbort);
  const interrupted = abortLogs.find((l) => l.at === "agents::codex" && l.message === "codex turn interrupted");
  assert.ok(interrupted, "abort must log codex turn interrupted");
  assert.equal(interrupted.level, "WARN");
  assert.equal(interrupted.fields.profile, "cx-diag");
  assert.equal(interrupted.fields.retryCount, 1);
  assert.equal(interrupted.fields.serviceTier, "fast");
  assert.ok(String(interrupted.fields.lastRetryError).includes("stream disconnected retrying"));
  assert.ok(typeof interrupted.fields.elapsedMs === "number" && interrupted.fields.elapsedMs >= 5_000);
  assert.ok(typeof interrupted.fields.lastEventAgeMs === "number" && interrupted.fields.lastEventAgeMs >= 5_000);

  const endedAbort = abortLogs.find((l) => l.at === "agents::codex" && l.message === "codex turn ended");
  assert.ok(endedAbort, "aborted turn must log codex turn ended");
  assert.equal(endedAbort.fields.outcome, "aborted");
  assert.equal(endedAbort.fields.retryCount, 1);

  // 4. Long clean turn (>= 60s, 0 retries) logs `codex turn ended` at INFO level.
  const beforeLong = captured.length;
  await session.prompt("HOLD_LONG_OK");
  await sink.until((evs) => evs.some((e) => e.type === "live" && e.event.kind === "delta" && e.event.text === "long-ok"));
  await clock.adjust(65_000);
  await session.steer("finish");
  await sink.until((evs) => evs.filter((e) => e.type === "turnEnded").length >= 4);

  const endedLong = captured.slice(beforeLong).find((l) => l.at === "agents::codex" && l.message === "codex turn ended");
  assert.ok(endedLong, "long clean turn >= 60s must log codex turn ended");
  assert.equal(endedLong.level, "INFO");
  assert.equal(endedLong.fields.outcome, "completed");
  assert.equal(endedLong.fields.retryCount, 0);
  assert.ok(typeof endedLong.fields.elapsedMs === "number" && endedLong.fields.elapsedMs >= 65_000);

  // 5. Turn aborted while still in `requesting` phase (no delta/start yet) keeps `firstOutputMs === null`.
  const beforeStall = captured.length;
  const beforeStallEvs = sink.events.length;
  await session.prompt("STALL_BEFORE_OUTPUT");
  await sink.until((evs) => evs.slice(beforeStallEvs).some((e) => e.type === "live" && e.event.kind === "phase" && e.event.phase === "requesting"));
  await clock.adjust(5_000);
  await session.abort();
  await sink.until((evs) => evs.filter((e) => e.type === "turnEnded").length >= 5);

  const stallLogs = captured.slice(beforeStall);
  const stallInterrupted = stallLogs.find((l) => l.at === "agents::codex" && l.message === "codex turn interrupted");
  assert.ok(stallInterrupted, "stalled abort must log codex turn interrupted");
  assert.equal(stallInterrupted.fields.firstOutputMs, null, "phase=requesting must not set firstOutputMs");
  assert.equal(stallInterrupted.fields.phase, "requesting");
  assert.ok(typeof stallInterrupted.fields.elapsedMs === "number" && stallInterrupted.fields.elapsedMs >= 5_000);

  const stallEnded = stallLogs.find((l) => l.at === "agents::codex" && l.message === "codex turn ended");
  assert.ok(stallEnded, "stalled abort must log codex turn ended");
  assert.equal(stallEnded.fields.firstOutputMs, null, "ended log must preserve firstOutputMs === null when no output arrived");
  assert.equal(stallEnded.fields.phase, "requesting");

  // 6. Delayed first output measures real elapsed time before first delta (>= 3000ms, not 0).
  const beforeDelayed = captured.length;
  const beforeDelayedEvs = sink.events.length;
  await session.prompt("DELAYED_FIRST_OUTPUT");
  await sink.until((evs) => evs.slice(beforeDelayedEvs).some((e) => e.type === "live" && e.event.kind === "phase" && e.event.phase === "requesting"));
  await clock.adjust(3_000);
  await session.steer("emit");
  await sink.until((evs) => evs.filter((e) => e.type === "turnEnded").length >= 6);

  const delayedEnded = captured.slice(beforeDelayed).find((l) => l.at === "agents::codex" && l.message === "codex turn ended");
  assert.ok(delayedEnded, "delayed output turn with retry must log codex turn ended");
  assert.ok(typeof delayedEnded.fields.firstOutputMs === "number" && delayedEnded.fields.firstOutputMs >= 3_000, `expected firstOutputMs >= 3000, got ${delayedEnded.fields.firstOutputMs}`);

  // 7. Never leak user prompt or MCP token in any diagnostic log.
  const allSerialized = JSON.stringify(captured);
  assert.ok(!allSerialized.includes("TOP_SECRET_USER_MESSAGE_999"), "user prompt must never appear in diagnostic logs");
  assert.ok(!allSerialized.includes("secret-mcp-token"), "MCP token must never appear in diagnostic logs");

  await session.dispose();
});

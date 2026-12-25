// A Codex turn that never really starts, or stops saying anything, ends, with a reason a person can act on
// (agents/codex.ts "How long Codex is waited on"). A real fake app-server, on a test clock.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CodexDriver, CodexUnanswered } from "../src/agents/codex.ts";
import { GO_ON_AFTER_FAILED, GO_ON_AFTER_NETWORK } from "../src/agents/instructions.ts";
import { allLeft } from "../src/agents/runner.ts";
import type { AgentSession, OpenOptions, RuntimeEvent, TurnOutcome } from "../src/agents/runtime.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { configure } from "../src/sessions/lifecycle.ts";
import { failureNoticeCoded } from "../src/sessions/actor.ts";
import { FakeDriver, Rig, message, settle, testClock } from "./hub-fakes.ts";
import { tempDir } from "./temp-dir.ts";

type Json = any;
const SECOND = 1_000;
const MINUTE = 60_000;
const root = tempDir(process.platform === "win32" ? join(tmpdir(), "cxnever-") : "/tmp/cxnever-");
const closing: (() => Promise<void>)[] = [];
after(async () => {
  for (const close of closing) await close();
  rmSync(root, { recursive: true, force: true });
});

/// `quiet`: the methods it leaves unanswered, from their `from`th asking on (the first), in its first process alone.
type How = { quiet?: string | string[]; from?: number };

// Steered with JSON, it says `say` (notifications) and gives the answers it kept back (`answer`), then answers: a steer
// answered is all of it heard. Each request is written down, then told at `door`, which its end closes.
const fake = (dir: string, door: string, how: How) => `import readline from "node:readline";
import fs from "node:fs";
import net from "node:net";
const told = net.connect(${JSON.stringify(door)}).on("error", () => {}).unref();
const dir = ${JSON.stringify(dir)}, how = ${JSON.stringify(how)};
const say = (msg) => fs.writeSync(1, JSON.stringify(msg) + "\\n");
fs.appendFileSync(dir + "/starts", process.pid + "\\n");
const nth = fs.readFileSync(dir + "/starts", "utf8").trim().split("\\n").length;
let seq = 0, turns = 0, times = 0;
const kept = [];
const results = {
  "initialize": () => ({ userAgent: "stillfail/0.170.0" }),
  "thread/start": () => ({ thread: { id: "thr-" + nth + "-" + ++seq, path: "" } }),
  "thread/resume": (p) => ({ thread: { id: p.threadId, path: "" } }),
  "thread/read": (p) => ({ thread: { id: p.threadId, path: "", status: { type: fs.existsSync(dir + "/active") ? "active" : "idle" } } }),
  "mcpServerStatus/list": () => ({ data: [{ name: "stillfail", runtimeStatus: "connected" }], nextCursor: null }),
  "turn/start": () => ({ turn: { id: "turn-" + nth + "-" + ++turns } }),
};
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const p = msg.params ?? {};
  fs.appendFileSync(dir + "/asked", JSON.stringify({ method: msg.method, params: p }) + "\\n");
  told.write(".");
  const answer = () => {
    const result = (results[msg.method] ?? (() => ({})))(p);
    say({ id: msg.id, result });
    if (msg.method === "turn/start") say({ method: "turn/started", params: { threadId: p.threadId, turn: { id: result.turn.id, status: "inProgress", items: [] } } });
    if (msg.method === "turn/interrupt") say({ method: "turn/completed", params: { threadId: p.threadId, turn: { id: p.turnId, status: "interrupted", items: [] } } });
  };
  if ([how.quiet].flat().includes(msg.method) && nth === 1 && ++times >= (how.from ?? 1)) return void kept.push(answer);
  if (msg.method !== "turn/steer") return answer();
  const asked = JSON.parse(p.input[0].text);
  // (in one write: read at once, as from an app-server that says much, or a station slow to read)
  fs.writeSync(1, (asked.say ?? []).map((n) => JSON.stringify({ method: n.method, params: { threadId: p.threadId, turnId: p.expectedTurnId, ...n.params } }) + "\\n").join(""));
  if (asked.answer) for (const late of kept.splice(0)) late();
  answer();
});
`;

let made = 0;
function rig(how: How = {}) {
  const data = join(root, String(++made));
  mkdirSync(join(data, "skills"), { recursive: true });
  writeFileSync(join(data, "cert.pem"), "");
  const mjs = join(data, "fake.mjs");
  // What a test waits for is looked at as something happens: a request told, a process gone, an event heard.
  const waiting = new Set<() => void>();
  const happened = () => waiting.forEach((look) => look());
  const when = (seen: () => boolean) => new Promise<void>((done) => {
    const look = () => void (seen() && (waiting.delete(look), done()));
    waiting.add(look);
    look();
  });
  const door = process.platform === "win32" ? `\\\\.\\pipe\\cxnever-${process.pid}-${made}` : join(data, "door");
  const lines = new Set<Socket>();
  let gone = 0;
  const server = createServer((line) => {
    lines.add(line);
    line.on("error", () => {}).on("data", happened).on("close", () => (lines.delete(line), gone++, happened()));
  }).listen(door);
  closing.push(async () => {
    for (const line of lines) line.destroy();
    await new Promise((r) => server.close(r));
  });
  writeFileSync(mjs, fake(data, door, how));
  const command = join(data, process.platform === "win32" ? "fake.cmd" : "fake");
  writeFileSync(command, process.platform === "win32" ? `@echo off\r\n"${process.execPath}" "${mjs}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${mjs}" "$@"\n`);
  chmodSync(command, 0o755);
  appendFileSync(join(data, "asked"), "");
  const time = testClock();
  // (the machine asleep: its clock went on, no wait was looked at)
  let slept = 0;
  const clock = { ...time.clock, currentTimeMillisUnsafe: () => time.clock.currentTimeMillisUnsafe() + slept };
  const driver = () => {
    const fibers = new Fibers("test::codex-never", clock);
    const d = new CodexDriver({ data, command, hostSkills: join(data, "skills"), caBundle: join(data, "cert.pem"), clock: fibers.clock, installedVersion: async () => null });
    closing.push(async () => {
      await d.shutdown();
      await fibers.close();
    });
    return d;
  };
  const events: RuntimeEvent[] = [];
  const options = (key: string, more: Partial<OpenOptions> = {}): OpenOptions => ({
    key, profile: { id: "cx", runtime: "codex", home: join(data, "home"), access: { kind: "subscription" }, model: "gpt-6.3-astra" }, cwd: data, instructions: "", mcpToken: "t", mcpUrl: "http://127.0.0.1:4750/mcp", route: "r", effort: "high", ...more,
  });
  const hears = (heard: RuntimeEvent[]) => (event: RuntimeEvent) => (heard.push(event), happened());
  const first = driver();
  const open = (key: string, more: Partial<OpenOptions> = {}, heard = events) => first.open(options(key, more), hears(heard));
  const calls = (method: string): Json[] => readFileSync(join(data, "asked"), "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l)).filter((m) => m.method === method).map((m) => m.params);
  const asked = (method: string, times = 1) => when(() => calls(method).length >= times);
  const outcome = (heard = events) => (heard.find((e) => e.type === "turnEnded") as { outcome: TurnOutcome } | undefined)?.outcome;
  /// Has the app-server say `say` in `session`'s turn, or give what it kept back: heard once this is done.
  const says = async (session: AgentSession, what: { say?: Json[]; answer?: boolean }) => {
    await session.steer(JSON.stringify(what));
    await settle();
  };
  return {
    data, first, driver, options, open, calls, when, asked, events, hears, outcome, says,
    ended: (heard = events) => when(() => outcome(heard) !== undefined),
    /// A chat with a turn under way, all said of its start heard: time moved on is counted from there.
    begun: async (key: string) => {
      const session = await open(key);
      await session.prompt("hi");
      await says(session, {});
      return session;
    },
    starts: () => (existsSync(join(data, "starts")) ? readFileSync(join(data, "starts"), "utf8").trim().split("\n").length : 0),
    /// `ms` go by, a look at a time (agents/patience.ts), or until `done`; `late`: how much longer each took.
    /// Time is moved on less than 120 s past what the app-server is asked: its own time to answer is not the test's.
    pass: async (ms: number, done: () => boolean = () => false, late = 0) => {
      for (let gone = 0; gone < ms && !done(); gone += 5 * SECOND) {
        slept += late;
        await time.adjust(5 * SECOND);
        await settle(3);
      }
    },
    /// An app-server has ended (its line to `door` closed).
    gone: () => when(() => gone > 0),
    sleeps: (ms: number) => void (slept += ms),
    interrupted: () => calls("turn/interrupt").length > 0,
  };
}

/// How `p` stands, `over` once it is settled.
function watch(p: Promise<unknown>) {
  const seen: { how: "pending" | "done" | "failed"; error: any; over: Promise<unknown> } = { how: "pending", error: null, over: p };
  seen.over = p.then(
    () => (seen.how = "done"),
    (error) => ((seen.how = "failed"), (seen.error = error)),
  );
  return seen;
}

const retrying = (codexErrorInfo: unknown, message = "stream disconnected") => ({ method: "error", params: { willRetry: true, error: { message, codexErrorInfo } } });
const lost = { responseStreamDisconnected: { httpStatusCode: null } };
const item = (type: string, id: string, done = false) => ({ method: done ? "item/completed" : "item/started", params: { item: { type, id, ...(type === "commandExecution" ? { command: "make", aggregatedOutput: "" } : {}) } } });

test("never started: initialize unanswered fails every opening on it, and it is replaced once for all of them", async () => {
  const r = rig({ quiet: "initialize" });
  const waiting = ["a", "b", "c"].map((k) => watch(r.open(`chat:${k}`)));
  await r.asked("initialize");
  await r.pass(110 * SECOND);
  assert.deepEqual(waiting.map((w) => w.how), ["pending", "pending", "pending"], "not before its 120 s");
  await r.pass(20 * SECOND);
  await Promise.all(waiting.map((w) => w.over));
  assert.deepEqual(waiting.map((w) => [w.how, w.error?.openTimeout]), Array(3).fill(["failed", true]));
  await Promise.all(["a", "b", "c"].map((k) => r.open(`chat:${k}`)));
  assert.equal(r.starts(), 2);
});

test("never started: thread/start unanswered fails its opening; alone there, its app-server is replaced", async () => {
  const r = rig({ quiet: "thread/start" });
  const opening = watch(r.open("chat:a"));
  await r.asked("thread/start");
  await r.pass(130 * SECOND, () => opening.how !== "pending");
  assert.equal(opening.error?.openTimeout, true);
  await r.open("chat:a");
  assert.equal(r.starts(), 2);
});

test("never started: a thread opened too late is let go of, the turn beside it left alone", async () => {
  const r = rig({ quiet: "thread/start", from: 2 });
  const beside = await r.open("chat:a");
  await beside.prompt("hi");
  const opening = watch(r.open("chat:b"));
  await r.asked("thread/start", 2);
  await r.pass(130 * SECOND, () => opening.how !== "pending");
  assert.equal(opening.how, "failed");
  await r.says(beside, { answer: true });
  await r.asked("thread/unsubscribe");
  assert.deepEqual(r.calls("thread/unsubscribe").map((p) => p.threadId), ["thr-1-2"]);
  assert.deepEqual([r.starts(), beside.busy(), r.outcome()], [1, true, undefined]);
});

test("never started: turn/start unanswered ends the turn, never given again, its app-server replaced", async () => {
  const r = rig({ quiet: "turn/start" });
  const session = await r.open("chat:a");
  const prompt = watch(session.prompt("hi"));
  await r.asked("turn/start");
  await r.pass(130 * SECOND, () => r.outcome() !== undefined);
  await prompt.over;
  assert.equal(prompt.how, "done", "a prompt that fails is given again by its actor");
  const outcome = r.outcome();
  assert.ok(outcome?.kind === "failed" && outcome.unanswered);
  assert.equal(failureNoticeCoded(outcome).code?.key, "station.notice.startUnanswered");
  assert.ok(r.events.some((e) => e.type === "closed"));
  // (over once its app-server has ended, said once)
  const over = () => r.events.filter((e) => e.type === "turnGone").length;
  await r.gone();
  await r.when(() => over() > 0);
  assert.equal(over(), 1);
  // (the app-server it may be at work on is gone, so its thread goes on elsewhere)
  await (await r.open("chat:a", { resume: session.id() })).prompt("again");
  assert.deepEqual([r.starts(), r.calls("turn/start").map((p) => p.input[0].text)], [2, ["hi", "again"]]);
});

test("never started: a turn begun too late is interrupted at once, its thread not used before it ended", async () => {
  const r = rig({ quiet: "turn/start", from: 2 });
  const beside = await r.open("chat:a");
  await beside.prompt("hi");
  const heard: RuntimeEvent[] = [];
  const session = await r.open("chat:b", {}, heard);
  void session.prompt("two");
  await r.asked("turn/start", 2);
  await r.pass(130 * SECOND, () => r.outcome(heard) !== undefined);
  await assert.rejects(r.open("chat:b", { resume: session.id() }), /did not confirm/);
  assert.equal(r.interrupted(), false);
  const over = () => heard.filter((e) => e.type === "turnGone").length;
  assert.equal(over(), 0, "it may be at work");
  await r.says(beside, { answer: true });
  await r.asked("turn/interrupt");
  assert.deepEqual(r.calls("turn/interrupt"), [{ threadId: session.id(), turnId: "turn-1-2" }]);
  await r.when(() => r.calls("thread/unsubscribe").some((p) => p.threadId === session.id()));
  assert.equal(over(), 1, "heard to end");
  await r.open("chat:b", { resume: session.id() });
  assert.deepEqual([r.starts(), beside.busy(), r.outcome()], [1, true, undefined]);
});

for (const speaks of [false, true]) test(`never started: an app-server with a turn on it that leaves an opening unanswered is ${speaks ? "kept, as it says something" : "ended with it, saying nothing at all"}`, async () => {
  const r = rig({ quiet: ["thread/start", "thread/loaded/list"], from: 2 });
  const beside = await r.begun("chat:a");
  const opening = watch(r.open("chat:b"));
  await r.asked("thread/start", 2);
  await r.pass(130 * SECOND, () => opening.how !== "pending");
  assert.equal(opening.error?.openTimeout, true);
  await r.asked("thread/loaded/list");
  await r.pass(60 * SECOND);
  assert.equal(r.outcome(), undefined, "it has 120 s to say something");
  if (speaks) await r.says(beside, { say: [item("commandExecution", "it")] });
  const third = watch(r.open("chat:c"));
  await r.asked("thread/start", 3);
  if (speaks) await r.pass(70 * SECOND);
  else {
    await r.pass(110 * SECOND, () => r.outcome() !== undefined);
    await r.gone();
    await r.ended();
  }
  assert.equal(third.how, speaks ? "pending" : "failed");
  if (!speaks) assert.equal(third.error?.openTimeout, true, "tried again by itself");
  const outcome = r.outcome();
  assert.equal(outcome?.kind === "failed" ? outcome.reason : undefined, speaks ? undefined : "exited");
  if (!speaks) await r.open("chat:b");
  assert.equal(r.starts(), speaks ? 1 : 2);
});

test("silent: a turn nothing is heard of ends after 15 minutes, interrupted first", async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  await r.pass(14 * MINUTE);
  assert.equal(r.interrupted(), false);
  await r.pass(2 * MINUTE);
  await r.asked("turn/interrupt");
  await r.ended();
  const outcome = r.outcome();
  assert.ok(outcome?.kind === "failed" && outcome.silent && outcome.reason === "network", JSON.stringify(outcome));
});

for (const type of ["commandExecution", "reasoning", "contextCompaction", "collabAgentToolCall", "notKnownHere"]) test(`silent: not while a ${type} is under way, counted anew once it is over`, async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  await r.says(session, { say: [item(type, "it")] });
  await r.pass(60 * MINUTE);
  assert.equal(r.interrupted(), false);
  await r.says(session, { say: [item(type, "it", true)] });
  const shown = r.events.some((e) => e.type === "live" && e.event.kind === "start");
  assert.deepEqual([shown, r.events.some((e) => (e.type as string) === "item")], [["commandExecution", "reasoning"].includes(type), false], "no new step for people to see");
  await r.pass(14 * MINUTE);
  assert.equal(r.interrupted(), false);
  await r.pass(2 * MINUTE);
  await r.asked("turn/interrupt");
});

const streamed = ["reasoning", "webSearch", "imageGeneration", "plan"];
for (const type of [...streamed, "commandExecution", "mcpToolCall", "collabAgentToolCall", "notKnownHere"]) test(`silent: a ${type} under way as its model's stream was lost`, async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  await r.says(session, { say: [item(type, "it"), retrying("other")] });
  await r.pass(16 * MINUTE);
  if (!streamed.includes(type)) return assert.equal(r.interrupted(), false, "Codex runs it itself: its end comes");
  await r.asked("turn/interrupt");
});

test("silent: reasoning cut short by a person's words is over as they begin", async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  await r.says(session, { say: [item("reasoning", "it"), item("userMessage", "u")] });
  await r.pass(16 * MINUTE);
  await r.asked("turn/interrupt");
});

test("silent: a night asleep is no time out, and the wait goes on after it", async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  await r.pass(5 * MINUTE);
  r.sleeps(8 * 60 * MINUTE);
  await r.pass(9 * MINUTE);
  assert.equal(r.interrupted(), false);
  await r.pass(2 * MINUTE);
  await r.asked("turn/interrupt");
});

test("silent: with every look a minute late it still ends", async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  await r.pass(8 * MINUTE, undefined, MINUTE);
  await r.asked("turn/interrupt");
});

test("silent: a turn taken up from another station is asked for before it is ended", async () => {
  // (asked for its transcript as it is taken up, answered at once; how it stands, once the test says so)
  const r = rig({ quiet: "thread/read", from: 2 });
  const one = await r.begun("chat:a");
  const snapshot = JSON.parse(JSON.stringify(one.snapshot()));
  r.first.detach();
  await allLeft();
  writeFileSync(join(r.data, "active"), "");
  const heard: RuntimeEvent[] = [];
  const taken = await r.driver().adopt(r.options("chat:a", { resume: one.id() }), snapshot, r.hears(heard));
  await settle();
  const before = r.calls("thread/read").length;
  await r.pass(15.5 * MINUTE);
  await r.asked("thread/read", before + 1);
  // (its answer heard before time goes on: its silence is counted anew from there)
  await r.says(taken, { answer: true });
  assert.deepEqual([taken.busy(), r.interrupted()], [true, false], "its app-server says it runs");
  rmSync(join(r.data, "active"));
  await r.pass(15.5 * MINUTE);
  await r.asked("thread/read", before + 2);
  await r.says(taken, { answer: true });
  await r.asked("turn/interrupt");
  await r.ended(heard);
});

test("retrying: a spent account ends the turn at the first error, by its code alone", async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  // (a short limit is Codex's to wait out, whatever its words)
  for (let n = 0; n < 8; n++) await r.says(session, { say: [retrying("rateLimitExceeded", "429 Too Many Requests: rate limit reached")] });
  assert.equal(r.interrupted(), false);
  await r.says(session, { say: [retrying("usageLimitExceeded", "You've hit your usage limit.")] });
  await r.asked("turn/interrupt");
  await r.ended();
  assert.deepEqual(r.outcome(), { kind: "failed", reason: "rate_limit", message: "You've hit your usage limit." });
});

for (const beside of ["a turn beside it", "a chat being opened beside it", "alone there"]) test(`retrying: a spent account's turn that does not confirm its stop, ${beside}`, async () => {
  const r = rig({ quiet: ["turn/interrupt", "thread/resume"] });
  const heard: RuntimeEvent[] = [];
  if (beside === "a turn beside it") await (await r.open("chat:b", {}, heard)).prompt("hi");
  const session = await r.begun("chat:a");
  await r.says(session, { say: [item("commandExecution", "it"), retrying("usageLimitExceeded", "You've hit your usage limit.")] });
  await r.asked("turn/interrupt");
  await r.pass(110 * SECOND);
  assert.equal(r.outcome(), undefined, "it has 120 s to");
  const opening = beside === "a chat being opened beside it" ? watch(r.open("chat:b", { resume: "thr-b" }, heard)) : null;
  if (opening) await r.asked("thread/resume");
  await r.pass(20 * SECOND, () => r.outcome() !== undefined);
  assert.equal(opening?.how ?? "pending", "pending");
  // (kept for the one beside it, it may be at work still: nothing goes on by itself; else it ends with its app-server)
  const message = "You've hit your usage limit.";
  assert.deepEqual(r.outcome(), beside !== "alone there" ? { kind: "failed", reason: "other", message, unanswered: true } : { kind: "failed", reason: "rate_limit", message });
  assert.equal(r.outcome(heard), undefined);
  await r.open("chat:c");
  assert.equal(r.starts(), beside === "a turn beside it" ? 1 : 2);
});

test("retrying: a turn that does not confirm its stop, last on an app-server being replaced, ends with it at once", async () => {
  const r = rig({ quiet: ["turn/interrupt", "thread/unsubscribe"] });
  const session = await r.begun("chat:a");
  await r.first.loginChanged("cx");
  // (new turns go to a new one, its own ends there)
  await r.open("chat:b");
  assert.equal(r.starts(), 2);
  await r.says(session, { say: [item("commandExecution", "it"), retrying("usageLimitExceeded", "You've hit your usage limit.")] });
  await r.asked("turn/interrupt");
  await r.pass(120 * SECOND, () => r.outcome() !== undefined);
  assert.deepEqual(r.outcome(), { kind: "failed", reason: "rate_limit", message: "You've hit your usage limit." });
  // (no more time goes by: its unsubscribe is not waited for)
  await r.gone();
});

test("retrying: a lost connection by time alone, any output starting it anew", async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  const once = () => r.says(session, { say: [retrying(lost)] });
  for (let n = 0; n < 20; n++) await once();
  await r.pass(110 * SECOND);
  await once();
  assert.equal(r.interrupted(), false, "twenty in a row within the time");
  await r.says(session, { say: [item("reasoning", "rs")] });
  await once();
  await r.pass(110 * SECOND);
  await once();
  assert.equal(r.interrupted(), false, "it had come back between");
  await r.pass(20 * SECOND);
  await once();
  await r.asked("turn/interrupt");
  await r.ended();
  const outcome = r.outcome();
  assert.ok(outcome?.kind === "failed" && outcome.reason === "network", JSON.stringify(outcome));
});

const full: [string, unknown, string][] = [
  ["its code", "serverOverloaded", "Selected model is at capacity"],
  ["its status", { responseStreamDisconnected: { httpStatusCode: 503 } }, "stream disconnected"],
  ["its words", "other", "unexpected status 502 Bad Gateway"],
];
for (const [by, info, said] of full) test(`retrying: a provider with no room, known by ${by}, by count`, async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  const once = () => r.says(session, { say: [retrying(info, said)] });
  for (let n = 0; n < 4; n++) await once();
  await r.says(session, { say: [item("reasoning", "rs")] });
  for (let n = 0; n < 4; n++) await once();
  assert.equal(r.interrupted(), false, "it had room between");
  await once();
  await r.asked("turn/interrupt");
  await r.ended();
  assert.deepEqual(r.outcome(), { kind: "failed", reason: "overloaded", message: said });
});

test("retrying: a provider with no room by time, no further error heard", async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  const once = () => r.says(session, { say: [retrying("serverOverloaded", "at capacity")] });
  await once();
  await r.pass(110 * SECOND);
  await r.says(session, { say: [item("reasoning", "rs")] });
  await r.pass(5 * MINUTE);
  assert.equal(r.interrupted(), false, "it had room again");
  await once();
  await r.pass(110 * SECOND);
  assert.equal(r.interrupted(), false, "not before its 120 s");
  await r.pass(20 * SECOND);
  await r.asked("turn/interrupt");
  await r.ended();
  assert.deepEqual(r.outcome(), { kind: "failed", reason: "overloaded", message: "at capacity" });
});

for (const by of ["count", "time"]) test(`retrying: a refused login by ${by}`, async () => {
  const r = rig();
  const session = await r.begun("chat:a");
  const once = () => r.says(session, { say: [retrying({ responseStreamConnectionFailed: { httpStatusCode: 401 } }, "401 Unauthorized")] });
  if (by === "count") for (let n = 0; n < 4; n++) await once();
  else {
    await once();
    await r.pass(115 * SECOND);
    await once();
  }
  assert.equal(r.interrupted(), false);
  await r.pass(10 * SECOND);
  await once();
  await r.asked("turn/interrupt");
  await r.ended();
  assert.deepEqual(r.outcome(), { kind: "failed", reason: "auth", message: "401 Unauthorized" });
});

test("never started: the chat is told to look first, and what it said is not given again, here or on another account", async () => {
  const r = new Rig();
  r.edit((raw) => raw.profiles.push({ id: "cx2", runtime: "codex", home: "homes/cx2" }));
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const prompts = () => r.codex.sessions.flatMap((s) => s.prompts);
    assert.equal(prompts().length, 1);
    r.codex.last().end({ kind: "failed", reason: "other", message: "You've hit your usage limit.", unanswered: true });
    await r.quiet();
    assert.equal(prompts().length, 1);
    const thread = r.thread(m.channel, m.threadTs).id;
    const told = JSON.stringify([r.said(thread), r.store.db.prepare("SELECT notice FROM entries WHERE notice IS NOT NULL").all()]);
    assert.ok(told.includes("station.notice.startUnanswered"), told);
    assert.ok(r.store.getSession(sessionKey("gpt", m.channel, m.threadTs)));
  } finally {
    await r.close();
  }
});

test("never started: a spent account's turn goes on, its message not given again", async () => {
  const r = new Rig();
  r.edit((raw) => raw.profiles.push({ id: "cx2", runtime: "codex", home: "homes/cx2" }));
  try {
    const m = message({ text: "the one task" });
    await r.accept(m, "gpt");
    await settle();
    const first = r.codex.last();
    first.says("halfway");
    first.end({ kind: "failed", reason: "rate_limit", message: "You've hit your usage limit." });
    await r.quiet();
    const prompts = r.codex.sessions.flatMap((s) => s.prompts);
    assert.equal(prompts.length, 2, "gone on on the other account");
    assert.deepEqual(prompts.map((p) => p.includes("the one task")), [true, false]);
  } finally {
    await r.close();
  }
});

for (const meanwhile of ["one more message", "two more messages", "a job's notice"]) for (const then of ["they say more", "they press 重试"]) test(`never started: ${meanwhile} said while it was waited on is held until ${then}`, async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    // (no turn id yet: it takes no steer)
    first.unsteerable = true;
    const waits = meanwhile === "one more message" ? ["still there?"] : meanwhile === "two more messages" ? ["still there?", "and do the tests too"] : ["the build job ended"];
    for (const text of waits) {
      if (meanwhile === "a job's notice") r.hub.notify(key, text);
      else await r.accept(message({ text, threadTs: m.threadTs }), "gpt");
      await settle();
    }
    // (true of that turn alone: a next one has its id as its prompt is answered)
    first.unsteerable = false;
    first.end({ kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true });
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    assert.equal(given().length, 1, "nothing starts by itself");
    const about = r.store.lastTurn(key)!.about!;
    const all = then === "they say more" ? [...waits, "go on then"] : waits;
    if (then === "they say more") await r.accept(message({ text: "go on then", threadTs: m.threadTs }), "gpt");
    else await r.hub.retryFailed(key, about.thread, about.seq);
    await r.quiet();
    // (a notice comes after what people said, as that turn ends)
    if (meanwhile === "a job's notice" && then === "they say more") {
      assert.ok(!given().join("\n").includes(waits[0]!));
      r.codex.last().complete();
      await r.quiet();
      all.reverse();
    }
    const after = given().slice(1).join("\n");
    assert.deepEqual(all.map((text) => after.split(text).length - 1), all.map(() => 1), after);
    assert.deepEqual(all.map((text) => after.indexOf(text)), all.map((text) => after.indexOf(text)).toSorted((a, b) => a - b), "in the order said");
    assert.equal(after.includes("start task"), false);
    if (then === "they press 重试") assert.ok(after.indexOf(GO_ON_AFTER_FAILED) >= 0 && after.indexOf(GO_ON_AFTER_FAILED) < after.indexOf(all[0]!), after);
    assert.equal(r.store.hasPending(key), false);
  } finally {
    await r.close();
  }
});

for (const what of ["a message", "a job's notice"]) for (const then of ["a compaction by hand", "a pause of the station's"]) test(`never started: ${what} held stays held through ${then}`, async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    first.unsteerable = true;
    if (what === "a message") await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    else r.hub.notify(key, "still there?");
    await settle();
    first.unsteerable = false;
    first.end({ kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true });
    await r.quiet();
    if (then === "a compaction by hand") {
      assert.equal(await r.hub.compact(key), null);
      await settle();
      r.codex.last().complete();
    } else {
      r.hub.hold("drain");
      await settle();
      r.hub.release("drain");
    }
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    assert.equal(given().length, 1, "nothing starts by itself");
    const about = r.store.lastTurn(key)!.about!;
    await r.hub.retryFailed(key, about.thread, about.seq);
    await r.quiet();
    assert.equal(given().slice(1).join("\n").split("still there?").length - 1, 1, "taken up again with it");
  } finally {
    await r.close();
  }
});

for (const change of ["effort", "conversation"]) test(`never started: a turn stopped for a new ${change} that is not heard to stop has nothing go on beside it`, async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    if (change === "effort") await configure(r.hub, key, { effort: "low" }, undefined, true);
    else assert.equal(await r.hub.clear(key, true), null);
    await settle();
    assert.equal(first.aborts, 1, "stopped at once");
    first.end({ kind: "aborted", unanswered: true });
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    assert.equal(given().length, 1, "nothing starts by itself");
    const told = JSON.stringify(r.store.db.prepare("SELECT notice FROM entries WHERE notice IS NOT NULL").all());
    assert.ok(told.includes("station.notice.startUnanswered"), told);
    await r.accept(message({ text: "go on then", threadTs: m.threadTs }), "gpt");
    await r.quiet();
    assert.equal(given().slice(1).join("\n").split("go on then").length - 1, 1);
    if (change === "effort") assert.equal(r.session(key).effort, "low");
    else assert.equal(r.codex.last().options.resume ?? null, null, "in a new conversation");
  } finally {
    await r.close();
  }
});

test("failed: what was said meanwhile goes on by itself where the turn is known to have ended", async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const first = r.codex.last();
    first.unsteerable = true;
    await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    await settle();
    first.end({ kind: "failed", reason: "other", message: "it broke" });
    await r.quiet();
    const prompts = r.codex.sessions.flatMap((s) => s.prompts);
    assert.deepEqual(prompts.map((p) => p.includes("still there?")), [false, true]);
  } finally {
    await r.close();
  }
});

for (const what of ["a message", "a job's notice"]) for (const then of ["a place comes free", "they press 重试 again", "one more message comes first"]) test(`never started: 重试 with ${what} held, its account full, goes on as ${then}`, async () => {
  const time = testClock();
  const r = new Rig({ maxNudges: 0, clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles[1].access = { kind: "subscription" };
      raw.profiles[1].maxConcurrentSessions = 1;
    });
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    first.unsteerable = true;
    if (what === "a message") await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    else r.hub.notify(key, "still there?");
    await settle();
    first.unsteerable = false;
    first.end({ kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true });
    await r.quiet();
    const beside = message({ text: "another task", ts: "7000.1", threadTs: "7000.1" });
    await r.accept(beside, "gpt");
    await r.quiet();
    const other = r.codex.last();
    assert.ok(other !== first && other.busyNow, "the one place is taken");
    const given = () => r.codex.sessions.filter((s) => s !== other).flatMap((s) => [...s.prompts, ...s.steers]);
    const press = async () => {
      const about = r.store.lastTurn(key)!.about!;
      await r.hub.retryFailed(key, about.thread, about.seq);
      await r.quiet();
    };
    await press();
    assert.equal(r.store.lastTurn(key)!.detail, "other: session_cap", "waits for a place");
    assert.equal(given().length, 1, "nothing goes past the queue");
    if (then === "a place comes free") {
      other.end({ kind: "failed", reason: "other", message: "it broke" });
      await r.quiet();
    } else if (then === "they press 重试 again") await press();
    else {
      await r.accept(message({ text: "go on then", threadTs: m.threadTs }), "gpt");
      await r.quiet();
    }
    const after = given().slice(1).join("\n");
    assert.ok(after.includes(GO_ON_AFTER_FAILED), `told to look first: ${after}`);
    assert.ok(after.indexOf(GO_ON_AFTER_FAILED) < after.indexOf("still there?"), after);
    assert.equal(after.split("still there?").length - 1, 1, after);
    if (then === "one more message comes first") assert.equal(after.split("go on then").length - 1, 1, after);
    assert.equal(after.includes("start task"), false, "never given again");
    assert.equal(r.store.hasPending(key), false);
  } finally {
    await r.close();
  }
});

for (const what of ["a message", "a job's notice"]) for (const fails of ["once", "every time"]) test(`never started: 重试 whose start times out ${fails} is made again with ${what} held`, async () => {
  const time = testClock();
  const r = new Rig({ maxNudges: 0, clock: time.clock });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    first.unsteerable = true;
    if (what === "a message") await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    else r.hub.notify(key, "still there?");
    await settle();
    first.end({ kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true });
    first.events({ type: "closed", why: "its app-server was replaced" });
    await r.quiet();
    let tries = 0;
    r.codex.openGate = async () => {
      tries++;
      if (tries === 1 || fails === "every time") throw new CodexUnanswered("thread/start");
    };
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    const press = async () => {
      const about = r.store.lastTurn(key)!.about!;
      await r.hub.retryFailed(key, about.thread, about.seq);
      await r.quiet();
    };
    await press();
    assert.equal(tries, 1);
    assert.equal(given().length, 1);
    for (const seconds of fails === "once" ? [30] : [30, 60, 120]) {
      await time.adjust(seconds * SECOND);
      await r.quiet();
    }
    if (fails === "every time") {
      assert.equal(tries, 4, "a few times");
      await time.adjust(20 * MINUTE);
      await r.quiet();
      assert.equal(tries, 4, "then left for a person");
      assert.equal(given().length, 1, "what waits is held still");
      r.hub.notify(key, "the late job ended");
      await r.quiet();
      assert.equal(tries, 4, "a job that ends starts nothing");
      r.codex.openGate = undefined;
      await press();
    } else assert.equal(tries, 2, "made again by itself");
    const after = given().slice(1).join("\n");
    assert.ok(after.includes(GO_ON_AFTER_FAILED) && after.indexOf(GO_ON_AFTER_FAILED) < after.indexOf("still there?"), after);
    assert.equal(after.split("still there?").length - 1, 1, after);
    assert.equal(after.includes("start task"), false);
    assert.equal(r.store.hasPending(key), false);
  } finally {
    await r.close();
  }
});

for (const what of ["a message", "a job's notice", "nothing yet"]) test(`never started: ${what} held is let go of by a person alone while its turn may be at work, not by a job that ends or Codex installed`, async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    first.unsteerable = true;
    if (what === "a message") await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    else if (what === "a job's notice") r.hub.notify(key, "still there?");
    await settle();
    first.unsteerable = false;
    first.end({ kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true });
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    r.hub.installed("codex");
    await r.quiet();
    assert.equal(given().length, 1, "Codex installed starts nothing");
    for (const text of ["the late job ended", "another job ended"]) {
      r.hub.notify(key, text);
      await r.quiet();
      assert.equal(given().length, 1, `${text}: starts nothing`);
    }
    const about = r.store.lastTurn(key)!.about!;
    await r.hub.retryFailed(key, about.thread, about.seq);
    await r.quiet();
    const after = given().slice(1).join("\n");
    for (const text of [...(what === "nothing yet" ? [] : ["still there?"]), "the late job ended", "another job ended"]) assert.equal(after.split(text).length - 1, 1, `${text}: ${after}`);
  } finally {
    await r.close();
  }
});

for (const what of ["a message", "a job's notice", "nothing yet"]) for (const when of ["before", "after"]) test(`never started: ${what} held, a job that ends ${when} the turn given up on is over starts a turn once it is`, async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    first.unsteerable = true;
    if (what === "a message") await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    else if (what === "a job's notice") r.hub.notify(key, "still there?");
    await settle();
    first.unsteerable = false;
    first.end({ kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true });
    first.events({ type: "closed", why: "codex did not confirm that its turn stopped" });
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    const steps = [() => r.hub.notify(key, "the late job ended"), () => first.events({ type: "turnGone" })];
    if (when === "after") steps.reverse();
    steps[0]!();
    await r.quiet();
    assert.equal(given().length, 1, when === "before" ? "it may be at work: held" : "its end alone starts nothing");
    steps[1]!();
    await r.quiet();
    r.codex.last().complete();
    await r.quiet();
    const after = given().slice(1).join("\n");
    for (const text of ["the late job ended", ...(what === "nothing yet" ? [] : ["still there?"])]) assert.equal(after.split(text).length - 1, 1, `${text}: ${after}`);
    assert.equal(r.store.hasPending(key), false);
  } finally {
    await r.close();
  }
});

// Given into the turn, which did not say whether it read it: given again by itself it might be done twice.
for (const when of ["before", "after"]) for (const then of ["they say more", "the turn it started fails and they press 重试"]) test(`never started: what the turn given up on may have read waits until ${then}, a job that ends ${when} it is over starting a turn alone`, async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    await r.accept(message({ text: "add this too", threadTs: m.threadTs }), "gpt");
    await settle();
    assert.equal(first.steers.length, 1, "given into the turn");
    first.end({ kind: "failed", reason: "other", message: "codex did not confirm that its turn stopped", unanswered: true });
    first.events({ type: "closed", why: "codex did not confirm that its turn stopped" });
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    const times = (text: string) => given().slice(2).join("\n").split(text).length - 1;
    const steps = [() => r.hub.notify(key, "the late job ended"), () => first.events({ type: "turnGone" })];
    if (when === "after") steps.reverse();
    steps[0]!();
    await r.quiet();
    assert.equal(given().length, 2, "nothing starts yet");
    steps[1]!();
    await r.quiet();
    assert.deepEqual([times("the late job ended"), times("add this too")], [1, 0], given().join("\n"));
    r.hub.notify(key, "another job ended");
    await r.quiet();
    assert.deepEqual([times("another job ended"), times("add this too")], [1, 0], given().join("\n"));
    r.codex.last().reads();
    if (then === "they say more") {
      r.codex.last().complete();
      await r.quiet();
      assert.equal(times("add this too"), 0, "nor as that turn ends");
      assert.equal(r.store.hasPending(key), true);
      await r.accept(message({ text: "go on then", threadTs: m.threadTs }), "gpt");
    } else {
      r.codex.last().end({ kind: "failed", reason: "other", message: "it broke" });
      await r.quiet();
      assert.equal(times("add this too"), 0, "nor as that turn fails");
      const about = r.store.lastTurn(key)!.about!;
      await r.hub.retryFailed(key, about.thread, about.seq);
    }
    await r.quiet();
    r.codex.last().complete();
    await r.quiet();
    assert.equal(times("add this too"), 1, given().join("\n"));
    assert.equal(r.store.hasPending(key), false);
  } finally {
    await r.close();
  }
});

// What is held starts nothing, so it takes the place of nothing either: the notice's own turn goes on as any other does.
for (const how of ["waits", "does not reach its model", "ends without a state"]) test(`never started: a job's turn that ${how} goes on by itself, what was said still held`, async () => {
  const time = testClock();
  const r = new Rig({ maxNudges: how === "ends without a state" ? 1 : 0, clock: time.clock });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    await r.accept(message({ text: "add this too", threadTs: m.threadTs }), "gpt");
    await settle();
    assert.equal(first.steers.length, 1, "given into the turn");
    first.end({ kind: "failed", reason: "other", message: "codex did not confirm that its turn stopped", unanswered: true });
    first.events({ type: "closed", why: "codex did not confirm that its turn stopped" });
    first.events({ type: "turnGone" });
    await r.quiet();
    r.hub.notify(key, "the late job ended");
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    const times = (text: string) => given().slice(2).join("\n").split(text).length - 1;
    assert.deepEqual([given().length, times("the late job ended"), times("add this too")], [3, 1, 0], given().join("\n"));
    if (how === "waits") {
      await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "the build" });
      r.codex.last().complete();
    } else if (how === "ends without a state") r.codex.last().complete();
    else r.codex.last().end({ kind: "failed", reason: "network", message: "Can't reach the API server" });
    await r.quiet();
    if (how !== "ends without a state") {
      assert.equal(given().length, 3, "not yet");
      await time.adjust(61 * SECOND);
      await r.quiet();
    }
    const next = { waits: "waiting on work you started", "does not reach its model": GO_ON_AFTER_NETWORK, "ends without a state": "ended without a state" }[how]!;
    assert.deepEqual([given().length, times(next), times("add this too")], [4, 1, 0], given().join("\n"));
    await r.call(key, "chat_state", { kind: "all_done", done: "the build passed" });
    r.codex.last().complete();
    await r.quiet();
    assert.deepEqual([given().length, r.store.hasPending(key)], [4, true], "held still");
    await r.accept(message({ text: "go on then", threadTs: m.threadTs }), "gpt");
    await r.quiet();
    assert.deepEqual([times("add this too"), times("go on then"), r.store.hasPending(key)], [1, 1, false], given().join("\n"));
  } finally {
    await r.close();
  }
});

/// A chat whose turn, given a message, was given up on and is over: that message held, and what it was given since.
async function heldRead(r: Rig) {
  const m = message({ text: "start task" });
  await r.accept(m, "gpt");
  await settle();
  const key = sessionKey("gpt", m.channel, m.threadTs);
  const first = r.codex.last();
  await r.accept(message({ text: "add this too", threadTs: m.threadTs }), "gpt");
  await settle();
  assert.equal(first.steers.length, 1, "given into the turn");
  first.end({ kind: "failed", reason: "other", message: "codex did not confirm that its turn stopped", unanswered: true });
  first.events({ type: "closed", why: "codex did not confirm that its turn stopped" });
  first.events({ type: "turnGone" });
  await r.quiet();
  const given = () => r.codex.sessions.filter((s) => s.options.route === first.options.route).flatMap((s) => [...s.prompts, ...s.steers]).slice(2);
  return { key, given, times: (text: string) => given().join("\n").split(text).length - 1 };
}

test("never started: a job's turn queued for its account's place starts as a person presses 立即开始, what was said given too", async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    r.edit((raw) => {
      raw.profiles[1].access = { kind: "subscription" };
      raw.profiles[1].maxConcurrentSessions = 1;
    });
    const { key, given, times } = await heldRead(r);
    await r.accept(message({ text: "another task", ts: "7000.1", threadTs: "7000.1" }), "gpt");
    await r.quiet();
    const other = r.codex.last();
    assert.ok(other.busyNow, "the one place is taken");
    r.hub.notify(key, "the late job ended");
    await r.quiet();
    assert.deepEqual([r.store.lastTurn(key)!.detail, given().length], ["other: session_cap", 0], "waits for a place");
    const about = r.store.lastTurn(key)!.about!;
    await r.hub.retryFailed(key, about.thread, about.seq);
    await r.quiet();
    assert.ok(other.busyNow && given().length > 0, "started past the queue");
    r.codex.last().complete();
    await r.quiet();
    assert.deepEqual([times("the late job ended"), times("add this too"), r.store.hasPending(key)], [1, 1, false], given().join("\n"));
  } finally {
    await r.close();
  }
});

for (const how of ["waits", "is out of allowance"]) for (const over of ["while the chat is held", "after it is let go"]) test(`never started: a job's turn that ${how} goes on as that is over ${over}, what was said still held`, async () => {
  const time = testClock();
  const r = new Rig({ maxNudges: 0, clock: time.clock });
  try {
    const { key, given, times } = await heldRead(r);
    r.hub.notify(key, "the late job ended");
    await r.quiet();
    assert.deepEqual([given().length, times("the late job ended")], [1, 1], given().join("\n"));
    if (how === "waits") {
      await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "the build" });
      r.codex.last().complete();
    } else {
      const spent = { quota: { state: "ok", checkedAt: time.clock.currentTimeMillisUnsafe(), windows: [{ label: "5 小时", minutes: 300, usedPercent: 100, resetsAt: time.clock.currentTimeMillisUnsafe() + 10 * MINUTE }] } };
      r.hub.accounts.setHealth(() => spent as Json);
      r.codex.last().end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
    }
    await r.quiet();
    await r.hub.holdChat(key, "it moves");
    await time.adjust(over === "while the chat is held" ? 20 * MINUTE : MINUTE);
    await r.quiet();
    assert.equal(given().length, 1, "nothing starts in a chat that is held");
    r.hub.releaseChat(key);
    await r.quiet();
    if (over === "after it is let go") {
      assert.equal(given().length, 1, "not yet");
      await time.adjust(19 * MINUTE);
      await r.quiet();
    }
    assert.deepEqual([given().length, times("add this too"), r.store.hasPending(key)], [2, 0, true], given().join("\n"));
  } finally {
    await r.close();
  }
});

// The hold is this process's alone: after a restart nothing says any more whether that turn is at work, so what was held
// is handed as anything that waits is, once.
test("never started: what is held is handed once by the next station after a restart", async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    first.unsteerable = true;
    await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    await settle();
    first.unsteerable = false;
    first.end({ kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true });
    first.events({ type: "closed", why: "codex did not confirm that its turn stopped" });
    await r.quiet();
    r.hub.notify(key, "the late job ended");
    await r.quiet();
    assert.equal(first.prompts.length + first.steers.length, 1, "held");
    await r.hub.handOver();
    const codex = new FakeDriver("codex");
    const hub = r.newHub({ chats: (id) => (id === "gpt" ? r.gptChat : undefined), drivers: [new FakeDriver("claude"), codex], internal: false });
    await hub.takeUp();
    hub.recover();
    await settle();
    codex.last().complete();
    await settle();
    const after = codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]).join("\n");
    for (const text of ["still there?", "the late job ended"]) assert.equal(after.split(text).length - 1, 1, `${text}: ${after}`);
    assert.equal(r.store.hasPending(key), false);
  } finally {
    await r.close();
  }
});

for (const what of ["a message", "a job's notice"]) for (const then of ["they press 重试 again", "they say more"]) test(`never started: 重试 with ${what} held whose new conversation could not be begun is kept until ${then}`, async () => {
  const r = new Rig({ maxNudges: 0 });
  try {
    const m = message({ text: "start task" });
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    const first = r.codex.last();
    first.unsteerable = true;
    if (what === "a message") await r.accept(message({ text: "still there?", threadTs: m.threadTs }), "gpt");
    else r.hub.notify(key, "still there?");
    await settle();
    assert.equal(await r.hub.clear(key, true), null);
    await settle();
    first.unsteerable = false;
    first.dispose = async () => {
      throw new Error("its process did not go");
    };
    first.end({ kind: "aborted", unanswered: true });
    await r.quiet();
    const given = () => r.codex.sessions.flatMap((s) => [...s.prompts, ...s.steers]);
    const press = async () => {
      const about = r.store.lastTurn(key)!.about!;
      await r.hub.retryFailed(key, about.thread, about.seq);
      await r.quiet();
    };
    await press();
    assert.equal(given().length, 1, "nothing starts in the old conversation");
    if (then === "they press 重试 again") await press();
    else {
      await r.accept(message({ text: "go on then", threadTs: m.threadTs }), "gpt");
      await r.quiet();
    }
    const after = given().slice(1).join("\n");
    assert.equal(after.split(GO_ON_AFTER_FAILED).length - 1, 1, `taken up again once: ${after}`);
    assert.equal(after.split("still there?").length - 1, 1, after);
    if (then === "they say more") assert.equal(after.split("go on then").length - 1, 1, after);
    assert.equal(r.codex.last().options.resume ?? null, null, "in a new conversation");
    assert.equal(r.store.hasPending(key), false);
  } finally {
    await r.close();
  }
});

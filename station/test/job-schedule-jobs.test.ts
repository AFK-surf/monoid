// A job on its own schedule as the Node station runs it (jobs/jobs.ts `startSchedule`, `rearmSchedules`,
// store/job-runs.ts): no process between runs, one wait for the next due; a wake opens a run its notice carries, a
// command runs once and says ok or failed; paused, resumed, run by hand, stopped; a station asleep through many runs
// fires once.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Jobs } from "../src/jobs/jobs.ts";
import { jobTools } from "../src/tools/jobs.ts";
import { Store } from "../src/store/store.ts";
import { WINDOWS } from "../src/platform/index.ts";

const HOUR = 3_600_000;
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "sf-schedule-"));
  const scope = Effect.runSync(Scope.make());
  const testClock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const clock: Clock.Clock = testClock;
  const store = Store.open(":memory:", null, clock);
  store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES('s1','ember','s1','claude','local',?,'t1',0,0,0)").run(dir);
  let offset = 0;
  store.now = () => clock.currentTimeMillisUnsafe() + offset;
  const jump = (ms: number) => { offset += ms; };
  const told: { session: string; text: string; run?: string }[] = [];
  const jobs = new Jobs({ store, monoNow: () => clock.currentTimeMillisUnsafe(), data: dir, notify: (session, text, run) => void told.push({ session, text, run }), link: () => null, clock });
  cleanups.push(async () => {
    await jobs.shutdown().catch(() => undefined);
    store.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });
  const adjust = async (ms: number) => {
    // (the wait for the next due armed on its fiber first, and what it fired run after)
    await Effect.runPromise(Effect.yieldNow);
    await Effect.runPromise(testClock.adjust(ms));
    await Effect.runPromise(Effect.yieldNow);
  };
  const runs = (job: string) => store.db.prepare("SELECT id, trigger_kind, outcome, summary, exit_code FROM job_runs WHERE job_id = ? ORDER BY started_at, rowid").all(job) as { id: string; trigger_kind: string; outcome: string; summary: string; exit_code: number | null }[];
  const row = (job: string) => store.db.prepare("SELECT state, watch, paused, next_run_at, last_slot, kind FROM jobs WHERE id = ?").get(job) as { state: string; watch: number; paused: number; next_run_at: number | null; last_slot: string | null; kind: string };
  return { dir, store, jobs, told, adjust, jump, runs, row, clock };
}

/// What `check` says once it holds: looked at as the store says a job changed (a real command's end) and as its agent is
/// told something, never on the wall's clock.
function heard(r: { store: Store; told: unknown[] }, check: () => boolean): Promise<void> {
  if (check()) return Promise.resolve();
  return new Promise((resolve) => {
    const told = r.told as { push: (...x: unknown[]) => number };
    const push = told.push.bind(told);
    let stop = () => {};
    const look = () => {
      if (!check()) return;
      stop();
      told.push = push;
      resolve();
    };
    stop = r.store.subscribe(() => queueMicrotask(look));
    told.push = (...x: unknown[]) => {
      const n = push(...x);
      queueMicrotask(look);
      return n;
    };
  });
}

test("a wake schedule wakes its agent at each time with its prompt, its run carried by the notice; once a sleep through many", async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "reflect", "", r.dir, "every 1h", "UTC", "Run the 12h review");
  assert.equal(job.state, "running");
  assert.deepEqual({ ...r.row(job.id), last_slot: null }, { state: "running", watch: 1, paused: 0, next_run_at: HOUR, last_slot: null, kind: "schedule" });
  assert.equal(r.told.length, 0, "never at once");
  await r.adjust(HOUR);
  assert.equal(r.told.length, 1, "woken at its time");
  const runs = r.runs(job.id);
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].trigger_kind, runs[0].outcome], ["schedule", "running"]);
  assert.equal(r.told[0].run, runs[0].id);
  assert.equal(r.told[0].text, `Job "reflect" (${job.id}) is due: Run the 12h review`);
  assert.equal(r.row(job.id).next_run_at, 2 * HOUR);
  // The station off through ten: the next one takes up the newest once, then the one to come.
  await r.jobs.shutdown();
  await r.adjust(10 * HOUR + 60_000);
  const told: string[] = [];
  const next = new Jobs({ store: r.store, data: r.dir, notify: (_s, text) => void told.push(text), link: () => null, clock: r.clock });
  cleanups.push(() => next.shutdown().catch(() => undefined));
  await next.relaunch();
  await r.adjust(0);
  // (the wake the process before opened and never handed to a turn told again, by its run; then the newest missed, once)
  assert.equal(told.length, 2, told.join(" | "));
  assert.ok(told[0].includes("Run the 12h review"));
  assert.equal(r.row(job.id).last_slot, String(11 * HOUR));
  assert.equal(r.row(job.id).next_run_at, 12 * HOUR);
  assert.equal(r.runs(job.id).length, 2);
  assert.ok(!JSON.stringify(r.jobs.view(r.store.getJob(job.id)!)).includes("Run the 12h review"), "no prompt in what lists it");
});

test("pause takes a schedule out of watching with no next run; resume puts it back; trigger runs it by hand, slot unchanged", async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "", "", r.dir, "0 9 * * *", "Asia/Shanghai", "Daily standup notes");
  assert.equal(job.name, "0 9 * * *", "named by its schedule, never its prompt");
  assert.throws(() => r.jobs.manageSchedule(job.id, "update", { prompt: "" }), /requires a prompt/);
  r.jobs.manageSchedule(job.id, "pause");
  assert.deepEqual([r.row(job.id).state, r.row(job.id).watch, r.row(job.id).paused, r.row(job.id).next_run_at], ["paused", 0, 1, null]);
  await r.adjust(48 * HOUR);
  assert.equal(r.told.length, 0, "paused: none");
  r.jobs.manageSchedule(job.id, "trigger");
  assert.equal(r.told.length, 1);
  assert.ok(r.told[0].text.includes("was run by hand"));
  assert.equal(r.runs(job.id)[0].trigger_kind, "manual");
  assert.equal(r.row(job.id).last_slot, null, "a run by hand takes no slot");
  r.jobs.manageSchedule(job.id, "resume");
  assert.deepEqual([r.row(job.id).state, r.row(job.id).watch], ["running", 1]);
  // 48h after the epoch is 08:00 in Shanghai on 1970-01-03: next 09:00 there, 01:00 UTC.
  assert.equal(r.row(job.id).next_run_at, 49 * HOUR);
  const stopped = await r.jobs.stop(job.id);
  assert.equal(stopped.state, "stopped");
  assert.equal(r.row(job.id).next_run_at, null);
  await r.adjust(24 * HOUR);
  assert.equal(r.told.length, 1, "stopped: none");
  assert.throws(() => r.jobs.manageSchedule(job.id, "resume"), /stopped/);
  assert.equal(r.jobs.startSchedule("s1", "", "", r.dir, "every 1h", "UTC", "secret words", "Standup notes").name, "Standup notes");
});

test("a command schedule runs its command once each time: ok said quietly, a failure told with its output's end", { skip: WINDOWS && "sh" }, async () => {
  const r = rig();
  const good = r.jobs.startSchedule("s1", "ping", "echo fine", r.dir, "every 1m", "UTC", "");
  const bad = r.jobs.startSchedule("s1", "check", "echo broken; exit 3", r.dir, "every 2m", "UTC", "");
  await r.adjust(60_000);
  await heard(r, () => r.runs(good.id).some((x) => x.outcome === "ok"));
  assert.deepEqual(r.runs(good.id).map((x) => [x.outcome, x.exit_code]), [["ok", 0]]);
  assert.equal(r.told.length, 0, "ok: quiet");
  await r.adjust(60_000);
  await heard(r, () => r.runs(bad.id).some((x) => x.outcome === "failed") && r.told.length === 1);
  const failed = r.runs(bad.id)[0];
  assert.equal(failed.exit_code, 3);
  assert.ok(failed.summary.includes("broken"), failed.summary);
  assert.ok(r.told[0].text.startsWith(`Job "check" (${bad.id}) failed (exit 3)`), r.told[0].text);
});

test("job_start takes a schedule with a prompt and no command, and refuses one it cannot read", async () => {
  const r = rig();
  const tools = jobTools(r.jobs, () => r.dir);
  const start = tools.find((t) => t.name === "job_start")!;
  const manage = tools.find((t) => t.name === "job_manage")!;
  const made = JSON.parse(await start.run("s1", { schedule: "every 30m", prompt: "Look at CI", summary: "watch CI" }) as string);
  assert.equal(made.kind, "schedule");
  assert.equal(r.store.getJob(made.id)!.kind, "schedule");
  await assert.rejects(start.run("s1", { schedule: "every 10s", prompt: "x" }), /at most every 60s/);
  await assert.rejects(start.run("s1", { schedule: "every 1h" }), /command or wakes you with a prompt/);
  await assert.rejects(start.run("s1", { name: "x" }), /command is required/);
  const paused = JSON.parse(await manage.run("s1", { id: made.id, action: "pause" }) as string);
  assert.equal(paused.state, "paused");
  assert.equal(await manage.run("s1", { id: made.id, action: "update", schedule: "0 8 * * *", tz: "Asia/Tokyo" }), "Updated.");
  assert.equal(JSON.parse(r.store.scheduleOf(made.id)!.scheduleJson).expr, "0 8 * * *");
});

test("a slot taken already moves its next on, never due at once; a once past on a move's way is over; 20 jobs a chat", async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "a", "", r.dir, "every 1h", "UTC", "p");
  r.store.db.prepare("UPDATE jobs SET last_slot = ? WHERE id = ?").run(String(HOUR), job.id);
  await r.adjust(HOUR);
  assert.equal(r.told.length, 0, "nobody woken twice for a slot");
  assert.equal(r.row(job.id).next_run_at, 2 * HOUR, "on to the next");
  const once = r.jobs.adoptSchedule("s1", "once", "", r.dir, { json: '{"type":"once","atMs":1000,"tz":"UTC","mode":"wake"}', prompt: "p", paused: false, lastSlot: null, summary: "" });
  assert.deepEqual([r.row(once.id).state, r.row(once.id).next_run_at], ["exited", null]);
  const paused = r.jobs.adoptSchedule("s1", "once", "", r.dir, { json: '{"type":"once","atMs":1000,"tz":"UTC","mode":"wake"}', prompt: "p", paused: true, lastSlot: null, summary: "" });
  assert.deepEqual([r.row(paused.id).state, r.row(paused.id).next_run_at], ["paused", null]);
  for (let i = 0; i < 18; i++) r.jobs.startSchedule("s1", `n${i}`, "", r.dir, "every 1h", "UTC", "p");
  assert.throws(() => r.jobs.startSchedule("s1", "one more", "", r.dir, "every 1h", "UTC", "p"), /20 jobs already/);
});

test("a once's command keeps its job running till it ends, paused meanwhile or not, then the job is over with its code", { skip: WINDOWS && "sh" }, async () => {
  const r = rig();
  const gate = join(r.dir, "gate");
  execFileSync("mkfifo", [gate]);
  const job = r.jobs.startSchedule("s1", "once", "  read x < gate; exit 4  ", r.dir, "1970-01-01T01:00Z", "UTC", "");
  assert.equal(r.store.getJob(job.id)!.command, "read x < gate; exit 4", "its command trimmed");
  await r.adjust(HOUR);
  assert.equal(r.row(job.id).state, "running", "running while its command runs");
  assert.equal(r.row(job.id).next_run_at, null);
  r.jobs.manageSchedule(job.id, "pause");
  r.jobs.manageSchedule(job.id, "resume");
  assert.equal(r.row(job.id).state, "running", "a once fired and resumed runs on till its command ends");
  r.jobs.manageSchedule(job.id, "pause");
  await writeFile(gate, "go\n");
  await heard(r, () => r.row(job.id).state === "exited");
  const ended = r.store.db.prepare("SELECT exit_code, paused FROM jobs WHERE id = ?").get(job.id) as { exit_code: number; paused: number };
  assert.deepEqual([ended.exit_code, ended.paused], [4, 0], "its own code, paused or not");
  assert.deepEqual(r.runs(job.id).map((x) => [x.outcome, x.exit_code]), [["failed", 4]]);
});

test("a command with a prompt that ended 0 wakes its agent with the words it fired with, again after a restart before that", { skip: WINDOWS && "sh" }, async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "checked", "true", r.dir, "every 1h", "UTC", "Look at what it found");
  await r.adjust(HOUR);
  await heard(r, () => r.told.length === 1);
  assert.equal(r.told[0].text, `Job "checked" (${job.id}) is due: Look at what it found`);
  const run = r.runs(job.id)[0];
  assert.deepEqual([run.outcome, run.exit_code, r.told[0].run], ["running", 0, run.id], "left for the turn it wakes");
  // The station restarts before a turn took it, its prompt changed meanwhile: the cut-off leaves it, told as it fired.
  r.jobs.manageSchedule(job.id, "update", { prompt: "Other words" });
  await r.jobs.shutdown();
  const told: string[] = [];
  const next = new Jobs({ store: r.store, data: r.dir, notify: (_s, text) => void told.push(text), link: () => null, clock: r.clock });
  cleanups.push(() => next.shutdown().catch(() => undefined));
  await next.relaunch();
  assert.deepEqual(told, [`Job "checked" (${job.id}) is due: Look at what it found`]);
  assert.equal(r.runs(job.id)[0].outcome, "running");
});

test("every wake opened and never told is told again after a restart, past one page of them", async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "many", "", r.dir, "every 1h", "UTC", "p");
  await r.jobs.shutdown();
  const put = r.store.db.prepare("INSERT INTO job_runs (id, job_id, trigger_kind, started_at, outcome, trigger_text) VALUES (?, ?, 'schedule', ?, 'running', ?)");
  for (let i = 0; i < 450; i++) put.run(`run${String(i).padStart(4, "0")}`, job.id, i, `words ${i}`);
  const told: { text: string; run?: string }[] = [];
  const next = new Jobs({ store: r.store, data: r.dir, notify: (_s, text, run) => void told.push({ text, run }), link: () => null, clock: r.clock });
  cleanups.push(() => next.shutdown().catch(() => undefined));
  await next.relaunch();
  assert.equal(told.length, 450);
  assert.equal(new Set(told.map((t) => t.run)).size, 450, "each once");
  assert.ok(told[449].text.endsWith("words 449"));
});

test("a command's run is never started while the group of the one before is still made to end", async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "single", "true", r.dir, "every 1h", "UTC", "");
  let end = () => {};
  (r.jobs as unknown as { endingGroups: Map<string, Promise<void>> }).endingGroups.set(job.id, new Promise<void>((res) => (end = res)));
  r.jobs.manageSchedule(job.id, "trigger");
  assert.deepEqual(r.runs(job.id).map((x) => [x.outcome, x.summary]), [["noop", "its run before is still under way"]]);
  end();
});

test("a chat's 20 paused schedules leave no room for a plain job either", async () => {
  const r = rig();
  for (let i = 0; i < 20; i++) r.jobs.manageSchedule(r.jobs.startSchedule("s1", `p${i}`, "", r.dir, "every 1h", "UTC", "p").id, "pause");
  const start = jobTools(r.jobs, () => r.dir).find((t) => t.name === "job_start")!;
  await assert.rejects(start.run("s1", { command: "true" }), /20 jobs already/);
});

test("an interval that ran made a once, paused past its time: resumed it is over, exited 0, the slot before never its", async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "turned", "", r.dir, "every 1h", "UTC", "p");
  await r.adjust(HOUR);
  assert.equal(r.row(job.id).last_slot, String(HOUR));
  r.jobs.manageSchedule(job.id, "update", { schedule: "1970-01-01T03:00Z", tz: "UTC" });
  assert.equal(r.row(job.id).last_slot, null, "a new schedule's slots its own");
  r.jobs.manageSchedule(job.id, "pause");
  await r.adjust(3 * HOUR);
  r.jobs.manageSchedule(job.id, "resume");
  const ended = r.store.db.prepare("SELECT state, exit_code FROM jobs WHERE id = ?").get(job.id) as { state: string; exit_code: number };
  assert.deepEqual({ ...ended }, { state: "exited", exit_code: 0 });
});

test("a command stopped while its run is made ready (its fence asked) never starts", { skip: WINDOWS && "sh" }, async () => {
  const r = rig();
  let release: (v: null) => void = () => {};
  let asked = () => {};
  const askedFence = new Promise<void>((res) => (asked = res));
  const jobs = new Jobs({ store: r.store, data: r.dir, notify: () => {}, link: () => null, clock: r.clock, fence: () => { asked(); return new Promise((res) => (release = res)); } });
  cleanups.push(() => jobs.shutdown().catch(() => undefined));
  const job = jobs.startSchedule("s1", "held", "echo ran > ran.txt", r.dir, "every 1h", "UTC", "");
  jobs.manageSchedule(job.id, "trigger");
  await askedFence;
  await jobs.stop(job.id);
  release(null);
  await heard(r, () => r.runs(job.id).some((x) => x.outcome === "failed"));
  assert.deepEqual(r.runs(job.id).map((x) => [x.outcome, x.summary]), [["failed", "stopped before it started"]]);
  assert.equal(r.store.listProcesses().length, 0, "no group of it kept: never started");
});

test("a once due while its schedule's last group is still made to end is held, then taken as it ends: its one run never lost", async () => {
  const r = rig();
  const job = r.jobs.startSchedule("s1", "once", "", r.dir, "1970-01-01T01:00Z", "UTC", "the one time");
  const ending = (r.jobs as unknown as { endingGroups: Map<string, Promise<void>> }).endingGroups;
  ending.set(job.id, new Promise<void>(() => {}));
  await r.adjust(HOUR);
  assert.equal(r.runs(job.id).length, 0, "held: its slot not taken");
  assert.equal(r.row(job.id).next_run_at, HOUR, "still due");
  ending.delete(job.id);
  r.jobs.rearmSchedules();
  await r.adjust(0);
  assert.equal(r.told.length, 1, "taken as the group ended");
  assert.equal(r.row(job.id).state, "exited");
});

test("a fired once's zone changed while its command runs keeps its slot: its end settles it with its code", { skip: WINDOWS && "sh" }, async () => {
  const r = rig();
  const gate = join(r.dir, "gate3");
  execFileSync("mkfifo", [gate]);
  const job = r.jobs.startSchedule("s1", "once3", "read x < gate3; exit 3", r.dir, "1970-01-01T00:03Z", "UTC", "");
  await r.adjust(180_000);
  assert.equal(r.row(job.id).last_slot, "180000");
  await r.adjust(1_000);
  r.jobs.manageSchedule(job.id, "update", { tz: "Asia/Shanghai" });
  assert.equal(r.row(job.id).last_slot, "180000", "the same time in another zone: its slot kept");
  await writeFile(gate, "go\n");
  await heard(r, () => r.row(job.id).state === "exited");
  assert.equal((r.store.db.prepare("SELECT exit_code FROM jobs WHERE id = ?").get(job.id) as { exit_code: number }).exit_code, 3);
});

test("32 due whose fire cannot be written before a healthy one: the next look fires it, the failing held, none at once again", async () => {
  const r = rig();
  for (const k of ["s2", "s3"]) r.store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES(?,'ember',?,'claude','local',?,?,0,0,0)").run(k, k, r.dir, `t-${k}`);
  const ids: string[] = [];
  for (let i = 0; i < 33; i++) ids.push(r.jobs.startSchedule(["s1", "s2", "s3"][Math.floor(i / 11)], `n${i}`, "", r.dir, "every 1h", "UTC", `p${i}`).id);
  const bad = ids.slice(0, 32);
  r.store.db.exec(`CREATE TRIGGER many_bad BEFORE UPDATE OF last_slot ON jobs WHEN NEW.id IN (${bad.map((b) => `'${b}'`).join(",")}) BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  await r.adjust(HOUR);
  await r.adjust(0);
  assert.ok(r.told.some((t) => t.text.includes("p32")), `the healthy one fired: ${r.told.map((t) => t.text).join(" | ")}`);
  assert.equal(r.told.length, 1);
  assert.equal(r.row(ids[32]).next_run_at, 2 * HOUR);
});

function overnight() {
  const r = rig();
  r.jump(23 * HOUR);
  const { id } = r.jobs.startSchedule("s1", "morning", "", r.dir, "0 9 * * *", "UTC", "Daily review");
  assert.equal(r.row(id).next_run_at, 33 * HOUR);
  return { ...r, id };
}

test("waking past 09:00 fires the missed slot once even with the timer clock stopped", async () => {
  const r = overnight();
  await r.adjust(0);
  r.jump(11.25 * HOUR);
  r.jobs.checkSchedulesWallClock();
  await r.adjust(0);
  assert.equal(r.told.length, 1);
  assert.equal(r.row(r.id).next_run_at, 57 * HOUR);
  await r.adjust(10 * HOUR);
  assert.equal(r.runs(r.id).length, 1);
});

test("waking at 07:00 shortens the wait to two hours", async () => {
  const r = overnight();
  await r.adjust(0);
  r.jump(8 * HOUR);
  r.jobs.checkSchedulesWallClock();
  await r.adjust(2 * HOUR - 1);
  assert.equal(r.told.length, 0);
  await r.adjust(1);
  assert.equal(r.told.length, 1);
});

test("a matching timer clock leaves the original wait alone without reading the due index", async () => {
  const r = overnight();
  const next = r.store.scheduleNextDue.bind(r.store);
  let reads = 0;
  r.store.scheduleNextDue = () => { reads++; return next(); };
  await r.adjust(HOUR);
  r.jobs.checkSchedulesWallClock();
  assert.equal(reads, 0);
  assert.equal(r.told.length, 0);
  await r.adjust(9 * HOUR);
  assert.equal(r.told.length, 1);
});

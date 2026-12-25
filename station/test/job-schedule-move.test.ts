// A schedule as a move carries it (move/jobs.ts `JobsModule`, move/live.ts `stopNamedIn`, jobs.ts `adoptSchedule`, store
// `insertSchedule`): by its id alone, two of one name two; back or undone, taken up again as it is there now, its runs
// merged by their ids; one stopped by its chat's people never revived; one of another chat or kind never taken.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Jobs } from "../src/jobs/jobs.ts";
import { JobsModule, jobItemId } from "../src/move/jobs.ts";
import { stopNamedIn } from "../src/move/live.ts";
import { markMayHaveRun } from "../src/mesh/peer.ts";
import { endGroup } from "../src/ops/group.ts";
import type { CarriedJob } from "../src/replica/carry.ts";
import { Store } from "../src/store/store.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

function station() {
  const dir = mkdtempSync(join(tmpdir(), "sf-schedule-move-"));
  const scope = Effect.runSync(Scope.make());
  const clock: Clock.Clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store = Store.open(":memory:", null, clock);
  for (const k of ["s1", "s2"]) store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES(?,'ember',?,'claude','local',?,?,0,0,0)").run(k, k, dir, `t-${k}`);
  const jobs = new Jobs({ store, data: dir, notify: () => {}, link: () => null, clock });
  cleanups.push(async () => {
    await jobs.shutdown().catch(() => undefined);
    store.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });
  const row = (id: string) => store.db.prepare("SELECT state, paused, prompt, run_count, session_key FROM jobs WHERE id = ?").get(id) as { state: string; paused: number; prompt: string; run_count: number; session_key: string };
  const runIds = (id: string) => (store.db.prepare("SELECT id FROM job_runs WHERE job_id = ? ORDER BY id").all(id) as { id: string }[]).map((r) => r.id);
  return { dir, store, jobs, row, runIds };
}

test("back by its id alone: two of one name are two, the other left running; taken up as it is there now", async () => {
  const there = station();
  const a = there.jobs.startSchedule("s1", "same", "", there.dir, "every 1h", "UTC", "first");
  const b = there.jobs.startSchedule("s1", "same", "", there.dir, "every 2h", "UTC", "second");
  assert.notEqual(jobItemId({ session: "s1", name: "same", schedule: { id: a.id } }), jobItemId({ session: "s1", name: "same", schedule: { id: b.id } }));
  there.jobs.manageSchedule(a.id, "pause");
  const said = await stopNamedIn(there.store, (id) => there.jobs.stop(id), "s1", "same", a.id);
  assert.equal(there.row(a.id).state, "stopped");
  assert.equal(there.row(b.id).state, "running", "the other of its name runs on");
  assert.equal(said.job?.schedule?.paused, true, "said as it was: paused");
  assert.equal(said.job?.schedule?.id, a.id);
  assert.deepEqual(await stopNamedIn(there.store, (id) => there.jobs.stop(id), "s1", "same", a.id), { gone: true, state: "stopped" }, "stopped there: gone");
  const withOp = await stopNamedIn(there.store, (id) => there.jobs.stop(id), "s1", "same", b.id, "op-1");
  assert.equal(withOp.job?.schedule?.id, b.id);
  assert.deepEqual(await stopNamedIn(there.store, (id) => there.jobs.stop(id), "s1", "same", b.id, "op-1"), withOp, "its answer lost, asked again: the same, never gone");
  assert.deepEqual(await stopNamedIn(there.store, (id) => there.jobs.stop(id), "s1", "same", b.id, "op-2"), { gone: true, state: "stopped" }, "another's: gone");
  assert.deepEqual(await stopNamedIn(there.store, (id) => there.jobs.stop(id), "s2", "same", b.id, "op-1"), { gone: true }, "its op for another chat: gone");
});

test("a stopped copy of its id is taken up again only as a move restores it, with its runs merged and the most it counted", () => {
  const here = station();
  const job = here.jobs.startSchedule("s1", "reflect", "", here.dir, "every 1h", "UTC", "old words");
  here.store.db.prepare("INSERT INTO job_runs (id, job_id, trigger_kind, started_at, outcome, trigger_text) VALUES ('r-here', ?, 'schedule', 1, 'changed', 'old words')").run(job.id);
  here.store.db.prepare("UPDATE jobs SET run_count = 3 WHERE id = ?").run(job.id);
  here.store.stopSchedule(job.id);
  const carried = (restore: boolean) => ({
    json: '{"type":"interval","everySec":7200,"atMs":0,"tz":"UTC","mode":"wake"}', prompt: "new words", paused: true, lastSlot: "3600000", summary: "", id: job.id, runCount: 9, restore,
    runs: [{ id: "r-here", triggerKind: "schedule", startedAt: 1, endedAt: 2, outcome: "changed", summary: "", exitCode: null }, { id: "r-there", triggerKind: "schedule", startedAt: 5, endedAt: 6, outcome: "noop", summary: "", exitCode: null, triggerText: "new words", messageSeq: 4 }],
  });
  assert.throws(() => here.jobs.adoptSchedule("s1", "reflect", "", here.dir, carried(false)), /stopped here/, "a stop never undone by a move asked again");
  assert.throws(() => here.jobs.adoptSchedule("s2", "reflect", "", here.dir, carried(true)), /is here already/, "never another chat's");
  here.jobs.adoptSchedule("s1", "reflect", "", here.dir, carried(true));
  assert.deepEqual({ ...here.row(job.id) }, { state: "paused", paused: 1, prompt: "new words", run_count: 9, session_key: "s1" });
  assert.deepEqual(here.runIds(job.id), ["r-here", "r-there"], "merged by their ids");
  const seq = here.store.db.prepare("SELECT message_seq, trigger_text FROM job_runs WHERE id = 'r-there'").get() as { message_seq: number; trigger_text: string };
  assert.deepEqual({ ...seq }, { message_seq: 4, trigger_text: "new words" }, "all a run says");
  // (asked again as it runs: taken as it is)
  here.jobs.adoptSchedule("s1", "reflect", "", here.dir, carried(true));
  assert.equal(here.row(job.id).state, "paused");
});

test("the module's back asks by id and starts what the other said; a move not taken there goes on here", async () => {
  const here = station();
  const job = here.jobs.startSchedule("s1", "watch", "", here.dir, "every 1h", "UTC", "p");
  const asked: Record<string, unknown>[] = [];
  const started: CarriedJob[] = [];
  let refuse = true;
  const up = () => [here.store.getJob(job.id)].filter((j) => j !== null && (j.state === "running" || j.state === "paused")).map((j) => ({ id: j!.id, session: j!.sessionKey, name: j!.name, command: j!.command, schedule: { json: here.store.scheduleOf(j!.id)!.scheduleJson, prompt: "p", paused: false, lastSlot: null, summary: "", id: j!.id } }));
  const m = new JobsModule({
    data: here.dir, up: (keys) => (keys === null || keys.includes("s1") ? up() : []), stop: async (id) => void (await here.jobs.stop(id)),
    start: (j) => {
      started.push(j);
      here.jobs.adoptSchedule(j.session, j.name, j.command, here.dir, j.schedule!);
    },
    chatOf: (s) => s, here: () => "a",
    ask: async (_to, r) => {
      asked.push(r);
      if (r.method === "move.job.start" && refuse) throw new Error("not there");
      if (r.method === "move.job.stop") return { ok: true, job: { session: "s1", name: "watch", command: "", schedule: { json: '{"type":"interval","everySec":600,"atMs":0,"tz":"UTC","mode":"wake"}', prompt: "said there", paused: true, lastSlot: null, summary: "", runCount: 4 } } };
      return { ok: true };
    },
  });
  cleanups.push(() => m.settled());
  const item = { module: "jobs", id: jobItemId({ session: "s1", name: "watch", schedule: { id: job.id } }), label: "watch", needs: [] };
  await assert.rejects(m.move(item, "b"), /not there/);
  assert.equal(here.store.getJob(job.id)!.state, "running", "not taken there: on here");
  assert.equal((asked[0].job as CarriedJob).schedule?.restore, true);
  refuse = false;
  await m.move(item, "b");
  assert.equal(here.store.getJob(job.id)!.state, "stopped");
  await m.back(item, "b");
  const stop = asked.find((r) => r.method === "move.job.stop")!;
  assert.equal(stop.id, job.id, "by its id");
  assert.equal(started.at(-1)?.schedule?.prompt, "said there", "as it is there now");
  assert.deepEqual([here.store.getJob(job.id)!.state, here.store.scheduleOf(job.id)!.prompt], ["paused", "said there"]);
});

test("a move whose answer is lost keeps its schedule stopped here, never on both; a back whose answer is lost is answered the same, kept till it runs here", async () => {
  const here = station();
  const job = here.jobs.startSchedule("s1", "lossy", "", here.dir, "every 1h", "UTC", "p");
  const asked: Record<string, unknown>[] = [];
  let lose: "start" | "stop" | "none" = "start";
  let failStart = false;
  const there = new Map<string, unknown>();
  const up = () => [here.store.getJob(job.id)].filter((j) => j !== null && (j.state === "running" || j.state === "paused")).map((j) => ({ id: j!.id, session: j!.sessionKey, name: j!.name, command: j!.command, schedule: { json: here.store.scheduleOf(j!.id)!.scheduleJson, prompt: "p", paused: false, lastSlot: null, summary: "", id: j!.id } }));
  const m = new JobsModule({
    data: here.dir, up: (keys) => (keys === null || keys.includes("s1") ? up() : []), stop: async (id) => void (await here.jobs.stop(id)),
    start: (j) => {
      if (failStart) throw new Error("not here now");
      here.jobs.adoptSchedule(j.session, j.name, j.command, here.dir, j.schedule!);
    },
    chatOf: (s) => s, here: () => "a",
    ask: async (_to, r) => {
      asked.push(r);
      if (r.method === "move.job.stop") {
        // (the other station's own stop, as stopNamedIn answers it: by its op the same however often)
        const op = String(r.op);
        if (!there.has(op)) there.set(op, { ok: true, job: { session: "s1", name: "lossy", command: "", schedule: { json: '{"type":"interval","everySec":600,"atMs":0,"tz":"UTC","mode":"wake"}', prompt: "there", paused: false, lastSlot: null, summary: "", runCount: 2 } } });
        if (lose === "stop") throw markMayHaveRun(new Error("no answer"));
        return there.get(op);
      }
      if (lose === "start") throw markMayHaveRun(new Error("no answer"));
      return { ok: true };
    },
  });
  cleanups.push(() => m.settled());
  const item = { module: "jobs", id: jobItemId({ session: "s1", name: "lossy", schedule: { id: job.id } }), label: "lossy", needs: [] };
  await assert.rejects(m.move(item, "b"), /no answer/);
  assert.equal(here.store.getJob(job.id)!.state, "stopped", "it may run there: never here too");
  assert.equal(m.state(item).state, "stopped", "kept, to be moved again");
  lose = "none";
  await m.move(item, "b");
  assert.equal(m.state(item).state, "there");
  // Back: the stop's answer lost, then the local start failing: kept; asked again with the same op, answered the same.
  lose = "stop";
  await assert.rejects(m.back(item, "b"), /no answer/);
  lose = "none";
  failStart = true;
  await assert.rejects(m.back(item, "b"), /not here now/);
  assert.equal(m.state(item).state, "stopped", "kept till it runs here");
  const ops = asked.filter((r) => r.method === "move.job.stop").map((r) => r.op);
  assert.equal(new Set(ops).size, 1, "one op however often asked");
  failStart = false;
  await m.resume(item);
  assert.deepEqual([here.store.getJob(job.id)!.state, here.store.scheduleOf(job.id)!.prompt], ["running", "there"]);
});

test("a schedule moved back not taken up here (its chat's 20 full) stays kept through each try, then runs once there is room", async () => {
  const here = station();
  const job = here.jobs.startSchedule("s1", "back", "", here.dir, "every 1h", "UTC", "p");
  const fill: string[] = [];
  for (let i = 0; i < 19; i++) fill.push(here.jobs.startSchedule("s1", `f${i}`, "", here.dir, "every 1h", "UTC", "p").id);
  const up = () => [here.store.getJob(job.id)].filter((j) => j !== null && (j.state === "running" || j.state === "paused")).map((j) => ({ id: j!.id, session: j!.sessionKey, name: j!.name, command: j!.command, schedule: { json: here.store.scheduleOf(j!.id)!.scheduleJson, prompt: "p", paused: false, lastSlot: null, summary: "", id: j!.id } }));
  const m = new JobsModule({
    data: here.dir, up: (keys) => (keys === null || keys.includes("s1") ? up() : []), stop: async (id) => void (await here.jobs.stop(id)),
    start: (j) => void here.jobs.adoptSchedule(j.session, j.name, j.command, here.dir, j.schedule!),
    chatOf: (s) => s, here: () => "a",
    ask: async (_to, r) => (r.method === "move.job.stop" ? { ok: true, job: { session: "s1", name: "back", command: "", schedule: { json: '{"type":"interval","everySec":3600,"atMs":0,"tz":"UTC","mode":"wake"}', prompt: "p", paused: false, lastSlot: null, summary: "" } } } : { ok: true }),
  });
  cleanups.push(() => m.settled());
  const item = { module: "jobs", id: jobItemId({ session: "s1", name: "back", schedule: { id: job.id } }), label: "back", needs: [] };
  await m.move(item, "b");
  fill.push(here.jobs.startSchedule("s1", "f19", "", here.dir, "every 1h", "UTC", "p").id);
  await assert.rejects(m.back(item, "b"), /20 jobs already/);
  assert.equal(m.state(item).state, "stopped", "kept");
  await assert.rejects(m.resume(item), /20 jobs already/);
  assert.equal(m.state(item).state, "stopped", "kept still");
  await here.jobs.stop(fill[0]!);
  await m.resume(item);
  assert.deepEqual([m.state(item).state, here.store.getJob(job.id)!.state], ["here", "running"]);
});

test("a move back's stop and what it was are one write: asked again while its group still ends, that stop's answer, its group ended once", async () => {
  const there = station();
  const job = there.jobs.startSchedule("s1", "slow", "", there.dir, "every 1h", "UTC", "p");
  let release = () => {};
  const barrier = new Promise<void>((res) => (release = res));
  let entered = () => {};
  const inStop = new Promise<void>((res) => (entered = res));
  let ended = 0;
  const slowStop = async (id: string) => {
    ended += 1;
    entered();
    await barrier;
    await there.jobs.stop(id);
  };
  const first = stopNamedIn(there.store, slowStop, "s1", "slow", job.id, "op-w");
  await inStop;
  assert.equal(there.store.getJob(job.id)!.state, "stopped", "stopped in its write before its group ends");
  assert.equal((there.store.db.prepare("SELECT COUNT(*) AS n FROM move_job_stops WHERE op = 'op-w'").get() as { n: number }).n, 1, "kept in the same write");
  let againDone = false;
  const again = stopNamedIn(there.store, slowStop, "s1", "slow", job.id, "op-w").then((r) => ((againDone = true), r));
  await Promise.resolve();
  assert.equal(againDone, false, "asked again: waits for its group to end");
  release();
  const [a, b] = await Promise.all([first, again]);
  assert.equal(a.job?.schedule?.id, job.id);
  assert.deepEqual(b, a, "that stop's answer, never gone");
  assert.equal(ended, 1, "its group ended once");
});

test("a stop whose write is refused stops nothing, keeps nothing, and is said", async () => {
  const there = station();
  const job = there.jobs.startSchedule("s1", "refused", "", there.dir, "every 1h", "UTC", "p");
  there.store.db.exec(`CREATE TRIGGER no_stop BEFORE UPDATE OF state ON jobs WHEN NEW.id = '${job.id}' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  let ended = 0;
  const stop = async (id: string) => {
    ended += 1;
    await there.jobs.stop(id);
  };
  await assert.rejects(stopNamedIn(there.store, stop, "s1", "refused", job.id, "op-f"), /refused/);
  const both = await Promise.allSettled([stopNamedIn(there.store, stop, "s1", "refused", job.id, "op-f"), stopNamedIn(there.store, stop, "s1", "refused", job.id, "op-f")]);
  assert.deepEqual(both.map((r) => r.status), ["rejected", "rejected"]);
  assert.equal(ended, 0, "no group ended");
  assert.equal((there.store.db.prepare("SELECT COUNT(*) AS n FROM move_job_stops").get() as { n: number }).n, 0, "nothing kept");
  assert.equal(there.store.getJob(job.id)!.state, "running");
});

test("the newest 4096 stops kept: two at once past them both kept, none written over", async () => {
  const there = station();
  const put = there.store.db.prepare("INSERT INTO move_job_stops (op, session_key, job_id, snapshot, created_at) VALUES (?, 's1', 'old', '{}', ?)");
  for (let i = 0; i < 4096; i++) put.run(`old-${i}`, -10_000 + i);
  const x = there.jobs.startSchedule("s1", "x", "", there.dir, "every 1h", "UTC", "p");
  const y = there.jobs.startSchedule("s1", "y", "", there.dir, "every 1h", "UTC", "p");
  await Promise.all([stopNamedIn(there.store, (id) => there.jobs.stop(id), "s1", "x", x.id, "op-X"), stopNamedIn(there.store, (id) => there.jobs.stop(id), "s1", "y", y.id, "op-Y")]);
  const ops = (there.store.db.prepare("SELECT op FROM move_job_stops WHERE op IN ('op-X', 'op-Y', 'old-0', 'old-1', 'old-2') ORDER BY op").all() as { op: string }[]).map((r) => r.op);
  assert.deepEqual(ops, ["old-2", "op-X", "op-Y"], "the two oldest let go, both new kept");
  assert.equal((there.store.db.prepare("SELECT COUNT(*) AS n FROM move_job_stops").get() as { n: number }).n, 4096);
});

test("an old move back's stop asked again late never stops the same schedule moved here again since", async () => {
  const there = station();
  const job = there.jobs.startSchedule("s1", "alpha", "", there.dir, "every 1h", "UTC", "alpha words");
  let stopped = 0;
  const stop = async (id: string) => {
    stopped += 1;
    await there.jobs.stop(id);
  };
  // A→B (op X: stopped, alpha said), B→A, then A→B again: here once more as beta, running.
  const x = await stopNamedIn(there.store, stop, "s1", "alpha", job.id, "op-x");
  assert.equal(x.job?.schedule?.prompt, "alpha words");
  there.jobs.adoptSchedule("s1", "alpha", "", there.dir, { json: there.store.scheduleOf(job.id)!.scheduleJson, prompt: "beta words", paused: false, lastSlot: null, summary: "", id: job.id, restore: true });
  assert.equal(there.store.getJob(job.id)!.state, "running");
  const late = await stopNamedIn(there.store, stop, "s1", "alpha", job.id, "op-x");
  assert.equal(late.job?.schedule?.prompt, "alpha words", "answered as it was");
  assert.deepEqual([there.store.getJob(job.id)!.state, there.store.scheduleOf(job.id)!.prompt, stopped], ["running", "beta words", 1], "beta runs on, nothing stopped or ended again");
});

test("an evicted old lease never stops a schedule re-adopted under a new lease", async () => {
  const there = station();
  const baseJson = '{"type":"interval","everySec":3600,"atMs":0,"tz":"UTC","mode":"wake"}';
  const alpha = there.jobs.adoptSchedule("s1", "alpha", "", there.dir, {
    json: baseJson, prompt: "alpha words", paused: false, lastSlot: null, summary: "", id: "job_r8_lease", lease: "lease-1",
  });
  let stopped = 0;
  const stop = async (id: string) => {
    stopped += 1;
    await there.jobs.drainScheduled(id);
  };
  const first = await stopNamedIn(there.store, stop, "s1", "alpha", alpha.id, "lease-1");
  assert.equal(first.job?.schedule?.prompt, "alpha words");
  assert.equal(stopped, 1);
  // Re-adopted as beta under lease-2.
  there.jobs.adoptSchedule("s1", "alpha", "", there.dir, {
    json: baseJson, prompt: "beta words", paused: false, lastSlot: null, summary: "", id: alpha.id, restore: true, lease: "lease-2",
  });
  assert.equal(there.store.getJob(alpha.id)!.state, "running");
  // Evict lease-1 from move_job_stops by inserting 4097 newer receipts and triggering eviction.
  const put = there.store.db.prepare("INSERT INTO move_job_stops (op, session_key, job_id, snapshot, created_at) VALUES (?, 's1', 'other', '{}', ?)");
  for (let i = 0; i < 4097; i++) put.run(`evict-${i}`, 1000 + i);
  const pad = there.jobs.startSchedule("s1", "pad", "", there.dir, "every 1h", "UTC", "pad");
  await stopNamedIn(there.store, (id) => there.jobs.drainScheduled(id), "s1", "pad", pad.id, "op-pad");
  assert.equal((there.store.db.prepare("SELECT COUNT(*) AS n FROM move_job_stops WHERE op = 'lease-1'").get() as { n: number }).n, 0, "lease-1 evicted");
  // Late replay of evicted lease-1 must return gone and leave beta running.
  const late = await stopNamedIn(there.store, stop, "s1", "alpha", alpha.id, "lease-1");
  assert.deepEqual(late, { gone: true, state: "running" });
  assert.deepEqual([there.store.getJob(alpha.id)!.state, there.store.scheduleOf(alpha.id)!.prompt, stopped], ["running", "beta words", 1]);
});

test("clock rollback never evicts the newly written move stop receipt; oldest rowid is evicted", async () => {
  const there = station();
  const futureBase = Date.now() + 10_000_000;
  const put = there.store.db.prepare("INSERT INTO move_job_stops (op, session_key, job_id, snapshot, created_at) VALUES (?, 's1', 'old', '{}', ?)");
  for (let i = 0; i < 4096; i++) put.run(`fut-${i}`, futureBase + i);
  const cur = there.jobs.startSchedule("s1", "cur", "", there.dir, "every 1h", "UTC", "now");
  await stopNamedIn(there.store, (id) => there.jobs.drainScheduled(id), "s1", "cur", cur.id, "op-now");
  assert.equal((there.store.db.prepare("SELECT COUNT(*) AS n FROM move_job_stops").get() as { n: number }).n, 4096);
  const ops = (there.store.db.prepare("SELECT op FROM move_job_stops WHERE op IN ('op-now', 'fut-0', 'fut-1') ORDER BY op").all() as { op: string }[]).map((r) => r.op);
  assert.deepEqual(ops, ["fut-1", "op-now"], "new receipt kept despite earlier created_at, oldest rowid evicted");
});

test("rejecting drain fails both initial and concurrent retry; subsequent retry fails until drain succeeds", async () => {
  const there = station();
  const job = there.jobs.startSchedule("s1", "flaky", "", there.dir, "every 1h", "UTC", "alpha words");
  let shouldFail = true;
  let release = () => {};
  const barrier = new Promise<void>((res) => (release = res));
  let entered = () => {};
  const inDrain = new Promise<void>((res) => (entered = res));
  let calls = 0;
  const drain = async (id: string) => {
    calls += 1;
    if (calls === 1) {
      entered();
      await barrier;
    }
    if (shouldFail) throw new Error("kill failed");
    await there.jobs.drainScheduled(id);
  };
  const first = stopNamedIn(there.store, drain, "s1", "flaky", job.id, "op-err");
  await inDrain;
  const concurrent = stopNamedIn(there.store, drain, "s1", "flaky", job.id, "op-err");
  release();
  const [r1, r2] = await Promise.allSettled([first, concurrent]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.match(String(r1.reason), /kill failed/);
  assert.match(String(r2.reason), /kill failed/);
  assert.equal(calls, 1, "concurrent retry shared the first drain attempt");
  // Subsequent retry while drain still fails must also reject.
  await assert.rejects(stopNamedIn(there.store, drain, "s1", "flaky", job.id, "op-err"), /kill failed/);
  assert.equal(calls, 2);
  // Once drain succeeds, retry returns the committed snapshot.
  shouldFail = false;
  const ok = await stopNamedIn(there.store, drain, "s1", "flaky", job.id, "op-err");
  assert.equal(ok.job?.schedule?.id, job.id);
  assert.equal(ok.job?.schedule?.prompt, "alpha words");
  assert.equal(calls, 3);
});

test("post-commit restart replay drains a stopped matching lease, but skips drain after re-adoption under a new lease", async () => {
  const there = station();
  const baseJson = '{"type":"interval","everySec":3600,"atMs":0,"tz":"UTC","mode":"wake"}';
  const alpha = there.jobs.adoptSchedule("s1", "restart", "", there.dir, {
    json: baseJson, prompt: "alpha words", paused: false, lastSlot: null, summary: "", id: "job_r8_restart", lease: "lease-r1",
  });
  // Commit stop directly in SQLite without populating DRAINING (simulates crash/restart right after DB commit).
  const committed = there.store.stopScheduleForMove("s1", alpha.id, "lease-r1", () => ({
    session: "s1", name: "restart", command: "",
    schedule: { json: baseJson, prompt: "alpha words", paused: false, lastSlot: null, summary: "", id: alpha.id, runCount: 0, runs: [] },
  }));
  assert.equal(committed.kind, "stopped");
  let release = () => {};
  const barrier = new Promise<void>((res) => (release = res));
  let entered = () => {};
  const inDrain = new Promise<void>((res) => (entered = res));
  let drains = 0;
  const gatedDrain = async (id: string) => {
    drains += 1;
    entered();
    await barrier;
    await there.jobs.drainScheduled(id);
  };
  let replayDone = false;
  const replay = stopNamedIn(there.store, gatedDrain, "s1", "restart", alpha.id, "lease-r1").then((r) => ((replayDone = true), r));
  await inDrain;
  await Promise.resolve();
  assert.equal(replayDone, false, "replay waits until post-restart drain barrier releases");
  release();
  const res = await replay;
  assert.equal(res.job?.schedule?.prompt, "alpha words");
  assert.equal(drains, 1);
  // Now re-adopt beta under lease-r2: late replay of lease-r1 must NOT call drain and beta stays running.
  there.jobs.adoptSchedule("s1", "restart", "", there.dir, {
    json: baseJson, prompt: "beta words", paused: false, lastSlot: null, summary: "", id: alpha.id, restore: true, lease: "lease-r2",
  });
  const late = await stopNamedIn(there.store, gatedDrain, "s1", "restart", alpha.id, "lease-r1");
  assert.equal(late.job?.schedule?.prompt, "alpha words");
  assert.equal(drains, 1, "drain not invoked once beta is re-adopted");
  assert.equal(there.store.getJob(alpha.id)!.state, "running");
});

test("round 9: underlying Jobs cleanup failure propagates through drainScheduled to initial and concurrent stopNamedIn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-schedule-r9-fail-"));
  const scope = Effect.runSync(Scope.make());
  const clock: Clock.Clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store = Store.open(":memory:", null, clock);
  store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES('s1','ember','s1','claude','local',?,'t-s1',0,0,0)").run(dir);
  let release = () => {};
  const barrier = new Promise<void>((res) => (release = res));
  let entered = () => {};
  const inEnd = new Promise<void>((res) => (entered = res));
  const jobs = new Jobs({
    store, data: dir, notify: () => {}, link: () => null, clock,
    stillOurs: async () => true,
    groupAlive: () => true,
    endGroup: () => Effect.promise(async () => { entered(); await barrier; }).pipe(Effect.andThen(Effect.fail(new Error("underlying kill failed")))),
  });
  cleanups.push(async () => {
    await jobs.shutdown().catch(() => undefined);
    store.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });
  const job = jobs.startSchedule("s1", "slow", "sleep 60", dir, "every 1h", "UTC", "alpha");
  store.recordProcess(9101, 0, "job", `schedule: ${job.id}`);
  const first = stopNamedIn(store, (id) => jobs.drainScheduled(id), "s1", "slow", job.id, "op-r9-1");
  await inEnd;
  const second = stopNamedIn(store, (id) => jobs.drainScheduled(id), "s1", "slow", job.id, "op-r9-1");
  release();
  const [r1, r2] = await Promise.allSettled([first, second]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.match(String(r1.reason), /underlying kill failed/);
  assert.match(String(r2.reason), /underlying kill failed/);
  assert.equal(store.listProcesses().some((p) => p.pgid === 9101), true, "pgid record preserved on cleanup failure");
});

test("round 9: groupAlive staying true after SIGKILL rejects drainScheduled and never returns { job }", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-schedule-r9-immortal-"));
  const scope = Effect.runSync(Scope.make());
  const clock: Clock.Clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store = Store.open(":memory:", null, clock);
  store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES('s1','ember','s1','claude','local',?,'t-s1',0,0,0)").run(dir);
  const signals: string[] = [];
  const jobs = new Jobs({
    store, data: dir, notify: () => {}, link: () => null, clock,
    stillOurs: async () => true,
    groupAlive: () => true,
    endGroup: (pgid, graceMs) => endGroup(pgid, graceMs, { signal: (_p, s) => signals.push(s), alive: () => true, confirmKillMs: 20 }),
  });
  cleanups.push(async () => {
    await jobs.shutdown().catch(() => undefined);
    store.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });
  const job = jobs.startSchedule("s1", "immortal", "sleep 60", dir, "every 1h", "UTC", "alpha");
  store.recordProcess(9102, 0, "job", `schedule: ${job.id}`);
  const pending = stopNamedIn(store, (id) => jobs.drainScheduled(id), "s1", "immortal", job.id, "op-r9-immortal")
    .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));
  // Yield past `await stillOursFn(p)` so `endGroup` registers its sleep on TestClock before adjusting.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  // Advance TestClock past STOP_GRACE_MS (5000ms) + confirmKillMs (20ms).
  await Effect.runPromise(TestClock.adjust("6 seconds").pipe(Effect.provideService(Clock.Clock, clock)));
  const res = await pending;
  assert.equal(res.ok, false, "must reject rather than returning { job }");
  if (!res.ok) assert.match(String(res.err), /remained alive after SIGKILL/);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(store.listProcesses().some((p) => p.pgid === 9102), true, "immortal pgid kept for retry");
});

test("round 9: forward keep and move never start on target B when source stop fails", async () => {
  const here = station();
  const job = here.jobs.startSchedule("s1", "fwd", "sleep 60", here.dir, "every 1h", "UTC", "p");
  let startedOnB = false;
  const up = () => [here.store.getJob(job.id)].filter((j) => j !== null && (j.state === "running" || j.state === "paused")).map((j) => ({
    id: j!.id, session: j!.sessionKey, name: j!.name, command: j!.command,
    schedule: { json: here.store.scheduleOf(j!.id)!.scheduleJson, prompt: "p", paused: false, lastSlot: null, summary: "", id: j!.id },
  }));
  const m = new JobsModule({
    data: here.dir,
    up: (keys) => (keys === null || keys.includes("s1") ? up() : []),
    stop: async () => { throw new Error("source stop failed"); },
    start: () => {},
    chatOf: (s) => s,
    here: () => "a",
    ask: async (_to, r) => {
      if (r.method === "move.job.start") startedOnB = true;
      return { ok: true };
    },
  });
  cleanups.push(() => m.settled());
  const item = { module: "jobs", id: jobItemId({ session: "s1", name: "fwd", schedule: { id: job.id } }), label: "fwd", needs: [] };
  await assert.rejects(m.keep(["s1"], "moving chat"), /source stop failed/);
  assert.equal(m.state(item).state, "stopped", "kept snapshot persisted so failed stop is never lost");
  await assert.rejects(m.move(item, "b"), /source stop failed/);
  assert.equal(startedOnB, false, "target B never started when source stop fails");
  assert.notEqual(m.state(item).state, "there");
});

test("round 10: drainScheduled verifies stillOurs before signalling reused PGID and forgets stale record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-schedule-r10-reused-"));
  const scope = Effect.runSync(Scope.make());
  const clock: Clock.Clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store = Store.open(":memory:", null, clock);
  store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES('s1','ember','s1','claude','local',?,'t-s1',0,0,0)").run(dir);
  let signalled = 0;
  const jobs = new Jobs({
    store, data: dir, notify: () => {}, link: () => null, clock,
    stillOurs: async () => false,
    groupAlive: () => true,
    endGroup: (pgid, graceMs) => endGroup(pgid, graceMs, { signal: () => { signalled += 1; }, alive: () => true, confirmKillMs: 10 }),
  });
  cleanups.push(async () => {
    await jobs.shutdown().catch(() => undefined);
    store.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });
  const job = jobs.startSchedule("s1", "reused", "sleep 60", dir, "every 1h", "UTC", "p");
  store.recordProcess(9103, 0, "job", `schedule: ${job.id}`);
  await jobs.drainScheduled(job.id);
  assert.equal(signalled, 0, "never signals a reused PGID when stillOurs is false");
  assert.equal(store.listProcesses().some((p) => p.pgid === 9103), false, "stale reused PGID record forgotten");
});

test("round 10: failedGroups blocks single-flight re-run, Jobs.stop confirms leftover group, and keep->move blocks B until group exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-schedule-r10-flow-"));
  const scope = Effect.runSync(Scope.make());
  const clock: Clock.Clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store = Store.open(":memory:", null, clock);
  store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES('s1','ember','s1','claude','local',?,'t-s1',0,0,0)").run(dir);
  let alive = true;
  let onEndGroup = () => {};
  const jobs = new Jobs({
    store, data: dir, notify: () => {}, link: () => null, clock,
    stillOurs: async () => alive,
    groupAlive: () => alive,
    endGroup: (pgid, graceMs) => Effect.sync(() => onEndGroup()).pipe(Effect.andThen(endGroup(pgid, graceMs, { signal: () => {}, alive: () => alive, confirmKillMs: 20 }))),
  });
  cleanups.push(async () => {
    await jobs.shutdown().catch(() => undefined);
    store.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });
  const job = jobs.startSchedule("s1", "guard", "sleep 60", dir, "every 1h", "UTC", "p");
  store.recordProcess(9104, 0, "job", `schedule: ${job.id}`);
  const runAndTick = async <T>(fn: () => Promise<T>) => {
    let entered = () => {};
    const waitEnter = new Promise<void>((res) => (entered = res));
    onEndGroup = entered;
    const p = fn().then((value) => ({ ok: true as const, value }), (err: unknown) => ({ ok: false as const, err }));
    await waitEnter;
    await Effect.runPromise(TestClock.adjust("6 seconds").pipe(Effect.provideService(Clock.Clock, clock)));
    return await p;
  };
  // 1) Leftover group fails SIGKILL -> failedGroups blocks next trigger from spawning a second run.
  const d1 = await runAndTick(() => jobs.drainScheduled(job.id));
  assert.equal(d1.ok, false);
  jobs.manageSchedule(job.id, "trigger");
  const skipped = store.db.prepare("SELECT outcome, summary FROM job_runs WHERE job_id = ? ORDER BY rowid DESC LIMIT 1").get(job.id) as { outcome: string; summary: string };
  assert.deepEqual({ ...skipped }, { outcome: "noop", summary: "its run before is still under way" }, "failedGroups blocks second run");
  // 2) Jobs.stop(id) on leftover-only group also confirms exit and rejects while alive.
  assert.equal((await runAndTick(() => jobs.stop(job.id))).ok, false, "Jobs.stop rejects while leftover group is alive");
  // 3) Forward keep -> move flow: keep saves kept snapshot even when stop rejects; move still calls stop on kept (even though DB is stopped) and blocks B until group exits.
  const job2 = jobs.startSchedule("s1", "fwd2", "sleep 60", dir, "every 1h", "UTC", "p");
  store.recordProcess(9105, 0, "job", `schedule: ${job2.id}`);
  let startedOnB = false;
  const up = () => [store.getJob(job2.id)].filter((j) => j !== null && (j.state === "running" || j.state === "paused")).map((j) => ({
    id: j!.id, session: j!.sessionKey, name: j!.name, command: j!.command,
    schedule: { json: store.scheduleOf(j!.id)!.scheduleJson, prompt: "p", paused: false, lastSlot: null, summary: "", id: j!.id },
  }));
  const m = new JobsModule({
    data: dir,
    up: (keys) => (keys === null || keys.includes("s1") ? up() : []),
    stop: async (id) => void (await jobs.stop(id)),
    start: () => {},
    chatOf: (s) => s,
    here: () => "a",
    ask: async (_to, r) => {
      if (r.method === "move.job.start") startedOnB = true;
      return { ok: true };
    },
  });
  cleanups.push(() => m.settled());
  const item = { module: "jobs", id: jobItemId({ session: "s1", name: "fwd2", schedule: { id: job2.id } }), label: "fwd2", needs: [] };
  assert.equal((await runAndTick(() => m.keep(["s1"], "moving"))).ok, false, "keep rejects while group is alive");
  assert.equal(store.getJob(job2.id)!.state, "stopped", "DB already stopped");
  assert.equal((await m.plan("home")).some((it) => it.id === item.id), true, "kept job stays visible in plan");
  // Move sees DB is already stopped (not in up()), reads kept, still calls stop(job2.id) and blocks B!
  assert.equal((await runAndTick(() => m.move(item, "b"))).ok, false, "move rejects even when DB is stopped while group is alive");
  assert.equal(startedOnB, false, "B never started while A's group is alive");
  // Group finally exits -> move succeeds and starts B.
  alive = false;
  await m.move(item, "b");
  assert.equal(startedOnB, true, "B starts once A's group has exited");
  assert.equal(m.state(item).state, "there");
});

test("JobsModule.plan filters kept and moved jobs by workspace, persists ws across reload, and scopes legacy entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-jobs-ws-filter-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const wsBySession = new Map<string, string>([
    ["s-a-kept", "ws-a"],
    ["s-a-moved", "ws-a"],
    ["s-b-live", "ws-b"],
  ]);
  let live: (CarriedJob & { id: string })[] = [
    { id: "j1", session: "s-a-kept", name: "kept", command: "npm run kept" },
    { id: "j2", session: "s-a-moved", name: "moved", command: "npm run moved" },
    { id: "j3", session: "s-b-live", name: "worker", command: "npm run worker" },
  ];
  const makeModule = () =>
    new JobsModule({
      data: dir,
      up: (keys, ws) => live.filter((j) => (keys !== null ? keys.includes(j.session) : ws === undefined || wsBySession.get(j.session) === ws)),
      stop: async (id) => {
        live = live.filter((j) => j.id !== id);
      },
      start: () => {},
      chatOf: (s) => s,
      wsOf: (s) => wsBySession.get(s) ?? null,
      ask: async () => ({ ok: true }),
      here: () => "a",
    });

  const m = makeModule();
  cleanups.push(() => m.settled());
  await m.keep(["s-a-kept"], "holding");
  await m.move({ module: "jobs", id: "s-a-moved#moved", label: "moved", needs: [] }, "b");
  await m.settled();

  const wsBIds = (await m.plan("ws-b")).map((x) => x.id).sort();
  assert.deepEqual(wsBIds, ["s-b-live#worker"], "ws-b plan must not include ws-a kept or moved jobs");

  const wsAIds = (await m.plan("ws-a")).map((x) => x.id).sort();
  assert.deepEqual(wsAIds, ["s-a-kept#kept", "s-a-moved#moved"], "ws-a plan includes its kept and moved jobs");

  // Simulate station restart where sessions were deleted: persisted `ws` on jobs.log still scopes both records.
  wsBySession.delete("s-a-kept");
  wsBySession.delete("s-a-moved");
  const reloaded = makeModule();
  cleanups.push(() => reloaded.settled());
  assert.deepEqual((await reloaded.plan("ws-b")).map((x) => x.id).sort(), ["s-b-live#worker"], "reloaded ws-b still excludes ws-a jobs after session deletion");
  assert.deepEqual((await reloaded.plan("ws-a")).map((x) => x.id).sort(), ["s-a-kept#kept", "s-a-moved#moved"], "reloaded ws-a retains persisted ws ownership");

  // Legacy jobs.log records without `ws` resolve via wsOf; unknown deleted sessions do not leak into other workspaces.
  const legacyDir = mkdtempSync(join(tmpdir(), "sf-jobs-ws-legacy-"));
  cleanups.push(() => rmSync(legacyDir, { recursive: true, force: true }));
  const { mkdirSync: mkd, writeFileSync: wfs } = await import("node:fs");
  mkd(join(legacyDir, "move"), { recursive: true });
  wfs(
    join(legacyDir, "move", "jobs.log"),
    `${JSON.stringify({ k: "s-leg-a#dev", v: { kept: { session: "s-leg-a", name: "dev", command: "npm run dev" } } })}\n` +
      `${JSON.stringify({ k: "s-gone#ghost", v: { moved: { session: "s-gone", name: "ghost", command: "npm run ghost" }, to: "b" } })}\n`,
  );
  const legacyWs = new Map<string, string>([["s-leg-a", "ws-a"]]);
  const legacyMod = new JobsModule({
    data: legacyDir,
    up: () => [],
    stop: async () => {},
    start: () => {},
    chatOf: (s) => s,
    wsOf: (s) => legacyWs.get(s) ?? null,
    ask: async () => ({ ok: true }),
    here: () => "a",
  });
  cleanups.push(() => legacyMod.settled());
  assert.deepEqual((await legacyMod.plan("ws-a")).map((x) => x.id), ["s-leg-a#dev"], "legacy ws-a record resolves via wsOf");
  assert.deepEqual((await legacyMod.plan("ws-b")).map((x) => x.id), [], "legacy ws-a and unknown-session records do not leak into ws-b");
});

// A job's runs (`station/src/store/job-runs.ts`, the Pion package `job_runs`): a notify opens one, bound to the turn its
// notice is handed to (`bindJobRuns`), which says what came of it as it ends (changed with what its agent posted since
// it was taken, noop going back to waiting, failed, stopped or cut off); a turn saying no state hands it to the next;
// a report says it outright and stands, never taking one no turn was handed; /jobs/report takes a job's token.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reportEndpoint, type Jobs } from "../src/jobs/jobs.ts";
import { openRigDoor } from "../src/rig/door.ts";
import { bindJobRuns, jobRunSummaryOf } from "../src/store/job-runs.ts";
import { Store } from "../src/store/store.ts";

type Run = { id: string; outcome: string; summary: string; message_seq: number | null; trigger_kind: string; trigger_text: string; turn_id: string | null; bound_at: number | null };

function setUp(): { store: Store; dir: string; runs: (job: string) => Run[] } {
  const dir = mkdtempSync(join(tmpdir(), "sf-job-runs-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const db = store.db;
  db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,running) VALUES('live','ember','live','claude','local','.','t1',1,1,1)").run();
  db.prepare("INSERT INTO threads(id,surface,channel,thread_ts,created_at,home) VALUES(1,'chat','CHAT','1',1,'live')").run();
  db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(1,'live','ember',1)").run();
  db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, started_at, restarts, log, watch) VALUES ('j1','live','reflect','true','/tmp',NULL,'tok-1','running',1,0,'/tmp/j1.log',1)").run();
  const runs = (job: string) => db.prepare("SELECT id, outcome, summary, message_seq, trigger_kind, trigger_text, turn_id, bound_at FROM job_runs WHERE job_id = ? ORDER BY started_at DESC, rowid DESC").all(job) as Run[];
  return { store, dir, runs };
}

/// The times a test says, past the store's clock: a run bound now is bound as of when its turn began or it came.
const B = Date.now() + 10_000_000;

/// Turn `id` of `live` begun at `at` (its `started_at` set so a test says when).
function begin(store: Store, id: string, at: number, kind = "input"): void {
  store.startTurn(id, "live", kind);
  store.db.prepare("UPDATE turns SET started_at = ? WHERE id = ?").run(B + at, id);
}

function post(store: Store, thread: number, n: number, text: string, at: number): void {
  store.db.prepare("INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at) VALUES(?,?,?,'message','agent','live',?,?)").run(thread, n, `1.${n}`, text, B + at);
}

function at(store: Store, run: string, when: number): void {
  store.db.prepare("UPDATE job_runs SET started_at = ? WHERE id = ?").run(B + when, run);
}

test("a notify opens a run bound to the turn its notice is handed to; that turn's end says what came of it; a report stands", async () => {
  const { store, dir, runs } = setUp();
  try {
    const r1 = store.addJobNotice("j1", "定时反思 (12): 读 ledger.md");
    assert.equal(runs("j1").length, 1);
    assert.equal(runs("j1")[0].outcome, "running");
    assert.equal(runs("j1")[0].trigger_text, "定时反思 (12): 读 ledger.md");
    at(store, r1, 100);
    begin(store, "t1", 110);
    store.bindJobRuns([r1], "t1");
    assert.equal(runs("j1")[0].turn_id, "t1");
    assert.equal(Number(runs("j1")[0].bound_at), B + 110);
    post(store, 1, 7, "**合入** PR #13428，更新 ledger 3 项。其余无变化。", 120);
    store.endTurn("t1", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "changed");
    assert.equal(runs("j1")[0].summary, "合入 PR #13428，更新 ledger 3 项。");
    assert.equal(Number(runs("j1")[0].message_seq), 7);
    // went back to waiting saying nothing: noop
    const r2 = store.addJobNotice("j1", "定时反思 (14)");
    at(store, r2, 200);
    begin(store, "t2", 210);
    store.bindJobRuns([r2], "t2");
    store.endTurn("t2", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "noop");
    // a failed turn
    const r3 = store.addJobNotice("j1", "定时反思 (16)");
    begin(store, "t3", 310);
    store.bindJobRuns([r3], "t3");
    store.endTurn("t3", "failed", "rate_limit: try later", "waiting", 60);
    assert.equal(runs("j1").find((r) => r.id === r3)?.outcome, "failed");
    assert.equal(runs("j1").find((r) => r.id === r3)?.summary, "rate_limit: try later");
    // a stopped turn
    const r4 = store.addJobNotice("j1", "定时反思 (18)");
    begin(store, "t4", 410);
    store.bindJobRuns([r4], "t4");
    store.endTurn("t4", "aborted", "user", "stopped", null);
    assert.equal(runs("j1").find((r) => r.id === r4)?.summary, "stopped");
    // all_done with no post: changed with what it said was done
    const r6 = store.addJobNotice("j1", "定时反思 (19)");
    begin(store, "t6", 450);
    store.bindJobRuns([r6], "t6");
    store.setNeed("t6", "Updated ledger.md and filed #13500");
    store.endTurn("t6", "completed", null, "all_done", null);
    assert.equal(runs("j1").find((r) => r.id === r6)?.outcome, "changed");
    assert.equal(runs("j1").find((r) => r.id === r6)?.summary, "Updated ledger.md and filed #13500");
    // a report from its turn stands over the turn's end
    const r5 = store.addJobNotice("j1", "定时反思 (20)");
    begin(store, "t5", 510);
    store.bindJobRuns([r5], "t5");
    assert.equal(store.reportJobRun("j1", "changed", "更新 ledger，合入 PR #13428"), true);
    store.endTurn("t5", "completed", null, "waiting", 60);
    assert.equal(runs("j1").find((r) => r.id === r5)?.summary, "更新 ledger，合入 PR #13428");
    // a report with none under way is a run of its own; a purpose kept
    store.reportJobRun("j1", "noop", "nothing new");
    assert.ok(runs("j1").some((r) => r.trigger_kind === "report"));
    assert.equal(store.setJobSummary("j1", "每两小时反思一次"), true);
    assert.equal((store.db.prepare("SELECT summary FROM jobs WHERE id='j1'").get() as { summary: string }).summary, "每两小时反思一次");
    // POST /jobs/report by the job's token
    const jobs = { store } as unknown as Jobs;
    assert.equal((await reportEndpoint(jobs, "Bearer tok-1", '{"outcome":"failed","summary":"测试失败 3 项"}')).status, 200);
    assert.equal(runs("j1").find((r) => r.summary === "测试失败 3 项")?.outcome, "failed");
    assert.equal((await reportEndpoint(jobs, "Bearer nobody", "x")).status, 400);
    assert.equal((await reportEndpoint(jobs, "Bearer tok-1", '{"outcome":"great","summary":"x"}')).status, 400);
    assert.equal((await reportEndpoint(jobs, "Bearer tok-1", "   ")).status, 400);
    // the runs go with their session
    store.deleteSession("live");
    assert.equal(runs("j1").length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a notice waiting while another turn runs is never that turn's; one steered in is settled by what came after it", () => {
  const { store, dir, runs } = setUp();
  try {
    begin(store, "tA", 100);
    post(store, 1, 3, "A 的结论。", 120);
    const b = store.addJobNotice("j1", "B");
    at(store, b, 130);
    store.endTurn("tA", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "running", "A's end settles nothing of B's");
    begin(store, "tB", 150);
    store.bindJobRuns([b], "tB");
    store.endTurn("tB", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "noop", "not A's post");
    // (steered into a turn after a post: that post not its)
    begin(store, "tC", 200);
    post(store, 1, 4, "之前的帖子。", 210);
    const c = store.addJobNotice("j1", "C");
    at(store, c, 220);
    store.bindJobRuns([c], "tC");
    assert.equal(Number(runs("j1")[0].bound_at), B + 220);
    store.endTurn("tC", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "noop");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a turn saying no state hands its runs to the next, settled as of when they were first taken; a restart's cut fails them", () => {
  const { store, dir, runs } = setUp();
  try {
    const r = store.addJobNotice("j1", "tick");
    at(store, r, 100);
    begin(store, "t1", 110);
    store.bindJobRuns([r], "t1");
    post(store, 1, 9, "合入 PR #13500。", 120);
    store.endTurn("t1", "completed", null, null, null);
    assert.equal(runs("j1")[0].outcome, "running");
    begin(store, "t2", 150, "nudge");
    store.startTurn("t-title", "live", "title");
    assert.equal(runs("j1")[0].turn_id, "t2", "a title's takes none");
    store.endTurn("t2", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "changed");
    assert.equal(Number(runs("j1")[0].message_seq), 9);
    const cut = store.addJobNotice("j1", "tick 2");
    begin(store, "t3", 210);
    store.bindJobRuns([cut], "t3");
    store.endTurn("t-title", "completed", null, "final", null);
    store.endCutOff("live");
    assert.equal(runs("j1").find((x) => x.id === cut)?.outcome, "failed");
    assert.equal(runs("j1").find((x) => x.id === cut)?.summary, "cut off by restart");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a report never takes a run no turn was handed: the agent's settles its turn's, the job's own its one run under way", () => {
  const { store, dir, runs } = setUp();
  try {
    store.addJobNotice("j1", "queued");
    begin(store, "t1", 110);
    store.reportJobRun("j1", "ok", "done elsewhere");
    assert.equal(runs("j1").length, 2);
    assert.equal(runs("j1").filter((r) => r.outcome === "running").length, 1, "the waiting run left");
    store.reportJobRun("j1", "changed", "by the job", true);
    assert.equal(runs("j1").length, 2, "its one run taken");
    store.addJobNotice("j1", "q1");
    store.addJobNotice("j1", "q2");
    store.reportJobRun("j1", "noop", "x", true);
    assert.equal(runs("j1").length, 5, "two waiting: neither taken");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run's summary is a person's line, the Pion station's words", () => {
  assert.equal(jobRunSummaryOf("## 结论\n- [PR #12](https://x/y) 已合入。下一步...", 160), "结论");
  assert.equal(jobRunSummaryOf("  \n> Merged `ledger.md` fix. More later", 160), "Merged ledger.md fix.");
  assert.equal(jobRunSummaryOf("这是一段没有句号的很长很长的文字这是一段没有句号的很长很长的文字", 10), "这是一段没有句号的…");
  assert.equal(jobRunSummaryOf("[CI] [PR #12](https://x/y) failed", 160), "[CI] PR #12 failed");
});

test("a job's runs are counted in all, past those it keeps: 205 had, 200 kept", () => {
  const { store, dir, runs } = setUp();
  try {
    for (let i = 0; i < 205; i++) store.addJobNotice("j1", `tick ${i}`);
    assert.equal(runs("j1").length, 200);
    assert.equal(runs("j1")[0].trigger_text, "tick 204");
    assert.equal(Number((store.db.prepare("SELECT run_count FROM jobs WHERE id = 'j1'").get() as { run_count: number }).run_count), 205);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearing a chat's ended jobs takes their runs with them", () => {
  const { store, dir, runs } = setUp();
  try {
    store.addJobNotice("j1", "tick");
    store.db.prepare("UPDATE jobs SET state = 'exited', exit_code = 0, ended_at = 5 WHERE id = 'j1'").run();
    store.clearEndedJobs("live");
    assert.equal(runs("j1").length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run's post is looked for in its threads and its home thread, past a post with no words; nothing said before it was handed is its", () => {
  const { store, dir, runs } = setUp();
  try {
    for (let t = 10; t < 19; t++) {
      store.db.prepare("INSERT INTO threads(id,surface,channel,thread_ts,created_at) VALUES(?,'chat','CHAT',?,1)").run(t, String(t));
      store.db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,'live','ember',1)").run(t);
    }
    const r = store.addJobNotice("j1", "tick");
    begin(store, "t1", 110);
    store.bindJobRuns([r], "t1");
    post(store, 1, 20, "在家里说了结论。", 120);
    post(store, 1, 21, "  ", 125);
    store.endTurn("t1", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].summary, "在家里说了结论。");
    assert.equal(Number(runs("j1")[0].message_seq), 20);
    // (in at 230 while the turn from 200 runs, a post at 240 about something else, steered in at 250: noop)
    const d = store.addJobNotice("j1", "tick 2");
    begin(store, "t2", 200);
    at(store, d, 230);
    post(store, 1, 22, "别的事情。", 240);
    bindJobRuns(store.db, [d], "t2", B + 250);
    assert.equal(Number(runs("j1")[0].bound_at), B + 250);
    store.endTurn("t2", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "noop");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run steered into a turn that never read it is handed back: that turn's end settles none, the next's does", () => {
  const { store, dir, runs } = setUp();
  try {
    const r = store.addJobNotice("j1", "tick");
    begin(store, "tA", 110);
    store.bindJobRuns([r], "tA");
    store.unbindJobRuns([r], "tA");
    store.endTurn("tA", "failed", "process ended", null, null);
    assert.equal(runs("j1")[0].outcome, "running");
    assert.equal(runs("j1")[0].turn_id, null);
    begin(store, "tB", 150);
    store.bindJobRuns([r], "tB");
    store.endTurn("tB", "completed", null, "waiting", 60);
    assert.equal(runs("j1")[0].outcome, "noop");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a turn's end binds the runs whose binding was owed as of when they were handed; one handed back after its turn ended is under way again; a stop before any turn fails one handed to none", () => {
  const { store, dir, runs } = setUp();
  try {
    const owed = store.addJobNotice("j1", "owed");
    begin(store, "t1", 1000);
    post(store, 1, 30, "合入 PR #13700。", 1020);
    store.endTurn("t1", "completed", null, "waiting", 60, { bind: [{ id: owed, at: B + 1010 }] });
    const of = (id: string) => runs("j1").find((r) => r.id === id)!;
    assert.equal(of(owed).outcome, "changed", "its post after it was handed, before the turn's end");
    assert.equal(Number(of(owed).bound_at), B + 1010);
    // (handed back unread after its turn ended noop: under way again, bound to none, then the next turn's)
    const back = store.addJobNotice("j1", "back");
    begin(store, "tA", 2000);
    store.bindJobRuns([back], "tA", B + 2001);
    store.endTurn("tA", "completed", null, "waiting", 60);
    assert.equal(of(back).outcome, "noop");
    store.unbindJobRuns([back], "tA");
    assert.equal(of(back).outcome, "running");
    assert.equal(of(back).turn_id, null);
    begin(store, "tB", 3000);
    store.bindJobRuns([back], "tB", B + 3001);
    post(store, 1, 31, "这次说了。", 3010);
    store.endTurn("tB", "completed", null, "waiting", 60);
    assert.equal(of(back).outcome, "changed");
    const none = store.addJobNotice("j1", "none");
    store.stopJobRuns([none]);
    assert.equal(of(none).outcome, "failed");
    assert.equal(of(none).summary, "stopped");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run its job reported is left as it said, whatever is handed back or ends after", () => {
  const { store, dir, runs } = setUp();
  try {
    const r = store.addJobNotice("j1", "tick");
    begin(store, "tA", 110);
    store.bindJobRuns([r], "tA", B + 111);
    store.reportJobRun("j1", "failed", "CI failed");
    const of = () => runs("j1").find((x) => x.id === r)!;
    assert.equal(of().outcome, "failed");
    assert.equal(of().turn_id, "tA");
    store.unbindJobRuns([r], "tA");
    assert.equal(of().outcome, "failed");
    assert.equal(of().summary, "CI failed");
    store.endTurn("tA", "completed", null, "waiting", 60);
    begin(store, "tB", 150);
    store.bindJobRuns([r], "tB", B + 151);
    store.endTurn("tB", "completed", null, "waiting", 60);
    assert.equal(of().outcome, "failed");
    assert.equal(of().summary, "CI failed");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the rig door records a report only for its job token", async () => {
  const { store, dir, runs } = setUp();
  try {
    const door = await openRigDoor({ port: 0 }, { store } as unknown as Jobs);
    try {
      const report = (token: string) => fetch(new URL("/jobs/report", door.url), {
        method: "POST", headers: { authorization: "Bearer " + token }, body: "build passed",
      });
      assert.equal((await report("tok-1")).status, 200);
      assert.equal((await report("nobody")).status, 400);
      assert.deepEqual(runs("j1").map((r) => r.summary), ["build passed"]);
    } finally {
      await door.close(0);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

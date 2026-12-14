// What a database keeps up after its first views (src/db/maintenance.ts): the register's executor a step a turn, a step
// out of its budget cut smaller, a whole statement only in a quiet and forced only where its readers wait, a step never
// begun over a burst whose commit failed; and the logs counted a part at a time with what is written between the parts
// counted too (kept-cache.ts `countLogsStep`). pion/client-core holds the same of its own (`maint_test.pion`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { Data, dbName } from "../src/data.ts";
import { IDLE_HIDDEN_MS, IDLE_MS, Maint, type MaintDb, type MaintEvent, OPENS, type Quiet, SPEC, Size, type StepCtx, type Stepped, TRIES, type Task, WHOLE_MS, budgetOf, nextOf, specOf, wholeMay } from "../src/db/maintenance.ts";
import { type WasmDb, WasmSql, wasmCapiOf } from "../src/hosts/wasm-sql.ts";
import { LOG_CURSOR_TABLES, LOG_RECOUNT, ROOM_BACK_PAGES, VACUUM_AGAIN_MOST, VACUUM_AGAIN_OF, VACUUM_AGAIN_WEB_MOST, vacuumAgainWorthOf, VACUUM_FREE_OF, ensureFilesKept, ensureMdKept, vacuumAgainWorth, vacuumWorth } from "../src/db/schema.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";
import type { SqlBudget } from "../src/host.ts";
import { WakingHost, Wakes } from "../src/wake.ts";
import { SqlError } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { run } from "./run.ts";

const spec = (name: string) => SPEC.get(name)!;

test("a_whole_task_runs_only_in_a_quiet_is_forced_after_tries_or_opens_where_readers_wait_and_never_while_a_page_is_shown_where_none_does", () => {
  const index = spec("index");
  const vacuum = spec("room.vacuum");
  const at = (since: number, hidden = false, firstPending = false): Quiet => ({ since, hidden, firstPending });
  // (a database alone: nothing asks, at once under its budget)
  assert.equal(wholeMay(index, 0, 1, null, 0), "budget");
  // Asked a moment ago: it waits; quiet IDLE_MS, under its budget; hidden, IDLE_HIDDEN_MS.
  assert.equal(wholeMay(index, 0, 1, at(1000), 1000 + IDLE_MS - 1), "no");
  assert.equal(wholeMay(index, 0, 1, at(1000), 1000 + IDLE_MS), "budget");
  assert.equal(wholeMay(index, 0, 1, at(1000, true), 1000 + IDLE_HIDDEN_MS), "budget");
  // A first value still to go: never.
  assert.equal(wholeMay(index, 0, 1, at(0, false, true), 10 * IDLE_MS), "no");
  // Interrupted TRIES times: forced at the first short quiet.
  assert.equal(wholeMay(index, TRIES, 1, at(1000), 1000 + IDLE_HIDDEN_MS - 1), "no");
  assert.equal(wholeMay(index, TRIES, 1, at(1000), 1000 + IDLE_HIDDEN_MS), "force");
  // Left at OPENS opens: forced as soon as the first views went, whatever is asked.
  assert.equal(wholeMay(index, 0, OPENS, at(1000), 1000), "force");
  // VACUUM: never forced while a page is shown, however often interrupted or left; hidden and quiet, with no budget.
  assert.equal(wholeMay(vacuum, 99, 99, at(1000), 1000 + 10 * IDLE_MS), "budget");
  assert.equal(wholeMay(vacuum, 99, 99, at(1000), 1000 + IDLE_MS - 1), "no");
  assert.equal(wholeMay(vacuum, 99, 99, at(1000, true), 1000 + IDLE_HIDDEN_MS), "force");
  // Where the host's budget gives way (`yields`), hidden and quiet it keeps its budget: coming back interrupts it.
  assert.equal(wholeMay(vacuum, 99, 99, at(1000, true), 1000 + IDLE_HIDDEN_MS, true), "budget");
  assert.equal(wholeMay(vacuum, 99, 99, at(1000, true), 1000 + IDLE_HIDDEN_MS - 1, true), "no");
  // An index of readers (`index`) is forced natively as on the web.
  assert.equal(wholeMay(index, 0, OPENS, at(1000), 1000, true), "force");
  assert.equal(wholeMay(index, TRIES, 1, at(1000), 1000 + IDLE_HIDDEN_MS, true), "force");
});

test("a_large_log_s_index_is_never_forced_however_often_interrupted_or_left_and_natively_never_has_its_budget_taken", () => {
  const log = spec("log.index");
  assert.equal(log.force, "never");
  assert.equal(log.tier, "whole");
  assert.deepEqual(log.after, [], "after nothing: the lists never wait on it");
  const at = (since: number, hidden = false): Quiet => ({ since, hidden, firstPending: false });
  for (const name of ["log.index:entry_edit", "log.index:entry_n"]) {
    const s = specOf(name);
    assert.equal(s, log, name);
    for (const tries of [0, TRIES, 99]) {
      for (const opens of [1, OPENS, 99]) {
        const what = `${name} tries ${tries} opens ${opens}`;
        // Native (the budget gives way): a page shown and quiet IDLE_MS, or hidden and quiet IDLE_HIDDEN_MS, under it.
        assert.equal(wholeMay(s, tries, opens, at(1000), 1000 + IDLE_MS, true), "budget", `${what}: shown, quiet`);
        assert.equal(wholeMay(s, tries, opens, at(1000, true), 1000 + IDLE_HIDDEN_MS, true), "budget", `${what}: hidden, quiet`);
        assert.equal(wholeMay(s, tries, opens, at(1000, true), 1000 + 100 * IDLE_MS, true), "budget", `${what}: hidden long`);
        assert.equal(wholeMay(s, tries, opens, at(1000), 1000 + IDLE_MS - 1, true), "no", `${what}: asked`);
        assert.equal(wholeMay(s, tries, opens, at(1000), 1000, true), "no", `${what}: just after the first views`);
        // The web's worker (a short timer its budget): shown, under it; hidden and quiet, with none, lest it starve.
        assert.equal(wholeMay(s, tries, opens, at(1000), 1000 + IDLE_MS), "budget", `${what}: web shown`);
        assert.equal(wholeMay(s, tries, opens, at(1000, true), 1000 + IDLE_HIDDEN_MS), "force", `${what}: web hidden`);
        assert.equal(wholeMay(s, tries, opens, at(1000), 1000), "no", `${what}: web, just after the first views`);
      }
    }
  }
});

test("a_step_out_of_its_budget_is_halved_to_its_least_and_doubled_again_after_steps_that_held", () => {
  const s = new Size(spec("log.bytes"));
  assert.equal(s.n, 256);
  for (const n of [128, 64, 32, 16, 8, 8]) {
    s.ranOut();
    assert.equal(s.n, n);
  }
  // (stuck at its least a few times in a row: its task goes to the back)
  assert.equal(s.ranOut(), false);
  assert.equal(s.ranOut(), true);
  for (let i = 0; i < 4; i++) s.held();
  assert.equal(s.n, 16);
});

test("a_whole_task_gives_way_alone_where_the_host_sees_messages_wait_and_runs_to_a_time_where_it_does_not", () => {
  assert.deepEqual(budgetOf(true, false, true), { yield: true }, "native: nothing but a message waiting stops it");
  assert.deepEqual(budgetOf(false, false, true), { ms: WHOLE_MS }, "web: a time does");
  assert.equal(budgetOf(true, true, true), null, "forced: no budget");
  assert.equal(budgetOf(true, false, false)!.yield, true);
  assert.equal(budgetOf(false, false, false)!.yield, false);
});

test("a_task_runs_once_those_it_is_after_are_done", () => {
  const t = (name: string): Task => ({ name, step: () => ({ more: false }) });
  assert.equal(nextOf([t("slack.bot"), t("index:a"), t("chat.remake")])?.name, "index:a");
  assert.equal(nextOf([t("slack.bot"), t("chat.remake")])?.name, "chat.remake");
  assert.equal(nextOf([t("room.trim"), t("jobs.prune")])?.name, "jobs.prune");
  assert.equal(nextOf([t("room.trim")])?.name, "room.trim");
  // A large log's index waits for nothing and holds back none of what the lists wait on.
  for (const name of ["chat.derive", "chat.counts", "chat.remake", "slack.bot"]) {
    assert.equal(nextOf([t("log.index:entry_edit"), t("log.index:entry_n"), t(name)], new Set(["log.index:entry_edit", "log.index:entry_n"]))?.name, name, name);
  }
  assert.equal(nextOf([t("log.index:entry_edit"), t("index:chat_recent"), t("chat.derive")], new Set(["log.index:entry_edit"]))?.name, "index:chat_recent", "a chat index still goes first");
  assert.equal(nextOf([t("log.index:entry_edit"), t("index:thread_unread"), t("chat.derive")], new Set(["log.index:entry_edit", "index:thread_unread"])), undefined, "a small index pending holds them back");
});

/// A database for the executor alone: what it keeps of whole tasks (across "opens"), whether its burst's commit fails.
class FakeDb implements MaintDb {
  readOnly = false;
  isOpen = true;
  kept0 = new Map<string, string>();
  settled: ("clean" | "committed" | "rolledBack")[] = [];
  failing = false;
  open(): boolean {
    return this.isOpen;
  }
  settle(): "clean" | "committed" | "rolledBack" {
    const s = this.failing ? "rolledBack" : "clean";
    this.settled.push(s);
    return s;
  }
  writable(): boolean {
    return true;
  }
  ctx(n: number, budget: unknown): StepCtx {
    return { n, budget, within: <T>(fn: () => T) => ({ done: fn() }), alone: () => ({ done: 0 }) } as unknown as StepCtx;
  }
  kept(name: string) {
    const v = this.kept0.get(name);
    return v === undefined ? { n: 0, o: 0 } : (JSON.parse(v) as { n: number; o: number });
  }
  keep(name: string, k: { n: number; o: number } | null): boolean {
    if (this.failing) return false;
    if (k === null) this.kept0.delete(name);
    else this.kept0.set(name, JSON.stringify(k));
    return true;
  }
}

function executor(db: FakeDb, quiet: () => Quiet, now: () => number, yields = true) {
  const told: MaintEvent[] = [];
  const failed: [string, Error][] = [];
  const m = new Maint(db, { firstValues: () => Effect.void, turn: () => Effect.yieldNow, quiet, now, yields, told: (e) => told.push(e), failed: (t, e) => failed.push([t, e]) });
  const fiber = Effect.runFork(m.run());
  return { m, told, failed, fiber };
}

const turns = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

test("a_step_out_of_its_budget_rolls_back_and_the_next_takes_half_the_rows_until_it_holds", async () => {
  const db = new FakeDb();
  const sizes: number[] = [];
  let left = 3;
  const { m } = executor(db, () => null, () => 0);
  m.add({
    name: "log.bytes",
    step: (ctx): Stepped => {
      sizes.push(ctx.n);
      // (out of its budget twice, then each holds)
      if (sizes.length <= 2) return { preempted: { by: "yield", steps: 1000, ms: 1 } };
      return { more: --left > 0 };
    },
  });
  await run(m.until());
  assert.deepEqual(sizes, [256, 128, 64, 64, 64]);
  m.stop();
});

test("a_whole_task_waits_for_a_quiet_counts_its_interruptions_and_opens_and_is_forced_after_the_first_views_at_the_third_open_left", async () => {
  const db = new FakeDb();
  let now = 0;
  let asked = 0;
  const quiet = () => ({ since: asked, hidden: false, firstPending: false });
  const budgets: unknown[] = [];
  const index = (outcome: () => Stepped): Task => ({
    name: "index:chat_recent",
    step: (ctx) => {
      budgets.push((ctx as unknown as { budget: unknown }).budget);
      return outcome();
    },
  });
  // First open: asked all along, never a quiet: not run, one open counted.
  let e = executor(db, quiet, () => now);
  e.m.add(index(() => ({ more: false })));
  await turns();
  assert.deepEqual(budgets, []);
  assert.deepEqual(db.kept("index:chat_recent"), { n: 0, o: 1 });
  // A quiet: run under its budget, interrupted (the person came back), counted.
  now = IDLE_MS;
  e.m.wake();
  e.m.stop();
  e = executor(db, quiet, () => now);
  e.m.add(index(() => ({ preempted: { by: "yield", steps: 5000, ms: 3 } })));
  await turns();
  assert.equal(budgets.length >= 1, true);
  assert.notEqual(budgets[0], null, "under a budget");
  assert.equal(db.kept("index:chat_recent").o, 2);
  e.m.stop();
  // Third open, never a quiet again: forced at once after the first views, with no budget, and told so.
  budgets.length = 0;
  asked = now = 10 * IDLE_MS;
  e = executor(db, quiet, () => now);
  e.m.add(index(() => ({ more: false })));
  await run(e.m.until());
  assert.deepEqual(budgets, [null], "no budget");
  assert.equal(e.told.at(-1)?.forced, true);
  assert.equal(e.told.at(-1)?.outcome, "done");
  assert.equal(db.kept0.has("task index:chat_recent") || db.kept0.has("index:chat_recent"), false, "nothing kept once done");
  e.m.stop();
});

test("vacuum_is_never_run_without_a_budget_while_a_page_is_shown_however_many_opens", async () => {
  const db = new FakeDb();
  let now = 0;
  const shown: Quiet = { since: 0, hidden: false, firstPending: false };
  const ran: unknown[] = [];
  for (let open = 0; open < 6; open++) {
    now = open * 1000;
    const quiet = () => ({ ...shown, since: now });
    const e = executor(db, quiet, () => now);
    e.m.add({ name: "room.vacuum", step: (ctx) => (ran.push((ctx as unknown as { budget: unknown }).budget), { more: false }) });
    await turns();
    e.m.stop();
  }
  assert.equal(ran.length, 0, "asked all along: never run");
  // Hidden and quiet IDLE_HIDDEN_MS: natively under a budget that gives way alone (coming back interrupts it); on the
  // web with none (put away or killed, SQLite rolls it back).
  now = 100_000;
  for (const yields of [true, false]) {
    const e = executor(db, () => ({ since: now - IDLE_HIDDEN_MS, hidden: true, firstPending: false }), () => now, yields);
    e.m.add({ name: "room.vacuum", step: (ctx) => (ran.push((ctx as unknown as { budget: unknown }).budget), { more: false }) });
    await run(e.m.until());
    assert.equal(e.told.at(-1)?.forced, !yields);
    e.m.stop();
  }
  assert.deepEqual(ran, [{ yield: true }, null]);
});

/// A database whose steps run on real SQLite, a step a transaction of its own: one under a budget that gives way while
/// the app's messages wait (`waiting`, as the native shell sees them: `client/shell/src/sql_meter.rs`) is rolled back as
/// the shell rolls it back, whatever it wrote; one with no budget runs to its end however long (`forced` counts them).
class RealStepDb extends FakeDb {
  readonly sql = new DatabaseSync(":memory:");
  waiting = false;
  forced = 0;
  rolledBack = 0;
  override ctx(n: number, budget: SqlBudget | null): StepCtx {
    const run = <T>(fn: () => T) => {
      if (budget === null) this.forced++;
      this.sql.exec("BEGIN IMMEDIATE");
      const done = fn();
      if (budget !== null && budget.yield === true && this.waiting) {
        this.sql.exec("ROLLBACK");
        this.rolledBack++;
        return { preempted: { by: "yield" as const, steps: 1000, ms: 1 } };
      }
      this.sql.exec("COMMIT");
      return { done };
    };
    const alone = (q: string) => {
      if (budget === null) this.forced++;
      if (budget !== null && budget.yield === true && this.waiting) return (this.rolledBack++, { preempted: { by: "yield" as const, steps: 1000, ms: 1 } });
      this.sql.exec(q);
      return { done: 0 };
    };
    return { n, budget, within: run, alone } as unknown as StepCtx;
  }
  has(name: string): boolean {
    return this.sql.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").all(name).length > 0;
  }
}

test("natively_a_large_log_s_index_interrupted_again_and_again_across_opens_is_never_forced_gives_way_shown_or_hidden_and_is_made_once_nothing_waits", async () => {
  const db = new RealStepDb();
  db.sql.exec("CREATE TABLE entry (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, edit INTEGER, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID");
  db.sql.exec("WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 3000) INSERT INTO entry SELECT 'w/a', 1, i, i % 7, '{}' FROM r");
  const index = (name: string, cols: string): Task => ({
    name: `log.index:${name}`,
    step: (ctx) => {
      const w = ctx.within(() => db.sql.exec(`CREATE INDEX IF NOT EXISTS ${name} ON entry (${cols})`));
      return "done" in w ? { more: false } : w;
    },
  });
  let now = 1_000_000;
  let asked = now;
  let hidden = false;
  const quiet = () => ({ since: asked, hidden, firstPending: false });
  db.waiting = true;
  const told: MaintEvent[] = [];
  // Four cold opens, each tried in quiets shown and hidden, someone coming back between: the app's messages wait each
  // time, so each try gives way and is rolled back, never forced, however many before.
  for (let open = 1; open <= 4; open++) {
    const e = executor(db, quiet, () => now);
    e.m.add(index("entry_edit", "station, thread, edit"));
    e.m.add(index("entry_n", "station, n"));
    for (const h of [false, true, false, true]) {
      hidden = h;
      asked = now;
      now += h ? IDLE_HIDDEN_MS : IDLE_MS;
      e.m.wake();
      await turns();
      assert.equal(e.m.has("log.index:entry_edit"), true, `open ${open}: still pending`);
    }
    told.push(...e.told);
    e.m.stop();
  }
  assert.equal(db.forced, 0, "never run with no budget");
  assert.ok(told.length >= 16, `interrupted each quiet: ${told.length}`);
  assert.ok(told.every((t) => t.outcome === "preempted" && !t.forced), JSON.stringify(told));
  assert.ok(told.filter((t) => t.task === "log.index:entry_edit").length >= 3 * 4, "entry_edit interrupted 3 times and more an open");
  assert.equal(db.rolledBack, told.length, "every try rolled back");
  assert.equal(db.has("entry_edit") || db.has("entry_n"), false, "nothing of them kept");
  assert.deepEqual([...db.kept0.keys()], [], "nothing of them in the register");
  // Nothing waiting, hidden and quiet: made in one step each, under a budget.
  db.waiting = false;
  const e = executor(db, quiet, () => now);
  e.m.add(index("entry_edit", "station, thread, edit"));
  e.m.add(index("entry_n", "station, n"));
  hidden = true;
  asked = now;
  now += IDLE_HIDDEN_MS;
  e.m.wake();
  await run(e.m.until());
  assert.deepEqual(e.told.map((t) => [t.task, t.outcome, t.forced, t.steps]), [["log.index:entry_edit", "done", false, 1], ["log.index:entry_n", "done", false, 1]]);
  assert.equal(db.has("entry_edit") && db.has("entry_n"), true);
  assert.equal(db.forced, 0);
  e.m.stop();
});

test("natively_vacuum_hidden_and_quiet_gives_way_while_the_app_s_messages_wait_and_is_made_once_none_does", async () => {
  const db = new RealStepDb();
  db.sql.exec("CREATE TABLE pad (x); WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 400) INSERT INTO pad SELECT zeroblob(4096) FROM r; DROP TABLE pad");
  const pages = () => (db.sql.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
  const before = pages();
  let now = 1_000_000;
  let asked = now;
  const quiet = () => ({ since: asked, hidden: true, firstPending: false });
  db.waiting = true;
  const e = executor(db, quiet, () => now);
  e.m.add({ name: "room.vacuum", step: (ctx) => {
    const w = ctx.alone("VACUUM");
    return "done" in w ? { more: false } : w;
  } });
  for (let i = 0; i < 4; i++) {
    asked = now;
    now += IDLE_HIDDEN_MS;
    e.m.wake();
    await turns();
  }
  assert.equal(db.forced, 0, "never with no budget");
  assert.ok(e.told.length >= 4 && e.told.every((t) => t.task === "room.vacuum" && t.outcome === "preempted" && !t.forced), JSON.stringify(e.told));
  assert.equal(pages(), before, "not rewritten");
  db.waiting = false;
  asked = now;
  now += IDLE_HIDDEN_MS;
  e.m.wake();
  await run(e.m.until());
  assert.deepEqual([e.told.at(-1)?.outcome, e.told.at(-1)?.forced], ["done", false]);
  assert.ok(pages() < before, `rewritten: ${pages()} of ${before}`);
  e.m.stop();
});

test("a_step_that_throws_is_told_failed_by_its_kind_reported_only_where_not_what_the_device_is_in_and_its_task_keeps_its_opens", async () => {
  const db = new FakeDb();
  db.kept0.set("index:chat_recent", JSON.stringify({ n: 0, o: 1 }));
  const { m, told, failed } = executor(db, () => null, () => 0);
  let left = 3;
  const throws = (kind: string) => () => {
    throw Object.assign(new Error(`${kind}: some words`), { kind });
  };
  m.add({ name: "log.bytes", step: () => ({ more: --left > 0 }) });
  m.add({ name: "slack.bot", step: throws("full") });
  m.add({ name: "index:chat_recent", step: throws("corrupt") });
  await run(m.until());
  assert.deepEqual(told.map((e) => [e.task, e.steps, e.outcome, e.kind ?? null]).sort(), [["index:chat_recent", 1, "failed", "corrupt"], ["log.bytes", 3, "done", null], ["slack.bot", 1, "failed", "full"]]);
  assert.deepEqual(failed.map(([t]) => t), ["index:chat_recent"], "only what is not the device's state goes to the host's error tracking: no room, busy are told alone");
  assert.equal(m.has("slack.bot"), false, "not tried again this open");
  assert.deepEqual(db.kept("index:chat_recent"), { n: 0, o: 2 }, "a whole task that failed keeps its opens: the third still forces it");
  m.stop();
});

test("a_host_whose_sql_runs_no_budgets_runs_the_steps_unbudgeted_and_says_so_once_an_open", async () => {
  const host = new FakeHost();
  const reports: string[] = [];
  (host as unknown as { report: (e: Error) => void }).report = (e) => reports.push(e.message);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  // (a WASM build without the kernel's exports: every budgeted ask refused so)
  (sql as unknown as { step: unknown }).step = () => ({ refused: "no_budgets" });
  (sql as unknown as { runWithin: unknown }).runWithin = () => ({ refused: "no_budgets" });
  host.openDbHook = () => sql;
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.putItems("transcript", "w/a", "k1", Array.from({ length: 30 }, (_, i) => [i, { i }] as [number, { i: number }]));
  await run(data.written);
  sql.exec("DELETE FROM log_bytes; DELETE FROM log_bytes_done");
  await run(data.logsCounted());
  assert.deepEqual(sql.all("SELECT id, bytes > 0 FROM log_bytes WHERE tbl = 'transcript'"), [["k1", 1]], "counted all the same");
  assert.equal(reports.filter((r) => r.includes("no budgets")).length, 1, `told once: ${reports.join("; ")}`);
  runner.shutdown();
});

test("a_budgeted_step_that_throws_after_writing_leaves_nothing_of_it_read_in_memory", async () => {
  const host = new FakeHost();
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  // A host's step whose COMMIT fails as the transcripts are found counted whole: rolled back, then thrown, as the
  // hosts do (wasm-sql.ts `step`).
  let fail = false;
  let threw = 0;
  (sql as unknown as { step: unknown }).step = <T>(_b: unknown, fn: () => T) => {
    sql.exec("BEGIN IMMEDIATE");
    const v = fn();
    if (fail && sql.all("SELECT 1 FROM log_bytes_done WHERE tbl = 'transcript' AND station = ''").length > 0) {
      fail = false;
      threw++;
      sql.exec("ROLLBACK");
      throw new SqlError("database disk image is malformed", "corrupt");
    }
    sql.exec("COMMIT");
    return { done: v };
  };
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.putItems("transcript", "w/a", "k1", [[0, { a: "x" }]]);
  await run(data.written);
  sql.exec("DELETE FROM log_bytes; DELETE FROM log_bytes_done");
  const db = data.db("s1")!;
  fail = true;
  const step = () => db.logBytesTask()?.step(db.maintCtx(256, { yield: true }));
  for (let i = 0; i < 10 && threw === 0; i++) {
    try {
      step();
    } catch {
      // (the one that failed)
    }
  }
  assert.equal(threw, 1);
  assert.deepEqual(sql.all("SELECT count(*) FROM log_bytes_done WHERE tbl = 'transcript' AND station = ''"), [[0]], "nothing of it kept");
  assert.equal(db.transcriptsCounted(), false, "and nothing of it read as kept");
  for (let i = 0; i < 10 && !db.transcriptsCounted(); i++) step();
  assert.equal(db.transcriptsCounted(), true, "counted once it commits");
  runner.shutdown();
});

test("no_step_begins_over_a_burst_whose_commit_failed_and_the_executor_goes_on_once_woken", async () => {
  const db = new FakeDb();
  db.failing = true;
  let steps = 0;
  const { m } = executor(db, () => null, () => 0);
  m.add({ name: "jobs.prune", step: () => (steps++, { more: false }) });
  await turns();
  assert.equal(steps, 0, "a burst rolled back: no step");
  assert.ok(db.settled.includes("rolledBack"));
  db.failing = false;
  m.wake();
  await run(m.until());
  assert.equal(steps, 1);
  m.stop();
});

/// A file's database whose COMMIT fails while `failing` (no room as it is committed).
class FullAtCommit extends NodeSql {
  failing = false;
  /// The next this many COMMITs fail, the rest go.
  failNext = 0;
  readonly execs: string[] = [];
  override exec(q: string): void {
    this.execs.push(q.trim());
    if (/^COMMIT\b/.test(q) && (this.failing || this.failNext > 0)) {
      if (this.failNext > 0) this.failNext--;
      throw new SqlError("database or disk is full", "full");
    }
    super.exec(q);
  }
}

test("settle_says_rolled_back_where_the_bursts_commit_failed_though_the_devices_own_writes_were_written_again", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new FullAtCommit(new DatabaseSync(":memory:"), true);
  host.openDbHook = (name) => (name === dbName("s1") ? sql : null);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  await run(data.maintained);
  const db = data.db("s1")!;
  assert.equal(db.settle(), "clean");
  // A station's cursor written in a burst that may wait, and the device's own write (`PRECIOUS`) with it.
  db.soon(60_000, () => db.setMeta("cursor", "1"));
  data.putLocal("outbox", "w/a", "7", [{ id: "o1", text: "sent here", at: 1, state: "sending", uploads: [] }]);
  const outbox = () => Number(sql.all("SELECT count(*) FROM outbox")[0]?.[0]);
  // Only the burst's COMMIT fails: the device's own write is written again in a transaction of its own, which goes.
  sql.failNext = 1;
  const from = sql.execs.length;
  assert.equal(db.settle(), "rolledBack");
  assert.deepEqual(sql.execs.slice(from), ["COMMIT", "ROLLBACK", "BEGIN IMMEDIATE", "COMMIT"], "the burst's COMMIT failed, the device's own written again");
  assert.equal(outbox(), 1, "the device's own write written again");
  assert.equal(db.meta("cursor"), null, "the burst's cursor let go of with it");
  assert.equal(db.settle(), "clean");
  // Its whole failing: rolled back as well, nothing of the cursor kept.
  db.soon(60_000, () => db.setMeta("cursor", "2"));
  sql.failing = true;
  assert.equal(db.settle(), "rolledBack");
  sql.failing = false;
  assert.equal(db.meta("cursor"), null);
  runner.shutdown();
});

test("the_logs_are_counted_a_part_of_a_station_at_a_time_with_what_is_written_between_the_parts_counted", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  for (const st of ["w/a", "w/b"]) {
    for (let t = 1; t <= 3; t++) data.putItems("entry", st, String(t), Array.from({ length: 4 }, (_, i) => [i + 1, { text: "x".repeat(10 * (i + t)) }]));
    data.putItems("transcript", st, "k", Array.from({ length: 5 }, (_, i) => [i, { a: "y".repeat(7 * i) }]));
  }
  await run(data.written);
  await run(data.maintained);
  sql.exec("DELETE FROM log_bytes; DELETE FROM log_bytes_done");
  const db = data.db("s1")!;
  const task = db.logBytesTask()!;
  const sums = () => [
    ...sql.all("SELECT 'entry', station, thread, sum(length(json)) FROM entry GROUP BY station, thread"),
    ...sql.all("SELECT 'transcript', station, session, sum(length(json)) FROM transcript GROUP BY station, session"),
  ].map((r) => r.join(" ")).sort();
  const kept = () => sql.all("SELECT tbl, station, id, bytes FROM log_bytes").map((r) => r.join(" ")).sort();
  let steps = 0;
  let cursorSeen = false;
  for (;;) {
    const s = task.step(db.maintCtx(3, null));
    assert.ok("more" in s);
    steps++;
    cursorSeen ||= sql.all("SELECT 1 FROM sqlite_master WHERE name = 'pc_log_count_entry_put'").length > 0;
    // (written between two parts: before the cursor, after it, a station not begun, a log let go of)
    if (steps === 2) {
      data.putItems("entry", "w/a", "1", [[1, { text: "z".repeat(99) }]]);
      data.putItems("entry", "w/a", "3", [[9, { text: "later" }]]);
      data.putItems("entry", "w/c", "1", [[1, { text: "new station" }]]);
      data.forgetLog("entry", "w/b", "2");
      await run(data.written);
    }
    if (!(s as { more: boolean }).more) break;
    assert.ok(steps < 100, "counting ends");
  }
  assert.ok(cursorSeen, "a station counted in parts, its triggers standing meanwhile");
  assert.ok(steps > 6);
  assert.deepEqual(kept(), sums());
  assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE name LIKE 'pc_log_count_%'"), [], "its triggers let go of once whole");
  assert.deepEqual(sql.all("SELECT tbl FROM log_bytes_done WHERE station = '' ORDER BY tbl").map((r) => r[0]), ["entry", "entry_preview", "transcript"]);
  runner.shutdown();
});

test("the_core_s_own_host_wrapped_as_the_core_wraps_it_tells_the_executor_its_budgets_give_way_and_a_real_step_runs_under_one", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const capi = wasmCapiOf(sqlite3);
  const inner = new FakeHost() as FakeHost & { sqlYields?: boolean };
  // (the native shell's word: a budget that gives way does, host-of.ts `sqlYields`)
  Object.defineProperty(inner, "sqlYields", { value: true });
  const host = new WakingHost(inner, new Wakes());
  assert.equal(host.sqlYields, true, "carried by the wrapper the core runs on");
  const wasm = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, capi, new SqlMeter());
  const steps: SqlBudget[] = [];
  const step = wasm.step.bind(wasm);
  wasm.step = <T>(budget: SqlBudget, fn: () => T) => (steps.push(budget), step(budget, fn));
  inner.openDbHook = () => wasm;
  const runner = new Runner(inner.time.clock);
  const data = new Data(host as never, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.putItems("entry", "w/a", "1", [[1, { text: "x" }]]);
  await run(data.written);
  await run(data.maintained);
  // An index left to after the first views, as an older schema leaves it.
  wasm.exec("DROP INDEX entry_n");
  steps.length = 0;
  const again = new Data(host as never, runner, { owner: () => "s1" });
  await run(again.open(["s1"]));
  await run(again.logNumbersEnsured);
  assert.equal(wasm.all("SELECT 1 FROM sqlite_master WHERE name = 'entry_n'").length, 1, "made");
  assert.ok(steps.some((b) => b.yield === true && b.ms === undefined && b.steps === undefined), `made in a step that gives way alone: ${JSON.stringify(steps)}`);
  runner.shutdown();
});

test("a_whole_task_interrupted_is_not_tried_again_in_that_quiet_only_after_someone_came_back_or_a_page_shows_or_hides_and_its_tries_go_on_across_opens", async () => {
  const db = new FakeDb();
  let now = 100_000;
  let asked = 0;
  let hidden = false;
  const quiet = () => ({ since: asked, hidden, firstPending: false });
  const budgets: unknown[] = [];
  // (out of its budget while it has one; forced, it runs to its end)
  const index = (): Task => ({
    name: "index:chat_recent",
    step: (ctx) => {
      const b = (ctx as unknown as { budget: unknown }).budget;
      budgets.push(b);
      return b === null ? { more: false } : { preempted: { by: "yield", steps: 1000, ms: 1 } };
    },
  });
  let e = executor(db, quiet, () => now);
  e.m.add(index());
  await turns();
  assert.equal(budgets.length, 1, "interrupted once in this quiet, not again");
  assert.equal(db.kept("index:chat_recent").n, 1);
  // Woken in the same quiet: not tried.
  e.m.wake();
  await turns();
  assert.equal(budgets.length, 1);
  // A page hidden: a quiet of its own, tried again (hidden: IDLE_HIDDEN_MS is long enough).
  hidden = true;
  e.m.wake();
  await turns();
  assert.equal(budgets.length, 2);
  assert.equal(db.kept("index:chat_recent").n, 2);
  e.m.stop();
  // Opened again: its tries go on. Someone came back, then quiet again: interrupted a third time, and so forced at once
  // in that quiet (five seconds and more of it), with no budget.
  budgets.length = 0;
  hidden = false;
  asked = now;
  now += IDLE_MS;
  e = executor(db, quiet, () => now);
  e.m.add(index());
  await run(e.m.until());
  assert.equal(budgets.length, 2);
  assert.notEqual(budgets[0], null, "the third try under its budget");
  assert.equal(budgets[1], null, "then forced");
  assert.equal(e.told.at(-1)?.forced, true);
  e.m.stop();
});

test("a_whole_task_s_open_is_counted_only_after_the_burst_is_settled_and_where_it_cannot_be_written_nothing_runs", async () => {
  const db = new FakeDb();
  db.failing = true;
  let steps = 0;
  const { m } = executor(db, () => null, () => 0);
  m.add({ name: "index:chat_recent", step: () => (steps++, { more: false }) });
  await turns();
  assert.equal(steps, 0, "a burst rolled back: neither counted nor run");
  assert.equal(db.kept0.size, 0, "nothing of it kept");
  db.failing = false;
  m.wake();
  await run(m.until());
  assert.equal(steps, 1);
  m.stop();
});

test("the_file_is_rewritten_only_where_what_is_free_is_worth_it_a_quarter_of_its_pages_or_64_MB", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  sql.exec("CREATE TABLE kept (x); INSERT INTO kept SELECT zeroblob(4096) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) SELECT i FROM n)");
  assert.equal(vacuumWorth(sql), false, "nothing free");
  sql.exec("CREATE TABLE pad (x); INSERT INTO pad SELECT zeroblob(4096) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40) SELECT i FROM n); DROP TABLE pad");
  const pages = () => Number(sql.all("PRAGMA page_count")[0]?.[0]);
  const free = () => Number(sql.all("PRAGMA freelist_count")[0]?.[0]);
  assert.ok(free() > 0 && free() * VACUUM_FREE_OF < pages(), `${free()} of ${pages()}`);
  assert.equal(vacuumWorth(sql), false, "a tenth free: not worth it");
  sql.exec("DELETE FROM kept WHERE rowid <= 200");
  assert.ok(free() * VACUUM_FREE_OF >= pages(), `${free()} of ${pages()}`);
  assert.equal(vacuumWorth(sql), true, "a quarter free");
});

test("A3_a_burst_waiting_on_its_commit_is_settled_before_a_step_and_the_step_out_of_its_budget_rolls_back_only_its_own", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const capi = wasmCapiOf(sqlite3);
  assert.ok(capi !== undefined, "the WASM build's C API, as the kernel reads it");
  const host = new FakeHost();
  const raw = new sqlite3.oo1.DB(":memory:") as unknown as WasmDb & { pointer: number };
  const wasm = new WasmSql(raw, capi, new SqlMeter());
  const inTx = () => !capi.autocommit(raw.pointer);
  host.openDbHook = () => wasm;
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.putItems("entry", "w/a", "1", Array.from({ length: 400 }, (_, i) => [i + 1, { text: `${i}` }] as [number, { text: string }]));
  await run(data.written);
  await run(data.maintained);
  wasm.exec("DROP INDEX entry_n");
  // The first step of the next open out of a budget of a few steps (as the native shell interrupts one), the rest as
  // the executor asks.
  const results: string[] = [];
  const step = wasm.step.bind(wasm);
  wasm.step = <T>(budget: SqlBudget, fn: () => T) => {
    const w = step(results.length === 0 ? { steps: 50 } : budget, fn);
    results.push(Object.keys(w)[0]!);
    return w;
  };
  const again = new Data(host, runner, { owner: () => "s1" });
  await run(again.open(["s1"]));
  // A station's cursor written in a burst whose commit waits, before the executor's first step.
  const db = again.db("s1")!;
  db.soon(60_000, () => db.setMeta("cursor w/a", "9"));
  assert.equal(inTx(), true, "the burst open");
  await run(again.logNumbersEnsured);
  assert.equal(results[0], "preempted", `the first step out of its budget: ${results.join(", ")}`);
  assert.ok(results.includes("done"), "made after");
  assert.equal(wasm.all("SELECT 1 FROM sqlite_master WHERE name = 'entry_n'").length, 1);
  assert.equal(inTx(), false);
  assert.deepEqual(wasm.all("SELECT value FROM meta WHERE key = 'cursor w/a'"), [["9"]], "the burst committed before the step, kept through its rollback");
  // Not settled first: the kernel refuses the step, never runs it on the burst's transaction.
  db.soon(60_000, () => db.setMeta("cursor w/a", "10"));
  assert.deepEqual(step({ yield: true }, () => wasm.run("INSERT INTO meta (key, value) VALUES ('step', '1')")), { refused: "in_transaction" });
  assert.deepEqual(wasm.all("SELECT value FROM meta WHERE key = 'cursor w/a'"), [["10"]], "the burst's write as it was");
  db.settle();
  runner.shutdown();
});

test("every table with a BEFORE INSERT trigger in an account's database made whole is one LOG_CURSOR_TABLES counts", async () => {
  // (an insert into one that skips a row already there runs that trigger alone: scripts/counted-writes.ts holds the
  // writes into those LOG_CURSOR_TABLES lists, so a table given one stays out of that check no more)
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  data.putItems("entry", "w/a", "1", [[1, { text: "x" }]]);
  await run(data.written);
  await run(data.maintained);
  // (the tables made as their first row comes too)
  ensureMdKept(sql, true);
  ensureFilesKept(sql);
  const tables = sql.all("SELECT DISTINCT tbl_name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%BEFORE INSERT%' ORDER BY tbl_name").map((r) => r[0]);
  assert.deepEqual(tables, LOG_CURSOR_TABLES.map(([t]) => t).sort());
  runner.shutdown();
});

test("the_logs_counts_are_made_again_once_as_they_are_first_read_where_former_records_were_put_and_only_marked_elsewhere", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  for (const st of ["w/a", "w/b"]) {
    for (let t = 1; t <= 3; t++) data.putItems("entry", st, String(t), Array.from({ length: 4 }, (_, i) => [i + 1, { text: "x".repeat(10 * (i + t)) }]));
    data.putItems("transcript", st, "k", Array.from({ length: 5 }, (_, i) => [i, { a: "y".repeat(7 * i) }]));
    data.mdStore(st, "t:1")!.put("1.1.a", '{"b":1}');
  }
  data.flushMd();
  await run(data.written);
  await run(data.maintained);
  const sums = () => [
    ...sql.all("SELECT 'entry', station, thread, sum(length(json)) FROM entry GROUP BY station, thread"),
    ...sql.all("SELECT 'transcript', station, session, sum(length(json)) FROM transcript GROUP BY station, session"),
    ...sql.all("SELECT 'md_kept', station, of, sum(size) FROM md_kept GROUP BY station, of"),
  ].map((r) => r.join(" ")).sort();
  const kept = () => sql.all("SELECT tbl, station, id, bytes FROM log_bytes").map((r) => r.join(" ")).sort();
  const marked = () => sql.all("SELECT value FROM meta WHERE key = ?", [LOG_RECOUNT]).map((r) => r[0]);
  assert.deepEqual(marked(), [], "nothing looked at as the database opened or kept up");
  // A database no former records were put in: marked, its counts as they were (here short, and kept so).
  await run(data.logsCounted());
  assert.deepEqual(kept(), sums());
  assert.deepEqual(marked(), ["done"]);
  sql.exec("UPDATE log_bytes SET bytes = bytes - 5 WHERE tbl = 'entry' AND station = 'w/a' AND id = '1'");
  const short = kept();
  sql.exec(`DELETE FROM meta WHERE key = '${LOG_RECOUNT}'`);
  await run(data.logsCounted());
  assert.deepEqual(kept(), short, "only marked: none of this core's writes keeps a count short");
  // One an older pion core put its former records in (`formerRows`), the counts left short and below 0: let go of and
  // counted anew, `cache.usage` answered only after.
  sql.exec(`DELETE FROM meta WHERE key = '${LOG_RECOUNT}'`);
  sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('formerRows', '1')");
  sql.exec("UPDATE log_bytes SET bytes = -40 WHERE tbl = 'transcript' AND station = 'w/b'");
  sql.exec("UPDATE log_bytes SET bytes = bytes - 10 WHERE tbl = 'md_kept' AND station = 'w/a'");
  await run(data.logsCounted());
  assert.deepEqual(kept(), sums(), "counted to their rows");
  assert.deepEqual(sql.all("SELECT tbl FROM log_bytes_done WHERE station = '' ORDER BY tbl").map((r) => r[0]), ["entry", "entry_preview", "md_kept", "transcript"]);
  assert.deepEqual(marked(), ["done"]);
  // Once: short again after, the mark kept, nothing counted again.
  sql.exec("UPDATE log_bytes SET bytes = bytes - 5 WHERE tbl = 'entry' AND station = 'w/b' AND id = '2'");
  const after = kept();
  await run(data.logsCounted());
  assert.deepEqual(kept(), after, "made again once alone");
  runner.shutdown();
});

/// An account's database as `cache.clearAll` leaves one: kept its free pages at its end (`room.vacuum` ran once), most
/// of it free now (`free` MB let go of beside `kept` MB in use).
async function roomLeft(kept: number, free: number, compact = true) {
  const host = new FakeHost();
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = () => sql;
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  // (what the open asks done first, its first rewrite among it: nothing free to give back yet)
  await run(data.maintained);
  if (compact) sql.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM");
  const fill = (table: string, mb: number) => sql.exec(`CREATE TABLE ${table} (x); INSERT INTO ${table} SELECT zeroblob(1000000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${mb}) SELECT i FROM n)`);
  if (kept > 0) fill("kept_mb", kept);
  fill("gone_mb", free);
  sql.exec("DROP TABLE gone_mb");
  return { sql, runner, data, db: data.of("w/a")! };
}

const freePages = (sql: NodeSql) => Number(sql.all("PRAGMA freelist_count")[0]?.[0]);

test("a_database_made_new_keeps_its_free_pages_at_its_end_from_its_first_page_and_one_made_before_opens_as_it_was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-room-made-"));
  const opened = async (sql: NodeSql) => {
    const host = new FakeHost();
    host.openDbHook = () => sql;
    const runner = new Runner(host.time.clock);
    const data = new Data(host, runner, { owner: () => "s1" });
    await run(data.open(["s1"]));
    return { runner, db: data.of("w/a")! };
  };
  try {
    // New: INCREMENTAL before WAL wrote its first page, so no first rewrite is ever asked.
    const fresh = NodeSql.file(join(dir, "fresh.db"));
    assert.equal(Number(fresh.all("PRAGMA auto_vacuum")[0]?.[0]), 2);
    assert.equal(String(fresh.all("PRAGMA journal_mode")[0]?.[0]), "wal");
    const made = await opened(fresh);
    assert.equal(Number(fresh.all("PRAGMA auto_vacuum")[0]?.[0]), 2, "kept so once its tables are made");
    assert.equal(made.db.vacuumTask(), null, "no first room.vacuum");
    made.runner.shutdown();
    // Made before (NONE, in WAL), some of it free: opened as it was, nothing rewritten, its first rewrite still asked.
    const path = join(dir, "old.db");
    const before = new DatabaseSync(path);
    before.exec("PRAGMA journal_mode = WAL; CREATE TABLE kept (x); CREATE TABLE gone (x); INSERT INTO gone SELECT zeroblob(4000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 64) SELECT i FROM n); DROP TABLE gone");
    const free = Number((before.prepare("PRAGMA freelist_count").get() as Record<string, unknown>).freelist_count);
    before.close();
    assert.ok(free > 0);
    const old = NodeSql.file(path);
    assert.equal(Number(old.all("PRAGMA auto_vacuum")[0]?.[0]), 0, "kept NONE");
    assert.equal(freePages(old), free, "nothing rewritten");
    const reopened = await opened(old);
    assert.equal(Number(old.all("PRAGMA auto_vacuum")[0]?.[0]), 0);
    assert.notEqual(reopened.db.vacuumTask(), null, "room.vacuum still rewrites it once");
    reopened.runner.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a_database_kept_compact_is_rewritten_again_only_where_most_of_it_is_free_and_on_the_web_what_it_uses_is_small", async () => {
  const MB = 1024 * 1024;
  assert.deepEqual([VACUUM_AGAIN_OF, VACUUM_AGAIN_WEB_MOST, VACUUM_AGAIN_MOST], [4, 32 * MB, 256 * MB], "maintenance.json");
  // Natively too what it uses is bounded (SQLite copies it in memory there as well: client/shell/src/sql.rs), at 256 MB:
  // 300 MB in use beside 1.5 GB free is cut off a part at a time instead, by the pages alone.
  const page = 4096;
  const pages = (mb: number) => (mb * MB) / page;
  assert.equal(vacuumAgainWorthOf(pages(1500), page, pages(300), false), false, "native: over what it may rewrite in memory");
  assert.equal(vacuumAgainWorthOf(pages(1500), page, pages(250), false), true, "native: within it");
  assert.equal(vacuumAgainWorthOf(pages(1500), page, pages(40), true), false, "web: over its own");
  // 70 MB free beside 1 MB in use: rewritten, on the web too.
  const small = await roomLeft(1, 70);
  assert.equal(vacuumAgainWorth(small.sql, true), true);
  assert.ok(small.db.roomAgainTask(true) !== null);
  // A database never rewritten keeps the first rewrite's own test (`vacuumWorth`): never this one.
  const first = new NodeSql(new DatabaseSync(":memory:"), true);
  first.exec("CREATE TABLE kept (x); INSERT INTO kept SELECT zeroblob(1000000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 70) SELECT i FROM n); DELETE FROM kept");
  assert.equal(vacuumAgainWorth(first, false), false, "not kept compact: room.vacuum's first rewrite decides");
  small.runner.shutdown();
  // Free past 64 MB but not four times what is in use: its free pages cut off a part at a time instead.
  const half = await roomLeft(20, 70);
  assert.equal(vacuumAgainWorth(half.sql, false), false, "not most of it free");
  assert.equal(half.db.roomAgainTask(false), null);
  half.runner.shutdown();
  // Most of it free, what it uses over 32 MB: rewritten natively, not on the web (its worker rewrites in memory).
  const large = await roomLeft(34, 140);
  assert.equal(vacuumAgainWorth(large.sql, false), true, "native");
  assert.equal(vacuumAgainWorth(large.sql, true), false, "web: over what it may rewrite in memory");
  assert.equal(large.db.roomAgainTask(true), null);
  large.runner.shutdown();
  // Less than 64 MB free: not worth a rewrite.
  const little = await roomLeft(0, 30);
  assert.equal(vacuumAgainWorth(little.sql, true), false);
  little.runner.shutdown();
});

test("the_rewrite_again_interrupted_once_is_let_go_of_and_the_free_pages_are_cut_off_after_it_in_the_same_quiet", async () => {
  for (const interrupted of [false, true]) {
    const { sql, runner, db } = await roomLeft(1, 70);
    const ran: string[] = [];
    const fake = new FakeDb();
    fake.ctx = (n: number) => ({
      n,
      within: <T>(fn: () => T) => ({ done: fn() }),
      alone: (statement: string) => {
        ran.push(statement);
        if (interrupted) return { preempted: { by: "yield" as const, steps: 1000, ms: 1 } };
        sql.exec(statement);
        return { done: 0 };
      },
    }) as unknown as StepCtx;
    const now = 100_000;
    const e = executor(fake, () => ({ since: now - IDLE_MS, hidden: false, firstPending: false }), () => now);
    e.m.add(db.roomAgainTask(true));
    e.m.add(db.trimTask(ROOM_BACK_PAGES));
    await run(e.m.until());
    assert.deepEqual(ran, ["VACUUM"], "tried once");
    assert.deepEqual(e.told.map((t) => [t.task, t.outcome]), interrupted ? [["room.vacuum", "refused"], ["room.trim", "done"]] : [["room.vacuum", "done"], ["room.trim", "done"]], interrupted ? "let go of: room.trim not held back" : "rewritten");
    assert.equal(freePages(sql), 0, "every free page given back");
    assert.equal(e.m.has("room.vacuum"), false, "nothing left pending");
    e.m.stop();
    runner.shutdown();
  }
});

test("a_database_never_rewritten_is_rewritten_a_first_time_after_every_chat_is_let_go_of_by_the_same_test_and_never_after_one", async () => {
  // The test a first rewrite after `cache.clearAll` takes is the same as again (most of it free, small on the web).
  const never = await roomLeft(1, 70, false);
  assert.equal(vacuumAgainWorth(never.sql, false), false, "not again: never rewritten");
  assert.equal(vacuumAgainWorth(never.sql, true, true), true, "a first time: most of it free, small");
  assert.equal(never.db.roomAgainTask(true), null);
  const big = await roomLeft(34, 140, false);
  assert.equal(vacuumAgainWorth(big.sql, true, true), false, "web: over what it may rewrite in memory");
  assert.equal(vacuumAgainWorth(big.sql, false, true), true, "native");
  big.runner.shutdown();
  // One chat let go of (`cache.clear`): no first rewrite asked, whatever is free; every chat (`cache.clearAll`): the
  // file rewritten, its free pages kept at its end from then on.
  const roomed = () => run(never.data.roomGivenBack);
  never.data.forgetChat("w/a", 1);
  await roomed();
  assert.equal(Number(never.sql.all("PRAGMA auto_vacuum")[0]?.[0]), 0, "not rewritten after one chat");
  assert.ok(freePages(never.sql) > 0);
  allLetGo(never.data.clearAllKept());
  await run(never.data.roomGivenBack);
  assert.equal(Number(never.sql.all("PRAGMA auto_vacuum")[0]?.[0]), 2, "rewritten after every chat");
  assert.equal(freePages(never.sql), 0);
  never.runner.shutdown();
});

test("a_first_rewrite_after_every_chat_interrupted_once_is_let_go_of_as_again_is", async () => {
  const { sql, runner, db } = await roomLeft(1, 70, false);
  const ran: string[] = [];
  const fake = new FakeDb();
  fake.ctx = (n: number) => ({
    n,
    within: <T>(fn: () => T) => ({ done: fn() }),
    alone: (statement: string) => {
      ran.push(statement);
      return { preempted: { by: "yield" as const, steps: 1000, ms: 1 } };
    },
  }) as unknown as StepCtx;
  const now = 100_000;
  const e = executor(fake, () => ({ since: now - IDLE_MS, hidden: false, firstPending: false }), () => now);
  e.m.add(db.roomAgainTask(true, true));
  await run(e.m.until());
  assert.deepEqual(ran, ["VACUUM"], "tried once");
  assert.deepEqual(e.told.map((t) => [t.task, t.outcome]), [["room.vacuum", "refused"]]);
  assert.equal(e.m.has("room.vacuum"), false);
  e.m.stop();
  runner.shutdown();
});

function allLetGo(done: { failed: unknown; any: boolean }): void {
  assert.equal(done.failed, null);
  assert.equal(done.any, true);
}

// pion/client-core's generator (`gen-maint.mjs`) writes the Pion core's register and statements of its own copies
// (`maintenance.json`, `maint-sql.mjs`), read without this core: they are this core's, byte for byte.
test("the Pion core's register and statements are this core's", async () => {
  const scripts = new URL("../../../pion/client-core/scripts/", import.meta.url);
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(new URL("maintenance.json", scripts), "utf8"), readFileSync(new URL("../src/db/maintenance.json", import.meta.url), "utf8"));
  const pion = await import(new URL("maint-sql.mjs", scripts).href);
  const ours: Record<string, unknown> = { ...(await import("../src/db/chat-counts.ts")), ...(await import("../src/db/entry-things.ts")), ...(await import("../src/db/md-layout.ts")) };
  const shared = Object.keys(pion).filter((k) => typeof pion[k] !== "function");
  for (const k of shared) assert.deepEqual(pion[k], ours[k], k);
  assert.ok(shared.length >= 14, shared.join(", "));
  const said = (f: unknown) => f as (...a: boolean[]) => string;
  for (const p of [false, true]) {
    assert.equal(said(pion.projectCounts)(p), said(ours.projectCounts)(p));
    for (const g of [false, true]) for (const w of [false, true]) assert.equal(said(pion.listCounts)(p, g, w), said(ours.listCounts)(p, g, w));
  }
});

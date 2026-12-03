// What an account's database keeps of jobs over (db/jobs.ts CLOSED_JOBS_KEPT): a job over its station tells of that
// was never held here is not written unless its card is shown; past the latest kept, they are let go of in steps after
// the first views (data.ts `#pruneClosedJobs`), at open and as more are written, sparing those shown, and the room they
// took given back; a card of one not held reads it from its station (station/sync.ts `jobUnheld`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Data, dbName } from "../src/data.ts";
import { CLOSED_JOBS_KEPT } from "../src/db/jobs.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { t } from "../src/i18n.ts";
import { subscribe } from "./helpers.ts";
import { run } from "./run.ts";
import { base, started, stationReplies } from "./station-fixture.ts";

const S = "w/a";
const job = (id: string, state = "exited", pad = 0) => ({ id, session: "k1", name: id, state, command: "make", startedAt: 1, ...(pad > 0 ? { note: "x".repeat(pad) } : {}) });

function fresh() {
  const host = new FakeHost();
  const sqls = new Map<string, NodeSql>();
  host.openDbHook = (name) => {
    let sql = sqls.get(name);
    if (!sql) sqls.set(name, (sql = new NodeSql(new DatabaseSync(":memory:"), true)));
    return sql;
  };
  const runner = new Runner(host.time.clock);
  const owner = () => "s1";
  const opened = async (shown: (station: string, id: string) => boolean = () => false) => {
    const d = new Data(host, runner, { owner });
    d.jobShown = shown;
    await run(d.open(["s1"]));
    return d;
  };
  const sql = () => sqls.get(dbName("s1"))!;
  const count = (where = "1") => Number(sql().all(`SELECT COUNT(*) FROM job WHERE ${where}`)[0]![0]);
  return { host, runner, opened, sql, count };
}

test("a_job_over_never_held_is_not_written_unless_it_is_shown_and_one_held_is_written_over", async () => {
  const f = fresh();
  const d = await f.opened((_, id) => id === "shown");
  await run(d.closedJobsLetGo);
  await run(d.written);
  const writes = () => f.count();
  // Never held, not shown: nothing written (no transaction begun for it either).
  d.putJob(S, job("bg-1"), false, d.jobShown(S, "bg-1"));
  await run(d.written);
  assert.equal(writes(), 0);
  assert.equal(d.job(S, "bg-1"), undefined);
  // Shown: written as it is, over.
  d.putJob(S, job("shown"), false, d.jobShown(S, "shown"));
  await run(d.written);
  assert.equal((d.job(S, "shown") as { state: string }).state, "exited");
  // Held while it ran: written over, not shown or not.
  d.putJob(S, job("ran", "running"), true, false);
  await run(d.written);
  d.putJob(S, job("ran", "exited"), false, false);
  await run(d.written);
  assert.equal((d.job(S, "ran") as { state: string }).state, "exited");
  assert.deepEqual(f.sql().all("SELECT id, open FROM job ORDER BY id"), [["ran", 0], ["shown", 0]]);
  // Read for being shown (GET /jobs/:id: `set`): written though never held.
  d.set({ topic: "job", station: S, id: "read" }, job("read"));
  await run(d.written);
  assert.equal((d.job(S, "read") as { id: string }).id, "read");
  f.runner.shutdown();
});

test("jobs_over_past_those_kept_are_let_go_of_at_open_in_steps_sparing_the_open_and_shown_and_their_room_given_back", async () => {
  const f = fresh();
  const d = await f.opened();
  await run(d.closedJobsLetGo);
  await run(d.roomGivenBack);
  // A database of before: 1,500 jobs over (the one shown among the oldest), a few still open among them.
  const total = 1_500;
  const sql = f.sql();
  sql.exec("BEGIN");
  for (let i = 0; i < total; i++) {
    const id = i === 3 ? "shown" : `old-${i}`;
    sql.run("INSERT INTO job (station, id, session, open, ord, chat, json) VALUES (?, ?, 'k1', 0, 0, NULL, ?)", [S, id, JSON.stringify(job(id, "exited", 2_000))]);
    if (i % 300 === 0) sql.run("INSERT INTO job (station, id, session, open, ord, chat, json) VALUES (?, ?, 'k1', 1, ?, NULL, ?)", [S, `up-${i}`, -i, JSON.stringify(job(`up-${i}`, "running"))]);
  }
  sql.exec("COMMIT");
  const open = f.count("open = 1");
  assert.equal(open, 5);
  assert.equal(Number(sql.all("PRAGMA freelist_count")[0]![0]), 0);

  const d2 = await f.opened((_, id) => id === "shown");
  // Opened: nothing let go before the first views.
  assert.equal(f.count("open = 0"), total);
  await run(d2.closedJobsLetGo);
  // The latest kept, the open and the shown spared, every other over let go.
  assert.equal(f.count("open = 0"), CLOSED_JOBS_KEPT + 1);
  assert.equal(f.count("open = 1"), open);
  assert.equal(f.count("id = 'shown'"), 1, "the one shown stays");
  const kept = sql.all("SELECT id FROM job WHERE open = 0 AND id <> 'shown' ORDER BY rowid").map((r) => r[0]);
  assert.deepEqual(kept, Array.from({ length: CLOSED_JOBS_KEPT }, (_, i) => `old-${total - CLOSED_JOBS_KEPT + i}`), "the latest written");
  assert.equal(d2.job(S, "old-5"), undefined);
  // The room they took, given back.
  await run(d2.roomGivenBack);
  assert.equal(Number(sql.all("PRAGMA freelist_count")[0]![0]), 0);

  // Opened again within them: one short look, nothing written.
  const d3 = await f.opened((_, id) => id === "shown");
  const before = f.count();
  await run(d3.closedJobsLetGo);
  assert.equal(f.count(), before);
  // Shown no longer: it goes as any other past them.
  const d4 = await f.opened();
  await run(d4.closedJobsLetGo);
  assert.equal(f.count("id = 'shown'"), 0);
  assert.equal(f.count("open = 0"), CLOSED_JOBS_KEPT);
  f.runner.shutdown();
});

test("jobs_over_written_past_those_kept_while_running_are_let_go_of_too", async () => {
  const f = fresh();
  const d = await f.opened();
  await run(d.closedJobsLetGo);
  for (let i = 0; i < 2 * CLOSED_JOBS_KEPT + 10; i++) {
    d.putJob(S, job(`j-${i}`, "running"), true, true);
    d.putJob(S, job(`j-${i}`, "exited"), false, false);
    await run(d.written);
  }
  await run(d.closedJobsLetGo);
  assert.ok(f.count("open = 0") <= 2 * CLOSED_JOBS_KEPT, `${f.count("open = 0")}`);
  assert.notEqual(d.job(S, `j-${2 * CLOSED_JOBS_KEPT + 9}`), undefined, "the latest stays");
  assert.equal(d.job(S, "j-0"), undefined, "the oldest went");
  f.runner.shutdown();
});

const ST = "ws/st";

test("a_job_over_a_stream_tells_of_is_written_only_while_its_card_is_shown_and_a_card_of_one_not_held_reads_it", async () => {
  const s = await started({ ...base(), "GET /jobs": [] });
  try {
    const asked: string[] = [];
    stationReplies(s.host, (req) => {
      const m = /\/admin\/api\/jobs\/([^/?]+)$/.exec(req.url);
      if (m === null) return undefined;
      asked.push(m[1]!);
      return m[1] === "old-1" ? { ...job("old-1"), station: "studio" } : undefined;
    });
    // A job over, never held, no card shows it: nothing written.
    s.push("job", job("bg-1"));
    await s.host.time.pass(200, 20);
    assert.equal(s.core.inner.data.job(ST, "bg-1"), undefined);
    // A card shows one: told over, written.
    const ui = s.core.connect();
    subscribe(s.core, ui, 1, { topic: "job", station: ST, id: "j-shown" });
    s.push("job", job("j-shown"));
    await s.host.time.pass(200, 20);
    assert.equal((s.core.inner.data.job(ST, "j-shown") as { state: string }).state, "exited");
    // A card of one not held (let go of here, or never told): read from its station, shown.
    s.host.takeEmitted();
    subscribe(s.core, ui, 2, { topic: "job", station: ST, id: "old-1" });
    await s.host.time.pass(500, 20);
    assert.deepEqual(asked.filter((a) => a === "old-1"), ["old-1"], "read once");
    const said = s.host.takeEmitted().map(([, m]) => m as { id: number; value?: { id?: string }; error?: unknown });
    assert.equal(said.filter((m) => m.id === 2 && "error" in m).length, 0, "not said gone while it was read");
    assert.equal(said.filter((m) => m.id === 2 && m.value !== undefined).at(-1)?.value?.id, "old-1");
    // One its station has none of either: gone.
    subscribe(s.core, ui, 3, { topic: "job", station: ST, id: "none" });
    await s.host.time.pass(500, 20);
    const gone = s.host.takeEmitted().map(([, m]) => m as { id: number; error?: { message: string } }).filter((m) => m.id === 3 && m.error !== undefined);
    assert.equal(gone.at(-1)?.error?.message, t("core-views.station.job_gone", { name: "studio" }));
  } finally {
    s.core.close();
  }
});

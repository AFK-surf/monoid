import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { installJobRuns, scheduleRunsCutOff, scheduleWakesUntold, SCHEDULE_CUT_OFF_SQL, SCHEDULE_WAKES_SQL } from "../src/store/job-runs.ts";

function open() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY, state TEXT, command TEXT, session_key TEXT DEFAULT 's', name TEXT DEFAULT 'test', ended_at INTEGER, exit_code INTEGER)");
  installJobRuns(db);
  return db;
}

function plans(db: DatabaseSync, indexed: boolean) {
  for (const sql of [SCHEDULE_CUT_OFF_SQL, SCHEDULE_WAKES_SQL]) {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(sql === SCHEDULE_CUT_OFF_SQL ? [1] : [0, 200])).map((r) => r.detail).join("\n");
    assert.doesNotMatch(plan, /SCAN (jobs|j)\b|TEMP B-TREE/);
    assert.match(plan, /SEARCH j .*\(id=\?\)/);
    if (indexed) {
      assert.match(plan, /USING INDEX job_runs_unbound/);
      assert.doesNotMatch(plan, /SCAN (job_runs|r)\b/);
    }
  }
}

test("schedule restart seeks only unbound runs before and after ANALYZE", () => {
  const db = open();
  try {
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO jobs(id,state) SELECT 'h'||i,'exited' FROM n;
      INSERT INTO job_runs(id,job_id,trigger_kind,started_at,outcome) SELECT id,id,'schedule',1,CASE rowid%2 WHEN 0 THEN 'ok' ELSE 'failed' END FROM jobs;
      INSERT INTO job_runs(id,job_id,trigger_kind,started_at,outcome,turn_id) SELECT 'b'||id,id,'schedule',1,'running','turn' FROM jobs LIMIT 5`);
    plans(db, true);
    db.exec("ANALYZE");
    plans(db, true);
    db.exec("DROP INDEX job_runs_unbound");
    installJobRuns(db);
    plans(db, false);
  } finally { db.close(); }
});

test("schedule restart builds the missing index through 512 rows, including inside a transaction", () => {
  const db = open();
  const indexed = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='job_runs_unbound'").get();
  try {
    assert.ok(indexed());
    db.exec("DROP INDEX job_runs_unbound");
    db.exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<513) INSERT INTO job_runs(id,job_id,trigger_kind,started_at,outcome) SELECT i,i,'schedule',1,'ok' FROM n");
    installJobRuns(db);
    assert.equal(indexed(), false);
    db.exec("DELETE FROM job_runs WHERE rowid=513");
    db.exec("BEGIN IMMEDIATE");
    installJobRuns(db);
    db.exec("COMMIT");
    assert.ok(indexed());
    db.exec("DROP INDEX job_runs_unbound");
    installJobRuns(db);
    assert.ok(indexed());
  } finally { db.close(); }
});

for (const indexed of [true, false]) test(`schedule restart settles only interrupted commands and pages wakes (indexed=${indexed})`, () => {
  const db = open();
  try {
    if (!indexed) db.exec("DROP INDEX job_runs_unbound");
    db.exec(`INSERT INTO jobs(id,state,kind,command,schedule_json,last_slot) VALUES ('once','running','schedule','run','{"type":"once","atMs":1}','1'),('manual','running','schedule','run','{"type":"once","atMs":1}','1'),('repeat','running','schedule','run',NULL,NULL),('wake','running','schedule','',NULL,NULL),('done','running','schedule','run',NULL,NULL),('other','running',NULL,'run',NULL,NULL);
      INSERT INTO job_runs(id,job_id,trigger_kind,started_at,outcome,trigger_text,exit_code) SELECT id,id,CASE id WHEN 'manual' THEN 'manual' ELSE 'schedule' END,1,'running','prompt',CASE id WHEN 'done' THEN 0 END FROM jobs WHERE state='running' ORDER BY rowid;
      INSERT INTO job_runs(id,job_id,trigger_kind,started_at,outcome,turn_id,exit_code) VALUES ('bound','once','schedule',1,'running','turn',NULL),('error','once','schedule',1,'running',NULL,1)`);
    assert.deepEqual(scheduleRunsCutOff(db, 9).sort(), ["manual", "once", "repeat"]);
    assert.deepEqual(db.prepare("SELECT id FROM jobs WHERE state='exited' AND exit_code=-1").all().map(r => r.id), ["once"]);
    assert.deepEqual(db.prepare("SELECT id FROM job_runs WHERE outcome='running' ORDER BY id").all().map(r => r.id), ["bound", "done", "error", "other", "wake"]);
    assert.deepEqual(scheduleWakesUntold(db).map(r => r.runId), ["wake", "done"]);
    db.exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<199) INSERT INTO job_runs(id,job_id,trigger_kind,started_at,outcome,trigger_text) SELECT 'p'||i,'wake','manual',1,'running','page' FROM n");
    assert.deepEqual(scheduleWakesUntold(db).map(r => r.runId), ["wake", "done", ...Array.from({ length: 199 }, (_, i) => "p" + (i + 1))]);
  } finally { db.close(); }
});

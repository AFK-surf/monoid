// store.ts `sessionFolder` (a chat's folder, read as its agent opens and before each message it is handed) reads one
// row by an index whatever the number of threads a session is in: no scan and no sort.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store/store.ts";

const HOME = "SELECT project FROM threads WHERE home = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?1), ?1) ORDER BY id LIMIT 1";
const FIRST = "SELECT t.project AS project FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ?1 ORDER BY ts.rowid LIMIT 1";

test("sessionFolder reads by index, without a sort, however many threads the session is in", () => {
  const store = Store.open(":memory:");
  try {
    const key = "slack:s-1";
    store.db.prepare("INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at) VALUES (?, 'c', 's', 'claude', 'p', '/w', 'tok', 1, 1)").run(key);
    store.db.exec("BEGIN");
    for (let i = 0; i < 3000; i++) {
      const t = store.openThread("slack:c", "C1", `t-${i}`, null, null);
      if (i === 0) store.db.prepare("UPDATE threads SET project = 'Ops' WHERE id = ?").run(t.id);
      store.db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (?, ?, 'c', ?)").run(t.id, key, i);
    }
    store.db.exec("COMMIT");
    assert.equal(store.sessionFolder(key), "Ops");
    assert.equal(store.sessionAutoProject(key), true);
    for (const sql of [HOME, FIRST, "SELECT auto_project FROM threads WHERE home = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?1), ?1) ORDER BY id LIMIT 1"]) {
      const plan = (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(key) as { detail: string }[]).map((r) => r.detail);
      assert.ok(!plan.some((d) => /^SCAN (threads|t|ts)\b/.test(d) && !/USING/.test(d)), `${sql}: ${plan.join(" | ")}`);
      assert.ok(!plan.some((d) => /TEMP B-TREE/.test(d)), `${sql}: ${plan.join(" | ")}`);
    }
  } finally {
    store.close();
  }
});

// A usage_counter the Pion counter gave a timed_v column (`ALTER TABLE usage_counter ADD COLUMN timed_v`) still opens
// here: installUsageCounter names the columns it writes, so a fourth column never fails the store's opening.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { installUsageCounter } from "../src/store/usage.ts";

const fourColumns = (row: boolean) => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE usage_files (path TEXT PRIMARY KEY, session TEXT, offset INTEGER NOT NULL, model TEXT);
    CREATE TABLE usage_counter (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER NOT NULL, through INTEGER NOT NULL);
    ALTER TABLE usage_counter ADD COLUMN timed_v INTEGER NOT NULL DEFAULT 0;`);
  if (row) db.exec("INSERT INTO usage_counter (id, since, through, timed_v) VALUES (1, 10, 20, 3)");
  return db;
};
const counter = (db: DatabaseSync) => db.prepare("SELECT id, since, through, timed_v FROM usage_counter").all().map((r) => ({ ...r }));
const filesColumns = (db: DatabaseSync) => (db.prepare("PRAGMA table_info(usage_files)").all() as { name: string }[]).map((r) => r.name);

test("installUsageCounter fills an empty four-column usage_counter with timed_v 0", () => {
  const db = fourColumns(false);
  installUsageCounter(db, 1000);
  assert.deepEqual(counter(db), [{ id: 1, since: 1000, through: 1000, timed_v: 0 }]);
  assert.deepEqual(filesColumns(db), ["path", "session", "offset", "model", "counter_cutoff", "counter_anchor", "speed"]);
  installUsageCounter(db, 2000);
  assert.deepEqual(counter(db), [{ id: 1, since: 1000, through: 1000, timed_v: 0 }]);
});

test("installUsageCounter keeps a four-column usage_counter's row and timed_v", () => {
  const db = fourColumns(true);
  installUsageCounter(db, 1000);
  assert.deepEqual(counter(db), [{ id: 1, since: 10, through: 20, timed_v: 3 }]);
  assert.deepEqual(filesColumns(db), ["path", "session", "offset", "model", "counter_cutoff", "counter_anchor", "speed"]);
});

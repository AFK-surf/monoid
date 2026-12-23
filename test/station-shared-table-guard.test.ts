import assert from "node:assert/strict";
import test from "node:test";
import { findViolations, scanRepository } from "../scripts/station-shared-table-guard.ts";

const path = "pion/station-host/host_example/src/store.pion";

test("rejects writes to each shared table across SQL spellings and line breaks", () => {
  for (const [sql, table] of [
    ["INSERT INTO entries", "entries"],
    ["UPDATE sessions SET", "sessions"],
    ["DELETE FROM deliveries", "deliveries"],
    ["INSERT OR REPLACE INTO turns", "turns"],
    ["insert or ignore\ninto LETTER_DELIVERIES", "letter_deliveries"],
    ["update or abort threads set", "threads"],
    ["REPLACE INTO thread_sessions", "thread_sessions"],
    ["replace jobs", "jobs"],
    ["insert job_runs", "job_runs"],
    ["delete\\nfrom chats", "chats"],
  ] as const) {
    const errors = findViolations([[path, 'db.run("' + sql + '")']], []);
    assert.equal(errors.length, 1, sql);
    assert.ok(errors[0]!.startsWith(path + ":" + table + " "), sql);
  }
});

test("ignores comments, reads, other tables and inline tests with nested braces", () => {
  const source = [
    '// "INSERT INTO entries"',
    '/* outer /* inner */ "UPDATE sessions SET" */',
    'db.run("SELECT * FROM sessions -- UPDATE sessions SET")',
    'db.run("SELECT /* DELETE FROM entries */ 1")',
    'db.run("UPDATE sessions_backup SET x=1")',
    'db.run("INSERT INTO vault_requests")',
    'test "fixture" {',
    '  if ok { let x = "escaped \\" }" /* } */ }',
    '  // }',
    '  db.run("DELETE FROM deliveries")',
    '}',
    'test "world fixture" (w : World) { db.run("DELETE FROM deliveries") }',
    'test "tuple fixture" (pair : (Int, Int)) { db.run("UPDATE sessions SET") }',
  ].join("\n");
  assert.deepEqual(findViolations([[path, source]], []), []);
  const errors = findViolations([[path, source + '\n#|INSERT INTO\n#|entries']], []);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /:entries /);
  const branch = findViolations([[path, 'if test { db.run("DELETE FROM deliveries") }']], []);
  assert.match(branch[0]!, /:deliveries /);
  const unfinished = findViolations([[path, "#|INSERT INTO\n#|entries\n/* unfinished"]], []);
  assert.match(unfinished[0]!, /:entries /);
});

test("allows only the reviewed file and table together", () => {
  const errors = findViolations([
    [path, '"INSERT INTO entries"; "UPDATE entries SET"; "UPDATE sessions SET"'],
    ["other.pion", '"INSERT INTO entries"'],
  ], [[path, "entries"]]);
  assert.equal(errors.length, 2);
  assert.ok(errors[0]!.startsWith(path + ":sessions "));
  assert.match(errors[1]!, /^other\.pion:entries /);
});

test("requires removal of stale pairs even when the whole file is gone", () => {
  const errors = findViolations([[path, '"SELECT * FROM sessions"']], [[path, "sessions"], ["gone.pion", "entries"]]);
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /:sessions .*remove.*stale/);
  assert.match(errors[1]!, /^gone\.pion:entries .*remove.*stale/);
});

test("the tracked station host matches the reviewed writes", () => {
  const { count, violations } = scanRepository();
  assert.ok(count > 0);
  assert.deepEqual(violations, []);
});

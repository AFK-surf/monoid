// A store the tests open copied from the run's template (store-template.ts) holds what one opened fresh holds: the
// same schema and rows, its clock's time where a fresh open writes it, and tokens of its own where a fresh one makes
// them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store/store.ts";

type Clock = { currentTimeMillisUnsafe(): number };
const fresh = (Store.open as unknown as { fresh?: typeof Store.open }).fresh;
const HEX = /^[0-9a-f]{16,}$/;

function dumpDb(db: DatabaseSync): Map<string, Record<string, unknown>[]> {
  const out = new Map<string, Record<string, unknown>[]>();
  out.set("sqlite_master", db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all() as Record<string, unknown>[]);
  out.set("user_version", [db.prepare("PRAGMA user_version").get() as Record<string, unknown>]);
  out.set("journal_mode", [db.prepare("PRAGMA journal_mode").get() as Record<string, unknown>]);
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]) {
    out.set(name, db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]);
  }
  return out;
}

function dump(path: string): Map<string, Record<string, unknown>[]> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return dumpDb(db);
  } finally {
    db.close();
  }
}

/// Opens one store through the template and one fresh, at the same clock, and holds them to each other (a live clock's
/// time anywhere between the two opens' start and end), counting the tokens each made its own.
function same(clock: Clock | undefined): number {
  const dir = mkdtempSync(join(process.env.TMPDIR!, "store-template-"));
  const copied = join(dir, "copied", "stillfail.db");
  const made = join(dir, "made", "stillfail.db");
  const before = Date.now();
  Store.open(copied, null, clock as never).close();
  fresh!(made, null, clock as never).close();
  const after = Date.now();
  const a = dump(copied), b = dump(made);
  assert.deepEqual([...a.keys()], [...b.keys()]);
  let tokens = 0;
  for (const [table, rows] of a) {
    const other = b.get(table)!;
    assert.equal(rows.length, other.length, table);
    rows.forEach((row, i) => {
      for (const [column, value] of Object.entries(row)) {
        const theirs = other[i]![column];
        if (Object.is(value, theirs)) continue;
        if (typeof value === "string" && typeof theirs === "string" && HEX.test(value) && HEX.test(theirs) && value.length === theirs.length) {
          tokens++;
          continue;
        }
        assert.ok(clock === undefined && typeof value === "number" && value >= before && value <= after, `${table}.${column}: ${String(value)} where a fresh open wrote ${String(theirs)}`);
      }
    });
  }
  return tokens;
}

test("a store copied from the run's template holds what one opened fresh at the same time does", { skip: fresh === undefined ? "store.ts was not given the template (setup-env.mjs)" : false }, () => {
  for (const at of [0, 60_000, 1_765_000_000_000]) {
    // (the archive's epoch: a token of its own in each)
    assert.equal(same({ currentTimeMillisUnsafe: () => at }), 1, `at ${at}`);
  }
  assert.equal(same(undefined), 1);
  if (process.env.STILLFAIL_TEST_FRESH_STORES !== "1") assert.ok(existsSync(join(process.env.STILLFAIL_TEST_TMP!, "store-template", "fixes.json")));
});

test("an in-memory store deserialized from the run's template holds what one opened fresh at the same time does", { skip: fresh === undefined ? "store.ts was not given the template (setup-env.mjs)" : false }, () => {
  for (const at of [0, 60_000, 1_765_000_000_000]) {
    const clock: Clock = { currentTimeMillisUnsafe: () => at };
    const copied = Store.open(":memory:", null, clock as never);
    const made = fresh!(":memory:", null, clock as never);
    try {
      const a = dumpDb(copied.db), b = dumpDb(made.db);
      assert.deepEqual([...a.keys()], [...b.keys()]);
      let tokens = 0;
      for (const [table, rows] of a) {
        const other = b.get(table)!;
        assert.equal(rows.length, other.length, table);
        rows.forEach((row, i) => {
          for (const [column, value] of Object.entries(row)) {
            const theirs = other[i]![column];
            if (Object.is(value, theirs)) continue;
            if (typeof value === "string" && typeof theirs === "string" && HEX.test(value) && HEX.test(theirs) && value.length === theirs.length) {
              tokens++;
              continue;
            }
            assert.fail(`${table}.${column}: ${String(value)} where a fresh open wrote ${String(theirs)}`);
          }
        });
      }
      assert.equal(tokens, 1, `at ${at}`);
    } finally {
      copied.close();
      made.close();
    }
  }
});

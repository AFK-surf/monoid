// Regression tests for WasmSql step preemption ordering, failed prepare LRU preservation,
// and closed-handle C-API guards (web/src/core/wasm-sql.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlError, SqlOutOfBudget } from "../client/host-sql.ts";
import { SqlMeter } from "../web/src/core/sql-meter.ts";
import { type WasmDb, type WasmStmt, WasmSql, wasmCapiOf } from "../web/src/core/wasm-sql.ts";

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3);

function fresh(): WasmSql {
  return new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, capi, new SqlMeter());
}

test("a preempted step throws SqlOutOfBudget before preparing invalid SQL or advancing entryGeneration", () => {
  const sql = fresh();
  try {
    sql.exec("CREATE TABLE entry(k INTEGER PRIMARY KEY, v TEXT)");
    for (let i = 0; i < 400; i++) sql.run("INSERT INTO entry VALUES (?, ?)", [i, `row-${i}`]);

    const begun = sql.beginStep({ steps: 1 });
    assert.deepEqual(begun, { done: null });

    // Exhaust the 1-step budget inside the open step.
    let firstPreempted: SqlOutOfBudget | null = null;
    assert.throws(
      () => sql.all("SELECT sum(length(a.v) + length(b.v)) FROM entry a CROSS JOIN entry b"),
      (err: unknown) => {
        if (err instanceof SqlOutOfBudget) {
          firstPreempted = err;
          return true;
        }
        return false;
      },
    );
    assert.ok(firstPreempted !== null);
    const genAfterPreempt = sql.entryGeneration;

    // Even invalid SQL or writes naming `entry` must throw the same SqlOutOfBudget before SQLite prepare
    // and without bumping entryGeneration.
    for (const op of [
      () => sql.all("SELECT * FROM missing_table_after_preempt"),
      () => sql.allBin("SELECT * FROM missing_table_after_preempt"),
      () => sql.run("INSERT INTO entry VALUES (9999, 'nope')"),
      () => sql.run("THIS IS INVALID SQL"),
      () => sql.exec("INSERT INTO entry VALUES (10000, 'nope')"),
    ]) {
      assert.throws(
        op,
        (err: unknown) => err instanceof SqlOutOfBudget && err.preempted === firstPreempted!.preempted,
      );
    }
    assert.equal(sql.entryGeneration, genAfterPreempt);

    const ended = sql.endStep(true);
    assert.equal("preempted" in ended, true);
    assert.equal(sql.stepPreempted, null);
  } finally {
    sql.close();
  }
});

test("failed statement preparation neither evicts live cached statements nor inserts null entries into the LRU cache", () => {
  let finalized = 0;
  let prepared = 0;
  const fakeDb: WasmDb = {
    exec() {},
    changes: () => 0,
    close() {},
    prepare(query: string): WasmStmt {
      if (query.startsWith("BAD ")) throw new Error("syntax error near BAD");
      prepared++;
      return {
        bind() {
          return this;
        },
        step: () => false,
        get: () => [],
        reset() {
          return this;
        },
        finalize() {
          finalized++;
        },
      };
    },
  };

  const sql = new WasmSql(fakeDb, undefined, new SqlMeter());
  try {
    // Fill all 256 LRU slots with valid prepared statements.
    for (let i = 0; i < 256; i++) {
      sql.all(`SELECT ${i}`);
    }
    assert.equal(prepared, 256);
    assert.equal(finalized, 0);

    // 50 distinct invalid queries must fail prepare without evicting or finalizing any cached valid statement.
    for (let i = 0; i < 50; i++) {
      assert.throws(() => sql.all(`BAD ${i}`), (err: unknown) => err instanceof SqlError);
    }
    assert.equal(finalized, 0);

    // Re-running the oldest valid statement must hit the cache without re-preparing.
    sql.all("SELECT 0");
    assert.equal(prepared, 256);
  } finally {
    sql.close();
  }
});

test("methods called after close() fail cleanly with SqlError instead of dereferencing a null Wasm db pointer", () => {
  // Closing while an open step transaction is active rolls back and closes cleanly.
  const openStepSql = fresh();
  openStepSql.exec("CREATE TABLE s(x INTEGER)");
  assert.deepEqual(openStepSql.beginStep({ steps: 10_000 }), { done: null });
  openStepSql.run("INSERT INTO s VALUES (1)");
  openStepSql.close();
  assert.throws(() => openStepSql.inTransaction(), (err: unknown) => err instanceof SqlError && /closed/i.test(err.message));

  const sql = fresh();
  sql.exec("CREATE TABLE t(x INTEGER)");
  sql.close();
  // Idempotent second close.
  sql.close();

  assert.equal(sql.pageStats(), undefined);
  for (const op of [
    () => sql.exec("SELECT 1"),
    () => sql.run("INSERT INTO t VALUES (1)"),
    () => sql.all("SELECT * FROM t"),
    () => sql.allBin("SELECT * FROM t"),
    () => sql.allWithin({ steps: 1000 }, "SELECT * FROM t"),
    () => sql.runWithin({ steps: 1000 }, "INSERT INTO t VALUES (1)"),
    () => sql.execWithin({ steps: 1000 }, "INSERT INTO t VALUES (1)"),
    () => sql.allBinWithin({ steps: 1000 }, "SELECT * FROM t"),
    () => sql.inTransaction(),
    () => sql.beginStep({ steps: 1000 }),
    () => sql.endStep(false),
  ]) {
    assert.throws(op, (err: unknown) => err instanceof SqlError && /closed/i.test(err.message));
  }
});

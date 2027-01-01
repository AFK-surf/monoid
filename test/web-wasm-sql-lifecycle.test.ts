// Regression tests for WasmSql step preemption ordering, failed prepare LRU preservation,
// and closed-handle C-API guards (web/src/core/wasm-sql.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlError, SqlOutOfBudget } from "../client/host-sql.ts";
import { SqlMeter } from "../web/src/core/sql-meter.ts";
import { type WasmCapi, type WasmDb, type WasmStmt, WasmSql, wasmCapiOf } from "../web/src/core/wasm-sql.ts";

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

test("budgeted *Within calls with failing prepare or refusals do not evict or reorder a full 256-entry LRU cache", () => {
  let prepared = 0;
  let inTx = false;
  const finalizedStmts: string[] = [];
  let nextPtr = 10;
  const fakeDb: WasmDb = {
    pointer: 1,
    exec() {},
    changes: () => 0,
    close() {},
    prepare(query: string): WasmStmt {
      if (query.startsWith("BAD ") || query.startsWith("SELECT BAD ")) {
        throw new Error("syntax error near BAD");
      }
      prepared++;
      const pointer = nextPtr++;
      return {
        pointer,
        bind() {
          return this;
        },
        step: () => false,
        get: () => [],
        reset() {
          return this;
        },
        finalize() {
          finalizedStmts.push(query);
        },
      };
    },
  };
  const fakeCapi: WasmCapi = {
    progressHandler() {},
    stmtStatus: () => 0,
    cacheMisses: () => 0,
    stmtReadonly: () => true,
    autocommit: () => !inTx,
    cells: {
      count: () => 0,
      type: () => 5,
      int64: () => 0n,
      double: () => 0,
      text: () => 0,
      blob: () => 0,
      bytes: () => 0,
      heap: () => new Uint8Array(0),
    },
  };

  const budget = { steps: 1000 };
  const sql = new WasmSql(fakeDb, fakeCapi, new SqlMeter());
  try {
    // Fill all 256 LRU slots with valid prepared statements.
    for (let i = 0; i < 256; i++) {
      assert.deepEqual(sql.allWithin(budget, `SELECT ${i}`), { done: [] });
    }
    assert.equal(prepared, 256);
    assert.deepEqual(finalizedStmts, []);

    // Failing prepares through allWithin, runWithin, and allBinWithin must not evict live statements.
    for (let i = 0; i < 20; i++) {
      assert.throws(() => sql.allWithin(budget, `BAD ${i}`), (err: unknown) => err instanceof SqlError);
      assert.throws(() => sql.runWithin(budget, `BAD ${i} RUN`), (err: unknown) => err instanceof SqlError);
      assert.throws(() => sql.allBinWithin(budget, `BAD ${i} BIN`), (err: unknown) => err instanceof SqlError);
    }
    assert.deepEqual(finalizedStmts, []);

    // Multi-statement refusals must not evict live statements.
    for (const q of ["SELECT 1; SELECT 2", "SELECT 3; SELECT 4"]) {
      assert.deepEqual(sql.allWithin(budget, q), { refused: "multiple_statements" });
      assert.deepEqual(sql.runWithin(budget, q), { refused: "multiple_statements" });
      assert.deepEqual(sql.allBinWithin(budget, q), { refused: "multiple_statements" });
      assert.deepEqual(sql.execWithin(budget, q), { refused: "multiple_statements" });
    }
    assert.deepEqual(finalizedStmts, []);

    // Inside a transaction, failing readonly SELECT prepares and write refusals must not evict or reorder entries.
    inTx = true;
    for (let i = 0; i < 10; i++) {
      assert.throws(() => sql.allWithin(budget, `SELECT BAD ${i}`), (err: unknown) => err instanceof SqlError);
    }
    assert.deepEqual(sql.runWithin(budget, "SELECT 0"), { refused: "in_transaction" });
    assert.deepEqual(finalizedStmts, []);
    inTx = false;

    // Every original entry must still be cached (no evictions or null-stmt replacements).
    for (let i = 0; i < 256; i++) {
      assert.deepEqual(sql.allWithin(budget, `SELECT ${i}`), { done: [] });
    }
    assert.equal(prepared, 256);
    assert.deepEqual(finalizedStmts, []);

    // Re-checking refusal on SELECT 0 must leave it as the oldest entry so the 257th statement evicts SELECT 0.
    inTx = true;
    assert.deepEqual(sql.runWithin(budget, "SELECT 0"), { refused: "in_transaction" });
    inTx = false;
    assert.deepEqual(sql.allWithin(budget, "SELECT 256"), { done: [] });
    assert.equal(prepared, 257);
    assert.deepEqual(finalizedStmts, ["SELECT 0"]);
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

test("WasmSql checks deadline budgets every 50 VM steps so cold scans preempt promptly", () => {
  const sql = fresh();
  try {
    sql.exec("CREATE TABLE job (station TEXT, id TEXT, open INT, json TEXT)");
    sql.exec("BEGIN");
    for (let i = 0; i < 600; i++) sql.run("INSERT INTO job VALUES ('ws/a', ?, 1, 'x')", [`j${i}`]);
    sql.exec("COMMIT");

    let nowMs = 1000;
    const origNow = performance.now.bind(performance);
    performance.now = () => nowMs;
    try {
      // Advance past deadline on the very first progress callback by passing ms=0.
      const res = sql.allWithin({ steps: 2_000_000, ms: 0 }, "SELECT rowid, station, id FROM job NOT INDEXED WHERE open = 0 ORDER BY rowid LIMIT 64");
      assert.ok("preempted" in res && res.preempted.by === "ms");
      assert.equal(res.preempted.steps, 50);
    } finally {
      performance.now = origNow;
    }
  } finally {
    sql.close();
  }
});

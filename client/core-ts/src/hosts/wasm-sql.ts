// An account's database in SQLite's official WASM build (the web's: web.ts, its worker loading the module; and tests in
// Node, the same build): statements prepared once and kept, each measured by its fingerprint (sql-meter.ts), and run
// under a budget when asked, as the native apps' shell runs them (client/shell/src/sql.rs).
import { type Sql, type SqlBudget, type SqlCost, type SqlPreempted, type SqlRow, type SqlValue, type SqlWithin, SqlError, SqlOutOfBudget, sqlError } from "../host.ts";
import { type Print, printOf, SqlMeter } from "./sql-meter.ts";
import { sqlCounted } from "../spent.ts";

/// What the core uses of SQLite's WASM build (`@sqlite.org/sqlite-wasm`, its oo1 API), as worker.ts loads it: a
/// database on the pool of OPFS files (`opfs-sahpool`), and one in memory.
export type WasmDb = { exec(sql: string): unknown; prepare(sql: string): WasmStmt; changes(): number; close(): void; readonly pointer?: number };
export type WasmStmt = { bind(params: readonly SqlValue[]): WasmStmt; step(): boolean; get(into: unknown[]): unknown[]; reset(clearBindings?: boolean): WasmStmt; finalize(): void; readonly pointer?: number };
/// What a budget and the meter take of the WASM build's C API (its `capi`), by the handles' `pointer`s: none in a
/// build that does not export them (then statements are timed alone, and a budget is refused).
export type WasmCapi = {
  progressHandler(db: number, every: number, look: (() => number) | null): void;
  stmtStatus(stmt: number, op: number, reset: boolean): number;
  /// SQLITE_DBSTATUS_CACHE_MISS so far.
  cacheMisses(db: number): number;
  stmtReadonly(stmt: number): boolean;
  autocommit(db: number): boolean;
};
/// The C API a budget and the meter take, from the WASM build's module (`sqlite3`, as `@sqlite.org/sqlite-wasm`'s
/// `init` gives it): undefined where the build exports none of it.
export function wasmCapiOf(sqlite3: unknown): WasmCapi | undefined {
  type Fn = (...a: number[]) => number;
  type M = {
    capi: Record<string, ((...a: unknown[]) => number) | undefined> & { SQLITE_DBSTATUS_CACHE_MISS?: number };
    wasm: { alloc(n: number): number; heap32(): Int32Array; exports: Record<string, Fn | undefined> };
  };
  const { capi, wasm } = sqlite3 as M;
  // (the progress handler through the module's binding, which makes a JS function one SQLite calls; the rest straight
  // to the WASM exports: the binding's conversions cost a statement more than the counters they read)
  const progress = capi.sqlite3_progress_handler;
  const status = wasm.exports.sqlite3_stmt_status;
  const dbStatus = wasm.exports.sqlite3_db_status;
  const readonly = wasm.exports.sqlite3_stmt_readonly;
  const autocommit = wasm.exports.sqlite3_get_autocommit;
  if (!progress || !status || !dbStatus || !readonly || !autocommit) return undefined;
  const miss = capi.SQLITE_DBSTATUS_CACHE_MISS ?? 8;
  let out = 0;
  return {
    progressHandler: (db, every, look) => void progress(db, every, look ?? 0, 0),
    stmtStatus: (stmt, op, reset) => status(stmt, op, reset ? 1 : 0),
    cacheMisses: (db) => {
      // (two words of the module's own, taken once and kept)
      if (out === 0) out = wasm.alloc(8);
      dbStatus(db, miss, out, out + 4, 0);
      // (read off the module's memory as it is now, which grows: its view taken again each time, as `peek32` does)
      return wasm.heap32()[out >> 2]!;
    },
    stmtReadonly: (stmt) => readonly(stmt) !== 0,
    autocommit: (db) => autocommit(db) !== 0,
  };
}

/// SQLite's error in the browser: a write OPFS refused (SQLITE_IOERR: the origin's quota is used up, as a rule) is
/// taken for no room left.
export function webSqlError(e: unknown): SqlError {
  const err = sqlError(e);
  const code = (e as { resultCode?: unknown } | null)?.resultCode;
  if (err.kind === "other" && typeof code === "number" && (code & 0xff) === 10) return new SqlError(err.message, "full");
  return err;
}

/// Most prepared statements kept per database (LRU; oldest finalized when exceeded).
const MAX_STATEMENTS = 256;

/// A test's ceiling on every statement's steps outside a step (`WebHost.sqlStrict`, as the shell's `sql.meter
/// {strict}`): one run over it fails, naming its fingerprint. 0: none.
let strictSteps = 0;

/// The test's ceiling set (0 lets it go).
export function setWebSqlStrict(steps: number): void {
  strictSteps = steps > 0 ? steps : 0;
}

/// The web's statements, by fingerprint (sql-meter.ts): one meter for the worker's databases, as the shell keeps one.
export const WEB_METER = new SqlMeter();

const STMTSTATUS_FULLSCAN = 1;
const STMTSTATUS_SORT = 2;
const STMTSTATUS_AUTOINDEX = 3;
const STMTSTATUS_VM_STEP = 4;
/// The VM steps between two looks at a budget (as the shell's EVERY).
const EVERY = 1000;

/// A budget armed on a database, as its progress handler reads it. The web's worker cannot see the page's messages
/// while SQLite runs (no shared memory between them), so a budget that gives way (`yield`) runs to its steps or time.
class Armed {
  readonly every: number;
  /// A test's ceiling (`setWebSqlStrict`), not a budget asked: running out of it fails the statement.
  readonly strict: boolean;
  looks = 0;
  by: SqlPreempted["by"] | null = null;
  readonly #steps: number | undefined;
  readonly #ms: number | undefined;
  #deadline: number | undefined;
  constructor(budget: SqlBudget, strict = false) {
    this.strict = strict;
    this.#steps = budget.steps;
    this.#ms = budget.ms;
    // (one handler a database, installed once and looked at every EVERY steps: a step budget holds to within EVERY)
    this.every = EVERY;
  }
  /// Its time counted from `now` (ms), the clock its statement or step was begun by.
  start(now: number): void {
    this.#deadline = this.#ms === undefined ? undefined : now + this.#ms;
  }
  look(): number {
    this.looks++;
    if (this.#steps !== undefined && this.looks * this.every > this.#steps) this.by = "steps";
    else if (this.#deadline !== undefined && performance.now() >= this.#deadline) this.by = "ms";
    else return 0;
    return 1;
  }
  get steps(): number {
    return this.looks * this.every;
  }
}

/// An account's database in SQLite's WASM build: statements prepared once and kept (LRU-bounded), each measured
/// (`WEB_METER`), and run under a budget when asked (`*Within`, `step`), as the shell's (client/shell/src/sql.rs).
export class WasmSql implements Sql {
  entryGeneration = 0;
  readonly #db: WasmDb;
  readonly #statements = new Map<string, WasmStmt>();
  readonly #prints = new Map<string, Print>();
  readonly #capi: WasmCapi | undefined;
  readonly #meter: SqlMeter;
  #closed = false;
  /// The step open (`step`), or what it ran out of.
  #step: Armed | null = null;
  #stepOut: SqlPreempted | null = null;

  constructor(db: WasmDb, capi?: WasmCapi, meter: SqlMeter = WEB_METER) {
    this.#db = db;
    this.#capi = db.pointer !== undefined ? capi : undefined;
    this.#meter = meter;
  }

  /// A statement prepared (reading the schema, so a damaged file fails here first): fails as SqlError.
  #prepare(sql: string): WasmStmt {
    let s = this.#statements.get(sql);
    if (s) {
      this.#statements.delete(sql);
      this.#statements.set(sql, s);
      return s;
    }
    try {
      s = this.#db.prepare(sql);
    } catch (e) {
      throw webSqlError(e);
    }
    while (this.#statements.size >= MAX_STATEMENTS) {
      const oldestKey = this.#statements.keys().next().value as string;
      const oldest = this.#statements.get(oldestKey)!;
      this.#statements.delete(oldestKey);
      try {
        oldest.finalize();
      } catch {
        // An errored statement can report its prior error on finalize; eviction must still finish.
      }
    }
    this.#statements.set(sql, s);
    return s;
  }

  #print(sql: string): Print {
    let p = this.#prints.get(sql);
    if (p === undefined) {
      if (this.#prints.size >= 1024) this.#prints.clear();
      p = printOf(sql);
      this.#prints.set(sql, p);
    }
    return p;
  }

  /// The budget armed now; the progress handler, installed the first time one is (installing it again each time cost
  /// a statement several times what it ran), looks at it.
  #armed: Armed | null = null;
  #handler = false;
  /// The database's cache misses as last read (`SQLITE_DBSTATUS_CACHE_MISS` counts from its open).
  #misses = -1;

  #arm(armed: Armed): void {
    if (!this.#handler) {
      this.#handler = true;
      this.#capi!.progressHandler(this.#db.pointer!, EVERY, () => this.#armed?.look() ?? 0);
    }
    this.#armed = armed;
  }

  #disarm(): void {
    this.#armed = null;
  }

  /// The statement measured now: whether it armed its own budget, and when it began (ms). A statement runs to its end
  /// before another begins (nothing it calls runs one), so one of each is kept rather than made for every statement.
  #own = false;
  #t0 = 0;
  /// Whether the statement under way writes (`exec`, `run`), as it is counted (`sqlCounted`).
  #writes = false;
  /// What the statement measured last cost, given to the meter (which keeps none of it) and written over by the next.
  readonly #cost: SqlCost = { steps: 0, fullscan: 0, sorts: 0, autoindex: 0, misses: 0, us: 0 };

  /// A statement begins: refused once its step ran out, the database's cache misses read the first time, `armed`
  /// armed when it is the statement's own (a step's is armed already). `#end` or `#fail` measures it.
  #begin(armed: Armed | null): void {
    if (this.#stepOut !== null) throw new SqlOutOfBudget(this.#stepOut);
    const capi = this.#capi;
    if (capi && this.#misses < 0) this.#misses = capi.cacheMisses(this.#db.pointer!);
    const t0 = performance.now();
    this.#t0 = t0;
    this.#own = capi !== undefined && armed !== null && armed !== this.#step;
    if (this.#own) {
      armed!.start(t0);
      this.#arm(armed!);
    }
  }

  /// The statement begun ended: its cost counted (the statement's own counters, read and reset, so a statement kept
  /// and run again counts only this run). Where it failed (`failed`), what it threw is thrown, or, when it ran out of
  /// `armed`, that it did.
  #end(sql: string, armed: Armed | null, stmt: WasmStmt | null, failed = false, error: unknown = null): void {
    const t1 = performance.now();
    sqlCounted(t1 - this.#t0, this.#writes);
    const us = Math.round((t1 - this.#t0) * 1000);
    if (this.#own) {
      this.#own = false;
      this.#disarm();
    }
    const capi = this.#capi;
    const cost = this.#cost;
    cost.steps = armed?.steps ?? 0;
    cost.fullscan = 0;
    cost.sorts = 0;
    cost.autoindex = 0;
    cost.misses = 0;
    cost.us = us;
    if (capi) {
      const p = stmt?.pointer;
      if (p !== undefined) {
        cost.steps = capi.stmtStatus(p, STMTSTATUS_VM_STEP, true);
        cost.fullscan = capi.stmtStatus(p, STMTSTATUS_FULLSCAN, true);
        cost.sorts = capi.stmtStatus(p, STMTSTATUS_SORT, true);
        cost.autoindex = capi.stmtStatus(p, STMTSTATUS_AUTOINDEX, true);
      }
      const now = capi.cacheMisses(this.#db.pointer!);
      cost.misses = now - this.#misses;
      this.#misses = now;
    }
    const print = this.#print(sql);
    const ranOut = failed && armed?.by != null ? armed : null;
    this.#meter.add(print, cost, ranOut !== null, t1);
    if (ranOut?.strict) throw new SqlError(`over the test budget of ${strictSteps} steps: ${print.fp} ${print.text}`, "other");
    if (ranOut !== null) {
      const preempted: SqlPreempted = { by: ranOut.by!, steps: ranOut.steps, ms: Math.floor(us / 1000), fp: print.fp };
      if (ranOut === this.#step) {
        // the step's transaction rolled back whole, and every statement after it refused till `step` returns
        this.#disarm();
        this.#rollbackIfOpen();
        this.#step = null;
        this.#stepOut = preempted;
      }
      throw new SqlOutOfBudget(preempted);
    }
    if (failed) throw webSqlError(error);
  }

  /// The statement begun failed with `error`: `#end`'s, thrown.
  #fail(sql: string, armed: Armed | null, stmt: WasmStmt | null, error: unknown): never {
    this.#end(sql, armed, stmt, true, error);
    throw webSqlError(error);
  }

  #rollbackIfOpen(): void {
    if (this.#capi && !this.#capi.autocommit(this.#db.pointer!)) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {}
    }
  }

  /// What a statement asked with no budget of its own runs under: the step's, or the test's ceiling, or nothing.
  #ambient(): Armed | null {
    if (this.#step !== null) return this.#step;
    return strictSteps > 0 && this.#capi !== undefined ? new Armed({ steps: strictSteps }, true) : null;
  }

  exec(sql: string): void {
    if (/\bentry\b/i.test(sql)) this.entryGeneration++;
    const armed = this.#ambient();
    this.#writes = true;
    this.#begin(armed);
    try {
      this.#db.exec(sql);
    } catch (e) {
      this.#fail(sql, armed, null, e);
    }
    this.#end(sql, armed, null);
  }

  run(sql: string, params: readonly SqlValue[] = []): number {
    return this.#run(this.#ambient(), sql, params);
  }

  all(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    return this.#all(this.#ambient(), sql, params);
  }

  /// `run` under `armed` (the step's, a call's own, or none), measured.
  #run(armed: Armed | null, sql: string, params: readonly SqlValue[]): number {
    if (/\bentry\b/i.test(sql)) this.entryGeneration++;
    this.#writes = true;
    const s = this.#prepare(sql);
    this.#begin(armed);
    let changes = 0;
    try {
      if (params.length > 0) s.bind(params);
      s.step();
      changes = this.#db.changes();
    } catch (e) {
      try {
        s.reset(true);
      } catch {}
      this.#fail(sql, armed, s, e);
    }
    try {
      s.reset(true);
    } catch (e) {
      this.#fail(sql, armed, s, e);
    }
    this.#end(sql, armed, s);
    return changes;
  }

  /// `all` under `armed` (the step's, a call's own, or none), measured.
  #all(armed: Armed | null, sql: string, params: readonly SqlValue[]): SqlRow[] {
    this.#writes = false;
    const s = this.#prepare(sql);
    this.#begin(armed);
    const rows: SqlRow[] = [];
    try {
      if (params.length > 0) s.bind(params);
      while (s.step()) rows.push(s.get([]) as SqlRow);
    } catch (e) {
      try {
        s.reset(true);
      } catch {}
      this.#fail(sql, armed, s, e);
    }
    try {
      s.reset(true);
    } catch (e) {
      this.#fail(sql, armed, s, e);
    }
    this.#end(sql, armed, s);
    return rows;
  }

  /// Why a budget cannot run `sql` now: a host with no C API to arm it, a step open, more than one statement, or a
  /// transaction another opened that interrupting it would roll back (a read alone excepted).
  #refusal(sql: string, write: boolean): string | null {
    if (this.#capi === undefined) return "no_budgets";
    if (this.#step !== null || this.#stepOut !== null) return "step_open";
    const print = this.#print(sql);
    if (print.multi) return "multiple_statements";
    if (!this.#capi.autocommit(this.#db.pointer!)) {
      if (write || !print.select) return "in_transaction";
      const p = this.#prepare(sql).pointer;
      if (p === undefined || !this.#capi.stmtReadonly(p)) return "in_transaction";
    }
    return null;
  }

  #within<T>(budget: SqlBudget, sql: string, write: boolean, run: (armed: Armed) => T): SqlWithin<T> {
    const refused = this.#refusal(sql, write);
    if (refused !== null) return { refused };
    try {
      return { done: run(new Armed(budget)) };
    } catch (e) {
      if (e instanceof SqlOutOfBudget) return { preempted: e.preempted };
      throw e;
    }
  }

  allWithin(budget: SqlBudget, sql: string, params: readonly SqlValue[] = []): SqlWithin<SqlRow[]> {
    return this.#within(budget, sql, false, (armed) => this.#all(armed, sql, params));
  }

  runWithin(budget: SqlBudget, sql: string, params: readonly SqlValue[] = []): SqlWithin<number> {
    return this.#within(budget, sql, true, (armed) => this.#run(armed, sql, params));
  }

  step<T>(budget: SqlBudget, fn: () => T): SqlWithin<T> {
    if (this.#capi === undefined) return { refused: "no_budgets" };
    if (this.#step !== null || this.#stepOut !== null) return { refused: "step_open" };
    if (!this.#capi.autocommit(this.#db.pointer!)) return { refused: "in_transaction" };
    // A step whose budget is spent as it begins runs no BEGIN and is out at once, as on every host: spent is no steps
    // left or its time already out (`ms: 0`); giving way never is here, the worker seeing no message wait (`Armed`).
    if (budget.steps === 0 || (budget.ms !== undefined && budget.ms <= 0)) return { preempted: { by: budget.steps === 0 ? "steps" : "ms", steps: 0, ms: 0, fp: "" } };
    const armed = new Armed(budget);
    const t0 = performance.now();
    armed.start(t0);
    this.#arm(armed);
    try {
      this.#db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      this.#disarm();
      this.#rollbackIfOpen();
      // (its own budget stopping the BEGIN is the step out of it)
      if (armed.by !== null) return { preempted: { by: armed.by, steps: armed.steps, ms: Math.floor(performance.now() - t0), fp: "" } };
      throw webSqlError(e);
    }
    this.#step = armed;
    let out: { ok: T } | { err: unknown };
    try {
      out = { ok: fn() };
    } catch (e) {
      out = { err: e };
    }
    const ranOut = this.#stepOut;
    this.#stepOut = null;
    if (ranOut !== null) return { preempted: ranOut };
    this.#step = null;
    this.#disarm();
    if ("err" in out) {
      this.#rollbackIfOpen();
      throw out.err;
    }
    try {
      if (!this.#capi.autocommit(this.#db.pointer!)) this.#db.exec("COMMIT");
    } catch (e) {
      this.#rollbackIfOpen();
      throw webSqlError(e);
    }
    return { done: out.ok };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const s of this.#statements.values()) {
      try {
        s.finalize();
      } catch {
        // Ignore finalize errors so remaining statements and the db handle are still closed.
      }
    }
    this.#statements.clear();
    try {
      this.#db.close();
    } catch {
      // Closing a damaged or already-closed handle must not leak a raw SQLite3Error.
    }
  }
}

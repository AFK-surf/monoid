// The database as the station's main thread asks it, timed. The main thread answers every device and every agent: a
// query of seconds holds them all (on a machine short of memory, one that reads the pages of a table from the disk took
// half a minute, 2026-10-25). A statement run, all of its rows, or an exec, that took SLOW_MS or more is said in the log
// with its SQL and who asked it: never what it was given, which may be someone's words.
import { performance } from "node:perf_hooks";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { log } from "../ops/log.ts";
import { askedBy, noWaits, waited, WAITED_MS, type Waits } from "../ops/waits.ts";
import { foreground } from "./backfill.ts";

/// A statement on the main thread taking this long is said.
export const SLOW_MS = 200;

/// Its SQL on one line, cut where it gets long.
export function shortSql(sql: string): string {
  const one = sql.replace(/\s+/g, " ").trim();
  return one.length > 300 ? `${one.slice(0, 300)}…` : one;
}

/// Says a statement that took `ms` (null rows: one that answers none, or one), and who asked it (`askedBy`); `failed`:
/// what it failed with, if it did.
export type Said = (sql: string, ms: number, rows: number | null, by: string, failed?: string) => void;

const inLog: Said = (sql, ms, rows, by, failed) =>
  log.warn("store", "a slow query on the main thread", { ms: Math.round(ms), ...(rows !== null ? { rows } : {}), ...(failed !== undefined ? { failed } : {}), by, sql: shortSql(sql) });

/// What the main thread's statements took since `takeQueries` was last asked: many of a few milliseconds each, none
/// slow, hold it as long as one that is (a page read from the disk at each, on a machine short of memory).
let queried = noWaits();

export function takeQueries(): Waits {
  const taken = queried;
  queried = noWaits();
  return taken;
}

/// `db` with its statements' runs and execs timed (by `now`, ms), those of SLOW_MS or more told to `said`, and each put
/// down for `takeQueries`; as it is off the main thread (the readers': theirs hold no device), unless `said` is given.
export function timed(db: DatabaseSync, said: Said | null = isMainThread ? inLog : null, now: () => number = () => performance.now(), priority: Int32Array | null = null): DatabaseSync {
  if (said === null && priority === null) return db;
  const onSlow = said;
  const time = (fn: (...args: unknown[]) => unknown, target: object, args: unknown[], sqlOrStmt: string | StatementSync, withForeground: boolean): unknown => {
    const at = now();
    let answer: unknown;
    // One that fails is said too: a write waiting for another connection's lock fails once the busy time is out (5 s,
    // store.ts), as on a station while another process wrote (2026-11-02), and none of those waits was said.
    let failed: string | undefined;
    try {
      answer = withForeground && priority !== null ? foreground(priority, () => fn.apply(target, args)) : fn.apply(target, args);
      return answer;
    } catch (error) {
      failed = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const ms = now() - at;
      if (ms < WAITED_MS && ms < SLOW_MS) {
        queried.ms += ms;
        queried.calls++;
        if (ms > queried.longest) queried.longest = ms;
      } else {
        let by: string | null = null;
        const who = () => {
          if (by !== null) return by;
          const where: { stack?: string } = {};
          Error.captureStackTrace(where, time);
          return (by = askedBy(where.stack));
        };
        waited(queried, ms, who);
        if (ms >= SLOW_MS) {
          const sql = typeof sqlOrStmt === "string" ? sqlOrStmt : sqlOrStmt.sourceSQL;
          onSlow!(sql, ms, Array.isArray(answer) ? answer.length : null, who(), failed);
        }
      }
    }
  };
  const wrapStmt = (fn: (...args: unknown[]) => unknown, target: StatementSync, withForeground: boolean) =>
    (...args: unknown[]) => time(fn, target, args, target, withForeground);
  const wrapExec = (fn: (sql: string) => void, target: DatabaseSync) =>
    (sql: string) => time(fn as (...args: unknown[]) => unknown, target, [sql], sql, true);
  const wrapForeground = (fn: (...args: unknown[]) => unknown, target: object, p: Int32Array) =>
    (...args: unknown[]) => foreground(p, () => fn.apply(target, args));
  const statement = (s: StatementSync): StatementSync => {
    let allFn: ((...args: unknown[]) => unknown) | undefined;
    let getFn: ((...args: unknown[]) => unknown) | undefined;
    let runFn: ((...args: unknown[]) => unknown) | undefined;
    return new Proxy(s, {
      get(target, key) {
        if (key === "all") {
          if (allFn === undefined) {
            const raw = target.all as (...args: unknown[]) => unknown;
            allFn = onSlow === null ? raw.bind(target) : wrapStmt(raw, target, false);
          }
          return allFn;
        }
        if (key === "get") {
          if (getFn === undefined) {
            const raw = target.get as (...args: unknown[]) => unknown;
            getFn = onSlow === null ? raw.bind(target) : wrapStmt(raw, target, false);
          }
          return getFn;
        }
        if (key === "run") {
          if (runFn === undefined) {
            const raw = target.run as (...args: unknown[]) => unknown;
            runFn = onSlow === null
              ? (priority === null ? raw.bind(target) : wrapForeground(raw, target, priority))
              : wrapStmt(raw, target, true);
          }
          return runFn;
        }
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
  const prepare = (...args: Parameters<DatabaseSync["prepare"]>) => statement(db.prepare(...args));
  const callExec = (sql: string) => db.exec(sql);
  const exec = onSlow === null
    ? (priority === null ? callExec : (sql: string) => foreground(priority, () => db.exec(sql)))
    : wrapExec(callExec, db);
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return prepare;
      if (key === "exec") return exec;
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

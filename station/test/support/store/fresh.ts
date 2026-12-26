// A store as the last station on Node made it, for a test that hands one to the station of today
// (test/fixtures/node-store.sql), and the rows such a test puts in it.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";

const SCHEMA = new URL("../../fixtures/node-store.sql", import.meta.url);

/// The version that station's store said (`PRAGMA user_version`).
export const NODE_STORE_VERSION = 13;

/// The store at `path`: made as that station made a new one where there is none (at `now`), opened as it is where there is.
export function openStore(path: string, now = Date.now()): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  if (db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get() === undefined) {
    const sql = readFileSync(SCHEMA, "utf8").replaceAll(":now", String(now)).replaceAll(":epoch", `'${randomBytes(16).toString("hex")}'`);
    db.exec(`BEGIN IMMEDIATE;\n${sql}\nCOMMIT;`);
  }
  return db;
}

/// Makes the store at `path` and leaves it closed.
export const makeStore = (path: string): void => openStore(path).close();

/// The statements `insert` made of each store: the store's triggers make one slow to prepare, and a test puts thousands.
const inserts = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
/// A row of `table`, by its columns' names.
export function insert(db: DatabaseSync, table: string, row: Record<string, string | number | null>): void {
  const names = Object.keys(row);
  const sql = `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
  let made = inserts.get(db);
  if (made === undefined) inserts.set(db, made = new Map());
  let one = made.get(sql);
  if (one === undefined) made.set(sql, one = db.prepare(sql));
  one.run(...Object.values(row));
}

/// What a chat's agent was told of its proposal is still to be said to the project (`proposal_outcomes`): null where
/// there is none.
export function unsyncedOutcome(db: DatabaseSync, thread: number, n: number): { project: string; opId: string } | null {
  const row = db.prepare("SELECT project, info_op_id FROM proposal_outcomes WHERE thread = ? AND n = ? AND status = 'accepted' AND info_synced = 0 AND info_op_id <> ''").get(thread, n) as
    { project: string | null; info_op_id: string } | undefined;
  return row === undefined || !row.project ? null : { project: row.project, opId: row.info_op_id };
}

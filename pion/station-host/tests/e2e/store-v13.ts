// A station's database of version 13 as it stood while empty (store-v13.sql: every table, index, trigger and first row,
// as the Node station's store/schema.ts made them), for the suites that run the reader alone, with no station to make
// one. A test with a station takes what that made (`emptyStore`, fault-replica-retire-harness.ts).
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const SQL = readFileSync(new URL("./store-v13.sql", import.meta.url), "utf8");

export function makeStore(db: DatabaseSync): void {
  db.exec(SQL);
}

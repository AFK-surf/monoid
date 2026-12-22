// An account database as the TypeScript client core made it (`fixtures/ts-core-made.json`, read off databases it made):
// what a device that ran the web or the desktop app before the Pion core holds, for the tests that open such a one.
import fs from "node:fs";

export const TS_MADE = JSON.parse(fs.readFileSync(new URL("./fixtures/ts-core-made.json", import.meta.url), "utf8"));

/// `sql` (anything with `exec`) made as the TypeScript core made `name` (`migrated`, `full`, `firstFound`, `before`):
/// on a database that has it already, nothing is made again.
export function tsMade(sql, name) {
  const lines = TS_MADE.schemas[name];
  if (!Array.isArray(lines)) throw new Error(`no TypeScript-made schema ${name}`);
  sql.exec(lines.join("\n"));
}

/// The TypeScript core's migrations on its `full` database opened again: what they make that the first open did not.
export function tsMadeAgain(sql) {
  tsMade(sql, "full");
  sql.exec(TS_MADE.schemas.fullAgain.join("\n"));
}

import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { DirectoryDb } from "../src/directory/db.ts";
import type { Env } from "../src/env.ts";

/** In-memory SQLite adapter matching Cloudflare Durable Object SQL storage semantics for unit tests. */
export function directoryDb(sqlite: DatabaseSync, env: Env = {} as Env): DirectoryDb {
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      }
      if (args.length === 0) sqlite.exec(query);
      else sqlite.prepare(query).run(...args);
      return { toArray: () => [] };
    },
  };
  // (as the Durable Object's: all of it or none of it)
  const transactionSync = <T>(run: () => T): T => {
    sqlite.exec("SAVEPOINT tx");
    try {
      const out = run();
      sqlite.exec("RELEASE tx");
      return out;
    } catch (error) {
      sqlite.exec("ROLLBACK TO tx; RELEASE tx");
      throw error;
    }
  };
  return new DirectoryDb({ storage: { sql, transactionSync } } as unknown as DurableObjectState, env);
}

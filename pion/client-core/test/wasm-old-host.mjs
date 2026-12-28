// What a page from before the Pion core left on the device, read and written as the web's worker did then: an
// account's database opened on the pool of OPFS files (`web/src/core/wasm-sql.ts` `openWasmDb`, one handle a name),
// the device's IndexedDB values (`web/src/core/web-idb.ts`), the names' collation (`client/collate.ts`) and the
// databases' file names. The browser tests seed and read back with it what the Pion core must take over unchanged.
import { collate } from "../../../client/collate.ts";
import { openWasmDb } from "../../../web/src/core/wasm-sql.ts";
import { WebStorage } from "../../../web/src/core/web-idb.ts";

/// The words an IndexedDB failure is said in: its key (no test reads them).
export const idbWords = key => key;

/// An account's database's file name, as the clients make it of its subject (`client/core-ts/src/data.ts` `dbName`,
/// `core_runtime`'s `encode_account_db_name`): every byte but `[A-Za-z0-9-]` as `_` and its two hex digits.
export function dbName(sub) {
  return `account-${[...new TextEncoder().encode(sub)].map(b => (/[A-Za-z0-9-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `_${b.toString(16).padStart(2, "0")}`)).join("")}`;
}

export class OldHost {
  #storage = new WebStorage(idbWords);
  #sqlite;
  #loading = null;
  #open = new Map();

  constructor(sqlite) {
    this.#sqlite = sqlite;
  }

  collate(names) {
    return collate(names);
  }

  async openDb(name) {
    this.#loading ??= this.#sqlite();
    const sql = await openWasmDb(await this.#loading, name);
    this.#open.get(name)?.close();
    this.#open.set(name, sql);
    return sql;
  }

  async storageGet(key) {
    return (await this.#storage.get(key)) ?? null;
  }

  storageSet(key, value) {
    return this.#storage.set(key, value);
  }

  storageDelete(key) {
    return this.#storage.delete(key);
  }
}

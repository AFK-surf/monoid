import { type WasmDb, type WasmSqlite, wasmCapiOf } from "./wasm-sql.ts";

export const CORE_LOCK = "stillfail-core";

/**
 * SQLite's WASM build and its pool of OPFS files (opfs-sahpool), loaded by the worker running the core alone: the
 * pool holds every file it has, so no other worker could.
 */
export async function loadSqlite(requirePool = false): Promise<WasmSqlite & { pause(): void; readonly hasPool: boolean }> {
  const { default: init } = await import("@sqlite.org/sqlite-wasm");
  const sqlite3 = await init();
  // Pre-allocate headroom so sql.open can open existing and new databases synchronously without JSPI.
  // (a build or context without the VFS at all fails as one whose install rejects)
  const pool = await Promise.resolve().then(() =>
    sqlite3.installOpfsSAHPoolVfs({ name: "stillfail", directory: "/stillfail-core", initialCapacity: 12 })).catch((error: unknown) => {
    if (requirePool) throw error;
    console.error("still.fail core: no OPFS pool:", error);
    return null;
  });
  // A freeze can leave the pool smaller than its initial capacity. Each database needs
  // a slot for its journal even before the first write creates it.
  const files = new Set(pool?.getFileNames());
  if (pool && typeof pool.getCapacity === "function" && pool.getCapacity() - files.size < 6) {
    await pool.reserveMinimumCapacity(files.size + 6);
  }
  let ready = Promise.resolve();
  let inFlight = 0;
  return {
    // A browser without OPFS's synchronous handles (a private window, partitioned storage) has no pool: its owner
    // keeps the databases in memory this run (pion-sqlite.ts).
    hasPool: pool !== null,
    openSync(path) {
      if (!pool) throw new Error("OPFS is not available here");
      try {
        const db = new pool.OpfsSAHPoolDb(path);
        files.add(path).add(path + "-journal");
        return db as unknown as WasmDb;
      } catch (error) {
        for (const name of pool.getFileNames()) files.add(name);
        throw error;
      }
    },
    open(path) {
      inFlight++;
      const result = ready.then(async () => {
        if (!pool) throw new Error("OPFS is not available here");
        const journal = path + "-journal";
        const extra = Number(!files.has(path)) + Number(!files.has(journal));
        await pool.reserveMinimumCapacity(files.size + extra);
        const db = new pool.OpfsSAHPoolDb(path);
        files.add(path).add(journal);
        return db as unknown as WasmDb;
      });
      // The next open waits for this one. A failed open can still leave a file in the pool.
      ready = result.then(
        () => { inFlight--; },
        () => {
          inFlight--;
          for (const name of pool?.getFileNames() ?? []) files.add(name);
        },
      );
      return result;
    },
    memory: () => new sqlite3.oo1.DB(":memory:") as never,
    unlink(path) {
      const removed = pool?.unlink(path) ?? false;
      files.delete(path);
      return removed;
    },
    reserve(extra) {
      const task = ready.then(async () => {
        if (pool) await pool.reserveMinimumCapacity(files.size + extra);
      });
      ready = task.then(() => {}, () => {
        for (const name of pool?.getFileNames() ?? []) files.add(name);
      });
      return task;
    },
    freeCapacity: () => (pool && inFlight === 0 && typeof pool.getCapacity === "function" ? Math.max(0, pool.getCapacity() - files.size) : 0),
    capi: wasmCapiOf(sqlite3),
    pause: () => { pool?.pauseVfs() },
  };
}

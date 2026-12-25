import { type WasmDb, type WasmJournal, type WasmSqlite, wasmCapiOf } from "./wasm-sql.ts";
import { retryBoot } from "../app/boot-fetch.ts";

export const CORE_LOCK = "stillfail-core";

/// The journal the web's databases are opened in from the next `loadSqlite`: "wal" or "truncate" whatever this browser
/// is, "auto" (the default) as `loadSqlite` decides. For tests, a fault being looked into and a rollout held back.
export function setSqliteJournal(mode: WasmJournal | "auto"): void {
  (globalThis as { __STILLFAIL_SQLITE_JOURNAL__?: string }).__STILLFAIL_SQLITE_JOURNAL__ = mode;
}

export type LoadedWasmSqlite = WasmSqlite & {
  pause(): void;
  readonly hasPool: boolean;
  readonly opfsUnavailable: boolean;
  unlinkPersisted(paths: readonly string[]): Promise<void>;
};

export type LoadSqliteOptions = {
  delays?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
};

/**
 * SQLite's WASM build and its pool of OPFS files (opfs-sahpool), loaded by the worker running the core alone: the
 * pool holds every file it has, so no other worker could.
 */
export async function loadSqlite(requirePool = false, options: LoadSqliteOptions = {}): Promise<LoadedWasmSqlite> {
  const { default: init } = await retryBoot(() => import("@sqlite.org/sqlite-wasm"));
  const sqlite3 = await retryBoot(() => init());
  // Pre-allocate headroom so sql.open can open existing and new databases synchronously without JSPI, and probe
  // the OPFS flush cost in parallel so first-visit journal detection does not add a serial round-trip.
  // Only await journalP when the pool actually succeeded so a pool failure degrades immediately to memory mode.
  const journalP = journalFor("stillfail-core").catch((): WasmJournal => "truncate");
  let opfsUnavailable = false;
  let pool: Awaited<ReturnType<typeof sqlite3.installOpfsSAHPoolVfs>> | null = null;
  try {
    pool = await installPoolWithRetry(sqlite3, options);
  } catch (error: unknown) {
    if (requirePool) throw error;
    if (isTransientOpfsLockError(error)) {
      console.error("still.fail core: OPFS pool locked after retries:", error);
      throw error;
    }
    opfsUnavailable = isPermanentOpfsUnavailableError(error);
    console.error("still.fail core: no OPFS pool:", error);
    pool = null;
  }
  const journal = pool ? await journalP : "truncate";
  // Each database needs a slot for its journal even before the first write creates it, and in WAL its log too (one
  // SQLite cannot make as it opens or as it first writes fails SQLITE_CANTOPEN).
  const sides = journal === "wal" ? ["-journal", "-wal"] : ["-journal"];
  const headroom = 3 * (1 + sides.length);
  // A freeze can leave the pool smaller than its initial capacity.
  const files = new Set(pool?.getFileNames());
  if (pool && typeof pool.getCapacity === "function" && pool.getCapacity() - files.size < headroom) {
    await pool.reserveMinimumCapacity(files.size + headroom);
  }
  // A database's own file and the ones SQLite makes beside it.
  const named = (path: string) => [path, ...sides.map(side => path + side)];
  let ready = Promise.resolve();
  let inFlight = 0;
  return {
    // A browser without OPFS's synchronous handles (a private window, partitioned storage) has no pool: its owner
    // keeps the databases in memory this run (pion-sqlite.ts).
    hasPool: pool !== null,
    opfsUnavailable,
    journal,
    slots: 1 + sides.length,
    openSync(path) {
      if (!pool) throw new Error("OPFS is not available here");
      try {
        const db = new pool.OpfsSAHPoolDb(path);
        for (const name of named(path)) files.add(name);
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
        const extra = named(path).filter(name => !files.has(name)).length;
        await pool.reserveMinimumCapacity(files.size + extra);
        const db = new pool.OpfsSAHPoolDb(path);
        for (const name of named(path)) files.add(name);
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
    unlinkPersisted(paths) {
      if (pool) inFlight++;
      const task = ready.then(async () => {
        if (pool) {
          for (const path of paths) {
            pool.unlink(path);
            files.delete(path);
          }
          return;
        }
        if (opfsUnavailable) return;
        if (!(await hasOpfsDirectory("stillfail-core"))) return;
        let tempPool: Awaited<ReturnType<typeof sqlite3.installOpfsSAHPoolVfs>>;
        try {
          tempPool = await installPoolWithRetry(sqlite3, options);
        } catch (error: unknown) {
          if (isPermanentOpfsUnavailableError(error)) return;
          throw error;
        }
        try {
          await unpausePoolWithRetry(tempPool, options);
          for (const path of paths) tempPool.unlink(path);
        } finally {
          try { tempPool.pauseVfs(); } catch {}
        }
      });
      const finish = () => { if (pool) inFlight--; };
      ready = task.then(finish, finish);
      return task;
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

export const OPFS_LOCK_RETRY_DELAYS = [50, 150, 350, 750, 1500] as const;

const POOL_OPTIONS = {
  name: "stillfail",
  directory: "/stillfail-core",
  initialCapacity: 12,
  preserveOnInitFailure: true,
  forceReinitIfPreviouslyFailed: true,
} as const;

const TRANSIENT_LOCK_NAMES = new Set(["NoModificationAllowedError", "InvalidStateError"]);
const TRANSIENT_LOCK_MSG = /NoModificationAllowedError|InvalidStateError|Access Handles cannot be created/i;
const PERMANENT_UNAVAILABLE_NAMES = new Set(["SecurityError", "NotSupportedError", "TypeError"]);
const PERMANENT_UNAVAILABLE_MSG = /Missing required OPFS APIs|too old for opfs-sahpool|OPFS (?:is )?unavailable|createSyncAccessHandle/i;

function errorChain(error: unknown): Array<{ name: string; message: string }> {
  const out: Array<{ name: string; message: string }> = [];
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth++) {
    if (typeof cur === "object") {
      const obj = cur as { name?: unknown; message?: unknown; cause?: unknown };
      out.push({
        name: typeof obj.name === "string" ? obj.name : "",
        message: typeof obj.message === "string" ? obj.message : "",
      });
      cur = obj.cause;
    } else {
      out.push({ name: "", message: String(cur) });
      break;
    }
  }
  return out;
}

export function isTransientOpfsLockError(error: unknown): boolean {
  for (const { name, message } of errorChain(error)) {
    if (TRANSIENT_LOCK_NAMES.has(name) || TRANSIENT_LOCK_MSG.test(message)) return true;
  }
  return false;
}

export function isPermanentOpfsUnavailableError(error: unknown): boolean {
  if (isTransientOpfsLockError(error)) return false;
  for (const { name, message } of errorChain(error)) {
    if (PERMANENT_UNAVAILABLE_NAMES.has(name) || PERMANENT_UNAVAILABLE_MSG.test(message)) return true;
  }
  return false;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // timer: bounded backoff retrying transient OPFS SAH pool lock contention
    setTimeout(resolve, ms);
  });
}

async function retryOpfsLock<T>(fn: () => Promise<T>, options: LoadSqliteOptions): Promise<T> {
  const delays = options.delays ?? OPFS_LOCK_RETRY_DELAYS;
  const wait = options.sleep ?? sleepMs;
  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) {
      const delay = delays[attempt - 1] ?? 0;
      if (delay > 0) await wait(delay);
    }
    try {
      return await fn();
    } catch (error: unknown) {
      lastError = error;
      if (attempt === delays.length || !isTransientOpfsLockError(error)) throw error;
    }
  }
  throw lastError;
}

async function installPoolWithRetry<S extends { installOpfsSAHPoolVfs(opts: typeof POOL_OPTIONS): Promise<unknown> }>(
  sqlite3: S,
  options: LoadSqliteOptions,
): Promise<Awaited<ReturnType<S["installOpfsSAHPoolVfs"]>>> {
  return retryOpfsLock(
    () => Promise.resolve().then(() => sqlite3.installOpfsSAHPoolVfs(POOL_OPTIONS)) as Promise<Awaited<ReturnType<S["installOpfsSAHPoolVfs"]>>>,
    options,
  );
}

async function unpausePoolWithRetry(
  pool: { isPaused?(): boolean; unpauseVfs?(): Promise<unknown> },
  options: LoadSqliteOptions,
): Promise<void> {
  if (typeof pool.isPaused !== "function" || !pool.isPaused() || typeof pool.unpauseVfs !== "function") return;
  await retryOpfsLock(() => pool.unpauseVfs!(), options);
}

async function hasOpfsDirectory(directory: string): Promise<boolean> {
  try {
    const nav = (globalThis as { navigator?: Navigator }).navigator;
    if (typeof nav?.storage?.getDirectory !== "function") return false;
    const root = await nav.storage.getDirectory();
    await root.getDirectoryHandle(directory, { create: false });
    return true;
  } catch (error: unknown) {
    if ((error as { name?: unknown } | null)?.name === "NotFoundError") return false;
    if (isPermanentOpfsUnavailableError(error)) return false;
    return true;
  }
}

/// The flush of one fresh page this long or longer (ms, the best of three) is one a disk takes: OPFS of a profile kept
/// on disk (Chromium measured 2-8 ms), where WAL's one flush a checkpoint beats TRUNCATE's two a commit (a commit of
/// ~65 pages: median 12 ms to 2 ms, test/browser/opfs-wal-bench.mjs). Where flushing costs nothing (0.00-0.01 ms: an
/// incognito window's OPFS, held in memory) every write is slow instead, and the commit a WAL checkpoint lands on stalls
/// for hundreds of ms to seconds (p95 140-260 ms against TRUNCATE's 115-120), so TRUNCATE stays.
const DISK_FLUSH_MS = 0.25;

/// The journal for the pool's databases (`setSqliteJournal`): WAL only on Chromium (the one engine measured) where a
/// flush costs what a disk's does, TRUNCATE elsewhere and wherever that cannot be known. EXCLUSIVE locking keeps WAL's
/// index in the heap (opfs-sahpool has no shared memory): one worker holds the pool (worker.ts), so nothing is lost.
async function journalFor(directory: string): Promise<WasmJournal> {
  try {
    const asked = (globalThis as { __STILLFAIL_SQLITE_JOURNAL__?: string }).__STILLFAIL_SQLITE_JOURNAL__;
    if (asked === "wal" || asked === "truncate") return asked;
    type Brands = { userAgentData?: { brands?: readonly { brand: string }[] } };
    const nav = (globalThis as { navigator?: Navigator & Brands }).navigator;
    if (!nav?.userAgentData?.brands?.some(b => b.brand === "Chromium") || typeof nav.storage?.getDirectory !== "function") return "truncate";
    return await flushCosts(await (await nav.storage.getDirectory()).getDirectoryHandle(directory, { create: true }));
  } catch {
    return "truncate";
  }
}

/// What flushing costs in `dir`, measured once and kept beside the pool's files (a byte: 1 WAL, 2 TRUNCATE), so a
/// start pays for the four flushes only the first time on this origin (an incognito window, whose OPFS goes with it,
/// every time, where a flush is free).
async function flushCosts(dir: FileSystemDirectoryHandle): Promise<WasmJournal> {
  const handle = await dir.getFileHandle("journal", { create: true });
  const kept = await handle.getFile();
  if (kept.size === 1) {
    const [byte] = new Uint8Array(await kept.arrayBuffer());
    if (byte === 1 || byte === 2) return byte === 1 ? "wal" : "truncate";
  }
  type Sync = { write(data: Uint8Array, at: { at: number }): number; flush(): void; truncate(size: number): void; close(): void };
  const sah = await (handle as FileSystemFileHandle & { createSyncAccessHandle(): Promise<Sync> }).createSyncAccessHandle();
  try {
    const page = new Uint8Array(4096);
    let best = Infinity;
    for (let i = 1; i <= 3; i++) {
      page[0] = i;
      sah.write(page, { at: 0 });
      const t0 = performance.now();
      sah.flush();
      best = Math.min(best, performance.now() - t0);
    }
    const journal: WasmJournal = best >= DISK_FLUSH_MS ? "wal" : "truncate";
    sah.truncate(0);
    sah.write(new Uint8Array([journal === "wal" ? 1 : 2]), { at: 0 });
    sah.flush();
    return journal;
  } finally {
    sah.close();
  }
}

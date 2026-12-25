// Host rebuildable build-cache governance on `"dedicated"` machines (`station/src/ops/disk.ts` `MachineRole`).
//
// Invariants:
// - `"personal"` machines perform ZERO syscalls outside `<data>` (even `~/stillfail-ci` is untouched).
// - `"dedicated"` machines clean ONLY hardcoded producer-contract caches owned by the station's OS UID:
//   `<home>/stillfail-ci/<app>/mbc/<2hex>/<40hex>` for each `<app>` of `MBC_APP_DIRS` (`libs/ui/tools/mbc/mbc.mbt`
//   touches unit dirs on hit and holds POSIX `flock(LOCK_EX)` on `<40hex>.lock` while compiling; idle `ok=12h`,
//   `soft=3h`, `low=1h`).
//   Skipped on Windows where `mbc_lock` is a no-op.
// - Never unlinks `<40hex>.lock` (preserves POSIX inode identity for concurrent `mbc_lock` waiters); acquires
//   non-blocking `flock(LOCK_EX | LOCK_NB)` with `O_NOFOLLOW`, re-stats unit mtime under the lock, removes only
//   the `<40hex>/` unit directory, and releases the lock.
// - Cross-volume pressure safety: if `<data>` is on `"soft"`/`"low"` pressure while the home directory lives on a
//   different filesystem (or `<data>` device ID is unknown), clamps to the `"ok"` window rather than
//   skipping or accelerating eviction on an unrelated volume.
// - Suppresses pressure-shortened windows for 6h (`EXTERNAL_NO_GAIN_BACKOFF_MS`) when removing >= 64 MiB of
//   logical cache files increases free disk space by < 64 MiB (e.g. blocks pinned by external Btrfs snapshots).
import { chmod, readFile, lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { platform } from "../platform/index.ts";
import { diskFree, type MachineRole } from "./disk.ts";
import { wall } from "./fibers.ts";
import { log } from "./log.ts";
import { endCommand, startCommand } from "./processes.ts";
import { yieldLoop } from "./walk.ts";

const MiB = 1024 ** 2;
// The app's build cache roots under `~/stillfail-ci` whose `mbc/` is reclaimed: the old name (`mbui`) and the new
// (`app`). Nothing writes the new one until stations sweeping both are on every channel, as an older station sweeps
// only the old one; the old one goes once nothing has written it for a week (`upkeep.pion` `MBC_APP_DIR_OLD`/`_NEW` alike).
export const MBC_APP_DIRS = ["mbui", "app"] as const;
const HOUR = 3_600_000;

export const EXTERNAL_CACHES_EVERY_MS = HOUR;
export const EXTERNAL_CACHES_PRESSURE_MS = 30 * 60_000;
export const EXTERNAL_NO_GAIN_BYTES = 64 * MiB;
export const EXTERNAL_NO_GAIN_BACKOFF_MS = 6 * HOUR;

export const MBC_IDLE_OK_MS = 12 * HOUR;
export const MBC_IDLE_SOFT_MS = 3 * HOUR;
export const MBC_IDLE_LOW_MS = HOUR;

const HEX2_RE = /^[0-9a-f]{2}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const LOCK_HELPER_TIMEOUT_MS = 5_000;

export type FlockAttempt =
  | { status: "acquired"; release: () => Promise<void> }
  | { status: "missing" }
  | { status: "busy" }
  | { status: "error" };

export type TryFlockFn = (lockPath: string, create: boolean) => Promise<FlockAttempt>;

export type NoGainState = { until: number };

export type DedicatedCacheCleanResult = {
  mbcUnitsRemoved: number;
  cacheEntriesRemoved: number;
  logicalBytesRemoved: number;
  noGainBackoffTriggered: boolean;
};

const PYTHON_FLOCK_HELPER = `
import errno, fcntl, os, stat, sys
held = {}
seq = 0
for raw in sys.stdin:
    line = raw.rstrip("\\r\\n")
    if not line:
        continue
    parts = line.split("\\t")
    op = parts[0]
    if op == "LOCK":
        create = parts[1] == "1"
        path = parts[2]
        flags = (os.O_CREAT | os.O_RDWR if create else os.O_RDWR) | os.O_APPEND | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(path, flags, 0o600)
        except OSError as e:
            if not create and e.errno in (errno.ENOENT, errno.ENOTDIR):
                sys.stdout.write("MISSING\\n")
            else:
                sys.stdout.write("ERR\\n")
            sys.stdout.flush()
            continue
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                os.close(fd)
                sys.stdout.write("ERR\\n")
                sys.stdout.flush()
                continue
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as e:
            os.close(fd)
            if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
                sys.stdout.write("BUSY\\n")
            else:
                sys.stdout.write("ERR\\n")
            sys.stdout.flush()
            continue
        seq += 1
        tok = str(seq)
        held[tok] = fd
        sys.stdout.write("OK\\t" + tok + "\\n")
        sys.stdout.flush()
    elif op == "UNLOCK":
        tok = parts[1]
        fd = held.pop(tok, None)
        if fd is not None:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass
        sys.stdout.write("DONE\\n")
        sys.stdout.flush()
`;

class SubprocessFlockSession {
  readonly #child;
  #buffer = "";
  #pending: ((line: string | null) => void) | null = null;
  #closed = false;

  private constructor(child: ReturnType<typeof startCommand>) {
    this.#child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.#buffer += chunk;
      this.#drain();
    });
    const markClosed = () => {
      this.#closed = true;
      const waiter = this.#pending;
      this.#pending = null;
      waiter?.(null);
    };
    child.once("error", (err) => {
      log.warn("upkeep", "python3 flock helper failed for dedicated mbc cache cleanup", {
        error: (err as Error).message,
      });
      markClosed();
    });
    child.on("close", markClosed);
  }

  static open(): SubprocessFlockSession | null {
    if (platform.os === "windows") return null;
    try {
      const child = startCommand("python3", ["-I", "-u", "-c", PYTHON_FLOCK_HELPER], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      return new SubprocessFlockSession(child);
    } catch {
      return null;
    }
  }

  #drain(): void {
    if (this.#pending === null) return;
    const nl = this.#buffer.indexOf("\n");
    if (nl < 0) return;
    const line = this.#buffer.slice(0, nl).replace(/\r$/, "");
    this.#buffer = this.#buffer.slice(nl + 1);
    const waiter = this.#pending;
    this.#pending = null;
    waiter(line);
  }

  #ask(cmd: string): Promise<string | null> {
    if (this.#closed || !this.#child.stdin || this.#pending !== null) return Promise.resolve(null);
    return new Promise((resolve) => {
      // timer: a deadline to a process (non-blocking flock helper reply)
      const cancel = wall.after(LOCK_HELPER_TIMEOUT_MS, () => {
        if (this.#pending !== finish) return;
        this.#pending = null;
        this.close();
        resolve(null);
      });
      const finish = (line: string | null) => {
        cancel();
        resolve(line);
      };
      this.#pending = finish;
      this.#child.stdin!.write(`${cmd}\n`, (err) => {
        if (err && this.#pending === finish) {
          this.#pending = null;
          cancel();
          resolve(null);
        }
      });
      this.#drain();
    });
  }

  tryLock: TryFlockFn = async (lockPath, create) => {
    if (lockPath.includes("\n") || lockPath.includes("\r") || lockPath.includes("\t")) return { status: "error" };
    const reply = await this.#ask(`LOCK\t${create ? "1" : "0"}\t${lockPath}`);
    if (reply === null) return { status: "error" };
    if (reply.startsWith("OK\t")) {
      const tok = reply.slice(3);
      let released = false;
      return {
        status: "acquired",
        release: async () => {
          if (released) return;
          released = true;
          await this.#ask(`UNLOCK\t${tok}`);
        },
      };
    }
    if (reply === "MISSING") return { status: "missing" };
    if (reply === "BUSY") return { status: "busy" };
    return { status: "error" };
  };

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#child.stdin?.end();
    } catch {}
    endCommand(this.#child, "SIGTERM");
  }
}

async function verifyOwnedRealDir(
  dirPath: string,
  expectedUid: number | null,
  expectedDev?: number,
): Promise<{ dev: number; mtimeMs: number } | null> {
  const st = await lstat(dirPath).catch(() => null);
  if (st === null || !st.isDirectory() || st.isSymbolicLink()) return null;
  if (expectedDev !== undefined && Number(st.dev) !== expectedDev) return null;
  if (expectedUid !== null && Number(st.uid) !== expectedUid) return null;
  return { dev: Number(st.dev), mtimeMs: Number(st.mtimeMs) };
}

type Tier = "ok" | "soft" | "low";
const NATIVE_COLD_MS = 6 * HOUR;
const nativeIdle = { ok: 72, soft: 12, low: 6 };
const nativeBudget = { ok: 8, soft: 4, low: 2 };
const goIdle = { ok: 120, soft: 24, low: 6 };
const cargoIdle = { ok: 168, soft: 48, low: 12 };
const protectedName = (s: string) => /^(vf-|vesperforge-)/i.test(s);
const list = (path: string) => readdir(path).catch(() => [] as string[]);
const locked = (path: string) => lstat(path).then(() => true, (e) => e.code !== "ENOENT");
const remove = (path: string) => unlink(path).then(() => true, () => false);

type CachePass = {
  home: string;
  uid: number | null;
  dev: number;
  now: number;
  tier: Tier;
  dedicated: () => Promise<boolean> | boolean;
  bytes: number;
  removed: number;
};

async function directory(c: CachePass, path: string) {
  return verifyOwnedRealDir(path, c.uid, c.dev);
}

// A producer root can be replaced between cooperative steps.
async function validRoot(c: CachePass, root: string) {
  const base = dirname(root);
  if (!await directory(c, c.home)) return false;
  if (base === join(c.home, "Library", "Caches") && !await directory(c, dirname(base))) return false;
  return (await directory(c, base)) !== null && (await directory(c, root)) !== null;
}

async function owned(c: CachePass, path: string) {
  const st = await lstat(path).catch(() => null);
  return st && st.dev === c.dev && (c.uid === null || st.uid === c.uid) ? st : null;
}

async function regular(c: CachePass, path: string) {
  const st = await owned(c, path);
  return st?.isFile() ? st : null;
}

// Bound both stack depth and work under a producer lock. A partial tree can wait for another pass.
async function removeOwnedTreeBounded(c: CachePass, path: string, budget = { left: 65536, removedAny: false }, depth = 0): Promise<boolean> {
  const name = basename(path);
  if (--budget.left < 0 || depth > 64) return false;
  if (depth === 0 && (protectedName(name) || name.endsWith(".lock") || name === ".cargo-lock")) return false;
  const st = await owned(c, path);
  if (!st) return false;
  if (st.isDirectory()) {
    if (!await directory(c, path)) return false;
    if ((st.mode & 0o700) !== 0o700) await chmod(path, 0o700).catch(() => {});
    for (const child of await list(path)) {
      if (budget.left <= 0) break;
      await removeOwnedTreeBounded(c, join(path, child), budget, depth + 1);
    }
    if (!await rmdir(path).then(() => true, () => false)) return false;
    budget.removedAny = true;
    return true;
  }
  if ((!st.isFile() && !st.isSymbolicLink()) || !await remove(path)) return false;
  budget.removedAny = true;
  if (st.isFile()) c.bytes += st.size;
  return true;
}

async function nativeBytes(c: CachePass, path: string, depth = 2): Promise<number> {
  let total = 0;
  for (const name of await list(path)) {
    if (protectedName(name)) continue;
    const child = join(path, name);
    const st = await owned(c, child);
    if (st?.isFile()) total += st.size;
    else if (depth > 1 && st?.isDirectory() && await directory(c, child)) total += await nativeBytes(c, child, depth - 1);
  }
  return total;
}

async function nativeUse(c: CachePass, root: string, part: string, name: string) {
  const parent = join(root, part);
  const path = join(parent, name);
  if (!await directory(c, root) || !await directory(c, parent) || await locked(path + ".lock")) return null;
  const entry = await directory(c, path);
  if (!entry) return null;
  const access = join(root, ".access");
  const record = join(access, part, name);
  const stamp = await directory(c, access) && await directory(c, join(access, part)) && await regular(c, record);
  return { path, record: stamp ? record : null, used: Math.max(entry.mtimeMs, stamp?.mtimeMs ?? entry.mtimeMs) };
}

async function cleanNative(c: CachePass, root: string) {
  const prune = join(root, ".prune.lock");
  if (await locked(prune)) return;
  type Entry = { part: string; name: string; slot: string; used: number; bytes: number };
  const latest = new Map<string, Entry>();
  const entries: Entry[] = [];
  let total = 0;
  for (const part of await list(root)) {
    if (part.startsWith(".") || protectedName(part) || !await directory(c, join(root, part))) continue;
    for (const name of await list(join(root, part))) {
      const match = /^([a-z0-9-]+)-[a-f0-9]{24}$/.exec(name);
      if (!match || protectedName(name)) continue;
      const use = await nativeUse(c, root, part, name);
      if (!use) continue;
      const bytes = await nativeBytes(c, use.path);
      const slot = part + "/" + match[1];
      const entry = { part, name, slot, used: use.used, bytes };
      total += bytes;
      entries.push(entry);
      const prev = latest.get(slot);
      if (!prev || entry.used > prev.used || (entry.used === prev.used && name > prev.name)) latest.set(slot, entry);
    }
    await yieldLoop();
  }
  const eligible = (age: number) => age >= NATIVE_COLD_MS &&
    (age >= nativeIdle[c.tier] * HOUR || total > nativeBudget[c.tier] * 1024 ** 3);
  for (const e of entries.sort((a, b) => a.used - b.used)) {
    if (latest.get(e.slot) === e || !eligible(c.now - e.used)) continue;
    if (!await c.dedicated() || !await validRoot(c, root)) return;
    const use = await nativeUse(c, root, e.part, e.name);
    if (!use || use.used !== e.used || await locked(prune) || await locked(use.path + ".lock")) continue;
    if (await removeOwnedTreeBounded(c, use.path)) {
      total -= e.bytes;
      c.removed++;
      if (use.record && await directory(c, dirname(dirname(use.record))) &&
        await directory(c, dirname(use.record)) && await regular(c, use.record)) await remove(use.record);
    }
  }
}

async function cleanGo(c: CachePass, root: string) {
  for (const bucket of await list(root)) {
    const dir = join(root, bucket);
    if (!HEX2_RE.test(bucket) || !await directory(c, dir)) continue;
    let checked = 0;
    for (const name of await list(dir)) {
      if (checked++ % 64 === 0) {
        await yieldLoop();
        if (!await c.dedicated() || !await validRoot(c, root) || !await directory(c, dir)) return;
      }
      if (!/^[a-f0-9]{64}-[ad]$/.test(name)) continue;
      const path = join(dir, name);
      const st = await regular(c, path);
      if (st && c.now - st.mtimeMs >= goIdle[c.tier] * HOUR && await remove(path)) {
        c.removed++;
        c.bytes += st.size;
      }
    }
  }
}

async function idleCargo(c: CachePass, path: string) {
  const dir = await directory(c, path);
  if (!dir) return false;
  const tag = join(path, "CACHEDIR.TAG");
  const st = await regular(c, tag);
  const lock = await regular(c, join(path, ".cargo-lock"));
  if (!st || st.size > 4096 || !lock ||
    !(await readFile(tag, "utf8").catch(() => "")).startsWith("Signature: 8a477f597d28d172789f06886806bc55")) return false;
  let used = Math.max(dir.mtimeMs, lock.mtimeMs);
  for (const name of [".rustc_info.json", "debug", "release"]) {
    const child = await owned(c, join(path, name));
    if (child && !child.isSymbolicLink()) used = Math.max(used, child.mtimeMs);
  }
  return c.now - used >= cargoIdle[c.tier] * HOUR ? lock : null;
}

async function cleanCargo(c: CachePass, root: string, getLock: () => TryFlockFn) {
  for (const name of await list(root)) {
    if (protectedName(name) || !(name.endsWith("-target") || /^(cargo|rust)-target-/.test(name))) continue;
    await yieldLoop();
    if (!await c.dedicated() || !await validRoot(c, root)) return;
    const path = join(root, name);
    const before = await idleCargo(c, path);
    if (!before) continue;
    const lock = await getLock()(join(path, ".cargo-lock"), false);
    if (lock.status !== "acquired") continue;
    try {
      if (!await c.dedicated() || !await validRoot(c, root)) return;
      const after = await idleCargo(c, path);
      if (!after || after.ino !== before.ino) continue;
      const budget = { left: 65536, removedAny: false };
      for (const child of await list(path)) {
        if (budget.left <= 0) break;
        if (child === ".cargo-lock" || child === "CACHEDIR.TAG") continue;
        await removeOwnedTreeBounded(c, join(path, child), budget);
      }
      if (budget.removedAny) c.removed++;
    } finally {
      await lock.release();
    }
  }
}

export async function cleanDedicatedCaches(
  dataDir: string,
  role: MachineRole,
  tier: "ok" | "soft" | "low",
  now: number,
  options?: {
    homeDir?: string;
    uid?: number | null;
    tryLock?: TryFlockFn;
    freeBytes?: (path: string) => Promise<number>;
    noGain?: NoGainState;
    isDedicated?: () => Promise<boolean> | boolean;
  },
): Promise<DedicatedCacheCleanResult> {
  if (role !== "dedicated" || (platform.os === "windows" && !options?.tryLock) ||
    (options?.isDedicated && !await options.isDedicated())) {
    return { mbcUnitsRemoved: 0, cacheEntriesRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }

  const home = options?.homeDir ?? homedir();
  if (!home) {
    return { mbcUnitsRemoved: 0, cacheEntriesRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }
  const uid = options?.uid !== undefined ? options.uid : (typeof process.getuid === "function" ? process.getuid() : null);
  const homeSt = await verifyOwnedRealDir(home, uid);
  if (homeSt === null) {
    return { mbcUnitsRemoved: 0, cacheEntriesRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }

  const ciDir = join(home, "stillfail-ci");
  const dir = (path: string) => verifyOwnedRealDir(path, uid, homeSt.dev);
  const mbcDirs: string[] = [];
  if (await dir(ciDir)) {
    for (const app of MBC_APP_DIRS) {
      const appCiDir = join(ciDir, app);
      if (await dir(appCiDir) && await dir(join(appCiDir, "mbc"))) mbcDirs.push(join(appCiDir, "mbc"));
    }
  }
  const mbcSt = mbcDirs.length > 0;
  const cache = join(home, ".cache");
  const library = join(home, "Library");
  const roots: string[] = [];
  const hasCache = await dir(cache);
  if (hasCache) roots.push(cache);
  if (await dir(library) && await dir(join(library, "Caches"))) roots.push(join(library, "Caches"));
  if (!mbcSt && !roots.length) {
    return { mbcUnitsRemoved: 0, cacheEntriesRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }

  const realData = await realpath(dataDir).catch(() => dataDir);
  const dataSt = await lstat(realData).catch(() => null);
  const dataDev = dataSt?.isDirectory() ? Number(dataSt.dev) : null;
  const sameVolumeAsData = dataDev !== null && homeSt.dev === dataDev;

  const isPressure = (tier === "soft" || tier === "low") && sameVolumeAsData;
  const noGainActive = options?.noGain !== undefined && now < options.noGain.until;
  const effTier = isPressure && !noGainActive ? tier : "ok";

  const readFree = options?.freeBytes ?? diskFree;
  const freeBefore = isPressure && !noGainActive ? await readFree(dataDir).catch(() => null) : null;
  const mbcIdleMs = effTier === "low" ? MBC_IDLE_LOW_MS : effTier === "soft" ? MBC_IDLE_SOFT_MS : MBC_IDLE_OK_MS;

  const helperRef: { session: SubprocessFlockSession | null; warnedMissing: boolean } = {
    session: null,
    warnedMissing: false,
  };
  const getTryLock = (): TryFlockFn => {
    if (options?.tryLock) return options.tryLock;
    if (helperRef.session === null && !helperRef.warnedMissing) {
      helperRef.session = SubprocessFlockSession.open();
      if (helperRef.session === null) {
        helperRef.warnedMissing = true;
        log.warn("upkeep", "could not start python3 flock helper for dedicated mbc cache cleanup");
      }
    }
    if (helperRef.session !== null) return helperRef.session.tryLock;
    return async () => ({ status: "error" });
  };

  const pass: CachePass = {
    home, uid, dev: homeSt.dev, now, tier: effTier, dedicated: options?.isDedicated ?? (() => true), bytes: 0, removed: 0,
  };
  let mbcUnitsRemoved = 0;
  let logicalBytesRemoved = 0;

  try {
    mbc: for (const mbcDir of mbcDirs) {
      const buckets = (await list(mbcDir)).sort();
      for (const bucket of buckets) {
        if (options?.isDedicated && !(await options.isDedicated())) break mbc;
        if (!HEX2_RE.test(bucket)) continue;
        const bucketPath = join(mbcDir, bucket);
        if ((await verifyOwnedRealDir(bucketPath, uid, homeSt.dev)) === null) continue;
        const entries = await readdir(bucketPath).catch(() => [] as string[]);
        for (const unit of entries) {
          if (!HEX40_RE.test(unit) || !unit.startsWith(bucket)) continue;
          const unitPath = join(bucketPath, unit);
          const unitSt = await verifyOwnedRealDir(unitPath, uid, homeSt.dev);
          if (unitSt === null || now - unitSt.mtimeMs < mbcIdleMs) continue;

          const lockPath = join(bucketPath, `${unit}.lock`);
          const lockSt = await lstat(lockPath).catch(() => null);
          if (lockSt !== null && (!lockSt.isFile() || lockSt.isSymbolicLink() || (uid !== null && Number(lockSt.uid) !== uid))) {
            continue;
          }

          const attempt = await getTryLock()(lockPath, true);
          if (attempt.status !== "acquired") continue;
          try {
            if (options?.isDedicated && !(await options.isDedicated())) break mbc;
            const reSt = await verifyOwnedRealDir(unitPath, uid, homeSt.dev);
            if (reSt !== null && now - reSt.mtimeMs >= mbcIdleMs) {
              const children = await readdir(unitPath).catch(() => null);
              if (children !== null) {
                let unitBytes = 0;
                let validUnit = true;
                const verifiedFiles: string[] = [];
                for (const child of children) {
                  if (child !== "obj" && child !== "deps") {
                    validUnit = false;
                    break;
                  }
                  const cpath = join(unitPath, child);
                  const cst = await lstat(cpath).catch(() => null);
                  if (
                    cst === null ||
                    !cst.isFile() ||
                    cst.isSymbolicLink() ||
                    Number(cst.dev) !== homeSt.dev ||
                    (uid !== null && Number(cst.uid) !== uid)
                  ) {
                    validUnit = false;
                    break;
                  }
                  unitBytes += Number(cst.size);
                  verifiedFiles.push(cpath);
                }
                if (validUnit) {
                  let allUnlinked = true;
                  for (const fp of verifiedFiles) {
                    if (!(await unlink(fp).then(() => true, () => false))) {
                      allUnlinked = false;
                      break;
                    }
                  }
                  if (allUnlinked && (await rmdir(unitPath).then(() => true, () => false))) {
                    mbcUnitsRemoved++;
                    logicalBytesRemoved += unitBytes;
                  }
                }
              }
            }
          } finally {
            await attempt.release();
          }
        }
        await yieldLoop();
      }
    }
    for (const root of roots) {
      if (await pass.dedicated() && await validRoot(pass, join(root, "stillfail-native"))) await cleanNative(pass, join(root, "stillfail-native"));
    }
    for (const root of roots) {
      if (await pass.dedicated() && await validRoot(pass, join(root, "go-build"))) await cleanGo(pass, join(root, "go-build"));
    }
    if (hasCache && await pass.dedicated() && await dir(cache)) await cleanCargo(pass, cache, getTryLock);
    logicalBytesRemoved += pass.bytes;
  } finally {
    helperRef.session?.close();
  }

  let noGainBackoffTriggered = false;
  if (isPressure && !noGainActive && logicalBytesRemoved >= EXTERNAL_NO_GAIN_BYTES && freeBefore !== null) {
    const freeAfter = await readFree(dataDir).catch(() => null);
    if (freeAfter !== null && freeAfter - freeBefore < EXTERNAL_NO_GAIN_BYTES) {
      if (options?.noGain) options.noGain.until = now + EXTERNAL_NO_GAIN_BACKOFF_MS;
      noGainBackoffTriggered = true;
      log.warn("upkeep", "dedicated host cache pressure reclaim freed no physical disk space; backing off pressure window", {
        logicalBytesRemoved,
        freeDeltaBytes: freeAfter - freeBefore,
        backoffMs: EXTERNAL_NO_GAIN_BACKOFF_MS,
      });
    }
  }

  const cacheEntriesRemoved = pass.removed;
  if (mbcUnitsRemoved > 0 || cacheEntriesRemoved > 0) {
    log.info("upkeep", "cleaned idle dedicated host build caches", {
      tier: effTier,
      mbcUnitsRemoved, cacheEntriesRemoved,
      logicalBytesRemoved,
    });
  }

  return { mbcUnitsRemoved, cacheEntriesRemoved, logicalBytesRemoved, noGainBackoffTriggered };
}

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { binary, skip } from "../e2e/fault-replica-retire-harness.ts";

assert.equal(process.platform, "linux");
assert.equal(skip, false, String(skip));
assert.ok(binary);
console.log("steady host SHA256", createHash("sha256").update(readFileSync(binary)).digest("hex"));

const hz = Number(execFileSync("getconf", ["CLK_TCK"]));
function ticks(path: string) {
  const stat = readFileSync(path, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(fields[11]) + Number(fields[12]);
}

export function sample(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const get = (name: string) => {
    const n = Number(status.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1]);
    assert.ok(n > 0, name);
    return n;
  };
  return { ms: performance.now(), rss: get("VmRSS"), data: get("VmData"), threads: get("Threads"), ticks: ticks(`/proc/${pid}/stat`) };
}

/// What the process read so far (`/proc/<pid>/io`): bytes through read calls, page cache too (`rchar`), the calls
/// (`syscr`), and bytes from the disk itself (`read_bytes`).
export function io(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const text = readFileSync(`/proc/${pid}/io`, "utf8");
  const get = (name: string) => {
    const n = Number(text.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1]);
    assert.ok(Number.isSafeInteger(n), name);
    return n;
  };
  return { ms: performance.now(), rchar: get("rchar"), syscr: get("syscr"), readBytes: get("read_bytes") };
}

/// The bytes each thread of a pool read so far, by thread (one not there yet reads as none). A worker is `<pool>:<kind>`
/// while it has a job (`host_upkeep::sessions_pool_job`).
export function threadReads(pid: number, pool: string) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const reads = new Map<string, number>();
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    const dir = `/proc/${pid}/task/${tid}`;
    try {
      if (readFileSync(`${dir}/comm`, "utf8").trim().split(":")[0] !== pool) continue;
      const n = Number(readFileSync(`${dir}/io`, "utf8").match(/^rchar:\s+(\d+)/m)?.[1]);
      assert.ok(Number.isSafeInteger(n), pool);
      reads.set(tid, n);
    } catch (e) {
      // (a thread that ended since the directory was listed)
      if (!["ENOENT", "ESRCH"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
  }
  return reads;
}

// A bound on every thread (including host_sessions) without guessing a TID by CPU rank.
export function cpu(first: ReturnType<typeof sample>, last: ReturnType<typeof sample>) {
  return (last.ticks - first.ticks) * 100000 / (hz * (last.ms - first.ms));
}

function opener(args: string[]) {
  const observer = spawn("python3", [fileURLToPath(new URL("./opens.py", import.meta.url)), ...args], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(observer, "close");
  const lines = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    observer.stdin.write("\n");
    const result = await lines.next();
    assert.ok(!result.done, "watcher terminated");
    return JSON.parse(result.value) as Record<string, number>;
  };
  const close = async () => {
    observer.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, "inotify observer failed");
  };
  return { lines, read, close };
}

export async function observe(root: string, config: string) {
  const { lines, read: counts, close } = opener([root, config]);
  assert.equal((await lines.next()).value, "ready");
  const read = async () => (await counts()) as { directory: number; config: number; repaired?: number };
  readdirSync(root);
  readFileSync(config);
  assert.deepEqual(await read(), { directory: 1, config: 1 }, "inotify positive control");
  return { read, close };
}

/// Opens of each named file, each checked once by a read of the test's own (a positive control).
export async function observeFiles(files: Record<string, string>) {
  const { lines, read, close } = opener(Object.entries(files).flatMap(([name, path]) => ["--watch", `${name}=${path}`]));
  assert.equal((await lines.next()).value, "ready");
  for (const path of Object.values(files)) readFileSync(path);
  assert.deepEqual(await read(), Object.fromEntries(Object.keys(files).map(name => [name, 1])), "inotify positive control");
  return { read, close };
}

// The processes a process started itself and that still run, each with its command line: read for that process alone
// (Linux: /proc/<pid>/task/*/children; macOS: `pgrep -P`), never by listing the whole machine, whose `ps` can be larger
// than a pipe's buffer and come back cut off. A look that fails throws: "none" is only ever what was seen.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

export type ChildProcessRow = { pid: number; command: string };

export function childProcesses(pid: number): ChildProcessRow[] {
  return process.platform === "linux" ? linuxChildren(pid) : pgrepChildren(pid);
}

// Linux `/proc/<pid>/*` returns ENOENT when a task exits before open() and ESRCH (from proc_single_show) when it
// exits between open() and read(). Any other error (e.g. EACCES) still throws.
export function isProcessGoneError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

export function linuxChildren(
  pid: number,
  fs: { readdirSync: typeof readdirSync; readFileSync: typeof readFileSync } = { readdirSync, readFileSync },
): ChildProcessRow[] {
  const rows: ChildProcessRow[] = [];
  let tasks: string[];
  try {
    tasks = fs.readdirSync(`/proc/${pid}/task`);
  } catch (error) {
    if (isProcessGoneError(error)) return [];
    throw error;
  }
  for (const task of tasks) {
    let listed: string;
    try {
      listed = fs.readFileSync(`/proc/${pid}/task/${task}/children`, "utf8");
    } catch (error) {
      // (a thread that ended since the directory was read has no children left to tell)
      if (isProcessGoneError(error)) continue;
      throw error;
    }
    for (const child of listed.split(/\s+/).filter(Boolean).map(Number)) {
      let command: string;
      try {
        command = fs.readFileSync(`/proc/${child}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      } catch (error) {
        if (isProcessGoneError(error)) continue;
        throw error;
      }
      rows.push({ pid: child, command });
    }
  }
  return rows;
}

// (pgrep and ps say "none matched" by exiting 1 with nothing written; any other end is a failed look)
function failed(what: string, r: ReturnType<typeof spawnSync>): Error | null {
  if (r.error) return r.error;
  if (r.signal !== null) return new Error(`${what} ended by ${r.signal}`);
  if (r.status === 0) return null;
  if (r.status === 1 && String(r.stdout).trim() === "" && String(r.stderr).trim() === "") return null;
  return new Error(`${what} failed (${r.status}): ${String(r.stderr).trim()}`);
}

export function pgrepChildren(pid: number): ChildProcessRow[] {
  const found = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  const e = failed(`pgrep -P ${pid}`, found);
  if (e) throw e;
  const pids = found.stdout.split(/\s+/).filter(Boolean);
  if (pids.length === 0) return [];
  const listed = spawnSync("ps", ["-o", "pid=,command=", "-p", pids.join(",")], { encoding: "utf8" });
  const f = failed(`ps -p ${pids.join(",")}`, listed);
  if (f) throw f;
  return listed.stdout.split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter((m) => m !== null)
    .map((m) => ({ pid: Number(m![1]), command: m![2]! }));
}

/// One process's `ps -o <field>=` for `pid`, its error thrown: "" only where no such process is.
export function psField(pid: number, field: string): string {
  const r = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" });
  const e = failed(`ps -o ${field}= -p ${pid}`, r);
  if (e) throw e;
  return r.stdout.trim();
}

// The processes a process started itself and that still run, each with its command line: read for that process alone
// (Linux: /proc/<pid>/task/*/children; macOS: `pgrep -P`), never by listing the whole machine, whose `ps` can be larger
// than a pipe's buffer and come back cut off. A look that fails throws: "none" is only ever what was seen.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

export type ChildProcessRow = { pid: number; command: string };

export function childProcesses(pid: number): ChildProcessRow[] {
  return process.platform === "linux" ? linuxChildren(pid) : pgrepChildren(pid);
}

function linuxChildren(pid: number): ChildProcessRow[] {
  const rows: ChildProcessRow[] = [];
  let tasks: string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  for (const task of tasks) {
    let listed: string;
    try {
      listed = readFileSync(`/proc/${pid}/task/${task}/children`, "utf8");
    } catch (error) {
      // (a thread that ended since the directory was read has no children left to tell)
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const child of listed.split(/\s+/).filter(Boolean).map(Number)) {
      let command: string;
      try {
        command = readFileSync(`/proc/${child}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      rows.push({ pid: child, command });
    }
  }
  return rows;
}

function pgrepChildren(pid: number): ChildProcessRow[] {
  const found = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  if (found.error) throw found.error;
  // (pgrep: 0 some matched, 1 none did, anything else it failed)
  if (found.status === 1) return [];
  if (found.status !== 0) throw new Error(`pgrep -P ${pid} failed (${found.status}): ${found.stderr}`);
  const pids = found.stdout.split(/\s+/).filter(Boolean);
  if (pids.length === 0) return [];
  const listed = spawnSync("ps", ["-o", "pid=,command=", "-p", pids.join(",")], { encoding: "utf8" });
  if (listed.error) throw listed.error;
  // (ps exits 1 when none of them still runs)
  if (listed.status !== 0 && listed.stdout.trim() !== "") throw new Error(`ps -p failed (${listed.status}): ${listed.stderr}`);
  return listed.stdout.split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter((m) => m !== null)
    .map((m) => ({ pid: Number(m![1]), command: m![2]! }));
}

/// One process's `ps -o <field>=` for `pid`, its error thrown: "" only where the process is gone.
export function psField(pid: number, field: string): string {
  const r = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0 && r.stdout.trim() !== "") throw new Error(`ps -o ${field}= -p ${pid} failed (${r.status}): ${r.stderr}`);
  return r.stdout.trim();
}


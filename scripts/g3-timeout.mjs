// Hard wall-clock watchdog for G3 (Linux + macOS, zero GNU `timeout` dependency).
// On timeout it asks `.test.(ts|mts|mjs|js)` descendants for a SIGUSR2 hang dump (matching
// scripts/check.sh's open_tests protocol), prints any $STILLFAIL_TEST_HUNG reports, then
// terminates only the detached child process group we spawned (never pid <= 1).
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const sep = process.argv.indexOf("--");
const defaultMs = Number(process.argv[2]);
const envMs = process.env.STILLFAIL_G3_TIMEOUT_MS ? Number(process.env.STILLFAIL_G3_TIMEOUT_MS) : NaN;
const timeoutMs = Number.isFinite(envMs) && envMs > 0 ? envMs : defaultMs;
const cmd = sep >= 0 ? process.argv[sep + 1] : undefined;
const args = sep >= 0 ? process.argv.slice(sep + 2) : [];

if (sep < 3 || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || !cmd) {
  process.stderr.write("usage: node g3-timeout.mjs <timeout-ms> -- <command> [args...]\n");
  process.exit(2);
}

const isSafePid = (pid) =>
  typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;

function safeKill(pid, signal, group = false) {
  if (!isSafePid(pid)) return false;
  try {
    process.kill(group ? -pid : pid, signal);
    return true;
  } catch {
    return false;
  }
}

function readArgs(pid) {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    } catch {
      return "";
    }
  }
  const r = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

function readChildren(pid) {
  const out = [];
  if (process.platform === "linux") {
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const cpid = Number(entry);
        if (!isSafePid(cpid)) continue;
        try {
          const stat = readFileSync(`/proc/${cpid}/stat`, "utf8");
          const close = stat.lastIndexOf(")");
          if (close < 0) continue;
          const ppid = Number(stat.slice(close + 2).split(" ")[1]);
          if (ppid === pid) out.push(cpid);
        } catch {}
      }
      return out;
    } catch {}
  }
  const r = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  if (r.status !== 0) return out;
  for (const line of r.stdout.split(/\s+/)) {
    const cpid = Number(line);
    if (isSafePid(cpid)) out.push(cpid);
  }
  return out;
}

function descendants(rootPid) {
  if (!isSafePid(rootPid)) return [];
  const seen = new Set();
  const stack = [rootPid];
  const result = [];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const cpid of readChildren(cur)) {
      if (seen.has(cpid)) continue;
      seen.add(cpid);
      result.push(cpid);
      stack.push(cpid);
    }
  }
  return result;
}

function isSingleTestFile(cmdline) {
  const m = cmdline.match(/\.test\.(?:ts|mts|mjs|js)\b/g);
  return m !== null && m.length === 1;
}

function psLine(pid) {
  const r = spawnSync("ps", ["-o", "pid=,stat=,pcpu=,etime=,args=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

const delay = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

const child = spawn(cmd, args, {
  stdio: "inherit",
  detached: true,
});
const childPid = child.pid;
let settled = false;
let timedOut = false;
let interrupted = null;
let stopPromise = null;

const exited = new Promise((resolve) => {
  child.once("error", (err) => {
    settled = true;
    process.stderr.write(`[g3-timeout] failed to spawn ${cmd}: ${err.message}\n`);
    resolve({ code: 127, signal: null });
  });
  child.once("close", (code, signal) => {
    settled = true;
    resolve({ code, signal });
  });
});

// A report is there once it has words: a process makes its file first and writes it after.
const reported = (path) => (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0;

async function dumpHung(rootPid) {
  if (!isSafePid(rootPid)) return;
  const hungDir = process.env.STILLFAIL_TEST_HUNG;
  const tree = [rootPid, ...descendants(rootPid)];
  const signaled = [];
  for (const pid of tree) {
    const cmdline = readArgs(pid);
    if (isSingleTestFile(cmdline) && !cmdline.includes("scripts/native.ts") && safeKill(pid, "SIGUSR2", false)) {
      signaled.push(pid);
    }
  }
  if (signaled.length > 0) {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (!hungDir || signaled.every((pid) => reported(join(hungDir, String(pid))))) break;
      await delay(100);
    }
    for (const pid of signaled) {
      const reportPath = hungDir ? join(hungDir, String(pid)) : "";
      if (reportPath && reported(reportPath)) {
        try {
          process.stderr.write(`[g3-timeout] SIGUSR2 dump (pid ${pid}):\n${readFileSync(reportPath, "utf8")}`);
        } catch {}
      } else {
        const info = psLine(pid);
        process.stderr.write(`[g3-timeout] pid ${pid} did not answer SIGUSR2${info ? `: ${info}` : ""}\n`);
      }
      for (const cpid of descendants(pid)) {
        const info = psLine(cpid);
        if (info) process.stderr.write(`[g3-timeout]   under pid ${pid}: ${info}\n`);
      }
    }
  } else {
    for (const pid of tree.slice(0, 12)) {
      const info = psLine(pid);
      if (info) process.stderr.write(`[g3-timeout] still running: ${info}\n`);
    }
  }
}

function stopGroup(reason, exitCode) {
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    if (!settled && isSafePid(childPid)) {
      if (reason === "timeout") {
        process.stderr.write(`[g3-timeout] exceeded ${timeoutMs}ms; requesting hang dump before stopping\n`);
        await dumpHung(childPid);
      }
      safeKill(childPid, "SIGTERM", true);
      await Promise.race([exited, delay(2000)]);
      if (!settled) {
        safeKill(childPid, "SIGKILL", true);
        await Promise.race([exited, delay(1000)]);
      }
    }
    process.exit(exitCode);
  })();
  return stopPromise;
}

const timer = setTimeout(() => {
  if (settled) return;
  timedOut = true;
  void stopGroup("timeout", 124);
}, timeoutMs);
timer.unref?.();

process.on("SIGTERM", () => {
  if (settled) return;
  interrupted = 143;
  void stopGroup("SIGTERM", 143);
});
process.on("SIGINT", () => {
  if (settled) return;
  interrupted = 130;
  void stopGroup("SIGINT", 130);
});

const done = await exited;
clearTimeout(timer);
if (timedOut) {
  await stopGroup("timeout", 124);
} else if (interrupted !== null) {
  await stopGroup("signal", interrupted);
} else {
  process.exit(done.code ?? (done.signal ? 128 : 1));
}

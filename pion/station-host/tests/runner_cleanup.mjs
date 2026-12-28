// Shared cleanup helpers for compiled-ELF station E2E tests (`rig_tunnel.mjs`, `peers.mjs`).
//
// `stillfail-station-pion` intentionally leaves detached `stillfail-runner` + child agent
// processes alive on SIGTERM so handover can re-adopt them. Every PID signaled here is
// identity-verified against `root` (or live ppid === verified runner) so reused PIDs are
// never signaled on shared hosts.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { psField } from "../../../station/test/child-processes.ts";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function readProcCmdline(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      return null;
    }
  }
  const out = psField(pid, "args");
  return out.length > 0 ? out : null;
}

function readProcPpid(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return null;
      const ppid = Number(stat.slice(closeParen + 2).split(" ")[1]);
      return Number.isInteger(ppid) ? ppid : null;
    } catch {
      return null;
    }
  }
  const out = psField(pid, "ppid");
  const ppid = Number(out);
  return out !== "" && Number.isInteger(ppid) ? ppid : null;
}

export function collectOwnedRunnerTargets(root) {
  const needles = [root];
  try {
    const rp = realpathSync(root);
    if (rp !== root) needles.push(rp);
  } catch {}
  const dataDirs = [root];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) dataDirs.push(join(root, entry.name));
    }
  } catch {}
  const children = new Map();
  const runners = new Set();
  const validPid = (v) => typeof v === "number" && Number.isInteger(v) && v > 1 && v !== process.pid && v !== process.ppid;
  for (const dataDir of dataDirs) {
    const runnersDir = join(dataDir, "run", "runners");
    if (!existsSync(runnersDir)) continue;
    for (const name of readdirSync(runnersDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const info = JSON.parse(readFileSync(join(runnersDir, name), "utf8"));
        let verifiedRunner = null;
        if (validPid(info.runner)) {
          const cmd = readProcCmdline(info.runner);
          if (cmd && needles.some((d) => cmd.includes(d))) {
            verifiedRunner = info.runner;
            runners.add(info.runner);
          }
        }
        for (const [v, killGroup] of [[info.pgid, true], [info.pid, false]]) {
          if (!validPid(v)) continue;
          const cmd = readProcCmdline(v);
          const ownedByCmd = Boolean(cmd && needles.some((d) => cmd.includes(d)));
          const ownedByRunner = verifiedRunner !== null && readProcPpid(v) === verifiedRunner;
          if (ownedByCmd || ownedByRunner) {
            children.set(v, (children.get(v) ?? false) || killGroup);
          }
        }
      } catch {}
    }
  }
  const targets = [];
  for (const [pid, killGroup] of children) targets.push({ pid, killGroup });
  for (const pid of runners) {
    if (!children.has(pid)) targets.push({ pid, killGroup: false });
  }
  return targets;
}

export async function cleanupTestRoot(root) {
  const targets = collectOwnedRunnerTargets(root);
  const killed = [];
  for (const { pid, killGroup } of targets) {
    if (isPidAlive(pid) || (killGroup && isGroupAlive(pid))) {
      killed.push({ pid, killGroup });
      if (killGroup) {
        try { process.kill(-pid, "SIGKILL"); } catch {}
      }
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
  if (killed.length > 0) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (killed.every(({ pid, killGroup }) => !isPidAlive(pid) && (!killGroup || !isGroupAlive(pid)))) break;
      await delay(25);
    }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

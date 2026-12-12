// Ends the process groups jobs of a test left, and waits until they are gone, not only signalled: the file's process
// looks for what it left as it exits (setup-env.mjs), and a group signalled a moment before was still there for it
// (check-station 135586660366: test/admit.test.ts). Called after the Jobs is shut down, so nothing new starts meanwhile;
// a group still there is signalled again (a shell that forked as it was killed).
import { groupAlive, signalGroup } from "../src/ops/group.ts";

export async function killGroups(pgids: Iterable<number | null>, timeoutMs = 5000): Promise<void> {
  const groups = [...new Set([...pgids].filter(signalledGroup))];
  const by = Date.now() + timeoutMs;
  for (let still = groups; still.length > 0 && Date.now() <= by; still = still.filter(groupAlive)) {
    for (const g of still) signalGroup(g, "SIGKILL");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/// Whether `pid` is a process group a test may signal: a number past 1. Never 0 (`kill(0)`: the test's own group),
/// never -1 or below (`kill(-1)`: every process of the user), never a pid not yet had (`undefined`, `null`).
export const signalledGroup = (pid: unknown): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 1;

/// `signal` to the process group `pid` leads (one a test started detached), only where it is one (`signalledGroup`);
/// one gone already is none. `kill`: a test's own.
export function killGroupOf(pid: number | null | undefined, signal: NodeJS.Signals = "SIGKILL", kill: (pid: number, signal: NodeJS.Signals) => void = process.kill): void {
  if (!signalledGroup(pid)) return;
  try {
    kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

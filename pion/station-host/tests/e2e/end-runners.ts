// What a station leaves as it stops: its agents' runners, for the next station to take up. A test that starts no next
// one ends them by what their files say, and waits till they are gone. A signal alone is not enough: the runners run at
// a lower CPU priority than the test, so on a busy machine one is still there as the file ends, and counts as a leak
// (station/test/setup-env.mjs).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { killGroups } from "../../../../station/test/kill-groups.ts";

/// Ends the runners of the station whose data is `data`, and their agents: the runner and its agent each lead a group.
/// For a station given the test's whole environment. One given an environment of its own has no mark of this test file:
/// `killGroups` refuses its processes, and the check for leaks does not count them.
export async function endRunners(data: string): Promise<void> {
  const runners = join(data, "run", "runners");
  const groups: number[] = [];
  for (const f of existsSync(runners) ? readdirSync(runners).filter((n) => n.endsWith(".json")) : []) {
    try {
      const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
      for (const id of [info.pgid, info.runner]) if (typeof id === "number") groups.push(id);
    } catch {
      // (one being written, or removed since)
    }
  }
  await killGroups(groups);
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

type Input = { changed: string; GITHUB_EVENT_NAME: string; GITHUB_REF: string; range: string };

// Source the same planner as plan-covers. A subshell per case keeps even
// unexported variables and arrays local. Pass paths as arguments, never code.
export function planMatrix(items: Input[]) {
  const args = items.flatMap(({ changed, GITHUB_EVENT_NAME, GITHUB_REF, range }) =>
    [changed, GITHUB_EVENT_NAME, GITHUB_REF, range]);
  const body = `PLAN_SOURCE=1; . scripts/plan.sh
while (( $# )); do
  ( changed=$1; export GITHUB_EVENT_NAME=$2 GITHUB_REF=$3 range=$4; decide; print )
  printf '\\0'
  shift 4
done`;
  const rows = execFileSync("bash", ["-c", body, "plan-matrix", ...args], { encoding: "utf8" }).split("\0");
  assert.equal(rows.pop(), "");
  assert.equal(rows.length, items.length);
  return rows.map((raw) => {
    const flags: Record<string, string> = {};
    for (const line of raw.trimEnd().split("\n")) {
      const at = line.indexOf("=");
      assert.ok(at > 0, line);
      flags[line.slice(0, at)] = line.slice(at + 1);
    }
    return { raw, flags };
  });
}

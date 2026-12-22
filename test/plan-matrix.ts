import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

const exec = promisify(execFile);

type Input = { changed: string; GITHUB_EVENT_NAME: string; GITHUB_REF: string; range: string };

// Source the same planner as plan-covers. A subshell per case keeps even
// unexported variables and arrays local. Pass paths as arguments, never code.
export async function planMatrix(items: Input[]) {
  // Keep each shell's argument list short and concatenate contiguous slices in input order.
  const size = Math.max(12, Math.ceil(items.length / 4));
  const batches = [];
  for (let i = 0; i < items.length; i += size) batches.push(runBatch(items.slice(i, i + size)));
  return (await Promise.all(batches)).flat();
}

async function runBatch(items: Input[]) {
  const args = items.flatMap(({ changed, GITHUB_EVENT_NAME, GITHUB_REF, range }) =>
    [changed, GITHUB_EVENT_NAME, GITHUB_REF, range]);
  const body = `PLAN_SOURCE=1; . scripts/plan.sh
while (( $# )); do
  ( changed=$1; export GITHUB_EVENT_NAME=$2 GITHUB_REF=$3 range=$4; decide; print )
  printf '\\0'
  shift 4
done`;
  const { stdout } = await exec("bash", ["-c", body, "plan-matrix", ...args], { encoding: "utf8", maxBuffer: 16 << 20 });
  const rows = stdout.split("\0");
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

type Env = Partial<Omit<Input, "changed">>;
type Check = (flags: Record<string, string>, raw: string) => void;

// Collect cases across tests, but run each assertion in the test that owns it.
export function planBatch(event: string, range = "x..y") {
  const inputs = new Map<string, Input>();
  const results = new Map<string, Awaited<ReturnType<typeof planMatrix>>[number]>();
  function group() {
    const checks: (() => void)[] = [];
    function checkPlan(paths: string | string[], env: Env, check: Check) {
      const input = {
        changed: typeof paths === "string" ? paths : paths.join("\n"),
        GITHUB_EVENT_NAME: event, GITHUB_REF: "refs/heads/branch", range, ...env,
      };
      const key = JSON.stringify(input);
      inputs.set(key, input);
      checks.push(() => {
        const { flags, raw } = results.get(key)!;
        check(flags, raw);
      });
    }
    return { checkPlan, verify: () => { for (const check of checks) check(); } };
  }
  async function run() {
    const keys = [...inputs.keys()];
    const plans = await planMatrix([...inputs.values()]);
    keys.forEach((key, i) => results.set(key, plans[i]!));
  }
  return { group, run };
}

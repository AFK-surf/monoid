import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const check = readFileSync(new URL("./check.sh", import.meta.url), "utf8");
// Use the same shell conditions and grep patterns as check.sh. Record the commands
// without starting a nested check or installing any packages.
const patterns = check.match(/^  native_(?:full_re|plan_wf_re|wf_skip|wf_static_skip)=.*$/gm).join("\n");
const guards = check.split(/^  fi$/m).filter(block =>
  block.includes("test/pipeline-gates.test.ts") || block.includes("test/native-missing-plan.test.ts")
).map(block => block.slice(block.lastIndexOf("\n  if ")) + "\n  fi").join("\n");
function commands(path) {
  return execFileSync("sh", ["-ec", `
    changed=$1
    tests_ran=0
    ${check.match(/^touches\(\).*$/m)[0]}
    step() { shift; printf '%s\\n' "$*"; }
    ${patterns}
    ${guards}
  `, "check", path], { cwd: new URL("..", import.meta.url), encoding: "utf8" }).trim().split("\n");
}

test("workflow and action changes run all pipeline gates and the native workflow checks", () => {
  const full = "node --test test/pipeline-gates.test.ts";
  const filtered = path => {
    const [pipeline, native] = commands(path);
    assert.equal(pipeline, full, path);
    const match = native.match(/^node --test --test-skip-pattern=(.*) test\/native-missing-plan\.test\.ts$/);
    assert.ok(match, path);
    return match[1];
  };
  const skip = filtered(".github/workflows/preview.yml");
  assert.equal(filtered(".github/workflows/stable.yml"), skip);
  const planners = filtered(".github/workflows/pipeline.yml");
  assert.equal(filtered(".github/workflows/pion-station-main.yml"), planners);
  assert.equal(filtered(".github/actions/setup/action.yml"), planners);
  for (const name of ["pipeline.yml plan splits", "pipeline.yml plan natives", "plan asks pion-station-main"]) {
    assert.match(name, new RegExp(skip));
    assert.doesNotMatch(name, new RegExp(planners));
  }
  for (const pattern of [skip, planners]) {
    for (const name of ["main-natives-linux.yml plan", "one part's key", "wait-shell.sh under with-timeout.sh"]) {
      assert.match(name, new RegExp(pattern));
    }
    assert.doesNotMatch("a new workflow guard", new RegExp(pattern));
  }
  for (const path of [".github/workflows/main-natives-linux.yml", "scripts/native.ts", "scripts/plan.sh",
    "scripts/acquire-shell-station.sh", "scripts/acquire-pipeline-natives.sh", "scripts/wait-shell.sh"]) {
    assert.deepEqual(commands(path), [full, "node --test test/native-missing-plan.test.ts test/native-release-fallback.test.ts"], path);
  }
  assert.equal(filtered(".github/workflows/stable.yml\n.github/actions/setup/action.yml"), planners);
  assert.deepEqual(commands("scripts/native.ts\n.github/workflows/pipeline.yml"), commands("scripts/native.ts"));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const tap = execFileSync(process.execPath, [
    "--test", "--test-reporter=tap", `--test-skip-pattern=${skip}`, "test/native-missing-plan.test.ts",
  ], { cwd: new URL("..", import.meta.url), encoding: "utf8", env });
  const passed = tap.split("\n").filter(line => /^\s*ok \d+ - /.test(line) && !line.includes("# SKIP"));
  for (const name of ["every Add-MpPreference", "pion-tui.yml and pion-wasm-vm.yml",
    "pion-station-main runs launcher guards", "pion-station checks out", "check-base and check-linux"]) {
    assert.ok(passed.some(line => line.includes(name)), tap);
  }
});

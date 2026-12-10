// The cloud's tests run in exactly one of the pipeline's jobs that run scripts/check.sh: with no part named they are
// part ts's (a local run), with parts named only part cloud-tests' (CI's check-base). Each job that runs the check names
// its parts, so none runs everything, and one names cloud-tests, so an `all` run (a change to CI) runs them once,
// neither skipped nor twice. A change to the parts or to check.sh's two gates fails here first.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pipeline = readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8");
const check = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");

const jobs = [...pipeline.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|(?![\s\S]))/gm)].map((m) => ({ name: m[1]!, body: m[2]! }));
const checking = jobs.filter((j) => /scripts\/check\.sh (all|full)/.test(j.body));

// part() as check.sh has it: any part when none is named.
const part = (parts: string, p: string) => parts.trim() === "" || ` ${parts} `.includes(` ${p} `);
const runsCloud = (parts: string) =>
  (parts.trim() === "" && part(parts, "ts")) || (parts.trim() !== "" && part(parts, "cloud-tests"));

test("every job that runs check.sh names its parts", () => {
  assert.ok(checking.length >= 5, `found ${checking.map((j) => j.name)}`);
  for (const j of checking) assert.match(j.body, /^      STILLFAIL_CHECK_PART: \S/m, `${j.name} names STILLFAIL_CHECK_PART`);
});

test("the cloud's tests run in exactly one of them", () => {
  const cloud = checking.filter((j) => runsCloud(j.body.match(/^      STILLFAIL_CHECK_PART: (.+)$/m)![1]!));
  assert.deepEqual(cloud.map((j) => j.name), ["check-base"]);
});

test("check.sh gates them so: part ts only with no part named, part cloud-tests only with parts named", () => {
  const steps = [...check.matchAll(/^(.*)\n(?:.*\n){0,2}?.*remembered "tests: cloud"/gm)];
  assert.equal((check.match(/remembered "tests: cloud"/g) ?? []).length, 2, "two places name the step");
  assert.match(check, /if \[ \$full = 1 \] && \[ -z "\$\{STILLFAIL_CHECK_PART:-\}" \]; then\n(?:\s*#.*\n)*\s*remembered "tests: cloud"/,
    "part ts runs them only when no part is named");
  assert.match(check, /if \[ -n "\$\{STILLFAIL_CHECK_PART:-\}" \] && part cloud-tests && \[ \$full = 1 \] && touches "\$ts_cloud"; then\n(?:.*\n){0,3}\s*remembered "tests: cloud"/,
    "part cloud-tests runs them only when parts are named");
  void steps;
});

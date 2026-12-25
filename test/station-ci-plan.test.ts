// Which changes to CI run the station's tests (check-station, check-station-pr) and a branch's release smoke:
// scripts/plan.sh's station_ci and release_ci, and the comparison of pipeline.yml they ask, scripts/pipeline-closure.rb.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

// A git hook runs this with the repository's own GIT_DIR and GIT_INDEX_FILE set: this test's `git init` then made the
// repository itself bare (every worktree of it refused after). The test's repository is its own.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];

const root = join(import.meta.dirname, "..");
const FILE = ".github/workflows/pipeline.yml";
const pipeline = readFileSync(join(root, FILE), "utf8");

const repo = mkdtempSync(join(tmpdir(), "station-ci-"));
after(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
git("init", "-q");
mkdirSync(join(repo, dirname(FILE)), { recursive: true });
/** A commit whose pipeline.yml is `text`; without one, a commit that has none. */
function commit(text: string | null): string {
  if (text === null) git("rm", "-q", "--cached", "--ignore-unmatch", FILE);
  else {
    writeFileSync(join(repo, FILE), text);
    git("add", FILE);
  }
  git("commit", "-q", "--allow-empty", "-m", "c");
  return git("rev-parse", "HEAD");
}
/** `file` of the repository, each YAML alias resolved. */
const read = (file: string) => JSON.parse(execFileSync("ruby", ["-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))"],
  { input: readFileSync(join(root, file), "utf8"), encoding: "utf8", maxBuffer: 16 << 20 }));
type Step = { uses?: string; env?: Record<string, string>; with?: Record<string, string>; run?: string };
type Job = { uses?: string; needs?: string | string[]; steps: Step[] };
/** Those jobs and every job they need, at any depth. */
function needed(jobs: Record<string, Job>, own: string[]): Set<string> {
  const all = new Set(own);
  for (const name of all) for (const need of [jobs[name]!.needs ?? []].flat()) all.add(need);
  return all;
}
/** pipeline.yml with `from`, which it holds, changed to `to`; `at`: the first one after that line. */
function edit(from: string, to: string, at = ""): string {
  const start = at ? pipeline.indexOf(at) : 0;
  assert.ok(start >= 0, `pipeline.yml has ${at}`);
  const i = pipeline.indexOf(from, start);
  assert.ok(i >= 0, `pipeline.yml has ${from}`);
  return pipeline.slice(0, i) + to + pipeline.slice(i + from.length);
}
const run = (command: string, args: string[], env: NodeJS.ProcessEnv, stdin = "") =>
  new Promise<{ code: number; stdout: string }>((resolve) => {
    const child = execFile(command, args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } },
      (error, stdout) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout }));
    child.stdin!.end(stdin);
  });
async function same(base: string, head: string): Promise<boolean> {
  const { code, stdout } = await run("ruby", ["--disable-gems", join(root, "scripts/pipeline-closure.rb"), base, head, "check-station", "check-station-pr"], {});
  assert.equal(stdout, code === 0 ? "same\n" : "", "says same exactly when it exits 0");
  return code === 0;
}
async function plan(changed: string[], range: string, env: NodeJS.ProcessEnv = {}) {
  const { code, stdout } = await run("bash", [join(root, "scripts/plan.sh")],
    { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1", PLAN_SOURCE: "", range, ...env }, changed.join("\n") + "\n");
  assert.equal(code, 0, "plan.sh");
  return Object.fromEntries(stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}
/** A PATH with what plan.sh runs but Ruby. */
function withoutRuby(): string {
  const bin = mkdtempSync(join(repo, "bin-"));
  for (const tool of ["bash", "sh", "sed", "grep", "cat", "git", "date", "sleep", "dirname", "mktemp", "rm", "uname", "tr", "sort"]) {
    symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(bin, tool));
  }
  return bin;
}

const base = commit(pipeline);
const elsewhere = commit(edit("timeout-minutes: ", "timeout-minutes: 1", "\n  desktop-win:\n"));
const stationJob = commit(edit("STILLFAIL_NODE_TEST_JOBS: 4", "STILLFAIL_NODE_TEST_JOBS: 3", "\n  check-station:\n"));
const invalid = commit(pipeline + "\n  bad: [\n");
const missing = commit(null);

test("a change to other jobs, or to comments, leaves the station's tests as they were", async () => {
  for (const [what, head] of [
    ["the same file", base],
    ["desktop-win", elsewhere],
    ["check-mac", commit(edit("timeout-minutes: ", "timeout-minutes: 1", "\n  check-mac:\n"))],
    ["a comment", commit(edit("  check-station:\n", "  # said anew\n  check-station:\n"))],
    ["a new job", commit(pipeline + "\n  another:\n    runs-on: ubuntu-24.04\n    steps: [{ run: 'true' }]\n")],
    ["the name", commit(edit("name: pipeline", "name: other"))],
  ] as const) assert.equal(await same(base, head), true, what);
});

test("a change to what the station's tests run on runs them", async () => {
  const cases: [string, string][] = [
    ["check-station", stationJob],
    ["check-station-pr", commit(edit("timeout-minutes: 5", "timeout-minutes: 4", "\n  check-station-pr:\n"))],
    ["an anchor of its own (&check-station-sparse)", commit(edit("            /bin/\n", "", "&check-station-sparse"))],
    ["an anchor of another job (&checkout-seeded-run)", commit(edit("set -euo pipefail", "set -eu", "&checkout-seeded-run"))],
    ["a job added to needs", commit(edit("needs: [plan, ", "needs: [check-rust, plan, ", "\n  check-station:\n"))],
    ["needs of a job it needs", commit(edit("needs: plan\n", "needs: [plan, check-rust]\n", "\n  natives-build-linux:\n"))],
    ["a value's type, quoted or not", commit(edit("STILLFAIL_NODE_TEST_JOBS: 4", "STILLFAIL_NODE_TEST_JOBS: '4'", "\n  check-station:\n"))],
    ["a job gone", commit(edit("\n  check-station-pr:\n", "\n  check-station-changed:\n"))],
  ];
  for (const job of ["plan", "natives-build-linux", "natives-readers-linux"]) {
    cases.push([job, commit(edit("runs-on: ", "runs-on: x-", `\n  ${job}:\n`))]);
  }
  cases.push(["env", commit(edit("\nenv:\n", "\nenv:\n  ADDED: '1'\n"))]);
  cases.push(["permissions", commit(edit("\npermissions:\n", "\npermissions:\n  packages: read\n"))]);
  cases.push(["on", commit(edit("default: false", "default: true", "\n  workflow_dispatch:\n"))]);
  cases.push(["concurrency", commit(edit("cancel-in-progress: ", "cancel-in-progress: true # "))]);
  for (const added of ["defaults: { run: { shell: sh } }", "run-name: x"]) cases.push([added, commit(edit("\njobs:\n", `\n${added}\njobs:\n`))]);
  for (const [what, head] of cases) assert.equal(await same(base, head), false, what);
});

test("jobs needed at any depth, merge keys and what Ruby and GitHub read apart are compared", async () => {
  const small = (over: { deep?: string; merged?: string; value?: string; extra?: string }) => commit(`on: push
jobs:
  deep: { runs-on: ${over.deep ?? "a"} }
  middle: { needs: deep, runs-on: a }
  apart:
    env: &shared { V: ${over.merged ?? "1"} }
  check-station:
    needs: [middle]
    env: { <<: *shared, W: ${over.value ?? "yes"} }
  check-station-pr: { runs-on: a }
${over.extra ?? ""}`);
  const from = small({});
  assert.equal(await same(from, small({ extra: "  free: { runs-on: b }\n" })), true);
  assert.equal(await same(from, small({ deep: "b" })), false, "a job two steps up");
  assert.equal(await same(from, small({ merged: "2" })), false, "through a merge key");
  assert.equal(await same(from, small({ value: "true" })), false, "yes is true in YAML 1.1 alone");
  assert.equal(await same(small({ value: "010" }), small({ value: "8" })), false, "010 is 8 in YAML 1.1 alone");
  assert.equal(await same(from, small({ extra: "  check-station: { runs-on: b }\n" })), false, "a job said twice");
});

test("what cannot be compared runs the station's tests", async () => {
  for (const [what, a, b] of [
    ["not YAML", base, invalid], ["not YAML before", invalid, base], ["no file", base, missing], ["no file before", missing, base],
    ["no such commit", "0".repeat(40), base], ["a job it needs is not there", base, commit(edit("needs: [plan, ", "needs: [nowhere, plan, ", "\n  check-station:\n"))],
  ] as const) assert.equal(await same(a, b), false, what);
});

test("the plan runs the station's tests for a change to CI only where it reaches them", async () => {
  const pr = { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" };
  for (const env of [{}, pr]) {
    const tests = async (changed: string[], range: string, more: NodeJS.ProcessEnv = {}) => (await plan(changed, range, { ...env, ...more })).station_tests;
    const range = `${base}..${elsewhere}`;
    assert.equal(await tests([FILE], range), "false", "other jobs alone");
    assert.equal(await tests([FILE, ".github/actions/pion-ui/action.yml", "docs/a.md"], range), "false", "with other files of CI");
    assert.equal(await tests([".github/sign-station.sh", ".github/workflows/deploy-link.yml"], range), "false", "files the jobs do not check out");
    assert.equal(await tests([FILE], `${base}..${stationJob}`), "true", "their own job");
    assert.equal(await tests([FILE, "scripts/check.sh"], range), "true", "beside the check itself");
    for (const action of ["natives", "node", "pion-cas", "setup", "setup-native-linux"]) assert.equal(await tests([`.github/actions/${action}/action.yml`], range), "true", action);
    for (const bad of ["all", "", "x..y", `${base}...${elsewhere}`, `${base}..HEAD`, `${base}..${invalid}`, `${base}..${missing}`]) {
      assert.equal(await tests([FILE], bad), "true", `range ${bad}`);
    }
    assert.equal(await tests([FILE], range, { PATH: withoutRuby() }), "true", "no Ruby");
  }
  const mixed = await plan([FILE, "station/test/a.test.ts"], `${base}..${elsewhere}`, pr);
  assert.deepEqual([mixed.station_tests, mixed.station_tests_pr], ["false", "true"], "a PR's own station tests still run");
  assert.equal((await plan([FILE, "station/src/cli.ts"], `${base}..${elsewhere}`)).station_tests, "true", "the station's own change in the queue");
  const sourced = await run("bash", ["-c", `PLAN_SOURCE=1; . "$0"; changed=${FILE}; range=${base}..${elsewhere}; decide; echo "$station_tests"`, join(root, "scripts/plan.sh")],
    { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" });
  assert.equal(sourced.stdout, "true\n", "one path at a time (scripts/plan-covers.ts) there is nothing to compare");
});

test("the station's jobs, and those they need, use no other file of .github/ than the plan runs them for", () => {
  const jobs = read(FILE).jobs as Record<string, Job>;
  const own = ["check-station", "check-station-pr"];
  const closure = needed(jobs, own);
  for (const name of closure) assert.equal(jobs[name]!.uses, undefined, `${name} is no other workflow's`);
  for (const name of ["plan", "natives-build-linux", "natives-readers-linux"]) assert.ok(closure.has(name), name);
  const expected = ["/.github/actions/natives/", "/.github/actions/node/", "/.github/actions/setup/", "/.github/workflows/pion-station-main.yml"];
  let checkouts = 0;
  for (const step of own.flatMap((name) => jobs[name]!.steps)) {
    const sparse = step.env?.INPUT_SPARSE_CHECKOUT ?? step.with?.["sparse-checkout"];
    if (step.uses?.startsWith("actions/checkout@")) assert.ok(sparse, "every checkout is sparse");
    if (sparse === undefined) continue;
    checkouts++;
    const patterns = sparse.trim().split("\n");
    assert.deepEqual(patterns.filter((p) => p.includes(".github")), expected);
    for (const p of patterns) assert.match(p, /^!?\/[\w.]/, `${p} names a path from the root, and no pattern takes in .github`);
  }
  assert.ok(checkouts >= 3);
  const used = new Set<string>();
  const follow = (list: Step[]) => {
    for (const { uses } of list) {
      if (!uses?.startsWith("./") || used.has(uses)) continue;
      used.add(uses);
      follow(read(join(uses, "action.yml")).runs.steps ?? []);
    }
  };
  for (const name of closure) follow(jobs[name]!.steps);
  for (const uses of used) assert.match(uses, /^\.\/\.github\/actions\/(natives|node|pion-cas|setup|setup-native-linux)$/);
});

// A branch's release smoke (scripts/plan.sh's release_ci).
const queue = { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" };
const byHand = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/feat/x" };
const smoke = async (changed: string[], range: string, env: NodeJS.ProcessEnv) => (await plan(changed, range, env)).release_smoke;

test("a change to any job the release smoke runs, or to one it needs, runs it; one to every other job does not", async () => {
  const jobs = read(FILE).jobs as Record<string, Job>;
  // (whatever job reads release_smoke: one added to pipeline.yml and not to release_ci fails here)
  const own = Object.keys(jobs).filter((name) => JSON.stringify(jobs[name]).includes("needs.plan.outputs.release_smoke"));
  for (const name of ["app-web", "static", "mac-build", "desktop-updater-mac", "desktop-build", "desktop"]) assert.ok(own.includes(name), name);
  const closure = needed(jobs, own);
  for (const name of ["plan", "api", "natives-mac"]) assert.ok(closure.has(name), name);
  const touched = (names: string[]) => commit(names.reduce((text, name) => {
    assert.equal(text.split(`\n  ${name}:\n`).length, 2, `${name} is there once`);
    return text.replace(`\n  ${name}:\n`, `\n  ${name}:\n    touched: '1'\n`);
  }, pipeline));
  const others = touched(Object.keys(jobs).filter((name) => !closure.has(name)));
  for (const env of [queue, byHand]) assert.equal(await smoke([FILE], `${base}..${others}`, env), "false", "every other job");
  const heads = [...closure].map((name) => [name, touched([name])] as const);
  heads.push(["env", commit(edit("\nenv:\n", "\nenv:\n  ADDED: '1'\n"))], ["on", commit(edit("default: false", "default: true", "\n  workflow_dispatch:\n"))]);
  const said = await Promise.all(heads.map(([, head], i) => smoke([FILE], `${base}..${head}`, i % 2 ? queue : byHand)));
  assert.deepEqual(heads.filter((_, i) => said[i] !== "true").map(([what]) => what), []);
});

test("a run by hand smokes the release for what the queue does, and always on a release branch or when asked", async () => {
  const range = `${base}..${elsewhere}`;
  for (const env of [queue, byHand]) {
    for (const [changed, expected] of [
      [["docs/a.md"], "false"], [["station/src/cli.ts", "pion/app/pion.toml"], "false"], [[FILE, "docs/a.md"], "false"],
      [[".github/deploy.sh"], "true"], [["scripts/release.sh"], "true"], [[FILE, ".github/actions/setup/action.yml"], "true"],
      [[".github/actions/natives/action.yml"], "true"], [[".github/actions/setup-mac/action.yml"], "true"], [[".github/actions/pion-ui/action.yml"], "true"],
    ] as const) assert.equal(await smoke([...changed], range, env), expected, `${env.GITHUB_EVENT_NAME} ${changed.join(" ")}`);
  }
  assert.equal(await smoke(["docs/a.md"], range, { ...byHand, GITHUB_REF: "refs/heads/release/2026-12-25" }), "true", "a release branch");
  assert.equal(await smoke(["docs/a.md"], range, { ...byHand, GITHUB_REF: "refs/heads/feat/release/x" }), "false", "a branch named like one");
  assert.equal(await smoke(["docs/a.md"], range, { ...byHand, RELEASE_SMOKE: "true" }), "true", "asked");
  for (const no of ["false", ""]) assert.equal(await smoke(["docs/a.md"], range, { ...byHand, RELEASE_SMOKE: no }), "false", `not asked (${no})`);
  // main releases for real, and a PR leaves it to the queue
  assert.equal(await smoke([FILE], "all", { ...byHand, GITHUB_REF: "refs/heads/main", RELEASE_SMOKE: "true" }), "false", "main");
  assert.equal(await smoke([FILE, "scripts/release.sh"], "all", { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }), "false", "a PR");

  const { on, true: yes, jobs } = read(FILE);
  assert.deepEqual([(on ?? yes).workflow_dispatch.inputs.release_smoke].map(({ type, default: usual }) => [type, usual]), [["boolean", false]]);
  const step = (jobs.plan.steps as Step[]).find((s) => s.run?.includes("bash scripts/plan.sh"));
  assert.equal(step?.env?.RELEASE_SMOKE, "${{ inputs.release_smoke }}", "the input reaches scripts/plan.sh");
});

test("a release smoke whose change cannot be compared runs", async () => {
  for (const env of [queue, byHand]) {
    assert.equal(await smoke(["docs/a.md"], "all", env), "true", "no base commit");
    for (const bad of ["", "x..y", `${base}...${elsewhere}`, `${"0".repeat(40)}..${elsewhere}`, `${base}..${invalid}`, `${base}..${missing}`]) {
      assert.equal(await smoke([FILE], bad, env), "true", `range ${bad}`);
    }
    assert.equal(await smoke([FILE], `${base}..${elsewhere}`, { ...env, PATH: withoutRuby() }), "true", "no Ruby");
    const sourced = await run("bash", ["-c", `PLAN_SOURCE=1; . "$0"; changed=${FILE}; range=${base}..${elsewhere}; decide; echo "$release_smoke"`, join(root, "scripts/plan.sh")], env);
    assert.equal(sourced.stdout, "true\n", "one path at a time");
  }
  // (a job the plan asks for that is no longer there)
  assert.equal(await smoke([FILE], `${base}..${commit(edit("\n  desktop-updater-mac:\n", "\n  desktop-updater-changed:\n"))}`, queue), "true", "a job gone");
});

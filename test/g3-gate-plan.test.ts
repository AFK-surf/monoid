import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { planMatrix } from "./plan-matrix.ts";
import { inputsByGit, inputsOf } from "../scripts/native.ts";

// The Pion station's real-process closed loop (G3, station/side/pion-station-sessions-host-e2e.test.ts) as a merge
// check: scripts/check.sh's part station runs it (pipeline.yml's check-base, in gate.needs) for a change to what it
// runs, with the binaries it runs planned by scripts/plan.sh. Each pionc CAS slot has one writer (.github/actions/pion-cas).

const root = fileURLToPath(new URL("..", import.meta.url));
const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
const pipeline = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");

const quoted = (name: string) => {
  const m = new RegExp(`^ *${name}='(.*)'$`, "m").exec(check);
  assert.ok(m, `scripts/check.sh says ${name}`);
  return m[1]!;
};
const g3Paths = quoted("g3_paths");
const g3But = quoted("g3_paths_but");
// (as check.sh's touches_but asks it: grep -E, not JavaScript's regular expressions; batched for speed)
const g3Batch = (paths: string[]): Set<string> => {
  if (paths.length === 0) return new Set();
  const r = spawnSync("sh", ["-c", '{ grep -E "$1" || true; } | { grep -vE "$2" || true; }', "_", g3Paths, g3But], {
    input: `${paths.join("\n")}\n`, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return new Set(r.stdout.split("\n").filter(Boolean));
};
const plan = (path: string) => {
  const run = spawnSync("bash", [join(root, "scripts/plan.sh")], {
    input: `${path}\n`, encoding: "utf8", env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "push" },
  });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
};
// [changed path, runs G3, plan's station (station-pion:linux-x64 and pion-reader:linux-x64 built when missing)]
const cases: [string, boolean, boolean][] = [
  ["pion/station-main/packages/station_cli/src/cli.pion", true, true],
  ["pion/station-main/packages/station_sessions_host/src/actors_host.pion", true, true],
  ["pion/station-main/pion.lock", true, true],
  ["pion/station-host/scripts/build.sh", true, true],
  ["pion/station-host/pion.lock", true, true],
  ["pion/station-host/host_sessions/src/member_reads.pion", true, true],
  ["pion/station/packages/js_json/src/date_and_ops.pion", true, true],
  ["pion/station/TOOLCHAIN", true, true],
  ["pion/station/scripts/ensure-pionc.sh", true, true],
  ["pion/rules/packages/lock/src/lock.pion", true, true],
  ["pion/sched/packages/sched_core/src/decide.pion", true, true],
  ["pion/base/packages/base_codec/src/codec.pion", true, true],
  // (the helpers the host's generated codecs call, linked into it; the generator itself is not)
  ["pion/tools/codecgen/packages/codecgen_rt/src/codecgen_rt.pion", true, true],
  ["pion/tools/codecgen/pion.toml", true, true],
  ["pion/runner/packages/stillfail_runner/src/main.pion", true, true],
  ["pion/runner/scripts/build.sh", true, true],
  ["pion/runner/tests/native.c", false, false],
  ["pion/launcher/launcher/src/main.pion", true, true],
  ["pion/launcher/scripts/build.sh", true, true],
  ["pion/launcher/tests/native.c", false, false],
  ["station/native/runner/src/main.rs", true, true],
  ["station/native/mesh/src/lib.rs", true, true],
  ["client/shell/src/lib.rs", true, true],
  ["libs/mesh-transport/src/lib.rs", true, true],
  ["client/i18n/catalog/en/station.json", true, true],
  // (the binaries' keys do not read the test: they come from the release, published by main)
  ["station/side/pion-station-sessions-host-e2e.test.ts", true, false],
  ["station/test/sessions-host-ops.json", true, false],
  // (their own unit tests run in pion-station-main.yml's and pion-station.yml's jobs; their notes run nothing)
  ["pion/station-main/packages/station_cli/src/station_cli_test.pion", false, false],
  ["pion/station/packages/js_json/src/js_json_test.pion", false, false],
  ["pion/station-main/AGENTS.md", false, false],
  ["pion/station-host/AGENTS.md", false, false],
  ["pion/tools/codecgen/packages/codecgen_rt/AGENTS.md", false, false],
  ["pion/tools/codecgen/packages/codecgen/src/emit.pion", false, false],
  ["pion/station-host/tests/e2e/comma-worker.test.ts", false, false],
  ["pion/station-main/scripts/ci_plan_pion_station_main.py", false, false],
  ["pion/station/scripts/ci_plan_pion_station.py", false, false],
  ["pion/station/scripts/test_ci_plan_pion_station.py", false, false],
  ["station/side/pion-station-e2e.test.ts", false, false],
  ["pion/client-core/packages/sync/src/sync.pion", false, false],
];

test("G3 runs for every change to what it runs, and plan builds the binaries a change gives new keys", () => {
  const matched = g3Batch(cases.map(([path]) => path));
  const plans = planMatrix(cases.map(([changed]) => ({
    changed, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/branch", range: "x..y",
  })));
  cases.forEach(([path, runs, station], i) => {
    assert.equal(matched.has(path), runs, `G3 for ${path}`);
    assert.equal(plans[i]!.flags.station, String(station), `plan's station for ${path}`);
  });
});

test("plan.sh reads the G3 paths from check.sh and scopes non-G3 check_base", () => {
  const patterns = spawnSync("bash", ["-ec", 'PLAN_SOURCE=1; . scripts/plan.sh; echo "$_plan_g3_paths"; echo "$_plan_g3_paths_but"'], {
    cwd: root, encoding: "utf8",
  });
  assert.equal(patterns.status, 0, patterns.stderr);
  assert.deepEqual(patterns.stdout.trim().split("\n"), [g3Paths, g3But]);

  const runPlanWith = (path: string, extraEnv: Record<string, string> = {}) => {
    const run = spawnSync("bash", [join(root, "scripts/plan.sh")], {
      input: `${path}\n`,
      encoding: "utf8",
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "pull_request", ...extraEnv },
    });
    assert.equal(run.status, 0, run.stderr);
    return Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
  };

  for (const path of [
    "shared/shapes/lock.ts",
    "cloud/src/index.ts",
    "client/i18n/catalog/en/core-misc.json",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlanWith(path, { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "true", `${ev} check_base true for ${path}`);
      assert.equal(out.check_base_g3, "false", `${ev} check_base_g3 false for non-G3 ${path}`);
    }
  }

  for (const path of [
    "pion/station-host/host_sessions/src/actor.pion",
    "station/side/pion-station-sessions-host-e2e.test.ts",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlanWith(path, { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "true", `${ev} check_base true for ${path}`);
      assert.equal(out.check_base_g3, "true", `${ev} check_base_g3 true for G3 ${path}`);
    }
  }

  assert.equal(
    runPlanWith("shared/shapes/lock.ts", { range: "all" }).check_base_g3,
    "true",
    "range=all enables check_base_g3",
  );
  assert.equal(
    runPlanWith("shared/shapes/lock.ts", { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" }).check_base_g3,
    "true",
    "push to main enables check_base_g3",
  );
});

test("G3 runs for a change to any file the binaries it runs are built from (scripts/native.ts's inputs)", () => {
  // (in one grep: every input file of station-pion, pion-reader, the shell they link, mesh and runner g3_paths leaves
  // out, or g3_paths_but takes back)
  const files = [...new Set(["station-pion", "pion-reader", "shell-station", "mesh", "runner"]
    .flatMap((part) => inputsByGit(inputsOf(part)).map(([file]) => file)))];
  assert.ok(files.length > 500, `${files.length} input files`);
  assert.ok(files.includes("pion/tools/codecgen/packages/codecgen_rt/src/codecgen_rt.pion"), "station-pion is built from codecgen_rt");
  assert.ok(files.includes("pion/tools/codecgen/pion.toml"), "station-pion is built from the manifest pionc reads above codecgen_rt");
  // (codecgen_rt names its dependencies by path, so the workspace above it decides none of them)
  assert.doesNotMatch(readFileSync(join(root, "pion/tools/codecgen/packages/codecgen_rt/pion.toml"), "utf8"), /workspace\s*=\s*true/);
  const run = spawnSync("sh", ["-c", '{ grep -vE "$1"; } ; true', "_", g3Paths], { input: `${files.join("\n")}\n`, encoding: "utf8" });
  const missed = run.stdout.split("\n").filter(Boolean);
  const taken = spawnSync("sh", ["-c", 'grep -E "$1" || true', "_", g3But], { input: `${files.join("\n")}\n`, encoding: "utf8" })
    .stdout.split("\n").filter(Boolean);
  assert.deepEqual(missed, [], "inputs G3 does not run for");
  assert.deepEqual(taken, [], "inputs g3_paths_but leaves out");
  const sampled = files.filter((_, i) => i % 50 === 0);
  const sampledG3 = g3Batch(sampled);
  for (const file of sampled) assert.ok(sampledG3.has(file), file);
});

test("plan.sh server_check covers server/, transitive Pion deps, PBT, and pull_request/merge_group", () => {
  const serverTriggers = [
    "server/src/monoid_server_app.erl",
    "server/check.sh",
    "pion/rules/packages/lock/src/lock.pion",
    "pion/sched/packages/sched_core/src/decide.pion",
    "pion/base/packages/base_codec/src/codec.pion",
    "pion/station-main/packages/station_rules_bridge/src/bridge.pion",
    "pion/station-main/packages/station_common/src/common.pion",
    "pion/station/TOOLCHAIN",
    "pion/station/scripts/ensure-pionc.sh",
    "pion/station/packages/js_json/src/json.pion",
    "cloud/test/org-pbt.test.ts",
    "cloud/test/_org-pbt-harness.ts",
    "cloud/src/directory/orgs.ts",
    "scripts/check.sh",
    "scripts/plan.sh",
    ".github/workflows/pipeline.yml",
  ];
  for (const path of serverTriggers) {
    for (const ev of ["pull_request", "merge_group"]) {
      const run = spawnSync("bash", [join(root, "scripts/plan.sh")], {
        input: `${path}\n`,
        encoding: "utf8",
        env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: ev },
      });
      assert.equal(run.status, 0, run.stderr);
      const out = Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
      assert.equal(out.server_check, "true", `${ev} server_check true for ${path}`);
    }
  }
  // AGENTS.md (stripped globally by plan.sh) and unrelated paths do not trigger server_check
  for (const path of ["server/AGENTS.md", "docs/README.md"]) {
    const run = spawnSync("bash", [join(root, "scripts/plan.sh")], {
      input: `${path}\n`,
      encoding: "utf8",
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "pull_request" },
    });
    assert.equal(run.status, 0, run.stderr);
    const out = Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
    assert.equal(out.server_check, "false", `${path} does not trigger server_check`);
  }
});

test("server-check and server-check-full are both <= 3 min and listed in gate.needs", () => {
  const job = (name: string) => {
    const start = pipeline.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `pipeline.yml has ${name}`);
    const end = pipeline.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return pipeline.slice(start, end < 0 ? undefined : start + 1 + end);
  };
  const gate = /needs: \[([^\]]+)\]/.exec(job("gate"))![1]!.split(",").map((s) => s.trim());
  for (const name of ["server-check", "server-check-full"]) {
    assert.ok(gate.includes(name), `gate waits for ${name}`);
    const body = job(name);
    assert.match(body, /timeout-minutes: 3\n/, `${name} timeout-minutes is 3`);
    assert.match(body, /--auth-host=scram-sha-256/, `${name} uses SCRAM-SHA-256`);
    assert.doesNotMatch(body, /POSTGRES_HOST_AUTH_METHOD:\s*trust/, `${name} does not use trust auth`);
  }
  assert.match(job("server-check"), /bash server\/check\.sh quick/);
  assert.match(job("server-check-full"), /bash server\/check\.sh full/);
});

test("G3 runs in check-base, in gate.needs, with the binaries this run built and the sessions host on", () => {
  const job = (name: string) => {
    const start = pipeline.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `pipeline.yml has ${name}`);
    const end = pipeline.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return pipeline.slice(start, end < 0 ? undefined : start + 1 + end);
  };
  const gate = /needs: \[([^\]]+)\]/.exec(job("gate"))![1]!.split(",").map((s) => s.trim());
  assert.ok(gate.includes("check-base"), "gate waits for check-base");
  const base = job("check-base");
  assert.match(base, /STILLFAIL_CHECK_PART: station core/);
  assert.match(base, /uses: \.\/\.github\/actions\/natives\n/);
  assert.match(base, /if: \$\{\{ !cancelled\(\) && needs\.plan\.result == 'success' && contains\(fromJSON\('\["success","skipped"\]'\), needs\.natives-build-linux\.result\) && contains\(fromJSON\('\["success","skipped"\]'\), needs\.natives-readers-linux\.result\) && \(\(github\.ref != 'refs\/heads\/main' && needs\.plan\.outputs\.check_base == 'true'\) \|\| github\.event_name == 'workflow_dispatch'\) \}\}/);
  const baseNeeds = /needs: \[([^\]]+)\]/.exec(base)![1]!.split(",").map((s) => s.trim());
  assert.deepEqual(baseNeeds, ["plan", "natives-build-linux", "natives-readers-linux"]);
  // (a branch's natives: what station=true wants of Linux, and the runner and mesh always)
  const want = /if grep -qE '\^station=true\$' "\$RUNNER_TEMP\/plan"; then\n\s+want="\$want ([^"]+)"/.exec(pipeline);
  assert.ok(want, "plan's natives step wants the station's parts when station=true");
  for (const part of ["pion-reader:linux-x64", "station-pion:linux-x64"]) assert.ok(want[1]!.split(" ").includes(part), part);
  const branch = /^ {2}BRANCH_NATIVES: (.+)$/m.exec(pipeline)![1]!.split(" ");
  for (const part of ["runner:linux-x64", "mesh:linux-x64"]) assert.ok(branch.includes(part), part);
  // (the step: every binary it runs by native.ts, the sessions host said on, the leak guard of station tests, 15 s)
  const step = check.split("\n").find((l) => l.includes('remembered "tests: Pion station sessions host (G3)"'));
  assert.ok(step, "check.sh runs G3");
  const gateStart = check.lastIndexOf("  if part station &&", check.indexOf(step));
  assert.ok(gateStart >= 0);
  const host = check.slice(gateStart, check.indexOf(step) + step.length);
  assert.match(host, /^  if part station && .*touches_but "\$g3_paths" "\$g3_paths_but"; then\n(?: *#.*\n)* *remembered /);
  assert.doesNotMatch(host, /prep station|after station/);
  assert.match(step, /STILLFAIL_PION_SESSIONS_HOST=1 STILLFAIL_STATION_HOST=1 node \.\.\/scripts\/native\.ts run mesh runner pion-reader station-pion -- /);
  assert.match(step, /--import \.\/test\/setup-env\.mjs --test --test-reporter=tap --test-timeout=15000 side\/pion-station-sessions-host-e2e\.test\.ts > "\$tap"/);
  assert.match(step, /grep -qx "# skipped 0" "\$tap" \|\| \{/);
  assert.match(check, /if part station && \[ -n "\$g3_host" \] && touches_but "\$g3_paths" "\$g3_paths_but"; then/);
});

test("each writable pionc CAS slot has one bounded save step after its restore", () => {
  for (const file of ["pipeline.yml", "pion-station-main.yml"]) {
    const yml = readFileSync(join(root, ".github/workflows", file), "utf8");
    // (a step: from its "      - " to the next one's; the CAS's are those using the action)
    const steps = yml.split(/\n(?= {6}- )/).filter((s) => /^ {8}uses: \.\/\.github\/actions\/pion-cas$|^ {6}- uses: \.\/\.github\/actions\/pion-cas$/m.test(s));
    const restores = new Map<string, number>(), saves = new Map<string, number>(), readonlyRestores = new Set<string>();
    for (const s of steps) {
      const m = /with: \{ (mode: (save|restore), )?slot: (?:"([^"]+)"|([^,} ]+))/.exec(s);
      assert.ok(m, `${file}: a pion-cas step says its slot\n${s}`);
      const mode = m[2], slot = m[3] ?? m[4]!;
      if (mode === "save") {
        saves.set(slot, (saves.get(slot) ?? 0) + 1);
        assert.match(s, /timeout-minutes: 1\n/, `${file}: a save is bounded\n${s}`);
        assert.match(s, /if: always\(\) && !cancelled\(\)/, `${file}: a save runs after a failed build too\n${s}`);
        assert.match(s, /key: "\$\{\{ steps\.pion-cas\.outputs\.key \}\}", hit: "\$\{\{ steps\.pion-cas\.outputs\.hit \}\}"/, `${file}: a save takes restore's key\n${s}`);
      } else if (mode === "restore") {
        // Explicit `mode: restore` without `id: pion-cas` is a read-only borrower of another job's slot (no extra slot, no save).
        assert.doesNotMatch(s, /id: pion-cas\n/, `${file}: a read-only restore omits id: pion-cas\n${s}`);
        readonlyRestores.add(slot);
      } else {
        restores.set(slot, (restores.get(slot) ?? 0) + 1);
        assert.match(s, /id: pion-cas\n/, `${file}: a restore is the step its save reads\n${s}`);
      }
    }
    assert.ok(restores.size > 0, `${file} keeps pionc's CAS`);
    assert.deepEqual([...saves.keys()].sort(), [...restores.keys()].sort(), `${file}: a save for every restore`);
    for (const slot of readonlyRestores) assert.ok(saves.has(slot), `${file}: read-only restore borrows an existing saved slot (${slot})`);
    // (hosted build/reader steps are YAML anchors shared across natives-build-linux/natives-build and the 5 reader/harness
    // jobs: plan builds a target's Pion parts in one of those jobs a run, never two)
    for (const [slot, n] of [...restores, ...saves]) assert.equal(n, 1, `${file}: slot ${slot} once`);
  }
  // (main alone saves: a branch's entries pushed others out of a full cache and were evicted in minutes themselves)
  const action = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  assert.match(action, /if \[ "\$GITHUB_REF" != refs\/heads\/main \]; then\n\s+echo "pion-cas: not saving on a branch/);
});

test("station-host-linux-bin builds the shared host once with slot station-host-e2e-faults-0 and downstream consumers drop pion-cas", () => {
  const workflow = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const jobBlockOf = (name: string) => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  [\w-]+:\n/)[0];
  const builder = jobBlockOf("station-host-linux-bin");
  assert.ok(builder, "station-host-linux-bin job exists");
  const steps = builder.split(/\n(?= {6}- )/).filter((s) => s.includes("uses: ./.github/actions/pion-cas"));
  assert.equal(steps.length, 2, "one restore and one save");
  const [restore, save] = steps;
  assert.ok(restore && save);
  assert.doesNotMatch(restore, /^\s*(?:- )?if:/m, "builder always restores");
  assert.match(restore, /^        with: \{ slot: station-host-e2e-faults-0, seed: station-host \}$/m);
  assert.match(save, /^        with: \{ mode: save, slot: station-host-e2e-faults-0, key: "\$\{\{ steps\.pion-cas\.outputs\.key \}\}", hit: "\$\{\{ steps\.pion-cas\.outputs\.hit \}\}" \}$/m);
  assert.equal(save.split("\n")[0]?.trim(), "- if: always() && !cancelled() && github.ref == 'refs/heads/main'");
  for (const consumer of ["station-host-e2e", "station-host-engines", "station-host-rows-parity"]) {
    const block = jobBlockOf(consumer);
    assert.ok(block, `${consumer} job exists`);
    assert.doesNotMatch(block, /uses: \.\/\.github\/actions\/pion-cas/, `${consumer} must not restore or save pion-cas`);
    assert.match(block, /uses: actions\/download-artifact@v8/, `${consumer} downloads the shared host binary`);
  }
});

const casAction = join(root, ".github/actions/pion-cas");
const casInputs = JSON.parse(readFileSync(join(casAction, "inputs.json"), "utf8"));

test("pion-cas scopes station-host git checkouts & sources separately, verifies subdir manifests, and drops bare repos/", (t) => {
  const action = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  const extractStep = (stepId: string) => {
    const marker = `    - id: ${stepId}\n`;
    const start = action.indexOf(marker);
    assert.ok(start >= 0, `action.yml has step ${stepId}`);
    const rest = action.slice(start + marker.length);
    const nextStep = rest.search(/\n    - /);
    const block = nextStep < 0 ? rest : rest.slice(0, nextStep);
    const runIdx = block.indexOf("\n      run: |\n");
    assert.ok(runIdx >= 0, `step ${stepId} has run block`);
    const script = block
      .slice(runIdx + "\n      run: |\n".length)
      .split("\n")
      .map((l) => (l.startsWith("        ") ? l.slice(8) : l))
      .join("\n");
    return { block, script };
  };

  const { block: scopeStep, script: scopeScript } = extractStep("scope");
  const { block: keyStep, script: keyScript } = extractStep("key");
  const { script: gitBudgetScript } = extractStep("git-budget");
  const restore = "inputs.mode == 'restore'";
  for (const step of [scopeStep, keyStep]) {
    assert.equal(step.split("\n")[0]?.trim(), `if: ${restore}`);
    assert.ok(step.includes("SLOT: ${{ inputs.slot }}"));
  }
  assert.ok(keyStep.includes("SCOPE: ${{ steps.scope.outputs.scope }}"));
  assert.doesNotMatch(keyStep, /hashFiles\(/);
  const fixture = mkdtempSync(join(tmpdir(), "pion-cas-inputs-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const put = (path: string, text = path) => {
    const file = join(fixture, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };

  const runKey = (slot: string, parts = "", cwd = fixture, actionDir = casAction) => {
    const tmp = mkdtempSync(join(tmpdir(), "pion-cas-key-"));
    try {
      const ghEnv = join(tmp, "env");
      const ghOut = join(tmp, "out");
      const scopeOut = join(tmp, "scope");
      writeFileSync(ghEnv, "");
      writeFileSync(ghOut, "");
      const env = { ...process.env, GITHUB_ENV: ghEnv, SLOT: slot, PARTS: parts };
      const selected = spawnSync("bash", ["-euo", "pipefail", "-c", scopeScript], {
        cwd,
        encoding: "utf8",
        env: { ...env, GITHUB_OUTPUT: scopeOut },
      });
      assert.equal(selected.status, 0, selected.stderr);
      assert.equal(readFileSync(ghEnv, "utf8"), "");
      const scope = /^scope=(host|station|core)$/.exec(readFileSync(scopeOut, "utf8").trim())?.[1];
      assert.ok(scope, "scope step selects host, station or core");
      const res = spawnSync("bash", ["-euo", "pipefail", "-c", keyScript], {
        cwd,
        encoding: "utf8",
        env: {
          ...env,
          GITHUB_OUTPUT: ghOut,
          SCOPE: scope,
          SEED: "other",
          GITHUB_ACTION_PATH: actionDir,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      return Object.fromEntries(
        readFileSync(ghOut, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const i = l.indexOf("=");
            return [l.slice(0, i), l.slice(i + 1)];
          }),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Golden digests from actions/runner v2.338.2 with the original hashFiles arguments.
  const empty = runKey("station-host");
  assert.equal(empty.key, "pion-cas-v2-station-host--");
  assert.equal(empty.git_key, "pion-station-git-host-v2-");
  for (const path of [
    "station/TOOLCHAIN", "station/.dot", "station/A", "station/a-dir/x", "station/a-file", "station/pion.lock",
    "station-main/child/pion.lock", "station-test-harness/pion.lock", "station-host/pion.lock",
    "station-host/a/pion.lock", "station-host/a/test_test.pion", "station-host/extra/Pion.LOCK",
    "tools/codecgen/packages/codecgen_rt/source", "tools/codecgen/pion.toml", "tools/codecgen/ignored",
    "sched/packages/sched_core/source", "rules/pion.lock", "base/pion.lock", "app/TOOLCHAIN",
    "client-core/pion.toml", "client-core/pion.lock", "client-core/packages/lib/pion.lock",
  ]) put("pion/" + path);
  const tc = "810d1c71844066b3d4fa6f047d260ec7c1a9c7982fec17ed4bf68c3141bd0cf0";
  const hostSources = "842fb3fe69509178a1172d583518e468c7d984903ae998ca8d013569ad58dc50";
  const stationSources = "f20d7fe9ce712850ba523448dedb174a61bb0f4390f273bd1ce8d3a11eb67da4";
  for (const [slot, parts] of [
    ["station-host", ""],
    ["pipeline-station-host-macos", ""],
    ["natives-mac-station-pion-darwin-arm64", ""],
    ["natives-linux-x64", "pion-reader:linux-x64 station-pion:linux-x64"],
  ] as const) {
    const out = runKey(slot, parts);
    assert.equal(out.git_scope, "host", `${slot} (${parts}) scope`);
    assert.equal(out.git_prefix, "pion-station-git-host-v2-");
    assert.equal(out.git_seed_prefix, "pion-station-git-v2-");
    assert.equal(out.git_key, `pion-station-git-host-v2-187b218e2519c7260fd1cf9930919dea294ff5296a4cc0bdf3fbf7e84b217648`);
    assert.equal(out.key, `pion-cas-v2-${slot}-${tc}-${hostSources}`);
    assert.equal(out.seed_key, `pion-cas-v2-other-${tc}-${hostSources}`);
    // Matches chk cache-prune's `k.starts_with("pion-station-git-") && n >= 4 && is_version_tag(parts[n - 1])`
    assert.match(out.git_prefix!, /^pion-station-git-[a-z-]+-v2-$/);
  }

  for (const [slot, parts] of [
    ["main-unit-linux-x64", ""],
    ["station-test-harness-linux-x64", ""],
    ["natives-mac-reader-darwin-arm64", ""],
    ["natives-linux-x64", "harness:linux-x64"],
    ["natives-linux-x64", "pion-reader:linux-x64"],
  ] as const) {
    const out = runKey(slot, parts);
    assert.equal(out.git_scope, "station", `${slot} (${parts}) scope`);
    assert.equal(out.git_prefix, "pion-station-git-v2-");
    assert.equal(out.git_seed_prefix, "");
    assert.equal(out.git_key, `pion-station-git-v2-787761148813b0b91f02e598f468c03f8a29d24a966bf4c92242038a98732b90`);
    assert.equal(out.key, `pion-cas-v2-${slot}-${tc}-${stationSources}`);
  }

  const coreOut = runKey("station-host-token");
  assert.equal(coreOut.git_scope, "core", "station-host-token scope");
  assert.equal(coreOut.git_prefix, "pion-client-core-git-v2-");
  assert.equal(coreOut.git_seed_prefix, "");
  assert.equal(coreOut.git_key, `pion-client-core-git-v2-38411fa5edb462e479a8d704c847c2737a5b325e107b78b1579a0958440cb646`);
  assert.equal(coreOut.key, `pion-cas-v2-station-host-token-0cd2a62a0e7c7dd19cd1a83f75bc1b030996b2a71f82354c32a923f3fd02145b-47c1215b5f3e3a99e36b09d5a3cac95f0afe32f16f505b4b10179c5c23ebe242`);

  const reordered = structuredClone(casInputs);
  reordered.host.sources.reverse();
  put("hash.mjs", readFileSync(join(casAction, "hash.mjs"), "utf8"));
  put("inputs.json", JSON.stringify(reordered));
  const reversed = runKey("station-host", "", fixture, fixture);
  assert.match(reversed.key!, new RegExp(`^pion-cas-v2-station-host-${tc}-[a-f0-9]{64}$`));
  assert.notEqual(reversed.key, `pion-cas-v2-station-host-${tc}-${hostSources}`);

  // A sparse station checkout omits tests. File links contribute their bytes once per path.
  rmSync(join(fixture, "pion/station-host/a/test_test.pion"));
  const sparse = runKey("station-host");
  assert.equal(sparse.key, `pion-cas-v2-station-host-${tc}-06413e1086bbe4af38182296d14ca702718289b1a2025d1f1711a21e79e30393`);
  assert.equal(runKey("main-unit-linux-x64").key, `pion-cas-v2-main-unit-linux-x64-${tc}-${stationSources}`);
  put("pion/station-host/extra/Pion.LOCK", "edited");
  assert.notEqual(runKey("station-host").key, sparse.key);
  assert.equal(runKey("station-host").git_key, sparse.git_key);
  if (process.platform !== "win32") {
    symlinkSync("../station", join(fixture, "pion/station-host/linked-dir"));
    symlinkSync("../station/A", join(fixture, "pion/station-host/linked-file"));
    const linked = runKey("station-host");
    assert.equal(linked.key, `pion-cas-v2-station-host-${tc}-205425b4c7265bb75537ca7414d1a45442531681888c3d1931a97b299cfbef01`);
    assert.equal(linked.git_key, sparse.git_key);
    // Runner v2.338.2 stats matched links and fails before emitting a partial key.
    symlinkSync("missing", join(fixture, "pion/station-host/dangling"));
    assert.throws(() => runKey("station-host"), /ENOENT.*dangling/);
  }

  // Divergent host net rev: host scope switches toolchain segment to the 40-hex net rev (still valid is_long_hex for cache_prune).
  const divergeDir = mkdtempSync(join(tmpdir(), "pion-cas-diverge-"));
  try {
    const hostNetRev = "b".repeat(40);
    mkdirSync(join(divergeDir, "pion/station"), { recursive: true });
    mkdirSync(join(divergeDir, "pion/station-host"), { recursive: true });
    writeFileSync(join(divergeDir, "pion/station/TOOLCHAIN"), `${"c".repeat(40)}\n`);
    writeFileSync(join(divergeDir, "pion/station-host/pion.lock"), `[[package]]\nname = "net"\nrev = "${hostNetRev}"\nsubdir = "std/net"\n`);
    const hostOut = runKey("station-host", "", divergeDir);
    assert.equal(hostOut.prefix, `pion-cas-v2-station-host-${hostNetRev}-`);
    assert.equal(hostOut.key, `pion-cas-v2-station-host-${hostNetRev}-71f453d86cf1fbb61d5b8f4d36708fc107a96d80c8dd979fd80d6106f6d44e2b`);
    const stationOut = runKey("main-unit-linux-x64", "", divergeDir);
    assert.equal(stationOut.prefix, `pion-cas-v2-main-unit-linux-x64-30708bd220da54e69e7abc641e5bee37ccda7dfe83c7c0ef8e7f6ccf8f85bf6d-`);
  } finally {
    rmSync(divergeDir, { recursive: true, force: true });
  }

  // Parse actual pion/station-host lockfile (rev, subdir) pairs to test git-budget end-to-end.
  const hostLock = readFileSync(join(root, "pion/station-host/pion.lock"), "utf8");
  const hostPairs: [string, string][] = [];
  for (const block of hostLock.split("[[package]]").slice(1)) {
    const rev = /^rev = "([0-9a-f]{40})"$/m.exec(block)?.[1];
    const subdir = /^subdir = "([^"]*)"$/m.exec(block)?.[1] ?? "";
    if (rev) hostPairs.push([rev, subdir]);
  }
  assert.ok(hostPairs.some(([, sd]) => sd === "std/net"), "host lockfile includes AFK-surf/pion std/net");

  const cleanGitEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of [
      "GIT_DIR",
      "GIT_INDEX_FILE",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ]) {
      delete env[k];
    }
    return env;
  };

  const runGitBudget = (home: string, scope: "host" | "station", cwd: string = root) => {
    const ghOut = join(home, "gh-out");
    writeFileSync(ghOut, "");
    const res = spawnSync("bash", ["-euo", "pipefail", "-c", gitBudgetScript], {
      cwd,
      encoding: "utf8",
      env: {
        ...cleanGitEnv(),
        HOME: home,
        GITHUB_REF: "refs/heads/main",
        GITHUB_OUTPUT: ghOut,
        JOB_END: String(Math.floor(Date.now() / 1000) + 120),
        RESERVE: "20",
        PION_CAS_GIT_SCOPE: scope,
      },
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return { out: readFileSync(ghOut, "utf8").trim(), stdout: res.stdout };
  };

  const fakeHome = mkdtempSync(join(tmpdir(), "pion-cas-git-"));
  try {
    const gitRoot = join(fakeHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const sparse = join(gitRoot, "sparse");
    const repos = join(gitRoot, "repos");
    const reposV2 = join(gitRoot, "repos-v2");
    const trash = join(gitRoot, "trash");
    const pins = join(gitRoot, "pins");
    const pinsFlock = join(gitRoot, "pins.flock");
    const rootTmp = join(gitRoot, "partial.tmp.123");
    mkdirSync(join(repos, "mirror.git"), { recursive: true });
    writeFileSync(join(repos, "mirror.git/HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(reposV2, "mirror.git"), { recursive: true });
    writeFileSync(join(reposV2, "mirror.git/HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(trash, "old-tree"), { recursive: true });
    writeFileSync(join(trash, "old-tree/junk"), "x");
    mkdirSync(pins, { recursive: true });
    writeFileSync(join(pins, "p1"), "1");
    writeFileSync(pinsFlock, "");
    mkdirSync(rootTmp, { recursive: true });

    // Negative proof 1: leave out std/net manifest -> must refuse to save without mutating mirrors/staging.
    for (const [rev, subdir] of hostPairs) {
      if (subdir === "std/net") continue;
      const dir = subdir ? join(checkouts, rev, subdir) : join(checkouts, rev);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pion.toml"), 'name = "pkg"\n');
      writeFileSync(join(checkouts, `${rev}.ro`), "1\n");
    }
    const staleRev = "f".repeat(40);
    mkdirSync(join(checkouts, staleRev), { recursive: true });
    writeFileSync(join(checkouts, `${staleRev}.ro`), "1\n");

    const miss = runGitBudget(fakeHome, "host");
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete host checkouts: missing 1 /);
    assert.ok(existsSync(repos), "refused save must not mutate repos/");
    assert.ok(existsSync(reposV2), "refused save must not mutate repos-v2/");

    // Negative proof 2: sparse/<rev>/std/net/pion.toml exists, but sparse/<rev>.ro lacks `sub:std/net` seal -> refuse.
    const [pionRev] = hostPairs.find(([, sd]) => sd === "std/net")!;
    mkdirSync(join(sparse, pionRev, "std/net"), { recursive: true });
    writeFileSync(join(sparse, pionRev, "std/net/pion.toml"), 'name = "net"\n');
    writeFileSync(join(sparse, `${pionRev}.ro`), "sub:std/http\n");
    writeFileSync(join(sparse, `${pionRev}.used`), "1\n");
    writeFileSync(join(sparse, `${pionRev}.flock`), "");
    mkdirSync(join(sparse, staleRev), { recursive: true });
    writeFileSync(join(sparse, `${staleRev}.ro`), "sub:packages/old\n");
    writeFileSync(join(sparse, `${staleRev}.used`), "1\n");
    assert.ok(!existsSync(join(checkouts, pionRev, "std/net/pion.toml")), "std/net only in sparse/");
    assert.ok(!existsSync(join(sparse, pionRev, "pion.toml")), "pion rev has no root pion.toml");

    const unsealed = runGitBudget(fakeHome, "host");
    assert.equal(unsealed.out, "ok=false");
    assert.match(unsealed.stdout, /incomplete host checkouts: missing 1 /);
    assert.ok(existsSync(reposV2), "unsealed sparse refusal must not drop repos-v2/");

    // Positive proof: add `sub:std/net` seal to sparse/<rev>.ro -> must save, drop repos/, repos-v2/, trash/, pins/,
    // pins.flock, *.tmp.*, stale checkouts/sparse + markers + .flock, and keep active checkouts/sparse + .ro/.used.
    writeFileSync(join(sparse, `${pionRev}.ro`), "sub:std/http\nsub:std/net\n");
    const hit = runGitBudget(fakeHome, "host");
    assert.equal(hit.out, "ok=true");
    assert.match(hit.stdout, /pion-cas: saving host git /);
    assert.ok(!existsSync(repos), "bare repos/ mirrors dropped before cache save");
    assert.ok(!existsSync(reposV2), "bare repos-v2/ mirrors dropped before cache save");
    assert.ok(!existsSync(trash), "trash/ dropped before cache save");
    assert.ok(!existsSync(pins), "pins/ dropped before cache save");
    assert.ok(!existsSync(pinsFlock), "pins.flock dropped before cache save");
    assert.ok(!existsSync(rootTmp), "root *.tmp.* dropped before cache save");
    assert.ok(!existsSync(join(checkouts, staleRev)), "stale checkout pruned");
    assert.ok(!existsSync(join(checkouts, `${staleRev}.ro`)), "stale .ro marker pruned");
    assert.ok(!existsSync(join(sparse, staleRev)), "stale sparse checkout pruned");
    assert.ok(!existsSync(join(sparse, `${staleRev}.ro`)), "stale sparse .ro marker pruned");
    assert.ok(!existsSync(join(sparse, `${staleRev}.used`)), "stale sparse .used marker pruned");
    assert.ok(!existsSync(join(sparse, `${pionRev}.flock`)), "ephemeral .flock file pruned");
    assert.ok(existsSync(join(sparse, pionRev, "std/net/pion.toml")), "host sparse pion checkout kept");
    assert.ok(existsSync(join(sparse, `${pionRev}.ro`)), "host sparse .ro marker kept");
    assert.ok(existsSync(join(sparse, `${pionRev}.used`)), "host sparse .used marker kept");
    assert.ok(existsSync(join(checkouts, `${pionRev}.ro`)), "host checkouts .ro marker kept");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }

  // Negative proof 3: root package (empty subdir) must NEVER be satisfied by sparse/<rev>/pion.toml alone.
  const rootPkgRepo = mkdtempSync(join(tmpdir(), "pion-cas-rootpkg-repo-"));
  const rootPkgHome = mkdtempSync(join(tmpdir(), "pion-cas-rootpkg-home-"));
  try {
    const rootRev = "a".repeat(40);
    mkdirSync(join(rootPkgRepo, "pion/station-host"), { recursive: true });
    writeFileSync(
      join(rootPkgRepo, "pion/station-host/pion.lock"),
      `[[package]]\nname = "rootpkg"\nrev = "${rootRev}"\n`,
    );
    const gi = spawnSync("git", ["init", "-q"], { cwd: rootPkgRepo, encoding: "utf8", env: cleanGitEnv() });
    assert.equal(gi.status, 0, gi.stderr);
    const ga = spawnSync("git", ["add", "pion/station-host/pion.lock"], { cwd: rootPkgRepo, encoding: "utf8", env: cleanGitEnv() });
    assert.equal(ga.status, 0, ga.stderr);

    const gitRoot = join(rootPkgHome, ".cache/pion/git");
    mkdirSync(join(gitRoot, "sparse", rootRev), { recursive: true });
    writeFileSync(join(gitRoot, "sparse", rootRev, "pion.toml"), 'name = "rootpkg"\n');
    writeFileSync(join(gitRoot, "sparse", `${rootRev}.ro`), "sub:\n");
    const sparseRootMiss = runGitBudget(rootPkgHome, "host", rootPkgRepo);
    assert.equal(sparseRootMiss.out, "ok=false");
    assert.match(sparseRootMiss.stdout, /incomplete host checkouts: missing 1 /);

    mkdirSync(join(gitRoot, "checkouts", rootRev), { recursive: true });
    writeFileSync(join(gitRoot, "checkouts", rootRev, "pion.toml"), 'name = "rootpkg"\n');
    const fullRootHit = runGitBudget(rootPkgHome, "host", rootPkgRepo);
    assert.equal(fullRootHit.out, "ok=true");
  } finally {
    rmSync(rootPkgRepo, { recursive: true, force: true });
    rmSync(rootPkgHome, { recursive: true, force: true });
  }

  // A revision list past what two pipe buffers hold (6000 x 41 B = 246 KB > 2 x 64 KiB): a `printf | grep -q`
  // lookup under pipefail fails with SIGPIPE (141) whenever grep matches early and exits, so a live entry named
  // near the top was deleted. Every named entry must stay, wherever it sorts; near-misses must still go.
  const manyRepo = mkdtempSync(join(tmpdir(), "pion-cas-many-repo-"));
  const manyHome = mkdtempSync(join(tmpdir(), "pion-cas-many-home-"));
  try {
    const manyRevs = Array.from({ length: 6000 }, (_, i) => (i + 1).toString(16).padStart(40, "0"));
    mkdirSync(join(manyRepo, "pion/station-host"), { recursive: true });
    writeFileSync(
      join(manyRepo, "pion/station-host/pion.lock"),
      manyRevs.map((rev, i) => `[[package]]\nname = "p${i}"\nrev = "${rev}"\n`).join("\n"),
    );
    for (const args of [["init", "-q"], ["add", "pion/station-host/pion.lock"]]) {
      const g = spawnSync("git", args, { cwd: manyRepo, encoding: "utf8", env: cleanGitEnv() });
      assert.equal(g.status, 0, g.stderr);
    }
    const gitRoot = join(manyHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const sparse = join(gitRoot, "sparse");
    for (const rev of manyRevs) {
      mkdirSync(join(checkouts, rev), { recursive: true });
      writeFileSync(join(checkouts, rev, "pion.toml"), 'name = "pkg"\n');
    }
    const [first, middle, last] = [manyRevs[0]!, manyRevs[3000]!, manyRevs[5999]!];
    const kept: string[] = [];
    for (const rev of [first, middle, last]) {
      writeFileSync(join(checkouts, `${rev}.ro`), "1\n");
      mkdirSync(join(sparse, rev), { recursive: true });
      writeFileSync(join(sparse, `${rev}.ro`), "sub:\n");
      writeFileSync(join(sparse, `${rev}.used`), "1\n");
      kept.push(join(checkouts, `${rev}.ro`), join(sparse, rev), join(sparse, `${rev}.ro`), join(sparse, `${rev}.used`));
    }
    // Names close to a live revision that no lockfile names: truncated, extended, wrong suffixes, a marker as a dir.
    const dropped = [
      join(checkouts, first.slice(0, 39)), join(sparse, first.slice(0, 39)), join(sparse, `${first}0`),
      join(sparse, `${first.slice(1)}.used`), join(sparse, `${last}0.ro`), join(sparse, `${last}.ro.bak`),
      join(sparse, `${middle}.used.ro`), join(sparse, `${middle}.flock`), join(sparse, `${first}.used.d`),
      join(sparse, "not-a-rev"),
    ];
    for (const p of dropped) {
      if (p.endsWith(".d") || !/\.(ro|used|flock|bak)$/.test(p)) mkdirSync(p, { recursive: true });
      else writeFileSync(p, "1\n");
    }
    const hit = runGitBudget(manyHome, "host", manyRepo);
    assert.equal(hit.out, "ok=true");
    assert.match(hit.stdout, /\(6000 revs\)/);
    const lost = manyRevs.filter((rev) => !existsSync(join(checkouts, rev, "pion.toml")));
    assert.deepEqual(lost, [], "every named checkout kept");
    for (const p of kept) assert.ok(existsSync(p), `kept ${p}`);
    for (const p of dropped) assert.ok(!existsSync(p), `dropped ${p}`);
  } finally {
    rmSync(manyRepo, { recursive: true, force: true });
    rmSync(manyHome, { recursive: true, force: true });
  }

  // The reader, station and test harness share one cache. Omit exactly one manifest across all their locks.
  const lockGlobs = ["station", "station-main", "station-test-harness"].flatMap(dir => [
    `pion/${dir}/pion.lock`, `pion/${dir}/**/pion.lock`,
  ]);
  const locks = spawnSync("git", ["ls-files", "-z", "--", ...lockGlobs], {
    cwd: root, env: cleanGitEnv(), encoding: "utf8",
  });
  assert.equal(locks.status, 0, locks.stderr);
  const manifests = new Map<string, [string, string]>();
  for (const file of locks.stdout.split("\0").filter(Boolean)) {
    const lock = readFileSync(join(root, file), "utf8").replaceAll("\r", "");
    for (const block of lock.split("[[package]]").slice(1)) {
      const rev = /^rev = "([0-9a-f]{40})"$/m.exec(block)?.[1];
      if (!rev) continue;
      const subdir = (/^subdir = "([^"]*)"$/m.exec(block)?.[1] ?? "").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
      manifests.set(rev + "\t" + subdir, [rev, subdir]);
    }
  }
  const stationPairs = [...manifests.values()];
  assert.ok(stationPairs.length > 0, "station cache has pinned manifests");
  const fakeStationHome = mkdtempSync(join(tmpdir(), "pion-cas-station-git-"));
  try {
    const gitRoot = join(fakeStationHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const repos = join(gitRoot, "repos");
    mkdirSync(join(repos, "mirror.git"), { recursive: true });
    for (const [rev, subdir] of stationPairs.slice(1)) {
      const dir = subdir ? join(checkouts, rev, subdir) : join(checkouts, rev);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pion.toml"), 'name = "pkg"\n');
    }
    const miss = runGitBudget(fakeStationHome, "station");
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete station checkouts: missing 1 /);

    const [firstRev, firstSubdir] = stationPairs[0]!;
    const firstDir = firstSubdir ? join(checkouts, firstRev, firstSubdir) : join(checkouts, firstRev);
    mkdirSync(firstDir, { recursive: true });
    writeFileSync(join(firstDir, "pion.toml"), 'name = "pkg"\n');
    const hit = runGitBudget(fakeStationHome, "station");
    assert.equal(hit.out, "ok=true");
    assert.ok(!existsSync(repos), "station scope also drops bare repos/");
  } finally {
    rmSync(fakeStationHome, { recursive: true, force: true });
  }
});

test("station-host-sessions and macOS station-host shards split unit/sessions/build, exclude external tests, and block gate per shard", () => {
  const runPlan = (path: string, extraEnv: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `${path}\n`,
      env: { ...process.env, GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "workflow_dispatch", ...extraEnv },
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(
      r.stdout.trim().split("\n").map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)] as [string, string];
      }),
    );
  };

  // Every host_unit path (including i18n, codecgen, and mb-harness counterexamples) must enable station_host_sessions.
  for (const p of [
    "pion/station-host/host_sessions/src/waiting_timers_test.pion",
    "client/i18n/catalog/zh/station.json",
    "pion/tools/codecgen/pion.toml",
    "station/test/mb-harness.ts",
  ]) {
    assert.equal(runPlan(p).station_host_sessions, "true", `${p} must enable station_host_sessions`);
  }
  // The PR already tested Linux host sessions before the beta push, and main push skips all 4 station-host flags.
  for (const p of ["station/native/launcher/src/main.rs", "scripts/check.sh", "pion/station-host/host_sessions/src/foo.pion"]) {
    const out = runPlan(p, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.equal(out.station_host_sessions, "false", `main push touching ${p} must skip station_host_sessions`);
    assert.equal(out.station_host_macos, "false");
    assert.equal(out.station_host_macos_unit, "false");
    assert.equal(out.station_host_macos_sessions, "false");
    assert.equal(out.station_host_macos_build, "false");
  }
  // External dependency tests/docs/testdata must not trigger macOS station-host shards or station_host_sessions.
  for (const p of [
    "pion/station/packages/js_json/src/js_json_test.pion",
    "pion/station-main/packages/station_cli/src/station_cli_test.pion",
    "pion/station-main/packages/station_sys/native/station_sys_test.c",
    "pion/rules/packages/lock/src/lock_test.pion",
    "pion/sched/packages/sched_plugin/testdata/sample.json",
    "pion/base/packages/base_codec/src/lib_test.pion",
    "pion/station/packages/smoke/README.md",
  ]) {
    const out = runPlan(p, { GITHUB_EVENT_NAME: "merge_group" });
    assert.equal(out.station_host_macos, "false", `${p} skips station_host_macos`);
    assert.equal(out.station_host_macos_unit, "false", `${p} skips station_host_macos_unit`);
    assert.equal(out.station_host_macos_sessions, "false", `${p} skips station_host_macos_sessions`);
    assert.equal(out.station_host_macos_build, "false", `${p} skips station_host_macos_build`);
    assert.equal(out.station_host_sessions, "false", `${p} skips station_host_sessions`);
  }
  // External dependency production code triggers all 3 macOS shards + station_host_sessions.
  for (const path of ["pion/station-main/packages/station_cli/src/cli.pion", "pion/runner/packages/stillfail_runner/src/main.pion", "pion/launcher/launcher/src/main.pion"]) {
    const out = runPlan(path, { GITHUB_EVENT_NAME: "merge_group" });
    assert.equal(out.station_host_macos, "true");
    assert.equal(out.station_host_macos_unit, "true");
    assert.equal(out.station_host_macos_sessions, "true");
    assert.equal(out.station_host_macos_build, "true");
    assert.equal(out.station_host_sessions, "true");
  }
  // host_sessions unit test triggers only macOS sessions + Linux station_host_sessions.
  {
    const out = runPlan("pion/station-host/host_sessions/src/waiting_timers_test.pion", { GITHUB_EVENT_NAME: "merge_group" });
    assert.equal(out.station_host_macos, "true");
    assert.equal(out.station_host_macos_unit, "false");
    assert.equal(out.station_host_macos_sessions, "true");
    assert.equal(out.station_host_macos_build, "false");
    assert.equal(out.station_host_sessions, "true");
  }
  // host_main production source triggers unit + build, skipping sessions (both macOS and Linux).
  {
    const out = runPlan("pion/station-host/host_main/src/main.pion", { GITHUB_EVENT_NAME: "merge_group" });
    assert.equal(out.station_host_macos, "true");
    assert.equal(out.station_host_macos_unit, "true");
    assert.equal(out.station_host_macos_sessions, "false");
    assert.equal(out.station_host_macos_build, "true");
    assert.equal(out.station_host_sessions, "false");
  }
  // Non-sessions host_* unit test triggers only macOS unit shard.
  {
    const out = runPlan("pion/station-host/host_upkeep/src/config_test.pion", { GITHUB_EVENT_NAME: "merge_group" });
    assert.equal(out.station_host_macos, "true");
    assert.equal(out.station_host_macos_unit, "true");
    assert.equal(out.station_host_macos_sessions, "false");
    assert.equal(out.station_host_macos_build, "false");
    assert.equal(out.station_host_sessions, "false");
  }
  // Integration/contract tests and build.sh trigger only macOS build shard.
  for (const p of [
    "pion/station-host/tests/hub_rig/src/main.pion",
    "pion/station-host/host_upkeep/tests/contract/src/main.pion",
    "pion/station-host/host_connects/tests/src/main.pion",
    "pion/station-host/host_mesh/integration/src/main.pion",
    "pion/station-host/scripts/build.sh",
  ]) {
    const out = runPlan(p, { GITHUB_EVENT_NAME: "merge_group" });
    assert.equal(out.station_host_macos, "true", `${p} enables station_host_macos`);
    assert.equal(out.station_host_macos_unit, "false", `${p} skips unit`);
    assert.equal(out.station_host_macos_sessions, "false", `${p} skips sessions`);
    assert.equal(out.station_host_macos_build, "true", `${p} enables build`);
    assert.equal(out.station_host_sessions, "false", `${p} skips Linux sessions`);
  }
  // pull_request disables all 4 macOS flags while keeping station_host_sessions where needed.
  {
    const out = runPlan("pion/station-host/host_sessions/src/waiting_timers_test.pion", { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(out.station_host_macos, "false");
    assert.equal(out.station_host_macos_unit, "false");
    assert.equal(out.station_host_macos_sessions, "false");
    assert.equal(out.station_host_macos_build, "false");
    assert.equal(out.station_host_sessions, "true");
  }

  const jobBlock = (name: string) => {
    const start = pipeline.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `pipeline.yml has ${name}`);
    const end = pipeline.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return pipeline.slice(start, end < 0 ? undefined : start + 1 + end);
  };

  const macosJobs: [string, string][] = [
    ["station-host-macos", "station_host_macos_unit"],
    ["station-host-macos-sessions", "station_host_macos_sessions"],
    ["station-host-macos-build", "station_host_macos_build"],
  ];
  const allJobs = ["station-host-sessions", ...macosJobs.map(([j]) => j)];
  const gateBlock = jobBlock("gate");
  const gateNeeds = /needs: \[([^\]]+)\]/.exec(gateBlock)![1]!.split(",").map((s) => s.trim());
  for (const name of allJobs) {
    assert.ok(gateNeeds.includes(name), `gate.needs must include ${name}`);
  }
  assert.match(jobBlock("station-host-sessions"), /needs\.plan\.outputs\.station_host_sessions == 'true'/);
  assert.match(jobBlock("station-host-sessions"), /pionc test --json --timings --package host_sessions pion\/station-host/);
  for (const [name, flag] of macosJobs) {
    assert.match(jobBlock(name), new RegExp(`needs\\.plan\\.outputs\\.${flag} == 'true'`), `${name} must trigger on ${flag}`);
  }
  assert.match(jobBlock("station-host-macos"), /pionc test --json --timings --exclude host_sessions pion\/station-host/);
  assert.match(jobBlock("station-host-macos-sessions"), /pionc test --json --timings --package host_sessions pion\/station-host/);

  // Execute gate's actual result-check script against synthetic results to verify fail, cancel, and unexpected skip per shard all exit non-zero.
  const runMatch = /STATION_HOST_SESSIONS_REQUIRED: \$\{\{ needs\.plan\.outputs\.station_host_sessions \}\}\n {8}run: \|\n([\s\S]*?)\n {6}- /.exec(gateBlock);
  assert.ok(runMatch, "gate has STATION_HOST_SESSIONS_REQUIRED check step");
  const gateScript = runMatch[1]!
    .split("\n")
    .map((l) => (l.startsWith("          ") ? l.slice(10) : l))
    .join("\n");

  const runGate = (
    results: Record<string, { result: string }>,
    flags: { unit: string; sessions: string; build: string; linuxSessions: string; bundle?: string },
  ) =>
    spawnSync("bash", ["-euo", "pipefail", "-c", gateScript], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        RESULTS: JSON.stringify(results),
        STATION_HOST_MACOS_UNIT_REQUIRED: flags.unit,
        STATION_HOST_MACOS_SESSIONS_REQUIRED: flags.sessions,
        STATION_HOST_MACOS_BUILD_REQUIRED: flags.build,
        STATION_HOST_SESSIONS_REQUIRED: flags.linuxSessions,
        MAC_BUNDLE_FROM_HOST: flags.bundle ?? "false",
      },
    });

  const allOk = Object.fromEntries(allJobs.map((k) => [k, { result: "success" }]));
  assert.equal(runGate(allOk, { unit: "true", sessions: "true", build: "true", linuxSessions: "true" }).status, 0);
  const allSkipped = Object.fromEntries(allJobs.map((k) => [k, { result: "skipped" }]));
  assert.equal(runGate(allSkipped, { unit: "false", sessions: "false", build: "false", linuxSessions: "false" }).status, 0);

  const required = { unit: "false", sessions: "false", build: "true", linuxSessions: "false", bundle: "true" };
  assert.notEqual(runGate(allOk, required).status, 0, "the required bundle is missing");
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    assert.equal(runGate({ ...allOk, "mac-build-from-host": { result } }, required).status === 0, result === "success");
  }

  // Each shard independently blocks gate when planned and not success, while unplanned shards may be skipped.
  const shardSpecs: [string, keyof { unit: string; sessions: string; build: string; linuxSessions: string }][] = [
    ["station-host-sessions", "linuxSessions"],
    ["station-host-macos", "unit"],
    ["station-host-macos-sessions", "sessions"],
    ["station-host-macos-build", "build"],
  ];
  for (const [jobName, flagKey] of shardSpecs) {
    const flags = { unit: "false", sessions: "false", build: "false", linuxSessions: "false", [flagKey]: "true" };
    const onlyThisOk = { ...allSkipped, [jobName]: { result: "success" } };
    assert.equal(runGate(onlyThisOk, flags).status, 0, `only ${jobName} planned and succeeding must pass gate`);
    for (const badResult of ["failure", "cancelled", "skipped"]) {
      const mutated = { ...allSkipped, [jobName]: { result: badResult } };
      assert.notEqual(
        runGate(mutated, flags).status,
        0,
        `planned ${jobName} with result=${badResult} must fail gate even when other shards are unplanned`,
      );
    }
  }
});

test("plan.sh scopes check_rust_matrix to affected Rust crates and pipeline.yml skips cached desktop-updater-win", () => {
  const runPlan = (paths: string[], extraEnv: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `${paths.join("\n")}\n`,
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "push", ...extraEnv },
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(
      r.stdout
        .trim()
        .split("\n")
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i), l.slice(i + 1)] as [string, string];
        }),
    );
  };
  const cratesOf = (paths: string[], extraEnv: Record<string, string> = {}) => {
    const out = runPlan(paths, extraEnv);
    const parsed = JSON.parse(out.check_rust_matrix!) as { include: { crate: string; dir: string }[] };
    assert.equal(out.check_rust, String(parsed.include.length > 0), `check_rust agrees with matrix for ${paths.join(",")}`);
    return parsed.include.map((e) => e.crate);
  };

  assert.deepEqual(cratesOf(["docs/development.md"]), []);
  assert.deepEqual(cratesOf(["station/native/launcher/AGENTS.md"]), []);
  assert.deepEqual(cratesOf(["station/native/launcher/src/run.rs"]), ["launcher"]);
  assert.deepEqual(cratesOf(["station/native/runner/src/main.rs"]), ["runner"]);
  assert.deepEqual(cratesOf(["station/native/rescue/src/main.rs"]), ["rescue"]);
  assert.deepEqual(cratesOf(["station/native/screen/src/lib.rs"]), ["screen"]);
  assert.deepEqual(cratesOf(["station/native/screen-linux/src/lib.rs"]), ["screen-linux"]);
  assert.deepEqual(cratesOf(["client/shell/src/lib.rs"]), ["client"]);
  assert.deepEqual(cratesOf(["client/shell/src/mesh.rs"]), ["mesh", "client"]);
  assert.deepEqual(cratesOf(["client/shell/src/screen_dgram.rs"]), ["mesh", "client"]);
  assert.deepEqual(cratesOf(["libs/mesh-transport/src/lib.rs"]), ["mesh", "mesh-transport", "client"]);
  assert.deepEqual(cratesOf(["vendor/noq-udp/src/lib.rs"]), ["mesh", "client"]);
  const allEight = ["launcher", "runner", "mesh", "rescue", "screen", "screen-linux", "mesh-transport", "client"];
  assert.deepEqual(cratesOf([".github/actions/setup-native-linux/action.yml"]), allEight);
  assert.deepEqual(cratesOf(["docs/development.md"], { range: "all" }), allEight);

  // pipeline.yml wires check_rust_matrix into check-rust and skips desktop-updater-win when plan cached & uploaded it.
  assert.match(pipeline, /check_rust_matrix: \$\{\{ steps\.plan\.outputs\.check_rust_matrix \}\}/);
  assert.match(pipeline, /matrix: \$\{\{ fromJSON\(needs\.plan\.outputs\.check_rust_matrix\) \}\}/);
  assert.match(pipeline, /win_updater_cached: \$\{\{ steps\.win-updater-ready\.outputs\.ready \}\}/);
  assert.match(pipeline, /needs\.plan\.outputs\.win_updater_cached != 'true'/);
  // Best-effort restore/upload in plan must never fail plan on transient cache/artifact errors.
  assert.match(pipeline, /- id: win-updater-cache\n[^\n]+\n        continue-on-error: true/);
  assert.match(pipeline, /- id: win-updater-upload\n[^\n]+\n        continue-on-error: true/);
});

test("scripts/check.sh does not duplicate root test/**/*.test.ts steps when pnpm test already ran", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { test?: string } };
  assert.match(
    pkg.scripts?.test ?? "",
    /node (--test\b|test\/run-files\.mjs\b).*test\/\*\*\/\*\.test\.ts/,
    "root pnpm test must cover test/**/*.test.ts for scripts/check.sh tests_ran deduplication to remain sound",
  );
  const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const lines = check.split("\n");
  assert.match(check, /\btests_ran=1\n\s+step "tests" .* pnpm test/);
  let matched = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/\bstep\b.*\bnode --test\b.*\s+test\/[^\s"';]+\.test\.ts(?:[\s;]|$)/.test(line)) continue;
    matched++;
    // Inspect only the inline `if ...; then step ...` or the immediately enclosing `if`/`else`
    // block, stopping at any preceding `fi` so an adjacent guarded block can never mask a missing guard.
    let guarded = /\[\s*\$tests_ran\s*=\s*0\s*\]/.test(line);
    if (!guarded) {
      let sawElse = false;
      for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
        const prev = (lines[j] ?? "").trim();
        if (prev === "fi" || /\bfi$/.test(prev)) break;
        if (prev === "else") {
          sawElse = true;
          continue;
        }
        if (/^if\b/.test(prev)) {
          if (/\[\s*\$tests_ran\s*=\s*0\s*\]/.test(prev) || (sawElse && /^\s*if\s+\[\s*\$tests_ran\s*=\s*1\s*\];\s*then$/.test(prev))) {
            guarded = true;
          }
          break;
        }
      }
    }
    assert.ok(
      guarded,
      `scripts/check.sh:${i + 1} runs a root test/*.test.ts file without guarding on $tests_ran = 0 (duplicates pnpm test): ${line.trim()}`,
    );
  }
  assert.ok(matched >= 13, `expected at least 13 root test/*.test.ts steps in scripts/check.sh, saw ${matched}`);
  // Files outside test/**/*.test.ts (scripts/*.test.ts, *.test.mjs, station/test/*.test.ts) must still run when tests_ran=1.
  assert.match(check, /if \[ \$tests_ran = 1 \]; then\n\s+step "release included-changes manifest test" node --test scripts\/release-included\.test\.ts/);
  assert.match(check, /node --test scripts\/gate-rerun-check\.test\.mjs/);
  assert.match(check, /node --test test\/pion-station-e2e-gate-cleanup\.test\.mjs/);
  assert.match(check, /node --test station\/test\/pion-station-hygiene\.test\.ts/);
});

test("macos-pion-cache.yml stays in sync with pipeline.yml hosted macOS station-host cache slots and plan.sh standalone list", () => {
  const warmer = readFileSync(join(root, ".github/workflows/macos-pion-cache.yml"), "utf8");
  const pionCas = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  for (const slot of [
    "pipeline-station-host-macos",
    "pipeline-station-host-macos-sessions",
    "pipeline-station-host-macos-build",
  ]) {
    assert.ok(pipeline.includes(`slot: ${slot}`), `pipeline.yml must declare ${slot}`);
    assert.ok(warmer.includes(`slot: "${slot}"`) || warmer.includes(`slot: ${slot}`), `macos-pion-cache.yml must warm ${slot}`);
  }
  const toolchainKey = "pion-station-host-toolchain-${{ runner.os }}-${{ hashFiles('pion/station-host/pion.lock') }}";
  assert.ok(pipeline.includes(toolchainKey), "pipeline.yml must use expected macOS host toolchain key");
  assert.ok(warmer.includes(toolchainKey), "macos-pion-cache.yml must warm exact macOS host toolchain key");
  assert.match(warmer, /runs-on:\s*macos-26/);
  assert.match(warmer, /timeout-minutes:\s*5/);
  assert.match(warmer, /if: steps\.install\.outputs\.ready == 'true' && steps\.warm\.outcome == 'success'/);
  assert.match(warmer, /github\.ref == 'refs\/heads\/main'/);

  // The warmer must hash the same files. The cache version also depends on the literal path.
  const host = casInputs.host;
  const patterns = (paths: string[]) => paths.map(path => `'${path}'`).join(", ");
  assert.ok(warmer.includes(`HOST_SOURCES: \${{ hashFiles(${patterns(host.sources)}) }}`));
  assert.ok(warmer.includes(`HOST_GIT_LOCKS: \${{ hashFiles('pion/station-host/pion.lock', ${patterns(host.locks)}) }}`));
  assert.ok(pionCas.includes("git_key=pion-station-git-host-v2-$locks") && warmer.includes("git_key=pion-station-git-host-v2-$HOST_GIT_LOCKS"));
  assert.ok(pionCas.includes("key=pion-cas-v2-$SLOT-$tc-$sources") && warmer.includes("pion-cas-v2-pipeline-station-host-macos-$tc-$HOST_SOURCES"));
  assert.match(warmer, /^  schedule:\n(?:    #.*\n)*    - cron: '23 \* \* \* \*'$/m);
  const lookupBlocks = warmer.split("\n      - ").filter((step) => step.startsWith("id: hit-"));
  assert.equal(lookupBlocks.length, 5, "expected 5 lookup-only cache probes in check job");
  const expectedLookupPaths: Record<string, string> = {
    "hit-git": "~/.cache/pion/git",
    "hit-tc": "~/.cache/pion-station-toolchain",
    "hit-macos": "~/.cache/pion/cas",
    "hit-sessions": "~/.cache/pion/cas",
    "hit-build": "~/.cache/pion/cas",
  };
  for (const blk of lookupBlocks) {
    const id = blk.match(/id: (hit-[a-z]+)/)?.[1] ?? "";
    const path = blk.match(/path: ([^\n]+)/)?.[1]?.trim() ?? "";
    assert.equal(path, expectedLookupPaths[id], `lookup-only step ${id} must use verbatim save path`);
    assert.match(blk, /^          lookup-only: true$/m);
  }

  const planner = warmer.match(/slots=\$\(node -e '([\s\S]*?)'\)/)?.[1];
  assert.ok(planner);
  const hits = spawnSync(process.execPath, ["-e", planner], {
    env: { HIT_GIT: "true", HIT_TC: "true", HIT_MACOS: "true", HIT_SESSIONS: "true", HIT_BUILD: "true" },
    encoding: "utf8",
  });
  assert.equal(hits.status, 0, hits.stderr);
  assert.deepEqual(JSON.parse(hits.stdout), [], "five cache hits must leave no macOS jobs");
  assert.match(warmer, /^    if: needs\.check\.result == 'success' && needs\.check\.outputs\.slots != '\[\]'$/m);

  // Keep macos-build pionc build targets in exact lockstep with pipeline.yml's station-host-macos-build.
  const buildJobStart = pipeline.indexOf("\n  station-host-macos-build:\n");
  assert.ok(buildJobStart >= 0, "pipeline.yml has station-host-macos-build");
  const buildJobEnd = pipeline.slice(buildJobStart + 1).search(/\n  [a-z0-9-]+:\n/);
  const buildJob = pipeline.slice(buildJobStart, buildJobEnd < 0 ? undefined : buildJobStart + 1 + buildJobEnd);
  const extractTargets = (src: string) =>
    [...src.matchAll(/pionc build (pion\/station-host\/[^\s]+)/g)].map((m) => m[1]!).sort();
  const pipelineTargets = extractTargets(buildJob);
  const warmerTargets = extractTargets(warmer);
  assert.ok(pipelineTargets.length >= 6, `expected >= 6 pionc build targets in station-host-macos-build, got ${pipelineTargets.length}`);
  assert.deepEqual(warmerTargets, pipelineTargets, "macos-pion-cache.yml macos-build targets must match pipeline.yml");

  // GitHub scopes a manual release save to the branch. The pipeline must restore the same key and path.
  const dispatch = "github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/release/')";
  assert.ok(warmer.slice(0, warmer.indexOf("runs-on:")).includes(dispatch));
  const save = warmer.split("- name: Save release branch Pion CAS")[1]!.split("\n      - ")[0]!;
  assert.ok(save.includes(dispatch));
  assert.ok(save.includes("steps.warm.outcome == 'success' && steps.pion-cas.outputs.hit != 'true'"));
  assert.ok(save.includes("uses: actions/cache/save@v6"));
  assert.ok(save.includes("path: ~/.cache/pion/cas"));
  assert.ok(save.includes("key: ${{ steps.pion-cas.outputs.key }}"));

  // A zero-match filter succeeds without linking a test binary.
  const filters = [...warmer.matchAll(/^ +warm_package (\w+) "([^"]+)"/gm)];
  assert.deepEqual(
    filters.map((m) => m[1]).sort(),
    [
      "host_connects",
      "host_devices",
      "host_http",
      "host_main",
      "host_mesh",
      "host_native",
      "host_passwords",
      "host_plugins",
      "host_runtime",
      "host_sessions",
      "host_upkeep",
      "host_vault",
    ],
  );
  for (const [, pkg, filter] of filters) {
    const src = join(root, "pion/station-host", pkg!, "src");
    const names = readdirSync(src).filter((file) => file.endsWith(".pion")).flatMap((file) =>
      [...readFileSync(join(src, file), "utf8").matchAll(/^test "([^"]+)"/gm)].map((m) => m[1]!));
    assert.equal(names.filter((name) => name.includes(filter!)).length, 1, pkg);
  }

  const out = plan(".github/workflows/macos-pion-cache.yml");
  assert.equal(out.station_tests, "false");
  assert.equal(out.launcher_windows, "false");
  assert.equal(out.station_host_macos, "false");
  assert.equal(out.check_mac, "false");
});

test("plan.sh tiers cold_start/bundle, skips noop check-base/check-linux with inline guards, and excludes Pion tests from beta releases", () => {
  const planCache = new Map<string, Record<string, string>>();
  const planKey = (paths: string[], extraEnv: Record<string, string> = {}) =>
    JSON.stringify([paths, Object.entries(extraEnv).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
  const warmPlans = (items: Array<[string[], Record<string, string>?]>) => {
    const missing = items.filter(([paths, extraEnv]) => !planCache.has(planKey(paths, extraEnv)));
    const plans = planMatrix(missing.map(([paths, extraEnv]) => ({
      changed: paths.join("\n"), range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "merge_group", ...extraEnv,
    })));
    missing.forEach(([paths, extraEnv], i) => planCache.set(planKey(paths, extraEnv), plans[i]!.flags));
  };
  const runPlan = (paths: string[], extraEnv: Record<string, string> = {}) => {
    const k = planKey(paths, extraEnv);
    const hit = planCache.get(k);
    if (hit) return hit;
    const r = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `${paths.join("\n")}\n`,
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "merge_group", ...extraEnv },
    });
    assert.equal(r.status, 0, r.stderr);
    const parsed = Object.fromEntries(
      r.stdout
        .trim()
        .split("\n")
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i), l.slice(i + 1)] as [string, string];
        }),
    );
    planCache.set(k, parsed);
    return parsed;
  };

  // 1. cold_start excludes Pion unit tests/docs and tiers non-direct paths to merge_group on pull_request.
  for (const p of [
    // (the cold start's web worker host and the Pion app read no shared/ module: only the station's and cloud's do)
    "shared/plain.ts",
    "shared/rig-form.ts",
    "pion/app/packages/sfapp/src/app_test.pion",
    "pion/ui/packages/sf_widgets/src/btn_wbtest_test.pion",
    "pion/client-core/packages/store/tests/foo.pion",
    "pion/app/packages/sfapp/README.md",
  ]) {
    assert.equal(runPlan([p]).cold_start, "false", `merge_group cold_start false for ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).cold_start, "false", `PR cold_start false for ${p}`);
  }
  for (const p of [
    "pion/app/packages/sfapp/src/app.pion",
    "pion/ui/packages/sf_widgets/src/btn.pion",
    "pion/client-core/packages/store/src/schema.pion",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "client/i18n/catalog/en/ui.json",
    "package.json",
    "pnpm-lock.yaml",
  ]) {
    assert.equal(runPlan([p]).cold_start, "true", `merge_group cold_start true for ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).cold_start, "false", `PR cold_start deferred for ${p}`);
  }
  for (const p of [
    "web/src/core/worker.ts",
    "pion/app/web/index.js",
    "pion/app/scripts/cold-start-web.mjs",
    "pion/app/TOOLCHAIN",
    "scripts/plan.sh",
    ".github/workflows/pipeline.yml",
    ".github/actions/setup/action.yml",
  ]) {
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).cold_start, "true", `PR cold_start kept for direct path ${p}`);
  }

  // 2. bundle skips pure Pion changes and defers non-cloud/deploy.sh changes to merge_group on pull_request.
  for (const p of ["pion/app/packages/sfapp/src/app.pion", "pion/ui/packages/sf_widgets/src/btn.pion", "AGENTS.md"]) {
    assert.equal(runPlan([p]).bundle, "false", `merge_group bundle false for ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).bundle, "false", `PR bundle false for ${p}`);
  }
  for (const p of ["web/src/app.ts", "client/i18n/catalog/en/ui.json", "docs/releases/0.1.0.md", "website/index.html", "package.json"]) {
    assert.equal(runPlan([p]).bundle, "true", `merge_group bundle true for ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).bundle, "false", `PR bundle deferred for ${p}`);
  }
  for (const p of ["cloud/src/index.ts", "cloud/deploy.py", ".github/deploy.sh"]) {
    assert.equal(runPlan([p]).bundle, "true", `merge_group bundle true for ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).bundle, "true", `PR bundle kept for ${p}`);
  }

  // 3. check_base and check_linux skip only for proven-safe whitelisted paths, with conservative exclusions.
  const safeSkipPaths = [
    "AGENTS.md",
    "pion/app/AGENTS.md",
    "pion/app/packages/sfapp/src/app.pion",
    "pion/app/packages/settings/src/usage_real.pion",
    "pion/app/packages/sfrealsize/src/foo.pion",
    "pion/app/packages/sfbase/src/topic_policy_gen.pion",
    "pion/app/packages/sfbase/src/topic_policy_parity_test.pion",
    "pion/ui/packages/sf_widgets/src/btn.pion",
    "pion/ui/packages/sf_assets_data/src/math_glyphs.pion",
    "pion/client-core/packages/sync/src/row_cache.pion",
    "pion/client-core/packages/passwords/src/vault.pion",
    "pion/client-core/packages/passwords/pion.toml",
    "pion/client-core/packages/views/src/card_shown_parity_test.pion",
    "pion/client-core/packages/sync/src/plugins_parity_test.pion",
    "pion/client-core/packages/protocol/src/topic_policy_parity_test.pion",
    "pion/client-core/packages/sql_native/pion.toml",
    "pion/app/packages/sfapp/pion.toml",
    "pion/ui/packages/sf_widgets/pion.toml",
    "pion/base/packages/sql/pion.toml",
    "pion/base/packages/sql/src/db.pion",
    "pion/app/pion.toml",
    "pion/app/pion.lock",
    "pion/ui/pion.toml",
    "pion/ui/pion.lock",
    "pion/fullstack/pion.toml",
    "pion/fullstack/pion.lock",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/base/pion.lock",
    "pion/app/packages/stillfail_host/native/foo.c",
    "pion/ui/packages/sf_widgets/native/bar.h",
    "pion/app/packages/stillfail_host/native/baz.m",
    "pion/client-core/packages/sql_native/native/sql_native_os.c",
    "pion/app/scripts/ci_plan_pion_ui.py",
    "pion/app/scripts/test_ci_plan_pion_ui.py",
    "pion/app/scripts/mac-app.sh",
    "pion/app/scripts/mac-dmg-layout.py",
    "pion/app/scripts/test-stillfail-web.mjs",
    "pion/app/scripts/trace.mjs",
    "pion/app/scripts/trace_test.mjs",
    "pion/app/scripts/gen-carried.mjs",
    "pion/app/scripts/cold-start-web.mjs",
    "pion/app/scripts/memory-idb.mjs",
    "pion/station/scripts/ci_plan_pion_station.py",
    "pion/station/scripts/test_ci_plan_pion_station.py",
    "pion/station/packages/sql_db/src/sql_db_test.pion",
    "pion/rules/packages/lock/src/lock_test.pion",
    "pion/sched/packages/sched_core/src/decide_test.pion",
    "pion/plugin_sdk/packages/plugin_proto/src/wire_test.pion",
    "pion/plugin_registry/packages/plugin_registry/src/approval_test.pion",
    "pion/client-core/test/core-alloc-budget.txt",
    "pion/client-core/test/scale-rpc-support.mjs",
    "pion/client-core/test/pion-scale-known.mjs",
    ".github/workflows/pion-ui.yml",
    ".github/workflows/pion-station.yml",
    ".github/workflows/pion-station-main.yml",
    ".github/workflows/mq-cancel-stale.yml",
    ".github/workflows/preview.yml",
    ".github/workflows/beta-station.yml",
    "docs/development.md",
    "docs/releases/0.1.0.md",
    "README.md",
  ];
  warmPlans(safeSkipPaths.flatMap((p): Array<[string[], Record<string, string>?]> => [
    [[p], { GITHUB_EVENT_NAME: "pull_request" }],
    [[p]],
  ]));
  for (const p of safeSkipPaths) {
    const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(pr.check_base, "false", `PR check_base false for ${p}`);
    assert.equal(pr.check_linux, "false", `PR check_linux false for ${p}`);
    const mq = runPlan([p]);
    assert.equal(mq.check_base, "false", `merge_group check_base false for ${p}`);
    assert.equal(mq.check_linux, "false", `merge_group check_linux false for ${p}`);
  }
  const conservativePaths = [
    "pion/client-core/test/core-alloc-budget.txt",
    "pion/client-core/test/scale-rpc-support.mjs",
    "pion/client-core/packages/sql_native/native/sql_native_os.c",
    "pion/station/scripts/ci_plan_pion_station.py",
    "pion/station/packages/sql_db/src/sql_db_test.pion",
    "pion/rules/packages/lock/src/lock.pion",
    "pion/station/packages/sql_db/src/sql_db.pion",
    ".github/workflows/pion-ui.yml",
    ".github/workflows/pion-station.yml",
    ".github/workflows/pion-station-main.yml",
    ".github/workflows/mq-cancel-stale.yml",
    ".github/workflows/preview.yml",
    ".github/workflows/beta-station.yml",
  ];
  warmPlans(conservativePaths.flatMap((p): Array<[string[], Record<string, string>?]> => [
    [[p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" }],
    [[p], { GITHUB_EVENT_NAME: "workflow_dispatch" }],
    [[p], { range: "all", GITHUB_EVENT_NAME: "pull_request" }],
  ]));
  for (const p of conservativePaths) {
    const onMain = runPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.equal(onMain.check_base, "true", `main check_base true for ${p}`);
    assert.equal(onMain.check_linux, "true", `main check_linux true for ${p}`);
    const onDispatch = runPlan([p], { GITHUB_EVENT_NAME: "workflow_dispatch" });
    assert.equal(onDispatch.check_base, "true", `workflow_dispatch check_base true for ${p}`);
    assert.equal(onDispatch.check_linux, "true", `workflow_dispatch check_linux true for ${p}`);
    const onAll = runPlan([p], { range: "all", GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(onAll.check_base, "true", `range=all check_base true for ${p}`);
    assert.equal(onAll.check_linux, "true", `range=all check_linux true for ${p}`);
  }
  {
    const hostTest = runPlan(["pion/station-host/host_sessions/src/foo_test.pion"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(hostTest.check_base, "false");
    assert.equal(hostTest.check_linux, "false");
    const hostCTest = runPlan(["pion/station-host/host_upkeep/native/command_win_test.c"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(hostCTest.check_base, "false");
    assert.equal(hostCTest.check_linux, "false");
    const mainCTest = runPlan(["pion/station-main/packages/station_sys/native/station_sys_test.c"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(mainCTest.check_base, "false");
    assert.equal(mainCTest.check_linux, "true");
    const hostSrc = runPlan(["pion/station-host/host_sessions/src/foo.pion"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(hostSrc.check_base, "true");
    assert.equal(hostSrc.check_linux, "false");
    const mainSrc = runPlan(["pion/station-main/packages/station_cli/src/cli.pion"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(mainSrc.check_base, "true");
    assert.equal(mainSrc.check_linux, "false");
    for (const p of [
      "pion/station/packages/sql_db/src/sql_db.pion",
      "pion/rules/packages/lock/src/lock.pion",
      "pion/sched/packages/sched_core/src/decide.pion",
      "pion/plugin_sdk/packages/plugin_proto/src/wire.pion",
      "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
    ]) {
      const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
      assert.equal(pr.check_base, "true", `PR check_base true for ${p}`);
      assert.equal(pr.check_linux, "false", `PR check_linux false for ${p}`);
      const mq = runPlan([p]);
      assert.equal(mq.check_base, "true", `merge_group check_base true for ${p}`);
      assert.equal(mq.check_linux, "false", `merge_group check_linux false for ${p}`);
    }
    for (const p of [
      "pion/station/scripts/ci_plan_pion_station.py",
      "pion/station/scripts/test_ci_plan_pion_station.py",
    ]) {
      const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
      assert.equal(pr.station_tests, "false", `PR station_tests false for ${p}`);
      assert.equal(pr.check_base, "false", `PR check_base false for ${p}`);
      assert.equal(pr.check_linux, "false", `PR check_linux false for ${p}`);
      const mq = runPlan([p]);
      assert.equal(mq.station_tests, "false", `merge_group station_tests false for ${p}`);
      assert.equal(mq.check_base, "false", `merge_group check_base false for ${p}`);
      assert.equal(mq.check_linux, "false", `merge_group check_linux false for ${p}`);
    }
    const mainPlan = runPlan(["pion/station-main/scripts/ci_plan_pion_station_main.py"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(mainPlan.check_base, "false");
    assert.equal(mainPlan.check_linux, "false");
    const mainPlanQueue = runPlan(["pion/station-main/scripts/ci_plan_pion_station_main.py"]);
    assert.equal(mainPlanQueue.station_host_macos, "false");
    assert.equal(mainPlanQueue.station_host_sessions, "false");
    for (const wf of [
      ".github/workflows/mq-cancel-stale.yml",
      ".github/workflows/pion-station-main.yml",
      ".github/workflows/pion-plugin-sdk.yml",
      ".github/workflows/stable.yml",
    ]) {
      const wfQueue = runPlan([wf]);
      assert.equal(wfQueue.station_tests, "false", `${wf} skips station_tests`);
      assert.equal(wfQueue.launcher_windows, "false", `${wf} skips launcher_windows`);
      assert.equal(wfQueue.win_installer_test, "false", `${wf} skips win_installer_test`);
      assert.equal(wfQueue.check_mac, "false", `${wf} skips check_mac`);
      assert.equal(wfQueue.station_host_macos, "false", `${wf} skips station_host_macos`);
      assert.equal(wfQueue.station_host_sessions, "false", `${wf} skips station_host_sessions`);
    }
  }
  // Counterexamples that must keep check_base and/or check_linux enabled.
  for (const p of [
    "pion/base/packages/base_codec/src/codec.pion",
    "pion/base/packages/base_codec/pion.toml",
    "pion/base/packages/wire/src/wire.pion",
    "pion/base/packages/wire/pion.toml",
    "pion/station-main/packages/station_cli/src/release_keys.pion",
    "pion/client-core/test/chat-counts-scale.ts",
    "cloud/package.json",
    "cloud/pnpm-lock.yaml",
    "cloud/README.md",
    "web/README.md",
    "client/README.md",
  ]) {
    const out = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(out.check_base, "true", `check_base must stay true for ${p}`);
    assert.equal(out.check_linux, "true", `check_linux must stay true for ${p}`);
  }
  // Empirically verified zero-prep pure_safe / base_safe / linux_safe additions and exclusions.
  for (const p of [
    "pion/base/README.md",
    "pion/client-core/README.md",
    "scripts/mq-cancel-stale.py",
    "scripts/test-mq-cancel-stale.py",
    "pion/client-core/scripts/maint-sql.mjs",
    "pion/client-core/scripts/core-perf-bench.mjs",
    "pion/client-core/scripts/write-classes.json",
    "pion/client-core/scripts/build-e2e-stdio.sh",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan([p], { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "false", `${ev} check_base false for ${p}`);
      assert.equal(out.check_linux, "false", `${ev} check_linux false for ${p}`);
    }
  }
  // Pion tests/ paths keep check_base false but must run check_linux because check.sh test-sleeps needs root deps.
  for (const p of [
    "pion/app/tests/replay/sample.trace",
    "pion/station-host/tests/steady/README.md",
    "pion/station-host/tests/e2e/all-runtimes-handover.test.ts",
    "pion/station-host/tests/steady/handover.test.ts",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan([p], { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "false", `${ev} check_base false for ${p}`);
      assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (test-sleeps needs root deps) for ${p}`);
    }
  }
  // Nested pion/*/tests/ (such as read_lane_routes_gen.pion) alone or mixed with host src must run check_linux,
  // while pure host src/ stays check_linux=false.
  for (const ev of ["pull_request", "merge_group"]) {
    const pureHostSrc = runPlan(["pion/station-host/host_sessions/src/codex.pion"], { GITHUB_EVENT_NAME: ev });
    assert.equal(pureHostSrc.check_linux, "false", `${ev} pure host_sessions/src stays check_linux=false`);
    const nestedTestOnly = runPlan(["pion/station-host/host_connects/tests/src/read_lane_routes_gen.pion"], { GITHUB_EVENT_NAME: ev });
    assert.equal(nestedTestOnly.check_linux, "true", `${ev} nested host_connects/tests must run check_linux`);
    const mixedHostAndNestedTest = runPlan(
      ["pion/station-host/host_sessions/src/codex.pion", "pion/station-host/host_connects/tests/src/read_lane_routes_gen.pion"],
      { GITHUB_EVENT_NAME: ev },
    );
    assert.equal(mixedHostAndNestedTest.check_linux, "true", `${ev} host src + nested host_connects/tests must run check_linux`);
  }
  for (const p of [
    "pion/base/pion.toml",
    "pion/station-host/host_main/native/lifecycle.c",
    "pion/station-host/host_connects/native/connects_net.c",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan([p], { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "true", `${ev} check_base must stay true (G3) for ${p}`);
      assert.equal(out.check_base_g3, "true", `${ev} check_base_g3 must stay true for ${p}`);
      assert.equal(out.check_linux, "false", `${ev} check_linux false for ${p}`);
    }
  }
  for (const p of [
    "station/test/runner.test.ts",
    "station/test/setup-env.mjs",
    "station/test/run-files.mjs",
    "station/test/pion-station-hygiene.test.ts",
    "station/test/sessions-host-ops.json",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan([p], { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "true", `${ev} check_base must stay true (station typecheck) for ${p}`);
      assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (test-sleeps needs root deps) for ${p}`);
    }
  }
  for (const p of [
    "pion/tui/pion.toml",
    "pion/tui/pion.lock",
    "pion/tui/packages/monoid_app/pion.toml",
    "pion/tui/README.md",
    "pion/client-core/scripts/gen-pc-scale-fixture.mjs",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan([p], { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "false", `${ev} check_base false for ${p}`);
      assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (needs prep/node_modules) for ${p}`);
    }
  }
  // Mixed safe + unsafe paths, main push, workflow_dispatch, and range=all stay conservative.
  {
    const mixed = runPlan(["pion/app/packages/sfapp/src/app.pion", "cloud/src/index.ts"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(mixed.check_base, "true");
    assert.equal(mixed.check_linux, "true");
    const onMain = runPlan(["pion/app/packages/sfapp/src/app.pion"], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.equal(onMain.check_base, "true");
    assert.equal(onMain.check_linux, "true");
    const onDispatch = runPlan(["pion/app/packages/sfapp/src/app.pion"], { GITHUB_EVENT_NAME: "workflow_dispatch" });
    assert.equal(onDispatch.check_base, "true");
    assert.equal(onDispatch.check_linux, "true");
    const onAll = runPlan(["pion/app/packages/sfapp/src/app.pion"], { range: "all", GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(onAll.check_base, "true");
    assert.equal(onAll.check_linux, "true");
  }

  // 4. web-beta / android_beta / mac_beta / win_beta exclude Pion unit tests, CI plan scripts, and READMEs, but keep toolchains and real sources/scripts.
  for (const p of [
    "pion/app/packages/sfapp/src/app_test.pion",
    "pion/ui/packages/sf_widgets/src/btn_test.pion",
    "pion/client-core/packages/store/src/store_test.c",
    "pion/app/scripts/ci_plan_pion_ui.py",
    "pion/app/scripts/test_ci_plan_pion_ui.py",
    "pion/app/packages/sfapp/README.md",
  ]) {
    const out = runPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.ok(!out.parts!.split(" ").includes("web-beta"), `web-beta skipped for ${p}`);
    assert.equal(out.android_beta, "false", `android_beta skipped for ${p}`);
    assert.equal(out.mac_beta, "false", `mac_beta skipped for ${p}`);
    assert.equal(out.win_beta, "false", `win_beta skipped for ${p}`);
  }
  for (const p of ["pion/app/packages/sfapp/src/app.pion", "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED"]) {
    const out = runPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.ok(out.parts!.split(" ").includes("web-beta"), `web-beta enabled for ${p}`);
    assert.equal(out.android_beta, "true", `android_beta enabled for ${p}`);
    assert.equal(out.mac_beta, "true", `mac_beta enabled for ${p}`);
    assert.equal(out.win_beta, "true", `win_beta enabled for ${p}`);
  }
  assert.equal(runPlan(["pion/app/scripts/android-pion.sh"], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" }).android_beta, "true");
  {
    const stationTc = runPlan(["pion/station/TOOLCHAIN"], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.equal(stationTc.mac_beta, "true");
    assert.equal(stationTc.win_beta, "true");
  }

  // 5. i18n precision for station/station_tests/api.
  for (const p of [
    "client/i18n/catalog/en/web-pages.json",
    "client/i18n/catalog/zh/web-main.json",
    "client/i18n/catalog/ja/web-login.json",
    "client/i18n/catalog/en/desktop.json",
    "client/i18n/catalog/ko/android-misc.json",
    "client/i18n/catalog/zh-TW/core-views.json",
  ]) {
    const mq = runPlan([p]);
    assert.equal(mq.station_tests, "false", `station_tests false for ${p}`);
    assert.equal(mq.station, "false", `station false for ${p}`);
    assert.equal(mq.api, "false", `api false for ${p}`);
    assert.equal(mq.bundle, "true", `merge_group bundle true for ${p}`);
  }
  for (const p of [
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/zh/station.refused.json",
    "client/i18n/brand.ts",
    "client/i18n/notice-code.ts",
    "client/i18n/notice-codes.json",
    "client/i18n/notice-edit-vectors.json",
  ]) {
    const mq = runPlan([p]);
    assert.equal(mq.station_tests, "true", `merge_group station_tests true for ${p}`);
    assert.equal(mq.station, "true", `merge_group station true for ${p}`);
    const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(pr.station_tests, "false", `PR station_tests deferred for ${p}`);
    assert.equal(pr.station, "true", `PR station true for ${p}`);
  }
  for (const p of [
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh/cloud.json",
    "client/i18n/brand.ts",
  ]) {
    const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(pr.api, "true", `api true for ${p}`);
  }
  for (const p of [
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh/cloud.json",
  ]) {
    const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(pr.station_tests, "false", `station_tests false for ${p}`);
    assert.equal(pr.station, "false", `station false for ${p}`);
  }

  // 6. win_installer_test exact transitive closure, pion_scale test/doc exclusions, and cold_start non-web i18n exclusions.
  for (const p of [
    "cloud/package.json",
    "cloud/test/install-windows.test.ts",
    "cloud/src/install-windows.ts",
    "cloud/src/i18n.ts",
    "cloud/src/here.ts",
    "client/i18n/brand.ts",
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh/cloud.json",
    "bin/stillfail.ps1",
    ".node-version",
    "scripts/plan.sh",
    ".github/workflows/pipeline.yml",
  ]) {
    assert.equal(runPlan([p]).win_installer_test, "true", `merge_group win_installer_test true for ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).win_installer_test, "false", `PR win_installer_test false for ${p}`);
  }
  for (const p of [
    "station/src/cli.ts",
    "station/src/sessions/hub.ts",
    "bin/stillfail",
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/en/web-pages.json",
    "cloud/src/api.ts",
    ".github/workflows/mq-cancel-stale.yml",
  ]) {
    assert.equal(runPlan([p]).win_installer_test, "false", `merge_group win_installer_test false for ${p}`);
  }

  for (const p of [
    "pion/client-core/packages/sync/src/row_cache_test.pion",
    "pion/client-core/packages/views/src/list_wbtest_test.pion",
    "pion/base/packages/sql/src/db_test.pion",
    "pion/rules/packages/lock/README.md",
    "pion/sched/packages/sched_core/AGENTS.md",
    "pion/plugin_sdk/packages/plugin_proto/src/proto_test.pion",
    "pion/plugin_registry/packages/plugin_registry/CLAUDE.md",
    "pion/station/packages/sqlite_ffi/src/sqlite_test.pion",
  ]) {
    assert.equal(runPlan([p]).pion_scale, "false", `pion_scale false for ${p}`);
  }
  for (const p of [
    "pion/client-core/test/pion-scale-gate.mjs",
    "pion/client-core/scripts/maint-sql.mjs",
    "pion/client-core/scripts/pion-scale-corpus-gen.mjs",
    "web/src/core/wasm-sql.ts",
    "scripts/scale-gate.ts",
  ]) {
    assert.equal(runPlan([p]).pion_scale, "true", `merge_group pion_scale true for direct path ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).pion_scale, "true", `PR pion_scale true for direct path ${p}`);
  }
  for (const p of [
    "pion/client-core/packages/sync/src/row_cache.pion",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/base/packages/sql/src/db.pion",
    "pion/rules/packages/lock/src/lock.pion",
    "pion/sched/packages/sched_core/src/decide.pion",
    "pion/plugin_sdk/packages/plugin_proto/src/proto.pion",
    "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
    "pion/station/packages/sqlite_ffi/src/sqlite.pion",
  ]) {
    assert.equal(runPlan([p]).pion_scale, "true", `merge_group pion_scale true for indirect path ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).pion_scale, "false", `PR pion_scale deferred for indirect path ${p}`);
  }

  for (const p of [
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/zh/station.refused.json",
    "client/i18n/catalog/en/cloud.json",
    "client/i18n/catalog/en/android-chat.json",
    "client/i18n/catalog/zh/android-settings.json",
    "client/i18n/catalog/en/desktop.json",
  ]) {
    assert.equal(runPlan([p]).cold_start, "false", `merge_group cold_start false for non-web i18n ${p}`);
  }
  for (const p of [
    "client/i18n/catalog/en/common.json",
    "client/i18n/catalog/zh-TW/core-views.json",
    "client/i18n/catalog/en/web-pages.json",
    "client/i18n/catalog/ko/android-misc.json",
    "client/i18n/catalog/zh/android-misc.json",
    "client/i18n/brand.ts",
    "client/i18n/notice-code.ts",
    "client/i18n/catalog/en/future-web.json",
  ]) {
    assert.equal(runPlan([p]).cold_start, "true", `merge_group cold_start true for ${p}`);
  }

  // pipeline.yml wiring + STILLFAIL_NO_PREP=1 guard in scripts/check.sh.
  assert.match(pipeline, /bundle: \$\{\{ steps\.plan\.outputs\.bundle \}\}/);
  assert.match(pipeline, /check_base: \$\{\{ steps\.plan\.outputs\.check_base \}\}/);
  assert.match(pipeline, /check_linux: \$\{\{ steps\.plan\.outputs\.check_linux \}\}/);
  assert.match(pipeline, /needs\.plan\.outputs\.bundle == 'true'/);
  assert.match(pipeline, /\(github\.ref != 'refs\/heads\/main' && needs\.plan\.outputs\.check_linux == 'true'\) \|\| github\.event_name == 'workflow_dispatch'/);
  assert.match(pipeline, /STILLFAIL_CHECK_PART: ts\n\s+STILLFAIL_NO_PREP: '1'/);
  assert.match(pipeline, /sh scripts\/check\.sh full "\$\{\{ steps\.plan\.outputs\.range \}\}"/);
  assert.match(pipeline, /sh scripts\/undone\.sh "\$base" HEAD/);
  assert.match(check, /prep\(\) \{\n  \[ -z "\$\{STILLFAIL_NO_PREP:-\}" \] \|\| \{ echo "check\.sh: STILLFAIL_NO_PREP=1 forbids prep\/wasm_pkg \(\$\*\)" >&2; exit 1; \}/);
  assert.match(check, /wasm_pkg\(\) \{\n  \[ -z "\$\{STILLFAIL_NO_PREP:-\}" \] \|\| \{ echo "check\.sh: STILLFAIL_NO_PREP=1 forbids prep\/wasm_pkg \(\$\*\)" >&2; exit 1; \}/);

  // 7. pull_request three-tier station_tests split (targeted check-station-pr for changed station/test/*.test.ts,
  // full 8-shard check-station for harness/CI changes and merge_group) + station_host_sessions tiering,
  // preserving full merge_group coverage and keeping check_base enabled for deferred paths.
  for (const p of [
    "scripts/check.sh",
    "scripts/station-slice.sh",
    "station/test/run-files.mjs",
    "station/test/setup-env.mjs",
    ".github/workflows/pipeline.yml",
  ]) {
    const mq = runPlan([p]);
    assert.equal(mq.station_tests, "true", `merge_group station_tests true for harness/CI path ${p}`);
    assert.equal(mq.station_tests_pr, "false", `merge_group station_tests_pr false for ${p}`);
    const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(pr.station_tests, "true", `PR station_tests kept for harness/CI path ${p}`);
    assert.equal(pr.station_tests_pr, "false", `PR station_tests_pr false when full station_tests runs for ${p}`);
  }
  {
    const mqSrc = runPlan(["station/src/cli.ts"]);
    assert.equal(mqSrc.station_tests, "true", "merge_group station_tests true for station/src/cli.ts");
    assert.equal(mqSrc.station_tests_pr, "false", "merge_group station_tests_pr false for station/src/cli.ts");
    const prSrc = runPlan(["station/src/cli.ts"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(prSrc.station_tests, "false", "PR station_tests deferred to merge_group for station/src/cli.ts");
    assert.equal(prSrc.station_tests_pr, "false", "PR station_tests_pr false when no station/test/*.test.ts changed");
    assert.equal(prSrc.check_base, "true", "PR check_base stays true for station/src/cli.ts");

    const mqTest = runPlan(["station/test/foo.test.ts"]);
    assert.equal(mqTest.station_tests, "true", "merge_group station_tests true for station/test/foo.test.ts");
    assert.equal(mqTest.station_tests_pr, "false", "merge_group station_tests_pr false for station/test/foo.test.ts");
    const prTest = runPlan(["station/test/foo.test.ts"], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(prTest.station_tests, "false", "PR station_tests deferred to merge_group for station/test/foo.test.ts");
    assert.equal(prTest.station_tests_pr, "true", "PR station_tests_pr true for station/test/foo.test.ts");
    assert.equal(prTest.check_base, "true", "PR check_base stays true for station/test/foo.test.ts");
    assert.equal(prTest.check_linux, "true", "PR check_linux stays true (test-sleeps needs root deps) for station/test/foo.test.ts");
  }
  for (const p of [
    "shared/lock.ts",
    "pion/station/packages/sql_db/src/sql_db.pion",
    "pion/base/packages/base_codec/src/json.pion",
    "scripts/native.ts",
    "client/shell/src/net.rs",
    "client/i18n/catalog/zh/station.json",
  ]) {
    const mq = runPlan([p]);
    assert.equal(mq.station_tests, "true", `merge_group station_tests true for indirect path ${p}`);
    assert.equal(mq.station_tests_pr, "false", `merge_group station_tests_pr false for indirect path ${p}`);
    const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(pr.station_tests, "false", `PR station_tests deferred for indirect path ${p}`);
    assert.equal(pr.station_tests_pr, "false", `PR station_tests_pr false for indirect path ${p}`);
  }
  // Non-station .github/actions/* precision: no false-positive station/Windows/check triggers while keeping actual consumers.
  for (const ev of ["pull_request", "merge_group"]) {
    const pionUi = runPlan([".github/actions/pion-ui/action.yml"], { GITHUB_EVENT_NAME: ev });
    assert.equal(pionUi.station_tests, "false", `${ev} station_tests false for actions/pion-ui`);
    assert.equal(pionUi.station_tests_pr, "false", `${ev} station_tests_pr false for actions/pion-ui`);
    assert.equal(pionUi.launcher_windows, "false", `${ev} launcher_windows false for actions/pion-ui`);
    assert.equal(pionUi.check_base, "false", `${ev} check_base false for actions/pion-ui`);
    assert.equal(pionUi.check_linux, "false", `${ev} check_linux false for actions/pion-ui`);
    assert.equal(pionUi.pion_scale, "true", `${ev} pion_scale true for actions/pion-ui`);
    assert.equal(pionUi.side_core, "true", `${ev} side_core true for actions/pion-ui`);
    assert.equal(pionUi.tui, "true", `${ev} tui true for actions/pion-ui`);
    assert.equal(pionUi.mac_beta, "true", `${ev} mac_beta true for actions/pion-ui`);
    assert.equal(pionUi.win_beta, "true", `${ev} win_beta true for actions/pion-ui`);
    assert.equal(pionUi.release_smoke, ev === "merge_group" ? "true" : "false", `${ev} release_smoke for actions/pion-ui`);

    for (const act of [".github/actions/apt/action.yml", ".github/actions/ensure-sqlite-dev/action.yml"]) {
      const out = runPlan([act], { GITHUB_EVENT_NAME: ev });
      assert.equal(out.station_tests, "false", `${ev} station_tests false for ${act}`);
      assert.equal(out.station_tests_pr, "false", `${ev} station_tests_pr false for ${act}`);
      assert.equal(out.launcher_windows, "false", `${ev} launcher_windows false for ${act}`);
      assert.equal(out.check_base, "false", `${ev} check_base false for ${act}`);
      assert.equal(out.check_linux, "false", `${ev} check_linux false for ${act}`);
    }
  }

  for (const p of [
    "pion/station-host/host_sessions/src/actor.pion",
    ".github/workflows/pipeline.yml",
  ]) {
    assert.equal(runPlan([p]).station_host_sessions, "true", `merge_group station_host_sessions true for direct path ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).station_host_sessions, "true", `PR station_host_sessions kept for direct path ${p}`);
  }
  for (const p of [
    "station/src/main.ts",
    "pion/station-host/host_upkeep/src/copies.pion",
    "pion/station/packages/sql_db/src/sql_db.pion",
    "scripts/native.ts",
  ]) {
    assert.equal(runPlan([p]).station_host_sessions, "true", `merge_group station_host_sessions true for indirect path ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).station_host_sessions, "false", `PR station_host_sessions deferred for indirect path ${p}`);
  }

  for (const p of [
    "shared/lock.ts",
    "pion/station/packages/sql_db/src/sql_db.pion",
    "scripts/native.ts",
  ]) {
    const pr = runPlan([p], { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(pr.check_base, "true", `PR check_base must stay true after indirect tiering for ${p}`);
  }

  // 8. Non-shipped Pion test/bench/CLI packages skip beta releases, tui, and cold_start while preserving shipped packages and core_gate's pion_scale.
  for (const p of [
    "pion/client-core/packages/core_gate/src/main.pion",
    "pion/client-core/packages/alloc_gate/src/main.pion",
    "pion/app/packages/sfrealsize/src/a.pion",
    "pion/app/packages/sfstorybook/src/a.pion",
    "pion/app/packages/sfreplay_flows/src/a.pion",
  ]) {
    const onMain = runPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.ok(!onMain.parts!.split(" ").includes("web-beta"), `web-beta skipped for non-shipped ${p}`);
    assert.equal(onMain.android_beta, "false", `android_beta skipped for non-shipped ${p}`);
    assert.equal(onMain.mac_beta, "false", `mac_beta skipped for non-shipped ${p}`);
    assert.equal(onMain.win_beta, "false", `win_beta skipped for non-shipped ${p}`);
    assert.equal(onMain.tui, "false", `tui skipped for non-shipped ${p}`);
    assert.equal(runPlan([p]).cold_start, "false", `merge_group cold_start false for non-shipped ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).cold_start, "false", `PR cold_start false for non-shipped ${p}`);
  }
  assert.equal(runPlan(["pion/client-core/packages/core_gate/src/main.pion"]).pion_scale, "true", "merge_group pion_scale true for core_gate");
  assert.equal(
    runPlan(["pion/client-core/packages/core_gate/src/main.pion"], { GITHUB_EVENT_NAME: "pull_request" }).pion_scale,
    "false",
    "PR pion_scale deferred to merge_group for core_gate",
  );
  for (const p of [
    "pion/client-core/packages/alloc_gate/src/main.pion",
    "pion/client-core/packages/live_shell_smoke/src/main.pion",
    "pion/client-core/packages/sqlite_shell/src/main.pion",
  ]) {
    assert.equal(runPlan([p]).pion_scale, "false", `merge_group pion_scale false for ${p}`);
    assert.equal(runPlan([p], { GITHUB_EVENT_NAME: "pull_request" }).pion_scale, "false", `PR pion_scale false for ${p}`);
  }
  for (const p of [
    "pion/app/packages/gallery/src/gallery.pion",
    "pion/app/packages/sfapp/src/app.pion",
    "pion/client-core/packages/views/src/format_view.pion",
  ]) {
    const onMain = runPlan([p], { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
    assert.ok(onMain.parts!.split(" ").includes("web-beta"), `web-beta enabled for shipped ${p}`);
    assert.equal(onMain.android_beta, "true", `android_beta enabled for shipped ${p}`);
    assert.equal(onMain.mac_beta, "true", `mac_beta enabled for shipped ${p}`);
    assert.equal(onMain.win_beta, "true", `win_beta enabled for shipped ${p}`);
    assert.equal(runPlan([p]).cold_start, "true", `merge_group cold_start true for shipped ${p}`);
  }
});

test("station_win_arm64_tests decouples station-win-arm64-tests from pion/station-host, pion/station-main, and installers", () => {
  const runPlan = (path: string, extraEnv: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `${path}\n`,
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "merge_group", ...extraEnv },
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(
      r.stdout.trim().split("\n").map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)] as [string, string];
      }),
    );
  };

  for (const p of [
    "pion/station-host/host_sessions/src/slack_cards.pion",
    "pion/station-host/host_upkeep/src/copies.pion",
    "pion/station-main/packages/station_ops/src/foo.pion",
    "cloud/src/install-windows.ts",
  ]) {
    const out = runPlan(p);
    assert.equal(out.station, "true", `merge_group station true for ${p}`);
    assert.equal(out.station_win_arm64_tests, "false", `merge_group station_win_arm64_tests false for ${p}`);
  }

  for (const p of [
    "station/src/terminals/terminals.ts",
    "station/test/runner-windows.test.ts",
    "station/test/setup-env.mjs",
    "pion/cli/packages/cli/src/main.pion",
    "pion/station/packages/reader_serve/src/foo.pion",
    "pion/rules/packages/usage_summary/src/usage.pion",
    "pion/base/packages/base_codec/src/codec.pion",
  ]) {
    assert.equal(runPlan(p).station_win_arm64_tests, "true", `merge_group station_win_arm64_tests true for ${p}`);
    assert.equal(
      runPlan(p, { GITHUB_EVENT_NAME: "pull_request" }).station_win_arm64_tests,
      "false",
      `pull_request station_win_arm64_tests false for ${p}`,
    );
  }

  assert.equal(
    runPlan("docs/development.md", { range: "all" }).station_win_arm64_tests,
    "true",
    "range=all enables station_win_arm64_tests",
  );
  assert.equal(
    runPlan("pion/station/packages/reader_serve/src/reader_serve_test.pion").station_win_arm64_tests,
    "false",
    "pion-reader unit test does not trigger station_win_arm64_tests",
  );
  assert.match(pipeline, /station_win_arm64_tests: \$\{\{ steps\.plan\.outputs\.station_win_arm64_tests \}\}/);
  assert.match(pipeline, /needs\.plan\.outputs\.station_win_arm64_tests == 'true'/);
});

test("station/src and station/native Rust keep check-linux (timers/listeners need root deps), check-base (with plan-covers), and check-rust", () => {
  const runPlan = (path: string, extraEnv: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `${path}\n`,
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "pull_request", ...extraEnv },
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(
      r.stdout.trim().split("\n").map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)] as [string, string];
      }),
    );
  };

  for (const p of [
    "station/src/cli.ts",
    "station/src/store/usage-cache.ts",
    "station/src/api/routes/chats.ts",
    "station/src/mesh/cred.ts",
    "station/src/vault/crypto.ts",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan(p, { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "true", `${ev} check_base must stay true for ${p}`);
      assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (timers/listeners need root deps) for ${p}`);
    }
  }

  for (const p of [
    "station/native/launcher/src/main.rs",
    "station/native/launcher/tests/launcher.rs",
  ]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan(p, { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_base, "true", `${ev} check_base must stay true for ${p}`);
      assert.equal(out.check_linux, "true", `${ev} check_linux must stay true (listeners needs root deps) for ${p}`);
      assert.equal(out.check_rust, "true", `${ev} check_rust must stay true for ${p}`);
    }
  }

  for (const p of ["cloud/src/index.ts", "shared/lock.ts", "scripts/plan.sh"]) {
    for (const ev of ["pull_request", "merge_group"]) {
      const out = runPlan(p, { GITHUB_EVENT_NAME: ev });
      assert.equal(out.check_linux, "true", `${ev} check_linux must stay true for ${p}`);
    }
  }

  assert.match(
    check,
    /if part station && \[ "\$\{plan_covers_ran:-0\}" = 0 \] && touches '\^station\/src\/' && ! \{ \[ "\$\{STILLFAIL_CHECK_LINUX_RUNS:-0\}" = 1 \] && touches "\$ts_plan_covers_paths"; \}; then\n\s+prep station deps station\n\s+step "what is deployed for each file" after station node scripts\/plan-covers\.ts\n\s+plan_covers_ran=1/,
  );
});

test("station_host_macos excluded pion/station/packages stay outside station-host transitive closure", () => {
  const parseDeps = (manifestPath: string, sections: Set<string>) => {
    const out: { name: string; relPath: string | null; workspace: boolean }[] = [];
    let inSec = false;
    for (const raw of readFileSync(manifestPath, "utf8").split("\n")) {
      const line = raw.split("#", 1)[0]!.trim();
      if (line.startsWith("[")) {
        inSec = sections.has(line);
        continue;
      }
      if (!inSec || !line) continue;
      const mPath = /^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*path\s*=\s*"([^"]+)"/.exec(line);
      if (mPath) {
        out.push({ name: mPath[1]!, relPath: mPath[2]!, workspace: false });
        continue;
      }
      const mWs = /^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*workspace\s*=\s*true/.exec(line);
      if (mWs) {
        out.push({ name: mWs[1]!, relPath: null, workspace: true });
      }
    }
    return out;
  };

  const wsDirs = [
    "pion/station-host",
    "pion/station",
    "pion/station-main",
    "pion/rules",
    "pion/sched",
    "pion/base",
    "pion/plugin_registry",
    "pion/plugin_sdk",
    "pion/tools/codecgen",
  ].map((rel) => join(root, rel));
  const wsDepsMap = new Map<string, Map<string, string>>();
  for (const wsDir of wsDirs) {
    const m = join(wsDir, "pion.toml");
    if (!existsSync(m)) continue;
    const deps = new Map<string, string>();
    for (const d of parseDeps(m, new Set(["[workspace.dependencies]"]))) {
      if (d.relPath) deps.set(d.name, join(wsDir, d.relPath));
    }
    wsDepsMap.set(wsDir, deps);
  }
  const findWs = (dir: string) => {
    let cur = dir;
    while (cur.startsWith(root) && cur !== root) {
      if (wsDepsMap.has(cur)) return cur;
      const parent = join(cur, "..");
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  };

  const hostWs = join(root, "pion/station-host");
  const hostToml = readFileSync(join(hostWs, "pion.toml"), "utf8");
  const mMem = /members\s*=\s*\[([^\]]+)\]/.exec(hostToml);
  assert.ok(mMem, "pion/station-host/pion.toml defines workspace members");
  const members = [...mMem[1]!.matchAll(/"([^"]+)"/g)].map((m) => join(hostWs, m[1]!));
  const buildTargets = [
    "pion/station-host/host_connects/tests",
    "pion/station-host/host_upkeep/tests/contract",
    "pion/station-host/tests/hub_rig",
    "pion/station-host/host_mesh/integration",
    "pion/station-host/tests/runtime",
    "pion/station-host/tests/streams",
  ].map((rel) => join(root, rel));

  const visited = new Set<string>();
  const stack = [...members, ...buildTargets];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const manifest = join(cur, "pion.toml");
    if (!existsSync(manifest)) continue;
    const ws = findWs(cur);
    const wsDeps = ws ? wsDepsMap.get(ws) : undefined;
    for (const d of parseDeps(manifest, new Set(["[dependencies]", "[dev-dependencies]"]))) {
      if (d.relPath) stack.push(join(cur, d.relPath));
      else if (d.workspace && wsDeps?.has(d.name)) stack.push(wsDeps.get(d.name)!);
    }
  }

  const planSh = readFileSync(join(root, "scripts/plan.sh"), "utf8");
  const exclMatch = /station_host_all=true/.exec(planSh);
  assert.ok(exclMatch, "plan.sh defines station_host_all");
  const excludedPkgs = ["smoke"];
  for (const pkg of excludedPkgs) {
    const pkgDir = join(root, "pion/station/packages", pkg);
    assert.ok(existsSync(join(pkgDir, "pion.toml")), `excluded package ${pkg} exists`);
    assert.ok(!visited.has(pkgDir), `excluded package pion/station/packages/${pkg} entered station-host transitive closure`);
    const run = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `pion/station/packages/${pkg}/src/main.pion\n`,
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "merge_group" },
    });
    assert.equal(run.status, 0, run.stderr);
    const out = Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
    assert.equal(out.station_host_macos, "false", `${pkg} skips station_host_macos`);
    assert.equal(out.station_host_macos_unit, "false", `${pkg} skips station_host_macos_unit`);
    assert.equal(out.station_host_macos_sessions, "false", `${pkg} skips station_host_macos_sessions`);
    assert.equal(out.station_host_macos_build, "false", `${pkg} skips station_host_macos_build`);
  }

  for (const pkg of ["admit", "front", "front_wire", "packed", "reader_cli", "sessions_agents"]) {
    assert.ok(visited.has(join(root, "pion/station/packages", pkg)), `${pkg} is in station-host transitive closure`);
    const run = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `pion/station/packages/${pkg}/src/lib.pion\n`,
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "merge_group" },
    });
    assert.equal(run.status, 0, run.stderr);
    const out = Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
    assert.equal(out.station_host_macos, "true", `${pkg} triggers station_host_macos`);
  }
});

test("a planned base job can take the shared parser gates without changing G3", () => {
  const range = "a".repeat(40) + ".." + "b".repeat(40);
  const host = "pion/station-host/host_sessions/src/codex.pion";
  const nested = "pion/station-host/tests/e2e/rows-parity.test.ts";
  const inputs = ["station/src/cli.ts", "station/native/launcher/tests/windows.rs", "station/test/foo.test.ts",
    host + "\n" + nested, nested, "pion/station-main/packages/station_sys/native/station_sys_test.c"];
  for (const GITHUB_EVENT_NAME of ["pull_request", "merge_group"]) {
    const rows = (r: string) => planMatrix(inputs.map(changed => ({
      changed, range: r, GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME,
    })));
    const old = rows("");
    for (const [i, { flags }] of rows(range).entries()) {
      assert.equal(flags.check_base, old[i]!.flags.check_base, inputs[i]);
      assert.equal(flags.check_base_g3, old[i]!.flags.check_base_g3, inputs[i]);
      assert.equal(flags.check_linux, String(inputs[i] === nested), inputs[i]);
    }
  }
});

// scripts/orphan-tests.ts: a test file no active CI workflow reaches is found, and what only names, comments,
// excludes, or quarantines one is no runner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LISTS, PICKS, createTrackedReader, formalCoverageIssues, orphans, patternOf, runsOf, stepsOf, type Rules } from "../scripts/orphan-tests.ts";

const none: Rules = { lists: [], picks: [], without: {} };
const of = (files: Record<string, string>, rules: Partial<Rules> = {}) => orphans(Object.keys(files), (f) => files[f]!, { ...none, ...rules });
const wf = (run: string) => `jobs:\n  a:\n    steps:\n      - name: x\n        run: ${run}\n`;

test("a test nobody runs is found; one a workflow reaches directly, via a called script, or via a called package script is not", () => {
  const issues = of({ "a/x.test.ts": "", "a/tool.ts": "" });
  assert.equal(issues.length, 1);
  assert.match(issues[0]!, /^a\/x\.test\.ts: no workflow or script runs this test/);
  assert.deepEqual(of({ "a/x.test.ts": "", ".github/workflows/w.yml": wf("node --test a/x.test.ts") }), []);
  assert.deepEqual(of({ "a/x.test.ts": "", ".github/workflows/w.yml": wf("|\n          cd a\n          node --test x.test.ts") }), []);
  assert.deepEqual(of({ "a/x.test.ts": "", ".github/workflows/w.yml": wf("sh s.sh"), "s.sh": 'node --test "$PWD/a/x.test.ts"\n' }), []);
  assert.deepEqual(of({
    "a/t/x.test.ts": "",
    ".github/workflows/w.yml": wf("pnpm --dir a test"),
    "a/package.json": JSON.stringify({ scripts: { test: "node --test t/*.test.ts" } }),
  }), []);
  assert.deepEqual(of({
    "a/test_x.py": "",
    ".github/workflows/w.yml": wf("sh s.sh"),
    "s.sh": "python3 -m unittest discover -s a -p 'test_*.py'\n",
  }), []);
});

test("triggers, env, comments, touches predicates, uncalled scripts, and uncalled package scripts run nothing", () => {
  const x = "a/x.test.ts";
  for (const [label, files] of [
    ["paths & env", { [x]: "", ".github/workflows/w.yml": `on:\n  push:\n    paths:\n      - "${x}"\nenv:\n  T: |\n    ${x}\n${wf("true")}` }],
    ["yaml comment", { [x]: "", ".github/workflows/w.yml": wf(`|\n          # node --test ${x}\n          true`) }],
    ["shell comment", { [x]: "", ".github/workflows/w.yml": wf("sh s.sh"), "s.sh": `true # node --test ${x}\n` }],
    ["touches regex", { [x]: "", ".github/workflows/w.yml": wf("sh s.sh"), "s.sh": `if touches '${x}'; then true; fi\n` }],
    ["uncalled sh", { [x]: "", ".github/workflows/w.yml": wf("true"), "s.sh": `node --test ${x}\n` }],
    ["uncalled pkg script", { [x]: "", ".github/workflows/w.yml": wf("true"), "package.json": JSON.stringify({ scripts: { manual: `node --test ${x}` } }) }],
    ["pkg description", { [x]: "", ".github/workflows/w.yml": wf("true"), "package.json": JSON.stringify({ description: x }) }],
    ["python planner", { [x]: "", ".github/workflows/w.yml": wf("true"), "plan.py": `RUNS = ["${x}"]\n` }],
  ] as const) {
    assert.equal(of(files).length, 1, label);
  }
});

test("uncalled case branches and shell case exclusion arms do not count as running a test", () => {
  const dispatcher = `#!/bin/sh
parts=\${*:-used}
for part in $parts; do
  case $part in
    used) node --test a/used.test.ts ;;
    steady) node --test a/steady.test.ts ;;
  esac
done
`;
  const issues = of({
    "a/used.test.ts": "",
    "a/steady.test.ts": "",
    ".github/workflows/w.yml": `jobs:\n  s:\n    strategy:\n      matrix:\n        part: [used]\n    steps:\n      - run: sh scripts/side.sh \${{ matrix.part }}\n`,
    "scripts/side.sh": dispatcher,
  });
  assert.deepEqual(issues.map((i) => i.split(":")[0]), ["a/steady.test.ts"]);

  const exclusion = `#!/bin/sh
for f in a/*.test.ts; do
  case $f in a/skip.test.ts) ;; *) true ;; esac
done
`;
  const exclIssues = of({
    "a/skip.test.ts": "",
    ".github/workflows/w.yml": wf("sh s.sh"),
    "s.sh": exclusion,
  });
  // `a/*.test.ts` is still in `for f in`, so test an explicit exclusion without a wildcard matching it:
  assert.equal(exclIssues.length, 0);
  const exclOnly = `#!/bin/sh
case $f in a/excluded.test.ts|a/also-excluded.test.ts) ;; esac
`;
  assert.deepEqual(
    of({ "a/excluded.test.ts": "", "a/also-excluded.test.ts": "", ".github/workflows/w.yml": wf("sh s.sh"), "s.sh": exclOnly }).map((i) => i.split(":")[0]),
    ["a/excluded.test.ts", "a/also-excluded.test.ts"],
  );
});

test("cross-job working-directory and unknown $VAR prefixes do not falsely match other directories", () => {
  const yml = `jobs:
  j1:
    defaults:
      run:
        working-directory: dir1
    steps:
      - run: true
  j2:
    steps:
      - run: node --test x.test.ts
`;
  // `j2` runs in `.`, NOT `dir1`, so `dir1/x.test.ts` is NOT run.
  assert.deepEqual(of({ "dir1/x.test.ts": "", ".github/workflows/w.yml": yml }).map((i) => i.split(":")[0]), ["dir1/x.test.ts"]);
  // Unknown `$OTHER/x.test.ts` is not stripped into `/x.test.ts`.
  assert.deepEqual(
    of({ "x.test.ts": "", ".github/workflows/w.yml": wf('node --test "$OTHER/x.test.ts"') }).map((i) => i.split(":")[0]),
    ["x.test.ts"],
  );
});

test("a pattern takes what a shell would, and nothing deeper", () => {
  const files = { "a/x.test.ts": "", "a/b/y.test.ts": "", "a/z.test.mjs": "" };
  const left = (glob: string) => of({ ...files, ".github/workflows/w.yml": wf(`node --test ${glob}`) }).map((i) => i.split(":")[0]);
  assert.deepEqual(left("a/*.test.ts"), ["a/b/y.test.ts", "a/z.test.mjs"]);
  assert.deepEqual(left("a/**/*.test.ts"), ["a/z.test.mjs"]);
  assert.deepEqual(left("a/{x,q}.test.ts"), ["a/b/y.test.ts", "a/z.test.mjs"]);
  assert.ok(!patternOf("a/x.test.ts").test("a/xqtest.ts"));
});

test("LISTS check active suite keys, exclude QUARANTINED_SUITES and block comments, and ignore raw paths/comments mentions", () => {
  // JSON suites list: only invoked suite keys count; uncalled keys do not.
  const list = {
    "t/suites.json": JSON.stringify({ active: { files: ["t/x.test.ts"] }, unused: { files: ["t/unused.test.ts"] } }),
    "t/suites.mjs": "",
    "t/x.test.ts": "",
    "t/unused.test.ts": "",
  };
  assert.deepEqual(
    of({ ...list, ".github/workflows/w.yml": wf("node t/suites.mjs node-args active") }, { lists: ["t/suites.json"] }).map((i) => i.split(":")[0]),
    ["t/unused.test.ts"],
  );
  // Mentioning a runner only in `on.push.paths:` or a comment does NOT activate LISTS or PICKS.
  const onlyInPaths = `on:\n  push:\n    paths:\n      - "t/suites.mjs"\n      - "t/run.mjs"\n${wf("# node t/suites.mjs node-args active\ntrue")}`;
  assert.equal(of({ ...list, ".github/workflows/w.yml": onlyInPaths }, { lists: ["t/suites.json"] }).length, 3);

  // pion-station-e2e-gate.mjs: QUARANTINED_SUITES and /* block comments */ do not count unless --include-quarantined is passed.
  const gateSrc = `
export const SUITES = [
  { id: "ok", file: "s/ok-e2e.ts" },
  /* { id: "commented", file: "s/commented-e2e.ts" }, */
];
export const QUARANTINED_SUITES = [
  { id: "q", file: "s/q-e2e.ts" },
];
`;
  const gateFiles = {
    "scripts/pion-station-e2e-gate.mjs": gateSrc,
    "s/ok-e2e.ts": "",
    "s/commented-e2e.ts": "",
    "s/q-e2e.ts": "",
    ".github/workflows/w.yml": wf("node scripts/pion-station-e2e-gate.mjs --bin x"),
  };
  assert.deepEqual(
    of(gateFiles, { lists: ["scripts/pion-station-e2e-gate.mjs"] }).map((i) => i.split(":")[0]),
    ["s/commented-e2e.ts", "s/q-e2e.ts"],
  );

  // PICKS: requires a reachable command AND non-commented `says` in the runner source.
  const picks = [{ by: "t/run.mjs", takes: "t/box-*.test.ts", says: "box-" }];
  const box = { "t/run.mjs": 'startsWith("box-")', "t/box-a.test.ts": "" };
  assert.deepEqual(of({ ...box, ".github/workflows/w.yml": wf("node t/run.mjs") }, { picks }), []);
  assert.equal(of({ ...box, ".github/workflows/w.yml": onlyInPaths }, { picks }).length, 2);
  assert.match(of({ ...box, "t/run.mjs": '/* "box-" */', ".github/workflows/w.yml": wf("node t/run.mjs") }, { picks })[0]!, /no longer says "box-"/);
});

test("an exception gives its reason, and goes with its file or once something runs it", () => {
  const without = { "a/x.test.ts": "needs a Mac" };
  assert.deepEqual(of({ "a/x.test.ts": "" }, { without }), []);
  assert.match(of({ "a/x.test.ts": "" }, { without: { "a/x.test.ts": " " } })[0]!, /with no reason/);
  assert.match(of({}, { without })[0]!, /no such test file/);
  assert.match(of({ "a/x.test.ts": "", ".github/workflows/w.yml": wf("node --test a/x.test.ts") }, { without })[0]!, /something runs it now/);
});

test("runsOf and stepsOf read inline runs, blocks, and step-local working-directory", () => {
  assert.deepEqual(runsOf("      - run: a\n      - name: n\n        run: |-\n          b\n\n          c\n        env:\n          X: d\n"), ["a", "          b\n\n          c"]);
  const steps = stepsOf(`jobs:
  a:
    defaults:
      run:
        working-directory: sub
    steps:
      - run: one
      - working-directory: other
        run: two
      - run: three
`);
  assert.deepEqual(steps.map((s) => [s.workdir, s.command.trim()]), [["sub", "one"], ["other", "two"], ["sub", "three"]]);
});

test("stepsOf reads a literal JSON string-array fallback inside fromJSON matrix expressions", () => {
  const yml = `jobs:
  s:
    strategy:
      matrix:
        part: \${{ fromJSON((github.event_name == 'workflow_dispatch' && inputs.part != 'all') && format('["{0}"]', inputs.part) || '["used","cloud"]') }}
    steps:
      - run: sh scripts/side.sh \${{ matrix.part }}
`;
  const [step] = stepsOf(yml);
  assert.deepEqual(step!.matrix.part, ["used", "cloud"]);
  const dispatcher = `#!/bin/sh
parts=\${*:-used}
for part in $parts; do
  case $part in
    used) node --test a/used.test.ts ;;
    cloud) node --test a/cloud.test.ts ;;
    steady) node --test a/steady.test.ts ;;
  esac
done
`;
  const issues = of({
    "a/used.test.ts": "",
    "a/cloud.test.ts": "",
    "a/steady.test.ts": "",
    ".github/workflows/w.yml": yml,
    "scripts/side.sh": dispatcher,
  });
  assert.deepEqual(issues.map((i) => i.split(":")[0]), ["a/steady.test.ts"]);

  // Dynamic matrix without a literal JSON fallback stays empty (fail-closed).
  const dyn = `jobs:\n  s:\n    strategy:\n      matrix:\n        part: \${{ fromJSON(needs.plan.outputs.parts) }}\n    steps:\n      - run: sh scripts/side.sh \${{ matrix.part }}\n`;
  assert.equal(stepsOf(dyn)[0]!.matrix.part, undefined);
});

test("formalCoverageIssues catches a newly added formal CI test bypassed by SCOPE, sleeps_main, plan.sh, and check-base-sparse", () => {
  const root = join(import.meta.dirname, "..");
  const orphanSrc = readFileSync(join(root, "scripts/orphan-tests.ts"), "utf8");
  const imports = [...orphanSrc.matchAll(/^import\s.+?\sfrom\s+["']([^"']+)["'];?$/gm)].map((m) => m[1]!);
  for (const mod of imports) {
    assert.ok(mod.startsWith("node:"), `scripts/orphan-tests.ts must stay zero-dependency for plan (got ${mod})`);
  }

  const baseTracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const tracked = [...baseTracked, "pion/app/scripts/added.test.mjs"];
  const realRead = createTrackedReader(root);
  const patchedRead = (f: string): string => {
    if (f === "pion/app/scripts/added.test.mjs") return "import test from 'node:test';\n";
    if (f === ".github/workflows/pion-ui.yml") {
      return `${realRead(f)}\n  extra-test:\n    steps:\n      - run: node --test pion/app/scripts/added.test.mjs\n`;
    }
    return realRead(f);
  };
  const issues = formalCoverageIssues(tracked, patchedRead, { lists: LISTS, picks: PICKS });
  const addedIssues = issues.filter((i) => i.startsWith("pion/app/scripts/added.test.mjs:"));
  assert.ok(addedIssues.some((i) => i.includes("SCOPE")), `expected SCOPE failure, got ${JSON.stringify(addedIssues)}`);
  assert.ok(addedIssues.some((i) => i.includes("sleeps_main")), `expected sleeps_main failure, got ${JSON.stringify(addedIssues)}`);
  assert.ok(addedIssues.some((i) => i.includes("skipped by both check_base and check_linux")), `expected plan.sh skip failure, got ${JSON.stringify(addedIssues)}`);
  assert.ok(addedIssues.some((i) => i.includes("&check-base-sparse")), `expected sparse failure, got ${JSON.stringify(addedIssues)}`);
});

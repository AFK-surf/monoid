// scripts/orphan-tests.ts: a test file no workflow, script or list runs is found, and what only names one is no runner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { orphans, patternOf, runsOf, type Rules } from "../scripts/orphan-tests.ts";

const none: Rules = { lists: [], picks: [], without: {} };
const of = (files: Record<string, string>, rules: Partial<Rules> = {}) => orphans(Object.keys(files), (f) => files[f]!, { ...none, ...rules });
const job = (run: string) => `jobs:\n  a:\n    steps:\n      - name: x\n        run: ${run}\n`;

test("a test nobody runs is found; one a workflow, a script or a package.json names is not", () => {
  const issues = of({ "a/x.test.ts": "", "a/tool.ts": "" });
  assert.equal(issues.length, 1);
  assert.match(issues[0]!, /^a\/x\.test\.ts: no workflow or script runs this test/);
  assert.deepEqual(of({ "a/x.test.ts": "", ".github/workflows/w.yml": job("node --test a/x.test.ts") }), []);
  assert.deepEqual(of({ "a/x.test.ts": "", ".github/workflows/w.yml": job("|\n          cd a\n          node --test x.test.ts") }), []);
  assert.deepEqual(of({ "a/x.test.ts": "", "s.sh": "node --test \"$PWD/a/x.test.ts\"\n" }), []);
  assert.deepEqual(of({ "a/t/x.test.ts": "", "a/package.json": JSON.stringify({ scripts: { test: "node --test t/*.test.ts" } }) }), []);
  assert.deepEqual(of({ "a/test_x.py": "", "s.sh": "python3 -m unittest discover -s a -p 'test_*.py'\n" }), []);
});

test("a trigger's paths, an environment's text, a comment, an expression and a dependency's name run nothing", () => {
  const x = "a/x.test.ts";
  for (const [file, text] of [
    [".github/workflows/w.yml", `on:\n  push:\n    paths:\n      - "${x}"\nenv:\n  T: |\n    ${x}\n${job("true")}`],
    [".github/workflows/w.yml", job(`|\n          # node --test ${x}\n          true`)],
    ["s.sh", `true # node --test ${x}\n`],
    ["s.sh", "if touches '^a/x\\.test\\.ts$'; then true; fi\n"],
    ["package.json", JSON.stringify({ description: x })],
    ["plan.py", `RUNS = ["${x}"]\n`],
  ] as const) {
    assert.equal(of({ [x]: "", [file]: text }).length, 1, `${file}: ${text}`);
  }
});

test("a pattern takes what a shell would, and nothing deeper", () => {
  const files = { "a/x.test.ts": "", "a/b/y.test.ts": "", "a/z.test.mjs": "" };
  const left = (glob: string) => of({ ...files, "s.sh": `node --test ${glob}\n` }).map((i) => i.split(":")[0]);
  assert.deepEqual(left("a/*.test.ts"), ["a/b/y.test.ts", "a/z.test.mjs"]);
  assert.deepEqual(left("a/**/*.test.ts"), ["a/z.test.mjs"]);
  assert.deepEqual(left("a/{x,q}.test.ts"), ["a/b/y.test.ts", "a/z.test.mjs"]);
  assert.ok(!patternOf("a/x.test.ts").test("a/xqtest.ts"));
});

test("a list and a program that picks its files count only while a command runs them", () => {
  const list = { "t/suites.json": JSON.stringify({ s: { files: ["t/x.test.ts"] } }), "t/suites.mjs": "", "t/x.test.ts": "" };
  assert.deepEqual(of({ ...list, "s.sh": "node t/suites.mjs s\n" }, { lists: ["t/suites.json"] }), []);
  assert.equal(of({ ...list, "s.sh": "true\n" }, { lists: ["t/suites.json"] }).length, 2);
  const picks = [{ by: "t/run.mjs", takes: "t/box-*.test.ts", says: "box-" }];
  const box = { "t/run.mjs": 'startsWith("box-")', "t/box-a.test.ts": "" };
  assert.deepEqual(of({ ...box, "s.sh": "node t/run.mjs\n" }, { picks }), []);
  assert.equal(of({ ...box, "s.sh": "true\n" }, { picks }).length, 2);
  assert.match(of({ ...box, "t/run.mjs": "", "s.sh": "node t/run.mjs\n" }, { picks })[0]!, /no longer says "box-"/);
});

test("an exception gives its reason, and goes with its file or once something runs it", () => {
  const without = { "a/x.test.ts": "needs a Mac" };
  assert.deepEqual(of({ "a/x.test.ts": "" }, { without }), []);
  assert.match(of({ "a/x.test.ts": "" }, { without: { "a/x.test.ts": " " } })[0]!, /with no reason/);
  assert.match(of({}, { without })[0]!, /no such test file/);
  assert.match(of({ "a/x.test.ts": "", "s.sh": "node --test a/x.test.ts\n" }, { without })[0]!, /something runs it now/);
});

test("runsOf reads a line, a block and a block's end", () => {
  assert.deepEqual(runsOf("      - run: a\n      - name: n\n        run: |-\n          b\n\n          c\n        env:\n          X: d\n"), ["a", "          b\n\n          c"]);
});

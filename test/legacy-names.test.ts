// scripts/legacy-names.ts: the retired MoonBit app's name only where scripts/legacy-names.allow keeps it, each rule
// with its reason, a new use anywhere else refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { globRegex, leftIn, parseRules, pathLeft } from "../scripts/legacy-names.ts";

const rules = parseRules([
  "# a comment line",
  "token (?i:\\.mbui\\b)    # the widget's extension",
  "line web/src/app/link-handoff.ts /mbui\\.html    # a URL of before",
  "file docs/releases/**    # history",
  "path pion/app/android/app/src/main/java/dev/mbui/**    # the Java package",
].join("\n"));

test("a use the list keeps passes, by token, by its file's line rule or by its file", () => {
  assert.equal(leftIn(rules, "station/assets/skills/stillfail-viz.md", "attach `release.mbui` and `big.MBUI`"), false);
  assert.equal(leftIn(rules, "web/src/app/link-handoff.ts", 'if (p === "/mbui.html")'), false);
  assert.equal(leftIn(rules, "docs/releases/2026-11.md", "mbui 的 app"), false);
});

test("a new use anywhere else is refused, whatever its case, and a line rule keeps only its own file", () => {
  assert.equal(leftIn(rules, "pion/app/packages/sfbase/src/x.pion", "// drawn by mbui"), true);
  assert.equal(leftIn(rules, "scripts/x.sh", "export MBUI_SOMETHING=1"), true);
  assert.equal(leftIn(rules, "web/src/app/core.ts", 'if (p === "/mbui.html")'), true);
  assert.equal(leftIn(rules, "station/src/x.ts", "release.mbui beside mbuiHost"), true);
});

test("words that only join the letters across a camelCase boundary are not the name", () => {
  assert.equal(leftIn(rules, "station/src/updates/updates.ts", "npmBuildsOf(movedFromBuild)"), false);
  assert.equal(pathLeft(rules, "scripts/npmBuilds.ts"), false);
});

test("paths: only those the list names", () => {
  assert.equal(pathLeft(rules, "pion/app/android/app/src/main/java/dev/mbui/CoreHost.java"), false);
  assert.equal(pathLeft(rules, "web/src/mbui/core.ts"), true);
});

test("globs: ** any depth, * one segment's part", () => {
  assert.ok(globRegex("docs/releases/**").test("docs/releases/a/b.md"));
  assert.ok(globRegex("a/*.pion").test("a/b.pion"));
  assert.ok(!globRegex("a/*.pion").test("a/b/c.pion"));
});

test("a rule without its reason, or not a rule, is refused", () => {
  assert.throws(() => parseRules("token mbui"), /without its reason/);
  assert.throws(() => parseRules("keep mbui    # why"), /not a rule/);
});

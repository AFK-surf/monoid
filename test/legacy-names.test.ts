// scripts/legacy-names.ts: the retired MoonBit app's name only where scripts/legacy-names.allow keeps it, each rule
// scoped to the files it names, a new use anywhere else refused. (The name is put together here, so this file is not
// one the list keeps.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { globRegex, grepHits, leftIn, parseRules, pathLeft, unused } from "../scripts/legacy-names.ts";

const N = ["m", "b", "u", "i"].join("");
const U = N.toUpperCase();

const rules = parseRules([
  "# a comment line",
  `line station/assets/skills/*.md,pion/app/packages/sfbase/src/viewer.pion \\.${N}(?![.\\w])    # the widget's extension`,
  `line web/src/app/link-handoff.ts /${N}\\.html    # a URL of before`,
  "file docs/releases/**    # history",
  `path pion/app/android/app/src/main/java/dev/${N}/**    # the Java package`,
].join("\n"));

const real = parseRules(readFileSync(join(import.meta.dirname, "..", "scripts/legacy-names.allow"), "utf8"));

test("a use the list keeps passes: by its file's line rule, or by its file", () => {
  assert.equal(leftIn(rules, "station/assets/skills/stillfail-viz.md", `attach \`release.${N}\``), false);
  assert.equal(leftIn(rules, "web/src/app/link-handoff.ts", `if (p === "/${N}.html")`), false);
  assert.equal(leftIn(rules, "docs/releases/2026-11.md", `${N} 的 app`), false);
});

test("a line rule keeps only its own files, and only what its pattern says", () => {
  assert.equal(leftIn(rules, "pion/app/packages/sfbase/src/x.pion", `// drawn by ${N}`), true);
  assert.equal(leftIn(rules, "scripts/x.sh", `export ${U}_SOMETHING=1`), true);
  assert.equal(leftIn(rules, "web/src/app/core.ts", `if (p === "/${N}.html")`), true);
  assert.equal(leftIn(rules, "station/src/x.ts", `release.${N} beside ${N}Host`), true);
  // the extension, not a dotted name it begins
  assert.equal(leftIn(rules, "pion/app/packages/sfbase/src/viewer.pion", `"x.${N}.internal"`), true);
});

test("the repository's list refuses new uses (the review's counter-examples)", () => {
  assert.equal(leftIn(real, "new.ts", `const framework = "${N}"`), true);
  assert.equal(leftIn(real, "docs/new.md", `Build apps/${N} again`), true);
  assert.equal(leftIn(real, "pion/app/e2e/new.ts", `const ${U}_NEW = 1`), true);
  assert.equal(leftIn(real, "new.ts", `const topic = "x.${N}.internal"`), true);
  // a pointer at the retired sources by `git show` stays readable anywhere
  assert.equal(leftIn(real, "docs/new.md", `\`git show af89872290:apps/${N}/e2e/move.ts\``), false);
});

test("words that only join the letters across a camelCase boundary are not the name", () => {
  assert.equal(leftIn(rules, "station/src/updates/updates.ts", "npmBuildsOf(movedFromBuild)"), false);
  assert.equal(pathLeft(rules, "scripts/npmBuilds.ts"), false);
});

test("paths: only those the list names", () => {
  assert.equal(pathLeft(rules, `pion/app/android/app/src/main/java/dev/${N}/CoreHost.java`), false);
  assert.equal(pathLeft(rules, `web/src/${N}/core.ts`), true);
});

test("globs: ** any depth, * one segment's part, a list by commas", () => {
  assert.ok(globRegex("docs/releases/**").test("docs/releases/a/b.md"));
  assert.ok(globRegex("a/*.pion").test("a/b.pion"));
  assert.ok(!globRegex("a/*.pion").test("a/b/c.pion"));
});

test("git grep -z output is read whole, a file name with a colon too", () => {
  assert.deepEqual(grepHits(`a:b.ts\x0012\x00x ${N}: y\nc.md\x003\x00z\n`), [
    ["a:b.ts", 12, `x ${N}: y`],
    ["c.md", 3, "z"],
  ]);
});

test("a rule that keeps nothing is said, by its line", () => {
  const r = parseRules([`line a.ts "${N}"    # kept`, `line b.ts "${N}"    # gone`, "file c/**    # gone too"].join("\n"));
  assert.equal(leftIn(r, "a.ts", `x = "${N}"`), false);
  assert.deepEqual(unused(r), [2, 3]);
});

test("a rule without its reason, or not a rule, is refused", () => {
  assert.throws(() => parseRules(`line a.ts ${N}`), /without its reason/);
  assert.throws(() => parseRules(`token ${N}    # why`), /not a rule/);
});

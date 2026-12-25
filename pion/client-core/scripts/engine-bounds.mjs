#!/usr/bin/env node
// A change of the apps' SQLite engine (`R25_ENGINE` in check-structure.mjs, whose rule 25 fails while it is not the one
// the apps link) may not touch, in the same change, a bound that would show the new engine slower: a line taken out of or
// changed in a file of `BOUNDS` fails. Lines may be added (a case more).
//   node pion/client-core/scripts/engine-bounds.mjs --base <ref> | --self-test
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const HERE = "pion/client-core/scripts/engine-bounds.mjs";
const STRUCTURE = "pion/client-core/scripts/check-structure.mjs";
// Where the steps, pages, reads, allocations and times allowed are written. Git reads each as a path of its own.
const BOUNDS = [
  "pion/client-core/packages/sql_native/src/real_size_test.pion",
  "pion/client-core/packages/core_gate/src",
  "pion/client-core/packages/pc_alloc_gate/src",
  "pion/client-core/packages/alloc_gate/src",
  "pion/client-core/test/core-alloc-budget.txt",
  "pion/client-core/test/pion-scale-gate.test.mjs",
  "pion/client-core/test/pion-scale-known.mjs",
];

/// The text between `const R25_ENGINE = {` and its closing line, its comments and spaces apart.
function engineIn(source) {
  const m = /^const R25_ENGINE = \{\n([\s\S]*?)^\};/m.exec(source);
  if (!m) throw new Error(`${STRUCTURE} says no R25_ENGINE: ${HERE} reads the engine there`);
  return m[1].split("\n").filter((l) => !/^\s*\/\//.test(l)).join("").replace(/\s+/g, "");
}

/// The lines a `git diff --unified=0` takes out, as `file: line`. Blank ones are none.
function takenOut(diff) {
  const out = [];
  let file = "", left = 0;
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+/.exec(line);
    if (left > 0 && line.startsWith("-")) {
      left -= 1;
      if (line.slice(1).trim() !== "") out.push(`${file}: ${line.slice(1).trim()}`);
    } else if (hunk) left = Number(hunk[1] ?? 1);
    else if (line.startsWith("--- a/")) file = line.slice(6);
  }
  return out;
}

function check(before, now, diff) {
  if (engineIn(before) === engineIn(now)) return [];
  return takenOut(diff);
}

function selfTest() {
  const assert = (ok, what) => { if (!ok) throw new Error(`self-test: ${what}`); };
  const source = readFileSync(join(ROOT, STRUCTURE), "utf8");
  const other = source.replace(/(const R25_ENGINE = \{[\s\S]*?sqlite: ")[^"]+"/, '$19.9.9"');
  assert(other !== source, "another engine is written");
  const worded = source.replace("const R25_ENGINE = {\n", "const R25_ENGINE = {\n  // (a word more)\n");
  const diff = (lines) => `diff --git a/x_test.pion b/x_test.pion\n--- a/x_test.pion\n+++ b/x_test.pion\n${lines.join("\n")}\n`;
  const raised = diff(["@@ -7 +7 @@ fn bounds()", "-  must(steps <= 1412)", "+  must(steps <= 12212)"]);
  assert(check(source, other, raised).join() === "x_test.pion: must(steps <= 1412)", "a bound raised beside another engine fails");
  assert(check(source, other, diff(["@@ -7 +6,0 @@", "-  must(steps <= 1412)"])).length === 1, "a bound taken out beside another engine fails");
  assert(check(source, other, diff(["@@ -7,2 +7 @@", "--- a dashed line", "-  must(b)", "+  x"])).length === 2, "a line that itself begins with dashes is a line");
  assert(check(source, other, diff(["@@ -7,0 +8 @@", "+  must(pages <= 3)"])).length === 0, "a case more passes");
  assert(check(source, source, raised).length === 0, "the same engine is not this check's");
  assert(check(source, worded, raised).length === 0, "a comment is no change of engine");
  for (const p of BOUNDS) assert(existsSync(join(ROOT, p)), `${p} is there (a gate moved is named here anew)`);
  console.log("engine-bounds: self-test ok");
}

const args = process.argv.slice(2);
if (args[0] === "--self-test") selfTest();
else {
  const base = args[0] === "--base" ? args[1] : undefined;
  if (!base) {
    console.error(`usage: node ${HERE} --base <ref> | --self-test`);
    process.exit(2);
  }
  const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });
  const diff = git("diff", "--unified=0", "--no-renames", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", base, "--", ...BOUNDS);
  const lost = check(git("show", `${base}:${STRUCTURE}`), readFileSync(join(ROOT, STRUCTURE), "utf8"), diff);
  if (lost.length > 0) {
    console.error(`engine-bounds: this change runs the apps on another SQLite (R25_ENGINE) and takes out or changes ${lost.length} lines where the core's bounds are written:`);
    for (const l of lost.slice(0, 20)) console.error(`  ${l.slice(0, 200)}`);
    console.error("The new engine passes the bounds as they are: put these lines back. A bound that has to move does so in a pull request of its own, measured on the engine of before.");
    process.exit(1);
  }
  console.log("engine-bounds: ok");
}

// scripts/legacy-names.ts: the retired MoonBit app's name only where scripts/legacy-names.allow keeps it, each rule
// scoped to the files it names, a new use anywhere else refused. (The name is put together here, so this file is not
// one the list keeps.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { globRegex, grepHits, leftIn, parseRules, pathLeft, unused, unusedFiles } from "../scripts/legacy-names.ts";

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

test("the repository's list refuses new uses (the second review's probes)", () => {
  // a new line of release notes: none keeps the name
  assert.equal(leftIn(real, "docs/releases/0.1.9999.md", `- 新功能：${N} 回来了`), true);
  assert.equal(leftIn(real, "docs/releases/0.1.4655.md", `- 又一行 ${N}`), true);
  // a new file in the Android package's directory named after it
  const pkg = `pion/app/android/app/src/main/java/dev/${N}`;
  assert.equal(pathLeft(real, `${pkg}/CoreHost.java`), false);
  assert.equal(pathLeft(real, `${pkg}/review-${N}.txt`), true);
  assert.equal(pathLeft(real, `${pkg}/${N}/Inner.java`), true);
  // a plain comment in a hand-written source whose recorded data lines keep it
  const kept = "pion/app/packages/sfkept/src/00_init_order.pion";
  assert.equal(leftIn(real, kept, `#|["markdown","第一条来自 ${N} 的消息 064618",[["p",[[0,21]]]]]`), false);
  assert.equal(leftIn(real, kept, `// answers ${N} kept`), true);
  // the skill names the Wasm module, nothing else of the name in backticks
  const skill = "station/assets/skills/stillfail-viz.md";
  assert.equal(leftIn(real, skill, `  - Capability-based host function allowlist (the host functions below, imported from module \`${N}\`, kept for`), false);
  assert.equal(leftIn(real, skill, `Use the \`${N}\` framework.`), true);
  // a recorded trace keeps what the run said, not anything else
  assert.equal(leftIn(real, "pion/app/e2e/traces/new-chat.trace", `{"client":"still.fail ${N}","app":"android"}`), false);
  assert.equal(leftIn(real, "pion/app/e2e/traces/new-chat.trace", `{"framework":"${N}"}`), true);
  // the widget extension in a list of extensions, never a release channel or a path that only ends a group
  assert.equal(leftIn(real, "station/src/store/rows.ts", `/\\.(?:${N}|html?)$/i`), false);
  assert.equal(leftIn(real, "station/src/store/rows.ts", `(apps/${N})`), true);
});

test("the repository's list refuses new uses (the third review's probes), in files it keeps the name in", () => {
  assert.equal(leftIn(real, "pion/app/scripts/rerecord.sh", `work=/tmp/${N}-new`), true);
  assert.equal(leftIn(real, `pion/app/android/app/src/main/java/dev/${N}/Push.java`, `// dev.${N}.UnrelatedNewWord`), true);
  assert.equal(leftIn(real, "pion/tools/apptools/packages/apk/src/apk_test.pion", `let dir = "/tmp/${N}-another"`), true);
  assert.equal(leftIn(real, "pion/ui/packages/sf_assets_data/src/math_glyphs.pion", `let retired = "${N}"`), true);
  assert.equal(leftIn(real, "docs/releases/review.md", `git show 0000000:apps/${N}/fictitious`), true);
  assert.equal(leftIn(real, "scripts/e2e-local.sh", `E2E_STATION=/tmp/${N}-e2e-501`), true);
  assert.equal(leftIn(real, "pion/tools/apptools/packages/apk/src/build.pion", `join(home(w), ".cache/${N}-other")`), true);
  // what they keep for its use stays kept
  assert.equal(leftIn(real, `pion/app/android/app/src/main/java/dev/${N}/Push.java`, `package dev.${N};`), false);
  assert.equal(leftIn(real, `pion/app/android/app/src/main/java/dev/${N}/Push.java`, `dev.${N}.CoreHost.started`), false);
  assert.equal(leftIn(real, "web/public/sw.js", `// (\`/${N}/*?b=...\` and hashed`), false);
  assert.equal(leftIn(real, "pion/app/scripts/beta.sh", `"$ORIGIN/releases/$1/${N}/latest.json"`), false);
  assert.equal(leftIn(real, "pion/tools/apptools/packages/apk/src/build.pion", `join(home, ".cache/${N}-apk")`), false);
});

test("the repository's list refuses new uses (the fourth review's probes)", () => {
  assert.equal(leftIn(real, "pion/app/packages/sfkept/src/00_init_order.pion", `#|["new-fixture","${N}"]`), true);
  assert.equal(leftIn(real, "pion/ui/packages/sf_assets_data/src/math_glyphs.pion", `let probe = "${"A".repeat(40)}${N}"`), true);
  assert.equal(leftIn(real, "pion/app/scripts/android-pion.sh", `echo lib${N}Unrelated`), true);
  assert.equal(leftIn(real, "docs/releases/review-probe.md", `git show af89872290:apps/${N}/missing/${N}Probe`), true);
  assert.equal(leftIn(real, ".github/actions/setup-mac/upkeep.sh", `echo '${N}-fresh.*'`), true);
  // what each keeps stays kept
  assert.equal(leftIn(real, "pion/app/packages/sfkept/src/00_init_order.pion", `#|["markdown","第一条来自 ${N} 的消息 064618",[["p",[[0,21]]]]]`), false);
  assert.equal(leftIn(real, "pion/app/scripts/android-pion.sh", `! grep -n 'loadLibrary("${N}")\\|"lib${N}' "$OUT/java"`), false);
  assert.equal(leftIn(real, "docs/new.md", `\`git show af89872290:apps/${N}/e2e/move.ts\``), false);
  assert.equal(leftIn(real, ".github/actions/setup-mac/upkeep.sh", `    -name '${N}-core-smoke.*' -o \\`), false);
});

test("the repository's list refuses new uses (the fifth review's probes), in the files it keeps the name in", () => {
  assert.equal(leftIn(real, "scripts/crash-symbols.ts", `const lib = "lib${N}X"`), true);
  assert.equal(leftIn(real, "scripts/release-put.sh", `put stillfail-${N}X.zip`), true);
  assert.equal(leftIn(real, "station/assets/skills/stillfail-viz.md", `- \`${N}_state_get_unlisted()\``), true);
  assert.equal(leftIn(real, "test/changelog-entries.test.ts", `partsOf(["apps/${N}/new"])`), true);
  // what each keeps stays kept
  assert.equal(leftIn(real, "scripts/crash-symbols.ts", `/#\\d+\\s+pc\\s+([0-9a-fA-F]+)\\s.*(?:lib${N}|libinvar_android)\\.so/`), false);
  assert.equal(leftIn(real, "scripts/release-put.sh", `win/stillfail-${N}-1-x64-win.exe`), false);
  assert.equal(leftIn(real, "station/assets/skills/stillfail-viz.md", `\`${N}_state_get_i32\``), false);
  assert.equal(leftIn(real, "test/changelog-entries.test.ts", `partsOf(["apps/${N}/ios/Info.plist"])`), false);
});

test("a rule naming several files keeps something in each, or the file it keeps nothing in is said", () => {
  const r = parseRules([`line a.ts,b.ts,c/*.ts "${N}"    # kept`].join("\n"));
  assert.equal(leftIn(r, "a.ts", `x = "${N}"`), false);
  assert.equal(leftIn(r, "c/d.ts", `x = "${N}"`), false);
  assert.deepEqual(unused(r), []);
  assert.deepEqual(unusedFiles(r), [[1, "b.ts"]]);
});

test("a path rule is a directory's, and only `<dir>/**`", () => {
  assert.throws(() => parseRules(`path a/${N}/*.java    # why`), /not a rule/);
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

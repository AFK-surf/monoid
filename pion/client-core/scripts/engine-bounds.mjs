#!/usr/bin/env node
// A change of the apps' SQLite engine (`R25_ENGINE` in check-structure.mjs, whose rule 25 fails while it is not the one
// the apps link) touches no file of `BOUNDS` in the same change: a line added there (a known exception, an early
// `return`) loosens a bound as well as one changed does.
//   node pion/client-core/scripts/engine-bounds.mjs --base <ref> [--tip <ref>]   what <tip> (HEAD) has since it left <base>
//   node pion/client-core/scripts/engine-bounds.mjs --base <ref> --staged        what is staged, against <base> itself
//   node pion/client-core/scripts/engine-bounds.mjs --self-test
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const HERE = "pion/client-core/scripts/engine-bounds.mjs";
const STRUCTURE = "pion/client-core/scripts/check-structure.mjs";
// Where the steps, pages, reads, allocations and times allowed are written and judged. Git reads each as a path.
const BOUNDS = [
  "pion/client-core/packages/sql_native/src/real_size_test.pion",
  "pion/client-core/packages/sql_native/src/jobs_pages_test.pion",
  "pion/client-core/packages/core_gate/src",
  "pion/client-core/packages/pc_alloc_gate/src",
  "pion/client-core/packages/alloc_gate/src",
  "pion/client-core/test/core-alloc-budget.txt",
  "pion/client-core/test/core-alloc-gate.test.mjs",
  "pion/client-core/test/pion-scale-gate.test.mjs",
  "pion/client-core/test/pion-scale-known.mjs",
  "scripts/scale-gate.ts",
];

/// The engine `R25_ENGINE` says, whatever its comments and spaces; none where a source from before it says none.
function engineIn(source) {
  const m = /^const R25_ENGINE = (\{\n[\s\S]*?^\});/m.exec(source);
  return m ? JSON.stringify(new Function(`return ${m[1]};`)()) : undefined;
}

/// The files of `BOUNDS` a change of engine touches, in the repository at `root`.
function touched(root, { base, tip, staged }) {
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  let from = base;
  // (a base that moved on since: what it got meanwhile is none of this change's. A shallow clone may not know where
  // they parted, and is given the base itself)
  if (!staged) try { from = git("merge-base", base, tip).trim(); } catch { /* from the base */ }
  const now = engineIn(git("show", staged ? `:${STRUCTURE}` : `${tip}:${STRUCTURE}`));
  if (!now) throw new Error(`${STRUCTURE} says no R25_ENGINE: ${HERE} reads the engine there`);
  if (engineIn(git("show", `${from}:${STRUCTURE}`)) === now) return [];
  return git("diff", "--name-only", "--no-renames", ...(staged ? ["--cached", from] : [from, tip]), "--", ...BOUNDS).split("\n").filter(Boolean);
}

function selfTest() {
  const assert = (ok, what) => { if (!ok) throw new Error(`self-test: ${what}`); };
  for (const p of BOUNDS) assert(existsSync(join(ROOT, p)), `${p} is there (a gate moved is named here anew)`);
  const source = readFileSync(join(ROOT, STRUCTURE), "utf8");
  const other = source.replace(/(const R25_ENGINE = \{[\s\S]*?sqlite: ")[^"]+"/, '$19.9.9"');
  const worded = source.replace(/(const R25_ENGINE = \{[\s\S]*?sqlite: "[^"]+",)/, "$1 // (a word more)");
  assert(other !== source && worded !== source, "the engine is found");
  const root = mkdtempSync(join(tmpdir(), "engine-bounds-"));
  try {
    // (a hook's own GIT_DIR and GIT_INDEX_FILE would name the repository being committed to)
    for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const [known, budget] = ["pion/client-core/test/pion-scale-known.mjs", "pion/client-core/test/core-alloc-budget.txt"];
    const commit = () => { git("add", "-A"); git("commit", "-qm", "x"); };
    git("init", "-qb", "main");
    put(STRUCTURE, source); put(known, "a\nb\n"); put(budget, "1\n"); commit();
    const on = (name, files) => { git("checkout", "-qb", name, "main"); for (const [p, t] of files) put(p, t); commit(); return touched(root, { base: "main", tip: name }).join(); };
    assert(on("engine", [[STRUCTURE, other]]) === "", "another engine alone passes");
    assert(on("bound", [[known, "a\nc\n"]]) === "", "a bound moved alone passes");
    assert(on("worded", [[STRUCTURE, worded], [known, "a\nc\n"]]) === "", "a comment is no change of engine");
    assert(on("raised", [[STRUCTURE, other], [known, "a\nc\n"]]) === known, "a bound changed beside another engine fails");
    assert(on("added", [[STRUCTURE, other], [known, "a\nb\nc\n"]]) === known, "an exception added beside another engine fails");
    // The base moved on: its own changes of a bound are not the branch's.
    git("checkout", "-q", "main"); put(budget, "2\n"); commit();
    assert(touched(root, { base: "main", tip: "engine" }).join() === "", "what the base got meanwhile is not the change's");
    // What is staged counts, and nothing else of the working tree.
    git("checkout", "-qb", "staged", "main"); put(STRUCTURE, other); git("add", "-A"); put(known, "z\n");
    assert(touched(root, { base: "HEAD", staged: true }).join() === "", "a bound changed and not staged passes");
    git("add", "-A"); git("restore", "--worktree", "--source=HEAD", "--", known, STRUCTURE);
    assert(touched(root, { base: "HEAD", staged: true }).join() === known, "a bound staged fails, whatever the working tree says");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("engine-bounds: self-test ok");
}

const args = process.argv.slice(2);
const said = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "--self-test") selfTest();
else {
  const base = said("--base");
  if (!base) {
    console.error(`usage: node ${HERE} --base <ref> [--tip <ref> | --staged] | --self-test`);
    process.exit(2);
  }
  const files = touched(ROOT, { base, tip: said("--tip") ?? "HEAD", staged: args.includes("--staged") });
  if (files.length > 0) {
    console.error("engine-bounds: this change runs the apps on another SQLite (R25_ENGINE) and touches where the core's bounds are written:");
    for (const f of files) console.error(`  ${f}`);
    console.error("The new engine passes the bounds as they are: leave these files alone. A bound or a case that has to change does so in a pull request of its own, measured on the engine of before.");
    process.exit(1);
  }
  console.log("engine-bounds: ok");
}

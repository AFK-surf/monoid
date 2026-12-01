#!/usr/bin/env node
// The Pion station's size and shape ratchet (pion/station-main/AGENTS.md, Anti-bloat rules), over the production
// `.pion`, `.c` and `.h` files of pion/station-main/ and pion/station/ (a file is a test when its name ends
// `_test.pion`, `_test.c` or `_test.h`):
//   1. no production file over MAX_LINES lines, but those listed in `oversized`, each only at or under its number;
//   2. each of the two workspaces' production `.pion` and native (`.c`, `.h`) lines at or under `totals`;
//   3. no production file named for a wave or a patch (WAVE_NAME) but those listed in `wave_files`;
//   4. no production test hook (HOOK) in a `.pion` file beyond its count in `prod_test_hooks`.
// Every number only goes down: `--update-ratchet` writes the tree's own numbers into the ratchet and refuses to raise
// any of them or to list anything new. `--init` writes a ratchet where there is none. With `--base <git-ref>` (or
// `--base-ratchet <file>`), the ratchet itself is held to that one's: no number raised, nothing listed anew (a base
// without a ratchet holds nothing).
//
//   node scripts/pion-station-hygiene.mjs [--root <repo>] [--base <ref> | --base-ratchet <file>] [--update-ratchet | --init]
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1200;
const SCANNED = ["pion/station-main", "pion/station"];
const RATCHET = "pion/station-main/size-ratchet.json";
// A word of a file's name (split at `_`, `-`, `.`) beginning w<digits>, wave, patch or part<digits>, or a name ending
// `_extra`, `_extra2`, … (A word, so `dispatch.pion` is not a patch.)
const WAVE_NAME = /(^|[_.-])(w[0-9]+|wave|patch|part[0-9]+)|_extra[0-9]*\.(pion|c|h)$/i;
const HOOK = /fn .*selftest|fn .*smoke_|fn .*::in_memory|fn in_memory_|fn mem_.*port/;
const SKIPPED_DIRS = new Set(["node_modules", "target", "_build", "out"]);

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const root = value("--root") ?? join(dirname(fileURLToPath(import.meta.url)), "..");
const ratchetPath = join(root, RATCHET);

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIPPED_DIRS.has(e.name)) walk(p, out);
    } else if (e.isFile() && /\.(pion|c|h)$/.test(e.name) && !/_test\.(pion|c|h)$/.test(e.name)) out.push(p);
  }
  return out;
}

// What the tree has now, in the ratchet's shape.
function measure() {
  const now = { totals: {}, oversized: {}, wave_files: [], prod_test_hooks: {} };
  for (const top of SCANNED) {
    const total = (now.totals[top] = { pion: 0, native: 0 });
    for (const abs of walk(join(root, top), [])) {
      const file = relative(root, abs).split(sep).join("/");
      const text = readFileSync(abs, "utf8");
      const lines = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      total[file.endsWith(".pion") ? "pion" : "native"] += lines;
      if (lines > MAX_LINES) now.oversized[file] = lines;
      if (WAVE_NAME.test(file.slice(file.lastIndexOf("/") + 1))) now.wave_files.push(file);
      if (file.endsWith(".pion")) {
        // (not in a comment: block comments become as many empty lines)
        const code = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""));
        const hooks = code.split("\n").filter((l) => !/^\s*\/\//.test(l) && HOOK.test(l)).length;
        if (hooks > 0) now.prod_test_hooks[file] = hooks;
      }
    }
  }
  now.wave_files.sort();
  return now;
}

// Why `now` breaks the ratchet `was`, one line each.
function compare(was, now) {
  const bad = [];
  for (const [top, kinds] of Object.entries(now.totals)) {
    for (const [kind, n] of Object.entries(kinds)) {
      const most = was.totals?.[top]?.[kind];
      if (typeof most !== "number") bad.push(`totals: ${top} ${kind} has no limit in ${RATCHET}`);
      else if (n > most) bad.push(`totals: ${top} production ${kind} is ${n} lines, over its ratchet ${most} (+${n - most})`);
    }
  }
  for (const [file, n] of Object.entries(now.oversized)) {
    const most = was.oversized?.[file];
    if (most === undefined) bad.push(`size: ${file} has ${n} lines, over ${MAX_LINES}: split it by concern`);
    else if (n > most) bad.push(`size: ${file} grew to ${n} lines from its ratchet ${most} (+${n - most}): it may only shrink`);
  }
  const waves = new Set(was.wave_files ?? []);
  for (const file of now.wave_files) {
    if (!waves.has(file)) bad.push(`name: ${file} is named for a wave or a patch: name it for what it does`);
  }
  for (const [file, n] of Object.entries(now.prod_test_hooks)) {
    const most = was.prod_test_hooks?.[file] ?? 0;
    if (n > most) bad.push(`hooks: ${file} has ${n} production selftest/smoke_/in_memory/mem_*port fns, ratchet ${most}: put tests in *_test.pion`);
  }
  return bad;
}

// Numbers the tree is now under, which `--update-ratchet` would lower.
function slack(was, now) {
  const lower = [];
  for (const [top, kinds] of Object.entries(now.totals)) {
    for (const [kind, n] of Object.entries(kinds)) {
      if (was.totals?.[top]?.[kind] > n) lower.push(`${top} ${kind}: ${was.totals[top][kind]} -> ${n}`);
    }
  }
  for (const [file, most] of Object.entries(was.oversized ?? {})) {
    if ((now.oversized[file] ?? 0) < most) lower.push(`${file}: ${most} -> ${now.oversized[file] ?? "gone"}`);
  }
  for (const file of was.wave_files ?? []) if (!now.wave_files.includes(file)) lower.push(`${file}: gone`);
  for (const [file, most] of Object.entries(was.prod_test_hooks ?? {})) {
    if ((now.prod_test_hooks[file] ?? 0) < most) lower.push(`${file} hooks: ${most} -> ${now.prod_test_hooks[file] ?? 0}`);
  }
  return lower;
}

function write(now) {
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const body = {
    about: "Written by scripts/pion-station-hygiene.mjs --update-ratchet. Every number only goes down; never raise one by hand.",
    max_file_lines: MAX_LINES,
    totals: now.totals,
    oversized: sorted(now.oversized),
    wave_files: now.wave_files,
    prod_test_hooks: sorted(now.prod_test_hooks),
  };
  writeFileSync(ratchetPath, JSON.stringify(body, null, 2) + "\n");
}

// Why the ratchet `was` is not at or under the base's `base`: a number raised or an entry new.
function raised(base, was) {
  const bad = [];
  const over = (what, n, most) => {
    if (typeof most !== "number") bad.push(`ratchet: ${what} is new in ${RATCHET}`);
    else if (!(n <= most)) bad.push(`ratchet: ${what} raised from ${most} to ${n} in ${RATCHET}`);
  };
  over("max_file_lines", was.max_file_lines, base.max_file_lines);
  for (const [top, kinds] of Object.entries(was.totals ?? {})) {
    for (const [kind, n] of Object.entries(kinds)) over(`totals ${top} ${kind}`, n, base.totals?.[top]?.[kind]);
  }
  for (const [file, n] of Object.entries(was.oversized ?? {})) over(`oversized ${file}`, n, base.oversized?.[file]);
  for (const [file, n] of Object.entries(was.prod_test_hooks ?? {})) over(`prod_test_hooks ${file}`, n, base.prod_test_hooks?.[file]);
  const waves = new Set(base.wave_files ?? []);
  for (const file of was.wave_files ?? []) if (!waves.has(file)) bad.push(`ratchet: wave_files ${file} is new in ${RATCHET}`);
  return bad;
}

// The base's ratchet: of --base-ratchet, of --base's commit (none when it has none), or none.
function baseRatchet() {
  if (value("--base-ratchet")) return JSON.parse(readFileSync(value("--base-ratchet"), "utf8"));
  const ref = value("--base");
  if (!ref) return undefined;
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let commit;
  try {
    commit = git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`).trim();
  } catch {
    console.error(`--base ${ref} is not a commit here`);
    process.exit(2);
  }
  try {
    git("cat-file", "-e", `${commit}:${RATCHET}`);
  } catch {
    return undefined;
  }
  return JSON.parse(git("show", `${commit}:${RATCHET}`));
}

const now = measure();
if (flag("--init")) {
  if (existsSync(ratchetPath)) {
    console.error(`${RATCHET} exists: lower it with --update-ratchet`);
    process.exit(1);
  }
  write(now);
  console.log(`wrote ${RATCHET}`);
  process.exit(0);
}
if (!existsSync(ratchetPath)) {
  console.error(`${RATCHET} is missing`);
  process.exit(1);
}
const was = JSON.parse(readFileSync(ratchetPath, "utf8"));
const base = baseRatchet();
const bad = [...(base ? raised(base, was) : []), ...compare(was, now)];
if (bad.length > 0) {
  console.error(`pion station hygiene: ${bad.length} problem(s)${flag("--update-ratchet") ? "; the ratchet is not raised" : ""}`);
  for (const b of bad) console.error("  " + b);
  process.exit(1);
}
const lower = slack(was, now);
if (flag("--update-ratchet")) {
  write(now);
  console.log(lower.length > 0 ? `lowered ${RATCHET}:\n  ${lower.join("\n  ")}` : `${RATCHET} already matches the tree`);
} else if (lower.length > 0) {
  console.log(`pion station hygiene: ok; ${lower.length} number(s) can be lowered, run with --update-ratchet:\n  ${lower.join("\n  ")}`);
} else {
  console.log("pion station hygiene: ok");
}

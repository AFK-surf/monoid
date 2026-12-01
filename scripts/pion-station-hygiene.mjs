#!/usr/bin/env node
// The Pion station's size and shape ratchet (pion/station-main/AGENTS.md, Anti-bloat rules), over the production
// `.pion` and `.c` files of pion/station-main/ and pion/station/ (a file is a test when its name ends `_test.pion` or
// `_test.c`):
//   1. no production file over MAX_LINES lines, but those listed in `oversized`, each only at or under its number;
//   2. pion/station-main's production `.pion` and `.c` lines at or under `totals`;
//   3. no production file named for a wave or a patch (WAVE_NAME) but those listed in `wave_files`;
//   4. no production test hook (HOOK) in a `.pion` file beyond its count in `prod_test_hooks`.
// Every number only goes down: `--update-ratchet` writes the tree's own numbers into the ratchet and refuses to raise
// any of them or to list anything new. `--init` writes a ratchet where there is none.
//
//   node scripts/pion-station-hygiene.mjs [--root <repo>] [--update-ratchet | --init]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1200;
const SCANNED = ["pion/station-main", "pion/station"];
const TOTALED = "pion/station-main";
const RATCHET = "pion/station-main/size-ratchet.json";
// A word of a file's name (split at `_`, `-`, `.`) beginning w10..w19, wave or patch, or a name ending `_extra.pion`.
// (A word, so `dispatch.pion` is not a patch.)
const WAVE_NAME = /(^|[_.-])(w1[0-9]|wave|patch)|_extra\.pion$/i;
const HOOK = /fn .*selftest|fn .*smoke_|fn .*::in_memory|fn mem_.*port/;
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
    } else if (e.isFile() && /\.(pion|c)$/.test(e.name) && !/_test\.(pion|c)$/.test(e.name)) out.push(p);
  }
  return out;
}

// What the tree has now, in the ratchet's shape.
function measure() {
  const now = { totals: { [TOTALED]: { pion: 0, c: 0 } }, oversized: {}, wave_files: [], prod_test_hooks: {} };
  const seen = new Set();
  for (const top of SCANNED) {
    for (const abs of walk(join(root, top), [])) {
      const file = relative(root, abs).split(sep).join("/");
      // (pion/station-main is not under pion/station, but say each file once whatever the layout)
      if (seen.has(file)) continue;
      seen.add(file);
      const text = readFileSync(abs, "utf8");
      const lines = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      if (file.startsWith(TOTALED + "/")) now.totals[TOTALED][file.endsWith(".c") ? "c" : "pion"] += lines;
      if (lines > MAX_LINES) now.oversized[file] = lines;
      if (WAVE_NAME.test(file.slice(file.lastIndexOf("/") + 1))) now.wave_files.push(file);
      if (file.endsWith(".pion")) {
        const hooks = text.split("\n").filter((l) => !/^\s*\/\//.test(l) && HOOK.test(l)).length;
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
  for (const [kind, n] of Object.entries(now.totals[TOTALED])) {
    const most = was.totals?.[TOTALED]?.[kind];
    if (typeof most !== "number") bad.push(`totals: ${TOTALED} .${kind} has no limit in ${RATCHET}`);
    else if (n > most) bad.push(`totals: ${TOTALED} production .${kind} is ${n} lines, over its ratchet ${most} (+${n - most})`);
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
  for (const [kind, n] of Object.entries(now.totals[TOTALED])) {
    if (was.totals?.[TOTALED]?.[kind] > n) lower.push(`${TOTALED} .${kind}: ${was.totals[TOTALED][kind]} -> ${n}`);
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
const bad = compare(was, now);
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

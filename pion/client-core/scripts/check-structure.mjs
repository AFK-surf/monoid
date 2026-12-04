#!/usr/bin/env node
// Structure gate for `pion/client-core` (run by `pion-ui.yml`'s `pion-ui-check`):
//
// 1. Every production source under `packages/*/src/` (any `.pion` file, at any depth, not `*_test.pion`) is at most `MAX_LINES` lines, so no file
//    grows back into a monolith: a new topic or call goes into its domain's file. A file over it is allowed only
//    while listed in `OVER` with the most lines it may have; it may shrink, never grow, and its entry must go as soon
//    as it fits (a stale entry fails too).
// 2. The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document
//    (`get_account_doc(…, "vault_secrets")` / `put_account_doc(…, "vault_secrets")`).
// 3. No `.pion` file under `packages/`, nor under `pion/rules/packages/` (sources and `*_test.pion` alike), calls
//    `debug_assert`: `pionc test --release`
//    and `pionc build` leave it out whole, its condition and any call inside it too, so a check written with it passes
//    unseen in a release build. Check with a `panic` of the file's own (`<file>_must(cond, msg)`), kept in every build.
//
//   node pion/client-core/scripts/check-structure.mjs [--self-test]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1500;

// Files still over `MAX_LINES`, each with the most lines it may have until it is split.
const OVER = {};

const ACCOUNT_DOC_CALL = /\b(get|put)_account_doc\s*\(/g;
const DEBUG_ASSERT_CALL = /(?<![A-Za-z0-9_])debug_assert\s*\(/g;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// `pion/rules`, whose tests CI runs with `--release` alone (`pion-ui.yml`), so held to the same `debug_assert` rule.
const rulesRoot = path.resolve(root, "..", "rules");

function lineCount(text) {
  if (text.length === 0) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

function productionSources(base = root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion")) out.push(`${rel}/${e.name}`);
    }
  };
  const pkgs = path.join(base, "packages");
  for (const pkg of fs.readdirSync(pkgs).sort()) {
    const src = path.join(pkgs, pkg, "src");
    if (fs.existsSync(src)) walk(src, `packages/${pkg}/src`);
  }
  return out;
}

// Every `.pion` file under `packages/`, tests too, each named as `prefix` + its path under `base`.
function allSources(base = root, prefix = "") {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion")) out.push(`${rel}/${e.name}`);
    }
  };
  walk(path.join(base, "packages"), `${prefix}packages`);
  return out;
}

// The `.pion` files checked for `debug_assert`: this workspace's, then `pion/rules`' (named from this workspace).
function assertSources(base = root, rules = rulesRoot) {
  return [...allSources(base), ...allSources(rules, "../rules/")];
}

// The text with every string literal, char literal, `#|` raw string line and `//` comment blanked out (newlines kept),
// so a pattern matched in it is code. As pionc lexes them (its SPEC.md): `"..."` and `'...'` (`b'...'` too) never
// span a line (one left open ends at its line's end), `#|` takes the rest of its line verbatim (no escapes, so a `"`
// in it opens nothing), and there are no block comments.
function codeOnly(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      out += " ";
      for (i++; i < text.length && text[i] !== ch && text[i] !== "\n"; i++) {
        if (text[i] === "\\" && i + 1 < text.length && text[i + 1] !== "\n") {
          out += " ";
          i++;
        }
        out += " ";
      }
      if (i < text.length) out += text[i] === "\n" ? "\n" : " ";
      continue;
    }
    if ((ch === "/" && text[i + 1] === "/") || (ch === "#" && text[i + 1] === "|")) {
      for (; i < text.length && text[i] !== "\n"; i++) out += " ";
      i--;
      continue;
    }
    out += ch;
  }
  return out;
}

function debugAsserts(text) {
  const code = codeOnly(text);
  return [...code.matchAll(DEBUG_ASSERT_CALL)].map((m) => code.slice(0, m.index).split("\n").length);
}

// The top-level arguments of the call whose `(` is at `open`, read through nested brackets and string literals.
function callArgs(text, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      for (i++; i < text.length && text[i] !== ch && text[i] !== "\n"; i++) if (text[i] === "\\" && text[i + 1] !== "\n") i++;
      continue;
    }
    if (ch === "#" && text[i + 1] === "|") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        args.push(text.slice(start, i).trim());
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

function plainVaultReads(text) {
  const found = [];
  // (calls found in code alone; their arguments read of the text itself, whose string literals they are)
  for (const m of codeOnly(text).matchAll(ACCOUNT_DOC_CALL)) {
    const args = callArgs(text, m.index + m[0].length - 1);
    if (args.some((a) => a === '"vault_secrets"')) found.push(text.slice(0, m.index).split("\n").length);
  }
  return found;
}

function check(files, read, over = OVER) {
  const errors = [];
  const seen = new Set();
  for (const rel of files) {
    const text = read(rel);
    const n = lineCount(text);
    const most = over[rel];
    if (most !== undefined) {
      seen.add(rel);
      if (n > most) errors.push(`${rel}: ${n} lines, more than the ${most} it may have until it is split (${MAX_LINES} is the limit)`);
      else if (n <= MAX_LINES) errors.push(`${rel}: ${n} lines fits in ${MAX_LINES}; delete its entry in OVER (scripts/check-structure.mjs)`);
    } else if (n > MAX_LINES) {
      errors.push(`${rel}: ${n} lines, over the ${MAX_LINES}-line limit; split it by domain into files of the same package`);
    }
    for (const line of plainVaultReads(text)) {
      errors.push(`${rel}:${line}: reads or writes a plain "vault_secrets" account document; the vault is always encrypted`);
    }
  }
  for (const rel of Object.keys(over)) {
    if (!seen.has(rel)) errors.push(`${rel}: listed in OVER but not there; delete its entry`);
  }
  return errors;
}

function checkAsserts(files, read) {
  const errors = [];
  for (const rel of files) {
    for (const line of debugAsserts(read(rel))) {
      errors.push(`${rel}:${line}: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)`);
    }
  }
  return errors;
}

function selfTest() {
  const assert = (cond, what) => {
    if (!cond) {
      console.error(`check-structure self-test failed: ${what}`);
      process.exit(1);
    }
  };
  const lines = (n) => "x\n".repeat(n);
  // OVER as it stands, and a made-up one for the rules of a listed file (OVER may be empty).
  const run = (files, listed = OVER) => check(Object.keys(files), (rel) => files[rel], listed);
  const over = Object.fromEntries(Object.entries(OVER).map(([rel, most]) => [rel, lines(most)]));
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES) }).length === 0, "a file at the limit passes");
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES + 1) }).length === 1, "a file over the limit fails");
  const first = "packages/a/src/big.pion";
  const most = MAX_LINES + 100;
  const listed = { [first]: most };
  assert(run({ [first]: lines(most) }, listed).length === 0, "a listed file at its most passes");
  assert(run({ [first]: lines(most + 1) }, listed).length === 1, "a listed file that grew fails");
  assert(run({ [first]: lines(MAX_LINES) }, listed).length === 1, "a listed file that fits fails until unlisted");
  assert(run({}, listed).length === 1, "a listed file that is gone fails");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_secrets")').length === 1, "one-line read found");
  assert(plainVaultReads('let _ = store::put_account_doc(\n    db,\n    "vault_secrets",\n    "[]",\n  )').length === 1, "multi-line write found");
  assert(plainVaultReads('store::get_account_doc(self.db(), "vault_secrets")').length === 1, "a call as the first argument found");
  assert(plainVaultReads('get_account_doc(dbs[pick(a, b)], "vault_secrets")').length === 1, "nested brackets found");
  assert(plainVaultReads('put_account_doc(db, "vault_secrets", "[{\\"a\\":\\"(\\"}]")').length === 1, "a body with brackets in a string found");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_status")').length === 0, "other documents pass");
  assert(plainVaultReads('store::get_account_doc(db, name) // "vault_secrets"').length === 0, "a name outside the call passes");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "check-structure-"));
  try {
    for (const f of ["packages/a/src/a.pion", "packages/a/src/a_test.pion", "packages/a/src/deep/b.pion", "packages/a/native/c.pion", "packages/a/README.md", "rules/packages/r/src/r.pion", "rules/packages/r/r_test.pion"]) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.writeFileSync(path.join(tmp, f), "");
    }
    const found = productionSources(tmp).join(",");
    const ruled = assertSources(tmp, path.join(tmp, "rules")).join(",");
    assert(ruled === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion,../rules/packages/r/r_test.pion,../rules/packages/r/src/r.pion", `pion/rules walked for debug_assert too, tests at a package's top too: ${ruled}`);
    assert(found === "packages/a/src/a.pion,packages/a/src/deep/b.pion", `sources walked at any depth under src/, tests left out: ${found}`);
    const raw = "packages/a/src/a_test.pion";
    fs.writeFileSync(path.join(tmp, raw), 'test "t" {\n  let s =\n    #|a "quote\n  debug_assert(s == "", "x")\n}\n');
    const onDisk = checkAsserts([raw], (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(onDisk.length === 1 && onDisk[0].startsWith(`${raw}:4:`), `a debug_assert after a #| quote found on disk: ${onDisk.join("; ")}`);
    const every = allSources(tmp).join(",");
    assert(every === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion", `every .pion walked for debug_assert, tests too: ${every}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert(plainVaultReads('if name == "vault_secrets" {').length === 0, "a refusal by name passes");
  assert(debugAsserts('  debug_assert(x == 1, "one")').length === 1, "a debug_assert statement found");
  assert(debugAsserts('    Some(v) => debug_assert(v > 0, "v")\n').length === 1, "a debug_assert in a match arm found");
  assert(debugAsserts('let a = 1\ndebug_assert (a == 1, "a")').join() === "2", "a debug_assert with a space found on its line");
  assert(debugAsserts('a()\n  debug_assert(\n    b,\n    "c",\n  )').join() === "2", "a multi-line debug_assert found by its first line");
  assert(debugAsserts('let s = "\\"debug_assert(x)"\nlet t = 1').length === 0, "one in a string with an escaped quote passes");
  assert(debugAsserts('let c = \'"\'\ndebug_assert(x, "y")').join() === "2", "a quote char literal does not hide the code after it");
  assert(debugAsserts('// never debug_assert(x)\nlet a = 1 // debug_assert(y)').length === 0, "comments pass");
  assert(debugAsserts('my_debug_assert(x, "y")\nfoo.debug_assert_ok(z)').length === 0, "other names pass");
  assert(debugAsserts('fn_must(x, "debug_assert(")').length === 0, "a message naming it passes");
  assert(checkAsserts(["packages/a/src/a_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').length === 1, "a test file is checked too");
  assert(debugAsserts('let s =\n  #|say "hi\n  #|and debug_assert(x) here\ndebug_assert(y, "z")').join() === "4", "a #| line's quote opens no string, its words are no code");
  assert(debugAsserts('let s = "open\ndebug_assert(y, "z")').join() === "2", "a string left open ends at its line");
  assert(debugAsserts("let c = 'open\ndebug_assert(y, \"z\")").join() === "2", "a char literal left open ends at its line");
  assert(debugAsserts('let s = "a\\\\"\ndebug_assert(y, "z")').join() === "2", "an escaped backslash ends no string early");
  assert(debugAsserts("let b = b'\"'\ndebug_assert(y, \"z\")").join() === "2", "a byte char literal of a quote passes");
  assert(plainVaultReads('let s =\n  #|"\nstore::get_account_doc(db, "vault_secrets")').join() === "3", "a vault read after a #| quote found");
  assert(plainVaultReads('// get_account_doc(db, "vault_secrets")\n  #|put_account_doc(db, "vault_secrets")').length === 0, "a call in a comment or #| line passes");
  assert(checkAsserts(["../rules/packages/r/r_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').join() === "../rules/packages/r/r_test.pion:2: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)", "a pion/rules test file is checked too");
  const real = assertSources();
  assert(real.some((f) => f.startsWith("../rules/packages/") && f.endsWith("_test.pion")), "the real pion/rules tests are walked");
  console.log("check-structure self-test: ok");
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const files = productionSources();
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const every = assertSources();
  const errors = [...check(files, read), ...checkAsserts(every, read)];
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  const listed = Object.keys(OVER).length;
  console.log(`check-structure: ${files.length} production .pion files within ${MAX_LINES} lines (${listed} listed in OVER), no plain vault_secrets reads, no debug_assert in ${every.length} .pion files (pion/rules' among them)`);
}

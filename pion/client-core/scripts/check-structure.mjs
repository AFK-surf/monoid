#!/usr/bin/env node
// Structure gate for `pion/client-core` (run by `pion-ui.yml`'s `pion-ui-check`):
//
// 1. Every production source under `packages/*/src/` (any `.pion` file, at any depth, not `*_test.pion`) is at most `MAX_LINES` lines, so no file
//    grows back into a monolith: a new topic or call goes into its domain's file. A file over it is allowed only
//    while listed in `OVER` with the most lines it may have; it may shrink, never grow, and its entry must go as soon
//    as it fits (a stale entry fails too).
// 2. The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document
//    (`get_account_doc(…, "vault_secrets")` / `put_account_doc(…, "vault_secrets")`).
//
//   node pion/client-core/scripts/check-structure.mjs [--self-test]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1500;

// Files still over `MAX_LINES`, each with the most lines it may have until it is split.
const OVER = {
  // Outside Core Wave 1A's files; split in a later wave, then delete these entries.
  "packages/views/src/lock_view.pion": 2529,
  "packages/views/src/presets_view.pion": 2110,
  "packages/views/src/chats_view.pion": 1995,
  "packages/views/src/format_view.pion": 1512,
};

const ACCOUNT_DOC_CALL = /\b(get|put)_account_doc\s*\(/g;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

// The top-level arguments of the call whose `(` is at `open`, read through nested brackets and string literals.
function callArgs(text, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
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
  for (const m of text.matchAll(ACCOUNT_DOC_CALL)) {
    const args = callArgs(text, m.index + m[0].length - 1);
    if (args.some((a) => a === '"vault_secrets"')) found.push(text.slice(0, m.index).split("\n").length);
  }
  return found;
}

function check(files, read) {
  const errors = [];
  const seen = new Set();
  for (const rel of files) {
    const text = read(rel);
    const n = lineCount(text);
    const most = OVER[rel];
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
  for (const rel of Object.keys(OVER)) {
    if (!seen.has(rel)) errors.push(`${rel}: listed in OVER but not there; delete its entry`);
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
  const run = (files) => check(Object.keys(files), (rel) => files[rel]);
  const over = Object.fromEntries(Object.entries(OVER).map(([rel, most]) => [rel, lines(most)]));
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES) }).length === 0, "a file at the limit passes");
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES + 1) }).length === 1, "a file over the limit fails");
  const [first, most] = Object.entries(OVER)[0];
  assert(run({ ...over, [first]: lines(most + 1) }).length === 1, "a listed file that grew fails");
  assert(run({ ...over, [first]: lines(MAX_LINES) }).length === 1, "a listed file that fits fails until unlisted");
  const { [first]: _gone, ...rest } = over;
  assert(run(rest).length === 1, "a listed file that is gone fails");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_secrets")').length === 1, "one-line read found");
  assert(plainVaultReads('let _ = store::put_account_doc(\n    db,\n    "vault_secrets",\n    "[]",\n  )').length === 1, "multi-line write found");
  assert(plainVaultReads('store::get_account_doc(self.db(), "vault_secrets")').length === 1, "a call as the first argument found");
  assert(plainVaultReads('get_account_doc(dbs[pick(a, b)], "vault_secrets")').length === 1, "nested brackets found");
  assert(plainVaultReads('put_account_doc(db, "vault_secrets", "[{\\"a\\":\\"(\\"}]")').length === 1, "a body with brackets in a string found");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_status")').length === 0, "other documents pass");
  assert(plainVaultReads('store::get_account_doc(db, name) // "vault_secrets"').length === 0, "a name outside the call passes");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "check-structure-"));
  try {
    for (const f of ["packages/a/src/a.pion", "packages/a/src/a_test.pion", "packages/a/src/deep/b.pion", "packages/a/native/c.pion"]) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.writeFileSync(path.join(tmp, f), "");
    }
    const found = productionSources(tmp).join(",");
    assert(found === "packages/a/src/a.pion,packages/a/src/deep/b.pion", `sources walked at any depth under src/, tests left out: ${found}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert(plainVaultReads('if name == "vault_secrets" {').length === 0, "a refusal by name passes");
  console.log("check-structure self-test: ok");
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const files = productionSources();
  const errors = check(files, (rel) => fs.readFileSync(path.join(root, rel), "utf8"));
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  const listed = Object.keys(OVER).length;
  console.log(`check-structure: ${files.length} production .pion files within ${MAX_LINES} lines (${listed} listed in OVER), no plain vault_secrets reads`);
}

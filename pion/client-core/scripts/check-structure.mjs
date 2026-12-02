#!/usr/bin/env node
// Structure gate for `pion/client-core` (run by `pion-ui.yml`'s `pion-ui-check`):
//
// 1. Every production source `packages/*/src/*.pion` (not `*_test.pion`) is at most `MAX_LINES` lines, so no file
//    grows back into a monolith: a new topic or call goes into its domain's file. A file over it is allowed only
//    while listed in `OVER` with the most lines it may have; it may shrink, never grow, and its entry must go as soon
//    as it fits (a stale entry fails too).
// 2. The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document
//    (`get_account_doc(…, "vault_secrets")` / `put_account_doc(…, "vault_secrets")`).
//
//   node pion/client-core/scripts/check-structure.mjs [--self-test]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1500;

// Files still over `MAX_LINES`, each with the most lines it may have until it is split.
const OVER = {
  // Temporary: split by Core Wave 1B; delete this entry in the same change.
  "packages/core_runtime/src/core_runtime.pion": 4653,
  // Outside Core Wave 1A's files; split in a later wave, then delete these entries.
  "packages/views/src/lock_view.pion": 2550,
  "packages/views/src/presets_view.pion": 2110,
  "packages/views/src/chats_view.pion": 1995,
  "packages/views/src/format_view.pion": 1512,
};

const PLAIN_VAULT_DOC = /\b(get|put)_account_doc\s*\(\s*[^,()]*,\s*"vault_secrets"/g;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function lineCount(text) {
  if (text.length === 0) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

function productionSources() {
  const out = [];
  const pkgs = path.join(root, "packages");
  for (const pkg of fs.readdirSync(pkgs).sort()) {
    const src = path.join(pkgs, pkg, "src");
    if (!fs.existsSync(src)) continue;
    for (const f of fs.readdirSync(src).sort()) {
      if (f.endsWith(".pion") && !f.endsWith("_test.pion")) out.push(`packages/${pkg}/src/${f}`);
    }
  }
  return out;
}

function plainVaultReads(text) {
  const found = [];
  for (const m of text.matchAll(PLAIN_VAULT_DOC)) {
    found.push(text.slice(0, m.index).split("\n").length);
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
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_status")').length === 0, "other documents pass");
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

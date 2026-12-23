#!/usr/bin/env node
// Generates the TUI's word table, `pion/tui/packages/tui_words/src/words_gen.pion`, from
// `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/tui.json`. The table is one `match` per language, one line per key in
// code point order, with no line that sums the others (a count, a packed whole): two changes that add keys in
// different gaps merge into what this writes (test/tui-words.test.ts merges them with git).
//
// A `{one, other}` entry writes two lines: `"<key>"` is `other`, `"<key>#one"` is `one` (`tr_count` reads both).
//
// `--check` exits 1 when the table differs from what the catalog generates, or when the sources and the catalog
// disagree: a production `"tui.ui.…"` literal that is no key (a missing word), a key no production source names (a dead
// word), or a test naming a key no production source does. Name each key whole (never `"tui.ui.x." + name`), so this
// scan sees every key said. Command ids such as "tui.board" are not words and are not read (the keys are `tui.ui.*`).

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
export const CATALOG_DIR = "client/i18n/catalog";
export const CATALOG_FILE = "tui.json";
export const OUT = "pion/tui/packages/tui_words/src/words_gen.pion";
export const PACKAGES = "pion/tui/packages";
export const PREFIX = "tui.ui.";

const bytes = (s) => Buffer.from(s);
const byCodePoint = (a, b) => Buffer.compare(bytes(a), bytes(b));

export function pionStr(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return out + '"';
}

const namesOf = (text) =>
  [...new Set([...text.matchAll(/\{([A-Za-z0-9_]*)\}/g)].map((m) => m[1]))].sort().join(",");

/// The `{names}` a word fills. A plural's `one` and `other` are read apart and must fill the same names.
export const varsOf = (v, where = "word") => {
  if (typeof v === "string") return namesOf(v);
  const other = namesOf(v.other ?? "");
  if (typeof v.one === "string" && namesOf(v.one) !== other) {
    throw new Error(`${where}: one fills {${namesOf(v.one)}}, other fills {${other}}`);
  }
  return other;
};

/// The five languages' catalogs: the same keys, each under `tui.ui.`, words or `{one, other}`, the same `{names}`.
export function loadCatalog(root = ROOT) {
  const dicts = {};
  for (const lang of LANGS) {
    const path = join(root, CATALOG_DIR, lang, CATALOG_FILE);
    if (!existsSync(path)) throw new Error(`gen-words: ${CATALOG_DIR}/${lang}/${CATALOG_FILE} is missing`);
    dicts[lang] = JSON.parse(readFileSync(path, "utf8"));
  }
  const keys = Object.keys(dicts.zh);
  for (const lang of LANGS) {
    const theirs = Object.keys(dicts[lang]);
    const missing = keys.filter((k) => !Object.hasOwn(dicts[lang], k));
    const extra = theirs.filter((k) => !Object.hasOwn(dicts.zh, k));
    if (missing.length || extra.length) {
      throw new Error(
        `gen-words: ${CATALOG_DIR}/${lang}/${CATALOG_FILE} differs from zh (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
      );
    }
  }
  for (const key of keys) {
    if (!key.startsWith(PREFIX)) throw new Error(`gen-words: key ${key} is not under ${PREFIX}`);
    if (key.includes("#")) throw new Error(`gen-words: key ${key} holds "#", which marks a plural's one`);
    for (const lang of LANGS) {
      const v = dicts[lang][key];
      const words = typeof v === "string" || (v && typeof v === "object" && typeof v.other === "string");
      if (!words || (typeof v === "object" && v.one !== undefined && typeof v.one !== "string")) {
        throw new Error(`gen-words: ${CATALOG_DIR}/${lang}/${CATALOG_FILE}: ${key} is neither words nor {one, other}`);
      }
      const where = `gen-words: ${CATALOG_DIR}/${lang}/${CATALOG_FILE}: ${key}`;
      for (const text of typeof v === "string" ? [v] : [v.other, v.one]) {
        if (text === "") throw new Error(`${where} is an empty word`);
      }
      if (varsOf(v, where) !== varsOf(dicts.zh[key], `gen-words: ${CATALOG_DIR}/zh/${CATALOG_FILE}: ${key}`)) {
        throw new Error(`${where} fills {${varsOf(v, where)}}, zh fills {${varsOf(dicts.zh[key])}}`);
      }
    }
  }
  return { keys, dicts };
}

function rows(dict) {
  const lines = [];
  for (const key of Object.keys(dict)) {
    const v = dict[key];
    if (typeof v === "string") lines.push([key, v]);
    else {
      lines.push([key, v.other]);
      if (typeof v.one === "string") lines.push([`${key}#one`, v.one]);
    }
  }
  return lines.sort((a, b) => byCodePoint(a[0], b[0]));
}

/// The text of `words_gen.pion`.
export function generate(root = ROOT) {
  const { dicts } = loadCatalog(root);
  const out = [
    `// Generated from ${CATALOG_DIR}/<lang>/${CATALOG_FILE} by pion/tui/scripts/gen-words.mjs. Edit the catalog, never this.`,
    "fn word(lang : String, key : String) -> String {",
    "  match lang {",
  ];
  const arm = (head, dict) => {
    out.push(`    ${head} => match key {`);
    for (const [key, text] of rows(dict)) out.push(`      ${pionStr(key)} => ${pionStr(text)}`);
    out.push("      _ => \"\"", "    }");
  };
  for (const lang of LANGS.filter((l) => l !== "en")) arm(pionStr(lang), dicts[lang]);
  arm("_", dicts.en);
  out.push("  }", "}", "", "/// Every key of the catalog, in code point order: for a test that holds each word to its budget.", "fn all_keys() -> Array[String] {", "  [");
  for (const [key] of rows(dicts.en)) out.push(`    ${pionStr(key)},`);
  out.push("  ]", "}", "");
  return out.join("\n");
}

/// The `"tui.ui.…"` string literals of a Pion source: [key, line]. Comments and `#|` raw lines are skipped.
export function literalsOf(source) {
  const found = [];
  source.split("\n").forEach((line, index) => {
    if (/^\s*#\|/.test(line)) return;
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "/" && line[i + 1] === "/") break;
      if (ch === "'") {
        // a char literal: '"' must not open a string
        const close = line[i + 1] === "\\" ? i + 3 : i + 2;
        if (line[close] === "'") {
          i = close + 1;
          continue;
        }
      }
      if (ch !== '"') {
        i++;
        continue;
      }
      let j = i + 1;
      let text = "";
      while (j < line.length && line[j] !== '"') {
        if (line[j] === "\\") {
          text += line[j] + (line[j + 1] ?? "");
          j += 2;
        } else text += line[j++];
      }
      // (a literal ending in "." is a prefix, not a key)
      if (text.startsWith(PREFIX) && !text.endsWith(".")) found.push([text, index + 1]);
      i = j + 1;
    }
  });
  return found;
}

function sources(root) {
  const base = join(root, PACKAGES);
  const files = [];
  if (!existsSync(base)) return files;
  for (const pkg of readdirSync(base).sort()) {
    const src = join(base, pkg, "src");
    if (!existsSync(src)) continue;
    for (const f of readdirSync(src).sort()) {
      if (!f.endsWith(".pion") || f === "words_gen.pion") continue;
      files.push({ path: `${PACKAGES}/${pkg}/src/${f}`, test: f.endsWith("_test.pion"), text: readFileSync(join(src, f), "utf8") });
    }
  }
  return files;
}

/// What is wrong between the sources and the catalog: a missing key, a dead key, a test's key no production source says.
export function keyErrors(root = ROOT) {
  const { keys } = loadCatalog(root);
  const known = new Set(keys);
  const said = new Set();
  const errors = [];
  const files = sources(root);
  for (const file of files.filter((f) => !f.test)) {
    for (const [key, line] of literalsOf(file.text)) {
      if (!known.has(key)) errors.push(`${file.path}:${line}: "${key}" is no key of ${CATALOG_DIR}/<lang>/${CATALOG_FILE}`);
      said.add(key);
    }
  }
  for (const file of files.filter((f) => f.test)) {
    for (const [key, line] of literalsOf(file.text)) {
      if (!known.has(key)) errors.push(`${file.path}:${line}: "${key}" is no key of ${CATALOG_DIR}/<lang>/${CATALOG_FILE}`);
      else if (!said.has(key)) errors.push(`${file.path}:${line}: "${key}" is said by no production source`);
    }
  }
  for (const key of keys) {
    if (!said.has(key)) errors.push(`${CATALOG_DIR}/zh/${CATALOG_FILE}: ${key} is said by no production source (a dead word): remove it from the five catalogs`);
  }
  return errors;
}

/// The reasons `--check` fails: [] when the table and the sources agree with the catalog.
export function check(root = ROOT) {
  const errors = [];
  const want = generate(root);
  const path = join(root, OUT);
  if (!existsSync(path)) errors.push(`${OUT} is missing: run node pion/tui/scripts/gen-words.mjs`);
  else if (readFileSync(path, "utf8") !== want) errors.push(`${OUT} is not what the catalog generates: run node pion/tui/scripts/gen-words.mjs`);
  errors.push(...keyErrors(root));
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes("--check")) {
      const errors = check();
      if (errors.length) {
        for (const e of errors) console.error(`gen-words: ${e}`);
        process.exit(1);
      }
    } else {
      writeFileSync(join(ROOT, OUT), generate());
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}

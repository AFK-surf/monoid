#!/usr/bin/env node
// Generates the Pion catalogs from `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/*.json` and `client/i18n/brand.ts`:
//
// - `--station`: `pion/station-main/packages/station_ops/src/i18n_catalog.pion`, every key of `station.json` and `station.refused.json`.
// - `--client-core`: `pion/client-core/packages/i18n/src/catalog_gen.pion`, only the keys the client core's Pion
//   sources name as string literals, spread over files (`catalog_gen.pion`, `catalog_gen_2.pion`, …) by ranges of
//   keys parted at fixed keys (`CLIENT_CORE_SPLITS`), the first file's `catalog_entries` sending a key past a split
//   straight to the file holding it: a key's file never depends on the other keys, so two changes that add different keys touch different lines and merge into what this
//   writes, and no file outgrows check-structure.mjs's limit (it fails a file past `CLIENT_CORE_MAX_LINES` lines),
//   and every `station.json` and `station.refused.json` key with the words `client/i18n/notice-codes.json` says a notice with: a station's
//   notice code may be of any of them, nested in another too (`client/i18n/notice-code.ts`). What that table says of
//   each key is `station_codes_gen.pion` beside the catalog (`notice_code_class`). Every key a `tr` / `tr1` / `tr2` / `tr_branded` call names
//   must be in the catalog, and a key built by concatenation in such a call is refused: name each key whole (a table
//   or a `match`), so scanning the sources finds every key said. A key whose words name still.fail (or `stillfail`)
//   in any language is refused in a production plain `tr` / `tr1` / `tr2` call: it is said with `tr_branded`. `core_gate` (the
//   gate driver) names no keys.
//
// Neither flag: both. `--check`: exit 1 when a target is missing or differs from what would be generated.

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
const FIELDS = { zh: "zh", "zh-TW": "zh_tw", en: "en", ja: "ja", ko: "ko" };

export const STATION_OUT = "pion/station-main/packages/station_ops/src/i18n_catalog.pion";
export const CLIENT_CORE_OUT = "pion/client-core/packages/i18n/src/catalog_gen.pion";
export const CLIENT_CORE_PACKAGES = "pion/client-core/packages";
/// Where the client core's catalog files part: file `n` (from 1) holds the keys from `CLIENT_CORE_SPLITS[n - 2]` up to,
/// not with, `CLIENT_CORE_SPLITS[n - 1]` (in JavaScript's order of strings). A key's file depends on the key alone, and
/// each file keeps its keys in order, near the keys they share words with. The splits are strictly increasing, and a
/// file that would be longer than `CLIENT_CORE_MAX_LINES` lines fails: add a split inside its keys.
export const CLIENT_CORE_SPLITS = ["core-misc.lock.pairDenied", "core-views.software.not_installed", "station.move.why.unanswered"];
/// The most lines one client-core catalog file has, as `pion/client-core/scripts/check-structure.mjs` counts them
/// (its `MAX_LINES`, the limit of every production source).
export const CLIENT_CORE_MAX_LINES = 1500;
const lineCount = (text) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));
/// Which of the client core's catalog files holds `key` (from 1), by `splits`.
export function clientCoreFileOf(key, splits = CLIENT_CORE_SPLITS) {
  let n = 1;
  for (const s of splits) if (key >= s) n++;
  return n;
}
/// Part 0 holds the web literals. Parts 1 and up hold the native catalog.
export const isClientCoreCatalog = (name) => /^catalog_gen(_[0-9]+)?\.pion$/.test(name);
/// What a client does of a station notice of each key (`notice_code_class`), beside the catalog's files.
export const CLIENT_CORE_STATION_CODES_OUT = "pion/client-core/packages/i18n/src/station_codes_gen.pion";
const NOTICE_CODES = "client/i18n/notice-codes.json";
export const clientCorePartOut = (n) => (n === 1 ? CLIENT_CORE_OUT : CLIENT_CORE_OUT.replace(/\.pion$/, `_${n}.pion`));
const CATALOG_DIR = "client/i18n/catalog";
const BRAND = "client/i18n/brand.ts";
/// The catalog parts a station says its words from.
const STATION_PARTS = new Set(["station", "station.refused"]);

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

export function parseBrand(src) {
  const sf =
    /export\s+const\s+STILLFAIL\s*:\s*Product\s*=\s*\{\s*name:\s*"([^"]+)",\s*test:\s*"([^"]+)",\s*id:\s*"([^"]+)",\s*reverse:\s*"([^"]+)"\s*\}/.exec(
      src,
    );
  if (!sf) throw new Error(`gen-pion-i18n: no STILLFAIL in ${BRAND}`);
  const block = /export\s+const\s+PRODUCTS[^=]*=\s*\[([\s\S]*?)\];/.exec(src);
  if (!block) throw new Error(`gen-pion-i18n: no PRODUCTS in ${BRAND}`);
  const products = [];
  const expected = [...block[1].matchAll(/\bzones\s*:/g)].length;
  const entryRe =
    /\{\s*zones:\s*\[([^\]]*)\],\s*product:\s*\{\s*name:\s*"([^"]+)",\s*test:\s*"([^"]+)",\s*id:\s*"([^"]+)",\s*reverse:\s*"([^"]+)"\s*\}\s*\}/g;
  for (const m of block[1].matchAll(entryRe)) {
    products.push({
      zones: [...m[1].matchAll(/"([^"]+)"/g)].map((z) => z[1]),
      product: { name: m[2], test: m[3], id: m[4], reverse: m[5] },
    });
  }
  if (products.length !== expected) {
    throw new Error(`gen-pion-i18n: ${BRAND} PRODUCTS holds ${expected} products, ${products.length} read; keep each { zones: [...], product: { name, test, id, reverse } }`);
  }
  return { stillfail: { name: sf[1], test: sf[2], id: sf[3], reverse: sf[4] }, products };
}

const varsOf = (v) => {
  const text = typeof v === "string" ? v : [v.one ?? "", v.other ?? ""].join(" ");
  if (!text.includes("{")) return "";
  return [...new Set([...text.matchAll(/\{([A-Za-z0-9_]*)\}/g)].map((m) => m[1]))].sort().join(",");
};

/// Every part of the catalog, each language's: the same files, the same keys (each under its part's name), the same
/// `{names}`, and no key in two parts.
export function loadCatalog(root = ROOT) {
  const dir = (lang) => join(root, CATALOG_DIR, lang);
  const parts = readdirSync(dir("zh")).filter((f) => f.endsWith(".json")).sort();
  for (const lang of LANGS) {
    const theirs = readdirSync(dir(lang)).filter((f) => f.endsWith(".json")).sort();
    if (theirs.join() !== parts.join()) {
      throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/${lang} holds [${theirs}], zh holds [${parts}]`);
    }
  }
  const merged = Object.fromEntries(LANGS.map((l) => [l, {}]));
  const partOf = {};
  for (const file of parts) {
    const part = file.slice(0, -".json".length);
    const dicts = Object.fromEntries(LANGS.map((l) => [l, JSON.parse(readFileSync(join(dir(l), file), "utf8"))]));
    const keys = Object.keys(dicts.zh);
    for (const lang of LANGS) {
      const theirs = Object.keys(dicts[lang]);
      const missing = keys.filter((k) => !Object.hasOwn(dicts[lang], k));
      const extra = theirs.filter((k) => !Object.hasOwn(dicts.zh, k));
      if (missing.length || extra.length) {
        throw new Error(
          `gen-pion-i18n: ${CATALOG_DIR}/${lang}/${file} differs from zh (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
        );
      }
    }
    for (const key of keys) {
      let zhVars = "";
      if (!key.startsWith(part + ".")) throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/zh/${file}: key ${key} is not under ${part}.`);
      if (Object.hasOwn(partOf, key)) throw new Error(`gen-pion-i18n: key ${key} is in both ${partOf[key]}.json and ${file}`);
      partOf[key] = part;
      for (const lang of LANGS) {
        const v = dicts[lang][key];
        if (typeof v !== "string" && !(v && typeof v === "object" && typeof v.other === "string")) {
          throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/${lang}/${file}: ${key} is neither words nor {one, other}`);
        }
        // (zh is the first of LANGS)
        const vars = varsOf(v);
        if (lang === "zh") zhVars = vars;
        else if (vars !== zhVars) {
          throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/${lang}/${file}: ${key} fills {${vars}}, zh fills {${zhVars}}`);
        }
        merged[lang][key] = v;
      }
    }
  }
  return { parts: parts.map((f) => f.slice(0, -".json".length)), merged, partOf };
}

// What a char is to `tokenize`, by its code below 128 (`charKind`: any): `BLANK` as `\s` has it, `NAME` what an
// identifier begins with, `DIGIT` what one goes on with too.
const PUNCT = 0, BLANK = 1, NAME = 2, DIGIT = 3;
const KINDS = Uint8Array.from({ length: 128 }, (_, c) => {
  const s = String.fromCharCode(c);
  return /\s/.test(s) ? BLANK : /[A-Za-z_]/.test(s) ? NAME : /[0-9]/.test(s) ? DIGIT : PUNCT;
});
const charKind = (c) => (c < 128 ? KINDS[c] : /\s/.test(String.fromCharCode(c)) ? BLANK : PUNCT);
const NEWLINE = 10, QUOTE = 34, HASH = 35, APOSTROPHE = 39, SLASH = 47, BACKSLASH = 92, BAR = 124;

/// Pion source as tokens: string literals (`"…"` and `#|` lines) with their values, identifiers, and single
/// punctuation characters, each with its line; comments (`//`, `///`: Pion has no block comments) and char literals
/// (`'"'`) dropped.
export function tokenize(src, file = "<src>") {
  const tokens = [];
  lex(src, file, false, (kind, value, line) => tokens.push({ kind, value, line }));
  return tokens;
}

const ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", 0: "\0" };

/// Says each of `src`'s tokens (`tokenize`) to `say(kind, value, line)`, or with `strsOnly` its string literals alone:
/// it refuses the same sources either way.
function lex(src, file, strsOnly, say) {
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === NEWLINE) {
      line++;
      i++;
      continue;
    }
    const kind = charKind(c);
    if (kind === BLANK) {
      i++;
    } else if (kind === NAME) {
      const from = i++;
      while (i < n) {
        const d = src.charCodeAt(i);
        if (d >= 128 || KINDS[d] < NAME) break;
        i++;
      }
      if (!strsOnly) say("ident", src.slice(from, i), line);
    } else if (c === SLASH && src.charCodeAt(i + 1) === SLASH) {
      const end = src.indexOf("\n", i);
      i = end < 0 ? n : end;
    } else if (c === HASH && src.charCodeAt(i + 1) === BAR) {
      let end = src.indexOf("\n", i);
      if (end < 0) end = n;
      say("str", src.slice(i + 2, end), line);
      i = end;
    } else if (c === QUOTE) {
      const start = line;
      let value = "";
      i++;
      for (;;) {
        const from = i;
        let d = src.charCodeAt(i);
        while (i < n && d !== QUOTE && d !== BACKSLASH && d !== NEWLINE) d = src.charCodeAt(++i);
        if (i >= n || d === NEWLINE) throw new Error(`${file}:${start}: unterminated string`);
        if (i > from) value += src.slice(from, i);
        if (d === QUOTE) {
          i++;
          break;
        }
        const e = src[i + 1];
        if (e === "{") throw new Error(`${file}:${line}: string interpolation is not scanned; build the words with tr()`);
        if (e !== "u" && e !== "x" && e !== "o") {
          value += ESCAPES[e] ?? e;
          i += 2;
          continue;
        }
        // \u{…}, \uXXXX, \xXX and \oOOO each in full, or the string is refused rather than read as other words.
        const esc = /^(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|o([0-7]{3}))/.exec(src.slice(i + 1, i + 11));
        if (!esc) throw new Error(`${file}:${line}: malformed \\${e} escape in a string`);
        const [whole, braced, u4, x2, o3] = esc;
        const code = braced !== undefined ? parseInt(braced, 16) : u4 !== undefined ? parseInt(u4, 16) : x2 !== undefined ? parseInt(x2, 16) : parseInt(o3, 8);
        if (code > 0x10ffff) throw new Error(`${file}:${line}: escape \\${whole} is past U+10FFFF`);
        value += String.fromCodePoint(code);
        i += 1 + whole.length;
      }
      say("str", value, start);
    } else if (c === APOSTROPHE) {
      const m = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|o[0-7]{3}|.)|[^\\'\n])'/u.exec(src.slice(i, i + 16));
      if (m) i += m[0].length;
      else {
        if (!strsOnly) say("punct", "'", line);
        i++;
      }
    } else {
      if (!strsOnly) say("punct", src[i], line);
      i++;
    }
  }
}

const TR_CALLS = new Set(["tr", "tr_branded", "tr1", "tr2"]);
/// Matches every source with an identifier of `TR_CALLS`, and few others (one in a comment or a string).
const NAMES_TR = /(?<![A-Za-z_])tr(?:_branded|[12])?(?![A-Za-z0-9_])/;
const OPEN = new Set(["(", "[", "{"]);
const CLOSE = new Set([")", "]", "}"]);

/// The keys a source says: `literals` (every string literal under a catalog part's name), and `calls` (each
/// `tr`/`tr_branded` call's key, `{ key, line, fn }`, `key` null when it is not a literal).
export function scanSource(src, file, parts) {
  const partSet = new Set(parts);
  const longest = Math.max(...parts.map((p) => p.length));
  // (whether `s` starts with a part's name and a `.`: a part's own name may hold one)
  const underPart = (s) => {
    for (let dot = s.indexOf("."); dot >= 0 && dot <= longest; dot = s.indexOf(".", dot + 1)) if (partSet.has(s.slice(0, dot))) return true;
    return false;
  };
  const literals = [];
  // (each call found, `{ fn, line, second }`: `second` the tokens of its second argument, at depth 1, with those of the
  // calls in it)
  const found = [];
  // (those whose arguments are being read, each with its `depth` and the `arg` it is in)
  let reading = [];
  // (whether `call` goes on after the token)
  const read = (call, kind, value, line) => {
    if (kind === "punct") {
      if (OPEN.has(value)) {
        if (++call.depth === 1) return true;
      } else if (CLOSE.has(value)) {
        if (--call.depth === 0) return false;
      } else if (call.depth === 1 && value === ",") return ++call.arg <= 1;
    }
    if (call.arg === 1) call.second.push({ kind, value, line });
    return true;
  };
  // (a name of `TR_CALLS` just said, a call if a `(` is next; the last three tokens' values, the last first)
  let named;
  let last = "", last2 = "", last3 = "";
  lex(src, file, !NAMES_TR.test(src), (kind, value, line) => {
    if (kind === "str" && underPart(value)) literals.push({ key: value, line });
    if (named !== undefined && value === "(") {
      found.push(named);
      reading.push(named);
    }
    if (reading.length) reading = reading.filter((call) => read(call, kind, value, line));
    named = kind === "ident" && TR_CALLS.has(value) && last !== "fn" && last !== "." && !(last === ":" && last2 === ":" && last3 !== "i18n")
      ? { fn: value, line, second: [], depth: 0, arg: 0 }
      : undefined;
    last3 = last2;
    last2 = last;
    last = value;
  });
  const calls = found.map(({ fn, line, second }) => {
    const strs = second.filter((u) => u.kind === "str");
    if (strs.length === 0) return { key: null, line, fn };
    if (second.length === 1) return { key: strs[0].value, line: strs[0].line, fn };
    throw new Error(`${file}:${line}: ${fn}() builds its key; name each key whole (a table or a match)`);
  });
  return { literals, calls };
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = join(dir, entry.name);
    if (entry.isSymbolicLink() ? statSync(p).isDirectory() : entry.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/// The client core's Pion sources: production files name the keys generated; tests may only say keys they name. The
/// gate driver (`core_gate`) ships in no app, so it names none.
export function clientCoreSources(root = ROOT) {
  const base = join(root, CLIENT_CORE_PACKAGES);
  // (none of what this writes is read back as a source: a key it named would keep itself in the catalog one run more)
  const made = (p) => isClientCoreCatalog(basename(p)) || relative(root, p).split(/[\\/]/).join("/") === CLIENT_CORE_STATION_CODES_OUT;
  return walk(base)
    .filter((p) => p.endsWith(".pion") && relative(base, p).split(/[\\/]/).includes("src") && !made(p))
    .filter((p) => { const parts = relative(base, p).split(/[\\/]/); return !parts.includes("core_gate"); })
    .map((p) => ({ path: relative(root, p), src: readFileSync(p, "utf8"), test: p.endsWith("_test.pion") }));
}

/// Whether a key's words name still.fail or its command in any language: such words are said through `tr_branded`, so
/// another product's cloud shows its own name (`client/i18n/brand.ts` `branded`).
const BRAND_WORDS = /still\.fail|stillfail/i;
const namesBrand = (catalog, key) =>
  LANGS.some((l) => {
    const v = catalog.merged[l][key];
    return typeof v === "string" ? BRAND_WORDS.test(v) : BRAND_WORDS.test(v.one ?? "") || BRAND_WORDS.test(v.other);
  });

/// The keys the client core says, checked: every literal `tr` key in the catalog, every key whose words name still.fail
/// said through `tr_branded` in production (a test may compare against the unbranded words), and every key a test says
/// one a production file says.
export function clientCoreKeys(catalog, sources) {
  const has = (k) => Object.hasOwn(catalog.merged.zh, k);
  const keys = new Set();
  const problems = [];
  const testCalls = [];
  for (const { path, src, test } of sources) {
    const { literals, calls } = scanSource(src, path, catalog.parts);
    for (const c of calls) {
      if (c.key !== null && !has(c.key)) problems.push(`${path}:${c.line}: key ${c.key} is not in ${CATALOG_DIR}`);
      else if (!test && c.key !== null && c.fn !== "tr_branded" && namesBrand(catalog, c.key)) {
        problems.push(`${path}:${c.line}: key ${c.key} names still.fail; say it with tr_branded(lang, key, cloud_origin)`);
      }
    }
    if (test) {
      for (const c of calls) if (c.key !== null && has(c.key)) testCalls.push({ path, ...c });
    } else {
      for (const l of literals) if (has(l.key)) keys.add(l.key);
    }
  }
  for (const c of testCalls) {
    if (!keys.has(c.key)) problems.push(`${c.path}:${c.line}: key ${c.key} is said by no production file, so it is not generated`);
  }
  if (problems.length) throw new Error(`gen-pion-i18n:\n  ${problems.join("\n  ")}`);
  return [...keys].sort();
}

function formatEntry(v) {
  if (typeof v === "string") return `CatalogEntry::Plain(${pionStr(v)})`;
  const one = typeof v.one === "string" ? `Some(${pionStr(v.one)})` : "None";
  return `CatalogEntry::Plural(${one}, ${pionStr(v.other)})`;
}

// Raw #| lines are one static string. RS starts each record, US ends every field (including the last).
// Keep multiline entries as escaped literals so every key still occupies one source line. GS separates one from other, FS means no one.
const RS = "\x1e", US = "\x1f", GS = "\x1d", FS = "\x1c";
function packedRow(key, merged) {
  const checked = (s) => {
    if (/[\x1c-\x1f\r]/.test(s)) throw new Error(`gen-pion-i18n: ${key} contains a reserved catalog separator or carriage return`);
    return s;
  };
  const fields = LANGS.map((l) => {
    const v = merged[l][key];
    if (typeof v === "string") return checked(v);
    return (typeof v.one === "string" ? checked(v.one) + GS : FS) + checked(v.other);
  });
  return RS + checked(key) + US + fields.join(US) + US;
}

const fieldReader = `/// Read one US-terminated field. A missing plural one differs from an empty one.
fn packed_field(table : String, start : Int) -> (CatalogEntry, Int) {
  let mut end = start
  let mut plural = -1
  while table.code_unit_at(end) != 0x1F {
    if table.code_unit_at(end) == 0x1D {
      plural = end
    }
    end = end + 1
  }
  if plural >= 0 {
    return (CatalogEntry::Plural(Some(table.slice(start, plural)), table.slice(plural + 1, end)), end + 1)
  }
  if table.code_unit_at(start) == 0x1C {
    return (CatalogEntry::Plural(None, table.slice(start + 1, end)), end + 1)
  }
  (CatalogEntry::Plain(table.slice(start, end)), end + 1)
}`;

const packedReader = `${fieldReader}

/// Search [lo, hi) by UTF-8 byte offset. Both bounds are record starts or the end of the table.
/// Read bytes directly: to_bytes would copy the entire table even on a miss.
fn lookup_packed(table : String, key : String) -> Option[LangEntries] {
  let mut lo = 0
  let mut hi = table.length()
  while lo < hi {
    let mid = lo + (hi - lo) / 2
    let mut row = mid
    while row > lo && table.code_unit_at(row) != 0x1E {
      row = row - 1
    }
    let start = row + 1
    let mut i = 0
    while i < key.length() && table.code_unit_at(start + i) != 0x1F && table.code_unit_at(start + i) == key.code_unit_at(i) {
      i = i + 1
    }
    let c = table.code_unit_at(start + i)
    if c == 0x1F && i == key.length() {
      let (zh, a) = packed_field(table, start + i + 1)
      let (zh_tw, b) = packed_field(table, a)
      let (en, d) = packed_field(table, b)
      let (ja, e) = packed_field(table, d)
      let (ko, _) = packed_field(table, e)
      return Some(LangEntries::{ zh, zh_tw, en, ja, ko })
    }
    if i == key.length() || (c != 0x1F && c > key.code_unit_at(i)) {
      hi = row
    } else {
      lo = mid + 1
      while lo < hi && table.code_unit_at(lo) != 0x1E {
        lo = lo + 1
      }
    }
  }
  None
}`;

// Split boundaries are ASCII. Within each range sort by Pion's UTF-8 order, including non-BMP keys.
function lookupFn(keys, merged, name = "catalog_entries", ranges = [], hot = new Set()) {
  const lines = name === "catalog_entries" ? [packedReader, ""] : [];
  lines.push(`pub fn ${name}(key : String) -> Option[LangEntries] {`);
  for (const [split, fn] of ranges) lines.push(`  if key >= ${pionStr(split)} {`, `    return ${fn}(key)`, "  }");
  const literals = [];
  const packed = [];
  for (const key of keys.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const row = packedRow(key, merged);
    if (hot.has(key) || row.includes("\n")) literals.push(key);
    else packed.push(row);
  }
  if (literals.length) {
    lines.push("  match key {");
    for (const k of literals) {
      const fields = LANGS.map((l) => `${FIELDS[l]}: ${formatEntry(merged[l][k])}`).join(", ");
      lines.push(`    ${pionStr(k)} => return Some(LangEntries::{ ${fields} })`);
    }
    lines.push("    _ => ()", "  }");
  }
  if (packed.length === 0) return [...lines, "  None", "}"];
  lines.push("  let table =");
  for (const row of packed) lines.push("  #|" + row);
  lines.push("  lookup_packed(table, key)", "}");
  return lines;
}

function brandFns(brand, typeNames) {
  const { product, zoned, testField } = typeNames;
  const productLit = (p, indent) => [
    `${indent}name: ${pionStr(p.name)},`,
    `${indent}${testField}: ${pionStr(p.test)},`,
    `${indent}id: ${pionStr(p.id)},`,
    `${indent}reverse: ${pionStr(p.reverse)},`,
  ];
  const lines = [`pub fn stillfail_product() -> ${product} {`, `  ${product}::{`, ...productLit(brand.stillfail, "    "), "  }", "}", ""];
  lines.push(`pub fn branded_products() -> Array[${zoned}] {`, "  [");
  for (const p of brand.products) {
    lines.push(`    ${zoned}::{`, `      zones: [${p.zones.map(pionStr).join(", ")}],`, `      product: ${product}::{`);
    lines.push(...productLit(p.product, "        "), "      },", "    },");
  }
  lines.push("  ]", "}");
  return lines;
}

export function generateStation(root = ROOT, load = loadCatalog) {
  const { merged, partOf } = load(root);
  const keys = Object.keys(partOf).filter((k) => STATION_PARTS.has(partOf[k])).sort();
  const brand = parseBrand(readFileSync(join(root, BRAND), "utf8"));
  const lines = [
    "// Code generated by `node scripts/gen-pion-i18n.mjs --station`. DO NOT EDIT.",
    "// Sources: `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json`, `station.refused.json` and `client/i18n/brand.ts`.",
    "",
    "pub enum CatalogEntry {",
    "  Plain(String)",
    "  Plural(Option[String], String)",
    "}",
    "",
    "/// A key's words in every language (the five station.json and station.refused.json files hold the same keys).",
    "pub struct LangEntries {",
    "  pub zh : CatalogEntry",
    "  pub zh_tw : CatalogEntry",
    "  pub en : CatalogEntry",
    "  pub ja : CatalogEntry",
    "  pub ko : CatalogEntry",
    "}",
    "",
    "pub struct Product {",
    "  pub name : String",
    "  pub test_domain : String",
    "  pub id : String",
    "  pub reverse : String",
    "}",
    "",
    "pub struct ProductZones {",
    "  pub zones : Array[String]",
    "  pub product : Product",
    "}",
    "",
    ...brandFns(brand, { product: "Product", zoned: "ProductZones", testField: "test_domain" }),
    "",
    ...lookupFn(keys, merged),
    "",
  ];
  return lines.join("\n");
}

/// What `client/i18n/notice-codes.json` may say of a notice's key, and which of it are keys of words.
const NOTICE_MEMBERS = ["external", "profileAction", "software", "words", "then", "note", "quotes", "mark", "openedChat", "passing", "hidden"];
const NOTICE_WORDS = ["words", "then", "note"];
/// The words' keys `e` names (a note of `why` names none: the notice's own reason is its note).
const noticeWordKeys = (e) => NOTICE_WORDS.map((m) => e[m]).filter((k) => k !== undefined && k !== "why");

/// `client/i18n/notice-codes.json`, checked: each key a `station.json` key, each key of words it names in the catalog,
/// each member one a client reads.
export function noticeCodes(catalog, root = ROOT) {
  const path = join(root, NOTICE_CODES);
  const table = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const has = (k) => Object.hasOwn(catalog.merged.zh, k);
  const problems = [];
  for (const [key, e] of Object.entries(table)) {
    if (catalog.partOf[key] !== "station") problems.push(`${key} is not a key of station.json`);
    for (const m of Object.keys(e)) if (!NOTICE_MEMBERS.includes(m)) problems.push(`${key}: ${m} is read by no client`);
    for (const k of noticeWordKeys(e)) if (!has(k)) problems.push(`${key}: its words ${k} are not in ${CATALOG_DIR}`);
  }
  if (problems.length) throw new Error(`gen-pion-i18n: ${NOTICE_CODES}:\n  ${problems.join("\n  ")}`);
  return table;
}

/// The keys the client core says a station's code with: every `station.json` and `station.refused.json` key (a code may be any of them, nested
/// in another too) and the words `notice-codes.json` says notices with.
export function stationCodeKeys(catalog, table) {
  const station = Object.keys(catalog.partOf).filter((k) => STATION_PARTS.has(catalog.partOf[k]));
  return [...new Set([...station, ...Object.values(table).flatMap(noticeWordKeys)])];
}

function noticeClassFn(table) {
  const lines = [
    "/// What a client does of a station notice of `key` beside saying it (`client/i18n/notice-codes.json`): none for a key",
    "/// the table does not name.",
    "pub fn notice_code_class(key : String) -> Option[NoticeCodeClass] {",
    "  match key {",
  ];
  for (const k of Object.keys(table).sort()) {
    const e = table[k];
    const external = e.external === true ? "true" : typeof e.external === "string" ? e.external : "";
    const fields = [
      `external: ${pionStr(external)}`,
      `profile_action: ${pionStr(e.profileAction ?? "")}`,
      `software: ${pionStr(e.software?.runtime ?? "")}`,
      `prefer_repair: ${e.software?.preferRepair === true}`,
      `words: ${pionStr(e.words ?? "")}`,
      `then: ${pionStr(e.then ?? "")}`,
      `note: ${pionStr(e.note ?? "")}`,
      `quotes: ${e.quotes === true}`,
      `mark: ${pionStr(e.mark ?? "")}`,
      `opened_chat: ${e.openedChat === true}`,
      `passing: ${e.passing === true}`,
      `hidden: ${e.hidden === true}`,
    ];
    lines.push(`    ${pionStr(k)} => Some(NoticeCodeClass::{ ${fields.join(", ")} })`);
  }
  lines.push("    _ => None", "  }", "}");
  return lines;
}

/// The client core's catalog files, in order (`{out, text}`): the first with the brand, each holding the keys
/// `clientCoreFileOf` puts in it by `splits` (each at most `CLIENT_CORE_MAX_LINES` lines), then the web literals and `station_codes_gen.pion`
/// (`notice_code_class`).
export function generateClientCoreFiles(root = ROOT, sources = clientCoreSources(root), splits = CLIENT_CORE_SPLITS, load = loadCatalog) {
  const catalog = load(root);
  const table = noticeCodes(catalog, root);
  const keys = [...new Set([...clientCoreKeys(catalog, sources), ...stationCodeKeys(catalog, table)])].sort();
  const brand = parseBrand(readFileSync(join(root, BRAND), "utf8"));
  // present_times repeatedly formats timestamps, quota windows and credits on every page. Keep these words
  // immortal: a decoded string would need reference counting even on a cache hit (core-alloc-gate).
  const timeSources = sources.filter(({ path, test }) => !test &&
    /\/packages\/(present\/src\/present_times|views\/src\/(format_view|window_name_view|credits_text_view))\.pion$/.test(path.replaceAll("\\", "/")));
  const hot = new Set(clientCoreKeys(catalog, timeSources));
  const unordered = splits.findIndex((s, i) => i > 0 && !(splits[i - 1] < s));
  if (unordered > 0) {
    throw new Error(`gen-pion-i18n: CLIENT_CORE_SPLITS is not strictly increasing (${JSON.stringify(splits[unordered - 1])} then ${JSON.stringify(splits[unordered])}): put them in order, each once`);
  }
  // (Pion compares strings by their UTF-8 bytes, JavaScript by UTF-16 units: the two orders agree on a key against a
  // split of ASCII alone, whatever the key)
  const wide = splits.find((s) => !/^[\x20-\x7e]+$/.test(s));
  if (wide !== undefined) throw new Error(`gen-pion-i18n: CLIENT_CORE_SPLITS ${JSON.stringify(wide)} is not printable ASCII: choose a split of ASCII alone`);
  const chunks = Array.from({ length: splits.length + 1 }, () => []);
  for (const k of keys) chunks[clientCoreFileOf(k, splits) - 1].push(k);
  const fnOf = (n) => (n === 1 ? "catalog_entries" : `catalog_entries_${n}`);
  const parts = chunks.map((chunk, i) => {
    const n = i + 1;
    const ranges = n === 1 ? splits.map((s, j) => [s, fnOf(j + 2)]).reverse() : [];
    const head = n === 1
      ? [
          "// Code generated by `node scripts/gen-pion-i18n.mjs --client-core`. DO NOT EDIT.",
          "// Sources: `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/*.json` (only the keys `pion/client-core/packages/*/src`",
          "// names, every `station.json` and `station.refused.json` key and the words `client/i18n/notice-codes.json` names) and",
          "// `client/i18n/brand.ts`.",
          "",
          ...brandFns(brand, { product: "Product", zoned: "BrandedProduct", testField: "test" }),
          "",
        ]
      : [
          "// Code generated by `node scripts/gen-pion-i18n.mjs --client-core`. DO NOT EDIT.",
          `// The client core's catalog from \`${splits[n - 2]}\`${n <= splits.length ? ` up to \`${splits[n - 1]}\`` : ""}, asked by \`catalog_entries\` (\`catalog_gen.pion\`) for its keys.`,
          "",
        ];
    return { out: clientCorePartOut(n), text: [...head, ...lookupFn(chunk, catalog.merged, fnOf(n), ranges, hot), ""].join("\n") };
  });
  // Device labels and notices from before codes can arrive in any language. The core checks each
  // language to recognize them. Some older notices also keep the language in which they were sent.
  const matchSources = sources.filter(({ path, test }) => !test &&
    /\/packages\/views\/src\/(lock_view_devices|notice_code_view|notice_view)\.pion$/.test(path.replaceAll("\\", "/")));
  const matched = new Set(clientCoreKeys(catalog, matchSources).filter(k =>
    k.startsWith("core-misc.device.") || k.startsWith("station.notice.") || k.startsWith("core-views.notice.")));
  // The shell compares wake errors in Chinese. Sign-out and permission checks can report errors in English.
  // Comparing plan names in overview_fit and overview_profile_readings can format legacy quota errors
  // in Chinese. Keep these and every entry outside the native #| rows available without a second fetch.
  const literals = keys.filter(k => hot.has(k) || matched.has(k) || k.startsWith("core-misc.wake.") ||
    k === "core-logic.accounts.signed_out" || k === "core-misc.call.auth_confirm_pending" ||
    k.startsWith("core-views.present.trouble.codex_") || packedRow(k, catalog.merged).includes("\n"));
  parts.push({
    out: clientCorePartOut(0),
    text: [
      "// Code generated by `node scripts/gen-pion-i18n.mjs --client-core`. DO NOT EDIT.",
      "// The web reads the packed rows from core-words-<lang>.txt. Keep the brand and the literals here.",
      "",
      ...brandFns(brand, { product: "Product", zoned: "BrandedProduct", testField: "test" }),
      "",
      fieldReader,
      "",
      ...lookupFn(literals, catalog.merged, "catalog_literal", [], new Set(literals)),
      "",
    ].join("\n"),
  });
  const over = parts.map((p) => [p.out, lineCount(p.text)]).filter(([, n]) => n > CLIENT_CORE_MAX_LINES);
  if (over.length) {
    throw new Error(`gen-pion-i18n: ${over.map(([out, n]) => `${out} would have ${n} lines`).join(", ")}, more than ${CLIENT_CORE_MAX_LINES}: add a split inside its keys to CLIENT_CORE_SPLITS in scripts/gen-pion-i18n.mjs`);
  }
  const codes = {
    out: CLIENT_CORE_STATION_CODES_OUT,
    text: ["// Code generated by `node scripts/gen-pion-i18n.mjs --client-core`. DO NOT EDIT.", `// Source: \`${NOTICE_CODES}\`.`, "", ...noticeClassFn(table), ""].join("\n"),
  };
  return [...parts, codes];
}

/// The client core's catalog, its files one after another.
export function generateClientCore(root = ROOT, sources = clientCoreSources(root)) {
  return generateClientCoreFiles(root, sources)
    .map((f) => f.text)
    .join("\n");
}

export const TARGETS = {
  station: { out: STATION_OUT, generate: generateStation },
  "client-core": { out: CLIENT_CORE_OUT, generate: generateClientCore, files: generateClientCoreFiles },
};

/// Writes (or with `check`, compares) the targets; returns the problems found (none: all written or up to date).
export function run({ targets, check, root = ROOT }) {
  const problems = [];
  // (one reading of the catalog for every target)
  let catalog;
  const load = () => (catalog ??= loadCatalog(root));
  for (const name of targets) {
    const { out, generate, files } = TARGETS[name];
    const made = files !== undefined ? files(root, undefined, undefined, load) : [{ out, text: generate(root, load) }];
    for (const f of made) {
      const path = join(root, f.out);
      if (!check) {
        writeFileSync(path, f.text, "utf8");
      } else if (!existsSync(path)) {
        problems.push(`${f.out} is missing; run \`node scripts/gen-pion-i18n.mjs --${name}\``);
      } else if (readFileSync(path, "utf8") !== f.text) {
        problems.push(`${f.out} is out of date; run \`node scripts/gen-pion-i18n.mjs --${name}\``);
      }
    }
    // (a file of the catalog no longer made: taken away, or said)
    if (files !== undefined) {
      const dir = dirname(join(root, out));
      const kept = new Set(made.map((f) => basename(f.out)));
      for (const n of existsSync(dir) ? readdirSync(dir) : []) {
        if (!isClientCoreCatalog(n) || kept.has(n)) continue;
        const stale = relative(root, join(dir, n));
        if (!check) unlinkSync(join(dir, n));
        else problems.push(`${stale} is made no more; run \`node scripts/gen-pion-i18n.mjs --${name}\``);
      }
    }
  }
  return problems;
}

export function main(argv) {
  const known = new Set(["--station", "--client-core", "--check"]);
  const unknown = argv.filter((a) => !known.has(a));
  if (unknown.length) {
    console.error(`gen-pion-i18n: unknown argument ${unknown.join(" ")} (use --station, --client-core, --check)`);
    return 2;
  }
  const chosen = Object.keys(TARGETS).filter((t) => argv.includes(`--${t}`));
  try {
    const problems = run({ targets: chosen.length ? chosen : Object.keys(TARGETS), check: argv.includes("--check") });
    for (const p of problems) console.error(`gen-pion-i18n --check: ${p}`);
    return problems.length ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

#!/usr/bin/env node
// What the app carries of still.fail's other sources, held to them (the MoonBit app's scripts/strings and
// scripts/webassets.py, retired with it):
//   - the words: each package's five tables (packages/sfbase and packages/settings, src/00_init_order.pion), one
//     string each beside the keys they share (`words_keys`, in their UTF-8 bytes' order: a key is found by halving
//     them): `zh_packed`, `en_packed`, `zh_tw_packed`, `ja_packed`, `ko_packed` say each key's words in its order, and a
//     count's of one after `\u{1f}` where its language has one (each key written once for all five, unpacked only as
//     its language is first said: sfbase's and settings' `lazy_words_table`). Each of the six is written one entry a
//     line, each ended by `\u{1e}` and joined by `+`, closed by a line `""` (pionc folds them into one string), so two
//     changes that add different keys touch different lines and merge as they are. Each key's words are what
//     client/i18n/catalog/<lang> says (a count's: its `other`, then its `one`). A word is added by adding its key's line
//     to `words_keys` (this writes its words in the five), and changed in the catalog alone. A key of the catalog that
//     the app's or pion/ui's sources name as a string and the tables it is looked up in lack fails it (the app would
//     show the key itself): `sf::t` looks in both packages' tables, what settings' own `tr`, `fill`, `fill_named`,
//     `said`, `said_in`, `localized` and `localized_in` are given in settings' alone (a key they get by a name is held
//     to both). A key put together as it runs is not seen here.
//   - the web's own files a page of the app's carries (packages/sfbase/src/00_init_order.pion, each as `#|` lines,
//     without what only its reader needs, since every app and the web's wasm holds them: `slim`):
//     viz_css web/src/viz/viz.css, viz_bridge web/src/viz/bridge.js, viz_components web/src/viz/components.js,
//     page_js pion/app/assets/preview/page.js, viz_icons design/icons/*.svg (each one's inside by its name, as JSON).
//   - the iOS share extension's words (ios/share/<its language>.lproj/Share.strings, ios/ios_share.m): the catalog's
//     `android-misc.shareIn.ext*`, each by what follows `ext`'s start (`extTaken`), in each of its five languages.
//   - the iOS notification service extension's words (ios/notify/words/<lang>.json, ios/notify/ios_notify.m): what a push
//     is said from (web/push-words.ts `pushWords`, the words of a station's codes and the cloud's wrappers, as the web's
//     service worker gets them), each language's, one key a line. Checked in, since the iOS jobs' sparse checkouts have
//     no web/. Each `station.*` key says the same placeholders in all five languages, and the five wrappers are there.
//
//   node pion/app/scripts/gen-carried.mjs          writes what differs (a key a catalog or the tables lack: fails, nothing written)
//   node pion/app/scripts/gen-carried.mjs --check  fails, saying what differs (scripts/check.sh)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pushWords } from "../../../web/push-words.ts";

const LANGS = [
  ["zh", "zh"],
  ["zh_tw", "zh-TW"],
  ["en", "en"],
  ["ja", "ja"],
  ["ko", "ko"],
];
const PACKAGES = ["packages/sfbase", "packages/settings"];
const WEB = [
  ["viz_css", "web/src/viz/viz.css"],
  ["viz_bridge", "web/src/viz/bridge.js"],
  ["viz_components", "web/src/viz/components.js"],
  ["page_js", "pion/app/assets/preview/page.js"],
];

function catalog(root, lang) {
  const dir = path.join(root, "client/i18n/catalog", lang);
  const all = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))) all.set(k, v);
  }
  return all;
}

// the catalog's words for a table's key (a count's other, or its .one), or undefined
function wordsOf(cat, key) {
  const v = cat.get(key);
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof v.other === "string") return v.other;
  if (key.endsWith(".one")) {
    const c = cat.get(key.slice(0, -4));
    if (c && typeof c === "object" && typeof c.one === "string") return c.one;
  }
  return undefined;
}

const [NEWLINE, QUOTE, HASH, APOSTROPHE, OPEN_PAREN, CLOSE_PAREN, SLASH, OPEN_BRACKET, BACKSLASH, CLOSE_BRACKET, OPEN_BRACE, BAR, CLOSE_BRACE] =
  [..."\n\"#'()/[\\]{|}"].map((c) => c.charCodeAt(0));

// a Pion string literal's body (from just after its opening quote): [text, index after its closing quote]
function unquote(s, i) {
  let out = "";
  for (;;) {
    const from = i;
    let c = s.charCodeAt(i);
    while (c !== QUOTE && c !== BACKSLASH && i < s.length) c = s.charCodeAt(++i);
    if (i >= s.length) throw new Error("a string literal not closed");
    if (i > from) out += s.slice(from, i);
    if (c === QUOTE) return [out, i + 1];
    const e = s[i + 1];
    if (e === "u" && s[i + 2] === "{") {
      const end = s.indexOf("}", i);
      out += String.fromCodePoint(parseInt(s.slice(i + 3, end), 16));
      i = end + 1;
    } else {
      out += { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"' }[e] ?? (() => { throw new Error(`escape \\${e}`); })();
      i += 2;
    }
  }
}

const body = (s) =>
  s.replace(/[\\"\n\t\r\u{1e}\u{1f}]/gu, (c) => ({ "\\": "\\\\", '"': '\\"', "\n": "\\n", "\t": "\\t", "\r": "\\r", "\u{1e}": "\\u{1e}", "\u{1f}": "\\u{1f}" })[c]);

// A table (`let <ident> : String =`, then each entry's line `"<entry>\u{1e}" +`, then a line `""`): `at` its
// declaration's line (-1: none), `end` its `""` line (-1: none after it but entry lines), `entries` each line's entry,
// undefined where a line between is not one entry so (`bad`: the first such line).
const ENTRY_END = '\\u{1e}" +';
const tableAt = (ls, ident, decode = true) => {
  const at = ls.indexOf(`let ${ident} : String =`);
  if (at < 0) return { at, end: -1 };
  let end = at + 1;
  while (end < ls.length && ls[end] !== '""' && ls[end].startsWith('"')) end++;
  if (ls[end] !== '""') return { at, end: -1 };
  if (!decode) return { at, end };
  return readEntries(ls, at, end);
};
// A packed table needs decoding only for the diagnostic when its text differs.
function readEntries(ls, at, end) {
  const entries = [];
  for (let i = at + 1; i < end; i++) {
    const l = ls[i];
    let entry;
    if (l.endsWith(ENTRY_END)) {
      try {
        const [text, after] = unquote(l, 1);
        if (after === l.length - 2 && text.endsWith("\u{1e}") && !text.slice(0, -1).includes("\u{1e}")) entry = text.slice(0, -1);
      } catch {}
    }
    if (entry === undefined) return { at, end, bad: i };
    entries.push(entry);
  }
  return { at, end, entries };
}
// whether the declaration ending at `at` goes on past its line: the next line that is not blank or a comment starts no
// declaration of its own (Pion reads a `+ "…"` there as more of the string)
const DECL = /^(let |pub |fn |struct |enum |type |impl |trait |import |const |#)/;
const continues = (ls, at) => {
  let i = at + 1;
  while (i < ls.length && (ls[i].trim() === "" || ls[i].trimStart().startsWith("//"))) i++;
  return i < ls.length && !DECL.test(ls[i]);
};
// (whether `ls` from `from` up to, not with, `to` are the lines `want`)
const sameLines = (ls, from, to, want) => to - from === want.length && want.every((l, i) => l === ls[from + i]);
const entryLine = (e) => `"${body(e)}\\u{1e}" +`;
const writeTable = (ident, entries) => [`let ${ident} : String =`, ...entries.map(entryLine), '""'];
// The words `cat` says for `keys`, in their order: `want` each key's entry, `lines` what a table says them by, and
// `lacking` the keys that give none ([the key, whether for a separator in its words]).
function packed(cat, keys) {
  const [want, lines, lacking] = [[], [], []];
  for (const k of keys) {
    const w = wordsOf(cat, k);
    if (w === undefined) { lacking.push([k, false]); continue; }
    const c = cat.get(k);
    const one = c && typeof c === "object" && typeof c.one === "string" ? c.one : undefined;
    if (/[\u{1e}\u{1f}]/u.test(w + (one ?? ""))) { lacking.push([k, true]); continue; }
    want.push(one === undefined ? w : w + "\u{1f}" + one);
    lines.push(entryLine(want.at(-1)));
  }
  return { want, lines, lacking };
}
// (in their UTF-8 bytes' order: their UTF-16 units' where they first differ, but by a surrogate or a unit past them,
// which the two order differently)
export function byBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const [x, y] = [a.charCodeAt(i), b.charCodeAt(i)];
    if (x === y) continue;
    if (x < 0xd800 && y < 0xd800) return x < y ? -1 : 1;
    return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  }
  return Math.sign(a.length - b.length);
}

// what settings looks its own words up by (settings/src/strings.pion): its table alone, never sfbase's
const OWN = new Set(["tr", "fill", "fill_named", "said", "said_in", "localized", "localized_in"]);

// A Pion source's strings that could be a key, each [text, line, the innermost call it is in an argument of that looks
// words up, or ""]: `"…"` (in another's `\{…}` too) and a `#|` line alone; nothing in a comment. It passes over the
// packed tables and the web's files, megabytes of them, so it goes by char codes and takes no text but a key's.
const KEY = /^[\w.-]+$/;
// (by char code, below 128)
const chars = (of) => Uint8Array.from({ length: 128 }, (_, c) => +of.test(String.fromCharCode(c)));
const IN_KEY = chars(KEY);
const IN_CALL = chars(/[\w:]/);
const MARK = chars(/["#'()/[\]{}]/);
export function strings(src) {
  const out = [];
  // (the open brackets: a call's name for its `(`, `\{` where a string's expression ends at its `}`)
  const open = [];
  const called = () => open.findLast((o) => o === "sf::t" || o === "sf::t_around" || OWN.has(o)) ?? "";
  // (the line `i` is on, counted on from the last one asked: strings are said in order, so each \n is passed once)
  let lineN = 1;
  let lineK = src.indexOf("\n");
  let lineFrom = 0;
  const lineAt = (i) => {
    if (i < lineFrom) [lineN, lineK] = [1, src.indexOf("\n")];
    for (; lineK >= 0 && lineK < i; lineK = src.indexOf("\n", lineK + 1)) lineN++;
    lineFrom = i;
    return lineN;
  };
  const say = (text, i) => out.push([text, lineAt(i), called()]);
  let i = 0;
  // (from inside a string at `i`, begun there or gone on after an expression in it; `from` -1 in the second, and once it
  // is no key)
  const string = (from) => {
    for (; i < src.length; i++) {
      const c = src.charCodeAt(i);
      if (c < 128 && IN_KEY[c] === 1) continue;
      if (c === QUOTE) {
        if (from >= 0 && i > from) say(src.slice(from, i), from);
        i++;
        return;
      }
      if (c === NEWLINE) return;
      from = -1;
      if (c === BACKSLASH) {
        if (src.charCodeAt(i + 1) === OPEN_BRACE) { open.push("\\{"); i += 2; return; }
        i++;
      }
    }
  };
  // (whether the line at `k` is a `#|` line, whatever blanks are before it)
  const raw = (k) => {
    let c = src.charCodeAt(k);
    while (c === 32 || c === 9) c = src.charCodeAt(++k);
    if (c === HASH) return src.charCodeAt(k + 1) === BAR;
    if (c > 32 && c < 128) return false;
    const nl = src.indexOf("\n", k);
    return src.slice(k, nl < 0 ? src.length : nl).trimStart().startsWith("#|");
  };
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c >= 128 || MARK[c] === 0) { i++; continue; }
    switch (c) {
      case SLASH: {
        if (src.charCodeAt(i + 1) !== SLASH) { i++; break; }
        const nl = src.indexOf("\n", i);
        i = nl < 0 ? src.length : nl;
        break;
      }
      case HASH: {
        if (src.charCodeAt(i + 1) !== BAR) { i++; break; }
        const from = i;
        // (a line is what is up to its \n, whatever else ends one for a pattern, and each taken is gone past)
        const pass = () => {
          const nl = src.indexOf("\n", i);
          i = nl < 0 ? src.length : nl + 1;
          return nl < 0 ? src.length : nl;
        };
        const end = pass();
        if (i < src.length && raw(i)) {
          do pass(); while (i < src.length && raw(i));
        } else {
          const text = src.slice(from + 2, end).replace(/\r$/, "");
          if (KEY.test(text)) say(text, from);
        }
        break;
      }
      case APOSTROPHE: {
        // (a char literal: an escape, or one or two units that are no quote, backslash or \n)
        const a = src.charCodeAt(i + 1);
        if (a === BACKSLASH) i += /^'(?:\\u\{[0-9a-fA-F]+\}|\\.)'/.exec(src.slice(i, i + 14))?.[0].length ?? 1;
        else if (a === APOSTROPHE || a === NEWLINE) i++;
        else {
          const b = src.charCodeAt(i + 2);
          if (b === APOSTROPHE) i += 3;
          else i += b !== BACKSLASH && b !== NEWLINE && src.charCodeAt(i + 3) === APOSTROPHE ? 4 : 1;
        }
        break;
      }
      case QUOTE:
        string(++i);
        break;
      case OPEN_PAREN: {
        let from = i;
        for (const least = Math.max(0, i - 60); from > least; from--) {
          const b = src.charCodeAt(from - 1);
          if (b >= 128 || IN_CALL[b] === 0) break;
        }
        open.push(src.slice(from, i));
        i++;
        break;
      }
      case OPEN_BRACKET:
      case OPEN_BRACE:
        open.push("");
        i++;
        break;
      case CLOSE_PAREN:
      case CLOSE_BRACKET:
      case CLOSE_BRACE:
        i++;
        if (open.pop() === "\\{") string(-1);
        break;
    }
  }
  return out;
}

// A script's or stylesheet's text (`rel`) without its indents, its blank lines and the comments that stand on lines of
// their own. Every other line stays a line, so nothing it does changes. A string or a comment that begins after code and
// goes over the line's end would hold some of these as its own: refused, never guessed at.
export function slim(rel, text) {
  const js = rel.endsWith(".js");
  const out = [];
  let inside = false;
  text.split("\n").forEach((line, i) => {
    const l = line.trim();
    if (inside || l.startsWith("/*")) {
      const end = l.indexOf("*/", inside ? 0 : 2);
      inside = end < 0;
      if (end >= 0 && end + 2 < l.length) throw new Error(`${rel}:${i + 1}: code after a comment that began its line: put it on the next line`);
      return;
    }
    if (l === "" || (js && l.startsWith("//"))) return;
    const open = openAtEnd(l, js);
    if (open) throw new Error(`${rel}:${i + 1}: ${open} not closed on its line, which cannot be carried without its indents: write it in one line`);
    out.push(l);
  });
  if (inside) throw new Error(`${rel}: a comment not closed`);
  return out.join("\n");
}
// what a line of code (`l`) leaves open at its end ("" nothing). A `/` where a value may begin (after no word, number or
// closing bracket, or after `return`) begins a pattern, whose quotes are its own.
function openAtEnd(l, js) {
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (js && c === "/" && l[i + 1] === "/") return "";
    if (c === "/" && l[i + 1] === "*") {
      const end = l.indexOf("*/", i + 2);
      if (end < 0) return "a comment";
      i = end + 1;
    } else if (js && c === "/" && /(^|[^\w$)\]}"'`\s]|\breturn)\s*$/.test(l.slice(0, i))) {
      let set = false, k = i + 1;
      for (; k < l.length && (set || l[k] !== "/"); k++) {
        if (l[k] === "\\") k++;
        else if (l[k] === "[") set = true;
        else if (l[k] === "]") set = false;
      }
      if (k >= l.length) return "a pattern";
      i = k;
    } else if (c === '"' || c === "'" || (js && c === "`")) {
      let k = i + 1;
      while (k < l.length && l[k] !== c) k += l[k] === "\\" ? 2 : 1;
      if (k >= l.length) return "a string";
      i = k;
    } else if (c === "\\") {
      if (i + 1 === l.length) return "a line";
      i++;
    }
  }
  return "";
}

// `shared`: what a caller that runs this on several copies keeps between them, each filled as it is first read. Good only
// for copies whose files it is of are the same: `catalogByLang` (each language's catalog, by its folder's name), `push`
// (each language's words of a push, which are of its own catalog, en's and zh's), `web` (the files of WEB, by name) and
// `icons` (viz_icons). Good for any copy: `derived` (what is made of a catalog, a push's words or a table's file, by the
// object it is made of, which nothing changes) and `tables` (each table's file as last read, taken again while its bytes
// are the same). Each CLI run reads its own.
export function generateCarried(ROOT, check, output = console, shared = {}) {
  const A = path.join(ROOT, "pion/app");
  const problems = [];
  // (what nothing here may write over: a key the tables say that a catalog has no words for, a table not found or not
  // the others' keys; it fails either way, nothing written)
  const fatal = [];

  const kept = (map, key, read) => {
    if (!map.has(key)) map.set(key, read());
    return map.get(key);
  };
  const derived = shared.derived ??= new WeakMap();
  const made = (of, what, make) => kept(kept(derived, of, () => new Map()), what, make);
  const byLang = shared.catalogByLang ??= new Map();
  const cats = new Map(LANGS.map(([, dir]) => [dir, kept(byLang, dir, () => catalog(ROOT, dir))]));
  const anyCat = new Set();
  for (const cat of cats.values()) for (const k of cat.keys()) anyCat.add(k);
  // the catalog's parts (its files' names): a string under one (`<part>.` then more) that no catalog has words for is a key
  // the app would show as it is, the words never written. Not the station's (`station.*`: the calls the core takes are
  // named so too, and the app says none of its words), nor a count's of one (`<key>.one`, its key's).
  const parts = new Set(fs.readdirSync(path.join(ROOT, "client/i18n/catalog/zh")).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -".json".length))
    .filter((part) => part !== "station" && !part.startsWith("station.")));
  const underPart = (k) => {
    if (k.endsWith(".") || (k.endsWith(".one") && anyCat.has(k.slice(0, -".one".length)))) return false;
    // (a part's own name may hold a `.`)
    for (let dot = k.indexOf("."); dot >= 0; dot = k.indexOf(".", dot + 1)) if (parts.has(k.slice(0, dot))) return true;
    return false;
  };
  // (the tables' files as they are on the disk: `bytes`, `text` and its `lines`)
  const tables = shared.tables ??= new Map();
  const read = new Map();
  const table = (rel) => kept(read, rel, () => {
    const bytes = fs.readFileSync(path.join(A, rel));
    if (!tables.get(rel)?.bytes.equals(bytes)) {
      const text = bytes.toString("utf8");
      tables.set(rel, { bytes, text, lines: text.split("\n") });
    }
    return tables.get(rel);
  });
  // (what is written where anything differs: a table's lines are changed in a copy of them)
  const files = new Map();
  const lines = (rel) => kept(files, rel, () => table(rel).lines.slice());

  // (each package's keys, once its words_keys is read: none of the sources' checked while one is not)
  const tableKeys = new Map();
  for (const pkg of PACKAGES) {
    const rel = `${pkg}/src/00_init_order.pion`;
    const ls = lines(rel);
    const shape = (ident) => `${ident} is not one entry a line (\`"<entry>\\u{1e}" +\`) closed by a line \`""\``;
    const kt = made(table(rel), "keys", () => tableAt(table(rel).lines, "words_keys"));
    if (kt.at < 0) { fatal.push(`${rel}: no words_keys (a line \`let words_keys : String =\`)`); continue; }
    if (kt.entries === undefined) { fatal.push(`${rel}:${(kt.bad ?? kt.at) + 1}: ${shape("words_keys")}`); continue; }
    if (continues(ls, kt.end)) { fatal.push(`${rel}: words_keys continues on the next line`); continue; }
    let keys = kt.entries;
    const seen = new Set();
    for (const k of keys) {
      if (k === "" || /[\u{1e}\u{1f}]/u.test(k) || seen.has(k)) fatal.push(`${rel}: words_keys says ${JSON.stringify(k)} (each key once, not empty)`);
      seen.add(k);
    }
    // (in their UTF-8 bytes' order: lazy_words_table finds a key by halving, never by a table it builds)
    const ordered = made(kt, "ordered", () => [...keys].sort(byBytes));
    if (ordered.some((k, i) => k !== keys[i])) {
      problems.push(`${rel}: words_keys is not in its keys' byte order`);
      ls.splice(kt.at, kt.end + 1 - kt.at, ...writeTable("words_keys", ordered));
      keys = ordered;
    }
    tableKeys.set(pkg, seen);
    const joined = keys.join("\u{1e}");
    for (const [ident, dir] of LANGS) {
      const t = tableAt(ls, `${ident}_packed`, false);
      if (t.at < 0 || t.end < 0) { fatal.push(`${rel}: no ${ident}_packed (a line \`let ${ident}_packed : String =\`, closed by a line \`""\`)`); continue; }
      if (continues(ls, t.end)) { fatal.push(`${rel}: ${ident}_packed continues on the next line`); continue; }
      const cat = cats.get(dir);
      const { want, lines: entries, lacking } = made(cat, joined, () => packed(cat, keys));
      for (const [k, marks] of lacking) {
        fatal.push(marks ? `client/i18n/catalog/${dir}: ${k}'s words hold U+001E or U+001F`
          : `client/i18n/catalog/${dir} has no words for ${k} (${rel}): put them in the catalog, or take the key out of words_keys`);
      }
      if (!sameLines(ls, t.at + 1, t.end, entries)) {
        const old = readEntries(ls, t.at, t.end).entries ?? [];
        const differ = keys.filter((_, i) => old[i] !== want[i]).slice(0, 5);
        problems.push(`${rel}: ${ident}_packed is not what client/i18n/catalog/${dir} says${differ.length ? ` (${differ.join(", ")}…)` : ""}`);
        ls.splice(t.at + 1, t.end - t.at - 1, ...entries);
      }
    }
  }

  if (tableKeys.size === PACKAGES.length) {
    const named = new Set();
    const [sfbase, settings] = PACKAGES.map((pkg) => tableKeys.get(pkg));
    for (const packages of ["pion/app/packages", "pion/ui/packages"]) {
      for (const pkg of fs.readdirSync(path.join(ROOT, packages)).sort()) {
        const src = `${packages}/${pkg}/src`;
        if (!fs.existsSync(path.join(ROOT, src))) continue;
        for (const f of fs.readdirSync(path.join(ROOT, src)).filter((n) => n.endsWith(".pion") && !n.endsWith("_test.pion")).sort()) {
          const at = path.join(ROOT, src, f);
          const its = read.get(path.relative(A, at));
          for (const [k, line, call] of its ? made(its, "strings", () => strings(its.text)) : strings(fs.readFileSync(at, "utf8"))) {
            if (!anyCat.has(k)) {
              if (underPart(k) && !named.has(`missing ${k}`)) {
                named.add(`missing ${k}`);
                fatal.push(`${src}/${f}:${line} says ${k}, which client/i18n/catalog has no words for: put them in its five languages, or say a key it has`);
              }
              continue;
            }
            const own = src === "pion/app/packages/settings/src" && OWN.has(call);
            if (settings.has(k) || (!own && sfbase.has(k))) continue;
            const table = `packages/${own ? "settings" : "sfbase"}/src/00_init_order.pion`;
            if (named.has(`${table} ${k}`)) continue;
            named.add(`${table} ${k}`);
            fatal.push(`${src}/${f}:${line} says ${k}, which ${own ? "settings' words_keys lacks" : "no words_keys has"}: add it to ${table}'s`);
          }
        }
      }
    }
  }

  {
    const rel = "packages/sfbase/src/00_init_order.pion";
    const ls = lines(rel);
    const block = (name, text) => {
      const at = ls.indexOf(`pub let ${name} : String =`);
      if (at < 0) { fatal.push(`${rel}: no ${name}`); return; }
      let end = at + 1;
      while (end < ls.length && ls[end].startsWith("#|")) end++;
      const want = text.split("\n").map((l) => "#|" + l);
      if (!sameLines(ls, at + 1, end, want)) {
        problems.push(`${rel}: ${name} is not what its file says`);
        ls.splice(at + 1, end - at - 1, ...want);
      }
    };
    const web = shared.web ??= new Map();
    for (const [name, src] of WEB) block(name, kept(web, name, () => slim(src, fs.readFileSync(path.join(ROOT, src), "utf8"))));
    const readIcons = () => {
      const icons = {};
      const folder = path.join(ROOT, "design/icons");
      for (const f of fs.readdirSync(folder).filter((n) => n.endsWith(".svg")).sort()) {
        const m = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(fs.readFileSync(path.join(folder, f), "utf8"));
        icons[f.slice(0, -4)] = (m ? m[1] : "").replace(/\s+/g, " ").trim();
      }
      // (as Python's json.dumps(ensure_ascii=False, separators=(",", ":")): no `<` for a <script> element)
      return JSON.stringify(icons).replace(/</g, "\\u003c");
    };
    block("viz_icons", shared.icons ??= readIcons());
  }

  // the share extension's words (ios/ios_share.m reads its Share.strings in the person's language)
  {
    const LPROJ = { zh: "zh-Hans", "zh-TW": "zh-Hant", en: "en", ja: "ja", ko: "ko" };
    const PREFIX = "android-misc.shareIn.";
    const quoted = (t) => `"${t.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
    for (const [, dir] of LANGS) {
      const cat = cats.get(dir);
      const keys = made(cat, "ext", () => [...cat.keys()].filter((k) => k.startsWith(PREFIX + "ext")).sort(byBytes));
      if (keys.length === 0) { fatal.push(`client/i18n/catalog/${dir} has no ${PREFIX}ext* words for the share extension`); continue; }
      const want = ["/* Written by pion/app/scripts/gen-carried.mjs from client/i18n/catalog: change the catalog, never this. */"];
      for (const k of keys) {
        const w = wordsOf(cat, k);
        if (w === undefined) { fatal.push(`client/i18n/catalog/${dir}: ${k} is not words`); continue; }
        want.push(`${quoted(k.slice(PREFIX.length))} = ${quoted(w)};`);
      }
      want.push("");
      const rel = `ios/share/${LPROJ[dir]}.lproj/Share.strings`;
      const at = path.join(A, rel);
      const now = fs.existsSync(at) ? fs.readFileSync(at, "utf8") : undefined;
      if (now !== want.join("\n")) {
        problems.push(`${rel} is not what client/i18n/catalog/${dir} says`);
        files.set(rel, want);
      }
    }
  }

  // the notification service extension's words (ios/notify reads its language's file, as web/src/push-notice.ts reads
  // the service worker's)
  {
    const WRAPPERS = ["cloud.notice.block", "cloud.notice.failed", "cloud.notice.plain.link", "cloud.notice.plain.image", "cloud.notice.plain.file"];
    const dir = path.join(ROOT, "client/i18n/catalog");
    const push = shared.push ??= new Map();
    const all = new Map(LANGS.map(([, l]) => [l, kept(push, l, () => pushWords(l, dir))]));
    const holes = (v) => {
      const forms = typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).filter((f) => typeof f === "string") : [];
      return [...new Set(forms.flatMap((f) => [...f.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort().join(",");
    };
    // (each `station.*` key of `l`'s, with the placeholders its words say)
    const stationHoles = (l) => made(all.get(l), "holes", () =>
      new Map(Object.entries(all.get(l)).filter(([k]) => k.startsWith("station.")).map(([k, v]) => [k, holes(v)])));
    for (const [, l] of LANGS) {
      for (const k of WRAPPERS) {
        const w = all.get(l)[k];
        if (typeof w !== "string" || w.trim() === "") fatal.push(`client/i18n/catalog/${l}: ${k} is not words (the push's wrapper)`);
      }
      for (const k of ["cloud.notice.block", "cloud.notice.failed"]) {
        if (!String(all.get(l)[k]).includes("{text}")) fatal.push(`client/i18n/catalog/${l}: ${k} lacks {text} (the push's line says nothing of the notice without it)`);
      }
      // (the extension shows nothing of an entry that is no words: a string, or a plural whose `other` (and `one`) is one)
      const words = (v) => typeof v === "string" && v.trim() !== "";
      const plural = (v) => v && typeof v === "object" && !Array.isArray(v) && words(v.other) && (v.one === undefined || words(v.one));
      for (const k of made(all.get(l), "no words", () => Object.entries(all.get(l)).filter(([, v]) => !words(v) && !plural(v)).map(([k]) => k))) {
        fatal.push(`client/i18n/catalog/${l}: ${k} is not words (a string, or a plural with \`other\`)`);
      }
    }
    for (const [k, want] of stationHoles("en")) {
      for (const [, l] of LANGS) {
        const its = stationHoles(l).get(k) ?? "";
        if (its !== want) fatal.push(`client/i18n/catalog/${l}: ${k} says {${its}}, en says {${want}}: the push's extension reads its placeholders from the language it says`);
      }
    }
    for (const [, l] of LANGS) {
      const want = made(all.get(l), "json", () => {
        const entries = Object.entries(all.get(l));
        return ["{", ...entries.map(([k, v], i) => `${JSON.stringify(k)}:${JSON.stringify(v)}${i < entries.length - 1 ? "," : ""}`), "}", ""].join("\n");
      });
      const rel = `ios/notify/words/${l}.json`;
      const at = path.join(A, rel);
      const now = fs.existsSync(at) ? fs.readFileSync(at, "utf8") : undefined;
      if (now !== want) {
        problems.push(`${rel} is not what web/push-words.ts says of client/i18n/catalog/${l}`);
        files.set(rel, want.split("\n"));
      }
    }
  }

  if (fatal.length) {
    for (const p of fatal) output.error(`gen-carried: ${p}`);
    output.error("gen-carried: nothing written");
    return 1;
  } else if (problems.length) {
    for (const p of problems) output.error(`gen-carried: ${p}`);
    if (check) {
      output.error("gen-carried: change the catalog or the web's file, then node pion/app/scripts/gen-carried.mjs");
      return 1;
    } else {
      for (const [rel, ls] of files) {
        fs.mkdirSync(path.dirname(path.join(A, rel)), { recursive: true });
        fs.writeFileSync(path.join(A, rel), ls.join("\n"));
      }
      output.log("gen-carried: written");
    }
  } else output.log("gen-carried: current");
  return 0;
}

if (import.meta.main) {
  // (--root DIR: another checkout's, as its test runs it on a copy)
  const rootAt = process.argv.indexOf("--root");
  const ROOT = rootAt > 0 ? path.resolve(process.argv[rootAt + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const check = process.argv.includes("--check");
  process.exitCode = generateCarried(ROOT, check);
}

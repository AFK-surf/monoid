#!/usr/bin/env node
// What the app carries of still.fail's other sources, held to them (the MoonBit app's scripts/strings and
// scripts/webassets.py, retired with it):
//   - the words: each package's five tables (packages/sfbase and packages/settings, src/00_init_order.pion), one
//     string each beside the keys they share (`words_keys`, `\u{1e}` between keys): `zh_packed`, `en_packed`,
//     `zh_tw_packed`, `ja_packed`, `ko_packed` say each key's words in its order, `\u{1e}` between keys and a count's
//     of one after `\u{1f}` where its language has one (each key written once for all five, unpacked only as its
//     language is first said: sfbase's and settings' `lazy_words_table`). Each key's words are what
//     client/i18n/catalog/<lang> says (a count's: its `other`, then its `one`). A word is added by adding its key to
//     `words_keys` (this writes its words in the five), and changed in the catalog alone. A key of the catalog that the
//     app's or pion/ui's sources name as a string and neither package's `words_keys` has fails it (the app would show
//     the key itself); a key put together as it runs is not seen here.
//   - the web's own files a page of the app's carries (packages/sfbase/src/00_init_order.pion, each as `#|` lines):
//     viz_css web/src/viz/viz.css, viz_bridge web/src/viz/bridge.js, viz_components web/src/viz/components.js,
//     page_js pion/app/assets/preview/page.js, viz_icons design/icons/*.svg (each one's inside by its name, as JSON).
//
//   node pion/app/scripts/gen-carried.mjs          writes what differs (a key a catalog or the tables lack: fails, nothing written)
//   node pion/app/scripts/gen-carried.mjs --check  fails, saying what differs (scripts/check.sh)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// (--root DIR: another checkout's, as its test runs it on a copy)
const rootAt = process.argv.indexOf("--root");
const ROOT = rootAt > 0 ? path.resolve(process.argv[rootAt + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const A = path.join(ROOT, "pion/app");
const check = process.argv.includes("--check");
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

const problems = [];
// (what nothing here may write over: a key the tables say that a catalog has no words for, a table not found or not
// the others' keys; it fails either way, nothing written)
const fatal = [];

function catalog(lang) {
  const dir = path.join(ROOT, "client/i18n/catalog", lang);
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

// a Pion string literal's body (from just after its opening quote): [text, index after its closing quote]
function unquote(s, i) {
  let out = "";
  for (;;) {
    const c = s[i];
    if (c === undefined) throw new Error("a string literal not closed");
    if (c === '"') return [out, i + 1];
    if (c !== "\\") {
      const cp = s.codePointAt(i);
      out += String.fromCodePoint(cp);
      i += cp > 0xffff ? 2 : 1;
      continue;
    }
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

// a string's line (`let <ident> : String = "…"`): its words, or undefined when the line is not there; `whole` when the
// literal ends the line (nothing put after it)
const stringAt = (ls, ident) => {
  const pre = `let ${ident} : String = "`;
  const at = ls.findIndex((l) => l.startsWith(pre));
  if (at < 0) return [at, undefined, false];
  const [text, end] = unquote(ls[at], pre.length);
  return [at, text, end === ls[at].length];
};
// whether the declaration at `at` goes on past its line: the next line that is not blank or a comment starts no
// declaration of its own (Pion reads a `+ "…"` there as more of the string)
const DECL = /^(let |pub |fn |struct |enum |type |impl |trait |import |const |#)/;
const continues = (ls, at) => {
  let i = at + 1;
  while (i < ls.length && (ls[i].trim() === "" || ls[i].trimStart().startsWith("//"))) i++;
  return i < ls.length && !DECL.test(ls[i]);
};
const writeString = (ident, text) => `let ${ident} : String = "${body(text)}"`;
const split = (text, sep) => (text === "" ? [] : text.split(sep));

const cats = new Map(LANGS.map(([, dir]) => [dir, catalog(dir)]));
const files = new Map();
const lines = (rel) => {
  if (!files.has(rel)) files.set(rel, fs.readFileSync(path.join(A, rel), "utf8").split("\n"));
  return files.get(rel);
};

const carried = new Set();
for (const pkg of PACKAGES) {
  const rel = `${pkg}/src/00_init_order.pion`;
  const ls = lines(rel);
  const [keysAt, keysText, keysWhole] = stringAt(ls, "words_keys");
  if (keysText === undefined) { fatal.push(`${rel}: no words_keys`); continue; }
  if (!keysWhole) { fatal.push(`${rel}: words_keys is more than one string literal`); continue; }
  if (continues(ls, keysAt)) { fatal.push(`${rel}: words_keys continues on the next line`); continue; }
  const keys = split(keysText, "\u{1e}");
  const seen = new Set();
  for (const k of keys) {
    if (k === "" || /[\u{1e}\u{1f}]/u.test(k) || seen.has(k)) fatal.push(`${rel}: words_keys says ${JSON.stringify(k)} (each key once, not empty)`);
    seen.add(k);
    carried.add(k);
  }
  for (const [ident, dir] of LANGS) {
    const [at, have] = stringAt(ls, `${ident}_packed`);
    if (at < 0) { fatal.push(`${rel}: no ${ident}_packed`); continue; }
    if (continues(ls, at)) { fatal.push(`${rel}: ${ident}_packed continues on the next line`); continue; }
    const cat = cats.get(dir);
    const want = [];
    for (const k of keys) {
      const w = wordsOf(cat, k);
      if (w === undefined) { fatal.push(`client/i18n/catalog/${dir} has no words for ${k} (${rel}): put them in the catalog, or take the key out of words_keys`); continue; }
      const c = cat.get(k);
      const one = c && typeof c === "object" && typeof c.one === "string" ? c.one : undefined;
      if (/[\u{1e}\u{1f}]/u.test(w + (one ?? ""))) { fatal.push(`client/i18n/catalog/${dir}: ${k}'s words hold U+001E or U+001F`); continue; }
      want.push(one === undefined ? w : w + "\u{1f}" + one);
    }
    const text = want.join("\u{1e}");
    const line = writeString(`${ident}_packed`, text);
    if (line !== ls[at]) {
      const old = split(have, "\u{1e}");
      const differ = keys.filter((_, i) => old[i] !== want[i]).slice(0, 5);
      problems.push(`${rel}: ${ident}_packed is not what client/i18n/catalog/${dir} says${differ.length ? ` (${differ.join(", ")}…)` : ""}`);
      ls[at] = line;
    }
  }
}

// the sources' strings that are a catalog's key, each in the tables (sf::t looks in sfbase's, then settings')
if (carried.size) {
  const named = new Map();
  for (const packages of ["pion/app/packages", "pion/ui/packages"]) {
    for (const pkg of fs.readdirSync(path.join(ROOT, packages)).sort()) {
      const src = `${packages}/${pkg}/src`;
      if (!fs.existsSync(path.join(ROOT, src))) continue;
      for (const f of fs.readdirSync(path.join(ROOT, src)).filter((n) => n.endsWith(".pion") && !n.endsWith("_test.pion")).sort()) {
        fs.readFileSync(path.join(ROOT, src, f), "utf8").split("\n").forEach((l, i) => {
          if (/^\s*(\/\/|#\|)/.test(l)) return;
          for (const [, k] of l.matchAll(/"([\w.-]+)"/g)) {
            if (!carried.has(k) && !named.has(k) && LANGS.some(([, dir]) => cats.get(dir).has(k))) named.set(k, `${src}/${f}:${i + 1}`);
          }
        });
      }
    }
  }
  for (const [k, at] of named) fatal.push(`${at} says ${k}, which no words_keys has: add it to packages/sfbase/src/00_init_order.pion's`);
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
    if (ls.slice(at + 1, end).join("\n") !== want.join("\n")) {
      problems.push(`${rel}: ${name} is not what its file says`);
      ls.splice(at + 1, end - at - 1, ...want);
    }
  };
  for (const [name, src] of WEB) block(name, fs.readFileSync(path.join(ROOT, src), "utf8").replace(/\n$/, ""));
  const icons = {};
  const folder = path.join(ROOT, "design/icons");
  for (const f of fs.readdirSync(folder).filter((n) => n.endsWith(".svg")).sort()) {
    const m = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(fs.readFileSync(path.join(folder, f), "utf8"));
    icons[f.slice(0, -4)] = (m ? m[1] : "").replace(/\s+/g, " ").trim();
  }
  // (as Python's json.dumps(ensure_ascii=False, separators=(",", ":")): no `<` for a <script> element)
  block("viz_icons", JSON.stringify(icons).replace(/</g, "\\u003c"));
}

if (fatal.length) {
  for (const p of fatal) console.error(`gen-carried: ${p}`);
  console.error("gen-carried: nothing written");
  process.exit(1);
}
if (problems.length) {
  for (const p of problems) console.error(`gen-carried: ${p}`);
  if (check) {
    console.error("gen-carried: change the catalog or the web's file, then node pion/app/scripts/gen-carried.mjs");
    process.exit(1);
  }
  for (const [rel, ls] of files) fs.writeFileSync(path.join(A, rel), ls.join("\n"));
  console.log("gen-carried: written");
} else console.log("gen-carried: current");

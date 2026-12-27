#!/usr/bin/env node
// The words the web's app fetches, one file a language (`words-<lang>.txt`, beside its wasm, which carries none of
// them: packages/sfbase/src/words_fetched.pion). Each says sfbase's keys, its words, settings' keys and its words, as
// their tables hold them (gen-carried.mjs), `\u{1d}` between: the keys are in it too, so a file and the app of another
// build still agree on which words are whose.
//
//   node pion/app/scripts/web-words.mjs OUT_DIR
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGES, tableAt, tablesOf } from "./word-tables.mjs";

export const WEB_LANGS = [["zh", "zh"], ["zh_tw", "zh-TW"], ["en", "en"], ["ja", "ja"], ["ko", "ko"]];

/** Each language's file by its name, from the tables of the packages in `app` (pion/app). */
export function webWords(app) {
  const tables = PACKAGES.map((pkg) => {
    const rel = tablesOf(pkg);
    const lines = fs.readFileSync(path.join(app, rel), "utf8").split("\n");
    const said = (ident) => {
      const { entries } = tableAt(lines, ident);
      if (!entries?.length) throw new Error(`${rel}: no ${ident} as gen-carried.mjs writes it`);
      if (entries.some((e) => e.includes("\u{1d}"))) throw new Error(`${rel}: ${ident} says U+001D, which divides the web's file`);
      return entries;
    };
    const keys = said("words_keys");
    return { rel, keys, said };
  });
  const files = new Map();
  for (const [ident, lang] of WEB_LANGS) {
    const parts = tables.flatMap(({ rel, keys, said }) => {
      const words = said(`${ident}_packed`);
      if (words.length !== keys.length) throw new Error(`${rel}: ${ident}_packed says ${words.length} of ${keys.length} keys: node pion/app/scripts/gen-carried.mjs`);
      return [keys, words].map((entries) => entries.map((e) => e + "\u{1e}").join(""));
    });
    files.set(`words-${lang}.txt`, parts.join("\u{1d}"));
  }
  return files;
}

/**
 * Split the core's packed records by language. Skip the words the web core needs in all languages.
 * Read only the generated files so sparse web builds need no JSON catalogs.
 */
export function coreWords(app) {
  const dir = path.resolve(app, "../client-core/packages/i18n/src");
  const files = fs.readdirSync(dir).filter(name => /^catalog_gen(?:_[1-9][0-9]*)?\.pion$/.test(name)).sort();
  const web = fs.readFileSync(path.join(dir, "catalog_gen_0.pion"), "utf8");
  const literals = new Set([...web.matchAll(/^    "([^"]+)" => return Some\(LangEntries/gm)].map(m => m[1]));
  const columns = WEB_LANGS.map(() => []);
  const seen = new Set();
  for (const file of files) {
    for (const line of fs.readFileSync(path.join(dir, file), "utf8").split("\n")) {
      if (!line.startsWith("  #|")) continue;
      const [key, ...words] = line.slice(5).split("\x1f");
      if (line[4] !== "\x1e" || !key || seen.has(key) || words.pop() !== "" || words.length !== columns.length) {
        throw new Error(`${file}: invalid or duplicate core catalog row for ${key}`);
      }
      seen.add(key);
      if (literals.has(key)) continue;
      words.forEach((word, i) => columns[i].push(`\x1e${key}\x1f${word}\x1f`));
    }
  }
  if (!columns[0].length) throw new Error(`${dir}: missing packed core catalog`);
  return new Map(WEB_LANGS.map(([, lang], i) => [`core-words-${lang}.txt`, `${lang} ${columns[i].length}\n${columns[i].join("")}`]));
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: node pion/app/scripts/web-words.mjs OUT_DIR");
    process.exit(2);
  }
  fs.mkdirSync(out, { recursive: true });
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const [name, text] of [...webWords(app), ...coreWords(app)]) {
    fs.writeFileSync(path.join(out, name), text);
  }
}

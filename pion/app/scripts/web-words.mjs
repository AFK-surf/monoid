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

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: node pion/app/scripts/web-words.mjs OUT_DIR");
    process.exit(2);
  }
  fs.mkdirSync(out, { recursive: true });
  for (const [name, text] of webWords(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."))) {
    fs.writeFileSync(path.join(out, name), text);
  }
}

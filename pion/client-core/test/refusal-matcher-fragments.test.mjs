// The words of every `station.refused.*` key, in every language, against the station's own words the core still reads by
// their start (`cc_calls_screen.pion`: `no route …`). The core says a code by its words, so words that began so would be
// taken by the wrong matcher. Read from the catalog the core is made of and from the Pion catalog generated from it.
//
//   node --test pion/client-core/test/refusal-matcher-fragments.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { tokenize } from "../../../scripts/gen-pion-i18n.mjs";

const ROOT = new URL("../../../", import.meta.url);
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
const AT_START = [/^no route /];

const hits = (text) => AT_START.filter((r) => r.test(text)).map(String);

const catalogs = LANGS.map((lang) => JSON.parse(fs.readFileSync(new URL(`client/i18n/catalog/${lang}/station.refused.json`, ROOT), "utf8")));

function checkWords(lang, key, words) {
  for (const text of typeof words === "string" ? [words] : Object.values(words)) {
    assert.deepEqual(hits(text), [], `${lang} ${key}: ${text}`);
  }
}

test("no language's station.refused.* words begin as the station's own words the core reads", () => {
  let seen = 0;
  for (const [i, catalog] of catalogs.entries()) {
    for (const [key, words] of Object.entries(catalog)) {
      seen++;
      checkWords(LANGS[i], key, words);
    }
  }
  assert.ok(seen > 400, "the catalogs were read");
});

function unpack(field) {
  if (field.startsWith("\x1c")) return { other: field.slice(1) };
  const at = field.indexOf("\x1d");
  return at < 0 ? field : { one: field.slice(0, at), other: field.slice(at + 1) };
}

// Hot or multiline entries use Pion literals. Read their escapes with the same lexer as the generator.
function literalRow(line) {
  const [key, ...words] = tokenize(line).filter((t) => t.kind === "str").map((t) => t.value);
  const fields = [...line.matchAll(/\b(zh|zh_tw|en|ja|ko): CatalogEntry::(Plain|Plural)\((Some\()?/g)].map(([, , kind, one]) => {
    if (kind === "Plain") return words.shift();
    return one ? { one: words.shift(), other: words.shift() } : { other: words.shift() };
  });
  assert.equal(words.length, 0, key);
  return [key, fields];
}

test("the Pion catalog generated from it holds none either", () => {
  const seen = new Set();
  const dir = new URL("pion/client-core/packages/i18n/src/", ROOT);
  for (const file of fs.readdirSync(dir).filter((f) => /^catalog_gen(_[0-9]+)?\.pion$/.test(f))) {
    const src = fs.readFileSync(new URL(file, dir), "utf8");
    for (const line of src.split("\n")) {
      let key, fields;
      if (line.startsWith("  #|\x1estation.refused.")) {
        const [name, ...rest] = line.slice(5).split("\x1f");
        key = name;
        assert.equal(rest.pop(), "", key);
        fields = rest.map(unpack);
      } else if (line.startsWith('    "station.refused.')) {
        [key, fields] = literalRow(line);
      } else continue;
      assert.ok(!seen.has(key), key);
      seen.add(key);
      assert.equal(fields.length, LANGS.length, key);
      for (const [i, words] of fields.entries()) {
        assert.deepEqual(words, catalogs[i][key], `${LANGS[i]} ${key}`);
        checkWords(LANGS[i], key, words);
      }
    }
  }
  assert.ok(seen.size >= 81, "the generated catalog was read");
  for (const catalog of catalogs) assert.deepEqual(seen, new Set(Object.keys(catalog)));
});

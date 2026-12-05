// Static & cross-catalog parity gate for Wave B6e-3:
// - `client/core-ts/test/catalog.test.ts` (all 5 cases across all 5 languages + Pion `catalog_gen*.pion` coverage)
// - `client/core-ts/test/base-words.test.ts` (`lang.{zh,en}.json` isolation, `{names}` agreement, and catalog coverage)
// - `client/core-ts/test/made-key.test.ts` (every `session`-addressed topic in `protocol.pion` & `protocol.ts` is in the 7 routed session topics)

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const CATALOG_DIR = join(ROOT, "client/i18n/catalog");
const CORE_TS_SRC = join(ROOT, "client/core-ts/src");
const PION_I18N_SRC = join(ROOT, "pion/client-core/packages/i18n/src");
const PION_PROTOCOL_SRC = join(ROOT, "pion/client-core/packages/protocol/src/protocol.pion");
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];

function parts(lang) {
  return readdirSync(join(CATALOG_DIR, lang)).filter((f) => f.endsWith(".json")).sort();
}

function readPart(lang, file) {
  return JSON.parse(readFileSync(join(CATALOG_DIR, lang, file), "utf8"));
}

function placeholderNames(value) {
  const texts = typeof value === "string" ? [value] : Object.values(value).filter((v) => typeof v === "string");
  const found = texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]));
  return [...new Set(found)].sort();
}

function loadPionCatalogKeys() {
  const files = readdirSync(PION_I18N_SRC).filter((f) => /^catalog_gen(_[0-9]+)?\.pion$/.test(f)).sort();
  const keys = new Set();
  for (const f of files) {
    const src = readFileSync(join(PION_I18N_SRC, f), "utf8");
    for (const m of src.matchAll(/^ {4}"((?:[^"\\]|\\.)*)" => Some\(LangEntries::\{/gm)) {
      keys.add(JSON.parse(`"${m[1]}"`));
    }
  }
  return keys;
}

test("catalog [1]: all 5 languages agree part-for-part, key-for-key, and placeholder-for-placeholder", () => {
  const zhParts = parts("zh");
  for (const lang of LANGS) {
    if (lang !== "zh") assert.deepEqual(parts(lang), zhParts, lang);
  }
  const wrong = [];
  for (const file of zhParts) {
    const zh = readPart("zh", file);
    for (const lang of LANGS) {
      if (lang === "zh") continue;
      const other = readPart(lang, file);
      for (const [key, value] of Object.entries(zh)) {
        if (!(key in other)) wrong.push(`${key}: no ${lang}`);
        else if (placeholderNames(other[key]).join() !== placeholderNames(value).join()) {
          wrong.push(`${key} (${lang}): ${placeholderNames(value)} vs ${placeholderNames(other[key])}`);
        }
      }
      for (const key of Object.keys(other)) {
        if (!(key in zh)) wrong.push(`${key}: in ${lang} but no Chinese`);
      }
    }
  }
  assert.deepEqual(wrong.sort(), []);
});

test("catalog [2],[3],[5]: every key starts with its part prefix, appears in one part alone, and is written once per file", () => {
  const wrong = [];
  for (const lang of LANGS) {
    const where = new Map();
    for (const file of parts(lang)) {
      const prefix = `${file.slice(0, -".json".length)}.`;
      const raw = readFileSync(join(CATALOG_DIR, lang, file), "utf8");
      const parsed = JSON.parse(raw);
      const seenInFile = new Set();
      for (const m of raw.matchAll(/^ {2}"((?:[^"\\]|\\.)*)":/gm)) {
        if (seenInFile.has(m[1])) wrong.push(`duplicate in ${lang}/${file}: ${m[1]}`);
        seenInFile.add(m[1]);
      }
      if (seenInFile.size !== Object.keys(parsed).length) {
        wrong.push(`${lang}/${file}: expected ${Object.keys(parsed).length} 2-space keys, saw ${seenInFile.size}`);
      }
      for (const key of Object.keys(parsed)) {
        if (!key.startsWith(prefix)) wrong.push(`prefix mismatch ${lang}/${file}: ${key}`);
        if (where.has(key)) wrong.push(`duplicate across parts ${lang}: ${key} in ${where.get(key)} and ${file}`);
        where.set(key, file);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("catalog [4] & base-words [2],[5]: Pion catalog carries every station.json key and base lang.{zh,en}.json matches catalog placeholders", () => {
  const pionKeys = loadPionCatalogKeys();
  const stationKeys = Object.keys(readPart("zh", "station.json"));
  assert.ok(stationKeys.length > 0);
  for (const k of stationKeys) {
    assert.ok(pionKeys.has(k), `Pion catalog_gen missing station key ${k}`);
  }

  const baseZh = JSON.parse(readFileSync(join(CORE_TS_SRC, "lang.zh.json"), "utf8"));
  const baseEn = JSON.parse(readFileSync(join(CORE_TS_SRC, "lang.en.json"), "utf8"));
  assert.deepEqual(Object.keys(baseEn).sort(), Object.keys(baseZh).sort());

  const mergedZh = new Map();
  const mergedEn = new Map();
  for (const f of parts("zh")) {
    for (const [k, v] of Object.entries(readPart("zh", f))) mergedZh.set(k, v);
    for (const [k, v] of Object.entries(readPart("en", f))) mergedEn.set(k, v);
  }
  for (const [key, zhText] of Object.entries(baseZh)) {
    const enText = baseEn[key];
    assert.deepEqual(placeholderNames(enText), placeholderNames(zhText), key);
    for (const [lang, txt] of [["zh", zhText], ["en", enText]]) {
      const cleaned = key === "core-logic.mesh.station_removed" ? txt.replace("station_removed", "") : txt;
      assert.doesNotMatch(cleaned, /still\.?fail|station|workspace/i, `${lang} ${key}`);
    }
    assert.equal(typeof mergedZh.get(key), "string", `zh catalog missing ${key}`);
    assert.equal(typeof mergedEn.get(key), "string", `en catalog missing ${key}`);
    assert.deepEqual(placeholderNames(mergedZh.get(key)), placeholderNames(zhText), `zh catalog vars ${key}`);
    assert.deepEqual(placeholderNames(mergedEn.get(key)), placeholderNames(enText), `en catalog vars ${key}`);
  }
  assert.notEqual(mergedZh.get("core-logic.mesh.credential_refused"), baseZh["core-logic.mesh.credential_refused"]);
  assert.notEqual(mergedEn.get("core-logic.mesh.credential_refused"), baseEn["core-logic.mesh.credential_refused"]);
});

test("made-key: every session-addressed topic in Pion protocol.pion matches the 7 routed session topics", () => {
  const src = readFileSync(PION_PROTOCOL_SRC, "utf8");
  const fnMatch = /fn topic_spec_fields\(name : String\)[\s\S]*?\n\}/.exec(src);
  assert.ok(fnMatch, "topic_spec_fields found in protocol.pion");
  const body = fnMatch[0];
  const sessionTopics = new Set();
  for (const block of body.split(/\n  if /)) {
    if (!block.includes('("session",')) continue;
    for (const m of block.matchAll(/name == "([^"]+)"/g)) {
      sessionTopics.add(m[1]);
    }
  }
  assert.deepEqual(
    [...sessionTopics].sort(),
    ["chat", "chatFeedback", "chatJobs", "chatPeek", "chatRow", "chatSubchats", "imageNear"],
  );
});

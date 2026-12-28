// The catalog of the keys a refusal is said with (client/i18n/catalog, `station.refused.json`): alike in every language,
// and the Pion station's sources and it naming the same keys.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { genericKeyOf } from "./support/ops/generic-key.ts";

const CATALOG = new URL("../../client/i18n/catalog/", import.meta.url);
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
/// A key's words: one text, or a count's (`{"one", "other"}`: station/src/ops/i18n.ts chooses by `n`).
type Refusal = string | Record<string, string>;
const refusedOf = (lang: string) => JSON.parse(readFileSync(new URL(`${lang}/station.refused.json`, CATALOG), "utf8")) as Record<string, Refusal>;
/// CLDR's count categories a count's words may name; `other` is always there.
const COUNTS = new Set(["zero", "one", "two", "few", "many", "other"]);
const REFUSED = Object.keys(refusedOf("en")).sort();

test("T1: station.refused.json has the same keys, and the same {names}, in all five languages", () => {
  assert.ok(REFUSED.length > 0);
  const namesIn = (s: string) => [...new Set([...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!))].sort().join(",");
  // (a count's words: every form a non-empty text, of CLDR's categories with `other` among them, all of one {names})
  const names = (v: Refusal, at: string) => {
    if (typeof v === "string") return namesIn(v);
    assert.ok(v !== null && typeof v === "object" && !Array.isArray(v), `${at}: a text or a count's words`);
    assert.ok(typeof v.other === "string", `${at}: other`);
    const each = Object.entries(v).map(([form, text]) => {
      assert.ok(COUNTS.has(form), `${at}: ${form} is no count category`);
      assert.ok(typeof text === "string" && text.length > 0, `${at} ${form}: words`);
      return namesIn(text);
    });
    // (`one` may say its count as a word rather than {n}: every other form names what `other` names)
    for (const [form, text] of Object.entries(v)) if (form !== "one") assert.equal(namesIn(text), namesIn(v.other!), `${at} ${form}`);
    return [...new Set(each.join(",").split(",").filter(Boolean))].sort().join(",");
  };
  for (const lang of LANGS) {
    const catalog = refusedOf(lang);
    assert.deepEqual(Object.keys(catalog).sort(), REFUSED, lang);
    for (const key of REFUSED) assert.equal(names(catalog[key]!, `${lang} ${key}`), names(refusedOf("en")[key]!, `en ${key}`), `${lang} ${key}`);
  }
});

/// The production files of `dir` with `ext`, each with its text (no tests, no generated catalogs, no vendored code).
function sources(dir: URL, ext: RegExp): [string, string][] {
  const out: [string, string][] = [];
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !ext.test(e.name) || /(^|[._-])test\./.test(e.name) || /_test\.pion$/.test(e.name)) continue;
    if (e.name === "i18n_catalog.pion" || /^catalog_gen.*\.pion$/.test(e.name) || /_codec_gen\.pion$/.test(e.name)) continue;
    const path = join(e.parentPath, e.name);
    // (station-host keeps test programs and scripts beside its packages that are no production source)
    if (path.includes("node_modules") || path.includes("/_build/") || /\/(tests|integration|scripts)\//.test(path)) continue;
    out.push([path, readFileSync(path, "utf8")]);
  }
  return out;
}

/// A generic key is the answer of a status, so it is "used" only when a production generic call has a status that
/// maps to it: `generic(…)`, `generic_json(…)`, `json_generic(…)`, `refused_generic(…)`, `generic_body(…)` and
/// `Route::Refuse(…)`.
const GENERIC_CALL = /\b(?:generic_json|json_generic|refused_generic|generic_refusal_code|generic_body|generic|Refuse)\(\s*(\d{3})\b/g;
const GENERIC_KEYS = new Set(["badRequest", "notFound", "conflict", "tooLarge", "busy", "failed"].map((n) => `station.refused.${n}`));

/// Shipped keys no source answers with any more, their words kept for the stations from before that still send them
/// (`client/i18n/AGENTS.md`): the day the last use went, and why. One goes, words and all, once `OLDEST_STATION`
/// (`pion/client-core/packages/sync/src/station_build.pion`) is past the last build that sent it.
const NODE_ALONE = "no release has the Node station any more, and the Pion one does not say it";
const RETIRED: Record<string, { since: string; why: string }> = {
  "station.refused.copies.s3HomeOnly": { since: "2026-12-25", why: "every workspace has S3 targets of its own, set by its own owners and admins" },
  "station.refused.garden.missing": { since: "2026-12-25", why: "personal reply-suggest preferences sync via the station rather than Garden" },
  "station.refused.profile.poolHomeManagersOnly": { since: "2026-12-24", why: "every workspace's owners and admins set a pool account's local settings, not the home workspace's alone" },
  // (said by the Node station alone, in no release any more; a client still takes them from one from before)
  "station.refused.browser.hostAway": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.browser.readOnly": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.conflict": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.lock.leftOutHome": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.lock.leftOutPending": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.lock.leftOutUnpinned": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.profile.allModelsOff": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.vault.itemChanged": { since: "2026-12-24", why: NODE_ALONE },
  "station.refused.vault.itemExists": { since: "2026-12-24", why: NODE_ALONE },
};

test("T1: every station.refused key a production source names is in the catalog, and every key in the catalog is used", () => {
  const production = [
    ...sources(new URL("../../pion/station-main/packages/", import.meta.url), /\.pion$/),
    ...sources(new URL("../../pion/station/packages/", import.meta.url), /\.pion$/),
    ...sources(new URL("../../pion/station-host/", import.meta.url), /\.pion$/),
  ];
  assert.ok(production.length > 100);
  const named = new Set<string>();
  for (const [path, text] of production) {
    for (const m of text.matchAll(/"(station\.refused\.[A-Za-z0-9_.]+)"/g)) {
      if (!REFUSED.includes(m[1]!)) assert.fail(`${path} names ${m[1]}, which station.refused.json does not have`);
      named.add(m[1]!);
    }
    for (const m of text.matchAll(GENERIC_CALL)) named.add(genericKeyOf(Number(m[1])) ?? "");
  }
  // (a generic key is used by a generic call's status alone: a literal naming it is not a use)
  const used = (k: string) => (GENERIC_KEYS.has(k) ? genericKeysCalled(production).has(k) : named.has(k));
  for (const [k, { since, why }] of Object.entries(RETIRED)) {
    assert.ok(REFUSED.includes(k), `${k} is retired: its words stay in station.refused.json, or it leaves RETIRED with them`);
    assert.ok(!used(k), `${k} is used again: take it out of RETIRED`);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(since) && why.length > 0, `${k}: the day it was retired, and why`);
  }
  const unused = REFUSED.filter((k) => !used(k) && !Object.hasOwn(RETIRED, k));
  assert.deepEqual(unused, [], `station.refused keys no production source uses (never shipped: drop them from the five station.refused.json; shipped: list them in RETIRED): ${unused.join(", ")}`);
});

function genericKeysCalled(production: [string, string][]): Set<string> {
  const keys = new Set<string>();
  for (const [, text] of production) for (const m of text.matchAll(GENERIC_CALL)) keys.add(genericKeyOf(Number(m[1])) ?? "");
  return keys;
}

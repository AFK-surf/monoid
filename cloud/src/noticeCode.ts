// A station's own words in a push, as a code (client/i18n/notice-code.ts) said in the language of each device it goes
// to: a notice may carry `noticeCode` beside its `text` (which stays the station's words, the fallback), and the push
// says the code's words from the station catalog (client/i18n/catalog/<lang>/station.json) in the device's language.
//
// Rules (push.ts and noticeText.ts keep them):
// - A code lives only inside one `/v1/stations/notify` request: it is never stored (no Durable Object), never sent on
//   `/v1/events`, and never written to a log body.
// - A code that is not valid is the same as no code: the notice goes out as before, the text path, byte for byte. A
//   bad code never fails a notice or answers 400 (`pushCode` returns null; it never throws).
// - A device with its preview off is told what happened only (`cloud.notice.hidden.*`): its code is not read, not said.
// - Only a station's notice keys are said: a top-level key of client/i18n/notice-codes.json or `station.notice.*` that
//   the en station catalog has. Never `station.refused.*` (the refusal catalog is not imported), and a nested key
//   needs only the en catalog.
// - Words are made with one pass over the template: a value holding `{name}` is never filled in again.
//
// Not client/core-ts/src/notice-code.ts: it pulls the whole core catalog (web pages and all) into the Worker.
import enStation from "../../client/i18n/catalog/en/station.json" with { type: "json" };
import jaStation from "../../client/i18n/catalog/ja/station.json" with { type: "json" };
import koStation from "../../client/i18n/catalog/ko/station.json" with { type: "json" };
import zhStation from "../../client/i18n/catalog/zh/station.json" with { type: "json" };
import zhTwStation from "../../client/i18n/catalog/zh-TW/station.json" with { type: "json" };
import { branded } from "../../client/i18n/brand.ts";
import NOTICE_CODES from "../../client/i18n/notice-codes.json" with { type: "json" };
import { cloudProduct, type Lang } from "./i18n.ts";

type Words = Record<string, string | { one?: string; other: string }>;

const CATALOG: Record<Lang, Words> = {
  zh: zhStation as Words,
  "zh-TW": zhTwStation as Words,
  en: enStation as Words,
  ja: jaStation as Words,
  ko: koStation as Words,
};
const EN = CATALOG.en;

const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const NAME = /\{([A-Za-z0-9_]+)\}/g;
/** The longest a value may be, the most a list may hold, how many codes nest (the code itself the first), and the most the whole code may be as JSON. */
const MAX_TEXT = 4000;
const MAX_LIST = 100;
const MAX_DEPTH = 4;
const MAX_JSON = 4096;

/** What a push says of a station's words: a valid code, as its `key` and `args` alone (`failed` and `restAt` are checked, not kept). */
export type PushArg = string | number | { list: string[] } | PushCode;
export type PushCode = { key: string; args?: Record<string, PushArg> };

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** The `{names}` the en words of `key` take (each form of words that change with a number), each once. */
function namesOf(key: string): Set<string> {
  const out = new Set<string>();
  const found = EN[key]!;
  for (const w of typeof found === "string" ? [found] : [found.one, found.other]) {
    if (w === undefined) continue;
    for (const m of w.matchAll(NAME)) out.add(m[1]!);
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function keyOk(key: unknown, top: boolean): key is string {
  if (typeof key !== "string" || !KEY.test(key) || !own(EN, key)) return false;
  return !top || own(NOTICE_CODES, key) || key.startsWith("station.notice.");
}

function codeAt(value: unknown, depth: number): PushCode | null {
  if (depth > MAX_DEPTH || !isObject(value)) return null;
  const allowed = depth === 1 ? ["key", "args", "failed", "restAt"] : ["key", "args"];
  if (Object.keys(value).some((k) => !allowed.includes(k))) return null;
  if (!keyOk(value.key, depth === 1)) return null;
  if (value.failed !== undefined && value.failed !== true) return null;
  if (value.restAt !== undefined && !(typeof value.restAt === "number" && Number.isFinite(value.restAt))) return null;
  const key = value.key;
  const names = namesOf(key);
  if (value.args === undefined) return names.size === 0 ? { key } : null;
  if (!isObject(value.args)) return null;
  const given = Object.keys(value.args);
  if (given.length === 0 || given.length !== names.size || given.some((n) => !names.has(n))) return null;
  const args: Record<string, PushArg> = Object.create(null);
  for (const n of given) {
    const v = argAt(value.args[n], depth + 1);
    if (v === null) return null;
    args[n] = v;
  }
  return { key, args };
}

function argAt(v: unknown, depth: number): PushArg | null {
  if (typeof v === "string") return v.length <= MAX_TEXT ? v : null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (!isObject(v)) return null;
  if (own(v, "list")) {
    const list = v.list;
    if (Object.keys(v).length !== 1 || !Array.isArray(list) || list.length > MAX_LIST) return null;
    return list.every((s) => typeof s === "string" && s.length <= MAX_TEXT) ? { list: [...(list as string[])] } : null;
  }
  return codeAt(v, depth);
}

/** A station's `noticeCode` as sent, or null when it is not a valid one (the notice then goes as one without). Never throws. */
export function pushCode(value: unknown): PushCode | null {
  try {
    if (!isObject(value)) return null;
    if (JSON.stringify(value).length > MAX_JSON) return null;
    return codeAt(value, 1);
  } catch {
    return null;
  }
}

/** The words of `code` in `lang`: values said first (a code in its own words, a list joined as `lang` joins one), then the template, filled in one pass. Words that change with a number take their `one` where the said `n` is `1` once trimmed, as the clients say them (client/core-ts/src/lang.ts `tr`). */
export function codeWords(code: PushCode, lang: Lang): string {
  const fallback = lang === "ja" || lang === "ko" ? (EN[code.key] ?? CATALOG.zh[code.key]) : CATALOG.zh[code.key];
  const found = CATALOG[lang][code.key] ?? fallback;
  const said: Record<string, string> = Object.create(null);
  if (code.args) for (const [name, v] of Object.entries(code.args)) said[name] = argWords(v, lang);
  let text: string;
  if (found === undefined) text = code.key;
  else if (typeof found === "string") text = found;
  else text = ((own(said, "n") && said.n!.trim() === "1" ? found.one : undefined) ?? found.other);
  text = branded(text, cloudProduct());
  if (!code.args) return text;
  return text.replace(NAME, (all, name: string) => (own(said, name) ? said[name]! : all));
}

function argWords(v: PushArg, lang: Lang): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if ("list" in v) return v.list.join(separator(lang));
  return codeWords(v, lang);
}

function separator(lang: Lang): string {
  const found = CATALOG[lang]["station.list.separator"] ?? EN["station.list.separator"] ?? ", ";
  return typeof found === "string" ? found : found.other;
}

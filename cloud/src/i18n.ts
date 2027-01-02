// The words people read, in their language: the catalog the core, the station and the apps read
// (client/i18n/catalog/<lang>/*.json; client/i18n/src/lib.rs says how), cloud's part and the shared one. Which language
// is the request's: a `lang` it names, else its Accept-Language; Chinese when it says neither (as before there were
// languages).
import zhCommon from "../../client/i18n/catalog/zh/common.json" with { type: "json" };
import zhTwCommon from "../../client/i18n/catalog/zh-TW/common.json" with { type: "json" };
import enCommon from "../../client/i18n/catalog/en/common.json" with { type: "json" };
import jaCommon from "../../client/i18n/catalog/ja/common.json" with { type: "json" };
import koCommon from "../../client/i18n/catalog/ko/common.json" with { type: "json" };
import zhCloud from "../../client/i18n/catalog/zh/cloud.json" with { type: "json" };
import zhTwCloud from "../../client/i18n/catalog/zh-TW/cloud.json" with { type: "json" };
import enCloud from "../../client/i18n/catalog/en/cloud.json" with { type: "json" };
import jaCloud from "../../client/i18n/catalog/ja/cloud.json" with { type: "json" };
import koCloud from "../../client/i18n/catalog/ko/cloud.json" with { type: "json" };
import { branded, productOf, STILLFAIL, type Product } from "../../client/i18n/brand.ts";
import { productHere } from "./here.ts";

export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
export type Lang = (typeof LANGS)[number];
export type Words = Record<string, string | { one?: string; other: string }>;

/** Copies `from`'s own entries into `into`, each plural a copy of its own, so changing `from` later changes nothing here. */
function addWords(into: Words, from: Words | undefined): Words {
  for (const key of Object.keys(from ?? {})) {
    const found = from![key]!;
    into[key] = typeof found === "string" ? found : { ...found };
  }
  return into;
}

/** A language's words, with no prototype: a key named like an Object member (`__proto__`, `toString`) is only a key. */
const wordsOf = (...parts: object[]): Words => parts.reduce<Words>((into, part) => addWords(into, part as Words), Object.create(null));

const CATALOG: Record<Lang, Words> = {
  zh: wordsOf(zhCommon, zhCloud),
  "zh-TW": wordsOf(zhTwCommon, zhTwCloud),
  en: wordsOf(enCommon, enCloud),
  ja: wordsOf(jaCommon, jaCloud),
  ko: wordsOf(koCommon, koCloud),
};

/**
 * Adds a downstream cloud's own words to the catalog, in each language it has them: a key it names again takes its
 * words (so adding the same words twice changes nothing), and `tr` reads them as the catalog's own. Called as a
 * downstream cloud's modules load, before any request is answered.
 */
export function extendCatalog(extra: Partial<Record<Lang, Words>>): void {
  for (const lang of LANGS) addWords(CATALOG[lang], extra[lang]);
}

export function isLang(v: unknown): v is Lang {
  return typeof v === "string" && (LANGS as readonly string[]).includes(v);
}

export function htmlLang(lang: Lang): string {
  return lang === "zh" ? "zh-CN" : lang;
}

export function legalPrefix(lang: Lang): string {
  return lang === "zh" || lang === "zh-TW" ? "" : "en/";
}

/** Traditional Chinese for zh-Hant/TW/HK/MO, Simplified Chinese for other Chinese or empty, Japanese for ja, Korean for ko, English for any other. */
export function langOf(locale: string | undefined | null): Lang {
  const l = (locale ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (!l) return "zh";
  if (l.startsWith("zh-hans")) return "zh";
  if (l.startsWith("zh-hant") || l === "zh-tw" || l === "zh-hk" || l === "zh-mo" || l.startsWith("zh-tw-") || l.startsWith("zh-hk-") || l.startsWith("zh-mo-")) return "zh-TW";
  if (l.startsWith("zh")) return "zh";
  if (l === "ja" || l.startsWith("ja-")) return "ja";
  if (l === "ko" || l.startsWith("ko-")) return "ko";
  return "en";
}

/** The language a request is answered in: its `?lang=`, else its Accept-Language (the first named; `*` names none). */
export function requestLang(request: Request): Lang {
  const asked = new URL(request.url).searchParams.get("lang");
  const accepted = request.headers.get("accept-language")?.split(/[,;]/)[0]?.trim();
  return langOf(asked || (accepted === "*" ? "" : accepted));
}

type Args = Record<string, string | number>;

let product: Product = STILLFAIL;

/** The cloud this is (its PUBLIC_ORIGIN): its product's name in its words (client/i18n/brand.ts; monoid's says monoid).
 * Told as the Worker answers and as an object whose words go out starts. */
export function setCloud(origin: string | undefined): void {
  product = productOf(origin ?? "");
}

/** The product this cloud answers as: the one of the origin being answered (here.ts, a guest's: guests.ts), else its own. */
export function cloudProduct(): Product {
  return productHere() ?? product;
}

/** The words for `key` in a language, with `args` put in for `{name}`; `n` chooses between `one` and `other`. */
export function tr(language: Lang, key: string, args?: Args): string {
  return trOf(cloudProduct(), language, key, args);
}

/** `tr`, naming `product` whichever cloud this is. */
export function trOf(product: Product, language: Lang, key: string, args?: Args): string {
  const fallback = language === "ja" || language === "ko" ? (CATALOG.en[key] ?? CATALOG.zh[key]) : CATALOG.zh[key];
  const found = CATALOG[language][key] ?? fallback;
  let text: string;
  if (found === undefined) text = key;
  else if (typeof found === "string") text = found;
  else text = (args && Number(args.n) === 1 ? found.one : undefined) ?? found.other;
  text = branded(text, product);
  if (!args) return text;
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in args ? String(args[name]) : all));
}

/**
 * JavaScript for the words for `key` in the language of the browser it runs in (`navigator.language`, Chinese when it
 * says none), `{name}`s put in from the JavaScript expressions in `args`: for scripts served as they are, to anyone.
 */
export function browserWords(key: string, args: Record<string, string> = {}): string {
  const said = (language: Lang) =>
    tr(language, key)
      .split(/\{(\w+)\}/)
      .map((part, i) => (i % 2 ? (part in args ? `(${args[part]})` : JSON.stringify(`{${part}}`)) : JSON.stringify(part)))
      .filter((part) => part !== '""')
      .join(" + ") || '""';
  return `((function(l){l=(l||"zh").toLowerCase();return /^zh[-_](tw|hk|mo|hant)/i.test(l)?${said("zh-TW")}:/^zh/.test(l)?${said("zh")}:/^ja/.test(l)?${said("ja")}:/^ko/.test(l)?${said("ko")}:${said("en")}})(navigator.language))`;
}

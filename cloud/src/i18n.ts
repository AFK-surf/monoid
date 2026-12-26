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
type Words = Record<string, string | { one?: string; other: string }>;

const CATALOG: Record<Lang, Words> = {
  zh: { ...zhCommon, ...zhCloud } as Words,
  "zh-TW": { ...zhTwCommon, ...zhTwCloud } as Words,
  en: { ...enCommon, ...enCloud } as Words,
  ja: { ...jaCommon, ...jaCloud } as Words,
  ko: { ...koCommon, ...koCloud } as Words,
};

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
  if (/^zh-hans(-|$)/.test(l)) return "zh";
  if (/^zh-(hant|tw|hk|mo)(-|$)/.test(l)) return "zh-TW";
  if (/^zh(-|$)/.test(l)) return "zh";
  if (/^ja(-|$)/.test(l)) return "ja";
  if (/^ko(-|$)/.test(l)) return "ko";
  return "en";
}

const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

function parseAcceptLanguage(header: string | null): string {
  if (!header) return "";
  let bestTag = "";
  let bestQ = 0;
  for (const raw of header.split(",")) {
    const parts = raw.split(";").map((part) => part.trim());
    const tag = parts[0];
    if (!tag || tag === "*") continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i]!;
      if (!param) continue;
      const match = /^q\s*=\s*(.+)$/i.exec(param);
      if (!match) continue;
      const rawQ = match[1]!.trim();
      if (!QVALUE.test(rawQ)) {
        valid = false;
        break;
      }
      q = Number(rawQ);
    }
    if (!valid || q <= 0) continue;
    if (q > bestQ) {
      bestQ = q;
      bestTag = tag;
    }
  }
  return bestTag;
}

/** The language a request is answered in: its `?lang=`, else its highest-weighted Accept-Language (`*` and `q=0` name none). */
export function requestLang(request: Request): Lang {
  const asked = new URL(request.url).searchParams.get("lang")?.trim();
  if (asked) return langOf(asked);
  return langOf(parseAcceptLanguage(request.headers.get("accept-language")));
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

const wordOf = (words: Words, key: string): Words[string] | undefined => (Object.hasOwn(words, key) ? words[key] : undefined);

/** `tr`, naming `product` whichever cloud this is. */
export function trOf(product: Product, language: Lang, key: string, args?: Args): string {
  const fallback = language === "ja" || language === "ko" ? (wordOf(CATALOG.en, key) ?? wordOf(CATALOG.zh, key)) : wordOf(CATALOG.zh, key);
  const found = wordOf(CATALOG[language], key) ?? fallback;
  let text: string;
  if (found === undefined) text = key;
  else if (typeof found === "string") text = found;
  else text = (args && Object.hasOwn(args, "n") && Number(args.n) === 1 ? found.one : undefined) ?? found.other;
  text = branded(text, product);
  if (!args) return text;
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (Object.hasOwn(args, name) ? String(args[name]) : all));
}

/**
 * JavaScript for the words for `key` in the language of the browser it runs in (`navigator.language`, Chinese when it
 * says none), `{name}`s put in from the JavaScript expressions in `args`: for scripts served as they are, to anyone.
 */
export function browserWords(key: string, args: Record<string, string> = {}): string {
  const said = (language: Lang) =>
    tr(language, key)
      .split(/\{(\w+)\}/)
      .map((part, i) => (i % 2 ? (Object.hasOwn(args, part) ? `(${args[part]})` : JSON.stringify(`{${part}}`)) : JSON.stringify(part)))
      .filter((part) => part !== '""')
      .join(" + ") || '""';
  return `((function(l){l=(l||"").trim().toLowerCase().replace(/_/g,"-")||"zh";return /^zh-hans(?:-|$)/.test(l)?${said("zh")}:/^zh-(?:tw|hk|mo|hant)(?:-|$)/.test(l)?${said("zh-TW")}:/^zh(?:-|$)/.test(l)?${said("zh")}:/^ja(?:-|$)/.test(l)?${said("ja")}:/^ko(?:-|$)/.test(l)?${said("ko")}:${said("en")}})(navigator.language))`;
}

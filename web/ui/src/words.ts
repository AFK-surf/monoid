// The words people read, in their language: the catalog the core and the Android app read too
// (client/i18n/catalog/<lang>/*.json; client/i18n/src/lib.rs says how), as much of it as the page that draws gives
// (`addWords`), in the language it says (`setLang`). The browser's until then: the share page follows nothing else; the
// app follows its preferences (web/src/i18n.ts). `t` reads it as it is now: the page's root is drawn again, whole, when it
// changes (I18nRoot).

export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
export type Lang = (typeof LANGS)[number];
export type Words = Record<string, string | { one?: string; other: string }>;

const emptyWords = (): Words => Object.create(null) as Words;
const CATALOG: Record<Lang, Words> = { zh: emptyWords(), "zh-TW": emptyWords(), en: emptyWords(), ja: emptyWords(), ko: emptyWords() };

export function isLang(v: unknown): v is Lang {
  return typeof v === "string" && (LANGS as readonly string[]).includes(v);
}

/** Words to say things with, each language's, added to those already given. */
export function addWords(words: Partial<Record<Lang, Words>>): void {
  for (const l of LANGS) {
    if (!Object.hasOwn(words, l)) continue;
    const part = words[l];
    if (part && typeof part === "object" && !Array.isArray(part)) Object.assign(CATALOG[l], part);
  }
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

/** The browser's language. */
export function browserLocale(): string {
  return typeof navigator === "undefined" ? "" : navigator.language ?? "";
}

const browser = () => langOf(browserLocale());
let source: { now(): Lang; use(): Lang } = { now: browser, use: browser };

/** Where the language comes from: `now` reads it, `use` (a hook) reads it and redraws when it changes. */
export function setLang(from: { now(): Lang; use(): Lang }): void {
  source = from;
}

/** The language things are said in now. */
export function lang(): Lang {
  return source.now();
}

/** The language, redrawn when it changes. */
export function useLang(): Lang {
  return source.use();
}

type Args = Record<string, string | number>;

let said: (text: string) => string = (text) => text;

/** Transforms catalog text before `{name}` arguments are substituted (e.g. another product's name for still.fail's):
 * what is put in for them (an email at still.fail, say) is left as it is. */
export function setSaid(fn: (text: string) => string): void {
  said = fn;
}

const wordOf = (bucket: Words, key: string): Words[string] | undefined =>
  Object.hasOwn(bucket, key) ? bucket[key] : undefined;

/** The words for `key` in a language, with `args` put in for `{name}`; `n` chooses between `one` and `other`. */
export function tr(language: Lang, key: string, args?: Args): string {
  const bucket = isLang(language) ? CATALOG[language] : undefined;
  const fallback = language === "ja" || language === "ko"
    ? (wordOf(CATALOG.en, key) ?? wordOf(CATALOG.zh, key))
    : wordOf(CATALOG.zh, key);
  const found = (bucket ? wordOf(bucket, key) : undefined) ?? fallback;
  let text: string;
  if (typeof found === "string") text = said(found);
  else if (found !== undefined && typeof found === "object" && found !== null && typeof found.other === "string") {
    const one = args && Object.hasOwn(args, "n") && Number(args.n) === 1 && typeof found.one === "string" ? found.one : undefined;
    text = said(one ?? found.other);
  } else text = key;
  if (!args) return text;
  return text.replace(/\{(\w+)\}/g, (all, name: string) =>
    Object.hasOwn(args, name) && args[name] !== undefined ? String(args[name]) : all,
  );
}

/** The words for `key` in the language now. */
export function t(key: string, args?: Args): string {
  return tr(lang(), key, args);
}

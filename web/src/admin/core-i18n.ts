// The operator's console's stand-in for the core's words (client/core-ts/src/i18n.ts, which takes the whole catalog in,
// every language, and lang.ts, the base's): the console's build puts this in place of both (web/admin-build.ts), so
// what it runs of the core (views/admin*.ts, format.ts, error.ts) says its words from the pages' one table
// (@stillfail/ui/i18n.ts, where words.ts gives the console's words, one language's at a time, and src/i18n.ts says
// them in the language the prefs say, as this origin's product: channel.ts `sayProduct`).
import * as brand from "../../../client/core-ts/src/brand.ts";
import { addWords, isLang, lang, langOf, LANGS, tr as said, type Lang, type Words } from "@stillfail/ui/i18n.ts";

export { isLang, LANGS, type Lang };
export type Args = Record<string, unknown>;

// (the core is told its cloud as it starts, core.ts: here, this page's origin; the views name it so)
if (typeof location !== "undefined") brand.setCloud(location.origin);

/** The pages' arguments as they take them: a number or a text. */
const shown = (args?: Args) => (args ? Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "number" ? v : String(v)])) : undefined);

/** The words for `key` in `language`, as the pages say them. */
export const tr = (language: Lang, key: string, args?: Args): string => said(language, key, shown(args));
/** The words for `key` in the language now (the pages'). */
export const t = (key: string, args?: Args): string => said(lang(), key, shown(args));
/** The language the core's words are said in: the pages'. */
export const current = (): Lang => lang();
/** (the pages' language follows the prefs: src/i18n.ts) */
export const setCurrent = (_lang: Lang): void => {};
export const follows = (): boolean => true;
export const holdLanguage = (): void => {};
export const fromLocale = (locale: string): Lang => langOf(locale);
/** Words given to the core are the pages' too. */
export const words = (more: Partial<Record<Lang, Words>>): void => addWords(more);
/** (how a word is said is the pages': src/i18n.ts `setSaid`) */
export const saidBy = (_by: (text: string) => string): void => {};
/** Whether `language` has `key` itself (the console's words are given whole for each language: words.ts). */
export const has = (language: Lang, key: string): boolean => said(language, key) !== key;

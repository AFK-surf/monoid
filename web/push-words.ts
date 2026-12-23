// The words a service worker needs to say a push in its reader's language (web/src/push-notice.ts), one file a language
// at /push-words/<lang>.json: every key of `station.json` and `station.refused.json` (what a station's code names) and the
// cloud's notice words, each as the language says it (Japanese and Korean falling back as every reader's catalog does).
// Built beside the app, never kept in git; the dev server answers the same.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGS, said, type Lang } from "./admin-build.ts";

const catalogDir = fileURLToPath(new URL("../client/i18n/catalog", import.meta.url));
/** The cloud's words a push is wrapped in and plain text names its links, pictures and files by. */
const CLOUD = ["cloud.notice.block", "cloud.notice.failed", "cloud.notice.plain.link", "cloud.notice.plain.image", "cloud.notice.plain.file"];

/** The words of `lang` a push is said from (`dir`: another checkout's catalog, as the iOS extension's generator reads a copy). */
export function pushWords(lang: Lang, dir = catalogDir): Record<string, unknown> {
  const part = (l: string, file: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, l, file), "utf8"));
  const of = (l: Lang) => ({ ...part(l, "station.json"), ...part(l, "station.refused.json"), ...part(l, "cloud.json") });
  const all = Object.fromEntries(LANGS.map((l) => [l, of(l)])) as Record<Lang, Record<string, unknown>>;
  const keys = [...Object.keys(part("en", "station.json")), ...Object.keys(part("en", "station.refused.json")), ...CLOUD];
  return Object.fromEntries([...new Set(keys)].sort().map((key) => [key, said(all, lang, key)]));
}

/** `lang` of a request path `/push-words/<lang>.json`, or undefined. */
export function pushWordsLang(path: string): Lang | undefined {
  const m = /^\/push-words\/([A-Za-z-]+)\.json$/.exec(path);
  return m && (LANGS as readonly string[]).includes(m[1]!) ? (m[1] as Lang) : undefined;
}

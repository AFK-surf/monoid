// What an operator console's build needs to load only the words it uses: the catalogs by language, a word with the
// catalog's fallback applied, and the keys or key prefixes its modules say. The build's own plugin lives beside it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
export type Lang = (typeof LANGS)[number];
type Words = Record<string, unknown>;

/** Read the base first. Later catalogs override earlier ones and can omit a language. */
export function catalog(lang: Lang, dir = here("../client/i18n/catalog"), extraDirs: readonly string[] = []): Words {
  const out: Words = {};
  for (const root of [dir, ...extraDirs]) {
    const folder = join(root, lang);
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((f) => f.endsWith(".json")).sort()) {
      Object.assign(out, JSON.parse(readFileSync(join(folder, file), "utf8")) as Words);
    }
  }
  return out;
}

/** What `lang` says for `key`, as @stillfail/ui/i18n.ts and the core's lang.ts fall back: Japanese and Korean to
 * English, then Chinese; the others to Chinese. */
export function said(all: Record<Lang, Words>, lang: Lang, key: string): unknown {
  return all[lang][key] ?? (lang === "ja" || lang === "ko" ? (all.en[key] ?? all.zh[key]) : all.zh[key]);
}

/** A catalog key, or a key's start (ending in "."), as a string in code: after a quote or a backtick. */
const TOKEN = /["'`]([a-z][a-z0-9-]*(?:\.[A-Za-z0-9_-]+)+\.?)/g;

/** The keys of `keys` that `code` says, by name or by a start of theirs of two parts or more (`a.b.`). */
export function keysIn(codes: Iterable<string>, keys: readonly string[]): Set<string> {
  const known = new Set(keys);
  const found = new Set<string>();
  const prefixes = new Set<string>();
  for (const code of codes) {
    for (const match of code.matchAll(TOKEN)) {
      const token = match[1]!;
      if (token.endsWith(".")) {
        if (token.split(".").length > 2) prefixes.add(token);
      } else if (known.has(token)) found.add(token);
    }
  }
  if (prefixes.size) for (const key of keys) for (const p of prefixes) if (key.startsWith(p)) { found.add(key); break; }
  return found;
}

// The console keeps its own preferences and loads only the words it uses. Find each key or prefix
// in the modules in its build, and emit one table per language with catalog fallback applied.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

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
      const path = join(folder, file);
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`catalog ${path} must be a JSON object`);
      }
      Object.assign(out, parsed as Words);
    }
  }
  return out;
}

function ownWord(words: Words | undefined, key: string): unknown {
  return words && Object.hasOwn(words, key) ? words[key] : undefined;
}

function langTable(all: Record<Lang, Words>, lang: Lang): Words | undefined {
  return Object.hasOwn(all, lang) ? all[lang] : undefined;
}

/** What `lang` says for `key`, as @stillfail/ui/i18n.ts and the core's lang.ts fall back: Japanese and Korean to
 * English, then Chinese; the others to Chinese. */
export function said(all: Record<Lang, Words>, lang: Lang, key: string): unknown {
  return (
    ownWord(langTable(all, lang), key) ??
    (lang === "ja" || lang === "ko"
      ? (ownWord(langTable(all, "en"), key) ?? ownWord(langTable(all, "zh"), key))
      : ownWord(langTable(all, "zh"), key))
  );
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

const VIRTUAL = "virtual:admin-words/";

const MARK = "__STILLFAIL_ADMIN_WORDS__";

function isSourceModule(id: string): boolean {
  if (id.startsWith("\0")) return false;
  const file = id.split("?")[0]!;
  return !file.endsWith(".json") && !file.endsWith(".css") && !file.endsWith(".css.ts");
}

/** The console's words, and its stand-ins for what would start a core. */
export function adminPlugins(options?: { extraCatalogDirs?: readonly string[] }): Plugin[] {
  const prefs = here("src/prefs.ts");
  const adminPrefs = here("src/admin/prefs.ts");
  const codes = new Map<string, string>();
  let all: Record<Lang, Words> | null = null;
  const catalogs = () => (all ??= Object.fromEntries(LANGS.map((l) => [l, catalog(l, undefined, options?.extraCatalogDirs)])) as Record<Lang, Words>);
  const everyKey = () => [...new Set(LANGS.flatMap((l) => Object.keys(catalogs()[l])))];
  let serving = false;
  return [
    {
      name: "stillfail-admin-prefs",
      enforce: "pre",
      async resolveId(source, importer, options) {
        if (!importer || importer.split("?")[0] === adminPrefs) return null;
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        const id = resolved?.id.split("?")[0];
        return id === prefs ? adminPrefs : null;
      },
    },
    {
      name: "stillfail-admin-words",
      configResolved(config) {
        serving = config.command === "serve";
      },
      buildStart() {
        codes.clear();
        all = null;
      },
      resolveId(source) {
        return source.startsWith(VIRTUAL) ? `\0${source}` : null;
      },
      load(id) {
        if (!id.startsWith(`\0${VIRTUAL}`)) return null;
        const lang = id.slice(VIRTUAL.length + 1).split("?")[0] as Lang;
        if (!(LANGS as readonly string[]).includes(lang)) throw new Error(`no such language: ${lang}`);
        // (served for development: every word, as nothing is bundled to look in)
        if (serving) {
          const words = catalogs();
          return `export default ${JSON.stringify(Object.fromEntries(everyKey().map((k) => [k, said(words, lang, k)])))};`;
        }
        return `export default "${MARK}:${lang}";`;
      },
      transform: {
        order: "post",
        handler(code, id) {
          if (isSourceModule(id)) codes.set(id, code);
          return null;
        },
      },
      renderChunk(code) {
        if (!code.includes(MARK)) return null;
        const words = catalogs();
        const sources: string[] = [];
        if (typeof this?.getModuleIds === "function") {
          for (const id of this.getModuleIds()) {
            if (!isSourceModule(id)) continue;
            const src = codes.get(id) ?? this.getModuleInfo?.(id)?.code;
            if (typeof src === "string") sources.push(src);
          }
        } else {
          for (const src of codes.values()) sources.push(src);
        }
        const keys = [...keysIn(sources, everyKey())].sort();
        const replaced = code.replace(new RegExp(`(["'\`])${MARK}:([A-Za-z-]+)\\1`, "g"), (full, _q, lang: string) => {
          if (!(LANGS as readonly string[]).includes(lang)) return full;
          const out: Words = {};
          for (const k of keys) {
            const v = said(words, lang as Lang, k);
            if (v !== undefined) out[k] = v;
          }
          return `JSON.parse(${JSON.stringify(JSON.stringify(out))})`;
        });
        return replaced === code ? null : replaced;
      },
    },
  ];
}

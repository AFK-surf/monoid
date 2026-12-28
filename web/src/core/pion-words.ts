// Prefetch the browser locale's catalog during worker boot; fall back to on-demand fetch if the core selects another language. The Wasm instance keeps the decoded tables.
import { fetchWithProgress, retryBoot, retryUrl, type RetryBootOptions } from "../app/boot-fetch.ts";

interface WordOptions {
  fetch?: typeof globalThis.fetch;
  retry?: RetryBootOptions;
  hashes?: Record<string, string>;
}

/** Map a browser locale tag to a core catalog language, matching `prefs.pion` `from_locale_lang` (empty skips prefetch). */
export function coreWordLang(locale: string): string {
  const l = locale.trim().toLowerCase().replaceAll("_", "-");
  if (!l) return "";
  if (l.startsWith("zh-hans")) return "zh";
  if (
    l.startsWith("zh-hant")
    || l === "zh-tw" || l === "zh-hk" || l === "zh-mo"
    || l.startsWith("zh-tw-") || l.startsWith("zh-hk-") || l.startsWith("zh-mo-")
  ) return "zh-TW";
  if (l.startsWith("zh")) return "zh";
  if (l === "ja" || l.startsWith("ja-")) return "ja";
  if (l === "ko" || l.startsWith("ko-")) return "ko";
  return "en";
}

/** Start fetching the locale's catalog in parallel with Wasm load; return a single-use consumer with on-demand fallback. */
export function prefetchCoreWords(
  wasmUrl: string,
  locale: string | undefined,
  options: WordOptions = {},
): (lang: string) => Promise<Uint8Array> {
  const prefetched = new Map<string, Promise<Uint8Array>>();
  const lang = locale ? coreWordLang(locale) : "";
  if (lang && (!options.hashes || Boolean(options.hashes[`core-words-${lang}.txt`]))) {
    const p = loadCoreWords(wasmUrl, lang, options);
    prefetched.set(lang, p);
    void p.catch(() => {
      if (prefetched.get(lang) === p) prefetched.delete(lang);
    });
  }
  return (requested: string) => {
    const hit = prefetched.get(requested);
    if (hit) {
      prefetched.delete(requested);
      return hit;
    }
    return loadCoreWords(wasmUrl, requested, options);
  };
}

/** Strip the language and row count. Check the record boundaries before Pion reads the packed fields. */
export function coreWordRows(bytes: Uint8Array, lang: string): Uint8Array {
  const end = bytes.indexOf(10);
  const head = new TextDecoder().decode(bytes.subarray(0, end));
  const count = Number(head.slice(lang.length + 1));
  if (end < 0 || head !== `${lang} ${count}` || !Number.isSafeInteger(count) || count <= 0) {
    throw new Error(`Invalid core catalog header for ${lang}`);
  }
  const rows = bytes.subarray(end + 1);
  let at = 0;
  for (let i = 0; i < count; i++) {
    const key = rows.indexOf(31, at + 1);
    const value = rows.indexOf(31, key + 1);
    if (rows[at] !== 30 || key <= at + 1 || value < 0) throw new Error(`Invalid core catalog row for ${lang}`);
    at = value + 1;
  }
  if (at !== rows.length) throw new Error(`Invalid core catalog length for ${lang}`);
  return rows;
}

/** The page needs the files of one build. Starting another core with the same URLs cannot repair a stale page. */
export class CoreWordsError extends Error {}

export async function loadCoreWords(wasmUrl: string, lang: string, options: WordOptions = {}): Promise<Uint8Array> {
  try {
    return await fetchCoreWords(wasmUrl, lang, options);
  } catch (cause) {
    throw new CoreWordsError(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

async function fetchCoreWords(wasmUrl: string, lang: string, options: WordOptions): Promise<Uint8Array> {
  if (!/^(zh|zh-TW|en|ja|ko)$/.test(lang)) throw new Error("Unknown core catalog language");
  const core = new URL(wasmUrl, globalThis.location?.href);
  const file = `core-words-${lang}.txt`;
  const url = new URL(file, core);
  const version = core.searchParams.get("b");
  if (version) url.searchParams.set("b", version);
  const hash = options.hashes?.[file];
  if (options.hashes) {
    if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Missing hash for ${file}`);
    url.searchParams.set("h", hash);
  }
  return retryBoot(async attempt => {
    const response = await fetchWithProgress(retryUrl(url.href, attempt), options.fetch ? { fetch: options.fetch } : {});
    const bytes = await response.arrayBuffer();
    if (hash) {
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
      if (actual !== hash) throw new Error(`Wrong hash for ${file}`);
    }
    return coreWordRows(new Uint8Array(bytes), lang);
  }, options.retry);
}

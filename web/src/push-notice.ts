// A push's words said in the reader's language from the station's code it carries (cloud/src/push.ts `withCode`), as
// still.fail cloud says the text it sends beside the code (cloud/src/noticeText.ts `noticeBody`): the service worker's
// end of the rule the client core (pion/client-core views `push_notice_body`) holds too, both to the vectors in
// client/i18n/push-notice-vectors.json. Pure: no DOM, no storage, no clock. `words` is the catalog of the reader's
// language the worker fetched (`/push-words/<lang>.json`: every station key and the cloud's notice words).
import { plainText } from "../../shared/plain.ts";
import { branded, productOf } from "../../client/i18n/brand.ts";

/** A catalog's words: one text, or the `one` and `other` forms of a plural (chosen by `n`). */
export type PushWords = Record<string, string | { one?: string | undefined; other: string }>;

/** The cloud's own words a push is wrapped in: a catalog without one of them, as text, cannot say a notice. */
const WRAPPER_KEYS = ["cloud.notice.block", "cloud.notice.failed", "cloud.notice.plain.link", "cloud.notice.plain.image", "cloud.notice.plain.file"];

/** Whether `words` holds every wrapper word as a text that says something (an answer cut short or of another shape does not). */
export function pushWordsComplete(words: unknown): words is PushWords {
  if (words === null || typeof words !== "object" || Array.isArray(words)) return false;
  const found = words as Record<string, unknown>;
  return WRAPPER_KEYS.every((key) => Object.hasOwn(found, key) && typeof found[key] === "string" && found[key].trim() !== "");
}

const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
/** How long a notification's text may be, in characters (cloud/src/noticeText.ts MAX_TEXT). */
const MAX_TEXT = 140;

type Arg = string | number | { list: string[] } | Code;
type Code = { key: string; args?: Record<string, Arg> };
type WordEntry = string | { one?: string | undefined; other: string };

function ownWord(words: PushWords, key: string): WordEntry | undefined {
  if (!Object.hasOwn(words, key)) return undefined;
  const found: unknown = words[key];
  if (typeof found === "string") return found;
  if (found === null || typeof found !== "object" || Array.isArray(found)) return undefined;
  const plural = found as Record<string, unknown>;
  if (!Object.hasOwn(plural, "other") || typeof plural.other !== "string") return undefined;
  if (Object.hasOwn(plural, "one") && plural.one !== undefined && typeof plural.one !== "string") return undefined;
  return plural as { one?: string | undefined; other: string };
}

/** The words for `key`, `{names}` filled once; its `{one}` form where `n` is 1. Unbranded unless `origin` is named. */
function tr(words: PushWords, key: string, args?: Record<string, string>, origin?: string): string {
  const found = ownWord(words, key);
  let text = key;
  if (typeof found === "string") text = found;
  else if (found) text = (args && Object.hasOwn(args, "n") && String(args.n).trim() === "1" ? found.one : undefined) ?? found.other;
  if (origin !== undefined) text = branded(text, productOf(origin));
  return args ? text.replace(/\{(\w+)\}/g, (all, name: string) => (Object.hasOwn(args, name) ? args[name]! : all)) : text;
}

/** The `{names}` the words of `key` take, each once, sorted: none where the catalog lacks it. */
function names(words: PushWords, key: string): string[] | undefined {
  const found = ownWord(words, key);
  if (found === undefined) return undefined;
  const texts = typeof found === "string" ? [found] : typeof found.one === "string" ? [found.one, found.other] : [found.other];
  return [...new Set(texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!)))].sort();
}

/** Whether `c` is a code of the catalog a push carries: only `key` and `args`, the key one the catalog says, its args
 * named exactly as its words name them, their values text, numbers, lists of text or codes of the same. */
function valid(words: PushWords, c: unknown, depth: number): c is Code {
  if (depth > 4 || c === null || typeof c !== "object" || Array.isArray(c)) return false;
  const code = c as Record<string, unknown>;
  if (Object.keys(code).some((m) => m !== "key" && m !== "args")) return false;
  if (typeof code.key !== "string" || !KEY.test(code.key)) return false;
  const want = names(words, code.key);
  if (want === undefined) return false;
  if (code.args === undefined) return want.length === 0;
  if (code.args === null || typeof code.args !== "object" || Array.isArray(code.args)) return false;
  const given = Object.entries(code.args as Record<string, unknown>);
  if (given.length === 0 || given.length !== want.length || !want.every((n) => given.some(([g]) => g === n))) return false;
  return given.every(([, v]) => argValid(words, v, depth + 1));
}

function argValid(words: PushWords, v: unknown, depth: number): boolean {
  if (typeof v === "string") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  if (Object.hasOwn(v, "list")) {
    const list = (v as { list: unknown }).list;
    if (Object.keys(v).length !== 1 || !Array.isArray(list) || !list.every((s) => typeof s === "string")) return false;
    return list.length <= 1 || typeof ownWord(words, "station.list.separator") === "string";
  }
  return valid(words, v, depth);
}

/** What the code says: its values first (a nested code said, a list joined, a number as text), then its words. */
function said(words: PushWords, c: Code, origin: string): string {
  const args = Object.create(null) as Record<string, string>;
  for (const [name, v] of Object.entries(c.args ?? {})) {
    args[name] =
      typeof v === "string" ? v
      : typeof v === "number" ? String(v)
      : Object.hasOwn(v, "list") ? (v as { list: string[] }).list.join(tr(words, "station.list.separator", undefined, origin))
      : said(words, v as Code, origin);
  }
  return tr(words, c.key, Object.keys(args).length > 0 ? args : undefined, origin);
}

/** One line, whitespace collapsed, at most MAX_TEXT characters (an ellipsis ending one cut short): noticeText.ts `line`. */
function line(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length <= MAX_TEXT ? chars.join("") : chars.slice(0, MAX_TEXT - 1).join("").trimEnd() + "…";
}

/**
 * A notification's words for a push of `kind` carrying `codeText` (the code's JSON), said from `words` (the catalog of
 * `lang`) as the product whose cloud is at `origin` says them; null where it cannot be said (not a `block` or `failed`,
 * not a valid code of the catalog, nothing left): the notification then shows the text the cloud sent.
 */
export function pushBody(kind: string, codeText: string, words: PushWords, lang: string, origin: string): string | null {
  if (kind !== "block" && kind !== "failed") return null;
  // (never the key itself shown for a word the catalog lacks)
  if (!pushWordsComplete(words)) return null;
  let code: unknown;
  try {
    code = JSON.parse(codeText);
  } catch {
    return null;
  }
  if (!valid(words, code, 1)) return null;
  const all = said(words, code, origin);
  // (what a failure means comes first; what it quotes of what failed follows, for the chat)
  const text = plainText(kind === "failed" ? all.split("\n\n")[0]!.trim() : all, {
    link: tr(words, "cloud.notice.plain.link"),
    image: tr(words, "cloud.notice.plain.image"),
    file: tr(words, "cloud.notice.plain.file"),
  });
  const out = line(tr(words, kind === "block" ? "cloud.notice.block" : "cloud.notice.failed", { text }));
  return out === "" ? null : out;
}

/** The catalog language a locale is read in (cloud/src/i18n.ts `langOf`, the same rule): zh, zh-TW, en, ja or ko. */
export function langOf(locale: string | undefined | null): "zh" | "zh-TW" | "en" | "ja" | "ko" {
  const l = (locale ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (!l) return "zh";
  if (l === "zh-hans" || l.startsWith("zh-hans-")) return "zh";
  if (
    l === "zh-hant" || l.startsWith("zh-hant-") ||
    l === "zh-tw" || l === "zh-hk" || l === "zh-mo" ||
    l.startsWith("zh-tw-") || l.startsWith("zh-hk-") || l.startsWith("zh-mo-")
  ) return "zh-TW";
  if (l === "zh" || l.startsWith("zh-")) return "zh";
  if (l === "ja" || l.startsWith("ja-")) return "ja";
  if (l === "ko" || l.startsWith("ko-")) return "ko";
  return "en";
}

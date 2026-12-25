// What a notification says ( table), apart from push.ts so the tests can load it outside
// Workers.
import { plainText } from "../../shared/plain.ts";
import { tr, type Lang } from "./i18n.ts";

/** Maximum number of code points in a notification line, including the ellipsis. */
const MAX_TEXT = 140;
let graphemes: Intl.Segmenter | undefined;

/** Collapse whitespace and shorten the line at a grapheme boundary. */
export function line(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (value.length <= MAX_TEXT) return value;

  let units = 0;
  let points = 0;
  for (const point of value) {
    units += point.length;
    if (++points === MAX_TEXT) break;
  }
  if (units === value.length) return value;

  // The last code point needs to make way for the ellipsis. Its cluster may extend past the prefix.
  const prefix = value.slice(0, units);
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let cut = 0;
  for (const { index } of graphemes.segment(prefix)) {
    if (index > 0 && prefix[index - 1] !== " ") cut = index;
  }
  return prefix.slice(0, cut) + "…";
}

/** A notification's text, by its kind ( table), in the language of the device it goes to: what was said as plain
 * words, Markdown's marks out, as a chat's row shows it (client/core-ts/src/plain.ts). */
export function noticeBody(kind: string, said: string, by?: string, lang: Lang = "zh", words?: string): string {
  // (a newcomer's device to let in, or someone there to let it in: `said` the person's name, in the words given)
  if (kind === "approve" && words) return line(tr(lang, words, { name: said }));
  const text = plainText(said, { link: tr(lang, "cloud.notice.plain.link"), image: tr(lang, "cloud.notice.plain.image"), file: tr(lang, "cloud.notice.plain.file") });
  if (kind === "block") return line(tr(lang, "cloud.notice.block", { text }));
  if (kind === "failed") return line(tr(lang, "cloud.notice.failed", { text }));
  if (kind === "billed") return line(tr(lang, "cloud.notice.billed", { runtime: by || "", profile: text }));
  return line(by ? `${by}: ${text}` : text);
}

/**
 * What a device shows of notices, as it says when it registers: which kinds
 * (`wait` covers `block`; `done` is `off`, `away` or `always`; `billed` defaults off), whether what was said (`preview`), and the workspaces
 * it hears nothing of (`muted`; an older app says none).
 */
export type Shows = {
  kinds: { wait: boolean; failed: boolean; done: "off" | "away" | "always"; message: boolean; billed: boolean };
  preview: boolean;
  muted: string[];
  /** Until when (epoch ms) it hears nothing pushed, the person's 临时免打扰; 0 (an older app's) none. */
  dndUntil: number;
  /** Whether a push waits while the person is at a desktop or the web (`push.ts` `quieted`); an older app's true. */
  suppressWhenActive: boolean;
};

/** The kinds that ask something of the person: their notification keeps a slot of its own (`chatTag`), never replaced by a `done` or `message`. */
export const URGENT_KINDS: ReadonlySet<string> = new Set(["wait", "block", "failed", "approve"]);

/**
 * A chat's notification tag for a notice of `kind`: `base` (`<workspace>/<station>/<session>`, as before) for `done`
 * and `message`, `base#urgent` for what asks something, so a later message never replaces a wait or a failure shown.
 * client/core-ts/src/notices.ts and pion/client-core's notices_heard.pion make the same.
 */
export function chatTag(base: string, kind: string): string {
  return URGENT_KINDS.has(kind) ? `${base}#urgent` : base;
}

/** Whether a registration's `kinds` is what a device says: an object (not null, not a list). */
export function kindsOk(k: unknown): k is Record<string, unknown> {
  return !!k && typeof k === "object" && !Array.isArray(k);
}

/**
 * What a registration says the device shows; null when it says nothing (an older app's, with neither `kinds` nor
 * `preview`: every kind, in full). A `preview` said alone (a boolean, whatever it is) is a device that asked for its
 * setting: kinds as defaults, and never a preview it turned off shown for want of the kinds.
 */
export function showsOf(input: Record<string, unknown>): Shows | null {
  if (typeof input.preview !== "boolean") return null;
  const k = input.kinds;
  if (k !== undefined && !kindsOk(k) && input.preview) return null;
  const kinds: Record<string, unknown> = kindsOk(k) ? k : {};
  const flag = (name: string) => kinds[name] !== false;
  const done = kinds.done === "off" || kinds.done === "always" ? kinds.done : "away";
  const muted = Array.isArray(input.muted) ? input.muted.filter((w): w is string => typeof w === "string") : [];
  const dndUntil = typeof input.dndUntil === "number" && Number.isFinite(input.dndUntil) && input.dndUntil > 0 ? Math.floor(input.dndUntil) : 0;
  const suppressWhenActive = input.suppressWhenActive !== false;
  return { kinds: { wait: flag("wait"), failed: flag("failed"), done, message: flag("message"), billed: kinds.billed === true }, preview: input.preview, muted, dndUntil, suppressWhenActive };
}

/**
 * Whether a device shows a notice of `kind` of `workspace` at all: not of a workspace it turned off; a push comes with
 * none of its pages in front, so `done` unless off.
 */
export function shown(shows: Shows | null, kind: string, workspace = ""): boolean {
  if (!shows) return kind !== "billed";
  if (shows.muted.includes(workspace)) return false;
  if (kind === "block" || kind === "wait" || kind === "approve") return shows.kinds.wait;
  if (kind === "failed") return shows.kinds.failed;
  if (kind === "message") return shows.kinds.message;
  if (kind === "billed") return shows.kinds.billed;
  return shows.kinds.done !== "off";
}

/** A notification's text for a device: what was said (noticeBody), or with its preview off only what happened. */
export function noticeBodyFor(shows: Shows | null, kind: string, text: string, by?: string, lang: Lang = "zh", words?: string): string {
  if (!shows || shows.preview) return noticeBody(kind, text, by, lang, words);
  const what = kind === "block" || kind === "wait" || kind === "approve" ? "wait" : kind === "failed" || kind === "message" || kind === "billed" ? kind : "done";
  return tr(lang, `cloud.notice.hidden.${what}`);
}

// The station's own words as a code beside the text it writes in its own language (client/i18n/notice-code.ts says
// what one is and when a client takes it): what a `Said` is made of, what a notice keeps in `entries.notice`, what the
// program asking for words is given back. Its text here is `render` of it, so the two never say different things.
import enStation from "../../../client/i18n/catalog/en/station.json" with { type: "json" };
import enRefused from "../../../client/i18n/catalog/en/station.refused.json" with { type: "json" };
import type { NoticeArg, NoticeCode } from "../../../client/i18n/notice-code.ts";
import { type Lang, Said, stationLang, tr } from "./i18n.ts";
import { KEY, MAX_DEPTH, MAX_TEXT, NESTED, TOP, codesOf } from "../../test/support/ops/notice-code.ts";

export type { NoticeArg, NoticeCode };

/// (with what a request is refused, station.refused.json: a refusal's code is one too)
const EN = { ...enStation, ...enRefused } as Record<string, string | Record<string, string>>;
const rules = codesOf(EN);

/// The `{names}` the en words of `key` take, in their order (a plural's every form), each once.
export const placeholdersOf = (key: string): string[] => rules.placeholdersOf(key);

/// Whether `v` is a code a client takes (test/support/ops/notice-code.ts), by the station catalog's en words.
export const validCode = (v: unknown): v is NoticeCode => rules.validCode(v);

/// The code of `key` with `args`: those its words name, in their order, the rest left out (a value given for one form
/// and not another is never asked of a client).
export function code(key: string, args: Record<string, NoticeArg | undefined> = {}): NoticeCode {
  const named: Record<string, NoticeArg> = {};
  for (const name of placeholdersOf(key)) {
    const v = args[name];
    if (v !== undefined) named[name] = v;
  }
  return Object.keys(named).length === 0 ? { key } : { key, args: named };
}

/// `c` as a notice's whose text begins with "⚠️ ".
export const failedCode = (c: NoticeCode): NoticeCode => ({ ...(c.args ? { key: c.key, args: c.args } : { key: c.key }), failed: true, ...(c.restAt !== undefined ? { restAt: c.restAt } : {}) });

/// `c` as a notice of `text` keeps it: `failed` exactly when `text` begins with "⚠️ " (whoever added it; the program's
/// `notice_code_for`, actor_run_turn.pion, does the same), in the contract's member order.
export const asNotice = (text: string, c: NoticeCode): NoticeCode => ({
  key: c.key,
  ...(c.args !== undefined ? { args: c.args } : {}),
  ...(text.startsWith("⚠️ ") ? { failed: true as const } : {}),
  ...(c.restAt !== undefined ? { restAt: c.restAt } : {}),
});

/// `c` with its text's own words ending at `restAt` (what follows is quoted as it was).
export const restingAt = (c: NoticeCode, restAt: number): NoticeCode => ({ ...c, restAt });

/// A code's words in `lang`: each nested code said first, however deep (one this station made is said whole; one from
/// elsewhere is checked before it is taken, `validCode`), a list joined as the station joins one. A value that is none
/// of a code's is said as nothing, never thrown on.
export function render(c: NoticeCode, lang: Lang = stationLang()): string {
  const args: Record<string, string | number> = {};
  const given = c.args !== null && typeof c.args === "object" ? c.args : {};
  for (const [name, v] of Object.entries(given)) args[name] = argWords(v, lang);
  return tr(lang, c.key, args);
}

function argWords(v: unknown, lang: Lang): string | number {
  if (typeof v === "string" || typeof v === "number") return v;
  if (v === null || typeof v !== "object") return "";
  const list = (v as { list?: unknown }).list;
  if (Array.isArray(list)) return list.filter((s) => typeof s === "string").join(tr(lang, "station.list.separator"));
  return typeof (v as { key?: unknown }).key === "string" ? render(v as NoticeCode, lang) : "";
}

/// Words and their code, as one call makes them.
export type Coded = { text: string; code: NoticeCode };

/// `c`'s words in the station's language, with it.
export const coded = (c: NoticeCode): Coded => ({ text: render(c), code: c });

/// `s` cut to at most `most` UTF-16 units, never inside a surrogate pair (Pion station_ops `utf16_cut`).
export function unitsCut(s: string, most: number): string {
  if (s.length <= most) return s;
  const end = most > 0 && /[\uD800-\uDBFF]/.test(s[most - 1]!) ? most - 1 : most;
  return s.slice(0, end);
}

/// Third-party words as a code's value: at most `MAX_TEXT` UTF-16 units of them (a surrogate pair never cut).
export const quote = (said: string): string => unitsCut(said, MAX_TEXT);

/// An error as a code's reason: a `Said`'s own code, else its words quoted as they are (a platform's, the OS's, a
/// `Said` of no code's from before codes).
export const reasonOf = (error: unknown): NoticeArg =>
  error instanceof Said && error.code !== null ? error.code : quote((error as Error)?.message ?? String(error));

/// What a push keeps of a code and takes of one (the Pion station's `notice_for_push`, readops_chats `notices.pion`, has the
/// same numbers): at most 280 UTF-16 units of a string value (one taken may be 4,000), the first 20 items of a list (100),
/// the code and 3 nested in it, and 2,048 UTF-8 bytes of JSON.
const PUSH_TEXT = 280;
const PUSH_TAKE_TEXT = 4000;
const PUSH_LIST = 20;
const PUSH_TAKE_LIST = 100;
const PUSH_BYTES = 2048;

/// A code as a push carries it (`noticeCode` of a notice sent to the control plane, which checks its shape and size alone and
/// forwards it with the device's language, for the device to say it in its own words from its catalog): only `key` and non-empty `args` (no `failed`; one with a `restAt` has none), each string over 280 units cut to 279 (a surrogate
/// pair never cut) and "…", each list to its first 20, each nested code the same; none (never `null`) for what is not a code
/// of that shape (`validCode` less the catalog: a bad member, a string over 4,000 units, a list over 100,
/// more than 4 codes deep) or whose JSON is over 2,048 bytes. Byte for byte what the Pion station's `notice_for_push` gives.
export function forPush(v: unknown): NoticeCode | undefined {
  const out = pushCode(v, 1);
  return out === undefined || Buffer.byteLength(JSON.stringify(out), "utf8") > PUSH_BYTES ? undefined : out;
}

/// A name a code's values may have (every `{name}` of the catalog is one): never `__proto__`, never an integer-like key a
/// JavaScript object would put first, so a code's members keep the order they were written in.
const PUSH_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/// A string value of a push: its lone surrogates made U+FFFD (as the Pion station reads them, one for one in UTF-16 units),
/// cut at 279 units and "…" when over 280.
const pushed = (raw: string): string => {
  const s = raw.toWellFormed();
  return s.length > PUSH_TEXT ? `${unitsCut(s, PUSH_TEXT - 1)}…` : s;
};

function pushCode(v: unknown, depth: number): NoticeCode | undefined {
  if (depth > MAX_DEPTH || v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  const c = v as Record<string, unknown>;
  if (typeof c.key !== "string" || !KEY.test(c.key)) return undefined;
  if (Object.keys(c).some((m) => !(depth === 1 ? TOP : NESTED).has(m))) return undefined;
  if (c.failed !== undefined && c.failed !== true) return undefined;
  // (a quoted tail a push cannot carry: said without it the words would lose what was quoted, so the code is void whole)
  if (c.restAt !== undefined) return undefined;
  if (c.args === undefined) return { key: c.key };
  if (c.args === null || typeof c.args !== "object" || Array.isArray(c.args)) return undefined;
  const given = Object.entries(c.args);
  if (given.length === 0) return undefined;
  const args: Record<string, NoticeArg> = {};
  for (const [name, a] of given) {
    if (!PUSH_NAME.test(name)) return undefined;
    const kept = pushArg(a, depth + 1);
    if (kept === undefined) return undefined;
    args[name] = kept;
  }
  return { key: c.key, args };
}

function pushArg(v: unknown, depth: number): NoticeArg | undefined {
  if (typeof v === "string") return v.length <= PUSH_TAKE_TEXT ? pushed(v) : undefined;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  if (Object.prototype.hasOwnProperty.call(v, "list")) {
    const list = (v as { list: unknown }).list;
    if (Object.keys(v).length !== 1 || !Array.isArray(list) || list.length > PUSH_TAKE_LIST || !list.every((s) => typeof s === "string" && s.length <= PUSH_TAKE_TEXT)) return undefined;
    return { list: (list as string[]).slice(0, PUSH_LIST).map(pushed) }; // cap: a push says at most 20 items
  }
  return pushCode(v, depth);
}

/// A refusal that may carry a code (`errorCode`, sent beside its text): every refusal class that can reach a device
/// extends it (api/request.ts `Refused`, a part's own), so one answer builder (api/request.ts `thrownAnswer`) finds its
/// code. Its message is always text (what the refusal said before codes); `errorCode` is what a new client says instead.
export class CodedRefusal extends Error {
  readonly errorCode: NoticeCode | undefined;
  constructor(message: string, opts: { errorCode?: NoticeCode } = {}) {
    super(message);
    this.errorCode = opts.errorCode;
  }
}

/// The code a thrown error is said with, when it has one a client takes (`validCode`): a `Said`'s (when it has one), or
/// any error's `errorCode` (a `CodedRefusal`'s). None otherwise: there is no generic code to fall back on.
export function errorCodeOf(error: unknown): NoticeCode | undefined {
  const c = error instanceof Said ? (error.code ?? undefined) : error !== null && typeof error === "object" ? (error as { errorCode?: unknown }).errorCode : undefined;
  return c !== undefined && validCode(c) ? c : undefined;
}

/// The generic refusal of an answer's status, for a refusal no person causes with a current app (a protocol's or the
/// station's own failure): its words stay the telemetry cause. `route`: a 404 that found no route. A 401, 403 or 501
/// has no code (no site makes a generic one; who is refused has the words of its own site).
export function genericCode(status: number, route?: { method: string; path: string }): NoticeCode | undefined {
  if (route !== undefined && status === 404) return code("station.refused.noRoute", { method: route.method, path: route.path });
  if (status < 400 || status === 401 || status === 403 || status === 501) return undefined;
  const name =
    status === 404 || status === 410 ? "notFound"
    : status === 409 || status === 412 ? "conflict"
    : status === 413 ? "tooLarge"
    : status === 408 || status === 429 || status === 503 ? "busy"
    : status >= 500 ? "failed"
    : "badRequest";
  return code(`station.refused.${name}`, { status });
}

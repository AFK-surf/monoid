// A request to the admin API as the station takes it from the mesh (or another door), and its answer.
import type { Viewer } from "../mesh/credential.ts";
import type { Answer as WireAnswer } from "../mesh/wire.ts";
import { type Lang, langOf } from "../ops/i18n.ts";
import { CodedRefusal, type NoticeArg, type NoticeCode, code, errorCodeOf, genericCode, refusalWords, validCode } from "../ops/notice-code.ts";

export type Request = {
  method: string;
  /// After /admin/api, without the query.
  path: string;
  query: [string, string][];
  /// The query as asked (`?…`, or empty): what a preview passes on as it is.
  search?: string;
  headers: Record<string, string>;
  body: Buffer;
  viewer: Viewer;
  lang: Lang;
  /// Read in the background (a part of POST /batch: the history a client brings onto its device): after every other read
  /// waiting, one at a time (read/pool.ts).
  background?: boolean;
  /// The device no longer waits for this request (only reads use it).
  signal?: AbortSignal;
};

/// Its answer, as the mesh's wire writes it (mesh/wire.ts `send`), plus internal admin hints (`noCache`).
export type Answer = WireAnswer & {
  /// Internal hint: when true, `Admin.once()` does not cache this response under `Idempotency-Key`
  /// (e.g. a partial 200 with `infoError` where retrying with the same key must reconcile the side-effect).
  noCache?: boolean;
};

/// The language a core asks in: its `stillfail-lang`; Chinese for a core from before languages.
export function langOfCore(headers: Record<string, string>): Lang {
  const said = Object.entries(headers).find(([k]) => k.toLowerCase() === "stillfail-lang");
  return said ? langOf(said[1]) : "zh";
}

/// admin/mod.rs `percent_decode`: `%xx` a byte, `+` a space, the rest as it is; then UTF-8, lossily.
export function percentDecode(s: string): string {
  const bytes = Buffer.from(s, "utf8");
  const out: number[] = [];
  for (let i = 0; i < bytes.length; ) {
    const hex = bytes.subarray(i + 1, i + 3).toString("latin1");
    if (bytes[i] === 0x25 && /^[0-9a-fA-F]{2}$/.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 3;
    } else {
      out.push(bytes[i] === 0x2b ? 0x20 : bytes[i]);
      i += 1;
    }
  }
  return new TextDecoder("utf-8").decode(Buffer.from(out));
}

/// admin/mod.rs `query_pairs`.
export const queryPairs = (query: string): [string, string][] =>
  query
    .split("&")
    .filter((p) => p !== "")
    .map((p) => {
      const at = p.indexOf("=");
      return at < 0 ? [percentDecode(p), ""] : [percentDecode(p.slice(0, at)), percentDecode(p.slice(at + 1))];
    });

/// The first value of a name, as `Asked::param` has it.
export const param = (r: Request, name: string) => r.query.find(([k]) => k === name)?.[1];

const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" };

/// (`text` as bytes: a read's as the reader gave them, pool.ts `readBytes`)
export const json = (status: number, text: string | Buffer): Answer => ({ status, headers: { ...JSON_HEADERS }, body: typeof text === "string" ? Buffer.from(text) : text });
/// A refusal's answer, `{"error": message}`, with `errorCode` beside it when given one a client takes (plan §8.2: a client
/// from before reads `error` alone; a new one says the code in its own language, `error` its telemetry cause).
export const error = (status: number, message: string, errorCode?: NoticeCode): Answer =>
  json(status, JSON.stringify(errorCode !== undefined && takenCode(errorCode) ? { error: message, errorCode } : { error: message }));

/// Whether a code a site made is one a client takes (`validCode`); one it would not is dropped, its words still sent.
/// Under `STILLFAIL_STRICT_CODES` (tests set it: test/setup-env.mjs) a dropped code is a bug stopped on: a key's
/// argument left out or misnamed, a key not in the catalog. A code from elsewhere is checked before it gets here
/// (`errorCodeOf`), so only this station's own reach it.
function takenCode(c: NoticeCode): boolean {
  if (validCode(c)) return true;
  if (process.env.STILLFAIL_STRICT_CODES === "1") throw new Error(`a refusal's code a client would not take: ${JSON.stringify(c)}`);
  return false;
}

/// A path segment as the pages send it (a + is a +).
export const segment = (s: string) => percentDecode(s.replace(/\+/g, "%2B"));

/// A value answered as JSON.
export const ok = (value: unknown, status = 200) => json(status, JSON.stringify(value));

/// What a request is refused, and with which status (admin/mod.rs `http_error`): every route's, and the stores'
/// readers' (read/views.ts HttpError). Made of a code (`refuse`), its message is the code's words in `opts.lang` and the
/// code goes beside them as `errorCode`; made of words, `opts.errorCode` goes beside them (`genericRefusal`), or none.
export class Refused extends CodedRefusal {
  readonly status: number;
  readonly noCache?: boolean;
  constructor(status: number, message: string | NoticeCode, opts?: { noCache?: boolean; errorCode?: NoticeCode; lang?: Lang }) {
    super(message, opts);
    this.status = status;
    if (opts?.noCache === true) this.noCache = true;
  }
}

/// A refusal a person causes (tier A/B): the words of `key` in the requester's language, `errorCode` its code.
export const refuse = (lang: Lang, status: number, key: string, args: Record<string, NoticeArg | undefined> = {}, opts?: { noCache?: boolean }): Refused =>
  new Refused(status, code(key, args), { ...opts, lang });

/// `refuse` as an answer, for a route that returns its refusal.
export const codedError = (lang: Lang, status: number, key: string, args: Record<string, NoticeArg | undefined> = {}): Answer => {
  const c = code(key, args);
  return error(status, refusalWords(c, lang), c);
};

/// A refusal no person causes with a current app (tier C): `cause` (English, for the logs and reports) as `error`, the
/// generic code of `status` beside it (`genericCode`; `route`: the 404 that found no route).
export const genericRefusal = (status: number, cause: string, opts?: { noCache?: boolean; route?: { method: string; path: string } }): Refused =>
  new Refused(status, cause, { ...(opts?.noCache === true ? { noCache: true } : {}), errorCode: genericCode(status, opts?.route) });

/// `genericRefusal` as an answer, for a route that returns its refusal.
export const genericError = (status: number, cause: string, route?: { method: string; path: string }): Answer => error(status, cause, genericCode(status, route));

/// A `Refused`'s answer: its status, its words, its code (none: words alone, as before codes).
export const refusedAnswer = (e: Refused): Answer => {
  const answer = error(e.status, e.message, e.errorCode);
  if (e.noCache === true) answer.noCache = true;
  return answer;
};

/// What a thrown error is answered with (every route's catch-all): a `Refused` as `refusedAnswer`; any other with
/// `status`, its message, and the code it carries (a `Said`'s, a `CodedRefusal`'s: `errorCodeOf`), else the generic code
/// of `status` (its message the cause).
export const thrownAnswer = (e: unknown, status = 500): Answer =>
  e instanceof Refused ? refusedAnswer(e) : error(status, (e as Error)?.message ?? String(e), errorCodeOf(e) ?? genericCode(status));

/// `thrownAnswer` as a refusal to throw on (a route wrapping a part's call in its status): a `Refused` as it is.
export const thrownRefusal = (e: unknown, status: number): Refused =>
  e instanceof Refused ? e : new Refused(status, (e as Error)?.message ?? String(e), { errorCode: errorCodeOf(e) ?? genericCode(status) });

/// A request's JSON object (`read_json`): nothing is `{}`, as is anything not an object; more than a megabyte refused.
export function input(r: Request): Record<string, any> {
  if (r.body.length > 1_000_000) throw genericRefusal(413, "request too large");
  if (r.body.length === 0) return {};
  let value: unknown;
  try {
    value = JSON.parse(r.body.toString("utf8"));
  } catch {
    throw genericRefusal(400, "invalid JSON");
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

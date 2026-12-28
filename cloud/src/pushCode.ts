// A station's notice code as a push carries it (client/i18n/notice-code.ts, trimmed by the station's `forPush`): checked
// for shape and size only and forwarded as it is to the devices that show what was said, which say it in their language.
// No catalog here: the cloud never says a code. It lives within one /v1/stations/notify request, never stored or logged.
// The bounds are exactly what `forPush` (station/src/ops/notice-code.ts) and the Pion station's `notice_for_push` give.
const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
/** A name a code's values may have: never `__proto__`, never an integer-like key an object would put first. */
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const MAX_TEXT = 280;
const MAX_LIST = 20;
/** How many codes deep one may be, itself the first. */
const MAX_DEPTH = 4;
const MAX_BYTES = 2048;

type Arg = string | number | { list: string[] } | Code;
type Code = { key: string; args?: Record<string, Arg> };

/** A lone surrogate: no string a station sends has one (it makes them U+FFFD), and JSON would write it as an escape. */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const text = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_TEXT && !LONE.test(v);

function code(v: unknown, depth: number): Code | undefined {
  if (depth > MAX_DEPTH || v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  const c = v as Record<string, unknown>;
  if (typeof c.key !== "string" || !KEY.test(c.key)) return undefined;
  // (a member besides `key` and `args`, `failed` and `restAt` too, is none a push carries)
  if (Object.keys(c).some((m) => m !== "key" && m !== "args")) return undefined;
  if (c.args === undefined) return { key: c.key };
  if (c.args === null || typeof c.args !== "object" || Array.isArray(c.args)) return undefined;
  const given = Object.entries(c.args);
  if (given.length === 0) return undefined;
  const args: Record<string, Arg> = {};
  for (const [name, value] of given) {
    if (!NAME.test(name)) return undefined;
    const kept = arg(value, depth + 1);
    if (kept === undefined) return undefined;
    args[name] = kept;
  }
  return { key: c.key, args };
}

function arg(v: unknown, depth: number): Arg | undefined {
  if (typeof v === "string") return text(v) ? v : undefined;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  if (Object.prototype.hasOwnProperty.call(v, "list")) {
    const list = (v as { list: unknown }).list;
    if (Object.keys(v).length !== 1 || !Array.isArray(list) || list.length > MAX_LIST || !list.every(text)) return undefined;
    return { list: list.slice() as string[] };
  }
  return code(v, depth);
}

/**
 * The canonical JSON text of a station's code for a push, or undefined where it is not one of the shape a push carries
 * (a member, string, list, depth or size beyond the bounds above). Never throws; the value is rebuilt, never passed on.
 */
export function pushNoticeCode(value: unknown): string | undefined {
  try {
    const kept = code(value, 1);
    if (kept === undefined) return undefined;
    const json = JSON.stringify(kept);
    return new TextEncoder().encode(json).length <= MAX_BYTES ? json : undefined;
  } catch {
    return undefined;
  }
}

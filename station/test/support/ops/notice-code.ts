// What a notice's code may be (client/i18n/notice-code.ts says what one is), by the station catalog's en words, which are
// given: the station's (station/src/ops/notice-code.ts), or a test's own reading of them.

/// A key's words, or its plural's forms.
export type Words = Record<string, string | Record<string, string>>;

export const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
export const MAX_TEXT = 4000;
const MAX_LIST = 100;
/// How many codes deep one may be (the code itself the first): the clients' rule (client/core-ts/src/notice-code.ts).
export const MAX_DEPTH = 4;
export const TOP = new Set(["key", "args", "failed", "restAt"]);
export const NESTED = new Set(["key", "args"]);

/// The rules over the en words `en`.
export function codesOf(en: Words): { placeholdersOf(key: string): string[]; validCode(v: unknown): boolean } {
  const placeholders = new Map<string, string[]>();

  /// The `{names}` the en words of `key` take, in their order (a plural's every form), each once.
  function placeholdersOf(key: string): string[] {
    let names = placeholders.get(key);
    if (names === undefined) {
      const value = en[key];
      const texts = value === undefined ? [] : typeof value === "string" ? [value] : Object.values(value);
      names = [...new Set(texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!)))];
      placeholders.set(key, names);
    }
    return names;
  }

  /// Whether `v` is a code a client takes (client/i18n/notice-code.ts; Pion station_ops `valid_code` is the same rule; the
  /// core's `validCode` in client/core-ts/src/notice-code.ts is looser on `restAt`: stations take only a finite number,
  /// a core drops a bad one at render): its key the station catalog's, its values exactly the names its en
  /// words take (none: no `args`), each a string of at most 4,000 units, a finite number, a list of at most 100 such
  /// strings or a code by the same rule, at most four codes deep; `failed` (true) and `restAt` (a finite number: a client
  /// checks it against the text and drops it where it is not a place in it) only on the outermost. What another station or the
  /// program sends is taken only so; else it is words of no code.
  function validCode(v: unknown, depth = 1): boolean {
    if (depth > MAX_DEPTH || v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const c = v as Record<string, unknown>;
    if (typeof c.key !== "string" || !KEY.test(c.key) || en[c.key] === undefined) return false;
    const members = depth === 1 ? TOP : NESTED;
    if (Object.keys(c).some((m) => !members.has(m))) return false;
    if (c.failed !== undefined && c.failed !== true) return false;
    if (c.restAt !== undefined && !(typeof c.restAt === "number" && Number.isFinite(c.restAt))) return false;
    const names = placeholdersOf(c.key);
    if (c.args === undefined) return names.length === 0;
    if (c.args === null || typeof c.args !== "object" || Array.isArray(c.args)) return false;
    const given = Object.keys(c.args);
    if (given.length === 0 || given.length !== names.length || given.some((n) => !names.includes(n))) return false;
    return given.every((n) => validArg((c.args as Record<string, unknown>)[n], depth + 1));
  }

  function validArg(v: unknown, depth: number): boolean {
    if (typeof v === "string") return v.length <= MAX_TEXT;
    if (typeof v === "number") return Number.isFinite(v);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    if (Object.prototype.hasOwnProperty.call(v, "list")) {
      const list = (v as { list: unknown }).list;
      return Object.keys(v).length === 1 && Array.isArray(list) && list.length <= MAX_LIST && list.every((s) => typeof s === "string" && s.length <= MAX_TEXT);
    }
    return validCode(v, depth);
  }

  return { placeholdersOf, validCode: (v) => validCode(v) };
}

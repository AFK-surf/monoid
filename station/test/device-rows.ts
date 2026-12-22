// A viewer's sidebar as a device makes it of what the station says (`GET /chats?shared=1`, the list made once for
// everyone, and `GET /chats?marks=1`, what is the viewer's own), by the one rule both keep (shared/chat-row.ts
// `rowFor`), in the order the device keeps it (the latest active first, then by id): as the cores make it
// (`client/core-ts/src/station/rows-made.ts` `rowsShared`, the Pion core's station sync), without their memo, which only
// spares making a row again.
import { type Own, type Words, rowFor } from "../../shared/chat-row.ts";

type J = Record<string, any>;
const isObject = (v: unknown): v is J => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => typeof n === "number") : []);

/// What of the station's `marks=1` answer is the viewer's own (none where it is not a marks object).
export type Marks = { kept: number[]; hidden?: number[]; muted?: number[]; mentioned?: Record<string, number>; pins: Record<string, number>; selves: string[]; dismissed: string[]; reads: Record<string, number> };

export function marksOf(answer: unknown): Marks | null {
  if (!isObject(answer) || (!isObject(answer.pins) && !isObject(answer.reads))) return null;
  return {
    kept: numbers(answer.kept),
    ...(Array.isArray(answer.hidden) ? { hidden: numbers(answer.hidden) } : {}),
    ...(Array.isArray(answer.muted) ? { muted: numbers(answer.muted) } : {}),
    ...(isObject(answer.mentioned) ? { mentioned: { ...answer.mentioned } } : {}),
    pins: isObject(answer.pins) ? { ...answer.pins } : {},
    selves: Array.isArray(answer.selves) ? answer.selves.filter((s): s is string => typeof s === "string") : [],
    dismissed: Array.isArray(answer.dismissed) ? answer.dismissed.filter((s): s is string => typeof s === "string") : [],
    reads: isObject(answer.reads) ? { ...answer.reads } : {},
  };
}

/// Whether a person (a creator reference) is the viewer whose email is `me`, or a Slack user they are (`selves`).
function mineFor(me: string, selves: readonly string[]): (p: unknown) => boolean {
  const email = me.toLowerCase();
  const slack = new Set(selves);
  return (p: unknown): boolean => {
    if (!isObject(p)) return false;
    const pid = str(p.id) ?? "";
    const pe = str(p.email);
    return pid === me || (pe !== null && pe.toLowerCase() === email) || (p.via === "slack" && slack.has(pid.slice(pid.lastIndexOf(":") + 1)));
  };
}

/// The viewer's own of `marks` as `rowFor` reads it.
export function ownOf(marks: Marks, me: string): Own {
  return {
    mine: mineFor(me, marks.selves),
    reads: new Map(Object.entries(marks.reads).map(([k, n]) => [Number(k), num(n)])),
    dismissed: new Set(marks.dismissed),
    kept: new Set(marks.kept),
    ...(marks.hidden !== undefined ? { hidden: new Set(marks.hidden) } : {}),
    ...(marks.muted !== undefined ? { muted: new Set(marks.muted) } : {}),
    ...(marks.mentioned !== undefined ? { mentioned: new Map(Object.entries(marks.mentioned).map(([k, n]) => [Number(k), num(n)])) } : {}),
    pins: new Map(Object.entries(marks.pins).map(([k, at]) => [k, num(at)])),
  };
}

/// The viewer's rows of the shared list, in their places.
export function rowsShared(shared: Iterable<J>, own: Own, words: Words): J[] {
  const id = (r: J) => String(r.id);
  const place = (r: J) => -num(r.lastActiveAt) || 0;
  return [...shared].map((row) => rowFor(row, own, words)).sort((a, b) => place(a) - place(b) || (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0));
}

// Times in words beside the times, as the core puts them in every value it sends (client/core-ts/src/present.ts
// `times`, `stamp`): an object with one of the cloud's times (seconds) or a station's (milliseconds) gets
// `time: { <field>: Stamp }`, which the console's `Time` draws. The console's values are made here, without the core.
import { t } from "../../ui/src/words.ts";
import * as format from "../../../client/format.ts";
import type { Stamp } from "../core/shapes.ts";

/** Times kept in seconds (still.fail cloud's) and in milliseconds (the station's): present.ts SECONDS, MILLIS. */
const SECONDS = new Set(["platform_access_until", "created_at", "expires_at", "used_at", "last_used_at", "revoked_at", "last_seen", "lastSeen", "updated_at", "delivered_at", "added_at"]);
const MILLIS = new Set(["createdAt", "lastActiveAt", "lastUsedAt", "checkedAt", "resetsAt", "seenAt"]);

const MAX_DATE_MS = 8_640_000_000_000_000;
const isValidDateMs = (ms: number): boolean => Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS;
const isPlainObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isStamp = (v: unknown): v is Stamp =>
  isPlainObj(v)
  && typeof v.past === "boolean"
  && typeof v.at === "number" && isValidDateMs(v.at)
  && typeof v.ago === "string"
  && typeof v.full === "string"
  && typeof v.until === "string";

/** A moment in words (present.ts `stamp`). */
export function stampOf(ms: number, now: number, offsetMin: number): Stamp {
  return { past: ms <= now, at: ms, ago: format.relativeTimeIn(t, ms, now, offsetMin), full: format.absoluteTime(ms, offsetMin), until: format.timeUntilIn(t, ms, now) };
}

/** Every time in `value` in words beside it; a part with none is the part as it was. */
export function decorateTimes(value: unknown, now: number, offsetMin: number): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const v = decorateTimes(value[i], now, offsetMin);
      if (v !== value[i]) (out ??= [...value])[i] = v;
    }
    return out ?? value;
  }
  if (value === null || typeof value !== "object") return value;
  const from = value as Record<string, unknown>;
  let map: Record<string, unknown> | null = null;
  let stamps: Record<string, Stamp> | null = null;
  for (const key of Object.keys(from)) {
    const v = from[key];
    if (typeof v === "number" && v > 0) {
      const ms = SECONDS.has(key) ? v * 1000 : MILLIS.has(key) ? v : Number.NaN;
      if (isValidDateMs(ms)) (stamps ??= {})[key] = stampOf(ms, now, offsetMin);
    } else if (key !== "time") {
      const shown = decorateTimes(v, now, offsetMin);
      if (shown !== v) (map ??= { ...from })[key] = shown;
    }
  }
  if (stamps) {
    map ??= { ...from };
    const had = isPlainObj(from.time) ? from.time : {};
    map.time = { ...had, ...stamps };
  }
  return map ?? value;
}

/** A field's time in words, as the value has it (`time.<field>`). */
export function stamp(of: object, field: string): Stamp | undefined {
  const time = (of as { time?: unknown }).time;
  if (!isPlainObj(time) || !Object.hasOwn(time, field)) return undefined;
  const value = time[field];
  return isStamp(value) ? value : undefined;
}

/** Show a grant's deadline in the viewer's local time, even across a year boundary. */
export function fullDateTime(seconds: number): string {
  const ms = seconds * 1000;
  if (!isValidDateMs(ms)) return "";
  const date = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// A job's own schedule (`jobs.schedule_json`): when the station itself wakes its agent (`wake`, its `prompt`) or runs its
// command once (`command`), with no process of its own waiting between: a cron line (five fields, minute hour day month
// weekday, read in its zone), an interval (`every 30m`: from when it was set, `atMs`) or once (`atMs`). Pure: what a
// schedule says (`parseSchedule`, its canonical JSON `scheduleJson`), its next time after an instant (`nextRunAfter`)
// and, at a wake, the one slot due (`dueSlot`): a station asleep through ten slots runs the newest once, never ten. The
// same words and instants as the Pion station's (job_runs `schedule.pion`), which reads the system's zone files; this one
// reads its zones with `Intl`.

/// The shortest interval a schedule may run at (`SCHEDULE_MIN_EVERY_SEC`).
export const SCHEDULE_MIN_EVERY_SEC = 60;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/// What a schedule says (`ScheduleSpec`): `type` `cron` (`expr`), `interval` (`everySec` from `atMs`) or `once` (`atMs`).
export type ScheduleSpec = {
  type: "cron" | "interval" | "once";
  expr: string;
  everySec: number;
  atMs: number;
  tz: string;
  mode: "wake" | "command";
};

/// The slot a schedule runs for at a wake (`DueSlot`): its key, its instant, and when it runs next after now.
export type DueSlot = { slot: string; atMs: number; next: number | null };

type Zone = { offsetAt(utcMs: number): number };

/// What `expr` says in zone `tz` ("": UTC), run as `mode`, read at `nowMs` (`parse_schedule`): its spec, or why not.
export function parseSchedule(expr: string, tz: string, mode: string, nowMs: number, minEverySec = SCHEDULE_MIN_EVERY_SEC): ScheduleSpec | { error: string } {
  const zoneName = tz.trim() === "" ? "UTC" : tz.trim();
  const zone = zoneOf(zoneName);
  if ("error" in zone) return zone;
  if (mode !== "wake" && mode !== "command") return { error: "a schedule's mode is wake or command" };
  const text = expr.trim();
  if (text === "") return { error: 'a schedule is a cron line ("0 9 * * *"), "every 30m" or a time ("2026-12-20T09:00")' };
  if (text.startsWith("every ") || text.startsWith("every\t")) {
    const every = parseEvery(text.slice(6).trim());
    if (typeof every !== "number") return every;
    if (every < minEverySec) return { error: `a schedule runs at most every ${minEverySec}s` };
    return { type: "interval", expr: "", everySec: every, atMs: nowMs, tz: zoneName, mode };
  }
  if (/^\d\d\d\d-/.test(text) && text.length >= 10) {
    const at = parseLocalTime(text, zone);
    if (typeof at !== "number") return at;
    if (at <= nowMs) return { error: "that time has passed: give one still to come" };
    return { type: "once", expr: "", everySec: 0, atMs: at, tz: zoneName, mode };
  }
  const line = macroLine(text);
  const cron = parseCron(line);
  if ("error" in cron) return cron;
  const spec: ScheduleSpec = { type: "cron", expr: cronFields(line).join(" "), everySec: 0, atMs: 0, tz: zoneName, mode };
  return cronNext(cron, zone, nowMs) === null ? { error: "that cron line never runs" } : spec;
}

/// A schedule's canonical JSON, as `jobs.schedule_json` keeps it (`schedule_json`: keys in this order alone).
export function scheduleJson(spec: ScheduleSpec): string {
  const o: Record<string, string | number> = { type: spec.type };
  if (spec.type === "cron") o.expr = spec.expr;
  if (spec.type === "interval") o.everySec = spec.everySec;
  if (spec.type === "interval" || spec.type === "once") o.atMs = spec.atMs;
  o.tz = spec.tz;
  o.mode = spec.mode;
  return JSON.stringify(o);
}

/// What `scheduleJson` wrote (null: not one).
export function scheduleOfJson(text: string | null | undefined): ScheduleSpec | null {
  if (text === null || text === undefined) return null;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (j === null || typeof j !== "object") return null;
  const type = j.type;
  if (type !== "cron" && type !== "interval" && type !== "once") return null;
  const s = (k: string) => (typeof j[k] === "string" ? (j[k] as string) : "");
  const n = (k: string) => (typeof j[k] === "number" ? Math.trunc(j[k] as number) : 0);
  return { type, expr: s("expr"), everySec: n("everySec"), atMs: n("atMs"), tz: s("tz") === "" ? "UTC" : s("tz"), mode: s("mode") === "command" ? "command" : "wake" };
}

/// When `spec` runs next strictly after `afterMs` (`next_run_after`; null: a `once` past, a zone no longer known).
export function nextRunAfter(spec: ScheduleSpec, afterMs: number): number | null {
  if (spec.type === "once") return spec.atMs > afterMs ? spec.atMs : null;
  if (spec.type === "interval") {
    const every = spec.everySec * 1000;
    if (every <= 0) return null;
    if (afterMs < spec.atMs) return spec.atMs + every;
    const k = Math.floor((afterMs - spec.atMs) / every) + 1;
    return spec.atMs + Math.max(k, 1) * every;
  }
  const zone = zoneOf(spec.tz);
  if ("error" in zone) return null;
  const cron = parseCron(spec.expr);
  return "error" in cron ? null : cronNext(cron, zone, afterMs);
}

/// The slot `spec` runs for at `nowMs`, its next run kept as `nextRunAt` (`due_slot`): null before it is due; else the
/// newest of those due by now, and when it runs next strictly after now.
export function dueSlot(spec: ScheduleSpec, nowMs: number, nextRunAt: number): DueSlot | null {
  if (nextRunAt > nowMs) return null;
  if (spec.type === "once") return { slot: String(spec.atMs), atMs: spec.atMs, next: null };
  if (spec.type === "interval") {
    const every = spec.everySec * 1000;
    if (every <= 0 || nowMs < spec.atMs) return { slot: String(nextRunAt), atMs: nextRunAt, next: nextRunAfter(spec, nowMs) };
    const k = Math.floor((nowMs - spec.atMs) / every);
    const at = k < 1 ? nextRunAt : spec.atMs + k * every;
    return { slot: String(at), atMs: at, next: nextRunAfter(spec, nowMs) };
  }
  // (its zone and line read once: the newest due by now looked for back from it, never stepped to from before)
  const zone = zoneOf(spec.tz);
  const cron = parseCron(spec.expr);
  if ("error" in zone || "error" in cron) return { slot: String(nextRunAt), atMs: nextRunAt, next: null };
  const prev = cronPrev(cron, zone, nowMs);
  const at = prev !== null && prev > nextRunAt ? prev : nextRunAt;
  return { slot: String(at), atMs: at, next: cronNext(cron, zone, nowMs) };
}

/// Zone `tz`'s offset from UTC at `utcMs`, in ms (`zone_offset_ms`; null: not a zone known).
export function zoneOffsetMs(tz: string, utcMs: number): number | null {
  const zone = zoneOf(tz);
  return "error" in zone ? null : zone.offsetAt(utcMs);
}

function parseEvery(text: string): number | { error: string } {
  const bad = { error: 'an interval is "every 30m", "every 2h" or "every 1d"' };
  const m = /^(\d+)(.*)$/.exec(text);
  if (m === null) return bad;
  if (m[1].length > 10 || Number(m[1]) > 1_000_000_000) return { error: "that interval is too long" };
  const n = Number(m[1]);
  const unit = m[2].trim();
  const mult = ["s", "sec", "secs", "second", "seconds"].includes(unit)
    ? 1
    : ["m", "min", "mins", "minute", "minutes"].includes(unit)
      ? 60
      : ["h", "hr", "hrs", "hour", "hours"].includes(unit)
        ? 3600
        : ["d", "day", "days"].includes(unit)
          ? 86400
          : 0;
  if (mult === 0) return bad;
  if (n === 0) return { error: "an interval is more than none" };
  return n * mult;
}

function parseLocalTime(text: string, zone: Zone): number | { error: string } {
  const bad = { error: 'a time is "2026-12-20T09:00" (in its zone) or "2026-12-20T09:00+08:00"' };
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?(.*)$/.exec(text);
  if (m === null) return bad;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return bad;
  if (m[4] === undefined && m[7] !== "") return bad;
  const hour = Number(m[4] ?? 0);
  const minute = Number(m[5] ?? 0);
  const second = Number(m[6] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return bad;
  const local = daysFromCivil(year, month, day) * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS + second * 1000;
  const rest = m[7];
  if (rest === "") return localToUtc(zone, local);
  if (rest === "Z") return local;
  const off = parseOffset(rest);
  return off === null ? bad : local - off * 1000;
}

// `±HH:MM`, `±HHMM` or `±HH`: seconds east of UTC.
function parseOffset(text: string): number | null {
  const m = /^([+-])(\d\d)(?::?(\d\d))?$/.exec(text);
  if (m === null) return null;
  if (text.length === 4) return null;
  const h = Number(m[2]);
  const mi = Number(m[3] ?? 0);
  if (h > 14 || mi > 59) return null;
  return (m[1] === "-" ? -1 : 1) * (h * 3600 + mi * 60);
}

type Cron = { minutes: boolean[]; hours: boolean[]; days: boolean[]; months: boolean[]; weekdays: boolean[]; anyDay: boolean; anyWeekday: boolean };

function macroLine(text: string): string {
  switch (text) {
    case "@hourly":
      return "0 * * * *";
    case "@daily":
    case "@midnight":
      return "0 0 * * *";
    case "@weekly":
      return "0 0 * * 0";
    case "@monthly":
      return "0 0 1 * *";
    case "@yearly":
    case "@annually":
      return "0 0 1 1 *";
    default:
      return text;
  }
}

const cronFields = (line: string): string[] => line.replaceAll("\t", " ").split(" ").filter((p) => p !== "");

function parseCron(line: string): Cron | { error: string } {
  const f = cronFields(line);
  if (f.length !== 5) return { error: 'a cron line has five fields: minute hour day month weekday ("0 9 * * 1-5")' };
  const minutes = cronField(f[0], 0, 59, "minute");
  if (!Array.isArray(minutes)) return minutes;
  const hours = cronField(f[1], 0, 23, "hour");
  if (!Array.isArray(hours)) return hours;
  const days = cronField(f[2], 1, 31, "day");
  if (!Array.isArray(days)) return days;
  const months = cronField(f[3], 1, 12, "month");
  if (!Array.isArray(months)) return months;
  const week = cronField(f[4], 0, 7, "weekday");
  if (!Array.isArray(week)) return week;
  const weekdays = Array.from({ length: 7 }, (_, d) => week[d] || (d === 0 && week[7]));
  return { minutes, hours, days, months, weekdays, anyDay: f[2].startsWith("*"), anyWeekday: f[4].startsWith("*") };
}

function smallInt(text: string): number | null {
  return /^\d{1,4}$/.test(text) ? Number(text) : null;
}

function cronField(field: string, lo: number, hi: number, what: string): boolean[] | { error: string } {
  const bad = { error: `the cron line's ${what} field "${field}" is not ${lo}-${hi}, *, */n, a-b or a,b` };
  const set: boolean[] = Array.from({ length: hi + 1 }, () => false);
  for (const item of field.split(",")) {
    const slash = item.indexOf("/");
    const range = slash >= 0 ? item.slice(0, slash) : item;
    let step = 1;
    if (slash >= 0) {
      const n = smallInt(item.slice(slash + 1));
      if (n === null || n <= 0) return bad;
      step = n;
    }
    let from: number;
    let to: number;
    if (range === "*") [from, to] = [lo, hi];
    else {
      const dash = range.indexOf("-");
      if (dash >= 0) {
        const a = smallInt(range.slice(0, dash));
        const z = smallInt(range.slice(dash + 1));
        if (a === null || z === null) return bad;
        [from, to] = [a, z];
      } else {
        const a = smallInt(range);
        if (a === null) return bad;
        [from, to] = [a, slash >= 0 ? hi : a];
      }
    }
    if (from < lo || to > hi || from > to) return bad;
    for (let v = from; v <= to; v += step) set[v] = true;
  }
  return set;
}

// A day of `cron` (`cron_day_ok`, Vixie cron's rule): with either of its day and weekday starting `*` (`*/2` too) both
// must say it; with neither, either may.
function cronDayOk(cron: Cron, days: number, day: number): boolean {
  const wd = (((days + 4) % 7) + 7) % 7;
  if (cron.anyDay || cron.anyWeekday) return cron.days[day] && cron.weekdays[wd];
  return cron.days[day] || cron.weekdays[wd];
}

// How far a change of clocks reaches on the local clock: a run found near one is weighed against those this far on.
const SHIFT_WINDOW_MS = 3 * HOUR_MS;

// Whether the clocks change within a day of `utcMs`.
const shifting = (zone: Zone, utcMs: number): boolean => zone.offsetAt(utcMs - DAY_MS) !== zone.offsetAt(utcMs + DAY_MS);

// The last minute of `cron` in `zone` at or before `atMs` (`cron_prev`): read from the latest local clock a day
// around says, and near a change of clocks the latest of the runs a window below (a local time repeated or skipped
// is not in order on the wall).
function cronPrev(cron: Cron, zone: Zone, atMs: number): number | null {
  const start = atMs + Math.max(zone.offsetAt(atMs), zone.offsetAt(atMs - DAY_MS), zone.offsetAt(atMs + DAY_MS));
  let t = Math.floor(start / MINUTE_MS) * MINUTE_MS;
  let limit = start - 9 * 366 * DAY_MS;
  let best: number | null = null;
  while (t > limit) {
    const days = Math.floor(t / DAY_MS);
    const [y, mo, d] = civilFromDays(days);
    if (!cron.months[mo]) {
      t = daysFromCivil(y, mo, 1) * DAY_MS - MINUTE_MS;
      continue;
    }
    if (!cronDayOk(cron, days, d)) {
      t = days * DAY_MS - MINUTE_MS;
      continue;
    }
    const ofDay = t - days * DAY_MS;
    const h = Math.floor(ofDay / HOUR_MS);
    if (!cron.hours[h]) {
      t = days * DAY_MS + h * HOUR_MS - MINUTE_MS;
      continue;
    }
    if (!cron.minutes[Math.floor(ofDay / MINUTE_MS) % 60]) {
      t -= MINUTE_MS;
      continue;
    }
    const u = localToUtc(zone, t);
    if (u <= atMs && (best === null || u > best)) {
      if (best === null) {
        if (!shifting(zone, u)) return u;
        limit = t - SHIFT_WINDOW_MS;
      }
      best = u;
    }
    t -= MINUTE_MS;
  }
  return best;
}

// The first minute of `cron` in `zone` strictly after `afterMs`, read on its local clock (`cron_next`): a local time a
// change of clocks skips runs as late as the clocks jumped, one they repeat once (the first). Read from the earliest
// local clock a day around says, and near a change of clocks the earliest of the runs a window on.
function cronNext(cron: Cron, zone: Zone, afterMs: number): number | null {
  const start = afterMs + Math.min(zone.offsetAt(afterMs), zone.offsetAt(afterMs - DAY_MS), zone.offsetAt(afterMs + DAY_MS));
  let t = Math.floor(start / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  let limit = start + 9 * 366 * DAY_MS;
  let best: number | null = null;
  while (t < limit) {
    const days = Math.floor(t / DAY_MS);
    const [y, mo, d] = civilFromDays(days);
    if (!cron.months[mo]) {
      t = (mo === 12 ? daysFromCivil(y + 1, 1, 1) : daysFromCivil(y, mo + 1, 1)) * DAY_MS;
      continue;
    }
    if (!cronDayOk(cron, days, d)) {
      t = (days + 1) * DAY_MS;
      continue;
    }
    const ofDay = t - days * DAY_MS;
    const h = Math.floor(ofDay / HOUR_MS);
    if (!cron.hours[h]) {
      t = days * DAY_MS + (h + 1) * HOUR_MS;
      continue;
    }
    if (!cron.minutes[Math.floor(ofDay / MINUTE_MS) % 60]) {
      t += MINUTE_MS;
      continue;
    }
    const u = localToUtc(zone, t);
    if (u > afterMs && (best === null || u < best)) {
      if (best === null) {
        if (!shifting(zone, u)) return u;
        limit = t + SHIFT_WINDOW_MS;
      }
      best = u;
    }
    t += MINUTE_MS;
  }
  return best;
}

// The instant local time `localMs` is in `zone` (`Zone::local_to_utc`): the first where it is twice, and where it is
// not at all, as read on the offset before the jump.
function localToUtc(zone: Zone, localMs: number): number {
  const before = localMs - zone.offsetAt(localMs - DAY_MS);
  const after = localMs - zone.offsetAt(localMs + DAY_MS);
  const [first, second] = before < after ? [before, after] : [after, before];
  if (first + zone.offsetAt(first) === localMs) return first;
  if (second + zone.offsetAt(second) === localMs) return second;
  return before;
}

// (each part of an IANA name begins with a capital, as its file is named on any file system)
const ZONE_NAME = /^[A-Z][A-Za-z0-9_+.-]*(?:\/[A-Z][A-Za-z0-9_+.-]*)*$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

/// The zone named `tz` (`zone_of`): an offset (`+08:00`, `UTC+08:00`), `UTC`, else an IANA name `Intl` knows.
function zoneOf(tz: string): Zone | { error: string } {
  const name = tz.trim();
  const unknown = { error: `unknown time zone "${name}": use an IANA name ("Asia/Shanghai", "America/New_York") or an offset ("+08:00")` };
  if (["UTC", "Etc/UTC", "GMT", "Z", "Etc/GMT"].includes(name)) return fixed(0);
  const offsetText = /^(UTC|GMT)[+-]/.test(name) ? name.slice(3) : name;
  if (offsetText.startsWith("+") || offsetText.startsWith("-")) {
    const off = parseOffset(offsetText);
    return off === null ? unknown : fixed(off * 1000);
  }
  if (name.length > 64 || !ZONE_NAME.test(name) || name.includes("..")) return unknown;
  let f = formatters.get(name);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", { timeZone: name, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    } catch {
      return unknown;
    }
    formatters.set(name, f);
  }
  const fmt = f;
  return {
    offsetAt(utcMs: number): number {
      const s = Math.floor(utcMs / 1000) * 1000;
      const p: Record<string, number> = {};
      for (const part of fmt.formatToParts(s)) if (part.type !== "literal") p[part.type] = Number(part.value);
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - s;
    },
  };
}

function fixed(offMs: number): Zone {
  return { offsetAt: () => offMs };
}

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y: number, m: number): number {
  return m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z: number): [number, number, number] {
  const z1 = z + 719468;
  const era = Math.floor(z1 / 146097);
  const doe = z1 - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (month <= 2 ? 1 : 0), month, day];
}

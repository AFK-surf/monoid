// A station's usage as held (GET /usage over the page's 60 days, with its history), brought up to date by reading again
// only the days a change touched: the station says when the earliest call it recorded was made (its `usage` event's
// `from`), and those days alone are read (GET /usage from that day, without the history). Read whole at every change
// while a page showed it, it was some 200 KB a minute while agents worked, and 2 to 23 s of the station's time a read on
// a station (2026-11-02), every other read of its devices' waiting behind it.
import { get, isObject } from "../util.ts";

type J = Record<string, unknown>;

const DAY_MS = 86_400_000;
export const USAGE_WEEKS = 52;

/// The day (YYYY-MM-DD, as the station names them) `at` (ms) is in, `offset` minutes east of UTC, and when it began.
export function dayOf(at: number, offset: number): { day: string; from: number } {
  const local = Math.trunc(at) + offset * 60_000;
  const start = local - (((local % DAY_MS) + DAY_MS) % DAY_MS);
  return { day: new Date(start).toISOString().slice(0, 10), from: start - offset * 60_000 };
}

/// The chart starts on Sunday, 51 weeks before this one, and ends at the next local midnight.
export function usageHistoryRange(now: number, offset: number): { from: number; to: number } {
  const today = dayOf(now, offset).from;
  const weekday = new Date(today + offset * 60_000).getUTCDay();
  return { from: today - (weekday + (USAGE_WEEKS - 1) * 7) * DAY_MS, to: today + DAY_MS };
}

/// Whether what is held is a whole read of the usage from `from` (the page's 60 days as they are now, in this time zone:
/// another day or zone reads another `from`), with its history: what a part can be put into.
export function holdsWhole(held: unknown, from: number): held is J {
  return isObject(held) && Number(get(held, "from")) === from && Array.isArray(get(held, "rows"))
    && get(held, "detailsPreparing") !== true && get(held, "historyPending") !== true
    && (isObject(get(held, "history")) || get(held, "historyUnavailable") === true);
}

const arr = (v: unknown): J[] => (Array.isArray(v) ? (v.filter(isObject) as J[]) : []);
const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/// An update from a different statistics generation cannot be spliced into what was held from the old one.
export function sameDetailCoverage(held: unknown, part: unknown): boolean {
  return (get(held, "detailSince") ?? null) === (get(part, "detailSince") ?? null);
}

/// A station upgraded to emit `owners` cannot splice its first partial refresh into a pre-upgrade held read
/// that still carries earlier unowned automated rows: read whole once so those days get their owners too.
export function sameOwnersCoverage(held: unknown, part: unknown, day: string): boolean {
  if (isObject(get(held, "owners")) || !isObject(get(part, "owners"))) return true;
  for (const r of arr(get(held, "rows"))) {
    if (String(get(r, "day")) >= day) continue;
    if (get(r, "person") !== "system:auto") continue;
    const session = get(r, "session");
    if (typeof session === "string" && session !== "" && !session.startsWith("channel:")) return false;
  }
  return true;
}

/// Trim a held usage document forward to a new 60-day start (`from`, ms) across midnight rollover,
/// dropping rows before `dayOf(from, offset).day` and pruning unreferenced `threads`, `owners`, and `people`.
export function trimHeldUsage(held: J, from: number, offset: number): J {
  if (!isObject(held)) return held;
  const firstDay = dayOf(from, offset).day;
  const rows = arr(get(held, "rows")).filter((r) => String(get(r, "day")) >= firstDay);
  const keepThreads = new Set<string>();
  const keepSessions = new Set<string>();
  const keepPeople = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const th = get(r, "thread");
    if (typeof th === "number" && Number.isInteger(th)) keepThreads.add(String(th));
    const sk = get(r, "session");
    if (typeof sk === "string" && sk !== "") keepSessions.add(sk);
    const p = get(r, "person");
    if (typeof p === "string") keepPeople.add(p);
  }
  const oldThreads = get(held, "threads");
  const threads: J = {};
  if (isObject(oldThreads)) {
    for (const k of Object.keys(oldThreads)) {
      if (keepThreads.has(k)) threads[k] = oldThreads[k];
    }
  }
  const oldOwners = get(held, "owners");
  let owners: J | undefined;
  if (isObject(oldOwners)) {
    owners = {};
    for (const k of Object.keys(oldOwners)) {
      if (keepSessions.has(k)) {
        const v = oldOwners[k];
        owners[k] = v;
        if (typeof v === "string") keepPeople.add(v);
      }
    }
  }
  const oldPeople = get(held, "people");
  const people: J = {};
  if (isObject(oldPeople)) {
    for (const k of Object.keys(oldPeople)) {
      if (keepPeople.has(k)) people[k] = oldPeople[k];
    }
  }
  const { owners: _oldOwners, ...rest } = held;
  return {
    ...rest,
    from,
    rows,
    threads,
    people,
    ...(owners !== undefined ? { owners } : {}),
  };
}

/// What is held, with the days from `day` on (the part's, read from `since`, ms) as `part` has them: its rows and the
/// tasks run here from then on in place of those held, the threads, people and prices it names added, the profiles as
/// it says them; and the history's days from then on changed as the rows changed (the tokens read and written, the
/// cache's too, and the calls). When `part` carries a full `history` (or `historyUnavailable: true`), it replaces the
/// held history directly.
export function withPart(held: J, part: unknown, day: string, since: number, remoteSince?: number, remoteFloor?: number): J {
  if (!isObject(part)) return held;
  const rows = [...arr(get(held, "rows")).filter((r) => String(get(r, "day")) < day), ...arr(get(part, "rows"))];
  const partFullHistory = get(part, "history");
  const partHistoryUnavailable = get(part, "historyUnavailable") === true;
  let nextHistoryField: { history?: J; partialHistory?: J; historyUnavailable?: true } = {};
  if (isObject(partFullHistory)) {
    nextHistoryField = { history: partFullHistory };
  } else if (partHistoryUnavailable) {
    nextHistoryField = { historyUnavailable: true };
  } else {
    // The history's days from `day` on, each what it held less what the rows held of it, plus what the part's rows say:
    // the calls the rows do not cover (a day's before the station's detail began) stay counted. By day alone, however
    // the station split its days (by model before; not at all since).
    const change = new Map<string, { tokens: number; calls: number }>();
    const accumulate = (records: J[], sign: number) => { for (const r of records) {
      const d = String(get(r, "day"));
      if (d < day) continue;
      const at = change.get(d) ?? { tokens: 0, calls: 0 };
      at.tokens += sign * (n(get(r, "input")) + n(get(r, "cacheRead")) + n(get(r, "cacheWrite")) + n(get(r, "output")));
      at.calls += sign * n(get(r, "calls"));
      change.set(d, at);
    } };
    accumulate(arr(get(held, "rows")), -1);
    accumulate(arr(get(part, "rows")), 1);
    const full = get(held, "history");
    const history = isObject(full) ? full : get(held, "partialHistory");
    if (isObject(history)) {
      const byDay = new Map<string, { day: string; runtime: string; model: null; tokens: number; calls: number }>();
      const kept: J[] = [];
      for (const d of arr(get(history, "days"))) {
        const at = String(get(d, "day"));
        if (at < day) { kept.push(d); continue; }
        const sum = byDay.get(at) ?? { day: at, runtime: "", model: null, tokens: 0, calls: 0 };
        sum.tokens += n(get(d, "tokens"));
        sum.calls += n(get(d, "calls"));
        byDay.set(at, sum);
      }
      for (const [d, c] of change) {
        const sum = byDay.get(d) ?? { day: d, runtime: "", model: null, tokens: 0, calls: 0 };
        sum.tokens += c.tokens;
        sum.calls += c.calls;
        byDay.set(d, sum);
      }
      let updatedDays: J[] = [...kept, ...[...byDay.values()].filter((d) => d.tokens !== 0 || d.calls !== 0)];
      updatedDays.sort((a, b) => {
        const first = String(get(a, "day")), second = String(get(b, "day"));
        return first < second ? -1 : first > second ? 1 : 0;
      });
      const beforeDay = get(history, "beforeDay");
      const previousTotal = get(history, "tokens");
      let total: number | undefined;
      if (typeof beforeDay === "string" && typeof previousTotal === "number" && Number.isFinite(previousTotal)) {
        const tokensOf = (records: J[]) => records.filter((r) => String(get(r, "day")) >= day && String(get(r, "day")) < beforeDay)
          .reduce((sum, r) => sum + n(get(r, "input")) + n(get(r, "cacheRead")) + n(get(r, "cacheWrite")) + n(get(r, "output")), 0);
        total = previousTotal - tokensOf(arr(get(held, "rows"))) + tokensOf(arr(get(part, "rows")));
        updatedDays = updatedDays.filter((d) => String(get(d, "day")) < beforeDay);
      }
      nextHistoryField = { [isObject(full) ? "history" : "partialHistory"]: { ...history, ...(total !== undefined ? { tokens: total } : {}), days: updatedDays } };
    }
  }
  const priced = new Map<string, J>();
  for (const p of [...arr(get(get(held, "prices"), "rows")), ...arr(get(get(part, "prices"), "rows"))]) priced.set(String(get(p, "model")), p);
  const { remoteRuns: _remoteRuns, history: _history, partialHistory: _partialHistory, historyUnavailable: _historyUnavailable, ...rest } = held;
  const detailSince = get(part, "detailSince") ?? get(held, "detailSince");
  const heldRemoteRuns = get(held, "remoteRuns");
  const partRemoteRuns = get(part, "remoteRuns");
  const remoteCut = remoteSince ?? since;
  const remoteMin = remoteFloor ?? -Infinity;
  const remoteRuns = Array.isArray(partRemoteRuns)
    ? Array.isArray(heldRemoteRuns)
      ? [...arr(heldRemoteRuns).filter((r) => { const at = n(get(r, "at")); return at >= remoteMin && at < remoteCut; }), ...arr(partRemoteRuns)]
      : arr(partRemoteRuns)
    : undefined;
  const keepThreads = new Set<string>();
  const keepSessions = new Set<string>();
  const keepPeople = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const th = get(r, "thread");
    if (typeof th === "number" && Number.isInteger(th)) keepThreads.add(String(th));
    const sk = get(r, "session");
    if (typeof sk === "string" && sk !== "") keepSessions.add(sk);
    const p = get(r, "person");
    if (typeof p === "string") keepPeople.add(p);
  }
  const mergedThreads: J = { ...(get(held, "threads") as J | undefined), ...(get(part, "threads") as J | undefined) };
  const threads: J = {};
  for (const k of Object.keys(mergedThreads)) {
    if (keepThreads.has(k)) threads[k] = mergedThreads[k];
  }
  let owners: J | undefined;
  if (isObject(get(held, "owners")) || isObject(get(part, "owners"))) {
    const mergedOwners: J = { ...(isObject(get(held, "owners")) ? (get(held, "owners") as J) : {}), ...(isObject(get(part, "owners")) ? (get(part, "owners") as J) : {}) };
    owners = {};
    for (const k of Object.keys(mergedOwners)) {
      if (keepSessions.has(k)) {
        const v = mergedOwners[k];
        owners[k] = v;
        if (typeof v === "string") keepPeople.add(v);
      }
    }
  }
  const mergedPeople: J = { ...(get(held, "people") as J | undefined), ...(get(part, "people") as J | undefined) };
  const people: J = {};
  for (const k of Object.keys(mergedPeople)) {
    if (keepPeople.has(k)) people[k] = mergedPeople[k];
  }
  return {
    ...rest,
    since: get(part, "since") ?? get(held, "since") ?? null,
    ...(typeof detailSince === "number" ? { detailSince } : {}),
    reading: get(part, "reading") ?? get(held, "reading"),
    prices: { ...(isObject(get(held, "prices")) ? (get(held, "prices") as J) : {}), ...(isObject(get(part, "prices")) ? (get(part, "prices") as J) : {}), rows: [...priced.values()] },
    rows,
    threads,
    people,
    profiles: get(part, "profiles") ?? get(held, "profiles"),
    ...(owners !== undefined ? { owners } : {}),
    ...(remoteRuns !== undefined ? { remoteRuns } : {}),
    ...(get(held, "historyUnavailable") === true && !isObject(partFullHistory) && !partHistoryUnavailable ? { historyUnavailable: true } : {}),
    ...nextHistoryField,
  };
}

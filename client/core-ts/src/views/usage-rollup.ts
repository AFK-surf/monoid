// Compact, date-decoupled 7-day usage rollup kept in SQLite (`usage_rollup`) beside each station's 60-day `station`
// usage document (`kind = 'usage'`). Built on write (`KEPT.usageRollup`, policy `"written"`) without depending on
// `today`, so opening the usage page across midnight, weekends, or cold restarts reads 0 bytes of 60-day JSON.
import { get, isObject } from "../util.ts";
import { localDay } from "./usage.ts";

// deno-lint-ignore no-explicit-any
type J = any;

function shiftDay(day: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays);
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${da}`;
}

/// `[cost, calls, unpriced, input, cacheRead, cacheWrite, output]` — compact 7-number tuple matching `Sum.addRollup`.
export type RollupSum = [number, number, number, number, number, number, number];

/// Compact 15-element tuple:
/// `[day, person, managed(0|1), owner, profile, model, billing, priced(0|1), cost, calls, unpriced, input, cacheRead, cacheWrite, output]`
export type RollupRow = [
  string,
  string | null,
  0 | 1,
  string | null,
  string,
  string | null,
  string | null,
  0 | 1,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export type RollupChatDay = {
  ord: number;
  firstSession: string;
  sum: RollupSum;
  /// `[rawPerson, resolvedOwner, managed, weight]`
  who: [string | null, string | null, boolean, number][];
  models: Record<string, number>;
};

export type RollupChat = {
  thread: string;
  title: string;
  surface: string;
  archived: boolean;
  managed: boolean;
  home: string;
  days: Record<string, RollupChatDay>;
};

export type RollupCmftDay = {
  sum: RollupSum;
  models: Record<string, number>;
};

export type UsageRollup = {
  _rollup: 6;
  maxDay: string | null;
  from: number | null;
  since: number | null;
  detailSince?: number;
  reading: boolean;
  detailsPreparing: boolean;
  historyPending: boolean;
  historyUnavailable: boolean;
  hasHistory: boolean;
  hasRemoteRuns: boolean;
  hasOwners: boolean;
  history?: J;
  partialHistory?: J;
  prices?: J;
  profiles?: J;
  people: Record<string, J>;
  dayTotals: Record<string, RollupSum>;
  rows: RollupRow[];
  chats: RollupChat[];
  chatMaxDayCounts: Record<string, number>;
  deletedMaxDayCounts: Record<string, number>;
  deletedDays: Record<string, RollupSum>;
  cmftDays: Record<string, RollupCmftDay>;
};

const AUTOMATED = "system:auto";
const CMFT_SESSION = "channel:";
const TOP_LIST_K = 24;
const TOP_CHART_K = 6;

function emptySum(): RollupSum {
  return [0, 0, 0, 0, 0, 0, 0];
}

function addSum(dst: RollupSum, cost: number | null, calls: number, input: number, cacheRead: number, cacheWrite: number, output: number): void {
  if (cost !== null) dst[0] += cost;
  else dst[2] += calls;
  dst[1] += calls;
  dst[3] += input;
  dst[4] += cacheRead;
  dst[5] += cacheWrite;
  dst[6] += output;
}

function addRowSum(dst: RollupRow, cost: number | null, calls: number, input: number, cacheRead: number, cacheWrite: number, output: number): void {
  if (cost !== null) dst[8] += cost;
  else dst[10] += calls;
  dst[9] += calls;
  dst[11] += input;
  dst[12] += cacheRead;
  dst[13] += cacheWrite;
  dst[14] += output;
}

/// Date-decoupled rollup key: depends only on device UTC offset (`7:<offset>`).
export function usageRollupKey(offset: number): string {
  return `7:${offset}`;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isSum7(v: unknown): boolean {
  if (!Array.isArray(v) || v.length !== 7) return false;
  for (let i = 0; i < 7; i++) if (typeof v[i] !== "number") return false;
  return true;
}

function isStrOrNull(v: unknown): boolean {
  return v === null || typeof v === "string";
}

function isNumRecord(v: unknown): boolean {
  if (!isPlainRecord(v)) return false;
  for (const n of Object.values(v)) if (typeof n !== "number") return false;
  return true;
}

/// O(1) tag check for already-validated usage rollup objects on the hot view projection path.
export function isUsageRollupTag(v: unknown): v is UsageRollup {
  return isPlainRecord(v) && v._rollup === 6;
}

export function isUsageRollup(v: unknown): v is UsageRollup {
  if (!isPlainRecord(v) || v._rollup !== 6) return false;
  if (!isStrOrNull(v.maxDay)) return false;
  if (
    !isPlainRecord(v.dayTotals) ||
    !isPlainRecord(v.people) ||
    !isPlainRecord(v.chatMaxDayCounts) ||
    !isPlainRecord(v.deletedMaxDayCounts) ||
    !isPlainRecord(v.deletedDays) ||
    !isPlainRecord(v.cmftDays) ||
    !Array.isArray(v.rows) ||
    !Array.isArray(v.chats)
  ) {
    return false;
  }
  for (const r of v.rows) {
    if (!Array.isArray(r) || r.length < 15) return false;
    if (
      typeof r[0] !== "string" ||
      !isStrOrNull(r[1]) ||
      typeof r[2] !== "number" ||
      !isStrOrNull(r[3]) ||
      typeof r[4] !== "string" ||
      !isStrOrNull(r[5]) ||
      !isStrOrNull(r[6]) ||
      typeof r[7] !== "number"
    ) {
      return false;
    }
    for (let i = 8; i < 15; i++) if (typeof r[i] !== "number") return false;
  }
  for (const s of Object.values(v.dayTotals)) if (!isSum7(s)) return false;
  for (const s of Object.values(v.deletedDays)) if (!isSum7(s)) return false;
  for (const n of Object.values(v.chatMaxDayCounts)) if (typeof n !== "number") return false;
  for (const n of Object.values(v.deletedMaxDayCounts)) if (typeof n !== "number") return false;
  for (const cd of Object.values(v.cmftDays)) {
    if (!isPlainRecord(cd) || !isSum7(cd.sum) || !isNumRecord(cd.models)) return false;
  }
  for (const c of v.chats) {
    if (
      !isPlainRecord(c) ||
      (typeof c.thread !== "string" && typeof c.thread !== "number") ||
      typeof c.title !== "string" ||
      typeof c.surface !== "string" ||
      typeof c.archived !== "boolean" ||
      typeof c.managed !== "boolean" ||
      typeof c.home !== "string" ||
      !isPlainRecord(c.days)
    ) {
      return false;
    }
    for (const cday of Object.values(c.days)) {
      if (!isPlainRecord(cday) || !isSum7(cday.sum) || !Array.isArray(cday.who) || !isNumRecord(cday.models)) {
        return false;
      }
      for (const w of cday.who) {
        if (
          !Array.isArray(w) ||
          w.length < 4 ||
          !isStrOrNull(w[0]) ||
          !isStrOrNull(w[1]) ||
          typeof w[2] !== "boolean" ||
          typeof w[3] !== "number"
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/// Whether `rollup` can answer the 7-day window ending on `today` (true for same day, next day, weekends, etc.;
/// false only when the device clock moved backward before `rollup.maxDay`).
export function rollupCoversToday(rollup: UsageRollup, today: string): boolean {
  return rollup.maxDay === null || today >= rollup.maxDay;
}

type ChatDayAccum = {
  ord: number;
  firstSession: string;
  sum: RollupSum;
  who: Map<string, [string | null, string | null, boolean, number]>;
  models: Map<string, number>;
};

type ChatAccum = {
  ord: number;
  thread: string;
  title: string;
  surface: string;
  archived: boolean;
  managed: boolean;
  home: string;
  maxDay: string;
  days: Map<string, ChatDayAccum>;
};

type RankedChat = {
  ord: number;
  thread: string;
  title: string;
  cost: number;
  calls: number;
};

function compareListOrder(a: RankedChat, b: RankedChat): number {
  if (b.cost !== a.cost) return b.cost - a.cost;
  if (b.calls !== a.calls) return b.calls - a.calls;
  if (a.title !== b.title) return a.title < b.title ? -1 : 1;
  return a.ord - b.ord;
}

function compareChartOrder(a: RankedChat, b: RankedChat): number {
  if (b.cost !== a.cost) return b.cost - a.cost;
  if (a.title !== b.title) return a.title < b.title ? -1 : 1;
  return a.ord - b.ord;
}

function insertBoundedTop(top: RankedChat[], item: RankedChat, cap: number, cmp: (a: RankedChat, b: RankedChat) => number): void {
  if (top.length === cap && cmp(item, top[cap - 1]!) >= 0) return;
  let pos = top.length;
  while (pos > 0 && cmp(item, top[pos - 1]!) < 0) pos--;
  if (pos >= cap) return;
  top.splice(pos, 0, item);
  if (top.length > cap) top.pop();
}

const textOf = (r: J, k: string): string | null => (typeof get(r, k) === "string" ? (r[k] as string) : null);

/// Build a compact, date-decoupled 7-day rollup from a station's 60-day usage document.
export function buildUsageRollup(doc: J, offset: number): UsageRollup | null {
  if (!isObject(doc)) return null;
  const from = typeof get(doc, "from") === "number" ? (doc.from as number) : null;
  const since = typeof get(doc, "since") === "number" ? (doc.since as number) : null;
  const rawDetailSince = get(doc, "detailSince");
  const detailSince = typeof rawDetailSince === "number" && Number.isFinite(rawDetailSince) ? rawDetailSince : undefined;
  const firstDetailDay = detailSince !== undefined ? localDay(detailSince, offset) : null;
  const reading = get(doc, "reading") === true;
  const detailsPreparing = get(doc, "detailsPreparing") === true;
  const historyPending = get(doc, "historyPending") === true;
  const historyUnavailable = get(doc, "historyUnavailable") === true;
  const fullHistory = get(doc, "history");
  const hasHistory = isObject(fullHistory);
  const partialHistory = isObject(get(doc, "partialHistory")) ? get(doc, "partialHistory") : undefined;
  const hasRemoteRuns = Array.isArray(get(doc, "remoteRuns"));
  const rawOwners = get(doc, "owners");
  const hasOwners = isObject(rawOwners);
  const prices = isObject(get(doc, "prices")) ? get(doc, "prices") : undefined;
  const profiles = isObject(get(doc, "profiles")) ? get(doc, "profiles") : undefined;
  const stationThreads = get(doc, "threads") ?? null;
  const stationPeople = get(doc, "people") ?? null;
  const stationOwners = hasOwners ? rawOwners : null;

  // P1-6: Retain ALL people entries (sorted by key) so cross-station identity merge matches 60d doc 100%.
  const people: Record<string, J> = {};
  if (isObject(stationPeople)) {
    const pkeys = Object.keys(stationPeople).sort();
    for (const pk of pkeys) {
      const p = stationPeople[pk];
      if (isObject(p)) people[pk] = p;
    }
  }

  const rawRows = get(doc, "rows");
  const rowsList = Array.isArray(rawRows) ? rawRows : [];

  // Pass 1: find maxDay and accumulate dayTotals across all 60 days >= firstDetailDay (skipped while detailsPreparing).
  let maxDay: string | null = null;
  const dayTotalsMap = new Map<string, RollupSum>();
  if (!detailsPreparing) {
    for (let i = 0; i < rowsList.length; i++) {
      const r = rowsList[i];
      const day = textOf(r, "day");
      if (day === null) continue;
      if (firstDetailDay !== null && day < firstDetailDay) continue;
      if (maxDay === null || day > maxDay) maxDay = day;
      const rowCost: number | null = typeof get(r, "cost") === "number" ? (r.cost as number) : null;
      const rowCalls = typeof get(r, "calls") === "number" ? (r.calls as number) : 0;
      const rowInput = typeof get(r, "input") === "number" ? (r.input as number) : 0;
      const rowCacheRead = typeof get(r, "cacheRead") === "number" ? (r.cacheRead as number) : 0;
      const rowCacheWrite = typeof get(r, "cacheWrite") === "number" ? (r.cacheWrite as number) : 0;
      const rowOutput = typeof get(r, "output") === "number" ? (r.output as number) : 0;
      let dt = dayTotalsMap.get(day);
      if (dt === undefined) {
        dt = emptySum();
        dayTotalsMap.set(day, dt);
      }
      addSum(dt, rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
    }
  }

  const dayTotals: Record<string, RollupSum> = {};
  for (const d of [...dayTotalsMap.keys()].sort()) {
    dayTotals[d] = dayTotalsMap.get(d)!;
  }

  const rowMap = new Map<string, RollupRow>();
  const chatMap = new Map<string, ChatAccum>();
  let nextChatOrd = 0;
  const deletedMaxDay = new Map<string, string>();
  const deletedDaysMap = new Map<string, RollupSum>();
  const cmftDaysMap = new Map<string, { sum: RollupSum; models: Map<string, number> }>();

  const winStart = maxDay !== null ? shiftDay(maxDay, -6) : null;
  const effStart = winStart !== null && firstDetailDay !== null && firstDetailDay > winStart ? firstDetailDay : winStart;

  // Pass 2: aggregate 7-day detail window [effStart .. maxDay] honoring `detailSince`.
  if (effStart !== null && maxDay !== null) {
    for (let i = 0; i < rowsList.length; i++) {
      const r = rowsList[i];
      const day = textOf(r, "day");
      if (day === null || day < effStart || day > maxDay) continue;
      const rowCost: number | null = typeof get(r, "cost") === "number" ? (r.cost as number) : null;
      const rowCalls = typeof get(r, "calls") === "number" ? (r.calls as number) : 0;
      const rowInput = typeof get(r, "input") === "number" ? (r.input as number) : 0;
      const rowCacheRead = typeof get(r, "cacheRead") === "number" ? (r.cacheRead as number) : 0;
      const rowCacheWrite = typeof get(r, "cacheWrite") === "number" ? (r.cacheWrite as number) : 0;
      const rowOutput = typeof get(r, "output") === "number" ? (r.output as number) : 0;
      const rawPerson = textOf(r, "person");
      const session = textOf(r, "session") ?? "";
      const managed = session.startsWith(CMFT_SESSION);
      const rawAutomated = rawPerson === AUTOMATED;
      const ownerRef = rawAutomated && !managed && session !== "" ? textOf(stationOwners, session) : null;
      const resolvedOwner = ownerRef !== null && ownerRef !== "" && ownerRef !== AUTOMATED ? ownerRef : null;
      const profile = textOf(r, "profile") ?? "";
      const rawModel = textOf(r, "model");
      const rawBilling = textOf(r, "billing");
      const billing = rawBilling === "api" || rawBilling === "subscription" || rawBilling === "other" ? rawBilling : null;
      const priced = rowCost !== null;
      const cost = rowCost ?? 0;
      const weight = cost > 0 ? cost : rowCalls * 1e-9;

      const rkey = `${day}\x01${rawPerson ?? "\x00"}\x01${managed ? "1" : "0"}\x01${resolvedOwner ?? ""}\x01${profile}\x01${rawModel ?? "\x00"}\x01${billing ?? ""}\x01${priced ? "1" : "0"}`;
      let row = rowMap.get(rkey);
      if (row === undefined) {
        row = [day, rawPerson, managed ? 1 : 0, resolvedOwner, profile, rawModel, billing, priced ? 1 : 0, 0, 0, 0, 0, 0, 0, 0];
        rowMap.set(rkey, row);
      }
      addRowSum(row, rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);

      const thread = typeof get(r, "thread") === "number" && Number.isInteger(r.thread) && r.thread >= 0 ? (r.thread as number) : null;
      const threadId = thread !== null ? String(thread) : null;
      const known = threadId !== null && stationThreads !== null ? get(stationThreads, threadId) : undefined;
      const knownTitle = isObject(known) && typeof known.title === "string" ? known.title : null;
      const titled = threadId !== null && knownTitle !== null;

      if (titled && threadId !== null && isObject(known) && knownTitle !== null) {
        let c = chatMap.get(threadId);
        if (c === undefined) {
          const home = typeof known.home === "string" ? known.home : "";
          c = {
            ord: nextChatOrd++,
            thread: threadId,
            title: knownTitle,
            surface: typeof known.surface === "string" ? known.surface : "",
            archived: known.archived === true,
            managed,
            home,
            maxDay: day,
            days: new Map(),
          };
          chatMap.set(threadId, c);
        } else if (day > c.maxDay) {
          c.maxDay = day;
        }
        let cday = c.days.get(day);
        if (cday === undefined) {
          cday = { ord: i, firstSession: session, sum: emptySum(), who: new Map(), models: new Map() };
          c.days.set(day, cday);
        }
        addSum(cday.sum, rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
        const wkey = `${rawPerson ?? "\x00"}\x01${resolvedOwner ?? ""}\x01${managed ? "1" : "0"}`;
        const prevWho = cday.who.get(wkey);
        if (prevWho === undefined) cday.who.set(wkey, [rawPerson, resolvedOwner, managed, weight]);
        else prevWho[3] += weight;
        if (rawModel !== null && rawModel !== "") cday.models.set(rawModel, (cday.models.get(rawModel) ?? 0) + weight);
      } else if (managed) {
        let cd = cmftDaysMap.get(day);
        if (cd === undefined) {
          cd = { sum: emptySum(), models: new Map() };
          cmftDaysMap.set(day, cd);
        }
        addSum(cd.sum, rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
        if (rawModel !== null && rawModel !== "") cd.models.set(rawModel, (cd.models.get(rawModel) ?? 0) + weight);
      } else {
        const delKey = threadId !== null ? `t:${threadId}` : `s:${session}`;
        const prevMax = deletedMaxDay.get(delKey);
        if (prevMax === undefined || day > prevMax) deletedMaxDay.set(delKey, day);
        let dd = deletedDaysMap.get(day);
        if (dd === undefined) {
          dd = emptySum();
          deletedDaysMap.set(day, dd);
        }
        addSum(dd, rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
      }
    }
  }

  // Max-day histograms for exact distinct chat counts across any suffix window [start .. maxDay].
  const chatMaxDayCounts: Record<string, number> = {};
  for (const c of chatMap.values()) {
    chatMaxDayCounts[c.maxDay] = (chatMaxDayCounts[c.maxDay] ?? 0) + 1;
  }
  const deletedMaxDayCounts: Record<string, number> = {};
  for (const d of deletedMaxDay.values()) {
    deletedMaxDayCounts[d] = (deletedMaxDayCounts[d] ?? 0) + 1;
  }

  // Union of Top 24 (list order) ∪ Top 6 (chart order) across all 7 suffix windows S_0..S_6,
  // computed separately for named (`title !== ""`) and empty-title (`title === ""`) chats so
  // locale-dependent fallback titles ("新对话" / "New chat") never alter Top-24 / Top-6 equivalence.
  const keptChatKeys = new Set<string>();
  if (maxDay !== null && chatMap.size > 0) {
    for (let k = 0; k < 7; k++) {
      const start = shiftDay(maxDay, -6 + k);
      const topListNamed: RankedChat[] = [];
      const topChartNamed: RankedChat[] = [];
      const topListEmpty: RankedChat[] = [];
      const topChartEmpty: RankedChat[] = [];
      for (const c of chatMap.values()) {
        if (c.maxDay < start) continue;
        let cost = 0;
        let calls = 0;
        let winOrd = Number.MAX_SAFE_INTEGER;
        for (const [d, cd] of c.days) {
          if (d >= start) {
            cost += cd.sum[0];
            calls += cd.sum[1];
            if (cd.ord < winOrd) winOrd = cd.ord;
          }
        }
        if (calls === 0 && cost === 0) continue;
        const ranked: RankedChat = { ord: winOrd, thread: c.thread, title: c.title, cost, calls };
        if (c.title === "") {
          insertBoundedTop(topListEmpty, ranked, TOP_LIST_K, compareListOrder);
          insertBoundedTop(topChartEmpty, ranked, TOP_CHART_K, compareChartOrder);
        } else {
          insertBoundedTop(topListNamed, ranked, TOP_LIST_K, compareListOrder);
          insertBoundedTop(topChartNamed, ranked, TOP_CHART_K, compareChartOrder);
        }
      }
      for (const item of topListNamed) keptChatKeys.add(item.thread);
      for (const item of topChartNamed) keptChatKeys.add(item.thread);
      for (const item of topListEmpty) keptChatKeys.add(item.thread);
      for (const item of topChartEmpty) keptChatKeys.add(item.thread);
    }
  }

  // Emit kept chats in original `ord ASC` order so stable sort in `usage.ts` matches 60d full scan identically.
  const keptChats: ChatAccum[] = [];
  for (const ck of keptChatKeys) {
    keptChats.push(chatMap.get(ck)!);
  }
  keptChats.sort((a, b) => a.ord - b.ord);

  const chats: RollupChat[] = keptChats.map((c) => {
    const days: Record<string, RollupChatDay> = {};
    for (const d of [...c.days.keys()].sort()) {
      const cd = c.days.get(d)!;
      const who: [string | null, string | null, boolean, number][] = [...cd.who.values()];
      const models: Record<string, number> = {};
      for (const [mk, mv] of cd.models) models[mk] = mv;
      days[d] = { ord: cd.ord, firstSession: cd.firstSession, sum: cd.sum, who, models };
    }
    return { thread: c.thread, title: c.title, surface: c.surface, archived: c.archived, managed: c.managed, home: c.home, days };
  });

  const deletedDays: Record<string, RollupSum> = {};
  for (const d of [...deletedDaysMap.keys()].sort()) {
    deletedDays[d] = deletedDaysMap.get(d)!;
  }

  const cmftDays: Record<string, RollupCmftDay> = {};
  for (const d of [...cmftDaysMap.keys()].sort()) {
    const cd = cmftDaysMap.get(d)!;
    const models: Record<string, number> = {};
    for (const [mk, mv] of cd.models) models[mk] = mv;
    cmftDays[d] = { sum: cd.sum, models };
  }

  return {
    _rollup: 6,
    maxDay,
    from,
    since,
    ...(detailSince !== undefined ? { detailSince } : {}),
    reading,
    detailsPreparing,
    historyPending,
    historyUnavailable,
    hasHistory,
    hasRemoteRuns,
    hasOwners,
    ...(hasHistory ? { history: fullHistory } : {}),
    ...(partialHistory !== undefined ? { partialHistory } : {}),
    ...(prices !== undefined ? { prices } : {}),
    ...(profiles !== undefined ? { profiles } : {}),
    people,
    dayTotals,
    rows: [...rowMap.values()],
    chats,
    chatMaxDayCounts,
    deletedMaxDayCounts,
    deletedDays,
    cmftDays,
  };
}

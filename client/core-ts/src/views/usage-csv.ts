// Full untruncated CSV export for the `usage.csv` local read-only RPC,
// 1:1 with `pion/client-core/packages/present/src/usage_csv.pion`.
import { t } from "../i18n.ts";
import * as present from "../present.ts";
import * as model from "../shapes/model.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import {
  AUTOMATED,
  CMFT_MANAGED,
  DELETED_CHATS,
  localDay,
  personRef,
  profileBilling,
  type BillingKind,
  type Source,
  type UsagePick,
} from "./usage.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

const DAY_MS = 86_400_000;
const ONLY = ["people", "profiles", "models"];
const CMFT_SESSION = "channel:";

const okOf = (v: Source["value"]): J => (v !== undefined && "ok" in v ? v.ok : undefined);
const heldOffline = (s: Source): J => {
  if (s.online) return undefined;
  const value = okOf(s.value);
  return value !== undefined && get(value, "detailsPreparing") !== true ? value : undefined;
};
const counted = (s: Source): boolean => s.online || heldOffline(s) !== undefined;

function dayLabel(day: string): string {
  const part = (a: number, b: number) => {
    const n = Number(day.slice(a, b));
    return Number.isInteger(n) ? n : 0;
  };
  return `${part(5, 7)}/${part(8, 10)}`;
}

/// Sanitize a workspace scope string into a safe filename token.
export function sanitizeCsvScope(scope: string): string {
  let out = "";
  for (let i = 0; i < scope.length; i++) {
    const c = scope.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;
    out += ok ? scope[i] : "_";
  }
  return out === "" ? "workspace" : out;
}

/// RFC-4180 CSV text cell escaping with spreadsheet formula injection defense.
/// Any text starting with `=`, `+`, `-`, `@`, `\t`, or `\r` is prefixed with `'` so Excel/Sheets
/// never evaluate user-controlled titles, emails, or model names as formulas.
export function csvText(raw: string): string {
  let s = raw;
  if (s.length > 0) {
    const c = s.charCodeAt(0);
    if (c === 61 || c === 43 || c === 45 || c === 64 || c === 9 || c === 13) {
      s = `'${s}`;
    }
  }
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvInt(n: number): string {
  const r = Math.round(n);
  return r === 0 ? "0" : String(r);
}

function csvUsd(n: number): string {
  const v = Math.abs(n) < 1e-12 ? 0 : n;
  return v.toFixed(6);
}

class CsvBucket {
  calls = 0;
  unpriced = 0;
  input = 0;
  cacheRead = 0;
  cacheWrite = 0;
  output = 0;
  totalCost = 0;
  apiCost = 0;
  subCost = 0;
  otherCost = 0;

  add(cost: number | null, calls: number, input: number, cacheRead: number, cacheWrite: number, output: number, billing: BillingKind): void {
    if (cost !== null) {
      this.totalCost += cost;
      if (billing === "api") this.apiCost += cost;
      else if (billing === "subscription") this.subCost += cost;
      else this.otherCost += cost;
    } else {
      this.unpriced += calls;
    }
    this.calls += calls;
    this.input += input;
    this.cacheRead += cacheRead;
    this.cacheWrite += cacheWrite;
    this.output += output;
  }

  tokens(): number {
    return this.input + this.cacheRead + this.cacheWrite + this.output;
  }
}

type CsvRowItem = {
  key: string;
  title: string;
  billing: string;
  deleted: boolean;
  bucket: CsvBucket;
};

function formatRow(section: string, key: string, name: string, billing: string, b: CsvBucket): string {
  return [
    csvText(section),
    csvText(key),
    csvText(name),
    csvText(billing),
    csvInt(b.calls),
    csvInt(b.unpriced),
    csvInt(b.input),
    csvInt(b.cacheRead),
    csvInt(b.cacheWrite),
    csvInt(b.output),
    csvInt(b.tokens()),
    csvUsd(b.totalCost),
    csvUsd(b.apiCost),
    csvUsd(b.subCost),
    csvUsd(b.otherCost),
  ].join(",");
}

function sortItems(items: CsvRowItem[]): CsvRowItem[] {
  return [...items].sort(
    (a, b) =>
      (a.deleted ? 1 : 0) - (b.deleted ? 1 : 0) ||
      b.bucket.totalCost - a.bucket.totalCost ||
      b.bucket.calls - a.bucket.calls ||
      (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
  );
}

const CSV_HEADER =
  "section,key,name,billing,calls,unpriced_calls,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,total_tokens,total_cost_usd,api_cost_usd,subscription_est_usd,other_cost_usd";

/// Generate a complete, untruncated UTF-8 BOM CSV export matching the current usage filter.
export function usageCsv(
  sources: Source[],
  scope: string,
  daysAsked: number,
  now: number,
  offset: number,
  me: J,
  members: J[],
  pick: UsagePick = {},
  accounts: J[] = [],
): { filename: string; csv: string } {
  const days = Math.min(Math.max(daysAsked, 1), 30);
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(localDay(now - i * DAY_MS, offset));
  const first = dayList[0]!;
  const today = localDay(now, offset);
  const onlyList = get(pick.only, "list");
  const onlyKey = get(pick.only, "key");
  const only: { list: string; key: string } | null =
    typeof onlyList === "string" && ONLY.includes(onlyList) && typeof onlyKey === "string" ? { list: onlyList, key: onlyKey } : null;
  const dayOnly = typeof pick.day === "string" && dayList.includes(pick.day) ? pick.day : null;
  const autoToOwner = pick.autoToOwner === true;

  const summary = new CsvBucket();
  const byDay = new Map<string, CsvBucket>(dayList.map((d) => [d, new CsvBucket()]));
  const people = new Map<string, CsvRowItem>();
  const chats = new Map<string, CsvRowItem>();
  const profiles = new Map<string, CsvRowItem>();
  const models = new Map<string, CsvRowItem>();

  const heard = new Map<string, J>();
  for (const s of sources) {
    if (!counted(s)) continue;
    const people_ = get(get(s.value, "ok"), "people");
    if (!isObject(people_)) continue;
    for (const [ref, p] of Object.entries(people_ as Record<string, J>)) {
      if (!isObject(p)) continue;
      const k = personRef(ref);
      const was = heard.get(k);
      const said = (x: J, f: string) => typeof get(x, f) === "string" && x[f] !== "";
      const score = (x: J) => (said(x, "email") ? 4 : 0) + (said(x, "name") && x.name !== x.id ? 2 : 0) + (said(x, "picture") ? 1 : 0);
      if (was === undefined || score(p) > score(was)) heard.set(k, p);
    }
  }
  const personOf = (stationPeople: J, ref: string | null): J | undefined => {
    if (ref === null) return undefined;
    const here = isObject(get(stationPeople, ref)) ? stationPeople[ref] : undefined;
    const there = heard.get(personRef(ref));
    if (here === undefined) return there;
    if (there === undefined || (typeof get(here, "email") === "string" && here.email !== "")) return here;
    return {
      ...there,
      ...here,
      email: there.email ?? null,
      ...(typeof get(here, "picture") === "string" ? {} : typeof get(there, "picture") === "string" ? { picture: there.picture } : {}),
    };
  };
  const accountOf = new Map<string, J>();
  for (const a of accounts) for (const m of arr(get(a, "members"))) accountOf.set(`${get(m, "station")}/${get(m, "profileId")}`, a);

  const modelCache = new Map<string, { key: string; name: string }>();
  const modelInfo = (m: string): { key: string; name: string } => {
    let hit = modelCache.get(m);
    if (hit === undefined) {
      hit = { key: model.key(m), name: m === "" ? "" : model.name(m) };
      modelCache.set(m, hit);
    }
    return hit;
  };
  const cmftManagedName = t("core-views.usage.cmft_managed");
  const automatedName = t("core-views.usage.automated");
  const unknownPersonName = t("core-views.usage.unknown_person");

  for (const s of sources) {
    if (!s.online && heldOffline(s) === undefined) continue;
    if (s.value === undefined || "err" in s.value) continue;
    const value = s.value.ok as J;
    if (get(value, "detailsPreparing") === true) continue;
    const threads = get(value, "threads") ?? null;
    const stationPeople = get(value, "people") ?? null;
    const stationProfiles = get(value, "profiles") ?? null;
    const stationOwners = get(value, "owners") ?? null;
    const resolvedPeople = new Map<string | null, { knownPerson: J; personKey: string; name: string }>();
    const resolvePerson = (reference: string | null) => {
      let hit = resolvedPeople.get(reference);
      if (hit !== undefined) return hit;
      const knownPerson = personOf(stationPeople, reference);
      const person = present.person(knownPerson !== undefined ? knownPerson : { id: reference ?? "", name: unknownPersonName, email: null }, me, members);
      const personKey = (
        typeof person.email === "string" && person.email !== ""
          ? person.email
          : reference !== null
            ? personRef(reference)
            : typeof person.id === "string"
              ? person.id
              : ""
      ).toLowerCase();
      const name = typeof person.shown?.display === "string" ? person.shown.display : "";
      hit = { knownPerson, personKey, name };
      resolvedPeople.set(reference, hit);
      return hit;
    };
    const detailSince = get(value, "detailSince");
    const firstDetailDay = typeof detailSince === "number" && Number.isFinite(detailSince) ? localDay(detailSince, offset) : null;
    const text = (r: J, k: string): string | null => (typeof get(r, k) === "string" ? r[k] : null);

    for (const row of arr(get(value, "rows"))) {
      const day = typeof get(row, "day") === "string" ? row.day : "";
      if (firstDetailDay !== null && day < firstDetailDay) continue;
      const dayBucket = byDay.get(day);
      if (dayBucket === undefined) continue;
      if (dayOnly !== null && day !== dayOnly) continue;

      const rawReference = text(row, "person");
      const session = text(row, "session") ?? "";
      const managed = session.startsWith(CMFT_SESSION);
      const rawAutomated = rawReference === AUTOMATED;
      const ownerRef = rawAutomated && !managed && session !== "" ? text(stationOwners, session) : null;
      const resolvedOwner = ownerRef !== null && ownerRef !== "" && ownerRef !== AUTOMATED ? ownerRef : null;
      const reference = autoToOwner && resolvedOwner !== null ? resolvedOwner : rawReference;
      const automated = reference === AUTOMATED;

      let personKey: string;
      let name: string;
      if (automated) {
        personKey = managed ? CMFT_MANAGED : AUTOMATED;
        name = managed ? cmftManagedName : automatedName;
      } else {
        const resolved = resolvePerson(reference);
        if (managed && resolved.knownPerson === undefined) {
          personKey = CMFT_MANAGED;
          name = cmftManagedName;
        } else {
          personKey = resolved.personKey;
          name = resolved.name;
        }
      }

      const thread = typeof get(row, "thread") === "number" && Number.isInteger(row.thread) && row.thread >= 0 ? (row.thread as number) : null;
      const known = thread !== null ? get(threads, String(thread)) : undefined;
      const ownChatKey = `${s.address}/${thread !== null ? thread : session}`;
      const chatKey = typeof get(known, "title") === "string" ? ownChatKey : managed ? CMFT_MANAGED : DELETED_CHATS;
      const profile = text(row, "profile") ?? "";
      const account = accountOf.get(`${s.address}/${profile}`);
      const profileKey = account !== undefined && typeof get(account, "key") === "string" && account.key !== "" ? (account.key as string) : `${s.address}/${profile}`;
      const m = text(row, "model") ?? "";
      const mi = modelInfo(m);

      if (only !== null) {
        const matched = only.list === "people" ? personKey : only.list === "profiles" ? profileKey : mi.key;
        if (matched !== only.key) continue;
      }

      const rowCost: number | null = typeof get(row, "cost") === "number" ? (row.cost as number) : null;
      const rowCalls = typeof get(row, "calls") === "number" ? (row.calls as number) : 0;
      const rowInput = typeof get(row, "input") === "number" ? (row.input as number) : 0;
      const rowCacheRead = typeof get(row, "cacheRead") === "number" ? (row.cacheRead as number) : 0;
      const rowCacheWrite = typeof get(row, "cacheWrite") === "number" ? (row.cacheWrite as number) : 0;
      const rowOutput = typeof get(row, "output") === "number" ? (row.output as number) : 0;
      const billing = profileBilling(account, get(stationProfiles, profile));

      summary.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);
      dayBucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let pItem = people.get(personKey);
      if (pItem === undefined) {
        pItem = { key: personKey, title: name, billing: "", deleted: false, bucket: new CsvBucket() };
        people.set(personKey, pItem);
      }
      pItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let cItem = chats.get(chatKey);
      if (cItem === undefined) {
        if (chatKey === DELETED_CHATS) {
          cItem = { key: chatKey, title: t("core-views.usage.deleted_chat"), billing: "", deleted: true, bucket: new CsvBucket() };
        } else if (chatKey === CMFT_MANAGED) {
          cItem = { key: chatKey, title: cmftManagedName, billing: "", deleted: false, bucket: new CsvBucket() };
        } else {
          const title = known.title || t("core-views.new_chat");
          cItem = { key: chatKey, title, billing: "", deleted: false, bucket: new CsvBucket() };
        }
        chats.set(chatKey, cItem);
      }
      cItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let prItem = profiles.get(profileKey);
      if (prItem === undefined) {
        const pname = get(get(stationProfiles, profile), "name");
        const atitle = get(account, "title");
        const title =
          typeof atitle === "string" && atitle !== ""
            ? atitle
            : typeof pname === "string" && pname !== ""
              ? pname
              : profile === ""
                ? t("core-views.usage.unknown_account")
                : t("core-views.usage.deleted_account", { profile });
        prItem = { key: profileKey, title, billing, deleted: false, bucket: new CsvBucket() };
        profiles.set(profileKey, prItem);
      }
      prItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let mItem = models.get(mi.key);
      if (mItem === undefined) {
        mItem = { key: mi.key, title: m === "" ? t("core-views.usage.unknown_which_model") : mi.name, billing: "", deleted: false, bucket: new CsvBucket() };
        models.set(mi.key, mItem);
      }
      mItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);
    }
  }

  const lines: string[] = [CSV_HEADER];
  const dayShown = dayOnly !== null ? (dayOnly === today ? t("core-views.usage.today") : dayLabel(dayOnly)) : null;
  const periodKey = dayOnly ?? `${first}..${today}`;
  const periodName = dayShown ?? t("core-views.usage.period", { n: days });
  lines.push(formatRow("summary", periodKey, periodName, "", summary));

  for (const d of dayList) {
    if (dayOnly !== null && d !== dayOnly) continue;
    const b = byDay.get(d)!;
    lines.push(formatRow("daily", d, dayLabel(d), "", b));
  }
  for (const item of sortItems([...profiles.values()])) {
    lines.push(formatRow("profiles", item.key, item.title, item.billing, item.bucket));
  }
  for (const item of sortItems([...people.values()])) {
    lines.push(formatRow("people", item.key, item.title, "", item.bucket));
  }
  for (const item of sortItems([...models.values()])) {
    lines.push(formatRow("models", item.key, item.title, "", item.bucket));
  }
  for (const item of sortItems([...chats.values()])) {
    lines.push(formatRow("chats", item.key, item.title, "", item.bucket));
  }

  const safeScope = sanitizeCsvScope(scope);
  const filename = dayOnly !== null ? `usage-${safeScope}-${dayOnly}.csv` : `usage-${safeScope}-${days}d-${today}.csv`;
  return { filename, csv: `\uFEFF${lines.join("\r\n")}\r\n` };
}

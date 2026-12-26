// Other stations' `outflowChats` and `outflowUsage` of this station (peer.ts `peerRead`), and this station's own
// (module.ts `readsFor` `here`), one answer serving every asker while nothing it was made of changed, as the Pion
// station keeps them (pion/station-host host_sessions comma_chats_cache.pion, comma_usage_cache.pion).
// As a chat here moves, or a minute after this station spends, every other station of the workspace reads it within a
// second or two, each with its own now: asked of the reader one at a time, the same read queued twenty deep. Asks of
// one answer read at once share that read (`inFlight`); an answer read whole while nothing moved is kept.
// What an answer is made of: the store (`dbStamp`: this connection's own writes by `total_changes()`, another's commit
// by `PRAGMA data_version`, a schema change by `PRAGMA schema_version`), the people files and the config (`auxSig`),
// and the ask without its now. A usage answer also keeps what the usage it was read from was (`usageDbSig`): a busy
// station writes its other tables every second, so with that the same a store moved on only elsewhere still says it.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Lang } from "../ops/i18n.ts";

type Json = any;

/// Answers kept at most (the latest used last), and their text at most in all (matching Pion `comma_chats_cache.pion`
/// and `comma_usage_cache.pion`).
export const CHATS_CAP = 32;
export const CHATS_MAX_BYTES = 16 * 1024 * 1024;
export const USAGE_CAP = 16;
export const USAGE_MAX_BYTES = 8 * 1024 * 1024;
const QUARTER_MS = 900_000;
/// A span of usage read at once, at most (readops_usage usagepage.pion `SPAN_MAX_MS`).
const SPAN_MAX_MS = 32 * 24 * 60 * 60_000;
/// The files `outflow_person` reads beside `config.json` (readops_usage outflow.pion `teams_with`).
export const PEOPLE_FILES = [
  "remote-connects.json", "slack-names.json", "feishu-names.json", "comma-names.json", "group-names.json",
  "weixin-names.json", "telegram-names.json",
];

/// What the store is now, as every write to it moves it; null where it cannot be told (closed, or inside a write of
/// this connection's own, which a reader on another cannot see yet): then nothing is kept.
export function dbStamp(db: DatabaseSync): string | null {
  try {
    if (!db.isOpen || db.isTransaction) return null;
    const v = db.prepare("SELECT total_changes() AS c").get() as { c: number };
    const d = db.prepare("PRAGMA data_version").get() as { data_version: number };
    const s = db.prepare("PRAGMA schema_version").get() as { schema_version: number };
    return `${d.data_version}:${s.schema_version}:${v.c}`;
  } catch {
    return null;
  }
}

/// What the people files and the config are now (each `mtime:size:inode`, `-` for none); null where one cannot be
/// looked at.
export async function auxSig(data: string): Promise<string | null> {
  const parts = await Promise.all([...PEOPLE_FILES, "config.json"].map(async (f) => {
    try {
      const s = await stat(join(data, f), { bigint: true });
      return `${s.mtimeNs}:${s.size}:${s.ino}`;
    } catch (e) {
      return (e as { code?: string })?.code === "ENOENT" ? "-" : null;
    }
  }));
  return parts.includes(null) ? null : parts.join("\0");
}

const has = (db: DatabaseSync, table: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

/// What an answer of `ws` (`home`: and of no workspace) is read from, as five rows' keys say it: its scopes' totals,
/// the usage span's start and the rollup's `since`, the last call's rowid and the latest quarter (comma_usage_cache.pion
/// `usage_db_sig`). Null: a store from before the totals or the span, or not read.
export function usageDbSig(db: DatabaseSync, ws: string, home: boolean): string | null {
  try {
    for (const t of ["usage_scope_totals", "usage_span", "usage_15m_meta"]) if (!has(db, t)) return null;
    const r = db.prepare("SELECT (SELECT group_concat(s.scope || ':' || s.calls || ':' || s.tokens, ',') FROM usage_scope_totals s WHERE s.scope IN (?1, ?2)) AS t, (SELECT first_at FROM usage_span WHERE id = 1) AS f, (SELECT since FROM usage_15m_meta WHERE id = 1) AS m, (SELECT MAX(rowid) FROM usage) AS r, (SELECT MAX(quarter) FROM usage_15m) AS q")
      .get(ws, home ? "" : ws) as Record<string, unknown> | undefined;
    return r === undefined ? null : ["t", "f", "m", "r", "q"].map((c) => JSON.stringify(r[c] ?? null)).join("\0");
  } catch {
    return null;
  }
}

/// The latest call counted (ms): of the latest quarter kept, its sessions' calls from its start; none counted there,
/// the quarter's end. Null: no quarter kept. Undefined: not read.
export function usageMaxAt(db: DatabaseSync): number | null | undefined {
  try {
    const q = (db.prepare("SELECT MAX(quarter) AS q FROM usage_15m").get() as { q: number | null } | undefined)?.q ?? null;
    if (q === null) return null;
    const m = (db.prepare("SELECT MAX(u.at) AS m FROM (SELECT DISTINCT c.session FROM usage_15m c INDEXED BY usage_15m_quarter WHERE c.quarter = ?1) e CROSS JOIN usage u INDEXED BY usage_session ON u.session = e.session AND u.at >= ?2 WHERE u.rollup_counted = 1")
      .get(q, q * QUARTER_MS) as { m: number | null } | undefined)?.m ?? null;
    return m ?? (q + 1) * QUARTER_MS;
  } catch {
    return undefined;
  }
}

/// A value as JSON with every object's keys in order.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x === undefined ? null : x)).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const keys = Object.keys(v).filter((k) => (v as Json)[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Json)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/// What an `outflowChats` answer is asked by, but for the asker's now (which the reader does not read) and its words
/// (said by the language): the language and every other field of the ask (its workspace and pages too).
export function chatsCacheKey(lang: Lang, args: Json): string {
  const rest: Record<string, unknown> = {};
  if (args !== null && typeof args === "object") for (const [k, v] of Object.entries(args)) if (k !== "now" && k !== "words") rest[k] = v;
  return `${lang}\0${canonical(rest)}`;
}

const whole = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? v : 0);

/// What an `outflowUsage` reads of its args (usagepage.pion `outflow_usage_span`): `to` at most `SPAN_MAX_MS` after
/// `from`, `tz` within a day.
export function usageSpan(args: Json): { from: number; to: number; tz: number } {
  const from = whole(args?.from), askedTo = whole(args?.to), askedTz = whole(args?.tz);
  return { from, to: askedTo < from + SPAN_MAX_MS ? askedTo : from + SPAN_MAX_MS, tz: Math.min(1440, Math.max(-1440, askedTz)) };
}

/// `{"from":...,"to":...,"tz":...` as `outflow_usage_json` writes it.
export const usageHead = (from: number, to: number, tz: number) => `{"from":${String(from)},"to":${String(to)},"tz":${String(tz)}`;

type UsageAsk = { key: string; ws: string; home: boolean; from: number; to: number; tz: number };

/// An `outflowUsage` this cache may answer: its ends whole numbers, of a workspace; null for any other.
export function usageAsk(lang: Lang, args: Json): UsageAsk | null {
  if (!Number.isSafeInteger(args?.from) || !Number.isSafeInteger(args?.to)) return null;
  const of = args?.ws;
  if (of === null || typeof of !== "object" || typeof of.workspace !== "string" || of.workspace === "") return null;
  const home = of.home === true;
  const { from, to, tz } = usageSpan(args);
  return { key: `${of.workspace}\0${home ? 1 : 0}\0${from}\0${tz}\0${lang}`, ws: of.workspace, home, from, to, tz };
}

/// Whether an answer read until `keptTo` (`maxAt`: the latest call counted as it was; null, none at all) has the rows
/// of one until `to`: the same end, or both past the latest call.
const sameRows = (keptTo: number, maxAt: number | null | undefined, to: number) =>
  keptTo === to || maxAt === null || (maxAt !== undefined && to > maxAt && keptTo > maxAt);

type ChatsKept = { stamp: string; aux: string; answer: string };
type UsageKept = { stamp: string; aux: string; to: number; maxAt: number | null; tail: string; sig: string | null };
type UsageRead = { answer: string; head: string; stands: boolean };
type UsageFlight = { stamp: string; aux: string; to: number; maxAt: number | null | undefined; read: Promise<UsageRead> };

export type CommaReadCacheOptions = {
  chatsMaxBytes?: number;
  usageMaxBytes?: number;
};

/// Drops entries read under another `aux` signature (matching Pion `drop_aux` / `retain`).
function dropStaleAux<T extends { aux: string }>(kept: Map<string, T>, aux: string): void {
  for (const [k, v] of kept) if (v.aux !== aux) kept.delete(k);
}

/// Kept again under `key` as the latest used, dropping oversized values and evicting least-used entries past `cap` or `maxBytes`.
function touch<T>(
  kept: Map<string, T>,
  key: string,
  value: T,
  cap: number,
  maxBytes: number,
  sizeOf: (v: T) => number,
): void {
  kept.delete(key);
  const adding = sizeOf(value);
  if (adding > maxBytes) return;
  let total = adding;
  for (const v of kept.values()) total += sizeOf(v);
  while (kept.size >= cap || total > maxBytes) {
    const oldest = kept.keys().next();
    if (oldest.done) break;
    const evicted = kept.get(oldest.value)!;
    kept.delete(oldest.value);
    total -= sizeOf(evicted);
  }
  kept.set(key, value);
}

export class CommaReadCache {
  readonly #chats = new Map<string, ChatsKept>();
  readonly #usage = new Map<string, UsageKept>();
  readonly #chatsInFlight = new Map<string, Promise<string>>();
  readonly #usageInFlight = new Map<string, UsageFlight>();
  readonly #chatsMaxBytes: number;
  readonly #usageMaxBytes: number;
  #auxNow: Promise<string | null> | null = null;

  readonly db: DatabaseSync;
  readonly data: string;

  constructor(db: DatabaseSync, data: string, options?: CommaReadCacheOptions) {
    this.db = db;
    this.data = data;
    this.#chatsMaxBytes = options?.chatsMaxBytes ?? CHATS_MAX_BYTES;
    this.#usageMaxBytes = options?.usageMaxBytes ?? USAGE_MAX_BYTES;
  }

  /// The read `op` of `args` in `lang`, as `fill` reads it: an `outflowChats` or `outflowUsage` shared with any
  /// asked alike now, or kept from before while nothing it was made of moved; any other read as `fill` gives it.
  answer(op: string, args: Json, lang: Lang, fill: () => Promise<string>): Promise<string> {
    if (op === "outflowChats") return this.#chatsAnswer(chatsCacheKey(lang, args), fill);
    if (op === "outflowUsage") {
      const ask = usageAsk(lang, args);
      if (ask !== null) return this.#usageAnswer(ask, fill);
    }
    return fill();
  }

  /// What the files are as an ask comes: one look shared by every ask that comes while it is under way, so that those
  /// asked together go on together and share one read.
  #aux(): Promise<string | null> {
    if (this.#auxNow !== null) return this.#auxNow;
    const now = auxSig(this.data).finally(() => { if (this.#auxNow === now) this.#auxNow = null; });
    this.#auxNow = now;
    return now;
  }

  async #chatsAnswer(key: string, fill: () => Promise<string>): Promise<string> {
    const aux = await this.#aux();
    const stamp = dbStamp(this.db);
    if (aux === null || stamp === null) return await fill();
    dropStaleAux(this.#chats, aux);
    const kept = this.#chats.get(key);
    if (kept !== undefined && kept.stamp === stamp && kept.aux === aux) {
      touch(this.#chats, key, kept, CHATS_CAP, this.#chatsMaxBytes, (v) => v.answer.length);
      return kept.answer;
    }
    const flight = `${key}\0${stamp}\0${aux}`;
    const flying = this.#chatsInFlight.get(flight);
    if (flying !== undefined) return await flying;
    // (begun after it is listed, so a fill that throws at once still leaves the list)
    const read = Promise.resolve().then(async () => {
      try {
        const answer = await fill();
        // (kept only if the store and the files stand as they were read: one written as it was read could be half in
        // the answer)
        const nowAux = await auxSig(this.data);
        const stands = nowAux === aux && dbStamp(this.db) === stamp;
        if (stands) {
          touch(this.#chats, key, { stamp, aux, answer }, CHATS_CAP, this.#chatsMaxBytes, (v) => v.answer.length);
        } else {
          const cur = this.#chats.get(key);
          if (cur !== undefined && cur.stamp === stamp && cur.aux === aux) this.#chats.delete(key);
        }
        return answer;
      } finally {
        this.#chatsInFlight.delete(flight);
      }
    });
    this.#chatsInFlight.set(flight, read);
    return await read;
  }

  async #usageAnswer(ask: UsageAsk, fill: () => Promise<string>): Promise<string> {
    const aux = await this.#aux();
    const stamp = dbStamp(this.db);
    if (aux === null || stamp === null) return await fill();
    dropStaleAux(this.#usage, aux);
    const { key, from, to, tz } = ask;
    const head = usageHead(from, to, tz);
    const k = this.#usage.get(key);
    if (k !== undefined && k.aux === aux && sameRows(k.to, k.maxAt, to)) {
      if (k.stamp === stamp) {
        touch(this.#usage, key, k, USAGE_CAP, this.#usageMaxBytes, (v) => v.tail.length);
        return head + k.tail;
      }
      // (the store moved on: elsewhere alone, where the usage is as it was; then the stamp is the answer's again)
      if (k.sig !== null && usageDbSig(this.db, ask.ws, ask.home) === k.sig) {
        touch(this.#usage, key, { ...k, stamp }, USAGE_CAP, this.#usageMaxBytes, (v) => v.tail.length);
        return head + k.tail;
      }
    }
    const flying = this.#usageInFlight.get(key);
    if (flying !== undefined && flying.stamp === stamp && flying.aux === aux && sameRows(flying.to, flying.maxAt, to)) {
      const got = await flying.read;
      if (got.head === head) return got.answer;
      if (got.stands && got.answer.startsWith(got.head)) return head + got.answer.slice(got.head.length);
      return await fill();
    }
    const sig = usageDbSig(this.db, ask.ws, ask.home);
    const maxAt = usageMaxAt(this.db);
    const read = Promise.resolve().then(async (): Promise<UsageRead> => {
      try {
        const answer = await fill();
        const nowAux = await auxSig(this.data);
        const nowStamp = dbStamp(this.db);
        const stands = nowAux === aux && nowStamp !== null &&
          (nowStamp === stamp || (sig !== null && usageDbSig(this.db, ask.ws, ask.home) === sig));
        if (stands && maxAt !== undefined && answer.startsWith(head)) {
          touch(this.#usage, key, { stamp: nowStamp, aux, to, maxAt, tail: answer.slice(head.length), sig }, USAGE_CAP, this.#usageMaxBytes, (v) => v.tail.length);
        } else {
          const cur = this.#usage.get(key);
          if (cur !== undefined && cur.stamp === stamp && cur.aux === aux) this.#usage.delete(key);
        }
        return { answer, head, stands };
      } finally {
        if (this.#usageInFlight.get(key)?.read === read) this.#usageInFlight.delete(key);
      }
    });
    this.#usageInFlight.set(key, { stamp, aux, to, maxAt, read });
    return (await read).answer;
  }
}

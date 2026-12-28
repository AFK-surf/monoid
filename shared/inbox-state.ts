// How a person's inbox triage state (dismissed alerts/failures and snoozed items) is carried across their devices
// and stations (station/src/api/routes/inbox-state.ts, client/core-ts/src/views/inbox-state.ts, and Pion equivalents).
// Pure, deterministic LWW per key with bounded entry count and automatic GC of expired snoozes and oldest tombstones.
// `kept` holds the chats a person read in the inbox and keeps there, read (Linear-style), until they take them out: an
// observed-remove set (ORSWOT) of dotted entries under a causal context (`keptCtx`), so a chat taken out is gone with
// no tombstone and no clock, and an older copy never brings it back while one kept elsewhere meanwhile stays.
import { RecordRefusal, canonical } from "./preset-records.ts";

/// One dismissed key: `at` is the client/server timestamp (ms); `deleted: true` is a tombstone undoing the dismissal.
export type InboxDismissed = { at: number; deleted?: true };

/// One snoozed key: hidden until `until` (ms, `0` = explicit unsnooze tombstone); `at` is LWW timestamp; `wakeSeq`
/// allows early wake when a chat receives a newer card/message seq.
export type InboxSnoozed = { until: number; at: number; wakeSeq?: number };

/// Who kept a chat and when: a device's actor, its counter there, the time (ms) and the message read up to where said.
export type KeptDot = [string, number, number] | [string, number, number, number];
/// Reference to a specific dot (`[actor, counter]`) carrying viewer-assigned provenance.
export type KeptDotRef = [string, number];

/// One chat kept in the inbox once read: its dots (every keeping of it not seen taken out, by actor and counter), and
/// what they say of it, made of them: `at` the latest of their times (what it is ordered and evicted by), `seq` the
/// furthest read. `assignedDots` lists the `[actor, counter]` subset of `dots` kept via viewer assignment (omitted when
/// empty). `deleted` is read and taken as nothing (no tombstone is ever written: a chat taken out is left out, its dots
/// still in the context).
export type InboxKept = { at: number; seq?: number; dots?: KeptDot[]; assignedDots?: KeptDotRef[]; deleted?: true };

/// A person's inbox state for one workspace (`GET/PUT /inbox-state`). `kept` is left out where empty, so a state with
/// none reads and writes the same bytes as before it.
export type InboxState = {
  v: 1;
  dismissed: Record<string, InboxDismissed>;
  snoozed: Record<string, InboxSnoozed>;
  kept?: Record<string, InboxKept>;
  /// What of every device's keeping this state has seen (actor: its last counter): a dot it has seen and does not hold
  /// was taken out. Left out where empty.
  keptCtx?: Record<string, number>;
};

/// Maximum HTTP request body size (64 KiB) for `PUT /inbox-state`.
export const INBOX_STATE_BODY_MOST = 65_536;
/// Maximum total entries across `dismissed`, `snoozed` and `kept`.
export const INBOX_STATE_ENTRIES_MOST = 256;
/// The most UTF-8 bytes a state's canonical JSON takes: `{"state":…}` of it stays under `INBOX_STATE_BODY_MOST`, so a
/// merged state (each chat kept carrying a dot of every device) is never refused by a station, one from before too.
export const INBOX_STATE_JSON_MOST = 60_000;
const KEY_MOST = 256;
/// The longest actor a dot or the context names, the most actors the context holds, and the most dots a chat holds.
export const INBOX_ACTOR_MOST = 64;
const ACTORS_MOST = 64;
const DOTS_MOST = 64;

const count = (v: unknown, least: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= least;

export function emptyInboxState(): InboxState {
  return { v: 1, dismissed: {}, snoozed: {} };
}

/// Validates and normalizes an `InboxState` payload; throws `RecordRefusal` on invalid shape or fields.
export function inboxStateOf(raw: unknown): InboxState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecordRefusal("inboxState: {v: 1, dismissed, snoozed}");
  }
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) throw new RecordRefusal("inboxState: v must be 1");
  if (o.dismissed === null || typeof o.dismissed !== "object" || Array.isArray(o.dismissed)) {
    throw new RecordRefusal("inboxState: dismissed must be an object");
  }
  if (o.snoozed === null || typeof o.snoozed !== "object" || Array.isArray(o.snoozed)) {
    throw new RecordRefusal("inboxState: snoozed must be an object");
  }
  const dismissed: Record<string, InboxDismissed> = {};
  for (const [k, v] of Object.entries(o.dismissed as Record<string, unknown>)) {
    if (k.length === 0 || k.length > KEY_MOST) throw new RecordRefusal("inboxState: invalid dismissed key");
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new RecordRefusal("inboxState: invalid dismissed entry");
    const e = v as Record<string, unknown>;
    if (!count(e.at, 0)) throw new RecordRefusal("inboxState: dismissed.at must be a whole number");
    if (e.deleted !== undefined && typeof e.deleted !== "boolean") {
      throw new RecordRefusal("inboxState: dismissed.deleted must be a boolean");
    }
    dismissed[k] = e.deleted === true ? { at: e.at, deleted: true } : { at: e.at };
  }
  const snoozed: Record<string, InboxSnoozed> = {};
  for (const [k, v] of Object.entries(o.snoozed as Record<string, unknown>)) {
    if (k.length === 0 || k.length > KEY_MOST) throw new RecordRefusal("inboxState: invalid snoozed key");
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new RecordRefusal("inboxState: invalid snoozed entry");
    const e = v as Record<string, unknown>;
    if (!count(e.until, 0) || !count(e.at, 0)) {
      throw new RecordRefusal("inboxState: snoozed.until and at must be whole numbers");
    }
    if (e.wakeSeq !== undefined && !count(e.wakeSeq, 0)) {
      throw new RecordRefusal("inboxState: snoozed.wakeSeq must be a whole number");
    }
    snoozed[k] = e.wakeSeq !== undefined ? { until: e.until, at: e.at, wakeSeq: e.wakeSeq } : { until: e.until, at: e.at };
  }
  const kept: Record<string, InboxKept> = {};
  if (o.kept !== undefined) {
    if (o.kept === null || typeof o.kept !== "object" || Array.isArray(o.kept)) {
      throw new RecordRefusal("inboxState: kept must be an object");
    }
    for (const [k, v] of Object.entries(o.kept as Record<string, unknown>)) {
      if (k.length === 0 || k.length > KEY_MOST) throw new RecordRefusal("inboxState: invalid kept key");
      if (v === null || typeof v !== "object" || Array.isArray(v)) throw new RecordRefusal("inboxState: invalid kept entry");
      const e = v as Record<string, unknown>;
      if (!count(e.at, 0)) throw new RecordRefusal("inboxState: kept.at must be a whole number");
      if (e.seq !== undefined && !count(e.seq, 0)) throw new RecordRefusal("inboxState: kept.seq must be a whole number");
      if (e.deleted !== undefined && typeof e.deleted !== "boolean") {
        throw new RecordRefusal("inboxState: kept.deleted must be a boolean");
      }
      let assignedDots: KeptDotRef[] | undefined;
      if (e.assignedDots !== undefined) {
        if (!Array.isArray(e.assignedDots) || e.assignedDots.length === 0 || e.assignedDots.length > DOTS_MOST) {
          throw new RecordRefusal("inboxState: kept.assignedDots must be [actor, counter]");
        }
        assignedDots = [];
        for (const d of e.assignedDots as unknown[]) {
          if (
            !Array.isArray(d) || d.length !== 2 || typeof d[0] !== "string" || d[0].length === 0 ||
            d[0].length > INBOX_ACTOR_MOST || !count(d[1], 1)
          ) {
            throw new RecordRefusal("inboxState: kept.assignedDots must be [actor, counter]");
          }
          assignedDots.push([d[0], d[1]]);
        }
      }
      let dots: KeptDot[] | undefined;
      if (e.dots !== undefined) {
        if (!Array.isArray(e.dots) || e.dots.length === 0 || e.dots.length > DOTS_MOST) throw new RecordRefusal("inboxState: kept.dots must be 1 to 64 dots");
        dots = [];
        for (const d of e.dots as unknown[]) {
          if (
            !Array.isArray(d) || (d.length !== 3 && d.length !== 4) || typeof d[0] !== "string" || d[0].length === 0 ||
            d[0].length > INBOX_ACTOR_MOST || !count(d[1], 1) || !count(d[2], 0) || (d.length === 4 && !count(d[3], 0))
          ) {
            throw new RecordRefusal("inboxState: kept.dots must be [actor, counter, at, seq?]");
          }
          dots.push(d.length === 4 ? [d[0], d[1], d[2], d[3]] : [d[0], d[1], d[2]]);
        }
      }
      // (a tombstone of before is nothing: what is taken out is left out)
      if (e.deleted === true) continue;
      kept[k] = dots !== undefined ? keptOfDots(dots, assignedDots) : keptEntry(e.at, e.seq as number | undefined);
    }
  }
  const ctx: Record<string, number> = {};
  if (o.keptCtx !== undefined) {
    if (o.keptCtx === null || typeof o.keptCtx !== "object" || Array.isArray(o.keptCtx)) {
      throw new RecordRefusal("inboxState: keptCtx must be an object");
    }
    const entries = Object.entries(o.keptCtx as Record<string, unknown>);
    if (entries.length > ACTORS_MOST) throw new RecordRefusal("inboxState: keptCtx holds too many actors");
    for (const [a, c] of entries) {
      if (a.length === 0 || a.length > INBOX_ACTOR_MOST || !count(c, 1)) throw new RecordRefusal("inboxState: invalid keptCtx entry");
      ctx[a] = c;
    }
  }
  // (the context covers every dot held)
  for (const e of Object.values(kept)) for (const d of e.dots ?? []) if ((ctx[d[0]] ?? 0) < d[1]) ctx[d[0]] = d[1];
  return trimInboxState(withKept({ v: 1, dismissed, snoozed }, kept, ctx), 0);
}

/// A kept entry of no dot (one from before dots) in its one shape: `{at, seq?}`.
export function keptEntry(at: number, seq: number | undefined): InboxKept {
  return seq !== undefined ? { at, seq } : { at };
}

function dotBefore(a: KeptDot, b: KeptDot): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1];
}

function dotNewer(a: KeptDot, b: KeptDot): number {
  if (a[2] !== b[2]) return b[2] - a[2];
  const sa = a.length === 4 ? a[3] : -1;
  const sb = b.length === 4 ? b[3] : -1;
  if (sa !== sb) return sb - sa;
  if (a[1] !== b[1]) return b[1] - a[1];
  return a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0;
}

function dotRefKey(actor: string, counter: number): string {
  return `${actor}\u0000${counter}`;
}

/// A kept entry of `dots` (at least one): the dots by actor then counter, one of each (the later time, the further
/// read), bounded to `DOTS_MOST` newest dots so merges always pass `inboxStateOf`, its `at` and `seq` made of them,
/// and `assignedDots` normalized to the sorted subset present in `dots`.
export function keptOfDots(dots: KeptDot[], assignedDots?: KeptDotRef[]): InboxKept {
  const sorted = [...dots].sort(dotBefore);
  let out: KeptDot[] = [];
  for (const d of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && last[0] === d[0] && last[1] === d[1]) {
      const at = Math.max(last[2], d[2]);
      const seq = last.length === 4 ? (d.length === 4 ? Math.max(last[3], d[3]) : last[3]) : d.length === 4 ? d[3] : undefined;
      out[out.length - 1] = seq !== undefined ? [d[0], d[1], at, seq] : [d[0], d[1], at];
    } else out.push(d);
  }
  if (out.length > DOTS_MOST) {
    out = [...out].sort(dotNewer).slice(0, DOTS_MOST).sort(dotBefore);
  }
  let at = 0;
  let seq: number | undefined;
  const asgnSet = new Set<string>();
  if (assignedDots !== undefined) {
    for (const ref of assignedDots) asgnSet.add(dotRefKey(ref[0], ref[1]));
  }
  const asgnOut: KeptDotRef[] = [];
  for (const d of out) {
    if (d[2] > at) at = d[2];
    if (d.length === 4 && (seq === undefined || d[3] > seq)) seq = d[3];
    if (asgnSet.has(dotRefKey(d[0], d[1]))) asgnOut.push([d[0], d[1]]);
  }
  const res: InboxKept = seq !== undefined ? { at, seq, dots: out } : { at, dots: out };
  if (asgnOut.length > 0) res.assignedDots = asgnOut;
  return res;
}

/// `s` with `kept` and `keptCtx`, each key left out where it holds none; the context's actors in their order.
function withKept(s: { v: 1; dismissed: Record<string, InboxDismissed>; snoozed: Record<string, InboxSnoozed> }, kept: Record<string, InboxKept>, ctx: Record<string, number> = {}): InboxState {
  const out: InboxState = Object.keys(kept).length > 0 ? { ...s, kept } : s;
  const actors = Object.keys(ctx).sort();
  if (actors.length === 0) return out;
  const sorted: Record<string, number> = {};
  for (const a of actors) sorted[a] = ctx[a]!;
  return { ...out, keptCtx: sorted };
}

function newerDismissed(a: InboxDismissed, b: InboxDismissed): InboxDismissed {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

function newerSnoozed(a: InboxSnoozed, b: InboxSnoozed): InboxSnoozed {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

/// The later of two kept entries of one chat (LWW: the later `at`, then the greater canonical JSON).
export function newerKept(a: InboxKept, b: InboxKept): InboxKept {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

/// Drops naturally expired snoozes (`0 < until <= now` when `now > 0`) and trims total entries to `INBOX_STATE_ENTRIES_MOST`,
/// evicting expired/tombstone entries oldest-first before active entries; then, where its canonical JSON is over
/// `INBOX_STATE_JSON_MOST` bytes, the fewest more entries in the same order that bring it under (found by halving: what
/// is left only shrinks as more go).
export function trimInboxState(state: InboxState, now = 0): InboxState {
  const res = trimTo(state, now, INBOX_STATE_ENTRIES_MOST);
  if (utf8Length(canonical(res)) <= INBOX_STATE_JSON_MOST) return res;
  const n = Object.keys(res.dismissed).length + Object.keys(res.snoozed).length + Object.keys(res.kept ?? {}).length;
  let lo = 1;
  let hi = n;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (utf8Length(canonical(trimTo(res, now, n - mid))) <= INBOX_STATE_JSON_MOST) hi = mid;
    else lo = mid + 1;
  }
  return trimTo(res, now, n - lo);
}

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function trimTo(state: InboxState, now: number, most: number): InboxState {
  const dismissed: Record<string, InboxDismissed> = {};
  for (const k of Object.keys(state.dismissed).sort()) dismissed[k] = state.dismissed[k]!;
  const snoozed: Record<string, InboxSnoozed> = {};
  for (const k of Object.keys(state.snoozed).sort()) {
    const e = state.snoozed[k]!;
    if (now > 0 && e.until > 0 && e.until <= now) continue;
    snoozed[k] = e;
  }
  const kept: Record<string, InboxKept> = {};
  const keptIn = state.kept ?? {};
  for (const k of Object.keys(keptIn).sort()) if (keptIn[k]!.deleted !== true) kept[k] = keptIn[k]!;
  const ctxIn = state.keptCtx ?? {};
  type Tagged = { kind: "d" | "k" | "s"; key: string; at: number; tier: number };
  const items: Tagged[] = [];
  for (const [key, e] of Object.entries(snoozed)) {
    const tier = e.until === 0 ? 0 : (now > 0 && e.until <= now ? 0 : 2);
    items.push({ kind: "s", key, at: e.at, tier });
  }
  for (const [key, e] of Object.entries(dismissed)) {
    const tier = e.deleted === true ? 1 : 2;
    items.push({ kind: "d", key, at: e.at, tier });
  }
  // (a chat kept is let go of as any live entry: its dot stays in the context, so no copy brings it back)
  for (const [key, e] of Object.entries(kept)) items.push({ kind: "k", key, at: e.at, tier: 2 });
  if (items.length <= most) return withKept({ v: 1, dismissed, snoozed }, kept, boundCtx(kept, ctxIn));
  // Evict lower tier first (0 = unsnooze/expired tombstone, 1 = dismissed tombstone, 2 = active),
  // then oldest `at`, then lexicographically smallest kind+key for total determinism.
  items.sort((a, b) => a.tier - b.tier || a.at - b.at || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const dropCount = items.length - most;
  for (let i = 0; i < dropCount; i++) {
    const it = items[i]!;
    if (it.kind === "d") delete dismissed[it.key];
    else if (it.kind === "k") delete kept[it.key];
    else delete snoozed[it.key];
  }
  return withKept({ v: 1, dismissed, snoozed }, kept, boundCtx(kept, ctxIn));
}

/// The context held to `ACTORS_MOST` actors, so every state merged reads back: every actor a chat kept names (where
/// those are more, the oldest chats let go of from `kept` until they are not), then the rest by counter, the greatest
/// first, then actor.
function boundCtx(kept: Record<string, InboxKept>, ctx: Record<string, number>): Record<string, number> {
  if (Object.keys(ctx).length <= ACTORS_MOST) return ctx;
  const named = () => {
    const out = new Set<string>();
    for (const e of Object.values(kept)) for (const d of e.dots ?? []) out.add(d[0]);
    return out;
  };
  let actors = named();
  while (actors.size > ACTORS_MOST) {
    let oldest: string | null = null;
    for (const [k, e] of Object.entries(kept)) if (oldest === null || e.at < kept[oldest]!.at || (e.at === kept[oldest]!.at && k < oldest)) oldest = k;
    delete kept[oldest!];
    actors = named();
  }
  const out: Record<string, number> = {};
  for (const a of actors) out[a] = ctx[a]!;
  const rest = Object.keys(ctx).filter((a) => !actors.has(a)).sort((x, y) => ctx[y]! - ctx[x]! || (x < y ? -1 : x > y ? 1 : 0));
  for (const a of rest.slice(0, ACTORS_MOST - actors.size)) out[a] = ctx[a]!;
  return out;
}

/// The ORSWOT merge of two states' kept chats: of each chat, a dot one side holds stays where the other holds it too or
/// has not seen it (its counter past the other's context: one seen and not held was taken out); the chat stays while a
/// dot of it does, `at` and `seq` made of those; the contexts' greater counters. One of no dot (from before dots) as it
/// was, the later of two.
export function mergeKept(a: InboxState, b: InboxState): { kept: Record<string, InboxKept>; ctx: Record<string, number> } {
  const ca = a.keptCtx ?? {};
  const cb = b.keptCtx ?? {};
  const ctx: Record<string, number> = { ...ca };
  for (const [act, c] of Object.entries(cb)) if ((ctx[act] ?? 0) < c) ctx[act] = c;
  const ka = a.kept ?? {};
  const kb = b.kept ?? {};
  const kept: Record<string, InboxKept> = {};
  const keys = new Set([...Object.keys(ka), ...Object.keys(kb)]);
  for (const k of keys) {
    const ea = ka[k]?.deleted === true ? undefined : ka[k];
    const eb = kb[k]?.deleted === true ? undefined : kb[k];
    const da = ea?.dots ?? [];
    const db = eb?.dots ?? [];
    const has = (ds: KeptDot[], d: KeptDot) => ds.some((x) => x[0] === d[0] && x[1] === d[1]);
    const asgnA = new Set<string>();
    for (const ref of ea?.assignedDots ?? []) asgnA.add(dotRefKey(ref[0], ref[1]));
    const asgnB = new Set<string>();
    for (const ref of eb?.assignedDots ?? []) asgnB.add(dotRefKey(ref[0], ref[1]));
    const live: KeptDot[] = [];
    const liveAsgn: KeptDotRef[] = [];
    for (const d of da) {
      if (has(db, d) || d[1] > (cb[d[0]] ?? 0)) {
        live.push(d);
        if (asgnA.has(dotRefKey(d[0], d[1]))) liveAsgn.push([d[0], d[1]]);
      }
    }
    for (const d of db) {
      if (has(da, d) || d[1] > (ca[d[0]] ?? 0)) {
        live.push(d);
        if (asgnB.has(dotRefKey(d[0], d[1]))) liveAsgn.push([d[0], d[1]]);
      }
    }
    if (live.length > 0) {
      kept[k] = keptOfDots(live, liveAsgn);
      continue;
    }
    const la = ea !== undefined && ea.dots === undefined ? ea : undefined;
    const lb = eb !== undefined && eb.dots === undefined ? eb : undefined;
    if (la !== undefined && lb !== undefined) kept[k] = newerKept(la, lb);
    else if (la !== undefined) kept[k] = la;
    else if (lb !== undefined) kept[k] = lb;
  }
  return { kept, ctx };
}

/// Deterministic per-key LWW merge of two `InboxState` values, followed by bounded GC.
export function mergeInboxState(a: InboxState, b: InboxState, now = 0): InboxState {
  const dismissed: Record<string, InboxDismissed> = { ...a.dismissed };
  for (const [k, eb] of Object.entries(b.dismissed)) {
    const ea = dismissed[k];
    dismissed[k] = ea === undefined ? eb : newerDismissed(ea, eb);
  }
  const snoozed: Record<string, InboxSnoozed> = { ...a.snoozed };
  for (const [k, eb] of Object.entries(b.snoozed)) {
    const ea = snoozed[k];
    snoozed[k] = ea === undefined ? eb : newerSnoozed(ea, eb);
  }
  const { kept, ctx } = mergeKept(a, b);
  return trimInboxState(withKept({ v: 1, dismissed, snoozed }, kept, ctx), now);
}

export function canonicalInboxState(s: InboxState): string {
  return canonical(s);
}

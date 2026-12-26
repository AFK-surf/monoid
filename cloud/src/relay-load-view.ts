// What the console shows of a relay's load (relay-load.ts), worked out from its counters when asked: rates from what
// they grew by. Kept apart from the Durable Object so tests can run it.
import { ALL_COUNTER_BITS, COUNTER_BITS, FRAMES_BITS, SEND_EVENTS, type ClosedCounts, type DropCounts, type Load, type SizeCounts } from "./relay-metrics";

/** Two samples further apart than this are a gap: no rate is made of them. */
export const GAP = 600;
/** What the console's "now" is made of: the samples of the last few minutes. */
export const NOW = 300;

export type Sample = { at: number; load: Load };

/** One range of a relay's chart: buckets of `step` seconds from `start`, null where nothing was sampled. */
export type Series = {
  start: number;
  step: number;
  /** The most bytes a second it sent and received between two samples (about a minute): an average over the whole
   * bucket would hide every burst, and its peak would depend on the range shown. */
  sent: (number | null)[];
  recv: (number | null)[];
  /** The most connections it held. */
  open: (number | null)[];
  /** The share of packets it dropped (0–1). */
  dropped: (number | null)[];
};

export type RelayLoadView = {
  url: string;
  /** When it was last sampled (seconds); null: never. */
  at: number | null;
  /** Over the last few minutes; null when not sampled in them. */
  now: { sent: number; recv: number; dropped: number | null; rx: number | null; tx: number | null } | null;
  open: number | null;
  load1: number | null;
  /** Since midnight UTC, as the budget counts (relay.ts). */
  today: { bytes: number; frames: number };
  day: Series;
  week: Series;
};

const RELAY_COUNTERS = ["accepts", "disconnects", "sent", "recv", "frames", "packets", "dropped"] as const;
type RelayCounter = (typeof RELAY_COUNTERS)[number];
const COUNTER_MASK: Record<RelayCounter, number> = {
  accepts: COUNTER_BITS.accepts,
  disconnects: COUNTER_BITS.disconnects,
  sent: COUNTER_BITS.bytes_sent,
  recv: COUNTER_BITS.bytes_recv,
  frames: FRAMES_BITS,
  packets: COUNTER_BITS.send_packets_sent,
  dropped: COUNTER_BITS.send_packets_dropped,
};

/** Whether `key` has comparable readings in both scrapes (for `frames`, the same non-empty subset of its six parts). */
function counterComparable(a: Load, b: Load, key: RelayCounter): boolean {
  if (a.present === undefined || b.present === undefined) {
    // Legacy samples stored without `present` have unknown completeness: check explicit masks on whichever side has one.
    const bit = COUNTER_MASK[key];
    if (a.present !== undefined && (a.present & bit) === 0) return false;
    if (b.present !== undefined && (b.present & bit) === 0) return false;
    return true;
  }
  if (key === "frames") {
    const fa = a.present & FRAMES_BITS;
    return fa !== 0 && fa === (b.present & FRAMES_BITS);
  }
  const bit = COUNTER_MASK[key];
  return (a.present & bit) !== 0 && (b.present & bit) !== 0;
}

/** Whether a drop in `key` from `a` to `b` proves a relay restart (not a partial scrape or legacy zero-fill). */
function counterProvesRestart(a: Load, b: Load, key: RelayCounter): boolean {
  if (!counterComparable(a, b, key) || b[key] >= a[key]) return false;
  if (a.present !== undefined && b.present !== undefined) return true;
  // Legacy samples lack `present`: composite `frames` dips (e.g. missing got_ping) and zero-filled drops are unverifiable.
  if (key === "frames") return false;
  return b.present !== undefined || b[key] > 0;
}

/** What a counter grew by from a to b: all of b when it went down (the relay restarted and counts from zero). */
export const grew = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? 0 : b >= a ? b - a : b);
/** Whether the relay process restarted between `a` and `b` (any verifiable monotonic relay counter went down). */
export const relayRestarted = (a: Load, b: Load): boolean =>
  RELAY_COUNTERS.some((key) => counterProvesRestart(a, b, key));
/** What one relay counter grew by from `a` to `b`, counting from zero whenever the relay restarted. */
export const relayGrew = (a: Load, b: Load, key: RelayCounter, restarted = relayRestarted(a, b)): number => {
  if (restarted) {
    if (b.present !== undefined && (b.present & COUNTER_MASK[key]) === 0) return 0;
    return b[key];
  }
  if (!counterComparable(a, b, key)) return 0;
  return b[key] >= a[key] ? b[key] - a[key] : 0;
};
export const openOf = (load: Load) => Math.max(0, load.accepts - load.disconnects);

/** What a bucket of a range holds of the pairs of samples ending in it (relay-load-rollup.ts keeps these as they come). */
export type BucketSums = { secs: number; sent: number | null; recv: number | null; packets: number; dropped: number; open: number | null };

export const emptyBucket = (): BucketSums => ({ secs: 0, sent: null, recv: null, packets: 0, dropped: 0, open: null });

/** Two samples (`a` before `b`, at their read times) put into their bucket's sums; false where they are a gap apart. */
export function addPair(s: BucketSums, a: Sample, b: Sample): boolean {
  const secs = b.at - a.at;
  if (secs <= 0 || secs > GAP) return false;
  const restarted = relayRestarted(a.load, b.load);
  s.secs += secs;
  s.sent = Math.max(s.sent ?? 0, relayGrew(a.load, b.load, "sent", restarted) / secs);
  s.recv = Math.max(s.recv ?? 0, relayGrew(a.load, b.load, "recv", restarted) / secs);
  s.packets += relayGrew(a.load, b.load, "packets", restarted);
  s.dropped += relayGrew(a.load, b.load, "dropped", restarted);
  s.open = Math.max(s.open ?? 0, openOf(b.load));
  return true;
}

/** A range of `count` buckets of `step` seconds ending with `now`'s, from what each holds (`sums[k]`, k from its start). */
export function seriesOf(now: number, step: number, count: number, sums: (k: number) => BucketSums | undefined): Series {
  const start = (Math.floor(now / step) - count + 1) * step;
  const all = Array.from({ length: count }, (_, k) => sums(k));
  const of = (f: (s: BucketSums) => number | null) => all.map((s) => (s !== undefined && s.secs > 0 ? f(s) : null));
  return {
    start,
    step,
    sent: of((s) => Math.round(s.sent!)),
    recv: of((s) => Math.round(s.recv!)),
    open: of((s) => s.open),
    dropped: of((s) => (s.packets + s.dropped > 0 ? s.dropped / (s.packets + s.dropped) : null)),
  };
}

function series(samples: Sample[], now: number, step: number, count: number): Series {
  const start = (Math.floor(now / step) - count + 1) * step;
  const sums = Array.from({ length: count }, emptyBucket);
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1]!, samples[i]!];
    const k = Math.floor((b.at - start) / step);
    if (k < 0 || k >= count) continue;
    addPair(sums[k]!, a, b);
  }
  return seriesOf(now, step, count, (k) => sums[k]);
}

/** When a sample was read: the relay's own time when it says it (relay-load.sh: its post can take many seconds to get
 * here, and timed by its arrival a minute's growth would be divided by however much less time it seemed to take). */
export const readAt = (s: Sample): Sample => {
  const time = s.load.time;
  return time !== undefined && time <= s.at && time > s.at - GAP ? { at: time, load: s.load } : s;
};

/** What a relay did between two of its samples (about a minute), for Cloud Logging (relay-load.ts): what each counter grew by,
 * the connections it held at the end, its machine's load. None when they are a gap apart or there was none before. */
export type RelayMinute = {
  secs: number;
  open: number;
  accepts: number;
  disconnects: number;
  sent: number;
  recv: number;
  packets: number;
  /** The relay samples this total separately from the counts by reason. */
  dropped: number;
  send_queue_closed?: number;
  send_flush_failed?: number;
  load1?: number;
  /** Its relay token checks this minute (Load `tokens`), where both samples say them: how many connections came with a
   * valid token, with none, with a bad one, and were refused for it. */
  token_valid?: number;
  token_missing?: number;
  token_invalid?: number;
  token_denied?: number;
} & RelayMinuteBuckets;

/**
 * What else a relay from after them says each minute, flat as Cloud Logging's attributes are, where both samples say
 * them: its connections closed by how long each lived and whether it relayed (Load `closed`: `closed_lt1s_idle` the
 * probes and handshakes that went nowhere), and the datagram frames it received and their bytes by datagram size
 * (Load `sizes`: `recv_frames_le128`, `recv_bytes_gt1200`), and its drops by reason (Load `drops`).
 */
export type RelayMinuteBuckets = Partial<Record<`closed_${keyof ClosedCounts}` | `recv_${keyof SizeCounts}` | `drop_${keyof DropCounts}`, number>>;

/**
 * What each of two samples' counters of a kind grew by, named `<prefix><counter>`; none unless both have them. The kind's
 * counters start over together: where the relay started again between them (`restarted`, or any of them fell), each is
 * what it says now, never what it grew by on its own (a sparse one that rose past its old count anyway would count short).
 */
function grewAll(prefix: string, a: Record<string, number> | undefined, b: Record<string, number> | undefined, restarted: boolean): Record<string, number> {
  if (!a || !b) return {};
  const over = restarted || Object.keys(b).some((k) => a[k] !== undefined && b[k]! < a[k]!);
  return Object.fromEntries(Object.keys(b).map((k) => [`${prefix}${k}`, over ? b[k]! : grew(a[k], b[k])]));
}

export function relayMinute(before: Sample | null, after: Sample): RelayMinute | null {
  if (before === null) return null;
  const [a, b] = [readAt(before), readAt(after)];
  const secs = b.at - a.at;
  if (secs <= 0 || secs > GAP) return null;
  const restarted = relayRestarted(a.load, b.load);
  const delta = (first: number, last: number) => (restarted ? last : grew(first, last));
  const by = (key: RelayCounter) => relayGrew(a.load, b.load, key, restarted);
  const events: Pick<RelayMinute, (typeof SEND_EVENTS)[number]> = {};
  for (const key of SEND_EVENTS) {
    const first = a.load[key], last = b.load[key];
    if (first !== undefined && last !== undefined) events[key] = delta(first, last);
  }
  return {
    secs,
    open: openOf(b.load),
    accepts: by("accepts"),
    disconnects: by("disconnects"),
    sent: by("sent"),
    recv: by("recv"),
    packets: by("packets"),
    dropped: by("dropped"),
    ...grewAll("drop_", a.load.drops, b.load.drops, restarted),
    ...events,
    ...(b.load.load1 !== undefined ? { load1: b.load.load1 } : {}),
    ...(a.load.tokens && b.load.tokens
      ? {
          token_valid: delta(a.load.tokens.valid, b.load.tokens.valid),
          token_missing: delta(a.load.tokens.missing, b.load.tokens.missing),
          token_invalid: delta(a.load.tokens.invalid, b.load.tokens.invalid),
          token_denied: delta(a.load.tokens.denied, b.load.tokens.denied),
        }
      : {}),
    // (a relay started again: any of its core counters fell, whatever its buckets say)
    ...grewAll("closed_", a.load.closed, b.load.closed, restarted),
    ...grewAll("recv_", a.load.sizes, b.load.sizes, restarted),
  };
}

/** A relay's view from its samples (oldest first) at `now` (seconds). */
export function relayLoadView(url: string, received: Sample[], now: number): RelayLoadView {
  const samples = received.map(readAt).sort((a, b) => a.at - b.at);
  const last = samples.at(-1);
  const recent = samples.filter((s) => s.at >= now - NOW);
  let current: RelayLoadView["now"] = null;
  if (recent.length >= 2 && recent.at(-1)!.at > recent[0]!.at) {
    const secs = recent.at(-1)!.at - recent[0]!.at;
    // Step by step: a relay restart resets all relay counters together while host NIC counters stay independent.
    const sumRelay = (key: RelayCounter) => recent.slice(1).reduce((n, b, i) => n + relayGrew(recent[i]!.load, b.load, key), 0);
    const sumMachine = (key: "rx" | "tx") => recent.slice(1).reduce((n, b, i) => n + grew(recent[i]!.load[key], b.load[key]), 0);
    const machine = (key: "rx" | "tx") => (recent.every((s) => s.load[key] !== undefined) ? Math.round(sumMachine(key) / secs) : null);
    const packets = sumRelay("packets"), dropped = sumRelay("dropped");
    current = {
      sent: Math.round(sumRelay("sent") / secs),
      recv: Math.round(sumRelay("recv") / secs),
      dropped: packets + dropped > 0 ? dropped / (packets + dropped) : null,
      rx: machine("rx"),
      tx: machine("tx"),
    };
  }
  const midnight = Math.floor(now / 86_400) * 86_400;
  const today = { bytes: 0, frames: 0 };
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1]!, samples[i]!];
    if (b.at < midnight) continue;
    // The first sample of the day counts from the last one before it.
    // Bytes sent alone, as the budget counts them (relayCounters).
    const restarted = relayRestarted(a.load, b.load);
    today.bytes += relayGrew(a.load, b.load, "sent", restarted);
    today.frames += relayGrew(a.load, b.load, "frames", restarted);
  }
  const fresh = last !== undefined && last.at >= now - NOW;
  return {
    url,
    at: last?.at ?? null,
    now: current,
    open: fresh ? openOf(last.load) : null,
    load1: fresh ? (last.load.load1 ?? null) : null,
    today,
    day: series(samples, now, 300, 288),
    week: series(samples, now, 3600, 168),
  };
}

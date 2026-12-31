// The relay process's counters; kept apart from the Durable Object so tests can read them.
/** What the relay process has counted since it started (its Prometheus metrics). */
export type Counters = { bytes: number; frames: number; accepts: number; disconnects: number };

/** All six iroh-relay frame counters summed into `frames` (shared by `relayCounters` and `hasValidRelayCounters`). */
export const FRAME_COUNTER_NAMES = [
  "send_packets_sent",
  "send_packets_recv",
  "other_packets_sent",
  "other_packets_recv",
  "got_ping",
  "sent_pong",
] as const;

/** Reads iroh-relay's metrics (text exposition) into the counters the budget uses. */
export function relayCounters(text: string): Counters {
  const value = (name: string) => Number(new RegExp(`^relayserver_${name}_total (\\S+)$`, "m").exec(text)?.[1] ?? 0) || 0;
  return {
    // Only what it sent: Cloudflare charges Containers for egress alone.
    bytes: value("bytes_sent"),
    frames: FRAME_COUNTER_NAMES.reduce((sum, name) => sum + value(name), 0),
    accepts: value("accepts"),
    disconnects: value("disconnects"),
  };
}

const REQUIRED_SCRAPE_COUNTERS = ["bytes_sent", "bytes_recv", "accepts", "disconnects", ...FRAME_COUNTER_NAMES] as const;
const RELAY_COUNTER_NAMES = new Set<string>([...REQUIRED_SCRAPE_COUNTERS, "send_packets_dropped"]);

/**
 * Whether `text` is a valid own-relay scrape containing all required core and frame counters
 * (`bytes_sent`, `bytes_recv`, `accepts`, `disconnects`, and all six `FRAME_COUNTER_NAMES`) exactly once as finite non-negative numbers.
 */
export function hasValidRelayCounters(text: string): boolean {
  const seen = new Set<string>();
  for (const raw of text.split("\n")) {
    const m = /^relayserver_([a-z_]+)_total(?: (.*))?$/.exec(raw);
    if (!m || !RELAY_COUNTER_NAMES.has(m[1]!)) continue;
    const name = m[1]!;
    if (seen.has(name)) return false;
    const val = m[2];
    if (!val || !/^\S+$/.test(val)) return false;
    const v = Number(val);
    if (!Number.isFinite(v) || v < 0) return false;
    seen.add(name);
  }
  return REQUIRED_SCRAPE_COUNTERS.every((name) => seen.has(name));
}

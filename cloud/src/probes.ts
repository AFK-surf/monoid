// still.fail's relays measured from inside the networks devices are on, every half hour (index.ts scheduled): a TCP
// ping to each relay's port (the one its URL names, else its scheme's) from the same probes in China's carriers (China Mobile, China Telecom, China Unicom), its
// data centres and Hong Kong, by Globalping (https://globalping.io: free, its probes run by people and hosts who
// volunteer them). How a relay does for a network is seen before a device on it complains, and beside what devices
// report themselves (mesh.speed): 2026-10-30 Guangzhou's China Telecom reached Hong Kong's relay in
// 139 ms and Shenzhen's in 12. Each probe's result goes to Cloud Logging as a `relay probe` line of that relay (tracing.ts).
// A round trip says nothing of how fast a line carries much: that devices tell (mesh.speed).
// A relay whose counters stopped coming, or one quarantined, is also asked for `/ping` from 5 probes in the same round
// (probeRelaysHttp), what decides its quarantine (relay-registry.ts); one that reports asks Globalping nothing more.

import { isHttpProbeFailed, isHttpProbeReachable } from "./relay-registry";

const GLOBALPING = "https://api.globalping.io/v1/measurements";

/** How often the relays are probed, in minutes: 4 relays × 20 probes twice an hour is well within Globalping's free 250 an hour. */
export const PROBE_EVERY_MIN = 30;

/** Where the probes are: each of China's carriers, its data centres (where stations run) and Hong Kong. */
export const LOCATIONS = [
  { magic: "China Mobile", limit: 5 },
  { magic: "Chinanet", limit: 5 },
  { magic: "China Unicom", limit: 5 },
  { country: "CN", limit: 3 },
  { country: "HK", limit: 2 },
];

/** How long the probes are given to answer before their results are read: 16 handshakes take a few seconds, but to
 * Cloudflare's from China over 20 (its round trips there are up to a second; 2026-10-30 two probes were still at it). */
export const SETTLE_MS = 45_000;

/** What a probe found of a relay, as its `relay probe` line says it. */
export type ProbeLine = {
  probe_country: string;
  probe_region: string;
  probe_city: string;
  probe_asn: number;
  probe_network: string;
  /** Round trips of a TCP handshake to the relay's port, ms (none when no packet came back). */
  rtt_avg?: number;
  rtt_min?: number;
  rtt_max?: number;
  /** The share of handshakes that got no answer, %. */
  loss?: number;
  status: string;
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Probes each relay (its URL) from the same probes and gives what each found, by relay. The first relay's measurement
 * picks the probes; the others' ask for those same ones (Globalping's `locations` given a measurement id), so the
 * relays are compared from the same places. A relay whose measurement could not be made has no lines.
 */
export async function probeRelays(relays: string[], fetch: Fetch, wait: (ms: number) => Promise<void>): Promise<Map<string, ProbeLine[]>> {
  const found = new Map<string, ProbeLine[]>();
  const ids = new Map<string, string>();
  let first: string | null = null;
  for (const relay of relays) {
    const at = endpointOf(relay);
    if (at === null) continue;
    const { target, port } = at;
    const response: Response | null = await fetch(GLOBALPING, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ping", target, locations: first ?? LOCATIONS, measurementOptions: { protocol: "TCP", port, packets: 16 } }),
    }).catch(() => null);
    const id: unknown = response?.ok ? ((await response.json().catch(() => null)) as { id?: unknown } | null)?.id : null;
    if (typeof id !== "string") continue;
    first ??= id;
    ids.set(relay, id);
  }
  if (ids.size === 0) return found;
  await wait(SETTLE_MS);
  for (const [relay, id] of ids) {
    const response: Response | null = await fetch(`${GLOBALPING}/${id}`).catch(() => null);
    const value = response?.ok ? ((await response.json().catch(() => null)) as { results?: unknown } | null) : null;
    if (!Array.isArray(value?.results)) continue;
    found.set(relay, value.results.flatMap((r) => lineOf(r)));
  }
  return found;
}

/** Where a silent or quarantined relay's `GET /ping` is tried from (probeRelaysHttp): China, Hong Kong, Japan and the
 * US, so one region's block does not condemn a relay that serves the rest. */
export const HTTP_PROBE_LOCATIONS = [
  { country: "CN", limit: 1 },
  { country: "HK", limit: 1 },
  { country: "JP", limit: 1 },
  { country: "US", limit: 1 },
];

/** How long the HTTP probes are given: the TCP probes' wait, which they share (index.ts probeAndSay), as Globalping
 * gives one request up to 30 s. */
export const HTTP_SETTLE_MS = SETTLE_MS;

/** What a probe's `GET /ping` of a relay found, as its `relay http probe` line says it. */
export type HttpProbeLine = {
  probe_country: string;
  probe_region: string;
  probe_city: string;
  probe_asn: number;
  probe_network: string;
  /** Globalping's: `finished` when a response came, `failed` on a TCP or TLS timeout or refusal, `offline` or
   * `in-progress` when the probe said nothing of the relay. */
  status: string;
  status_code?: number;
  /** Globalping's `failureSource` of a failed one: `internal` or `resolver` is the probe's fault, not the relay's. */
  failure_source?: string;
  /** The whole request, ms. */
  rtt_ms?: number;
};

/**
 * Asks each relay for `/ping` over its own scheme and port and gives what each probe got, by relay. A TCP handshake
 * says too little of a relay behind a SYN proxy (2026-12: one answered the first of 16 handshakes from every probe,
 * 93.75% lost, while no request to it got an answer for six days); a response says it serves. Each relay is asked
 * from fresh probes, never another measurement's (one of those gone offline would say nothing).
 *
 * Only a measurement that settles the question is given: any probe answered 2xx or 3xx, or one finished with every
 * probe in and each the relay's failure (isHttpProbeFailed). One still in progress, short of probes, or with a probe's
 * own failure among them is left out, so it neither condemns a relay nor overwrites what was found before.
 */
export async function probeRelaysHttp(relays: string[], fetch: Fetch, wait: (ms: number) => Promise<void>): Promise<Map<string, HttpProbeLine[]>> {
  const found = new Map<string, HttpProbeLine[]>();
  const ids = new Map<string, string>();
  for (const relay of relays) {
    const at = endpointOf(relay);
    if (at === null) continue;
    const { target, port } = at;
    const protocol = new URL(relay).protocol === "http:" ? "HTTP" : "HTTPS";
    const response: Response | null = await fetch(GLOBALPING, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "http",
        target,
        locations: HTTP_PROBE_LOCATIONS,
        measurementOptions: { protocol, port, request: { path: "/ping", method: "GET" } },
      }),
    }).catch(() => null);
    const id: unknown = response?.ok ? ((await response.json().catch(() => null)) as { id?: unknown } | null)?.id : null;
    if (typeof id !== "string") continue;
    ids.set(relay, id);
  }
  if (ids.size === 0) return found;
  await wait(HTTP_SETTLE_MS);
  for (const [relay, id] of ids) {
    const response: Response | null = await fetch(`${GLOBALPING}/${id}`).catch(() => null);
    const value = response?.ok ? ((await response.json().catch(() => null)) as { status?: unknown; probesCount?: unknown; results?: unknown } | null) : null;
    if (!Array.isArray(value?.results)) continue;
    const lines = value.results.flatMap((r) => httpLineOf(r));
    const all = typeof value.probesCount !== "number" || value.probesCount <= 0 || lines.length >= value.probesCount;
    const settled = lines.some(isHttpProbeReachable) || (value.status === "finished" && all && lines.length > 0 && lines.every(isHttpProbeFailed));
    if (settled) found.set(relay, lines);
  }
  return found;
}

/** The host and TCP port a relay's URL listens on: the port it names, else its scheme's (relays on 24444 and 8445 are
 * on the list, so a probe of 443 there measured whatever else the machine serves). An IPv6 host loses its brackets,
 * as Globalping takes the bare address. Only http and https URLs are relays; anything else is none. */
export function endpointOf(relay: string): { target: string; port: number } | null {
  if (!URL.canParse(relay)) return null;
  const url = new URL(relay);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const target = url.hostname.replace(/^\[|\]$/g, "");
  if (target === "") return null;
  const port = url.port === "" ? (url.protocol === "http:" ? 80 : 443) : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { target, port };
}

const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 80) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const probeOf = (probe: Record<string, unknown>) => ({
  probe_country: text(probe.country),
  probe_region: text(probe.state),
  probe_city: text(probe.city),
  probe_asn: num(probe.asn) ?? 0,
  probe_network: text(probe.network),
});

function lineOf(result: unknown): ProbeLine[] {
  if (!result || typeof result !== "object") return [];
  const { probe, result: got } = result as { probe?: Record<string, unknown>; result?: { status?: unknown; stats?: Record<string, unknown> } };
  if (!probe || !got) return [];
  const stats = got.stats ?? {};
  const line: ProbeLine = { ...probeOf(probe), status: text(got.status) };
  for (const [key, from] of [["rtt_avg", "avg"], ["rtt_min", "min"], ["rtt_max", "max"], ["loss", "loss"]] as const) {
    const v = num(stats[from]);
    if (v !== undefined) line[key] = v;
  }
  return [line];
}

function httpLineOf(result: unknown): HttpProbeLine[] {
  if (!result || typeof result !== "object") return [];
  const { probe, result: got } = result as { probe?: Record<string, unknown>; result?: { status?: unknown; statusCode?: unknown; failureSource?: unknown; timings?: Record<string, unknown> | null } };
  if (!probe || !got) return [];
  const line: HttpProbeLine = { ...probeOf(probe), status: text(got.status) };
  const source = text(got.failureSource);
  if (source !== "") line.failure_source = source;
  const code = num(got.statusCode);
  if (code !== undefined && Number.isInteger(code) && code > 0) line.status_code = code;
  const total = num(got.timings?.total);
  if (total !== undefined) line.rtt_ms = total;
  return [line];
}

// still.fail's relays measured from inside the networks devices are on, every half hour (index.ts scheduled): a real
// TLS + `GET /ping` request to each relay's scheme and port (the one its URL names, else its scheme's) from the same
// probes in China's carriers (China Mobile, China Telecom, China Unicom), its data centres and Hong Kong, by Globalping
// (https://globalping.io: free, its probes run by people and hosts who volunteer them). TCP-only handshakes can pass
// through a SYN proxy or SNI-based TLS middlebox while TLS fails (2026-12: Shaoxing passed TCP ping from China while
// TLS ClientHello was reset with ECONNRESET); probing TLS + `/ping` catches both. Each probe's result goes to Cloud
// Logging as a `relay probe` line of that relay (tracing.ts), together with a `relay probe cn` summary line recording
// China mainland reachability (`cn_total`, `cn_ok`, `cn_failed`, `cn_tls_reset`, `cn_rate`).
// A round trip says nothing of how fast a line carries much: that devices tell (mesh.speed).
// A relay whose counters stopped coming, or one quarantined, is also asked for `/ping` from 4 global probes in the same
// round (probeRelaysHttp), what decides its quarantine (relay-registry.ts); one that reports asks Globalping nothing more.

import { isHttpProbeFailed, isHttpProbeReachable } from "./relay-registry";

const GLOBALPING = "https://api.globalping.io/v1/measurements";

/** How often the relays are probed, in minutes: each round costs 8 probes per relay plus 4 per silent/quarantined relay
 * (`probeRelaysHttp`), i.e. `16 * relays + 8 * silent` per hour (e.g. 12 relays with up to 4 silent = 224/h, or 14 with
 * up to 3 silent = 248/h), staying within Globalping's free 250/h quota. */
export const PROBE_EVERY_MIN = 30;

/** Where the probes are (8 per relay): each of China's three major carriers (2 each), its data centres (1) and Hong Kong (1). */
export const LOCATIONS = [
  { magic: "China Mobile", limit: 2 },
  { magic: "Chinanet", limit: 2 },
  { magic: "China Unicom", limit: 2 },
  { country: "CN", limit: 1 },
  { country: "HK", limit: 1 },
];

/** How long the probes are given to answer before their results are read: Globalping gives one HTTP request up to 30 s. */
export const SETTLE_MS = 45_000;

/** Normalized failure category for a scheduled TLS + `/ping` probe (never carries raw error text or IP addresses). */
export type ProbeErrorKind = "tls_reset" | "tcp_reset" | "tls_alert" | "timeout" | "refused" | "http_error" | "other";

/** What a probe found of a relay, as its `relay probe` line says it. */
export type ProbeLine = {
  probe_country: string;
  probe_region: string;
  probe_city: string;
  probe_asn: number;
  probe_network: string;
  /** TCP handshake round trip, ms (set from `tcp_ms` when the relay answered 2xx/3xx, matching historical TCP ping scale). */
  rtt_avg?: number;
  rtt_min?: number;
  rtt_max?: number;
  /** End-to-end DNS + TCP + TLS + HTTP request duration, ms. */
  total_ms?: number;
  /** 0 when the relay answered 2xx/3xx, 100 when it failed at the target (kept as `loss` for legacy compatibility). */
  loss?: number;
  status: string;
  status_code?: number;
  dns_ms?: number;
  tcp_ms?: number;
  tls_ms?: number;
  first_byte_ms?: number;
  /** Globalping's `failureSource` on a failed probe (`internal` or `resolver` is probe-side, not the relay's fault). */
  failure_source?: string;
  /** Normalized failure category when a probe failed or got a non-2xx/3xx status. */
  error_kind?: ProbeErrorKind;
};

/** China mainland reachability summary for one relay in a probe round (`relay probe cn`). */
export type CnProbeSummary = {
  cn_total: number;
  cn_ok: number;
  cn_failed: number;
  cn_tls_reset: number;
  /** Reachable share in China mainland, % rounded to 1 decimal place (0..100). */
  cn_rate: number;
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const positiveInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);
const nonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined);
const nonNegNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const measurementId = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (trimmed === "" || trimmed === "." || trimmed === ".." || trimmed.length > 128 || /[/?#\\\s]/.test(trimmed)) return null;
  return trimmed;
};

async function readJson(response: Response | null): Promise<unknown> {
  if (!response) return null;
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    return await response.json();
  } catch {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
}

/**
 * Probes each relay (its URL) with real TLS + `GET /ping` from the same probes and gives what each found, by relay.
 * The first relay's measurement picks the probes; the others' ask for those same ones (Globalping's `locations` given a
 * measurement id), so the relays are compared from the same places. A relay whose measurement could not be made has no lines.
 */
export async function probeRelays(relays: string[], fetch: Fetch, wait: (ms: number) => Promise<void>): Promise<Map<string, ProbeLine[]>> {
  const found = new Map<string, ProbeLine[]>();
  const ids = new Map<string, { id: string; protocol: "HTTP" | "HTTPS" }>();
  const seen = new Set<string>();
  let first: string | null = null;
  for (const relay of relays) {
    if (seen.has(relay)) continue;
    seen.add(relay);
    const at = endpointOf(relay);
    if (at === null) continue;
    const { target, port } = at;
    const protocol: "HTTP" | "HTTPS" = new URL(relay).protocol === "http:" ? "HTTP" : "HTTPS";
    const response: Response | null = await fetch(GLOBALPING, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "http",
        target,
        locations: first ?? LOCATIONS,
        measurementOptions: { protocol, port, request: { path: "/ping", method: "GET" } },
      }),
    }).catch(() => null);
    const created = (await readJson(response)) as { id?: unknown } | null;
    const id = measurementId(created?.id);
    if (id === null) continue;
    first ??= id;
    ids.set(relay, { id, protocol });
  }
  if (ids.size === 0) return found;
  await wait(SETTLE_MS);
  for (const [relay, { id, protocol }] of ids) {
    const response: Response | null = await fetch(`${GLOBALPING}/${encodeURIComponent(id)}`).catch(() => null);
    const value = (await readJson(response)) as { results?: unknown } | null;
    if (!Array.isArray(value?.results)) continue;
    const lines = value.results.flatMap((r) => lineOf(r, protocol));
    if (lines.length > 0) found.set(relay, lines);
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
  const ids = new Map<string, { id: string; probesCount?: number }>();
  const seen = new Set<string>();
  for (const relay of relays) {
    if (seen.has(relay)) continue;
    seen.add(relay);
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
    const created = (await readJson(response)) as { id?: unknown; probesCount?: unknown } | null;
    const id = measurementId(created?.id);
    if (id === null) continue;
    ids.set(relay, { id, probesCount: positiveInt(created?.probesCount) });
  }
  if (ids.size === 0) return found;
  await wait(HTTP_SETTLE_MS);
  for (const [relay, { id, probesCount }] of ids) {
    const response: Response | null = await fetch(`${GLOBALPING}/${encodeURIComponent(id)}`).catch(() => null);
    const value = (await readJson(response)) as { status?: unknown; probesCount?: unknown; results?: unknown } | null;
    if (!Array.isArray(value?.results)) continue;
    const lines = value.results.flatMap((r) => httpLineOf(r));
    const expected = Math.max(positiveInt(value.probesCount) ?? 0, probesCount ?? 0);
    const all = lines.length === value.results.length && (expected === 0 || lines.length >= expected);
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
const probeOf = (probe: Record<string, unknown>) => ({
  probe_country: text(probe.country),
  probe_region: text(probe.state),
  probe_city: text(probe.city),
  probe_asn: nonNegInt(probe.asn) ?? 0,
  probe_network: text(probe.network),
});

/** Classify a probe failure into a normalized category without retaining raw error text or addresses.
 * Classifies a reset as `tls_reset` only for HTTPS probes when TCP connected (`tcp_ms` set) and TLS did not finish
 * (`tls_ms` unset); TCP-stage resets (`tcp_ms` unset) are `tcp_reset`, and plain HTTP or post-TLS resets are `other`. */
export function classifyProbeError(
  rawOutput: unknown,
  statusCode?: number,
  timings?: { tcp_ms?: number; tls_ms?: number; protocol?: "HTTP" | "HTTPS" },
): ProbeErrorKind {
  if (typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode > 0 && (statusCode < 200 || statusCode >= 400)) {
    return "http_error";
  }
  const s = typeof rawOutput === "string" ? rawOutput.toLowerCase() : "";
  if (
    s.includes("econnreset") ||
    s.includes("connection reset") ||
    s.includes("socket hang up") ||
    s.includes("disconnected before secure tls connection") ||
    s.includes("unexpected eof") ||
    s.includes("epipe")
  ) {
    const hasTcp = nonNegNum(timings?.tcp_ms) !== undefined;
    const hasTls = nonNegNum(timings?.tls_ms) !== undefined;
    if (timings?.protocol === "HTTPS" && hasTcp && !hasTls) return "tls_reset";
    if (!hasTcp) return "tcp_reset";
    return "other";
  }
  if (
    s.includes("ssl alert") ||
    s.includes("tlsv1 alert") ||
    s.includes("ssl routines") ||
    s.includes("handshake failure") ||
    s.includes("handshake_failure") ||
    s.includes("err_tls") ||
    s.includes("cert_") ||
    s.includes("certificate")
  ) {
    return "tls_alert";
  }
  if (s.includes("etimedout") || s.includes("timed out") || s.includes("timeout")) {
    return "timeout";
  }
  if (s.includes("econnrefused") || s.includes("connection refused")) {
    return "refused";
  }
  return "other";
}

/** Whether a single scheduled probe line counts as reachable (supports both HTTP TLS+`/ping` lines and legacy TCP lines). */
function isScheduledProbeOk(line: ProbeLine): boolean {
  if (line.status !== "finished") return false;
  if (line.status_code !== undefined) return line.status_code >= 200 && line.status_code < 400;
  return line.rtt_avg !== undefined && (line.loss === undefined || line.loss < 100);
}

/** Whether a scheduled probe line is conclusive (excludes probe-side `internal`/`resolver`/`offline`/`in-progress` states). */
function isScheduledProbeConclusive(line: ProbeLine): boolean {
  if (line.status === "offline" || line.status === "in-progress") return false;
  if (line.status === "failed") return line.failure_source !== "internal" && line.failure_source !== "resolver";
  if (line.status === "finished") return line.status_code !== undefined || line.rtt_avg !== undefined || line.loss !== undefined;
  return false;
}

/** Summarize China mainland (`CN`) reachability for a relay's probe round, excluding probe-side failures. */
export function summarizeCnProbe(lines: readonly ProbeLine[]): CnProbeSummary | null {
  let total = 0;
  let ok = 0;
  let tlsReset = 0;
  for (const line of lines) {
    if (line.probe_country !== "CN") continue;
    if (!isScheduledProbeConclusive(line)) continue;
    total += 1;
    if (isScheduledProbeOk(line)) {
      ok += 1;
    } else if (line.error_kind === "tls_reset") {
      tlsReset += 1;
    }
  }
  if (total === 0) return null;
  return {
    cn_total: total,
    cn_ok: ok,
    cn_failed: total - ok,
    cn_tls_reset: tlsReset,
    cn_rate: Math.round((ok * 1000) / total) / 10,
  };
}

function lineOf(result: unknown, protocol: "HTTP" | "HTTPS"): ProbeLine[] {
  if (!isPlainObject(result)) return [];
  const { probe, result: got } = result as {
    probe?: unknown;
    result?: unknown;
  };
  if (!isPlainObject(probe) || !isPlainObject(got)) return [];
  const status = text(got.status);
  const line: ProbeLine = { ...probeOf(probe), status };
  const source = text(got.failureSource);
  if (source !== "") line.failure_source = source;
  const code = positiveInt(got.statusCode);
  if (code !== undefined) line.status_code = code;

  const timings = got.timings;
  if (isPlainObject(timings)) {
    for (const [key, from] of [
      ["total_ms", "total"],
      ["dns_ms", "dns"],
      ["tcp_ms", "tcp"],
      ["tls_ms", "tls"],
      ["first_byte_ms", "firstByte"],
    ] as const) {
      const v = nonNegNum(timings[from]);
      if (v !== undefined) line[key] = v;
    }
  }

  const ok = status === "finished" && code !== undefined && code >= 200 && code < 400;
  const probeSideFault = status === "failed" && (source === "internal" || source === "resolver");
  if (ok) {
    line.loss = 0;
    if (line.tcp_ms !== undefined) line.rtt_avg = line.tcp_ms;
  } else if ((status === "failed" && !probeSideFault) || (status === "finished" && code !== undefined)) {
    line.loss = 100;
    line.error_kind = classifyProbeError(got.rawOutput, code, { tcp_ms: line.tcp_ms, tls_ms: line.tls_ms, protocol });
  }
  return [line];
}

function httpLineOf(result: unknown): HttpProbeLine[] {
  if (!isPlainObject(result)) return [];
  const { probe, result: got } = result as { probe?: unknown; result?: unknown };
  if (!isPlainObject(probe) || !isPlainObject(got)) return [];
  const line: HttpProbeLine = { ...probeOf(probe), status: text(got.status) };
  const source = text(got.failureSource);
  if (source !== "") line.failure_source = source;
  const code = positiveInt(got.statusCode);
  if (code !== undefined) line.status_code = code;
  const timings = got.timings;
  const total = isPlainObject(timings) ? nonNegNum(timings.total) : undefined;
  if (total !== undefined) line.rtt_ms = total;
  return [line];
}

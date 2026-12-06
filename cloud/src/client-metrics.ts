// Aggregate an authenticated OTLP batch at ingress. Only these fixed metrics and dimensions cross into RelayLoad.
const LATENCY = [16, 33, 50, 100, 150, 250, 400, 600, 1000, 1500, 2500, 4000, 6000, 10000, 20000, Infinity];
const SPEED = [50e3, 100e3, 250e3, 500e3, 1e6, 2e6, 5e6, 10e6, 25e6, 50e6, 100e6, Infinity];
export const HISTOGRAMS = {
  first_page: LATENCY, chat_open: LATENCY, chat_send: LATENCY, mesh_connect: LATENCY, mesh_speed: SPEED,
};
export type Histogram = keyof typeof HISTOGRAMS;

export const MAXIMA = ["max_ms", "gpu_max_ms"] as const;
export const COUNTS = [
  "hang_windows", "stalls", "hangs", "moved_over_8", "gpu_dropped",
  "bar_slow", "bar_failed", "bar_cut", "client_errors",
  "send_live", "send_failed", "send_timeout", "send_superseded",
  "connect_attempts", "connect_failures", "hedged", "rebound", "route_samples", "station_samples", "station_reconnects",
  "direct_samples", "direct_bytes", "direct_ms", "relay_samples", "relay_bytes", "relay_ms",
] as const;
type Counter = (typeof COUNTS)[number];
type Maximum = (typeof MAXIMA)[number];

export type Metrics = {
  counts: Partial<Record<Counter | Maximum, number>>;
  histograms: Partial<Record<Histogram, number[]>>;
};

export const DIM_LIMITS = { platform: 7, version: 10, via: 12, network: 12, error_source: 8 };
export type Dimension = keyof typeof DIM_LIMITS;
export type DimMetrics = { samples: number; bytes: number; ms: number; speed?: number[] };
export type DimRow = DimMetrics & { kind: Dimension; dim: string };
export type ClientMetricsDelta = { metrics: Metrics; dims: DimRow[] };

export const emptyMetrics = (): Metrics => ({ counts: {}, histograms: {} });
export const emptyDim = (): DimMetrics => ({ samples: 0, bytes: 0, ms: 0 });

const sum = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);

function mergeBuckets(into: number[], added: number[]): void {
  added.forEach((n, i) => { into[i] = sum(into[i] ?? 0, n); });
}

export function mergeMetrics(into: Metrics, added: Metrics): void {
  for (const key of COUNTS) {
    const n = added.counts[key];
    if (n !== undefined) into.counts[key] = sum(into.counts[key] ?? 0, n);
  }
  for (const key of MAXIMA) {
    const n = added.counts[key];
    if (n !== undefined) into.counts[key] = Math.max(into.counts[key] ?? 0, n);
  }
  for (const key of Object.keys(HISTOGRAMS) as Histogram[]) {
    const bins = added.histograms[key];
    if (bins) mergeBuckets(into.histograms[key] ??= [], bins);
  }
}

export function mergeDim(into: DimMetrics, added: DimMetrics): void {
  into.samples = sum(into.samples, added.samples);
  into.bytes = sum(into.bytes, added.bytes);
  into.ms = sum(into.ms, added.ms);
  if (added.speed) mergeBuckets(into.speed ??= [], added.speed);
}

function observe(bins: number[], bounds: number[], value: number): void {
  const at = bounds.findIndex((bound) => value <= bound);
  while (bins.length <= at) bins.push(0);
  bins[at]!++;
}

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown) => typeof value === "string" ? value : "";
const numeric = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,20}$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : undefined;
};

type Attr = string | number | boolean | undefined;
function attrs(input: unknown): Map<string, Attr> {
  const result = new Map<string, Attr>();
  for (const item of array(input)) {
    const attr = object(item), value = object(attr?.value);
    if (!value || typeof attr?.key !== "string") continue;
    result.set(attr.key, typeof value.stringValue === "string" ? value.stringValue
      : typeof value.boolValue === "boolean" ? value.boolValue : numeric(value.intValue ?? value.doubleValue));
  }
  return result;
}

function duration(span: RecordValue): number | undefined {
  const ns = (value: unknown) => /^\d{1,20}$/.test(text(value)) ? BigInt(text(value))
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  const start = ns(span.startTimeUnixNano), end = ns(span.endTimeUnixNano);
  return start !== null && end !== null && start <= end ? Number(end - start) / 1e6 : undefined;
}

const PLATFORMS = new Map([
  ["browser", "web"], ["win32", "windows"], ["windows", "windows"], ["darwin", "macos"], ["macos", "macos"],
  ["ios", "ios"], ["android", "android"], ["linux", "linux"],
]);
const ERRORS = new Set(["native_crash", "watchdog_hang", "memory_runaway", "metric_hang", "ui_hang", "ui_fault", "core_failed"]);
const KINDS = new Set(["app.first_page", "ui.chat_open", "ui.hang_summary", "bar.switch", "chat.send.e2e",
  "client.error", "mesh.connect", "mesh.route", "mesh.speed", "station.connect", "station.reconnect"]);

/** The network label comes from the Worker's metadata. The sender's OTLP resource is untrusted. */
function networkOf(cf: unknown): string {
  const country = text(object(cf)?.country), org = text(object(cf)?.asOrganization).trim();
  return /^[A-Z]{2}$/.test(country) && org ? Array.from(`${country} · ${org}`).slice(0, 64).join("") : "unknown";
}

export function extractClientMetrics(resources: unknown[], cf: unknown): ClientMetricsDelta | null {
  const metrics = emptyMetrics();
  const dims = new Map<string, DimRow>();
  const count = (key: Counter, n = 1) => { metrics.counts[key] = sum(metrics.counts[key] ?? 0, n); };
  const histogram = (key: Histogram, n: number | undefined) => {
    if (n !== undefined) observe(metrics.histograms[key] ??= [], HISTOGRAMS[key], n);
  };
  const dimension = (kind: Dimension, dim: string): DimRow => {
    const key = `${kind}:${dim}`;
    let row = dims.get(key);
    if (!row) {
      row = { kind, dim, ...emptyDim() };
      dims.set(key, row);
    }
    row.samples++;
    return row;
  };
  const network = networkOf(cf);

  for (const resource of resources) {
    const item = object(resource);
    const res = attrs(object(item?.resource)?.attributes);
    const platform = PLATFORMS.get(text(res.get("os.type")).toLowerCase())
      ?? (res.get("service.name") === "stillfail-web" ? "web" : "unknown");
    const version = text(res.get("service.version"));
    for (const scope of array(item?.scopeSpans)) {
      for (const value of array(object(scope)?.spans)) {
        const span = object(value);
        if (!span || typeof span.name !== "string" || !KINDS.has(span.name)) continue;
        const a = attrs(span.attributes);
        const get = (key: string) => a.get(`stillfail.${key}`);
        const n = (key: string) => numeric(get(key));
        switch (span.name) {
          case "app.first_page":
          case "ui.chat_open": {
            const ms = n("duration_ms") ?? duration(span);
            if (ms === undefined) continue;
            histogram(span.name === "app.first_page" ? "first_page" : "chat_open", ms);
            break;
          }
          case "ui.hang_summary":
            count("hang_windows");
            for (const key of ["stalls", "hangs", "moved_over_8", "gpu_dropped"] as const) count(key, Math.floor(n(key) ?? 0));
            for (const key of MAXIMA) metrics.counts[key] = Math.max(metrics.counts[key] ?? 0, Math.round(n(key) ?? 0));
            break;
          case "bar.switch": {
            const slow = (n("duration_ms") ?? 0) >= 250, failed = get("failed") === true, cut = get("cut") === true;
            if (!slow && !failed && !cut) continue;
            if (slow) count("bar_slow");
            if (failed) count("bar_failed");
            if (cut) count("bar_cut");
            break;
          }
          case "client.error": {
            const source = text(get("source"));
            count("client_errors");
            dimension("error_source", ERRORS.has(source) ? source : "other");
            break;
          }
          case "chat.send.e2e": {
            const outcome = get("outcome");
            if (outcome !== "live" && outcome !== "failed" && outcome !== "timeout" && outcome !== "superseded") continue;
            count(`send_${outcome}`);
            if (outcome === "live") histogram("chat_send", n("first_live_ms"));
            break;
          }
          case "mesh.connect": {
            count("connect_attempts");
            const code = object(span.status)?.code;
            if (code === 2 || code === "2" || code === "STATUS_CODE_ERROR") count("connect_failures");
            else histogram("mesh_connect", duration(span));
            if (get("hedged") === true) count("hedged");
            if (get("rebound") === true) count("rebound");
            break;
          }
          case "mesh.route":
            count("route_samples");
            break;
          case "station.connect":
            count("station_samples");
            break;
          case "station.reconnect":
            count("station_reconnects");
            break;
          case "mesh.speed": {
            const bytes = n("bytes"), ms = n("ms");
            const bps = n("bps") ?? (bytes !== undefined && ms && ms > 0 ? bytes / ms * 1000 : undefined);
            if (bps === undefined || !Number.isFinite(bps)) continue;
            const via = text(get("via"));
            const way = /^[a-z0-9.-]{1,64}$/.test(via) ? via : "unknown";
            histogram("mesh_speed", bps);
            if (way !== "unknown") {
              const route = way === "direct" ? "direct" : "relay";
              count(`${route}_samples`);
              count(`${route}_bytes`, Math.round(bytes ?? 0));
              count(`${route}_ms`, Math.round(ms ?? 0));
            }
            for (const row of [dimension("via", way), dimension("network", network)]) {
              observe(row.speed ??= [], SPEED, bps);
              row.bytes = sum(row.bytes, Math.round(bytes ?? 0));
              row.ms = sum(row.ms, Math.round(ms ?? 0));
            }
            break;
          }
        }
        dimension("platform", platform);
        dimension("version", /^[0-9A-Za-z._-]{1,32}$/.test(version) ? version : "unknown");
      }
    }
  }
  return dims.size > 0 ? { metrics, dims: [...dims.values()] } : null;
}

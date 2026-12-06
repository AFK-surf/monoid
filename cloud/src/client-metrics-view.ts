import { DIM_LIMITS, HISTOGRAMS, emptyDim, emptyMetrics, mergeDim, mergeMetrics, type DimMetrics, type Dimension, type Histogram, type Metrics } from "./client-metrics";

export const CLIENT_SLOT = 600;
export const DIM_SLOT = 6 * 3600;
export const CLIENT_KEEP = 8 * 86_400;

export const slotOf = (at: number, step: number) => Math.floor(at / step) * step;
const RANGES = { day: { step: CLIENT_SLOT, size: 144 }, week: { step: 3600, size: 168 } };
type Range = keyof typeof RANGES;
type DimSample = { bucket: number; kind: Dimension; dim: string; metrics: DimMetrics };
type Sample = { slot: number; metrics: Metrics };

export function windowOf(now: number, range: Range) {
  const { step, size } = RANGES[range];
  const last = slotOf(now, step);
  return { step, size, start: last - step * (size - 1) };
}

export function dimsStart(now: number, range: Range) {
  return slotOf(now, DIM_SLOT) - DIM_SLOT * (range === "day" ? 3 : 27);
}

function percentile(kind: Histogram, bins: number[] | undefined, share: number): number | null {
  if (!bins) return null;
  const rank = Math.ceil(bins.reduce((a, b) => a + b, 0) * share);
  if (rank === 0) return null;
  let cumulative = 0;
  const bounds = HISTOGRAMS[kind];
  const index = bins.findIndex((n) => (cumulative += n) >= rank);
  // The final bucket has no upper bound. The extra unit encodes an open-ended result for the view.
  return bounds[index] === Infinity ? bounds[index - 1]! + 1 : bounds[index] ?? null;
}

function percentiles(kind: Histogram, bins: number[] | undefined) {
  return {
    samples: bins?.reduce((a, b) => a + b, 0) ?? 0,
    p50: percentile(kind, bins, 0.5),
    p95: percentile(kind, bins, 0.95),
  };
}

const HIST_KEYS = Object.keys(HISTOGRAMS) as Histogram[];
const DIM_KEYS = Object.keys(DIM_LIMITS) as Dimension[];

function aggregateDims(rows: DimSample[], start: number) {
  return Object.fromEntries(DIM_KEYS.map((kind) => {
    const byName = new Map<string, DimMetrics>();
    for (const row of rows) {
      if (row.bucket < start || row.kind !== kind) continue;
      const totals = byName.get(row.dim) ?? emptyDim();
      mergeDim(totals, row.metrics);
      byName.set(row.dim, totals);
    }
    const grouped = byName.get("other");
    byName.delete("other");
    const ranked = [...byName].sort(([a, left], [b, right]) => right.samples - left.samples || (a < b ? -1 : 1));
    const shown = ranked.slice(0, DIM_LIMITS[kind]);
    const other = grouped ?? emptyDim();
    for (const [, row] of ranked.slice(DIM_LIMITS[kind])) mergeDim(other, row);
    if (other.samples > 0) shown.push(["other", other]);
    return [kind, shown.map(([name, row]) => ({
      name, samples: row.samples,
      ...(kind === "via" || kind === "network" ? { bytes: row.bytes, ms: row.ms, p50: percentile("mesh_speed", row.speed, 0.5) } : {}),
    }))];
  }));
}

function rangeView(now: number, range: Range, samples: Sample[], dims: DimSample[]) {
  const { step, size, start } = windowOf(now, range);
  const buckets: (Metrics | null)[] = Array.from({ length: size }, () => null);
  const total = emptyMetrics();
  for (const { slot, metrics } of samples) {
    const index = Math.floor((slot - start) / step);
    if (index < 0 || index >= size) continue;
    mergeMetrics(buckets[index] ??= emptyMetrics(), metrics);
    mergeMetrics(total, metrics);
  }
  return {
    start, step,
    empty: !buckets.some(Boolean),
    counts: total.counts,
    histograms: Object.fromEntries(HIST_KEYS.map((kind) => [kind, percentiles(kind, total.histograms[kind])])),
    series: {
      ...Object.fromEntries(HIST_KEYS.map((kind) => [kind, buckets.map((m) => percentile(kind, m?.histograms[kind], kind === "mesh_speed" ? 0.5 : 0.95))])),
      ...Object.fromEntries((["hang_windows", "bar_slow", "connect_attempts"] as const)
        .map((key) => [key, buckets.map((m) => m ? m.counts[key] ?? 0 : null)])),
    },
    dims: aggregateDims(dims, dimsStart(now, range)),
  };
}

export function clientMetricsView(now: number, samples: Sample[], dims: DimSample[]) {
  return { day: rangeView(now, "day", samples, dims), week: rangeView(now, "week", samples, dims) };
}

export type ClientMetricsView = ReturnType<typeof clientMetricsView>;

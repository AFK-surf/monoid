import type { HubLoad } from "./hub-load";
import { GAP } from "./relay-load-view";

export const HUB_FRESH = 300;
export const HUB_DAY = 86_400;

const GAUGES = ["active_stations", "active_clients", "active_streams"] as const;
const CHART_RATES = ["bytes_out", "bytes_in", "streams_opened", "errors"] as const;
const TODAY = ["bytes_out", "bytes_in", "streams_opened", "messages_routed", "streams_rst", "outbox_overflows"] as const;
const RATES = ["bytes_in", "bytes_out", "streams_opened", "streams_mdata_fanned", "streams_rst", "outbox_overflows"] as const;

type HubSeries = { start: number; step: number } & Record<(typeof GAUGES | typeof CHART_RATES)[number], (number | null)[]>;
type Rates = Record<(typeof RATES)[number], number>;
type PodRates = Omit<Rates, "streams_mdata_fanned">;
type Pod = Pick<HubLoad, (typeof GAUGES)[number] | "nats_connected" | "active_workspaces"> & {
  id: string;
  at: number;
  online: boolean;
  now: PodRates | null;
};

export type HubLoadView = {
  at: number | null;
  pods: Pod[];
  now: Rates & Pick<HubLoad, (typeof GAUGES)[number] | "active_workspaces" | "active_wakers"> & { pods_online: number; pods_total: number };
  today: Record<(typeof TODAY)[number], number>;
  day: HubSeries;
  week: HubSeries;
};

type Sample = { at: number; load: HubLoad };
type ChartBucket = Partial<Record<(typeof GAUGES | typeof CHART_RATES)[number], number>>;

function zeroes<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

function growth(before: HubLoad, after: HubLoad, key: (typeof TODAY | typeof RATES)[number]): number {
  const a = before[key], b = after[key];
  return b >= a ? b - a : b;
}

// Bytes are per second. Event rates are per minute.
const unit = (key: (typeof RATES)[number]) => key === "bytes_in" || key === "bytes_out" ? 1 : 60;

function series(samplesByPod: Iterable<Sample[]>, now: number, step: number, count: number): HubSeries {
  const start = (Math.floor(now / step) - count + 1) * step;
  const total: ChartBucket[] = Array.from({ length: count }, () => ({}));
  for (const samples of samplesByPod) {
    const buckets = new Map<number, { gauges?: HubLoad; seconds: number; growth: Record<(typeof CHART_RATES)[number], number> }>();
    const bucket = (index: number) => {
      let entry = buckets.get(index);
      if (!entry) {
        entry = { seconds: 0, growth: zeroes(CHART_RATES) };
        buckets.set(index, entry);
      }
      return entry;
    };

    for (let i = 0; i < samples.length; i++) {
      const b = samples[i]!;
      const last = Math.floor((b.at - start) / step);
      if (last < 0) continue;
      bucket(last).gauges = b.load;
      const a = samples[i - 1];
      const seconds = a ? b.at - a.at : 0;
      if (!a || seconds <= 0 || seconds > GAP) continue;
      const first = Math.max(0, Math.floor((a.at - start) / step));
      for (let index = first; index <= last; index++) {
        const edge = start + index * step;
        const overlap = Math.min(b.at, edge + step) - Math.max(a.at, edge);
        if (overlap <= 0) continue;
        const entry = bucket(index);
        entry.seconds += overlap;
        for (const key of CHART_RATES) {
          const delta = key === "errors" ? growth(a.load, b.load, "streams_rst") + growth(a.load, b.load, "outbox_overflows") : growth(a.load, b.load, key);
          entry.growth[key] += delta * (overlap / seconds);
        }
      }
    }

    // Use each pod's last gauge and average rate over the intervals sampled in the bucket.
    for (const [index, entry] of buckets) {
      const aggregate = total[index]!;
      if (entry.gauges) {
        for (const key of GAUGES) aggregate[key] = (aggregate[key] ?? 0) + entry.gauges[key];
      }
      if (entry.seconds > 0) {
        for (const key of CHART_RATES) {
          aggregate[key] = (aggregate[key] ?? 0) + (entry.growth[key] / entry.seconds) * (key === "errors" ? 60 : unit(key));
        }
      }
    }
  }
  const values = (key: keyof ChartBucket) => total.map((b) => b[key] === undefined ? null : Math.round(b[key]));
  return {
    start, step,
    bytes_out: values("bytes_out"), bytes_in: values("bytes_in"),
    active_stations: values("active_stations"), active_clients: values("active_clients"), active_streams: values("active_streams"),
    streams_opened: values("streams_opened"), errors: values("errors"),
  };
}

export function hubLoadView(received: Sample[], now: number): HubLoadView {
  const byPod = new Map<string, Map<number, Sample>>();
  for (const sample of received) {
    // A fast pod clock cannot keep its sample fresh past the time Cloud received it.
    const at = Math.min(sample.at, sample.load.time, now);
    let samples = byPod.get(sample.load.hub_id);
    if (!samples) byPod.set(sample.load.hub_id, (samples = new Map()));
    samples.set(at, { at, load: sample.load });
  }

  const samplesByPod = Array.from(byPod.values(), (samples) => [...samples.values()].sort((a, b) => a.at - b.at));
  const midnight = Math.floor(now / HUB_DAY) * HUB_DAY;
  const today = zeroes(TODAY);
  const current = { ...zeroes(RATES), ...zeroes(GAUGES), active_workspaces: 0, active_wakers: 0, pods_online: 0, pods_total: 0 };
  const pods: Pod[] = [];
  let at: number | null = null;
  for (const samples of samplesByPod) {
    const last = samples.at(-1)!;
    at = at === null ? last.at : Math.max(at, last.at);
    const deltas = zeroes(RATES);
    let seconds = 0;
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1]!, b = samples[i]!;
      // As on Relays, the first reading of the day counts from the last before midnight.
      if (b.at >= midnight) {
        for (const key of TODAY) today[key] += growth(a.load, b.load, key);
      }
      if (b.at < now - HUB_FRESH || b.at - a.at > GAP) continue;
      seconds += b.at - a.at;
      for (const key of RATES) deltas[key] += growth(a.load, b.load, key);
    }
    if (last.at < now - HUB_DAY) continue;
    const fresh = last.at >= now - HUB_FRESH;
    const { hub_id, nats_connected, active_stations, active_clients, active_streams, active_workspaces, active_wakers } = last.load;
    const online = fresh && nats_connected;
    current.pods_total++;
    if (online) current.pods_online++;
    let rates: PodRates | null = null;
    if (fresh) {
      for (const key of GAUGES) current[key] += last.load[key];
      current.active_workspaces += active_workspaces;
      current.active_wakers += active_wakers;
      if (seconds > 0) {
        for (const key of RATES) {
          deltas[key] = (deltas[key] / seconds) * unit(key);
          current[key] += deltas[key];
        }
        const { bytes_in, bytes_out, streams_opened, streams_rst, outbox_overflows } = deltas;
        rates = { bytes_in, bytes_out, streams_opened, streams_rst, outbox_overflows };
      }
    }
    pods.push({ id: hub_id, at: last.at, online, nats_connected, active_stations, active_clients, active_streams, active_workspaces, now: rates });
  }
  pods.sort((a, b) => Number(b.online) - Number(a.online) || (a.id < b.id ? -1 : Number(a.id > b.id)));
  return { at, pods, now: current, today, day: series(samplesByPod, now, 300, 288), week: series(samplesByPod, now, 3600, 168) };
}

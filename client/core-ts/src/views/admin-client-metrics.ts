import * as format from "../format.ts";
import { t } from "../i18n.ts";
import { arr, get } from "../util.ts";
import { peak, rate, RANGES, ticks, values, type Range } from "./admin-relays.ts";

const word = (key: string) => t(`core-views.admin.metrics.${key}`);
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const count = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const millis = (n: number) => `${count(n)} ms`;
const missing = "–";
const bound = (n: number | null, max: number, show: (n: number) => string) =>
  n === null ? missing : n > max ? `> ${show(max)}` : show(n);
const latency = (n: number | null) => bound(n, 20_000, millis);
const throughput = (n: number | null) => bound(n, 100_000_000, rate);

type Row = { label: string; cells: string[] };
type Table = { id: string; title: string; columns: string[]; rows: Row[] };

export function clientMetrics(value: unknown, range: unknown, offsetMin: number) {
  const shown: Range = range === "week" ? "week" : "day";
  const window = get(value, shown), series = get(window, "series"), counts = get(window, "counts");
  const histograms = get(window, "histograms"), dims = get(window, "dims");
  const total = (key: string) => number(get(counts, key)) ?? 0;
  const percentile = (key: string, p: "p50" | "p95") => number(get(get(histograms, key), p));
  const attempts = total("connect_attempts"), failures = total("connect_failures");
  const success = attempts > 0 ? `${format.fixed1((attempts - failures) * 100 / attempts)}%` : missing;
  const selected = RANGES.map((id) => ({ id, label: t(`core-views.admin.relay.range.${id}`) }));
  const empty = get(window, "empty") !== false;

  const chart = (id: string, keys: string[], show: (n: number) => string) => {
    const lines = keys.map((key) => ({ id: key, label: word(key), values: values(series, key) }));
    return {
      id, label: word(id), series: lines,
      peak: lines.some((line) => line.values.some((n) => n !== null))
        ? t("core-views.admin.relay.peak", { value: show(peak(lines.map((line) => line.values))) })
        : missing,
    };
  };
  const stats = (id: string, fields: string[]): Table => ({
    id, title: word(id), columns: [word("metric"), word("value")],
    rows: fields.map((key) => ({
      label: word(key),
      cells: [key === "max_ms" || key === "gpu_max_ms" ? millis(total(key)) : count(total(key))],
    })),
  });
  const distribution = (id: string, keys: string[], show: (n: number | null) => string): Table => ({
    id, title: word(id), columns: [word("metric"), word("samples"), "p50", "p95"],
    rows: keys.map((key) => {
      const h = get(histograms, key);
      return {
        label: word(key),
        cells: [count(number(get(h, "samples")) ?? 0), show(number(get(h, "p50"))), show(number(get(h, "p95")))],
      };
    }),
  });
  const breakdown = (kind: string): Table => {
    const speed = kind === "via" || kind === "network";
    return {
      id: kind, title: word(kind), columns: [word(kind), word("samples"), ...(speed ? ["p50"] : [])],
      rows: (arr(get(dims, kind)) ?? []).map((row) => {
        const key = String(get(row, "name") ?? "unknown");
        const label = kind === "platform" || kind === "error_source" || key === "other" || key === "unknown" || (kind === "via" && key === "direct")
          ? word(key) : key;
        return { label, cells: [count(number(get(row, "samples")) ?? 0), ...(speed ? [throughput(number(get(row, "p50")))] : [])] };
      }),
    };
  };

  return {
    range: shown, ranges: selected, empty,
    numbers: [
      { label: word("firstPageP95"), value: latency(percentile("first_page", "p95")) },
      { label: word("hang_windows"), value: count(total("hang_windows")) },
      { label: word("connectSuccess"), value: success },
      { label: word("meshSpeedP50"), value: throughput(percentile("mesh_speed", "p50")) },
    ],
    ticks: ticks(number(get(window, "start")) ?? 0, number(get(window, "step")) ?? 0, values(series, "first_page").length, shown, offsetMin),
    local: {
      charts: [
        chart("uiP95", ["first_page", "chat_open"], latency),
        chart("sendP95", ["chat_send"], latency),
        chart("hangTrend", ["hang_windows"], count),
        chart("barTrend", ["bar_slow"], count),
      ],
      tables: [
        distribution("uiDistribution", ["first_page", "chat_open", "chat_send"], latency),
        stats("hangDetails", ["hang_windows", "stalls", "hangs", "moved_over_8", "gpu_dropped", "max_ms", "gpu_max_ms"]),
        stats("barDetails", ["bar_slow", "bar_failed", "bar_cut"]),
        stats("sendDetails", ["send_live", "send_failed", "send_timeout", "send_superseded"]),
        breakdown("platform"), breakdown("version"), breakdown("error_source"),
      ],
    },
    network: {
      charts: [
        chart("connectP95", ["mesh_connect"], latency),
        chart("meshSpeedP50", ["mesh_speed"], throughput),
        chart("connectSamples", ["connect_attempts"], count),
      ],
      tables: [
        distribution("connectDistribution", ["mesh_connect"], latency),
        distribution("speedDistribution", ["mesh_speed"], throughput),
        stats("connectSamples", ["connect_attempts", "connect_failures", "hedged", "rebound", "route_samples", "station_samples", "station_reconnects"]),
        {
          id: "transport", title: word("transport"), columns: [word("transport"), word("samples"), word("bytes"), word("time")],
          rows: ["direct", "relay"].map((key) => ({
            label: word(key), cells: [count(total(`${key}_samples`)), format.bytes(total(`${key}_bytes`)), format.duration(total(`${key}_ms`))],
          })),
        },
        breakdown("via"), breakdown("network"),
      ],
    },
  };
}

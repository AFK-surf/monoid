// Windowed concurrency (Agent turns, local compute jobs, cross-station tasks) and whole-machine
// CPU & memory view (`usageWorkload`) for the Usage page's 7-day, 30-day, and single-day windows.
//
// Invariants (converged 3-party spec):
// 1. Multi-station workspace view (`station == ""`): sums `agentAvgMilli`, `jobAvgMilli`, `taskAvgMilli`
//    across reporting stations; sums `cpuAvgMilli` / `memAvgKib` ONLY on buckets where ALL expected
//    stations of the workspace reported `cpuComplete === true` / `memComplete === true` (never fabricates
//    partial sums when a station is offline, older, or newly started mid-bucket).
// 2. Single-station view (`station != ""`): shows observed `cpuAvgMilli`, `cpuPeakMilli`, `memAvgKib`,
//    `memPeakKib`, `totalPeak`, and machine capacity (`cpus`, `memTotalKib`).
// 3. Hermes ES2020 clean: no `Intl`, no `.toSorted()` / `.toReversed()` / `.toSpliced()`, zero mutation
//    of shared inputs.
import * as format from "../format.ts";
import { current, t } from "../i18n.ts";
import type { Value } from "../store.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import { scale } from "./scale.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

export const WORKLOAD_QUARTER_MS = 900_000;
const TWO_HOURS_MS = 7_200_000;
const SIX_HOURS_MS = 21_600_000;
const STATIONS_SHOWN_MAX = 24;

export type WorkloadWindow = {
  from: number;
  to: number;
  stepMs: number;
  days: number;
  dayPicked: boolean;
};

export type WorkloadSource = {
  address: string;
  name: string;
  online: boolean;
  value: Value | undefined;
};

const two = (n: number): string => String(n).padStart(2, "0");

function localDayStr(ms: number, offsetMin: number): string {
  const [y, m, d] = format.local(ms, offsetMin);
  return `${String(y).padStart(4, "0")}-${two(m)}-${two(d)}`;
}

function dayShort(day: string): string {
  const m = Number(day.slice(5, 7));
  const d = Number(day.slice(8, 10));
  return `${Number.isInteger(m) ? m : 0}/${Number.isInteger(d) ? d : 0}`;
}

function localMidnightUtc(y: number, m: number, d: number, offsetAt: (ms: number) => number): number {
  const utc0 = Date.UTC(y, m - 1, d);
  let guess = utc0 - offsetAt(utc0) * 60_000;
  guess = utc0 - offsetAt(guess) * 60_000;
  return Math.floor(guess / WORKLOAD_QUARTER_MS) * WORKLOAD_QUARTER_MS;
}

/// Deterministic 15-minute-aligned `[from, to)` window and `stepMs` for `days` (`7` or `30`) or single `day` (`YYYY-MM-DD`).
export function workloadWindow(
  daysRaw: unknown,
  dayRaw: unknown,
  now: number,
  offsetAt: (ms: number) => number,
): WorkloadWindow {
  const days = daysRaw === 30 ? 30 : 7;
  if (typeof dayRaw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dayRaw)) {
    const y = Number(dayRaw.slice(0, 4));
    const m = Number(dayRaw.slice(5, 7));
    const d = Number(dayRaw.slice(8, 10));
    const from = localMidnightUtc(y, m, d, offsetAt);
    let to = localMidnightUtc(y, m, d + 1, offsetAt);
    if (to <= from) to = from + 96 * WORKLOAD_QUARTER_MS;
    return { from, to, stepMs: WORKLOAD_QUARTER_MS, days, dayPicked: true };
  }
  const [ty, tm, td] = format.local(now, offsetAt(now));
  const from = localMidnightUtc(ty, tm, td - (days - 1), offsetAt);
  const stepMs = days === 30 ? SIX_HOURS_MS : TWO_HOURS_MS;
  let to = localMidnightUtc(ty, tm, td + 1, offsetAt);
  if (to <= from) to = from + days * 96 * WORKLOAD_QUARTER_MS;
  return { from, to, stepMs, days, dayPicked: false };
}

function trimDecimal(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 100) return String(Math.round(n));
  const s = n.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

function formatConcurrency(milli: number): string {
  return trimDecimal(milli / 1000);
}

function formatCores(milli: number, exactInt = false): string {
  const cores = exactInt ? String(Math.round(milli / 1000)) : trimDecimal(milli / 1000);
  return t("core-views.usage.workload.cores", { n: cores });
}

function formatMemKib(kib: number): string {
  if (!Number.isFinite(kib) || kib <= 0) return current() === "en" ? "0 GB" : "0 GB";
  const gib = kib / (1024 * 1024);
  if (gib >= 1) return `${trimDecimal(gib)} GB`;
  const mib = Math.max(1, Math.round(kib / 1024));
  return `${mib} MB`;
}

function memScaleTopKib(maxKib: number, capKib: number | null): number {
  const target = capKib !== null && capKib > 0 ? Math.max(maxKib, capKib) : maxKib;
  if (target <= 0) return 0;
  const gib = target / (1024 * 1024);
  const topGib = scale(Math.max(gib, 1)).top;
  return topGib * 1024 * 1024;
}

function coresScaleTopMilli(maxMilli: number, capMilli: number | null): number {
  const target = capMilli !== null && capMilli > 0 ? Math.max(maxMilli, capMilli) : maxMilli;
  if (target <= 0) return 0;
  const cores = target / 1000;
  return scale(Math.max(cores, 1)).top * 1000;
}

function concurrencyScaleTopMilli(maxMilli: number): number {
  if (maxMilli <= 0) return 0;
  return scale(Math.max(maxMilli / 1000, 1)).top * 1000;
}

type ParsedBucket = {
  at: number;
  end: number;
  agentAvgMilli: number;
  agentPeak: number;
  jobAvgMilli: number;
  jobPeak: number;
  taskAvgMilli: number;
  taskPeak: number;
  totalPeak: number;
  cpuAvgMilli: number | null;
  cpuPeakMilli: number | null;
  cpuComplete: boolean;
  memAvgKib: number | null;
  memPeakKib: number | null;
  memComplete: boolean;
};

type ParsedStation = {
  source: WorkloadSource;
  reported: boolean;
  unsupported: boolean;
  waiting: boolean;
  asOf: number | null;
  standingCount: number;
  hostSince: number | null;
  cpus: number | null;
  memTotalKib: number | null;
  byAt: Map<number, ParsedBucket>;
  maxTotalPeak: number;
  maxConcurrencyMilli: number;
  maxCpuPeakMilli: number | null;
  maxMemPeakKib: number | null;
};

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

function parseStation(s: WorkloadSource): ParsedStation {
  const byAt = new Map<number, ParsedBucket>();
  const ok = s.value !== undefined && "ok" in s.value && isObject(s.value.ok) ? s.value.ok : null;
  if (ok === null) {
    return {
      source: s,
      reported: false,
      unsupported: false,
      waiting: s.online && s.value === undefined,
      asOf: null,
      standingCount: 0,
      hostSince: null,
      cpus: null,
      memTotalKib: null,
      byAt,
      maxTotalPeak: 0,
      maxConcurrencyMilli: 0,
      maxCpuPeakMilli: null,
      maxMemPeakKib: null,
    };
  }
  if (get(ok, "unsupported") === true) {
    return {
      source: s,
      reported: false,
      unsupported: true,
      waiting: false,
      asOf: null,
      standingCount: 0,
      hostSince: null,
      cpus: null,
      memTotalKib: null,
      byAt,
      maxTotalPeak: 0,
      maxConcurrencyMilli: 0,
      maxCpuPeakMilli: null,
      maxMemPeakKib: null,
    };
  }
  let maxTotalPeak = 0;
  let maxConcurrencyMilli = 0;
  let maxCpuPeakMilli: number | null = null;
  let maxMemPeakKib: number | null = null;
  for (const raw of arr(get(ok, "buckets"))) {
    const at = numOrNull(get(raw, "at"));
    const end = numOrNull(get(raw, "end"));
    if (at === null || end === null || end <= at) continue;
    const agentAvgMilli = nonNegInt(get(raw, "agentAvgMilli"));
    const jobAvgMilli = nonNegInt(get(raw, "jobAvgMilli"));
    const taskAvgMilli = nonNegInt(get(raw, "taskAvgMilli"));
    const totalPeak = nonNegInt(get(raw, "totalPeak"));
    const cpuAvgMilli = numOrNull(get(raw, "cpuAvgMilli"));
    const cpuPeakMilli = numOrNull(get(raw, "cpuPeakMilli"));
    const memAvgKib = numOrNull(get(raw, "memAvgKib"));
    const memPeakKib = numOrNull(get(raw, "memPeakKib"));
    const b: ParsedBucket = {
      at,
      end,
      agentAvgMilli,
      agentPeak: nonNegInt(get(raw, "agentPeak")),
      jobAvgMilli,
      jobPeak: nonNegInt(get(raw, "jobPeak")),
      taskAvgMilli,
      taskPeak: nonNegInt(get(raw, "taskPeak")),
      totalPeak,
      cpuAvgMilli: cpuAvgMilli !== null ? Math.round(cpuAvgMilli) : null,
      cpuPeakMilli: cpuPeakMilli !== null ? Math.round(cpuPeakMilli) : null,
      cpuComplete: get(raw, "cpuComplete") === true,
      memAvgKib: memAvgKib !== null ? Math.round(memAvgKib) : null,
      memPeakKib: memPeakKib !== null ? Math.round(memPeakKib) : null,
      memComplete: get(raw, "memComplete") === true,
    };
    byAt.set(at, b);
    if (totalPeak > maxTotalPeak) maxTotalPeak = totalPeak;
    const sumMilli = agentAvgMilli + jobAvgMilli + taskAvgMilli;
    if (sumMilli > maxConcurrencyMilli) maxConcurrencyMilli = sumMilli;
    if (b.cpuPeakMilli !== null && (maxCpuPeakMilli === null || b.cpuPeakMilli > maxCpuPeakMilli)) {
      maxCpuPeakMilli = b.cpuPeakMilli;
    }
    if (b.memPeakKib !== null && (maxMemPeakKib === null || b.memPeakKib > maxMemPeakKib)) {
      maxMemPeakKib = b.memPeakKib;
    }
  }
  const asOfRaw = numOrNull(get(ok, "asOf"));
  const cpusRaw = numOrNull(get(ok, "cpus"));
  const memTotalRaw = numOrNull(get(ok, "memTotalKib"));
  const hostSinceRaw = numOrNull(get(ok, "hostSince"));
  return {
    source: s,
    reported: true,
    unsupported: false,
    waiting: false,
    asOf: asOfRaw !== null ? Math.round(asOfRaw) : null,
    standingCount: nonNegInt(get(ok, "standingCount")),
    hostSince: hostSinceRaw !== null && hostSinceRaw > 0 ? Math.round(hostSinceRaw) : null,
    cpus: cpusRaw !== null && cpusRaw > 0 ? Math.round(cpusRaw) : null,
    memTotalKib: memTotalRaw !== null && memTotalRaw > 0 ? Math.round(memTotalRaw) : null,
    byAt,
    maxTotalPeak,
    maxConcurrencyMilli,
    maxCpuPeakMilli,
    maxMemPeakKib,
  };
}

export function usageWorkloadView(
  sources: WorkloadSource[],
  win: WorkloadWindow,
  selectedStationRaw: unknown,
  now: number,
  offsetAt: (ms: number) => number,
): Record<string, unknown> {
  const parsed = sources.map(parseStation);
  const selectedStation =
    typeof selectedStationRaw === "string" && parsed.some((p) => p.source.address === selectedStationRaw)
      ? selectedStationRaw
      : "";
  const single = selectedStation !== "" ? parsed.find((p) => p.source.address === selectedStation) ?? null : null;
  const isSingle = single !== null;

  const activeParsed = single !== null ? [single] : parsed;
  const expectedCount = activeParsed.length;
  const reportedActive = activeParsed.filter((p) => p.reported);
  const reading = activeParsed.some((p) => p.waiting);

  const todayStr = localDayStr(now, offsetAt(now));
  const todayWord = t("core-views.usage.today");
  const busiestKey = win.dayPicked
    ? "core-views.usage.workload.busiest_15m"
    : win.days === 30
      ? "core-views.usage.workload.busiest_6h"
      : "core-views.usage.workload.busiest_2h";
  const avgWord = t("core-views.usage.workload.avg");
  const peakWord = t("core-views.usage.workload.peak");

  // Build canonical bucket grid `[from, to)` by `stepMs`.
  const grid: { at: number; end: number }[] = [];
  for (let b0 = win.from; b0 < win.to && grid.length < 160; b0 += win.stepMs) {
    grid.push({ at: b0, end: Math.min(b0 + win.stepMs, win.to) });
  }

  // Precompute day boundaries for X-axis ticks on 7d / 30d windows.
  const bucketDays = grid.map((g) => localDayStr(g.at, offsetAt(g.at)));
  const uniqueDays: string[] = [];
  for (const d of bucketDays) {
    if (uniqueDays.length === 0 || uniqueDays[uniqueDays.length - 1] !== d) uniqueDays.push(d);
  }
  const manyDays = uniqueDays.length > 10;
  const labeledDays = new Set<string>();
  if (!win.dayPicked) {
    for (let i = 0; i < uniqueDays.length; i++) {
      const fromEnd = uniqueDays.length - 1 - i;
      if (!manyDays || fromEnd === 0 || fromEnd % 7 === 0) {
        labeledDays.add(uniqueDays[i]!);
      }
    }
  }

  const bucketsOut: Record<string, unknown>[] = [];
  let maxConcBucketMilli = 0;
  let maxSingleConcPeak = 0;
  let concWeightedSum = 0;
  let concWeightMs = 0;

  let maxCpuValMilli = 0;
  let maxSingleCpuPeakMilli = 0;
  let cpuWeightedSum = 0;
  let cpuWeightMs = 0;
  let anyCpu = false;

  let maxMemValKib = 0;
  let maxSingleMemPeakKib = 0;
  let memWeightedSum = 0;
  let memWeightMs = 0;
  let anyMem = false;

  let anyActivity = false;
  let prevDay = "";

  for (let idx = 0; idx < grid.length; idx++) {
    const g = grid[idx]!;
    const off0 = offsetAt(g.at);
    const off1 = offsetAt(g.end - 1);
    const day = bucketDays[idx]!;
    const t0 = format.clock(g.at, off0);
    const endClockRaw = format.clock(g.end, off1);
    const t1 = endClockRaw === "00:00" ? "24:00" : endClockRaw;
    const dayPrefix = day === todayStr ? todayWord : dayShort(day);
    const label = win.dayPicked ? `${t0}–${t1}` : `${dayPrefix} ${t0}–${t1}`;

    let tick = "";
    if (win.dayPicked) {
      const [, , , , h, m] = format.local(g.at, off0);
      if (m === 0 && h % 6 === 0) tick = `${two(h)}:00`;
    } else if (day !== prevDay) {
      prevDay = day;
      if (labeledDays.has(day)) tick = dayPrefix;
    }

    const effEnd = single !== null && single.asOf !== null ? Math.min(g.end, now, single.asOf) : Math.min(g.end, now);
    const durMs = Math.max(0, effEnd - g.at);
    const started = g.at < now && reportedActive.length > 0;

    let agentMilli = 0;
    let jobMilli = 0;
    let taskMilli = 0;
    let singlePeak: number | undefined = undefined;
    let cpuMilli: number | undefined = undefined;
    let cpuPeakMilli: number | undefined = undefined;
    let memKib: number | undefined = undefined;
    let memPeakKib: number | undefined = undefined;

    if (started) {
      let anyBucketStation = false;
      for (const p of reportedActive) {
        if (!isSingle && p.asOf !== null && g.at >= p.asOf) continue;
        const pb = p.byAt.get(g.at);
        if (pb !== undefined) {
          anyBucketStation = true;
          agentMilli += pb.agentAvgMilli;
          jobMilli += pb.jobAvgMilli;
          taskMilli += pb.taskAvgMilli;
        }
      }
      const totalMilli = agentMilli + jobMilli + taskMilli;
      if (totalMilli > 0) anyActivity = true;
      if (totalMilli > maxConcBucketMilli) maxConcBucketMilli = totalMilli;
      if (durMs > 0 && (isSingle || anyBucketStation)) {
        concWeightedSum += totalMilli * durMs;
        concWeightMs += durMs;
      }

      if (single !== null) {
        const sb = single.byAt.get(g.at);
        const pk = sb !== undefined ? sb.totalPeak : 0;
        singlePeak = pk;
        if (pk > maxSingleConcPeak) maxSingleConcPeak = pk;
        if (pk > 0) anyActivity = true;

        if (sb !== undefined && sb.cpuAvgMilli !== null) {
          cpuMilli = sb.cpuAvgMilli;
          cpuPeakMilli = sb.cpuPeakMilli ?? sb.cpuAvgMilli;
          anyCpu = true;
          anyActivity = true;
          if (cpuMilli > maxCpuValMilli) maxCpuValMilli = cpuMilli;
          if (cpuPeakMilli > maxSingleCpuPeakMilli) maxSingleCpuPeakMilli = cpuPeakMilli;
          if (durMs > 0) {
            cpuWeightedSum += cpuMilli * durMs;
            cpuWeightMs += durMs;
          }
        }
        if (sb !== undefined && sb.memAvgKib !== null) {
          memKib = sb.memAvgKib;
          memPeakKib = sb.memPeakKib ?? sb.memAvgKib;
          anyMem = true;
          anyActivity = true;
          if (memKib > maxMemValKib) maxMemValKib = memKib;
          if (memPeakKib > maxSingleMemPeakKib) maxSingleMemPeakKib = memPeakKib;
          if (durMs > 0) {
            memWeightedSum += memKib * durMs;
            memWeightMs += durMs;
          }
        }
      } else if (expectedCount > 0 && reportedActive.length === expectedCount) {
        const isLiveBucket = g.end > now;
        let liveAligned = true;
        if (isLiveBucket) {
          let minAsOf = Infinity;
          let maxAsOf = -Infinity;
          for (const p of reportedActive) {
            const ao = p.asOf;
            if (ao === null || ao - g.at < 15_000) {
              liveAligned = false;
              break;
            }
            if (ao < minAsOf) minAsOf = ao;
            if (ao > maxAsOf) maxAsOf = ao;
          }
          if (liveAligned && (maxAsOf - minAsOf > 60_000 || now - minAsOf > 90_000)) {
            liveAligned = false;
          }
        }
        let allCpuOk = true;
        let sumCpu = 0;
        let allMemOk = true;
        let sumMem = 0;
        for (const p of reportedActive) {
          const pb = p.byAt.get(g.at);
          const covered = isLiveBucket ? liveAligned : p.asOf === null || g.end <= p.asOf;
          if (pb === undefined || !covered || !pb.cpuComplete || pb.cpuAvgMilli === null) {
            allCpuOk = false;
          } else {
            sumCpu += pb.cpuAvgMilli;
          }
          if (pb === undefined || !covered || !pb.memComplete || pb.memAvgKib === null) {
            allMemOk = false;
          } else {
            sumMem += pb.memAvgKib;
          }
        }
        if (allCpuOk) {
          cpuMilli = sumCpu;
          anyCpu = true;
          anyActivity = true;
          if (sumCpu > maxCpuValMilli) maxCpuValMilli = sumCpu;
          if (durMs > 0) {
            cpuWeightedSum += sumCpu * durMs;
            cpuWeightMs += durMs;
          }
        }
        if (allMemOk) {
          memKib = sumMem;
          anyMem = true;
          anyActivity = true;
          if (sumMem > maxMemValKib) maxMemValKib = sumMem;
          if (durMs > 0) {
            memWeightedSum += sumMem * durMs;
            memWeightMs += durMs;
          }
        }
      }
    }

    bucketsOut.push({
      at: g.at,
      label,
      ...(tick !== "" ? { tick } : {}),
      agent: agentMilli,
      job: jobMilli,
      task: taskMilli,
      ...(singlePeak !== undefined ? { peak: singlePeak } : {}),
      ...(cpuMilli !== undefined ? { cpu: cpuMilli } : {}),
      ...(cpuPeakMilli !== undefined ? { cpuPeak: cpuPeakMilli } : {}),
      ...(memKib !== undefined ? { mem: memKib } : {}),
      ...(memPeakKib !== undefined ? { memPeak: memPeakKib } : {}),
    });
  }

  // Row 1 summary: Concurrent work
  const concEmpty = reportedActive.length === 0;
  const concScaleMax = isSingle ? Math.max(maxConcBucketMilli, maxSingleConcPeak * 1000) : maxConcBucketMilli;
  const concTop = concurrencyScaleTopMilli(concScaleMax > 0 ? concScaleMax : 1000);
  const concAvgMilli = concWeightMs > 0 ? concWeightedSum / concWeightMs : 0;
  const concurrentSummary: Record<string, unknown> = {
    title: t("core-views.usage.workload.concurrent"),
    peakLabel: isSingle ? peakWord : t(busiestKey),
    peakValue: concEmpty
      ? "—"
      : isSingle
        ? String(maxSingleConcPeak)
        : formatConcurrency(maxConcBucketMilli),
    avgLabel: avgWord,
    avgValue: concEmpty ? "—" : formatConcurrency(concAvgMilli),
    top: concTop,
    topLabel: formatConcurrency(concTop),
    midLabel: formatConcurrency(concTop / 2),
    zeroLabel: "0",
    empty: concEmpty,
  };

  // Row 2 summary: Machine CPU
  const singleCapMilli = single !== null && single.cpus !== null ? single.cpus * 1000 : null;
  const cpuScaleMax = isSingle ? Math.max(maxCpuValMilli, maxSingleCpuPeakMilli) : maxCpuValMilli;
  const cpuTop = coresScaleTopMilli(anyCpu ? cpuScaleMax : singleCapMilli ?? 4000, singleCapMilli);
  const cpuAvgMilli = cpuWeightMs > 0 ? cpuWeightedSum / cpuWeightMs : 0;
  const cpuSummary: Record<string, unknown> = {
    title: t("core-views.usage.workload.cpu"),
    peakLabel: isSingle ? peakWord : t(busiestKey),
    peakValue: !anyCpu
      ? "—"
      : formatCores(isSingle ? maxSingleCpuPeakMilli : maxCpuValMilli),
    avgLabel: avgWord,
    avgValue: !anyCpu ? "—" : formatCores(cpuAvgMilli),
    ...(singleCapMilli !== null ? { capValue: formatCores(singleCapMilli, true), cap: singleCapMilli } : {}),
    top: cpuTop,
    topLabel: formatCores(cpuTop, true),
    midLabel: formatCores(cpuTop / 2),
    zeroLabel: "0",
    empty: !anyCpu,
  };

  // Row 3 summary: Machine memory
  const singleMemCapKib = single !== null && single.memTotalKib !== null ? single.memTotalKib : null;
  const memScaleMax = isSingle ? Math.max(maxMemValKib, maxSingleMemPeakKib) : maxMemValKib;
  const memTop = memScaleTopKib(anyMem ? memScaleMax : singleMemCapKib ?? 16 * 1024 * 1024, singleMemCapKib);
  const memAvgKib = memWeightMs > 0 ? memWeightedSum / memWeightMs : 0;
  const memorySummary: Record<string, unknown> = {
    title: t("core-views.usage.workload.memory"),
    peakLabel: isSingle ? peakWord : t(busiestKey),
    peakValue: !anyMem
      ? "—"
      : formatMemKib(isSingle ? maxSingleMemPeakKib : maxMemValKib),
    avgLabel: avgWord,
    avgValue: !anyMem ? "—" : formatMemKib(memAvgKib),
    ...(singleMemCapKib !== null ? { capValue: formatMemKib(singleMemCapKib), cap: singleMemCapKib } : {}),
    top: memTop,
    topLabel: formatMemKib(memTop),
    midLabel: formatMemKib(memTop / 2),
    zeroLabel: "0",
    empty: !anyMem,
  };

  // Per-station breakdown rows (always across all workspace stations so clicking toggles filter cleanly).
  const orderedStations = [...parsed].sort((a, b) => {
    if (a.reported !== b.reported) return a.reported ? -1 : 1;
    if (a.maxTotalPeak !== b.maxTotalPeak) return b.maxTotalPeak - a.maxTotalPeak;
    const ac = a.maxCpuPeakMilli ?? -1;
    const bc = b.maxCpuPeakMilli ?? -1;
    if (ac !== bc) return bc - ac;
    return a.source.name < b.source.name ? -1 : a.source.name > b.source.name ? 1 : 0;
  });

  const shownStations = orderedStations.slice(0, STATIONS_SHOWN_MAX);
  if (single !== null && !shownStations.some((p) => p.source.address === single.source.address) && shownStations.length > 0) {
    shownStations[shownStations.length - 1] = single;
  }
  const stationRows: Record<string, unknown>[] = shownStations.map((p) => {
    const peakText = p.reported ? `${peakWord} ${p.maxTotalPeak}` : "—";
    const cpuText =
      p.reported && p.maxCpuPeakMilli !== null
        ? p.cpus !== null
          ? `${trimDecimal(p.maxCpuPeakMilli / 1000)} / ${formatCores(p.cpus * 1000, true)}`
          : formatCores(p.maxCpuPeakMilli)
        : "—";
    const cpuWarn =
      p.reported &&
      p.maxCpuPeakMilli !== null &&
      p.cpus !== null &&
      p.cpus > 0 &&
      p.maxCpuPeakMilli >= p.cpus * 1000 * 0.9;
    const memText =
      p.reported && p.maxMemPeakKib !== null
        ? p.memTotalKib !== null
          ? `${formatMemKib(p.maxMemPeakKib)} / ${formatMemKib(p.memTotalKib)}`
          : formatMemKib(p.maxMemPeakKib)
        : "—";
    const memWarn =
      p.reported &&
      p.maxMemPeakKib !== null &&
      p.memTotalKib !== null &&
      p.memTotalKib > 0 &&
      p.maxMemPeakKib >= p.memTotalKib * 0.9;
    return {
      id: p.source.address,
      name: p.source.name,
      online: p.source.online,
      reported: p.reported,
      peakText,
      cpuText,
      cpuWarn,
      memText,
      memWarn,
    };
  });

  // Notes (each line standalone — zero `·` middle-dot concatenation).
  const notes: string[] = [];
  const totalExpected = parsed.length;
  const effWindowEnd = Math.min(win.to, now);
  const totalReported = parsed.filter((p) => p.reported && (p.asOf === null || p.asOf >= effWindowEnd - 120_000)).length;
  if (!isSingle && totalExpected > 1 && totalReported < totalExpected) {
    notes.push(t("core-views.usage.workload.reported", { n: totalReported, m: totalExpected }));
  }
  let standingTotal = 0;
  let hostSinceMax: number | null = null;
  for (const p of reportedActive) {
    standingTotal += p.standingCount;
    if (p.hostSince !== null && (hostSinceMax === null || p.hostSince > hostSinceMax)) {
      hostSinceMax = p.hostSince;
    }
  }
  if (standingTotal > 0) {
    notes.push(t("core-views.usage.workload.standing", { n: standingTotal }));
  }
  if (hostSinceMax !== null && hostSinceMax > win.from) {
    const sinceDay = localDayStr(hostSinceMax, offsetAt(hostSinceMax));
    notes.push(t("core-views.usage.workload.host_since", { date: format.monthDayOf(sinceDay) }));
  }
  notes.push(t("core-views.usage.workload.basis"));

  return {
    title: t("core-views.usage.workload.title"),
    station: selectedStation,
    stationName: single !== null ? single.source.name : "",
    empty: !anyActivity && !reading,
    reading,
    concurrent: concurrentSummary,
    cpu: cpuSummary,
    memory: memorySummary,
    series: [
      t("core-views.usage.workload.agents"),
      t("core-views.usage.workload.jobs"),
      t("core-views.usage.workload.tasks"),
    ],
    buckets: bucketsOut,
    stations: stationRows,
    notes,
  };
}

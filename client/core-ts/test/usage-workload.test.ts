import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { usageWorkloadView, workloadWindow } from "../src/views/usage-workload.ts";
import { link, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

function makeStationWorkload(
  win: { from: number; to: number; stepMs: number },
  now: number,
  opts: {
    cpus: number;
    memGb: number;
    agentMilli: number;
    jobMilli: number;
    taskMilli: number;
    peak: number;
    cpuMilli: number | null;
    cpuPeakRatio?: number;
    memGbUsed: number | null;
    memPeakRatio?: number;
    complete: boolean;
    liveTailComplete?: boolean;
    asOf?: number;
    standingCount?: number;
    hostSince?: number | null;
  },
): J {
  const effAsOf = opts.asOf ?? now;
  const memTotalKib = opts.memGb * 1024 * 1024;
  const buckets: J[] = [];
  for (let b0 = win.from; b0 < win.to; b0 += win.stepMs) {
    const b1 = Math.min(b0 + win.stepMs, win.to);
    const started = b0 < effAsOf;
    const done = started && (b1 <= effAsOf || opts.liveTailComplete === true);
    const memAvgKib = started && opts.memGbUsed !== null ? Math.round(opts.memGbUsed * 1024 * 1024) : null;
    const memPeakKib =
      started && opts.memPeakRatio !== undefined
        ? Math.round(memTotalKib * opts.memPeakRatio)
        : memAvgKib;
    const cpuPeakMilli =
      started && opts.cpuMilli !== null
        ? opts.cpuPeakRatio !== undefined
          ? Math.round(opts.cpus * 1000 * opts.cpuPeakRatio)
          : opts.cpuMilli + 1500
        : null;
    buckets.push({
      at: b0,
      end: b1,
      agentAvgMilli: started ? opts.agentMilli : 0,
      agentPeak: started && opts.agentMilli > 0 ? Math.max(1, Math.round(opts.agentMilli / 1000)) : 0,
      jobAvgMilli: started ? opts.jobMilli : 0,
      jobPeak: started && opts.jobMilli > 0 ? 1 : 0,
      taskAvgMilli: started ? opts.taskMilli : 0,
      taskPeak: started && opts.taskMilli > 0 ? 1 : 0,
      totalPeak: started ? opts.peak : 0,
      cpuAvgMilli: started ? opts.cpuMilli : null,
      cpuPeakMilli,
      cpuComplete: done && opts.complete,
      memAvgKib,
      memPeakKib,
      memComplete: done && opts.complete,
    });
  }
  return {
    from: win.from,
    to: win.to,
    stepMs: win.stepMs,
    asOf: effAsOf,
    standingCount: opts.standingCount ?? 0,
    hostSince: opts.hostSince ?? win.from - 86_400_000,
    cpus: opts.cpus,
    memTotalKib,
    buckets,
  };
}

test("usageWorkload aggregates complete multi-station buckets strictly and degrades cleanly on partial/404 stations", async () => {
  const t = setup();
  try {
    const now = t.host.nowMs();
    const win = workloadWindow(7, undefined, now, () => 0);

    t.set(workspace(), {
      id: "ws",
      name: "Acme",
      role: "owner",
      stations: [
        { id: "maple", name: "Maple", last_seen: Math.trunc(now / 1000) - 2 },
        { id: "willow", name: "Willow", last_seen: Math.trunc(now / 1000) - 3 },
      ],
      members: [{ sub: "s1", email: "me@x.com", name: "Me", role: "owner" }],
    });
    t.set(link("ws/maple"), { state: "online" });
    t.set(link("ws/willow"), { state: "online" });

    const allView = ui();
    const singleView = ui();
    t.subscribe(1, { topic: "usageWorkload", scope: "ws", days: 7 });
    t.subscribe(2, { topic: "usageWorkload", scope: "ws", days: 7, station: "ws/willow" });
    await t.readAll([[allView, 1], [singleView, 2]]);

    // 1. Both stations report complete buckets -> workspace CPU and memory sum both stations!
    t.set(
      { topic: "stationWorkload", station: "ws/maple", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 16,
        memGb: 128,
        agentMilli: 2000,
        jobMilli: 1000,
        taskMilli: 500,
        peak: 5,
        cpuMilli: 4200,
        memGbUsed: 48,
        complete: true,
        standingCount: 2,
      }),
    );
    t.set(
      { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 14,
        memGb: 64,
        agentMilli: 1000,
        jobMilli: 500,
        taskMilli: 0,
        peak: 3,
        cpuMilli: 2800,
        memGbUsed: 32,
        memPeakRatio: 0.93,
        complete: true,
      }),
    );
    await t.readAll([[allView, 1], [singleView, 2]]);

    assert.equal(allView.value.empty, false);
    assert.equal(allView.value.cpu.empty, false);
    assert.equal(allView.value.memory.empty, false);
    const closedBucket = allView.value.buckets.find((b: J) => b.at + win.stepMs <= now);
    assert.ok(closedBucket, "expected a closed bucket before now");
    assert.equal(closedBucket.agent, 3000);
    assert.equal(closedBucket.job, 1500);
    assert.equal(closedBucket.task, 500);
    assert.equal(closedBucket.cpu, 7000);
    assert.equal(closedBucket.mem, (48 + 32) * 1024 * 1024);
    assert.equal(closedBucket.peak, undefined, "workspace multi-station bucket must omit instantaneous peak");

    // Current in-progress bucket has cpuComplete=false -> workspace omits partial CPU/mem on tail bucket!
    const tailBucket = allView.value.buckets.find((b: J) => b.at < now && b.at + win.stepMs > now);
    if (tailBucket) {
      assert.equal(tailBucket.cpu, undefined);
      assert.equal(tailBucket.mem, undefined);
      assert.equal(tailBucket.agent, 3000);
    }

    // Single-station filter exposes peak, cpuPeak, memPeak, machine capacity, and >=90% RAM warning.
    assert.equal(singleView.value.station, "ws/willow");
    assert.equal(singleView.value.stationName, "Willow");
    assert.equal(singleView.value.concurrent.peakValue, "3");
    assert.equal(singleView.value.cpu.cap, 14_000);
    assert.equal(singleView.value.memory.cap, 64 * 1024 * 1024);
    const singleClosed = singleView.value.buckets.find((b: J) => b.at + win.stepMs <= now);
    assert.equal(singleClosed.peak, 3);
    assert.equal(singleClosed.cpuPeak, 4300);
    const willowRow = allView.value.stations.find((s: J) => s.id === "ws/willow");
    assert.equal(willowRow.memWarn, true);
    assert.equal(willowRow.cpuWarn, false);

    // 1b. When both stations report complete coverage up to the live edge (`liveTailComplete: true`),
    //     the current tail bucket displays summed CPU & memory instead of `—`!
    t.set(
      { topic: "stationWorkload", station: "ws/maple", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 16,
        memGb: 128,
        agentMilli: 2000,
        jobMilli: 1000,
        taskMilli: 500,
        peak: 5,
        cpuMilli: 4200,
        cpuPeakRatio: 0.92,
        memGbUsed: 48,
        complete: true,
        liveTailComplete: true,
      }),
    );
    t.set(
      { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 14,
        memGb: 64,
        agentMilli: 1000,
        jobMilli: 500,
        taskMilli: 0,
        peak: 3,
        cpuMilli: 2800,
        memGbUsed: 32,
        memPeakRatio: 0.93,
        complete: true,
        liveTailComplete: true,
      }),
    );
    await t.readAll([[allView, 1], [singleView, 2]]);
    const liveTailCovered = allView.value.buckets.find((b: J) => b.at < now && b.at + win.stepMs > now);
    if (liveTailCovered && now - liveTailCovered.at >= 15_000) {
      assert.equal(liveTailCovered.cpu, 7000, "live tail bucket sums CPU when all stations cover up to aligned asOf");
      assert.equal(liveTailCovered.mem, (48 + 32) * 1024 * 1024);
    }
    const mapleWarnRow = allView.value.stations.find((s: J) => s.id === "ws/maple");
    assert.equal(mapleWarnRow.cpuWarn, true);

    // 1c. Offline station holding a 4-hour-old snapshot triggers partial `1/2` note and suppresses live tail CPU/mem sum.
    t.set(link("ws/willow"), { state: "offline" });
    t.set(
      { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 14,
        memGb: 64,
        agentMilli: 1000,
        jobMilli: 500,
        taskMilli: 0,
        peak: 3,
        cpuMilli: 2800,
        memGbUsed: 32,
        complete: true,
        liveTailComplete: true,
        asOf: now - 4 * 3_600_000,
      }),
    );
    await t.readAll([[allView, 1], [singleView, 2]]);
    assert.ok(
      allView.value.notes.some((n: string) => n.includes("1/2")),
      `expected stale offline station to surface 1/2 note in ${JSON.stringify(allView.value.notes)}`,
    );
    const liveTailStale = allView.value.buckets.find((b: J) => b.at < now && b.at + win.stepMs > now);
    if (liveTailStale) {
      assert.equal(liveTailStale.cpu, undefined);
      assert.equal(liveTailStale.mem, undefined);
    }

    // 2. Willow is an older station returning 404 ({ unsupported: true }) -> workspace never fabricates partial CPU/mem sums,
    //    keeps concurrency from Maple, and notes `1/2 台设备有记录` without error!
    t.set(link("ws/willow"), { state: "online" });
    t.set(
      { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
      { unsupported: true },
    );
    await t.readAll([[allView, 1], [singleView, 2]]);

    assert.equal(allView.error, undefined);
    assert.equal(allView.value.cpu.empty, true);
    assert.equal(allView.value.memory.empty, true);
    assert.equal(allView.value.cpu.peakValue, "—");
    assert.equal(allView.value.memory.peakValue, "—");
    const closedAfter404 = allView.value.buckets.find((b: J) => b.at + win.stepMs <= now);
    assert.equal(closedAfter404.agent, 2000);
    assert.equal(closedAfter404.cpu, undefined);
    assert.equal(closedAfter404.mem, undefined);
    assert.ok(
      allView.value.notes.some((n: string) => n.includes("1/2")),
      `expected partial station note in ${JSON.stringify(allView.value.notes)}`,
    );
    for (const note of allView.value.notes) {
      assert.equal(note.includes("·"), false, `note must not concatenate with middle dot: ${note}`);
    }
  } finally {
    t.store.runner.shutdown();
  }
});

test("usageWorkload worst-case 30d 120-bucket single-station payload with 12x80-char station names stays strictly < 32 KiB in zh and en", () => {
  const now = 1_795_872_000_000;
  const win = workloadWindow(30, undefined, now, () => 480);
  const sources = Array.from({ length: 12 }, (_, i) => {
    const longName = `station-${String(i + 1).padStart(2, "0")}-${"x".repeat(69)}`; // 80 chars
    return {
      address: `ws/st-${i + 1}`,
      name: longName,
      online: true,
      value: {
        ok: makeStationWorkload(win, now, {
          cpus: 32,
          memGb: 128,
          agentMilli: 4200,
          jobMilli: 2100,
          taskMilli: 900,
          peak: 11,
          cpuMilli: 18_400,
          cpuPeakRatio: 0.94,
          memGbUsed: 86.4,
          memPeakRatio: 0.95,
          complete: true,
          liveTailComplete: true,
          standingCount: 3,
          hostSince: win.from + 86_400_000,
        }),
      },
    };
  });
  for (const lang of ["zh", "en"] as const) {
    setCurrent(lang);
    const out = usageWorkloadView(sources, win, "ws/st-1", now, () => 480);
    const wireBytes = Buffer.byteLength(JSON.stringify({ id: 99, value: out }), "utf8");
    assert.ok(wireBytes < 32_768, `expected ${lang} worst-case wire envelope < 32768 B, got ${wireBytes} B`);
  }
  setCurrent("zh");
});

test("workloadWindow produces 92 15m buckets on 23h spring-forward day and 100 15m buckets on 25h fall-back day", () => {
  // US Eastern 2026-03-08 (UTC-5 before 07:00Z, UTC-4 from 07:00Z)
  const springTransition = Date.UTC(2026, 2, 8, 7, 0, 0);
  const offsetSpring = (ms: number) => (ms < springTransition ? -300 : -240);
  const wSpring = workloadWindow(7, "2026-03-08", springTransition + 3_600_000, offsetSpring);
  assert.equal((wSpring.to - wSpring.from) / wSpring.stepMs, 92);

  // US Eastern 2026-11-01 (UTC-4 before 06:00Z, UTC-5 from 06:00Z)
  const fallTransition = Date.UTC(2026, 10, 1, 6, 0, 0);
  const offsetFall = (ms: number) => (ms < fallTransition ? -240 : -300);
  const wFall = workloadWindow(7, "2026-11-01", fallTransition + 3_600_000, offsetFall);
  assert.equal((wFall.to - wFall.from) / wFall.stepMs, 100);
});

// Client metrics view & store guards: legacy 20-bucket back_contact percentiles,
// non-finite/negative histogram bin entries, future dim bucket upper-bound exclusion,
// corrupt SQLite JSON tolerance on read/write, and DIM_CAP count caching.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { emptyDim, emptyMetrics, type ClientMetricsDelta, type DimMetrics, type Metrics } from "../src/client-metrics.ts";
import { initClientMetrics, putClientMetrics, readClientMetrics } from "../src/client-metrics-store.ts";
import { CLIENT_SLOT, DIM_SLOT, clientMetricsView, slotOf } from "../src/client-metrics-view.ts";

function makeSql() {
  const db = new DatabaseSync(":memory:");
  let countQueries = 0;
  const sql = {
    exec(query: string, ...params: unknown[]) {
      const trimmed = query.trim();
      if (/SELECT COUNT\(\*\)/i.test(trimmed)) countQueries++;
      if (params.length === 0 && trimmed.includes(";") && !/^\s*SELECT\b/i.test(trimmed)) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("no rows");
          },
          [Symbol.iterator]: function* () {},
        };
      }
      const stmt = db.prepare(trimmed);
      const returnsRows = /^\s*(?:SELECT|PRAGMA|WITH)\b|\bRETURNING\b/i.test(trimmed);
      const rows = returnsRows ? (stmt.all(...(params as never[])) as Record<string, unknown>[]) : (stmt.run(...(params as never[])), []);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
          return rows[0]!;
        },
        [Symbol.iterator]: function* () {
          yield* rows;
        },
      };
    },
  } as unknown as SqlStorage;
  initClientMetrics(sql);
  return { db, sql, countQueries: () => countQueries };
}

test("percentile clamps legacy 20-bucket back_contact and dim.sync bins instead of returning null", () => {
  const now = 1_799_992_800;
  // Historical 20-bucket SYNC_LATENCY layout (index 18 = 120000ms, index 19 = Infinity)
  // exceeds current 18-bucket BACK_LATENCY (bounds[16] = 30500, bounds[17] = Infinity).
  const legacyBins = new Array<number>(20).fill(0);
  legacyBins[18] = 2;
  legacyBins[19] = 1;

  const metrics: Metrics = { counts: { back_samples: 3 }, histograms: { back_contact: legacyBins } };
  const dim: DimMetrics = { samples: 0, bytes: 0, ms: 0, sync_n: 3, sync_fail: 0, sync: [...legacyBins] };
  const view = clientMetricsView(
    now,
    [{ slot: slotOf(now, CLIENT_SLOT), metrics }],
    [{ bucket: slotOf(now, DIM_SLOT), kind: "network", dim: "US · Example", metrics: dim }],
  );

  for (const range of [view.day, view.week]) {
    assert.deepEqual(range.histograms.back_contact, { samples: 3, p50: 30_501, p95: 30_501, p99: 30_501 });
    assert.equal(range.series.back_contact?.at(-1), 30_501);
    assert.equal(range.dims.network?.[0]?.sync_p95, 30_501);
  }
});

test("percentile, percentiles, and rollingHistogramSeries ignore undefined, NaN, and negative bin counts", () => {
  const now = 1_799_992_800;
  const dirtyBins = [undefined, NaN, -5, 4] as unknown as number[];
  const metrics: Metrics = { counts: {}, histograms: { first_page: dirtyBins } };
  const view = clientMetricsView(now, [{ slot: slotOf(now, CLIENT_SLOT), metrics }], []);

  assert.equal(view.day.histograms.first_page?.samples, 4);
  assert.equal(view.day.histograms.first_page?.p50, 75);
  assert.equal(view.day.histograms.first_page?.p95, 98);
  assert.equal(view.day.series.first_page?.at(-1), 98);
});

test("aggregateDims excludes future 6-hour buckets symmetrically with sample range windows", () => {
  const now = 1_799_992_800;
  const currentBucket = slotOf(now, DIM_SLOT);
  const futureBucket = currentBucket + DIM_SLOT;
  const view = clientMetricsView(
    now,
    [],
    [
      { bucket: currentBucket, kind: "platform", dim: "web", metrics: { samples: 2, bytes: 0, ms: 0 } },
      { bucket: futureBucket, kind: "platform", dim: "ios", metrics: { samples: 9, bytes: 0, ms: 0 } },
    ],
  );

  for (const range of [view.day, view.week]) {
    assert.deepEqual(range.dims.platform, [{ name: "web", samples: 2 }]);
  }
});

test("readClientMetrics and putClientMetrics tolerate corrupt stored JSON rows without crashing", () => {
  const { db, sql } = makeSql();
  try {
    const now = 1_799_992_800;
    const curSlot = slotOf(now, CLIENT_SLOT);
    const prevSlot = curSlot - CLIENT_SLOT;
    const curBucket = slotOf(now, DIM_SLOT);
    const prevBucket = curBucket - DIM_SLOT;

    // Seed one valid slot/dim and corrupt rows in both tables.
    const goodDelta: ClientMetricsDelta = {
      metrics: { counts: { hangs: 3 }, histograms: { first_page: [0, 2] } },
      dims: [{ kind: "platform", dim: "web", samples: 2, bytes: 0, ms: 0 }],
    };
    putClientMetrics(sql, goodDelta, prevSlot);
    db.prepare("INSERT OR REPLACE INTO client_metrics_slots (slot, data) VALUES (?, ?)").run(curSlot, "{corrupt-json");
    db.prepare("INSERT OR REPLACE INTO client_metrics_dims (bucket, kind, dim, data) VALUES (?, ?, ?, ?)").run(
      prevBucket,
      "platform",
      "macos",
      '{"broken":true}',
    );
    db.prepare("INSERT OR REPLACE INTO client_metrics_dims (bucket, kind, dim, data) VALUES (?, ?, ?, ?)").run(
      curBucket,
      "platform",
      "ios",
      "{corrupt-dim",
    );

    // readClientMetrics must skip corrupt rows and return healthy rows cleanly.
    const beforeHeal = readClientMetrics(sql, now);
    assert.equal(beforeHeal.day.counts.hangs, 3);
    assert.deepEqual(beforeHeal.day.dims.platform, [{ name: "web", samples: 2 }]);

    // putClientMetrics on the corrupt slot and corrupt dim must self-heal instead of throwing.
    putClientMetrics(
      sql,
      {
        metrics: { counts: { hangs: 5 }, histograms: {} },
        dims: [{ kind: "platform", dim: "ios", samples: 4, bytes: 0, ms: 0 }],
      },
      now,
    );
    const afterHeal = readClientMetrics(sql, now);
    assert.equal(afterHeal.day.counts.hangs, 8);
    assert.deepEqual(afterHeal.day.dims.platform, [
      { name: "ios", samples: 4 },
      { name: "web", samples: 2 },
    ]);
  } finally {
    db.close();
  }
});

test("putClientMetrics caches DIM_CAP count once full so overflow dims do not repeat COUNT(*) queries", () => {
  const { db, sql, countQueries } = makeSql();
  try {
    const now = 1_799_992_800;
    // Fill bucket to DIM_CAP (128) in first batch.
    const initial = Array.from({ length: 128 }, (_, i) => ({
      kind: "version" as const,
      dim: `v-${i}`,
      ...emptyDim(),
      samples: 1,
    }));
    putClientMetrics(sql, { metrics: emptyMetrics(), dims: initial }, now);
    const before = countQueries();

    // Second batch sends 7 unseen overflow dims into an already-full bucket.
    const overflow = Array.from({ length: 7 }, (_, i) => ({
      kind: "version" as const,
      dim: `overflow-${i}`,
      ...emptyDim(),
      samples: 1,
    }));
    putClientMetrics(sql, { metrics: emptyMetrics(), dims: overflow }, now);
    assert.equal(countQueries() - before, 1, "COUNT(*) should run at most once per dimension kind per batch when already at DIM_CAP");

    const view = readClientMetrics(sql, now);
    const totalSamples = (view.day.dims.version ?? []).reduce((sum, r) => sum + r.samples, 0);
    assert.equal(totalSamples, 135);
  } finally {
    db.close();
  }
});

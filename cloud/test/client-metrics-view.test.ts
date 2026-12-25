import assert from "node:assert/strict";
import test from "node:test";
import { extractClientMetrics } from "../src/client-metrics.ts";
import { clientMetricsView } from "../src/client-metrics-view.ts";

test("wake reconnect percentiles stay within the accepted window without shortening other sync buckets", () => {
  const spans = [30_001, 30_500, 30_501].map((ms) => ({
    name: "station.back",
    attributes: [{ key: "stillfail.back.opened_ms", value: { intValue: String(ms) } }],
  }));
  spans.push({ name: "app.first_page_ready", attributes: [{ key: "stillfail.duration_ms", value: { intValue: "30250" } }] });
  const { metrics, dims } = extractClientMetrics([{ scopeSpans: [{ spans }] }], null)!;
  const now = 1_799_992_800;
  const view = clientMetricsView(now, [{ slot: now, metrics }], dims.map(({ kind, dim, ...row }) => ({ bucket: now, kind, dim, metrics: row })));

  for (const range of [view.day, view.week]) {
    assert.deepEqual(range.histograms.back_contact, { samples: 2, p50: 30_250, p95: 30_475, p99: 30_495 });
    assert.equal(range.series.back_contact?.at(-1), 30_475);
    assert.equal(range.dims.network?.[0]?.sync_p95, 30_475);
    assert.equal(range.histograms.first_page_ready?.p95, 44_250);
  }
});

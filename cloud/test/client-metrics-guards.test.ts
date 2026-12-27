import assert from "node:assert/strict";
import test from "node:test";
import { extractClientMetrics } from "../src/client-metrics.ts";
import { clientMetricsView } from "../src/client-metrics-view.ts";

const attrs = (values: Record<string, string | number | boolean>) =>
  Object.entries(values).map(([key, v]) => ({
    key,
    value: typeof v === "boolean" ? { boolValue: v } : typeof v === "number" ? { intValue: String(v) } : { stringValue: v },
  }));

const span = (
  name: string,
  fields: Record<string, string | number | boolean> = {},
  ms: number | null = 80,
  code = 1,
) => ({
  name,
  traceId: "example-trace",
  spanId: "example-span",
  ...(ms === null
    ? {}
    : {
        startTimeUnixNano: "1796000000000000001",
        endTimeUnixNano: String(1796000000000000001n + BigInt(ms) * 1_000_000n),
      }),
  attributes: attrs(Object.fromEntries(Object.entries(fields).map(([k, v]) => [`stillfail.${k}`, v]))),
  status: { code },
});

const resources = (spans: ReturnType<typeof span>[]) => [
  {
    resource: { attributes: attrs({ "service.name": "stillfail-web", "service.version": "1.2.3" }) },
    scopeSpans: [{ spans }],
  },
];

test("rejected ui.interaction and ui.chat_open spans never leak counts into other spans in the same batch", () => {
  const rejected = [
    span("ui.interaction", { cut: true, duration_ms: 4_000_000 }, 80),
    span("ui.interaction", { cut: true }, null),
    span("ui.chat_open", { fresh_at_open: true }, null),
    span("ui.chat_open", { fresh_at_open: false, duration_ms: 4_000_000 }, 80),
  ];

  // Alone, rejected spans produce no metrics delta.
  assert.equal(extractClientMetrics(resources(rejected), null), null);

  // Batched with a valid span, rejected spans must not leak interaction_cut / chat_open_fresh / chat_open_stale.
  const delta = extractClientMetrics(resources([...rejected, span("mesh.route")]), null)!;
  assert.deepEqual(delta.metrics.counts, { route_samples: 1 });
  assert.deepEqual(delta.metrics.histograms, {});
  assert.equal(delta.dims.find((d) => d.kind === "platform")?.samples, 1);
  assert.equal(delta.dims.find((d) => d.kind === "version")?.samples, 1);

  // Boundary duration (exactly 3_600_000 ms) stays accepted with its counters and histograms.
  const atBoundary = extractClientMetrics(resources([
    span("ui.interaction", { cut: true, duration_ms: 3_600_000 }, 80),
    span("ui.chat_open", { fresh_at_open: true, duration_ms: 3_600_000 }, 80),
  ]), null)!;
  assert.equal(atBoundary.metrics.counts.interaction_cut, 1);
  assert.equal(atBoundary.metrics.counts.chat_open_fresh, 1);
  assert.equal(atBoundary.metrics.histograms.interaction?.reduce((a, b) => a + b, 0), 1);
  assert.equal(atBoundary.metrics.histograms.chat_open?.reduce((a, b) => a + b, 0), 1);
});

test("clock-jump durations above MAX_CLOCK_JUMP_MS are excluded from first_page, chat_open, chat_send, and mesh_connect histograms", () => {
  const delta = extractClientMetrics(resources([
    span("app.first_page", { duration_ms: 50 }),
    span("app.first_page", { duration_ms: 4_000_000 }),
    span("app.first_page", { duration_ms: 4_000_000, expired: true }),
    span("ui.chat_open", { duration_ms: 80, fresh_at_open: true }),
    span("ui.chat_open", { duration_ms: 4_000_000, fresh_at_open: false }),
    span("chat.send.e2e", { outcome: "live", first_live_ms: 120 }),
    span("chat.send.e2e", { outcome: "live", first_live_ms: 4_000_000 }),
    span("mesh.connect", { hedged: true }, 80, 1),
    span("mesh.connect", { rebound: true }, 4_000_000, 1),
  ]), null)!;

  assert.equal(delta.metrics.counts.first_page_ready_count, 1);
  assert.equal(delta.metrics.counts.first_page_expired, undefined);
  assert.equal(delta.metrics.counts.chat_open_fresh, 1);
  assert.equal(delta.metrics.counts.chat_open_stale, undefined);
  // Delivery and connect attempt counters still include the completed spans; only the jumped timings are dropped.
  assert.equal(delta.metrics.counts.send_live, 2);
  assert.equal(delta.metrics.counts.connect_attempts, 2);
  assert.equal(delta.metrics.counts.hedged, 1);
  assert.equal(delta.metrics.counts.rebound, 1);

  const now = 1_799_992_800;
  const view = clientMetricsView(
    now,
    [{ slot: now, metrics: delta.metrics }],
    delta.dims.map(({ kind, dim, ...row }) => ({ bucket: now, kind, dim, metrics: row })),
  );

  for (const range of [view.day, view.week]) {
    assert.equal(range.histograms.first_page?.samples, 1);
    assert.ok((range.histograms.first_page?.p95 ?? Infinity) <= 50);
    assert.equal(range.histograms.first_page_ready?.samples, 1);
    assert.equal(range.histograms.chat_open?.samples, 1);
    assert.ok((range.histograms.chat_open?.p95 ?? Infinity) <= 100);
    assert.equal(range.histograms.chat_send?.samples, 1);
    assert.ok((range.histograms.chat_send?.p95 ?? Infinity) <= 150);
    assert.equal(range.histograms.mesh_connect?.samples, 1);
    assert.ok((range.histograms.mesh_connect?.p95 ?? Infinity) <= 100);
  }
});

test("cancelled ui.chat_open and ui.interaction still count without a valid duration", () => {
  const delta = extractClientMetrics(resources([
    span("ui.chat_open", { cancelled: true }, null),
    span("ui.interaction", { cancelled: true }, null),
  ]), null)!;

  assert.deepEqual(delta.metrics.counts, {
    chat_open_cancelled: 1,
    interaction_cancelled: 1,
  });
  assert.deepEqual(delta.metrics.histograms, {});
  assert.equal(delta.dims.find((d) => d.kind === "platform")?.samples, 2);
});

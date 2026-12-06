import assert from "node:assert/strict";
import test from "node:test";
import { extractClientMetrics, type ClientMetricsDelta } from "../src/client-metrics.ts";
import { CLIENT_KEEP, CLIENT_SLOT, slotOf, type ClientMetricsView } from "../src/client-metrics-view.ts";
import { HUB_METRICS, type HubLoad } from "../src/hub-load.ts";
import { hubSlot } from "../src/hub-load-view.ts";
import { harness } from "./harness.ts";

const attrs = (values: Record<string, string | number | boolean>) => Object.entries(values).map(([key, v]) => ({
  key, value: typeof v === "boolean" ? { boolValue: v } : typeof v === "number" ? { intValue: String(v) } : { stringValue: v },
}));
const span = (name: string, fields: Record<string, string | number | boolean> = {}, code?: number, ms = 80) => ({
  name, traceId: "example-trace", spanId: "example-span",
  startTimeUnixNano: "1796000000000000001", endTimeUnixNano: String(1796000000000000001n + BigInt(ms) * 1_000_000n),
  attributes: attrs(Object.fromEntries(Object.entries(fields).map(([k, v]) => [`stillfail.${k}`, v]))),
  status: { code },
});
const resources = (spans: ReturnType<typeof span>[], fields: Record<string, string> = {}) => [{
  resource: { attributes: attrs({ "service.name": "stillfail-web", "service.version": "1.2.3", ...fields }) },
  scopeSpans: [{ spans }],
}];

test("extraction counts reported events and takes latency only from successful samples", () => {
  const delta = extractClientMetrics(resources([
    span("app.first_page", { duration_ms: 55 }),
    span("app.first_page_ready", { duration_ms: 800 }),
    span("ui.chat_open", {}, 1, 140),
    span("ui.hang_summary", { stalls: 2, hangs: 7, moved_over_8: 4, gpu_dropped: 3, max_ms: 58, gpu_max_ms: 90, frames: 200 }),
    span("ui.hang_summary", { stalls: 1, hangs: 4, max_ms: 48, gpu_max_ms: 110 }),
    span("bar.switch", { duration_ms: 249 }),
    span("bar.switch", { duration_ms: 250 }),
    span("bar.switch", { duration_ms: 4, failed: true }),
    span("bar.switch", { duration_ms: 4, cut: true }),
    span("chat.send.e2e", { outcome: "live", first_live_ms: 370 }),
    span("chat.send.e2e", { outcome: "failed", first_live_ms: 2000 }),
    span("chat.send.e2e", { outcome: "timeout", first_live_ms: 4000 }),
    span("chat.send.e2e", { outcome: "superseded" }),
    span("mesh.connect", { hedged: true }, 1, 90),
    span("mesh.connect", { rebound: true }, 2, 800),
    span("mesh.route"),
    span("station.connect"),
    span("station.reconnect"),
    span("station.reconnect"),
  ]), undefined)!;
  assert.deepEqual(delta.metrics.counts, {
    hang_windows: 2, stalls: 3, hangs: 11, moved_over_8: 4, gpu_dropped: 3, max_ms: 58, gpu_max_ms: 110,
    bar_slow: 1, bar_failed: 1, bar_cut: 1, send_live: 1, send_failed: 1, send_timeout: 1, send_superseded: 1,
    connect_attempts: 2, connect_failures: 1, hedged: 1, rebound: 1, route_samples: 1, station_samples: 1, station_reconnects: 2,
  });
  assert.deepEqual(delta.metrics.histograms, {
    first_page: [0, 0, 0, 1], chat_open: [0, 0, 0, 0, 1],
    chat_send: [0, 0, 0, 0, 0, 0, 1], mesh_connect: [0, 0, 0, 1],
  });
  assert.equal(extractClientMetrics(resources([span("app.first_page_ready"), span("bar.switch", { duration_ms: 40 })]), null), null);
});

test("extraction allowlists dimensions, takes only the Worker's carrier, and drops identifiers and text", () => {
  const fields = { "os.type": "win32", "service.version": "lin@example.com", "stillfail.net.country": "ZZ", "stillfail.net.org": "Fake ISP" };
  const data = resources([
    span("mesh.speed", { via: "direct", bytes: 300_000, ms: 100, account: "example-account", session: "example-session" }),
    span("mesh.speed", { via: "relay-a.example.com", bytes: 10_000, ms: 25, bps: 400_000, station: "example-station" }),
    span("mesh.speed", { via: "lin@example.com", bps: 70_000 }),
    span("client.error", { source: "native_crash", message: "example-message" }),
    span("client.error", { source: "example-secret" }),
  ], fields);
  const delta = extractClientMetrics(data, { country: "CN", asOrganization: "Example Mobile", city: "Example City", region: "Example Region" })!;
  assert.equal(delta.metrics.counts.direct_samples, 1);
  assert.equal(delta.metrics.counts.direct_bytes, 300_000);
  assert.equal(delta.metrics.counts.relay_samples, 1);
  assert.equal(delta.metrics.counts.relay_ms, 25);
  const rows = Object.fromEntries(delta.dims.map(({ kind, dim, samples }) => [`${kind}:${dim}`, samples]));
  assert.deepEqual(rows, {
    "via:direct": 1, "via:relay-a.example.com": 1, "via:unknown": 1,
    "network:CN · Example Mobile": 3, "platform:windows": 5, "version:unknown": 5,
    "error_source:native_crash": 1, "error_source:other": 1,
  });
  assert.match(JSON.stringify(extractClientMetrics(data, undefined)), /"dim":"unknown"/);
  assert.deepEqual(extractClientMetrics(data, undefined)!.dims.filter((row) => row.kind === "network").map((row) => row.dim), ["unknown"]);
  for (const text of ["lin@example.com", "example-account", "example-session", "example-station", "example-trace", "example-span",
    "example-message", "example-secret", "Fake ISP", "Example City", "Example Region"]) {
    assert.equal(JSON.stringify(delta).includes(text), false, text);
  }
});

type Harness = Awaited<ReturnType<typeof harness>>;
type LoadObject = {
  recordClientMetrics(delta: ClientMetricsDelta): Promise<void>;
  clientMetricsView(): Promise<ClientMetricsView>;
  clientMetricsRows(): Promise<{ slots: unknown[]; dims: unknown[] }>;
  relayLoadDue(): Promise<{ kind: string; due: number }[]>;
  recordHubLoad(load: HubLoad): Promise<void>;
  hubAlarmAt(): Promise<number | null>;
  runHubAlarm(): Promise<void>;
};
const object = async (h: Harness): Promise<LoadObject> => h.object("RELAY_LOAD", "primary");
async function later(h: Harness, seconds: number): Promise<number> {
  const response = await h.fetch("/__test/later", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { now: number }).now;
}

test("SQLite merges histograms, caps dimensions on read, and prunes idle data after eight days", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const now = h.now();
  const first = extractClientMetrics(resources([
    ...Array.from({ length: 15 }, (_, i) => span("mesh.speed", { via: `relay-${i}.example.com`, bps: 250_000 })),
    ...Array.from({ length: 19 }, () => span("app.first_page", { duration_ms: 32 })),
    span("ui.hang_summary", { max_ms: 420, hangs: 8 }),
  ]), null)!;
  await db.recordClientMetrics(first);
  assert.equal((await db.clientMetricsRows()).slots.length, 1);
  assert.equal((await db.clientMetricsView()).day.dims.via?.length, 13);
  const second = extractClientMetrics(resources([
    ...Array.from({ length: 6 }, () => span("mesh.speed", { via: "relay-14.example.com", bps: 5_000_000 })),
    span("app.first_page", { duration_ms: 22_000 }),
    span("ui.hang_summary", { max_ms: 120, hangs: 4 }),
  ]), null)!;
  const next = await later(h, CLIENT_SLOT);
  await db.recordClientMetrics(second);
  const view = await db.clientMetricsView();
  assert.equal(view.day.step, 600);
  assert.equal(view.week.step, 3600);
  assert.equal(view.day.series.first_page?.length, 144);
  assert.equal(view.week.series.first_page?.length, 168);
  assert.deepEqual(view.week.histograms.first_page, { samples: 20, p50: 33, p95: 33 });
  assert.equal(view.week.counts.max_ms, 420);
  assert.equal(view.week.counts.hangs, 12);
  assert.equal(view.day.series.first_page?.at(-1), 20_001);
  assert.deepEqual(view.week.histograms.mesh_speed, { samples: 21, p50: 250_000, p95: 5_000_000 });
  assert.equal(view.day.series.mesh_speed?.at(-1), 5_000_000);
  assert.equal(view.week.series.mesh_speed?.at(-1), 250_000);
  assert.deepEqual(view.week.dims.via?.[0], { name: "relay-14.example.com", samples: 7, bytes: 0, ms: 0, p50: 5_000_000 });
  assert.equal(view.week.dims.via?.at(-1)?.samples, 3);
  await later(h, now + CLIENT_KEEP + CLIENT_SLOT - next);
  await db.runHubAlarm();
  const pruned = await db.clientMetricsRows();
  assert.equal(pruned.slots.length, 0);
  assert.equal(pruned.dims.length, 0);
  assert.equal((await db.clientMetricsView()).week.empty, true);
});

test("the shared alarm sends client and Hub updates only at their own deadlines", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const login = await h.login("alice");
  const wsResponse = await h.fetchAdmin("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${login.access_token}` },
  });
  assert.equal(wsResponse.status, 101);
  const ws = wsResponse.webSocket!;
  ws.accept();
  const notifications: string[][] = [];
  ws.addEventListener("message", ({ data }) => {
    if (data === "pong") return;
    const event = JSON.parse(String(data));
    if (event.type === "admin") notifications.push(event.lists);
  });
  const db = await object(h);
  const start = await later(h, slotOf(h.now(), CLIENT_SLOT) + 601 - h.now());
  const hub = {
    ...Object.fromEntries(HUB_METRICS.map((key) => [key, 0])),
    hub_id: "hub-test", time: start, nats_connected: true,
  } as HubLoad;
  const delta = extractClientMetrics(resources([span("app.first_page")]), null)!;
  await db.recordHubLoad(hub);
  const hubDue = hubSlot(start) + 60;
  const written = await later(h, hubDue - start + 1);
  await db.recordClientMetrics(delta);
  await db.recordClientMetrics(delta);
  const clientDue = hubDue + 60;
  assert.deepEqual(await db.relayLoadDue(), [{ kind: "hub/load", due: hubDue }, { kind: "client-metrics", due: clientDue }]);
  assert.equal(await db.hubAlarmAt(), hubDue * 1000);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.deepEqual(notifications, [["hub/load"]]);
  assert.equal(await db.hubAlarmAt(), clientDue * 1000);

  await later(h, clientDue - written);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.deepEqual(notifications, [["hub/load"], ["client-metrics"]]);
  const stale = start + 301;
  assert.equal(await db.hubAlarmAt(), stale * 1000);

  await later(h, stale - clientDue);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.deepEqual(notifications, [["hub/load"], ["client-metrics"], ["hub/load"]]);
});

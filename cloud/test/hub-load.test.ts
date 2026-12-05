import assert from "node:assert/strict";
import test from "node:test";
import { hubReportTokenHash, HUB_METRICS, type HubLoad } from "../src/hub-load.ts";
import { HUB_DAY, hubLoadView, type HubLoadView } from "../src/hub-load-view.ts";
import type { AdminHubConfig, AdminHubReportToken } from "../src/types.ts";
import { harness } from "./harness.ts";

const midnight = Date.UTC(2026, 10, 20) / 1000;
const now = midnight + 180;

function sample(hub_id: string, time: number, data: Partial<HubLoad> = {}, at = time) {
  const zeros = Object.fromEntries(HUB_METRICS.map((key) => [key, 0])) as Record<(typeof HUB_METRICS)[number], number>;
  return { at, load: { ...zeros, hub_id, time, nats_connected: true, ...data } };
}

test("Hub load uses each pod's clock, sums fresh pods, and handles resets and UTC midnight", () => {
  const a = "hub-a", b = "hub-b";
  const view = hubLoadView([
    sample(a, midnight + 30, { bytes_in: 610, bytes_out: 1300, streams_opened: 8, messages_routed: 12, streams_rst: 3, outbox_overflows: 2 }),
    sample(a, midnight - 30, { bytes_in: 10, bytes_out: 100, streams_opened: 2, messages_routed: 3, streams_rst: 2, outbox_overflows: 2 }, midnight + 3),
    sample(a, midnight + 90, { bytes_in: 120, bytes_out: 600, streams_opened: 3, messages_routed: 3, streams_rst: 2, outbox_overflows: 1, active_stations: 4, active_clients: 5, active_streams: 7, active_workspaces: 2, active_wakers: 3, streams_mdata_fanned: 6 }, midnight + 150),
    sample(b, midnight + 60, { active_stations: 6, bytes_out: 55 }),
    sample(b, midnight + 120, { nats_connected: false, active_stations: 8, bytes_out: 355 }),
    sample("hub-stale", now - 301, { active_stations: 10 }),
    sample("hub-gone", now - HUB_DAY - 1, { active_stations: 16 }),
  ], now);

  assert.equal(view.at, midnight + 120);
  assert.deepEqual(view.pods.map((pod) => [pod.id, pod.online, pod.nats_connected]), [
    [a, true, true], [b, false, false], ["hub-stale", false, true],
  ]);
  assert.deepEqual(view.pods[0]?.now, { bytes_in: 6, bytes_out: 15, streams_opened: 4.5, streams_rst: 1.5, outbox_overflows: 0.5 });
  assert.deepEqual(view.now, {
    pods_online: 1, pods_total: 3, active_stations: 12, active_clients: 5, active_streams: 7, active_workspaces: 2,
    active_wakers: 3, bytes_in: 6, bytes_out: 20, streams_opened: 4.5, streams_mdata_fanned: 3, streams_rst: 1.5, outbox_overflows: 0.5,
  });
  assert.deepEqual(view.today, { bytes_in: 720, bytes_out: 2100, streams_opened: 9, messages_routed: 12, streams_rst: 3, outbox_overflows: 1 });
  for (const [series, step, count] of [[view.day, 300, 288], [view.week, 3600, 168]] as const) {
    assert.equal(series.start + step * (count - 1), midnight);
    assert.equal(series.step, step);
    assert.equal(series.bytes_out.length, count);
    assert.equal(series.bytes_out[0], null);
    assert.equal(series.active_stations.at(-1), 12);
    assert.equal(series.active_clients.at(-1), 5);
    assert.equal(series.active_streams.at(-1), 7);
    assert.equal(series.bytes_out.at(-1), 18);
    assert.equal(series.errors.at(-1), 2);
  }
});

test("Hub load leaves gaps in rate charts and retains the last gauge for a bucket", () => {
  const view = hubLoadView([
    sample("quiet", now - 601, { bytes_in: 100 }),
    sample("quiet", now, { bytes_in: 1000, active_clients: 4 }),
    sample("steady", now - 240, { bytes_out: 10 }),
    sample("steady", now - 120, { bytes_out: 1210, active_clients: 3 }),
    sample("steady", now - 60, { bytes_out: 1210, active_clients: 2 }),
  ], now);
  assert.equal(view.pods[0]?.now, null);
  assert.equal(view.today.bytes_in, 900);
  assert.equal(view.day.bytes_in.at(-1), 0);
  assert.equal(view.day.bytes_out.at(-2), 10);
  assert.equal(view.day.bytes_out.at(-1), 5);
  assert.equal(view.day.active_clients.at(-1), 6);
  assert.equal(hubLoadView([sample("quiet", now - 601), sample("quiet", now)], now).week.bytes_in.at(-1), null);
  const edge = hubLoadView([sample("quiet", now - 600), sample("quiet", now, { bytes_in: 600 })], now);
  assert.equal(edge.day.bytes_in.at(-1), 1);
  assert.equal(edge.now.bytes_in, 1);
});

test("Hub report ingress requires the current token and only admins can read or rotate it", async (t) => {
  const h = await harness();
  t.after(() => h.mf.dispose());
  const admin = h.as(await h.login("alice"), "admin");
  const other = h.as(await h.login("bob"), "admin");
  const path = "/v1/admin/hub";
  const rotate = () => admin("POST", path + "/rotate-report-token");
  const load = { hub_id: "hub-a", time: h.now(), nats_connected: true };
  const post = (token: string | null, body: string) => h.fetch("/v1/hub/load", {
    method: "POST", body,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const directory = await h.object("DIRECTORY", "primary");
  const read = async () => await (await admin("GET", path)).json() as AdminHubConfig;
  assert.equal(await directory.verifyHubReportToken("0".repeat(64)), false);
  assert.equal((await post(null, "{}")).status, 403);
  assert.equal((await post("mhrep_invalid", JSON.stringify(load))).status, 403);
  assert.equal((await other("POST", path + "/rotate-report-token")).status, 404);
  assert.equal((await other("GET", path + "/load")).status, 404);
  const unconfigured = await read();
  assert.equal(unconfigured.report_token_configured, false);
  assert.equal(unconfigured.report_token_prefix, null);
  assert.equal(unconfigured.report_token_at, null);
  const empty = await (await admin("GET", path + "/load")).json() as HubLoadView;
  assert.equal(empty.at, null);

  const response = await rotate();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const first = await response.json() as AdminHubReportToken;
  assert.match(first.report_token, /^mhrep_[A-Za-z0-9_-]{43}$/);
  assert.equal(first.report_url, h.origin + "/v1/hub/load");
  assert.ok(first.report_token.startsWith(first.report_token_prefix));
  assert.equal(first.report_token_at, h.now());
  assert.equal(await directory.verifyHubReportToken(await hubReportTokenHash(first.report_token)), true);
  assert.equal(await directory.verifyHubReportToken(first.report_token), false);
  assert.equal(await directory.verifyHubReportToken("é".repeat(64)), false);
  const configured = await read();
  assert.equal(configured.report_token_configured, true);
  assert.equal(configured.report_token_prefix, first.report_token_prefix);
  assert.equal(configured.report_token_at, first.report_token_at);
  assert.equal(configured.report_url, first.report_url);
  assert.equal("report_token" in configured, false);
  assert.equal("report_token_hash" in configured, false);
  assert.equal(configured.key_id, unconfigured.key_id);

  for (const input of [
    [], null, { ...load, hub_id: "bad/pod" }, { ...load, hub_id: "a".repeat(129) },
    { ...load, time: 0.5 }, { ...load, time: "1" }, { ...load, nats_connected: 1 }, { ...load, nats_connected: undefined },
    { ...load, bytes_in: -1 }, { ...load, bytes_in: null }, { ...load, bytes_in: 1.25 }, { ...load, streams_opened: "1" },
  ]) {
    assert.equal((await post(first.report_token, JSON.stringify(input))).status, 400, JSON.stringify(input));
  }
  assert.equal((await post(first.report_token, "{")).status, 400);
  assert.equal((await post(first.report_token, JSON.stringify({ ...load, padding: "é".repeat(32 * 1024) }))).status, 413);
  const maxSized = JSON.stringify(load).padEnd(64 * 1024);
  assert.equal((await post(first.report_token, maxSized)).status, 200);
  assert.equal((await post(first.report_token, maxSized + " ")).status, 413);

  const second = await (await rotate()).json() as AdminHubReportToken;
  assert.notEqual(second.report_token, first.report_token);
  assert.equal((await post(first.report_token, JSON.stringify(load))).status, 403);
  assert.equal((await post(second.report_token, JSON.stringify({ ...load, hub_id: "hub-b", active_clients: 4 }))).status, 200);
  const view = await (await admin("GET", path + "/load")).json() as HubLoadView;
  assert.equal(view.at, load.time);
  assert.deepEqual(view.pods.map((p) => [p.id, p.active_clients]), [["hub-a", 0], ["hub-b", 4]]);
  assert.equal(view.now.pods_online, 2);
  assert.equal(view.day.active_clients.at(-1), 4);
  assert.equal(view.week.active_clients.at(-1), 4);
  assert.equal(JSON.stringify(await (await admin("GET", "/v1/admin/audit")).json()).includes(second.report_token), false);
});

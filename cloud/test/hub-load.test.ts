import assert from "node:assert/strict";
import test from "node:test";
import { hubReportTokenHash, HUB_METRICS, type HubLoad } from "../src/hub-load.ts";
import { HUB_DAY, hubMidnight, hubSlot, type HubLoadView } from "../src/hub-load-view.ts";
import type { AdminHubConfig, AdminHubReportToken } from "../src/types.ts";
import { harness } from "./harness.ts";

function loadOf(hub_id: string, time: number, data: Partial<HubLoad> = {}): HubLoad {
  const zeros = Object.fromEntries(HUB_METRICS.map((key) => [key, 0])) as Record<(typeof HUB_METRICS)[number], number>;
  return { ...zeros, hub_id, time, nats_connected: true, ...data };
}

type Harness = Awaited<ReturnType<typeof harness>>;
type LoadObject = {
  recordHubLoad(load: HubLoad): Promise<void>;
  hubView(): Promise<HubLoadView>;
  hubRows(): Promise<{ pods: number; slots: number }>;
  hubAlarmAt(): Promise<number | null>;
  runHubAlarm(): Promise<void>;
};
const object = async (h: Harness): Promise<LoadObject> => h.object("RELAY_LOAD", "primary");
const at = (series: HubLoadView["day"], time: number) => Math.floor((time - series.start) / series.step);

async function later(h: Harness, seconds: number) {
  const answer = await h.fetch("/__test/later", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }),
  });
  assert.equal(answer.status, 200);
  return (await answer.json() as { now: number }).now;
}

test("Five-second reports share one row per pod and minute and duplicates or late samples leave totals intact", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const start = hubSlot(h.now()) - 180;
  const step = 5;
  for (const id of ["hub-c", "hub-b", "hub-a"]) {
    for (let elapsed = 0; elapsed < 180; elapsed += step) {
      await db.recordHubLoad(loadOf(id, start + elapsed, {
        active_stations: 1, active_clients: 2, active_streams: 3, active_wakers: 1,
        active_workspaces: 2, bytes_out: elapsed * 100, streams_opened: elapsed,
        nats_connected: id !== "hub-b",
      }));
    }
  }
  const last = start + 175;
  await db.recordHubLoad(loadOf("hub-a", last, { active_stations: 50 }));
  await db.recordHubLoad(loadOf("hub-a", last - 1, { active_stations: 40 }));
  const view = await db.hubView();
  const rows = await db.hubRows();
  assert.deepEqual([rows.pods, rows.slots], [3, 9]);
  assert.equal(view.at, last);
  assert.deepEqual(view.pods.map((p) => [p.id, p.online, p.active_stations]), [
    ["hub-a", true, 1], ["hub-c", true, 1], ["hub-b", false, 1],
  ]);
  assert.deepEqual({ ...view.now }, {
    pods_online: 2, pods_total: 3, active_stations: 3, active_clients: 6, active_streams: 9, active_workspaces: 6,
    active_wakers: 3, bytes_in: 0, bytes_out: 300, streams_opened: 180, streams_mdata_fanned: 0, streams_rst: 0, outbox_overflows: 0,
  });
  assert.equal(view.today.bytes_out, 52_500);
  assert.equal(view.day.step, 600);
  assert.equal(view.day.bytes_out.length, 144);
  assert.equal(view.week.step, 3600);
  assert.equal(view.week.bytes_out.length, 168);
  assert.equal(view.day.bytes_out[at(view.day, last)], 300);
  assert.equal(view.week.active_clients[at(view.week, last)], 6);
  assert.equal(view.week.bytes_out[0], null);

  await later(h, 8 * HUB_DAY + 60);
  await db.runHubAlarm();
  const pruned = await db.hubRows();
  assert.deepEqual([pruned.pods, pruned.slots], [0, 0]);
  assert.equal((await db.hubView()).at, null);
});

test("Hub history combines pod rates on shared minutes before averaging the hour", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const start = Math.floor(h.now() / 3600) * 3600 - 4 * 3600;
  const report = async (id: string, begin: number, end: number, step: number, inactiveAtEnd = false) => {
    for (let time = begin; time <= end; time += step) {
      await db.recordHubLoad(loadOf(id, time, {
        active_stations: inactiveAtEnd && time === end ? 0 : 1, bytes_out: 100 * (time - begin),
      }));
    }
  };
  // One pod stops halfway through the hour and the other takes over.
  await report("roll-a", start, start + 1800, 300, true);
  await report("roll-b", start + 1800, start + 3600, 300, true);
  const concurrent = start + 3600;
  await report("both-a", concurrent, concurrent + 3600, 300, true);
  await report("both-b", concurrent, concurrent + 3600, 300, true);
  const sameMinute = start + 7200;
  await report("half-a", sameMinute, sameMinute + 30, 30, true);
  await report("half-b", sameMinute + 30, sameMinute + 60, 30, true);
  const sharedHalf = start + 10800;
  await report("overlap-a", sharedHalf, sharedHalf + 30, 30);
  await report("overlap-b", sharedHalf, sharedHalf + 30, 30);

  const { week } = await db.hubView();
  assert.equal(week.active_stations[at(week, start)], 1);
  assert.equal(week.bytes_out[at(week, start)], 100);
  assert.equal(week.active_stations[at(week, concurrent)], 2);
  assert.equal(week.bytes_out[at(week, concurrent)], 200);
  assert.equal(week.bytes_out[at(week, sameMinute)], 100);
  // Two half-minute intervals that coincide cover 30 seconds in total.
  assert.equal(week.bytes_out[at(week, sharedHalf)], 200);
});

test("Any counter reset restarts the whole sample, while a gap over 600 seconds contributes no deltas", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const now = h.now();
  await db.recordHubLoad(loadOf("restarted", now - 60, { streams_opened: 20, bytes_out: 100, messages_routed: 9 }));
  await db.recordHubLoad(loadOf("restarted", now, { streams_opened: 1, bytes_out: 150, messages_routed: 12 }));
  await db.recordHubLoad(loadOf("quiet", now - 601, { bytes_in: 100 }));
  await db.recordHubLoad(loadOf("quiet", now, { bytes_in: 1000, active_clients: 4 }));
  await db.recordHubLoad(loadOf("edge", now - 600));
  await db.recordHubLoad(loadOf("edge", now, { bytes_in: 600 }));
  // A counter used only to detect restarts also resets the displayed counters.
  await db.recordHubLoad(loadOf("wake", now - 60, { wake_failed: 4, bytes_out: 10 }));
  await db.recordHubLoad(loadOf("wake", now, { wake_failed: 1, bytes_out: 100 }));
  const view = await db.hubView();
  assert.equal(view.today.bytes_out, 250);
  assert.equal(view.today.streams_opened, 1);
  assert.equal(view.today.messages_routed, 12);
  assert.equal(view.today.bytes_in, 600);
  assert.equal(view.pods.find((p) => p.id === "restarted")?.now?.bytes_out, 2.5);
  assert.equal(view.pods.find((p) => p.id === "quiet")?.now, null);
  assert.equal(view.pods.find((p) => p.id === "edge")?.now?.bytes_in, 1);
  assert.equal(view.now.active_clients, 4);
  assert.equal(view.day.bytes_in[at(view.day, now)], 1);
  assert.equal(view.week.bytes_in.at(-2), 1);
  assert.ok(view.week.bytes_in.slice(0, -2).every((value) => value === null));
});

test("Hub totals split a report at UTC midnight and stale pods keep their last health for 24 hours", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const midnight = hubMidnight(h.now());
  await db.recordHubLoad(loadOf("hub-midnight", midnight - 30, { bytes_in: 200 }));
  await db.recordHubLoad(loadOf("hub-midnight", midnight + 30, { bytes_in: 6200, streams_opened: 2, active_stations: 3 }));
  await db.recordHubLoad(loadOf("hub-gone", h.now() - HUB_DAY - 1, { active_stations: 80 }));
  const view = await db.hubView();
  assert.equal(view.today.bytes_in, 3000);
  assert.equal(view.today.streams_opened, 1);
  assert.equal(view.now.active_stations, 0);
  assert.deepEqual(view.pods.map(({ id, online, active_stations }) => ({ id, online, active_stations })), [
    { id: "hub-midnight", online: false, active_stations: 3 },
  ]);
  assert.equal(view.day.bytes_in[at(view.day, midnight - 1)], 100);
  assert.equal(view.day.bytes_in[at(view.day, midnight)], 100);
});

test("Hub wakes an open admin page at UTC midnight when every pod has stopped reporting", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const login = await h.login("alice");
  const admin = h.as(login, "admin");
  const connection = await h.fetchAdmin("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${login.access_token}` },
  });
  assert.equal(connection.status, 101);
  const ws = connection.webSocket!;
  ws.accept();
  let refreshes = 0;
  ws.addEventListener("message", ({ data }) => {
    if (data === "pong") return;
    const event = JSON.parse(String(data));
    if (event.type === "admin" && event.lists?.includes("hub/load")) refreshes++;
  });
  assert.equal((await admin("GET", "/v1/admin/me")).status, 200);
  const db = await object(h);
  const midnight = hubMidnight(h.now()) + HUB_DAY;
  const sent = midnight - 2 * 3600;
  const minute = sent + 60;
  const stale = sent + 301;
  assert.equal(await later(h, sent - h.now()), sent);
  await db.recordHubLoad(loadOf("hub-a", sent - 60, { bytes_out: 100 }));
  await db.recordHubLoad(loadOf("hub-a", sent, { bytes_out: 6100 }));
  assert.equal((await db.hubView()).today.bytes_out, 6000);
  assert.equal(await db.hubAlarmAt(), minute * 1000);

  await later(h, minute - sent);
  await db.runHubAlarm();
  assert.equal(await db.hubAlarmAt(), stale * 1000);
  await later(h, stale - minute);
  await db.runHubAlarm();
  assert.equal(await db.hubAlarmAt(), midnight * 1000);
  await h.heard(ws);
  assert.equal(refreshes, 2);
  assert.equal((await db.hubView()).today.bytes_out, 6000);

  await later(h, midnight - stale);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.equal(refreshes, 3);
  const refreshed = await db.hubView();
  assert.equal(refreshed.today.bytes_out, 0);
  assert.equal(refreshed.pods[0]?.online, false);
});

test("Hub report ingress requires the current token and only admins can read or rotate it", async (t) => {
  const h = await harness();
  t.after(() => h.mf.dispose());
  const admin = h.as(await h.login("alice"), "admin");
  const other = h.as(await h.login("bob"), "admin");
  const path = "/v1/admin/hub";
  const rotate = () => admin("POST", path + "/rotate-report-token");
  const load = loadOf("hub-a", h.now());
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
  for (const field of HUB_METRICS) {
    assert.equal((await post(first.report_token, JSON.stringify({ ...load, [field]: undefined }))).status, 400, `required ${field}`);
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

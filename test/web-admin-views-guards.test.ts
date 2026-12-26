// Unit tests for admin view guards in web/src/admin/views/admin-hub-load.ts and admin.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hubLoad } from "../web/src/admin/views/admin-hub-load.ts";
import { feedback, list, workspace } from "../web/src/admin/views/admin.ts";

const NOW = 1_760_000_000;

test("hubLoad computes x-axis ticks from the longest series when bytes_out is missing", () => {
  const start = 1_760_054_400; // 2025-10-10 00:00:00 UTC
  const step = 600;
  const count = 48; // 8 hours -> covers 00:00 and 06:00 ticks
  const view = hubLoad(
    {
      at: NOW,
      now: { pods_online: 1, pods_total: 1, active_stations: 2, active_clients: 3, active_streams: 4, bytes_in: 100, bytes_out: 200 },
      today: { bytes_in: 100, bytes_out: 200, streams_rst: 0, outbox_overflows: 0 },
      day: {
        start,
        step,
        bytes_out: [],
        bytes_in: Array.from({ length: count }, () => 10),
        active_stations: Array.from({ length: count }, () => 2),
      },
      pods: [],
    },
    "day",
    NOW,
    0,
  );

  assert.ok(view.ticks.length >= 2, `expected x-axis ticks from active series, got ${JSON.stringify(view.ticks)}`);
  assert.deepEqual(view.ticks.map((t) => t.label), ["00:00", "06:00"]);
});

test("hubLoad marks pods without a valid report time as offline and never seen", () => {
  const view = hubLoad(
    {
      at: NOW,
      now: {},
      today: {},
      day: { start: NOW - 3600, step: 600 },
      pods: [
        { id: "pod-missing", online: false, nats_connected: false, at: null },
        { id: "pod-zero", online: false, nats_connected: false, at: 0 },
        { id: "pod-nan", online: false, nats_connected: false, at: Number.NaN },
      ],
    },
    "day",
    100, // now <= 300 would make `0 >= now - 300` true if missing `at` collapses to 0
    0,
  );

  for (const pod of view.pods) {
    assert.equal(pod.state, "offline", `${pod.id} must be offline, not error`);
    assert.equal(pod.status, "core-views.admin.hub.load.offline");
    assert.equal(pod.seen, "core-views.admin.relay.never");
  }
});

test("hubLoad treats non-number or non-finite top-level at as empty", () => {
  assert.equal(hubLoad({ at: Number.NaN }, "day", NOW, 0).empty, true);
  assert.equal(hubLoad({ at: Number.POSITIVE_INFINITY }, "day", NOW, 0).empty, true);
  assert.equal(hubLoad({ at: "not-a-timestamp" }, "day", NOW, 0).empty, true);
  assert.equal(hubLoad({ at: NOW }, "day", NOW, 0).empty, false);
});

test("admin feedback areaLabel ignores Object.prototype keys", () => {
  const data = {
    feedback: [
      { id: "fb1", number: 1, title: "Bug", body: "Body", status: "new", area: "toString", channel: "stable", created_at: NOW - 60 },
      { id: "fb2", number: 2, title: "Bug 2", body: "Body", status: "new", area: "constructor", channel: "stable", created_at: NOW - 30 },
    ],
  };

  const listed = list("feedback", data, "", null, null, 10, NOW);
  assert.equal(listed.rows[0].line, "core-views.admin.area.unsure");
  assert.equal(listed.rows[1].line, "core-views.admin.area.unsure");

  const detail = feedback("fb1", data);
  assert.equal(detail.area, "core-views.admin.area.unsure");
  assert.ok(!detail.text.includes("function toString"), `leaked prototype method in feedback text: ${detail.text}`);
});

test("admin views reject Infinity timestamps when computing station state and sorting", () => {
  const wsData = {
    workspaces: [
      {
        id: "w1",
        name: "Alpha",
        created_at: NOW - 100,
        stations: [{ id: "s1", name: "Mac", last_seen: Number.POSITIVE_INFINITY }],
      },
    ],
  };

  const detail = workspace("w1", wsData, { users: [] }, NOW);
  assert.equal(detail.stations[0].state, "error", "Infinity last_seen must not classify a station as online");

  const usersData = {
    users: [
      { sub: "u1", email: "a@x.test", name: "A", last_seen: Number.POSITIVE_INFINITY, created_at: NOW - 300 },
      { sub: "u2", email: "b@x.test", name: "B", last_seen: NOW - 10, created_at: NOW - 200 },
      { sub: "u3", email: "c@x.test", name: "C", last_seen: Number.POSITIVE_INFINITY, created_at: NOW - 100 },
    ],
  };
  const listed = list("users", usersData, "", null, "seen", 10, NOW);
  assert.equal(listed.rows[0].id, "u2", "valid recent timestamp must sort ahead of Infinity");
});

test("admin list ignores non-finite limit instead of hiding all rows", () => {
  const usersData = {
    users: [
      { sub: "u1", email: "a@x.test", name: "A", created_at: NOW - 20 },
      { sub: "u2", email: "b@x.test", name: "B", created_at: NOW - 10 },
    ],
  };

  const nanLimited = list("users", usersData, "", null, null, Number.NaN, NOW);
  assert.equal(nanLimited.rows.length, 2);
  assert.equal(nanLimited.more, false);

  const infLimited = list("users", usersData, "", null, null, Number.POSITIVE_INFINITY, NOW);
  assert.equal(infLimited.rows.length, 2);
});

test("admin feedback ignores non-integer, negative, or non-finite fixed_in values", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
    const detail = feedback("fb1", {
      feedback: [{ id: "fb1", number: 1, title: "Bug", body: "Body", status: "fixed", fixed_in: bad, created_at: NOW - 60 }],
    });
    assert.equal(detail.marks[0].label, "core-views.admin.feedback.fixed");
    assert.ok(!detail.text.includes("0.1."), `unexpected version for fixed_in=${String(bad)}: ${detail.text}`);
  }

  const valid = feedback("fb1", {
    feedback: [{ id: "fb1", number: 1, title: "Bug", body: "Body", status: "fixed", fixed_in: 1234, created_at: NOW - 60 }],
  });
  assert.match(valid.marks[0].label, /0\.1\.1234/);
});

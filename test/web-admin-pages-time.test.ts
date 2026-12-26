// Unit tests for admin page guards, row merging, and time decoration (web/src/admin/pages.ts, time.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { isOverviewCounts, isPage, overviewOf, pagedView, pagesValue, type OverviewCounts, type Page } from "../web/src/admin/pages.ts";
import { decorateTimes, fullDateTime, stamp, stampOf } from "../web/src/admin/time.ts";

const NOW_S = 1_760_000_000;
const NOW_MS = NOW_S * 1000;
const MAX_DATE_MS = 8_640_000_000_000_000;

function validOverview(): OverviewCounts {
  return {
    now: NOW_S,
    users: { total: 10, active7d: 6, new7d: 2, stuck: 1 },
    workspaces: { total: 4, active7d: 3, bare: 1 },
    stations: { total: 5, active24h: 4, stale7d: 1, outdated: 1, newest_version: "0.1.9911" },
    invite_codes: { expiring3d: 1 },
    feedback: { fresh: 2, replied: 1 },
    weeks: [{ start: NOW_S - 7 * 86_400, end: NOW_S, count: 2 }],
  };
}

function validPage(overrides: Partial<Page> = {}): Page {
  return {
    now: NOW_S,
    all: 10,
    total: 5,
    counts: { all: 10, active: 5 },
    filter: "all",
    sort: "seen",
    next_cursor: null,
    has_more: false,
    ...overrides,
  };
}

test("isOverviewCounts rejects partial, null-section, and non-finite payloads that would crash overviewOf", () => {
  const ok = validOverview();
  assert.equal(isOverviewCounts(ok), true);
  assert.equal(isOverviewCounts({ ...ok, next_expiry: null }), true);
  assert.equal(isOverviewCounts({ ...ok, stations: { ...ok.stations, newest_version: null } }), true);
  assert.ok(overviewOf(ok, 0).stats.length > 0);

  // typeof null === "object" and typeof NaN === "number" must never pass.
  assert.equal(isOverviewCounts({ now: Number.NaN, weeks: [], users: null }), false);
  assert.equal(isOverviewCounts({ ...ok, now: Number.POSITIVE_INFINITY }), false);
  assert.equal(isOverviewCounts({ ...ok, users: null }), false);
  assert.equal(isOverviewCounts({ ...ok, workspaces: undefined }), false);
  assert.equal(isOverviewCounts({ ...ok, stations: null }), false);
  assert.equal(isOverviewCounts({ ...ok, invite_codes: undefined }), false);
  assert.equal(isOverviewCounts({ ...ok, feedback: null }), false);
  assert.equal(isOverviewCounts({ ...ok, users: { ...ok.users, total: Number.NaN } }), false);
  assert.equal(isOverviewCounts({ ...ok, stations: { ...ok.stations, newest_version: 123 } }), false);
  assert.equal(isOverviewCounts({ ...ok, weeks: [null] }), false);
  assert.equal(isOverviewCounts({ ...ok, weeks: [{ start: Number.NaN, end: NOW_S, count: 1 }] }), false);
});

test("isPage rejects non-finite counts and missing required page fields", () => {
  assert.equal(isPage(validPage()), true);
  assert.equal(isPage(validPage({ next_cursor: "abc" })), true);

  assert.equal(isPage(validPage({ total: Number.NaN })), false);
  assert.equal(isPage(validPage({ all: Number.POSITIVE_INFINITY })), false);
  assert.equal(isPage(validPage({ now: Number.NaN })), false);
  assert.equal(isPage({ ...validPage(), filter: undefined }), false);
  assert.equal(isPage({ ...validPage(), sort: 42 }), false);
  assert.equal(isPage({ ...validPage(), next_cursor: 99 }), false);
});

test("pagesValue falls through empty identifiers and never drops rows without an ID", () => {
  const page1 = validPage({
    users: [
      { sub: "", email: "alice@example.test", name: "Alice" },
      { sub: "", email: "bob@example.test", name: "Bob" },
      { sub: "u1", email: "u1@example.test", name: "Old U1" },
      { email: null, note: "missing-email-1" },
      { email: "", note: "empty-email-2" },
      { note: "no-id-3" },
    ],
    pending: [
      { email: "p1@example.test", note: "p1" },
      { email: "", note: "blank-pending-1" },
      { note: "blank-pending-2" },
    ],
  });
  const page2 = validPage({
    users: [
      { sub: "u1", email: "u1@example.test", name: "New U1" },
      { sub: "", email: "alice@example.test", name: "Alice v2" },
    ],
    pending: [
      { email: "p1@example.test", note: "p1-updated" },
    ],
  });

  const merged = pagesValue("users", [page1, page2]);
  const users = merged.users as Record<string, unknown>[];
  const pending = merged.pending as Record<string, unknown>[];

  // Alice and Bob fell through empty `sub` to their emails; unidentified rows were all preserved.
  assert.equal(users.length, 6);
  assert.deepEqual(
    users.map((r) => r.name ?? r.note),
    ["Bob", "missing-email-1", "empty-email-2", "no-id-3", "New U1", "Alice v2"],
  );
  assert.equal(pending.length, 3);
  assert.deepEqual(
    pending.map((r) => r.note),
    ["blank-pending-1", "blank-pending-2", "p1-updated"],
  );
});

test("pagedView ignores prototype properties and non-finite values in last.counts", () => {
  const made = {
    total: 0,
    found: 0,
    filter: "all",
    filters: [
      { id: "all", count: 0 },
      { id: "toString", count: 0 },
      { id: "constructor", count: 0 },
      { id: "broken", count: 0 },
    ],
    more: false,
  };
  const page = validPage({
    all: 12,
    total: 4,
    counts: { all: 12, broken: Number.NaN },
  });

  const view = pagedView(made, page);
  assert.deepEqual(view.filters, [
    { id: "all", count: 12 },
    { id: "toString", count: 0 },
    { id: "constructor", count: 0 },
    { id: "broken", count: 0 },
  ]);
});

test("decorateTimes skips out-of-range or non-finite timestamps and ignores array time properties", () => {
  const outOfRangeSeconds = Math.floor(MAX_DATE_MS / 1000) + 1;
  const row = {
    created_at: NOW_S - 60,
    updated_at: Number.POSITIVE_INFINITY,
    last_seen: outOfRangeSeconds,
    lastActiveAt: MAX_DATE_MS + 1,
    seenAt: Number.POSITIVE_INFINITY,
    time: ["not-a-stamp-map"],
  };

  const decorated = decorateTimes(row, NOW_MS, 0) as Record<string, unknown>;
  const created = stamp(decorated, "created_at");
  assert.ok(created);
  assert.equal(new Date(created.at).toISOString(), new Date((NOW_S - 60) * 1000).toISOString());

  // Out-of-range and infinite timestamps must not produce invalid Date stamps.
  assert.equal(stamp(decorated, "updated_at"), undefined);
  assert.equal(stamp(decorated, "last_seen"), undefined);
  assert.equal(stamp(decorated, "lastActiveAt"), undefined);
  assert.equal(stamp(decorated, "seenAt"), undefined);

  // Array `from.time` must not leak numeric indices into `decorated.time`.
  const timeMap = decorated.time as Record<string, unknown>;
  assert.equal(Object.hasOwn(timeMap, "0"), false);
  assert.deepEqual(Object.keys(timeMap), ["created_at"]);

  // An object with ONLY out-of-range timestamps is returned untouched (no empty/corrupt stamps).
  const onlyBad = { created_at: outOfRangeSeconds, lastActiveAt: Number.POSITIVE_INFINITY };
  assert.equal(decorateTimes(onlyBad, NOW_MS, 0), onlyBad);
});

test("stamp rejects prototype lookups, non-object time fields, and invalid Stamp objects", () => {
  const valid = stampOf(NOW_MS - 60_000, NOW_MS, 0);
  const row = {
    time: {
      created_at: valid,
      corrupt_at: { ...valid, at: Number.POSITIVE_INFINITY },
      not_a_stamp: "2026-01-01",
    },
  };

  assert.deepEqual(stamp(row, "created_at"), valid);
  assert.equal(stamp(row, "toString"), undefined);
  assert.equal(stamp(row, "constructor"), undefined);
  assert.equal(stamp(row, "corrupt_at"), undefined);
  assert.equal(stamp(row, "not_a_stamp"), undefined);
  assert.equal(stamp({ time: ["0"] }, "0"), undefined);
  assert.equal(stamp({ time: "raw" }, "length"), undefined);
});

test("fullDateTime returns empty string for non-finite and out-of-range timestamps", () => {
  assert.equal(fullDateTime(Number.NaN), "");
  assert.equal(fullDateTime(Number.POSITIVE_INFINITY), "");
  assert.equal(fullDateTime(Number.NEGATIVE_INFINITY), "");
  assert.equal(fullDateTime(MAX_DATE_MS / 1000 + 1), "");
  assert.equal(fullDateTime(-(MAX_DATE_MS / 1000 + 1)), "");

  const formatted = fullDateTime(NOW_S);
  assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

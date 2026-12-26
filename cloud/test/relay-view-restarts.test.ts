import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { harness } from "./harness.ts";
import { rebuildRelayRollup, rolledToday, rolledView, rollUp, ROLLUP_TABLES } from "../src/relay-load-rollup.ts";
import { relayLoadView, relayMinute, type Sample } from "../src/relay-load-view.ts";
import type { Load } from "../src/relay-metrics.ts";

const DAY = 86_400;
const load = (l: Partial<Load>): Load => ({ sent: 0, recv: 0, frames: 0, packets: 0, dropped: 0, accepts: 0, disconnects: 0, ...l });
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const bucketOf = (at: number, series: { start: number; step: number }) => Math.floor((at - series.start) / series.step);

function makeSqliteStorage(): SqlStorage {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS samples (relay TEXT NOT NULL, at INTEGER NOT NULL, load TEXT NOT NULL, PRIMARY KEY (relay, at))");
  db.exec("CREATE INDEX IF NOT EXISTS samples_at ON samples(at)");
  db.exec("CREATE TABLE IF NOT EXISTS probes (relay TEXT PRIMARY KEY, at INTEGER NOT NULL, lines TEXT NOT NULL)");
  db.exec(ROLLUP_TABLES);

  const exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
    const trimmed = query.trim();
    if (bindings.length === 0 && trimmed.includes(";")) {
      db.exec(query);
      return { toArray: () => [] as T[], one: () => undefined as unknown as T, [Symbol.iterator]: () => [][Symbol.iterator]() };
    }
    const stmt = db.prepare(query);
    const isRead = /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(query) || /\bRETURNING\b/i.test(query);
    if (isRead) {
      const rows = stmt.all(...(bindings as never[])) as T[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    }
    stmt.run(...(bindings as never[]));
    return { toArray: () => [] as T[], one: () => undefined as unknown as T, [Symbol.iterator]: () => [][Symbol.iterator]() };
  };
  return { exec } as unknown as SqlStorage;
}

/**
 * Samples spanning both a midnight-crossing restart and a same-day restart where `accepts`/`disconnects` drop while
 * `sent`, `recv`, `frames`, `packets`, and `dropped` all exceed their pre-restart values, and host NIC `rx`/`tx`
 * continue monotonically without resetting.
 */
function restartSamples(now: number): Sample[] {
  const day = Math.floor(now / DAY) * DAY;
  return [
    {
      at: day - 60,
      load: load({ accepts: 200, disconnects: 195, sent: 1_000, recv: 1_000, frames: 10, packets: 5, dropped: 1, rx: 10_000_000, tx: 20_000_000 }),
    },
    // Restart across midnight: accepts/disconnects drop while sent/recv/frames/packets/dropped all exceed pre-restart values.
    {
      at: day + 60,
      load: load({ accepts: 10, disconnects: 2, sent: 6_000, recv: 6_000, frames: 60, packets: 50, dropped: 5, rx: 10_012_000, tx: 20_012_000 }),
    },
    // Gap before the recent window (no bucket rate, normal monotonic growth for today).
    {
      at: now - 180,
      load: load({ accepts: 300, disconnects: 290, sent: 12_000, recv: 12_000, frames: 120, packets: 100, dropped: 10, rx: 10_100_000, tx: 20_100_000 }),
    },
    // Restart inside the recent window: accepts/disconnects drop, traffic counters exceed pre-restart values, host NIC keeps climbing.
    {
      at: now - 120,
      load: load({ accepts: 20, disconnects: 5, sent: 18_000, recv: 18_000, frames: 180, packets: 180, dropped: 20, rx: 10_112_000, tx: 20_118_000 }),
    },
    // Normal monotonic minute after the restart.
    {
      at: now - 60,
      load: load({ accepts: 25, disconnects: 10, sent: 24_000, recv: 24_000, frames: 240, packets: 270, dropped: 30, rx: 10_124_000, tx: 20_130_000 }),
    },
  ];
}

test("relayLoadView resets all relay counters together on restart while keeping host NIC deltas independent", () => {
  const day = 1_800_000_000 - (1_800_000_000 % DAY);
  const now = day + 3600;
  const samples = restartSamples(now);
  const view = relayLoadView("https://restart.relay.example", samples, now);

  // Recent 120 s: (18_000 + 6_000) / 120 = 200 B/s; dropped = (20 + 10) / ((180 + 90) + 30) = 30 / 300.
  // Host NIC rx/tx did NOT restart: rx = (12_000 + 12_000) / 120 = 200, tx = (18_000 + 12_000) / 120 = 250.
  assert.deepEqual(view.now, { sent: 200, recv: 200, dropped: 30 / 300, rx: 200, tx: 250 });

  // Today: 6_000 (midnight restart) + 6_000 (gap) + 18_000 (same-day restart) + 6_000 = 36_000 bytes; 60 + 60 + 180 + 60 = 360 frames.
  assert.deepEqual(view.today, { bytes: 36_000, frames: 360 });

  const midnightBucket = bucketOf(day + 60, view.day);
  assert.equal(view.day.sent[midnightBucket], 50);
  assert.equal(view.day.recv[midnightBucket], 50);
  assert.equal(view.day.dropped[midnightBucket], 5 / 55);

  const recentDayBucket = bucketOf(now - 60, view.day);
  assert.equal(view.day.sent[recentDayBucket], 300);
  assert.equal(view.day.recv[recentDayBucket], 300);
  assert.equal(view.day.dropped[recentDayBucket], 30 / 300);

  const weekBucket = bucketOf(now - 60, view.week);
  assert.equal(view.week.sent[weekBucket], 300);
  assert.equal(view.week.recv[weekBucket], 300);
  assert.equal(view.week.dropped[weekBucket], 35 / 355);
});

test("relayMinute treats a frames counter drop as a relay restart across all counters", () => {
  const closed = (n: number) => ({
    lt1s_fwd: n, lt1s_idle: n, "1s_10s_fwd": n, "1s_10s_idle": n,
    "10s_60s_fwd": n, "10s_60s_idle": n, ge60s_fwd: n, ge60s_idle: n,
  });
  const sizes = (n: number) => ({
    frames_le128: n, bytes_le128: 100 * n, frames_le512: n, bytes_le512: 200 * n,
    frames_le1200: n, bytes_le1200: 300 * n, frames_gt1200: n, bytes_gt1200: 400 * n,
  });
  const drops = (n: number) => ({
    no_client: n, queue_full: 0, queue_expired: 0, write_failed: 0,
    udp_no_addr: 0, udp_too_large: 0, udp_send_failed: 0,
  });

  const before = load({
    accepts: 10, disconnects: 5, sent: 1_000, recv: 1_000, frames: 500, packets: 10, dropped: 1,
    send_queue_closed: 2, send_flush_failed: 1,
    tokens: { valid: 10, missing: 1, invalid: 1, denied: 0 },
    closed: closed(1), sizes: sizes(2), drops: drops(1),
  });
  // Only `frames` decreased (500 -> 100); every other core and optional counter rose past its pre-restart value.
  const after = load({
    accepts: 12, disconnects: 6, sent: 2_000, recv: 2_000, frames: 100, packets: 20, dropped: 2,
    send_queue_closed: 3, send_flush_failed: 2,
    tokens: { valid: 12, missing: 2, invalid: 2, denied: 1 },
    closed: closed(3), sizes: sizes(5), drops: drops(2),
  });

  const minute = relayMinute({ at: 60, load: before }, { at: 120, load: after })!;
  assert.deepEqual(
    [minute.accepts, minute.disconnects, minute.sent, minute.recv, minute.packets, minute.dropped],
    [12, 6, 2_000, 2_000, 20, 2],
  );
  assert.deepEqual([minute.send_queue_closed, minute.send_flush_failed], [3, 2]);
  assert.deepEqual([minute.token_valid, minute.token_missing, minute.token_invalid, minute.token_denied], [12, 2, 2, 1]);
  assert.deepEqual([minute.closed_lt1s_fwd, minute.recv_frames_le128, minute.drop_no_client], [3, 5, 2]);
});

test("relay-load-rollup matches relayLoadView across midnight-crossing and same-day restarts", () => {
  const sql = makeSqliteStorage();
  const url = "https://rollup-restart.relay.example";
  const day = 1_800_000_000 - (1_800_000_000 % DAY);
  const now = day + 3600;
  const samples = restartSamples(now);

  let prevAt: number | null = null;
  for (const s of samples) {
    sql.exec("INSERT OR REPLACE INTO samples (relay, at, load) VALUES (?, ?, ?)", url, s.at, JSON.stringify(s.load));
    sql.exec("DELETE FROM relay_rollup_dirty WHERE relay = ?", url);
    rollUp(sql, url, s.at, s.load, prevAt, 0, false);
    prevAt = s.at;
  }

  const expected = relayLoadView(url, samples, now);
  // Incremental rollUp + crossing in todayOf must produce full post-restart totals and match relayLoadView.
  assert.deepEqual(rolledView(sql, url, now), expected);
  assert.deepEqual(rolledToday(sql, url, now), { bytes: 36_000, frames: 360 });
  assert.deepEqual(expected.today, { bytes: 36_000, frames: 360 });

  // Full rebuildRelayRollup must also produce identical buckets and daily totals.
  rebuildRelayRollup(sql, url);
  assert.deepEqual(rolledView(sql, url, now), expected);
  assert.deepEqual(rolledToday(sql, url, now), { bytes: 36_000, frames: 360 });
});

test("RelayLoad DO rolled view and today match relayLoadView across restarts end-to-end", async () => {
  const h = await harness();
  try {
    const loads = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    const url = "https://do-restart.relay.example";
    const samples = restartSamples(now);

    await loads.recordAt(url, samples);

    const [legacy] = plain(await loads.legacyView([url]));
    const [rolled] = plain(await loads.view([url]));
    const { probes: _, ...view } = rolled;
    const today = plain(await loads.today(url));

    assert.deepEqual(view, legacy.view);
    assert.deepEqual(today, legacy.today);
    assert.deepEqual(view.now, { sent: 200, recv: 200, dropped: 30 / 300, rx: 200, tx: 250 });
    assert.deepEqual(view.today, { bytes: 36_000, frames: 360 });
    assert.deepEqual(today, { bytes: 36_000, frames: 360 });

    const recentDayBucket = bucketOf(now - 60, view.day);
    assert.equal(view.day.sent[recentDayBucket], 300);
    assert.equal(view.day.recv[recentDayBucket], 300);
    assert.equal(view.day.dropped[recentDayBucket], 30 / 300);

    const recentWeekBucket = bucketOf(now - 60, view.week);
    assert.equal(view.week.sent[recentWeekBucket], 300);
    assert.equal(view.week.recv[recentWeekBucket], 300);
    assert.equal(view.week.dropped[recentWeekBucket], 30 / 300);
  } finally {
    await h.close();
  }
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { harness } from "./harness.ts";
import { dirtyRelays, initRelayRollup, rebuildRelayRollup, rolledToday, rolledView, rollUp, samplesGone } from "../src/relay-load-rollup.ts";
import { grew, openOf, readAt, relayLoadView, relayMinute, relayRestarted, type Sample } from "../src/relay-load-view.ts";
import { ALL_COUNTER_BITS, relayLoad, type Load } from "../src/relay-metrics.ts";

const DAY = 86_400;
const load = (l: Partial<Load>): Load => ({ sent: 0, recv: 0, frames: 0, packets: 0, dropped: 0, accepts: 0, disconnects: 0, ...l });
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const bucketOf = (at: number, series: { start: number; step: number }) => Math.floor((at - series.start) / series.step);

function makeSqliteStorage(): SqlStorage {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS samples (relay TEXT NOT NULL, at INTEGER NOT NULL, load TEXT NOT NULL, PRIMARY KEY (relay, at))");
  db.exec("CREATE INDEX IF NOT EXISTS samples_at ON samples(at)");
  db.exec("CREATE TABLE IF NOT EXISTS probes (relay TEXT PRIMARY KEY, at INTEGER NOT NULL, lines TEXT NOT NULL)");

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
  const sql = { exec } as unknown as SqlStorage;
  initRelayRollup(sql);
  return sql;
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
    accepts: 10, disconnects: 5, sent: 1_000, recv: 1_000, frames: 500, packets: 10, dropped: 1, present: ALL_COUNTER_BITS,
    send_queue_closed: 2, send_flush_failed: 1,
    tokens: { valid: 10, missing: 1, invalid: 1, denied: 0 },
    closed: closed(1), sizes: sizes(2), drops: drops(1),
  });
  // Only `frames` decreased (500 -> 100) on complete samples with explicit `present`; every other counter rose.
  const after = load({
    accepts: 12, disconnects: 6, sent: 2_000, recv: 2_000, frames: 100, packets: 20, dropped: 2, present: ALL_COUNTER_BITS,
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

/** Pre-upgrade SQLite rollup schema and stale independent-counter rollup builder (before synchronized restart logic). */
const LEGACY_ROLLUP_TABLES = `
  CREATE TABLE IF NOT EXISTS relay_buckets (relay TEXT NOT NULL, step INTEGER NOT NULL, bucket INTEGER NOT NULL, secs INTEGER NOT NULL, sent REAL NOT NULL, recv REAL NOT NULL, packets REAL NOT NULL, dropped REAL NOT NULL, open INTEGER NOT NULL, PRIMARY KEY (relay, step, bucket));
  CREATE TABLE IF NOT EXISTS relay_daily (relay TEXT NOT NULL, day INTEGER NOT NULL, bytes REAL NOT NULL, frames REAL NOT NULL, PRIMARY KEY (relay, day));
  CREATE TABLE IF NOT EXISTS relay_rollup_meta (relay TEXT PRIMARY KEY, max_raw_at INTEGER NOT NULL, sample_count INTEGER NOT NULL, last_eff_at INTEGER NOT NULL, last_load TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS relay_rollup_dirty (relay TEXT PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS samples_rollup_insert AFTER INSERT ON samples BEGIN INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (new.relay); END;
  CREATE TRIGGER IF NOT EXISTS samples_rollup_update AFTER UPDATE ON samples BEGIN
    INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (old.relay); INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (new.relay); END;
  CREATE TRIGGER IF NOT EXISTS samples_rollup_delete AFTER DELETE ON samples BEGIN INSERT OR IGNORE INTO relay_rollup_dirty (relay) VALUES (old.relay); END;
`;

function seedPreUpgradeRelay(sql: SqlStorage, url: string, samples: Sample[]): void {
  // Populate samples and old-formula independent-grew() rollups, leaving relay_rollup_dirty empty.
  for (const s of samples) {
    sql.exec("INSERT OR REPLACE INTO samples (relay, at, load) VALUES (?, ?, ?)", url, s.at, JSON.stringify(s.load));
  }
  const ordered = samples.map(readAt).sort((a, b) => a.at - b.at);
  for (let i = 1; i < ordered.length; i++) {
    const [a, b] = [ordered[i - 1]!, ordered[i]!];
    const secs = b.at - a.at;
    if (secs > 0 && secs <= 600) {
      for (const step of [300, 3600]) {
        sql.exec(`INSERT INTO relay_buckets (relay, step, bucket, secs, sent, recv, packets, dropped, open) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (relay, step, bucket) DO UPDATE SET secs = secs + excluded.secs, sent = MAX(sent, excluded.sent), recv = MAX(recv, excluded.recv),
          packets = packets + excluded.packets, dropped = dropped + excluded.dropped, open = MAX(open, excluded.open)`,
        url, step, Math.floor(b.at / step), secs, grew(a.load.sent, b.load.sent) / secs, grew(a.load.recv, b.load.recv) / secs,
        grew(a.load.packets, b.load.packets), grew(a.load.dropped, b.load.dropped), openOf(b.load));
      }
    }
    const day = Math.floor(b.at / DAY);
    if (Math.floor(a.at / DAY) === day) {
      sql.exec(`INSERT INTO relay_daily (relay, day, bytes, frames) VALUES (?, ?, ?, ?)
        ON CONFLICT (relay, day) DO UPDATE SET bytes = bytes + excluded.bytes, frames = frames + excluded.frames`,
      url, day, grew(a.load.sent, b.load.sent), grew(a.load.frames, b.load.frames));
    }
  }
  const last = ordered.at(-1)!;
  sql.exec("INSERT INTO relay_rollup_meta (relay, max_raw_at, sample_count, last_eff_at, last_load) VALUES (?, ?, ?, ?, ?)",
    url, samples.at(-1)!.at, samples.length, last.at, JSON.stringify(last.load));
  sql.exec("DELETE FROM relay_rollup_dirty WHERE relay = ?", url);
}

function makePreUpgradeDb(relays: Array<[string, Sample[]]>): SqlStorage {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS samples (relay TEXT NOT NULL, at INTEGER NOT NULL, load TEXT NOT NULL, PRIMARY KEY (relay, at))");
  db.exec("CREATE INDEX IF NOT EXISTS samples_at ON samples(at)");
  db.exec("CREATE TABLE IF NOT EXISTS probes (relay TEXT PRIMARY KEY, at INTEGER NOT NULL, lines TEXT NOT NULL)");
  db.exec(LEGACY_ROLLUP_TABLES);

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
  const sql = { exec } as unknown as SqlStorage;
  for (const [url, samples] of relays) seedPreUpgradeRelay(sql, url, samples);
  return sql;
}

test("upgrade marks pre-existing rollups dirty once for both read-first and append-first paths", () => {
  const day = 1_800_000_000 - (1_800_000_000 % DAY);
  const now = day + 3600;
  const samples = restartSamples(now);
  const url = "https://upgrade.relay.example";
  const otherUrl = "https://other-upgrade.relay.example";

  // 1. Read-first path: stale pre-upgrade rollup must rebuild on first rolledView/rolledToday read.
  const readSql = makePreUpgradeDb([[url, samples], [otherUrl, samples]]);
  initRelayRollup(readSql);
  assert.deepEqual([...dirtyRelays(readSql)].sort(), [otherUrl, url]);
  const expectedRead = relayLoadView(url, samples, now);
  assert.deepEqual(rolledView(readSql, url, now), expectedRead);
  assert.deepEqual(rolledToday(readSql, url, now), expectedRead.today);
  assert.deepEqual([...dirtyRelays(readSql)], [otherUrl]);
  // Subsequent DO startup (version already upgraded) must not re-dirty already-rebuilt relays.
  initRelayRollup(readSql);
  assert.deepEqual([...dirtyRelays(readSql)], [otherUrl]);
  assert.deepEqual(rolledToday(readSql, otherUrl, now), expectedRead.today);
  assert.equal(dirtyRelays(readSql).size, 0);

  // 2. Append-first path: appending a new sample after upgrade must rebuild stale pre-upgrade rollups instead of blending.
  const appendSql = makePreUpgradeDb([[url, samples], [otherUrl, samples]]);
  initRelayRollup(appendSql);
  const nextSample: Sample = {
    at: now,
    load: load({ accepts: 30, disconnects: 12, sent: 30_000, recv: 30_000, frames: 300, packets: 360, dropped: 40, rx: 10_136_000, tx: 20_142_000 }),
  };
  const before = samples.at(-1)!.at;
  const dirty = dirtyRelays(appendSql);
  appendSql.exec("INSERT OR REPLACE INTO samples (relay, at, load) VALUES (?, ?, ?)", url, nextSample.at, JSON.stringify(nextSample.load));
  samplesGone(appendSql, new Map(), url, dirty);
  rollUp(appendSql, url, nextSample.at, nextSample.load, before, 0, dirty.has(url));

  const allSamples = [...samples, nextSample];
  const expectedAppend = relayLoadView(url, allSamples, now + 60);
  assert.deepEqual(rolledView(appendSql, url, now + 60), expectedAppend);
  assert.deepEqual(rolledToday(appendSql, url, now + 60), expectedAppend.today);
  // Appending to `url` clears `url`'s dirty marker while keeping `otherUrl` dirty until read or appended.
  assert.deepEqual([...dirtyRelays(appendSql)], [otherUrl]);
  initRelayRollup(appendSql);
  assert.deepEqual([...dirtyRelays(appendSql)], [otherUrl]);
  assert.deepEqual(rolledView(appendSql, otherUrl, now), relayLoadView(otherUrl, samples, now));
  assert.equal(dirtyRelays(appendSql).size, 0);
});

const fullScrape = (overrides: Record<string, number | null> = {}): string => {
  const base: Record<string, number | null> = {
    bytes_sent: 1_000_000,
    bytes_recv: 500_000,
    send_packets_sent: 5_000,
    send_packets_recv: 4_000,
    other_packets_sent: 100,
    other_packets_recv: 100,
    got_ping: 500,
    sent_pong: 500,
    send_packets_dropped: 10,
    accepts: 200,
    disconnects: 190,
    ...overrides,
  };
  return Object.entries(base)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `relayserver_${k}_total ${v}`)
    .join("\n");
};

test("partial scrapes omitting a single metric do not falsely trigger a relay restart", () => {
  const day = 1_800_000_000 - (1_800_000_000 % DAY);
  const t0 = day + 60;
  const t1 = day + 120;
  const t2 = day + 180;

  // 1. Omitting got_ping drops the composite `frames` sum while bytes advance 1,000,000 -> 1,006,000.
  const fullA = relayLoad(fullScrape());
  assert.equal(fullA.present, ALL_COUNTER_BITS);
  const missingPing = relayLoad(fullScrape({
    bytes_sent: 1_006_000,
    bytes_recv: 503_000,
    send_packets_sent: 5_030,
    send_packets_recv: 4_020,
    got_ping: null,
    sent_pong: 505,
    accepts: 202,
    disconnects: 191,
  }));
  assert.equal(relayRestarted(fullA, missingPing), false);
  const minutePing = relayMinute({ at: t0, load: fullA }, { at: t1, load: missingPing })!;
  assert.equal(minutePing.sent, 6_000);
  assert.equal(minutePing.recv, 3_000);
  assert.equal(minutePing.packets, 30);
  assert.equal(minutePing.accepts, 2);
  assert.equal(minutePing.disconnects, 1);

  const viewPing = relayLoadView("https://partial.relay.example", [{ at: t0, load: fullA }, { at: t1, load: missingPing }], t1);
  assert.equal(viewPing.now?.sent, 100);
  assert.equal(viewPing.today.bytes, 6_000);
  assert.equal(viewPing.today.frames, 0);

  const fullAfterPing = relayLoad(fullScrape({
    bytes_sent: 1_012_000,
    bytes_recv: 506_000,
    send_packets_sent: 5_060,
    send_packets_recv: 4_040,
    got_ping: 510,
    sent_pong: 510,
    accepts: 205,
    disconnects: 192,
  }));
  assert.equal(relayRestarted(missingPing, fullAfterPing), false);
  assert.equal(relayMinute({ at: t1, load: missingPing }, { at: t2, load: fullAfterPing })!.sent, 6_000);
  const viewRecovered = relayLoadView(
    "https://partial.relay.example",
    [{ at: t0, load: fullA }, { at: t1, load: missingPing }, { at: t2, load: fullAfterPing }],
    t2,
  );
  assert.equal(viewRecovered.now?.sent, 100);
  assert.equal(viewRecovered.today.bytes, 12_000);
  assert.equal(viewRecovered.today.frames, 0);

  // Rollup incremental and rebuild paths must match relayLoadView on partial scrapes too.
  const sql = makeSqliteStorage();
  const partialUrl = "https://partial.relay.example";
  const partialSamples: Sample[] = [{ at: t0, load: fullA }, { at: t1, load: missingPing }, { at: t2, load: fullAfterPing }];
  let prevAt: number | null = null;
  for (const s of partialSamples) {
    sql.exec("INSERT OR REPLACE INTO samples (relay, at, load) VALUES (?, ?, ?)", partialUrl, s.at, JSON.stringify(s.load));
    sql.exec("DELETE FROM relay_rollup_dirty WHERE relay = ?", partialUrl);
    rollUp(sql, partialUrl, s.at, s.load, prevAt, 0, false);
    prevAt = s.at;
  }
  assert.deepEqual(rolledView(sql, partialUrl, t2), viewRecovered);
  assert.deepEqual(rolledToday(sql, partialUrl, t2), { bytes: 12_000, frames: 0 });
  rebuildRelayRollup(sql, partialUrl);
  assert.deepEqual(rolledView(sql, partialUrl, t2), viewRecovered);
  assert.deepEqual(rolledToday(sql, partialUrl, t2), { bytes: 12_000, frames: 0 });

  // 2. Omitting a single core counter (`accepts`) while bytes advance 1,000,000 -> 1,006,000 -> 1,012,000.
  const missingAccepts = relayLoad(fullScrape({
    bytes_sent: 1_006_000,
    bytes_recv: 503_000,
    send_packets_sent: 5_030,
    send_packets_recv: 4_020,
    got_ping: 505,
    sent_pong: 505,
    accepts: null,
    disconnects: 191,
  }));
  const fullC = relayLoad(fullScrape({
    bytes_sent: 1_012_000,
    bytes_recv: 506_000,
    send_packets_sent: 5_060,
    send_packets_recv: 4_040,
    got_ping: 510,
    sent_pong: 510,
    accepts: 205,
    disconnects: 192,
  }));
  assert.equal(relayRestarted(fullA, missingAccepts), false);
  assert.equal(relayRestarted(missingAccepts, fullC), false);
  assert.equal(relayMinute({ at: t0, load: fullA }, { at: t1, load: missingAccepts })!.sent, 6_000);
  assert.equal(relayMinute({ at: t0, load: fullA }, { at: t1, load: missingAccepts })!.accepts, 0);
  assert.equal(relayMinute({ at: t1, load: missingAccepts }, { at: t2, load: fullC })!.sent, 6_000);
  assert.equal(relayMinute({ at: t1, load: missingAccepts }, { at: t2, load: fullC })!.accepts, 0);

  // 3. Host-only scrape (`node_rx`/`node_tx` only, zero relay counters) never triggers a false restart.
  const hostOnly = relayLoad("node_rx 10012000\nnode_tx 20012000\n");
  assert.equal(relayRestarted(fullA, hostOnly), false);
  assert.equal(relayMinute({ at: t0, load: fullA }, { at: t1, load: hostOnly })!.sent, 0);

  // 4. Genuine restart with all 11 counters present where only `got_ping` drops still resets all counters.
  const realRestart = relayLoad(fullScrape({
    bytes_sent: 1_006_000,
    bytes_recv: 503_000,
    send_packets_sent: 5_030,
    send_packets_recv: 4_020,
    got_ping: 10,
    sent_pong: 505,
    accepts: 202,
    disconnects: 191,
  }));
  assert.equal(realRestart.present, ALL_COUNTER_BITS);
  assert.equal(relayRestarted(fullA, realRestart), true);
  assert.equal(relayMinute({ at: t0, load: fullA }, { at: t1, load: realRestart })!.sent, 1_006_000);
});

test("upgrade rebuild over pre-existing legacy partial samples never triggers a false restart on read-first or append-first paths", () => {
  const day = 1_800_000_000 - (1_800_000_000 % DAY);
  const t0 = day + 60;
  const t1 = day + 120;
  const t2 = day + 180;
  const t3 = day + 240;
  const url = "https://legacy-partial.relay.example";

  // Pre-upgrade samples stored without `present`: sample 1 omitted got_ping (`frames` dips 10_200 -> 9_755),
  // sample 2 omitted `accepts` (zero-filled to 0 while bytes keep climbing 1_006_000 -> 1_012_000).
  const legacyFull: Load = load({
    sent: 1_000_000, recv: 500_000, frames: 10_200, packets: 5_000, dropped: 10, accepts: 200, disconnects: 190,
  });
  const legacyMissingPing: Load = load({
    sent: 1_006_000, recv: 503_000, frames: 9_755, packets: 5_030, dropped: 10, accepts: 202, disconnects: 191,
  });
  const legacyZeroAccepts: Load = load({
    sent: 1_012_000, recv: 506_000, frames: 10_300, packets: 5_060, dropped: 10, accepts: 0, disconnects: 192,
  });
  assert.equal(legacyFull.present, undefined);
  assert.equal(relayRestarted(legacyFull, legacyMissingPing), false);
  assert.equal(relayRestarted(legacyMissingPing, legacyZeroAccepts), false);

  const legacySamples: Sample[] = [
    { at: t0, load: legacyFull },
    { at: t1, load: legacyMissingPing },
    { at: t2, load: legacyZeroAccepts },
  ];

  // 1. Read-first path after upgrade: daily bytes stay 12_000 (not 1_006_000+) and peak sent rate stays 100 B/s.
  const readSql = makePreUpgradeDb([[url, legacySamples]]);
  initRelayRollup(readSql);
  const expectedRead = relayLoadView(url, legacySamples, t2);
  assert.equal(expectedRead.today.bytes, 12_000);
  assert.equal(expectedRead.now?.sent, 100);
  assert.deepEqual(rolledView(readSql, url, t2), expectedRead);
  assert.deepEqual(rolledToday(readSql, url, t2), { bytes: 12_000, frames: 545 });

  // 2. Append-first path after upgrade: appending a new complete sample rebuilds without false reset.
  const appendSql = makePreUpgradeDb([[url, legacySamples]]);
  initRelayRollup(appendSql);
  const newComplete = relayLoad(fullScrape({
    bytes_sent: 1_018_000,
    bytes_recv: 509_000,
    send_packets_sent: 5_090,
    send_packets_recv: 4_060,
    got_ping: 515,
    sent_pong: 515,
    accepts: 208,
    disconnects: 193,
  }));
  assert.equal(newComplete.present, ALL_COUNTER_BITS);
  const nextSample: Sample = { at: t3, load: newComplete };
  const dirty = dirtyRelays(appendSql);
  appendSql.exec("INSERT OR REPLACE INTO samples (relay, at, load) VALUES (?, ?, ?)", url, nextSample.at, JSON.stringify(nextSample.load));
  samplesGone(appendSql, new Map(), url, dirty);
  rollUp(appendSql, url, nextSample.at, nextSample.load, t2, 0, dirty.has(url));

  const allSamples = [...legacySamples, nextSample];
  const expectedAppend = relayLoadView(url, allSamples, t3);
  assert.equal(expectedAppend.today.bytes, 18_000);
  assert.equal(expectedAppend.now?.sent, 100);
  assert.deepEqual(rolledView(appendSql, url, t3), expectedAppend);
  assert.deepEqual(rolledToday(appendSql, url, t3), expectedAppend.today);
});

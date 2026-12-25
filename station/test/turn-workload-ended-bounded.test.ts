// turn_workload_ended / turn_workload_by_id (station/src/store/turn-workload-ended.ts):
// verifies 0-row startup on stores > 64 turns, bounded 64-row backfill via `buildTurnWorkloadEnded`,
// O(log N) trigger maintenance across every SQLite write form (INSERT, INSERT OR REPLACE, UPDATE of
// id/session_key/kind/started_at/ended_at, UPDATE OR REPLACE, DELETE, NULL id, title/zero-duration exclusions),
// EXPLAIN QUERY PLAN proof of zero `turns` lookups on the covering path, and `stillfail-pion` parity
// across both fast-path (`complete=1`) and fallback (`complete=0`, zero 503).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BATCH } from "../src/store/turn-workload-ended.ts";
import { buildTurnWorkloadEnded } from "../src/store/legacy-said-builder.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";
import { turnWorkloadEndedReady, turnWorkloadEndedStep } from "./reference/backfill/turn-workload-ended.ts";
import { usageWorkload } from "./reference/usage-workload.ts";
import { readerSkip } from "./prereq.ts";

const Q0 = 1_795_860_000_000;
const Q_MS = 900_000;

const put = (
  store: Store,
  id: string | null,
  over: {
    session?: string;
    kind?: string;
    started?: number;
    ended?: number | null;
    outcome?: string | null;
    detail?: string | null;
    verb?: string;
  } = {},
) =>
  store
    .prepareCached(
      `${over.verb ?? "INSERT"} INTO turns
         (id, session_key, kind, started_at, ended_at, outcome, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      over.session ?? "s1",
      over.kind ?? "turn",
      over.started ?? 1000,
      over.ended === undefined ? null : over.ended,
      over.outcome ?? null,
      over.detail ?? "wide detail payload",
    );

const fill = (store: Store, n: number) => {
  const db = store.db;
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < n; i++) {
    const isTitle = i % 9 === 0;
    const isZero = i % 11 === 0;
    const started = 1000 + i * 10;
    const ended = i % 2 === 0 ? (isZero ? started : started + 500) : null;
    put(store, `t${String(i).padStart(4, "0")}`, {
      session: `s${i % 5}`,
      kind: isTitle ? "title" : "turn",
      started,
      ended,
    });
  }
  db.exec("COMMIT");
};

const dropLookup = (db: DatabaseSync) =>
  db.exec(`
    DROP TRIGGER turn_workload_add;
    DROP TRIGGER turn_workload_change;
    DROP TRIGGER turn_workload_drop;
    DROP TRIGGER turn_workload_id_add;
    DROP TRIGGER turn_workload_id_drop;
    DROP TRIGGER turn_workload_id_change;
    DROP TABLE turn_workload_ended;
    DROP TABLE turn_workload_by_id;
    DROP TABLE turn_workload_meta;
  `);

function oldStore(path: string, n: number) {
  const store = Store.open(path);
  try {
    fill(store, n);
    dropLookup(store.db);
  } finally {
    store.close();
  }
}

const meta = (db: DatabaseSync): Record<string, unknown> => ({
  ...db.prepare("SELECT complete, cursor, end_id FROM turn_workload_meta WHERE id = 1").get(),
});

const coveringRows = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT ended_at, id, session_key, started_at
       FROM turn_workload_ended ORDER BY ended_at, id`,
    )
    .all()
    .map((r) => ({ ...r }));

const byIdRows = (db: DatabaseSync) =>
  db.prepare("SELECT ended_at, id FROM turn_workload_by_id ORDER BY ended_at, id").all().map((r) => ({ ...r }));

const expectedCovering = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT ended_at, id, session_key, started_at
       FROM turns
       WHERE id IS NOT NULL AND ended_at IS NOT NULL AND started_at IS NOT NULL
         AND COALESCE(kind, '') != 'title' AND ended_at > started_at
       ORDER BY ended_at, id`,
    )
    .all()
    .map((r) => ({ ...r }));

const expectedById = (db: DatabaseSync) =>
  expectedCovering(db).map((r: any) => ({ ended_at: r.ended_at, id: r.id }));

function withDir(f: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "turn-workload-ended-"));
    try {
      await f(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a store of at most BATCH turns populates turn_workload_ended immediately at open", withDir((dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, BATCH);
  const store = Store.open(path);
  try {
    assert.deepEqual(meta(store.db), { complete: 1, cursor: null, end_id: null });
    assert.deepEqual(coveringRows(store.db), expectedCovering(store.db));
    assert.deepEqual(byIdRows(store.db), expectedById(store.db));
  } finally {
    store.close();
  }
}));

test("a larger old store opens with turn_workload_ended empty and backfills in bounded 64-row steps", withDir(async (dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, 200);
  const store = Store.open(path);
  let builder: ReturnType<typeof buildTurnWorkloadEnded> | null = null;
  try {
    const end = (store.db.prepare("SELECT MAX(rowid) AS m FROM turns").get() as { m: number }).m;
    assert.deepEqual(meta(store.db), { complete: 0, cursor: null, end_id: end });
    assert.deepEqual(coveringRows(store.db), [], "opening copies 0 rows on >64-turn stores");
    assert.equal(turnWorkloadEndedReady(store.db), false);

    assert.deepEqual(turnWorkloadEndedStep(store.db), { done: false, visited: BATCH });
    // Concurrent writes while backfilling: triggers keep both tables consistent.
    put(store, "new1", { session: "s0", started: 8000, ended: 9000 });
    store.db.prepare("UPDATE turns SET ended_at = 7000 WHERE id = 't0001'").run();
    store.db.prepare("UPDATE turns SET ended_at = 7100, kind = 'turn' WHERE id = 't0151'").run();
    store.db.prepare("DELETE FROM turns WHERE id = 't0002' OR id = 't0160'").run();

    const previous = Promise.withResolvers<void>();
    builder = buildTurnWorkloadEnded(store, previous.promise);
    previous.resolve();
    assert.equal(await builder.ready, true);
    assert.equal(turnWorkloadEndedReady(store.db), true);
    assert.deepEqual(coveringRows(store.db), expectedCovering(store.db));
    assert.deepEqual(byIdRows(store.db), expectedById(store.db));

    // Verify EXPLAIN QUERY PLAN uses only turn_workload_ended PK seek and never touches `turns`.
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT s.rowid, w.started_at, w.ended_at
         FROM turn_workload_ended w
         JOIN sessions s ON s.key = w.session_key
         WHERE w.ended_at > ? AND w.started_at < ? AND (s.ws = ? OR s.ws IS NULL)`,
      )
      .all(1500, 10000, "ws1") as { detail: string }[];
    const details = plan.map((p) => p.detail).join(" | ");
    assert.equal(/\bturns\b/.test(details), false, `covering query must not touch turns table: ${details}`);
    assert.equal(details.includes("SEARCH w USING PRIMARY KEY"), true, `expected PK range seek on turn_workload_ended: ${details}`);
  } finally {
    await builder?.close();
    store.close();
  }
}));

test("every way a turn is written keeps turn_workload_ended in exact sync with turns", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  const same = (what: string) => {
    assert.deepEqual(coveringRows(db), expectedCovering(db), `${what} (covering)`);
    assert.deepEqual(byIdRows(db), expectedById(db), `${what} (by_id)`);
  };
  try {
    put(store, "a", { session: "s1", started: 1000, ended: null });
    put(store, "b", { session: "s1", started: 1000, ended: 2500 });
    put(store, "t-title", { session: "s1", kind: "title", started: 1000, ended: 2600 });
    put(store, "t-zero", { session: "s1", started: 2000, ended: 2000 });
    put(store, "t-neg", { session: "s1", started: 3000, ended: 2500 });
    same("initial inserts incl. running, title, zero/negative duration");

    db.prepare("UPDATE turns SET ended_at = 3000 WHERE id = 'a'").run();
    same("running -> ended");
    db.prepare("UPDATE turns SET ended_at = 3500, started_at = 1200 WHERE id = 'a'").run();
    same("ended_at and started_at updated");
    db.prepare("UPDATE turns SET session_key = 's2' WHERE id = 'a'").run();
    same("session_key updated with same ended_at");
    db.prepare("UPDATE turns SET kind = 'title' WHERE id = 'a'").run();
    same("kind -> title removes from turn_workload_ended");
    db.prepare("UPDATE turns SET kind = 'turn' WHERE id = 'a'").run();
    same("kind -> turn restores to turn_workload_ended");
    db.prepare("UPDATE turns SET ended_at = 1200 WHERE id = 'a'").run();
    same("ended_at <= started_at removes from turn_workload_ended");
    db.prepare("UPDATE turns SET ended_at = 3600 WHERE id = 'a'").run();
    db.prepare("UPDATE turns SET ended_at = NULL WHERE id = 'a'").run();
    same("reopened ended_at -> NULL");
    db.prepare("UPDATE turns SET ended_at = 3700 WHERE id = 'a'").run();
    db.prepare("UPDATE turns SET id = 'a2' WHERE id = 'a'").run();
    same("id renamed");
    db.prepare("UPDATE turns SET detail = 'unrelated wide column update' WHERE id = 'a2'").run();
    same("unrelated column update");
    db.prepare("DELETE FROM turns WHERE id = 'b'").run();
    same("deleted");

    // INSERT OR REPLACE: ended -> running removes old row under recursive_triggers=OFF
    put(store, "e", { session: "s1", started: 1000, ended: 4000 });
    same("before INSERT OR REPLACE");
    put(store, "e", { session: "s1", started: 1000, ended: null, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE ended -> running removes old row");
    assert.equal(coveringRows(db).some((r: any) => r.id === "e"), false);

    // INSERT OR REPLACE: ended -> ended with new session_key & ended_at
    put(store, "e", { session: "s1", started: 1000, ended: 4100, verb: "INSERT OR REPLACE" });
    put(store, "e", { session: "s3", started: 1500, ended: 4200, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE ended -> ended updates covering row cleanly");

    // UPDATE OR REPLACE replacing an existing ended turn with a title turn
    put(store, "f", { session: "s1", kind: "title", started: 1000, ended: 4300 });
    db.prepare("UPDATE OR REPLACE turns SET id = 'e' WHERE id = 'f'").run();
    same("UPDATE OR REPLACE by id with title turn removes replaced id");

    // NULL id handling
    put(store, null, { session: "s1", started: 1000, ended: 5000 });
    same("NULL id ignored cleanly");
    db.prepare("UPDATE turns SET id = 'k' WHERE id IS NULL").run();
    same("NULL id assigned");
    db.prepare("UPDATE turns SET id = NULL WHERE id = 'k'").run();
    same("id cleared back to NULL");
  } finally {
    store.close();
  }
});

const nativeReaderBinary = pionBinary();

test(
  "stillfail-pion usageWorkload turn_workload_ended fast path matches fallback and reference byte-for-byte",
  { skip: readerSkip(nativeReaderBinary, "stillfail-pion binary not built") },
  withDir(async (dir) => {
    const path = join(dir, "stillfail.db");
    const store = Store.open(path);
    const readers = readersOf(dir, nativeReaderBinary!);
    try {
      const db = store.db;
      db.prepare(
        `INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws)
         VALUES('s-home','chat','thread','T','u','claude','cc','/w','st-1',1,1,'ws-a'),
               ('s-null','chat','thread','T','u','claude','cc','/w','st-2',1,1,NULL),
               ('s-other','chat','thread','T','u','claude','cc','/w','st-3',1,1,'ws-b')`,
      ).run();

      put(store, "t-home-1", { session: "s-home", started: Q0, ended: Q0 + 300_000 });
      put(store, "t-home-2", { session: "s-home", started: Q0 + 150_000, ended: Q0 + 600_000 });
      put(store, "t-home-title", { session: "s-home", kind: "title", started: Q0, ended: Q0 + 900_000 });
      put(store, "t-home-zero", { session: "s-home", started: Q0 + 100_000, ended: Q0 + 100_000 });
      put(store, "t-null-1", { session: "s-null", started: Q0 + 60_000, ended: Q0 + 480_000 });
      put(store, "t-other-1", { session: "s-other", started: Q0, ended: Q0 + 900_000 });
      put(store, "t-straddle", { session: "s-home", started: Q0 - 120_000, ended: Q0 + 120_000 });
      // (a turn with no id, as `turns.id` allows: neither path counts it, as the covering table never holds one)
      put(store, null, { session: "s-home", started: Q0 + 30_000, ended: Q0 + 840_000 });
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM turns WHERE id IS NULL").get() as { n: number }).n, 1);

      const viewers: Array<Record<string, unknown> | null> = [
        { workspace: "ws-a", home: true },
        { workspace: "ws-a", home: false },
        { workspace: "ws-b", home: false },
        { workspace: "bad/ws", home: true },
        { workspace: null, home: false },
        null,
      ];
      for (const viewer of viewers) {
        const req = {
          from: String(Q0),
          to: String(Q0 + Q_MS),
          stepMs: String(Q_MS),
          asOf: String(Q0 + Q_MS),
          viewer,
        };
        const fastPion = JSON.parse(await readers.read("usageWorkload", req, "en"));
        const fastRef = usageWorkload(store as any, req);
        assert.deepStrictEqual(fastPion, fastRef, `fast path pion vs ref for viewer=${JSON.stringify(viewer)}`);

        // Flip turn_workload_meta.complete = 0 -> must seamlessly fall back to turns INDEXED BY turns_ended with ZERO 503!
        db.prepare("UPDATE turn_workload_meta SET complete = 0 WHERE id = 1").run();
        try {
          const fbPion = JSON.parse(await readers.read("usageWorkload", req, "en"));
          const fbRef = usageWorkload(store as any, req);
          assert.deepStrictEqual(fbPion, fastPion, `fallback pion vs fast pion for viewer=${JSON.stringify(viewer)}`);
          assert.deepStrictEqual(fbRef, fastRef, `fallback ref vs fast ref for viewer=${JSON.stringify(viewer)}`);
        } finally {
          db.prepare("UPDATE turn_workload_meta SET complete = 1 WHERE id = 1").run();
        }
      }
    } finally {
      readers.close();
      store.close();
    }
  }),
);

// usageworkload.pion TURN_WORKLOAD_ENDED_SQL and SESSIONS_WS_OF_SQL, as the reader runs them: the ended turns of a
// window from the covering lookup alone, then each session's workspace once from its covering index.
const TURN_WORKLOAD_ENDED_SQL =
  "SELECT w.session_key, w.started_at, w.ended_at FROM turn_workload_ended w WHERE w.ended_at > ?1 AND w.started_at < ?2";
const SESSIONS_WS_OF_SQL =
  "SELECT s.key, s.ws FROM json_each(?1) k CROSS JOIN sessions s INDEXED BY sessions_ws ON s.key = k.value";

const planOf = (db: DatabaseSync, sql: string, ...params: Array<string | number>) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((p) => p.detail);

const addSession = (store: Store, key: string, ws: string | null, running = 0) =>
  store
    .prepareCached(
      `INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws,running)
       VALUES(?,'chat','thread','T','u','claude','cc','/w',?,1,1,?,?)`,
    )
    .run(key, `st-${key}`, ws, running);

test("the ended turns of a window read turn_workload_ended alone and each session's workspace once from sessions_ws", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 300; i++) addSession(store, `s${i}`, i % 3 === 0 ? null : `ws-${i % 4}`);
    for (let i = 0; i < 3000; i++) put(store, `t${i}`, { session: `s${i % 300}`, started: 1000 + i * 10, ended: 1500 + i * 10 });
    db.exec("COMMIT");
    for (const analyzed of [false, true]) {
      if (analyzed) db.exec("ANALYZE");
      const turns = planOf(db, TURN_WORKLOAD_ENDED_SQL, 2000, 20000);
      assert.deepEqual(turns, ["SEARCH w USING PRIMARY KEY (ended_at>?)"], `analyzed=${analyzed}`);
      const sessions = planOf(db, SESSIONS_WS_OF_SQL, JSON.stringify(["s1", "s2", "missing"]));
      assert.equal(sessions.length, 2, `analyzed=${analyzed}: ${sessions.join(" | ")}`);
      assert.match(sessions[0]!, /^SCAN k VIRTUAL TABLE INDEX /, `analyzed=${analyzed}`);
      assert.equal(sessions[1], "SEARCH s USING COVERING INDEX sessions_ws (key=?)", `analyzed=${analyzed}`);
    }
  } finally {
    store.close();
  }
});

/// A small deterministic generator, so a failing case is the same every run.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test(
  "stillfail-pion usageWorkload looks each session up once and matches the reference for orphans, workspaces and old stores",
  { skip: readerSkip(nativeReaderBinary, "stillfail-pion binary not built") },
  withDir(async (dir) => {
    const path = join(dir, "stillfail.db");
    const store = Store.open(path);
    const readers = readersOf(dir, nativeReaderBinary!);
    try {
      const db = store.db;
      const rnd = prng(1307);
      const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
      const wss = ["ws-a", "ws-b", null, "ws-c"];
      db.exec("BEGIN IMMEDIATE");
      // More sessions than one lookup takes (1,000 keys), most at work once (sparse), some many times (dense).
      const keys: string[] = [];
      for (let i = 0; i < 1300; i++) {
        const key = `s${String(i).padStart(4, "0")}`;
        keys.push(key);
        addSession(store, key, pick(wss), i % 97 === 0 ? 1 : 0);
      }
      let n = 0;
      for (const key of keys) {
        const turns = key.endsWith("0") ? 12 : 1;
        for (let k = 0; k < turns; k++) {
          const started = Q0 - Q_MS + Math.floor(rnd() * 3 * Q_MS);
          put(store, `t${n++}`, { session: key, started, ended: started + 1 + Math.floor(rnd() * Q_MS) });
        }
      }
      // A running session's open turn, the only ones in the last quarter.
      const running = keys.filter((_, i) => i % 97 === 0);
      for (const key of running) put(store, `open-${key}`, { session: key, started: Q0 + 2 * Q_MS + 1000, ended: null });
      // Turns of sessions with no row (the turns of a session gone): never counted, whoever looks; alone in the last
      // quarter, so counting them would show.
      for (let i = 0; i < 40; i++) put(store, `orphan-${i}`, { session: `gone-${i % 7}`, started: Q0 + 3 * Q_MS + 1000 * i, ended: Q0 + 4 * Q_MS - 1 });
      db.exec("COMMIT");

      const viewers: Array<Record<string, unknown> | null> = [
        { workspace: "ws-a", home: true },
        { workspace: "ws-a", home: false },
        { workspace: "ws-b", home: false },
        { workspace: "ws-c", home: true },
        { workspace: "bad/ws", home: true },
        { workspace: null, home: false },
        { workspace: 7, home: false },
        null,
      ];
      const req = (viewer: Record<string, unknown> | null) => ({
        from: String(Q0),
        to: String(Q0 + 4 * Q_MS),
        stepMs: String(Q_MS),
        asOf: String(Q0 + 4 * Q_MS),
        viewer,
      });
      const agents = (out: any) => out.buckets.map((b: any) => [b.agentAvgMilli, b.agentPeak]);
      const check = async (what: string) => {
        for (const viewer of viewers) {
          const pion = JSON.parse(await readers.read("usageWorkload", req(viewer), "en"));
          const ref = usageWorkload(store as any, req(viewer));
          assert.deepStrictEqual(pion, ref, `${what}: pion vs ref for viewer=${JSON.stringify(viewer)}`);
        }
      };
      // (the fixture is not empty for a workspace, and the orphans' quarter shows the running sessions alone)
      const home = usageWorkload(store as any, req({ workspace: "ws-a", home: true })) as any;
      assert.ok(agents(home).slice(0, 3).every(([avg]: number[]) => avg > 0), JSON.stringify(agents(home)));
      const runningSeen = (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE running = 1 AND (ws = 'ws-a' OR ws IS NULL)").get() as { n: number }).n;
      assert.ok(runningSeen > 0);
      assert.deepEqual(agents(home)[3], [runningSeen * 1000, runningSeen]);
      const none = usageWorkload(store as any, req({ workspace: 7, home: false })) as any;
      assert.ok(agents(none).every(([avg, peak]: number[]) => avg === 0 && peak === 0));

      await check("covering lookup");
      db.prepare("UPDATE turn_workload_meta SET complete = 0 WHERE id = 1").run();
      await check("turns while the lookup is built");
      db.prepare("UPDATE turn_workload_meta SET complete = 1 WHERE id = 1").run();
      db.exec("DROP INDEX sessions_ws");
      await check("a store from before sessions_ws");
    } finally {
      readers.close();
      store.close();
    }
  }),
);

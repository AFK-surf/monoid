import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { HUB_METRICS, type HubLoad } from "../src/hub-load.ts";
import { initHubLoad, nextHubRefresh, pruneHubLoad, putHubLoad } from "../src/hub-load-store.ts";
import { HUB_DAY, hubMidnight } from "../src/hub-load-view.ts";
import { harness } from "./harness.ts";

function makeSql(db: DatabaseSync): SqlStorage {
  return {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      if (bindings.length === 0 && query.includes(";")) {
        db.exec(query);
        return {
          toArray: () => [] as T[],
          one: () => { throw new Error("no rows"); },
        };
      }
      const stmt = db.prepare(query);
      const isRead = /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(query) || /\bRETURNING\b/i.test(query);
      const rows = isRead ? (stmt.all(...(bindings as SQLInputValue[])) as T[]) : (stmt.run(...(bindings as SQLInputValue[])), [] as T[]);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
          return rows[0]!;
        },
      };
    },
  } as unknown as SqlStorage;
}

function loadOf(hub_id: string, time: number, overrides: Partial<HubLoad> = {}): HubLoad {
  return {
    ...(Object.fromEntries(HUB_METRICS.map((key) => [key, 0])) as Record<(typeof HUB_METRICS)[number], number>),
    hub_id,
    time,
    nats_connected: true,
    ...overrides,
  };
}

test("nextHubRefresh drives retention alarms until hub_pods, hub_slots, and hub_daily are all empty", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const sql = makeSql(db);
    initHubLoad(sql);
    const day = 20_000 * HUB_DAY;
    const t0 = day + 3600;
    const t1 = t0 + 60;
    assert.equal(putHubLoad(sql, loadOf("hub-a", t0, { bytes_in: 100 }), t0), true);
    assert.equal(putHubLoad(sql, loadOf("hub-a", t1, { bytes_in: 700, active_stations: 2 }), t1), true);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hub_daily").one().n, 1);

    let now = t1;
    let steps = 0;
    for (;;) {
      const next = nextHubRefresh(sql, now);
      if (!Number.isFinite(next)) break;
      assert.ok(next > now, `expected strict forward progress: next=${next} <= now=${now}`);
      steps++;
      assert.ok(steps <= 12, `too many alarm steps (${steps})`);
      now = next;
      pruneHubLoad(sql, now);
    }

    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hub_pods").one().n, 0);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hub_slots").one().n, 0);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hub_daily").one().n, 0);
    assert.equal(nextHubRefresh(sql, now), Infinity);
  } finally {
    db.close();
  }
});

test("nextHubRefresh schedules retention pruning for an orphaned hub_pods row when hub_slots is empty", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const sql = makeSql(db);
    initHubLoad(sql);
    const day = 20_000 * HUB_DAY;
    const at = day + 3600;
    sql.exec("INSERT INTO hub_pods (pod, at, load) VALUES (?, ?, ?)", "hub-orphan", at, JSON.stringify(loadOf("hub-orphan", at)));

    const pastDayView = at + HUB_DAY + 2;
    const due = nextHubRefresh(sql, pastDayView);
    assert.ok(Number.isFinite(due) && due > pastDayView, `expected finite retention deadline > ${pastDayView}, got ${due}`);

    pruneHubLoad(sql, due);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hub_pods").one().n, 0);
    assert.equal(nextHubRefresh(sql, due), Infinity);
  } finally {
    db.close();
  }
});

test("RelayLoad alarms prune hub_pods, hub_slots, and hub_daily completely once Hub pods stop reporting", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = (await h.object("RELAY_LOAD", "primary")) as unknown as {
    recordHubLoad(load: HubLoad): Promise<void>;
    hubAlarmAt(): Promise<number | null>;
    runHubAlarm(): Promise<void>;
    hubRows(): Promise<{ pods: number; slots: number }>;
    sqlRows(query: string, ...bindings: unknown[]): Promise<Record<string, unknown>[]>;
  };

  let curNow = h.now();
  const advanceTo = async (targetSec: number) => {
    const delta = targetSec - curNow;
    if (delta > 0) {
      const res = await h.fetch("/__test/later", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seconds: delta }),
      });
      assert.equal(res.status, 200);
      curNow = ((await res.json()) as { now: number }).now;
    }
  };

  const day = hubMidnight(curNow) + HUB_DAY;
  const t0 = day + 3600;
  const t1 = t0 + 30;
  await advanceTo(t0);
  await db.recordHubLoad(loadOf("hub-a", t0, { bytes_out: 100 }));
  await advanceTo(t1);
  await db.recordHubLoad(loadOf("hub-a", t1, { bytes_out: 1300 }));
  assert.equal((await db.sqlRows("SELECT day FROM hub_daily")).length, 1);

  let steps = 0;
  for (;;) {
    const alarmAt = await db.hubAlarmAt();
    if (alarmAt === null) break;
    const dueSec = Math.ceil(alarmAt / 1000);
    assert.ok(dueSec > curNow, `alarm dueSec=${dueSec} must advance past now=${curNow}`);
    steps++;
    assert.ok(steps <= 12, `too many alarm steps (${steps})`);
    await advanceTo(dueSec);
    await db.runHubAlarm();
  }

  const rows = await db.hubRows();
  assert.deepEqual({ pods: rows.pods, slots: rows.slots }, { pods: 0, slots: 0 });
  assert.equal((await db.sqlRows("SELECT day FROM hub_daily")).length, 0);
  assert.equal(await db.hubAlarmAt(), null);
});

import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb } from "../src/directory/db.ts";
import { DirectoryOutbox } from "../src/directory/outbox.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

function makeHarness() {
  const sqlite = new DatabaseSync(":memory:");
  const plans: string[] = [];
  let writes = 0;
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      assert.ok(args.length <= 100);
      const trimmed = query.trim();
      if (/^\s*(SELECT|UPDATE|DELETE)\b.*\boutbox\b/i.test(trimmed)) {
        for (const row of sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args)) {
          plans.push(String(row.detail));
        }
      }
      if (!args.length && trimmed.includes(";")) {
        sqlite.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
        const rows = sqlite.prepare(query).all(...args).map((r) => ({ ...(r as Record<string, unknown>) }));
        return { toArray: () => rows, rowsWritten: rows.length };
      }
      writes++;
      const info = sqlite.prepare(query).run(...args);
      return { toArray: () => [], rowsWritten: Number(info.changes) };
    },
  };
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        sqlite.exec("BEGIN");
        try {
          const out = fn();
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState;

  const db = new DirectoryDb(ctx, {} as Env);
  initSchema(db, migrations);
  const outbox = new DirectoryOutbox(db);
  const seed = (key: string, frame: string, tries = 0, nextAt = 0, kind = "account") => {
    db.run("INSERT INTO outbox (kind, key, body, tries, next_at) VALUES (?, ?, ?, ?, ?)", kind, key, JSON.stringify({ frames: [frame] }), tries, nextAt);
  };
  return { sqlite, db, outbox, seed, plans, writeCount: () => writes, resetWrites: () => { writes = 0; } };
}

test("next does not hide another target retry at or before lastFlush when a different target was restored", () => {
  const { sqlite, outbox, seed, plans } = makeHarness();
  try {
    seed("a", "first", 1, 100);
    seed("b", "second", 0, 0);

    const targets = [...outbox.due(100)];
    assert.deepEqual(targets.map((t) => t.key), ["a", "b"]);
    const [targetA, targetB] = targets as [typeof targets[number], typeof targets[number]];

    // Target a's retry write rolled back (remains tries=1, next_at=100) and is restored.
    outbox.restore(targetA);
    // Target b's send failed after a backward wall-clock jump, recording next_at=92 <= lastFlush(100).
    outbox.retry(targetB.ids, 1, 92);

    assert.equal(outbox.next(), 92);
    assert.ok(!plans.some((p) => /SCAN outbox\b/.test(p)), plans.join("\n"));

    // Once target b succeeds, target a's rolled-back row (next_at=100) must not force an immediate alarm.
    outbox.sent(targetB, targetB.ids.slice());
    assert.equal(outbox.next(), null);
  } finally {
    sqlite.close();
  }
});

test("due dispatches restored targets in ascending first-id order even without retries", () => {
  const { sqlite, outbox, seed } = makeHarness();
  try {
    seed("a", "1");
    seed("b", "2");
    seed("c", "3");

    const targets = [...outbox.due(100)];
    assert.deepEqual(targets.map((t) => t.key), ["a", "b", "c"]);
    const [targetA, targetB, targetC] = targets as [typeof targets[number], typeof targets[number], typeof targets[number]];

    outbox.sent(targetB, targetB.ids.slice());
    // Restore in reverse order (c then a); dispatch must still follow ascending first due id.
    outbox.restore(targetC);
    outbox.restore(targetA);

    assert.deepEqual([...outbox.due(102)].map((t) => t.key), ["a", "c"]);
  } finally {
    sqlite.close();
  }
});

test("due heals a due retry row missing from #targets instead of yielding undefined", () => {
  const { sqlite, db, outbox, seed } = makeHarness();
  try {
    seed("a", "1", 1, 100);
    seed("b", "2", 0, 0);
    const targets = [...outbox.due(100)];
    const targetB = targets.find((t) => t.key === "b")!;
    // Remove target b from #targets, then simulate a surviving retry row below #through.
    outbox.sent(targetB, targetB.ids.slice());
    db.run("INSERT INTO outbox (id, kind, key, body, tries, next_at) VALUES (2, 'account', 'b', ?, 1, 100)", JSON.stringify({ frames: ["recovered"] }));

    const nextDue = [...outbox.due(100)];
    assert.ok(nextDue.every((t) => t !== undefined));
    assert.deepEqual(nextDue.map((t) => [t.key, t.ids]), [["a", [1]], ["b", [2]]]);
  } finally {
    sqlite.close();
  }
});

test("sent clears drained targets from restored/fresh state and only removes acknowledged ids", () => {
  const { sqlite, outbox, seed } = makeHarness();
  try {
    seed("a", "1");
    seed("a", "2");
    const [targetA] = [...outbox.due(100)];
    assert.ok(targetA);
    assert.deepEqual(targetA.ids, [1, 2]);

    // Duplicate sent([1]) must not silently drop unsent id 2.
    outbox.sent(targetA, [1]);
    outbox.sent(targetA, [1]);
    assert.deepEqual(targetA.ids, [2]);

    // Restoring and then draining must not leave an empty dead target in the next due() batch.
    outbox.restore(targetA);
    outbox.sent(targetA, [2]);
    assert.deepEqual(targetA.ids, []);
    assert.deepEqual([...outbox.due(101)], []);
  } finally {
    sqlite.close();
  }
});

test("restore ignores empty targets so due never yields dead entries or NaN sort keys", () => {
  const { sqlite, outbox, seed } = makeHarness();
  try {
    seed("a", "1");
    seed("b", "2", 1, 100);
    const [targetA, targetB] = [...outbox.due(100)];
    assert.ok(targetA && targetB);

    outbox.sent(targetA, targetA.ids.slice());
    assert.deepEqual(targetA.ids, []);
    outbox.restore(targetA);

    const nextDue = [...outbox.due(100)];
    assert.deepEqual(nextDue.map((t) => [t.key, t.ids]), [["b", [2]]]);
  } finally {
    sqlite.close();
  }
});

test("read, sent, retry, and maxTries handle empty id lists without wasted SQLite writes", () => {
  const { sqlite, outbox, seed, writeCount, resetWrites } = makeHarness();
  try {
    seed("a", "1");
    const [targetA] = [...outbox.due(100)];
    assert.ok(targetA);

    resetWrites();
    assert.deepEqual(outbox.read([]), []);
    assert.equal(outbox.maxTries([]), 0);
    assert.equal(outbox.maxTries([9999]), 0);
    outbox.sent(targetA, []);
    outbox.retry([], 1, 200);
    assert.equal(writeCount(), 0);
    assert.deepEqual(targetA.ids, [1]);
  } finally {
    sqlite.close();
  }
});

import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryLocks } from "../src/directory/locks.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";
import { signer } from "./lock-signer.ts";

const NOW = 1_900_000_000;
const WS = "01J00000000000000000000001";
const NEWCOMER = "sub-newcomer";
const BASE = "ab".repeat(32);

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW * 1000 });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const storage = {
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        if (!args.length && !/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          sqlite.exec(query);
          return { toArray: () => [] };
        }
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(fn: () => T): T {
      sqlite.exec("BEGIN");
      try {
        const result = fn();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });

  const owner = "sub-owner-0";
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'SafeTeam', ?, ?)", WS, owner, NOW);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'owner0@example.test', 'Owner 0', '', ?)", owner, NOW);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'newcomer@example.test', 'Newcomer', '', ?)", NEWCOMER, NOW);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", WS, owner, NOW);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'member', ?)", WS, NEWCOMER, NOW);

  const locks = new DirectoryLocks(db, { changed() { return null; }, stationCap() { return 10; } } as unknown as DirectoryHost, new Set());
  const genesis = await signer(owner).genesis(WS);
  await locks.appendLock(owner, WS, [genesis]);
  const reqBody = JSON.stringify({ kind: "app", label: "Newcomer Mac", sign_key: null, endpoints: [] });
  db.run("INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES (?, ?, ?, ?, ?)", WS, BASE, NEWCOMER, reqBody, NOW);
  return { db, locks, owner };
}

function pushId(n: number): string {
  return `01J00000000000000000${String(n).padStart(6, "0")}`;
}

test("lockRequestNotify keeps the 200 newest manager push registrations when managers exceed the cap", async (t) => {
  const { db, locks } = await setup(t);
  // Eight managers with 30 registrations each (under LIMITS.pushPerUser = 32, 240 total > LOCK_PUSHES_MOST = 200).
  for (let m = 1; m < 8; m++) {
    const sub = `sub-owner-${m}`;
    db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, ?, ?, '', ?)", sub, `owner${m}@example.test`, `Owner ${m}`, NOW);
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'admin', ?)", WS, sub, NOW);
  }
  for (let i = 1; i <= 240; i++) {
    const sub = `sub-owner-${(i - 1) % 8}`;
    db.run(
      "INSERT INTO push (id, sub, sid, kind, token, created, lang) VALUES (?, ?, ?, 'fcm', ?, ?, 'en')",
      pushId(i), sub, `sid-${i}`, `tok-${i}`, NOW + i,
    );
  }

  const out = locks.lockRequestNotify(NEWCOMER, WS, BASE);
  assert.ok(out.notify);
  assert.equal(out.notify.devices.length, 200);
  const ids = out.notify.devices.map((d) => d.id);
  assert.equal(ids[0], pushId(240), "newest manager registration must be first");
  assert.equal(ids[199], pushId(41), "oldest retained registration must be #41");
  assert.ok(!ids.includes(pushId(1)), "oldest registrations past the 200 cap must be dropped, not newest");
});

test("lockRequestNotify and readyLockRequest order push registrations newest-first for shared-device deduplication", async (t) => {
  const { db, locks, owner } = await setup(t);
  const admin = "sub-admin-1";
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'admin1@example.test', 'Admin 1', '', ?)", admin, NOW);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'admin', ?)", WS, admin, NOW);

  // Two managers registered on the same physical FCM token: older registration in en, newer in zh.
  db.run("INSERT INTO push (id, sub, sid, kind, token, created, lang) VALUES (?, ?, 'sid-1', 'fcm', 'shared-token', ?, 'en')", pushId(1), owner, NOW + 1);
  db.run("INSERT INTO push (id, sub, sid, kind, token, created, lang) VALUES (?, ?, 'sid-2', 'fcm', 'shared-token', ?, 'zh')", pushId(2), admin, NOW + 2);

  const ask = locks.lockRequestNotify(NEWCOMER, WS, BASE);
  assert.ok(ask.notify);
  assert.deepEqual(
    ask.notify.devices.map((d) => ({ id: d.id, lang: d.lang })),
    [
      { id: pushId(2), lang: "zh" },
      { id: pushId(1), lang: "en" },
    ],
  );

  // Newcomer has an older and a newer push registration: readyLockRequest returns newest first too.
  db.run("INSERT INTO push (id, sub, sid, kind, token, created, lang) VALUES (?, ?, 'sid-10', 'fcm', 'newcomer-old', ?, 'en')", pushId(10), NEWCOMER, NOW + 10);
  db.run("INSERT INTO push (id, sub, sid, kind, token, created, lang) VALUES (?, ?, 'sid-11', 'fcm', 'newcomer-new', ?, 'zh')", pushId(11), NEWCOMER, NOW + 11);

  const ready = locks.readyLockRequest(owner, WS, BASE);
  assert.ok(ready.notify);
  assert.deepEqual(
    ready.notify.devices.map((d) => ({ id: d.id, lang: d.lang })),
    [
      { id: pushId(11), lang: "zh" },
      { id: pushId(10), lang: "en" },
    ],
  );
});

import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { clock } from "../src/auth.ts";
import { DirectoryAdmin } from "../src/directory/admin.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { HOURS_KEPT } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

function makeHarness(sockets: WebSocket[] = []) {
  const sqlite = new DatabaseSync(":memory:");
  let queryCount = 0;
  const sql = {
    databaseSize: 4096,
    exec(query: string, ...args: SQLInputValue[]) {
      queryCount++;
      const trimmed = query.trim();
      if (!args.length && trimmed.includes(";")) {
        sqlite.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
        const rows = sqlite.prepare(query).all(...args).map((r) => ({ ...(r as Record<string, unknown>) }));
        return { toArray: () => rows, rowsWritten: rows.length };
      }
      const info = sqlite.prepare(query).run(...args);
      return { toArray: () => [], rowsWritten: Number(info.changes) };
    },
  };
  const ctx = {
    getWebSockets: () => sockets,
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

  const db = new DirectoryDb(ctx, { PUBLIC_ORIGIN: "https://cloud.example.test", RELAY_URL: "https://relay.example.test" } as unknown as Env);
  initSchema(db, migrations);

  const host = {
    tell: () => {},
    tellAdmins: () => {},
    tellEphemeral: () => {},
    adminChanged: () => {},
    flushDevices: () => {},
    meshRelays: () => [],
  } as unknown as DirectoryHost;

  const admin = new DirectoryAdmin(db, host, () => undefined);
  return { sqlite, db, admin, queries: () => queryCount, resetQueries: () => { queryCount = 0; } };
}

test("adminLocks skips corrupt and non-object lock_entries head JSON instead of failing SQLite", () => {
  const { sqlite, db, admin } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    db.run(
      `INSERT INTO workspaces (id, name, created_by, created_at) VALUES
        ('w1', 'Linear', 'u1', ?), ('w2', 'Moved', 'u1', ?), ('w3', 'Corrupt', 'u1', ?), ('w4', 'NullHead', 'u1', ?)`,
      nowSec,
      nowSec,
      nowSec,
      nowSec,
    );
    db.run(
      `INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES
        ('w1', 0, 'h1', '{"kind":"genesis","at":1700000000}'),
        ('w2', 0, 'h2', '{"kind":"moved","at":1699999900}'),
        ('w3', 0, 'h3', '{corrupt'),
        ('w4', 0, 'h4', 'null')`,
    );

    const inv = admin.adminLocks();
    assert.equal(inv.linear, 1);
    assert.equal(inv.moved, 1);
    assert.equal(inv.disabled, 0);
    assert.deepEqual(inv.moved_workspaces.map((w) => w.id), ["w2"]);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("adminLoad bounds hourly buckets after a clock step-back and tolerates null or throwing socket attachments", () => {
  const sockets = [
    { deserializeAttachment: () => ({ sub: "u1" }) },
    { deserializeAttachment: () => ({ station: "s1", dropped: false }) },
    { deserializeAttachment: () => null },
    { deserializeAttachment: () => { throw new Error("closed"); } },
  ] as unknown as WebSocket[];
  const { sqlite, db, admin } = makeHarness(sockets);
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    const nowHour = Math.floor(nowSec / 3600);
    db.run("INSERT INTO hits (hour, family, n) VALUES (?, 'workspaces', 5), (?, 'workspaces', 99)", nowHour, nowHour + 3);

    const load = admin.adminLoad();
    assert.equal(load.calls.families.workspaces?.length, HOURS_KEPT);
    assert.equal(load.calls.families.workspaces?.at(-1), 5);
    assert.deepEqual(load.held, { devices: 1, stations: 1 });
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("noteOperator refreshes seen_at after a backward wall-clock jump", () => {
  const { sqlite, db, admin } = makeHarness();
  const origNow = clock.now;
  try {
    let nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;

    admin.noteOperator("op1", "op@example.test");
    assert.equal(db.one("SELECT seen_at FROM operators WHERE sub = 'op1'")?.seen_at, nowSec);

    nowSec -= 60;
    admin.noteOperator("op1", "op2@example.test");
    const row = db.one("SELECT email, seen_at FROM operators WHERE sub = 'op1'");
    assert.equal(row?.seen_at, nowSec);
    assert.equal(row?.email, "op2@example.test");
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("verifyAdminKey updates last_used_at after a backward wall-clock jump", () => {
  const { sqlite, db, admin } = makeHarness();
  const origNow = clock.now;
  try {
    let nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'admin@example.test', 'admin@example.test', 'Admin', ?)", nowSec);
    db.run(
      "INSERT INTO admin_keys (id, name, prefix, key_hash, scopes, created_by, created_by_email, created_at, last_used_at) VALUES ('ak_1', 'Key', 'sfa_12345678', 'h1', '[\"read\"]', 'u1', 'admin@example.test', ?, ?)",
      nowSec,
      nowSec,
    );

    nowSec -= 60;
    const verified = admin.verifyAdminKey("h1");
    assert.ok(verified);
    assert.equal(db.one("SELECT last_used_at FROM admin_keys WHERE id = 'ak_1'")?.last_used_at, nowSec);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("revokeInviteCode refuses codes with used_at set even when used_by is NULL", () => {
  const { sqlite, db, admin } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    db.run(
      "INSERT INTO invite_codes (code, note, created_by, created_at, expires_at, used_by, used_at) VALUES ('AAAA-BBBB-CCCC', '', 'admin', ?, ?, NULL, ?)",
      nowSec - 100,
      nowSec + 1000,
      nowSec - 50,
    );

    assert.throws(
      () => admin.revokeInviteCode("AAAA-BBBB-CCCC"),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 && (err as Error).message === "invite_code_used",
    );
    assert.equal(db.one("SELECT revoked_at FROM invite_codes WHERE code = 'AAAA-BBBB-CCCC'")?.revoked_at, null);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("adminUsers, adminWorkspaces, and inviteCodes short-circuit empty id arrays without querying SQLite", () => {
  const { sqlite, admin, queries, resetQueries } = makeHarness();
  try {
    resetQueries();
    assert.deepEqual(admin.adminUsers([]), []);
    assert.deepEqual(admin.adminWorkspaces([]), []);
    assert.deepEqual(admin.inviteCodes(null, []), []);
    assert.equal(queries(), 0);
  } finally {
    sqlite.close();
  }
});

import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { b64url, clock } from "../src/auth.ts";
import { DirectoryAdmin } from "../src/directory/admin.ts";
import { DirectoryAdminPages, PAGE_MOST } from "../src/directory/admin-pages.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };
const cursorOf = (key: (number | string)[]) => b64url(new TextEncoder().encode(JSON.stringify(key)));

function makeHarness() {
  const sqlite = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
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

  const env = {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
  } as unknown as Env;

  const db = new DirectoryDb(ctx, env);
  initSchema(db, migrations);

  const host = {
    meshRelays: () => [],
    tell: () => {},
    tellAdmins: () => {},
    changed: () => null,
    stationCap: () => 10,
    memberCap: () => 10,
    rigCap: () => 10,
    seats: () => 10,
  } as unknown as DirectoryHost;

  const admin = new DirectoryAdmin(db, host, () => undefined);
  const pages = new DirectoryAdminPages(db, admin);
  return { sqlite, db, pages };
}

test("adminUsersPage indexed seen sort enforces cursor monotonicity for positive k0 and p=1 cursors", () => {
  const { sqlite, db, pages } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    db.run(
      "INSERT INTO users (sub, email, email_lower, name, created_at, last_seen) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?, ?), ('u2', 'u2@example.test', 'u2@example.test', 'U2', ?, NULL)",
      nowSec - 500,
      nowSec - 100,
      nowSec - 400,
    );
    db.run("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES ('p1@example.test', 0, 1, 'admin', ?)", nowSec - 300);

    // Every real seen key has k0 <= 0, so a cursor with k0 > 0 must yield an empty page (matching search mode).
    const pastAll = pages.adminUsersPage({ limit: 10, cursor: cursorOf([1, -nowSec, 0, "u0"]), q: "", filter: "all", sort: "seen" });
    assert.deepEqual(pastAll.users, []);
    assert.deepEqual(pastAll.pending, []);

    // A seen cursor with p=1 sorts after all p=0 rows at (seen, created), so u1 at (now-100, now-500) must not repeat.
    const afterPending = pages.adminUsersPage({ limit: 10, cursor: cursorOf([-(nowSec - 100), -(nowSec - 500), 1, 1]), q: "", filter: "all", sort: "seen" });
    assert.deepEqual(afterPending.users.map((u) => u.sub), ["u2"]);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("adminWorkspacesPage indexed active sort returns empty page for cursors past k0=0", () => {
  const { sqlite, db, pages } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?)", nowSec - 500);
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Alpha', 'u1', ?)", nowSec - 400);

    const pastAll = pages.adminWorkspacesPage({ limit: 10, cursor: cursorOf([1, -nowSec, "w0"]), q: "", filter: "all", sort: "active" });
    assert.deepEqual(pastAll.workspaces, []);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("admin paging methods reject out-of-range or non-integer limits with 400 invalid_limit", () => {
  const { sqlite, db, pages } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?), ('u2', 'u2@example.test', 'u2@example.test', 'U2', ?)", nowSec - 20, nowSec - 10);
    db.run("INSERT INTO invite_codes (code, note, created_by, created_at, expires_at) VALUES ('AAAA-1111-2222', 'n', 'u1', ?, ?)", nowSec - 10, nowSec + 1000);

    const isInvalidLimit = (err: unknown) => (err as { status?: number; message?: string }).status === 400 && (err as Error).message === "invalid_limit";
    for (const bad of [-1, 0, 1.5, Number.NaN, PAGE_MOST + 1]) {
      assert.throws(() => pages.adminUsersPage({ limit: bad, cursor: null, q: "u", filter: "all", sort: "name" }), isInvalidLimit);
      assert.throws(() => pages.adminWorkspacesPage({ limit: bad, cursor: null, q: "", filter: "all", sort: "active" }), isInvalidLimit);
      assert.throws(() => pages.adminInviteCodesPage({ limit: bad, cursor: null, q: "", filter: "all", sort: "created" }, false), isInvalidLimit);
    }
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("adminUser normalizes mixed-case and padded pending email lookups", () => {
  const { sqlite, db, pages } = makeHarness();
  try {
    db.run("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES ('alice@example.test', 1, 1, 'admin', 1700000000)");
    const found = pages.adminUser("email:  Alice@Example.TEST  ");
    assert.ok("pending" in found);
    assert.equal(found.pending.email, "alice@example.test");
    assert.equal(found.pending.beta, true);
  } finally {
    sqlite.close();
  }
});

test("adminInviteCodesPage ignores a reused rowid from a different created_at second when decoding a cursor", () => {
  const { sqlite, db, pages } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    const t = nowSec - 100;
    db.run(
      "INSERT INTO invite_codes (rowid, code, note, created_by, created_at, expires_at) VALUES (1, 'MMMM-1111-1111', '', 'u1', ?, ?), (2, 'ZZZZ-2222-2222', '', 'u1', ?, ?)",
      t,
      nowSec + 1000,
      t,
      nowSec + 1000,
    );

    const page1 = pages.adminInviteCodesPage({ limit: 1, cursor: null, q: "", filter: "all", sort: "created" }, false);
    assert.deepEqual(page1.codes.map((c) => c.code), ["MMMM-1111-1111"]);
    assert.ok(page1.next_cursor);

    // Delete rowid 1 and reuse rowid 1 with a newer code whose code string sorts AFTER 'ZZZZ-...'.
    db.run("DELETE FROM invite_codes WHERE rowid = 1");
    db.run(
      "INSERT INTO invite_codes (rowid, code, note, created_by, created_at, expires_at) VALUES (1, 'ZZZZ-9999-9999', '', 'u1', ?, ?)",
      t + 50,
      nowSec + 1000,
    );

    // Because rowid 1 now belongs to t+50 (not t), cursor lookup must treat the original row as gone and still yield ZZZZ-2222-2222.
    const page2 = pages.adminInviteCodesPage({ limit: 10, cursor: page1.next_cursor, q: "", filter: "all", sort: "created" }, false);
    assert.deepEqual(page2.codes.map((c) => c.code), ["ZZZZ-2222-2222"]);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("adminOverview next_expiry schedules when a future-created user enters the 12-week window", () => {
  const { sqlite, db, pages } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    // Simulate a user whose created_at lies slightly in the future after a backward wall-clock jump.
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?)", nowSec + 120);

    const overview = pages.adminOverview();
    assert.equal(overview.weeks.at(-1)?.count, 0);
    assert.equal(overview.next_expiry, nowSec + 120);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

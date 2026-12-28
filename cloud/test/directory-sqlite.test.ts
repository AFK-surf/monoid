// The Directory's SQLite reads that go by an index of their own: accounts found by email along `email_lower` (as
// JavaScript lowers it, past ASCII too), no index kept twice, and a station's membership read of one lock entry.
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb } from "../src/directory/db.ts";
import { DirectoryLocks, LOCK_LAST_SQL } from "../src/directory/locks.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import type { Env } from "../src/env.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

/** A DirectoryDb on node's SQLite, counting the statements run on it. */
function directoryDb(sqlite: DatabaseSync) {
  const ran: string[] = [];
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      ran.push(query);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      }
      if (args.length === 0) sqlite.exec(query);
      else sqlite.prepare(query).run(...args);
      return { toArray: () => [] };
    },
  };
  const db = new DirectoryDb({ storage: { sql, transactionSync: <T>(f: () => T) => f() } } as unknown as DurableObjectState, {} as Env);
  return { db, ran };
}

const plan = (sqlite: DatabaseSync, query: string, ...args: SQLInputValue[]) =>
  sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args).map((r) => (r as { detail: string }).detail);

test("accounts are found by email as JavaScript lowers it, along email_lower, past ASCII and before it was lowered", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { db } = directoryDb(sqlite);
    initSchema(db, migrations);
    // Put in another way than upsertUser (a move's import, a test's rows): not lowered yet.
    sqlite.exec(`INSERT INTO users (sub, email, name, created_at) VALUES ('elodie', 'Élodie@Example.TEST', 'Élodie', 1), ('ann', 'Ann@Example.test', 'Ann', 2)`);
    // (SQLite's lower() lowers ASCII alone: what was found by it missed this account)
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE lower(email) = lower(?)").get("élodie@example.test")!.n, 0);
    assert.deepEqual(db.byEmail("élodie@example.test"), ["elodie"]);
    assert.deepEqual(db.byEmail("ÉLODIE@EXAMPLE.TEST"), ["elodie"]);
    assert.deepEqual(db.byEmail("ann@example.TEST"), ["ann"]);
    assert.deepEqual(db.byEmail(null), []);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE email_lower IS NULL").get()!.n, 0, "lowered as they were sought");
    sqlite.exec(`INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w', 'W', 'ann', 1);
      INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('i', 'w', 'h', 'member', 'élodie@example.test', 'ann', 4102444800)`);
    assert.deepEqual(db.invitees("w"), ["elodie"]);
    const byEmail = plan(sqlite, "SELECT sub FROM users WHERE email_lower = ?", "x");
    assert.ok(byEmail.some((l) => /USING (COVERING )?INDEX users_by_email_lower/.test(l)), byEmail.join(" | "));
    const invitees = plan(sqlite, "SELECT u.sub FROM invitations i JOIN users u ON u.email_lower = i.email WHERE i.workspace = ? AND i.expires_at > ?", "w", 0);
    assert.ok(invitees.every((l) => !/^SCAN /.test(l)), invitees.join(" | "));
  } finally {
    sqlite.close();
  }
});

test("a Directory from before drops the index on lower(email) and the one kept twice of admin keys, and gains its cleanup indexes", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE users (sub TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen INTEGER, admitted TEXT, beta INTEGER);
      CREATE INDEX users_by_email ON users (lower(email));
      CREATE TABLE admin_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT, created_by TEXT NOT NULL, created_by_email TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);
      CREATE INDEX admin_keys_hash ON admin_keys (key_hash);`);
    const { db } = directoryDb(sqlite);
    initSchema(db, migrations);
    initSchema(db, migrations);
    const indexes = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => (r as { name: string }).name));
    for (const gone of ["users_by_email", "admin_keys_hash"]) assert.ok(!indexes.has(gone), gone);
    for (const kept of ["users_by_email_lower", "station_members_by_station", "station_members_whole_by_station", "enrollments_by_expires", "added_mails_by_at", "lock_requests_by_created"]) assert.ok(indexes.has(kept), kept);
    // A key is still found by its hash along an index (its UNIQUE one).
    const byHash = plan(sqlite, "SELECT id FROM admin_keys WHERE key_hash = ?", "h");
    assert.ok(byHash.some((l) => /USING INDEX sqlite_autoindex_admin_keys_/.test(l)), byHash.join(" | "));
    for (const [query, args] of [
      ["DELETE FROM enrollments WHERE expires_at <= ?", [1]],
      ["DELETE FROM added_mails WHERE at <= ?", [1]],
      ["DELETE FROM lock_requests WHERE workspace = ? AND created_at <= ?", ["w", 1]],
    ] as const) {
      const p = plan(sqlite, query, ...args);
      assert.ok(p.every((l) => !/^SCAN /.test(l)), `${query}: ${p.join(" | ")}`);
    }
  } finally {
    sqlite.close();
  }
});

test("a Directory from before is given each index and trigger a new one has, and keeps its rows as they were", () => {
  const sqlite = new DatabaseSync(":memory:"), fresh = new DatabaseSync(":memory:");
  try {
    initSchema(directoryDb(fresh).db, migrations);
    // Tables as they were first made, without columns the indexes go by now (an L4ES token was a wake_token), and a
    // trigger as it was made then.
    sqlite.exec(`CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE members (workspace TEXT NOT NULL, sub TEXT NOT NULL, role TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (workspace, sub));
      CREATE TABLE enrollments (token_hash TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE revocations (workspace TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (workspace, kind, id));
      CREATE TABLE workspace_l4es (workspace TEXT PRIMARY KEY, l4es_url TEXT NOT NULL, l4es_org_id INTEGER NOT NULL, l4es_org_name TEXT NOT NULL, token_prefix TEXT NOT NULL, wake_token TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL);
      CREATE TABLE activity_push (sub TEXT NOT NULL, sid TEXT NOT NULL, workspace TEXT NOT NULL, expires INTEGER NOT NULL, token TEXT UNIQUE, snapshot TEXT NOT NULL, PRIMARY KEY (sub, sid));
      CREATE TRIGGER activity_push_left AFTER DELETE ON members BEGIN
        DELETE FROM activity_push WHERE workspace = OLD.workspace AND sub = OLD.sub;
      END;
      INSERT INTO workspaces VALUES ('w', 'W', 'ann', 1), ('x', 'X', 'bob', 2);
      INSERT INTO members VALUES ('w', 'ann', 'owner', 1), ('w', 'bob', 'member', 2), ('x', 'bob', 'owner', 2);
      INSERT INTO enrollments VALUES ('h1', 'w', 'One', 'ann', 100), ('h2', 'x', 'Two', 'bob', 50);
      INSERT INTO revocations VALUES ('w', 'sub', 'cat', 9), ('x', 'station', 's', 3);
      INSERT INTO workspace_l4es VALUES ('w', 'https://l4es.example.test', 7, 'Org', 'tok', 'token-from-before', 5, 'ann');
      INSERT INTO activity_push VALUES ('bob', 'phone', 'w', 1000, 'a', '{}'), ('bob', 'watch', 'x', 1000, 'b', '{}'), ('ann', 'phone', 'w', 1000, 'c', '{}');`);
    const rows = (token: string) => [
      "id, name, created_by, created_at FROM workspaces",
      "* FROM members",
      "token_hash, workspace, name, created_by, expires_at FROM enrollments",
      "* FROM revocations",
      `workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, ${token} AS token, updated_at, updated_by FROM workspace_l4es`,
      "* FROM activity_push",
    ].map((what) => sqlite.prepare(`SELECT ${what} ORDER BY rowid`).all());
    const kept = rows("wake_token");
    const { db } = directoryDb(sqlite);
    initSchema(db, migrations);
    initSchema(db, migrations);
    assert.deepEqual(rows("token"), kept);
    const made = (of: DatabaseSync) => of.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') ORDER BY name").all();
    assert.deepEqual(made(sqlite), made(fresh));
    // (every row is in each index it belongs in)
    assert.equal(sqlite.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    sqlite.exec("DELETE FROM members WHERE workspace = 'w' AND sub = 'bob'");
    assert.deepEqual(sqlite.prepare("SELECT token FROM activity_push ORDER BY token").all().map((r) => r.token), ["b", "c"]);
  } finally {
    sqlite.close();
    fresh.close();
  }
});

test("whether a lock lets a station in reads the chain's last entry once", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { db, ran } = directoryDb(sqlite);
    initSchema(db, migrations);
    // (its chain checked already: what this asks of it alone is counted)
    const locks = new DirectoryLocks(db, {} as DirectoryHost, new Set(["none", "off", "moved"]));
    sqlite.exec(`INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES
      ('off', 0, 'g', '{"kind":"genesis"}'), ('off', 1, 'd', '{"kind":"disable"}'),
      ('moved', 0, 'g', '{"kind":"genesis"}'), ('moved', 1, 'm', '{"kind":"moved"}')`);
    for (const [workspace, allowed] of [["none", true], ["off", true], ["moved", false]] as const) {
      ran.length = 0;
      assert.equal(locks.lockAllowsStation(workspace, "s"), allowed, workspace);
      assert.deepEqual(ran, [LOCK_LAST_SQL], workspace);
    }
    const last = plan(sqlite, LOCK_LAST_SQL, "w");
    assert.ok(last.some((l) => /^SEARCH lock_entries USING INDEX sqlite_autoindex_lock_entries_1/.test(l)), last.join(" | "));
  } finally {
    sqlite.close();
  }
});

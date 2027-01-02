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
import { signer } from "./lock-signer.ts";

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

test("a Directory from before drops the index on lower(email) and gains its cleanup indexes", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE users (sub TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen INTEGER, admitted TEXT, beta INTEGER);
      CREATE INDEX users_by_email ON users (lower(email));`);
    const { db } = directoryDb(sqlite);
    initSchema(db, migrations);
    initSchema(db, migrations);
    const indexes = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => (r as { name: string }).name));
    assert.ok(!indexes.has("users_by_email"), "users_by_email");
    for (const kept of ["users_by_email_lower", "station_members_by_station", "station_members_whole_by_station", "enrollments_by_expires", "added_mails_by_at", "lock_requests_by_created"]) assert.ok(indexes.has(kept), kept);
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

test("a lock write runs beforeLockChange first, and the station cap counts no station excludedCapStations names", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { db } = directoryDb(sqlite);
    initSchema(db, migrations);
    const owner = signer("bob");
    const [a, b, c] = ["aa", "bb", "cc"].map((x) => x.repeat(32));
    const asked: string[] = [];
    let excluded = new Set<string>();
    const host = {
      changed() { return null; },
      stationCap: () => 1,
      beforeLockChange(workspace: string) {
        asked.push(workspace);
        if (workspace === "closed") throw new Error("lock_not_allowed");
      },
      excludedCapStations: () => excluded,
    } as unknown as DirectoryHost;
    const locks = new DirectoryLocks(db, host, new Set());
    const count = () => (sqlite.prepare("SELECT COUNT(*) AS n FROM lock_entries").get() as { n: number }).n;
    await assert.rejects(locks.appendLockInternal("closed", [await owner.genesis("closed")], true), /lock_not_allowed/);
    assert.equal(count(), 0);
    const g = await owner.genesis("w", { stations: [{ key: a, name: "a" }] });
    await locks.appendLockInternal("w", [g], true);
    const second = await owner.entry("w", g, "station", { key: b, name: "b" });
    await assert.rejects(locks.appendLockInternal("w", [second], true), /too_many_stations/);
    excluded = new Set([a]);
    await locks.appendLockInternal("w", [second], true);
    const third = await owner.entry("w", second, "station", { key: c, name: "c" });
    await assert.rejects(locks.appendLockInternal("w", [third], true), /too_many_stations/);
    assert.equal(count(), 2);
    assert.deepEqual(asked, ["closed", "w", "w", "w", "w"]);
  } finally {
    sqlite.close();
  }
});

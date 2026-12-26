import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { clock } from "../src/auth.ts";
import { DirectoryDb } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

function makeHarness() {
  const sqlite = new DatabaseSync(":memory:");
  let queryCount = 0;
  const sql = {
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
  return { sqlite, db, queries: () => queryCount, resetQueries: () => { queryCount = 0; } };
}

test("meshRelays skips corrupt and non-object JSON address rows instead of crashing", (t) => {
  const { sqlite, db } = makeHarness();
  const warn = t.mock.method(console, "warn", () => {});
  try {
    db.run(
      `INSERT INTO mesh_relays (node, name, generation, revision, address, revoked, added_at, added_by) VALUES
        ('n1', 'Good', 1, 1, '{"id":"n1","addrs":[{"Relay":"https://r1.example"}]}', 0, 100, 'admin'),
        ('n2', 'Corrupt', 1, 1, '{corrupt', 0, 100, 'admin'),
        ('n3', 'NullAddr', 1, 1, 'null', 0, 100, 'admin'),
        ('n4', 'ArrayAddr', 1, 1, '[]', 0, 100, 'admin')`,
    );

    const relays = db.meshRelays();
    assert.deepEqual(relays.map((r) => r.node), ["n1"]);
    assert.deepEqual(relays[0]!.address, { id: "n1", addrs: [{ Relay: "https://r1.example" }] });
    assert.equal(warn.mock.callCount(), 3);
  } finally {
    sqlite.close();
  }
});

test("stationMemberships omits single-workspace stations when an orphan station_members row targets a deleted workspace", () => {
  const { sqlite, db } = makeHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 100)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 100), ('w2', 'Two', 'u1', 100)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 100), ('w2', 'u1', 'owner', 100)");
    // s1 only shares with a deleted workspace w_gone; s2 genuinely shares w1 and w2.
    db.run(
      `INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES
        ('w1', 's1', 'Solo', 100, 'u1'),
        ('w_gone', 's1', 'Orphan', 101, 'u1'),
        ('w1', 's2', 'Shared', 102, 'u1'),
        ('w2', 's2', 'Shared2', 103, 'u1')`,
    );

    const memberships = db.stationMemberships("w1");
    assert.deepEqual(memberships.map((m) => m.id), ["s2"]);
    assert.equal(memberships[0]!.workspaces.length, 2);
  } finally {
    sqlite.close();
  }
});

test("peerWorkspaces omits deleted workspaces referenced by orphan station_members rows", () => {
  const { sqlite, db } = makeHarness();
  try {
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 100), ('w2', 'Two', 'u1', 100)");
    db.run(
      `INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES
        ('w1', 's1', 'S1', 100, 'u1'),
        ('w2', 's1', 'S1', 101, 'u1'),
        ('w_gone', 's1', 'S1', 102, 'u1')`,
    );

    assert.deepEqual(db.peerWorkspaces("w1"), ["w2"]);
  } finally {
    sqlite.close();
  }
});

test("invitees deduplicates repeated invitations and matches mixed-case Unicode emails", () => {
  const { sqlite, db } = makeHarness();
  const origNow = clock.now;
  try {
    const nowSec = 1_700_000_000;
    clock.now = () => nowSec * 1000;
    db.run("INSERT INTO users (sub, email, name, created_at) VALUES ('elodie', 'Élodie@Example.TEST', 'Élodie', ?)", nowSec);
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'owner', ?)", nowSec);
    db.run(
      `INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES
        ('i1', 'w1', 'h1', 'member', 'ÉLODIE@EXAMPLE.TEST', 'owner', ?),
        ('i2', 'w1', 'h2', 'admin', ' élodie@example.test ', 'owner', ?)`,
      nowSec + 1000,
      nowSec + 1000,
    );

    assert.deepEqual(db.invitees("w1"), ["elodie"]);
  } finally {
    clock.now = origNow;
    sqlite.close();
  }
});

test("byEmail trims surrounding whitespace and skips queries on whitespace-only input", () => {
  const { sqlite, db, queries, resetQueries } = makeHarness();
  try {
    db.run("INSERT INTO users (sub, email, name, created_at) VALUES ('elodie', 'Élodie@Example.TEST', 'Élodie', 100)");
    assert.deepEqual(db.byEmail("  ÉLODIE@Example.test  "), ["elodie"]);

    resetQueries();
    assert.deepEqual(db.byEmail("   "), []);
    assert.equal(queries(), 0);
  } finally {
    sqlite.close();
  }
});

test("stationViews and rigViews short-circuit empty workspace arrays without querying SQLite", () => {
  const { sqlite, db, queries, resetQueries } = makeHarness();
  try {
    resetQueries();
    assert.deepEqual(db.stationViews([]), []);
    assert.deepEqual(db.rigViews([]), []);
    assert.equal(queries(), 0);
  } finally {
    sqlite.close();
  }
});

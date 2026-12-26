import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryWorkspaces } from "../src/directory/workspaces.ts";
import type { Env } from "../src/env.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

interface Spies {
  sendState: string[];
  tell: Array<{ subs: string[]; events: unknown[] }>;
  adminChanged: string[][];
  betaTold: string[];
  left: Array<{ station: string; home: string }>;
}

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
  let inTx = false;
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        if (inTx) return fn();
        inTx = true;
        sqlite.exec("BEGIN");
        try {
          const out = fn();
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        } finally {
          inTx = false;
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

  const spies: Spies = { sendState: [], tell: [], adminChanged: [], betaTold: [], left: [] };
  const resetSpies = () => {
    spies.sendState.length = 0;
    spies.tell.length = 0;
    spies.adminChanged.length = 0;
    spies.betaTold.length = 0;
    spies.left.length = 0;
  };

  const host = {
    meshRelays: () => [],
    sendState: (station: string) => {
      spies.sendState.push(station);
    },
    tell: (subs: Iterable<string>, ...events: unknown[]) => {
      spies.tell.push({ subs: [...subs], events });
    },
    adminChanged: (...lists: string[]) => {
      spies.adminChanged.push(lists);
    },
    betaTold: (sub: string) => {
      spies.betaTold.push(sub);
    },
    left: (station: string, home: string) => {
      spies.left.push({ station, home });
    },
    hubUrlFor: () => undefined,
    lockHead: () => null,
    locked: () => false,
    lockRequestCount: () => 0,
    gardenRemoved: () => {},
    resetDevicesSeen: () => {},
    delivered: async () => {},
    revoke: () => {},
    forgetMailRetry: () => {},
    wakePersonLocks: () => {},
  } as unknown as DirectoryHost;

  const workspaces = new DirectoryWorkspaces(db, host);
  return { sqlite, db, workspaces, spies, resetSpies };
}

test("remove deletes workspace rows from revocations and lock_turned_off without touching other workspaces", () => {
  const { sqlite, db, workspaces } = makeHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 1000), ('w2', 'Two', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000), ('w2', 'u1', 'owner', 1000)");
    db.run("INSERT INTO revocations (workspace, kind, id, at) VALUES ('w1', 'sub', 'u2', 1000), ('w2', 'sub', 'u3', 1000)");
    db.run("INSERT INTO lock_turned_off (workspace, genesis, seq, entry) VALUES ('w1', 'g1', 0, '{}'), ('w2', 'g2', 0, '{}')");

    workspaces.remove("w1");

    assert.equal(db.one("SELECT COUNT(*) AS n FROM revocations WHERE workspace = 'w1'")?.n, 0);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM lock_turned_off WHERE workspace = 'w1'")?.n, 0);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM revocations WHERE workspace = 'w2'")?.n, 1);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM lock_turned_off WHERE workspace = 'w2'")?.n, 1);
  } finally {
    sqlite.close();
  }
});

test("createWorkspace calls betaTold only when the redeemed invite code grants beta", () => {
  const { sqlite, db, workspaces, spies, resetSpies } = makeHarness();
  try {
    const future = Math.floor(Date.now() / 1000) + 86_400;
    db.run(
      "INSERT INTO users (sub, email, email_lower, name, created_at, admitted) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000, 'free'), ('u2', 'u2@example.test', 'u2@example.test', 'U2', 1000, 'free')",
    );
    db.run(
      "INSERT INTO invite_codes (code, note, created_by, created_at, expires_at, beta) VALUES ('ABCD-2345-6789', '', 'admin', 1000, ?, NULL), ('EFGH-2345-6789', '', 'admin', 1000, ?, 1)",
      future,
      future,
    );

    resetSpies();
    workspaces.createWorkspace("u1", "Standard WS", false, "ABCD-2345-6789");
    assert.deepEqual(spies.betaTold, []);
    assert.equal(db.one("SELECT beta FROM users WHERE sub = 'u1'")?.beta, null);

    resetSpies();
    workspaces.createWorkspace("u2", "Beta WS", false, "EFGH-2345-6789");
    assert.deepEqual(spies.betaTold, ["u2"]);
    assert.equal(db.one("SELECT beta FROM users WHERE sub = 'u2'")?.beta, 1);
  } finally {
    sqlite.close();
  }
});

test("setOwnPicture updates members without pushing state frames to workspace stations", () => {
  const { sqlite, db, workspaces, spies, resetSpies } = makeHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, picture, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 'https://example.test/p.png', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000)");
    db.run("INSERT INTO stations (id, last_seen, version) VALUES ('st1', 1000, '1.0.0')");
    db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', 'st1', 'Mac', 1000, 'u1')");

    resetSpies();
    const icon = `https://cloud.example.test/v1/icons/${"a".repeat(32)}.jpeg`;
    const res = workspaces.setOwnPicture("u1", icon);
    assert.equal(res.picture, icon);
    assert.deepEqual(spies.sendState, []);
    assert.ok(spies.tell.length >= 1);
  } finally {
    sqlite.close();
  }
});

test("upsertUser skips station sendState when only picture changes and notifies stations when name changes", () => {
  const { sqlite, db, workspaces, spies, resetSpies } = makeHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, picture, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 'https://example.test/p1.png', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000)");
    db.run("INSERT INTO stations (id, last_seen, version) VALUES ('st1', 1000, '1.0.0')");
    db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', 'st1', 'Mac', 1000, 'u1')");

    resetSpies();
    workspaces.upsertUser({ sub: "u1", email: "u1@example.test", name: "U1", picture: "https://example.test/p2.png" });
    assert.deepEqual(spies.sendState, []);
    assert.ok(spies.tell.length >= 1);

    resetSpies();
    workspaces.upsertUser({ sub: "u1", email: "u1@example.test", name: "U1 Renamed", picture: "https://example.test/p2.png" });
    assert.deepEqual(spies.sendState, ["st1"]);
  } finally {
    sqlite.close();
  }
});

test("joinBySignIn updates an existing added row role even in an over-cap workspace while refusing new seats", async () => {
  const { sqlite, db, workspaces } = makeHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000), ('u2', 'u2@example.test', 'u2@example.test', 'U2', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at, sign_in_joins, max_members, max_stations) VALUES ('w1', 'Open', 'u1', 1000, 1, 2, 5)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000), ('w1', 'u2', 'member', 1000)");
    db.run("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES ('w1', 'pending@example.test', 'member', 'u1', 1000)");

    // Workspace is over cap (3 seats vs cap 2), but updating an existing added email adds 0 seats.
    await workspaces.joinBySignIn("pending@example.test", "admin");
    assert.equal(db.one("SELECT role FROM added WHERE workspace = 'w1' AND email = 'pending@example.test'")?.role, "admin");

    // A brand-new email still requires a free seat and is skipped while over cap.
    await workspaces.joinBySignIn("fresh@example.test", "member");
    assert.equal(db.one("SELECT role FROM added WHERE workspace = 'w1' AND email = 'fresh@example.test'"), undefined);
  } finally {
    sqlite.close();
  }
});

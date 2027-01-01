import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectorySockets } from "../src/directory/sockets.ts";
import type { Env } from "../src/env.ts";
import { MeshRelayEvents } from "../src/mesh-relay-events.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

function makeEnv(): Env {
  return {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
  } as unknown as Env;
}

function setupDirectory(sqlite: DatabaseSync) {
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      }
      if (args.length === 0) sqlite.exec(query);
      else sqlite.prepare(query).run(...args);
      return { toArray: () => [] };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f() },
    getWebSockets: () => [],
  } as unknown as DurableObjectState;
  const db = new DirectoryDb(ctx, makeEnv());
  initSchema(db, migrations);

  const changedCalls: Array<{ workspace: string; stations: boolean }> = [];
  const host = {
    meshRelays: () => [],
    changed: (workspace: string, stations = false) => {
      changedCalls.push({ workspace, stations });
    },
  } as unknown as DirectoryHost;

  const sockets = new DirectorySockets(db, host, new MeshRelayEvents());
  return { sockets, changedCalls };
}

function waysRow(sqlite: DatabaseSync, workspace: string) {
  const row = sqlite
    .prepare("SELECT relays, ways_off, ways_at, ways_station FROM workspaces WHERE id = ?")
    .get(workspace) as {
    relays: string | null;
    ways_off: string | null;
    ways_at: number | null;
    ways_station: string | null;
  };
  return { ...row };
}

test("ways.put rejects non-members and rigs while accepting full stations on open-core schema", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { sockets, changedCalls } = setupDirectory(sqlite);
    const full = "d".repeat(64);
    const rig = "e".repeat(64);
    const nonMember = "9".repeat(64);
    sqlite.exec(`
      INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'u1@example.test', 'U1', 1);
      INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Home', 'u1', 1);
      INSERT INTO stations (id, last_seen, version) VALUES ('${full}', 1, '1.0.0'), ('${rig}', 1, '1.0.0'), ('${nonMember}', 1, '1.0.0');
      INSERT INTO station_members (workspace, station, name, enrolled_by, enrolled_at, rig) VALUES
        ('w1', '${full}', 'full-st', 'u1', 1, NULL),
        ('w1', '${rig}', 'rig-st', 'u1', 2, 1);
    `);

    await sockets.said(
      nonMember,
      JSON.stringify({ type: "ways.put", workspace: "w1", relays: ["https://nonmember.example"], off: ["lan"], at: 900, station: nonMember }),
      () => {},
    );
    assert.deepEqual(waysRow(sqlite, "w1"), { relays: null, ways_off: null, ways_at: null, ways_station: null });

    await sockets.said(
      rig,
      JSON.stringify({ type: "ways.put", workspace: "w1", relays: ["https://rig.example"], off: [], at: 1_000, station: rig }),
      () => {},
    );
    assert.deepEqual(waysRow(sqlite, "w1"), { relays: null, ways_off: null, ways_at: null, ways_station: null });

    await sockets.said(
      full,
      JSON.stringify({ type: "ways.put", workspace: "w1", relays: ["https://home-relay.example"], off: ["lan"], at: 2_000, station: full }),
      () => {},
    );
    assert.deepEqual(waysRow(sqlite, "w1"), {
      relays: JSON.stringify(["https://home-relay.example"]),
      ways_off: JSON.stringify(["lan"]),
      ways_at: 2_000,
      ways_station: full,
    });
    assert.deepEqual(changedCalls, [{ workspace: "w1", stations: true }]);
  } finally {
    sqlite.close();
  }
});

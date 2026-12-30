// CAP_ORG_AGENT_LIMITS + NO_ENTERPRISE state-frame zero-leak + enterprise passthrough tests.
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectorySockets } from "../src/directory/sockets.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Row } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";
import { MeshRelayEvents } from "../src/mesh-relay-events.ts";
import { CAP_ORG_AGENT_LIMITS, CAP_ORG_DEVICE_POLICY, CAP_ORG_NO_CLAUDE_ARTIFACTS, CAP_ORG_NO_CLAUDE_ARTIFACTS_V2, CAP_ORG_ONEWAY, hasCap, stationCaps } from "../src/station-caps.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

async function makeEnv(): Promise<Env> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
    GRANT_SIGNING_JWK: JSON.stringify({ ...jwk, kid: "grant-test" }),
  } as unknown as Env;
}

function setupSockets(sqlite: DatabaseSync, env: Env, enterprise: DirectoryEnterprise = NO_ENTERPRISE) {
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
  const db = new DirectoryDb(ctx, env);
  db.enterprise = enterprise;
  initSchema(db, migrations);

  let dirSockets!: DirectorySockets;
  const host = {
    meshRelays: () => [],
    stationHubFor: () => null,
    lockAllowsStation: () => true,
    stationGardenFor: () => null,
    lockHead: () => null,
    locked: () => false,
    sendState: (station: string, urgent?: boolean, capsChanged?: boolean) => dirSockets.sendState(station, urgent, capsChanged),
    adminChanged: () => {},
    tell: () => {},
  } as unknown as DirectoryHost;

  dirSockets = new DirectorySockets(db, host, new MeshRelayEvents());
  return { db, sockets: dirSockets };
}

test("CAP_ORG_AGENT_LIMITS is recognized by stationCaps and hasCap", () => {
  assert.equal(CAP_ORG_AGENT_LIMITS, "org-agent-limits");
  assert.equal(stationCaps("org-oneway, org-agent-limits, unknown-cap"), "org-agent-limits,org-oneway");
  assert.equal(hasCap("org-agent-limits,org-oneway", CAP_ORG_AGENT_LIMITS), true);
  assert.equal(hasCap("org-oneway", CAP_ORG_AGENT_LIMITS), false);
  assert.equal(hasCap("org-agent-limits", CAP_ORG_ONEWAY), false);
});

test("NO_ENTERPRISE state frame never contains agent_limits (home or joined)", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st = "a".repeat(64);
    const { sockets } = setupSockets(sqlite, env, NO_ENTERPRISE);
    sqlite.exec(`
      INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'lin@example.com', 'Lin', 1);
      INSERT INTO workspaces (id, name, created_by, created_at) VALUES
        ('w1', 'Home', 'u1', 1),
        ('w2', 'Joined', 'u1', 2);
      INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1), ('w2', 'u1', 'owner', 2);
      INSERT INTO stations (id, last_seen, version) VALUES ('${st}', 1, '1.0.0');
      INSERT INTO station_members (workspace, station, name, enrolled_by, enrolled_at) VALUES
        ('w1', '${st}', 'alpha', 'u1', 1),
        ('w2', '${st}', 'alpha', 'u1', 2);
    `);

    const raw = sockets.frame(st);
    assert.ok(raw, "expected state frame");
    assert.equal(raw.includes("agent_limits"), false, "NO_ENTERPRISE state frame must not contain agent_limits bytes");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal("agent_limits" in parsed, false);
    const workspaces = parsed.workspaces as Array<Record<string, unknown>>;
    assert.equal(workspaces.length, 1);
    assert.equal("agent_limits" in workspaces[0]!, false);
  } finally {
    sqlite.close();
  }
});

test("enterprise stationFrameData optional agent_limits passes through via ...row on home and joined", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st = "b".repeat(64);
    const enterprise: DirectoryEnterprise = {
      ...NO_ENTERPRISE,
      stationFrameData(station, db) {
        const base = NO_ENTERPRISE.stationFrameData(station, db);
        return {
          found: base.found.map((row) =>
            (row.workspace === "w1"
              ? { ...row, agent_limits: { own_chats: true, own_feishu: false, rev: 7 } }
              : { ...row, agent_limits: null }) as unknown as Row,
          ),
        };
      },
    };
    const { sockets } = setupSockets(sqlite, env, enterprise);
    sqlite.exec(`
      INSERT INTO users (sub, email, name, created_at) VALUES ('u1', 'lin@example.com', 'Lin', 1);
      INSERT INTO workspaces (id, name, created_by, created_at) VALUES
        ('w1', 'Org Home', 'u1', 1),
        ('w2', 'Org Left', 'u1', 2);
      INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1), ('w2', 'u1', 'owner', 2);
      INSERT INTO stations (id, last_seen, version) VALUES ('${st}', 1, '1.0.0');
      INSERT INTO station_members (workspace, station, name, enrolled_by, enrolled_at) VALUES
        ('w1', '${st}', 'alpha', 'u1', 1),
        ('w2', '${st}', 'alpha', 'u1', 2);
    `);

    const raw = sockets.frame(st);
    assert.ok(raw, "expected state frame");
    const parsed = JSON.parse(raw) as { agent_limits?: unknown; workspaces?: Array<{ workspace?: string; agent_limits?: unknown }> };
    assert.deepEqual(parsed.agent_limits, { own_chats: true, own_feishu: false, rev: 7 });
    assert.equal(parsed.workspaces?.length, 1);
    assert.equal(parsed.workspaces?.[0]?.workspace, "w2");
    assert.equal(parsed.workspaces?.[0]?.agent_limits, null);
  } finally {
    sqlite.close();
  }
});

test("recordStationCaps notifies enterprise on org-agent-limits flip while keeping oneway return semantics", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st = "c".repeat(64);
    const notified: string[] = [];
    const enterprise: DirectoryEnterprise = {
      ...NO_ENTERPRISE,
      onStationCapsChanged(station) {
        notified.push(station);
      },
    };
    const { db } = setupSockets(sqlite, env, enterprise);
    const host = { enterprise } as unknown as DirectoryHost;

    // Adding org-agent-limits alone notifies enterprise, returns false (oneway unchanged).
    assert.equal(db.recordStationCaps(st, CAP_ORG_AGENT_LIMITS, host), false);
    assert.deepEqual(notified, [st]);

    // Unchanged caps do not notify again.
    assert.equal(db.recordStationCaps(st, CAP_ORG_AGENT_LIMITS, host), false);
    assert.deepEqual(notified, [st]);

    // Removing org-agent-limits alone notifies enterprise, returns false (oneway unchanged).
    assert.equal(db.recordStationCaps(st, "", host), false);
    assert.deepEqual(notified, [st, st]);

    // Adding org-oneway notifies enterprise and returns true (oneway changed).
    assert.equal(db.recordStationCaps(st, CAP_ORG_ONEWAY, host), true);
    assert.deepEqual(notified, [st, st, st]);

    // Toggling org-agent-limits while org-oneway stays on notifies enterprise, returns false.
    assert.equal(db.recordStationCaps(st, `${CAP_ORG_ONEWAY},${CAP_ORG_AGENT_LIMITS}`, host), false);
    assert.deepEqual(notified, [st, st, st, st]);
  } finally {
    sqlite.close();
  }
});

test("CAP_ORG_DEVICE_POLICY is recognized by stationCaps and hasCap", () => {
  assert.equal(CAP_ORG_DEVICE_POLICY, "org-device-policy");
  assert.equal(
    stationCaps("org-oneway, org-device-policy, unknown-cap"),
    "org-device-policy,org-oneway",
  );
  assert.equal(hasCap("org-device-policy,org-oneway", CAP_ORG_DEVICE_POLICY), true);
  assert.equal(hasCap("org-oneway", CAP_ORG_DEVICE_POLICY), false);
  assert.equal(hasCap("org-device-policy", CAP_ORG_ONEWAY), false);
});

test("recordStationCaps notifies enterprise on org-device-policy flip while keeping oneway return semantics", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st = "d".repeat(64);
    const notified: string[] = [];
    const enterprise: DirectoryEnterprise = {
      ...NO_ENTERPRISE,
      onStationCapsChanged(station) {
        notified.push(station);
      },
    };
    const { db } = setupSockets(sqlite, env, enterprise);
    const host = { enterprise } as unknown as DirectoryHost;

    // Adding org-device-policy alone notifies enterprise, returns false (oneway unchanged).
    assert.equal(db.recordStationCaps(st, CAP_ORG_DEVICE_POLICY, host), false);
    assert.deepEqual(notified, [st]);

    // Unchanged caps do not notify again.
    assert.equal(db.recordStationCaps(st, CAP_ORG_DEVICE_POLICY, host), false);
    assert.deepEqual(notified, [st]);

    // Removing org-device-policy alone notifies enterprise, returns false (oneway unchanged).
    assert.equal(db.recordStationCaps(st, "", host), false);
    assert.deepEqual(notified, [st, st]);

    // Adding org-oneway notifies enterprise and returns true (oneway changed).
    assert.equal(db.recordStationCaps(st, CAP_ORG_ONEWAY, host), true);
    assert.deepEqual(notified, [st, st, st]);

    // Toggling org-device-policy while org-oneway stays on notifies enterprise, returns false.
    assert.equal(db.recordStationCaps(st, `${CAP_ORG_ONEWAY},${CAP_ORG_DEVICE_POLICY}`, host), false);
    assert.deepEqual(notified, [st, st, st, st]);
  } finally {
    sqlite.close();
  }
});

test("CAP_ORG_NO_CLAUDE_ARTIFACTS is recognized by stationCaps and hasCap", () => {
  assert.equal(CAP_ORG_NO_CLAUDE_ARTIFACTS, "org-no-claude-artifacts");
  assert.equal(
    stationCaps("org-oneway, org-no-claude-artifacts, org-agent-limits, unknown-cap"),
    "org-agent-limits,org-no-claude-artifacts,org-oneway",
  );
  assert.equal(hasCap("org-agent-limits,org-no-claude-artifacts", CAP_ORG_NO_CLAUDE_ARTIFACTS), true);
  assert.equal(hasCap("org-agent-limits", CAP_ORG_NO_CLAUDE_ARTIFACTS), false);
  assert.equal(hasCap("org-no-claude-artifacts", CAP_ORG_AGENT_LIMITS), false);
});

test("recordStationCaps notifies enterprise on org-no-claude-artifacts flip while keeping oneway return semantics", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st = "e".repeat(64);
    const notified: string[] = [];
    const enterprise: DirectoryEnterprise = {
      ...NO_ENTERPRISE,
      onStationCapsChanged(station) {
        notified.push(station);
      },
    };
    const { db } = setupSockets(sqlite, env, enterprise);
    const host = { enterprise } as unknown as DirectoryHost;

    // Adding org-no-claude-artifacts alone notifies enterprise, returns false (oneway unchanged).
    assert.equal(db.recordStationCaps(st, CAP_ORG_NO_CLAUDE_ARTIFACTS, host), false);
    assert.deepEqual(notified, [st]);

    // Unchanged caps do not notify again.
    assert.equal(db.recordStationCaps(st, CAP_ORG_NO_CLAUDE_ARTIFACTS, host), false);
    assert.deepEqual(notified, [st]);

    // Removing org-no-claude-artifacts alone notifies enterprise, returns false (oneway unchanged).
    assert.equal(db.recordStationCaps(st, "", host), false);
    assert.deepEqual(notified, [st, st]);

    // Adding org-oneway notifies enterprise and returns true (oneway changed).
    assert.equal(db.recordStationCaps(st, CAP_ORG_ONEWAY, host), true);
    assert.deepEqual(notified, [st, st, st]);

    // Toggling org-no-claude-artifacts while org-oneway stays on notifies enterprise, returns false.
    assert.equal(db.recordStationCaps(st, `${CAP_ORG_ONEWAY},${CAP_ORG_NO_CLAUDE_ARTIFACTS}`, host), false);
    assert.deepEqual(notified, [st, st, st, st]);
  } finally {
    sqlite.close();
  }
});

test("online join reporting full station_current_caps preserves org-no-claude-artifacts without spurious flip", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st = "f".repeat(64);
    const notified: string[] = [];
    const enterprise: DirectoryEnterprise = {
      ...NO_ENTERPRISE,
      onStationCapsChanged(station) {
        notified.push(station);
      },
    };
    const { db } = setupSockets(sqlite, env, enterprise);
    const host = { enterprise } as unknown as DirectoryHost;

    const fullCaps = stationCaps(
      "org-oneway,org-rpc,org-oneway-ctrl,schedule-due,org-agent-limits,org-no-claude-artifacts,org-no-claude-artifacts-v2,org-device-policy",
    );
    // Initial WS connect records full caps.
    db.recordStationCaps(st, fullCaps, host);
    assert.equal(db.stationHasCap(st, CAP_ORG_NO_CLAUDE_ARTIFACTS), true);
    assert.equal(db.stationHasCap(st, CAP_ORG_NO_CLAUDE_ARTIFACTS_V2), true);
    const beforeCount = notified.length;

    // Online join with the same full caps preserves org-no-claude-artifacts and v2 without a flip.
    assert.equal(db.recordStationCaps(st, fullCaps, host), false);
    assert.equal(db.stationHasCap(st, CAP_ORG_NO_CLAUDE_ARTIFACTS), true);
    assert.equal(db.stationHasCap(st, CAP_ORG_NO_CLAUDE_ARTIFACTS_V2), true);
    assert.equal(notified.length, beforeCount);
  } finally {
    sqlite.close();
  }
});

test("CAP_ORG_NO_CLAUDE_ARTIFACTS_V2 is recognized by stationCaps and hasCap", () => {
  assert.equal(CAP_ORG_NO_CLAUDE_ARTIFACTS_V2, "org-no-claude-artifacts-v2");
  assert.equal(
    stationCaps("org-oneway, org-no-claude-artifacts, org-no-claude-artifacts-v2, org-agent-limits, unknown-cap"),
    "org-agent-limits,org-no-claude-artifacts,org-no-claude-artifacts-v2,org-oneway",
  );
  assert.equal(hasCap("org-agent-limits,org-no-claude-artifacts,org-no-claude-artifacts-v2", CAP_ORG_NO_CLAUDE_ARTIFACTS_V2), true);
  assert.equal(hasCap("org-agent-limits,org-no-claude-artifacts", CAP_ORG_NO_CLAUDE_ARTIFACTS_V2), false);
  assert.equal(hasCap("org-no-claude-artifacts-v2", CAP_ORG_NO_CLAUDE_ARTIFACTS), false);
});

test("recordStationCaps notifies enterprise when upgrading from v1 to v2 org-no-claude-artifacts", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const env = await makeEnv();
    const st = "1".repeat(64);
    const notified: string[] = [];
    const enterprise: DirectoryEnterprise = {
      ...NO_ENTERPRISE,
      onStationCapsChanged(station) {
        notified.push(station);
      },
    };
    const { db } = setupSockets(sqlite, env, enterprise);
    const host = { enterprise } as unknown as DirectoryHost;

    // Transitional beta station advertising v1 only.
    assert.equal(db.recordStationCaps(st, "org-agent-limits,org-no-claude-artifacts", host), false);
    assert.deepEqual(notified, [st]);

    // Upgrading to v2 triggers enterprise notification while keeping oneway return semantics.
    assert.equal(
      db.recordStationCaps(st, "org-agent-limits,org-no-claude-artifacts,org-no-claude-artifacts-v2", host),
      false,
    );
    assert.deepEqual(notified, [st, st]);

    // Re-reporting identical v2 caps does not notify again.
    assert.equal(
      db.recordStationCaps(st, "org-agent-limits,org-no-claude-artifacts,org-no-claude-artifacts-v2", host),
      false,
    );
    assert.deepEqual(notified, [st, st]);

    // Downgrading back to v1 notifies enterprise.
    assert.equal(db.recordStationCaps(st, "org-agent-limits,org-no-claude-artifacts", host), false);
    assert.deepEqual(notified, [st, st, st]);
  } finally {
    sqlite.close();
  }
});

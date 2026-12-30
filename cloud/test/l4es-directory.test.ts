import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { digest } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryCompute, isWorkspaceL4esAllowed, managedViews, SEALED, type L4esSealer } from "../src/directory/l4es.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";

const NOW = 1_900_000_000;
const WS = "01J00000000000000000000001";
const OWNER = "sub-owner";

function setup(t: TestContext) {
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
  db.run("INSERT INTO workspaces (id, name, created_by, created_at, l4es_enabled) VALUES (?, 'Team', ?, ?, 1)", WS, OWNER, NOW);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", WS, OWNER, NOW);

  const sealer: L4esSealer = {
    async seal(token) { return `${SEALED}${token}`; },
    async unseal(sealed) { return sealed.startsWith(SEALED) ? sealed.slice(SEALED.length) : null; },
  };
  const state = {
    hubUrl: "https://hub.example" as string | undefined,
    hubEnabled: 0,
    changedCalls: 0,
    hubChangedCalls: [] as string[],
    removedStations: [] as string[],
    enrollmentSeq: 0,
    onEnrollment: null as null | (() => void),
    onDelivered: null as null | (() => Promise<void> | void),
  };
  const host: Pick<DirectoryHost, "hubUrlFor" | "hubUrlForWorkspace" | "hubChanged" | "enrollment" | "enableHub" | "changed" | "sendState" | "delivered"> = {
    hubUrlFor: () => state.hubUrl,
    hubUrlForWorkspace: () => (state.hubUrl && db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ?", WS) ? state.hubUrl : undefined),
    hubChanged: (workspace) => { state.hubChangedCalls.push(workspace); },
    async enrollment(sub, workspace, name) {
      const token = `tok-${++state.enrollmentSeq}`;
      const hash = await digest(token);
      db.run(
        "INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at) VALUES (?, ?, ?, ?, ?)",
        hash,
        workspace,
        String(name),
        sub,
        NOW + 3600,
      );
      state.onEnrollment?.();
      return { token, expires_at: NOW + 3600 };
    },
    enableHub(workspace) {
      state.hubEnabled++;
      db.run("UPDATE workspaces SET hub_enabled = 1 WHERE id = ?", workspace);
    },
    changed() {
      state.changedCalls++;
      return null;
    },
    sendState() {},
    async delivered() {
      await state.onDelivered?.();
    },
  };
  const removeStation = async (_sub: string, workspace: string, station: string) => {
    state.removedStations.push(station);
    const exists = db.one("SELECT 1 AS x FROM station_members WHERE workspace = ? AND station = ?", workspace, station);
    if (!exists) return;
    db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", workspace, station);
    host.changed(workspace, true);
  };
  const compute = new DirectoryCompute(db, host as DirectoryHost, removeStation, sealer);
  const bindL4es = (url: string, orgId: number, token: string) => {
    db.run(
      `INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by)
       VALUES (?, ?, ?, 'Org', ?, ?, ?, ?)
       ON CONFLICT (workspace) DO UPDATE SET l4es_url = excluded.l4es_url, l4es_org_id = excluded.l4es_org_id,
       token_prefix = excluded.token_prefix, token = excluded.token, updated_at = excluded.updated_at`,
      WS,
      url,
      orgId,
      token.slice(0, 6),
      `${SEALED}${token}`,
      NOW,
      OWNER,
    );
  };
  bindL4es("https://l4es.example", 21, "tok-initial");
  return { db, compute, state, bindL4es };
}

test("concurrent wakes use the first saved sandbox id and stop after deletion", async (t) => {
  const { db, compute } = setup(t);
  const { managed, token } = await compute.createManaged(OWNER, WS, "standard", "linux");
  const station = "d".repeat(64);
  compute.enrolled(await digest(token), station);
  assert.equal(compute.recoverSandbox(WS, managed.id, station, 35), 35);
  assert.equal(compute.recoverSandbox(WS, managed.id, station, 36), 35);
  db.run("UPDATE managed_stations SET external_id = '' WHERE id = ?", managed.id);
  assert.deepEqual(await compute.wakeTarget(WS, station), { url: "https://l4es.example", org_id: 21, token: "tok-initial", pool: "workspace", managed: managed.id, sandbox_id: null });
  db.run("DELETE FROM managed_stations WHERE id = ?", managed.id);
  assert.equal(compute.recoverSandbox(WS, managed.id, station, 37), null);
});

test("a sandbox id can arrive after enrollment", async (t) => {
  const { compute } = setup(t);
  const { managed, token } = await compute.createManaged(OWNER, WS, "standard", "linux");
  const station = "d".repeat(64);
  compute.enrolled(await digest(token), station);
  const target = { url: "https://l4es.example", org_id: 21, token: "tok-initial", pool: "workspace", managed: managed.id };
  assert.deepEqual(await compute.wakeTarget(WS, station), { ...target, sandbox_id: null });
  compute.managedMade(WS, managed.id, 34);
  assert.equal(compute.recoverSandbox(WS, managed.id, station, 35), 34);
  assert.deepEqual(await compute.wakeTarget(WS, station), { ...target, sandbox_id: 34 });
});

test("managedFailed does not corrupt or delete a managed station that already enrolled or failed", async (t) => {
  const { db, compute, state } = setup(t);
  const made = await compute.createManaged(OWNER, WS, "standard", "linux");
  const hash = await digest(made.token);
  const stationId = "a".repeat(64);
  compute.enrolled(hash, stationId);
  db.run("DELETE FROM enrollments WHERE token_hash = ?", hash);
  state.changedCalls = 0;

  // Late timeout/5xx callback after the sandbox already booted and enrolled must not flag it failed.
  compute.managedFailed(WS, made.managed.id, true);
  let views = managedViews(db, WS);
  assert.equal(views.length, 1);
  assert.equal(views[0]!.station, stationId);
  assert.equal(views[0]!.failed, undefined);
  assert.equal(state.changedCalls, 0);

  // Late 4xx callback after enrollment must not detach or delete the live station record either.
  compute.managedFailed(WS, made.managed.id, false);
  views = managedViews(db, WS);
  assert.equal(views.length, 1);
  assert.equal(views[0]!.station, stationId);
  assert.equal(state.changedCalls, 0);

  // A station already settled as failed by managedUnstarted must not be deleted by a late managedFailed(false).
  const second = await compute.createManaged(OWNER, WS, "standard", "linux");
  assert.equal(compute.managedUnstarted(WS, second.managed.id, "ended", "sandbox stopped"), true);
  state.changedCalls = 0;
  compute.managedFailed(WS, second.managed.id, false);
  views = managedViews(db, WS);
  const failedRow = views.find((v) => v.id === second.managed.id);
  assert.ok(failedRow);
  assert.equal(failedRow.failed, true);
  assert.equal(failedRow.failed_code, "ended");
  assert.equal(state.changedCalls, 0);

  // Removing the last managed_stations row via managedFailed(false) when that drops Hub eligibility calls hubChanged.
  db.run("DELETE FROM managed_stations WHERE workspace = ?", WS);
  const third = await compute.createManaged(OWNER, WS, "standard", "linux");
  state.hubChangedCalls = [];
  compute.managedFailed(WS, third.managed.id, false);
  assert.deepEqual(state.hubChangedCalls, [WS]);
});

test("createManaged deletes its minted enrollment when post-await checks fail", async (t) => {
  const { db, compute, state, bindL4es } = setup(t);

  // 1. L4ES disconnected during enrollment await.
  state.onEnrollment = () => db.run("DELETE FROM workspace_l4es WHERE workspace = ?", WS);
  await assert.rejects(() => compute.createManaged(OWNER, WS, "standard", "linux"), /l4es_not_connected/);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM managed_stations")?.n, 0);

  // 2. Caller demoted from manager during enrollment await.
  bindL4es("https://l4es.example", 21, "tok-rebound");
  state.onEnrollment = () => db.run("UPDATE members SET role = 'member' WHERE workspace = ? AND sub = ?", WS, OWNER);
  await assert.rejects(() => compute.createManaged(OWNER, WS, "standard", "linux"), /forbidden/);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM managed_stations")?.n, 0);

  // 3. Hub turned off during enrollment await.
  db.run("UPDATE members SET role = 'owner' WHERE workspace = ? AND sub = ?", WS, OWNER);
  state.onEnrollment = () => { state.hubUrl = undefined; };
  await assert.rejects(() => compute.createManaged(OWNER, WS, "standard", "linux"), /hub_not_configured/);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 0);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM managed_stations")?.n, 0);
  assert.equal(state.hubEnabled, 0);
});

test("createManaged returns refreshed L4ES credentials if the binding rotates during awaits", async (t) => {
  const { db, compute, state, bindL4es } = setup(t);
  state.onEnrollment = () => bindL4es("https://l4es-rotated.example", 99, "tok-rotated");
  const made = await compute.createManaged(OWNER, WS, "standard", "linux");
  assert.deepEqual(made.l4es, { url: "https://l4es-rotated.example", org_id: 99, token: "tok-rotated" });
  assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments")?.n, 1);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM managed_stations")?.n, 1);
});

test("deleted emits a workspace change when the station was already removed from station_members", async (t) => {
  const { db, compute, state } = setup(t);

  // Case A: enrolled station was already removed from station_members before serverless delete.
  const first = await compute.createManaged(OWNER, WS, "standard", "linux");
  const hash1 = await digest(first.token);
  const station1 = "b".repeat(64);
  compute.enrolled(hash1, station1);
  db.run("DELETE FROM enrollments WHERE token_hash = ?", hash1);
  state.changedCalls = 0;
  await compute.deleted(OWNER, WS, first.managed.id);
  assert.equal(managedViews(db, WS).length, 0);
  assert.equal(state.changedCalls, 1, "removing an already-detached managed station must notify workspace members");

  // Case B: enrolled station is still in station_members -> delegates removal and emits workspace change once.
  const second = await compute.createManaged(OWNER, WS, "standard", "linux");
  const hash2 = await digest(second.token);
  const station2 = "c".repeat(64);
  compute.enrolled(hash2, station2);
  db.run("DELETE FROM enrollments WHERE token_hash = ?", hash2);
  db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, 's', ?, ?)", WS, station2, NOW, OWNER);
  state.changedCalls = 0;
  await compute.deleted(OWNER, WS, second.managed.id);
  assert.equal(managedViews(db, WS).length, 0);
  assert.deepEqual(state.removedStations, [station2]);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM station_members WHERE station = ?", station2)?.n, 0);
  assert.equal(state.changedCalls, 1);
});

test("isWorkspaceL4esAllowed admits org and enterprise workspaces while keeping personal ones gated", (t) => {
  const { db } = setup(t);
  db.run("INSERT INTO workspaces (id, name, created_by, created_at, l4es_enabled) VALUES ('ws-personal', 'Personal', 'u1', ?, 0)", NOW);
  assert.equal(isWorkspaceL4esAllowed(db, "ws-personal"), false);

  // Enterprise dual-limit workspace is allowed without l4es_enabled.
  db.run("INSERT INTO workspaces (id, name, created_by, created_at, l4es_enabled, max_members, max_stations) VALUES ('ws-ent', 'Enterprise', 'u1', ?, 0, 20, 10)", NOW);
  assert.equal(isWorkspaceL4esAllowed(db, "ws-ent"), true);

  // Org workspace is allowed once org schema exists (checkByod still enforces BYOD separately).
  db.run("ALTER TABLE workspaces ADD COLUMN org TEXT");
  db.enterprise = { ...db.enterprise, hasOrgSchema: true };
  db.run("INSERT INTO workspaces (id, name, created_by, created_at, l4es_enabled, org) VALUES ('ws-org', 'Org', 'u1', ?, 0, 'org_1')", NOW);
  assert.equal(isWorkspaceL4esAllowed(db, "ws-org"), true);
  assert.equal(isWorkspaceL4esAllowed(db, "ws-personal"), false);
});

test("updateSleepMode returns the updated managed snapshot even if deleted during delivered()", async (t) => {
  const { db, compute, state } = setup(t);
  const { managed, token } = await compute.createManaged(OWNER, WS, "standard", "linux");
  const station = "e".repeat(64);
  compute.enrolled(await digest(token), station);

  state.onDelivered = () => {
    db.run("DELETE FROM managed_stations WHERE id = ?", managed.id);
  };
  const res = await compute.updateSleepMode(OWNER, WS, managed.id, "always_on");
  assert.equal(res.managed.id, managed.id);
  assert.equal(res.managed.sleep_mode, "always_on");
  assert.equal(res.managed.station, station);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", managed.id)?.n, 0);
});

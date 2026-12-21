import assert from "node:assert/strict";
import test from "node:test";
import { adminRouteScope } from "../src/org-admin-routes.ts";
import { orgActor } from "../src/directory/orgs.ts";
import { preserveUiPolicyForOrg, resolveUiConfig, roleReader } from "../src/directory/types.ts";
import { ORG_DEFAULT_OFF_FEATURES, type WorkspaceUiPolicy } from "../src/types.ts";
import { harness } from "./harness.ts";
import { json, orgSetUp, orgWorkspace, refused, rows, team, type Harness } from "./org-fixture.ts";

test("preserving the standalone defaults keeps each reader's effective UI, including explicit rules", () => {
  const policies: (WorkspaceUiPolicy | null)[] = [null, {}, { chats_mine_only: false }, {
    chats_mine_only: true, features: { stations: "off", board: "off", usage: "managers", vault: "all" },
  }];
  const normalized = preserveUiPolicyForOrg(policies[3]!);
  assert.equal(normalized?.chats_mine_only, undefined);
  assert.equal(normalized?.features?.stations, undefined);
  assert.equal(normalized?.features?.usage, "managers");
  for (const policy of policies) {
    const kept = preserveUiPolicyForOrg(policy);
    for (const manager of [false, true]) {
      assert.deepEqual(resolveUiConfig(kept, roleReader(manager, true)), resolveUiConfig(policy, roleReader(manager)));
    }
  }
});

async function station(h: Harness, ws: string, id: string, by: string, rig: number | null = null, access: string | null = null) {
  const dir = await h.object("DIRECTORY", "primary");
  await dir.sqlRun("INSERT OR IGNORE INTO stations (id, last_seen, version) VALUES (?, 42, 'v1')", id);
  await dir.sqlRun(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access)
    VALUES (?, ?, ?, 17, ?, ?, ?)`, ws, id, "Node " + id[0], by, rig, access);
}

const a = "a".repeat(64), b = "b".repeat(64), rig = "c".repeat(64), one = "d".repeat(64), wholeOneway = "e".repeat(64);

test("adoption previews whole stations, preserves null UI, and revokes only the demoted guest", async () => {
  const h = await harness();
  try {
    const { org, adam, olga, sub } = await orgSetUp(h);
    const workspace = (await json(adam("POST", "/v1/workspaces", { name: "Legacy" }))).id;
    const other = (await json(olga("POST", "/v1/workspaces", { name: "Other" }))).id;
    await json(adam("POST", `/v1/workspaces/${workspace}/members`, { emails: ["gus@example.test"], role: "admin" }));
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" }));
    await station(h, workspace, a, sub.adam);
    await station(h, workspace, b, sub.adam);
    await station(h, workspace, one, sub.adam, 1, "oneway");
    for (const ws of [workspace, other]) {
      await station(h, ws, rig, sub.adam, 1);
      await station(h, ws, wholeOneway, sub.adam, null, "oneway");
    }
    const path = `/v1/orgs/${org}/workspaces/adopt`;
    const input = { workspace, claim_stations: true, preserve_ui_config: true };
    for (const key of ["claim_stations", "preserve_ui_config", "dry_run", "allow_without_byod"]) {
      for (const bad of [null, 1, "false"]) assert.equal((await adam("POST", path, { ...input, [key]: bad })).status, 400);
    }
    const dry = await json(adam("POST", path, { ...input, dry_run: true }));
    assert.equal(dry.workspace_name, "Legacy");
    assert.deepEqual(dry.shared_stations, []);
    assert.deepEqual(dry.byod_required, { provision_keys: 0, rigs: 1, unclaimable_stations: 0, managed_stations: 0 });
    assert.deepEqual(dry.unclaimed_stations, [{ id: a, name: "Node a" }, { id: b, name: "Node b" }]);
    assert.deepEqual(await rows(h, "SELECT org, ui_config FROM workspaces WHERE id = ?", workspace), [{ org: null, ui_config: null }]);
    assert.deepEqual(await rows(h, "SELECT station FROM org_stations"), []);
    assert.deepEqual(await refused(adam("POST", path, input)), [409, "org_byod_required"]);
    const adoption = await json(adam("POST", path, { ...input, allow_without_byod: true }));
    assert.equal(adoption.adopted, true);
    assert.equal(adoption.workspace_name, "Legacy");
    const view = (await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces[0];
    assert.equal(view.ui_config.chats_mine_only, false);
    for (const key of ORG_DEFAULT_OFF_FEATURES) assert.equal(view.ui_config.features[key], "all");
    assert.deepEqual([view.agent_station, view.agent_stations, view.unclaimed_stations], [a, [a, b], []]);
    assert.deepEqual(await rows(h, "SELECT id FROM revocations WHERE workspace = ?", workspace), [{ id: sub.gus }]);
    assert.deepEqual(await rows(h, "SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub.adam), [{ role: "admin" }]);
  } finally { await h.close(); }
});

test("shared whole stations block adoption, claims are atomic, scoped and idempotent", async () => {
  const h = await harness();
  try {
    const { org, adam, olga, mia, sub } = await orgSetUp(h);
    const workspace = (await json(adam("POST", "/v1/workspaces", { name: "Legacy" }))).id;
    const other = await orgWorkspace(olga, org, "Other");
    for (const ws of [workspace, other]) await station(h, ws, a, sub.adam);
    const root = `/v1/orgs/${org}`;
    const adopt = (dry_run = false) => adam("POST", root + "/workspaces/adopt", {
      workspace, dry_run, preserve_ui_config: false, claim_stations: false, allow_without_byod: true,
    });
    const dry = await json(adopt(true));
    assert.deepEqual(dry.shared_stations, [{ id: a, name: "Node a" }]);
    assert.equal(dry.byod_required, null);
    assert.deepEqual(await refused(adopt()), [409, "agent_station_single_workspace"]);
    await (await h.object("DIRECTORY", "primary")).sqlRun("DELETE FROM station_members WHERE workspace = ?", other);
    await station(h, other, b, sub.olga);
    await station(h, workspace, rig, sub.adam, 1);
    await station(h, workspace, one, sub.adam, 1, "oneway");
    await station(h, workspace, wholeOneway, sub.adam, null, "oneway");
    await json(adopt());
    const view = (await json(olga("GET", root + "/workspaces"))).workspaces.find((w: { id: string }) => w.id === workspace);
    assert.equal(view.ui_config, null);
    assert.deepEqual(view.unclaimed_stations, [{ id: a, name: "Node a", last_seen: 42, version: "v1" }]);
    const path = root + "/stations/claim";
    assert.equal((await mia("POST", path, { workspace, stations: [a] })).status, 403);
    for (const id of [b, rig, one, wholeOneway]) {
      assert.equal((await olga("POST", path, { workspace, stations: [a, id] })).status, 404);
      assert.deepEqual(await rows(h, "SELECT station FROM org_stations"), []);
    }
    const claim = () => json(olga("POST", path, { workspace, stations: [a] }));
    assert.deepEqual(await claim(), { workspace, claimed: [a], already: [] });
    assert.deepEqual(await claim(), { workspace, claimed: [], already: [a] });
    assert.deepEqual(await rows(h, "SELECT name, enrolled_at, mode, workspace_id FROM org_stations"),
      [{ name: "Node a", enrolled_at: 17, mode: "agent", workspace_id: workspace }]);
    // A stale workspace membership must not override an existing inventory assignment.
    await (await h.object("DIRECTORY", "primary")).sqlRun("UPDATE org_stations SET workspace_id = ? WHERE station = ?", other, a);
    assert.deepEqual(await refused(olga("POST", path, { workspace, stations: [a] })), [409, "station_already_managed"]);
    assert.deepEqual(await rows(h, "SELECT workspace_id FROM org_stations WHERE station = ?", a), [{ workspace_id: other }]);
    assert.deepEqual(await rows(h, "SELECT id FROM revocations WHERE workspace = ?", workspace), []);
  } finally { await h.close(); }
});

test("operator imports, previews, adopts and claims with both audit logs and no workspace ownership", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, gus, sub } = await orgSetUp(h, { platform_access_days: 7 });
    const admin = `/v1/admin/orgs/${org}`;
    for (const suffix of ["/members/import", "/adopt", "/stations/claim"]) {
      assert.deepEqual(adminRouteScope("POST", admin + suffix)?.allow, ["workspaces:admin"]);
      assert.equal(adminRouteScope("GET", admin + suffix), null);
    }
    const policies = { allow_byod_station: true, guests_policy: "allow", xshare_policy: "by_workspace" };
    const made = await json(operator("POST", "/v1/admin/orgs", { name: "New", owner_email: "olga@example.test",
      max_seats: 50, max_workspaces: 30, max_stations: 40, max_rigs: 10, ...policies }));
    const { audit: created } = await json(operator("GET", "/v1/admin/audit"));
    const creation = created.find((e: { action: string; target: string }) => e.action === "org.create" && e.target === "New");
    assert.equal(creation.detail, "olga@example.test allow_byod_station=true guests_policy=allow xshare_policy=by_workspace");
    const updated = await json(operator("PATCH", admin, policies));
    for (const [key, value] of Object.entries(policies)) {
      assert.equal(made[key], value);
      assert.equal(updated[key], value);
    }
    const workspace = (await json(gus("POST", "/v1/workspaces", { name: "Outside" }))).id;
    await station(h, workspace, a, sub.gus);
    const imported = await json(operator("POST", admin + "/members/import", { emails: ["gus@example.test", "later@example.test"] }));
    assert.deepEqual(imported.joined, ["gus@example.test"]);
    assert.deepEqual(imported.invited, ["later@example.test"]);
    const input = { workspace, preserve_ui_config: true, claim_stations: true };
    assert.equal((await olga("POST", `/v1/orgs/${org}/workspaces/adopt`, { ...input, operator: true })).status, 404);
    const dry = await json(operator("POST", admin + "/adopt", { ...input, dry_run: true }));
    assert.equal(dry.workspace_name, "Outside");
    assert.deepEqual(dry.unclaimed_stations, [{ id: a, name: "Node a" }]);
    const adoption = await json(operator("POST", admin + "/adopt", input));
    assert.equal(adoption.adopted, true);
    assert.equal(adoption.workspace_name, "Outside");
    assert.deepEqual(await rows(h, "SELECT added_by FROM org_members WHERE org = ? AND sub = ?", org, sub.gus), [{ added_by: orgActor(org) }]);
    assert.deepEqual(await rows(h, "SELECT granted_by FROM org_role_bindings WHERE org = ? AND scope_id = ? AND principal_id = ?", org, workspace, sub.gus),
      [{ granted_by: orgActor(org) }]);
    await station(h, workspace, b, sub.gus);
    const result = await json(operator("POST", admin + "/stations/claim", { workspace, stations: [a, b] }));
    assert.deepEqual([result.claimed, result.already], [[b], [a]]);
    await h.settled();
    const audit = (await json(olga("GET", `/v1/orgs/${org}/audit`))).events;
    const platform = JSON.stringify(await json(operator("GET", "/v1/admin/audit")));
    for (const action of ["org.member.import", "org.workspace.adopt", "org.station.claim"]) {
      assert.ok(platform.includes(action), action);
      const events = audit.filter((e: { action: string }) => e.action === action);
      assert.equal(events.length, action === "org.station.claim" ? 2 : 1);
      assert.equal(events[0].actor_sub, "operator");
      assert.equal(events[0].actor_email, "");
    }
  } finally { await h.close(); }
});

test("a team assigned by operator import grants workspace access at first sign-in", async () => {
  const h = await harness();
  try {
    const { org, operator, olga } = await orgSetUp(h, { platform_access_days: 7 });
    const teamId = await team(olga, org, "Build");
    const workspace = await orgWorkspace(olga, org, "Builds");
    await json(olga("POST", `/v1/orgs/${org}/bindings`, {
      principal_type: "team", principal_id: teamId, role_id: "ws_member", scope_type: "workspace", scope_id: workspace,
    }));
    const email = "later@example.test";
    await json(operator("POST", `/v1/admin/orgs/${org}/members/import`, { emails: [email], teams: [teamId] }));
    const [invite] = await rows(h, "SELECT added_by, initial_team_inviters_json FROM org_invited WHERE org = ? AND email = ?", org, email);
    assert.equal(invite!.added_by, orgActor(org));
    assert.deepEqual(JSON.parse(invite!.initial_team_inviters_json as string), { [teamId]: orgActor(org) });

    const { subject } = await h.login("later");
    assert.deepEqual(await rows(h, "SELECT added_by FROM org_members WHERE org = ? AND sub = ?", org, subject), [{ added_by: orgActor(org) }]);
    assert.deepEqual(await rows(h, "SELECT team_id FROM org_team_members WHERE org = ? AND sub = ?", org, subject), [{ team_id: teamId }]);
    assert.deepEqual(await rows(h, "SELECT role, source FROM members WHERE workspace = ? AND sub = ?", workspace, subject), [{ role: "member", source: "iam" }]);
    await h.settled();
    const [activation] = (await json(olga("GET", `/v1/orgs/${org}/audit?action=org.member.activate`))).events;
    assert.deepEqual(JSON.parse(activation.detail), { teams: [teamId] });
  } finally { await h.close(); }
});

test("verification names the workspace or pool and the active key limit is 200", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const root = `/v1/orgs/${org}`;
    const workspace = await orgWorkspace(olga, org, "Builds");
    const pool = await json(olga("POST", root + "/pools", { name: "CI" }));
    const create = (target: object) => olga("POST", root + "/provision-keys", { name: "fleet", ...target });
    const verify = async (target: object) => {
      const { key } = await json(create(target));
      const response = await h.fetch("/v1/provision/verify", { headers: { authorization: `Bearer ${key}` } });
      const data = await response.json() as { workspace_name: string | null; pool_name: string | null };
      return [data.workspace_name, data.pool_name];
    };
    assert.deepEqual(await verify({ workspace }), ["Builds", null]);
    assert.deepEqual(await verify({ mode: "compute", pool: pool.id }), [null, "CI"]);
    await (await h.object("DIRECTORY", "primary")).sqlRun(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 197)
      INSERT INTO org_provision_keys (id, org, name, prefix, token_hash, mode, created_by, created_at)
      SELECT 'seed'||i, ?, 'seed', 'seed', 'seed'||i, 'agent', 'seed', 1 FROM n`, org);
    await json(create({ workspace }));
    assert.deepEqual(await refused(create({ workspace })), [409, "too_many_keys"]);
  } finally { await h.close(); }
});

test("a guest's station is excluded from preview and adoption and blocks the entire claim batch", async () => {
  const h = await harness();
  try {
    const { org, adam, olga, sub } = await orgSetUp(h);
    const workspace = (await json(adam("POST", "/v1/workspaces", { name: "Legacy" }))).id;
    await json(adam("POST", `/v1/workspaces/${workspace}/members`, { emails: ["gus@example.test"], role: "admin" }));
    const root = `/v1/orgs/${org}`;
    await json(olga("PATCH", root, { guests_policy: "by_workspace" }));
    await station(h, workspace, a, sub.gus);
    const adopt = (opts: Record<string, unknown> = {}) => adam("POST", root + "/workspaces/adopt", { workspace, claim_stations: true, ...opts });
    const dry = await json(adopt({ dry_run: true }));
    assert.deepEqual(dry.byod_required, { provision_keys: 0, rigs: 0, unclaimable_stations: 1, managed_stations: 0 });
    assert.deepEqual(dry.unclaimed_stations, []);
    assert.deepEqual(await refused(adopt()), [409, "org_byod_required"]);
    await json(adopt({ allow_without_byod: true }));
    const view = (await json(olga("GET", root + "/workspaces"))).workspaces[0];
    assert.deepEqual([view.agent_stations, view.unclaimed_stations], [[], []]);
    await station(h, workspace, b, orgActor(org));
    for (const stations of [[a], [b, a]]) {
      assert.deepEqual(await refused(olga("POST", root + "/stations/claim", { workspace, stations })), [409, "station_owner_not_in_org"]);
      assert.deepEqual(await rows(h, "SELECT station FROM org_stations"), []);
    }
    await h.settled();
    assert.deepEqual((await json(olga("GET", root + "/audit?action=org.station.claim"))).events, []);
    assert.deepEqual((await json(olga("POST", root + "/stations/claim", { workspace, stations: [b] }))).claimed, [b]);
  } finally { await h.close(); }
});

test("operator adoption claims active members and workspace infrastructure, then permits the imported owner", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, gus, sub } = await orgSetUp(h, { platform_access_days: 7 });
    const workspace = (await json(gus("POST", "/v1/workspaces", { name: "External" }))).id;
    const admin = `/v1/admin/orgs/${org}`;
    await json(operator("PATCH", admin, { guests_policy: "allow" }));
    const keyStation = "c".repeat(64), managed = "d".repeat(64);
    await station(h, workspace, a, sub.gus);
    await station(h, workspace, b, sub.adam);
    await station(h, workspace, keyStation, "pk:fleet");
    await station(h, workspace, managed, sub.gus);
    const dir = await h.object("DIRECTORY", "primary");
    await dir.sqlRun(`INSERT INTO provision_keys (id, workspace, name, prefix, key_hash, created_by, created_at)
      VALUES ('fleet', ?, 'Fleet', 'sfpk_', 'seed', ?, 1)`, workspace, sub.gus);
    await dir.sqlRun(`INSERT INTO managed_stations (id, workspace, provider, name, size, station, created_by, created_at)
      VALUES ('server', ?, 'l4es', 'Server', 'small', ?, ?, 1)`, workspace, managed, sub.gus);
    const adopt = (opts: Record<string, unknown> = {}) => operator("POST", admin + "/adopt", { workspace, claim_stations: true, ...opts });
    const dry = await json(adopt({ dry_run: true }));
    assert.deepEqual(dry.byod_required, { provision_keys: 1, rigs: 0, unclaimable_stations: 1, managed_stations: 1 });
    const eligible = [b, keyStation, managed];
    assert.deepEqual(dry.unclaimed_stations.map((s: { id: string }) => s.id), eligible);
    assert.deepEqual(await refused(adopt()), [409, "org_byod_required"]);
    await json(adopt({ allow_without_byod: true }));
    const view = async () => (await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces[0];
    assert.deepEqual((await view()).agent_stations, eligible);
    assert.deepEqual((await view()).unclaimed_stations, []);
    const claim = () => operator("POST", admin + "/stations/claim", { workspace, stations: [a] });
    assert.deepEqual(await refused(claim()), [409, "station_owner_not_in_org"]);
    await json(operator("POST", admin + "/members/import", { emails: ["gus@example.test"] }));
    assert.deepEqual((await view()).unclaimed_stations, [{ id: a, name: "Node a", last_seen: 42, version: "v1" }]);
    assert.deepEqual((await json(claim())).claimed, [a]);
  } finally { await h.close(); }
});

test("a suspended member's station cannot be claimed, even if a previous claim stays idempotent", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    const workspace = await orgWorkspace(olga, org, "Builds");
    const root = `/v1/orgs/${org}`;
    await station(h, workspace, a, sub.mia);
    await station(h, workspace, b, sub.mia);
    const claim = (id: string) => olga("POST", root + "/stations/claim", { workspace, stations: [id] });
    await json(claim(a));
    await json(olga("PATCH", root + "/members/" + sub.mia, { status: "suspended" }));
    assert.deepEqual((await json(claim(a))).already, [a]);
    assert.deepEqual(await refused(claim(b)), [409, "station_owner_not_in_org"]);
  } finally { await h.close(); }
});

test("replacing a secondary with an older inventory station pins the implicit primary", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const workspace = await orgWorkspace(olga, org, "Builds");
    const root = `/v1/orgs/${org}`;
    const older = "c".repeat(64);
    for (const id of [a, b]) await station(h, workspace, id, orgActor(org));
    await json(olga("POST", root + "/stations/claim", { workspace, stations: [a, b] }));
    const dir = await h.object("DIRECTORY", "primary");
    await dir.sqlRun("INSERT INTO stations (id) VALUES (?)", older);
    await dir.sqlRun(`INSERT INTO org_stations (station, org, name, mode, enrolled_at, enrolled_by)
      VALUES (?, ?, 'Older', 'agent', 1, ?)`, older, org, orgActor(org));
    const primary = async () => (await rows(h, "SELECT agent_station FROM workspaces WHERE id = ?", workspace))[0]!.agent_station;
    const view = async () => (await json(olga("GET", root + "/workspaces"))).workspaces[0];
    const swap = (id: string, replace: string) => olga("PATCH", root + "/stations/" + id, { workspace, replace });
    assert.equal(await primary(), null);
    assert.equal((await view()).agent_station, a);
    await json(swap(older, b));
    assert.equal(await primary(), a);
    assert.equal((await view()).agent_station, a);
    assert.deepEqual((await view()).agent_stations, [older, a]);
    assert.deepEqual(await refused(swap(b, b)), [409, "station_changed"]);
    await json(swap(b, a));
    assert.equal(await primary(), b);
    assert.deepEqual((await view()).agent_stations, [older, b]);
  } finally { await h.close(); }
});

test("removing an admin grant outside adoption still revokes the higher role", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    const workspace = await orgWorkspace(olga, org, "Builds");
    const path = `/v1/orgs/${org}/bindings`;
    const grant = (role_id: string) => json(olga("POST", path, { role_id, scope_type: "workspace", scope_id: workspace, principal_type: "user", principal_id: sub.mia }));
    await grant("ws_member");
    const admin = await grant("ws_admin");
    const revoked = () => rows(h, "SELECT id FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", workspace, sub.mia);
    assert.deepEqual(await revoked(), []);
    await json(olga("DELETE", path + "/" + admin.id));
    assert.deepEqual(await rows(h, "SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub.mia), [{ role: "member" }]);
    assert.deepEqual(await revoked(), [{ id: sub.mia }]);
  } finally { await h.close(); }
});

test("both adoption routes protect live workspace keys and personal rigs until BYOD is enabled", async () => {
  const h = await harness();
  try {
    const { org, adam, olga, operator, sub } = await orgSetUp(h, { platform_access_days: 7 });
    const workspace = (await json(adam("POST", "/v1/workspaces", { name: "Legacy" }))).id;
    const made = await json(adam("POST", `/v1/workspaces/${workspace}/provision-keys`, { name: "Fleet" }));
    const verify = () => h.fetch("/v1/provision/verify", { headers: { authorization: `Bearer ${made.key}` } });
    const dir = await h.object("DIRECTORY", "primary");
    for (const [id, expiry, revoked] of [["past", h.now() - 1, null], ["exact", h.now(), null], ["revoked", null, h.now()]] as const) {
      await dir.sqlRun(`INSERT INTO provision_keys (id, workspace, name, prefix, key_hash, created_by, created_at, expires_at, revoked_at)
        VALUES (?, ?, 'Inactive', 'sfpk_', ?, ?, 1, ?, ?)`, id, workspace, id, sub.adam, expiry, revoked);
    }
    await station(h, workspace, rig, sub.adam, 1);
    const root = `/v1/orgs/${org}`;
    const adopt = (dry_run = false) => adam("POST", root + "/workspaces/adopt", { workspace, dry_run });
    assert.deepEqual((await json(adopt(true))).byod_required, {
      provision_keys: 1, rigs: 1, unclaimable_stations: 0, managed_stations: 0,
    });
    assert.deepEqual(await refused(adopt()), [409, "org_byod_required"]);
    assert.deepEqual(await refused(operator("POST", `/v1/admin/orgs/${org}/adopt`, { workspace })), [409, "org_byod_required"]);
    assert.equal((await verify()).status, 200);
    await json(olga("PATCH", root, { allow_byod_station: true }));
    assert.equal((await json(adopt(true))).byod_required, null);
    assert.equal((await json(adopt())).adopted, true);
    assert.equal((await verify()).status, 200);
  } finally { await h.close(); }
});

test("only explicit consent permits adoption that disables a working workspace key", async () => {
  const h = await harness();
  try {
    const { org, adam } = await orgSetUp(h);
    const workspace = (await json(adam("POST", "/v1/workspaces", { name: "Legacy" }))).id;
    const made = await json(adam("POST", `/v1/workspaces/${workspace}/provision-keys`, { name: "Fleet" }));
    const verify = () => h.fetch("/v1/provision/verify", { headers: { authorization: `Bearer ${made.key}` } });
    const adopt = (allow_without_byod: unknown) => adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace, allow_without_byod });
    assert.deepEqual(await refused(adopt("true")), [400, "invalid_request"]);
    assert.deepEqual(await refused(adopt(false)), [409, "org_byod_required"]);
    assert.equal((await verify()).status, 200);
    assert.equal((await json(adopt(true))).adopted, true);
    assert.deepEqual(await refused(verify()), [403, "org_managed_stations_only"]);
  } finally { await h.close(); }
});

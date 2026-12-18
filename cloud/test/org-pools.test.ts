// An org's compute pools and stations (src/directory/orgs.ts): pools made, changed and deleted by who manages them,
// nodes enrolled into a pool by token or key serving its workspaces one way, agent stations kept in the inventory
// until given a workspace, stations taken out, a workspace's going clearing what named it; and the one migration
// from the org model before (directory/schema.ts `migrateOrgs`).
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { connect, enroll, json, orgSetUp, orgWorkspace, refused, rows, stationKey, team } from "./org-fixture.ts";

test("pools, their nodes and the workspaces they serve; agent stations from the inventory; keys where they point", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia, aud } = await orgSetUp(h);
    const t = await team(olga, org, "Build");
    await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "admin", scope_type: "team", scope_id: t }));
    const pool = await json(mia("POST", `/v1/orgs/${org}/pools`, { name: "CI", team_id: t, description: "runners" }));
    assert.deepEqual([pool.isolation_mode, pool.team_id, pool.stations, pool.workspaces], ["shared_os", t, [], []]);
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/pools`, { name: "CI", team_id: t })), [409, "name_taken"]);
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/pools`, { name: "Nope" })), [403, "forbidden"]);
    const ws = await orgWorkspace(mia, org, "Builds", { team_id: t });

    // A node by a key pointing at the pool: it serves the pool's workspaces, one way, as the org's.
    const key = await json(mia("POST", `/v1/orgs/${org}/provision-keys`, { name: "fleet", mode: "compute", pool: pool.id }));
    assert.deepEqual([key.mode, key.pool_id, key.workspace_id], ["compute", pool.id, null]);
    const verified = await (await h.fetch("/v1/provision/verify", { headers: { authorization: `Bearer ${key.key}` } })).json() as any;
    assert.deepEqual([verified.mode, verified.pool], ["compute", pool.id]);
    const made = await (await h.fetch("/v1/provision/enrollments", { method: "POST", headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" }, body: JSON.stringify({ name: "runner-1" }) })).json() as any;
    assert.deepEqual([made.mode, made.pool, made.workspace], ["compute", pool.id, null]);
    const node = await stationKey();
    assert.equal((await enroll(h, node, made.token, { caps: "org-oneway" })).status, 200);
    await json(mia("PUT", `/v1/orgs/${org}/pools/${pool.id}/workspaces/${ws}`, {}));
    assert.deepEqual(await rows(h, "SELECT workspace, rig, access, enrolled_by FROM station_members WHERE station = ?", node.id), [{ workspace: ws, rig: 1, access: "oneway", enrolled_by: `org:${org}` }]);
    const review = await json(aud("GET", `/v1/orgs/${org}/access?pool=${pool.id}`));
    assert.deepEqual([review.stations, review.workspaces.map((w: any) => w.workspace)], [[node.id], [ws]]);
    const view = (await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces[0];
    assert.deepEqual(view.pools, [{ id: pool.id, allow_vault_inject: false }]);
    // (a member of the workspace sees the node among its rigs)
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.max, role: "member" }));
    const maxCall = h.as(await h.login("max"));
    await connect(h, node, "org-oneway");
    const rigs = (await json(maxCall("GET", `/v1/workspaces/${ws}`))).rigs;
    assert.deepEqual(rigs.map((r: any) => [r.id, r.managed, r.pool_id, r.vault_allow]), [[node.id, "org", pool.id, false]]);

    // A pool with a node is not deleted; out of the pool it serves nothing.
    assert.deepEqual(await refused(mia("DELETE", `/v1/orgs/${org}/pools/${pool.id}`)), [409, "pool_has_stations"]);
    const other = await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "Spare" }));
    assert.deepEqual(await refused(mia("PATCH", `/v1/orgs/${org}/stations/${node.id}`, { pool: other.id })), [403, "forbidden"]);
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${node.id}`, { pool: other.id, name: "runner-one" }));
    assert.deepEqual(await rows(h, "SELECT workspace FROM station_members WHERE station = ?", node.id), []);
    await json(olga("DELETE", `/v1/orgs/${org}/stations/${node.id}`));
    assert.deepEqual(await rows(h, "SELECT station FROM org_stations WHERE station = ?", node.id), []);
    await json(mia("DELETE", `/v1/orgs/${org}/pools/${pool.id}`));
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_pool_workspaces"), [{ n: 0 }]);

    // An agent station into the inventory (org-wide admins'), then given a workspace, which it serves alone.
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "agent" })), [403, "forbidden"]);
    const agent = await stationKey();
    assert.equal((await enroll(h, agent, (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "agent" }))).token)).status, 200);
    assert.deepEqual((await json(olga("GET", `/v1/orgs/${org}/stations`))).stations.map((s: any) => [s.id, s.mode, s.workspace_id]), [[agent.id, "agent", null]]);
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${agent.id}`, { workspace: ws }));
    assert.equal((await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces[0].agent_station, agent.id);
    const state = await (await connect(h, agent))();
    assert.deepEqual([state.workspace, state.org.mode, state.org.allow_external_xshare], [ws, "agent", false]);
    // Its org lets its workspaces share outside where each says: the station hears it.
    await json(olga("PATCH", `/v1/orgs/${org}`, { xshare_policy: "by_workspace" }));
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_external_xshare_override: true }));
    assert.equal((await (await connect(h, agent))()).org.allow_external_xshare, true);

    // The workspace gone: its rules, bindings and keys with it; its agent station serves none.
    const wsKey = await json(mia("POST", `/v1/orgs/${org}/provision-keys`, { name: "ws", workspace: ws }));
    await json(mia("DELETE", `/v1/orgs/${org}/workspaces/${ws}`));
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_role_bindings WHERE scope_type = 'workspace' AND scope_id = ?", ws), [{ n: 0 }]);
    assert.deepEqual(await rows(h, "SELECT workspace_id FROM org_stations WHERE station = ?", agent.id), [{ workspace_id: null }]);
    assert.notEqual((await rows(h, "SELECT revoked_at FROM org_provision_keys WHERE id = ?", wsKey.id))[0]!.revoked_at, null);
    assert.equal((await h.fetch("/v1/provision/verify", { headers: { authorization: `Bearer ${wsKey.key}` } })).status, 401);
  } finally {
    await h.close();
  }
});

test("the org model before is dropped once, workspaces of no org left as they are", async () => {
  const h = await harness();
  try {
    const { olga } = await orgSetUp(h);
    const ws = (await json(olga("POST", "/v1/workspaces", { name: "Kept" }))).id;
    const dir = await h.object("DIRECTORY", "primary");
    const after = await dir.migrateOldOrgs(ws, "f".repeat(64));
    assert.deepEqual(after.tables, ["org_teams", "orgs"]);
    assert.deepEqual([after.org, after.oneway, after.runs], [null, 0, 1]);
    assert.ok(after.columns.includes("guests_policy") && !after.columns.includes("allow_guests"));
    assert.equal((await olga("GET", `/v1/workspaces/${ws}`)).status, 200);
  } finally {
    await h.close();
  }
});

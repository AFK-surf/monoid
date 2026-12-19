// What an org's control plane lists (src/directory/orgs.ts: its teams, people, grants, workspaces, pools, stations,
// keys, and an access review of a workspace or a pool) is read in a number of SQLite reads that does not grow with the
// org: one org of one of each and one of 20 teams, 50 people, 20 workspaces, 10 pools and 30 stations read alike.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { json, orgSetUp, type Harness } from "./org-fixture.ts";

/** An org of `n` of each kind, put in the Directory's rows as its API would have left them; a workspace and a pool of it. */
async function seed(h: Harness, org: string, n: { teams: number; people: number; workspaces: number; pools: number; stations: number }): Promise<{ ws: string; pool: string }> {
  const at = h.now();
  const stmts: [string, ...unknown[]][] = [];
  const put = (query: string, ...args: unknown[]) => { stmts.push([query, ...args]); };
  const teams: { id: string; path: string }[] = [];
  for (let i = 0; i < n.teams; i++) {
    const parent = i > 0 && i % 3 !== 0 ? teams[Math.floor((i - 1) / 2)]! : null;
    const id = `t_${org.slice(-6)}_${i}`;
    const path = `${parent?.path ?? "/"}${id}/`;
    teams.push({ id, path });
    put("INSERT INTO org_teams (org, id, parent_id, path, depth, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", org, id, parent?.id ?? null, path, path.split("/").length - 3, `Team ${i}`, at);
  }
  // (a role of its own, bound beside the built-in ones: read with them, never once a binding)
  put("INSERT INTO org_roles (org, id, name, scope_kinds_json, permissions_json, created_by, created_at) VALUES (?, ?, 'Ops', '[\"org\",\"team\"]', '[\"infra.manage\"]', 'seed', ?)", org, `r_${org.slice(-6)}`, at);
  for (let i = 0; i < n.people; i++) {
    const sub = `seed-${org.slice(-6)}-${i}`;
    put("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES (?, ?, ?, ?, ?)", sub, `${sub}@example.test`, `${sub}@example.test`, sub, at);
    put("INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, ?, 'active', 'seed', ?)", org, sub, at);
    put("INSERT INTO org_team_members (org, team_id, sub, added_at) VALUES (?, ?, ?, ?)", org, teams[i % teams.length]!.id, sub, at);
    if (i % 5 === 0) put("INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, created_at) VALUES (?, ?, 'user', ?, ?, 'team', ?, 'seed', ?)", `r_${sub}`, org, sub, `r_${org.slice(-6)}`, teams[i % teams.length]!.id, at);
    if (i % 10 === 0) put("INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, created_at) VALUES (?, ?, 'user', ?, 'team_admin', 'team', ?, 'seed', ?)", `g_${sub}`, org, sub, teams[i % teams.length]!.id, at);
  }
  const workspaces: string[] = [];
  for (let i = 0; i < n.workspaces; i++) {
    const ws = `${org.slice(-20)}W${String(i).padStart(5, "0")}`;
    workspaces.push(ws);
    put("INSERT INTO workspaces (id, name, created_by, created_at, org, team_id) VALUES (?, ?, 'seed', ?, ?, ?)", ws, `W${i}`, at, org, teams[i % teams.length]!.id);
    put("INSERT INTO org_role_bindings (id, org, scope_type, scope_id, principal_type, principal_id, role_id, granted_by, created_at) VALUES (?, ?, 'workspace', ?, 'team', ?, 'ws_member', 'seed', ?)", `a_${ws}`, org, ws, teams[i % teams.length]!.id, at);
    put("INSERT INTO org_role_bindings (id, org, scope_type, scope_id, principal_type, principal_id, role_id, granted_by, created_at, expires_at) VALUES (?, ?, 'workspace', ?, 'user', ?, 'ws_admin', 'seed', ?, ?)", `b_${ws}`, org, ws, `seed-${org.slice(-6)}-${i % n.people}`, at, at + 3600);
  }
  const pools: string[] = [];
  for (let i = 0; i < n.pools; i++) {
    const pool = `p_${org.slice(-6)}_${i}`;
    pools.push(pool);
    put("INSERT INTO org_pools (org, id, name, team_id, isolation_mode, created_at) VALUES (?, ?, ?, ?, 'sandboxed', ?)", org, pool, `Pool ${i}`, teams[i % teams.length]!.id, at);
    for (const ws of workspaces.filter((_, j) => j % n.pools === i || j === 0)) put("INSERT INTO org_pool_workspaces (org, pool_id, workspace, allow_vault_inject, granted_by, created_at) VALUES (?, ?, ?, 1, 'seed', ?)", org, pool, ws, at);
  }
  for (let i = 0; i < n.stations; i++) {
    const station = `${org.slice(-6).toLowerCase()}${String(i).padStart(4, "0")}`.padEnd(64, "a");
    const agent = i % 2 === 0;
    put("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, '0.9.0')", station, at);
    put("INSERT INTO org_stations (station, org, name, mode, workspace_id, pool_id, enrolled_at, enrolled_by) VALUES (?, ?, ?, ?, ?, ?, ?, 'seed')",
      station, org, `S${i}`, agent ? "agent" : "compute", agent ? workspaces[i % workspaces.length]! : null, agent ? null : pools[i % pools.length]!, at);
    if (agent) put("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, ?, ?, ?)", workspaces[i % workspaces.length]!, station, `S${i}`, at, `org:${org}`);
  }
  await (await h.object("DIRECTORY", "primary")).sqlBatch(stmts);
  return { ws: workspaces[0]!, pool: pools[0]! };
}

test("an org's lists and access reviews are read in as many reads however large it is", async () => {
  const h = await harness();
  try {
    const { operator, olga, sub } = await orgSetUp(h);
    const make = async (name: string) => (await json(operator("POST", "/v1/admin/orgs", { name, owner_email: "olga@example.test", max_seats: 1000, max_workspaces: 100, max_stations: 100, max_rigs: 10 }))).id as string;
    const small = await make("Small");
    const big = await make("Big");
    const one = await seed(h, small, { teams: 1, people: 1, workspaces: 1, pools: 1, stations: 1 });
    const many = await seed(h, big, { teams: 20, people: 50, workspaces: 20, pools: 10, stations: 30 });
    // (the big one is what it says)
    assert.equal((await json(olga("GET", `/v1/orgs/${big}/stations`))).stations.length, 30);
    assert.equal((await json(olga("GET", `/v1/orgs/${big}/access?workspace=${many.ws}`))).members.length > 1, true);
    const dir = await h.object("DIRECTORY", "primary");
    const reads = async (call: string, ...args: unknown[]) => dir.queriesOf(call, ...args);
    for (const call of ["org", "orgTeams", "orgMembers", "orgGrants", "orgRoles", "orgBindings", "orgWorkspaces", "orgPools", "orgStations", "orgProvisionKeys"]) {
      const [a, b] = [await reads(call, sub.olga, small), await reads(call, sub.olga, big)];
      assert.equal(typeof a, "number", `${call}: ${a}`);
      assert.equal(a, b, `${call}: ${a} reads for one of each, ${b} for the larger`);
    }
    for (const [label, query] of [["workspace", (o: { ws: string }) => ({ workspace: o.ws })], ["pool", (o: { pool: string }) => ({ pool: o.pool })]] as const) {
      const [a, b] = [await reads("accessReview", sub.olga, small, query(one)), await reads("accessReview", sub.olga, big, query(many))];
      assert.equal(typeof a, "number", `${label}: ${a}`);
      assert.equal(a, b, `access review of a ${label}: ${a} reads for one of each, ${b} for the larger`);
    }
  } finally {
    await h.close();
  }
});

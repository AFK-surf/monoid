// What the org console's writes lean on being whole (src/directory/orgs.ts, src/org-audit.ts): a workspace's agent
// station swapped in one transaction or not at all, a department's deletion saying in the log what it took with it, the
// log exported batch by batch from where the last stopped, and a reason or description past 500 code points refused,
// never cut.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { enroll, json, orgSetUp, orgWorkspace, refused, rows, stationKey, team, type Call, type Harness, type StationKey } from "./org-fixture.ts";

/** An agent station enrolled into the org's inventory. */
async function agentStation(h: Harness, olga: Call, org: string, name: string): Promise<StationKey> {
  const key = await stationKey();
  assert.equal((await enroll(h, key, (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name }))).token)).status, 200);
  return key;
}

const servingOf = async (h: Harness, ws: string) =>
  (await rows(h, "SELECT station FROM station_members WHERE workspace = ? AND rig IS NULL ORDER BY station", ws)).map((r) => r.station as string);

test("a workspace's agent station is swapped in one transaction, or nothing changes where another got there first", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Builds");
    const [a, b, c] = [await agentStation(h, olga, org, "a"), await agentStation(h, olga, org, "b"), await agentStation(h, olga, org, "c")];
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${a.id}`, { workspace: ws }));
    const where = async () => Object.fromEntries((await rows(h, "SELECT station, workspace_id FROM org_stations WHERE org = ?", org)).map((r) => [r.station, r.workspace_id]));

    // What the caller saw serving it is not what serves it: refused, the one serving it kept.
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${b.id}`, { workspace: ws, replace: c.id })), [409, "station_changed"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${b.id}`, { workspace: ws, replace: null })), [409, "station_changed"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${b.id}`, { workspace: ws, replace: (await stationKey()).id })), [409, "station_changed"]);
    // (a swap names the workspace it is for)
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${b.id}`, { workspace: null, replace: a.id })), [400, "invalid_request"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${b.id}`, { name: "b2", replace: a.id })), [400, "invalid_request"]);
    // A new one the org does not have: the old one stays.
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${(await stationKey()).id}`, { workspace: ws, replace: a.id })), [404, "station_not_found"]);
    assert.deepEqual(await where(), { [a.id]: ws, [b.id]: null, [c.id]: null });
    assert.deepEqual(await servingOf(h, ws), [a.id]);

    // Swapped: the old one out, the new one in, said as one change.
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${b.id}`, { workspace: ws, replace: a.id }));
    assert.deepEqual(await where(), { [a.id]: null, [b.id]: ws, [c.id]: null });
    assert.deepEqual(await servingOf(h, ws), [b.id]);
    await h.settled();
    const log = await h.object("ORG_AUDIT", org);
    const said = JSON.parse(((await log.list({ action: "org.station.update", limit: 1 })).events[0] as any).detail);
    assert.deepEqual([said.workspace, said.was, said.replaced], [ws, null, a.id]);

    // Two managers swapping the same one at once: one of them, the other refused, one station serving it.
    const both = await Promise.all([
      olga("PATCH", `/v1/orgs/${org}/stations/${a.id}`, { workspace: ws, replace: b.id }),
      olga("PATCH", `/v1/orgs/${org}/stations/${c.id}`, { workspace: ws, replace: b.id }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const lost = both.find((r) => r.status === 409)!;
    assert.equal(((await lost.json()) as { error: string }).error, "station_changed");
    const serving = await servingOf(h, ws);
    assert.equal(serving.length, 1);
    assert.deepEqual((await rows(h, "SELECT station FROM org_stations WHERE org = ? AND workspace_id = ?", org, ws)).map((r) => r.station), serving);
  } finally {
    await h.close();
  }
});

test("a department's deletion says in the log whom and what it took with it, each binding once", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    const t = await team(olga, org, "Ops");
    await json(olga("PUT", `/v1/orgs/${org}/teams/${t}/members/${sub.mia}`));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${t}/members/${sub.max}`));
    const ws = await orgWorkspace(olga, org, "Ops desk", { team_id: t });
    const other = await orgWorkspace(olga, org, "Elsewhere");
    const pool = await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "Ops pool", team_id: t }));
    const bind = (body: Record<string, unknown>) => json(olga("POST", `/v1/orgs/${org}/bindings`, body));
    // (the department as who holds, as where it holds, and as both in one binding)
    await bind({ principal_type: "team", principal_id: t, role_id: "ws_member", scope_type: "workspace", scope_id: other });
    await bind({ principal_type: "user", principal_id: sub.adam, role_id: "team_admin", scope_type: "team", scope_id: t });
    await bind({ principal_type: "team", principal_id: t, role_id: "team_admin", scope_type: "team", scope_id: t });
    const ids = async (where: string) => (await rows(h, `SELECT id FROM org_role_bindings WHERE org = ? AND ${where}`, org, t)).map((r) => r.id as string);
    const naming = new Set([...(await ids("principal_type = 'team' AND principal_id = ?")), ...(await ids("scope_type = 'team' AND scope_id = ?"))]);
    assert.ok(naming.size >= 3);
    const members = (await rows(h, "SELECT COUNT(*) AS n FROM org_team_members WHERE org = ? AND team_id = ?", org, t))[0]!.n;
    assert.equal(members, 2);

    await json(olga("DELETE", `/v1/orgs/${org}/teams/${t}`));
    await h.settled();
    const log = await h.object("ORG_AUDIT", org);
    const event = (await log.list({ action: "org.team.delete" })).events[0] as any;
    assert.deepEqual([event.target_id, event.target_label], [t, "Ops"]);
    assert.deepEqual(JSON.parse(event.detail), { removed_members: 2, removed_bindings: naming.size, unassigned_workspaces: [ws], unassigned_pools: [pool.id] });
    assert.deepEqual(await rows(h, "SELECT team_id FROM workspaces WHERE id = ?", ws), [{ team_id: null }]);
  } finally {
    await h.close();
  }
});

test("the log is exported batch by batch from where the last stopped, each event once, alike in both formats", async () => {
  const h = await harness();
  try {
    const log = await h.object("ORG_AUDIT", "org_cursor");
    // (six events, four of them in one second: a batch ends inside it)
    const event = (id: string, at: number) => ({ id, created_at: at, actor_sub: "s", actor_email: "lin@example.com", action: "org.member.add", target_kind: "member", target_id: "m", target_label: "x", detail: "{}" });
    const made = [event("e1", 100), event("e2", 100), event("e3", 100), event("e4", 100), event("e5", 99), event("e6", 98)];
    await log.deliver("org_cursor", { audit: made });
    const order = made.map((e) => e.id).sort((x, y) => (made.find((e) => e.id === y)!.created_at - made.find((e) => e.id === x)!.created_at) || (x < y ? 1 : -1));
    const idsOf = (body: string, format: "jsonl" | "csv") =>
      format === "jsonl" ? body.trimEnd().split("\n").map((l) => JSON.parse(l).id as string) : body.trimEnd().split("\r\n").slice(1).map((l) => l.split(",")[0]!);
    for (const format of ["jsonl", "csv"] as const) {
      const first = await log.exportEvents({}, format, 3);
      assert.equal(first.truncated, true);
      assert.equal(first.next_cursor, "100.e2");
      const second = await log.exportEvents({ cursor: first.next_cursor }, format, 3);
      assert.equal(second.truncated, false);
      assert.equal(second.next_cursor, null);
      const ids = [...idsOf(first.body, format), ...idsOf(second.body, format)];
      assert.deepEqual(ids, order);
      assert.equal(new Set(ids).size, made.length);
    }
    // (an export whole at once names no next batch)
    assert.equal((await log.exportEvents({}, "jsonl", 6)).next_cursor, null);
    await assert.rejects(log.exportEvents({ cursor: "nope" }, "jsonl", 3));
  } finally {
    await h.close();
  }
});

test("a reason or a role's description past 500 code points is refused, never cut", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Prod");
    // (an emoji is one code point and two UTF-16 halves: 500 of them pass)
    const atMost = "😀".repeat(250) + "中".repeat(249) + "a";
    const past = atMost + "😀";
    const intervene = (reason: string) => olga("POST", `/v1/orgs/${org}/bindings`, { principal_type: "user", principal_id: sub.olga, role_id: "ws_admin", scope_type: "workspace", scope_id: ws, expires_at: h.now() + 3600, reason });
    assert.deepEqual(await refused(intervene(past)), [400, "reason_too_long"]);
    const kept = await json(intervene(`  ${atMost.slice(0, -1)}  `));
    assert.equal(kept.reason, atMost.slice(0, -1));
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/roles`, { name: "Long", permissions: ["infra.manage"], description: past })), [400, "description_too_long"]);
    const role = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Ops", permissions: ["infra.manage"], description: atMost }));
    assert.equal(role.description, atMost);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/roles/${role.id}`, { description: past })), [400, "description_too_long"]);
    assert.equal((await json(olga("PATCH", `/v1/orgs/${org}/roles/${role.id}`, { description: "😀".repeat(500) }))).description, "😀".repeat(500));
  } finally {
    await h.close();
  }
});

// The org IAM's adversarial cases (RFD v3.1 §3.3, §3.2, §4): nobody gives what they could not have given themselves
// through a team's people or its place in the tree, an intervention ends when it says (its credentials too, with or
// without the alarm), an org's station serves where it is put alone, nobody hangs a pool into a workspace not theirs,
// and a pool sharing one OS takes no vault's secrets.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { connect, enroll, iamOf, json, later, orgSetUp, orgWorkspace, refused, rows, stationKey, team } from "./org-fixture.ts";

const DEVICE = "cd".repeat(32);
const payload = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as { exp: number; role?: string; workspaces?: string[]; admin_workspaces?: string[] };

test("① a subtree's admin adds nobody to a team whose ancestors hold what it does not manage", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const eng = await team(olga, org, "Engineering");
    const ios = await team(olga, org, "iOS", eng);
    await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "admin", scope_type: "team", scope_id: ios }));
    // Nothing above it yet: its admin adds people, within its subtree alone.
    await json(mia("PUT", `/v1/orgs/${org}/teams/${ios}/members/${sub.max}`));
    assert.deepEqual(await refused(mia("PUT", `/v1/orgs/${org}/teams/${eng}/members/${sub.max}`)), [403, "forbidden"]);
    // Engineering (above it) let into a workspace no team of Mia's owns: Mia may add nobody to iOS any more, nor take anyone out.
    const prod = await orgWorkspace(olga, org, "Prod");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${prod}/access`, { principal_type: "team", principal_id: eng, role: "admin" }));
    assert.deepEqual(await refused(mia("PUT", `/v1/orgs/${org}/teams/${ios}/members/${sub.gus}`)), [404, "member_not_found"]);
    assert.deepEqual(await refused(mia("PUT", `/v1/orgs/${org}/teams/${ios}/members/${sub.aud}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(mia("DELETE", `/v1/orgs/${org}/teams/${ios}/members/${sub.max}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/members`, { emails: ["new@example.test"], teams: [ios] })), [403, "forbidden"]);
    assert.ok(!(await iamOf(h, prod)).includes(`${sub.aud}:admin`));
    // An org-wide admin grant held by Engineering: the same. A team admin grants nothing above its subtree nor org-wide.
    await json(olga("DELETE", `/v1/orgs/${org}/workspaces/${prod}/access/${(await json(olga("GET", `/v1/orgs/${org}/workspaces/${prod}/access`))).rules[0].id}`));
    await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "team", principal_id: eng, role: "admin", scope_type: "org" }));
    assert.deepEqual(await refused(mia("PUT", `/v1/orgs/${org}/teams/${ios}/members/${sub.aud}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.aud, role: "admin", scope_type: "team", scope_id: eng })), [403, "forbidden"]);
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.aud, role: "admin", scope_type: "org" })), [403, "forbidden"]);
    assert.equal((await mia("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.aud, role: "admin", scope_type: "team", scope_id: ios })).status, 200);
  } finally {
    await h.close();
  }
});

test("② a team is never moved under itself, deeper than ten, nor under a parent bringing what its mover does not manage", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const eng = await team(olga, org, "Engineering");
    const ios = await team(olga, org, "iOS", eng);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/teams/${eng}`, { parent_id: ios })), [409, "team_cycle"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/teams/${eng}`, { parent_id: eng })), [409, "team_cycle"]);
    // Depth: 0..10, made or moved.
    let deepest = await team(olga, org, "L0");
    for (let i = 1; i <= 10; i++) deepest = await team(olga, org, `L${i}`, deepest);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/teams`, { name: "L11", parent_id: deepest })), [400, "team_depth_exceeded"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/teams/${eng}`, { parent_id: deepest })), [400, "team_depth_exceeded"]);
    const nine = (await rows(h, "SELECT id FROM org_teams WHERE org = ? AND depth = 9", org))[0]!.id as string;
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/teams/${eng}`, { parent_id: nine })), [400, "team_depth_exceeded"]);
    // Borrowing a new parent: Mia manages Lab and iOS; Engineering (above iOS) is let into Prod, not hers.
    const lab = await team(olga, org, "Lab");
    const x = await team(olga, org, "X", lab);
    for (const scope of [lab, ios]) await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "admin", scope_type: "team", scope_id: scope }));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${x}/members/${sub.max}`));
    const prod = await orgWorkspace(olga, org, "Prod");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${prod}/access`, { principal_type: "team", principal_id: eng, role: "admin" }));
    assert.deepEqual(await refused(mia("PATCH", `/v1/orgs/${org}/teams/${x}`, { parent_id: ios })), [403, "forbidden"]);
    assert.deepEqual(await iamOf(h, prod), []);
    // Nor out of a parent it does not manage.
    assert.deepEqual(await refused(mia("PATCH", `/v1/orgs/${org}/teams/${ios}`, { parent_id: lab })), [403, "forbidden"]);
    // Its owner moves it, and its people come in at once.
    await json(olga("PATCH", `/v1/orgs/${org}/teams/${x}`, { parent_id: ios }));
    assert.deepEqual(await iamOf(h, prod), [`${sub.max}:admin`]);
    assert.equal((await rows(h, "SELECT path FROM org_teams WHERE id = ?", x))[0]!.path, `/${eng}/${ios}/${x}/`);
  } finally {
    await h.close();
  }
});

test("③ an intervention ends when it says: its credential with it, refused at once after, taken out by the alarm", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, aud } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Prod");
    const now = h.now();
    // Oneself: two hours at most, saying why; its admins told.
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin" })), [400, "invalid_expires"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin", expires_at: now + 3 * 3600, reason: "x" })), [400, "invalid_expires"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin", expires_at: now + 3600 })), [400, "reason_required"]);
    // (sessions last five minutes on the test clock: the whole of it within them)
    const ends = now + 120;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin", expires_at: ends, reason: "incident #42" }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.olga}:admin`]);
    const given = await json(olga("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE }));
    assert.equal(given.expires_at, ends);
    assert.equal(payload(given.credential).exp, ends);
    // Past its end, before any alarm: no credential, and out of it.
    await later(h, 120);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE })), [403, "forbidden"]);
    assert.deepEqual(await iamOf(h, ws), []);
    assert.equal((await rows(h, "SELECT 1 AS x FROM revocations WHERE workspace = ? AND id = ?", ws, sub.olga)).length, 1);

    // The alarm: set no later than the end, it takes the rule out, the projection with it, and writes so.
    const until = (await later(h, 0)) + 100;
    await json(adam("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.adam, role: "admin", expires_at: until, reason: "deploy" }));
    // A member for good and an admin until `until`: an admin's credential ends with the admin's rule; a member's after
    // it lasts its usual time, given before the alarm too (the role it gives made what the rules say at once).
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "admin", expires_at: until }));
    const admin = payload((await json(aud("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE }))).credential);
    assert.deepEqual([admin.role, admin.exp], ["admin", until]);
    const dir = await h.object("DIRECTORY", "primary");
    const alarm = await dir.alarmAt();
    assert.ok(alarm !== null && alarm <= until * 1000);
    await later(h, 100);
    const member = payload((await json(aud("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE }))).credential);
    assert.equal(member.role, "member");
    assert.ok(member.exp > until + 86_400);
    assert.ok((await iamOf(h, ws)).includes(`${sub.aud}:member`));
    assert.equal((await rows(h, "SELECT 1 AS x FROM revocations WHERE workspace = ? AND id = ?", ws, sub.aud)).length, 1);
    await dir.sweepAt(Date.now());
    await h.settled();
    assert.deepEqual(await iamOf(h, ws), [`${sub.aud}:member`]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_workspace_access WHERE expires_at IS NOT NULL"), [{ n: 0 }]);
    assert.equal((await rows(h, "SELECT 1 AS x FROM revocations WHERE workspace = ? AND id = ?", ws, sub.adam)).length, 1);
    const log = await json(aud("GET", `/v1/orgs/${org}/audit?action=access.expired`));
    // (Olga's, Adam's and Aud's that ended: each written once)
    assert.equal(log.events.length, 3);
    assert.ok(log.events.every((e: any) => e.target_id === ws));
    assert.equal((await json(aud("GET", `/v1/orgs/${org}/audit?action=access.intervene`))).events.length, 2);
  } finally {
    await h.close();
  }
});

test("④ an agent station serves one workspace and joins none; a compute node serves its pool's alone", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const a = await orgWorkspace(olga, org, "A");
    const b = await orgWorkspace(olga, org, "B");
    const pool = (await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "GPU", isolation_mode: "sandboxed" }))).id;
    const token = async (body: Record<string, unknown>) => (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "s", ...body }))).token as string;
    const agent = await stationKey();
    assert.equal((await enroll(h, agent, await token({ workspace: a }))).status, 200);
    assert.deepEqual([(await enroll(h, agent, await token({ workspace: b }), { join: true })).body.error], ["agent_station_single_workspace"]);
    const personal = (await json(olga("POST", "/v1/workspaces", { name: "Mine" }))).id;
    const own = (await json(olga("POST", `/v1/workspaces/${personal}/enrollments`, { name: "x" }))).token;
    assert.deepEqual((await enroll(h, agent, own, { join: true })).body.error, "agent_station_single_workspace");
    // Given another workspace, it serves that one in place of the first.
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${agent.id}`, { workspace: b }));
    assert.deepEqual(await rows(h, "SELECT workspace FROM station_members WHERE station = ?", agent.id), [{ workspace: b }]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${agent.id}`, { pool })), [409, "agent_station_single_workspace"]);

    const node = await stationKey();
    assert.equal((await enroll(h, node, await token({ mode: "compute", pool }), { caps: "org-oneway" })).status, 200);
    assert.deepEqual((await enroll(h, node, await token({ workspace: a }), { join: true })).body.error, "compute_station_pool_managed");
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/stations/${node.id}`, { workspace: a })), [409, "compute_station_pool_managed"]);
    assert.deepEqual(await rows(h, "SELECT workspace FROM station_members WHERE station = ?", node.id), []);
    await json(olga("PUT", `/v1/orgs/${org}/pools/${pool}/workspaces/${a}`, {}));
    assert.deepEqual(await rows(h, "SELECT workspace, rig, access FROM station_members WHERE station = ?", node.id), [{ workspace: a, rig: 1, access: "oneway" }]);
  } finally {
    await h.close();
  }
});

test("⑤ nobody hangs a pool into a workspace not theirs, nor a workspace into a pool not theirs", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const tA = await team(olga, org, "A");
    const tB = await team(olga, org, "B");
    await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "admin", scope_type: "team", scope_id: tA }));
    const bait = (await json(mia("POST", `/v1/orgs/${org}/pools`, { name: "Bait", team_id: tA }))).id;
    const theirs = await orgWorkspace(olga, org, "Theirs", { team_id: tB });
    const mine = await orgWorkspace(mia, org, "Mine", { team_id: tA });
    assert.deepEqual(await refused(mia("PUT", `/v1/orgs/${org}/pools/${bait}/workspaces/${theirs}`, {})), [403, "forbidden"]);
    const other = (await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "Other", team_id: tB }))).id;
    assert.deepEqual(await refused(mia("PUT", `/v1/orgs/${org}/pools/${other}/workspaces/${mine}`, {})), [403, "forbidden"]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_pool_workspaces"), [{ n: 0 }]);
    assert.equal((await mia("PUT", `/v1/orgs/${org}/pools/${bait}/workspaces/${mine}`, {})).status, 200);
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/pools`, { name: "Rogue", team_id: tB })), [403, "forbidden"]);
  } finally {
    await h.close();
  }
});

test("⑥ a pool sharing one OS takes no vault's secrets; a sandboxed one's are told to its node and the workspace's stations", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Build");
    const shared = (await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "Shared" }))).id;
    assert.deepEqual(await refused(olga("PUT", `/v1/orgs/${org}/pools/${shared}/workspaces/${ws}`, { allow_vault_inject: true })), [409, "shared_pool_no_vault"]);
    const boxed = (await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "Boxed", isolation_mode: "sandboxed" }))).id;
    const token = async (body: Record<string, unknown>) => (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "s", ...body }))).token as string;
    const agent = await stationKey();
    const node = await stationKey();
    assert.equal((await enroll(h, agent, await token({ workspace: ws }))).status, 200);
    assert.equal((await enroll(h, node, await token({ mode: "compute", pool: boxed }), { caps: "org-oneway" })).status, 200);
    const agentState = await connect(h, agent);
    const nodeState = await connect(h, node, "org-oneway");
    await json(olga("PUT", `/v1/orgs/${org}/pools/${boxed}/workspaces/${ws}`, { allow_vault_inject: false }));
    assert.equal((await nodeState()).vault_allow, false);
    await json(olga("PUT", `/v1/orgs/${org}/pools/${boxed}/workspaces/${ws}`, { allow_vault_inject: true }));
    const told = await nodeState();
    assert.deepEqual([told.workspace, told.access, told.vault_allow, told.membership_excluded, told.caps, told.org.mode, told.org.allow_external_xshare], [ws, "oneway", true, true, undefined, "compute", false]);
    const rigs = (await agentState()).rigs;
    assert.deepEqual(rigs, [{ id: node.id, name: "s", owner: `org:${org}`, owner_email: "", owner_name: "Acme Corp", version: "0.9.0", managed: "org", pool_id: boxed, pool_name: "Boxed", isolation_mode: "sandboxed", vault_allow: true }]);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}/stations`))).stations.find((s: any) => s.id === agent.id).mode, "agent");
    // Taking secrets, it stays sandboxed.
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/pools/${boxed}`, { isolation_mode: "shared_os" })), [409, "shared_pool_no_vault"]);
    await json(olga("PUT", `/v1/orgs/${org}/pools/${boxed}/workspaces/${ws}`, { allow_vault_inject: false }));
    await json(olga("PATCH", `/v1/orgs/${org}/pools/${boxed}`, { isolation_mode: "shared_os" }));
    assert.equal((await agentState()).rigs[0].vault_allow, false);
  } finally {
    await h.close();
  }
});

test("⑦ a leaf team deleted takes its people out of what its ancestors let them into; by none who could not take them out", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const eng = await team(olga, org, "Engineering");
    const ios = await team(olga, org, "iOS", eng);
    const ws = await orgWorkspace(olga, org, "Code");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "team", principal_id: eng, role: "member" }));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${ios}/members/${sub.max}`));
    assert.deepEqual(await iamOf(h, ws), [`${sub.max}:member`]);
    // Mia manages Engineering's subtree, not the org-wide admin role iOS holds: she deletes nothing of it.
    const other = await team(olga, org, "Platform", eng);
    await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "team", principal_id: other, role: "admin", scope_type: "org" }));
    await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "admin", scope_type: "team", scope_id: eng }));
    assert.deepEqual(await refused(mia("DELETE", `/v1/orgs/${org}/teams/${other}`)), [403, "forbidden"]);
    await json(olga("DELETE", `/v1/orgs/${org}/teams/${ios}`));
    assert.deepEqual(await iamOf(h, ws), []);
    assert.equal((await rows(h, "SELECT 1 AS x FROM revocations WHERE workspace = ? AND id = ?", ws, sub.max)).length, 1);
  } finally {
    await h.close();
  }
});

test("⑧ a Hub token says what the rules give now and ends with them; refused once they have ended", async () => {
  const h = await harness();
  try {
    const { operator, org, sub, olga, aud } = await orgSetUp(h);
    assert.equal((await operator("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);
    const ws = await orgWorkspace(olga, org, "Prod");
    const now = await later(h, 0);
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "admin", expires_at: now + 60 }));
    const pk = "e".repeat(64);
    const admin = await json(aud("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws }));
    assert.equal(admin.expires_at, now + 60);
    assert.deepEqual(payload(admin.token).admin_workspaces, [ws]);
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin", expires_at: now + 90, reason: "incident" }));
    assert.equal((await json(olga("POST", "/v1/hub/token", { pk_sha256: pk }))).expires_at, now + 90);
    await later(h, 90);
    // (Aud a member for good: a member's token for its usual time; Olga by nothing now: none)
    const member = await json(aud("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws }));
    assert.ok(member.expires_at > now + 3600);
    assert.deepEqual(payload(member.token).admin_workspaces, []);
    assert.deepEqual(await refused(olga("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws })), [403, "forbidden"]);
    // (asked for none by name: the workspace no longer among hers, so none of hers has Hub)
    assert.deepEqual(await refused(olga("POST", "/v1/hub/token", { pk_sha256: pk })), [403, "hub_not_enabled"]);
    assert.deepEqual(await iamOf(h, ws), [`${sub.aud}:member`]);
  } finally {
    await h.close();
  }
});

test("⑨ letting oneself in is an intervention by any account of one's email; by one's own team, said to the workspace's admins", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, aud } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Prod");
    await rows(h, "INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('olga-alt', 'olga@example.test', 'olga@example.test', 'Olga', 1)");
    await rows(h, "INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, 'olga-alt', 'active', 'test', 1)", org);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: "olga-alt", role: "admin" })), [400, "invalid_expires"]);
    const t = await team(olga, org, "Olga alone");
    await json(olga("PUT", `/v1/orgs/${org}/teams/${t}/members/olga-alt`));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "admin" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "team", principal_id: t, role: "member" }));
    await h.settled();
    const granted = (await json(aud("GET", `/v1/orgs/${org}/audit?action=access.grant`))).events.map((e: any) => JSON.parse(e.detail));
    assert.deepEqual(granted.map((d: any) => d.self_included ?? false), [true, false]);
  } finally {
    await h.close();
  }
});

test("⑩ a team moved out from under an owning team leaves the org an owner, or is refused", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const top = await team(olga, org, "Board");
    const child = await team(olga, org, "Chair", top);
    await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "team", principal_id: top, role: "owner" }));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${child}/members/${sub.max}`));
    const own = (await json(olga("GET", `/v1/orgs/${org}/grants`))).grants.find((g: any) => g.role === "owner" && g.principal_type === "user");
    await json(olga("DELETE", `/v1/orgs/${org}/grants/${own.id}`));
    const max = h.as(await h.login("max"));
    assert.deepEqual(await refused(max("PATCH", `/v1/orgs/${org}/teams/${child}`, { parent_id: null })), [409, "last_org_owner"]);
    assert.equal((await rows(h, "SELECT parent_id FROM org_teams WHERE id = ?", child))[0]!.parent_id, top);
  } finally {
    await h.close();
  }
});

test("⑪ a workspace whose station serves another workspace too is not adopted", async () => {
  const h = await harness();
  try {
    const { org, adam } = await orgSetUp(h);
    const one = (await json(adam("POST", "/v1/workspaces", { name: "One" }))).id;
    const two = (await json(adam("POST", "/v1/workspaces", { name: "Two" }))).id;
    const station = await stationKey();
    assert.equal((await enroll(h, station, (await json(adam("POST", `/v1/workspaces/${one}/enrollments`, { name: "box" }))).token)).status, 200);
    assert.equal((await enroll(h, station, (await json(adam("POST", `/v1/workspaces/${two}/enrollments`, { name: "box" }))).token, { join: true })).status, 200);
    assert.deepEqual(await refused(adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: one })), [409, "agent_station_single_workspace"]);
  } finally {
    await h.close();
  }
});

test("⑫ a guest who joins the org and is suspended is out of the org's workspaces as a guest too", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" }));
    const ws = await orgWorkspace(olga, org, "Partners");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "admin" }));
    const mia = h.as(await h.login("mia"));
    await json(mia("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    await json(olga("POST", `/v1/orgs/${org}/members`, { emails: ["gus@example.test"] }));
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.gus}`, { status: "suspended" }));
    assert.deepEqual(await rows(h, "SELECT sub FROM members WHERE workspace = ? AND sub = ?", ws, sub.gus), []);
    assert.equal((await rows(h, "SELECT 1 AS x FROM revocations WHERE workspace = ? AND id = ?", ws, sub.gus)).length, 1);
  } finally {
    await h.close();
  }
});

test("⑬ an invitation's teams are joined only where its inviter may still put people", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia, aud } = await orgSetUp(h);
    const t = await team(olga, org, "Ops");
    const ws = await orgWorkspace(olga, org, "Prod");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "team", principal_id: t, role: "admin" }));
    const grant = await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "admin", scope_type: "org" }));
    await json(mia("POST", `/v1/orgs/${org}/members`, { emails: ["lin@example.test"], teams: [t] }));
    await json(olga("DELETE", `/v1/orgs/${org}/grants/${grant.id}`));
    const lin = h.as(await h.login("lin"));
    const linSub = (await json(lin("GET", "/v1/me"))).user.sub;
    assert.deepEqual(await rows(h, "SELECT status FROM org_members WHERE org = ? AND sub = ?", org, linSub), [{ status: "active" }]);
    assert.deepEqual(await rows(h, "SELECT team_id FROM org_team_members WHERE sub = ?", linSub), []);
    assert.deepEqual(await iamOf(h, ws), []);
    await h.settled();
    const [activated] = (await json(aud("GET", `/v1/orgs/${org}/audit?action=org.member.activate`))).events;
    assert.deepEqual(JSON.parse(activated.detail).skipped_teams, [t]);
  } finally {
    await h.close();
  }
});

test("⑭ a team moved out from under what its ancestors hold, only by one who manages all it leaves", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    // Exec (above A) let into Prod, a workspace no team of Mia's owns; Mia manages A and B, nothing above them.
    const exec = await team(olga, org, "Exec");
    const a = await team(olga, org, "A", exec);
    const c = await team(olga, org, "C", a);
    const b = await team(olga, org, "B");
    for (const scope of [a, b]) await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "admin", scope_type: "team", scope_id: scope }));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${c}/members/${sub.max}`));
    const prod = await orgWorkspace(olga, org, "Prod");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${prod}/access`, { principal_type: "team", principal_id: exec, role: "admin" }));
    assert.ok((await iamOf(h, prod)).includes(`${sub.max}:admin`));
    // Moving C under B would take Max out of Prod, which Mia could not have done by taking him out of C.
    assert.deepEqual(await refused(mia("DELETE", `/v1/orgs/${org}/teams/${c}/members/${sub.max}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(mia("PATCH", `/v1/orgs/${org}/teams/${c}`, { parent_id: b })), [403, "forbidden"]);
    assert.equal((await rows(h, "SELECT parent_id FROM org_teams WHERE id = ?", c))[0]!.parent_id, a);
    assert.ok((await iamOf(h, prod)).includes(`${sub.max}:admin`));
    // Once Exec holds nothing she does not manage, she moves it.
    await json(olga("DELETE", `/v1/orgs/${org}/workspaces/${prod}/access/${(await json(olga("GET", `/v1/orgs/${org}/workspaces/${prod}/access`))).rules[0].id}`));
    await json(mia("PATCH", `/v1/orgs/${org}/teams/${c}`, { parent_id: b }));
    assert.equal((await rows(h, "SELECT parent_id FROM org_teams WHERE id = ?", c))[0]!.parent_id, b);
  } finally {
    await h.close();
  }
});

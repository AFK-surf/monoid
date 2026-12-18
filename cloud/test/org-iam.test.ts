// Enterprise orgs, RFD v3.1 (src/directory/orgs.ts, src/directory/org-iam.ts, src/org-api.ts): the operator makes one,
// its control plane reads and changes what it may and enters no workspace by it, one team tree lets people into
// workspaces by rules projected into their members, people join, move and leave by it, guests come in only where its
// policy lets them and its own people only by its rules, and a workspace of no org is adopted.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { iamOf, json, orgSetUp, orgWorkspace, refused, rows, team } from "./org-fixture.ts";

const DEVICE = "ab".repeat(32);

test("the operator makes, lists and changes an org; its first owner by email takes it up at their first sign-in", async () => {
  const h = await harness();
  try {
    const { operator, org, olga, gus, sub } = await orgSetUp(h);
    assert.equal((await gus("POST", "/v1/admin/orgs", { name: "x", owner_email: "gus@example.test", max_seats: 1, max_workspaces: 1, max_stations: 1, max_rigs: 1 })).status, 404);
    assert.deepEqual(await refused(operator("POST", "/v1/admin/orgs", { name: "No pool", owner_email: "olga@example.test" })), [400, "invalid_limits"]);
    // (the console's list as web/src/admin/orgs.tsx reads it)
    const [listed] = (await json(operator("GET", "/v1/admin/orgs"))).orgs;
    assert.deepEqual({ id: listed.id, name: listed.name, status: listed.status, used: listed.used, max: listed.max },
      { id: org, name: "Acme Corp", status: "active", used: { seats: 5, workspaces: 0, stations: 0, rigs: 0 }, max: { seats: 50, workspaces: 30, stations: 40, rigs: 10 } });
    assert.deepEqual([listed.guests_policy, listed.xshare_policy, listed.allow_byod_station, listed.allow_member_create_ws], ["deny", "deny", false, false]);
    assert.deepEqual((await json(operator("GET", `/v1/admin/orgs/${org}`))).owners, [{ sub: sub.olga, email: "olga@example.test" }]);

    const later = await json(operator("POST", "/v1/admin/orgs", { name: "Later Inc", owner_email: "lin@example.test", max_seats: 5, max_workspaces: 1, max_stations: 1, max_rigs: 1 }));
    assert.deepEqual((await json(operator("GET", `/v1/admin/orgs/${later.id}`))).owners, [{ sub: null, email: "lin@example.test" }]);
    const lin = h.as(await h.login("lin"));
    const linSub = (await json(lin("GET", "/v1/me"))).user.sub;
    assert.deepEqual((await json(lin("GET", "/v1/orgs"))).orgs, [{ id: later.id, name: "Later Inc", status: "active", roles: ["owner"] }]);
    assert.deepEqual((await json(operator("GET", `/v1/admin/orgs/${later.id}`))).owners, [{ sub: linSub, email: "lin@example.test" }]);

    // Suspended: its writes and its workspaces' credentials are refused, its reads go on.
    const ws = await orgWorkspace(olga, org, "Engineering");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin", expires_at: h.now() + 3600, reason: "set up" }));
    assert.equal((await json(operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" }))).status, "suspended");
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/teams`, { name: "x" })), [403, "org_suspended"]);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE })), [403, "org_suspended"]);
    assert.equal((await olga("GET", `/v1/orgs/${org}`)).status, 200);
    await json(operator("PATCH", `/v1/admin/orgs/${org}`, { status: "active" }));
    assert.equal((await olga("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE })).status, 200);
  } finally {
    await h.close();
  }
});

test("control roles read and change what they may, and enter no workspace by it", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, aud, mia, gus } = await orgSetUp(h);
    for (const who of [olga, adam, aud]) for (const list of ["teams", "members", "grants", "workspaces", "pools", "stations", "provision-keys"]) assert.equal((await who("GET", `/v1/orgs/${org}/${list}`)).status, 200, list);
    for (const who of [olga, adam, aud]) assert.equal((await who("GET", `/v1/orgs/${org}/audit`)).status, 200);
    assert.deepEqual(await json(mia("GET", `/v1/orgs/${org}`)), { id: org, name: "Acme Corp", status: "active", roles: [], allow_member_create_ws: false, my_permissions: { owner: false, org: [], teams: {} } });
    for (const list of ["teams", "members", "workspaces", "audit"]) assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}/${list}`)), [403, "forbidden"], list);
    assert.deepEqual(await refused(gus("GET", `/v1/orgs/${org}`)), [404, "org_not_found"]);
    assert.deepEqual((await json(adam("GET", "/v1/orgs"))).orgs[0].roles, ["admin"]);

    // An auditor writes nothing; an org-wide admin no policy and no owner (owners alone), an auditor's role it holds.
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/teams`, { name: "x" })), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" })), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "owner" })), [403, "forbidden"]);
    const audit = await json(adam("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.mia, role: "auditor" }));
    assert.equal(audit.role, "auditor");
    await json(adam("DELETE", `/v1/orgs/${org}/grants/${audit.id}`));
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "sometimes" })), [400, "invalid_policy"]);
    assert.equal((await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "by_workspace", allow_member_create_ws: true }))).guests_policy, "by_workspace");

    // Made by an admin, a workspace has nobody in it: the control plane is not let in by being it.
    const ws = await orgWorkspace(adam, org, "Ops");
    assert.deepEqual(await iamOf(h, ws), []);
    assert.deepEqual(await refused(olga("GET", `/v1/workspaces/${ws}`)), [404, "workspace_not_found"]);
    // Made by a member (the org lets them), its maker is its admin by a rule of their own; under a team they manage none.
    const own = await orgWorkspace(mia, org, "Mia's");
    assert.deepEqual(await iamOf(h, own), [`${sub.mia}:admin`]);
    const t = await team(olga, org, "Eng");
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/workspaces`, { name: "x", team_id: t })), [403, "forbidden"]);

    // An org keeps an active owner: its last cannot go, be suspended, lose the grant, nor delete their account.
    const owner = (await json(olga("GET", `/v1/orgs/${org}/grants`))).grants.find((g: any) => g.role === "owner");
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/grants/${owner.id}`)), [409, "last_org_owner"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/members/${sub.olga}/offboard`, {})), [409, "last_org_owner"]);
    assert.deepEqual(await refused(olga("DELETE", "/v1/me")), [409, "last_org_owner"]);
    assert.deepEqual(await refused(adam("PATCH", `/v1/orgs/${org}/members/${sub.olga}`, { status: "suspended" })), [403, "forbidden"]);
    // An owner is a person, never a team, for good; with another owner, its owner may go.
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "team", principal_id: t, role: "owner" })), [400, "invalid_role"]);
    const max = await json(olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.max, role: "owner" }));
    await json(olga("DELETE", `/v1/orgs/${org}/grants/${owner.id}`));
    assert.deepEqual((await json(olga("GET", "/v1/orgs"))).orgs[0].roles, []);
    assert.deepEqual(await refused(h.as(await h.login("max"))("DELETE", `/v1/orgs/${org}/grants/${max.id}`)), [409, "last_org_owner"]);
  } finally {
    await h.close();
  }
});

test("a team tree's rules let its people and those under it in; they move, are suspended and leave by it", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia, max } = await orgSetUp(h);
    const eng = await team(olga, org, "Engineering");
    const ios = await team(olga, org, "iOS", eng);
    const infra = await team(olga, org, "Infra", eng);
    const ws = await orgWorkspace(olga, org, "Code");
    const prod = await orgWorkspace(olga, org, "Prod");
    await json(olga("PUT", `/v1/orgs/${org}/teams/${ios}/members/${sub.mia}`));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${infra}/members/${sub.max}`));
    const engRule = await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "team", principal_id: eng, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${prod}/access`, { principal_type: "team", principal_id: infra, role: "admin" }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.max}:member`, `${sub.mia}:member`].sort());
    assert.deepEqual(await iamOf(h, prod), [`${sub.max}:admin`]);
    assert.equal((await json(mia("GET", `/v1/workspaces/${ws}`))).org.id, org);
    assert.equal((await mia("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE })).status, 200);
    // (any rule saying admin makes them admin)
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "admin" }));
    assert.ok((await iamOf(h, ws)).includes(`${sub.mia}:admin`));

    // The access review: who, why, through which teams, until when.
    const review = await json(olga("GET", `/v1/orgs/${org}/access?workspace=${ws}`));
    const mias = review.members.find((m: any) => m.sub === sub.mia);
    assert.equal(mias.role, "admin");
    assert.equal(mias.expires_at, null);
    assert.deepEqual(mias.sources.find((s: any) => s.rule === engRule.id).teams.map((t: any) => t.name), ["Engineering", "iOS"]);

    // Moved out of Engineering's subtree, a team's people leave what it let them into, at once and revoked.
    await json(olga("PATCH", `/v1/orgs/${org}/teams/${infra}`, { parent_id: null }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.mia}:admin`]);
    assert.deepEqual(await iamOf(h, prod), [`${sub.max}:admin`]);
    assert.equal((await rows(h, "SELECT 1 AS x FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws, sub.max)).length, 1);
    assert.deepEqual(await refused(max("GET", `/v1/workspaces/${ws}`)), [404, "workspace_not_found"]);
    await json(olga("PATCH", `/v1/orgs/${org}/teams/${infra}`, { parent_id: eng }));
    assert.equal((await iamOf(h, ws)).length, 2);

    // Suspended: out of all; active again: back.
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.max}`, { status: "suspended" }));
    assert.deepEqual([await iamOf(h, ws), await iamOf(h, prod)], [[`${sub.mia}:admin`], []]);
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.max}`, { status: "active" }));
    assert.deepEqual(await iamOf(h, prod), [`${sub.max}:admin`]);

    // Deleting a team with teams under it is refused; a leaf goes with its rules and people.
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/teams/${eng}`)), [409, "team_has_children"]);
    await json(olga("DELETE", `/v1/orgs/${org}/teams/${infra}`));
    assert.deepEqual(await iamOf(h, prod), []);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_role_bindings WHERE principal_id = ?", infra), [{ n: 0 }]);

    // Offboarded: out of its teams, grants, rules and every workspace of the org, its account kept.
    const left = await json(olga("POST", `/v1/orgs/${org}/members/${sub.mia}/offboard`, { mode: "remove" }));
    assert.deepEqual(left.workspaces, [ws]);
    assert.deepEqual(await iamOf(h, ws), []);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_team_members WHERE sub = ?", sub.mia), [{ n: 0 }]);
    assert.deepEqual(await refused(mia("POST", `/v1/workspaces/${ws}/credential`, { device: DEVICE })), [404, "workspace_not_found"]);
    assert.equal((await mia("GET", "/v1/me")).status, 200);
  } finally {
    await h.close();
  }
});

test("guests come in only where the policy lets them, its own people only by its rules", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia, gus } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Partners");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "admin" }));
    assert.deepEqual(await refused(mia("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] })), [403, "org_guests_disabled"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_guests_override: true })), [409, "org_policy_locked"]);
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "by_workspace" }));
    assert.deepEqual(await refused(mia("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] })), [403, "org_guests_disabled"]);
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_guests_override: true }));
    // A guest is a member; the org's own come in by its rules alone.
    assert.deepEqual(await refused(mia("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"], role: "admin" })), [400, "invalid_role"]);
    assert.deepEqual(await refused(mia("POST", `/v1/workspaces/${ws}/members`, { emails: ["max@example.test"] })), [403, "org_iam_managed_member"]);
    await json(mia("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    assert.deepEqual(await rows(h, "SELECT role, source FROM members WHERE workspace = ? AND sub = ?", ws, sub.gus), [{ role: "member", source: "guest" }]);
    assert.equal((await gus("GET", `/v1/workspaces/${ws}`)).status, 200);
    // Its members by rules are its rules' to change, by nobody's hand, their own neither.
    assert.deepEqual(await refused(mia("DELETE", `/v1/workspaces/${ws}/members/${sub.mia}`)), [403, "org_iam_managed_member"]);
    // The policy turned off: its guests go at once.
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "deny" }));
    assert.deepEqual(await rows(h, "SELECT sub FROM members WHERE workspace = ? AND source = 'guest'", ws), []);
    assert.deepEqual(await refused(gus("GET", `/v1/workspaces/${ws}`)), [404, "workspace_not_found"]);
  } finally {
    await h.close();
  }
});

test("a workspace of no org is adopted: its org people by rules, the others guests where guests may be", async () => {
  const h = await harness();
  try {
    const { org, sub, adam, gus, olga } = await orgSetUp(h);
    const ws = (await json(adam("POST", "/v1/workspaces", { name: "Side project" }))).id;
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"], role: "admin" }));
    const dry = await json(adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: ws, dry_run: true }));
    assert.deepEqual(dry.guests.map((g: any) => g.email), ["gus@example.test"]);
    assert.deepEqual(await refused(adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: ws })), [409, "workspace_has_external_members"]);
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "by_workspace" }));
    assert.equal((await json(adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: ws }))).adopted, true);
    assert.deepEqual(await iamOf(h, ws), [`${sub.adam}:admin`]);
    assert.deepEqual(await rows(h, "SELECT role, source FROM members WHERE workspace = ? AND sub = ?", ws, sub.gus), [{ role: "member", source: "guest" }]);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces[0].allow_guests_override, true);
    assert.equal((await rows(h, "SELECT 1 AS x FROM revocations WHERE workspace = ? AND id = ?", ws, sub.gus)).length, 1);
    assert.equal((await gus("GET", `/v1/workspaces/${ws}`)).status, 200);
  } finally {
    await h.close();
  }
});

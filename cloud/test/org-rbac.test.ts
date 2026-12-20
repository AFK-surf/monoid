// RFD v4.1's control plane (src/directory/org-iam.ts, src/directory/orgs.ts `#mayBind`, `#guardInherit`, `#guardSelf`,
// `#mayHandle`, `#mayPlace`, roles and bindings, src/org-api.ts): each red-team case of its review held, adversarially.
// Nobody gives what they do not hold nor for longer (P0-2c), `bindings.manage` opens no workspace (P1-1), oneself into
// a workspace only by one managing it, however it is done (P0-2a/b), HR moves people but borrows no role and is frozen by none
// (P0-1), moving a team moves its assets only between who manage them (P1-4), a role changes only within what its
// changer holds and could bind (P1-2), HR suspends no admin (P1-3), infrastructure's people place no agent station
// (P0-3), nothing is left naming what is gone (P1-5); bindings end on time, what the caller may do is said exactly, the
// routes from before keep working, and the v3.1 tables move into the bindings once.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { enroll, iamOf, json, later, orgSetUp, orgWorkspace, refused, rows, stationKey, team, type Call, type Harness } from "./org-fixture.ts";

/** More people signed in and added to the org by its owner: each one's call and sub, by name. */
async function joined(h: Harness, owner: Call, org: string, names: string[]) {
  const calls: Record<string, Call> = {};
  const subs: Record<string, string> = {};
  for (const name of names) {
    const token = await h.login(name);
    calls[name] = h.as(token);
    subs[name] = token.subject;
  }
  await json(owner("POST", `/v1/orgs/${org}/members`, { emails: names.map((n) => `${n}@example.test`) }));
  return { calls, subs };
}

const bind = (call: Call, org: string, body: Record<string, unknown>) => call("POST", `/v1/orgs/${org}/bindings`, body);
const userBinding = (principal: string, role: string, more: Record<string, unknown> = {}) => ({ principal_type: "user", principal_id: principal, role_id: role, ...more });

test("P0-2c a one-hour admin gives nobody anything for longer than its own hour, itself neither", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const { calls: { tim }, subs } = await joined(h, olga, org, ["tim"]);
    const now = h.now();
    await json(bind(olga, org, userBinding(subs.tim!, "org_admin", { expires_at: now + 3600 })));
    const eng = await team(olga, org, "Engineering");
    const ws = await orgWorkspace(olga, org, "Code");
    for (const [who, role, more] of [[subs.tim, "org_admin", {}], [sub.mia, "org_admin", {}], [sub.mia, "org_admin", { expires_at: now + 7200 }], [sub.mia, "team_admin", { scope_type: "team", scope_id: eng }],
      [sub.mia, "ws_member", { scope_type: "workspace", scope_id: ws }]] as const) {
      assert.deepEqual(await refused(bind(tim!, org, userBinding(who!, role, more))), [400, "invalid_expires"], `${role} ${JSON.stringify(more)}`);
    }
    await json(bind(tim!, org, userBinding(sub.mia, "people_admin", { expires_at: now + 1800 })));
    await json(bind(tim!, org, userBinding(sub.mia, "ws_member", { scope_type: "workspace", scope_id: ws, expires_at: now + 1800 })));
    assert.deepEqual(await iamOf(h, ws), [`${sub.mia}:member`]);
    // A team holding a role for good: the one-hour admin puts nobody into it, as that would give it for good.
    await json(bind(olga, org, { principal_type: "team", principal_id: eng, role_id: "infra_admin", scope_type: "org" }));
    assert.deepEqual(await refused(tim!("PUT", `/v1/orgs/${org}/teams/${eng}/members/${sub.max}`)), [400, "invalid_expires"]);
    assert.equal((await mia("POST", `/v1/orgs/${org}/teams`, { name: "HR's" })).status, 200);
  } finally {
    await h.close();
  }
});

test("P0-2c a one-hour admin lets itself in by a team no longer than its own hour: joining, moving its team, or told so before", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const { calls: { tim }, subs } = await joined(h, olga, org, ["tim"]);
    const now = h.now();
    await json(bind(olga, org, userBinding(subs.tim!, "org_admin", { expires_at: now + 3600 })));
    const ws = await orgWorkspace(olga, org, "Prod");
    const lasting = await team(olga, org, "On call");
    const brief = await team(olga, org, "Incident");
    const home = await team(olga, org, "Home");
    await json(bind(olga, org, { principal_type: "team", principal_id: lasting, role_id: "ws_admin", scope_type: "workspace", scope_id: ws }));
    await json(bind(olga, org, { principal_type: "team", principal_id: brief, role_id: "ws_member", scope_type: "workspace", scope_id: ws, expires_at: now + 1800 }));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${home}/members/${subs.tim}`));
    // (told before it asks, as it would be refused)
    const teams = (await json(tim!("GET", `/v1/orgs/${org}/teams`))).teams as { id: string; self_blocked_subs: string[]; self_move_blocked: string[] }[];
    assert.deepEqual(teams.find((t) => t.id === lasting)!.self_blocked_subs, [subs.tim]);
    assert.deepEqual(teams.find((t) => t.id === brief)!.self_blocked_subs, []);
    assert.deepEqual(teams.find((t) => t.id === home)!.self_move_blocked, [lasting]);
    assert.deepEqual(await refused(tim!("PUT", `/v1/orgs/${org}/teams/${lasting}/members/${subs.tim}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(tim!("PATCH", `/v1/orgs/${org}/teams/${home}`, { parent_id: lasting })), [403, "forbidden"]);
    assert.deepEqual(await iamOf(h, ws), []);
    // A team's rule ending within its hour lets it in as a binding of its own would.
    await json(tim!("PUT", `/v1/orgs/${org}/teams/${brief}/members/${subs.tim}`));
    assert.deepEqual(await iamOf(h, ws), [`${subs.tim}:member`]);
  } finally {
    await h.close();
  }
});

test("P1-1 bindings.manage opens no workspace: a binder neither lets anyone in nor out, nor gives what it does not hold", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const { calls: { rob }, subs } = await joined(h, olga, org, ["rob"]);
    const binder = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Binder", permissions: ["bindings.manage"] }));
    assert.deepEqual([binder.builtin, binder.kind, binder.scope_kinds], [false, "control", ["org", "team"]]);
    await json(bind(olga, org, userBinding(subs.rob!, binder.id)));
    const ws = await orgWorkspace(olga, org, "Vault");
    const kept = await json(bind(olga, org, userBinding(sub.max, "ws_member", { scope_type: "workspace", scope_id: ws })));
    for (const role of ["ws_member", "ws_admin"]) assert.deepEqual(await refused(bind(rob!, org, userBinding(sub.mia, role, { scope_type: "workspace", scope_id: ws }))), [403, "forbidden"]);
    assert.deepEqual(await refused(rob!("DELETE", `/v1/orgs/${org}/bindings/${kept.id}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(rob!("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" })), [403, "forbidden"]);
    assert.deepEqual(await refused(bind(rob!, org, userBinding(sub.mia, "people_admin"))), [403, "forbidden"]);
    assert.deepEqual(await iamOf(h, ws), [`${sub.max}:member`]);
    // What it holds, it gives.
    await json(bind(rob!, org, userBinding(sub.mia, binder.id)));
  } finally {
    await h.close();
  }
});

test("P0-2a an admin binding a workspace to its own team, or joining a team bound to one, is let in as by any binding, written so", async () => {
  const h = await harness();
  try {
    const { org, sub, adam, aud } = await orgSetUp(h);
    const ws = await orgWorkspace(adam, org, "Prod");
    const me = await team(adam, org, "Just me");
    await json(adam("PUT", `/v1/orgs/${org}/teams/${me}/members/${sub.adam}`));
    // (it manages the workspace: for good, no reason asked)
    await json(bind(adam, org, { principal_type: "team", principal_id: me, role_id: "ws_member", scope_type: "workspace", scope_id: ws }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.adam}:member`]);
    const ops = await team(adam, org, "Ops");
    await json(adam("PUT", `/v1/orgs/${org}/teams/${ops}/members/${sub.max}`));
    await json(bind(adam, org, { principal_type: "team", principal_id: ops, role_id: "ws_admin", scope_type: "workspace", scope_id: ws }));
    await json(adam("PUT", `/v1/orgs/${org}/teams/${ops}/members/${sub.adam}`));
    assert.deepEqual(await iamOf(h, ws), [`${sub.adam}:admin`, `${sub.max}:admin`].sort());
    await h.settled();
    const granted = (await json(aud("GET", `/v1/orgs/${org}/audit?action=access.grant`))).events.map((e: any) => JSON.parse(e.detail));
    assert.deepEqual(granted.map((d: any) => [d.principal_id, d.self_included ?? false]), [[ops, false], [me, true]]);
    const [added] = (await json(aud("GET", `/v1/orgs/${org}/audit?action=org.team.member_add`))).events.filter((e: any) => JSON.parse(e.detail).sub === sub.adam && e.target_id === ops);
    assert.deepEqual(JSON.parse(added.detail).self_included, [ws]);
    assert.equal((await json(aud("GET", `/v1/orgs/${org}/audit?action=access.intervene`))).events.length, 0);
  } finally {
    await h.close();
  }
});

test("P0-2a one managing a workspace makes its own intervention lasting as any binding: by the same team, a team's, a team joined or moved under", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const ws = await orgWorkspace(adam, org, "Prod");
    const me = await team(adam, org, "Just me");
    await json(adam("PUT", `/v1/orgs/${org}/teams/${me}/members/${sub.adam}`));
    const now = h.now();
    const onWs = { scope_type: "workspace", scope_id: ws };
    const asTeam = (t: string, more: Record<string, unknown>) => bind(adam, org, { principal_type: "team", principal_id: t, role_id: "ws_admin", ...onWs, ...more });
    // A: the same team binding given again, for good.
    await json(asTeam(me, { expires_at: now + 3600, reason: "incident" }));
    await json(asTeam(me, {}));
    assert.deepEqual(await rows(h, "SELECT expires_at FROM org_role_bindings WHERE principal_id = ? AND scope_id = ?", me, ws), [{ expires_at: null }]);
    await json(olga("DELETE", `/v1/orgs/${org}/bindings/${(await rows(h, "SELECT id FROM org_role_bindings WHERE principal_id = ?", me))[0]!.id}`));
    // B: its own two hours, then a team holding it for good joined, and a team of its own moved under one.
    await json(bind(adam, org, userBinding(sub.adam, "ws_admin", { ...onWs, expires_at: now + 3600, reason: "incident" })));
    const ops = await team(olga, org, "Ops");
    await json(olga("PUT", `/v1/orgs/${org}/teams/${ops}/members/${sub.max}`));
    await json(bind(olga, org, { principal_type: "team", principal_id: ops, role_id: "ws_admin", ...onWs }));
    await json(adam("PATCH", `/v1/orgs/${org}/teams/${me}`, { parent_id: ops }));
    await json(adam("PUT", `/v1/orgs/${org}/teams/${ops}/members/${sub.adam}`));
    assert.deepEqual(await iamOf(h, ws), [`${sub.adam}:admin`, `${sub.max}:admin`].sort());
    // (its own binding stays as given: it ends, the team's keeps it in)
    const [own] = await rows(h, "SELECT expires_at FROM org_role_bindings WHERE principal_id = ? AND scope_id = ?", sub.adam, ws);
    assert.equal(own!.expires_at, now + 3600);
  } finally {
    await h.close();
  }
});

test("P0-2a under its own passing admin's hour, one managing a workspace binds itself a member for good; a lasting member steps up as admin", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Prod");
    const onWs = { scope_type: "workspace", scope_id: ws };
    const now = h.now();
    const me = await team(adam, org, "Just me");
    await json(adam("PUT", `/v1/orgs/${org}/teams/${me}/members/${sub.adam}`));
    await json(bind(adam, org, userBinding(sub.adam, "ws_admin", { ...onWs, expires_at: now + 3600, reason: "incident" })));
    await json(bind(adam, org, { principal_type: "team", principal_id: me, role_id: "ws_member", ...onWs }));
    const ops = await team(olga, org, "Ops");
    await json(bind(olga, org, { principal_type: "team", principal_id: ops, role_id: "ws_member", ...onWs }));
    await json(adam("PUT", `/v1/orgs/${org}/teams/${ops}/members/${sub.adam}`));
    assert.deepEqual(await rows(h, "SELECT role_id, expires_at FROM org_role_bindings WHERE scope_id = ? AND principal_id IN (?, ?) ORDER BY role_id", ws, sub.adam, me),
      [{ role_id: "ws_admin", expires_at: now + 3600 }, { role_id: "ws_member", expires_at: null }]);
    // A member for good by Olga's say steps up as admin for its hours, as ever.
    const mia = sub.mia;
    await json(bind(olga, org, userBinding(mia, "ws_member", onWs)));
    await json(bind(olga, org, userBinding(mia, "org_admin")));
    const asMia = h.as(await h.login("mia"));
    await json(bind(asMia, org, userBinding(mia, "ws_admin", { ...onWs, expires_at: now + 3600, reason: "deploy" })));
    assert.ok((await iamOf(h, ws)).includes(`${mia}:admin`));
  } finally {
    await h.close();
  }
});

test("P0-2a a break-glass by a team joined is written as one, and told to the workspace's admins", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, aud } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Prod");
    await json(bind(olga, org, userBinding(sub.mia, "ws_admin", { scope_type: "workspace", scope_id: ws })));
    const night = await team(olga, org, "Night shift");
    await json(bind(olga, org, { principal_type: "team", principal_id: night, role_id: "ws_admin", scope_type: "workspace", scope_id: ws, expires_at: h.now() + 3600, reason: "night" }));
    await json(adam("PUT", `/v1/orgs/${org}/teams/${night}/members/${sub.adam}`));
    assert.ok((await iamOf(h, ws)).includes(`${sub.adam}:admin`));
    await h.settled();
    const [added] = (await json(aud("GET", `/v1/orgs/${org}/audit?action=org.team.member_add`))).events;
    assert.deepEqual(JSON.parse(added.detail).self_included, [ws]);
  } finally {
    await h.close();
  }
});

test("P0-2b raising oneself from member to admin, directly or by a team, by any account of one's email, is one managing the workspace's to do", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, aud } = await orgSetUp(h);
    const { calls: { hr }, subs } = await joined(h, olga, org, ["hr"]);
    await json(bind(olga, org, userBinding(subs.hr!, "people_admin")));
    const ws = await orgWorkspace(olga, org, "Prod");
    await json(bind(olga, org, userBinding(sub.adam, "ws_member", { scope_type: "workspace", scope_id: ws })));
    const eng = await team(olga, org, "Engineering");
    await json(olga("PUT", `/v1/orgs/${org}/teams/${eng}/members/${sub.adam}`));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${eng}/members/${subs.hr}`));
    await json(bind(adam, org, { principal_type: "team", principal_id: eng, role_id: "ws_admin", scope_type: "workspace", scope_id: ws }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.adam}:admin`, `${subs.hr}:admin`].sort());
    // Another account of Adam's email is Adam: his to let in, written as his own.
    await rows(h, "INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('adam-alt', 'adam@example.test', 'adam@example.test', 'Adam', 1)");
    await rows(h, "INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, 'adam-alt', 'active', 'test', 1)", org);
    await json(bind(adam, org, userBinding("adam-alt", "ws_member", { scope_type: "workspace", scope_id: ws })));
    await h.settled();
    const [own] = (await json(aud("GET", `/v1/orgs/${org}/audit?action=access.grant`))).events;
    assert.deepEqual([JSON.parse(own.detail).principal_id, JSON.parse(own.detail).self_included], ["adam-alt", true]);
    // HR, managing people alone, puts none of its own accounts into a department a workspace lets in.
    await rows(h, "INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('hr-alt', 'hr@example.test', 'hr@example.test', 'HR', 1)");
    await rows(h, "INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, 'hr-alt', 'active', 'test', 1)", org);
    assert.deepEqual(await refused(hr!("PUT", `/v1/orgs/${org}/teams/${eng}/members/hr-alt`)), [403, "forbidden"]);
    assert.ok(!(await iamOf(h, ws)).includes("hr-alt:admin"));
  } finally {
    await h.close();
  }
});

test("P0-1 HR moves its colleagues into teams a workspace lets in, never itself", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const { calls: { hr }, subs } = await joined(h, olga, org, ["hr"]);
    await json(bind(olga, org, userBinding(subs.hr!, "people_admin")));
    const eng = await team(olga, org, "Engineering");
    const ws = await orgWorkspace(olga, org, "Code");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "team", principal_id: eng, role: "member" }));
    await json(hr!("PUT", `/v1/orgs/${org}/teams/${eng}/members/${sub.max}`));
    assert.deepEqual(await iamOf(h, ws), [`${sub.max}:member`]);
    await json(hr!("POST", `/v1/orgs/${org}/members`, { emails: ["mia@example.test"], teams: [eng] }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.max}:member`, `${sub.mia}:member`].sort());
    assert.deepEqual(await refused(hr!("PUT", `/v1/orgs/${org}/teams/${eng}/members/${subs.hr}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(hr!("POST", `/v1/orgs/${org}/members`, { emails: ["hr@example.test"], teams: [eng] })), [403, "forbidden"]);
    await json(hr!("DELETE", `/v1/orgs/${org}/teams/${eng}/members/${sub.max}`));
    assert.deepEqual(await iamOf(h, ws), [`${sub.mia}:member`]);
    // HR makes no workspace, binds none, and its people manage nothing of it.
    assert.deepEqual(await refused(hr!("POST", `/v1/orgs/${org}/workspaces`, { name: "x" })), [403, "forbidden"]);
    assert.deepEqual(await refused(hr!("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.max, role: "member" })), [403, "forbidden"]);
  } finally {
    await h.close();
  }
});

test("P0-1 HR borrows no control-plane role through a team: nobody into SRE's team, itself neither", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const { calls: { hr }, subs } = await joined(h, olga, org, ["hr"]);
    await json(bind(olga, org, userBinding(subs.hr!, "people_admin")));
    const sre = await team(olga, org, "SRE");
    const oncall = await team(olga, org, "On call", sre);
    await json(bind(olga, org, { principal_type: "team", principal_id: sre, role_id: "infra_admin", scope_type: "org" }));
    for (const t of [sre, oncall]) {
      assert.deepEqual(await refused(hr!("PUT", `/v1/orgs/${org}/teams/${t}/members/${sub.max}`)), [403, "forbidden"]);
      assert.deepEqual(await refused(hr!("PUT", `/v1/orgs/${org}/teams/${t}/members/${subs.hr}`)), [403, "forbidden"]);
    }
    assert.deepEqual(await refused(hr!("POST", `/v1/orgs/${org}/members`, { emails: ["lin@example.test"], teams: [oncall] })), [403, "forbidden"]);
    const lab = await team(hr!, org, "Lab");
    assert.deepEqual(await refused(hr!("PATCH", `/v1/orgs/${org}/teams/${lab}`, { parent_id: sre })), [403, "forbidden"]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_team_members WHERE team_id IN (?, ?)", sre, oncall), [{ n: 0 }]);
    await json(olga("PUT", `/v1/orgs/${org}/teams/${oncall}/members/${sub.max}`));
  } finally {
    await h.close();
  }
});

test("P0-1 a team admin binding its workspace to the whole company freezes HR's joiners nowhere", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const { calls: { hr }, subs } = await joined(h, olga, org, ["hr"]);
    await json(bind(olga, org, userBinding(subs.hr!, "people_admin")));
    const company = await team(olga, org, "Company");
    const sales = await team(olga, org, "Sales");
    await json(bind(olga, org, userBinding(sub.mia, "team_admin", { scope_type: "team", scope_id: sales })));
    const ws = await orgWorkspace(mia, org, "Deals", { team_id: sales });
    await json(bind(mia, org, { principal_type: "team", principal_id: company, role_id: "ws_member", scope_type: "workspace", scope_id: ws }));
    await json(hr!("PUT", `/v1/orgs/${org}/teams/${company}/members/${sub.max}`));
    await json(hr!("POST", `/v1/orgs/${org}/members`, { emails: ["lin@example.test"], teams: [company] }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.max}:member`]);
    // Nor does a team admin's binding make it a manager of the company's people.
    assert.deepEqual(await refused(mia("PUT", `/v1/orgs/${org}/teams/${company}/members/${sub.aud}`)), [403, "forbidden"]);
  } finally {
    await h.close();
  }
});

test("P1-4 moving a team moves its workspaces and pools: only between parents whose managers of them agree", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, mia } = await orgSetUp(h);
    const { calls: { hr }, subs } = await joined(h, olga, org, ["hr"]);
    await json(bind(olga, org, userBinding(subs.hr!, "people_admin")));
    const a = await team(olga, org, "A");
    const b = await team(olga, org, "B");
    const withWs = await team(olga, org, "With a workspace", a);
    const deep = await team(olga, org, "Deep", withWs);
    await orgWorkspace(olga, org, "Theirs", { team_id: deep });
    const withPool = await team(olga, org, "With a pool", a);
    await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "GPU", team_id: withPool }));
    const bare = await team(olga, org, "Bare", a);
    assert.deepEqual(await refused(hr!("PATCH", `/v1/orgs/${org}/teams/${withWs}`, { parent_id: b })), [403, "forbidden"]);
    assert.deepEqual(await refused(hr!("PATCH", `/v1/orgs/${org}/teams/${withPool}`, { parent_id: b })), [403, "forbidden"]);
    assert.deepEqual(await refused(hr!("DELETE", `/v1/orgs/${org}/teams/${deep}`)), [403, "forbidden"]);
    await json(hr!("PATCH", `/v1/orgs/${org}/teams/${bare}`, { parent_id: b }));
    // A team admin of both A and B moves it; of B alone (the old side not hers) she does not.
    await json(bind(olga, org, userBinding(sub.mia, "team_admin", { scope_type: "team", scope_id: b })));
    assert.deepEqual(await refused(mia("PATCH", `/v1/orgs/${org}/teams/${withWs}`, { parent_id: b })), [403, "forbidden"]);
    await json(bind(olga, org, userBinding(sub.mia, "team_admin", { scope_type: "team", scope_id: a })));
    await json(mia("PATCH", `/v1/orgs/${org}/teams/${withWs}`, { parent_id: b }));
    await json(adam("PATCH", `/v1/orgs/${org}/teams/${withPool}`, { parent_id: b }));
    assert.deepEqual((await rows(h, "SELECT parent_id FROM org_teams WHERE id IN (?, ?, ?) ORDER BY id", withWs, withPool, bare)).map((r) => r.parent_id), [b, b, b]);
  } finally {
    await h.close();
  }
});

test("P1-2 a role is given more only by who holds it and could bind each of its holders to it", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const { calls: { rob }, subs } = await joined(h, olga, org, ["rob"]);
    const t = await team(olga, org, "T");
    const keeper = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Keeper", permissions: ["roles.manage"] }));
    await json(bind(olga, org, userBinding(subs.rob!, keeper.id)));
    // Nobody makes a role of more than they hold.
    assert.deepEqual(await refused(rob!("POST", `/v1/orgs/${org}/roles`, { name: "Mine", permissions: ["infra.manage"] })), [403, "forbidden"]);
    const ops = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Ops", permissions: ["infra.manage"] }));
    await json(bind(olga, org, userBinding(sub.max, ops.id, { scope_type: "team", scope_id: t })));
    assert.deepEqual(await refused(rob!("PATCH", `/v1/orgs/${org}/roles/${ops.id}`, { permissions: ["infra.manage", "people.manage"] })), [403, "forbidden"]);
    // Holding them, not `bindings.manage`: no more for a role already given; a role nobody holds, freely.
    const smith = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Smith", permissions: ["roles.manage", "infra.manage", "people.manage"], scope_kinds: ["org"] }));
    await json(bind(olga, org, userBinding(subs.rob!, smith.id)));
    assert.deepEqual(await refused(rob!("PATCH", `/v1/orgs/${org}/roles/${ops.id}`, { permissions: ["infra.manage", "people.manage"] })), [403, "forbidden"]);
    assert.deepEqual(await refused(rob!("PATCH", `/v1/orgs/${org}/roles/${ops.id}`, { permissions: ["people.manage"] })), [403, "forbidden"]);
    const spare = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Spare", permissions: ["infra.manage"] }));
    assert.deepEqual((await json(rob!("PATCH", `/v1/orgs/${org}/roles/${spare.id}`, { permissions: ["infra.manage", "people.manage"] }))).permissions, ["people.manage", "infra.manage"]);
    // Renamed with what it has: no permission asked of the renamer.
    assert.equal((await json(rob!("PATCH", `/v1/orgs/${org}/roles/${ops.id}`, { name: "Operations", permissions: ["infra.manage"] }))).name, "Operations");
    // A permission of the org alone is never added to a role held over a team.
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/roles/${ops.id}`, { permissions: ["infra.manage", "audit.read"] })), [400, "invalid_scope"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/roles/${ops.id}`, { scope_kinds: ["org"] })), [409, "role_in_use"]);
    assert.deepEqual((await json(olga("GET", `/v1/orgs/${org}/roles`))).roles.find((r: any) => r.id === ops.id).permissions, ["infra.manage"]);
  } finally {
    await h.close();
  }
});

test("roles: built-in ones are code, the org's own named once, checked as made, deleted only while nobody holds them", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const listed = (await json(olga("GET", `/v1/orgs/${org}/roles`))).roles;
    assert.deepEqual(listed.map((r: any) => r.id), ["owner", "org_admin", "people_admin", "infra_admin", "team_admin", "auditor", "ws_admin", "ws_member"]);
    assert.deepEqual(listed.find((r: any) => r.id === "team_admin").scope_kinds, ["team"]);
    assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}/roles`)), [403, "forbidden"]);
    for (const [body, error] of [[{ name: "x", permissions: [] }, "invalid_permissions"], [{ name: "x", permissions: ["vault.read"] }, "invalid_permissions"],
      [{ name: "x", permissions: ["audit.read"], scope_kinds: ["team"] }, "invalid_scope"], [{ name: "x", permissions: ["people.manage"], scope_kinds: ["workspace"] }, "invalid_scope"]] as const) {
      assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/roles`, body)), [400, error]);
    }
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/roles/org_admin`, { name: "x" })), [400, "builtin_role"]);
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/roles/owner`)), [400, "builtin_role"]);
    const sec = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Security", permissions: ["org.settings.write", "audit.read"] }));
    assert.deepEqual(sec.scope_kinds, ["org"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/roles`, { name: "Security", permissions: ["audit.read"] })), [409, "name_taken"]);
    const t = await team(olga, org, "T");
    assert.deepEqual(await refused(bind(olga, org, userBinding(sub.mia, sec.id, { scope_type: "team", scope_id: t }))), [400, "invalid_scope"]);
    const given = await json(bind(olga, org, userBinding(sub.mia, sec.id)));
    assert.equal((await json(mia("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" }))).guests_policy, "allow");
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/roles/${sec.id}`)), [409, "role_in_use"]);
    await json(olga("DELETE", `/v1/orgs/${org}/bindings/${given.id}`));
    await json(olga("DELETE", `/v1/orgs/${org}/roles/${sec.id}`));
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/roles/${sec.id}`)), [404, "role_not_found"]);
    assert.deepEqual(await refused(bind(olga, org, userBinding(sub.mia, sec.id))), [400, "invalid_role"]);
  } finally {
    await h.close();
  }
});

test("P1-3 HR suspends and offboards people, never an admin it could not have made, nor an owner", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const { calls: { hr }, subs } = await joined(h, olga, org, ["hr", "it"]);
    await json(bind(olga, org, userBinding(subs.hr!, "people_admin")));
    await json(bind(olga, org, userBinding(subs.it!, "infra_admin")));
    const sre = await team(olga, org, "SRE");
    await json(bind(olga, org, { principal_type: "team", principal_id: sre, role_id: "infra_admin", scope_type: "org" }));
    await json(olga("PUT", `/v1/orgs/${org}/teams/${sre}/members/${sub.mia}`));
    for (const target of [sub.adam, subs.it!, sub.olga, sub.mia]) {
      assert.deepEqual(await refused(hr!("PATCH", `/v1/orgs/${org}/members/${target}`, { status: "suspended" })), [403, "forbidden"], target);
      assert.deepEqual(await refused(hr!("POST", `/v1/orgs/${org}/members/${target}/offboard`, { mode: "remove" })), [403, "forbidden"], target);
    }
    assert.deepEqual(await refused(adam("PATCH", `/v1/orgs/${org}/members/${sub.olga}`, { status: "suspended" })), [403, "forbidden"]);
    // A colleague with a workspace of their own: out at once, back again; offboarded for good.
    const ws = await orgWorkspace(olga, org, "Code");
    await json(bind(olga, org, userBinding(sub.max, "ws_member", { scope_type: "workspace", scope_id: ws })));
    await json(hr!("PATCH", `/v1/orgs/${org}/members/${sub.max}`, { status: "suspended" }));
    assert.deepEqual(await iamOf(h, ws), []);
    await json(hr!("PATCH", `/v1/orgs/${org}/members/${sub.max}`, { status: "active" }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.max}:member`]);
    await json(hr!("POST", `/v1/orgs/${org}/members/${sub.max}/offboard`, { mode: "remove" }));
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_role_bindings WHERE principal_id = ?", sub.max), [{ n: 0 }]);
    // The org's admin, holding infra.manage too, suspends its infrastructure admin.
    await json(adam("PATCH", `/v1/orgs/${org}/members/${subs.it}`, { status: "suspended" }));
  } finally {
    await h.close();
  }
});

test("P0-3 infrastructure's people stock the inventory and their pools, and place no agent station in a workspace", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const { calls: { it }, subs } = await joined(h, olga, org, ["it"]);
    await json(bind(olga, org, userBinding(subs.it!, "infra_admin")));
    const ws = await orgWorkspace(olga, org, "Prod");
    assert.deepEqual(await refused(it!("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "a", workspace: ws })), [403, "forbidden"]);
    assert.deepEqual(await refused(it!("POST", `/v1/orgs/${org}/provision-keys`, { name: "k", workspace: ws })), [403, "forbidden"]);
    const agent = await stationKey();
    assert.equal((await enroll(h, agent, (await json(it!("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "spare" }))).token)).status, 200);
    assert.deepEqual(await refused(it!("PATCH", `/v1/orgs/${org}/stations/${agent.id}`, { workspace: ws })), [403, "forbidden"]);
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${agent.id}`, { workspace: ws }));
    for (const [method, body] of [["PATCH", { workspace: null }], ["PATCH", { name: "renamed" }], ["DELETE", undefined]] as const) {
      assert.deepEqual(await refused(it!(method, `/v1/orgs/${org}/stations/${agent.id}`, body)), [403, "forbidden"], `${method} ${JSON.stringify(body)}`);
    }
    assert.deepEqual(await rows(h, "SELECT workspace FROM station_members WHERE station = ?", agent.id), [{ workspace: ws }]);
    // Its own: pools, their nodes, their keys; a pool into a workspace only with that workspace's manager's say.
    const pool = (await json(it!("POST", `/v1/orgs/${org}/pools`, { name: "GPU", isolation_mode: "sandboxed" }))).id;
    const node = await stationKey();
    assert.equal((await enroll(h, node, (await json(it!("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "n", mode: "compute", pool }))).token, { caps: "org-oneway" })).status, 200);
    await json(it!("POST", `/v1/orgs/${org}/provision-keys`, { name: "fleet", mode: "compute", pool }));
    assert.deepEqual(await refused(it!("PUT", `/v1/orgs/${org}/pools/${pool}/workspaces/${ws}`, {})), [403, "forbidden"]);
    await json(olga("PUT", `/v1/orgs/${org}/pools/${pool}/workspaces/${ws}`, {}));
  } finally {
    await h.close();
  }
});

test("P1-5 what goes takes every binding naming it: a workspace's, a team's as principal and as scope", async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const t = await team(olga, org, "T");
    const ops = await json(olga("POST", `/v1/orgs/${org}/roles`, { name: "Ops", permissions: ["infra.manage"] }));
    await json(bind(olga, org, userBinding(sub.max, ops.id, { scope_type: "team", scope_id: t })));
    await json(bind(olga, org, { principal_type: "team", principal_id: t, role_id: "people_admin", scope_type: "org" }));
    const ws = await orgWorkspace(olga, org, "W");
    await json(bind(olga, org, { principal_type: "team", principal_id: t, role_id: "ws_member", scope_type: "workspace", scope_id: ws }));
    await json(bind(olga, org, userBinding(sub.mia, "ws_admin", { scope_type: "workspace", scope_id: ws })));
    await json(olga("DELETE", `/v1/orgs/${org}/workspaces/${ws}`));
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_role_bindings WHERE scope_id = ?", ws), [{ n: 0 }]);
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/roles/${ops.id}`)), [409, "role_in_use"]);
    await json(olga("DELETE", `/v1/orgs/${org}/teams/${t}`));
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_role_bindings WHERE principal_id = ? OR scope_id = ?", t, t), [{ n: 0 }]);
    await json(olga("DELETE", `/v1/orgs/${org}/roles/${ops.id}`));
  } finally {
    await h.close();
  }
});

test("a control-plane binding ends when it says: its holder holds nothing after, by the alarm or before it", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, aud } = await orgSetUp(h);
    const max = h.as(await h.login("max"));
    const ends = (await later(h, 0)) + 60;
    await json(bind(olga, org, userBinding(sub.max, "people_admin", { expires_at: ends })));
    assert.equal((await max("POST", `/v1/orgs/${org}/teams`, { name: "x" })).status, 200);
    assert.deepEqual((await json(max("GET", "/v1/orgs"))).orgs[0].roles, ["admin"]);
    const dir = await h.object("DIRECTORY", "primary");
    const alarm = await dir.alarmAt();
    assert.ok(alarm !== null && alarm <= ends * 1000);
    await later(h, 60);
    // (before the alarm: ended is ended, and no list shows it)
    assert.deepEqual(await refused(max("POST", `/v1/orgs/${org}/teams`, { name: "y" })), [403, "forbidden"]);
    assert.ok(!(await json(olga("GET", `/v1/orgs/${org}/bindings`))).bindings.some((b: any) => b.principal_id === sub.max));
    assert.ok(!(await json(olga("GET", `/v1/orgs/${org}/grants`))).grants.some((g: any) => g.principal_id === sub.max));
    await dir.sweepAt(Date.now());
    await h.settled();
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_role_bindings WHERE expires_at IS NOT NULL"), [{ n: 0 }]);
    assert.deepEqual((await json(max("GET", "/v1/orgs"))).orgs[0].roles, []);
    const log = (await json(aud("GET", `/v1/orgs/${org}/audit?action=binding.expired`))).events;
    assert.equal(log.length, 1);
    assert.deepEqual([JSON.parse(log[0].detail).role_id, JSON.parse(log[0].detail).principal_id], ["people_admin", sub.max]);
  } finally {
    await h.close();
  }
});

test("my_permissions says exactly what the caller may do, over the org and each team", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, aud, mia, max } = await orgSetUp(h);
    const t = await team(olga, org, "T");
    await json(bind(olga, org, userBinding(sub.mia, "team_admin", { scope_type: "team", scope_id: t })));
    await json(bind(olga, org, userBinding(sub.mia, "people_admin", { scope_type: "team", scope_id: t })));
    const of = async (call: Call) => (await json(call("GET", `/v1/orgs/${org}`))).my_permissions;
    assert.deepEqual(await of(olga), { owner: true, org: ["org.settings.write", "audit.read", "roles.manage", "bindings.manage", "people.manage", "workspaces.manage", "infra.manage"], teams: {} });
    assert.deepEqual(await of(adam), { owner: false, org: ["audit.read", "roles.manage", "bindings.manage", "people.manage", "workspaces.manage", "infra.manage"], teams: {} });
    assert.deepEqual(await of(aud), { owner: false, org: ["audit.read"], teams: {} });
    assert.deepEqual(await of(mia), { owner: false, org: [], teams: { [t]: ["bindings.manage", "people.manage", "workspaces.manage", "infra.manage"] } });
    const member = await json(max("GET", `/v1/orgs/${org}`));
    assert.deepEqual([member.roles, member.my_permissions], [[], { owner: false, org: [], teams: {} }]);
  } finally {
    await h.close();
  }
});

test("the routes from before keep working: roles read as before, grants and access rules over the same bindings", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, aud } = await orgSetUp(h);
    const { calls: { hr }, subs } = await joined(h, olga, org, ["hr"]);
    const people = await json(bind(olga, org, userBinding(subs.hr!, "people_admin")));
    assert.deepEqual((await json(hr!("GET", "/v1/orgs"))).orgs[0].roles, ["admin"]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}`))).roles, ["auditor"]);
    const grants = (await json(olga("GET", `/v1/orgs/${org}/grants`))).grants;
    assert.deepEqual(grants.find((g: any) => g.id === people.id), { id: people.id, principal_type: "user", principal_id: subs.hr, role: "admin", scope_type: "org", scope_id: org, granted_by: sub.olga, created_at: people.created_at });
    assert.deepEqual(grants.map((g: any) => g.role).sort(), ["admin", "admin", "auditor", "owner"]);
    const ws = await orgWorkspace(olga, org, "W");
    const rule = await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.max, role: "admin" }));
    assert.deepEqual([rule.workspace, rule.role, rule.expires_at], [ws, "admin", null]);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}/bindings`))).bindings.find((b: any) => b.id === rule.id).role_id, "ws_admin");
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/grants/${rule.id}`)), [404, "grant_not_found"]);
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/workspaces/${ws}/access/${people.id}`)), [404, "access_not_found"]);
    await json(olga("DELETE", `/v1/orgs/${org}/workspaces/${ws}/access/${rule.id}`));
    assert.deepEqual(await iamOf(h, ws), []);
    await json(olga("DELETE", `/v1/orgs/${org}/grants/${people.id}`));
    assert.deepEqual((await json(hr!("GET", "/v1/orgs"))).orgs[0].roles, []);
  } finally {
    await h.close();
  }
});

test("a workspace's bindings are read by who reads the audit log or manages it, not by every team admin", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, aud, mia } = await orgSetUp(h);
    const t = await team(olga, org, "T");
    await json(bind(olga, org, userBinding(sub.mia, "team_admin", { scope_type: "team", scope_id: t })));
    const hers = await orgWorkspace(mia, org, "Hers", { team_id: t });
    const prod = await orgWorkspace(olga, org, "Prod");
    await json(bind(olga, org, userBinding(sub.olga, "ws_admin", { scope_type: "workspace", scope_id: prod, expires_at: h.now() + 600, reason: "secret incident" })));
    await json(bind(mia, org, userBinding(sub.max, "ws_member", { scope_type: "workspace", scope_id: hers })));
    const seen = (call: Call) => json(call("GET", `/v1/orgs/${org}/bindings`)).then((v) => v.bindings.filter((b: any) => b.scope_type === "workspace").map((b: any) => b.scope_id).sort());
    assert.deepEqual(await seen(mia), [hers]);
    assert.deepEqual(await seen(aud), [hers, prod].sort());
    assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}/workspaces/${prod}/access`)), [403, "forbidden"]);
    assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}/access?workspace=${prod}`)), [403, "forbidden"]);
  } finally {
    await h.close();
  }
});

test("owners alone give and take an owner's role; an org-wide admin manages everything else", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const owner = (await json(olga("GET", `/v1/orgs/${org}/bindings`))).bindings.find((b: any) => b.role_id === "owner");
    assert.deepEqual(await refused(adam("DELETE", `/v1/orgs/${org}/bindings/${owner.id}`)), [403, "forbidden"]);
    assert.deepEqual(await refused(bind(adam, org, userBinding(sub.adam, "owner"))), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("PATCH", `/v1/orgs/${org}`, { name: "Mine" })), [403, "forbidden"]);
    // (an admin's own role it may give others, and take back)
    const given = await json(bind(adam, org, userBinding(sub.mia, "org_admin")));
    await json(adam("DELETE", `/v1/orgs/${org}/bindings/${given.id}`));
    const second = await json(bind(olga, org, userBinding(sub.adam, "owner")));
    await json(adam("DELETE", `/v1/orgs/${org}/bindings/${owner.id}`));
    assert.deepEqual(await refused(adam("DELETE", `/v1/orgs/${org}/bindings/${second.id}`)), [409, "last_org_owner"]);
  } finally {
    await h.close();
  }
});

test("its maker's admin and an adopted workspace's owner are bound for good: no break-glass of theirs", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, mia } = await orgSetUp(h);
    await json(olga("PATCH", `/v1/orgs/${org}`, { allow_member_create_ws: true }));
    const made = await orgWorkspace(mia, org, "Mia's");
    const personal = (await json(adam("POST", "/v1/workspaces", { name: "Side" }))).id;
    await json(adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: personal }));
    assert.deepEqual(await rows(h, "SELECT principal_id, role_id, scope_id, expires_at, reason FROM org_role_bindings WHERE scope_type = 'workspace' ORDER BY reason"),
      [{ principal_id: sub.adam, role_id: "ws_admin", scope_id: personal, expires_at: null, reason: "adopted" }, { principal_id: sub.mia, role_id: "ws_admin", scope_id: made, expires_at: null, reason: "created" }]);
  } finally {
    await h.close();
  }
});

test("RFD v3.1's grants and rules move into the bindings once, nothing lost, and a second start changes nothing", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, aud, mia, max } = await orgSetUp(h);
    const t = await team(olga, org, "Board");
    const child = await team(olga, org, "Chair", t);
    await json(olga("PUT", `/v1/orgs/${org}/teams/${child}/members/${sub.max}`));
    const ws = await orgWorkspace(olga, org, "Prod");
    const dir = await h.object("DIRECTORY", "primary");
    const after = await dir.migrateRbacFromV31({ org, owner: sub.olga, admin: sub.adam, auditor: sub.aud, teamAdmin: sub.mia, team: t, child, ws, member: sub.max, invited: "lin@example.test" });
    assert.deepEqual(after.tables, ["org_role_bindings", "org_roles"]);
    assert.deepEqual([after.runs, after.invited, after.invitedColumns.includes("control_role"), after.invitedColumns.includes("initial_role_id")], [1, [{ email: "lin@example.test", initial_role_id: "owner" }], false, true]);
    assert.deepEqual(after.once, (await rows(h, "SELECT * FROM org_role_bindings ORDER BY id")));
    const by = new Map<string, any>(after.bindings.map((b: any) => [b.id as string, b]));
    assert.deepEqual(after.bindings.map((b: any) => b.id), ["a_admin_for_good", "a_team", "a_until", "g_admin", "g_auditor", "g_owner", "g_team_admin", "g_team_org_admin", `g_team_owner:${sub.max}`]);
    assert.deepEqual([by.get("g_owner").role_id, by.get("g_admin").role_id, by.get("g_team_admin").role_id, by.get("g_auditor").role_id, by.get("g_team_org_admin").role_id], ["owner", "org_admin", "team_admin", "auditor", "org_admin"]);
    assert.deepEqual([by.get("g_team_admin").scope_type, by.get("g_team_admin").scope_id, by.get("g_team_org_admin").principal_type], ["team", t, "team"]);
    // (an owner by a team: each of its subtree's people an owner of their own)
    assert.deepEqual([by.get(`g_team_owner:${sub.max}`).principal_type, by.get(`g_team_owner:${sub.max}`).role_id, by.get(`g_team_owner:${sub.max}`).reason], ["user", "owner", `team:${t}`]);
    // (the same rule twice: the longest of them, its reason kept)
    assert.deepEqual([by.get("a_admin_for_good").role_id, by.get("a_admin_for_good").expires_at, by.get("a_admin_for_good").reason], ["ws_admin", null, "incident"]);
    assert.deepEqual([by.get("a_team").role_id, by.get("a_team").principal_type, by.get("a_until").role_id, typeof by.get("a_until").expires_at], ["ws_member", "team", "ws_admin", "number"]);
    // What it says is what the org does now.
    assert.deepEqual((await json(adam("GET", "/v1/orgs"))).orgs[0].roles, ["admin"]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}`))).my_permissions.org, ["audit.read"]);
    assert.deepEqual((await json(mia("GET", `/v1/orgs/${org}`))).my_permissions.teams, { [t]: ["bindings.manage", "people.manage", "workspaces.manage", "infra.manage"] });
    assert.equal((await json(max("GET", `/v1/orgs/${org}`))).my_permissions.owner, true);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}/grants`))).grants.length, 6);
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "member" }));
    assert.deepEqual(await iamOf(h, ws), [`${sub.adam}:admin`, `${sub.aud}:member`, `${sub.max}:admin`].sort());
  } finally {
    await h.close();
  }
});

test("PATCH returns 200 for an admin's own suspension before subsequent reads lose access", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Ops");
    await json(bind(olga, org, userBinding(sub.adam, "ws_admin", { scope_type: "workspace", scope_id: ws })));
    assert.deepEqual(await iamOf(h, ws), [`${sub.adam}:admin`]);
    const path = `/v1/orgs/${org}`;
    const response = await adam("PATCH", `${path}/members/${sub.adam}`, { status: "suspended" });
    assert.equal(response.status, 200);
    const member = await json(response);
    assert.equal(member.status, "suspended");
    assert.deepEqual(member.workspaces, []);
    assert.deepEqual(await iamOf(h, ws), []);
    assert.deepEqual(await refused(adam("GET", path)), [404, "org_not_found"]);
    assert.deepEqual(await refused(olga("PATCH", `${path}/members/${sub.olga}`, { status: "suspended" })), [409, "last_org_owner"]);
  } finally {
    await h.close();
  }
});

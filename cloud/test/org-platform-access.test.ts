import assert from "node:assert/strict";
import test from "node:test";
import { adminRouteScope, adminRouteTemplate } from "../src/org-admin-routes.ts";
import { orgActor } from "../src/directory/orgs.ts";
import { API_KEY_RATE } from "../src/limits.ts";
import { harness } from "./harness.ts";
import { json, later, orgSetUp, orgWorkspace, refused, rows, team, type Harness, type Call } from "./org-fixture.ts";

const exchange = (h: Harness, code: string) => h.fetchOrg("/v1/orgs/support/exchange", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }),
});

async function issue(operator: Call, org: string) {
  const path = "/v1/admin/orgs/" + org + "/support-session";
  assert.deepEqual(adminRouteScope("POST", path)?.allow, ["workspaces:admin"]);
  assert.equal(adminRouteTemplate(path), "/v1/admin/orgs/:id/support-session");
  const r = await operator("POST", path, {});
  assert.equal(r.headers.get("cache-control"), "no-store");
  const session = await json(r);
  assert.equal(session.org, org);
  assert.equal(session.url, "https://org.relay.example");
  assert.match(session.code, /^sfsc_[A-Za-z0-9_-]{43}$/);
  assert.ok(!session.url.includes(session.code));
  return session;
}

async function enter(h: Harness, operator: Call, org: string) {
  const session = await issue(operator, org);
  const result = await exchange(h, session.code);
  assert.equal(result.headers.get("cache-control"), "no-store");
  const token = await json(result);
  const headers = { authorization: "Bearer " + token.access_token };
  const call: Call = (method, path, input) => h.fetchOrg(path, { method, headers: {
    ...headers, ...(input === undefined ? {} : { "content-type": "application/json" }),
  }, body: JSON.stringify(input) });
  return { session, headers, token, call };
}

test("only creation and customer settings can open platform access", async () => {
  const h = await harness();
  try {
    const { operator, org, olga, adam } = await orgSetUp(h);
    const admin = "/v1/admin/orgs/" + org;
    const root = "/v1/orgs/" + org;
    const open = root + "/platform-access";
    const create = (platform_access_days: unknown) => operator("POST", "/v1/admin/orgs", {
      name: "New", owner_email: "olga@example.test", max_seats: 50, max_workspaces: 30,
      max_stations: 30, max_rigs: 5, platform_access_days,
    });
    for (const days of [0, null, 7, 30]) {
      const made = await json(create(days));
      assert.equal(made.platform_access_until, days ? h.now() + days * 86400 : undefined);
      if (days) {
        await h.settled();
        const event = (await json(olga("GET", "/v1/orgs/" + made.id + "/audit?action=org.platform_access.enable"))).events[0];
        assert.deepEqual([event.actor_sub, event.actor_email], ["operator", ""]);
        assert.deepEqual(JSON.parse(event.detail), { initial: true, days, until: made.platform_access_until });
      }
    }
    for (const bad of [1, -1, "7", true]) assert.deepEqual(await refused(create(bad)), [400, "invalid_request"]);
    for (const field of ["platform_access_days", "platform_access_until"]) {
      assert.deepEqual(await refused(operator("PATCH", admin, { name: "Test", [field]: 7 })), [400, "invalid_request"]);
    }
    for (const path of ["/members/import", "/adopt", "/stations/claim", "/support-session"]) {
      assert.deepEqual(await refused(operator("POST", admin + path, { dry_run: true })), [403, "platform_access_disabled"]);
    }
    assert.equal((await adam("POST", open, { duration_sec: 86400 })).status, 403);
    for (const duration_sec of [0, 3600, "86400", null]) {
      assert.deepEqual(await refused(olga("POST", open, { duration_sec })), [400, "invalid_request"]);
    }
    for (const duration_sec of [86400, 604800, 2592000]) {
      const until = h.now() + duration_sec;
      assert.deepEqual(await json(olga("POST", open, { duration_sec })), { ok: true, platform_access_until: until });
      assert.equal((await json(olga("GET", root))).platform_access_until, until);
    }
    assert.deepEqual(await refused(olga("POST", open + "/revoke", { revoke_keys: 1 })), [400, "invalid_request"]);
    const pending = await issue(operator, org);
    await json(olga("POST", open + "/revoke", {}));
    assert.deepEqual(await refused(exchange(h, pending.code)), [401, "invalid_support_code"]);
    assert.ok(!("platform_access_until" in await json(olga("GET", root))));
  } finally { await h.close(); }
});

test("support codes expire, are consumed once and charge the failure limit", async () => {
  const h = await harness();
  try {
    const { operator, org } = await orgSetUp(h, { platform_access_days: 7 });
    const { session, token } = await enter(h, operator, org);
    assert.equal(session.expires_at, h.now() + 60);
    assert.equal(token.expires_at, h.now() + 1800);
    assert.deepEqual(await refused(exchange(h, session.code)), [401, "invalid_support_code"]);
    const pending = await issue(operator, org);
    await later(h, 60);
    assert.deepEqual(await refused(exchange(h, pending.code)), [401, "invalid_support_code"]);
    assert.deepEqual(await rows(h, "SELECT org FROM org_support_codes"), []);
    assert.deepEqual(await refused(exchange(h, "bad")), [400, "invalid_request"]);
    for (let i = 2; i < API_KEY_RATE.maxFail; i++) assert.equal((await exchange(h, pending.code)).status, 401);
    assert.equal((await exchange(h, pending.code)).status, 429);
  } finally { await h.close(); }
});

test("support applies only to the selected active org and ends on the next request", async () => {
  const h = await harness();
  try {
    const { org, olga, operator } = await orgSetUp(h, { platform_access_days: 7 });
    const root = "/v1/orgs/" + org;
    const { call, headers, token } = await enter(h, operator, org);
    assert.deepEqual(await json(call("GET", "/v1/me")), {
      user: { sub: "operator", email: "", name: "" }, workspaces: [], invitations: [], operator: false,
      support: { org, expires_at: token.expires_at, platform_access_until: h.now() + 604800 },
    });
    assert.deepEqual((await json(call("GET", "/v1/orgs"))).orgs, [{ id: org, name: "Acme Corp", status: "active", roles: ["admin"] }]);
    assert.ok(!(await json(call("GET", root))).my_permissions.org.includes("org.settings.write"));
    assert.equal((await call("GET", "/v1/orgs/org_" + "0".repeat(26))).status, 403);
    for (const path of ["/v1/workspaces", "/v1/events", "/v1/admin/me", "/v1/orgs/provision-targets"]) {
      assert.equal((await h.fetch(path, { headers })).status, 401, path);
    }
    assert.equal((await h.fetch("/v1/hub/token", { method: "POST", headers })).status, 401);
    assert.equal((await h.fetchAdmin("/v1/admin/me", { headers })).status, 401);
    await json(olga("POST", root + "/platform-access/revoke", {}));
    for (const path of ["/v1/me", "/v1/orgs", root, root + "/members"]) {
      assert.deepEqual(await refused(call("GET", path)), [401, "platform_access_ended"]);
    }
    await json(olga("POST", root + "/platform-access", { duration_sec: 86400 }));
    const fresh = await enter(h, operator, org);
    for (const path of ["/v1/me", "/v1/orgs", root]) {
      assert.deepEqual(await refused(call("GET", path)), [401, "platform_access_ended"]);
      assert.equal((await fresh.call("GET", path)).status, 200);
    }
    assert.deepEqual(await refused(call("POST", root + "/teams", { name: "Old" })), [401, "platform_access_ended"]);
    const dir = await h.object("DIRECTORY", "primary");
    await dir.sqlRun("UPDATE orgs SET platform_access_until = ? WHERE id = ?", h.now() + 10, org);
    const short = await enter(h, operator, org);
    assert.equal(short.token.expires_at, h.now() + 10);
    assert.equal(short.session.expires_at, h.now() + 10);
    await later(h, 10);
    assert.deepEqual(await refused(short.call("GET", root)), [401, "platform_access_ended"]);
    assert.ok(!("platform_access_until" in await json(olga("GET", root))));
  } finally { await h.close(); }
});

test("support cannot change settings, assign ownership or admit the operator directly or through a team", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, sub } = await orgSetUp(h, { platform_access_days: 7 });
    const root = "/v1/orgs/" + org;
    const { call } = await enter(h, operator, org);
    const person = { principal_type: "user", principal_id: sub.mia };
    const settings = { name: "Settings", permissions: ["org.settings.write"] };
    const role = await json(olga("POST", root + "/roles", settings));
    for (const r of [
      call("PATCH", root, { name: "Changed" }),
      call("POST", root + "/platform-access", { duration_sec: 86400 }),
      call("POST", root + "/platform-access/revoke", {}),
      call("POST", root + "/bindings", { ...person, role_id: "owner" }),
      call("POST", root + "/bindings", { ...person, role_id: role.id }),
      call("POST", root + "/roles", { ...settings, name: "Extra" }),
    ]) assert.equal((await r).status, 403);
    const self = [403, "platform_admin_self_grant_forbidden"];
    assert.deepEqual(await refused(call("POST", root + "/members", { emails: ["ALICE@example.test"] })), self);
    await json(olga("POST", root + "/members", { emails: ["alice@example.test"] }));
    const [alice] = await rows(h, "SELECT sub FROM users WHERE email_lower = 'alice@example.test'");
    const id = await team(call, org, "Operations");
    const ws = await orgWorkspace(call, org, "Tools");
    const membership = root + "/teams/" + id + "/members/" + alice!.sub;
    assert.deepEqual(await refused(call("PUT", membership)), self);
    await json(olga("PUT", membership));
    for (const target of [{ principal_type: "user", principal_id: alice!.sub }, { principal_type: "team", principal_id: id }]) {
      assert.deepEqual(await refused(call("POST", root + "/bindings", { ...target, role_id: "org_admin" })), self);
      assert.deepEqual(await refused(call("POST", root + "/grants", { ...target, role: "admin" })), self);
      assert.deepEqual(await refused(call("POST", root + "/workspaces/" + ws + "/access", { ...target, role: "member" })), self);
    }
    await json(call("POST", root + "/bindings", { ...person, role_id: "ws_admin", scope_type: "workspace", scope_id: ws }));
    assert.deepEqual(await rows(h, "SELECT created_by FROM workspaces WHERE id = ?", ws), [{ created_by: orgActor(org) }]);
    assert.deepEqual(await rows(h, "SELECT granted_by, expires_at FROM org_role_bindings WHERE scope_id = ?", ws),
      [{ granted_by: orgActor(org), expires_at: null }]);
  } finally { await h.close(); }
});

test("support cannot reactivate the operator or another account with the same email", async () => {
  const h = await harness();
  try {
    const { org, olga, operator, sub } = await orgSetUp(h, { platform_access_days: 7 });
    const members = "/v1/orgs/" + org + "/members";
    await rows(h, "INSERT INTO users (sub, email, email_lower, created_at) VALUES ('alice-alt', 'alice@example.test', 'alice@example.test', 1)");
    await json(olga("POST", members, { emails: ["alice@example.test"] }));
    const { call } = await enter(h, operator, org);
    const accounts = await rows(h, "SELECT sub FROM users WHERE email_lower = 'alice@example.test'");
    assert.equal(accounts.length, 2);
    for (const { sub: target } of accounts) {
      const path = members + "/" + target;
      await json(olga("PATCH", path, { status: "suspended" }));
      assert.deepEqual(await refused(call("PATCH", path, { status: "active" })), [403, "platform_admin_self_grant_forbidden"]);
      assert.deepEqual(await rows(h, "SELECT status FROM org_members WHERE org = ? AND sub = ?", org, target), [{ status: "suspended" }]);
    }
    const other = members + "/" + sub.mia;
    await json(olga("PATCH", other, { status: "suspended" }));
    assert.equal((await json(call("PATCH", other, { status: "active" }))).status, "active");
  } finally { await h.close(); }
});

test("suspension invalidates support sessions and codes but keeps the agreed end time", async () => {
  const h = await harness();
  try {
    const { org, operator, olga } = await orgSetUp(h, { platform_access_days: 7 });
    const admin = "/v1/admin/orgs/" + org;
    const { call, token } = await enter(h, operator, org);
    const pending = await issue(operator, org);
    await json(operator("PATCH", admin, { status: "suspended" }));
    await json(operator("PATCH", admin, { status: "active" }));
    assert.deepEqual(await refused(call("GET", "/v1/me")), [401, "platform_access_ended"]);
    assert.deepEqual(await refused(exchange(h, pending.code)), [401, "invalid_support_code"]);
    assert.equal((await json(olga("GET", "/v1/orgs/" + org))).platform_access_until, token.platform_access_until);
    const fresh = await enter(h, operator, org);
    assert.equal((await json(fresh.call("GET", "/v1/me"))).support.platform_access_until, token.platform_access_until);
  } finally { await h.close(); }
});

test("the org records entry only when a support code is successfully exchanged", async () => {
  const h = await harness();
  try {
    const { org, operator, olga } = await orgSetUp(h, { platform_access_days: 7 });
    const entries = async () => {
      await h.settled();
      return (await json(olga("GET", "/v1/orgs/" + org + "/audit?action=org.platform_access.enter"))).events;
    };
    const expired = await issue(operator, org);
    assert.deepEqual(await entries(), []);
    await later(h, 60);
    assert.deepEqual(await refused(exchange(h, expired.code)), [401, "invalid_support_code"]);
    assert.deepEqual(await entries(), []);
    const pending = await issue(operator, org);
    const now = await later(h, 5);
    const session = await json(exchange(h, pending.code));
    assert.equal(session.expires_at, now + 1800);
    assert.deepEqual(await refused(exchange(h, pending.code)), [401, "invalid_support_code"]);
    const events = await entries();
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].actor_sub, events[0].actor_email], ["operator", ""]);
    assert.deepEqual(JSON.parse(events[0].detail), { expires_at: session.expires_at });
  } finally { await h.close(); }
});

test("revocation can retire only operator keys even while suspended, with separate audit identities", async () => {
  const h = await harness();
  try {
    const { org, operator, olga } = await orgSetUp(h, { platform_access_days: 7 });
    const root = "/v1/orgs/" + org;
    const admin = "/v1/admin/orgs/" + org;
    const revoke = root + "/platform-access/revoke";
    const { call } = await enter(h, operator, org);
    const workspace = await orgWorkspace(call, org, "Fleet");
    const create = (by: Call, name: string) => json(by("POST", root + "/provision-keys", { name, workspace }));
    const verify = (key: string) => h.fetch("/v1/provision/verify", { headers: { authorization: "Bearer " + key } });
    const key = await create(call, "Assisted");
    const own = await create(olga, "Own");
    assert.match(key.key, /^sfopk_/);
    assert.equal(key.created_by, "operator");
    assert.equal((await verify(key.key)).status, 200);
    assert.deepEqual(await json(olga("POST", revoke, {})), { ok: true, revoked_keys: 0 });
    assert.equal((await verify(key.key)).status, 200);
    await json(olga("POST", root + "/platform-access", { duration_sec: 86400 }));
    const fresh = await enter(h, operator, org);
    const pending = await issue(operator, org);
    await json(operator("PATCH", admin, { status: "suspended" }));
    assert.deepEqual(await refused(fresh.call("GET", "/v1/me")), [401, "platform_access_ended"]);
    assert.deepEqual(await refused(exchange(h, pending.code)), [401, "invalid_support_code"]);
    assert.deepEqual(await json(olga("POST", revoke, { revoke_keys: true })), { ok: true, revoked_keys: 1 });
    await json(operator("PATCH", admin, { status: "active" }));
    assert.equal((await verify(key.key)).status, 401);
    assert.equal((await verify(own.key)).status, 200);
    await h.settled();
    const events: any[] = (await json(olga("GET", root + "/audit"))).events;
    assert.ok(events.some(e => e.action === "org.platform_access.revoke" && JSON.parse(e.detail).key_ids[0] === key.id));
    for (const action of ["org.platform_access.enter", "org.workspace.create", "org.provision_key.create"]) {
      assert.ok(events.some(e => e.action === action && e.actor_sub === "operator" && e.actor_email === ""), action);
    }
    assert.ok(!JSON.stringify(events).includes("alice@example.test"));
    const { audit } = await json(operator("GET", "/v1/admin/audit"));
    for (const action of ["org.support_session.create", "org.support.workspaces", "org.support.provision-keys"]) {
      assert.ok(audit.some((e: any) => e.action === action && e.actor === "alice@example.test"), action);
    }
    assert.ok(audit.some((e: any) => e.action === "org.create" && e.detail.includes("platform_access_days=7")));
  } finally { await h.close(); }
});

test("targets follow the same team scopes as enrollment for each mode", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, sub, mia, aud } = await orgSetUp(h);
    const root = "/v1/orgs/" + org;
    const id = await team(olga, org, "Build");
    const workspace = await orgWorkspace(olga, org, "Tools", { team_id: id });
    const pool = (await json(olga("POST", root + "/pools", { name: "CI", team_id: id }))).id;
    const list = async (who: Call) => (await json(who("GET", "/v1/orgs/provision-targets"))).targets;
    const agent = { org, org_name: "Acme Corp", mode: "agent", workspace, workspace_name: "Tools", pool: null, pool_name: null };
    const compute = { org, org_name: "Acme Corp", mode: "compute", workspace: null, workspace_name: null, pool, pool_name: "CI" };
    const inventory = { org, org_name: "Acme Corp", mode: "agent", workspace: null, workspace_name: null, pool: null, pool_name: null };
    assert.deepEqual(await list(olga), [inventory, agent, compute]);
    assert.deepEqual(await list(aud), []);
    await orgWorkspace(olga, org, "Outside");
    const outside = await json(olga("POST", root + "/pools", { name: "Outside" }));
    await json(olga("POST", root + "/bindings", {
      principal_type: "user", principal_id: sub.aud, role_id: "infra_admin", scope_type: "org",
    }));
    assert.deepEqual(await list(aud), [inventory, compute, { ...compute, pool: outside.id, pool_name: "Outside" }]);
    const bind = (role_id: string) => json(olga("POST", root + "/bindings", {
      principal_type: "user", principal_id: sub.mia, role_id, scope_type: "team", scope_id: id,
    }));
    await bind("infra_admin");
    assert.deepEqual(await list(mia), [compute]);
    await bind("team_admin");
    assert.deepEqual(await list(mia), [agent, compute]);
    await json(operator("PATCH", "/v1/admin/orgs/" + org, { status: "suspended" }));
    assert.deepEqual(await list(olga), []);
  } finally { await h.close(); }
});

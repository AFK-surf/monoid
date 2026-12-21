import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { json, orgSetUp, orgWorkspace, refused, rows, team, type Call, type Harness } from "./org-fixture.ts";

const bearer = (h: Harness, key: string): Call => (method, path, value) => h.fetch(path, {
  method,
  headers: { authorization: `Bearer ${key}`, ...(value === undefined ? {} : { "content-type": "application/json" }) },
  ...(value === undefined ? {} : { body: JSON.stringify(value) }),
});

const orgInput = { name: "Acme Ops", owner_email: "bob@example.test", max_seats: 10, max_workspaces: 4, max_stations: 10, max_rigs: 2 };
const adminRoot = "/v1/admin/orgs";
const verify = async (h: Harness, key: string) => (await bearer(h, key)("GET", "/v1/provision/verify")).status;

async function setup(h: Harness) {
  const alice = await h.login("alice");
  const admin = h.as(alice, "admin");
  const owner = h.as(await h.login("bob"));
  const org = await json(admin("POST", adminRoot, { ...orgInput, operator_provision: true }));
  assert.equal(org.operator_provision, true);
  assert.equal(org.allow_byod_station, false);
  const root = `/v1/orgs/${org.id}`;
  const path = `${adminRoot}/${org.id}/provision-keys`;
  const scoped = async (scope: string) => bearer(h, (await json(admin("POST", "/v1/admin/keys/scoped", { name: "Ops", scopes: [scope] }))).key);
  return { admin, owner, org, root, path, scoped, actor: alice.subject };
}

test("operator access defaults off, logs each denial and cannot be enabled by an update", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    assert.deepEqual(await refused(admin("POST", adminRoot, { ...orgInput, operator_provision: 1 })), [400, "invalid_request"]);
    const org = await json(admin("POST", adminRoot, orgInput));
    assert.ok(!("operator_provision" in org));
    const path = `${adminRoot}/${org.id}/provision-keys`;
    assert.deepEqual(await refused(admin("PATCH", `${adminRoot}/${org.id}`, { name: "Other", operator_provision: true })), [400, "invalid_request"]);
    assert.deepEqual(await refused(admin("GET", path)), [403, "forbidden"]);
    assert.deepEqual(await refused(admin("POST", path, { name: "Fleet" })), [403, "forbidden"]);
    assert.deepEqual(await refused(admin("POST", path + "/unknown/revoke")), [403, "forbidden"]);
    const denied = (await h.takeLogs()).filter((line) => line.text.includes('"admin_denied"')).map((line) => JSON.parse(line.text));
    assert.deepEqual(denied.map((d) => [d.method, d.path, d.reason]), [
      ["GET", "/v1/admin/orgs/:id/provision-keys", "forbidden"],
      ["POST", "/v1/admin/orgs/:id/provision-keys", "forbidden"],
      ["POST", "/v1/admin/orgs/:id/provision-keys/:keyId/revoke", "forbidden"],
    ]);
  } finally {
    await h.close();
  }
});

test("operators provision without joining, revoke only their keys and leave separate audit records", async () => {
  const h = await harness();
  try {
    const { admin, owner, org, root, path, scoped, actor } = await setup(h);
    const ws = await orgWorkspace(owner, org.id, "Lab");
    const pool = await json(owner("POST", root + "/pools", { name: "GPU", isolation_mode: "sandboxed" }));
    const customer = await json(owner("POST", root + "/provision-keys", { name: "Customer" }));
    const read = await scoped("read");
    for (const [method, suffix] of [["GET", ""], ["POST", ""], ["POST", "/unknown/revoke"]]) {
      assert.deepEqual(await refused(read(method, path + suffix)), [403, "insufficient_scope"]);
    }
    const ops = await scoped("workspaces:provision");
    for (const call of [ops, admin, await scoped("workspaces:admin"), await scoped("*")]) {
      const listed = await json(call("GET", path));
      assert.deepEqual(listed.workspaces, [{ id: ws, name: "Lab" }]);
      assert.deepEqual(listed.pools, [{ id: pool.id, name: "GPU", isolation_mode: "sandboxed" }]);
      assert.deepEqual(listed.keys.map((k: any) => k.id), [customer.id]);
      assert.doesNotMatch(JSON.stringify(listed), /@|token_hash|sfopk_[A-Za-z0-9_-]{43}/);
    }
    assert.deepEqual(await refused(ops("POST", path + "/" + customer.id + "/revoke")), [403, "forbidden"]);
    assert.deepEqual(await refused(ops("POST", path, { name: "Bad", days: 0 })), [400, "invalid_days"]);
    const made = await json(ops("POST", path, { name: "Fleet", workspace: ws, days: 30 }));
    assert.match(made.key, /^sfopk_[A-Za-z0-9_-]{43}$/);
    assert.equal(made.created_by, "operator");
    assert.equal(await verify(h, made.key), 200);
    assert.equal((await bearer(h, made.key)("POST", "/v1/provision/enrollments", { name: "Lab node" })).status, 200);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await json(ops("POST", path + "/" + made.id + "/revoke")), { ok: true, id: made.id, name: "Fleet", prefix: made.prefix });
    }
    assert.equal(await verify(h, made.key), 401);
    assert.equal(await verify(h, customer.key), 200);
    await h.settled();
    const { events } = await json(owner("GET", root + "/audit?target=" + made.id));
    assert.deepEqual(events.map((e: any) => e.action).sort(), ["org.provision_key.create", "org.provision_key.revoke"]);
    for (const e of events) {
      assert.equal(e.actor_sub, "operator");
      assert.equal(e.actor_email, "");
      assert.ok(!JSON.stringify(e).includes(actor));
    }
    const { audit } = await json(admin("GET", "/v1/admin/audit"));
    assert.ok(audit.some((e: any) => e.action === "org.create" && e.detail.includes("operator_provision=on")));
    const entries = audit.filter((e: any) => e.detail.includes(made.id));
    assert.deepEqual(entries.map((e: any) => e.action).sort(), ["org.provision_key_create", "org.provision_key_revoke"]);
    for (const e of entries) {
      assert.equal(e.actor, "alice@example.test (key:Ops)");
      assert.equal(e.target, "org:" + org.id);
      assert.ok(!e.detail.includes(made.key));
    }
    assert.deepEqual(await rows(h, "SELECT 1 FROM org_members WHERE org = ? AND sub = ?", org.id, actor), []);
    assert.deepEqual(await rows(h, "SELECT 1 FROM org_role_bindings WHERE org = ? AND principal_id = ?", org.id, actor), []);
    assert.deepEqual(await rows(h, "SELECT 1 FROM members WHERE workspace = ? AND sub = ?", ws, actor), []);
    await json(admin("PATCH", adminRoot + "/" + org.id, { status: "suspended" }));
    assert.deepEqual(await refused(ops("GET", path)), [403, "org_suspended"]);
  } finally {
    await h.close();
  }
});

test("owners can turn off access and independently retire active operator keys", async () => {
  const h = await harness();
  try {
    const { admin, owner, org, root, path } = await setup(h);
    const off = root + "/operator-provision/revoke";
    const member = h.as(await h.login("mia"));
    await json(owner("POST", root + "/members", { emails: ["mia@example.test"] }));
    assert.deepEqual(await refused(member("POST", off, {})), [403, "forbidden"]);
    assert.deepEqual(await refused(owner("POST", off, { revoke_keys: 1 })), [400, "invalid_request"]);
    const customer = await json(owner("POST", root + "/provision-keys", { name: "Customer" }));
    const first = await json(admin("POST", path, { name: "One" }));
    const second = await json(admin("POST", path, { name: "Two", days: 1 }));
    for (const body of [{}, { revoke_keys: false }]) {
      assert.deepEqual(await json(owner("POST", off, body)), { ok: true, revoked_keys: 0 });
      assert.equal(await verify(h, first.key), 200);
    }
    assert.ok(!("operator_provision" in await json(owner("GET", root))));
    assert.deepEqual(await refused(admin("POST", path, { name: "No" })), [403, "forbidden"]);
    assert.deepEqual(await refused(admin("PATCH", adminRoot + "/" + org.id, { operator_provision: true })), [400, "invalid_request"]);
    for (const count of [2, 0]) assert.deepEqual(await json(owner("POST", off, { revoke_keys: true })), { ok: true, revoked_keys: count });
    assert.equal(await verify(h, first.key), 401);
    assert.equal(await verify(h, second.key), 401);
    assert.equal(await verify(h, customer.key), 200);
    await h.settled();
    const { events } = await json(owner("GET", root + "/audit?action=org.operator_provision.revoke"));
    const details = events.map((e: { detail: string }) => JSON.parse(e.detail)).sort((a: any, b: any) => a.revoked_keys - b.revoked_keys);
    assert.equal(details.length, 2);
    assert.deepEqual(details[0], { turned_off: true, revoked_keys: 0, key_ids: [] });
    assert.deepEqual({ ...details[1], key_ids: details[1].key_ids.sort() },
      { turned_off: false, revoked_keys: 2, key_ids: [first.id, second.id].sort() });
  } finally {
    await h.close();
  }
});

test("owners can withdraw consent and revoke operator keys during suspension", async () => {
  const h = await harness();
  try {
    const { admin, owner, org, root, path } = await setup(h);
    const made = await json(admin("POST", path, { name: "Fleet" }));
    await json(admin("PATCH", adminRoot + "/" + org.id, { status: "suspended" }));
    assert.deepEqual(await refused(admin("POST", path, { name: "New" })), [403, "org_suspended"]);
    const result = await owner("POST", root + "/operator-provision/revoke", { revoke_keys: true });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, revoked_keys: 1 });
    await h.settled();
    const { events } = await json(owner("GET", root + "/audit?action=org.operator_provision.revoke"));
    assert.deepEqual(events.map((e: { detail: string }) => JSON.parse(e.detail)),
      [{ turned_off: true, revoked_keys: 1, key_ids: [made.id] }]);
    await json(admin("PATCH", adminRoot + "/" + org.id, { status: "active" }));
    assert.equal(await verify(h, made.key), 401);
    assert.deepEqual(await refused(admin("GET", path)), [403, "forbidden"]);
  } finally {
    await h.close();
  }
});

test("after withdrawal and suspension operators can revoke only operator keys", async () => {
  const h = await harness();
  try {
    const { admin, owner, org, root, path, scoped } = await setup(h);
    const ops = await scoped("workspaces:provision");
    const revoke = (id: string) => ops("POST", path + "/" + id + "/revoke");
    const made = await json(ops("POST", path, { name: "Fleet" }));
    const customer = await json(owner("POST", root + "/provision-keys", { name: "Customer" }));
    assert.deepEqual(await refused(revoke("unknown")), [404, "key_not_found"]);
    await json(owner("POST", root + "/operator-provision/revoke", {}));
    await json(admin("PATCH", adminRoot + "/" + org.id, { status: "suspended" }));
    for (const id of [customer.id, "unknown"]) assert.deepEqual(await refused(revoke(id)), [403, "forbidden"]);
    assert.deepEqual(await json(revoke(made.id)), { ok: true, id: made.id, name: "Fleet", prefix: made.prefix });
    await json(admin("PATCH", adminRoot + "/" + org.id, { status: "active" }));
    assert.equal(await verify(h, made.key), 401);
    assert.equal(await verify(h, customer.key), 200);
  } finally {
    await h.close();
  }
});

test("blocked console operator cannot issue keys", async () => {
  const h = await harness({ access: true });
  try {
    const tokens = await h.login("dave");
    const call: Call = async (method, route, value) => h.fetchAdmin(route, {
      method,
      headers: { authorization: `Bearer ${tokens.access_token}`, "cf-access-jwt-assertion": await h.accessToken("dave@team.example"), "content-type": "application/json" },
      body: JSON.stringify(value),
    });
    const org = await json(call("POST", adminRoot, { ...orgInput, operator_provision: true }));
    await (await h.object("DIRECTORY", "primary")).setBlocked(tokens.subject, true);
    assert.deepEqual(await refused(call("POST", adminRoot + "/" + org.id + "/provision-keys", { name: "Blocked" })), [403, "forbidden"]);
  } finally {
    await h.close();
  }
});

test("provision targets follow active membership and placement permissions within each team", async () => {
  const h = await harness();
  try {
    const { operator, org, olga, mia, max, aud, gus, sub } = await orgSetUp(h);
    const root = "/v1/orgs/" + org;
    const scope = await team(olga, org, "Ops");
    const ws = await orgWorkspace(olga, org, "Lab", { team_id: scope });
    const pool = await json(olga("POST", root + "/pools", { name: "GPU", team_id: scope }));
    const role = await json(olga("POST", root + "/roles", { name: "Workspace managers", permissions: ["workspaces.manage"] }));
    for (const [principal_id, role_id] of [[sub.mia, role.id], [sub.max, "infra_admin"]]) {
      await json(olga("POST", root + "/bindings", { principal_type: "user", principal_id, role_id, scope_type: "team", scope_id: scope }));
    }
    const targets = (call: Call) => json(call("GET", "/v1/orgs/provision-targets"));
    const inventory = { org, org_name: "Acme Corp", mode: "agent", workspace: null, workspace_name: null, pool: null, pool_name: null };
    const agent = { ...inventory, workspace: ws, workspace_name: "Lab" };
    const compute = { ...inventory, mode: "compute", pool: pool.id, pool_name: "GPU" };
    assert.deepEqual(await targets(olga), { targets: [agent, inventory, compute] });
    await orgWorkspace(olga, org, "Outside");
    await json(olga("POST", root + "/pools", { name: "Outside" }));
    assert.deepEqual(await targets(mia), { targets: [agent] });
    assert.deepEqual(await targets(max), { targets: [compute] });
    for (const call of [aud, gus]) assert.deepEqual(await targets(call), { targets: [] });
    await json(olga("PATCH", root + "/members/" + sub.mia, { status: "suspended" }));
    assert.deepEqual(await targets(mia), { targets: [] });
    await json(operator("PATCH", adminRoot + "/" + org, { status: "suspended" }));
    assert.deepEqual(await targets(olga), { targets: [] });
  } finally {
    await h.close();
  }
});

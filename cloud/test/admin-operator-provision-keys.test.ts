// Operator provisioning (src/api.ts, src/directory/stations.ts `#requireProvisionAccess`): a workspace the console made
// with `operator_provision: true` lets a platform operator (the console's own session, or an admin API key with
// `workspaces:provision`, `workspaces:admin` or `*`) list, make and revoke its `sfpk_` without being in it, never added
// to it, until its owners or admins turn that off (`DELETE /v1/workspaces/:id/operator-provision`). Every other
// workspace stays its managers' alone, whatever the operator's scopes. Each key made or revoked is noted once, in the
// same SQLite transaction, never the key itself.
import assert from "node:assert/strict";
import test from "node:test";
import { enroll, orgSetUp, orgWorkspace, refused, stationKey } from "./org-fixture.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type Call = (method: string, path: string, value?: unknown) => ReturnType<Harness["fetch"]>;
type AuditRow = { actor: string; action: string; target: string; detail: string };

/** A call with a bearer key (an admin API key or a provisioning key), as a script or a console makes it. */
const withKey = (h: Harness, bearer: string): Call => (method, path, value) =>
  h.fetch(path, {
    method,
    headers: { authorization: `Bearer ${bearer}`, ...(value === undefined ? {} : { "content-type": "application/json" }) },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });

const auditOf = async (call: Call) => ((await (await call("GET", "/v1/admin/audit")).json()) as { audit: AuditRow[] }).audit;
const membersOf = async (h: Harness, ws: string) => (await (await h.object("DIRECTORY", "primary")).sqlRows("SELECT sub, role FROM members WHERE workspace = ? ORDER BY sub", ws)) as { sub: string; role: string }[];

/**
 * alice (ADMIN_EMAIL) signed in to the console; bob owning "Acme Ops" (made by the console with operator provisioning
 * on) and "Acme Lab" (made without), carol a plain member of both, and bob's own "Bob Home".
 */
async function setUp(h: Harness) {
  const aliceTokens = await h.login("alice");
  const aliceAdmin = h.as(aliceTokens, "admin");
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  const carol = h.as(await h.login("carol"));
  const made = async (body: Record<string, unknown>) => {
    const r = await aliceAdmin("POST", "/v1/admin/workspaces", { owners: ["bob@example.test"], members: 10, stations: 16, ...body });
    assert.equal(r.status, 200, await r.clone().text());
    const id = ((await r.json()) as { id: string }).id;
    assert.equal((await bob("POST", `/v1/workspaces/${id}/members`, { role: "member", emails: ["carol@example.test"] })).status, 200);
    return id;
  };
  const on = await made({ name: "Acme Ops", operator_provision: true });
  const off = await made({ name: "Acme Lab" });
  const home = ((await (await bob("POST", "/v1/workspaces", { name: "Bob Home" })).json()) as { id: string }).id;
  const key = async (name: string, scopes: string[]) => (await (await aliceAdmin("POST", "/v1/admin/keys/scoped", { name, scopes })).json()) as { id: string; key: string };
  return { aliceTokens, aliceAdmin, bobTokens, bob, carol, on, off, home, key };
}

test("without operator provisioning no operator reaches a workspace's keys, whatever its scopes", async () => {
  const h = await harness();
  try {
    const { aliceAdmin, bob, off, home, key } = await setUp(h);
    const operators: [string, Call][] = [
      ["session", aliceAdmin as Call],
      ["*", withKey(h, (await key("All", ["*"])).key)],
      ["workspaces:admin", withKey(h, (await key("Admin", ["workspaces:admin"])).key)],
      ["workspaces:provision", withKey(h, (await key("Prov", ["workspaces:provision"])).key)],
    ];
    for (const ws of [off, home]) {
      const bobs = (await (await bob("POST", `/v1/workspaces/${ws}/provision-keys`, { name: "Customer Key" })).json()) as { id: string; key: string };
      const path = `/v1/admin/workspaces/${ws}/provision-keys`;
      for (const [label, call] of operators) {
        assert.deepEqual(await refused(call("GET", path)), [403, "forbidden"], `${label} GET`);
        assert.deepEqual(await refused(call("POST", path, { name: "Nope" })), [403, "forbidden"], `${label} POST`);
        assert.deepEqual(await refused(call("POST", `${path}/${bobs.id}/revoke`)), [403, "forbidden"], `${label} revoke`);
      }
      assert.equal((await withKey(h, bobs.key)("GET", "/v1/provision/verify")).status, 200, "the owner's key untouched");
      assert.equal(((await (await bob("GET", `/v1/workspaces/${ws}/provision-keys`)).json()) as { keys: unknown[] }).keys.length, 1, "nothing made");
    }
    const audit = await auditOf(aliceAdmin);
    assert.equal(audit.some((e) => e.action.startsWith("workspace.provision_key") && e.detail.includes("Nope")), false, "refused requests are not noted");
  } finally {
    await h.close();
  }
});

test("with operator provisioning a workspaces:provision key lists, makes and revokes its keys without joining it", async () => {
  const h = await harness();
  try {
    const { aliceTokens, aliceAdmin, bob, on, key } = await setUp(h);
    const ops = withKey(h, (await key("Ops", ["workspaces:provision"])).key);
    const path = `/v1/admin/workspaces/${on}/provision-keys`;
    const before = await membersOf(h, on);
    assert.equal(before.some((m) => m.sub === aliceTokens.subject), false);

    const bobs = (await (await bob("POST", `/v1/workspaces/${on}/provision-keys`, { name: "Customer Key" })).json()) as { id: string; key: string };
    const listedFirst = await ops("GET", path);
    assert.equal(listedFirst.status, 200);
    const firstKeys = ((await listedFirst.json()) as { keys: Record<string, unknown>[] }).keys;
    assert.deepEqual(firstKeys.map((k) => k.id), [bobs.id]);
    for (const k of firstKeys) assert.ok(!("key" in k) && !("key_hash" in k));

    const madeRes = await ops("POST", path, { name: "Elastic", days: 30 });
    assert.equal(madeRes.status, 200);
    const made = (await madeRes.json()) as { id: string; key: string; prefix: string; workspace: string; created_by: string; created_by_email: string; expires_at: number; created_at: number };
    assert.match(made.key, /^sfpk_[A-Za-z0-9_-]{43}$/);
    assert.equal(made.workspace, on);
    assert.equal(made.created_by, aliceTokens.subject);
    assert.equal(made.created_by_email, "alice@example.test");
    assert.equal(made.expires_at - made.created_at, 30 * 86_400);
    assert.deepEqual(await membersOf(h, on), before, "the operator is never added to the workspace");

    // The key works for provisioning: verify, an enrollment, and a real station enrolled by it.
    const sfpk = withKey(h, made.key);
    const verified = await sfpk("GET", "/v1/provision/verify");
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), { key_id: made.id, name: "Elastic", prefix: made.prefix, workspace: on, workspace_name: "Acme Ops", expires_at: made.expires_at });
    const asked = await sfpk("POST", "/v1/provision/enrollments", { name: "m-001" });
    assert.equal(asked.status, 200);
    const machine = await stationKey();
    const joined = await enroll(h, machine, ((await asked.json()) as { token: string }).token);
    assert.equal(joined.status, 200);
    assert.equal(joined.body.workspace, on);
    const view = (await (await bob("GET", `/v1/workspaces/${on}`)).json()) as { stations: { id: string; enrolled_by: string }[] };
    assert.equal(view.stations.find((s) => s.id === machine.id)?.enrolled_by, `pk:${made.id}`);

    // The owner sees it at once on the members' route.
    const ownerList = ((await (await bob("GET", `/v1/workspaces/${on}/provision-keys`)).json()) as { keys: { id: string; created_by: string }[] }).keys;
    assert.equal(ownerList.find((k) => k.id === made.id)?.created_by, aliceTokens.subject);

    // Revoked by the operator: stops at once, again is a no-op noted once.
    for (let i = 0; i < 2; i++) {
      const revoked = await ops("POST", `${path}/${made.id}/revoke`);
      assert.equal(revoked.status, 200);
      assert.deepEqual(await revoked.json(), { id: made.id, name: "Elastic", prefix: made.prefix, ok: true });
    }
    assert.equal((await sfpk("GET", "/v1/provision/verify")).status, 401);
    assert.equal((await sfpk("POST", "/v1/provision/enrollments", { name: "m-002" })).status, 401);
    assert.deepEqual(await membersOf(h, on), before);

    const audit = await auditOf(aliceAdmin);
    const actor = "alice@example.test (key:Ops)";
    assert.deepEqual(audit.filter((e) => e.action === "workspace.provision_key_create" && e.detail.includes(made.id)).map((e) => [e.actor, e.target, e.detail]), [[actor, "Acme Ops", `${made.prefix} · ${made.id} · days=30 · Elastic`]]);
    assert.deepEqual(audit.filter((e) => e.action === "workspace.provision_key_revoke" && e.detail.includes(made.id)).map((e) => [e.actor, e.target, e.detail]), [[actor, "Acme Ops", `${made.prefix} · ${made.id} · Elastic`]]);
    for (const e of audit) assert.ok(!e.detail.includes(made.key), "never the key itself");
  } finally {
    await h.close();
  }
});

test("with operator provisioning workspaces:admin, * and the console's session act too; read alone does not", async () => {
  const h = await harness();
  try {
    const { aliceAdmin, on, key } = await setUp(h);
    const path = `/v1/admin/workspaces/${on}/provision-keys`;
    const before = await membersOf(h, on);
    const operators: [string, Call][] = [
      ["workspaces:admin", withKey(h, (await key("Admin", ["workspaces:admin"])).key)],
      ["*", withKey(h, (await key("All", ["*"])).key)],
      ["session", aliceAdmin as Call],
    ];
    for (const [label, call] of operators) {
      assert.equal((await call("GET", path)).status, 200, label);
      const madeRes = await call("POST", path, { name: `By ${label}` });
      assert.equal(madeRes.status, 200, label);
      const made = (await madeRes.json()) as { id: string; key: string };
      assert.equal((await withKey(h, made.key)("GET", "/v1/provision/verify")).status, 200, label);
      assert.equal((await call("POST", `${path}/${made.id}/revoke`)).status, 200, label);
      assert.equal((await withKey(h, made.key)("GET", "/v1/provision/verify")).status, 401, label);
    }
    const read = withKey(h, (await key("Read", ["read"])).key);
    assert.deepEqual(await refused(read("GET", path)), [403, "forbidden"]);
    assert.deepEqual(await refused(read("POST", path, { name: "Nope" })), [403, "insufficient_scope"]);
    assert.deepEqual(await membersOf(h, on), before);
    const audit = await auditOf(aliceAdmin);
    assert.ok(audit.some((e) => e.action === "workspace.provision_key_create" && e.actor === "alice@example.test (key:All)" && e.target === "Acme Ops"));
    assert.ok(audit.some((e) => e.action === "workspace.provision_key_create" && e.actor === "alice@example.test" && e.target === "Acme Ops"));
  } finally {
    await h.close();
  }
});

test("the console makes a workspace with operator provisioning, noted and shown to its managers alone", async () => {
  const h = await harness();
  try {
    const { aliceAdmin, bob, carol, on, off } = await setUp(h);
    const audit = await auditOf(aliceAdmin);
    const created = (name: string) => audit.filter((e) => e.action === "workspace.create" && e.target === name).map((e) => e.detail);
    assert.deepEqual(created("Acme Ops"), ["bob@example.test · operator_provision=on"]);
    assert.deepEqual(created("Acme Lab"), ["bob@example.test"]);

    const adminView = async (ws: string) => ((await (await aliceAdmin("GET", `/v1/admin/workspaces/${ws}`)).json()) as { workspace: { operator_provision?: boolean } }).workspace.operator_provision;
    assert.equal(await adminView(on), true);
    assert.equal(await adminView(off), false);
    const listed = ((await (await aliceAdmin("GET", "/v1/admin/workspaces")).json()) as { workspaces: { id: string; operator_provision?: boolean }[] }).workspaces;
    assert.equal(listed.find((w) => w.id === on)?.operator_provision, true);
    assert.equal(listed.find((w) => w.id === off)?.operator_provision, false);

    const viewOf = async (call: Call, ws: string) => (await (await call("GET", `/v1/workspaces/${ws}`)).json()) as Record<string, unknown>;
    assert.equal((await viewOf(bob, on)).operator_provision, true);
    assert.equal("operator_provision" in (await viewOf(bob, off)), false);
    assert.equal("operator_provision" in (await viewOf(carol, on)), false, "a plain member is not told");

    // Only a boolean, and alongside the first key made with it.
    assert.deepEqual(await refused(aliceAdmin("POST", "/v1/admin/workspaces", { name: "Acme Bad", owners: ["bob@example.test"], members: 5, stations: 4, operator_provision: "yes" })), [400, "invalid_request"]);
    const both = await aliceAdmin("POST", "/v1/admin/workspaces", { name: "Acme Both", owners: ["bob@example.test"], members: 5, stations: 4, operator_provision: true, provision_key: true });
    assert.equal(both.status, 200);
    const bothMade = (await both.json()) as { id: string; provision_key: { key: string } };
    assert.match(bothMade.provision_key.key, /^sfpk_/);
    assert.equal(await adminView(bothMade.id), true);
    const quiet = (await (await aliceAdmin("POST", "/v1/admin/workspaces", { name: "Acme Quiet", owners: ["bob@example.test"], members: 5, stations: 4, operator_provision: false })).json()) as { id: string };
    assert.equal(await adminView(quiet.id), false);
  } finally {
    await h.close();
  }
});

test("its owners turn operator provisioning off: operators are refused at once, keys made before stay until revoked", async () => {
  const h = await harness();
  try {
    const { aliceAdmin, bob, carol, on, key } = await setUp(h);
    const ops = withKey(h, (await key("Ops", ["workspaces:provision"])).key);
    const path = `/v1/admin/workspaces/${on}/provision-keys`;
    const made = (await (await ops("POST", path, { name: "Before" })).json()) as { id: string; key: string };

    assert.deepEqual(await refused(carol("DELETE", `/v1/workspaces/${on}/operator-provision`)), [403, "forbidden"]);
    assert.equal((await ops("GET", path)).status, 200, "a plain member turns nothing off");
    for (let i = 0; i < 2; i++) {
      const off = await bob("DELETE", `/v1/workspaces/${on}/operator-provision`);
      assert.equal(off.status, 200);
      assert.deepEqual(await off.json(), { ok: true });
    }
    await h.settled();
    assert.deepEqual(await refused(ops("GET", path)), [403, "forbidden"]);
    assert.deepEqual(await refused(ops("POST", path, { name: "After" })), [403, "forbidden"]);
    assert.deepEqual(await refused(ops("POST", `${path}/${made.id}/revoke`)), [403, "forbidden"]);
    assert.deepEqual(await refused(aliceAdmin("GET", path)), [403, "forbidden"]);
    assert.equal("operator_provision" in ((await (await bob("GET", `/v1/workspaces/${on}`)).json()) as object), false);
    assert.equal(((await (await aliceAdmin("GET", `/v1/admin/workspaces/${on}`)).json()) as { workspace: { operator_provision: boolean } }).workspace.operator_provision, false);

    assert.equal((await withKey(h, made.key)("GET", "/v1/provision/verify")).status, 200, "made before, it stays");
    assert.equal((await bob("DELETE", `/v1/workspaces/${on}/provision-keys/${made.id}`)).status, 200);
    assert.equal((await withKey(h, made.key)("GET", "/v1/provision/verify")).status, 401);
    // The members' route never lets an operator in, on or off.
    assert.equal((await h.as(await h.login("alice"))("GET", `/v1/workspaces/${on}/provision-keys`)).status, 404);
  } finally {
    await h.close();
  }
});

test("the operator's other limits hold: a missing workspace, another workspace's key, an org's guards", async () => {
  const h = await harness();
  try {
    const { bob, on, off, key } = await setUp(h);
    const ops = withKey(h, (await key("Ops", ["workspaces:provision"])).key);
    const missing = "/v1/admin/workspaces/01NONEXISTENTWORKSPACE0000/provision-keys";
    assert.deepEqual(await refused(ops("GET", missing)), [404, "workspace_not_found"]);
    assert.deepEqual(await refused(ops("POST", missing, { name: "x" })), [404, "workspace_not_found"]);
    const offKey = (await (await bob("POST", `/v1/workspaces/${off}/provision-keys`, { name: "Lab Key" })).json()) as { id: string; key: string };
    assert.deepEqual(await refused(ops("POST", `/v1/admin/workspaces/${on}/provision-keys/${offKey.id}/revoke`)), [404, "key_not_found"]);
    assert.equal((await withKey(h, offKey.key)("GET", "/v1/provision/verify")).status, 200, "another workspace's key untouched");

    const { operator, org, olga } = await orgSetUp(h);
    const orgOps = withKey(h, ((await (await operator("POST", "/v1/admin/keys/scoped", { name: "Org Ops", scopes: ["workspaces:provision"] })).json()) as { key: string }).key);
    const ws = await orgWorkspace(olga, org, "Engineering");
    await (await h.object("DIRECTORY", "primary")).sqlRun("UPDATE workspaces SET operator_provision = 1 WHERE id = ?", ws);
    const path = `/v1/admin/workspaces/${ws}/provision-keys`;
    assert.equal((await orgOps("GET", path)).status, 200);
    assert.deepEqual(await refused(orgOps("POST", path, { name: "Fleet" })), [403, "org_managed_stations_only"]);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true })).status, 200);
    const made = (await (await orgOps("POST", path, { name: "Fleet" })).json()) as { id: string; key: string };
    assert.equal((await withKey(h, made.key)("GET", "/v1/provision/verify")).status, 200);
    assert.equal((await operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" })).status, 200);
    assert.deepEqual(await refused(orgOps("POST", path, { name: "Fleet 2" })), [403, "org_suspended"]);
    assert.deepEqual(await refused(orgOps("POST", `${path}/${made.id}/revoke`)), [403, "org_suspended"]);
  } finally {
    await h.close();
  }
});

test("a key made by the operator rolls back with its audit row", async () => {
  const h = await harness();
  try {
    const { aliceAdmin, on, key } = await setUp(h);
    const ops = withKey(h, (await key("Ops", ["workspaces:provision"])).key);
    const path = `/v1/admin/workspaces/${on}/provision-keys`;
    const directory = await h.object("DIRECTORY", "primary");
    await directory.failAuditInsert(true);
    try {
      assert.equal((await ops("POST", path, { name: "Atomic" })).status, 500);
    } finally {
      await directory.failAuditInsert(false);
    }
    assert.deepEqual(((await (await ops("GET", path)).json()) as { keys: unknown[] }).keys, [], "no key without its audit row");
    const retried = await ops("POST", path, { name: "Atomic" });
    assert.equal(retried.status, 200);
    const made = (await retried.json()) as { id: string; key: string };
    assert.equal((await withKey(h, made.key)("GET", "/v1/provision/verify")).status, 200);
    assert.equal((await auditOf(aliceAdmin)).filter((e) => e.action === "workspace.provision_key_create" && e.detail.includes("Atomic")).length, 1);
  } finally {
    await h.close();
  }
});

test("a blocked operator, by key or by console session, makes no key; nor one whose workspace was turned off meanwhile", async () => {
  const h = await harness({ access: true });
  try {
    const bob = h.as(await h.login("bob"));
    const directory = await h.object("DIRECTORY", "primary");
    const consoleOf = async (who: string) => {
      const tokens = await h.login(who);
      const call: Call = async (method, route, value) => h.fetchAdmin(route, {
        method,
        headers: { authorization: `Bearer ${tokens.access_token}`, "cf-access-jwt-assertion": await h.accessToken(`${who}@team.example`), ...(value === undefined ? {} : { "content-type": "application/json" }) },
        ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      });
      return { sub: tokens.subject, call };
    };
    const admin = await consoleOf("alice");
    const ws = ((await (await admin.call("POST", "/v1/admin/workspaces", { name: "Acme Ops", owners: ["bob@example.test"], members: 5, stations: 4, operator_provision: true })).json()) as { id: string }).id;
    const path = `/v1/admin/workspaces/${ws}/provision-keys`;
    // carol holds a workspaces:provision key, dave the console's own session; both reach the workspace, then are blocked.
    const carol = await consoleOf("carol");
    const carolKey = withKey(h, ((await (await carol.call("POST", "/v1/admin/keys/scoped", { name: "Carol Ops", scopes: ["workspaces:provision"] })).json()) as { key: string }).key);
    const dave = await consoleOf("dave");
    assert.equal((await carolKey("GET", path)).status, 200);
    assert.equal((await dave.call("GET", path)).status, 200);
    await directory.setBlocked(carol.sub, true);
    await directory.setBlocked(dave.sub, true);
    assert.deepEqual(await refused(carolKey("POST", path, { name: "Blocked" })), [401, "invalid_session"]);
    assert.deepEqual(await refused(dave.call("POST", path, { name: "Blocked" })), [403, "forbidden"]);
    assert.deepEqual(await refused(dave.call("GET", path)), [403, "forbidden"]);
    // What the Directory itself says to them, whatever the gate before it: 403 forbidden.
    for (const sub of [carol.sub, dave.sub]) assert.deepEqual(await directory.operatorProvisionOutcomes(sub, ws), ["forbidden", "forbidden", "forbidden"]);
    // Blocked, or the workspace turned off, while the key's hash is made: refused in the transaction.
    const erin = await consoleOf("erin");
    assert.equal(await directory.raceOperatorProvisionKey(erin.sub, ws, "block"), "forbidden");
    const frank = await consoleOf("frank");
    assert.equal(await directory.raceOperatorProvisionKey(frank.sub, ws, "off"), "forbidden");
    assert.equal(((await (await bob("GET", `/v1/workspaces/${ws}/provision-keys`)).json()) as { keys: unknown[] }).keys.length, 0);
  } finally {
    await h.close();
  }
});

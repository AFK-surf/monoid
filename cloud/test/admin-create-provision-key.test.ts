// A company's workspace made by the console with its first provisioning key (`POST /v1/admin/workspaces` with
// `provision_key: true`, src/directory/admin.ts adminCreateWorkspace): made in one transaction with the workspace,
// noted in the 操作记录 without the key, at once good for `/v1/provision/*`, and its owners' to see and revoke.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const withBearer = (h: Harness, bearer: string, method: string, path: string, value?: unknown) =>
  h.fetch(path, {
    method,
    headers: { authorization: `Bearer ${bearer}`, ...(value === undefined ? {} : { "content-type": "application/json" }) },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

/** A machine redeeming an enrollment token as a station does. */
async function enroll(h: Harness, token: string): Promise<{ id: string; status: number; body: any }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signature = hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(`stillfail-station-enroll-v1:${h.origin}:${token}:${id}`)));
  const response = await h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, station: id, signature, version: "0.5.0" }) });
  return { id, status: response.status, body: await response.json() };
}

const auditOf = async (admin: ReturnType<Harness["as"]>) =>
  (((await (await admin("GET", "/v1/admin/audit")).json()) as any).audit as any[]).map((a) => [a.actor, a.action, a.target, a.detail]);

const workspaceIds = async (admin: ReturnType<Harness["as"]>) =>
  (((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces as any[]).map((w) => w.id as string).sort();

test("a company's workspace is made as before without provision_key, and answers only id, joined and added", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    for (const off of [{}, { provision_key: false }, { provision_key: null }]) {
      const made = await admin("POST", "/v1/admin/workspaces", { name: "Acme Ops", owners: ["bob@example.test"], members: 20, stations: 64, ...off });
      assert.equal(made.status, 200, JSON.stringify(off));
      const body = (await made.json()) as any;
      assert.deepEqual(Object.keys(body).sort(), ["added", "id", "joined"], JSON.stringify(off));
      // Its owner finds no key in it.
      const keys = await bob("GET", `/v1/workspaces/${body.id}/provision-keys`);
      assert.equal(keys.status, 200, JSON.stringify(off));
      assert.deepEqual(await keys.json(), { keys: [] }, JSON.stringify(off));
    }
    const audit = (((await (await admin("GET", "/v1/admin/audit")).json()) as any).audit as any[]).map((a) => a.action);
    assert.deepEqual(audit, ["workspace.create", "workspace.create", "workspace.create"]);
  } finally {
    await h.close();
  }
});

test("provision_key: true makes the workspace's first key with it, good for provisioning though its maker is not in it", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);

    const made = await admin("POST", "/v1/admin/workspaces", {
      name: "  Acme   Ops  ", owners: ["bob@example.test", "lin@example.com"], members: 20, stations: 64,
      provision_key: true, provision_key_name: "  Fleet   West ", provision_key_days: 30,
    });
    assert.equal(made.status, 200);
    const body = (await made.json()) as any;
    assert.deepEqual([body.joined, body.added], [["bob@example.test"], ["lin@example.com"]]);
    const pk = body.provision_key;
    assert.match(pk.key, /^sfpk_[A-Za-z0-9_-]{43}$/);
    assert.match(pk.id, /^pk_[0-9A-Z]{26}$/);
    assert.equal(pk.prefix, pk.key.slice(0, 13));
    assert.deepEqual([pk.workspace, pk.name, pk.created_by, pk.created_by_email], [body.id, "Fleet West", aliceTokens.subject, "alice@example.test"]);
    assert.equal(pk.expires_at - pk.created_at, 30 * 86_400);
    assert.deepEqual([pk.last_used_at, pk.revoked_at], [null, null]);

    // The maker (the console's admin) is no member of it; the key is the workspace's, and enrolls as `pk:<id>`.
    const verified = await withBearer(h, pk.key, "GET", "/v1/provision/verify");
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), { key_id: pk.id, name: "Fleet West", prefix: pk.prefix, workspace: body.id, workspace_name: "Acme Ops", expires_at: pk.expires_at });
    const enrolled = await withBearer(h, pk.key, "POST", "/v1/provision/enrollments", { name: "node-01" });
    assert.equal(enrolled.status, 200);
    const enrollment = (await enrolled.json()) as any;
    assert.equal(enrollment.workspace, body.id);
    // A machine redeems it: a whole station of the workspace, enrolled by the key.
    const machine = await enroll(h, enrollment.token);
    assert.deepEqual([machine.status, machine.body.workspace, machine.body.name], [200, body.id, "node-01"]);
    const station = ((await (await bob("GET", `/v1/workspaces/${body.id}`)).json()) as any).stations.find((s: any) => s.id === machine.id);
    assert.equal(station?.enrolled_by, `pk:${pk.id}`);

    // Its owner sees it (never the key itself) and revokes it.
    const listed = ((await (await bob("GET", `/v1/workspaces/${body.id}/provision-keys`)).json()) as any).keys as any[];
    assert.deepEqual(listed.map((k) => [k.id, k.prefix, "key" in k, "key_hash" in k]), [[pk.id, pk.prefix, false, false]]);
    assert.equal((await bob("DELETE", `/v1/workspaces/${body.id}/provision-keys/${pk.id}`)).status, 200);
    assert.equal((await withBearer(h, pk.key, "GET", "/v1/provision/verify")).status, 401);

    // Noted twice in the order made (the newest first), both by the workspace's clean name, the key itself never.
    const audit = await auditOf(admin);
    assert.deepEqual(audit, [
      ["alice@example.test", "workspace.provision_key_create", "Acme Ops", [pk.prefix, pk.id, "days=30", "Fleet West"].join(" · ")],
      ["alice@example.test", "workspace.create", "Acme Ops", "bob@example.test, lin@example.com"],
    ]);
    assert.ok(!JSON.stringify(audit).includes(pk.key));

    // Without a name or days: "Auto-provisioning", never expiring.
    const plain = (await (await admin("POST", "/v1/admin/workspaces", { name: "Acme Lab", owners: ["lin@example.com"], members: 5, stations: 8, provision_key: true })).json()) as any;
    assert.deepEqual([plain.provision_key.name, plain.provision_key.expires_at], ["Auto-provisioning", null]);
  } finally {
    await h.close();
  }
});

test("a bad provision_key, provision_key_name or provision_key_days is refused and makes no workspace", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const base = { name: "Acme Ops", owners: ["lin@example.com"], members: 20, stations: 64 };
    const before = await workspaceIds(admin);
    const cases: [Record<string, unknown>, string][] = [
      [{ provision_key: "yes" }, "invalid_request"],
      [{ provision_key: 1 }, "invalid_request"],
      [{ provision_key_name: "Fleet" }, "invalid_request"],
      [{ provision_key: false, provision_key_days: 7 }, "invalid_request"],
      [{ provision_key: true, provision_key_name: "" }, "invalid_name"],
      [{ provision_key: true, provision_key_name: 7 }, "invalid_name"],
      [{ provision_key: true, provision_key_name: "x".repeat(81) }, "invalid_name"],
      [{ provision_key: true, provision_key_days: 0 }, "invalid_days"],
      [{ provision_key: true, provision_key_days: 3651 }, "invalid_days"],
      [{ provision_key: true, provision_key_days: 1.5 }, "invalid_days"],
      [{ provision_key: true, provision_key_days: "7" }, "invalid_days"],
    ];
    for (const [extra, error] of cases) {
      const answer = await admin("POST", "/v1/admin/workspaces", { ...base, ...extra });
      assert.equal(answer.status, 400, JSON.stringify(extra));
      assert.deepEqual(await answer.json(), { error }, JSON.stringify(extra));
    }
    // More owners than its people limit: refused before anything is written, its key, workspace and notes alike.
    const crowded = await admin("POST", "/v1/admin/workspaces", { ...base, owners: ["lin@example.com", "kai@example.com", "mo@example.com"], members: 2, provision_key: true });
    assert.equal(crowded.status, 429);
    assert.deepEqual(await crowded.json(), { error: "too_many_members" });
    assert.deepEqual(await workspaceIds(admin), before);
    assert.deepEqual(await auditOf(admin), []);
  } finally {
    await h.close();
  }
});

test("an admin API key needs workspaces:provision to make a workspace with its key; read alone is refused", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const keyOf = async (scopes: string[]) => ((await (await admin("POST", "/v1/admin/keys/scoped", { name: `CLI ${scopes.join(",")}`, days: 7, scopes })).json()) as any).key as string;
    const reader = await keyOf(["read"]);
    const provisioner = await keyOf(["workspaces:provision"]);
    const body = { name: "Acme Ops", owners: ["lin@example.com"], members: 20, stations: 64, provision_key: true };

    const refused = await withBearer(h, reader, "POST", "/v1/admin/workspaces", body);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: "insufficient_scope", required: "workspaces:provision" });

    const made = await withBearer(h, provisioner, "POST", "/v1/admin/workspaces", body);
    assert.equal(made.status, 200);
    const answer = (await made.json()) as any;
    const pk = answer.provision_key;
    assert.equal(pk.created_by_email, "alice@example.test");
    assert.equal((await withBearer(h, pk.key, "GET", "/v1/provision/verify")).status, 200);
    // Noted as made with the key, by its maker.
    const actor = "alice@example.test (key:CLI workspaces:provision)";
    assert.deepEqual((await auditOf(admin)).slice(0, 2).map((a) => [a[0], a[1]]), [[actor, "workspace.provision_key_create"], [actor, "workspace.create"]]);

    // The key makes keys for no workspace it does not manage: one made for a company (its admin not in it) neither.
    const another = await withBearer(h, provisioner, "POST", `/v1/admin/workspaces/${answer.id}/provision-keys`, { name: "Second" });
    assert.equal(another.status, 403);
    assert.deepEqual(await another.json(), { error: "forbidden" });
  } finally {
    await h.close();
  }
});

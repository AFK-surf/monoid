// An org's stations (src/directory/orgs.ts, the org parts of src/directory/stations.ts): enrolled into its inventory
// or a workspace of it, by a token or an org provisioning key (`sfopk_`); claimed from its workspaces; bound into its
// workspaces whole or one way with what they may do; held inside the org; and the warning a machine serving several
// workspaces under one OS user carries, but where it is isolated.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { signer } from "./lock-signer.ts";
import { harness } from "./harness.ts";
import { enroll, json, orgSetUp, orgWorkspace, refused, rows, stationKey, type Harness } from "./org-fixture.ts";

/** A call with a provisioning key as its bearer. */
const withKey = (h: Harness, key: string) => (method: string, path: string, value?: unknown) =>
  h.fetch(path, { method, headers: { authorization: `Bearer ${key}`, ...(value === undefined ? {} : { "content-type": "application/json" }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });

test("an org's station: enrolled into its inventory, bound whole or one way, warned while it serves two workspaces unisolated", async () => {
  const h = await harness();
  try {
    const { org, olga, aud } = await orgSetUp(h);
    const a = await orgWorkspace(olga, org, "A");
    const b = await orgWorkspace(olga, org, "B");
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "rack-1" })), [403, "forbidden"]);
    const made = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "rack-1" }));
    assert.equal(made.workspace, null);
    assert.ok(made.command.includes(made.token));
    const rack = await stationKey();
    const enrolled = await enroll(h, rack, made.token);
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
    assert.deepEqual(await rows(h, "SELECT org, name, isolated FROM org_stations WHERE station = ?", rack.id), [{ org, name: "rack-1", isolated: 0 }]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/stations`))).stations.map((s: any) => [s.id, s.name, s.bindings]), [[rack.id, "rack-1", []]]);

    // What a binding says is checked.
    const bind = (bindings: unknown) => olga("PUT", `/v1/orgs/${org}/stations/${rack.id}/bindings`, { bindings });
    assert.deepEqual(await refused(bind([{ workspace: a, access: "root" }])), [400, "invalid_access"]);
    assert.deepEqual(await refused(bind([{ workspace: a, access: "oneway", caps: [] }])), [400, "invalid_caps"]);
    assert.deepEqual(await refused(bind([{ workspace: a, access: "oneway", caps: ["tasks", "shell"] }])), [400, "invalid_caps"]);
    assert.deepEqual(await refused(bind([{ workspace: a, access: "full", caps: ["tasks"] }])), [400, "invalid_caps"]);
    const personal = (await json(olga("POST", "/v1/workspaces", { name: "Olga's" }))).id as string;
    assert.deepEqual(await refused(bind([{ workspace: personal, access: "full" }])), [404, "workspace_not_found"]);

    // One binding: no warning. Whole into A, one way into B: warned, A first.
    assert.equal((await json(bind([{ workspace: a, access: "full" }]))).multi_workspace_warning, undefined);
    const two = await json(bind([{ workspace: a, access: "full" }, { workspace: b, access: "oneway", caps: ["forward", "tasks"] }]));
    assert.deepEqual(two.bindings, [
      { workspace: a, workspace_name: "A", access: "full" },
      { workspace: b, workspace_name: "B", access: "oneway", caps: ["tasks", "forward"] },
    ]);
    assert.deepEqual(two.multi_workspace_warning, { shared_count: 2, workspaces: [{ id: a, name: "A", access: "full" }, { id: b, name: "B", access: "oneway" }], isolated: false });
    assert.deepEqual(await rows(h, "SELECT workspace, rig, access, caps, enrolled_by FROM station_members WHERE station = ? ORDER BY rig IS NOT NULL", rack.id), [
      { workspace: a, rig: null, access: "full", caps: null, enrolled_by: `org:${org}` },
      { workspace: b, rig: 1, access: "oneway", caps: '["tasks","forward"]', enrolled_by: `org:${org}` },
    ]);
    // The same warning in the org's list, its overview's count, and a workspace's own view to its managers.
    assert.deepEqual((await json(olga("GET", `/v1/orgs/${org}/stations`))).stations[0].multi_workspace_warning, two.multi_workspace_warning);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}`))).multi_workspace_warnings, 1);
    const view = await json(olga("GET", `/v1/workspaces/${a}`));
    assert.deepEqual(view.multi_workspace_warnings, [{ station: rack.id, ...two.multi_workspace_warning }]);
    assert.equal(view.station_memberships.find((s: any) => s.id === rack.id).multi_workspace_warning, undefined);
    assert.equal((await json(olga("PATCH", `/v1/workspaces/${a}`, { name: "A" }))).multi_workspace_warnings, undefined);

    // Isolated (each workspace in a sandbox of its own): no warning.
    assert.equal((await json(olga("PATCH", `/v1/orgs/${org}/stations/${rack.id}`, { isolated: true }))).multi_workspace_warning, undefined);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}`))).multi_workspace_warnings, undefined);
    assert.equal((await json(olga("GET", `/v1/workspaces/${a}`))).multi_workspace_warnings, undefined);
    assert.ok((await json(olga("PATCH", `/v1/orgs/${org}/stations/${rack.id}`, { isolated: false }))).multi_workspace_warning);

    // One binding taken away: one workspace, no warning; the last taken away: in the inventory still.
    const one = await json(olga("DELETE", `/v1/orgs/${org}/stations/${rack.id}/bindings/${b}`));
    assert.deepEqual([one.bindings.map((x: any) => x.workspace), one.multi_workspace_warning], [[a], undefined]);
    assert.deepEqual(await refused(olga("DELETE", `/v1/orgs/${org}/stations/${rack.id}/bindings/${b}`)), [404, "binding_not_found"]);
    assert.equal((await olga("DELETE", `/v1/orgs/${org}/stations/${rack.id}/bindings/${a}`)).status, 200);
    assert.deepEqual(await rows(h, "SELECT org FROM org_stations WHERE station = ?", rack.id), [{ org }]);
    // Out of the org: gone.
    assert.equal((await olga("DELETE", `/v1/orgs/${org}/stations/${rack.id}`)).status, 200);
    assert.deepEqual(await rows(h, "SELECT id FROM stations WHERE id = ?", rack.id), []);
  } finally {
    await h.close();
  }
});

test("an org's station joins no workspace outside the org; one enrolled straight into a workspace of it is the org's", async () => {
  const h = await harness();
  try {
    const { org, olga, gus, operator } = await orgSetUp(h);
    const a = await orgWorkspace(olga, org, "A");
    const made = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "box", workspace: a }));
    assert.equal(made.workspace, a);
    const box = await stationKey();
    const enrolled = await enroll(h, box, made.token);
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
    assert.equal(enrolled.body.workspace, a);
    assert.deepEqual(await rows(h, "SELECT org, name FROM org_stations WHERE station = ?", box.id), [{ org, name: "box" }]);
    assert.deepEqual(await rows(h, "SELECT workspace, rig, enrolled_by FROM station_members WHERE station = ?", box.id), [{ workspace: a, rig: null, enrolled_by: `org:${org}` }]);

    // Into a workspace of no org, or of another org: refused, joining or moving.
    const personal = (await json(gus("POST", "/v1/workspaces", { name: "Gus's" }))).id as string;
    const outside = async () => (await json(gus("POST", `/v1/workspaces/${personal}/enrollments`, { name: "x" }))).token as string;
    assert.deepEqual(await enroll(h, box, await outside(), { join: true }), { status: 403, body: { error: "org_station_boundary" } });
    assert.deepEqual(await enroll(h, box, await outside()), { status: 403, body: { error: "org_station_boundary" } });
    const other = (await json(operator("POST", "/v1/admin/orgs", { name: "Other", owner_email: "gus@example.test", max_seats: 5, max_workspaces: 5, max_stations: 5, max_rigs: 5 }))).id as string;
    const theirToken = (await json(gus("POST", `/v1/orgs/${other}/stations/enrollments`, { name: "x" }))).token as string;
    assert.deepEqual(await enroll(h, box, theirToken), { status: 403, body: { error: "org_station_boundary" } });
    assert.deepEqual(await rows(h, "SELECT workspace FROM station_members WHERE station = ?", box.id), [{ workspace: a }]);

    // A station of no org joins an org's workspace as it would any (by the org's token), and is the org's then.
    const loose = await stationKey();
    assert.equal((await enroll(h, loose, await outside())).status, 200);
    const into = (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "loose", workspace: a }))).token as string;
    assert.equal((await enroll(h, loose, into)).status, 200);
    assert.deepEqual(await rows(h, "SELECT org FROM org_stations WHERE station = ?", loose.id), [{ org }]);
  } finally {
    await h.close();
  }
});

test("a station of the org's workspaces is claimed into the org, never one also outside it or another org's", async () => {
  const h = await harness();
  try {
    const { org, olga, adam, aud, operator, gus } = await orgSetUp(h);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true })).status, 200);
    const a = await orgWorkspace(olga, org, "A");
    const mine = await stationKey();
    assert.equal((await enroll(h, mine, (await json(olga("POST", `/v1/workspaces/${a}/enrollments`, { name: "desk" }))).token)).status, 200);
    assert.deepEqual(await rows(h, "SELECT org FROM org_stations WHERE station = ?", mine.id), []);
    const listed = await json(aud("GET", `/v1/orgs/${org}/stations`));
    assert.deepEqual(listed.unclaimed, [{ id: mine.id, name: "desk", workspaces: [{ id: a, name: "A" }] }]);
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/stations/${mine.id}/claim`)), [403, "forbidden"]);
    const claimed = await json(adam("POST", `/v1/orgs/${org}/stations/${mine.id}/claim`));
    assert.deepEqual([claimed.id, claimed.name, claimed.bindings], [mine.id, "desk", [{ workspace: a, workspace_name: "A", access: "full" }]]);
    assert.deepEqual(await rows(h, "SELECT org FROM org_stations WHERE station = ?", mine.id), [{ org }]);
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/stations`))).unclaimed, []);

    // One also in a workspace of no org stays out of it.
    const shared = await stationKey();
    assert.equal((await enroll(h, shared, (await json(olga("POST", `/v1/workspaces/${a}/enrollments`, { name: "shared" }))).token)).status, 200);
    const personal = (await json(olga("POST", "/v1/workspaces", { name: "Olga's" }))).id as string;
    assert.equal((await enroll(h, shared, (await json(olga("POST", `/v1/workspaces/${personal}/enrollments`, { name: "shared" }))).token, { join: true })).status, 200);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/stations/${shared.id}/claim`)), [409, "station_outside_org"]);
    // Another org's stays there; one in none of the org's workspaces is not found.
    const other = (await json(operator("POST", "/v1/admin/orgs", { name: "Other", owner_email: "gus@example.test", max_seats: 5, max_workspaces: 5, max_stations: 5, max_rigs: 5 }))).id as string;
    const theirs = await stationKey();
    assert.equal((await enroll(h, theirs, (await json(gus("POST", `/v1/orgs/${other}/stations/enrollments`, { name: "x" }))).token)).status, 200);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/stations/${theirs.id}/claim`)), [409, "station_in_other_org"]);
    const stranger = await stationKey();
    assert.equal((await enroll(h, stranger, (await json(olga("POST", `/v1/workspaces/${personal}/enrollments`, { name: "s" }))).token)).status, 200);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/stations/${stranger.id}/claim`)), [404, "station_not_found"]);
  } finally {
    await h.close();
  }
});

test("an org provisioning key (sfopk_) enrolls stations into the org beside a workspace's (sfpk_), until revoked", async () => {
  const h = await harness();
  try {
    const { org, olga, aud } = await orgSetUp(h);
    const a = await orgWorkspace(olga, org, "A");
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/provision-keys`, { name: "fleet" })), [403, "forbidden"]);
    const key = await json(olga("POST", `/v1/orgs/${org}/provision-keys`, { name: "fleet", days: 30 }));
    assert.match(key.key, /^sfopk_[A-Za-z0-9_-]{43}$/);
    assert.equal(key.prefix, key.key.slice(0, 14));
    assert.deepEqual((await json(aud("GET", `/v1/orgs/${org}/provision-keys`))).keys.map((k: any) => [k.id, k.key]), [[key.id, undefined]]);

    const call = withKey(h, key.key);
    const verified = await json(call("GET", "/v1/provision/verify"));
    assert.deepEqual([verified.key_id, verified.org, verified.org_name], [key.id, org, "Acme Corp"]);
    const made = await json(call("POST", "/v1/provision/enrollments", { name: "node-1", workspace: a }));
    assert.deepEqual([made.org, made.workspace], [org, a]);
    const node = await stationKey();
    assert.equal((await enroll(h, node, made.token)).status, 200);
    assert.deepEqual(await rows(h, "SELECT org, name, enrolled_by FROM org_stations WHERE station = ?", node.id), [{ org, name: "node-1", enrolled_by: `opk:${key.id}` }]);
    const loose = await json(call("POST", "/v1/provision/enrollments", { name: "node-2" }));
    assert.equal(loose.workspace, null);
    // Into a workspace of no org: none of the key's.
    const personal = (await json(olga("POST", "/v1/workspaces", { name: "Olga's" }))).id as string;
    assert.deepEqual(await refused(call("POST", "/v1/provision/enrollments", { name: "x", workspace: personal })), [404, "workspace_not_found"]);

    assert.deepEqual(await json(olga("DELETE", `/v1/orgs/${org}/provision-keys/${key.id}`)), { id: key.id, name: "fleet", prefix: key.prefix, ok: true });
    assert.equal((await call("GET", "/v1/provision/verify")).status, 401);
    assert.equal((await call("POST", "/v1/provision/enrollments", { name: "node-3" })).status, 401);
  } finally {
    await h.close();
  }
});

test("an org's pool caps its stations and rigs across its workspaces", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h, { max_stations: 1, max_rigs: 1 });
    const a = await orgWorkspace(olga, org, "A");
    const b = await orgWorkspace(olga, org, "B");
    const first = await stationKey();
    assert.equal((await enroll(h, first, (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "one", workspace: a }))).token)).status, 200);
    // A second station of the org: refused as it is asked for, wherever.
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "two", workspace: b })), [429, "too_many_stations"]);
    // The same machine bound into a second workspace is no new station of the pool; one way, it still leaves the personal rig slot free.
    const both = await json(olga("PUT", `/v1/orgs/${org}/stations/${first.id}/bindings`, { bindings: [{ workspace: a, access: "full" }, { workspace: b, access: "full" }] }));
    assert.equal(both.bindings.length, 2);
    assert.equal((await olga("PUT", `/v1/orgs/${org}/stations/${first.id}/bindings`, { bindings: [{ workspace: a, access: "full" }, { workspace: b, access: "oneway", caps: ["tasks"] }] })).status, 200);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}`))).used.rigs, 0);
    await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true });
    const rig = await stationKey();
    const ticket = await json(olga("POST", `/v1/workspaces/${b}/rigs/enrollments`, { name: "mine" }));
    assert.equal((await enroll(h, rig, ticket.token, { rig: true })).status, 200);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}`))).used.rigs, 1);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/stations/${rig.id}/claim`)), [409, "station_outside_org"]);
  } finally {
    await h.close();
  }
});

test("org stations keep their mode and owner and cannot start a lock over presence", async () => {
  const h = await harness();
  try {
    const { org, olga, sub } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "A");
    const root = `/v1/workspaces/${ws}`;
    const station = await stationKey();
    const path = `${root}/stations/${station.id}`;
    const ticket = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "box", workspace: ws }));
    assert.equal((await enroll(h, station, ticket.token)).status, 200);
    await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true });
    assert.deepEqual(await refused(olga("PATCH", path, { mode: "tasks" })), [403, "org_managed_stations_only"]);
    assert.deepEqual(await refused(olga("DELETE", path)), [403, "org_managed_stations_only"]);
    for (const rig of [true, false]) {
      const token = (await json(olga("POST", root + (rig ? "/rigs" : "") + "/enrollments", { name: "new" }))).token;
      assert.deepEqual(await enroll(h, station, token, { rig }), { status: 403, body: { error: "org_managed_stations_only" } });
    }
    const dir = await h.object("DIRECTORY", "primary");
    const entries = [await signer(sub.olga).genesis(ws)];
    await dir.stationSaid(station.id, JSON.stringify({ type: "lock.put", workspace: ws, entries }));
    assert.deepEqual(await rows(h, "SELECT workspace FROM lock_entries WHERE workspace = ?", ws), []);
  } finally {
    await h.close();
  }
});

test("an enrollment refused at redemption keeps its org token and creates no workspace token", async () => {
  const h = await harness();
  try {
    const { org, olga, operator } = await orgSetUp(h, { max_stations: 1 });
    const ws = await orgWorkspace(olga, org, "A");
    const personal = (await json(olga("POST", "/v1/workspaces", { name: "Personal" }))).id;
    const station = await stationKey();
    const existing = await json(olga("POST", `/v1/workspaces/${personal}/enrollments`, { name: "home" }));
    assert.equal((await enroll(h, station, existing.token)).status, 200);
    const issue = async (workspace?: string) => (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "box", workspace }))).token;
    const bound = await issue(ws);
    const inventory = await issue();
    assert.deepEqual(await enroll(h, station, bound, { join: true }), { status: 409, body: { error: "station_outside_org" } });
    assert.equal((await enroll(h, await stationKey(), await issue())).status, 200);
    for (const token of [bound, inventory]) assert.deepEqual(await enroll(h, await stationKey(), token), { status: 429, body: { error: "too_many_stations" } });
    assert.equal((await rows(h, "SELECT org FROM org_enrollments")).length, 2);
    assert.deepEqual(await rows(h, "SELECT workspace FROM enrollments"), []);
    await operator("PATCH", `/v1/admin/orgs/${org}`, { max_stations: 3 });
    assert.equal((await enroll(h, await stationKey(), bound)).status, 200);
    assert.equal((await enroll(h, await stationKey(), inventory)).status, 200);
  } finally {
    await h.close();
  }
});

test("new policy applies to existing keys, tickets, managed compute, credentials and Hub access", async () => {
  const issuer = "https://l4es.afk.surf";
  const h = await harness({ l4es: { respond: ({ url }) => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(url.endsWith("/oauth/token")
      ? { access_token: "example", token_type: "Bearer", scope: "wake sandboxes images", workspace_id: 21, workspace_name: "Compute" }
      : { issuer, authorization_endpoint: issuer + "/oauth/authorize", token_endpoint: issuer + "/oauth/token", revocation_endpoint: issuer + "/oauth/revoke", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] }),
  }) } });
  try {
    const { org, olga, operator, sub, mia } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "A");
    const root = `/v1/workspaces/${ws}`;
    const dir = await h.object("DIRECTORY", "primary");
    await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true });
    const key = await json(olga("POST", `${root}/provision-keys`, { name: "fleet" }));
    const call = withKey(h, key.key);
    assert.equal((await call("GET", "/v1/provision/verify")).status, 200);
    const begun = await json(olga("POST", root + "/l4es/connect"));
    const state = new URL(begun.authorize_url).searchParams.get("state");
    const ticket = await json(olga("POST", `${root}/enrollments`, { name: "box" }));
    await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: false });
    assert.deepEqual(await refused(call("GET", "/v1/provision/verify")), [403, "org_managed_stations_only"]);
    assert.deepEqual(await refused(call("POST", "/v1/provision/enrollments", { name: "box" })), [403, "org_managed_stations_only"]);
    assert.deepEqual(await enroll(h, await stationKey(), ticket.token), { status: 403, body: { error: "org_managed_stations_only" } });
    assert.deepEqual(await refused(olga("POST", root + "/l4es/connect")), [403, "org_managed_stations_only"]);
    assert.deepEqual(await refused(olga("POST", root + "/l4es/finish", { state, code: "test-code" })), [403, "org_managed_stations_only"]);
    const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
    await bucket.put("l4es/monoid-station.json", JSON.stringify({ file: `l4es/monoid-station-${"a".repeat(64)}.erofs.zst`, sha256: "a".repeat(64), verity: { root_hash: "b".repeat(64), salt: "c".repeat(64), data_blocks: 289100 } }));
    assert.deepEqual(await refused(olga("POST", root + "/serverless-stations", {})), [403, "org_managed_stations_only"]);
    assert.equal((await operator("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);
    const station = await stationKey();
    const made = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "managed", workspace: ws }));
    assert.equal((await enroll(h, station, made.token)).status, 200);
    await olga("POST", `${root}/members`, { emails: ["mia@example.test"] });
    await dir.hubTokenContextForUser(sub.mia, ws);
    await dir.hubTokenContextForStation(station.id);
    await olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" });
    assert.deepEqual(await refused(mia("POST", `${root}/credential`, { device: "ab".repeat(32) })), [403, "forbidden"]);
    const pk_sha256 = "b".repeat(64);
    assert.deepEqual(await refused(mia("POST", "/v1/hub/token", { workspace: ws, pk_sha256 })), [403, "forbidden"]);
    await operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" });
    assert.deepEqual(await refused(olga("POST", "/v1/hub/token", { workspace: ws, pk_sha256 })), [403, "forbidden"]);
    const body = JSON.stringify({ pk_sha256 });
    const signature = await station.sign(`stillfail-station-hub-token-v1:${h.origin}:${station.id}:${h.now()}:${createHash("sha256").update(body).digest("hex")}`);
    const headers = { "content-type": "application/json", "x-stillfail-station": station.id, "x-stillfail-ts": String(h.now()), "x-stillfail-signature": signature };
    assert.deepEqual(await refused(h.fetch("/v1/stations/hub/token", { method: "POST", headers, body })), [403, "hub_not_enabled"]);
  } finally {
    await h.close();
  }
});

test("adoption checks both pools in preview and on commit, without disclosing a personal workspace id", async () => {
  const h = await harness();
  try {
    const { org, olga, operator } = await orgSetUp(h, { max_stations: 1, max_rigs: 1 });
    await orgWorkspace(olga, org, "A");
    await orgWorkspace(olga, org, "B");
    // Neither organization workspace counts against the two personal workspaces.
    const personal = async (name: string) => {
      const made = await olga("POST", "/v1/workspaces", { name });
      assert.equal(made.status, 200);
      return (await json(made)).id;
    };
    const workspace = await personal("Home");
    const peer = await personal("Peer");
    const add = async (ws: string, rig: boolean, station?: Awaited<ReturnType<typeof stationKey>>) => {
      const key = station ?? await stationKey();
      const ticket = await json(olga("POST", `/v1/workspaces/${ws}${rig ? "/rigs" : ""}/enrollments`, { name: "box" }));
      assert.equal((await enroll(h, key, ticket.token, { rig, join: !!station })).status, 200);
      return key;
    };
    const shared = await add(workspace, false);
    await add(peer, false, shared);
    await add(workspace, false);
    await add(workspace, true);
    await add(workspace, true);
    const adopt = (dry_run: boolean) => olga("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace, dry_run });
    for (const dry of [true, false]) assert.deepEqual(await refused(adopt(dry)), [429, "too_many_stations"]);
    await operator("PATCH", `/v1/admin/orgs/${org}`, { max_stations: 2 });
    for (const dry of [true, false]) assert.deepEqual(await refused(adopt(dry)), [429, "too_many_rigs"]);
    await operator("PATCH", `/v1/admin/orgs/${org}`, { max_rigs: 2 });
    const preview = await json(adopt(true));
    const warning = preview.shared_stations[0].multi_workspace_warning;
    assert.equal(warning.shared_count, 2);
    assert.equal(warning.workspaces.find((w: any) => w.name === "Peer").id, undefined);
    assert.equal((await json(adopt(false))).adopted, true);
  } finally {
    await h.close();
  }
});

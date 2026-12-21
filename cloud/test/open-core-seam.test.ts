import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";
import { enroll, json, stationKey } from "./org-fixture.ts";

test("the core Worker and Directory serve personal workspaces without organization storage", async () => {
  const h = await harness({ openCore: true });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const tables = () => dir.sqlRows("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'org%'");
    assert.deepEqual(await tables(), []);
    for (const [table, column] of [["workspaces", "org"], ["station_members", "access"], ["members", "source"]]) {
      const columns = await dir.sqlRows(`PRAGMA table_info(${table})`);
      assert.ok(columns.length && !columns.some((c: { name: string }) => c.name === column));
    }

    const tokens = await h.login("alice");
    const owner = h.as(tokens);
    const admin = h.as(tokens, "admin");
    const member = h.as(await h.login("bob"));
    const { id } = await json(owner("POST", "/v1/workspaces", { name: "Home" }));
    const path = `/v1/workspaces/${id}`;
    const me = await json(owner("GET", "/v1/me"));
    assert.equal(me.workspaces[0].id, id);
    assert.ok(!("org" in me.workspaces[0]));
    const invite = await json(owner("POST", path + "/invitations", { role: "member", email: "bob@example.test" }));
    await json(member("POST", "/v1/invitations/accept", { token: invite.token }));
    const bob = (await json(member("GET", "/v1/me"))).user.sub;
    await json(owner("PATCH", path + "/members/" + bob, { role: "admin" }));
    await json(owner("DELETE", path + "/members/" + bob));
    assert.deepEqual(await json(member("DELETE", "/v1/me")), { deleted: true });

    const station = await stationKey();
    const rig = await stationKey();
    const token = await json(owner("POST", path + "/enrollments", { name: "box" }));
    assert.equal((await enroll(h, station, token.token)).status, 200);
    await json(owner("PATCH", path + "/stations/" + station.id, { name: "home" }));
    const task = await json(owner("POST", path + "/rigs/enrollments", { name: "tasks" }));
    assert.equal((await enroll(h, rig, task.token, { rig: true })).status, 200);
    const state = JSON.parse(await dir.stationState(station.id));
    assert.equal(state.workspace, id);
    assert.equal(state.name, "home");
    assert.equal(state.rigs[0].id, rig.id);
    assert.ok(!("org" in state));
    await json(admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" }));
    await dir.adminSetWorkspaceHub(id, true);
    assert.deepEqual((await dir.hubTokenContextForUser(me.user.sub, id)).workspaces, [id]);
    assert.deepEqual((await dir.hubTokenContextForStation(station.id)).workspaces, [id]);
    const listed = await json(admin("GET", "/v1/admin/workspaces"));
    assert.equal(listed.workspaces[0].rigs[0].id, rig.id);
    await json(owner("DELETE", path + "/stations/" + rig.id));
    await json(owner("DELETE", path + "/stations/" + station.id));
    assert.equal(await dir.stationState(station.id), null);
    const genesis = await signer("alice").genesis(id);
    await json(owner("POST", path + "/lock", { entries: [genesis] }));
    assert.equal((await json(owner("GET", path + "/lock"))).head.seq, 0);

    assert.equal((await owner("GET", "/v1/orgs")).status, 404);
    assert.equal((await owner("POST", "/v1/orgs/support/exchange", {})).status, 404);
    assert.equal((await admin("GET", "/v1/admin/orgs")).status, 404);
    const verify = await h.fetch("/v1/provision/verify", { headers: { authorization: "Bearer sfopk_" + "a".repeat(43) } });
    assert.equal(verify.status, 401);
    await h.settled();
    assert.deepEqual(await tables(), []);
  } finally {
    await h.close();
  }
});

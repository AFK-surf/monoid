import assert from "node:assert/strict";
import test from "node:test";
import { stationCaps } from "../src/station-caps.ts";
import { harness } from "./harness.ts";
import { enroll, json, refused, orgSetUp, orgWorkspace, rows, stationKey, type Harness, type StationKey } from "./org-fixture.ts";

test("station capabilities are bounded and allowlisted", () => {
  assert.equal(stationCaps("other, org-oneway,org-oneway"), "org-oneway");
  for (const bad of [undefined, 1, ["org-oneway", false], "org-oneway," + "文".repeat(82), "other-org-oneway"]) assert.equal(stationCaps(bad), "");
});

async function dial(h: Harness, key: StationKey, caps?: string) {
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", { headers: {
    upgrade: "websocket", "x-stillfail-station": key.id, "x-stillfail-ts": String(ts),
    "x-stillfail-signature": await key.sign(`stillfail-station-connect-v1:${h.origin}:${key.id}:${ts}`),
    ...(caps ? { "x-stillfail-caps": caps } : {}),
  } });
  return response;
}

async function connect(h: Harness, key: StationKey, caps?: string) {
  const response = await dial(h, key, caps);
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data !== "pong") frames.push(JSON.parse(event.data as string));
  });
  ws.accept();
  return async () => {
    await h.settled();
    await h.heard(ws);
    const state = frames.splice(0).filter((f) => f.type === "state").at(-1);
    assert.ok(state, "expected a new state frame");
    return state;
  };
}

for (const where of ["objects", "primary"]) test(`one-way memberships follow the current socket, policy and suspension (${where})`, async () => {
  const h = await harness();
  try {
    assert.equal((await h.fetch("/__test/sockets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ where }) })).status, 200);
    const { org, olga, operator } = await orgSetUp(h);
    const home = await orgWorkspace(olga, org, "Home");
    const consumer = await orgWorkspace(olga, org, "Consumer");
    const token = async (name: string, workspace: string) => (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name, workspace }))).token;
    const target = await stationKey();
    const peer = await stationKey();
    assert.equal((await enroll(h, target, await token("target", home), { caps: ["org-oneway"] })).status, 200);
    assert.equal((await enroll(h, peer, await token("peer", consumer))).status, 200);
    const stored = async () => (await rows(h, "SELECT caps FROM station_caps WHERE station = ?", target.id))[0]?.caps;
    assert.equal(await stored(), "org-oneway");
    assert.equal((await enroll(h, target, await token("target", home), { join: true, caps: "unknown, org-oneway" })).status, 200);
    assert.equal(await stored(), "org-oneway");
    const warm = await connect(h, target, "org-oneway");
    await warm();
    assert.equal((await enroll(h, target, await token("target", home), { join: true })).status, 200);
    assert.equal(await stored(), "");
    await (await connect(h, target, "org-oneway"))();
    assert.equal(await stored(), "org-oneway");
    const binding = { workspace: consumer, access: "oneway", caps: ["tasks", "devices"] };
    const bound = await json(olga("PUT", `/v1/orgs/${org}/stations/${target.id}/bindings`, { bindings: [{ workspace: home, access: "full" }, binding] }));
    assert.equal(bound.org_capable, true);
    const old = await connect(h, target);
    assert.deepEqual((await old()).workspaces, []);
    assert.equal(await stored(), "");
    const readPeer = await connect(h, peer);
    const first = await readPeer();
    assert.equal(first.rigs, undefined);
    const workspace = () => json(olga("GET", `/v1/workspaces/${consumer}`));
    assert.equal((await workspace()).rigs, undefined);
    const personal = await json(olga("POST", "/v1/workspaces", { name: "Mine" }));
    const mine = await json(olga("GET", `/v1/workspaces/${personal.id}`));
    assert.equal(mine.org, undefined);
    assert.equal(mine.rigs, undefined);
    assert.deepEqual(first.peers.map((p: any) => p.id), [peer.id]);
    const capable = await connect(h, target, "org-oneway");
    const now = await capable();
    assert.equal(now.org.managed, true);
    assert.equal(now.org.id, org);
    assert.deepEqual(now.org.workspaces, [consumer, home].sort());
    assert.equal(now.org.allow_external_xshare, false);
    assert.equal(now.workspace, home);
    assert.deepEqual(now.workspaces.map(({ workspace, access, caps }: any) => ({ workspace, access, caps })), [binding]);
    assert.deepEqual((await readPeer()).rigs, [{ id: target.id, name: "target", owner: "org:" + org, owner_email: "", owner_name: "Acme Corp", version: "0.9.0", managed: "org", caps: binding.caps }]);
    const view = await workspace();
    assert.deepEqual(view.org, { id: org, name: "Acme Corp" });
    assert.equal(view.rigs.length, 1);
    assert.deepEqual([view.rigs[0].id, view.rigs[0].managed, view.rigs[0].caps, view.rigs[0].owner], [target.id, "org", binding.caps, "org:" + org]);
    const legacy = await connect(h, target);
    assert.deepEqual((await legacy()).workspaces, []);
    assert.equal(await stored(), "");
    assert.equal((await readPeer()).rigs, undefined);
    const current = await connect(h, target, "org-oneway");
    await current();
    await readPeer();
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_external_xshare: true })).status, 200);
    assert.equal((await current()).org.allow_external_xshare, true);
    assert.equal((await operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" })).status, 200);
    const suspended = await current();
    assert.equal(suspended.org.managed, true);
    assert.deepEqual(suspended.workspaces, []);
    assert.equal((await workspace()).rigs, undefined);
    assert.equal((await readPeer()).rigs, undefined);
    assert.equal((await operator("PATCH", `/v1/admin/orgs/${org}`, { status: "active" })).status, 200);
    assert.equal((await current()).workspaces.length, 1);
    assert.equal((await olga("PUT", `/v1/orgs/${org}/stations/${target.id}/bindings`, { bindings: [binding] })).status, 200);
    assert.equal((await current()).access, "oneway");
    assert.equal((await operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" })).status, 200);
    const empty = await current();
    assert.equal(empty.org.managed, true);
    assert.equal(empty.workspace, "");
    assert.equal(empty.access, undefined);
    assert.deepEqual(empty.peers, []);
    assert.equal((await operator("PATCH", `/v1/admin/orgs/${org}`, { status: "active" })).status, 200);
    assert.equal((await current()).access, "oneway");
    assert.equal((await olga("DELETE", `/v1/orgs/${org}/stations/${target.id}/bindings/${consumer}`)).status, 200);
    assert.equal((await current()).workspace, "");
    assert.equal((await dial(h, target)).status, 404);
    assert.equal(await stored(), "");
    const inventory = await connect(h, target, "org-oneway");
    assert.equal((await inventory()).org.managed, true);
    assert.equal((await enroll(h, target, await token("target", home))).status, 200);
    assert.equal(await stored(), "");
    const restored = await connect(h, target, "org-oneway");
    assert.equal((await restored()).workspace, home);
    assert.equal(await stored(), "org-oneway");
    assert.equal((await olga("PUT", `/v1/orgs/${org}/stations/${target.id}/bindings`, { bindings: [binding] })).status, 200);
    assert.equal((await restored()).access, "oneway");
    const refused = await dial(h, target);
    assert.equal(refused.status, 404);
    assert.ok(!refused.webSocket);
    assert.deepEqual(await refused.json(), { error: "station_removed" });
    await h.settled();
    assert.equal(await stored(), "");
    assert.deepEqual(await rows(h, "SELECT * FROM live WHERE kind = 'station' AND key = ?", target.id), []);
    assert.equal((await readPeer()).rigs, undefined);
  } finally {
    await h.close();
  }
});

test("consumer devices receive one-way rig changes and organization renames", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const home = await orgWorkspace(olga, org, "Home");
    const consumer = await orgWorkspace(olga, org, "Consumer");
    const target = await stationKey();
    const { token } = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "target", workspace: home }));
    assert.equal((await enroll(h, target, token, { caps: ["org-oneway"] })).status, 200);
    const bindings = [{ workspace: home, access: "full" }, { workspace: consumer, access: "oneway", caps: ["tasks"] }];
    assert.equal((await olga("PUT", `/v1/orgs/${org}/stations/${target.id}/bindings`, { bindings })).status, 200);
    assert.deepEqual(await refused(olga("PATCH", `/v1/workspaces/${consumer}/stations/${target.id}`, { name: "changed" })), [403, "org_managed_stations_only"]);
    await json(olga("GET", `/v1/workspaces/${consumer}`));
    const device = await h.login("olga");
    const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${device.access_token}` } });
    const ws = response.webSocket!;
    ws.accept();
    const events: any[] = [];
    ws.addEventListener("message", (e) => {
      if (e.data !== "pong") events.push(JSON.parse(e.data as string));
    });
    const take = async () => {
      await h.settled();
      await h.heard(ws);
      return events.splice(0).find(e => e.type === "workspace" && e.id === consumer);
    };
    await (await connect(h, target))();
    assert.deepEqual((await take()).gone.rigs, [target.id]);
    await (await connect(h, target, "org-oneway"))();
    assert.equal((await take()).put.rigs[0].id, target.id);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { name: "Acme Engineering" })).status, 200);
    const renamed = await take();
    assert.deepEqual(renamed.set.org, { id: org, name: "Acme Engineering" });
    assert.equal(renamed.put.rigs[0].owner_name, "Acme Engineering");
  } finally {
    await h.close();
  }
});

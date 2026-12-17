// An org's one-click offboarding (src/directory/orgs.ts `offboardMember`): one person out of every workspace of the
// org at once, their credentials there revoked and their rigs there gone, their account and every workspace outside
// the org left as they are; and an email added to the org made its member at its first sign-in.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { enroll, json, orgSetUp, orgWorkspace, refused, rows, stationKey } from "./org-fixture.ts";

test("offboarding takes a person out of every workspace of the org at once, and nothing outside it", async () => {
  const h = await harness();
  try {
    const { operator, org, sub, olga, adam, mia, gus } = await orgSetUp(h);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true })).status, 200);
    const a = await orgWorkspace(olga, org, "A");
    const b = await orgWorkspace(adam, org, "B");
    const c = await orgWorkspace(olga, org, "C");
    // mia: a member of A, an admin of B, invited to C by email, with a rig of her own in A.
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["mia@example.test"] })).status, 200);
    assert.equal((await adam("POST", `/v1/workspaces/${b}/members`, { emails: ["mia@example.test"], role: "admin" })).status, 200);
    await olga("POST", `/v1/workspaces/${c}/invitations`, { email: "mia@example.test" });
    const miaRig = await stationKey();
    const rigToken = (await json(mia("POST", `/v1/workspaces/${a}/rigs/enrollments`, { name: "mia-laptop" }))).token as string;
    assert.equal((await enroll(h, miaRig, rigToken, { rig: true })).status, 200);
    assert.deepEqual(await rows(h, "SELECT rig, enrolled_by FROM station_members WHERE workspace = ? AND station = ?", a, miaRig.id), [{ rig: 1, enrolled_by: sub.mia }]);

    // Her own workspace of no org, with her own rig and gus in it.
    const personal = (await json(mia("POST", "/v1/workspaces", { name: "Mia's" }))).id as string;
    assert.equal((await mia("POST", `/v1/workspaces/${personal}/members`, { emails: ["gus@example.test"] })).status, 200);
    const personalRig = await stationKey();
    const personalToken = (await json(mia("POST", `/v1/workspaces/${personal}/rigs/enrollments`, { name: "mia-desk" }))).token as string;
    assert.equal((await enroll(h, personalRig, personalToken, { rig: true })).status, 200);
    // Another org's workspace she is in.
    const other = (await json(operator("POST", "/v1/admin/orgs", { name: "Other", owner_email: "gus@example.test", max_seats: 5, max_workspaces: 5, max_stations: 5, max_rigs: 5 }))).id as string;
    assert.equal((await gus("POST", `/v1/orgs/${other}/members`, { emails: ["mia@example.test"] })).status, 200);
    const theirs = await orgWorkspace(gus, other, "Theirs");
    assert.equal((await gus("POST", `/v1/workspaces/${theirs}/members`, { emails: ["mia@example.test"] })).status, 200);
    await h.settled();

    // Who may: managers; an owner only by an owner; never the last owner; a mode as said.
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/members/${sub.adam}/offboard`, {})), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("POST", `/v1/orgs/${org}/members/${sub.olga}/offboard`, {})), [403, "forbidden"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/members/${sub.olga}/offboard`, {})), [409, "last_org_owner"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/members/${sub.mia}/offboard`, { mode: "later" })), [400, "invalid_mode"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/members/${sub.gus}/offboard`, {})), [404, "member_not_found"]);

    const done = await json(adam("POST", `/v1/orgs/${org}/members/${sub.mia}/offboard`, {}));
    assert.deepEqual({ ...done, workspaces: [...done.workspaces].sort() }, { sub: sub.mia, mode: "remove", workspaces: [a, b, c].sort() });

    // Out of the org and each of its workspaces: memberships, invitations, her rig; each workspace revoking her.
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_members WHERE org = ? AND sub = ?", org, sub.mia), [{ n: 0 }]);
    assert.deepEqual(await rows(h, "SELECT workspace FROM members WHERE sub = ? ORDER BY workspace", sub.mia), [personal, theirs].sort().map((workspace) => ({ workspace })));
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM invitations WHERE workspace = ? AND email = ?", c, "mia@example.test"), [{ n: 0 }]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM station_members WHERE station = ?", miaRig.id), [{ n: 0 }]);
    assert.deepEqual(await rows(h, "SELECT workspace FROM revocations WHERE kind = 'sub' AND id = ? ORDER BY workspace", sub.mia), [a, b, c].sort().map((workspace) => ({ workspace })));
    assert.deepEqual(await refused(mia("GET", `/v1/workspaces/${a}`)), [404, "workspace_not_found"]);
    assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}`)), [404, "org_not_found"]);

    // Her account, her own workspace and rig, and the other org, as they were.
    assert.equal((await json(mia("GET", "/v1/me"))).user.sub, sub.mia);
    assert.deepEqual(await rows(h, "SELECT role FROM members WHERE workspace = ? AND sub = ?", personal, sub.mia), [{ role: "owner" }]);
    assert.deepEqual(await rows(h, "SELECT workspace, rig FROM station_members WHERE station = ?", personalRig.id), [{ workspace: personal, rig: 1 }]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM revocations WHERE workspace IN (?, ?) AND id = ?", personal, theirs, sub.mia), [{ n: 0 }]);
    assert.deepEqual(await rows(h, "SELECT status FROM org_members WHERE org = ? AND sub = ?", other, sub.mia), [{ status: "active" }]);
    assert.equal((await mia("GET", `/v1/workspaces/${theirs}`)).status, 200);
  } finally {
    await h.close();
  }
});

test("offboarding by suspension keeps the person on the org's list, suspended, out of its workspaces", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const a = await orgWorkspace(olga, org, "A");
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["adam@example.test"], role: "admin" })).status, 200);
    assert.deepEqual(await json(olga("POST", `/v1/orgs/${org}/members/${sub.adam}/offboard`, { mode: "suspend" })), { sub: sub.adam, mode: "suspend", workspaces: [a] });
    assert.deepEqual(await rows(h, "SELECT role, status FROM org_members WHERE org = ? AND sub = ?", org, sub.adam), [{ role: "admin", status: "suspended" }]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM members WHERE workspace = ? AND sub = ?", a, sub.adam), [{ n: 0 }]);
    // Suspended, they manage nothing; let back, they manage again (their workspaces are given back by hand).
    assert.deepEqual(await refused(adam("GET", `/v1/orgs/${org}/members`)), [404, "org_not_found"]);
    const listed = (await json(olga("GET", `/v1/orgs/${org}/members`))).members.find((m: any) => m.sub === sub.adam);
    assert.equal(listed.status, "suspended");
    assert.equal((await olga("PATCH", `/v1/orgs/${org}/members/${sub.adam}`, { status: "active" })).status, 200);
    assert.equal((await adam("GET", `/v1/orgs/${org}/members`)).status, 200);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM members WHERE workspace = ? AND sub = ?", a, sub.adam), [{ n: 0 }]);
  } finally {
    await h.close();
  }
});

test("an email added to the org becomes its member at its first sign-in, in the workspaces it was added to", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const a = await orgWorkspace(olga, org, "A");
    const added = await json(olga("POST", `/v1/orgs/${org}/members`, { emails: ["Newbie@Example.test"], role: "auditor", workspaces: [{ id: a, role: "member" }] }));
    assert.deepEqual(added, { joined: [], added: ["newbie@example.test"], already: [] });
    assert.deepEqual(await rows(h, "SELECT role FROM org_added WHERE org = ? AND email = ?", org, "newbie@example.test"), [{ role: "auditor" }]);
    const pending = (await json(olga("GET", `/v1/orgs/${org}/members`))).members.find((m: any) => m.email === "newbie@example.test");
    assert.deepEqual([pending.sub, pending.status, pending.workspaces.map((w: any) => w.id)], [null, "pending", [a]]);

    const newbie = h.as(await h.login("newbie"));
    const me = await json(newbie("GET", "/v1/me"));
    assert.deepEqual(await rows(h, "SELECT role, status FROM org_members WHERE org = ? AND sub = ?", org, me.user.sub), [{ role: "auditor", status: "active" }]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_added WHERE email = ?", "newbie@example.test"), [{ n: 0 }]);
    assert.deepEqual(me.workspaces.map((w: any) => [w.id, w.role, w.org?.id]), [[a, "member", org]]);
    assert.equal((await json(newbie("GET", "/v1/orgs"))).orgs[0].role, "auditor");
    assert.equal((await newbie("GET", `/v1/orgs/${org}/members`)).status, 200);
  } finally {
    await h.close();
  }
});

test("a pending owner can only be withdrawn by an owner, across this org alone", async () => {
  const h = await harness();
  try {
    const { org, olga, adam } = await orgSetUp(h);
    const root = `/v1/orgs/${org}`;
    const ws = await orgWorkspace(olga, org, "Team");
    const personal = (await json(olga("POST", "/v1/workspaces", { name: "Mine" }))).id;
    const email = "later@example.test";
    const path = `${root}/added/${encodeURIComponent(email)}`;
    assert.equal((await olga("POST", `${root}/members`, { emails: [email], role: "owner", workspaces: [{ id: ws }] })).status, 200);
    assert.equal((await olga("POST", `/v1/workspaces/${personal}/members`, { emails: [email] })).status, 200);
    assert.equal((await olga("POST", `/v1/workspaces/${ws}/invitations`, { email })).status, 200);
    assert.deepEqual(await refused(adam("POST", `${root}/members`, { emails: [email] })), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("DELETE", path)), [403, "forbidden"]);
    assert.equal((await olga("DELETE", path)).status, 200);
    assert.deepEqual(await rows(h, "SELECT workspace FROM added WHERE email = ?", email), [{ workspace: personal }]);
    for (const table of ["invitations", "added_mail_retries"]) assert.deepEqual(await rows(h, `SELECT workspace FROM ${table} WHERE workspace = ?`, ws), []);
    await h.settled();
    assert.equal((await json(olga("GET", `${root}/audit?action=org.member.pending_remove`))).events.length, 1);
    await h.login("later");
    assert.deepEqual(await rows(h, "SELECT sub FROM org_members WHERE org = ? AND role = 'owner'", org), await rows(h, "SELECT sub FROM users WHERE email = 'olga@example.test'"));
  } finally {
    await h.close();
  }
});

test("a suspended seat cannot be restored past the pool and a pending guest must still be admitted on sign-in", async () => {
  const h = await harness();
  try {
    const { org, olga, operator, sub } = await orgSetUp(h, { max_seats: 4 });
    const root = `/v1/orgs/${org}`;
    const path = `${root}/members/${sub.mia}`;
    assert.equal((await olga("PATCH", path, { status: "suspended" })).status, 200);
    assert.equal((await olga("POST", `${root}/members`, { emails: ["gus@example.test"] })).status, 200);
    assert.deepEqual(await refused(olga("PATCH", path, { status: "active" })), [429, "org_seats_full"]);
    assert.deepEqual(await rows(h, "SELECT status FROM org_members WHERE sub = ?", sub.mia), [{ status: "suspended" }]);
    await operator("PATCH", `/v1/admin/orgs/${org}`, { max_seats: 10 });
    const ws = await orgWorkspace(olga, org, "Team");
    await olga("PATCH", root, { allow_guests: true });
    assert.equal((await olga("POST", `/v1/workspaces/${ws}/members`, { emails: ["later@example.test"] })).status, 200);
    await olga("PATCH", root, { allow_guests: false });
    await h.login("later");
    assert.deepEqual(await rows(h, "SELECT email FROM added WHERE workspace = ?", ws), [{ email: "later@example.test" }]);
    assert.equal((await rows(h, "SELECT sub FROM members WHERE workspace = ?", ws)).length, 1);
  } finally {
    await h.close();
  }
});

test("PATCH suspension revokes existing credentials in each org workspace and tells connected stations", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam } = await orgSetUp(h);
    const a = await orgWorkspace(olga, org, "A");
    const b = await orgWorkspace(adam, org, "B");
    await json(adam("POST", "/v1/workspaces", { name: "Personal" }));
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["adam@example.test"] })).status, 200);
    const key = await stationKey();
    const { token } = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "desk", workspace: a }));
    assert.equal((await enroll(h, key, token)).status, 200);
    const ts = h.now();
    const response = await h.fetch("/v1/stations/connect", { headers: {
      upgrade: "websocket", "x-stillfail-station": key.id, "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await key.sign(`stillfail-station-connect-v1:${h.origin}:${key.id}:${ts}`),
    } });
    assert.equal(response.status, 101);
    const ws = response.webSocket!;
    const frames: any[] = [];
    ws.addEventListener("message", (event) => {
      if (event.data !== "pong") frames.push(JSON.parse(event.data as string));
    });
    ws.accept();
    await h.heard(ws);
    const suspend = () => olga("PATCH", `/v1/orgs/${org}/members/${sub.adam}`, { status: "suspended" });
    assert.equal((await suspend()).status, 200);
    await h.settled();
    await h.heard(ws);
    assert.deepEqual(await rows(h, "SELECT workspace FROM revocations WHERE kind = 'sub' AND id = ? ORDER BY workspace", sub.adam), [a, b].sort().map((workspace) => ({ workspace })));
    const revokes = () => frames.filter((f) => f.type === "revoke").map((f) => [f.workspace, f.kind, f.id]);
    assert.deepEqual(revokes(), [[a, "sub", sub.adam]]);
    assert.equal((await suspend()).status, 200);
    await h.settled();
    await h.heard(ws);
    assert.equal(revokes().length, 1);
  } finally {
    await h.close();
  }
});

test("PATCH suspension takes the member's rigs out of the org's workspaces and is answered once stations are told", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true })).status, 200);
    const a = await orgWorkspace(olga, org, "A");
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["mia@example.test"] })).status, 200);
    const miaRig = await stationKey();
    const rigToken = (await json(mia("POST", `/v1/workspaces/${a}/rigs/enrollments`, { name: "mia-laptop" }))).token as string;
    assert.equal((await enroll(h, miaRig, rigToken, { rig: true })).status, 200);
    // Her own workspace of no org, with her rig in it too: none of the org's.
    const personal = (await json(mia("POST", "/v1/workspaces", { name: "Mia's" }))).id as string;
    const personalToken = (await json(mia("POST", `/v1/workspaces/${personal}/rigs/enrollments`, { name: "mia-laptop" }))).token as string;
    assert.equal((await enroll(h, miaRig, personalToken, { rig: true, join: true })).status, 200);
    const key = await stationKey();
    const { token } = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "desk", workspace: a }));
    assert.equal((await enroll(h, key, token)).status, 200);
    const ts = h.now();
    const response = await h.fetch("/v1/stations/connect", { headers: {
      upgrade: "websocket", "x-stillfail-station": key.id, "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await key.sign(`stillfail-station-connect-v1:${h.origin}:${key.id}:${ts}`),
    } });
    assert.equal(response.status, 101);
    const ws = response.webSocket!;
    const frames: any[] = [];
    ws.addEventListener("message", (event) => {
      if (event.data !== "pong") frames.push(JSON.parse(event.data as string));
    });
    ws.accept();
    await h.settled();
    await h.heard(ws);
    assert.deepEqual(await rows(h, "SELECT workspace FROM station_members WHERE station = ? ORDER BY workspace", miaRig.id), [a, personal].sort().map((workspace) => ({ workspace })));

    assert.equal((await olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" })).status, 200);
    // (answered only once the station holds the revocation: no h.settled() before reading it)
    await h.heard(ws);
    assert.deepEqual(frames.filter((f) => f.type === "revoke").map((f) => [f.workspace, f.kind, f.id]), [[a, "sub", sub.mia]]);
    assert.deepEqual(await rows(h, "SELECT workspace FROM station_members WHERE station = ?", miaRig.id), [{ workspace: personal }]);
    assert.deepEqual(await rows(h, "SELECT workspace FROM revocations WHERE kind = 'sub' AND id = ?", sub.mia), [{ workspace: a }]);
    assert.deepEqual(await rows(h, "SELECT status FROM org_members WHERE org = ? AND sub = ?", org, sub.mia), [{ status: "suspended" }]);
    // Still on the workspace's member list (suspension is not offboarding), her credentials there refused.
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM members WHERE workspace = ? AND sub = ?", a, sub.mia), [{ n: 1 }]);
  } finally {
    await h.close();
  }
});

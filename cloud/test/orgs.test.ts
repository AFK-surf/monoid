// Enterprise orgs (src/directory/orgs.ts, src/org-api.ts): the operator makes one, its roles read and change what
// they may, its people are counted once across its workspaces, its workspaces are made, adopted and entered by
// break-glass, trust the cloud (no lock, no last-owner deadlock), and keep its guardrails.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";
import { json, orgSetUp, orgWorkspace, refused, rows } from "./org-fixture.ts";
import type { AccountEvent } from "../src/types.ts";

test("the operator makes, lists, reads, changes, suspends and resumes an org; nobody else does", async () => {
  const h = await harness();
  try {
    const { operator, org, olga, gus, sub } = await orgSetUp(h);
    // Only the console's host and its operator: on the API's host, or as anyone else, there is no such route.
    assert.equal((await gus("POST", "/v1/admin/orgs", { name: "x", owner_email: "gus@example.test", max_seats: 1, max_workspaces: 1, max_stations: 1, max_rigs: 1 })).status, 404);
    assert.equal((await h.as(await h.login("gus"), "admin")("GET", "/v1/admin/orgs")).status, 404);
    // What is given is checked.
    assert.deepEqual(await refused(operator("POST", "/v1/admin/orgs", { name: "No pool", owner_email: "olga@example.test" })), [400, "invalid_limits"]);
    assert.deepEqual(await refused(operator("POST", "/v1/admin/orgs", { name: "No owner", max_seats: 1, max_workspaces: 1, max_stations: 1, max_rigs: 1 })), [400, "invalid_email"]);

    const listed = (await json(operator("GET", "/v1/admin/orgs"))).orgs;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, org);
    assert.deepEqual(listed[0].max, { seats: 20, workspaces: 10, stations: 10, rigs: 10 });
    // Its people counted once each (olga, adam, aud, mia), its defaults guarded.
    assert.deepEqual(listed[0].used, { seats: 4, workspaces: 0, stations: 0, rigs: 0 });
    assert.deepEqual([listed[0].allow_guests, listed[0].allow_byod_station, listed[0].allow_member_create_ws, listed[0].hub_default], [false, false, false, true]);
    const one = await json(operator("GET", `/v1/admin/orgs/${org}`));
    assert.deepEqual(one.owners, [{ sub: sub.olga, email: "olga@example.test" }]);

    // An owner by email before they sign in: an org member from their first sign-in.
    const made = await json(operator("POST", "/v1/admin/orgs", { name: "Later Inc", owner_email: "lin@example.com", max_seats: 5, max_workspaces: 1, max_stations: 1, max_rigs: 1 }));
    assert.deepEqual((await json(operator("GET", `/v1/admin/orgs/${made.id}`))).owners, [{ sub: null, email: "lin@example.com" }]);

    const ws = await orgWorkspace(olga, org, "Engineering");
    // Suspended: its writes and its workspaces' credentials are refused, its reads go on.
    const suspended = await json(operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended", max_seats: 30 }));
    assert.equal(suspended.status, "suspended");
    assert.equal(suspended.max.seats, 30);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "More" })), [403, "org_suspended"]);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/credential`, { device: "ab".repeat(32) })), [403, "org_suspended"]);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/members`, { emails: ["adam@example.test"] })), [403, "org_suspended"]);
    assert.equal((await olga("GET", `/v1/orgs/${org}`)).status, 200);
    // (the console's POST does as its PATCH)
    assert.equal((await json(operator("POST", `/v1/admin/orgs/${org}`, { status: "active" }))).status, "active");
    assert.equal((await olga("POST", `/v1/workspaces/${ws}/credential`, { device: "ab".repeat(32) })).status, 200);
    assert.deepEqual(await refused(operator("PATCH", `/v1/admin/orgs/${org}`, { status: "gone" })), [400, "invalid_status"]);

    // The operator's record names each change.
    const audit = (await json(operator("GET", "/v1/admin/audit"))).entries ?? (await json(operator("GET", "/v1/admin/audit")));
    const actions = JSON.stringify(audit);
    assert.match(actions, /org\.create/);
    assert.match(actions, /org\.update/);
  } finally {
    await h.close();
  }
});

test("an org's roles: owners change it, admins manage, auditors read, members see their org alone, others nothing", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, aud, mia, gus } = await orgSetUp(h);
    // Reading.
    for (const who of [olga, adam, aud]) {
      const view = await json(who("GET", `/v1/orgs/${org}`));
      assert.equal(view.name, "Acme Corp");
      assert.ok(view.used);
      for (const list of ["workspaces", "members", "stations", "provision-keys", "audit"]) assert.equal((await who("GET", `/v1/orgs/${org}/${list}`)).status, 200, list);
    }
    assert.deepEqual(await json(mia("GET", `/v1/orgs/${org}`)), { id: org, name: "Acme Corp", status: "active", role: "member", allow_member_create_ws: false });
    for (const list of ["workspaces", "members", "stations", "audit"]) assert.deepEqual(await refused(mia("GET", `/v1/orgs/${org}/${list}`)), [403, "forbidden"], list);
    assert.deepEqual(await refused(gus("GET", `/v1/orgs/${org}`)), [404, "org_not_found"]);
    assert.deepEqual((await json(mia("GET", "/v1/orgs"))).orgs, [{ id: org, name: "Acme Corp", status: "active", role: "member" }]);
    assert.deepEqual((await json(gus("GET", "/v1/orgs"))).orgs, []);

    // Writing: an auditor nothing, an admin its workspaces and people, its owners its settings.
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/workspaces`, { name: "x" })), [403, "forbidden"]);
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/members`, { emails: ["x@example.test"] })), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("PATCH", `/v1/orgs/${org}`, { allow_guests: true })), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("POST", `/v1/orgs/${org}/members`, { emails: ["x@example.test"], role: "owner" })), [403, "forbidden"]);
    assert.deepEqual(await refused(adam("PATCH", `/v1/orgs/${org}/members/${sub.olga}`, { role: "member" })), [403, "forbidden"]);
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/workspaces`, { name: "Mine" })), [403, "forbidden"]);
    assert.equal((await json(olga("PATCH", `/v1/orgs/${org}`, { allow_member_create_ws: true, name: "Acme" }))).allow_member_create_ws, true);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}`, { allow_guests: "yes" })), [400, "invalid_request"]);
    // A member makes one where the org lets them, as its owner; never naming others as owners.
    const mine = await orgWorkspace(mia, org, "Mine");
    assert.equal((await json(mia("GET", `/v1/workspaces/${mine}`))).role, "owner");
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/workspaces`, { name: "x", owners: ["adam@example.test"] })), [403, "forbidden"]);

    // An org keeps an active owner; another owner made first, the first may step down.
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/members/${sub.olga}`, { role: "admin" })), [409, "last_org_owner"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/members/${sub.olga}`, { status: "suspended" })), [409, "last_org_owner"]);
    assert.equal((await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.adam}`, { role: "owner" }))).role, "owner");
    assert.equal((await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.olga}`, { role: "admin" }))).role, "admin");
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}`, { name: "x" })), [403, "forbidden"]);
    // A suspended member is no longer let in.
    assert.equal((await json(adam("PATCH", `/v1/orgs/${org}/members/${sub.aud}`, { status: "suspended" }))).status, "suspended");
    assert.deepEqual(await refused(aud("GET", `/v1/orgs/${org}`)), [404, "org_not_found"]);
  } finally {
    await h.close();
  }
});

test("an org's seats count each person once across its workspaces; its pool caps people, workspaces and each workspace's own limits", async () => {
  const h = await harness();
  try {
    const { org, olga, adam } = await orgSetUp(h, { max_seats: 6, max_workspaces: 2 });
    const a = await orgWorkspace(olga, org, "A");
    const b = await orgWorkspace(adam, org, "B", { owners: ["mia@example.test"], max_members: 2 });
    assert.deepEqual((await json(adam("GET", `/v1/orgs/${org}/workspaces`))).workspaces.map((w: any) => [w.name, w.members, w.max_members, w.owners.map((o: any) => o.email)]), [
      ["A", 1, null, ["olga@example.test"]],
      ["B", 1, 2, ["mia@example.test"]],
    ]);
    // The same people in both: still 4 seats.
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["mia@example.test", "adam@example.test"] })).status, 200);
    assert.equal((await adam("PUT", `/v1/orgs/${org}/workspaces/${b}/members`, { members: [{ email: "olga@example.test", role: "admin" }] })).status, 200);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}`))).used.seats, 4);
    // B holds two: its own limit, under the pool's.
    assert.deepEqual(await refused(adam("PUT", `/v1/orgs/${org}/workspaces/${b}/members`, { members: [{ email: "aud@example.test", role: "member" }] })), [429, "too_many_members"]);
    // Two people more fill the pool (an email not yet signed in counts as one); a third is refused anywhere.
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_guests: true })).status, 200);
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["new1@example.test", "new2@example.test"] })).status, 200);
    assert.equal((await json(olga("GET", `/v1/orgs/${org}`))).used.seats, 6);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${a}/members`, { emails: ["new3@example.test"] })), [429, "org_seats_full"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/members`, { emails: ["new3@example.test"] })), [429, "org_seats_full"]);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${a}/invitations`, { email: "new3@example.test" })), [429, "org_seats_full"]);
    // One already counted is no new seat.
    assert.equal((await olga("POST", `/v1/orgs/${org}/members`, { emails: ["new1@example.test"] })).status, 200);
    // Workspaces: two at most.
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "C" })), [429, "org_workspaces_full"]);
    // An org workspace's caps are the pool's, under its own sub-limits.
    const view = await json(olga("GET", "/v1/me"));
    assert.deepEqual(view.workspaces.find((w: any) => w.id === a).org, { id: org, name: "Acme Corp" });
  } finally {
    await h.close();
  }
});

test("an org's workspaces: renamed, limited, Hub as the org says, deleted; a personal workspace adopted by its owner who manages the org, never a locked one or another org's", async () => {
  const h = await harness();
  try {
    const { org, olga, adam, gus, mia } = await orgSetUp(h);
    const ws = await orgWorkspace(adam, org, "Ops");
    // Hub on by the org's default, its maker its owner, the org named in their list.
    assert.deepEqual(await rows(h, "SELECT org, hub_enabled FROM workspaces WHERE id = ?", ws), [{ org, hub_enabled: 1 }]);
    const updated = await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { name: "Operations", max_members: 3, hub_enabled: false }));
    assert.deepEqual([updated.name, updated.max_members, updated.hub_enabled], ["Operations", 3, false]);
    // (Hub's switch written with the rest of the change and its audit event, in one transaction)
    assert.deepEqual(await rows(h, "SELECT hub_enabled FROM workspaces WHERE id = ?", ws), [{ hub_enabled: null }]);
    assert.equal((await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { hub_enabled: true }))).hub_enabled, true);
    assert.deepEqual(await rows(h, "SELECT hub_enabled FROM workspaces WHERE id = ?", ws), [{ hub_enabled: 1 }]);
    await h.settled();
    const hubbed = (await json(olga("GET", `/v1/orgs/${org}/audit?action=org.workspace.update`))).events.map((e: any) => JSON.parse(e.detail).hub_enabled);
    assert.deepEqual(hubbed, [true, false]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { max_members: 0 })), [400, "invalid_limits"]);

    // Adoption: by one who manages the org and owns the workspace.
    const personal = (await json(olga("POST", "/v1/workspaces", { name: "Olga's" }))).id as string;
    assert.equal((await olga("POST", `/v1/workspaces/${personal}/members`, { emails: ["gus@example.test"] })).status, 200);
    assert.deepEqual(await refused(adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: personal })), [404, "workspace_not_found"]);
    assert.equal((await h.as(await h.login("alice"), "admin")("POST", `/v1/admin/workspaces/${personal}/limits`, { members: 10, stations: 3 })).status, 200);
    assert.equal((await olga("POST", `/v1/workspaces/${personal}/members`, { emails: ["adam@example.test", "later@example.test"] })).status, 200);
    assert.equal((await olga("POST", `/v1/workspaces/${personal}/invitations`, { email: "future@example.test" })).status, 200);
    assert.deepEqual(await refused(adam("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: personal })), [403, "workspace_owner_required"]);
    const preview = await json(olga("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: personal, dry_run: true }));
    assert.equal(preview.adopted, false);
    assert.deepEqual(preview.guests.map((g: any) => g.email).sort(), ["future@example.test", "gus@example.test", "later@example.test"]);
    assert.deepEqual(await rows(h, "SELECT org FROM workspaces WHERE id = ?", personal), [{ org: null }]);
    const adopted = await json(olga("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: personal }));
    assert.equal(adopted.adopted, true);
    assert.deepEqual(await rows(h, "SELECT org FROM workspaces WHERE id = ?", personal), [{ org }]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: personal })), [409, "already_in_org"]);

    // Another org's stays there.
    const operator = h.as(await h.login("alice"), "admin");
    const other = (await json(operator("POST", "/v1/admin/orgs", { name: "Other", owner_email: "gus@example.test", max_seats: 5, max_workspaces: 5, max_stations: 5, max_rigs: 5 }))).id as string;
    const theirs = await orgWorkspace(gus, other, "Theirs");
    assert.equal((await gus("PUT", `/v1/orgs/${other}/workspaces/${theirs}/members`, { members: [{ email: "gus@example.test", role: "owner" }] })).status, 200);
    assert.equal((await olga("POST", `/v1/orgs/${org}/members`, { emails: ["gus@example.test"], role: "admin" })).status, 200);
    assert.deepEqual(await refused(gus("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: theirs })), [409, "workspace_in_other_org"]);

    // A workspace in safe mode is unlocked by its owner first.
    const locked = (await json(mia("POST", "/v1/workspaces", { name: "Locked" }))).id as string;
    const miaSub = (await json(mia("GET", "/v1/me"))).user.sub as string;
    const owner = signer(miaSub);
    const genesis = await owner.genesis(locked);
    assert.equal((await mia("POST", `/v1/workspaces/${locked}/lock`, { entries: [genesis] })).status, 200);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}/members/${miaSub}`, { role: "admin" })).status, 200);
    assert.deepEqual(await refused(mia("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: locked })), [409, "locked_workspace_must_unlock_first"]);

    assert.equal((await mia("POST", `/v1/workspaces/${locked}/lock`, { entries: [await owner.entry(locked, genesis, "disable", {})] })).status, 200);
    assert.equal((await mia("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: locked })).status, 200);

    // Deleted by an org manager, its members told.
    assert.equal((await adam("DELETE", `/v1/orgs/${org}/workspaces/${ws}`)).status, 200);
    assert.deepEqual(await rows(h, "SELECT id FROM workspaces WHERE id = ?", ws), []);
    assert.deepEqual(await refused(adam("DELETE", `/v1/orgs/${org}/workspaces/${ws}`)), [404, "workspace_not_found"]);
  } finally {
    await h.close();
  }
});

test("break-glass: an org manager enters a workspace of the org as an admin only saying why, its owners told at once", async () => {
  const h = await harness();
  try {
    const { org, olga, adam, aud, mia } = await orgSetUp(h);
    const ws = await orgWorkspace(adam, org, "Team", { owners: ["mia@example.test"] });
    // Managing the org is not being in its workspaces.
    assert.deepEqual(await refused(adam("GET", `/v1/workspaces/${ws}`)), [404, "workspace_not_found"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/join-self`, {})), [400, "reason_required"]);
    assert.deepEqual(await refused(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/join-self`, { reason: "   " })), [400, "reason_required"]);
    assert.deepEqual(await refused(aud("POST", `/v1/orgs/${org}/workspaces/${ws}/join-self`, { reason: "audit" })), [403, "forbidden"]);

    const miaTokens = await h.login("mia");
    const events = await listen(h, miaTokens.access_token);
    assert.deepEqual(await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/join-self`, { reason: "incident #42" })), { workspace: ws, role: "admin" });
    assert.equal((await json(olga("GET", `/v1/workspaces/${ws}`))).role, "admin");
    const got = await events.take();
    const glass = got.find((e) => e.type === "break_glass") as Extract<AccountEvent, { type: "break_glass" }>;
    assert.deepEqual({ ...glass, by: "-" }, { type: "break_glass", org, workspace: ws, by: "-", reason: "incident #42" });
    assert.ok(got.some((e) => e.type === "workspace" && e.id === ws));
    events.ws.close();
    void mia;
  } finally {
    await h.close();
  }
});

test("an org's workspaces trust the cloud: no lock is begun there, and their last owner may go; personal ones keep both", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const ws = await orgWorkspace(mia, org, "Team", {}).catch(async () => {
      assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_member_create_ws: true })).status, 200);
      return orgWorkspace(mia, org, "Team");
    });
    assert.deepEqual(await refused(mia("POST", `/v1/workspaces/${ws}/lock`, { entries: [await signer(sub.mia).genesis(ws)] })), [409, "org_managed_no_lock"]);
    const personal = (await json(mia("POST", "/v1/workspaces", { name: "Mine" }))).id as string;
    assert.equal((await mia("POST", `/v1/workspaces/${personal}/lock`, { entries: [await signer(sub.mia).genesis(personal)] })).status, 200);

    // Its last owner leaves; the workspace stays, the org's to govern.
    assert.equal((await olga("POST", `/v1/workspaces/${ws}/members`, { emails: ["adam@example.test"] }).then((r) => r.status)), 404);
    assert.equal((await mia("POST", `/v1/workspaces/${ws}/members`, { emails: ["adam@example.test"] })).status, 200);
    assert.equal((await mia("DELETE", `/v1/workspaces/${ws}/members/${sub.mia}`)).status, 200);
    assert.deepEqual(await rows(h, "SELECT role FROM members WHERE workspace = ?", ws), [{ role: "member" }]);
    // A personal workspace keeps its last owner.
    assert.equal((await mia("POST", `/v1/workspaces/${personal}/members`, { emails: ["adam@example.test"] })).status, 200);
    assert.deepEqual(await refused(mia("DELETE", `/v1/workspaces/${personal}/members/${sub.mia}`)), [409, "last_owner"]);

    // An org's last active owner hands it over before their account goes.
    const solo = await orgWorkspace(olga, org, "Solo");
    assert.deepEqual(await refused(olga("DELETE", "/v1/me")), [409, "last_org_owner"]);
    // Another owner, and deleting the account that owns an org workspace alone is not refused: the workspace stays.
    assert.equal((await olga("PATCH", `/v1/orgs/${org}/members/${sub.adam}`, { role: "owner" })).status, 200);
    assert.equal((await olga("DELETE", "/v1/me")).status, 200);
    assert.deepEqual(await rows(h, "SELECT id FROM workspaces WHERE id = ?", solo), [{ id: solo }]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM members WHERE workspace = ?", solo), [{ n: 0 }]);
    assert.deepEqual(await rows(h, "SELECT COUNT(*) AS n FROM org_members WHERE sub = ?", sub.olga), [{ n: 0 }]);
  } finally {
    await h.close();
  }
});

test("an org's guardrails: no guests unless it lets them in, no stations of a workspace's own unless it lets them", async () => {
  const h = await harness();
  try {
    const { org, olga, gus } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Team");
    // A guest is refused however they would come in.
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] })), [403, "org_guests_disabled"]);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/invitations`, { email: "gus@example.test" })), [403, "org_guests_disabled"]);
    const link = await json(olga("POST", `/v1/workspaces/${ws}/invitations`, {}));
    assert.deepEqual(await refused(gus("POST", "/v1/invitations/accept", { token: link.token })), [403, "org_guests_disabled"]);
    // The org's people come in.
    assert.equal((await olga("POST", `/v1/workspaces/${ws}/members`, { emails: ["mia@example.test"] })).status, 200);
    // Let in, a guest comes in too.
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_guests: true })).status, 200);
    assert.equal((await gus("POST", "/v1/invitations/accept", { token: link.token })).status, 200);

    // A workspace's own stations, rigs and provisioning keys: the org's alone to enroll.
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/enrollments`, { name: "box" })), [403, "org_managed_stations_only"]);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/rigs/enrollments`, { name: "box" })), [403, "org_managed_stations_only"]);
    assert.deepEqual(await refused(olga("POST", `/v1/workspaces/${ws}/provision-keys`, { name: "fleet" })), [403, "org_managed_stations_only"]);
    assert.equal((await olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "box", workspace: ws })).status, 200);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true })).status, 200);
    assert.equal((await olga("POST", `/v1/workspaces/${ws}/enrollments`, { name: "box" })).status, 200);
    // A personal workspace keeps none of these.
    const personal = (await json(gus("POST", "/v1/workspaces", { name: "Gus's" }))).id as string;
    assert.equal((await gus("POST", `/v1/workspaces/${personal}/enrollments`, { name: "box" })).status, 200);
  } finally {
    await h.close();
  }
});

test("an org's readers are told which of its lists changed (AccountEvent org), and nobody else", async () => {
  const h = await harness();
  try {
    const { org, olga } = await orgSetUp(h);
    const audEvents = await listen(h, (await h.login("aud")).access_token);
    const miaEvents = await listen(h, (await h.login("mia")).access_token);
    const gusEvents = await listen(h, (await h.login("gus")).access_token);
    await orgWorkspace(olga, org, "Team");
    const org_ = (e: AccountEvent) => e.type === "org";
    assert.deepEqual((await audEvents.take()).filter(org_), [{ type: "org", id: org, lists: ["overview", "workspaces", "audit"] }]);
    assert.deepEqual((await miaEvents.take()).filter(org_), []);
    assert.deepEqual((await gusEvents.take()).filter(org_), []);
    for (const l of [audEvents, miaEvents, gusEvents]) l.ws.close();
  } finally {
    await h.close();
  }
});

const upgrade = (protocols: string) => ({ upgrade: "websocket", "sec-websocket-protocol": protocols });

/** A device's events socket; `take` returns what arrived since the last take (after h.heard). */
async function listen(h: Awaited<ReturnType<typeof harness>>, token: string) {
  const response = await h.fetch("/v1/events", { headers: upgrade(`stillfail-events, stillfail-token.${token}`) });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: AccountEvent[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || got.push(JSON.parse(event.data as string))));
  return {
    ws,
    async take(): Promise<AccountEvent[]> {
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

test("org managers use join-self for entry and cannot promote themselves by either batch operation", async () => {
  const h = await harness();
  try {
    const { org, olga, adam, aud, sub } = await orgSetUp(h);
    const root = `/v1/orgs/${org}`;
    const ws = await orgWorkspace(olga, org, "Private");
    const email = "ADAM@example.test";
    const put = (role: string) => adam("PUT", `${root}/workspaces/${ws}/members`, { members: [{ email, role }] });
    const batch = (role: string) => adam("POST", `${root}/members`, { emails: ["late@example.test", email], workspaces: [{ id: ws, role }] });
    for (const call of [put, batch]) assert.deepEqual(await refused(call("member")), [403, "break_glass_required"]);
    assert.deepEqual(await rows(h, "SELECT email FROM org_added WHERE org = ?", org), []);
    const stream = await listen(h, (await h.login("adam")).access_token);
    assert.equal((await adam("POST", `${root}/workspaces/${ws}/join-self`, { reason: "support" })).status, 200);
    const got = await stream.take();
    stream.ws.close();
    assert.ok(got.some((e) => e.type === "workspaces" && e.entry?.id === ws && e.entry.org?.id === org));
    for (const call of [put, batch]) assert.deepEqual(await refused(call("owner")), [403, "break_glass_required"]);
    assert.equal((await olga("PATCH", root, { allow_member_create_ws: true })).status, 200);
    assert.deepEqual(await refused(aud("POST", `${root}/workspaces`, { name: "Audit" })), [403, "forbidden"]);
    assert.equal((await adam("GET", `${root}/members/extra/tail`)).status, 404);
    assert.equal((await json(adam("PATCH", `${root}/members/${sub.adam}`, { role: "member" }))).role, "member");
    assert.equal((await adam("GET", `${root}/members`)).status, 403);
  } finally {
    await h.close();
  }
});

test("suspension blocks workspace changes and acceptance even for an existing member", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, mia, sub } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Team");
    const root = `/v1/workspaces/${ws}`;
    const link = await json(olga("POST", `${root}/invitations`, {}));
    assert.equal((await olga("POST", `${root}/members`, { emails: ["mia@example.test"] })).status, 200);
    assert.equal((await operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" })).status, 200);
    for (const call of [
      olga("PATCH", root, { name: "Renamed" }),
      olga("PATCH", `${root}/members/${sub.mia}`, { role: "admin" }),
      olga("DELETE", `${root}/members/${sub.mia}`),
      mia("POST", "/v1/invitations/accept", { token: link.token }),
    ]) assert.deepEqual(await refused(call), [403, "org_suspended"]);
  } finally {
    await h.close();
  }
});

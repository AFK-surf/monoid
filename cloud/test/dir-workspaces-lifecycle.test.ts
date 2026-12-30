import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Tokens } from "../src/auth.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryWorkspaces } from "../src/directory/workspaces.ts";
import type { Env } from "../src/env.ts";
import type { LockEntry } from "../src/lock.ts";
import { directoryDb } from "./_directory-db.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

interface Spies {
  sendState: string[];
  tell: Array<{ subs: string[]; events: unknown[] }>;
  adminChanged: string[][];
  betaTold: string[];
  left: Array<{ station: string; home: string }>;
}

function makeUnitHarness() {
  const sqlite = new DatabaseSync(":memory:");
  const env = {
    PUBLIC_ORIGIN: "https://cloud.example.test",
    RELAY_URL: "https://relay.example.test",
  } as unknown as Env;
  const db = directoryDb(sqlite, env);
  initSchema(db, migrations);

  const spies: Spies = { sendState: [], tell: [], adminChanged: [], betaTold: [], left: [] };
  const resetSpies = () => {
    spies.sendState.length = 0;
    spies.tell.length = 0;
    spies.adminChanged.length = 0;
    spies.betaTold.length = 0;
    spies.left.length = 0;
  };

  const host = {
    meshRelays: () => [],
    sendState: (station: string) => {
      spies.sendState.push(station);
    },
    tell: (subs: Iterable<string>, ...events: unknown[]) => {
      spies.tell.push({ subs: [...subs], events });
    },
    adminChanged: (...lists: string[]) => {
      spies.adminChanged.push(lists);
    },
    betaTold: (sub: string) => {
      spies.betaTold.push(sub);
    },
    left: (station: string, home: string) => {
      spies.left.push({ station, home });
    },
    hubUrlFor: () => undefined,
    hubUrlForWorkspace: () => undefined,
    hubUrlsForWorkspaces: () => new Map(),
    lockHead: () => null,
    locked: () => false,
    lockMembers: () => null,
    lockRequestCount: () => 0,
    gardenRemoved: () => {},
    replicaRemoveWorkspaceTx: () => {},
    resetDevicesSeen: () => {},
    delivered: async () => {},
    revoke: () => {},
    forgetMailRetry: () => {},
    wakePersonLocks: () => {},
    activePaidPlan: () => null,
    hasActiveSubscription: () => false,
    hasBlockingSubscriptionAnyEnv: () => false,
    hasUnexpiredPendingCheckoutAnyEnv: () => false,
    isCreatingManaged: () => false,
  } as unknown as DirectoryHost;

  const workspaces = new DirectoryWorkspaces(db, host);
  return { sqlite, db, workspaces, spies, resetSpies };
}

function toldWorkspaceEvent(spies: Spies, recipient: string, workspace: string): boolean {
  return spies.tell.some(
    (call) =>
      call.subs.includes(recipient) &&
      call.events.some((event) => {
        const e = event as { type?: string; id?: string };
        return e.type === "workspace" && e.id === workspace;
      }),
  );
}

test("remove deletes workspace rows from revocations and lock_turned_off without touching other workspaces", () => {
  const { sqlite, db, workspaces } = makeUnitHarness();
  try {
    db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000)");
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 1000), ('w2', 'Two', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000), ('w2', 'u1', 'owner', 1000)");
    db.run("INSERT INTO revocations (workspace, kind, id, at) VALUES ('w1', 'sub', 'u2', 1000), ('w2', 'sub', 'u3', 1000)");
    db.run("INSERT INTO lock_turned_off (workspace, genesis, seq, entry) VALUES ('w1', 'g1', 0, '{}'), ('w2', 'g2', 0, '{}')");

    workspaces.remove("w1");

    assert.equal(db.one("SELECT COUNT(*) AS n FROM revocations WHERE workspace = 'w1'")?.n, 0);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM lock_turned_off WHERE workspace = 'w1'")?.n, 0);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM revocations WHERE workspace = 'w2'")?.n, 1);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM lock_turned_off WHERE workspace = 'w2'")?.n, 1);
  } finally {
    sqlite.close();
  }
});

test("createWorkspace calls betaTold only when the redeemed invite code grants beta", () => {
  const { sqlite, db, workspaces, spies, resetSpies } = makeUnitHarness();
  try {
    const future = Math.floor(Date.now() / 1000) + 86_400;
    db.run(
      "INSERT INTO users (sub, email, email_lower, name, created_at, admitted) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 1000, 'free'), ('u2', 'u2@example.test', 'u2@example.test', 'U2', 1000, 'free')",
    );
    db.run(
      "INSERT INTO invite_codes (code, note, created_by, created_at, expires_at, beta) VALUES ('ABCD-2345-6789', '', 'admin', 1000, ?, NULL), ('EFGH-2345-6789', '', 'admin', 1000, ?, 1)",
      future,
      future,
    );

    resetSpies();
    workspaces.createWorkspace("u1", "Standard WS", false, "ABCD-2345-6789");
    assert.deepEqual(spies.betaTold, []);
    assert.equal(db.one("SELECT beta FROM users WHERE sub = 'u1'")?.beta, null);

    resetSpies();
    workspaces.createWorkspace("u2", "Beta WS", false, "EFGH-2345-6789");
    assert.deepEqual(spies.betaTold, ["u2"]);
    assert.equal(db.one("SELECT beta FROM users WHERE sub = 'u2'")?.beta, 1);
  } finally {
    sqlite.close();
  }
});

test("setOwnPicture notifies other workspace members without pushing state frames to stations", () => {
  const { sqlite, db, workspaces, spies, resetSpies } = makeUnitHarness();
  try {
    db.run(
      "INSERT INTO users (sub, email, email_lower, name, picture, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 'https://example.test/p.png', 1000), ('u2', 'u2@example.test', 'u2@example.test', 'U2', '', 1000)",
    );
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000), ('w1', 'u2', 'member', 1000)");
    db.run("INSERT INTO stations (id, last_seen, version) VALUES ('st1', 1000, '1.0.0')");
    db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', 'st1', 'Mac', 1000, 'u1')");

    resetSpies();
    const icon = `https://cloud.example.test/v1/icons/${"a".repeat(32)}.jpeg`;
    const res = workspaces.setOwnPicture("u1", icon);
    assert.equal(res.picture, icon);
    assert.deepEqual(spies.sendState, []);
    assert.ok(toldWorkspaceEvent(spies, "u2", "w1"), "another member receives the workspace event");
  } finally {
    sqlite.close();
  }
});

test("upsertUser notifies other members on picture-only updates without station sendState, and pushes sendState on name change", () => {
  const { sqlite, db, workspaces, spies, resetSpies } = makeUnitHarness();
  try {
    db.run(
      "INSERT INTO users (sub, email, email_lower, name, picture, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', 'https://example.test/p1.png', 1000), ('u2', 'u2@example.test', 'u2@example.test', 'U2', '', 1000)",
    );
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'One', 'u1', 1000)");
    db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w1', 'u1', 'owner', 1000), ('w1', 'u2', 'member', 1000)");
    db.run("INSERT INTO stations (id, last_seen, version) VALUES ('st1', 1000, '1.0.0')");
    db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', 'st1', 'Mac', 1000, 'u1')");

    resetSpies();
    workspaces.upsertUser({ sub: "u1", email: "u1@example.test", name: "U1", picture: "https://example.test/p2.png" });
    assert.deepEqual(spies.sendState, []);
    assert.ok(toldWorkspaceEvent(spies, "u2", "w1"), "another member receives the workspace event on picture update");

    resetSpies();
    workspaces.upsertUser({ sub: "u1", email: "u1@example.test", name: "U1 Renamed", picture: "https://example.test/p2.png" });
    assert.deepEqual(spies.sendState, ["st1"]);
    assert.ok(toldWorkspaceEvent(spies, "u2", "w1"), "another member receives the workspace event on name change");
  } finally {
    sqlite.close();
  }
});

test("unlocked selfhost login updates an existing added row role in place over quota while keeping new seats bounded", async () => {
  const h = await harness({ oidc: true, oidcRoleClaim: "monoid_role", adminEmail: "owner@sso.example.test" });
  try {
    const signIn = async (sub: string, role?: unknown): Promise<Tokens> => {
      const flow = await h.begin(sub);
      if (role !== undefined) h.codes.get(flow.googleCode)!.claims = { monoid_role: role };
      const done = await h.complete(flow);
      const answer = await h.exchange(flow, done.code);
      assert.equal(answer.status, 200);
      return (await answer.json()) as Tokens;
    };

    const owner = await signIn("owner", "owner");
    const asOwner = h.as(owner);
    const asAdmin = h.as(owner, "admin");
    const ws = ((await (await asOwner("POST", "/v1/workspaces", { name: "OpenOverCap" })).json()) as { id: string }).id;
    const dir = await h.object("DIRECTORY", "primary");
    await dir.openToSignIn(ws, true);

    // Add bob (signs in) and carol (remains pending in `added`), then lower max_members to 2 (3 seats > cap 2).
    assert.equal((await asOwner("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@sso.example.test", "carol@sso.example.test"] })).status, 200);
    await signIn("bob", "member");
    assert.equal((await asAdmin("POST", `/v1/admin/workspaces/${ws}/limits`, { members: 2, stations: 5 })).status, 200);

    const roleOf = async (tokens: Tokens) =>
      ((await (await h.as(tokens)("GET", "/v1/me")).json()) as { workspaces: { id: string; role: string }[] }).workspaces.find((w) => w.id === ws)?.role;

    // Carol already holds an `added` seat: first OIDC login updates her role in place to admin and joins as admin.
    const carol = await signIn("carol", "admin");
    assert.equal(await roleOf(carol), "admin", "post-login member role reflects the in-place OIDC update");

    // Dave has no existing seat: over-cap workspace refuses joining a brand-new seat.
    const dave = await signIn("dave", "member");
    assert.equal(await roleOf(dave), undefined, "brand-new email does not exceed memberCap");
  } finally {
    await h.close();
  }
});

test("linear-locked selfhost login never overrides signed roles on first login or re-login while honoring signed in-place updates and seat limits", async () => {
  const h = await harness({ oidc: true, oidcRoleClaim: "monoid_role", adminEmail: "owner@sso.example.test" });
  try {
    const signIn = async (sub: string, role?: unknown): Promise<Tokens> => {
      const flow = await h.begin(sub);
      if (role !== undefined) h.codes.get(flow.googleCode)!.claims = { monoid_role: role };
      const done = await h.complete(flow);
      const answer = await h.exchange(flow, done.code);
      assert.equal(answer.status, 200);
      return (await answer.json()) as Tokens;
    };

    const owner = await signIn("owner", "owner");
    const asOwner = h.as(owner);
    const asAdmin = h.as(owner, "admin");
    const ws = ((await (await asOwner("POST", "/v1/workspaces", { name: "LockedOpen" })).json()) as { id: string }).id;
    const dir = await h.object("DIRECTORY", "primary");
    await dir.openToSignIn(ws, true);

    assert.equal(
      (await asOwner("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@sso.example.test", "carol@sso.example.test", "erin@sso.example.test"] })).status,
      200,
    );
    assert.equal(
      (await asOwner("POST", `/v1/workspaces/${ws}/members`, { role: "admin", emails: ["dave@sso.example.test"] })).status,
      200,
    );
    const bob = await signIn("bob", "member");
    // Lower cap to 4 while 5 seats are held (owner, bob, added carol, added erin, added dave) -> over quota.
    assert.equal((await asAdmin("POST", `/v1/admin/workspaces/${ws}/limits`, { members: 4, stations: 5 })).status, 200);

    // Enable linear lock: sign bob=member, pending:carol=member, pending:erin=admin, pending:dave=member (downgraded vs stale added=admin).
    const lockOwner = signer(owner.subject);
    let last: LockEntry | null = await lockOwner.genesis(ws, {});
    assert.equal((await asOwner("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    last = await lockOwner.entry(ws, last, "member", { sub: bob.subject, email: "bob@sso.example.test", role: "member" });
    assert.equal((await asOwner("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    last = await lockOwner.entry(ws, last, "member", { sub: "pending:carol@sso.example.test", email: "", role: "member" });
    assert.equal((await asOwner("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    last = await lockOwner.entry(ws, last, "member", { sub: "pending:erin@sso.example.test", email: "", role: "admin" });
    assert.equal((await asOwner("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    last = await lockOwner.entry(ws, last, "member", { sub: "pending:dave@sso.example.test", email: "", role: "member" });
    assert.equal((await asOwner("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);

    const roleOf = async (tokens: Tokens) =>
      ((await (await h.as(tokens)("GET", "/v1/me")).json()) as { workspaces: { id: string; role: string }[] }).workspaces.find((w) => w.id === ws)?.role;

    // 1. First login for pending carol (signed member in lock) with OIDC admin claim must stay member.
    const carol = await signIn("carol", "admin");
    assert.equal(await roleOf(carol), "member", "first login does not override pending lock role");

    // 1b. Reverse case: stale added=admin with lock signed member and OIDC admin must join as signed member.
    const dave = await signIn("dave", "admin");
    assert.equal(await roleOf(dave), "member", "first login aligns stale added=admin with signed lock member role");

    // 2. First login for pending erin (signed admin in lock) with OIDC admin claim updates in place even over quota.
    const erin = await signIn("erin", "admin");
    assert.equal(await roleOf(erin), "admin", "signed pending role updates in place over quota");

    // 3. Brand-new email frank stays refused while over quota.
    const frankOverCap = await signIn("frank", "admin");
    assert.equal(await roleOf(frankOverCap), undefined, "new seat stays bounded while over quota");

    // 4. Once seat cap allows a new member, unsigned OIDC admin claim still joins as member under linear lock.
    assert.equal((await asAdmin("POST", `/v1/admin/workspaces/${ws}/limits`, { members: 10, stations: 5 })).status, 200);
    const frankJoined = await signIn("frank", "admin");
    assert.equal(await roleOf(frankJoined), "member", "brand-new login under linear lock cannot elevate above signed lock role");

    // 5. Re-login for existing member bob (signed member) with OIDC admin claim stays member until lock signs admin.
    assert.equal(await roleOf(await signIn("bob", "admin")), "member", "re-login does not override signed member role");
    last = await lockOwner.entry(ws, last, "member", { sub: bob.subject, email: "bob@sso.example.test", role: "admin" });
    assert.equal((await asOwner("POST", `/v1/workspaces/${ws}/lock`, { entries: [last] })).status, 200);
    assert.equal(await roleOf(await signIn("bob", "admin")), "admin", "re-login applies role once signed in linear lock");
    assert.equal(await roleOf(await signIn("bob", "member")), "admin", "re-login does not diverge below signed lock role");
  } finally {
    await h.close();
  }
});

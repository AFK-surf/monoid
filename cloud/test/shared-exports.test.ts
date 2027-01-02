// What a cloud running this one's modules reads from them in place of copies (src/worker-routes.ts, src/auth-routes.ts,
// src/directory/types.ts UiReader `defaults` and `inGroup` and `viewTold`'s `managerOnlyKeys`, src/directory/sockets.ts
// `authorizeAccountFrames` and `authorizePersonLockAsks`, the Directory's SQL reads and account transactions of
// src/directory/db.ts, members.ts and workspaces.ts, src/api.ts `accountSettings`): each does what the entry did
// inside, and a reader without `defaults` is shown every chat and feature a policy keeps nothing for.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { digest } from "../src/auth.ts";
import type { ClientFeatureKey, WorkspaceUiPolicy } from "../src/types.ts";
import { DirectoryError, resolveUiConfig, roleReader, uiConfigForRole, uiConfigOf, viewTold, type AlikeView } from "../src/directory/types.ts";
import { onLongOrigin, toPublic } from "../src/worker-routes.ts";
import { handleDeviceLoginRoutes, handlePublicAuthRoutes, type LoginRouteCalls } from "../src/auth-routes.ts";
import { authorizeAccountFrames, authorizePersonLockAsks } from "../src/directory/sockets.ts";
import { queryPeerWorkspaces, readMeshRelays, readRelays } from "../src/directory/db.ts";
import { previewInvitation } from "../src/directory/members.ts";
import { initSchema } from "../src/directory/schema.ts";
import { accountByEmail, ensureIdentityAccount, linkFederatedAccount } from "../src/directory/workspaces.ts";
import { directoryDb } from "./_directory-db.ts";

// (src/api.ts reaches the Durable Object classes, whose `cloudflare:` modules only workerd has: stood in for here)
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.startsWith("cloudflare:") ? { url: "data:text/javascript,export class DurableObject {} export const connect = () => { throw new Error('no sockets here'); };", shortCircuit: true } : next(specifier, context),
});
const { accountSettings } = await import("../src/api.ts");

/** A Directory db on an in-memory SQLite of the Directory's schema. */
function memoryDb(t: { after(fn: () => void): void }) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const db = directoryDb(sqlite);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  return db;
}

test("a request on a shorter origin is taken as made on its long one, and any other as it is", () => {
  const env = { SHORT_ORIGINS: { "https://app.example.test": "https://example.test" } };
  const short = new Request("https://example.test/i/en?channel=beta", { method: "GET", headers: { "x-a": "1" } });
  const long = onLongOrigin(short, env);
  assert.equal(long.url, "https://app.example.test/i/en?channel=beta");
  assert.equal(long.headers.get("x-a"), "1");
  const other = new Request("https://other.example.test/i");
  assert.equal(onLongOrigin(other, env), other);
  assert.equal(onLongOrigin(short, {}), short);
});

test("a browser's sign-in elsewhere goes on to PUBLIC_ORIGIN, path and query kept, never cached", () => {
  const answer = toPublic({ PUBLIC_ORIGIN: "https://app.example.test" }, new URL("https://old.example.test/v1/auth/google/start?return=x"));
  assert.equal(answer.status, 302);
  assert.equal(answer.headers.get("location"), "https://app.example.test/v1/auth/google/start?return=x");
  assert.equal(answer.headers.get("cache-control"), "no-store");
});

test("a reader's defaults stand where a policy keeps nothing; without them every chat and feature is shown", () => {
  const member = roleReader(false);
  const manager = roleReader(true);
  // No defaults and no policy: nothing turned off, for anyone.
  assert.equal(resolveUiConfig(null, member), null);
  assert.equal(resolveUiConfig(undefined, manager), null);
  assert.equal(uiConfigForRole(null, false), null);
  assert.deepEqual(uiConfigOf(null), {});
  // Defaults naming nothing are no defaults.
  assert.equal(resolveUiConfig(null, { ...member, defaults: {} }), null);
  // Defaults of a workspace's own: a member is shown their own chats alone and not what is kept for managers, in
  // CLIENT_FEATURE_KEYS' order; its owners and admins see everything.
  const defaults = { chatsMineOnly: true, featureRule: (key: ClientFeatureKey) => (key === "vault" || key === "usage" ? "managers" as const : "all" as const) };
  assert.deepEqual(resolveUiConfig(null, { ...member, defaults }), { chats_mine_only: true, hidden: ["usage", "vault"] });
  assert.equal(resolveUiConfig(null, { ...manager, defaults }), null);
  // What the policy keeps wins over the defaults: all chats, `usage` to everyone, `board` to no one.
  const policy: WorkspaceUiPolicy = { chats_mine_only: false, features: { usage: "all", board: "off" } };
  assert.deepEqual(resolveUiConfig(policy, { ...member, defaults }), { hidden: ["board", "vault"] });
  assert.deepEqual(resolveUiConfig(policy, { ...manager, defaults }), { hidden: ["board"] });
  // Without defaults, the policy alone.
  assert.deepEqual(resolveUiConfig(policy, member), { hidden: ["board"] });
  assert.deepEqual(uiConfigOf(JSON.stringify({ chats_mine_only: true, features: { vault: "managers" } })), { ui_config: { chats_mine_only: true, hidden: ["vault"] } });
  assert.deepEqual(uiConfigOf(JSON.stringify({ chats_mine_only: true, features: { vault: "managers" } }), true), {});
});

test("a rule's groups are whoever the reader's inGroup says; a reader without it is in none", () => {
  const policy: WorkspaceUiPolicy = { features: { vault: { teams: ["t_ops", "t_eu"] } } };
  const member = roleReader(false);
  assert.deepEqual(member, { manager: false, sub: "" });
  // No inGroup: in no group, so the feature stays hidden.
  assert.deepEqual(resolveUiConfig(policy, member), { hidden: ["vault"] });
  // inGroup asked for each group the rule names until one lets the reader in.
  const asked: string[] = [];
  assert.equal(resolveUiConfig(policy, { ...member, inGroup: (id) => (asked.push(id), id === "t_eu") }), null);
  assert.deepEqual(asked, ["t_ops", "t_eu"]);
  assert.deepEqual(resolveUiConfig(policy, { ...member, inGroup: () => false }), { hidden: ["vault"] });
  // A manager rule and named accounts still stand without any group.
  assert.equal(resolveUiConfig({ features: { vault: { teams: ["t_ops"], users: ["u_a"] } } }, { manager: false, sub: "u_a" }), null);
  assert.equal(resolveUiConfig({ features: { vault: { teams: ["t_ops"], managers: true } } }, roleReader(true)), null);
});


test("account frames are held to the account's role now: none, a member's, a manager's", () => {
  const roles: Record<string, string> = { w_member: "member", w_admin: "admin" };
  const reads: string[] = [];
  const dbOne = (_query: string, ...args: SqlStorageValue[]) => {
    reads.push(String(args[0]));
    const role = roles[String(args[0])];
    return role ? { role } : undefined;
  };
  const frames = [
    JSON.stringify({ type: "workspace", id: "w_gone", put: { name: "x" } }),
    JSON.stringify({ type: "workspace", id: "w_member", put: { invitations: [] } }),
    JSON.stringify({ type: "workspace", id: "w_member", put: { name: "y" } }),
    JSON.stringify({ type: "workspace", id: "w_admin", put: { added: [], station_memberships: [] } }),
    JSON.stringify({ type: "workspaces", entry: { id: "w_admin", role: "owner" } }),
    "not json",
  ];
  assert.deepEqual(authorizeAccountFrames(dbOne, "u_alice", frames), [
    JSON.stringify({ type: "workspace", id: "w_gone" }),
    JSON.stringify({ type: "workspace", id: "w_member" }),
    frames[2],
    JSON.stringify({ type: "workspace", id: "w_admin" }),
    JSON.stringify({ type: "workspaces" }),
    "not json",
  ]);
  // Each workspace's role read once.
  assert.deepEqual(reads, ["w_gone", "w_member", "w_admin"]);
  assert.deepEqual(authorizeAccountFrames(() => assert.fail("no read for no frames"), "u_alice", []), []);
});

test("the sign-in routes answer their own paths through LOGINS alone and null for any other", async () => {
  const id = "a".repeat(43);
  const calls: string[] = [];
  const answer = (name: string) => async (...args: unknown[]) => (calls.push(`${name}:${String(args[0])}`), new Response(name));
  const login = new Proxy({}, { get: (_, name) => answer(String(name)) }) as LoginRouteCalls;
  const env = { PUBLIC_ORIGIN: "https://app.example.test", AUTH_SIGNING_KEY: "k".repeat(43), LOGINS: { getByName: (name: string) => (calls.push(`by:${name}`), login) } } as unknown as Parameters<typeof handleDeviceLoginRoutes>[1] & Parameters<typeof handlePublicAuthRoutes>[1];
  let rated = 0;
  const rate = async () => (rated++, true);
  const post = (path: string, body: unknown) => new Request(`https://app.example.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const url = (path: string) => new URL(`https://app.example.test${path}`);

  assert.equal(await handleDeviceLoginRoutes(new Request("https://app.example.test/v1/auth/token", { method: "POST" }), env, "/v1/auth/token", rate), null);
  assert.equal(await handlePublicAuthRoutes(post("/v1/auth/device", {}), env, url("/v1/auth/device"), "/v1/auth/device", rate), null);
  assert.equal(await handleDeviceLoginRoutes(new Request("https://app.example.test/v1/auth/device"), env, "/v1/auth/device", rate), null);

  assert.equal((await handleDeviceLoginRoutes(post("/v1/auth/device", { id: "short" }), env, "/v1/auth/device", rate))!.status, 400);
  assert.equal(await (await handleDeviceLoginRoutes(post("/v1/auth/device/token", { id, code_verifier: id }), env, "/v1/auth/device/token", rate))!.text(), "pollDevice");
  assert.equal(await (await handleDeviceLoginRoutes(post("/v1/auth/device/cancel", { id, code_verifier: id }), env, "/v1/auth/device/cancel", rate))!.text(), "cancelDevice");
  assert.equal(rated, 0);
  assert.equal(await (await handleDeviceLoginRoutes(post("/v1/auth/device", { id, code_challenge: id, name: "Laptop" }), env, "/v1/auth/device", rate))!.text(), "startDevice");
  assert.equal(rated, 1);
  // Approving asks a session: none given, refused once the rate is counted.
  assert.equal((await handleDeviceLoginRoutes(post("/v1/auth/device/approve", { id, code_challenge: id }), env, "/v1/auth/device/approve", rate))!.status, 401);
  assert.equal(rated, 2);

  const callback = `/v1/auth/afk/callback?state=${id}`;
  assert.equal(await (await handlePublicAuthRoutes(new Request(`https://app.example.test${callback}`), env, url(callback), "/v1/auth/afk/callback", rate))!.text(), "callback");
  assert.equal((await handlePublicAuthRoutes(new Request("https://app.example.test/v1/auth/apple/callback"), env, url("/v1/auth/apple/callback"), "/v1/auth/apple/callback", rate))!.status, 503);
  assert.equal(await (await handlePublicAuthRoutes(post("/v1/auth/token", { code: `${id}.${id}`, code_verifier: id, redirect_uri: "x" }), env, url("/v1/auth/token"), "/v1/auth/token", rate))!.text(), "exchange");
  assert.equal((await handlePublicAuthRoutes(post("/v1/auth/token", { code: `${id}.${id}.x`, code_verifier: id, redirect_uri: "x" }), env, url("/v1/auth/token"), "/v1/auth/token", rate))!.status, 401);
  assert.deepEqual(calls, [`by:${id}`, `pollDevice:${id}`, `by:${id}`, `cancelDevice:${id}`, `by:${id}`, `startDevice:${id}`, `by:${id}`, `callback:${id}`, `by:${id}`, `exchange:${id}`]);
});

test("the Directory's reads run on any db giving SQL: peers, mesh relays, relays, an invitation's preview", async (t) => {
  const db = memoryDb(t);
  const rows = db.rows.bind(db);
  for (const id of ["w1", "w2", "w3"]) db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, 'u_owner', 1)", id, id.toUpperCase());
  db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', 's1', 'S1', 1, 'u_owner')");
  db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES ('w2', 's1', 'S1', 2, 'u_owner', 1)");
  db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w3', 's2', 'S2', 3, 'u_owner')");
  // A station shared with another workspace (a rig there too) makes it a peer; one in no other, none.
  assert.deepEqual(queryPeerWorkspaces(rows, "w1"), ["w2"]);
  assert.deepEqual(queryPeerWorkspaces(rows, "w2"), ["w1"]);
  assert.deepEqual(queryPeerWorkspaces(rows, "w3"), []);

  const mesh = (node: string, address: string, revoked = 0) => db.run("INSERT INTO mesh_relays (node, name, generation, revision, address, revoked, added_at, added_by) VALUES (?, ?, 1, 2, ?, ?, 1, 'op')", node, node.toUpperCase(), address, revoked);
  mesh("n1", JSON.stringify({ id: "n1", addrs: [{ Ip: "192.0.2.1:443" }] }));
  mesh("n2", "{not json");
  mesh("n3", JSON.stringify({ id: "other", addrs: [] }));
  mesh("n4", JSON.stringify({ id: "n4", addrs: [] }), 1);
  const warned: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
  t.after(() => (console.warn = origWarn));
  const relays = readMeshRelays(rows, { PUBLIC_ORIGIN: "https://app.example.test" });
  // The revoked one never read; the two it cannot take passed over, each with a warning.
  assert.deepEqual(relays, [{ node: "n1", name: "N1", generation: 1, revision: 2, address: { id: "n1", addrs: [{ Ip: "192.0.2.1:443" }] } }]);
  assert.equal(warned.length, 2);
  assert.match(warned[0]!, /n2 with invalid address JSON/);
  assert.match(warned[1]!, /n3 with invalid address$/);

  db.run("INSERT INTO relays (url, name, target, added_at, quarantined_at) VALUES ('https://r2.example.test', 'R2', 'us', 2, 5)");
  db.run("INSERT INTO relays (url, name, added_at) VALUES ('https://r1.example.test', 'R1', 1)");
  // Listed as they were put on it, a quarantined one marked so; its own relay RELAY_URL, else its origin.
  const listed = [{ url: "https://r1.example.test", name: "R1", target: null }, { url: "https://r2.example.test", name: "R2", target: "us", quarantined: true }];
  assert.deepEqual(readRelays(rows, { PUBLIC_ORIGIN: "https://app.example.test" }, relays), { own: "https://app.example.test", listed, mesh: relays });
  assert.deepEqual(readRelays(rows, { PUBLIC_ORIGIN: "https://app.example.test", RELAY_URL: "https://relay.example.test" }, []), { own: "https://relay.example.test", listed, mesh: [] });

  db.run("INSERT INTO users (sub, email, name, created_at) VALUES ('u_owner', 'owner@example.test', '', 1)");
  db.run("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('i1', 'w1', ?, 'admin', 'lin@example.com', 'u_owner', ?)", await digest("open"), 4_000_000_000);
  db.run("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('i2', 'w1', ?, 'member', NULL, 'u_owner', 1)", await digest("expired"));
  // A nameless inviter is named by email to the invitation's recipient alone.
  assert.deepEqual(await previewInvitation(db, "open", "LIN@example.com"), { workspace: "w1", name: "W1", role: "admin", inviter: "owner@example.test", email: "lin@example.com" });
  assert.deepEqual(await previewInvitation(db, "open", "other@example.com"), { workspace: "w1", name: "W1", role: "admin", inviter: "", email: "lin@example.com" });
  assert.deepEqual(await previewInvitation(db, "open"), { workspace: "w1", name: "W1", role: "admin", inviter: "", email: "lin@example.com" });
  for (const token of ["expired", "unknown"]) {
    await assert.rejects(previewInvitation(db, token), (error: unknown) => error instanceof DirectoryError && error.status === 404 && error.code === "invitation_not_found");
  }
});

test("an account found by email, made for an identity sign-in or linked to a federated one, in one transaction each", (t) => {
  const db = memoryDb(t);
  const user = (sub: string, email: string, createdAt: number, name = "") => db.run("INSERT INTO users (sub, email, name, created_at) VALUES (?, ?, ?, ?)", sub, email, name, createdAt);
  user("apple_1", "boss@example.test", 1);
  user("g_boss", "Boss@Example.test", 2, "Boss");
  user("pw-review", "review@example.test", 3);
  const admin = (email: string) => email.toLowerCase() === "boss@example.test";
  // The first with the email, lowered; for an administrator's never an unlinked Apple account; never App Store review's.
  assert.equal(accountByEmail(db, "BOSS@example.test", () => false)?.sub, "apple_1");
  assert.equal(accountByEmail(db, "BOSS@example.test", admin)?.sub, "g_boss");
  assert.equal(accountByEmail(db, "review@example.test", admin), undefined);

  // The identity's own account; else, matching email, the one with it; else a new one.
  assert.deepEqual(ensureIdentityAccount(db, { sub: "g_boss", email: "x@example.test", name: "X", picture: "" }, { matchEmail: false }, admin), { sub: "g_boss", name: "Boss", picture: "", blocked: false });
  assert.deepEqual(ensureIdentityAccount(db, { sub: "link_1", email: "boss@example.test", name: "L", picture: "" }, { matchEmail: true }, admin), { sub: "g_boss", name: "Boss", picture: "", blocked: false });
  assert.deepEqual(ensureIdentityAccount(db, { sub: "link_2", email: "boss@example.test", name: "L2", picture: "p" }, { matchEmail: false }, admin), { sub: "link_2", name: "L2", picture: "p", blocked: false });
  assert.equal(db.one("SELECT email_lower FROM users WHERE sub = 'link_2'")?.email_lower, "boss@example.test");
  assert.ok(db.one("SELECT instance_id FROM users WHERE sub = 'link_2'")?.instance_id);

  const issuer = "https://id.example.test";
  // Linked to the account with its email, then found by the link.
  assert.deepEqual(linkFederatedAccount(db, issuer, "usr_a", "boss@example.test", "f_1", admin), { status: "linked", sub: "g_boss", name: "Boss", picture: "" });
  assert.deepEqual(linkFederatedAccount(db, issuer, "usr_a", "boss2@example.test", "f_1", admin), { status: "linked", sub: "g_boss", name: "Boss", picture: "" });
  assert.equal(db.one("SELECT email FROM federated_identities WHERE external_sub = 'usr_a'")?.email, "boss2@example.test");
  // That account is the issuer's other subject's already: refused, nothing written.
  assert.throws(() => linkFederatedAccount(db, issuer, "usr_b", "boss@example.test", "f_2", admin), /afk_email_already_linked/);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM federated_identities")?.n, 1);
  // A new account: the subject itself where it is a free `usr_` one, else the fallback, else refused.
  assert.deepEqual(linkFederatedAccount(db, issuer, "usr_new", "new@example.test", "f_3", admin), { status: "new", sub: "usr_new" });
  assert.deepEqual(linkFederatedAccount(db, issuer, "not-usr", "new2@example.test", "f_4", admin), { status: "new", sub: "f_4" });
  assert.throws(() => linkFederatedAccount(db, issuer, "not-usr-2", "new3@example.test", "g_boss", admin), /afk_subject_in_use/);
});

test("a station's person_lock.get asks are those of its workspaces and of people it sees, each once, 64 at most", () => {
  const seen: string[] = [];
  const db = { memberships: (station: string) => (station === "s1" ? ["w1", "w2"] : []) };
  const host = { stationSeesSub: (station: string, sub: string, workspace?: string) => (seen.push(`${station} ${sub} ${workspace ?? "-"}`), sub !== "u_hidden") };
  const root = "a".repeat(64);
  const asks = (body: unknown) => authorizePersonLockAsks(db, host, "s1", JSON.stringify(body));
  assert.deepEqual(authorizePersonLockAsks(db, host, "s1", "{not json"), []);
  assert.deepEqual(asks({ type: "other", sub: "u_a" }), []);
  assert.deepEqual(authorizePersonLockAsks(db, host, "s_none", JSON.stringify({ type: "person_lock.get", sub: "u_a" })), []);
  assert.deepEqual(asks({ type: "person_lock.get", workspace: "w9", sub: "u_a" }), []);
  assert.deepEqual(seen, []);
  // One ask of the frame itself.
  assert.deepEqual(asks({ type: "person_lock.get", sub: "u_a", root, after: 3 }), [{ sub: "u_a", root, genesis: undefined, after: 3, named: null }]);
  seen.length = 0;
  const told = asks({
    type: "person_lock.get",
    workspace: "w1",
    asks: [
      { sub: "u_a", root, after: 1.5 },
      { sub: "u_a", root, after: "x" },
      { sub: "u_a", workspace: "w2", genesis: "not hex" },
      { sub: "u_hidden" },
      { sub: "u_b", workspace: "w9" },
      { sub: "x".repeat(201) },
      { sub: "" },
      null,
      ["u_c"],
    ],
  });
  // Bad `after` read as -1 and the same ask then once; a workspace not the station's, a person it does not see, and no
  // person dropped; whether it sees someone asked once for each person and workspace.
  assert.deepEqual(told, [{ sub: "u_a", root, genesis: undefined, after: -1, named: "w1" }, { sub: "u_a", root: undefined, genesis: undefined, after: -1, named: "w2" }]);
  assert.deepEqual(seen, ["s1 u_a w1", "s1 u_a w2", "s1 u_hidden w1"]);
  const many = asks({ type: "person_lock.get", asks: Array.from({ length: 70 }, (_, i) => ({ sub: `u_${i}` })) });
  assert.equal(many.length, 64);
  assert.equal(many.at(-1)!.sub, "u_63");
});

test("an account's own settings are answered on its Account object, its Directory told what changed, null for any other", async () => {
  const told: string[] = [];
  let refuse = false;
  let changed = true;
  const account = {
    personalLockState: async (root?: string) => ({ head: root ?? null, entries: [] }),
    appendPersonalLock: async (_sub: string, entries: unknown, opts: unknown) => (told.push(`append ${JSON.stringify([entries, opts])}`), refuse ? { refused: "stale", status: 409, current: { head: "h0", entries: [1] } } : { head: "h1", entries: [2], changed }),
    classicState: async () => ({ classic: { a: true }, rev: 4 }),
    patchClassic: async (classic: unknown) => (classic === "bad" ? { ok: false, error: "invalid_classic" } : { ok: true, classic: { a: false }, rev: 5, changed }),
    experimentalState: async () => ({ experimental: {}, rev: 0 }),
    patchExperimental: async (experimental: unknown) => (experimental === "bad" ? { ok: false, error: "invalid_experimental" } : { ok: true, experimental: { b: true }, rev: 1 }),
  };
  const directory = {
    personalLockChanged: async (...args: unknown[]) => void told.push(`lock ${JSON.stringify(args)}`),
    userClassicChanged: async (...args: unknown[]) => void told.push(`classic ${JSON.stringify(args)}`),
  };
  const env = { DIRECTORY_SOCKETS: "primary", ACCOUNTS: { getByName: (sub: string) => (assert.equal(sub, "u_a"), account) } } as unknown as Parameters<typeof accountSettings>[0];
  const url = new URL("https://app.example.test/v1/me/personal-lock?root=r1");
  const answer = async (method: string, path: string, input: Record<string, unknown> = {}) => {
    const res = await accountSettings(env, directory, method, url, path, "u_a", input);
    return res && [res.status, await res.json()];
  };
  assert.deepEqual(await answer("GET", "/v1/me/personal-lock"), [200, { head: "r1", entries: [], serves: ["person-retire"] }]);
  // Changed: its workspaces' stations woken; unchanged, only where the device asks (`cas`).
  assert.deepEqual(await answer("POST", "/v1/me/personal-lock", { entries: [9], replace: "g", root: 7, reconcile: true }), [200, { head: "h1", entries: [2] }]);
  changed = false;
  assert.deepEqual(await answer("POST", "/v1/me/personal-lock", { entries: [] }), [200, { head: "h1", entries: [2] }]);
  assert.deepEqual(await answer("POST", "/v1/me/personal-lock", { entries: [], cas: true }), [200, { head: "h1", entries: [2] }]);
  assert.deepEqual(told.splice(0), [
    `append ${JSON.stringify([[9], { replace: "g", reconcile: true }])}`,
    `lock ${JSON.stringify(["u_a", "h1", true])}`,
    `append ${JSON.stringify([[], { reconcile: false }])}`,
    `append ${JSON.stringify([[], { reconcile: false }])}`,
    `lock ${JSON.stringify(["u_a", "h1", false])}`,
  ]);
  refuse = true;
  assert.deepEqual(await answer("POST", "/v1/me/personal-lock", { entries: [] }), [409, { error: "stale", head: "h0", entries: [1] }]);
  told.length = 0;

  assert.deepEqual(await answer("GET", "/v1/me/classic"), [200, { classic: { a: true }, rev: 4 }]);
  assert.deepEqual(await answer("PATCH", "/v1/me/classic", { classic: "bad" }), [400, { error: "invalid_classic" }]);
  changed = true;
  assert.deepEqual(await answer("PATCH", "/v1/me/classic", { classic: {} }), [200, { classic: { a: false }, rev: 5 }]);
  // (told on the Directory's own sockets too where they are there: DIRECTORY_SOCKETS=primary)
  assert.deepEqual(told.splice(0), [`classic ${JSON.stringify(["u_a", { a: false }, 5, true])}`]);
  assert.deepEqual(await answer("GET", "/v1/me/experimental"), [200, { experimental: {}, rev: 0 }]);
  assert.deepEqual(await answer("PATCH", "/v1/me/experimental", { experimental: "bad" }), [400, { error: "invalid_experimental" }]);
  assert.deepEqual(await answer("PATCH", "/v1/me/experimental", { experimental: {} }), [200, { experimental: { b: true }, rev: 1 }]);
  assert.deepEqual(told, []);
  for (const [method, path] of [["DELETE", "/v1/me/personal-lock"], ["POST", "/v1/me/classic"], ["PUT", "/v1/me/experimental"], ["GET", "/v1/me/picture"]] as const) {
    assert.equal(await accountSettings(env, directory, method, url, path, "u_a", {}), null, `${method} ${path}`);
  }
});

test("a view's change hides from anyone but its managers the fields, lists and ui_config a cloud names for them alone", () => {
  const before = { id: "w1", name: "W", members: [], stations: [{ id: "s1", name: "S1" }], rigs: [], invitations: [], added: [] } as unknown as AlikeView;
  const now = { ...before, name: "W2", seats_note: "ten left", stations: [{ id: "s2", name: "S2" }] } as unknown as AlikeView;
  const only = new Set(["seats_note", "stations", "ui_config"]);
  const ui = { prev: null, next: { hidden: ["vault" as ClientFeatureKey] } };
  const back = { prev: ui.next, next: null };
  // Without them, everyone is told every change.
  assert.deepEqual(viewTold(before, now, false, ui), { set: { ui_config: ui.next, name: "W2", seats_note: "ten left" }, put: { stations: [{ id: "s2", name: "S2" }] }, gone: { stations: ["s1"] } });
  // Anyone but a manager is told none of them, set or unset, put or gone.
  assert.deepEqual(viewTold(before, now, false, ui, only), { set: { name: "W2" } });
  assert.deepEqual(viewTold(now, before, false, back, only), { set: { name: "W" } });
  // A manager is told them all, both ways.
  assert.deepEqual(viewTold(before, now, true, ui, only), { set: { ui_config: ui.next, name: "W2", seats_note: "ten left" }, put: { stations: [{ id: "s2", name: "S2" }] }, gone: { stations: ["s1"] } });
  assert.deepEqual(viewTold(now, before, true, back, only), { set: { name: "W" }, unset: ["ui_config", "seats_note"], put: { stations: [{ id: "s1", name: "S1" }] }, gone: { stations: ["s2"] } });
});

// What a cloud running this one's modules reads from them in place of copies (src/worker-routes.ts, src/auth-routes.ts,
// src/directory/types.ts UiReader `defaults` and `inGroup`, src/directory/sockets.ts `authorizeAccountFrames`): each does what the entry did inside, and a reader without `defaults` is shown every chat and
// feature a policy keeps nothing for.
import assert from "node:assert/strict";
import test from "node:test";
import type { ClientFeatureKey, WorkspaceUiPolicy } from "../src/types.ts";
import { resolveUiConfig, roleReader, uiConfigForRole, uiConfigOf } from "../src/directory/types.ts";
import { onLongOrigin, toPublic } from "../src/worker-routes.ts";
import { handleDeviceLoginRoutes, handlePublicAuthRoutes, type LoginRouteCalls } from "../src/auth-routes.ts";
import { authorizeAccountFrames } from "../src/directory/sockets.ts";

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

// What a cloud running this one's modules reads from them in place of copies (src/worker-routes.ts, src/directory/types.ts
// UiReader `defaults`): each does what the entry did inside, and a reader without `defaults` is shown every chat and
// feature a policy keeps nothing for.
import assert from "node:assert/strict";
import test from "node:test";
import type { ClientFeatureKey, WorkspaceUiPolicy } from "../src/types.ts";
import { resolveUiConfig, roleReader, uiConfigForRole, uiConfigOf } from "../src/directory/types.ts";
import { onLongOrigin, toPublic } from "../src/worker-routes.ts";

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

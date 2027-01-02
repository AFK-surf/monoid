// What a cloud running this one's modules reads from them in place of copies (src/worker-routes.ts, src/directory/types.ts
// UiReader `defaults`): each does what the entry did inside, and a reader without `defaults` is told what it was before.
import assert from "node:assert/strict";
import test from "node:test";
import { CLIENT_FEATURE_KEYS } from "../src/types.ts";
import { resolveUiConfig, roleReader, uiConfigForRole } from "../src/directory/types.ts";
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

test("a reader's defaults stand where a policy keeps nothing; without them it is told as before", () => {
  const member = roleReader(false);
  const manager = roleReader(true);
  // No defaults: nothing kept is nothing turned off, as before.
  assert.equal(resolveUiConfig(null, member), null);
  assert.deepEqual(resolveUiConfig(null, roleReader(false, true)), uiConfigForRole(null, false, true));
  const defaults = { chatsMineOnly: true, featureRule: (key: string) => (key === CLIENT_FEATURE_KEYS[0] ? "managers" as const : "all" as const) };
  assert.deepEqual(resolveUiConfig(null, { ...member, defaults }), { chats_mine_only: true, hidden: [CLIENT_FEATURE_KEYS[0]] });
  assert.equal(resolveUiConfig(null, { ...manager, defaults }), null);
  // What the policy keeps wins over the defaults.
  const policy = { chats_mine_only: false, features: { [CLIENT_FEATURE_KEYS[0]]: "all" as const } };
  assert.equal(resolveUiConfig(policy, { ...member, defaults }), null);
  // Defaults naming nothing leave the rest as the workspace's own defaults have it.
  assert.equal(resolveUiConfig(null, { ...member, defaults: {} }), null);
});

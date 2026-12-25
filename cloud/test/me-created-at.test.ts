// When the signed-in account was made, as `/v1/me` tells its own devices (`user.created_at`, seconds).
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import type { Tokens } from "../src/auth.ts";

test("/v1/me says when its account was made, the same after signing in again", async () => {
  const h = await harness();
  try {
    const madeAt = async (tokens: Tokens) => ((await (await h.as(tokens)("GET", "/v1/me")).json()) as { user: { created_at: number } }).user.created_at;
    const first = await madeAt(await h.login("alice"));
    assert.ok(Number.isSafeInteger(first) && first > 0);
    assert.equal(await madeAt(await h.login("alice")), first);
  } finally {
    await h.close();
  }
});

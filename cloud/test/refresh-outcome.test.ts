// What became of each refresh (src/account.ts `onRefreshOutcome`): told to a subclass with its answer, which goes out
// as it was; here the test object's record of them (test/worker.ts `Account`).
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const refresh = (h: Harness, token: string, requestId: string) =>
  h.fetch("/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ request_id: requestId }) });

test("each refresh's outcome is told, the answer unchanged: rotated, retried, reused, then no session and why", async () => {
  const h = await harness();
  try {
    const tokens = await h.login("alice");
    const first = await refresh(h, tokens.refresh_token, "01J0000000000000000000000A");
    assert.equal(first.status, 200);
    const one = (await first.json()) as { refresh_token: string };
    // The same credential again, as an interrupted rotation sends it: the same answer.
    const again = await refresh(h, tokens.refresh_token, "01J0000000000000000000000A");
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { refresh_token: string }).refresh_token, one.refresh_token);
    const second = await refresh(h, one.refresh_token, "01J0000000000000000000000B");
    assert.equal(second.status, 200);
    const two = (await second.json()) as { refresh_token: string };
    // The first credential once more, two rotations on: reuse, and the session ends.
    const reused = await refresh(h, tokens.refresh_token, "01J0000000000000000000000C");
    assert.deepEqual([reused.status, await reused.json()], [401, { error: "refresh_reused" }]);
    const ended = await refresh(h, two.refresh_token, "01J0000000000000000000000D");
    assert.equal(ended.status, 401);

    const told = (await (await h.object("ACCOUNTS", tokens.subject)).refreshOutcomes()) as any[];
    const who = { account: tokens.subject, session: tokens.session_id };
    assert.deepEqual(told, [
      { ...who, presentedGeneration: 0, outcome: "rotated", generation: 1 },
      { ...who, presentedGeneration: 0, outcome: "retried", rotatedAgo: 0 },
      { ...who, presentedGeneration: 1, outcome: "rotated", generation: 2, rotatedAgo: 0 },
      { ...who, presentedGeneration: 0, outcome: "reused", generation: 2, rotatedAgo: 0 },
      { ...who, presentedGeneration: 2, outcome: "no_session", gone: { why: "reused", endedAgo: 0 } },
    ]);

    // Endings kept in a shape this cloud never writes are passed over: still a 401, the session's end unknown.
    const account = await h.object("ACCOUNTS", tokens.subject);
    // An ending saying no why, or one this cloud never writes, is passed over the same.
    for (const ended of ["garbage", [null, 7, { id: tokens.session_id }, { id: tokens.session_id, at: "now" }], [{ id: tokens.session_id, at: 1 }], [{ id: tokens.session_id, at: 1, why: "revoked_by_moon" }], [{ id: tokens.session_id, at: 1, why: 7 }]]) {
      await account.setEnded(ended);
      assert.equal((await refresh(h, two.refresh_token, "01J0000000000000000000000E")).status, 401);
      assert.deepEqual(((await account.refreshOutcomes()) as any[]).at(-1), { ...who, presentedGeneration: 2, outcome: "no_session", gone: { why: "unknown" } });
    }
  } finally {
    await h.close();
  }
});

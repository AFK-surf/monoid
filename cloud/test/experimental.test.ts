// Account-level Experimental switches (GET/PATCH /v1/me/experimental, /v1/me user_experimental, /v1/events experimental, moveExport/moveImport, DELETE /v1/me).
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import type { AccountEvent } from "../src/types.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function listen(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` },
  });
  assert.equal(response.status, 101);
  assert.equal(response.headers.get("sec-websocket-protocol"), "stillfail-events");
  const ws = response.webSocket!;
  ws.accept();
  const got: AccountEvent[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    const parsed = JSON.parse(event.data as string) as AccountEvent;
    if (parsed.type === "experimental") got.push(parsed);
  });
  return {
    ws,
    async take(): Promise<AccountEvent[]> {
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

test("experimental switches enforce auth, validation, explicit booleans, unknown keys, and event broadcast", async () => {
  const h = await harness();
  try {
    const aliceTokens1 = await h.login("alice");
    const aliceTokens2 = await h.login("alice");
    const bobTokens = await h.login("bob");
    const alice1 = h.as(aliceTokens1);
    const alice2 = h.as(aliceTokens2);
    const bob = h.as(bobTokens);

    // Unauthenticated requests are refused.
    assert.equal((await h.fetch("/v1/me/experimental")).status, 401);
    assert.equal(
      (await h.fetch("/v1/me/experimental", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ experimental: { board: true } }),
      })).status,
      401,
    );

    // Fresh account: rev 0, empty experimental, omitted from /v1/me.
    assert.deepEqual(await (await alice1("GET", "/v1/me/experimental")).json(), { experimental: {}, rev: 0 });
    const initialMe = (await (await alice1("GET", "/v1/me")).json()) as Record<string, unknown>;
    assert.equal("user_experimental" in initialMe, false);

    // Invalid payloads are refused without bumping rev.
    for (const bad of [
      {},
      { experimental: null },
      { experimental: [] },
      { experimental: { "": true } },
      { experimental: { "1bad": true } },
      { experimental: { "bad-key": true } },
      { experimental: { ["a".repeat(65)]: true } },
      { experimental: { board: "yes" } },
      { experimental: { board: 1 } },
    ]) {
      const res = await alice1("PATCH", "/v1/me/experimental", bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.deepEqual(await res.json(), { error: "invalid_experimental" });
    }
    assert.deepEqual(await (await alice1("GET", "/v1/me/experimental")).json(), { experimental: {}, rev: 0 });

    const aliceSock2 = await listen(h, aliceTokens2.access_token);
    const bobSock = await listen(h, bobTokens.access_token);

    // Partial PATCH #1: explicit true, explicit false (for defaultOn flags like commaLook), and unknown future key.
    const p1 = await alice1("PATCH", "/v1/me/experimental", {
      experimental: { futureFlag2030: true, commaLook: false, board: true },
    });
    assert.equal(p1.status, 200);
    const expected1 = { board: true, commaLook: false, futureFlag2030: true };
    const body1 = (await p1.json()) as { experimental: Record<string, boolean>; rev: number };
    assert.deepEqual(body1, { experimental: expected1, rev: 1 });
    assert.deepEqual(Object.keys(body1.experimental), ["board", "commaLook", "futureFlag2030"]);
    assert.deepEqual(((await (await alice2("GET", "/v1/me")).json()) as Record<string, unknown>).user_experimental, {
      experimental: expected1,
      rev: 1,
    });
    assert.deepEqual(await aliceSock2.take(), [{ type: "experimental", experimental: expected1, rev: 1 }]);
    assert.deepEqual(await bobSock.take(), []);
    assert.deepEqual(await (await bob("GET", "/v1/me/experimental")).json(), { experimental: {}, rev: 0 });

    // Partial PATCH #2: merges with existing state without dropping explicit false or unknown key.
    const p2 = await alice2("PATCH", "/v1/me/experimental", { experimental: { telegram: true } });
    assert.equal(p2.status, 200);
    const expected2 = { board: true, commaLook: false, futureFlag2030: true, telegram: true };
    assert.deepEqual(await p2.json(), { experimental: expected2, rev: 2 });
    assert.deepEqual(await aliceSock2.take(), [{ type: "experimental", experimental: expected2, rev: 2 }]);

    // Idempotent no-op PATCHes (same value or null on absent key) do not bump rev or push duplicate events.
    assert.deepEqual(await (await alice1("PATCH", "/v1/me/experimental", { experimental: { commaLook: false, missing: null } })).json(), {
      experimental: expected2,
      rev: 2,
    });
    assert.deepEqual(await aliceSock2.take(), []);

    // Setting keys to null removes them while keeping user_experimental in /v1/me at rev > 0.
    const p3 = await alice1("PATCH", "/v1/me/experimental", {
      experimental: { board: null, commaLook: null, futureFlag2030: null, telegram: null },
    });
    assert.equal(p3.status, 200);
    assert.deepEqual(await p3.json(), { experimental: {}, rev: 3 });
    assert.deepEqual(((await (await alice2("GET", "/v1/me")).json()) as Record<string, unknown>).user_experimental, {
      experimental: {},
      rev: 3,
    });
    assert.deepEqual(await aliceSock2.take(), [{ type: "experimental", experimental: {}, rev: 3 }]);
    assert.deepEqual(await bobSock.take(), []);

    aliceSock2.ws.close();
    bobSock.ws.close();
  } finally {
    await h.close();
  }
});

test("experimental switches enforce the 64-key cap while allowing updates and delete-plus-add at cap", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const fill: Record<string, boolean> = {};
    for (let i = 0; i < 64; i++) fill[`k${String(i).padStart(2, "0")}`] = true;

    const r1 = await alice("PATCH", "/v1/me/experimental", { experimental: fill });
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { experimental: Record<string, boolean>; rev: number };
    assert.equal(b1.rev, 1);
    assert.equal(Object.keys(b1.experimental).length, 64);

    // Adding a 65th key fails cleanly without bumping rev.
    const over = await alice("PATCH", "/v1/me/experimental", { experimental: { k64: true } });
    assert.equal(over.status, 400);
    assert.deepEqual(await over.json(), { error: "invalid_experimental" });
    assert.equal(((await (await alice("GET", "/v1/me/experimental")).json()) as { rev: number }).rev, 1);

    // Updating an existing key at cap succeeds.
    const upd = await alice("PATCH", "/v1/me/experimental", { experimental: { k00: false } });
    assert.equal(upd.status, 200);
    const b2 = (await upd.json()) as { experimental: Record<string, boolean>; rev: number };
    assert.equal(b2.rev, 2);
    assert.equal(b2.experimental.k00, false);
    assert.equal(Object.keys(b2.experimental).length, 64);

    // Deleting one key and adding another in the same PATCH stays at 64 keys and succeeds.
    const swap = await alice("PATCH", "/v1/me/experimental", { experimental: { k00: null, k64: true } });
    assert.equal(swap.status, 200);
    const b3 = (await swap.json()) as { experimental: Record<string, boolean>; rev: number };
    assert.equal(b3.rev, 3);
    assert.equal("k00" in b3.experimental, false);
    assert.equal(b3.experimental.k64, true);
    assert.equal(Object.keys(b3.experimental).length, 64);
  } finally {
    await h.close();
  }
});

test("experimental switches migrate across clouds and are erased on account deletion", async () => {
  const from = await harness();
  const into = await harness({ moving: true, signingKey: from.signingKey });
  try {
    const aliceTokens = await from.login("alice");
    const alice = from.as(aliceTokens);
    assert.deepEqual(
      await (await alice("PATCH", "/v1/me/experimental", { experimental: { board: true, commaLook: false } })).json(),
      { experimental: { board: true, commaLook: false }, rev: 1 },
    );

    const admin = (h: Harness) => ({ authorization: `Bearer ${h.adminToken}` });
    await from.setMoving(true);
    const exported = (await (await from.fetch("/v1/admin/move/export", { method: "POST", headers: admin(from) })).json()) as {
      accounts: Record<string, Record<string, unknown>>;
    };
    const [sub] = Object.keys(exported.accounts);
    assert.deepEqual(exported.accounts[sub!]!["user-experimental"], {
      experimental: { board: true, commaLook: false },
      rev: 1,
    });

    assert.equal(
      (await into.fetch("/v1/admin/move/import", {
        method: "POST",
        headers: { ...admin(into), "content-type": "application/json" },
        body: JSON.stringify(exported),
      })).status,
      200,
    );
    await into.setMoving(false);
    const movedAlice = into.as(aliceTokens);
    assert.deepEqual(await (await movedAlice("GET", "/v1/me/experimental")).json(), {
      experimental: { board: true, commaLook: false },
      rev: 1,
    });

    // Deleting the account erases user-experimental completely.
    assert.deepEqual(await (await movedAlice("DELETE", "/v1/me")).json(), { deleted: true });
    const recreated = into.as(await into.login("alice"));
    assert.deepEqual(await (await recreated("GET", "/v1/me/experimental")).json(), { experimental: {}, rev: 0 });
    assert.equal("user_experimental" in ((await (await recreated("GET", "/v1/me")).json()) as Record<string, unknown>), false);
  } finally {
    await from.close();
    await into.close();
  }
});

test("experimental PATCH ops are idempotent per key and never undo newer device toggles", async () => {
  const h = await harness();
  try {
    const alice1Tokens = await h.login("alice");
    const alice2Tokens = await h.login("alice");
    const alice1 = h.as(alice1Tokens);
    const alice2 = h.as(alice2Tokens);
    const sock2 = await listen(h, alice2Tokens.access_token);

    // Invalid ops payloads are refused with 400 invalid_experimental without mutating state.
    for (const badOps of [null, [], { "bad-key": "op-1" }, { board: 123 }, { board: "" }, { board: "x".repeat(129) }]) {
      const res = await alice1("PATCH", "/v1/me/experimental", { experimental: { board: true }, ops: badOps });
      assert.equal(res.status, 400, JSON.stringify(badOps));
      assert.deepEqual(await res.json(), { error: "invalid_experimental" });
    }
    assert.deepEqual(await (await alice1("GET", "/v1/me/experimental")).json(), { experimental: {}, rev: 0 });

    // Device A enables board (rev 1); HTTP reply is assumed dropped.
    const r1 = await alice1("PATCH", "/v1/me/experimental", { experimental: { board: true }, ops: { board: "op-a1" } });
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { experimental: { board: true }, rev: 1 });
    assert.deepEqual(await sock2.take(), [{ type: "experimental", experimental: { board: true }, rev: 1 }]);

    // GET /v1/me/experimental never leaks recent_ops.
    assert.deepEqual(await (await alice2("GET", "/v1/me/experimental")).json(), { experimental: { board: true }, rev: 1 });

    // Device B turns board off explicitly (rev 2).
    const r2 = await alice2("PATCH", "/v1/me/experimental", { experimental: { board: false }, ops: { board: "op-b1" } });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { experimental: { board: false }, rev: 2 });
    assert.deepEqual(await sock2.take(), [{ type: "experimental", experimental: { board: false }, rev: 2 }]);

    // Device A replays op-a1: skipped as already applied, rev stays 2, no event pushed.
    const replay = await alice1("PATCH", "/v1/me/experimental", { experimental: { board: true }, ops: { board: "op-a1" } });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { experimental: { board: false }, rev: 2 });
    assert.deepEqual(await sock2.take(), []);

    // Mixed batch: op-a1 (already applied) + op-a2 (new telegram: true) applies only telegram -> rev 3.
    const mixed = await alice1("PATCH", "/v1/me/experimental", {
      experimental: { board: true, telegram: true },
      ops: { board: "op-a1", telegram: "op-a2" },
    });
    assert.equal(mixed.status, 200);
    assert.deepEqual(await mixed.json(), { experimental: { board: false, telegram: true }, rev: 3 });
    assert.deepEqual(await sock2.take(), [{ type: "experimental", experimental: { board: false, telegram: true }, rev: 3 }]);

    // No-op write with opId is still recorded so a later replay after another device flips does not undo B.
    const noop = await alice1("PATCH", "/v1/me/experimental", { experimental: { commaLook: false }, ops: { commaLook: "op-a-noop" } });
    assert.equal(noop.status, 200);
    assert.deepEqual(await noop.json(), { experimental: { board: false, commaLook: false, telegram: true }, rev: 4 });
    const noop2 = await alice1("PATCH", "/v1/me/experimental", { experimental: { commaLook: false }, ops: { commaLook: "op-a-noop2" } });
    assert.equal(noop2.status, 200);
    assert.deepEqual(await noop2.json(), { experimental: { board: false, commaLook: false, telegram: true }, rev: 4 });
    const flipOn = await alice2("PATCH", "/v1/me/experimental", { experimental: { commaLook: true }, ops: { commaLook: "op-b-on" } });
    assert.equal(flipOn.status, 200);
    assert.deepEqual(await flipOn.json(), { experimental: { board: false, commaLook: true, telegram: true }, rev: 5 });
    const replayNoop = await alice1("PATCH", "/v1/me/experimental", { experimental: { commaLook: false }, ops: { commaLook: "op-a-noop2" } });
    assert.equal(replayNoop.status, 200);
    assert.deepEqual(await replayNoop.json(), { experimental: { board: false, commaLook: true, telegram: true }, rev: 5 });

    sock2.ws.close();
  } finally {
    await h.close();
  }
});

test("experimental recent_ops keeps 64 recent opIds and evicts the oldest beyond the cap", async () => {
  const h = await harness();
  try {
    const alice1 = h.as(await h.login("alice"));
    const alice2 = h.as(await h.login("alice"));

    const r1 = await alice1("PATCH", "/v1/me/experimental", { experimental: { board: true }, ops: { board: "op-old" } });
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { experimental: { board: true }, rev: 1 });

    const r2 = await alice2("PATCH", "/v1/me/experimental", { experimental: { board: false }, ops: { board: "op-flip" } });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { experimental: { board: false }, rev: 2 });

    // 62 more ops + op-flip = 63 newer ops + op-old = 64 total retained in recent_ops.
    for (let i = 0; i < 62; i++) {
      const res = await alice2("PATCH", "/v1/me/experimental", { experimental: { board: false }, ops: { board: `op-pad-${i}` } });
      assert.equal(res.status, 200);
    }

    const stillDeduped = await alice1("PATCH", "/v1/me/experimental", { experimental: { board: true }, ops: { board: "op-old" } });
    assert.equal(stillDeduped.status, 200);
    assert.deepEqual(await stillDeduped.json(), { experimental: { board: false }, rev: 2 });

    // One more distinct op evicts op-old from the 64-entry ring buffer.
    const evict = await alice2("PATCH", "/v1/me/experimental", { experimental: { board: false }, ops: { board: "op-pad-62" } });
    assert.equal(evict.status, 200);
    assert.deepEqual(await evict.json(), { experimental: { board: false }, rev: 2 });

    const replayed = await alice1("PATCH", "/v1/me/experimental", { experimental: { board: true }, ops: { board: "op-old" } });
    assert.equal(replayed.status, 200);
    assert.deepEqual(await replayed.json(), { experimental: { board: true }, rev: 3 });
  } finally {
    await h.close();
  }
});

test("/v1/me answers without the experimental switches while the account's object runs a revision from before them, and fails for any other fault", async () => {
  const h = await harness();
  try {
    const tokens = await h.login("alice");
    const alice = h.as(tokens);
    assert.equal((await alice("PATCH", "/v1/me/experimental", { experimental: { board: true } })).status, 200);
    const account = await h.object("ACCOUNTS", tokens.subject);

    await account.failExperimentalState("missing");
    const during = await alice("GET", "/v1/me");
    assert.equal(during.status, 200);
    const me = (await during.json()) as Record<string, unknown>;
    assert.equal("user_experimental" in me, false);
    assert.ok(Array.isArray(me.workspaces) && Array.isArray(me.invitations), "the rest of the answer is whole");

    await account.failExperimentalState("broken");
    assert.equal((await alice("GET", "/v1/me")).status, 500);

    await account.failExperimentalState("");
    const after = (await (await alice("GET", "/v1/me")).json()) as Record<string, unknown>;
    assert.deepEqual(after.user_experimental, { experimental: { board: true }, rev: 1 });
  } finally {
    await h.close();
  }
});

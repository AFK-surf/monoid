// Account-level Classic mode switches (GET/PATCH /v1/me/classic, /v1/me user_classic, /v1/events classic, moveExport/moveImport, DELETE /v1/me).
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
    if (parsed.type === "classic") got.push(parsed);
  });
  return {
    ws,
    async take(): Promise<AccountEvent[]> {
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

test("classic mode switches sync per account with monotonic rev, merge, validation, and /v1/events push", async () => {
  const h = await harness();
  try {
    const aliceTokens1 = await h.login("alice");
    const aliceTokens2 = await h.login("alice");
    const bobTokens = await h.login("bob");
    const alice1 = h.as(aliceTokens1);
    const alice2 = h.as(aliceTokens2);
    const bob = h.as(bobTokens);

    // Unauthenticated requests are refused.
    assert.equal((await h.fetch("/v1/me/classic")).status, 401);
    assert.equal(
      (await h.fetch("/v1/me/classic", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ classic: { stopOnEmpty: true } }),
      })).status,
      401,
    );

    // Fresh account: rev 0, empty classic, omitted from /v1/me.
    assert.deepEqual(await (await alice1("GET", "/v1/me/classic")).json(), { classic: {}, rev: 0 });
    const initialMe = (await (await alice1("GET", "/v1/me")).json()) as Record<string, unknown>;
    assert.equal("user_classic" in initialMe, false);

    // Invalid payloads are refused without bumping rev.
    for (const bad of [{}, { classic: null }, { classic: [] }, { classic: { nope: true } }, { classic: { stopOnEmpty: "yes" } }, { classic: { escStop: 1 } }]) {
      const res = await alice1("PATCH", "/v1/me/classic", bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.deepEqual(await res.json(), { error: "invalid_classic" });
    }
    assert.deepEqual(await (await alice1("GET", "/v1/me/classic")).json(), { classic: {}, rev: 0 });

    const aliceSock2 = await listen(h, aliceTokens2.access_token);
    const bobSock = await listen(h, bobTokens.access_token);

    // Partial PATCH #1: stopOnEmpty -> true.
    const p1 = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true } });
    assert.equal(p1.status, 200);
    assert.deepEqual(await p1.json(), { classic: { stopOnEmpty: true }, rev: 1 });
    assert.deepEqual(((await (await alice2("GET", "/v1/me")).json()) as Record<string, unknown>).user_classic, {
      classic: { stopOnEmpty: true },
      rev: 1,
    });
    assert.deepEqual(await aliceSock2.take(), [{ type: "classic", classic: { stopOnEmpty: true }, rev: 1 }]);
    assert.deepEqual(await bobSock.take(), []);
    assert.deepEqual(await (await bob("GET", "/v1/me/classic")).json(), { classic: {}, rev: 0 });

    // Partial PATCH #2: merges with existing state.
    const p2 = await alice2("PATCH", "/v1/me/classic", { classic: { escStop: true } });
    assert.equal(p2.status, 200);
    assert.deepEqual(await p2.json(), { classic: { escStop: true, stopOnEmpty: true }, rev: 2 });
    assert.deepEqual(await aliceSock2.take(), [{ type: "classic", classic: { escStop: true, stopOnEmpty: true }, rev: 2 }]);

    // Idempotent no-op PATCHes do not bump rev or push duplicate events.
    assert.deepEqual(await (await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true } })).json(), {
      classic: { escStop: true, stopOnEmpty: true },
      rev: 2,
    });
    assert.deepEqual(await (await alice1("PATCH", "/v1/me/classic", { classic: { workingStop: false } })).json(), {
      classic: { escStop: true, stopOnEmpty: true },
      rev: 2,
    });
    assert.deepEqual(await aliceSock2.take(), []);

    // Clearing all switches bumps rev to 3 and keeps user_classic in /v1/me so offline devices turn OFF too.
    const p3 = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: false, escStop: null } });
    assert.equal(p3.status, 200);
    assert.deepEqual(await p3.json(), { classic: {}, rev: 3 });
    assert.deepEqual(((await (await alice2("GET", "/v1/me")).json()) as Record<string, unknown>).user_classic, {
      classic: {},
      rev: 3,
    });
    assert.deepEqual(await aliceSock2.take(), [{ type: "classic", classic: {}, rev: 3 }]);
    assert.deepEqual(await bobSock.take(), []);

    aliceSock2.ws.close();
    bobSock.ws.close();
  } finally {
    await h.close();
  }
});

test("classic mode switches migrate across clouds and are erased on account deletion", async () => {
  const from = await harness();
  const into = await harness({ moving: true, signingKey: from.signingKey });
  try {
    const aliceTokens = await from.login("alice");
    const alice = from.as(aliceTokens);
    assert.deepEqual(await (await alice("PATCH", "/v1/me/classic", { classic: { composerOpen: true, autoScroll: true } })).json(), {
      classic: { autoScroll: true, composerOpen: true },
      rev: 1,
    });

    const admin = (h: Harness) => ({ authorization: `Bearer ${h.adminToken}` });
    await from.setMoving(true);
    const exported = (await (await from.fetch("/v1/admin/move/export", { method: "POST", headers: admin(from) })).json()) as {
      accounts: Record<string, Record<string, unknown>>;
    };
    const [sub] = Object.keys(exported.accounts);
    assert.deepEqual(exported.accounts[sub!]!["user-classic"], {
      classic: { autoScroll: true, composerOpen: true },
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
    assert.deepEqual(await (await movedAlice("GET", "/v1/me/classic")).json(), {
      classic: { autoScroll: true, composerOpen: true },
      rev: 1,
    });

    // Deleting the account erases user-classic completely.
    assert.deepEqual(await (await movedAlice("DELETE", "/v1/me")).json(), { deleted: true });
    const recreated = into.as(await into.login("alice"));
    assert.deepEqual(await (await recreated("GET", "/v1/me/classic")).json(), { classic: {}, rev: 0 });
    assert.equal("user_classic" in ((await (await recreated("GET", "/v1/me")).json()) as Record<string, unknown>), false);
  } finally {
    await from.close();
    await into.close();
  }
});

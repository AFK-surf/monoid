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

async function listenAdmin(h: Harness, token: string) {
  const response = await h.fetchAdmin("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` },
  });
  assert.equal(response.status, 101);
  assert.equal(response.headers.get("sec-websocket-protocol"), "stillfail-events");
  const ws = response.webSocket!;
  ws.accept();
  const got: string[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    got.push(event.data as string);
  });
  return {
    ws,
    async take(): Promise<string[]> {
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

const ZERO_SWITCHES = {
  autoScroll: 0,
  composerOpen: 0,
  escStop: 0,
  instantReply: 0,
  stopOnEmpty: 0,
  workingStop: 0,
};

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

test("classic mode PATCH ops are idempotent per key and never undo newer device toggles", async () => {
  const h = await harness();
  try {
    const alice1Tokens = await h.login("alice");
    const alice2Tokens = await h.login("alice");
    const alice1 = h.as(alice1Tokens);
    const alice2 = h.as(alice2Tokens);
    const sock2 = await listen(h, alice2Tokens.access_token);

    // Invalid ops payloads are refused with 400 invalid_classic without mutating state.
    for (const badOps of [null, [], { unknown: "op-1" }, { stopOnEmpty: 123 }, { stopOnEmpty: "" }, { stopOnEmpty: "x".repeat(129) }]) {
      const res = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true }, ops: badOps });
      assert.equal(res.status, 400, JSON.stringify(badOps));
      assert.deepEqual(await res.json(), { error: "invalid_classic" });
    }
    assert.deepEqual(await (await alice1("GET", "/v1/me/classic")).json(), { classic: {}, rev: 0 });

    // Device A enables stopOnEmpty (rev 1); HTTP reply is assumed dropped.
    const r1 = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true }, ops: { stopOnEmpty: "op-a1" } });
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { classic: { stopOnEmpty: true }, rev: 1 });
    assert.deepEqual(await sock2.take(), [{ type: "classic", classic: { stopOnEmpty: true }, rev: 1 }]);

    // GET /v1/me/classic never leaks recent_ops.
    assert.deepEqual(await (await alice2("GET", "/v1/me/classic")).json(), { classic: { stopOnEmpty: true }, rev: 1 });

    // Device B turns stopOnEmpty off (rev 2).
    const r2 = await alice2("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: false }, ops: { stopOnEmpty: "op-b1" } });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { classic: {}, rev: 2 });
    assert.deepEqual(await sock2.take(), [{ type: "classic", classic: {}, rev: 2 }]);

    // Device A replays op-a1: skipped as already applied, rev stays 2, no event pushed.
    const replay = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true }, ops: { stopOnEmpty: "op-a1" } });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { classic: {}, rev: 2 });
    assert.deepEqual(await sock2.take(), []);

    // Mixed batch: op-a1 (already applied) + op-a2 (new escStop: true) applies only escStop -> rev 3.
    const mixed = await alice1("PATCH", "/v1/me/classic", {
      classic: { stopOnEmpty: true, escStop: true },
      ops: { stopOnEmpty: "op-a1", escStop: "op-a2" },
    });
    assert.equal(mixed.status, 200);
    assert.deepEqual(await mixed.json(), { classic: { escStop: true }, rev: 3 });
    assert.deepEqual(await sock2.take(), [{ type: "classic", classic: { escStop: true }, rev: 3 }]);

    // No-op write with opId is still recorded so a later replay after another device flips does not undo B.
    const noop = await alice1("PATCH", "/v1/me/classic", { classic: { autoScroll: false }, ops: { autoScroll: "op-a-noop" } });
    assert.equal(noop.status, 200);
    assert.deepEqual(await noop.json(), { classic: { escStop: true }, rev: 3 });
    const flipOn = await alice2("PATCH", "/v1/me/classic", { classic: { autoScroll: true }, ops: { autoScroll: "op-b-on" } });
    assert.equal(flipOn.status, 200);
    assert.deepEqual(await flipOn.json(), { classic: { autoScroll: true, escStop: true }, rev: 4 });
    const replayNoop = await alice1("PATCH", "/v1/me/classic", { classic: { autoScroll: false }, ops: { autoScroll: "op-a-noop" } });
    assert.equal(replayNoop.status, 200);
    assert.deepEqual(await replayNoop.json(), { classic: { autoScroll: true, escStop: true }, rev: 4 });

    sock2.ws.close();
  } finally {
    await h.close();
  }
});

test("classic mode recent_ops keeps 64 recent opIds and evicts the oldest beyond the cap", async () => {
  const h = await harness();
  try {
    const alice1 = h.as(await h.login("alice"));
    const alice2 = h.as(await h.login("alice"));

    const r1 = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true }, ops: { stopOnEmpty: "op-old" } });
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { classic: { stopOnEmpty: true }, rev: 1 });

    const r2 = await alice2("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: false }, ops: { stopOnEmpty: "op-flip" } });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { classic: {}, rev: 2 });

    // 62 more ops + op-flip = 63 newer ops + op-old = 64 total retained in recent_ops.
    for (let i = 0; i < 62; i++) {
      const res = await alice2("PATCH", "/v1/me/classic", { classic: { autoScroll: false }, ops: { autoScroll: `op-pad-${i}` } });
      assert.equal(res.status, 200);
    }

    const stillDeduped = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true }, ops: { stopOnEmpty: "op-old" } });
    assert.equal(stillDeduped.status, 200);
    assert.deepEqual(await stillDeduped.json(), { classic: {}, rev: 2 });

    // One more distinct op evicts op-old from the 64-entry ring buffer.
    const evict = await alice2("PATCH", "/v1/me/classic", { classic: { autoScroll: false }, ops: { autoScroll: "op-pad-62" } });
    assert.equal(evict.status, 200);
    assert.deepEqual(await evict.json(), { classic: {}, rev: 2 });

    const replayedAfterEviction = await alice1("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true }, ops: { stopOnEmpty: "op-old" } });
    assert.equal(replayedAfterEviction.status, 200);
    assert.deepEqual(await replayedAfterEviction.json(), { classic: { stopOnEmpty: true }, rev: 3 });
  } finally {
    await h.close();
  }
});

test("classic mode adoption is counted in admin overview, filtered in admin users, self-heals on /v1/me, survives move, and clears on delete", async () => {
  const from = await harness();
  const into = await harness({ moving: true, signingKey: from.signingKey });
  try {
    const aliceTokens = await from.login("alice");
    const bobTokens = await from.login("bob");
    const charlieTokens = await from.login("charlie");
    const alice = from.as(aliceTokens);
    const bob = from.as(bobTokens);
    const admin = from.as(aliceTokens, "admin");

    // Register alice as the console operator and listen on admin events.
    assert.equal((await admin("GET", "/v1/me")).status, 200);
    const adminSock = await listenAdmin(from, aliceTokens.access_token);
    await adminSock.take();

    // Fresh cloud reports zero Classic Mode users and switches.
    const emptyOverview = (await (await admin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(emptyOverview.classic, { users: 0, switches: ZERO_SWITCHES });
    const emptyPage = (await (await admin("GET", "/v1/admin/users?limit=50&filter=classic")).json()) as {
      counts: { classic: number };
      users: { sub: string }[];
    };
    assert.equal(emptyPage.counts.classic, 0);
    assert.deepEqual(emptyPage.users, []);

    // Alice enables stopOnEmpty + escStop, Bob enables stopOnEmpty + composerOpen, Charlie leaves all off.
    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true, escStop: true } })).status, 200);
    const aliceMsgs = await adminSock.take();
    assert.ok(aliceMsgs.includes(JSON.stringify({ type: "admin", lists: ["users"] })), JSON.stringify(aliceMsgs));
    assert.equal((await bob("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true, composerOpen: true } })).status, 200);
    await adminSock.take();

    const overview1 = (await (await admin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(overview1.classic, {
      users: 2,
      switches: { ...ZERO_SWITCHES, composerOpen: 1, escStop: 1, stopOnEmpty: 2 },
    });

    const filtered = (await (await admin("GET", "/v1/admin/users?limit=50&filter=classic")).json()) as {
      counts: { classic: number };
      users: { sub: string; classic?: string[] }[];
    };
    assert.equal(filtered.counts.classic, 2);
    assert.deepEqual(
      filtered.users.map((u) => [u.sub, u.classic]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        [aliceTokens.subject, ["escStop", "stopOnEmpty"]],
        [bobTokens.subject, ["composerOpen", "stopOnEmpty"]],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );

    const allUsers = (await (await admin("GET", "/v1/admin/users?limit=50")).json()) as {
      users: { sub: string; classic?: string[] }[];
    };
    const charlieRow = allUsers.users.find((u) => u.sub === charlieTokens.subject)!;
    assert.equal("classic" in charlieRow, false);

    const aliceDetail = (await (await admin("GET", `/v1/admin/users/${aliceTokens.subject}`)).json()) as {
      user: { classic?: string[] };
    };
    assert.deepEqual(aliceDetail.user.classic, ["escStop", "stopOnEmpty"]);

    // Turning off one switch updates switch counts without dropping user count.
    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { escStop: false } })).status, 200);
    const overview2 = (await (await admin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(overview2.classic, {
      users: 2,
      switches: { ...ZERO_SWITCHES, composerOpen: 1, stopOnEmpty: 2 },
    });

    // Turning off Alice's last switch drops classic.users to 1 and omits classic on Alice.
    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: false } })).status, 200);
    const overview3 = (await (await admin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(overview3.classic, {
      users: 1,
      switches: { ...ZERO_SWITCHES, composerOpen: 1, stopOnEmpty: 1 },
    });
    const aliceDetailOff = (await (await admin("GET", `/v1/admin/users/${aliceTokens.subject}`)).json()) as {
      user: { classic?: string[] };
    };
    assert.equal("classic" in aliceDetailOff.user, false);

    // Stale rev is ignored (Alice is already at rev 3).
    const dir = await from.object("DIRECTORY", "primary");
    await dir.userClassicChanged(aliceTokens.subject, { autoScroll: true }, 1, false);
    const overviewAfterStale = (await (await admin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(overviewAfterStale.classic, overview3.classic);

    // GET /v1/me self-heals a cleared Directory copy without leaking classic_rev.
    await dir.sqlRun("UPDATE users SET classic = NULL, classic_rev = NULL WHERE sub = ?", bobTokens.subject);
    const bobMe = (await (await bob("GET", "/v1/me")).json()) as Record<string, unknown>;
    assert.equal("classic_rev" in bobMe, false);
    assert.deepEqual(bobMe.user_classic, { classic: { composerOpen: true, stopOnEmpty: true }, rev: 1 });
    const overviewHealed = (await (await admin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(overviewHealed.classic, overview3.classic);

    // Cloud move preserves Directory classic counts and filter results.
    await from.setMoving(true);
    const authHeader = (h: Harness) => ({ authorization: `Bearer ${h.adminToken}` });
    const exported = await (await from.fetch("/v1/admin/move/export", { method: "POST", headers: authHeader(from) })).json();
    assert.equal(
      (await into.fetch("/v1/admin/move/import", {
        method: "POST",
        headers: { ...authHeader(into), "content-type": "application/json" },
        body: JSON.stringify(exported),
      })).status,
      200,
    );
    await into.setMoving(false);
    const intoAdmin = into.as(aliceTokens, "admin");
    const intoOverview = (await (await intoAdmin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(intoOverview.classic, overview3.classic);
    const intoFiltered = (await (await intoAdmin("GET", "/v1/admin/users?limit=50&filter=classic")).json()) as {
      counts: { classic: number };
      users: { sub: string; classic?: string[] }[];
    };
    assert.equal(intoFiltered.counts.classic, 1);
    assert.deepEqual(intoFiltered.users.map((u) => [u.sub, u.classic]), [[bobTokens.subject, ["composerOpen", "stopOnEmpty"]]]);

    // Deleting Bob removes his classic count from overview.
    assert.deepEqual(await (await into.as(bobTokens)("DELETE", "/v1/me")).json(), { deleted: true });
    const afterDelete = (await (await intoAdmin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(afterDelete.classic, { users: 0, switches: ZERO_SWITCHES });

    adminSock.ws.close();
  } finally {
    await from.close();
    await into.close();
  }
});

test("classic mode persists counts and pushes events when DIRECTORY_SOCKETS=primary", async () => {
  const h = await harness();
  try {
    const mode = await h.fetch("/__test/sockets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ where: "primary" }),
    });
    assert.equal(mode.status, 200);
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const admin = h.as(aliceTokens, "admin");
    const sock = await listen(h, aliceTokens.access_token);

    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { instantReply: true } })).status, 200);
    assert.deepEqual(await sock.take(), [{ type: "classic", classic: { instantReply: true }, rev: 1 }]);
    const overview = (await (await admin("GET", "/v1/admin/overview")).json()) as {
      classic: { users: number; switches: Record<string, number> };
    };
    assert.deepEqual(overview.classic, { users: 1, switches: { ...ZERO_SWITCHES, instantReply: 1 } });

    sock.ws.close();
  } finally {
    await h.fetch("/__test/sockets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ where: "objects" }),
    });
    await h.close();
  }
});

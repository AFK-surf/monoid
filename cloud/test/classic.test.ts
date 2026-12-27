// Account-level Classic mode switches (GET/PATCH /v1/me/classic, /v1/me user_classic, /v1/events classic, moveExport/moveImport, DELETE /v1/me) and hourly adoption telemetry.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import type { AccountEvent } from "../src/types.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));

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
  agentClickModel: 0,
  autoScroll: 0,
  composerOpen: 0,
  escStop: 0,
  instantReply: 0,
  modelInstant: 0,
  stopOnEmpty: 0,
  workingStop: 0,
};

const ZERO_LOG_SWITCHES = {
  "log.switch_agentClickModel": 0,
  "log.switch_autoScroll": 0,
  "log.switch_composerOpen": 0,
  "log.switch_escStop": 0,
  "log.switch_instantReply": 0,
  "log.switch_modelInstant": 0,
  "log.switch_stopOnEmpty": 0,
  "log.switch_workingStop": 0,
};

const ZERO_SPAN_SWITCHES = {
  "stillfail.classic.switch.agentClickModel": 0,
  "stillfail.classic.switch.autoScroll": 0,
  "stillfail.classic.switch.composerOpen": 0,
  "stillfail.classic.switch.escStop": 0,
  "stillfail.classic.switch.instantReply": 0,
  "stillfail.classic.switch.modelInstant": 0,
  "stillfail.classic.switch.stopOnEmpty": 0,
  "stillfail.classic.switch.workingStop": 0,
};

function fakeGoogle(status = 200) {
  const got: { url: string; headers: Record<string, string>; body: any }[] = [];
  const waiting = new Set<() => void>();
  const answer = async (request: Request) => {
    got.push({ url: request.url, headers: Object.fromEntries(request.headers), body: JSON.parse(await request.text()) });
    for (const wake of waiting) wake();
    return new Response("{}", { status });
  };
  const until = async <T>(find: (g: typeof got) => T | undefined): Promise<T> => {
    for (;;) {
      const found = find(got);
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => {
        const wake = () => (waiting.delete(wake), resolve());
        waiting.add(wake);
      });
    }
  };
  return { got, answer, until };
}

const readAttrs = (a: any[]) =>
  Object.fromEntries(a.map((x: any) => [x.key, x.value.stringValue ?? x.value.boolValue ?? (x.value.intValue !== undefined ? Number(x.value.intValue) : x.value.doubleValue)]));
const ownSpans = (got: { url: string; body: any }[], name: string) =>
  got.filter((g) => g.url.endsWith("/v1/traces")).flatMap((g) => g.body.resourceSpans[0].scopeSpans[0].spans).filter((s: any) => s.name === name).map((s: any) => ({ ...s, at: readAttrs(s.attributes) }));
const ownLines = (got: { url: string; body: any }[], message: string) =>
  got.filter((g) => g.url.endsWith("/v1/logs")).flatMap((g) => g.body.resourceLogs[0].scopeLogs[0].logRecords).filter((r: any) => r.body.stringValue === message).map((r: any) => ({ ...r, at: readAttrs(r.attributes) }));

async function runClassicCron(h: Harness, google: ReturnType<typeof fakeGoogle>, minute: number, expectCount: number) {
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, minute)) })).outcome, "ok");
  const line = (await google.until((got) => {
    const found = ownLines(got, "classic adoption");
    return found.length >= expectCount ? found : undefined;
  }))[expectCount - 1]!;
  const span = (await google.until((got) => {
    const found = ownSpans(got, "cloud.classic.adoption");
    return found.length >= expectCount ? found : undefined;
  }))[expectCount - 1]!;
  return { line, span };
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

test("classic mode adoption reports hourly aggregate counts to Cloud Logging and Cloud Trace without admin UI exposure or PII", async () => {
  const fromGoogle = fakeGoogle();
  const intoGoogle = fakeGoogle();
  const from = await harness({ telemetry: fromGoogle.answer });
  const into = await harness({ moving: true, signingKey: from.signingKey, telemetry: intoGoogle.answer });
  const noTel = await harness();
  try {
    const aliceTokens = await from.login("alice");
    const bobTokens = await from.login("bob");
    const charlieTokens = await from.login("charlie");
    const alice = from.as(aliceTokens);
    const bob = from.as(bobTokens);
    const charlie = from.as(charlieTokens);
    const admin = from.as(aliceTokens, "admin");
    const dir = await from.object("DIRECTORY", "primary");

    // Mark alice and bob active (within 7d) and charlie stale (>7d ago).
    const now = from.now();
    await dir.sqlRun("UPDATE users SET last_seen = ? WHERE sub IN (?, ?)", now, aliceTokens.subject, bobTokens.subject);
    await dir.sqlRun("UPDATE users SET last_seen = ? WHERE sub = ?", now - 8 * 86_400, charlieTokens.subject);

    // Register alice as the console operator and listen on admin events.
    assert.equal((await admin("GET", "/v1/me")).status, 200);
    const adminSock = await listenAdmin(from, aliceTokens.access_token);
    await adminSock.take();

    // Admin Console endpoints do not expose Classic Mode fields or counts.
    const overview = (await (await admin("GET", "/v1/admin/overview")).json()) as Record<string, unknown>;
    assert.equal("classic" in overview, false);
    const usersPage = (await (await admin("GET", "/v1/admin/users?limit=50")).json()) as {
      counts: Record<string, unknown>;
      users: Record<string, unknown>[];
    };
    assert.equal("classic" in usersPage.counts, false);
    for (const row of usersPage.users) assert.equal("classic" in row, false);
    const aliceDetail = (await (await admin("GET", `/v1/admin/users/${aliceTokens.subject}`)).json()) as {
      user: Record<string, unknown>;
    };
    assert.equal("classic" in aliceDetail.user, false);

    // Minute 16 does not emit Classic mode adoption telemetry.
    const api = (await from.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
    assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 16)) })).outcome, "ok");
    await from.waited();
    assert.equal(ownLines(fromGoogle.got, "classic adoption").length, 0);
    assert.equal(ownSpans(fromGoogle.got, "cloud.classic.adoption").length, 0);

    // Minute 17 emits zero baseline with 3 total users (2 active in 7d).
    const base = await runClassicCron(from, fromGoogle, 17, 1);
    assert.equal(base.line.severityText, "INFO");
    assert.deepEqual(base.line.at, {
      "log.target": "classic",
      "log.origin": "relay.example",
      "log.users_total": 3,
      "log.users_enabled": 0,
      "log.users_active_7d": 2,
      "log.users_enabled_active_7d": 0,
      ...ZERO_LOG_SWITCHES,
    });
    assert.equal(base.span.kind, 1);
    assert.deepEqual(base.span.status, { code: 1 });
    assert.deepEqual(base.span.at, {
      "stillfail.origin": "relay.example",
      "stillfail.classic.users_total": 3,
      "stillfail.classic.users_enabled": 0,
      "stillfail.classic.users_active_7d": 2,
      "stillfail.classic.users_enabled_active_7d": 0,
      ...ZERO_SPAN_SWITCHES,
    });

    // Alice (active): stopOnEmpty + escStop; Bob (active): stopOnEmpty + composerOpen; Charlie (stale): autoScroll.
    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true, escStop: true } })).status, 200);
    assert.equal((await bob("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: true, composerOpen: true } })).status, 200);
    assert.equal((await charlie("PATCH", "/v1/me/classic", { classic: { autoScroll: true } })).status, 200);

    // Toggling Classic mode does not emit admin console reload events.
    const adminMsgs = await adminSock.take();
    for (const raw of adminMsgs) {
      const parsed = JSON.parse(raw) as { type?: string; lists?: unknown };
      if (parsed.type === "admin" && Array.isArray(parsed.lists)) {
        assert.ok(!parsed.lists.includes("users"), raw);
      }
    }

    const r1 = await runClassicCron(from, fromGoogle, 17, 2);
    assert.deepEqual(r1.line.at, {
      "log.target": "classic",
      "log.origin": "relay.example",
      "log.users_total": 3,
      "log.users_enabled": 3,
      "log.users_active_7d": 2,
      "log.users_enabled_active_7d": 2,
      ...ZERO_LOG_SWITCHES,
      "log.switch_autoScroll": 1,
      "log.switch_composerOpen": 1,
      "log.switch_escStop": 1,
      "log.switch_stopOnEmpty": 2,
    });
    assert.deepEqual(r1.span.at, {
      "stillfail.origin": "relay.example",
      "stillfail.classic.users_total": 3,
      "stillfail.classic.users_enabled": 3,
      "stillfail.classic.users_active_7d": 2,
      "stillfail.classic.users_enabled_active_7d": 2,
      ...ZERO_SPAN_SWITCHES,
      "stillfail.classic.switch.autoScroll": 1,
      "stillfail.classic.switch.composerOpen": 1,
      "stillfail.classic.switch.escStop": 1,
      "stillfail.classic.switch.stopOnEmpty": 2,
    });

    // Zero PII in emitted telemetry payloads.
    const serialized = JSON.stringify([...ownLines(fromGoogle.got, "classic adoption"), ...ownSpans(fromGoogle.got, "cloud.classic.adoption")]);
    for (const secret of [aliceTokens.subject, bobTokens.subject, charlieTokens.subject, "alice@example.test", "bob@example.test", "charlie@example.test"]) {
      assert.ok(!serialized.includes(secret), `unexpected PII leaked in telemetry: ${secret}`);
    }

    // Admin endpoints remain clean after toggles.
    assert.equal("classic" in ((await (await admin("GET", `/v1/admin/users/${aliceTokens.subject}`)).json()) as { user: Record<string, unknown> }).user, false);

    // Turning off one switch updates switch counts without dropping enabled user counts.
    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { escStop: false } })).status, 200);
    const r2 = await runClassicCron(from, fromGoogle, 17, 3);
    assert.equal(r2.line.at["log.users_enabled"], 3);
    assert.equal(r2.line.at["log.users_enabled_active_7d"], 2);
    assert.equal(r2.line.at["log.switch_escStop"], 0);
    assert.equal(r2.line.at["log.switch_stopOnEmpty"], 2);

    // Turning off Alice's last switch drops enabled counts by 1.
    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { stopOnEmpty: false } })).status, 200);
    const r3 = await runClassicCron(from, fromGoogle, 17, 4);
    assert.deepEqual(r3.line.at, {
      "log.target": "classic",
      "log.origin": "relay.example",
      "log.users_total": 3,
      "log.users_enabled": 2,
      "log.users_active_7d": 2,
      "log.users_enabled_active_7d": 1,
      ...ZERO_LOG_SWITCHES,
      "log.switch_autoScroll": 1,
      "log.switch_composerOpen": 1,
      "log.switch_stopOnEmpty": 1,
    });

    // Stale rev is ignored (Alice is already at rev 3).
    await dir.userClassicChanged(aliceTokens.subject, { autoScroll: true }, 1, false);
    const afterStale = plain(await dir.classicAdoptionStats());
    assert.deepEqual(afterStale, {
      users_total: 3,
      users_enabled: 2,
      users_active_7d: 2,
      users_enabled_active_7d: 1,
      switches: { ...ZERO_SWITCHES, autoScroll: 1, composerOpen: 1, stopOnEmpty: 1 },
    });

    // GET /v1/me self-heals a cleared Directory copy without leaking classic_rev.
    await dir.sqlRun("UPDATE users SET classic = NULL, classic_rev = NULL WHERE sub = ?", bobTokens.subject);
    const bobMe = (await (await bob("GET", "/v1/me")).json()) as Record<string, unknown>;
    assert.equal("classic_rev" in bobMe, false);
    assert.deepEqual(bobMe.user_classic, { classic: { composerOpen: true, stopOnEmpty: true }, rev: 1 });
    assert.deepEqual(plain(await dir.classicAdoptionStats()), afterStale);

    // Malformed JSON, non-boolean values, unknown keys, and non-object JSON neither crash SQLite nor inflate counts.
    for (const badJson of ["{bad", '{"autoScroll":1,"unknown":true}', "[1]"]) {
      await dir.sqlRun("UPDATE users SET classic = ? WHERE sub = ?", badJson, aliceTokens.subject);
      assert.deepEqual(plain(await dir.classicAdoptionStats()), afterStale, badJson);
    }
    await dir.sqlRun("UPDATE users SET classic = NULL WHERE sub = ?", aliceTokens.subject);

    // Cloud move preserves exact telemetry counts on the target cloud.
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
    const moved = await runClassicCron(into, intoGoogle, 17, 1);
    assert.deepEqual(moved.line.at, r3.line.at);
    assert.deepEqual(moved.span.at, {
      "stillfail.origin": "relay.example",
      "stillfail.classic.users_total": 3,
      "stillfail.classic.users_enabled": 2,
      "stillfail.classic.users_active_7d": 2,
      "stillfail.classic.users_enabled_active_7d": 1,
      ...ZERO_SPAN_SWITCHES,
      "stillfail.classic.switch.autoScroll": 1,
      "stillfail.classic.switch.composerOpen": 1,
      "stillfail.classic.switch.stopOnEmpty": 1,
    });

    // Deleting Bob removes his classic counts from telemetry.
    assert.deepEqual(await (await into.as(bobTokens)("DELETE", "/v1/me")).json(), { deleted: true });
    const afterDelete = await runClassicCron(into, intoGoogle, 17, 2);
    assert.deepEqual(afterDelete.line.at, {
      "log.target": "classic",
      "log.origin": "relay.example",
      "log.users_total": 2,
      "log.users_enabled": 1,
      "log.users_active_7d": 1,
      "log.users_enabled_active_7d": 0,
      ...ZERO_LOG_SWITCHES,
      "log.switch_autoScroll": 1,
    });

    // Without GCP_TELEMETRY configured, scheduled at :17 still succeeds cleanly.
    const noTelApi = (await noTel.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
    assert.equal((await noTelApi.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 17)) })).outcome, "ok");

    adminSock.ws.close();
  } finally {
    await from.close();
    await into.close();
    await noTel.close();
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
    const dir = await h.object("DIRECTORY", "primary");
    const sock = await listen(h, aliceTokens.access_token);

    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { agentClickModel: true, instantReply: true, modelInstant: true } })).status, 200);
    assert.deepEqual(await sock.take(), [{ type: "classic", classic: { agentClickModel: true, instantReply: true, modelInstant: true }, rev: 1 }]);
    const stats = plain(await dir.classicAdoptionStats());
    assert.equal(stats.users_total, 1);
    assert.equal(stats.users_enabled, 1);
    assert.deepEqual(stats.switches, { ...ZERO_SWITCHES, agentClickModel: 1, instantReply: 1, modelInstant: 1 });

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

test("classic mode adoption telemetry handles empty users, FORWARD_TO, last_seen boundaries, workingStop, malformed JSON, and no-op PATCH self-heal", async () => {
  const google = fakeGoogle();
  const fwdGoogle = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  const fwd = await harness({
    forwardTo: "https://app.monoid.build",
    forwardSecret: "test-forward-secret",
    telemetry: fwdGoogle.answer,
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");

    // Empty users table (0 rows) reports zeroes cleanly.
    assert.deepEqual(plain(await dir.classicAdoptionStats()), {
      users_total: 0,
      users_enabled: 0,
      users_active_7d: 0,
      users_enabled_active_7d: 0,
      switches: ZERO_SWITCHES,
    });
    const emptyCron = await runClassicCron(h, google, 17, 1);
    assert.deepEqual(emptyCron.line.at, {
      "log.target": "classic",
      "log.origin": "relay.example",
      "log.users_total": 0,
      "log.users_enabled": 0,
      "log.users_active_7d": 0,
      "log.users_enabled_active_7d": 0,
      ...ZERO_LOG_SWITCHES,
    });
    assert.deepEqual(emptyCron.span.at, {
      "stillfail.origin": "relay.example",
      "stillfail.classic.users_total": 0,
      "stillfail.classic.users_enabled": 0,
      "stillfail.classic.users_active_7d": 0,
      "stillfail.classic.users_enabled_active_7d": 0,
      ...ZERO_SPAN_SWITCHES,
    });

    // FORWARD_TO clouds exit scheduled() early and emit no adoption telemetry.
    const fwdApi = (await fwd.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
    assert.equal((await fwdApi.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 17)) })).outcome, "ok");
    await fwd.waited();
    assert.equal(fwdGoogle.got.length, 0);

    // Enable workingStop on Alice and verify active-7d boundary semantics.
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    assert.equal((await alice("PATCH", "/v1/me/classic", { classic: { workingStop: true } })).status, 200);
    const now = h.now();

    // Inactive last_seen values: NULL, 0, -1, and exact 7d cutoff (now - 7 * 86_400).
    for (const seen of [null, 0, -1, now - 7 * 86_400]) {
      await dir.sqlRun("UPDATE users SET last_seen = ? WHERE sub = ?", seen, aliceTokens.subject);
      assert.deepEqual(plain(await dir.classicAdoptionStats()), {
        users_total: 1,
        users_enabled: 1,
        users_active_7d: 0,
        users_enabled_active_7d: 0,
        switches: { ...ZERO_SWITCHES, workingStop: 1 },
      }, `inactive last_seen=${seen}`);
    }

    // Active last_seen values: 1s inside window and future timestamp (negative clock skew).
    for (const seen of [now - 7 * 86_400 + 1, now + 60]) {
      await dir.sqlRun("UPDATE users SET last_seen = ? WHERE sub = ?", seen, aliceTokens.subject);
      assert.deepEqual(plain(await dir.classicAdoptionStats()), {
        users_total: 1,
        users_enabled: 1,
        users_active_7d: 1,
        users_enabled_active_7d: 1,
        switches: { ...ZERO_SWITCHES, workingStop: 1 },
      }, `active last_seen=${seen}`);
    }

    const withWorkingStop = await runClassicCron(h, google, 17, 2);
    assert.equal(withWorkingStop.line.at["log.switch_workingStop"], 1);
    assert.equal(withWorkingStop.span.at["stillfail.classic.switch.workingStop"], 1);

    // Additional malformed / non-boolean JSON strings and a BLOB neither crash nor inflate counts.
    const zeroEnabledActive = {
      users_total: 1,
      users_enabled: 0,
      users_active_7d: 1,
      users_enabled_active_7d: 0,
      switches: ZERO_SWITCHES,
    };
    for (const badJson of [
      "",
      "null",
      "true",
      "123",
      '"str"',
      '{"autoScroll":"true"}',
      '{"autoScroll":false}',
      '{"autoScroll":null}',
      '{"autoScroll":{}}',
      '{"autoScroll":[]}',
    ]) {
      await dir.sqlRun("UPDATE users SET classic = ? WHERE sub = ?", badJson, aliceTokens.subject);
      assert.deepEqual(plain(await dir.classicAdoptionStats()), zeroEnabledActive, `badJson=${badJson}`);
    }
    await dir.sqlRun("UPDATE users SET classic = X'7b7d' WHERE sub = ?", aliceTokens.subject);
    assert.deepEqual(plain(await dir.classicAdoptionStats()), zeroEnabledActive, "blob classic");

    // No-op PATCH self-heals a cleared Directory copy (res.changed === false, res.rev > 0).
    await dir.sqlRun("UPDATE users SET classic = NULL, classic_rev = NULL WHERE sub = ?", aliceTokens.subject);
    assert.deepEqual(plain(await dir.classicAdoptionStats()), zeroEnabledActive);
    const noop = await alice("PATCH", "/v1/me/classic", { classic: { workingStop: true } });
    assert.equal(noop.status, 200);
    assert.deepEqual(await noop.json(), { classic: { workingStop: true }, rev: 1 });
    assert.deepEqual(plain(await dir.classicAdoptionStats()), {
      users_total: 1,
      users_enabled: 1,
      users_active_7d: 1,
      users_enabled_active_7d: 1,
      switches: { ...ZERO_SWITCHES, workingStop: 1 },
    });
  } finally {
    await h.close();
    await fwd.close();
  }
});

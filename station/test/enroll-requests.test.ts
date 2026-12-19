import assert from "node:assert/strict";
import { test } from "node:test";
import { EnrollRequests, Refused } from "../src/enroll/requests.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { isSystemCard } from "../src/store/card-kinds.ts";
import { Store } from "../src/store/store.ts";

function setup() {
  let now = 1_700_000_000_000;
  const store = Store.open(":memory:");
  const notices: { session: string; text: string }[] = [];
  const systemCards = new SystemCards(store, (session, text) => notices.push({ session, text }));
  const session = "s1";
  store.insertSession({ key: session, connect: "ember", runtime: "codex", profile: "p", workspace: "/w/s", token: "s1", createdAt: 1, lastActiveAt: 1, ws: "ws1", createdBy: "alice@example.com" });
  const thread = store.openThread("ember", "CHAT", "t1", null, null);
  store.joinThread(thread.id, session, "ember");
  const hub = {
    store,
    chat: () => ({ post: async () => "ts1" }),
    shared: () => {},
    notify: (s: string, text: string) => notices.push({ session: s, text }),
    nextTs: () => `${Math.floor(now / 1000)}.${String(now % 1000).padStart(3, "0")}001`,
    systemCards,
  };
  const enroll = new EnrollRequests({ db: store.db, hub: hub as any, now: () => now });
  systemCards.start();
  return {
    store, enroll, notices, session, thread,
    advance: (ms: number) => { now += ms; },
    cleanup: async () => { await enroll.close(); store.close(); },
  };
}

test("station_enroll posts system card, enforces RBAC, delivers one-time commands without persisting tokens", async () => {
  const ctx = setup();
  try {
    const r = await ctx.enroll.ask(ctx.session, "ws1", "gpu-box", "full", "Install station on GPU box", undefined);
    assert.equal(r.status, "pending");
    assert.equal(r.mode, "full");
    assert.equal(r.person, "alice@example.com");
    assert.ok(r.cardTs);

    // Card is tracked as a pending system card.
    const row = ctx.store.db.prepare("SELECT card FROM entries WHERE thread = ? AND ts = ?").get(r.thread, r.cardTs) as { card: string };
    const card = JSON.parse(row.card);
    assert.equal(isSystemCard(card), true);
    assert.equal(card.enroll.request, r.id);
    assert.equal(card.enroll.name, "gpu-box");

    // Idempotent reuse of same pending (name, mode).
    const r2 = await ctx.enroll.ask(ctx.session, "ws1", "GPU-BOX", "full", "Again", undefined);
    assert.equal(r2.id, r.id);

    // Member cannot approve full station; viewer cannot approve at all.
    const memDenied = ctx.enroll.decide(r.id, "ws1", { sub: "u_mem", email: "bob@example.com", role: "member" }, true, { token: "tok_secret_123" });
    assert.equal(memDenied.ok, false);
    if (!memDenied.ok) assert.equal(memDenied.status, 403);

    const viewDenied = ctx.enroll.decide(r.id, "ws1", { sub: "u_view", email: "v@example.com", role: "viewer" }, false);
    assert.equal(viewDenied.ok, false);
    if (!viewDenied.ok) assert.equal(viewDenied.status, 403);

    // Owner approves full station with one-time install commands.
    const ok = ctx.enroll.decide(r.id, "ws1", { sub: "u_own", email: "alice@example.com", role: "owner" }, true, {
      name: "gpu-box",
      token: "tok_secret_123",
      expiresAt: "2026-12-20T00:00:00Z",
      install: "curl -fsSL https://still.fail/install.sh | sh -s -- --token tok_secret_123",
      installWindows: "irm https://still.fail/install.ps1 | iex",
      installDocker: "docker run stillfail --token tok_secret_123",
      command: "stillfail enroll --token tok_secret_123",
      lock: true,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.request.status, "approved");
      assert.equal(ok.request.by, "alice@example.com");
    }

    // Notice contains commands and security reminder, and token is NOT persisted in DB or card!
    assert.equal(ctx.notices.length, 1);
    assert.match(ctx.notices[0]!.text, /tok_secret_123/);
    assert.match(ctx.notices[0]!.text, /safe mode/i);
    assert.match(ctx.notices[0]!.text, /Never paste/i);

    const allCards = (ctx.store.db.prepare("SELECT card FROM entries WHERE thread = ? AND card IS NOT NULL ORDER BY n DESC").all(r.thread) as { card: string }[]);
    assert.equal(allCards.some((c) => c.card.includes("tok_secret_123")), false, "token must never be saved in card");
    const parsedAfter = JSON.parse(allCards[0]!.card);
    assert.equal(parsedAfter.enroll.outcome.status, "approved");
    assert.equal(parsedAfter.enroll.outcome.by, "alice@example.com");

    const dbRow = JSON.stringify(ctx.store.db.prepare("SELECT * FROM enroll_requests WHERE id = ?").get(r.id));
    assert.equal(dbRow.includes("tok_secret_123"), false, "token must never be saved in DB");

    // Re-deciding is refused as gone.
    const again = ctx.enroll.decide(r.id, "ws1", { sub: "u_own", email: "alice@example.com", role: "owner" }, false);
    assert.equal(again.ok, false);
  } finally {
    await ctx.cleanup();
  }
});

test("station_enroll allows member approval for tasks mode, supports cancel, validation, and 24h expiry", async () => {
  const ctx = setup();
  try {
    await assert.rejects(() => ctx.enroll.ask(ctx.session, "ws1", "bad\nname", "full", "why", undefined), Refused);
    await assert.rejects(() => ctx.enroll.ask(ctx.session, "ws1", "ok", "invalid", "why", undefined), Refused);

    const r = await ctx.enroll.ask(ctx.session, "ws1", "rig-1", "tasks", "Run GPU jobs", "bob@example.com");
    assert.equal(r.mode, "tasks");
    const ok = ctx.enroll.decide(r.id, "ws1", { sub: "u_mem", email: "bob@example.com", role: "member" }, true, {
      token: "tok_rig_1",
      install: "curl ... --token tok_rig_1",
    });
    assert.equal(ok.ok, true);

    const rCancel = await ctx.enroll.ask(ctx.session, "ws1", "temp-box", "full", "Testing cancel", undefined);
    const msg = ctx.enroll.cancel(ctx.session, rCancel.id);
    assert.match(msg, /Withdrew/);
    assert.equal(ctx.enroll.get(rCancel.id)?.status, "withdrawn");

    const rExp = await ctx.enroll.ask(ctx.session, "ws1", "old-box", "full", "Testing expiry", undefined);
    ctx.advance(86_400_000 + 1000);
    const late = ctx.enroll.decide(rExp.id, "ws1", { sub: "u_own", email: "alice@example.com", role: "owner" }, false);
    assert.equal(late.ok, false);
    assert.equal(ctx.enroll.get(rExp.id)?.status, "expired");
  } finally {
    await ctx.cleanup();
  }
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EnrollRequests, Refused, pendingSaid } from "../src/enroll/requests.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { isSystemCard } from "../src/store/card-kinds.ts";
import { Store } from "../src/store/store.ts";

function setup() {
  let now = 1_700_000_000_000;
  const workspaceDir = mkdtempSync(join(tmpdir(), "sf-enroll-test-"));
  const store = Store.open(":memory:");
  const notices: { session: string; text: string }[] = [];
  const systemCards = new SystemCards(store, (session, text) => notices.push({ session, text }));
  const session = "s1";
  store.insertSession({ key: session, connect: "ember", runtime: "codex", profile: "p", workspace: workspaceDir, token: "s1", createdAt: 1, lastActiveAt: 1, ws: "ws1", createdBy: "alice@example.com" });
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
    store, enroll, notices, session, thread, workspaceDir,
    advance: (ms: number) => { now += ms; },
    cleanup: async () => {
      await enroll.close();
      store.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

test("station_enroll posts system card, avoids full-mode assignee deadlock, preflights, and enforces zero-exposure run + scrubbing", async () => {
  const ctx = setup();
  try {
    // Full mode with no explicit person leaves person="" and omits card.assignee so any owner/admin can approve
    // even when a regular member (alice@example.com) started the chat.
    const r = await ctx.enroll.ask(ctx.session, "ws1", "gpu-box", "full", "Install station on GPU box", undefined);
    assert.match(r.id, /^en_[0-9a-f]{24}$/);
    assert.equal(r.status, "pending");
    assert.equal(r.mode, "full");
    assert.equal(r.person, "");
    assert.ok(r.cardTs);

    // Card is tracked as a pending system card with no assignee for unassigned full-mode ask.
    const row = ctx.store.db.prepare("SELECT card FROM entries WHERE thread = ? AND ts = ?").get(r.thread, r.cardTs) as { card: string };
    const card = JSON.parse(row.card);
    assert.equal(isSystemCard(card), true);
    assert.equal(card.assignee, undefined);
    assert.equal(card.enroll.request, r.id);
    assert.equal(card.enroll.name, "gpu-box");
    assert.equal(card.enroll.person, undefined);

    // Idempotent reuse of same pending (name, mode) and unified JSON tool output.
    const r2 = await ctx.enroll.askWithStatus(ctx.session, "ws1", "GPU-BOX", "full", "Again", undefined);
    assert.equal(r2.request.id, r.id);
    assert.equal(r2.existing, true);
    const askJson = JSON.parse(pendingSaid(r2.request, r2.existing));
    assert.equal(askJson.request, r.id);
    assert.equal(askJson.status, "pending");
    assert.equal(askJson.existing, true);
    assert.equal(askJson.mode, "full");
    assert.equal(askJson.name, "gpu-box");

    // Preflight check enforces workspace (404), viewer (403), and member-on-full (403), and allows a different admin (200).
    const wrongWs = ctx.enroll.check(r.id, "ws_other", { sub: "u_own", email: "admin@example.com", role: "owner" });
    assert.equal(wrongWs.ok, false);
    if (!wrongWs.ok) assert.equal(wrongWs.status, 404);

    const memCheck = ctx.enroll.check(r.id, "ws1", { sub: "u_mem", email: "alice@example.com", role: "member" });
    assert.equal(memCheck.ok, false);
    if (!memCheck.ok) {
      assert.equal(memCheck.status, 403);
      assert.equal(memCheck.code, "station.refused.enroll.managersOnly");
    }

    const viewCheck = ctx.enroll.check(r.id, "ws1", { sub: "u_view", email: "v@example.com", role: "viewer" });
    assert.equal(viewCheck.ok, false);
    if (!viewCheck.ok) {
      assert.equal(viewCheck.status, 403);
      assert.equal(viewCheck.code, "station.refused.enroll.viewersCannot");
    }

    const adminCheck = ctx.enroll.check(r.id, "ws1", { sub: "u_adm", email: "admin@example.com", role: "admin" });
    assert.equal(adminCheck.ok, true);

    // Approving with no credential fields is rejected (400).
    const noCred = ctx.enroll.decide(r.id, "ws1", { sub: "u_adm", email: "admin@example.com", role: "admin" }, true, {});
    assert.equal(noCred.ok, false);
    if (!noCred.ok) assert.equal(noCred.status, 400);

    // Admin (not chat starter) approves full station with one-time install commands.
    const secretToken = "tok_secret_987654321";
    const installCmd = `curl -fsSL https://still.fail/install.sh | sh -s -- --token ${secretToken}`;
    const ok = ctx.enroll.decide(r.id, "ws1", { sub: "u_adm", email: "admin@example.com", role: "admin" }, true, {
      name: "gpu-box",
      token: secretToken,
      expiresAt: new Date(1_700_000_000_000 + 600_000).toISOString(),
      install: installCmd,
      installWindows: `irm https://still.fail/install.ps1 | iex; # ${secretToken}`,
      installDocker: `docker run stillfail --token ${secretToken}`,
      command: `stillfail enroll --token ${secretToken}`,
      lock: true,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.request.status, "approved");
      assert.equal(ok.request.by, "admin@example.com");
    }

    // Zero-exposure invariant: notice, card, and SQLite NEVER contain the raw token or install command!
    assert.equal(ctx.notices.length, 1);
    const notice = ctx.notices[0]!.text;
    assert.equal(notice.includes(secretToken), false, "notice must NEVER contain raw enrollment token");
    assert.equal(notice.includes("https://still.fail/install.sh"), false, "notice must NEVER contain raw install command");
    assert.match(notice, /STILLFAIL_ENROLL_INSTALL/);
    assert.match(notice, /STILLFAIL_ENROLL_TOKEN/);
    assert.match(notice, /safe mode/i);

    const allCards = ctx.store.db.prepare("SELECT card FROM entries WHERE thread = ? AND card IS NOT NULL ORDER BY n DESC").all(r.thread) as { card: string }[];
    assert.equal(allCards.some((c) => c.card.includes(secretToken)), false, "token must never be saved in card");
    const parsedAfter = JSON.parse(allCards[0]!.card);
    assert.equal(parsedAfter.enroll.outcome.status, "approved");
    assert.equal(parsedAfter.enroll.outcome.by, "admin@example.com");

    const dbRow = JSON.stringify(ctx.store.db.prepare("SELECT * FROM enroll_requests WHERE id = ?").get(r.id));
    assert.equal(dbRow.includes(secretToken), false, "token must never be saved in DB");

    // Re-checking or re-deciding settled request returns 422.
    const again = ctx.enroll.decide(r.id, "ws1", { sub: "u_adm", email: "admin@example.com", role: "admin" }, false);
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.status, 422);

    // Zero-exposure execution: env vars are injected inside subprocess and scrubbed from stdout & stderr!
    const runOut = await ctx.enroll.run(
      ctx.session,
      "ws1",
      r.id,
      'printf "len=%s raw=%s b64=%s\\n" "${#STILLFAIL_ENROLL_TOKEN}" "$STILLFAIL_ENROLL_TOKEN" "$(printf %s "$STILLFAIL_ENROLL_TOKEN" | base64 | tr -d "\\n")"; printf "err=%s\\n" "$STILLFAIL_ENROLL_INSTALL" >&2',
      undefined,
      30,
    );
    const runJson = JSON.parse(runOut);
    assert.equal(runJson.grant, r.id);
    assert.equal(runJson.exitCode, 0);
    assert.match(runJson.output, /len=20/);
    assert.equal(runJson.output.includes(secretToken), false, "stdout must scrub raw token");
    assert.equal(runJson.output.includes(Buffer.from(secretToken).toString("base64")), false, "stdout must scrub base64 token");
    assert.equal(runJson.output.includes("https://still.fail/install.sh"), false, "stderr must scrub install command");
    assert.match(runJson.output, /\[已隐藏\]/);

    // Workspace mismatch is refused.
    await assert.rejects(() => ctx.enroll.run(ctx.session, "ws_other", r.id, "echo hi", undefined, 10), Refused);

    // Lexical cwd escape and symlink escape outside session workspace are both refused.
    await assert.rejects(() => ctx.enroll.run(ctx.session, "ws1", r.id, "echo hi", "..", 10), Refused);
    const outsideDir = mkdtempSync(join(tmpdir(), "sf-enroll-outside-"));
    try {
      const linkPath = join(ctx.workspaceDir, "escape-link");
      symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(() => ctx.enroll.run(ctx.session, "ws1", r.id, "echo hi", "escape-link", 10), Refused);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    const waitForSubprocess = async (onConnected: () => void, run: (cmd: string) => Promise<string>) => {
      const sockets = new Set<import("node:net").Socket>();
      const srv = createServer((sock) => {
        sockets.add(sock);
        sock.resume();
        onConnected();
      });
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;
      const script = `const s=require("node:net").connect(${port},"127.0.0.1");s.resume();process.stdin.resume();`;
      const cmd = `"${process.execPath.replace(/\\/g, "/")}" -e '${script}'`;
      try {
        await assert.rejects(() => run(cmd), Refused);
      } finally {
        for (const s of sockets) s.destroy();
        srv.close();
      }
    };

    // Mid-run AbortSignal terminates the subprocess promptly.
    const ac = new AbortController();
    await waitForSubprocess(
      () => ac.abort(),
      (cmd) => ctx.enroll.run(ctx.session, "ws1", r.id, cmd, undefined, 30, ac.signal),
    );

    // Mid-run cancel() revokes the active grant, kills the in-flight subprocess, and blocks subsequent runs.
    assert.equal(ctx.enroll.hasActiveGrant(r.id), true);
    let revokeMsg = "";
    await waitForSubprocess(
      () => { revokeMsg = ctx.enroll.cancel(ctx.session, r.id); },
      (cmd) => ctx.enroll.run(ctx.session, "ws1", r.id, cmd, undefined, 30),
    );
    const revokeJson = JSON.parse(revokeMsg);
    assert.equal(revokeJson.request, r.id);
    assert.equal(revokeJson.status, "revoked");
    assert.equal(ctx.enroll.hasActiveGrant(r.id), false);
    await assert.rejects(() => ctx.enroll.run(ctx.session, "ws1", r.id, "echo hi", undefined, 10), Refused);
    assert.throws(() => ctx.enroll.cancel(ctx.session, r.id), Refused);
  } finally {
    await ctx.cleanup();
  }
});

test("station_enroll enforces person assignee on tasks mode, supports cancel, expiry, and archive eviction", async () => {
  const ctx = setup();
  try {
    await assert.rejects(() => ctx.enroll.ask(ctx.session, "ws1", "bad\nname", "full", "why", undefined), Refused);
    await assert.rejects(() => ctx.enroll.ask(ctx.session, "ws1", "ok", "invalid", "why", undefined), Refused);

    // Tasks mode defaults person to starter if omitted, or binds to explicit person.
    const rDefault = await ctx.enroll.ask(ctx.session, "ws1", "rig-0", "tasks", "My rig", undefined);
    assert.equal(rDefault.person, "alice@example.com");

    const r = await ctx.enroll.ask(ctx.session, "ws1", "rig-1", "tasks", "Run GPU jobs", "bob@example.com");
    assert.equal(r.mode, "tasks");
    assert.equal(r.person, "bob@example.com");

    // Wrong person (even an owner!) cannot approve a request assigned to bob@example.com.
    const wrongPerson = ctx.enroll.decide(r.id, "ws1", { sub: "u_own", email: "alice@example.com", role: "owner" }, true, {
      token: "tok_rig_1",
      install: "curl ... --token tok_rig_1",
    });
    assert.equal(wrongPerson.ok, false);
    if (!wrongPerson.ok) {
      assert.equal(wrongPerson.status, 403);
      assert.equal(wrongPerson.code, "station.refused.enroll.notAssignee");
    }

    // Named member can approve tasks mode.
    const ok = ctx.enroll.decide(r.id, "ws1", { sub: "u_mem", email: "BOB@example.com", role: "member" }, true, {
      token: "tok_rig_1",
      install: "curl ... --token tok_rig_1",
    });
    assert.equal(ok.ok, true);
    assert.equal(ctx.enroll.hasActiveGrant(r.id), true);

    // Grant expires after its TTL (15m default when expiresAt omitted).
    ctx.advance(16 * 60_000);
    assert.equal(ctx.enroll.hasActiveGrant(r.id), false);
    await assert.rejects(() => ctx.enroll.run(ctx.session, "ws1", r.id, "echo hi", undefined, 10), Refused);

    const rCancel = await ctx.enroll.ask(ctx.session, "ws1", "temp-box", "full", "Testing cancel", undefined);
    const msg = ctx.enroll.cancel(ctx.session, rCancel.id);
    const cancelJson = JSON.parse(msg);
    assert.equal(cancelJson.request, rCancel.id);
    assert.equal(cancelJson.status, "withdrawn");
    assert.equal(ctx.enroll.get(rCancel.id)?.status, "withdrawn");

    const rExp = await ctx.enroll.ask(ctx.session, "ws1", "old-box", "full", "Testing expiry", undefined);
    ctx.advance(86_400_000 + 1000);
    const late = ctx.enroll.decide(rExp.id, "ws1", { sub: "u_own", email: "alice@example.com", role: "owner" }, false);
    assert.equal(late.ok, false);
    if (!late.ok) assert.equal(late.status, 422);
    assert.equal(ctx.enroll.get(rExp.id)?.status, "expired");
  } finally {
    await ctx.cleanup();
  }
});

test("EnrollRequests.decide validates and persists approver-edited station name", async () => {
  const ctx = setup();
  try {
    const r = await ctx.enroll.ask(ctx.session, "ws1", "mac-mini", "full", "CI runner", undefined);
    const admin = { sub: "u_admin", email: "admin@example.com", role: "admin" };

    // Invalid edited names must be rejected with 400 and leave the request pending.
    for (const bad of ["", "   ", "a".repeat(65), "bad\nname"]) {
      const res = ctx.enroll.decide(r.id, "ws1", admin, true, { name: bad, token: "tok_bad" });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 400);
        assert.equal(res.code, "station.refused.badRequest");
      }
      assert.equal(ctx.enroll.get(r.id)?.status, "pending");
      assert.equal(ctx.enroll.get(r.id)?.name, "mac-mini");
    }

    // Valid edited name is trimmed, persisted in SQLite, written into card outcome, and noted in the notice.
    const ok = ctx.enroll.decide(r.id, "ws1", admin, true, {
      name: "  prod-gpu  ",
      token: "tok_renamed_12345678",
      install: "curl -fsSL https://still.fail/install.sh | sh -s -- tok_renamed_12345678",
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.request.name, "prod-gpu");
      assert.equal(ok.request.status, "approved");
    }
    assert.equal(ctx.enroll.get(r.id)?.name, "prod-gpu");
    const allCards = ctx.store.db.prepare("SELECT card FROM entries WHERE thread = ? AND card IS NOT NULL ORDER BY n DESC").all(r.thread) as { card: string }[];
    const card = JSON.parse(allCards[0]?.card ?? "{}") as { enroll?: { outcome?: { status?: string; name?: string } } };
    assert.equal(card.enroll?.outcome?.status, "approved");
    assert.equal(card.enroll?.outcome?.name, "prod-gpu");
    const note = ctx.notices[ctx.notices.length - 1]?.text ?? "";
    assert.match(note, /"prod-gpu" \(renamed from "mac-mini"\)/);
    assert.doesNotMatch(note, /tok_renamed_12345678/);
  } finally {
    await ctx.cleanup();
  }
});

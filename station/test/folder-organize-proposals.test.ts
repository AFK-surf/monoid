import assert from "node:assert/strict";
import { test } from "node:test";
import { FolderOrganizeProposals, Refused, pendingSaid } from "../src/folders/proposals.ts";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { isSystemCard } from "../src/store/card-kinds.ts";
import { Store } from "../src/store/store.ts";

function setup() {
  let now = 1_700_000_000_000;
  const store = Store.open(":memory:");
  const notices: { session: string; text: string }[] = [];
  const systemCards = new SystemCards(store, (session, text) => notices.push({ session, text }));
  const session = "s1";
  store.insertSession({ key: session, connect: "ember", runtime: "codex", profile: "p", workspace: "/tmp/w1", token: "s1", createdAt: 1, lastActiveAt: 1, ws: "ws1", createdBy: "alice@example.com", createdBySub: "sub-alice" });
  const thread = store.openThread("ember", "CHAT", "t1", null, null);
  store.joinThread(thread.id, session, "ember");
  store.setThreadTitle(thread.id, "Reorganize workspace");
  const hub = {
    store,
    chat: () => ({ post: async () => "ts1" }),
    shared: () => {},
    notify: (s: string, text: string) => notices.push({ session: s, text }),
    nextTs: () => `${Math.floor(now / 1000)}.${String(now % 1000).padStart(3, "0")}001`,
    systemCards,
  };
  const proposals = new FolderOrganizeProposals({
    db: store.db,
    hub: hub as any,
    selfId: () => "st1",
    homeWs: () => "ws1",
    now: () => now,
  });
  systemCards.start();
  return {
    store,
    proposals,
    notices,
    session,
    thread,
    advance: (ms: number) => { now += ms; },
    cleanup: async () => {
      await proposals.close();
      store.close();
    },
  };
}

test("folders_organize lists starter folders and pins, proposes system card, enforces owner RBAC, and settles", async () => {
  const ctx = setup();
  try {
    ctx.store.putUserFolders("ws1", "sub-alice", "alice@example.com", {
      folders: {
        f_old: { id: "f_old", name: "Old Messy", prompt: "old", rev: 1, updatedAt: 1000 },
        f_keep: { id: "f_keep", name: "live2d-forge", rev: 1, updatedAt: 1000 },
      },
    }, true);
    ctx.store.putUserFolders("ws1", "sub-bob", "bob@example.com", {
      folders: { f_bob: { id: "f_bob", name: "Bob Private", rev: 1, updatedAt: 1000 } },
    }, true);
    ctx.store.setPin("alice@example.com", ctx.session, true, "f_old");
    ctx.store.setPin("bob@example.com", ctx.session, true, "f_bob");

    // list returns only starter's (Alice's) folders and pins, never Bob's.
    const listed = JSON.parse(ctx.proposals.list(ctx.session, "ws1"));
    assert.equal(listed.workspace, "ws1");
    assert.equal(listed.station, "ws1/st1");
    assert.equal(listed.person, "alice@example.com");
    assert.deepEqual(listed.folders.map((f: any) => f.id), ["f_keep", "f_old"]);
    assert.equal(listed.pins.length, 1);
    assert.equal(listed.pins[0].session, ctx.session);
    assert.equal(listed.pins[0].folder, "f_old");
    assert.equal(listed.pins[0].title, "Reorganize workspace");

    // propose creates a system card with bounded preview and full plan in SQLite.
    const { proposal: r, existing } = await ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "Group chats by product instead of troubleshooting topics",
      create: [{ name: "Comma", prompt: "Focus on Comma work", icon: "glyph:chat:blue" }],
      update: [{ id: "f_keep", name: "Live2D Forge", prompt: "Pipeline & stage" }],
      delete: ["f_old"],
      moves: [
        { session: ctx.session, folder: "Comma" },
        { station: "st2", session: "s2", title: "Remote chat", pinned: true, folder: "" },
        { station: "ws1/st2", session: "s3", title: "Stale pin", pinned: false },
      ],
    });
    assert.equal(existing, false);
    assert.match(r.id, /^fo_[0-9a-f]{24}$/);
    assert.equal(r.status, "pending");
    assert.equal(r.person, "alice@example.com");
    assert.equal(r.plan.moves[0]!.station, "ws1/st1");
    assert.equal(r.plan.moves[1]!.station, "ws1/st2");
    assert.equal(r.plan.moves[2]!.pinned, false);
    assert.equal(r.plan.moves[2]!.folder, "");

    // Card is tracked as a pending system card assigned to Alice, without embedding full 4k prompts.
    const row = ctx.store.db.prepare("SELECT card FROM entries WHERE thread = ? AND ts = ?").get(r.thread, r.cardTs) as { card: string };
    const card = JSON.parse(row.card);
    assert.equal(isSystemCard(card), true);
    assert.equal(card.assignee, "alice@example.com");
    assert.equal(card.folderOrganize.request, r.id);
    assert.equal(card.folderOrganize.createCount, 1);
    assert.equal(card.folderOrganize.updateCount, 1);
    assert.equal(card.folderOrganize.deleteCount, 1);
    assert.equal(card.folderOrganize.moveCount, 3);
    assert.deepEqual(card.folderOrganize.creates, ["Comma"]);
    assert.deepEqual(card.folderOrganize.updates, ["live2d-forge → Live2D Forge"]);
    assert.deepEqual(card.folderOrganize.deletes, ["Old Messy"]);
    assert.equal(card.folderOrganize.moves.length, 3);
    assert.equal(row.card.includes("Focus on Comma work"), false);

    // Idempotent deduplication for identical plan.
    const dup = await ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "Different reason ignored on exact plan match",
      create: [{ name: "Comma", prompt: "Focus on Comma work", icon: "glyph:chat:blue" }],
      update: [{ id: "f_keep", name: "Live2D Forge", prompt: "Pipeline & stage" }],
      delete: ["f_old"],
      moves: [
        { session: ctx.session, folder: "Comma" },
        { station: "st2", session: "s2", title: "Remote chat", pinned: true, folder: "" },
        { station: "ws1/st2", session: "s3", title: "Stale pin", pinned: false },
      ],
    });
    assert.equal(dup.existing, true);
    assert.equal(dup.proposal.id, r.id);
    const said = JSON.parse(pendingSaid(dup.proposal, true));
    assert.equal(said.request, r.id);
    assert.equal(said.existing, true);

    // RBAC checks: wrong workspace 404, viewer 403, missing sub 403, other member (even owner!) 403, Alice 200.
    const wrongWs = ctx.proposals.check(r.id, "ws_other", { sub: "sub-alice", email: "alice@example.com", role: "member" });
    assert.equal(wrongWs.ok, false);
    if (!wrongWs.ok) assert.equal(wrongWs.status, 404);

    const viewer = ctx.proposals.check(r.id, "ws1", { sub: "sub-alice", email: "alice@example.com", role: "viewer" });
    assert.equal(viewer.ok, false);
    if (!viewer.ok) assert.equal(viewer.code, "station.refused.foldersOrganize.viewersCannot");

    const noSub = ctx.proposals.check(r.id, "ws1", { sub: "", email: "alice@example.com", role: "member" });
    assert.equal(noSub.ok, false);
    if (!noSub.ok) assert.equal(noSub.code, "station.refused.foldersOrganize.personRequired");

    const otherOwner = ctx.proposals.check(r.id, "ws1", { sub: "sub-bob", email: "bob@example.com", role: "owner" });
    assert.equal(otherOwner.ok, false);
    if (!otherOwner.ok) assert.equal(otherOwner.code, "station.refused.foldersOrganize.notAssignee");

    const okCheck = ctx.proposals.check(r.id, "ws1", { sub: "sub-alice", email: "ALICE@example.com", role: "member" });
    assert.equal(okCheck.ok, true);

    // Approve and verify outcome, card restatement, notice, and repeat-decide 422.
    const approved = ctx.proposals.decide(r.id, "ws1", { sub: "sub-alice", email: "alice@example.com", role: "member" }, true, {
      created: 1,
      updated: 1,
      deleted: 1,
      applied: 3,
      skipped: 0,
      failed: 0,
    });
    assert.equal(approved.ok, true);
    if (approved.ok) assert.equal(approved.proposal.status, "approved");

    const repeat = ctx.proposals.decide(r.id, "ws1", { sub: "sub-alice", email: "alice@example.com", role: "member" }, false);
    assert.equal(repeat.ok, false);
    if (!repeat.ok) assert.equal(repeat.status, 422);

    assert.equal(ctx.notices.length, 1);
    assert.match(ctx.notices[0]!.text, /approved by alice@example\.com/);
    assert.match(ctx.notices[0]!.text, /created 1 folder/);
    assert.match(ctx.notices[0]!.text, /updated 3 pin/);
  } finally {
    await ctx.cleanup();
  }
});

test("folders_organize validates inputs, cancels, expires after 24h, and withdraws on archive", async () => {
  const ctx = setup();
  try {
    await assert.rejects(() => ctx.proposals.proposeWithStatus(ctx.session, "ws1", { reason: "empty" }), Refused);
    await assert.rejects(() => ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "bad name",
      create: [{ name: "a,b" }],
    }), Refused);
    await assert.rejects(() => ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "conflict",
      update: [{ id: "f1", name: "X" }],
      delete: ["f1"],
    }), Refused);
    await assert.rejects(() => ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "cross ws",
      moves: [{ station: "ws2/st9", session: "s9" }],
    }), Refused);

    const { proposal: p1 } = await ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "Cancel me",
      create: [{ name: "Alpha" }],
    });
    const cancelled = JSON.parse(ctx.proposals.cancel(ctx.session, p1.id));
    assert.equal(cancelled.status, "withdrawn");
    assert.equal(ctx.proposals.get(p1.id)?.status, "withdrawn");

    const { proposal: p2 } = await ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "Expire me",
      create: [{ name: "Beta" }],
    });
    ctx.advance(86_400_000 + 1000);
    const expired = ctx.proposals.check(p2.id, "ws1", { sub: "sub-alice", email: "alice@example.com", role: "member" });
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.status, 422);
    assert.equal(ctx.proposals.get(p2.id)?.status, "expired");

    const { proposal: p3 } = await ctx.proposals.proposeWithStatus(ctx.session, "ws1", {
      reason: "Withdraw on archive",
      create: [{ name: "Gamma" }],
    });
    ctx.store.setArchived(ctx.session, true, "alice@example.com");
    assert.equal(ctx.proposals.get(p3.id)?.status, "withdrawn");
  } finally {
    await ctx.cleanup();
  }
});

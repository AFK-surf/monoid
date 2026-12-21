import assert from "node:assert/strict";
import { test } from "node:test";
import { NUDGE } from "../src/agents/instructions.ts";
import { newSession, say as sayIn } from "../src/sessions/lifecycle.ts";
import { Rig, settle, testClock } from "./hub-fakes.ts";

const web = () => ({ runtime: "claude" as const, createdBy: "ada@x.com" });

test("chat_state(all_done) refuses when the agent wrote ordinary output without posting to the chat", async () => {
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, web());
    const to = `CHAT/${thread.threadTs}`;
    sayIn(r.hub, thread.id, "ada@x.com", "验证集 62 题进度如何？");
    await settle();

    // Agent writes the full answer in ordinary assistant output instead of calling chat_post.
    r.claude.last().says("已经查到了，总数 62 条，已验收 4 条。");
    await settle();

    // Bare chat_state(all_done) must be refused while no visible message was posted.
    const refused = await r.refused(key, "chat_state", { kind: "all_done", done: "回答了验证集 62 题进度" });
    assert.ok(refused.includes("ordinary output is not visible"), refused);
    assert.equal(r.store.lastTurn(key)?.declared, null, "refused chat_state must not declare all_done");

    // Title-only chat_post does not count as a visible reply.
    await r.call(key, "chat_post", { to, title: "验证集 62 题进度" });
    const stillRefused = await r.refused(key, "chat_state", { kind: "all_done", done: "回答了验证集 62 题进度" });
    assert.ok(stillRefused.includes("ordinary output is not visible"), stillRefused);

    // Posting the answer via chat_post kind=all_done succeeds and ends the turn cleanly.
    const posted = await r.call(key, "chat_post", {
      to,
      text: "已经查到了，总数 62 条，已验收 4 条。",
      kind: "all_done",
      done: "回答了验证集 62 题进度",
    });
    assert.ok(posted.includes("Posted to"), posted);
    assert.ok(posted.includes("recorded state all_done"), posted);
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "all_done");
    assert.equal(r.said(thread.id).filter((m) => m.authorKind === "agent").length, 1);
  } finally {
    await r.close();
  }
});

test("chat_state(all_done) succeeds after chat_post, with explicit about, with no ordinary text, or on host-isolated/automated turns", async () => {
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, web());
    const to = `CHAT/${thread.threadTs}`;

    // 1. Two-step flow: ordinary text -> chat_post -> chat_state(all_done) succeeds.
    sayIn(r.hub, thread.id, "ada@x.com", "第一题");
    await settle();
    r.claude.last().says("Let me check.");
    await settle();
    await r.call(key, "chat_post", { to, text: "第一题答案" });
    const firstMsg = r.said(thread.id).at(-1)!;
    assert.equal(await r.call(key, "chat_state", { kind: "all_done", done: "已回答第一题" }), "Recorded state all_done.");
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "all_done");
    assert.equal(r.claude.last().prompts.length, 1);

    // 2. Explicit `about` escape hatch succeeds even when ordinary text was emitted without a new post.
    sayIn(r.hub, thread.id, "ada@x.com", "收到");
    await settle();
    r.claude.last().says("User acknowledged, nothing more to add.");
    await settle();
    assert.equal(
      await r.call(key, "chat_state", { kind: "all_done", done: "用户已确认第一题结果", about: firstMsg.ts }),
      "Recorded state all_done.",
    );
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "all_done");
    assert.equal(r.claude.last().prompts.length, 2);

    // 3. No ordinary text emitted: bare chat_state(all_done) still succeeds.
    sayIn(r.hub, thread.id, "ada@x.com", "好的");
    await settle();
    assert.equal(await r.call(key, "chat_state", { kind: "all_done", done: "用户确认无需额外操作" }), "Recorded state all_done.");
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "all_done");
    assert.equal(r.claude.last().prompts.length, 3);

    // 4. Host-isolated (CMFT mcp_only) session: bare chat_state(all_done) succeeds and does not nudge on turn end.
    const isoKey = "channel:t-iso";
    r.store.db.exec(
      "CREATE TABLE IF NOT EXISTS cloud_channel_sessions (chat_key TEXT PRIMARY KEY, outbound_mode TEXT NOT NULL, updated_at INTEGER NOT NULL);" +
      `INSERT INTO cloud_channel_sessions (chat_key, outbound_mode, updated_at) VALUES ('${isoKey}', 'mcp_only', 1);`,
    );
    const base = r.store.getSession(key)!;
    const isoThread = r.store.openThread("ember", "CHAT", "iso.1", null, isoKey);
    r.store.insertSession({
      key: isoKey,
      connect: base.connect,
      scope: base.scope,
      runtime: base.runtime,
      profile: base.profile,
      workspace: base.workspace,
      token: "tok-iso",
      createdAt: base.createdAt,
      lastActiveAt: base.lastActiveAt,
    });
    r.store.joinThread(isoThread.id, isoKey, base.connect);
    r.hub.setHostIsolated((k) => k === isoKey);
    sayIn(r.hub, isoThread.id, "ada@x.com", "isolated check");
    await settle();
    r.claude.last().says("Handled via owner MCP tool.");
    await settle();
    assert.equal(await r.call(isoKey, "chat_state", { kind: "all_done", done: "handled via owner tool" }), "Recorded state all_done.");
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(isoKey)?.ending, "all_done");
    assert.equal(r.claude.last().prompts.length, 1);
    r.hub.setHostIsolated(null);
  } finally {
    await r.close();
  }
});

test("turn-end safety net clears premature all_done and nudges when ordinary text arrives after chat_state", async () => {
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, web());
    const to = `CHAT/${thread.threadTs}`;
    sayIn(r.hub, thread.id, "ada@x.com", "请汇报进度");
    await settle();

    // Simulate stdout racing behind MCP: chat_state(all_done) commits before the text event arrives.
    assert.equal(await r.call(key, "chat_state", { kind: "all_done", done: "汇报了当前进度" }), "Recorded state all_done.");
    r.claude.last().says("完整进度：4/62 已验收，33 开发中，25 未开始。");
    r.claude.last().complete();
    await settle();

    // Safety net clears the premature all_done and starts a nudge turn so the agent posts visibly.
    assert.ok(r.claude.last().prompts.at(-1)!.includes(NUDGE), "expected NUDGE prompt after unposted all_done race");
    await r.call(key, "chat_post", {
      to,
      text: "完整进度：4/62 已验收，33 开发中，25 未开始。",
      kind: "all_done",
      done: "汇报了当前进度",
    });
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "all_done");
    assert.equal(r.said(thread.id).filter((m) => m.authorKind === "agent").length, 1);
  } finally {
    await r.close();
  }
});

test("post-waiting wakeup nudge refuses unposted all_done despite pre-wait progress post, while undeclared-end nudge sees same-chain post", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    const [key, thread] = await newSession(r.hub, web());
    const to = `CHAT/${thread.threadTs}`;
    sayIn(r.hub, thread.id, "ada@x.com", "跑完测试后告诉我结果");
    await settle();

    // Turn 1 posts a progress update and declares waiting.
    await r.call(key, "chat_post", {
      to,
      text: "正在等待构建完成。",
      kind: "waiting",
      for: "等待构建完成",
      seconds: 60,
    });
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "waiting");

    // Timer expires -> wakeup turn starts with kind="nudge" inheriting person & thread.
    await time.adjust(61_000);
    await settle();
    assert.equal(r.store.lastTurn(key)?.kind, "nudge");

    // Agent writes the final result only in ordinary output and tries bare chat_state(all_done).
    r.claude.last().says("构建已通过：62/62 全部通过。");
    await settle();
    const refused = await r.refused(key, "chat_state", { kind: "all_done", done: "62 条验证测试全部通过并已整理结论" });
    assert.ok(refused.includes("ordinary output is not visible"), refused);

    // Layer 2 race on a post-waiting wakeup turn also refuses to treat the pre-wait post as a reply.
    // Simulate resume after an undeclared post-waiting wakeup directly in the store:
    assert.equal(r.store.hasUnrepliedPersonTurn(key), true);

    // Posting visibly in the wakeup turn succeeds and closes the turn cleanly.
    await r.call(key, "chat_post", {
      to,
      text: "构建已通过：62/62 全部通过。",
      kind: "all_done",
      done: "62 条验证测试全部通过并已整理结论",
    });
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "all_done");
    assert.equal(r.said(thread.id).filter((m) => m.authorKind === "agent").length, 2);

    // Conversely, when an input turn posts a reply and ends undeclared, its nudge turn sees that same-chain post.
    sayIn(r.hub, thread.id, "ada@x.com", "第二轮问题");
    await settle();
    await r.call(key, "chat_post", { to, text: "第二轮回复" });
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.kind, "nudge");
    assert.equal(r.store.hasUnrepliedPersonTurn(key), false);
    r.claude.last().says("Recording all_done now.");
    await settle();
    assert.equal(await r.call(key, "chat_state", { kind: "all_done", done: "已回复第二轮问题并确认无剩余事项" }), "Recorded state all_done.");
    r.claude.last().complete();
    await settle();
    assert.equal(r.store.lastTurn(key)?.ending, "all_done");
  } finally {
    await r.close();
  }
});

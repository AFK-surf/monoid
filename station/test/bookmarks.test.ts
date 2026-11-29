// Collaborative bookmarks and human-only side discussions (`station/src/store/bookmarks.ts`,
// `station/src/api/routes/bookmarks.ts`): SQLite persistence, @mention unread state, read receipts,
// resolve/reopen, delete, workspace isolation, read-only permissions, SSE events, and zero agent wakeups.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "../src/store/store.ts";
import { readOnlyMay } from "../src/api/admin.ts";
import { routes as bookmarkRoutes } from "../src/api/routes/bookmarks.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "bookmarks-test-"));
  const store = Store.open(join(dir, "stillfail.db"));
  store.insertSession({
    key: "s-1",
    connect: "chat",
    runtime: "claude",
    profile: "default",
    workspace: dir,
    token: "tok-1",
    createdAt: 1,
    lastActiveAt: 1,
    ws: "ws-main",
  });
  const thread = store.openThread("stillfail", "CHAT", "1", "客诉垫价复盘", "qilyu1225@gmail.com");
  store.joinThread(thread.id, "s-1", "chat");
  store.setThreadTitle(thread.id, "客诉垫价复盘");

  const pushed: { event: string; data: unknown; to: unknown }[] = [];
  const events = {
    tell(event: string, data: unknown, _of: string, to: unknown) {
      pushed.push({ event, data, to });
    },
  };
  const list = bookmarkRoutes({ store, events: events as never } as never);

  const ask = async (
    method: string,
    path: string,
    who: { email: string; name: string; sub: string; workspace?: string },
    body?: unknown,
  ) => {
    const route = list.find((r) => r.method === method && r.pattern.test(path));
    assert.ok(route, `route not found for ${method} ${path}`);
    const match = route.pattern.exec(path)!;
    const args = match.slice(1);
    const req = {
      method,
      path,
      query: [],
      headers: {},
      body: Buffer.from(body === undefined ? "" : JSON.stringify(body)),
      viewer: { email: who.email, name: who.name, sub: who.sub, role: "member", workspace: who.workspace ?? "ws-main", device: "d1" },
      lang: "zh",
    };
    const answer = await route.handle(req as never, args);
    const raw = answer.body as Buffer;
    return { status: answer.status, body: JSON.parse(raw.toString("utf8")) };
  };

  return {
    store,
    thread,
    pushed,
    ask,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const QI = { email: "qilyu1225@gmail.com", name: "吕启", sub: "u-qi" };
const ZIXUN = { email: "zixun@huiliu.net", name: "徐梓勋", sub: "u-zixun" };
const OTHER_WS = { email: "zixun@huiliu.net", name: "徐梓勋", sub: "u-zixun", workspace: "ws-other" };

test("bookmark lifecycle: create, @mention unread discovery, mini-IM comment, read, resolve, delete, zero agent wakeups", async () => {
  const ctx = setup();
  try {
    const beforeDeliveries = (ctx.store.db.prepare("SELECT COUNT(*) AS c FROM deliveries").get() as { c: number }).c;

    // 1. Create bookmark with @mention and initial comment
    const created = await ctx.ask("POST", `/threads/${ctx.thread.id}/bookmarks`, QI, {
      anchorSeq: 1,
      anchorTs: "1795975461.000",
      quote: "按现行规则平台承担 60%，商家承担 40%。",
      title: "垫价分摊口径核对",
      comment: "@徐梓勋 这条 60/40 口径跟财务最新表对不上，你确认一下？",
      mentions: [ZIXUN.email],
    });
    assert.equal(created.status, 200);
    const bid = created.body.bookmark.id as string;
    assert.ok(bid.startsWith("bm_"));
    assert.equal(created.body.bookmark.comments.length, 1);
    assert.equal(created.body.bookmark.unread, false); // creator is auto-read
    assert.equal(ctx.pushed.length, 1);
    assert.equal(ctx.pushed[0]!.event, "bookmarks");

    // 2. Mentioned teammate discovers it in workspace mentions & thread bookmarks as unread
    const mentions = await ctx.ask("GET", "/bookmarks/mentions", ZIXUN);
    assert.equal(mentions.status, 200);
    assert.equal(mentions.body.unreadCount, 1);
    assert.equal(mentions.body.mentions.length, 1);
    assert.equal(mentions.body.mentions[0].id, bid);
    assert.equal(mentions.body.mentions[0].chatTitle, "客诉垫价复盘");
    assert.equal(mentions.body.mentions[0].unread, true);

    // 3. Another workspace does NOT see ws-main's thread bookmarks in mentions
    const otherMentions = await ctx.ask("GET", "/bookmarks/mentions", OTHER_WS);
    assert.equal(otherMentions.status, 200);
    assert.equal(otherMentions.body.mentions.length, 0);

    // 4. Teammate marks bookmark read -> unread becomes 0
    const marked = await ctx.ask("POST", `/threads/${ctx.thread.id}/bookmarks/${bid}/read`, ZIXUN, {});
    assert.equal(marked.status, 200);
    const afterRead = await ctx.ask("GET", `/threads/${ctx.thread.id}/bookmarks`, ZIXUN);
    assert.equal(afterRead.body.unreadCount, 0);
    assert.equal(afterRead.body.bookmarks[0].unread, false);

    // 5. Teammate replies in human-only mini-IM mentioning creator -> creator becomes unread, zero agent deliveries
    const commented = await ctx.ask("POST", `/threads/${ctx.thread.id}/bookmarks/${bid}/comments`, ZIXUN, {
      text: "刚核对财务表，11月起已改成 50/50，我把结论整理好。",
      mentions: [QI.email],
    });
    assert.equal(commented.status, 200);
    assert.equal(commented.body.bookmark.comments.length, 2);

    const qiThread = await ctx.ask("GET", `/threads/${ctx.thread.id}/bookmarks`, QI);
    assert.equal(qiThread.body.unreadCount, 1);
    assert.equal(qiThread.body.bookmarks[0].unread, true);

    const afterDeliveries = (ctx.store.db.prepare("SELECT COUNT(*) AS c FROM deliveries").get() as { c: number }).c;
    assert.equal(afterDeliveries, beforeDeliveries, "bookmarks must never create agent deliveries");

    // 6. Resolve clears unread
    const resolved = await ctx.ask("POST", `/threads/${ctx.thread.id}/bookmarks/${bid}/resolve`, QI, { resolved: true });
    assert.equal(resolved.status, 200);
    const afterResolve = await ctx.ask("GET", `/threads/${ctx.thread.id}/bookmarks`, QI);
    assert.equal(afterResolve.body.bookmarks[0].resolved, true);
    assert.equal(afterResolve.body.unreadCount, 0);

    // 7. Delete removes bookmark cleanly
    const del = await ctx.ask("DELETE", `/threads/${ctx.thread.id}/bookmarks/${bid}`, QI);
    assert.equal(del.status, 200);
    const empty = await ctx.ask("GET", `/threads/${ctx.thread.id}/bookmarks`, QI);
    assert.equal(empty.body.bookmarks.length, 0);
  } finally {
    ctx.cleanup();
  }
});

test("readOnlyMay allows bookmark read receipts but blocks bookmark writes", () => {
  assert.equal(readOnlyMay({ method: "GET", path: "/threads/7/bookmarks" }), true);
  assert.equal(readOnlyMay({ method: "GET", path: "/bookmarks/mentions" }), true);
  assert.equal(readOnlyMay({ method: "POST", path: "/threads/7/bookmarks/bm_123/read" }), true);
  assert.equal(readOnlyMay({ method: "POST", path: "/threads/7/bookmarks" }), false);
  assert.equal(readOnlyMay({ method: "POST", path: "/threads/7/bookmarks/bm_123/comments" }), false);
  assert.equal(readOnlyMay({ method: "DELETE", path: "/threads/7/bookmarks/bm_123" }), false);
});

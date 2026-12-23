// What the chats' people hear about: a turn told by how it ended, a person's message to the others,
// the station's ⚠️ to everyone; gathered and handed on once.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { isRetryableNotifyError, Notifier, ProfileLoginCooldown } from "../src/cloud/notify.ts";
import { parseRetryAfterMs, signedPost } from "../src/cloud/signed.ts";
import { code } from "../src/ops/notice-code.ts";
import type { Notice } from "../src/read/notices.ts";
import { Readers } from "../src/read/pool.ts";
import { Cloud } from "../src/cloud/state.ts";
import { ops } from "./reference/ops.ts";
import { blockedAsk, openStore } from "./reference/store.ts";
import { turnNotice, wentWrong } from "./reference/notices.ts";
import { memberMentionsIn } from "../src/read/mentions.ts";
import { dropImport, importRows, newCtx } from "../src/store/handover.ts";
import { Store, newMessage } from "../src/store/store.ts";

const turn = (declared: string | null, outcome: string, need?: string) => ({ kind: "message", outcome, declared, need, startedAt: 100, endedAt: 200 });
const said = (authorKind: any, author: string, createdAt: number) =>
  ({ agentIdentity: null, thread: 1, n: 3, ts: "1.1", authorKind, author, text: "修好了", attachments: [], quotes: [], declared: null, client: null, createdAt, editedAt: null }) as any;

test("a turn is told by how it ended", () => {
  const mine = said("agent", "k", 150);
  assert.deepEqual(turnNotice(turn("final", "completed"), mine, "k", "file", true), ["done", "修好了"]);
  assert.deepEqual(turnNotice(turn("block", "completed"), mine, "k", "file", true), ["block", "修好了"]);
  assert.deepEqual(turnNotice(turn("block", "completed", "要 Stripe 的测试 key"), mine, "k", "file", true), ["block", "要 Stripe 的测试 key"]);
  const old = said("agent", "k", 50);
  assert.equal(turnNotice(turn("final", "completed"), old, "k", "file", true), null);
  assert.equal(turnNotice(turn(null, "failed"), old, "k", "file", true), null);
  assert.equal(wentWrong("⚠️ 无法启动 agent：没有 claude"), "无法启动 agent：没有 claude");
  assert.equal(wentWrong("⚠️ 模型服务出错，回复即可重试\n\n```\nAPI Error: 500\n```"), "模型服务出错，回复即可重试");
  assert.equal(wentWrong("已停止当前任务"), null);
  assert.equal(turnNotice(turn("final", "completed"), said("person", "a@b.c", 150), "k", "file", true), null);
  assert.equal(turnNotice(turn(null, "completed"), mine, "k", "file", true), null);
  assert.equal(turnNotice(turn("waiting", "completed"), mine, "k", "file", true), null);
  // Blocked on what its people were already told of, or on nothing waiting for them: told as a turn that ended done.
  assert.deepEqual(turnNotice(turn("block", "completed", "要 Stripe 的测试 key"), mine, "k", "file", false), ["done", "修好了"]);
  assert.equal(turnNotice(turn("block", "completed", "要 Stripe 的测试 key"), old, "k", "file", false), null);
});

// A turn's end is kept in today's words (need_help, from the agent's chat_state) or, from before, in the station's own
// (block): asked as `block` alone, today's ask was told again at every turn that ended on it.
for (const blocked of ["need_help", "block"]) test(`a blocked turn's ask is told once, while it waits (${blocked})`, () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-"));
  // A clock moving on a millisecond a step: each of the turns and messages below after the one before.
  let now = 1000;
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"), { currentTimeMillisUnsafe: () => now++ } as never);
  const reader = openStore(dir);
  store.insertSession({ key: "k", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "t", createdAt: 1, lastActiveAt: 1, createdBy: "ada@x.com" } as any);
  const chat = store.openThread("ember", "CHAT", "1.1", null, "ada@x.com");
  store.joinThread(chat.id, "k", "ember");
  // `about`: the message (by its ts) the turn says it is about; without, the one it said last.
  const kinds = (id: string, about?: string) => {
    const turn = reader.db.prepare("SELECT * FROM turns WHERE id = ?").get(id) as any;
    const n = about === undefined ? null : (reader.db.prepare("SELECT n FROM entries WHERE thread = ? AND ts = ?").get(chat.id, about) as any).n;
    const t = { declared: turn.declared, need: turn.need, startedAt: turn.started_at, endedAt: turn.ended_at, ...(n === null ? {} : { about: { thread: chat.id, seq: n } }) };
    return blockedAsk(reader, chat.id, "k", t as any);
  };
  // It asks, and the turn ends blocked on that: new.
  store.startTurn("t1", "k", "input");
  store.insertMessage(newMessage(chat.id, "1.2", "agent", "k", "要不要改 Surge？"));
  store.endTurn("t1", "completed", null, blocked, null);
  assert.equal(kinds("t1")?.fresh, true);
  // Woken by a job, it says how things go and ends blocked on the same ask: told already.
  store.startTurn("t2", "k", "notice");
  store.endTurn("t2", "completed", null, "waiting", 60);
  store.startTurn("t3", "k", "notice");
  store.insertMessage(newMessage(chat.id, "1.3", "agent", "k", "CI 过了"));
  store.endTurn("t3", "completed", null, blocked, null);
  assert.equal(kinds("t3", "1.2")?.fresh, false);
  // Without saying what it is about, what it said last is what it asks: new.
  assert.equal(kinds("t3")?.fresh, true);
  // Once a person has written, nothing waits for them, until it asks again.
  store.insertMessage(newMessage(chat.id, "1.4", "person", "ada@x.com", "先做别的"));
  store.startTurn("t4", "k", "input");
  store.endTurn("t4", "completed", null, blocked, null);
  assert.equal(kinds("t4"), null);
  store.startTurn("t5", "k", "input");
  store.insertMessage(newMessage(chat.id, "1.5", "agent", "k", "那 Surge 呢？"));
  store.endTurn("t5", "completed", null, blocked, null);
  assert.equal(kinds("t5")?.fresh, true);
});

test("a notice reads its chat's name and whom to tell, nothing counted over the chat or the session", () => {
  // As lists have the chat, a notice counted all its messages (its unread, for no one) and all its session's turns:
  // many pages of a chat of many messages on a station short of memory (2026-11-02), 3 to 16 s a notice, every other telling
  // waiting behind it.
  const dir = mkdtempSync(join(tmpdir(), "notify-"));
  let now = 1000;
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"), { currentTimeMillisUnsafe: () => now++ } as never);
  const reader = openStore(dir);
  const asked: string[] = [];
  const db = reader.db;
  (reader as any).db = new Proxy(db, {
    get: (target, property) => {
      if (property === "prepare") return (sql: string) => (asked.push(sql), target.prepare(sql));
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  store.insertSession({ key: "k", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "t", createdAt: 1, lastActiveAt: 1, createdBy: "ada@x.com" } as any);
  const chat = store.openThread("ember", "CHAT", "1.1", null, "ada@x.com");
  store.joinThread(chat.id, "k", "ember");
  for (let i = 0; i < 20; i++) {
    store.insertMessage(newMessage(chat.id, `1.${2 * i + 2}`, "person", "bob@x.com", "再看看"));
    store.startTurn(`t${i}`, "k", "input");
    store.insertMessage(newMessage(chat.id, `1.${2 * i + 3}`, "agent", "k", "要不要改？"));
    store.endTurn(`t${i}`, "completed", null, "block", null);
  }
  const told = ops.turnNotices!(reader, { key: "k", since: 0, ended: null, lang: "zh" }) as any;
  // (what it asks is told to whom it asks: bob, whose word it answered, not everyone in the chat)
  assert.deepEqual(told.notices.map((n: any) => [n.kind, n.to.join(","), n.text]), [["block", "bob@x.com", "要不要改？"]]);
  const entries = store.entriesBefore(chat.id, null, 1);
  const heard = ops.saidNotices!(reader, { thread: chat.id, entries: entries.map((e) => ({ ...e, kind: "message", authorKind: "person", author: "bob@x.com", text: "在吗" })), since: 0, lang: "zh" }) as any[];
  assert.deepEqual(heard.map((n) => [n.kind, n.to.join(","), n.text]), [["message", "ada@x.com", "在吗"]]);
  assert.equal(told.notices[0].title, heard[0].title);
  store.setChatMuted("ADA@x.com", chat.id, true);
  const muted = ops.turnNotices!(reader, { key: "k", since: 0, ended: null, lang: "zh" }) as any;
  assert.deepEqual(muted.notices.map((n: any) => n.to), [["bob@x.com"]], "the one asked still receives a push");
  assert.deepEqual(ops.saidNotices!(reader, { thread: chat.id, entries: entries.map((e) => ({ ...e, kind: "message", authorKind: "person", author: "bob@x.com", text: "在吗" })), since: 0, lang: "zh" }), []);
  store.setChatMuted("ada@x.com", chat.id, false);
  store.setChatMuted("BOB@x.com", chat.id, true);
  const unheard = ops.turnNotices!(reader, { key: "k", since: 0, ended: null, lang: "zh" }) as any;
  assert.deepEqual(unheard.notices, [], "the one asked muted it: nobody else is told instead");
  store.setChatMuted("bob@x.com", chat.id, false);
  assert.deepEqual(asked.filter((sql) => /\bCOUNT\(/i.test(sql)), []);
  assert.ok(!asked.some((sql) => sql.includes("m.n = t.person_n")), "own-chat titles do not read the first message");
});

test("a chat's people hear of its turns and of each other, once, gathered", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notify-"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  const reader = openStore(dir);
  // What the notifier asks of the readers, followed: the notices it gathers are all made once none is left.
  let asking = 0;
  const readers: any = {
    read: async (op: string, a: any) => {
      asking++;
      try {
        return JSON.stringify(ops[op]!(reader, a));
      } finally {
        asking--;
      }
    },
  };
  // In its home workspace "ws", and in "w2" it joined.
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { origin: "http://x", station: "s", workspace: "ws", workspace_name: "ws", name: "s", peers: [], revocations: [], joined: [{ workspace: "w2", workspace_name: "W2", name: "s", peers: [], revocations: [] }] },
    lock: null,
  });
  // Its gathering second, on a clock of the test's.
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const notifier = new Notifier(store, readers, cloud, null as any, { clock });
  const posted: any[][] = [];
  const workspaces: (string | undefined)[] = [];
  notifier.post = async (n, ws) => void (posted.push(n), workspaces.push(ws));
  store.insertSession({ key: "k", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "t", createdAt: 1, lastActiveAt: 1, createdBy: "ada@x.com" } as any);
  const chat = store.openThread("ember", "CHAT", "1.1", null, "ada@x.com");
  store.joinThread(chat.id, "k", "ember");
  store.insertMessage(newMessage(chat.id, "1.2", "person", "bob@x.com", "看一下"));
  store.startTurn("t1", "k", "input");
  store.insertMessage({ ...newMessage(chat.id, "1.3", "agent", "k", "好了"), declared: "final" });
  store.endTurn("t1", "completed", null, "final", null);
  store.insertMessage(newMessage(chat.id, "1.4", "station", "station", "⚠️ 没能启动"));
  const settle = () => new Promise((r) => setImmediate(r));
  for (let i = 0; i < 5 || asking > 0; i++) await settle();
  assert.equal(posted.length, 0, "nothing before the second is up");
  // The second goes by (again, should its wait have begun only after the clock moved).
  for (let i = 0; i < 100 && posted.length === 0; i++) {
    await Effect.runPromise(clock.adjust("1 second"));
    for (let j = 0; j < 5; j++) await settle();
  }
  // Each about its message (what a notification opens the chat at).
  const all = posted.flat().map((n) => [n.kind, n.to.join(","), n.text, n.seq]);
  assert.equal(posted.length, 1, "gathered into one post");
  assert.deepEqual(all.sort(), [
    ["done", "ada@x.com,bob@x.com", "好了", 2],
    ["failed", "ada@x.com", "没能启动", 3],
    ["message", "ada@x.com", "看一下", 1],
  ]);
  // The home workspace's: posted as before, without naming it.
  assert.deepEqual(workspaces, [undefined]);

  // A chat of the joined workspace: its own post, naming it; one of a workspace the station is not in: none.
  store.insertSession({ key: "j", connect: "ember", runtime: "claude", profile: "cc", workspace: "/j", token: "tj", createdAt: 1, lastActiveAt: 1, createdBy: "cy@x.com", ws: "w2" } as any);
  const theirs = store.openThread("ember", "CHAT", "2.1", null, "cy@x.com");
  store.joinThread(theirs.id, "j", "ember");
  store.insertSession({ key: "g", connect: "ember", runtime: "claude", profile: "cc", workspace: "/g", token: "tg", createdAt: 1, lastActiveAt: 1, createdBy: "dee@x.com", ws: "gone" } as any);
  const gone = store.openThread("ember", "CHAT", "3.1", null, "dee@x.com");
  store.joinThread(gone.id, "g", "ember");
  store.insertMessage(newMessage(theirs.id, "2.2", "person", "eve@x.com", "在吗"));
  store.insertMessage(newMessage(gone.id, "3.2", "person", "fay@x.com", "在吗"));
  for (let i = 0; i < 5 || asking > 0; i++) await settle();
  for (let i = 0; i < 100 && posted.length === 1; i++) {
    await Effect.runPromise(clock.adjust("1 second"));
    for (let j = 0; j < 5; j++) await settle();
  }
  assert.deepEqual(workspaces, [undefined, "w2"]);
  assert.deepEqual(posted[1]!.map((n) => [n.session, n.text]), [["j", "在吗"]]);
  notifier.close();
});

test("what a login's card asks says how long is left to log in; another card's, a login of another station's or one ended, as it is", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  // A turn of each session ended just now, asking by the card its thread's post has.
  let told: (change: any) => void = () => {};
  const cards = new Map<number, any>([
    [1, { type: "login", login: "L1" }],
    [2, { type: "login", login: "L1", station: "b".repeat(64) }],
    [3, { type: "options", options: [{ label: "好" }] }],
    [4, { type: "login", login: "gone" }],
    [5, { type: "login", login: "L2" }],
  ]);
  const store: any = {
    subscribe: (f: (change: any) => void) => ((told = f), () => {}),
    lastTurn: () => ({ endedAt: 1 }),
    openerOf: () => null,
    pendingCardHeader: (thread: number) => (cards.has(thread) ? [{ n: 2, ts: "1.2" }, cards.get(thread)] : null),
    sessionWs: () => "ws",
  };
  const notice = (thread: number) => ({ to: ["ada@x.com"], kind: "block", session: `s${thread}`, thread, seq: 2, title: "部署", by: "k", text: "要你登录 gh", at: 1 });
  const readers: any = { read: async (_op: string, a: any) => JSON.stringify({ notices: [notice(Number(a.key.slice(1)))] }) };
  const cloud: any = Object.assign(Object.create(Cloud.prototype), { state: { origin: "http://x", station: "s", workspace: "ws", workspace_name: "ws", name: "s", peers: [], revocations: [], joined: [] }, lock: null });
  const now = 1_000_000;
  // L1 runs out in 14 minutes and a bit; L2 in under one.
  const ends: Record<string, number> = { L1: now + 14 * 60_000 + 5_000, L2: now + 20_000 };
  const notifier = new Notifier(store, readers, cloud, null as any, { clock, now: () => now, deadline: (login) => ends[login] ?? null });
  const posted: any[] = [];
  notifier.post = async (n) => void posted.push(...n);
  const settle = () => new Promise((r) => setImmediate(r));
  for (const thread of cards.keys()) told({ type: "session", key: `s${thread}` });
  for (let i = 0; i < 5; i++) await settle();
  for (let i = 0; i < 100 && posted.length < cards.size; i++) {
    await Effect.runPromise(clock.adjust("1 second"));
    for (let j = 0; j < 5; j++) await settle();
  }
  assert.deepEqual(posted.map((n) => [n.thread, n.text]).sort(), [
    [1, "要你登录 gh（15 分钟内完成登录）"],
    [2, "要你登录 gh"],
    [3, "要你登录 gh"],
    [4, "要你登录 gh"],
    [5, "要你登录 gh（1 分钟内完成登录）"],
  ]);
  // The countdown is a code too, for each device to say in its language: beside `text`, before `at`; no other notice has one.
  const one = posted.find((n) => n.thread === 1)!;
  assert.deepEqual(one.noticeCode, { key: "station.notice.loginWithin", args: { text: "要你登录 gh", minutes: "15" } });
  assert.deepEqual(Object.keys(one), ["to", "kind", "session", "thread", "seq", "title", "by", "text", "noticeCode", "at"]);
  assert.deepEqual(posted.filter((n) => "noticeCode" in n).map((n) => n.thread).sort(), [1, 5]);
  notifier.close();
});

test("billed-fallback notices cool down per workspace and runtime for 4 hours and strip internal ws before posting", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store: any = { subscribe: () => () => {}, sessionWs: () => null };
  const readers: any = { read: async () => "[]" };
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: {
      origin: "http://x",
      station: "s",
      workspace: "ws-home",
      workspace_name: "Home",
      name: "willow",
      peers: [],
      revocations: [],
      joined: [{ workspace: "ws-joined", workspace_name: "Joined", name: "willow-joined", peers: [], revocations: [] }],
    },
    lock: null,
  });
  const posted: { notices: any[]; ws: string | undefined }[] = [];
  const notifier = new Notifier(store, readers, cloud, async (notices, ws) => {
    posted.push({ notices, ws });
  }, { clock });
  const settle = () => new Promise((r) => setImmediate(r));
  const t0 = 1_790_000_000_000;
  // First fallback in home workspace for claude -> accepted.
  assert.equal(notifier.notifyBilledFallback({ workspace: null, runtime: "claude", runtimeTitle: "Claude Code", profile: "OpenRouter", at: t0 }), true);
  // Second within 4h for same (ws-home, claude) -> suppressed.
  assert.equal(notifier.notifyBilledFallback({ workspace: "ws-home", runtime: "claude", runtimeTitle: "Claude Code", profile: "OpenRouter", at: t0 + 3 * 60 * 60 * 1000 }), false);
  // Different runtime in same workspace -> accepted.
  assert.equal(notifier.notifyBilledFallback({ workspace: "ws-home", runtime: "codex", runtimeTitle: "Codex", profile: "API Key", at: t0 + 1_000 }), true);
  // Different workspace (joined) for claude -> accepted and routed with explicit workspace.
  assert.equal(notifier.notifyBilledFallback({ workspace: "ws-joined", runtime: "claude", runtimeTitle: "Claude Code", profile: "OpenRouter", at: t0 + 2_000 }), true);
  // After 4 hours -> accepted again.
  assert.equal(notifier.notifyBilledFallback({ workspace: "ws-home", runtime: "claude", runtimeTitle: "Claude Code", profile: "OpenRouter", at: t0 + 4 * 60 * 60 * 1000 }), true);

  for (let i = 0; i < 10 && posted.length < 2; i++) {
    await Effect.runPromise(clock.adjust("1 second"));
    for (let j = 0; j < 5; j++) await settle();
  }
  const homeBatch = posted.find((p) => p.ws === undefined);
  const joinedBatch = posted.find((p) => p.ws === "ws-joined");
  assert.ok(homeBatch);
  assert.ok(joinedBatch);
  assert.equal(homeBatch.notices.length, 3);
  assert.equal(joinedBatch.notices.length, 1);
  assert.deepEqual(homeBatch.notices[0], {
    to: [],
    audience: "managers",
    kind: "billed",
    session: "billed:claude",
    thread: 0,
    seq: null,
    title: "willow",
    by: "Claude Code",
    text: "OpenRouter",
    at: t0,
  });
  assert.equal("ws" in homeBatch.notices[0], false, "internal ws routing field stripped on wire");
  assert.equal(joinedBatch.notices[0].title, "willow-joined");
  notifier.close();
});

test("chats pushed lately are kept bounded and for a day; each person's taken once", async () => {
  const { PushedRecently, PUSHED_KEPT, PUSHED_TTL_MS } = await import("../src/cloud/notify.ts");
  const kept = new PushedRecently();
  kept.pushed("ws", "k", ["Ada@x.com", "bob@x.com"], 0);
  assert.equal(kept.take("ws", "k", "eve@x.com", 1), false, "not pushed to them");
  assert.equal(kept.take("other", "k", "ada@x.com", 1), false, "another workspace's");
  assert.equal(kept.take("ws", "k", "ada@x.com", 1), true);
  assert.equal(kept.take("ws", "k", "ada@x.com", 2), false, "once");
  assert.equal(kept.take("ws", "k", "bob@x.com", PUSHED_TTL_MS), false, "forgotten after a day");
  for (let i = 0; i <= PUSHED_KEPT; i++) kept.pushed("ws", `s${i}`, ["ada@x.com"], 10);
  assert.equal(kept.size, PUSHED_KEPT);
  assert.equal(kept.take("ws", "s0", "ada@x.com", 11), false, "the least recent let go");
  assert.equal(kept.take("ws", `s${PUSHED_KEPT}`, "ada@x.com", 11), true);
});

test("a chat read, archived or put aside on one device is dismissed on the person's phones only where it was pushed to them", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let told: ((change: any) => void) | null = null;
  const store: any = { subscribe: (f: any) => ((told = f), () => {}), sessionWs: () => null, threadSessions: (thread: number) => (thread === 7 ? [{ session: "k" }] : []) };
  const readers: any = { read: async () => JSON.stringify([{ to: ["ada@x.com"], kind: "message", session: "k", thread: 7, seq: 2, title: "t", by: "Bob", text: "hi", at: 1 }]) };
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { origin: "http://x", station: "s", workspace: "ws", workspace_name: "ws", name: "s", peers: [], revocations: [], joined: [] },
    lock: null,
  });
  const posted: { notices: any[]; ws?: string; dismiss?: any[] }[] = [];
  const notifier = new Notifier(store, readers, cloud, async (notices, ws, dismiss) => void posted.push({ notices, ws, dismiss }), { clock });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const second = async () => {
    await settle();
    await Effect.runPromise(clock.adjust("1 second"));
    await settle();
  };
  // Nothing pushed yet: a read asks nothing.
  told!({ type: "read", viewer: "ada@x.com", thread: 7, n: 1 });
  notifier.seen("k", "ada@x.com");
  await second();
  assert.equal(posted.length, 0);

  // A person's message pushed to Ada.
  told!({ type: "thread", id: 7, entries: [{ n: 2, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await second();
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.dismiss, undefined);

  // Bob reading asks nothing; Ada reading it on her laptop dismisses it once, gathered with nothing else.
  told!({ type: "read", viewer: "bob@x.com", thread: 7, n: 2 });
  told!({ type: "read", viewer: "ada@x.com", thread: 7, n: 2 });
  told!({ type: "read", viewer: "ada@x.com", thread: 7, n: 2 });
  await second();
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[1]!.notices, []);
  assert.deepEqual(posted[1]!.dismiss, [{ to: ["ada@x.com"], session: "k", at: 2000 }], "said at the clock's time of the read");

  // Pushed again, then put aside in 待处理 (the route's `aside`).
  told!({ type: "thread", id: 7, entries: [{ n: 3, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await second();
  notifier.seen("k", "ada@x.com");
  await second();
  assert.deepEqual(posted.at(-1)!.dismiss?.map((d) => [d.to, d.session]), [[["ada@x.com"], "k"]]);

  // Comma's plane takes no dismissals.
  cloud.state = { ...cloud.state, provider: "comma" };
  told!({ type: "thread", id: 7, entries: [{ n: 4, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await second();
  const before = posted.length;
  notifier.seen("k", "ada@x.com");
  await second();
  assert.equal(posted.length, before);
  notifier.close();
});

test("Live Activity clears a request on the first resumed turn even when read on a desktop first", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let told!: (change: any) => void;
  let last: { startedAt: number; endedAt: number | null } = { startedAt: 0, endedAt: 1 };
  const store: any = {
    subscribe: (f: any) => ((told = f), () => {}), lastTurn: () => last, openerOf: () => null,
    sessionWs: () => "ws", pendingCardHeader: () => [{ n: 4 }, { type: "options", move: {} }],
  };
  const cloud: any = { state: {}, provider: () => "stillfail", home: () => "ws", membership: () => ({}), removed: () => false };
  const notice = { to: ["ada@example.test"], session: "k", kind: "block", thread: 7, seq: 4, text: "", at: 1 };
  const readers: any = { read: async () => JSON.stringify([notice]) };
  const posted: any[] = [];
  const notifier = new Notifier(store, readers, cloud, async (notices, _ws, dismiss) => void posted.push({ notices, dismiss }), { clock });
  t.after(() => notifier.close());
  const tick = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await Effect.runPromise(clock.adjust("1 second"));
    await new Promise((resolve) => setImmediate(resolve));
  };
  told({ type: "session", key: "k" });
  await tick();
  assert.equal(posted[0].notices[0].requestKind, "approval");
  notifier.seen("k", "ada@example.test");
  await tick();
  assert.equal(posted[1].dismiss[0].resumed, undefined);
  last = { startedAt: 2001, endedAt: null };
  told({ type: "session", key: "k" });
  told({ type: "session", key: "k" });
  await tick();
  assert.deepEqual(posted[2].dismiss, [{ session: "k", to: ["ada@example.test"], at: 2001, resumed: true }]);
  notice.kind = "failed";
  last = { startedAt: 2001, endedAt: 3001 };
  told({ type: "session", key: "k" });
  await tick();
  assert.equal(posted[3].notices[0].kind, "failed");
  last = { startedAt: 4001, endedAt: null };
  told({ type: "session", key: "k" });
  await tick();
  assert.deepEqual(posted[4].dismiss, [{ session: "k", to: ["ada@example.test"], at: 4001, resumed: true }]);
});

function fakeMentionCloud() {
  return {
    removed: () => false,
    state: { workspace: "ws-home", name: "test-station" },
    home: () => "ws-home",
    provider: () => "stillfail",
    membership: (ws: string) => (ws === "ws-home" ? { workspace: "ws-home", name: "test-station" } : null),
  } as unknown as ConstructorParameters<typeof Notifier>[2];
}

test("Node agent chat_post via store.insertMessage dispatches Notifier push notice once to mentioned member only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-agent-notify-"));
  const dbPath = join(dir, "stillfail.db");
  const store = Store.open(dbPath);
  const readers = new Readers(dir, 1);
  let resolveBatch!: (notices: Notice[]) => void;
  const firstBatch = new Promise<Notice[]>((resolve) => { resolveBatch = resolve; });
  const sent: Notice[][] = [];
  const notifier = new Notifier(store, readers, fakeMentionCloud(), async (notices) => {
    sent.push(notices);
    if (sent.length === 1) resolveBatch(notices);
  });
  try {
    store.insertSession({
      key: "k-ag", connect: "chat", scope: "all", runtime: "claude", profile: "cc",
      workspace: dir, token: "tok", createdAt: 1000, lastActiveAt: 1000, createdBy: "lin@example.com", ws: "ws-home",
    });
    const tid = store.openThread("chat", "CHAT", "1.1", "AgentMention", "lin@example.com").id;
    store.joinThread(tid, "k-ag", "chat");
    store.insertMessage(newMessage(tid, "1.2", "agent", "k-ag", "请 [@Zhou](mailto:zhou@example.com) 看一下"));
    const batch = await firstBatch;
    assert.equal(batch.length, 1);
    assert.deepEqual(batch[0]!.to, ["zhou@example.com"]);
    assert.equal(batch[0]!.kind, "message");
  } finally {
    notifier.close();
    await readers.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Node saidNotices puts @-mentioned recipient first in to (before 25 participants)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-mention-order-"));
  const dbPath = join(dir, "stillfail.db");
  const store = Store.open(dbPath);
  const readers = new Readers(dir, 1);
  let resolveBatch!: (notice: Notice) => void;
  const gotMention = new Promise<Notice>((resolve) => { resolveBatch = resolve; });
  const notifier = new Notifier(store, readers, fakeMentionCloud(), async (notices) => {
    const found = notices.find((n) => n.to.includes("zhou@example.com"));
    if (found) resolveBatch(found);
  });
  try {
    store.insertSession({
      key: "k-25", connect: "chat", scope: "all", runtime: "claude", profile: "cc",
      workspace: dir, token: "tok", createdAt: 1000, lastActiveAt: 1000, createdBy: "lin@example.com", ws: "ws-home",
    });
    const tid = store.openThread("chat", "CHAT", "2.1", "BigGroup", "lin@example.com").id;
    store.joinThread(tid, "k-25", "chat");
    for (let i = 0; i < 25; i++) {
      store.insertMessage(newMessage(tid, `2.${i + 2}`, "person", `p${i}@example.com`, "hi"));
    }
    store.insertMessage(newMessage(tid, "2.99", "person", "bob@example.com", "请 [@Zhou](mailto:zhou@example.com) 确认"));
    const mentionNotice = await gotMention;
    assert.equal(mentionNotice.to[0], "zhou@example.com", "mentioned person must be first in to (inside cloud 20-recipient cap)");
  } finally {
    notifier.close();
    await readers.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Node thread_mentions: shared parser vectors, monotonic watermark, agent keeps owner, mixed-case read projection, handover rollback, and delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-thread-mentions-"));
  const dbPath = join(dir, "stillfail.db");
  const store = Store.open(dbPath);
  const events: Array<{ type: string; viewer?: string; thread?: number; n?: number }> = [];
  const off = store.subscribe((c) => {
    if (c.type === "mentioned") events.push(c as any);
  });
  try {
    // Shared parser vectors (#11): same fixture read by Pion `mentions_notify_test.pion`.
    const vectors = JSON.parse(readFileSync(new URL("./fixtures/mention-vectors.json", import.meta.url), "utf8")) as Array<{
      name: string; text: string; exclude: string | null; expected: string[];
    }>;
    for (const v of vectors) {
      assert.deepEqual(memberMentionsIn(v.text, v.exclude), v.expected, `vector: ${v.name}`);
    }
    // Inline code span > 2048 chars
    assert.deepEqual(memberMentionsIn("`" + "x".repeat(2100) + "[@No](mailto:no@example.com)`"), []);

    store.insertSession({
      key: "k-m", connect: "chat", scope: "all", runtime: "claude", profile: "cc",
      workspace: dir, token: "tok", createdAt: 1000, lastActiveAt: 1000, createdBy: "lin@example.com", ws: "ws-home",
    });
    const tid = store.openThread("chat", "CHAT", "3.1", "Marks", "lin@example.com").id;
    store.joinThread(tid, "k-m", "chat");

    // Non-chat surface (e.g. slack) must NOT record thread_mentions
    const slackTid = store.openThread("slack", "C123", "9.1", "Slack", "lin@example.com").id;
    store.insertMessage({ ...newMessage(slackTid, "9.2", "person", "bob@example.com", "hi [@Alice](mailto:alice@example.com)"), recordMentions: true });
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM thread_mentions WHERE thread = ?").get(slackTid) as { c: number }).c, 0);
    assert.equal(events.length, 0);

    // Opt-in (Fix 3): opening message / default insertMessage without recordMentions:true writes NO row and emits NO event.
    store.insertMessage(newMessage(tid, "3.15", "agent", "k-m", "Opening [@Nobody](mailto:nobody@example.com)"));
    assert.equal(store.db.prepare("SELECT 1 FROM thread_mentions WHERE viewer = 'nobody@example.com'").get(), undefined);
    assert.equal(events.length, 0);

    // Person message mentioning mixed-case ALICE@Example.com and self bob@example.com
    const [n1] = store.insertMessage({ ...newMessage(tid, "3.2", "person", "bob@example.com", "请 [@Alice](mailto:ALICE@Example.com) 和 [@Bob](mailto:bob@example.com) 看一下"), recordMentions: true });
    assert.equal(n1, 2);
    const rows1 = (store.db.prepare("SELECT viewer, n FROM thread_mentions WHERE thread = ? ORDER BY viewer").all(tid) as Array<{ viewer: string; n: number }>).map((r) => ({ viewer: r.viewer, n: r.n }));
    assert.deepEqual(rows1, [{ viewer: "alice@example.com", n: 2 }]);
    assert.deepEqual(events, [{ type: "mentioned", viewer: "alice@example.com", thread: tid, n: 2 }]);

    // Agent message does NOT exclude its own owner (lin@example.com), matching PR A notices.pion.
    events.length = 0;
    const [n2] = store.insertMessage({ ...newMessage(tid, "3.3", "agent", "k-m", "回复 [@Lin](mailto:lin@example.com) 并抄送 [@Zhou](mailto:zhou@example.com)"), recordMentions: true });
    assert.equal(n2, 3);
    const rows2 = (store.db.prepare("SELECT viewer, n FROM thread_mentions WHERE thread = ? ORDER BY viewer").all(tid) as Array<{ viewer: string; n: number }>).map((r) => ({ viewer: r.viewer, n: r.n }));
    assert.deepEqual(rows2, [{ viewer: "alice@example.com", n: 2 }, { viewer: "lin@example.com", n: 3 }, { viewer: "zhou@example.com", n: 3 }]);
    assert.deepEqual(events, [
      { type: "mentioned", viewer: "lin@example.com", thread: tid, n: 3 },
      { type: "mentioned", viewer: "zhou@example.com", thread: tid, n: 3 },
    ]);

    // Watermark model: setRead NEVER deletes thread_mentions and emits NO mentioned event (even mixed-case).
    events.length = 0;
    store.setRead("Zhou@Example.com", tid, 5);
    assert.equal(events.length, 0);
    assert.equal((store.db.prepare("SELECT n FROM thread_mentions WHERE viewer = 'zhou@example.com' AND thread = ?").get(tid) as { n: number } | undefined)?.n, 3);

    // Mention at n <= existing reads.n IS still recorded (monotonic watermark; derived at projection time).
    store.setRead("Lin@Example.com", tid, 10);
    events.length = 0;
    const [n3] = store.insertMessage({ ...newMessage(tid, "3.4", "person", "bob@example.com", "再提 [@Lin](mailto:lin@example.com)"), recordMentions: true });
    assert.equal(n3, 4);
    assert.equal((store.db.prepare("SELECT n FROM thread_mentions WHERE viewer = 'lin@example.com' AND thread = ?").get(tid) as { n: number } | undefined)?.n, 4);
    assert.deepEqual(events, [{ type: "mentioned", viewer: "lin@example.com", thread: tid, n: 4 }]);

    // Handover import conflict takes MAX(n), reads import does NOT delete thread_mentions,
    // and dropImport rollback restores local n=4 instead of deleting the row (#7).
    const ctx = newCtx({ from: "other", fromData: dir, toData: dir, connects: {}, profiles: {}, ws: "ws-home" });
    ctx.threads[String(tid)] = { id: tid, fresh: false, linear: true, lettersLinear: true, ns: {}, ls: {} };
    const touched = { sessions: new Set<string>(), threads: new Set<number>() };
    importRows(store.db, ctx, "thread_mentions", [{ viewer: "LIN@example.com", thread: tid, n: 8, at: 9000 }], touched);
    assert.equal((store.db.prepare("SELECT n FROM thread_mentions WHERE viewer = 'lin@example.com' AND thread = ?").get(tid) as { n: number } | undefined)?.n, 8);
    importRows(store.db, ctx, "thread_mentions", [{ viewer: "lin@example.com", thread: tid, n: 5, at: 9100 }], touched);
    assert.equal((store.db.prepare("SELECT n FROM thread_mentions WHERE viewer = 'lin@example.com' AND thread = ?").get(tid) as { n: number } | undefined)?.n, 8);
    importRows(store.db, ctx, "reads", [{ viewer: "lin@example.com", thread: tid, n: 12, at: 9200 }], touched);
    assert.equal((store.db.prepare("SELECT n FROM thread_mentions WHERE viewer = 'lin@example.com' AND thread = ?").get(tid) as { n: number } | undefined)?.n, 8);
    dropImport(store.db, ctx);
    assert.equal((store.db.prepare("SELECT n FROM thread_mentions WHERE viewer = 'lin@example.com' AND thread = ?").get(tid) as { n: number } | undefined)?.n, 4, "dropImport must restore previous local watermark n=4");

    // Non-member mention is removed only when thread is deleted.
    store.insertMessage({ ...newMessage(tid, "3.5", "person", "bob@example.com", "通知 [@Outsider](mailto:outsider@example.com)"), recordMentions: true });
    assert.ok(store.db.prepare("SELECT 1 FROM thread_mentions WHERE viewer = 'outsider@example.com' AND thread = ?").get(tid));
    store.deleteSession("k-m");
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM thread_mentions WHERE thread = ?").get(tid) as { c: number }).c, 0);
  } finally {
    off();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isRetryableNotifyError classifies transient vs non-retryable errors", () => {
  assert.equal(isRetryableNotifyError(new TypeError("fetch failed")), true);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 429: rate limited")), true);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 500: boom")), true);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 503: unavailable")), true);
  assert.equal(isRetryableNotifyError(Object.assign(new Error("rate"), { status: 429 })), true);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 400: bad")), false);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 401: invalid_signature")), false);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 403: not_in_workspace")), false);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 404: not found")), false);
  assert.equal(isRetryableNotifyError(new Error("still.fail cloud answered 413: too_large")), false);
  assert.equal(isRetryableNotifyError(new Error("this station is not in still.fail cloud")), false);
  assert.equal(isRetryableNotifyError(new Error("this station is not in Comma")), false);
  assert.equal(isRetryableNotifyError(new Error("enrollment changed during notify")), false);
  assert.equal(isRetryableNotifyError(new Error("this station was removed from its workspace")), false);
  assert.equal(isRetryableNotifyError(new Error("this station has no identity key")), false);
  assert.equal(isRetryableNotifyError(new Error("cancelled")), false);
});

test("Notifier retries transient errors with bounded backoff, skips 4xx, and cancels pending retry on close()", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let told!: (change: any) => void;
  const store: any = { subscribe: (f: any) => ((told = f), () => {}), sessionWs: () => "ws", threadSessions: () => [{ session: "k" }] };
  const notice = { to: ["lin@example.com"], kind: "message", session: "k", thread: 7, seq: 2, title: "t", by: "Bob", text: "hi", at: 1 };
  const readers: any = { read: async () => JSON.stringify([notice]) };
  const cloud: any = { state: { workspace: "ws" }, provider: () => "stillfail", home: () => "ws", membership: () => ({}), removed: () => false };
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };

  // 1) Transient failure recovers on retry 2 (attempt 3) and updates pushedRecently.
  let attempts = 0;
  const notifier1 = new Notifier(store, readers, cloud, async () => {
    attempts++;
    if (attempts === 1) throw new TypeError("fetch failed");
    if (attempts === 2) throw new Error("still.fail cloud answered 503: unavailable");
  }, { clock });
  told({ type: "thread", id: 7, entries: [{ n: 2, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  assert.equal(attempts, 1);
  assert.equal(notifier1.pushedRecently.size, 0);
  await Effect.runPromise(clock.adjust("1500 millis"));
  await settle();
  assert.equal(attempts, 2);
  await Effect.runPromise(clock.adjust("4000 millis"));
  await settle();
  assert.equal(attempts, 3);
  assert.equal(notifier1.pushedRecently.size, 1, "pushedRecently updated after retry recovery");
  notifier1.close();

  // 2) Non-retryable 404/401/403 does not retry.
  for (const status of [404, 401, 403]) {
    let calls = 0;
    const notifier4xx = new Notifier(store, readers, cloud, async () => {
      calls++;
      throw new Error(`still.fail cloud answered ${status}: refused`);
    }, { clock });
    const at = clock.currentTimeMillisUnsafe() + 1;
    told({ type: "thread", id: 7, entries: [{ n: 3, kind: "message", authorKind: "person", text: "hi", at }] });
    await settle();
    await Effect.runPromise(clock.adjust("1 second"));
    await settle();
    await Effect.runPromise(clock.adjust("10 seconds"));
    await settle();
    assert.equal(calls, 1, `HTTP ${status} must not retry`);
    notifier4xx.close();
  }

  // 2b) A station enrolled elsewhere between two posts of one notify, or in no plane, is never retried: a retry would send
  // every batch again, the first included, by the new enrollment.
  for (const message of ["enrollment changed during notify", "this station is not in Comma"]) {
    let calls = 0;
    const notifierMoved = new Notifier(store, readers, cloud, async () => {
      calls++;
      throw new Error(message);
    }, { clock });
    told({ type: "thread", id: 7, entries: [{ n: 20 + message.length, kind: "message", authorKind: "person", text: "hi", at: clock.currentTimeMillisUnsafe() + 1 }] });
    await settle();
    await Effect.runPromise(clock.adjust("1 second"));
    await settle();
    await Effect.runPromise(clock.adjust("10 seconds"));
    await settle();
    assert.equal(calls, 1, `"${message}" must not retry`);
    notifierMoved.close();
  }

  // 3) Persistent 503 retries twice (3 attempts total) then drops.
  let calls503 = 0;
  const notifier503 = new Notifier(store, readers, cloud, async () => {
    calls503++;
    throw new Error("still.fail cloud answered 503: down");
  }, { clock });
  told({ type: "thread", id: 7, entries: [{ n: 4, kind: "message", authorKind: "person", text: "hi", at: clock.currentTimeMillisUnsafe() + 1 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  await Effect.runPromise(clock.adjust("1500 millis"));
  await settle();
  await Effect.runPromise(clock.adjust("4000 millis"));
  await settle();
  await Effect.runPromise(clock.adjust("10 seconds"));
  await settle();
  assert.equal(calls503, 3, "persistent 503 attempts 1 initial + 2 retries");
  assert.equal(notifier503.pushedRecently.size, 0);
  notifier503.close();

  // 4) close() cancels pending retry sleep cleanly.
  let callsCancel = 0;
  const notifierCancel = new Notifier(store, readers, cloud, async () => {
    callsCancel++;
    throw new Error("still.fail cloud answered 502: bad gateway");
  }, { clock });
  told({ type: "thread", id: 7, entries: [{ n: 5, kind: "message", authorKind: "person", text: "hi", at: clock.currentTimeMillisUnsafe() + 1 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  assert.equal(callsCancel, 1);
  notifierCancel.close();
  await settle();
  await Effect.runPromise(clock.adjust("10 seconds"));
  await settle();
  assert.equal(callsCancel, 1, "close() cancels pending retry sleep");
});

test("signedPost attaches status and retryAfterMs, and Notifier honors Retry-After with 5000ms cap", async (t) => {
  const cloud: any = {
    state: { origin: "https://cloud.example.test", station: "st-1", workspace: "ws", workspace_name: "ws", name: "s", peers: [], revocations: [], joined: [] },
    provider: () => "stillfail",
    home: () => "ws",
    membership: () => ({}),
    removed: () => false,
  };
  const key: any = { sign: () => "sig" };

  let caught: any = null;
  try {
    await signedPost(cloud, key, "/v1/stations/notify", "tag", { notices: [] }, "still.fail cloud", async () =>
      new Response("rate limited", { status: 429, headers: { "retry-after": "2" } })
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.equal((caught as { status?: number }).status, 429);
  assert.equal((caught as { retryAfterMs?: number }).retryAfterMs, 2_000);

  let caughtCap: any = null;
  try {
    await signedPost(cloud, key, "/v1/stations/notify", "tag", { notices: [] }, "still.fail cloud", async () =>
      new Response("rate limited", { status: 429, headers: { "retry-after": "12" } })
    );
  } catch (err) {
    caughtCap = err;
  }
  assert.equal(caughtCap.status, 429);
  assert.equal(caughtCap.retryAfterMs, 12_000);

  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let told!: (change: any) => void;
  const store: any = { subscribe: (f: any) => ((told = f), () => {}), sessionWs: () => "ws", threadSessions: () => [{ session: "k" }] };
  const notice = { to: ["lin@example.com"], kind: "message", session: "k", thread: 7, seq: 2, title: "t", by: "Bob", text: "hi", at: 1 };
  const readers: any = { read: async () => JSON.stringify([notice]) };
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };

  let attempts = 0;
  const notifier = new Notifier(store, readers, cloud, async () => {
    attempts++;
    if (attempts === 1) throw caught;
    if (attempts === 2) throw caughtCap;
  }, { clock });
  t.after(() => notifier.close());

  told({ type: "thread", id: 7, entries: [{ n: 2, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  assert.equal(attempts, 1);

  // Retry 1 waits full Retry-After: 2000ms (not default 1500ms).
  await Effect.runPromise(clock.adjust("1500 millis"));
  await settle();
  assert.equal(attempts, 1, "must wait full 2000ms Retry-After");
  await Effect.runPromise(clock.adjust("500 millis"));
  await settle();
  assert.equal(attempts, 2, "retried at 2000ms");

  // Retry 2 caps Retry-After: 12000ms at 5000ms.
  await Effect.runPromise(clock.adjust("4999 millis"));
  await settle();
  assert.equal(attempts, 2, "not yet at 5000ms cap");
  await Effect.runPromise(clock.adjust("1 millis"));
  await settle();
  assert.equal(attempts, 3, "retried at 5000ms cap");
});

test("Notifier splits >50 expanded notices per wire batch and retries only the failed batch", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let told!: (change: any) => void;
  const store: any = { subscribe: (f: any) => ((told = f), () => {}), sessionWs: () => "ws", threadSessions: () => [] };
  // 26 notices each with 40 recipients -> 52 expanded notices -> 2 wire batches (50, 2).
  const manyTo = Array.from({ length: 40 }, (_, i) => `u${i}@example.com`);
  const rawNotices = Array.from({ length: 26 }, (_, i) => ({
    to: manyTo,
    kind: "message",
    session: `s${i}`,
    thread: 7,
    seq: i + 1,
    title: "t",
    by: "Bob",
    text: "hi",
    at: 5,
  }));
  const readers: any = { read: async () => JSON.stringify(rawNotices) };
  const cloud: any = { state: { workspace: "ws" }, provider: () => "stillfail", home: () => "ws", membership: () => ({}), removed: () => false };
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };

  const calls: number[] = [];
  let secondFailedOnce = false;
  const notifier = new Notifier(store, readers, cloud, async (notices) => {
    calls.push(notices.length);
    if (notices.length === 2 && !secondFailedOnce) {
      secondFailedOnce = true;
      throw new Error("still.fail cloud answered 503: unavailable");
    }
  }, { clock });
  t.after(() => notifier.close());

  told({ type: "thread", id: 7, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  // Batch 1 (50) succeeded once, batch 2 (2) failed once and is backing off.
  assert.deepEqual(calls, [50, 2]);

  await Effect.runPromise(clock.adjust("1500 millis"));
  await settle();
  // Only batch 2 retried; batch 1 was NOT re-sent.
  assert.deepEqual(calls, [50, 2, 2]);
});

test("Notifier serializes batches FIFO per workspace while isolating other workspaces", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let told!: (change: any) => void;
  const store: any = {
    subscribe: (f: any) => ((told = f), () => {}),
    sessionWs: (key: string) => (key === "kb" ? "ws-b" : "ws-a"),
    threadSessions: () => [{ session: "ka" }],
  };
  let nextNotices: any[] = [];
  const readers: any = { read: async () => JSON.stringify(nextNotices) };
  const cloud: any = {
    state: { workspace: "ws-a", joined: [{ workspace: "ws-b" }] },
    provider: () => "stillfail",
    home: () => "ws-a",
    membership: (ws: string) => (ws === "ws-a" || ws === "ws-b" ? { workspace: ws } : null),
    removed: () => false,
  };
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };

  const logEvents: string[] = [];
  let wsAFailedOnce = false;
  const notifier = new Notifier(store, readers, cloud, async (notices, ws, dismiss) => {
    const tag = ws ?? "ws-a";
    if (dismiss?.length) {
      logEvents.push(`${tag}:dismiss`);
      return;
    }
    if (tag === "ws-a" && !wsAFailedOnce) {
      wsAFailedOnce = true;
      logEvents.push("ws-a:notice:503");
      throw new Error("still.fail cloud answered 503: unavailable");
    }
    logEvents.push(`${tag}:notice:ok:${notices.length}`);
  }, { clock });
  t.after(() => notifier.close());

  // Seed pushedRecently so seen() will enqueue a dismiss for ws-a.
  notifier.pushedRecently.pushed("ws-a", "ka", ["alice@example.test"], clock.currentTimeMillisUnsafe());

  // t=0: enqueue ws-a notice -> gathers at t=1000, fails 503, backs off until t=2500.
  nextNotices = [{ to: ["alice@example.test"], kind: "message", session: "ka", thread: 1, seq: 1, title: "t", by: "Bob", text: "hi", at: 5 }];
  told({ type: "thread", id: 1, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  assert.deepEqual(logEvents, ["ws-a:notice:503"]);

  // t=1000: enqueue dismiss for ws-a AND a notice for ws-b -> gather fires at t=2000 (while ws-a is still backing off until t=2500).
  notifier.seen("ka", "alice@example.test");
  nextNotices = [{ to: ["bob@example.test"], kind: "message", session: "kb", thread: 2, seq: 1, title: "t2", by: "Ann", text: "yo", at: 1500, ws: "ws-b" }];
  told({ type: "thread", id: 2, entries: [{ n: 1, kind: "message", authorKind: "person", text: "yo", at: 1500 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  // ws-b delivered immediately at t=2000; ws-a dismiss is queued behind ws-a notice retry.
  assert.deepEqual(logEvents, ["ws-a:notice:503", "ws-b:notice:ok:1"]);

  // t=2500: ws-a notice retry succeeds, then ws-a dismiss is delivered strictly after it.
  await Effect.runPromise(clock.adjust("500 millis"));
  await settle();
  assert.deepEqual(logEvents, ["ws-a:notice:503", "ws-b:notice:ok:1", "ws-a:notice:ok:1", "ws-a:dismiss"]);
});

test("notify Retry-After accepts only whole seconds and clamps the result", () => {
  for (const raw of ["", "1.5", "2s", "-1", "120x"]) assert.equal(parseRetryAfterMs(raw), undefined);
  assert.equal(parseRetryAfterMs(" 0 "), 1000);
  assert.equal(parseRetryAfterMs(" 2 "), 2000);
  assert.equal(parseRetryAfterMs("999999999999999999999"), 120000);
});

test("Notifier carries the latest 50 dismissals to the next batch when a workspace queue overflows", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store: any = { subscribe: () => () => {}, sessionWs: () => "ws" };
  const cloud: any = { state: { workspace: "ws" }, provider: () => "stillfail", home: () => "ws", membership: () => ({}), removed: () => false };
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const batches: string[][] = [];
  const notifier = new Notifier(store, {} as Readers, cloud, async (_, _ws, dismiss) => {
    batches.push((dismiss ?? []).map((d) => d.session));
    if (batches.length === 1) {
      started.resolve();
      await held.promise;
      throw new Error("still.fail cloud answered 400: refused");
    }
    if (batches.length === 65) drained.resolve();
  }, { clock });
  t.after(() => notifier.close());
  const enqueue = (id: number) => {
    notifier.pushedRecently.pushed("ws", String(id), ["a@example.com"], clock.currentTimeMillisUnsafe());
    notifier.seen(String(id), "a@example.com");
  };
  enqueue(-1);
  await Effect.runPromise(clock.adjust("1 second"));
  await started.promise;
  for (let i = 0; i < 50; i++) enqueue(i);
  await Effect.runPromise(clock.adjust("1 second"));
  for (let i = 50; i < 114; i++) {
    enqueue(i);
    await Effect.runPromise(clock.adjust("1 second"));
  }
  held.resolve();
  await drained.promise;
  assert.deepEqual(batches[1], Array.from({ length: 50 }, (_, i) => String(i + 1)));
  assert.deepEqual(batches.slice(2).flat(), Array.from({ length: 63 }, (_, i) => String(i + 51)));
});

test("a chat's ⚠️ goes with its code, trimmed for a push, beside its text; one with none goes as it did", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notify-"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  const reader = openStore(dir);
  const readers: any = { read: async (op: string, a: any) => JSON.stringify(ops[op]!(reader, a)) };
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { origin: "http://x", station: "s", workspace: "ws", workspace_name: "ws", name: "s", peers: [], revocations: [], joined: [] },
    lock: null,
  });
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const notifier = new Notifier(store, readers, cloud, null as any, { clock });
  const posted: any[] = [];
  notifier.post = async (n) => void posted.push(...n);
  store.insertSession({ key: "k", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "t", createdAt: 1, lastActiveAt: 1, createdBy: "ada@x.com" } as any);
  const chat = store.openThread("ember", "CHAT", "1.1", null, "ada@x.com");
  store.joinThread(chat.id, "k", "ember");
  const settle = () => new Promise((r) => setImmediate(r));
  const gather = async (until: number) => {
    for (let i = 0; i < 100 && posted.length < until; i++) {
      await Effect.runPromise(clock.adjust("1 second"));
      for (let j = 0; j < 5; j++) await settle();
    }
  };
  // The code a chat keeps: `failed`, `restAt` and a long value; a push keeps neither member and cuts the value.
  const why = "错".repeat(300);
  const kept = { ...code("station.notice.failedWhy", { why }), failed: true as const };
  store.insertMessage({ ...newMessage(chat.id, "1.2", "station", "station", "⚠️ 本轮出错：x\n\n原文"), notice: kept } as any);
  await gather(1);
  assert.equal(posted.length, 1);
  const failed = posted[0];
  assert.equal(failed.kind, "failed");
  assert.equal(failed.text, "本轮出错：x");
  assert.deepEqual(failed.noticeCode, { key: "station.notice.failedWhy", args: { why: "错".repeat(279) + "…" } });
  assert.deepEqual(Object.keys(failed), ["to", "kind", "session", "thread", "seq", "title", "by", "text", "noticeCode", "at"]);
  // A code with a `restAt` (a quoted tail a push cannot carry) is void whole: the text alone goes.
  store.insertMessage({ ...newMessage(chat.id, "1.3", "station", "station", "⚠️ 引用"), notice: { ...code("station.notice.failedWhy", { why: "x" }), restAt: 7 } } as any);
  await gather(2);
  assert.equal(posted.length, 2);
  assert.deepEqual(Object.keys(posted[1]), ["to", "kind", "session", "thread", "seq", "title", "by", "text", "at"]);
  // A ⚠️ of no code (from before codes, or whose code was not valid): as before, no `noticeCode`, not even a null.
  store.insertMessage(newMessage(chat.id, "1.4", "station", "station", "⚠️ 没能启动"));
  await gather(3);
  assert.equal(posted.length, 3);
  assert.deepEqual(Object.keys(posted[2]), ["to", "kind", "session", "thread", "seq", "title", "by", "text", "at"]);
  assert.equal(posted[2].text, "没能启动");
  notifier.close();
});

test("a profile's login over is told with its code, in the order its text gives; restricted or not", () => {
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { origin: "http://x", station: "s", workspace: "ws", workspace_name: "ws", name: "s", peers: [], revocations: [], joined: [] },
    lock: null,
  });
  const notifier = new Notifier({ subscribe: () => () => {}, sessionWs: () => null } as any, { read: async () => "[]" } as any, cloud, null as any, {});
  const queued: any[] = [];
  (notifier as any).queue = (n: any[]) => void queued.push(...n);
  const info = { workspaces: ["ws"], profileId: "p1", profile: "work", runtimeTitle: "Claude Code", stationName: "willow", at: 5 };
  assert.equal(notifier.notifyProfileLogin(info, new ProfileLoginCooldown()), 1);
  assert.equal(notifier.notifyProfileLogin({ ...info, profileId: "p2", restricted: true }, new ProfileLoginCooldown()), 1);
  assert.deepEqual(queued.map((n) => n.noticeCode), [
    { key: "station.notice.profileLogin", args: { profile: "work", runtime: "Claude Code", station: "willow" } },
    { key: "station.notice.profileRestricted", args: { profile: "work", runtime: "Claude Code", station: "willow" } },
  ]);
  assert.deepEqual(Object.keys(queued[0]), ["to", "audience", "kind", "session", "thread", "seq", "title", "by", "text", "noticeCode", "at", "ws"]);
  notifier.close();
});

function bigNotices(n: number, text: string) {
  return Array.from({ length: n }, (_, i) => ({ to: ["u@example.com"], kind: "message", session: `s${i}`, thread: 7, seq: i + 1, title: "t", by: "Bob", text, at: 5 }));
}

async function bigNotifier(t: import("node:test").TestContext, post: (notices: any[], ws?: string, dismiss?: any[]) => Promise<void>) {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let told!: (change: any) => void;
  const store: any = { subscribe: (f: any) => ((told = f), () => {}), sessionWs: () => "ws", threadSessions: () => [] };
  // 50 notices of about 6 KiB: over 256 KiB all told, so more than one post.
  const readers: any = { read: async () => JSON.stringify(bigNotices(50, "x".repeat(6000))) };
  const cloud: any = { state: { origin: "https://cloud.example.test", station: "st", workspace: "ws", removed_at: null }, provider: () => "stillfail", home: () => "ws", membership: () => ({}), removed: () => false };
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };
  const notifier = new Notifier(store, readers, cloud, post, { clock });
  t.after(() => notifier.close());
  told({ type: "thread", id: 7, entries: [{ n: 1, kind: "message", authorKind: "person", text: "hi", at: 5 }] });
  await settle();
  await Effect.runPromise(clock.adjust("1 second"));
  await settle();
  return { notifier, cloud, clock, settle };
}

test("Notifier queues a still.fail batch over 256 KiB as posts of their own: a 503 retries the failed post alone", async (t) => {
  const calls: string[][] = [];
  let failed = false;
  const { clock, settle } = await bigNotifier(t, async (notices) => {
    calls.push(notices.map((n) => n.session));
    if (calls.length === 2 && !failed) {
      failed = true;
      throw new Error("still.fail cloud answered 503: unavailable");
    }
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.length < 50 && calls[0]!.length + calls[1]!.length === 50, "split by bytes, nothing lost");
  await Effect.runPromise(clock.adjust("1500 millis"));
  await settle();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], calls[1], "the second post alone, the first not sent again");
});

test("Notifier tells of the posts that reached the plane though a later one is refused", async (t) => {
  const calls: string[][] = [];
  const { notifier, clock } = await bigNotifier(t, async (notices) => {
    calls.push(notices.map((n) => n.session));
    if (calls.length === 2) throw new Error("still.fail cloud answered 400: refused");
  });
  assert.equal(calls.length, 2);
  const at = clock.currentTimeMillisUnsafe();
  assert.equal(notifier.pushedRecently.take("ws", calls[0]![0]!, "u@example.com", at), true, "the delivered post's chats may be taken off phones");
  assert.equal(notifier.pushedRecently.take("ws", calls[1]![0]!, "u@example.com", at), false, "the refused post's are not");
});

test("Notifier never retries a post to a plane the station was enrolled in elsewhere since it was made", async (t) => {
  const calls: number[] = [];
  const { cloud, clock, settle } = await bigNotifier(t, async (notices) => {
    calls.push(notices.length);
    if (calls.length === 1) throw new Error("still.fail cloud answered 503: unavailable");
  });
  assert.equal(calls.length, 1);
  cloud.state = { ...cloud.state, origin: "https://elsewhere.example.test" };
  await Effect.runPromise(clock.adjust("1500 millis"));
  await settle();
  await Effect.runPromise(clock.adjust("10 seconds"));
  await settle();
  assert.equal(calls.length, 1, "no post to the new enrollment, the rest of the queue too");
});

test("Notifier drops the dismissals of an overflowed post made for another enrollment, and carries those of the same one", async (t) => {
  const scope = Effect.runSync(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const store: any = { subscribe: () => () => {}, sessionWs: () => "ws" };
  const cloud: any = { state: { origin: "https://one.example.test", station: "s", workspace: "ws", removed_at: null }, provider: () => "stillfail", home: () => "ws", membership: () => ({}), removed: () => false };
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const batches: string[][] = [];
  const notifier = new Notifier(store, {} as Readers, cloud, async (_, _ws, dismiss) => {
    batches.push((dismiss ?? []).map((d) => d.session));
    if (batches.length === 1) {
      started.resolve();
      await held.promise;
      throw new Error("still.fail cloud answered 400: refused");
    }
    if (batches.length === 65) drained.resolve();
  }, { clock });
  t.after(() => notifier.close());
  const enqueue = (id: string) => {
    notifier.pushedRecently.pushed("ws", id, ["a@example.com"], clock.currentTimeMillisUnsafe());
    notifier.seen(id, "a@example.com");
  };
  enqueue("first");
  await Effect.runPromise(clock.adjust("1 second"));
  await started.promise;
  // a post of the old enrollment waits behind the one in flight; then the station is enrolled elsewhere
  enqueue("old");
  await Effect.runPromise(clock.adjust("1 second"));
  cloud.state = { ...cloud.state, origin: "https://two.example.test" };
  for (let i = 0; i < 70; i++) {
    enqueue(`n${i}`);
    await Effect.runPromise(clock.adjust("1 second"));
  }
  held.resolve();
  await drained.promise;
  assert.equal(batches.flat().includes("old"), false, "the old enrollment's dismissals never go to the new one");
  assert.deepEqual(batches[1], Array.from({ length: 7 }, (_, i) => `n${i}`), "those of the same enrollment are carried on");
});

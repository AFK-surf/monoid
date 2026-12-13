// What the chats' people hear about: a turn told by how it ended, a person's message to the others,
// the station's ⚠️ to everyone; gathered and handed on once.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Notifier, ProfileLoginCooldown } from "../src/cloud/notify.ts";
import { code } from "../src/ops/notice-code.ts";
import { Cloud } from "../src/cloud/state.ts";
import { ops } from "./reference/ops.ts";
import { blockedAsk, openStore } from "./reference/store.ts";
import { turnNotice, wentWrong } from "./reference/notices.ts";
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
  const kept = { ...code("station.notice.failedWhy", { why }), failed: true as const, restAt: 7 };
  store.insertMessage({ ...newMessage(chat.id, "1.2", "station", "station", "⚠️ 本轮出错：x\n\n原文"), notice: kept } as any);
  await gather(1);
  assert.equal(posted.length, 1);
  const failed = posted[0];
  assert.equal(failed.kind, "failed");
  assert.equal(failed.text, "本轮出错：x");
  assert.deepEqual(failed.noticeCode, { key: "station.notice.failedWhy", args: { why: "错".repeat(279) + "…" } });
  assert.deepEqual(Object.keys(failed), ["to", "kind", "session", "thread", "seq", "title", "by", "text", "noticeCode", "at"]);
  // A ⚠️ of no code (from before codes, or whose code was not valid): as before, no `noticeCode`, not even a null.
  store.insertMessage(newMessage(chat.id, "1.3", "station", "station", "⚠️ 没能启动"));
  await gather(2);
  assert.equal(posted.length, 2);
  assert.deepEqual(Object.keys(posted[1]), ["to", "kind", "session", "thread", "seq", "title", "by", "text", "at"]);
  assert.equal(posted[1].text, "没能启动");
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

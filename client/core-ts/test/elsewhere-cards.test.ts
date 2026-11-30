import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { holdLanguage } from "../src/i18n.ts";
import { parseTopic } from "../src/protocol.ts";
import { readItem, sending } from "../src/elsewhere.ts";
import { reprojectChatRow, rowFor } from "../src/chat-row.ts";
import { ensureSlackSaid } from "../src/db/schema.ts";
import { SlackSaidStore } from "../src/db/slack-said.ts";
import type { Sql, SqlRow, SqlValue } from "../src/host.ts";
import { link, prefs, rows, setup, ui } from "./views-rig.ts";

holdLanguage();

function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (sql: string) => { db.exec(sql); },
    run: (sql: string, params: readonly SqlValue[] = []) => Number(db.prepare(sql).run(...(params as any)).changes),
    all: (sql: string, params: readonly SqlValue[] = []) => db.prepare(sql).all(...(params as any)).map((r: any) => Object.values(r) as SqlRow),
    close: () => { db.close(); },
  };
}

test("elsewhere.ts preserves card on chat_post calls to external threads", () => {
  const call = JSON.stringify({
    to: "TASK/4127840511.410726",
    text: "Please complete gcloud sign-in",
    card: { type: "login", login: "lg123", assignee: "alice@example.com" },
  });
  const sent = sending("mcp__stillfail__chat_post", call);
  assert.ok(sent !== null);
  assert.equal(sent.to, "TASK/4127840511.410726");
  assert.deepEqual(sent.card, { type: "login", login: "lg123", assignee: "alice@example.com" });

  const item = readItem(5, {
    kind: "tool_call",
    tool: "mcp__stillfail__chat_post",
    callId: "c1",
    at: "2026-11-30T10:00:00.000Z",
    text: call,
  });
  assert.ok(item !== null && "said" in item);
  assert.deepEqual(item.said[0]!.card, { type: "login", login: "lg123", assignee: "alice@example.com" });
});

test("ensureSlackSaid migrates legacy slack_said table and refills card from transcript", () => {
  const sql = memorySql();
  try {
    sql.exec(`CREATE TABLE transcript (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, session, i))`);
    sql.exec(`CREATE TABLE slack_said (
      station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT,
      user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0,
      refused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session, i, k)
    )`);
    const entry = {
      kind: "tool_call",
      tool: "mcp__stillfail__chat_post",
      callId: "c1",
      at: "2026-11-30T10:00:00.000Z",
      text: JSON.stringify({
        to: "TASK/100.000000",
        text: "Sign in needed",
        card: { type: "login", login: "lg-old", assignee: "alice@example.com" },
      }),
    };
    sql.run("INSERT INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", ["st1", "s1", 1, JSON.stringify(entry)]);
    const store = new SlackSaidStore({ sql } as any);
    store.open();
    // Second ensureSlackSaid is a no-op once `card` column exists.
    assert.equal(ensureSlackSaid(sql), false);
    const rows = store.slackSaid("st1", "s1");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.card, { type: "login", login: "lg-old", assignee: "alice@example.com" });
  } finally {
    sql.close();
  }
});

test("chat-row marks external-thread cards dismissed using card.message.thread when row.thread is null", () => {
  const shared = {
    id: "comma:TASK:1",
    session: "comma:TASK:1",
    thread: null,
    title: "",
    agents: [],
    last: null,
    unread: false,
    mine: false,
    mineOf: [{ id: "alice@example.com", email: "alice@example.com" }],
    card: {
      seq: 4,
      card: { type: "login", login: "lg-1", assignee: "alice@example.com" },
      message: { seq: 4, thread: 5983, text: "Sign in" },
      before: [],
    },
  };
  const own = {
    mine: (p: any) => p?.email === "alice@example.com",
    reads: new Map<number, number>(),
    dismissed: new Set<string>(["5983:4"]),
    kept: new Set<number>(),
    pins: new Map<string, number>(),
  };
  const r = rowFor(shared, own);
  assert.equal(r.card.dismissed, true);

  const cleared = reprojectChatRow(
    r,
    { digest: "d", said: null, named: null, quotedOnly: false, localAdmin: false },
    { ...own, dismissed: new Set<string>() },
    { untitled: "New chat", directMessage: "DM", quotedOnly: "Quoted" },
  );
  assert.equal(cleared.card.dismissed, undefined);
});

test("workspaceMarks emits cardThread for external-only cards so Attention dismiss and answered tracking work", async () => {
  const t = setup();
  const now = t.host.nowMs();
  const a = ui();
  t.subscribe(1, parseTopic({ topic: "workspaceMarks", workspace: "ws" })!);
  await t.readAll([[a, 1]]);
  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws", name: "Home" }] }]);
  t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] });
  t.set(prefs(), { workspace: "ws" });
  t.set(link("ws/st"), { state: "online" });
  t.set(rows("ws/st"), [{
    id: "comma-ext:TASK:1",
    session: "comma-ext:TASK:1",
    thread: null,
    title: "Comma task",
    agents: [{ key: "comma-ext:TASK:1", connect: "comma-ext", profile: "p1", runtime: "claude", model: "opus", effort: null, process: "cold", pending: 0, lastTurn: null }],
    last: null,
    unread: false,
    mine: true,
    creator: { id: "me@x.com", email: "me@x.com" },
    lastActiveAt: now - 1000,
    connect: "comma-ext",
    origin: { via: "comma", connect: "comma-ext", channel: "TASK", thread: "1" },
    card: {
      seq: 4,
      card: { type: "login", login: "lg-1" },
      message: { seq: 4, thread: 5983, ts: "4.0", authorKind: "agent", author: "comma-ext:TASK:1", authorName: null, text: "Sign in", attachments: [], quotes: [], declared: null, createdAt: now - 1000, editedAt: null },
      before: [],
    },
  }]);
  await t.readAll([[a, 1]]);
  const items = a.value.workspaces.ws.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "wait");
  assert.equal(items[0].thread ?? null, null);
  assert.equal(items[0].cardThread, 5983);
  assert.equal(items[0].seq, 4);

  // Marking the external thread's card as answered locally suppresses the Attention item.
  t.views.local.outboxSent("ws/st", 5983, "m1", 5, false);
  t.store.invalidate(parseTopic({ topic: "workspaceMarks", workspace: "ws" })!);
  await t.readAll([[a, 1]]);
  assert.equal(a.value.workspaces.ws.items.length, 0);
});

test("chat view ignores external-thread cards in view.asks and skips failed chat_post login cards", async () => {
  const t = setup();
  const now = t.host.nowMs();
  const a = ui();
  t.subscribe(1, { topic: "chat", station: "ws/st", thread: 10, session: null });
  await t.readAll([[a, 1]]);
  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws", name: "Home" }] }]);
  t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] });
  t.set(prefs(), { workspace: "ws" });
  t.set(link("ws/st"), { state: "online" });
  t.set({ topic: "sessions", station: "ws/st" }, [{
    key: "sess-dual", connect: "comma-ext", scope: "thread", title: null, createdBy: null, boundTo: [], creator: null, participants: [],
    runtime: "claude", profile: "p1", profilePinned: false, model: "opus", effort: null, runtimeSessionId: null, workspace: "/w",
    running: false, createdAt: now - 5000, lastActiveAt: now - 1000, archivedAt: null, process: "cold", turns: 0, pending: 0, firstText: null, lastTurn: null,
  }]);
  t.set({ topic: "threads", station: "ws/st" }, [{
    id: 10, surface: "ember", channel: "EMBER", channelName: null, threadTs: "10.0", title: "Dual", createdAt: now - 5000, creator: null,
    sessions: [{ thread: 10, session: "sess-dual", connect: "ember", joinedAt: 1 }], last: 2,
    lastMessage: { seq: 2, thread: 10, ts: "1.0", authorKind: "agent", author: "sess-dual", authorName: null, text: "Unrelated message at seq 2 in chat thread", attachments: [], quotes: [], declared: null, createdAt: now - 2000, editedAt: null },
    read: 0, unread: 0, people: [], firstText: null,
  }]);
  // Session has chat thread 10 (with message seq 2), while row.card came from external origin thread 5983 at seq 2.
  t.set(rows("ws/st"), [{
    id: "sess-dual",
    session: "sess-dual",
    thread: 10,
    title: "Dual",
    agents: [{ key: "sess-dual", connect: "comma-ext", profile: "p1", runtime: "claude", model: "opus", effort: null, process: "cold", pending: 0, lastTurn: null }],
    last: { seq: 2, authorKind: "agent" },
    unread: false,
    mine: true,
    creator: { id: "me@x.com", email: "me@x.com" },
    lastActiveAt: now - 1000,
    connect: "comma-ext",
    origin: { via: "comma", connect: "comma-ext", channel: "TASK", thread: "1" },
    card: {
      seq: 2,
      card: { type: "login", login: "lg-ext" },
      message: { seq: 2, thread: 5983, ts: "2.0", authorKind: "agent", author: "sess-dual", authorName: null, text: "Ext sign in", attachments: [], quotes: [], declared: null, createdAt: now - 1000, editedAt: null },
      before: [],
    },
  }]);
  t.set({ topic: "thread", station: "ws/st", thread: 10 }, {
    first: 1,
    last: 2,
    end: false,
    entries: [
      { thread: 10, n: 2, kind: "message", ts: "1.0", authorKind: "agent", author: "sess-dual", authorName: null, text: "Unrelated message at seq 2 in chat thread", at: now - 2000 },
    ],
    thread: null,
  });
  t.set({ topic: "logins", station: "ws/st" }, [{ id: "lg-fail", state: "waiting", name: "gcloud", step: "device" }]);
  // Insert one failed chat_post (tool_call + failed tool_result) with a login card into transcript:
  // must NOT render as a live login card in elsewhere entries.
  t.data.putItems("transcript", "ws/st", "sess-dual", [
    [1, {
      kind: "tool_call",
      tool: "mcp__stillfail__chat_post",
      callId: "c-fail",
      at: new Date(now - 500).toISOString(),
      text: JSON.stringify({ to: "TASK/1", text: "Failed post", card: { type: "login", login: "lg-fail", assignee: "me@x.com" } }),
    }],
    [2, {
      kind: "tool_result",
      tool: "mcp__stillfail__chat_post",
      callId: "c-fail",
      at: new Date(now - 400).toISOString(),
      isError: true,
      text: "failed to deliver",
    }],
  ]);
  await t.read(a, 1);
  // view.asks must NOT attach the thread-5983 card onto thread-10's message seq 2.
  assert.ok(a.value, `chat view missing: ${JSON.stringify(a.error)}`);
  assert.equal(a.value.asks.length, 0);
  const msg2 = a.value.messages.find((m: any) => m.seq === 2);
  assert.ok(msg2);
  assert.equal(msg2.asked, undefined);
  assert.equal(msg2.pending, undefined);
  // Failed slack_said entry must NOT carry a live login card.
  const extFail = a.value.messages.find((m: any) => m.text === "Failed post");
  if (extFail) assert.equal(extFail.card, undefined);
});

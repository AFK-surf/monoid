import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readItem, sending } from "../src/elsewhere.ts";
import { reprojectChatRow, rowFor } from "../src/chat-row.ts";
import { ensureSlackSaid } from "../src/db/schema.ts";
import { SlackSaidStore } from "../src/db/slack-said.ts";
import type { Sql, SqlRow, SqlValue } from "../src/host.ts";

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

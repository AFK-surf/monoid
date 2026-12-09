// The sessions whose agents wrote in a chat (store/rows.ts AGENT_AUTHORS, vault/mine.ts `ownChat`): other sessions
// alone, what is said there and its letters both, at most as many as asked, each read by an index.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AGENT_AUTHORS } from "../src/store/rows.ts";

function chats() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE thread_sessions (thread INTEGER NOT NULL, session TEXT NOT NULL, PRIMARY KEY (thread, session));
    CREATE INDEX thread_sessions_session ON thread_sessions (session);
    CREATE TABLE entries (thread INTEGER NOT NULL, n INTEGER NOT NULL, kind TEXT, author_kind TEXT, author TEXT, at INTEGER, PRIMARY KEY (thread, n));
    CREATE INDEX entries_agent_at ON entries (thread, at) WHERE kind = 'message' AND author_kind = 'agent';
    CREATE TABLE letters (thread INTEGER NOT NULL, n INTEGER NOT NULL, author_kind TEXT NOT NULL, author TEXT NOT NULL, PRIMARY KEY (thread, n));
  `);
  return db;
}

test("other sessions' agents, in what is said and in letters, once each, as many as asked", () => {
  const db = chats();
  db.exec("INSERT INTO thread_sessions VALUES (1, 's'), (2, 's'), (3, 'other')");
  const say = db.prepare("INSERT INTO entries VALUES (?, ?, 'message', ?, ?, ?)");
  say.run(1, 1, "person", "alice@x.com", 1);
  say.run(1, 2, "agent", "s", 2);
  say.run(1, 3, "agent", "opener", 3);
  say.run(2, 1, "agent", "opener", 4);
  say.run(3, 1, "agent", "elsewhere", 5);
  const letter = db.prepare("INSERT INTO letters VALUES (?, ?, ?, ?)");
  letter.run(1, 1, "agent", "s");
  letter.run(2, 1, "agent", "st-other/theirs");
  letter.run(2, 2, "agent", "writer");
  const authors = (most: number) => (db.prepare(AGENT_AUTHORS).all("s", most) as { author: string }[]).map((r) => r.author);
  assert.deepEqual(authors(9), ["opener", "st-other/theirs", "writer"]);
  assert.deepEqual(authors(2), ["opener", "st-other/theirs"]);
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${AGENT_AUTHORS}`).all("s", 9) as { detail: string }[]).map((r) => r.detail).join("\n");
  assert.doesNotMatch(plan, /SCAN (e|l|entries|letters)\b(?! USING)/, plan);
});

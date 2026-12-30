import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openMoveDb } from "./move-db-fixture.ts";
import { dbFile } from "./temp-dir.ts";

function initDb(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE sessions (
        key TEXT PRIMARY KEY, connect TEXT NOT NULL, scope TEXT NOT NULL, title TEXT, created_by TEXT,
        runtime TEXT NOT NULL, profile TEXT NOT NULL, profile_pinned INTEGER NOT NULL DEFAULT 0, profiles TEXT,
        model TEXT, effort TEXT, workspace TEXT NOT NULL, cwd TEXT, runtime_session_id TEXT, token TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, told_notes INTEGER, fast INTEGER, ws TEXT,
        context INTEGER, speed TEXT, tui INTEGER
      );
      CREATE TABLE threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT, surface TEXT NOT NULL, channel TEXT NOT NULL, thread_ts TEXT NOT NULL,
        title TEXT, created_by TEXT, created_at INTEGER NOT NULL, home TEXT,
        UNIQUE (surface, channel, thread_ts)
      );
      CREATE TABLE thread_sessions (
        thread INTEGER NOT NULL, session TEXT NOT NULL, connect TEXT NOT NULL, joined_at INTEGER NOT NULL,
        left_at INTEGER, PRIMARY KEY (thread, session)
      );
      CREATE TABLE entries (
        thread INTEGER NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL, target INTEGER, ts TEXT,
        author_kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT, attachments TEXT, quotes TEXT,
        declared TEXT, client TEXT, profile TEXT, runtime TEXT, options TEXT, card TEXT, at INTEGER NOT NULL,
        agent_identity TEXT, letter TEXT, change TEXT, PRIMARY KEY (thread, n)
      );
      CREATE TABLE reads (thread INTEGER NOT NULL, n INTEGER NOT NULL);
      CREATE TABLE deliveries (thread INTEGER NOT NULL, n INTEGER NOT NULL);
    `);
  } finally {
    db.close();
  }
}

test("openThread writes home when passed and keeps null when omitted", () => {
  const path = dbFile("move-db-fixture-");
  initDb(path);
  const store = openMoveDb(path);
  try {
    const key = "chat:c-0123456789abcdef0123456789abcdef";
    const withHome = store.openThread("ember", "CHAT", "100.000001", "seeded with home", "alice@example.test", key);
    const omittedHome = store.openThread("ember", "CHAT", "100.000002", "seeded default", "alice@example.test");
    const nullHome = store.openThread("ember", "CHAT", "100.000003", "seeded explicit null", "alice@example.test", null);

    const row = (id: number) => {
      const got = store.db.prepare("SELECT surface, home FROM threads WHERE id = ?").get(id) as
        | { surface: string; home: string | null }
        | undefined;
      return got === undefined ? undefined : { surface: got.surface, home: got.home };
    };

    assert.deepEqual(row(withHome.id), { surface: "chat", home: key });
    assert.deepEqual(row(omittedHome.id), { surface: "chat", home: null });
    assert.deepEqual(row(nullHome.id), { surface: "chat", home: null });
  } finally {
    store.close();
  }
});

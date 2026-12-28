// The few reads and writes the tests make of a station's own database (`stillfail.db`), beside the station that made it
// and goes on writing it: one connection of the test's, closed by who opened it. It makes no table and no index: the
// station does as it starts (`launch`; `emptyStore` in fault-replica-retire-harness.ts, for a database there before).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SessionRow = { key: string; workspace: string; token: string };
export type TurnRow = { id: string; summary: { endedAt: number | null } };

export type JobRow = { state: string; pgid: number | null; exitCode: number | null; restarts: number };

export class TestStore {
  readonly #db: DatabaseSync;

  /// The database of the station whose data directory is `data`.
  constructor(data: string) {
    const file = join(data, "stillfail.db");
    // (SQLite would make an empty one)
    assert.ok(existsSync(file), `no database at ${file}: start its station first`);
    this.#db = new DatabaseSync(file, { timeout: 5000 });
  }

  getSession(key: string): SessionRow | null {
    return (this.#db.prepare("SELECT key, workspace, token FROM sessions WHERE key = ?").get(key) as SessionRow | undefined) ?? null;
  }

  /// A session's turns, the oldest first.
  listTurns(key: string): TurnRow[] {
    const rows = this.#db.prepare("SELECT id, ended_at FROM turns WHERE session_key = ? ORDER BY started_at").all(key) as { id: string; ended_at: number | null }[];
    return rows.map((r) => ({ id: r.id, summary: { endedAt: r.ended_at } }));
  }

  /// The threads a session is in, the one it joined last first.
  sessionThreads(key: string): { thread: { id: number } }[] {
    const rows = this.#db.prepare("SELECT t.id FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ? ORDER BY ts.joined_at DESC, ts.rowid DESC").all(key) as { id: number }[];
    return rows.map((r) => ({ thread: { id: r.id } }));
  }

  /// A Claude session of the station's own chats on account `cc` (or `profile`), made `at`, whose agent says `token`;
  /// `ws` the workspace it is of (none: the home one).
  insertSession(s: { key: string; workspace: string; token: string; at?: number; connect?: string; profile?: string; title?: string; ws?: string | null }): void {
    const at = s.at ?? Date.now();
    this.#db.prepare("INSERT INTO sessions (key, connect, scope, title, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES (?, ?, 'thread', ?, 'claude', ?, ?, ?, ?, ?, ?)")
      .run(s.key, s.connect ?? "chat", s.title ?? null, s.profile ?? "cc", s.workspace, s.token, at, at, s.ws ?? null);
  }

  /// A session out of lists, by hand of `by`: and the chats of its own with it.
  archiveSession(key: string, by: string): void {
    const now = Date.now();
    this.#db.prepare("UPDATE sessions SET archived_at = ?, archived_by = ? WHERE key = ?").run(now, by, key);
    this.#db.prepare("UPDATE threads SET hidden_at = ?, hidden_by = ? WHERE home = ?").run(now, by, key);
  }

  /// A new thread of the station's own chats (`home`: the session whose own chat it is), by its id.
  openThread(channel: string, threadTs: string, t: { title?: string; createdBy?: string; home?: string; at?: number } = {}): number {
    return Number(this.#db.prepare("INSERT INTO threads (surface, channel, thread_ts, title, created_by, created_at, home) VALUES ('chat', ?, ?, ?, ?, ?, ?)")
      .run(channel, threadTs, t.title ?? null, t.createdBy ?? null, t.at ?? Date.now(), t.home ?? null).lastInsertRowid);
  }

  joinThread(thread: number, session: string): void {
    this.#db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?)").run(thread, session, Date.now());
  }

  /// A message said in a thread, after what is there; `card`: the options card it asks with.
  insertMessage(m: { thread: number; ts: string; authorKind: "person" | "agent"; author: string; text: string; card?: { type: "options"; options: unknown } }): void {
    this.#db.prepare(`INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, options, card, at)
      VALUES (?1, (SELECT COALESCE(MAX(n), 0) + 1 FROM entries WHERE thread = ?1), 'message', ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
      .run(m.thread, m.ts, m.authorKind, m.author, m.text, m.card ? JSON.stringify(m.card.options) : null, m.card ? JSON.stringify(m.card) : null, Date.now());
  }

  getJob(id: string): JobRow | null {
    return (this.#db.prepare("SELECT state, pgid, exit_code AS exitCode, restarts FROM jobs WHERE id = ?").get(id) as JobRow | undefined) ?? null;
  }

  /// What a job said on the way, the latest first.
  jobNotices(id: string, limit: number): { text: string }[] {
    return this.#db.prepare("SELECT text FROM job_notices WHERE job_id = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(id, limit) as { text: string }[];
  }

  /// What a check of an account found, as the station keeps it.
  setProfileCheck(profile: string, check: { state: string; models: string[]; checkedAt: number }): void {
    this.#db.prepare("INSERT INTO profile_status (profile, check_json, checked_at) VALUES (?1, ?2, ?3) ON CONFLICT (profile) DO UPDATE SET check_json = ?2, checked_at = ?3")
      .run(profile, JSON.stringify(check), check.checkedAt);
  }

  /// Which station a connect's thread is told to.
  setConnectThreadStation(connect: string, channel: string, threadTs: string, station: string): void {
    this.#db.prepare("INSERT INTO connect_threads (connect, channel, thread_ts, station) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (connect, channel, thread_ts) DO UPDATE SET station = ?4")
      .run(connect, channel, threadTs, station);
  }

  close(): void {
    this.#db.close();
  }
}

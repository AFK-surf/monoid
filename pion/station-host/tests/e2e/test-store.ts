// The few reads and writes the tests make of a station's own database (`stillfail.db`), beside the station that made it
// and goes on writing it: one connection of the test's, closed by who opened it. It makes no table and no index: the
// station does as it starts (`launch`; `emptyStore` in fault-replica-retire-harness.ts, for a database there before).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SessionRow = { key: string; workspace: string; token: string };
export type TurnRow = { id: number; summary: { endedAt: number | null } };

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
    const rows = this.#db.prepare("SELECT id, ended_at FROM turns WHERE session_key = ? ORDER BY started_at").all(key) as { id: number; ended_at: number | null }[];
    return rows.map((r) => ({ id: r.id, summary: { endedAt: r.ended_at } }));
  }

  /// The threads a session is in, the one it joined last first.
  sessionThreads(key: string): { thread: { id: number } }[] {
    const rows = this.#db.prepare("SELECT t.id FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ? ORDER BY ts.joined_at DESC, ts.rowid DESC").all(key) as { id: number }[];
    return rows.map((r) => ({ thread: { id: r.id } }));
  }

  /// A Claude session of the station's own chats on account `cc`, made `at`, whose agent says `token`.
  insertSession(s: { key: string; workspace: string; token: string; at?: number }): void {
    const at = s.at ?? Date.now();
    this.#db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at) VALUES (?, 'chat', 'thread', 'claude', 'cc', ?, ?, ?, ?)")
      .run(s.key, s.workspace, s.token, at, at);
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

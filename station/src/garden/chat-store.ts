// SQLite state (`<data>/garden/chat-sync.db`) and read-only station store queries
// (`<data>/stillfail.db`) for automatic Monoid Garden chat syncing.
// 1:1 parity with `pion/station-host/host_upkeep/src/garden_chat_store.pion`.
import { access, chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CloudGarden } from "../cloud/state.ts";
import { log } from "../ops/log.ts";
import { stepTurnSyncSeqBackfill } from "../store/schema.ts";
import {
  type CursorWatermark,
  EMPTY_LINKS_HASH,
  type WatchLike,
  clean,
  monoidLink,
  percentDecoded,
  sha256Hex,
  threadAddress,
  turnRowStatusSig,
} from "./chat-records.ts";

const SESSION_KEY_BATCH = 500;

export interface TargetRow {
  target_key: string;
  ws: string;
  origin: string;
  tenant_slug: string;
  handle: string;
  backfill_done: number;
  last_backfill_at: number;
  last_backfill_thread: number;
  updated_at: number;
}

export interface ThreadCursorRow extends CursorWatermark {
  target_key: string;
  thread_id: number;
  address: string;
  garden_chat_id: string;
  visibility: string;
  pending_key: string;
  pending_payload: string;
  pending_state: string;
  retries: number;
  next_retry_at: number;
  /** Entries and letters up to these have had their files sent to the Garden chat; 0 whenever the cursor takes up a chat. */
  file_entry_n: number;
  file_letter_n: number;
}

/** A row's place in its stream, and the files it says. */
export interface FileRow {
  n: number;
  attachments: string | null;
}

export interface ThreadRow {
  id: number;
  surface: string;
  channel: string;
  thread_ts: string;
  title: string | null;
  auto_title: string | null;
  project: string | null;
  tags: string | null;
  archived_at: number | null;
  created_at: number;
  home: string | null;
  cloud_evicted_at: number | null;
  ws: string;
}

export interface RuntimeRow {
  runtime: string;
  id: string;
  at: number;
}

export interface TurnRow {
  sync_seq: number;
  id: string;
  session_key: string;
  declared: string | null;
  ended_at: number | null;
  need: string | null;
  wait_for: string | null;
  detail: string | null;
  thread: number | null;
  about_thread: number | null;
}

export interface PagedRows<T> {
  rows: T[];
  truncated: boolean;
}

interface StoreCaps {
  hasLetters: boolean;
  hasLetterDeliveries: boolean;
  hasOpenedChats: boolean;
  hasRuntimeSessions: boolean;
  hasTurnSyncSeq: boolean;
  hasTurnSyncSeqMeta: boolean;
  hasJobs: boolean;
  hasActiveWatchJobs: boolean;
  hasJobsBySession: boolean;
  hasJobsKind: boolean;
  hasThreadSessionsLeftAt: boolean;
}

const CHAT_SYNC_SCHEMA = `
CREATE TABLE IF NOT EXISTS targets (
  target_key TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  origin TEXT NOT NULL,
  tenant_slug TEXT NOT NULL,
  handle TEXT NOT NULL,
  backfill_done INTEGER NOT NULL DEFAULT 0,
  last_backfill_at INTEGER NOT NULL DEFAULT 0,
  last_backfill_thread INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_cursors (
  target_key TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  garden_chat_id TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT '',
  entry_n INTEGER NOT NULL DEFAULT 0,
  letter_n INTEGER NOT NULL DEFAULT 0,
  turn_at INTEGER NOT NULL DEFAULT 0,
  turn_seq INTEGER NOT NULL DEFAULT 0,
  turn_hist_ceiling INTEGER NOT NULL DEFAULT 0,
  turn_hist_at INTEGER NOT NULL DEFAULT 0,
  turn_hist_id TEXT NOT NULL DEFAULT '',
  meta_hash TEXT NOT NULL DEFAULT '',
  links_hash TEXT NOT NULL DEFAULT '',
  meta_seq INTEGER NOT NULL DEFAULT 0,
  pending_key TEXT NOT NULL DEFAULT '',
  pending_payload TEXT NOT NULL DEFAULT '',
  pending_state TEXT NOT NULL DEFAULT '',
  retries INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  file_entry_n INTEGER NOT NULL DEFAULT 0,
  file_letter_n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (target_key, thread_id)
);
CREATE INDEX IF NOT EXISTS thread_cursors_retry ON thread_cursors(target_key, next_retry_at) WHERE next_retry_at > 0;
CREATE INDEX IF NOT EXISTS thread_cursors_pending ON thread_cursors(target_key, thread_id) WHERE pending_key != '';
`;

/** Columns a `thread_cursors` made before them lacks. */
const ADDED_CURSOR_COLUMNS = ["file_entry_n", "file_letter_n"];

/**
 * Resolves a thread's owning workspace strictly from matching `sessions` rows:
 * only a matching row whose `ws` is NULL/empty falls back to `home_ws`.
 * Unowned threads resolve to `''` and are never leaked to `home_ws`.
 */
export function threadSelectSql(hasLetters: boolean): string {
  const letterFallback = hasLetters
    ? "(SELECT COALESCE(NULLIF(s3.ws, ''), ?) FROM letters l JOIN sessions s3 ON s3.key = l.author WHERE l.thread = t.id ORDER BY l.n LIMIT 1), "
    : "";
  return (
    "SELECT t.id, t.surface, t.channel, t.thread_ts, t.title, t.auto_title, t.project, t.tags, " +
    "t.archived_at, t.created_at, t.home, t.cloud_evicted_at, " +
    "COALESCE(" +
    "(SELECT COALESCE(NULLIF(s.ws, ''), ?) FROM sessions s WHERE s.key = t.home), " +
    "(SELECT COALESCE(NULLIF(s2.ws, ''), ?) FROM thread_sessions ts JOIN sessions s2 ON s2.key = ts.session WHERE ts.thread = t.id ORDER BY ts.joined_at LIMIT 1), " +
    `${letterFallback}'') AS ws ` +
    "FROM threads t"
  );
}

function threadSelectParams(homeWs: string, hasLetters: boolean): string[] {
  return hasLetters ? [homeWs, homeWs, homeWs] : [homeWs, homeWs];
}

export function emptyCursor(targetKey: string, threadId: number, address: string): ThreadCursorRow {
  return {
    target_key: targetKey,
    thread_id: threadId,
    address,
    garden_chat_id: "",
    visibility: "",
    entry_n: 0,
    letter_n: 0,
    turn_at: 0,
    turn_seq: 0,
    turn_hist_ceiling: 0,
    turn_hist_at: 0,
    turn_hist_id: "",
    meta_hash: "",
    links_hash: "",
    meta_seq: 0,
    pending_key: "",
    pending_payload: "",
    pending_state: "",
    retries: 0,
    next_retry_at: 0,
    file_entry_n: 0,
    file_letter_n: 0,
  };
}

export class GardenChatStore {
  readonly #data: string;
  readonly #storePath: string;
  readonly #dbPath: string;
  #stateDb: DatabaseSync | null = null;
  #storeDb: DatabaseSync | null = null;
  #caps: StoreCaps = {
    hasLetters: false,
    hasLetterDeliveries: false,
    hasOpenedChats: false,
    hasRuntimeSessions: false,
    hasTurnSyncSeq: false,
    hasTurnSyncSeqMeta: false,
    hasJobs: false,
    hasActiveWatchJobs: false,
    hasJobsBySession: false,
    hasJobsKind: false,
    hasThreadSessionsLeftAt: false,
  };

  constructor(data: string, storePath: string) {
    this.#data = data;
    this.#storePath = storePath;
    this.#dbPath = join(data, "garden", "chat-sync.db");
  }

  get isOpen(): boolean {
    return this.#stateDb !== null && this.#storeDb !== null;
  }

  get hasStateDb(): boolean {
    return this.#stateDb !== null;
  }

  async hasExistingStateDb(): Promise<boolean> {
    if (this.#stateDb !== null) return true;
    try {
      await access(this.#dbPath);
      return true;
    } catch {
      return false;
    }
  }

  async open(): Promise<boolean> {
    if (this.isOpen) return true;
    const dir = join(this.#data, "garden");
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
    } catch (err) {
      log.warn("garden-chat", "could not create garden dir", {
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    try {
      if (this.#stateDb === null) {
        const db = new DatabaseSync(this.#dbPath, { timeout: 5000 });
        db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
        this.#writeTx(db, () => {
          db.exec(CHAT_SYNC_SCHEMA);
          const had = db.prepare("SELECT name FROM pragma_table_info('thread_cursors')").all() as unknown as Array<{ name: string }>;
          for (const column of ADDED_CURSOR_COLUMNS) {
            if (!had.some((c) => c.name === column)) db.exec(`ALTER TABLE thread_cursors ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
          }
        });
        await chmod(this.#dbPath, 0o600).catch(() => {});
        this.#stateDb = db;
      }
      if (this.#storeDb === null) {
        const store = new DatabaseSync(this.#storePath, { readOnly: true, timeout: 5000 });
        try {
          store.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
          this.#caps = this.#probeCaps(store);
          this.#storeDb = store;
        } catch (err) {
          try {
            store.close();
          } catch {}
          throw err;
        }
      }
      return true;
    } catch (err) {
      log.warn("garden-chat", "could not open sync databases", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  close(): void {
    if (this.#stateDb !== null) {
      try {
        this.#stateDb.close();
      } catch {}
      this.#stateDb = null;
    }
    if (this.#storeDb !== null) {
      try {
        this.#storeDb.close();
      } catch {}
      this.#storeDb = null;
    }
  }

  #probeCaps(store: DatabaseSync): StoreCaps {
    const rows = store
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE " +
          "(type = 'table' AND name IN ('letters', 'letter_deliveries', 'opened_chats', 'runtime_sessions', 'turn_sync_seq', 'turn_sync_seq_meta', 'jobs', 'active_watch_jobs')) " +
          "OR (type = 'index' AND name = 'jobs_by_session')",
      )
      .all() as unknown as Array<{ type: string; name: string }>;
    const tables = new Set<string>();
    let hasJobsBySession = false;
    for (const r of rows) {
      if (r.type === "table") tables.add(r.name);
      else if (r.type === "index" && r.name === "jobs_by_session") hasJobsBySession = true;
    }
    const hasJobs = tables.has("jobs");
    let hasJobsKind = false;
    if (hasJobs) {
      const col = store
        .prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'kind' LIMIT 1")
        .get();
      hasJobsKind = col !== undefined;
    }
    const hasThreadSessionsLeftAt =
      store.prepare("SELECT 1 FROM pragma_table_info('thread_sessions') WHERE name = 'left_at' LIMIT 1").get() !== undefined;
    return {
      hasLetters: tables.has("letters"),
      hasLetterDeliveries: tables.has("letter_deliveries"),
      hasOpenedChats: tables.has("opened_chats"),
      hasRuntimeSessions: tables.has("runtime_sessions"),
      hasTurnSyncSeq: tables.has("turn_sync_seq"),
      hasTurnSyncSeqMeta: tables.has("turn_sync_seq_meta"),
      hasJobs,
      hasActiveWatchJobs: tables.has("active_watch_jobs"),
      hasJobsBySession,
      hasJobsKind,
      hasThreadSessionsLeftAt,
    };
  }

  refreshCaps(): void {
    this.#caps = this.#probeCaps(this.#store());
  }

  isTurnSyncSeqComplete(): boolean {
    const db = this.#store();
    if (!this.#caps.hasTurnSyncSeq || !this.#caps.hasTurnSyncSeqMeta) {
      this.#caps = this.#probeCaps(db);
      if (!this.#caps.hasTurnSyncSeq || !this.#caps.hasTurnSyncSeqMeta) return false;
    }
    const row = db
      .prepare("SELECT complete FROM turn_sync_seq_meta WHERE id = 1")
      .get() as unknown as { complete?: number } | undefined;
    return row !== undefined && Number(row.complete ?? 0) !== 0;
  }

  stepTurnSyncSeqBackfill(batchSize = 1000): boolean {
    const wdb = new DatabaseSync(this.#storePath, { timeout: 500 });
    try {
      wdb.exec("PRAGMA busy_timeout = 500;");
      const done = stepTurnSyncSeqBackfill(wdb, batchSize);
      this.refreshCaps();
      return done;
    } finally {
      try {
        wdb.close();
      } catch {}
    }
  }

  /** Runs a read-only multi-query closure inside a single consistent SQLite WAL snapshot. */
  readSnapshot<T>(fn: () => T): T {
    const db = this.#store();
    db.exec("BEGIN DEFERRED"); // deferred: read-only snapshot on readOnly stillfail.db handle
    try {
      return fn();
    } finally {
      try {
        db.exec("COMMIT");
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {}
      }
    }
  }

  #writeTx<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  #state(): DatabaseSync {
    if (this.#stateDb === null) throw new Error("chat-sync.db is not open");
    return this.#stateDb;
  }

  #store(): DatabaseSync {
    if (this.#storeDb === null) throw new Error("stillfail.db is not open");
    return this.#storeDb;
  }

  /**
   * Inserts or updates a target row. When `resetBackfill` is true (initial activation or re-bind),
   * resets backfill progress while preserving every existing `thread_cursors` watermark.
   */
  upsertTarget(targetKey: string, ws: string, garden: CloudGarden, now: number, resetBackfill: boolean): void {
    const db = this.#state();
    this.#writeTx(db, () => {
      if (resetBackfill) {
        db.prepare(
          "INSERT INTO targets (target_key, ws, origin, tenant_slug, handle, backfill_done, last_backfill_at, last_backfill_thread, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?) " +
            "ON CONFLICT(target_key) DO UPDATE SET backfill_done = 0, last_backfill_at = 0, last_backfill_thread = 0, updated_at = excluded.updated_at",
        ).run(targetKey, ws, garden.origin, garden.tenant_slug, garden.handle, now);
      } else {
        db.prepare(
          "INSERT INTO targets (target_key, ws, origin, tenant_slug, handle, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(target_key) DO UPDATE SET updated_at = excluded.updated_at",
        ).run(targetKey, ws, garden.origin, garden.tenant_slug, garden.handle, now);
      }
    });
  }

  getTarget(targetKey: string): TargetRow | null {
    const db = this.#stateDb;
    if (db === null) return null;
    const row = db.prepare("SELECT * FROM targets WHERE target_key = ?").get(targetKey);
    return row ? (row as unknown as TargetRow) : null;
  }

  markBackfillCursor(targetKey: string, lastThreadId: number, now: number): void {
    const db = this.#state();
    this.#writeTx(db, () => {
      db.prepare("UPDATE targets SET last_backfill_thread = ?, updated_at = ? WHERE target_key = ?").run(
        lastThreadId,
        now,
        targetKey,
      );
    });
  }

  markBackfillDone(targetKey: string, now: number): void {
    const db = this.#state();
    this.#writeTx(db, () => {
      db.prepare("UPDATE targets SET backfill_done = 1, updated_at = ? WHERE target_key = ?").run(now, targetKey);
    });
  }

  getCursor(targetKey: string, threadId: number): ThreadCursorRow | null {
    const db = this.#stateDb;
    if (db === null) return null;
    const row = db
      .prepare("SELECT * FROM thread_cursors WHERE target_key = ? AND thread_id = ?")
      .get(targetKey, threadId);
    return row ? (row as unknown as ThreadCursorRow) : null;
  }

  saveCursor(c: ThreadCursorRow): void {
    const db = this.#state();
    this.#writeTx(db, () => {
      db.prepare(
        "INSERT INTO thread_cursors (" +
          "target_key, thread_id, address, garden_chat_id, visibility, " +
          "entry_n, letter_n, turn_at, turn_seq, turn_hist_ceiling, turn_hist_at, turn_hist_id, meta_hash, links_hash, meta_seq, " +
          "pending_key, pending_payload, pending_state, retries, next_retry_at, file_entry_n, file_letter_n" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(target_key, thread_id) DO UPDATE SET " +
          "address = excluded.address, garden_chat_id = excluded.garden_chat_id, visibility = excluded.visibility, " +
          "entry_n = excluded.entry_n, letter_n = excluded.letter_n, turn_at = excluded.turn_at, turn_seq = excluded.turn_seq, " +
          "turn_hist_ceiling = excluded.turn_hist_ceiling, turn_hist_at = excluded.turn_hist_at, turn_hist_id = excluded.turn_hist_id, " +
          "meta_hash = excluded.meta_hash, links_hash = excluded.links_hash, meta_seq = excluded.meta_seq, " +
          "pending_key = excluded.pending_key, pending_payload = excluded.pending_payload, pending_state = excluded.pending_state, " +
          "retries = excluded.retries, next_retry_at = excluded.next_retry_at, " +
          "file_entry_n = excluded.file_entry_n, file_letter_n = excluded.file_letter_n",
      ).run(
        c.target_key,
        c.thread_id,
        c.address,
        c.garden_chat_id,
        c.visibility,
        c.entry_n,
        c.letter_n,
        c.turn_at,
        c.turn_seq,
        c.turn_hist_ceiling,
        c.turn_hist_at,
        c.turn_hist_id,
        c.meta_hash,
        c.links_hash,
        c.meta_seq,
        c.pending_key,
        c.pending_payload,
        c.pending_state,
        c.retries,
        c.next_retry_at,
        c.file_entry_n,
        c.file_letter_n,
      );
    });
  }

  deleteCursor(targetKey: string, threadId: number): void {
    const db = this.#state();
    this.#writeTx(db, () => {
      db.prepare("DELETE FROM thread_cursors WHERE target_key = ? AND thread_id = ?").run(targetKey, threadId);
    });
  }

  clearRetry(targetKey: string, threadId: number): void {
    const db = this.#state();
    this.#writeTx(db, () => {
      db.prepare("UPDATE thread_cursors SET retries = 0, next_retry_at = 0 WHERE target_key = ? AND thread_id = ?").run(
        targetKey,
        threadId,
      );
    });
  }

  /** Resets a cursor on cross-station `moved` so the next sync re-creates/re-adopts via `/raw`. */
  resetCursorForMove(targetKey: string, threadId: number): boolean {
    const db = this.#stateDb;
    if (db === null) return false;
    const existing = this.getCursor(targetKey, threadId);
    if (existing === null) return false;
    this.#writeTx(db, () => {
      db.prepare(
        "UPDATE thread_cursors SET garden_chat_id = '', visibility = '', " +
          "entry_n = 0, letter_n = 0, turn_at = 0, turn_seq = 0, turn_hist_ceiling = 0, turn_hist_at = 0, turn_hist_id = '', " +
          "meta_hash = '', links_hash = '', meta_seq = 0, " +
          "pending_key = '', pending_payload = '', pending_state = '', retries = 0, next_retry_at = 0 " +
          "WHERE target_key = ? AND thread_id = ?",
      ).run(targetKey, threadId);
    });
    return true;
  }

  /** Resets cursors for `threadId` across ALL targets (bound or temporarily unbound) on cross-station move. */
  resetCursorForMoveAll(threadId: number): boolean {
    const db = this.#stateDb;
    if (db === null) return false;
    let changed = false;
    this.#writeTx(db, () => {
      const res = db
        .prepare(
          "UPDATE thread_cursors SET garden_chat_id = '', visibility = '', " +
            "entry_n = 0, letter_n = 0, turn_at = 0, turn_seq = 0, turn_hist_ceiling = 0, turn_hist_at = 0, turn_hist_id = '', " +
            "meta_hash = '', links_hash = '', meta_seq = 0, " +
            "pending_key = '', pending_payload = '', pending_state = '', retries = 0, next_retry_at = 0 " +
            "WHERE thread_id = ?",
        )
        .run(threadId);
      changed = Number(res.changes) > 0;
    });
    return changed;
  }

  dueRetryThreadId(targetKey: string, now: number): number | null {
    const db = this.#stateDb;
    if (db === null) return null;
    const row = db
      .prepare(
        "SELECT thread_id FROM thread_cursors WHERE target_key = ? AND next_retry_at > 0 AND next_retry_at <= ? " +
          "ORDER BY next_retry_at ASC, thread_id ASC LIMIT 1",
      )
      .get(targetKey, now) as unknown as { thread_id?: number } | undefined;
    return row && typeof row.thread_id === "number" ? row.thread_id : null;
  }

  earliestRetryAt(targetKey: string): number | null {
    const db = this.#stateDb;
    if (db === null) return null;
    const row = db
      .prepare("SELECT MIN(next_retry_at) AS next_at FROM thread_cursors WHERE target_key = ? AND next_retry_at > 0")
      .get(targetKey) as unknown as { next_at?: number | null } | undefined;
    return row && typeof row.next_at === "number" && row.next_at > 0 ? row.next_at : null;
  }

  outboxTotalBytes(): number {
    const db = this.#stateDb;
    if (db === null) return 0;
    const row = db
      .prepare("SELECT COALESCE(SUM(LENGTH(CAST(pending_payload AS BLOB))), 0) AS total FROM thread_cursors WHERE pending_key != ''")
      .get() as unknown as { total?: number } | undefined;
    return row && typeof row.total === "number" ? Math.trunc(row.total) : 0;
  }

  /**
   * Releases global outbox bytes pinned by disconnected targets or non-schedulable rows (`next_retry_at <= 0`)
   * by converting them into clean re-adopt markers, preserving active targets' pending rows verbatim.
   */
  reclaimInactiveOutbox(activeTargetKeys: readonly string[]): void {
    const db = this.#stateDb;
    if (db === null) return;
    const resetCols =
      "UPDATE thread_cursors SET garden_chat_id = '', visibility = '', " +
      "entry_n = 0, letter_n = 0, turn_at = 0, turn_seq = 0, turn_hist_ceiling = 0, turn_hist_at = 0, turn_hist_id = '', " +
      "meta_hash = '', links_hash = '', meta_seq = 0, " +
      "pending_key = '', pending_payload = '', pending_state = '', retries = 0, next_retry_at = 0 " +
      "WHERE pending_key != '' AND ";
    this.#writeTx(db, () => {
      if (activeTargetKeys.length === 0) {
        db.prepare(`${resetCols}1 = 1`).run();
      } else {
        const ph = new Array<string>(activeTargetKeys.length).fill("?").join(", ");
        db.prepare(`${resetCols}(next_retry_at <= 0 OR target_key NOT IN (${ph}))`).run(...activeTargetKeys);
      }
    });
  }

  /** O(N) primary-key cursor scan over non-evicted threads for backfill. */
  nextBackfillBatch(lastThreadId: number, limit = 64): number[] {
    const rows = this.#store()
      .prepare("SELECT id FROM threads WHERE cloud_evicted_at IS NULL AND id > ? ORDER BY id ASC LIMIT ?")
      .all(lastThreadId, limit) as unknown as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }

  readThread(homeWs: string, threadId: number): ThreadRow | null {
    const row = this.#store()
      .prepare(`${threadSelectSql(this.#caps.hasLetters)} WHERE t.id = ?`)
      .get(...threadSelectParams(homeWs, this.#caps.hasLetters), threadId) as unknown as ThreadRow | undefined;
    return row ?? null;
  }

  threadsForSessions(sessionKeys: readonly string[]): number[] {
    const db = this.#store();
    const out = new Set<number>();
    for (let i = 0; i < sessionKeys.length; i += SESSION_KEY_BATCH) {
      const batch = sessionKeys.slice(i, i + SESSION_KEY_BATCH);
      const ph = new Array<string>(batch.length).fill("?").join(", ");
      const homeRows = db.prepare(`SELECT id FROM threads WHERE home IN (${ph})`).all(...batch) as unknown as Array<{ id: number }>;
      for (const r of homeRows) out.add(r.id);
      const joinedRows = db
        .prepare(`SELECT DISTINCT thread FROM thread_sessions WHERE session IN (${ph})`)
        .all(...batch) as unknown as Array<{ thread: number }>;
      for (const r of joinedRows) out.add(r.thread);
    }
    return [...out];
  }

  /** O(log N) max `turn_sync_seq.seq` for `threadId` (index-only seek on `turn_sync_seq_thread`). */
  maxTurnSeq(threadId: number): number {
    if (!this.#caps.hasTurnSyncSeq) throw new Error("turn_sync_seq table not ready");
    const row = this.#store()
      .prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM turn_sync_seq WHERE thread_id = ?")
      .get(threadId) as unknown as { m?: number } | undefined;
    return Number(row?.m ?? 0);
  }

  /**
   * O(log N + K) chronological index seek over `turn_sync_seq_hist(thread_id, ended_at, turn_id)`
   * for initial historical replay (`seq <= maxSeq`), guaranteeing chronological order even when
   * pre-upgrade cloud-archive restores or handovers assigned `seq` out of `ended_at` order.
   */
  queryTurnsHistPage(threadId: number, maxSeq: number, afterAt: number, afterId: string, limit: number): PagedRows<TurnRow> {
    if (!this.#caps.hasTurnSyncSeq) throw new Error("turn_sync_seq table not ready");
    if (limit <= 0) return { rows: [], truncated: false };
    const raw = this.#store()
      .prepare(
        "SELECT s.seq AS sync_seq, t.id, t.session_key, t.declared, t.ended_at, t.need, t.wait_for, t.detail, t.thread, t.about_thread " +
          "FROM turn_sync_seq s JOIN turns t ON t.id = s.turn_id " +
          "WHERE s.thread_id = ? AND (s.ended_at, s.turn_id) > (?, ?) AND s.seq <= ? " +
          "ORDER BY s.ended_at ASC, s.turn_id ASC LIMIT ?",
      )
      .all(threadId, afterAt, afterId, maxSeq, limit + 1) as unknown as TurnRow[];
    return raw.length > limit
      ? { rows: raw.slice(0, limit), truncated: true }
      : { rows: raw, truncated: false };
  }

  /**
   * O(log N + K) index seek over source-DB `turn_sync_seq` (`turn_sync_seq_thread(thread_id, seq)`)
   * joined by PK to `turns`. Fails with an error if `turn_sync_seq` is not installed (never silently empty).
   */
  queryTurnsPage(threadId: number, afterSeq: number, limit: number): PagedRows<TurnRow> {
    if (!this.#caps.hasTurnSyncSeq) throw new Error("turn_sync_seq table not ready");
    if (limit <= 0) return { rows: [], truncated: false };
    const raw = this.#store()
      .prepare(
        "SELECT s.seq AS sync_seq, t.id, t.session_key, t.declared, t.ended_at, t.need, t.wait_for, t.detail, t.thread, t.about_thread " +
          "FROM turn_sync_seq s JOIN turns t ON t.id = s.turn_id " +
          "WHERE s.thread_id = ? AND s.seq > ? ORDER BY s.seq ASC LIMIT ?",
      )
      .all(threadId, afterSeq, limit + 1) as unknown as TurnRow[];
    return raw.length > limit
      ? { rows: raw.slice(0, limit), truncated: true }
      : { rows: raw, truncated: false };
  }

  queryEntriesPage(threadId: number, afterN: number, limit = 200): PagedRows<Record<string, unknown>> {
    const raw = this.#store()
      .prepare("SELECT * FROM entries WHERE thread = ? AND n > ? ORDER BY n ASC LIMIT ?")
      .all(threadId, afterN, limit + 1) as unknown as Array<Record<string, unknown>>;
    return raw.length > limit
      ? { rows: raw.slice(0, limit), truncated: true }
      : { rows: raw, truncated: false };
  }

  queryLettersPage(threadId: number, afterN: number, limit = 200): PagedRows<Record<string, unknown>> {
    if (!this.#caps.hasLetters) return { rows: [], truncated: false };
    const sql = this.#caps.hasLetterDeliveries
      ? "SELECT l.*, (SELECT session FROM letter_deliveries d WHERE d.thread = l.thread AND d.n = l.n LIMIT 1) AS recipient " +
        "FROM letters l WHERE l.thread = ? AND l.n > ? ORDER BY l.n ASC LIMIT ?"
      : "SELECT l.*, '' AS recipient FROM letters l WHERE l.thread = ? AND l.n > ? ORDER BY l.n ASC LIMIT ?";
    const raw = this.#store().prepare(sql).all(threadId, afterN, limit + 1) as unknown as Array<Record<string, unknown>>;
    return raw.length > limit
      ? { rows: raw.slice(0, limit), truncated: true }
      : { rows: raw, truncated: false };
  }

  /** The rows after `afterN` up to `toN`, of their files alone. */
  queryFilesPage(stream: "entries" | "letters", threadId: number, afterN: number, toN: number, limit = 200): PagedRows<FileRow> {
    if (toN <= afterN || (stream === "letters" && !this.#caps.hasLetters)) return { rows: [], truncated: false };
    const raw = this.#store()
      .prepare(`SELECT n, attachments FROM ${stream} WHERE thread = ? AND n > ? AND n <= ? ORDER BY n ASC LIMIT ?`)
      .all(threadId, afterN, toN, limit + 1) as unknown as FileRow[];
    return raw.length > limit
      ? { rows: raw.slice(0, limit), truncated: true }
      : { rows: raw, truncated: false };
  }

  activeWatchesFor(threadId: number): WatchLike[] {
    if (!this.#caps.hasJobs) return [];
    const leftCond = this.#caps.hasThreadSessionsLeftAt ? " AND left_at IS NULL" : "";
    const kindExpr = this.#caps.hasJobsKind ? "j.kind" : "''";
    const join = this.#caps.hasActiveWatchJobs
      ? "CROSS JOIN active_watch_jobs w INDEXED BY active_watch_jobs_session ON w.session = p.session JOIN jobs j ON j.id = w.job"
      : `CROSS JOIN jobs j${this.#caps.hasJobsBySession ? " INDEXED BY jobs_by_session" : ""} ON j.session_key = p.session`;
    const sql =
      "WITH participants(session) AS (" +
      "SELECT home FROM threads WHERE id = ?1 AND home IS NOT NULL AND home <> '' " +
      "UNION " +
      `SELECT session FROM thread_sessions WHERE thread = ?1${leftCond}` +
      ") " +
      `SELECT j.id AS id, j.session_key AS participant_id, j.name AS name, ${kindExpr} AS kind, j.started_at AS started_at ` +
      `FROM participants p ${join} ` +
      "WHERE j.id IS NOT NULL AND j.state = 'running' AND j.watch <> 0 " +
      "ORDER BY j.id ASC";
    return this.#store().prepare(sql).all(threadId) as unknown as WatchLike[];
  }

  hasAnyContent(threadId: number): boolean {
    const db = this.#store();
    if (db.prepare("SELECT 1 FROM entries WHERE thread = ? LIMIT 1").get(threadId) !== undefined) return true;
    if (this.#caps.hasLetters && db.prepare("SELECT 1 FROM letters WHERE thread = ? LIMIT 1").get(threadId) !== undefined) {
      return true;
    }
    if (!this.#caps.hasTurnSyncSeq) throw new Error("turn_sync_seq table not ready");
    if (db.prepare("SELECT 1 FROM turn_sync_seq WHERE thread_id = ? LIMIT 1").get(threadId) !== undefined) return true;
    return this.activeWatchesFor(threadId).length > 0;
  }

  /**
   * Bounded single-batch step of content-verified contiguous prefix matching during `/raw` adopt.
   * Consumes matched signatures in place from `rem` (zero map copy) across at most `limit` local
   * `turn_sync_seq` rows per call so large threads never monopolize the Node event loop.
   */
  adoptTurnSeqStep(
    threadId: number,
    afterSeq: number,
    matchedSeq: number,
    rem: Map<string, number>,
    limit = 500,
  ): { afterSeq: number; matchedSeq: number; done: boolean } {
    if (!this.#caps.hasTurnSyncSeq) throw new Error("turn_sync_seq table not ready");
    const { rows, truncated } = this.queryTurnsPage(threadId, afterSeq, limit);
    if (rows.length === 0) return { afterSeq, matchedSeq, done: true };
    let curAfter = afterSeq;
    let curMatched = matchedSeq;
    for (const row of rows) {
      const seq = Number(row.sync_seq ?? 0);
      curAfter = seq;
      const sig = turnRowStatusSig(row);
      if (sig === "") {
        curMatched = seq;
        continue;
      }
      const left = rem.get(sig) ?? 0;
      if (left > 0) {
        if (left === 1) rem.delete(sig);
        else rem.set(sig, left - 1);
        curMatched = seq;
      } else {
        return { afterSeq: curAfter, matchedSeq: curMatched, done: true };
      }
    }
    return { afterSeq: curAfter, matchedSeq: curMatched, done: !truncated };
  }

  runtimeAt(cache: Map<string, RuntimeRow[]>, key: string, at: number): readonly [string, string] | null {
    if (!this.#caps.hasRuntimeSessions || key === "") return null;
    let chain = cache.get(key);
    if (chain === undefined) {
      chain = this.#store()
        .prepare("SELECT runtime, id, at FROM runtime_sessions WHERE session_key = ? AND runtime IS NOT NULL ORDER BY at, id")
        .all(key) as unknown as RuntimeRow[];
      cache.set(key, chain);
    }
    let found: readonly [string, string] | null = null;
    for (const r of chain) {
      if (found === null || Number(r.at) <= at) found = [r.runtime, r.id];
    }
    return found;
  }

  parentOf(homeWs: string, targetKey: string, thread: ThreadRow): string {
    if (!this.#caps.hasOpenedChats) return "";
    const db = this.#store();
    const opened = db
      .prepare(
        "SELECT parent_station, parent FROM opened_chats " +
          "WHERE child = (SELECT home FROM threads WHERE id = ?) " +
          "OR child IN (SELECT session FROM thread_sessions WHERE thread = ?) LIMIT 1",
      )
      .get(thread.id, thread.id) as unknown as { parent_station?: string | null; parent?: string | null } | undefined;
    if (!opened || typeof opened.parent !== "string" || opened.parent === "") return "";
    if (typeof opened.parent_station === "string" && opened.parent_station !== "") return opened.parent;
    const parentRow = db
      .prepare(
        `${threadSelectSql(this.#caps.hasLetters)} WHERE t.id = COALESCE((SELECT id FROM threads WHERE home = ?), ` +
          "(SELECT thread FROM thread_sessions WHERE session = ? ORDER BY joined_at LIMIT 1))",
      )
      .get(...threadSelectParams(homeWs, this.#caps.hasLetters), opened.parent, opened.parent) as unknown as ThreadRow | undefined;
    if (!parentRow) return "";
    const home = clean(parentRow.home);
    if (home !== "") return home;
    const saved = this.getCursor(targetKey, parentRow.id);
    if (saved && saved.address !== "") return saved.address;
    return threadAddress(parentRow);
  }

  peerAddress(homeWs: string, cache: Map<string, string>, link: string): string {
    const known = cache.get(link);
    if (known !== undefined) return known;
    const parts = (link.split("?")[0] ?? "").split("#")[0]?.split("/") ?? [];
    const key = percentDecoded(parts[parts.length - 1] ?? "");
    let addr = "";
    if (key !== "") {
      const found = this.#store()
        .prepare(
          `${threadSelectSql(this.#caps.hasLetters)} WHERE t.id = COALESCE((SELECT id FROM threads WHERE home = ?), ` +
            "(SELECT thread FROM thread_sessions WHERE session = ? ORDER BY joined_at LIMIT 1))",
        )
        .get(...threadSelectParams(homeWs, this.#caps.hasLetters), key, key) as unknown as ThreadRow | undefined;
      if (found) addr = threadAddress(found);
    }
    cache.set(link, addr);
    return addr;
  }

  linksFor(threadId: number): { text: string; hash: string } {
    if (!this.#caps.hasRuntimeSessions) return { text: "", hash: EMPTY_LINKS_HASH };
    const rows = this.#store()
      .prepare(
        "SELECT DISTINCT r.session_key AS agent, r.runtime AS runtime, r.id AS id, r.at AS at " +
          "FROM thread_sessions ts JOIN runtime_sessions r ON r.session_key = ts.session " +
          "WHERE ts.thread = ? AND r.runtime IS NOT NULL ORDER BY r.session_key, r.at, r.id",
      )
      .all(threadId) as unknown as Array<{ agent: string; runtime: string; id: string }>;
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const r of rows) {
      const line = monoidLink(r.agent, r.runtime, r.id);
      if (line !== "" && !seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
    }
    const text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    return { text, hash: sha256Hex(text) };
  }
}

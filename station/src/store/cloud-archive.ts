// What the store keeps of conversations sealed into an S3/R2 target's immutable cloud archive (replica/cloud-archive.ts):
// its tables, a conversation as it stands (who is in it, how far its logs go, what keeps it from being sealed or let
// go), its rows a page at a time for the archive, and the rows a cloud archive brings back. Every statement uses an
// index and a limit or a conversation's own keys; the writes are the Store's (`cloudEvict`, `cloudRestoreRows`), in one
// `BEGIN IMMEDIATE` each, re-checking what they act on.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { OWNED_WS_SQL } from "./conversations.ts";

type Json = any;

/// `threads.cloud_evicted_at` / `sessions.cloud_evicted_at`: when a conversation's chat and transcripts left the disk
/// for its cloud archive (null: here). `cloud_archives`: each sealed archive of a conversation, one a target, the
/// receipt eviction checks against (`max_archived_at`, `max_entry_n_json`: how far the conversation went as it was
/// sealed). `cloud_archive_objects`: the content-addressed objects a target already holds (a chunk or a blob uploaded
/// once is never sent again). The Pion station makes the same (station_store `schema.pion` `add_cloud_archive`).
export const CLOUD_ARCHIVE_DDL = `
CREATE TABLE IF NOT EXISTS cloud_archives (
  conversation_key TEXT NOT NULL,
  target_id TEXT NOT NULL,
  ws TEXT NOT NULL,
  archive_id TEXT NOT NULL,
  manifest_key TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  max_archived_at INTEGER NOT NULL,
  max_entry_n_json TEXT NOT NULL,
  has_chat INTEGER NOT NULL,
  has_transcripts INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  evicted_at INTEGER,
  touched_at INTEGER,
  bytes_chat INTEGER NOT NULL DEFAULT 0,
  bytes_transcripts INTEGER NOT NULL DEFAULT 0,
  bytes_uploads INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (conversation_key, target_id)
);
CREATE INDEX IF NOT EXISTS cloud_archives_ws_evicted ON cloud_archives (ws, evicted_at);
CREATE INDEX IF NOT EXISTS cloud_archives_evicted ON cloud_archives (target_id, conversation_key) WHERE evicted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS cloud_archive_objects (
  target_id TEXT NOT NULL,
  key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  uploaded_at INTEGER NOT NULL,
  PRIMARY KEY (target_id, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS threads_cloud_evicted ON threads (id) WHERE cloud_evicted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_cloud_evicted ON sessions (key) WHERE cloud_evicted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS cloud_delete_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL,
  ws TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT '',
  conversation_key TEXT NOT NULL,
  archive_id TEXT NOT NULL,
  manifest_key TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL DEFAULT '',
  chat_key TEXT NOT NULL DEFAULT '',
  candidates_json TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS cloud_delete_queue_target ON cloud_delete_queue (target_id, id);
CREATE TABLE IF NOT EXISTS replica_retire_old_gens (
  ws TEXT NOT NULL,
  target_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  PRIMARY KEY (ws, target_id)
);
`;

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);

/// The cloud archive's columns and tables, made as the store opens (forward only).
export function addCloudArchive(db: DatabaseSync): void {
  if (!hasColumn(db, "threads", "cloud_evicted_at")) db.exec("ALTER TABLE threads ADD COLUMN cloud_evicted_at INTEGER");
  if (!hasColumn(db, "sessions", "cloud_evicted_at")) db.exec("ALTER TABLE sessions ADD COLUMN cloud_evicted_at INTEGER");
  db.exec(CLOUD_ARCHIVE_DDL);
  if (!hasColumn(db, "cloud_archives", "origin")) db.exec("ALTER TABLE cloud_archives ADD COLUMN origin TEXT NOT NULL DEFAULT ''");
}

/// The most threads one conversation may span to be sealed: more is left on the disk (a chat bound to thousands of
/// threads is a platform channel's, not a conversation to put away whole).
export const CLOUD_THREADS_MOST = 512;
/// The most sessions one conversation may hold to be sealed.
export const CLOUD_MEMBERS_MOST = 64;
/// Rows read a page at a time for the archive and written a batch at a time when brought back.
export const CLOUD_ROWS_PAGE = 500;

export type CloudMember = { key: string; ws: string | null; archivedAt: number | null; running: boolean; evictedAt: number | null; workspace: string };

/// A conversation as it stands. `blocked`: why it is neither sealed nor let go now (null: it may be). `maxN`: each
/// thread's last entry and letter numbers.
export type CloudConversation = {
  anchor: string;
  ws: string | null;
  members: CloudMember[];
  threads: number[];
  maxArchivedAt: number;
  maxN: Record<string, [number, number]>;
  /// Any of its threads or sessions let go to the cloud already (partly brought back, or wholly away).
  evicted: boolean;
  /// Every one of its threads and sessions let go (nothing brought back since).
  wholly: boolean;
  blocked: string | null;
};

const all = (db: DatabaseSync, sql: string, ...args: SQLInputValue[]): Json[] => db.prepare(sql).all(...args) as Json[];
const one = (db: DatabaseSync, sql: string, ...args: SQLInputValue[]): Json | undefined => db.prepare(sql).get(...args) as Json | undefined;

/// Conversation `anchor` as it stands (no write).
export function cloudConversation(db: DatabaseSync, anchor: string): CloudConversation {
  const rows = all(db, `SELECT key, ws, archived_at, running, cloud_evicted_at, workspace FROM sessions WHERE conv = ?1 AND ${OWNED_WS_SQL}
    UNION SELECT key, ws, archived_at, running, cloud_evicted_at, workspace FROM sessions WHERE key = ?1 AND ${OWNED_WS_SQL} LIMIT ${CLOUD_MEMBERS_MOST + 1}`, anchor);
  const members: CloudMember[] = rows.map((r) => ({
    key: String(r.key),
    ws: r.ws == null ? null : String(r.ws),
    archivedAt: r.archived_at == null ? null : Number(r.archived_at),
    running: Number(r.running) !== 0,
    evictedAt: r.cloud_evicted_at == null ? null : Number(r.cloud_evicted_at),
    workspace: String(r.workspace),
  }));
  const keys = JSON.stringify(members.map((m) => m.key));
  const threads = all(db, `SELECT DISTINCT thread FROM thread_sessions INDEXED BY thread_sessions_session
    WHERE session IN (SELECT value FROM json_each(?1)) ORDER BY thread LIMIT ${CLOUD_THREADS_MOST + 1}`, keys).map((r) => Number(r.thread));
  const ids = JSON.stringify(threads);
  const maxN: Record<string, [number, number]> = {};
  for (const t of threads) maxN[String(t)] = [0, 0];
  for (const r of all(db, "SELECT thread, MAX(n) AS n FROM entries WHERE thread IN (SELECT value FROM json_each(?1)) GROUP BY thread", ids)) {
    maxN[String(r.thread)]![0] = Number(r.n ?? 0);
  }
  for (const r of all(db, "SELECT thread, MAX(n) AS n FROM letters WHERE thread IN (SELECT value FROM json_each(?1)) GROUP BY thread", ids)) {
    maxN[String(r.thread)]![1] = Number(r.n ?? 0);
  }
  const evictedThreads = Number(one(db, "SELECT COUNT(*) AS c FROM threads WHERE id IN (SELECT value FROM json_each(?1)) AND cloud_evicted_at IS NOT NULL", ids)?.c ?? 0);
  const evictedMembers = members.filter((m) => m.evictedAt !== null).length;
  const evicted = evictedThreads > 0 || evictedMembers > 0;
  const wholly = evicted && evictedThreads === threads.length && evictedMembers === members.length;
  const maxArchivedAt = members.reduce((most, m) => Math.max(most, m.archivedAt ?? 0), 0);
  const ws = members.find((m) => m.key === anchor)?.ws ?? members[0]?.ws ?? null;
  const blocked = ((): string | null => {
    if (members.length === 0) return "no sessions";
    if (members.length > CLOUD_MEMBERS_MOST) return "too many sessions";
    if (threads.length > CLOUD_THREADS_MOST) return "too many threads";
    if (threads.length === 0) return "no threads";
    if (members.some((m) => m.archivedAt === null)) return "not archived";
    if (members.some((m) => m.running)) return "running";
    if (new Set(members.map((m) => m.ws)).size > 1) return "several workspaces";
    // A thread another conversation's session is (or was) in is not this conversation's alone to put away.
    if (one(db, `SELECT 1 FROM thread_sessions WHERE thread IN (SELECT value FROM json_each(?1))
      AND session NOT IN (SELECT value FROM json_each(?2)) LIMIT 1`, ids, keys) !== undefined) return "shared thread";
    if (one(db, "SELECT 1 FROM pending_cards WHERE thread IN (SELECT value FROM json_each(?1)) LIMIT 1", ids) !== undefined) return "card waiting";
    if (one(db, "SELECT 1 FROM pending_system_cards WHERE thread IN (SELECT value FROM json_each(?1)) LIMIT 1", ids) !== undefined) return "card waiting";
    if (one(db, `SELECT 1 FROM deliveries INDEXED BY deliveries_pending WHERE session IN (SELECT value FROM json_each(?1))
      AND delivered_at IS NULL LIMIT 1`, keys) !== undefined) return "undelivered";
    return null;
  })();
  return { anchor, ws, members, threads, maxArchivedAt, maxN, evicted, wholly, blocked };
}

/// A sealed archive's receipt, as `cloud_archives` keeps it.
export type CloudReceipt = {
  conversationKey: string;
  targetId: string;
  ws: string;
  archiveId: string;
  manifestKey: string;
  manifestSha256: string;
  maxArchivedAt: number;
  maxN: Record<string, [number, number]>;
  hasChat: boolean;
  hasTranscripts: boolean;
  uploadedAt: number;
  evictedAt: number | null;
  touchedAt: number | null;
  bytesChat: number;
  bytesTranscripts: number;
  bytesUploads: number;
  /// The station that sealed it (what its objects' frames are bound to); "" for one sealed here before it was kept.
  origin: string;
};

const receiptOf = (r: Json): CloudReceipt => {
  let maxN: Record<string, [number, number]> = {};
  try {
    const parsed = JSON.parse(String(r.max_entry_n_json));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) maxN = parsed;
  } catch {}
  return {
    conversationKey: String(r.conversation_key),
    targetId: String(r.target_id),
    ws: String(r.ws),
    archiveId: String(r.archive_id),
    manifestKey: String(r.manifest_key),
    manifestSha256: String(r.manifest_sha256),
    maxArchivedAt: Number(r.max_archived_at),
    maxN,
    hasChat: Number(r.has_chat) !== 0,
    hasTranscripts: Number(r.has_transcripts) !== 0,
    uploadedAt: Number(r.uploaded_at),
    evictedAt: r.evicted_at == null ? null : Number(r.evicted_at),
    touchedAt: r.touched_at == null ? null : Number(r.touched_at),
    bytesChat: Number(r.bytes_chat ?? 0),
    bytesTranscripts: Number(r.bytes_transcripts ?? 0),
    bytesUploads: Number(r.bytes_uploads ?? 0),
    origin: r.origin == null ? "" : String(r.origin),
  };
};

/// Conversation `anchor`'s receipts, a target each.
export function cloudReceipts(db: DatabaseSync, anchor: string): CloudReceipt[] {
  return all(db, "SELECT * FROM cloud_archives WHERE conversation_key = ? LIMIT 64", anchor).map(receiptOf);
}

/// Whether `receipt` holds all of `conv` as it stands: sealed after its last archiving, and no thread said more since.
export function receiptFresh(receipt: CloudReceipt, conv: Pick<CloudConversation, "maxArchivedAt" | "maxN" | "threads">): boolean {
  if (!receipt.hasChat || !receipt.hasTranscripts) return false;
  if (receipt.maxArchivedAt < conv.maxArchivedAt) return false;
  for (const t of conv.threads) {
    const now = conv.maxN[String(t)] ?? [0, 0];
    const then = receipt.maxN[String(t)];
    if (!Array.isArray(then) || !(Number(then[0]) >= now[0]) || !(Number(then[1]) >= now[1])) return false;
  }
  return true;
}

export function putCloudReceipt(db: DatabaseSync, r: CloudReceipt): void {
  db.prepare(`INSERT INTO cloud_archives (conversation_key, target_id, ws, archive_id, manifest_key, manifest_sha256, max_archived_at,
      max_entry_n_json, has_chat, has_transcripts, uploaded_at, evicted_at, touched_at, bytes_chat, bytes_transcripts, bytes_uploads, origin)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
    ON CONFLICT (conversation_key, target_id) DO UPDATE SET ws = excluded.ws, archive_id = excluded.archive_id,
      manifest_key = excluded.manifest_key, manifest_sha256 = excluded.manifest_sha256, max_archived_at = excluded.max_archived_at,
      max_entry_n_json = excluded.max_entry_n_json, has_chat = excluded.has_chat, has_transcripts = excluded.has_transcripts,
      uploaded_at = excluded.uploaded_at, bytes_chat = excluded.bytes_chat, bytes_transcripts = excluded.bytes_transcripts,
      bytes_uploads = excluded.bytes_uploads, origin = excluded.origin`).run(
    r.conversationKey, r.targetId, r.ws, r.archiveId, r.manifestKey, r.manifestSha256, r.maxArchivedAt, JSON.stringify(r.maxN),
    r.hasChat ? 1 : 0, r.hasTranscripts ? 1 : 0, r.uploadedAt, r.evictedAt, r.touchedAt, r.bytesChat, r.bytesTranscripts, r.bytesUploads,
    r.origin,
  );
}

/// The size of object `key` target `target` holds already (uploaded once by this station); null: none.
export function cloudObjectHeld(db: DatabaseSync, target: string, key: string): number | null {
  const r = one(db, "SELECT size FROM cloud_archive_objects WHERE target_id = ? AND key = ?", target, key);
  return r === undefined ? null : Number(r.size);
}

export function cloudObjectPut(db: DatabaseSync, target: string, key: string, sha256: string, size: number, at: number): void {
  db.prepare("INSERT OR REPLACE INTO cloud_archive_objects (target_id, key, sha256, size, uploaded_at) VALUES (?, ?, ?, ?, ?)").run(target, key, sha256, size, at);
}

/// The tables a thread's marks and outcomes are kept in, copied into the archive with it (none written back: they stay).
const THREAD_SIDE_TABLES = ["thread_sessions", "reads", "hidden_chats", "shown_chats", "muted_chats", "kept_chats", "dismissed", "closed_cards", "proposal_outcomes", "deferred_files"];

const tableExists = (db: DatabaseSync, table: string): boolean =>
  one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table) !== undefined;

/// One line of the archive's chat package: a row of `t`.
export type CloudRow = { t: string; r: Record<string, unknown> };

/// Conversation `conv`'s rows for its archive, a page at a time (each a bounded read by a key and an index).
export function* cloudRows(db: DatabaseSync, conv: CloudConversation): Generator<CloudRow[]> {
  for (const thread of conv.threads) {
    const row = one(db, "SELECT * FROM threads WHERE id = ?", thread);
    if (row !== undefined) yield [{ t: "threads", r: row }];
    for (const table of ["entries", "letters"]) {
      let after = Number.MIN_SAFE_INTEGER;
      for (;;) {
        const page = all(db, `SELECT * FROM ${table} WHERE thread = ? AND n > ? ORDER BY n LIMIT ${CLOUD_ROWS_PAGE}`, thread, after);
        if (page.length === 0) break;
        yield page.map((r) => ({ t: table, r }));
        after = Number(page[page.length - 1].n);
        if (page.length < CLOUD_ROWS_PAGE) break;
      }
    }
    for (const table of THREAD_SIDE_TABLES) {
      if (!tableExists(db, table)) continue;
      const page = all(db, `SELECT * FROM ${table} WHERE thread = ? LIMIT 10000`, thread);
      if (page.length > 0) yield page.map((r) => ({ t: table, r }));
    }
  }
  for (const m of conv.members) {
    const row = one(db, "SELECT * FROM sessions WHERE key = ?", m.key);
    if (row !== undefined) yield [{ t: "sessions", r: row }];
    let after: [number, number] = [Number.MIN_SAFE_INTEGER, 0];
    for (;;) {
      const page = all(db, `SELECT rowid AS _rowid, * FROM turns INDEXED BY turns_by_session WHERE session_key = ?1
        AND (started_at, rowid) > (?2, ?3) ORDER BY started_at, rowid LIMIT ${CLOUD_ROWS_PAGE}`, m.key, after[0], after[1]);
      if (page.length === 0) break;
      const last = page[page.length - 1];
      after = [Number(last.started_at), Number(last._rowid)];
      yield page.map(({ _rowid, ...r }) => ({ t: "turns", r }));
      if (page.length < CLOUD_ROWS_PAGE) break;
    }
    const runtime = all(db, "SELECT * FROM runtime_sessions WHERE session_key = ? LIMIT 10000", m.key);
    if (runtime.length > 0) yield runtime.map((r) => ({ t: "runtime_sessions", r }));
    const opened = all(db, `SELECT * FROM opened_chats WHERE child_station = '' AND child = ?1
      UNION SELECT * FROM opened_chats WHERE parent_station = '' AND parent = ?1 LIMIT 10000`, m.key);
    if (opened.length > 0) yield opened.map((r) => ({ t: "opened_chats", r }));
  }
}

/// What `cloudEvict` acts on, as it was when its archive was checked.
/// `targets`: those whose receipts hold the conversation as it stands (marked let go to).
export type CloudEvictPlan = { anchor: string; members: string[]; threads: number[]; maxArchivedAt: number; maxN: Record<string, [number, number]>; targets: string[] };

/// Inside a write transaction: let conversation `plan` go from the store, after checking it is as it was. Each thread
/// keeps its last entry and letter (where its log goes on: a message coming to a platform's thread meanwhile is numbered
/// after them, never over an archived one; and its list shows it as before) and each session its latest turn; the rest
/// of their entries, letters and turns go. False: it changed, nothing written.
export function cloudEvictInTx(db: DatabaseSync, plan: CloudEvictPlan, now: number): boolean {
  const conv = cloudConversation(db, plan.anchor);
  if (conv.blocked !== null) return false;
  const same = (a: readonly (string | number)[], b: readonly (string | number)[]) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
  if (!same(conv.members.map((m) => m.key), plan.members) || !same(conv.threads, plan.threads)) return false;
  if (conv.maxArchivedAt !== plan.maxArchivedAt) return false;
  for (const t of conv.threads) {
    const a = conv.maxN[String(t)] ?? [0, 0];
    const b = plan.maxN[String(t)] ?? [0, 0];
    if (a[0] !== b[0] || a[1] !== b[1]) return false;
  }
  const ids = JSON.stringify(conv.threads);
  const keys = JSON.stringify(conv.members.map((m) => m.key));
  for (const t of conv.threads) {
    const [lastEntry, lastLetter] = conv.maxN[String(t)] ?? [0, 0];
    db.prepare("DELETE FROM entries WHERE thread = ? AND n < ?").run(t, lastEntry);
    db.prepare("DELETE FROM letters WHERE thread = ? AND n < ?").run(t, lastLetter);
  }
  for (const m of conv.members) {
    db.prepare(`DELETE FROM turns WHERE session_key = ?1 AND rowid <> COALESCE((SELECT rowid FROM turns INDEXED BY turns_by_session
      WHERE session_key = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1), -1)`).run(m.key);
  }
  db.prepare("UPDATE threads SET cloud_evicted_at = ?2 WHERE id IN (SELECT value FROM json_each(?1))").run(ids, now);
  db.prepare("UPDATE sessions SET cloud_evicted_at = ?2 WHERE key IN (SELECT value FROM json_each(?1))").run(keys, now);
  db.prepare(`UPDATE cloud_archives SET evicted_at = ?2, touched_at = NULL WHERE conversation_key = ?1
    AND target_id IN (SELECT value FROM json_each(?3))`).run(plan.anchor, now, JSON.stringify(plan.targets));
  return true;
}

const columnsOf = (db: DatabaseSync, table: string): Set<string> =>
  new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));

/// The tables a cloud archive writes back: what eviction let go.
export const RESTORED_TABLES = ["entries", "letters", "turns"] as const;

/// Inside a write transaction: rows of a cloud archive put back where they were (`INSERT OR IGNORE`: a row kept, or
/// written since, stays as it is). The cards waiting in `threads` are as they were before (an archived card put back
/// asks nobody again).
export function cloudRestoreInTx(db: DatabaseSync, threads: readonly number[], rows: readonly CloudRow[]): number {
  const ids = JSON.stringify(threads);
  const pending = all(db, "SELECT thread, n FROM pending_cards WHERE thread IN (SELECT value FROM json_each(?1))", ids);
  const hidden = all(db, "SELECT id, default_hidden FROM threads WHERE id IN (SELECT value FROM json_each(?1))", ids);
  const pendingSystem = all(db, "SELECT thread, n FROM pending_system_cards WHERE thread IN (SELECT value FROM json_each(?1))", ids);
  const cols = new Map<string, Set<string>>();
  let put = 0;
  for (const { t, r } of rows) {
    if (!(RESTORED_TABLES as readonly string[]).includes(t)) continue;
    let have = cols.get(t);
    if (have === undefined) cols.set(t, (have = columnsOf(db, t)));
    const names = Object.keys(r).filter((k) => have.has(k));
    if (names.length === 0) continue;
    const res = db.prepare(`INSERT OR IGNORE INTO ${t} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...names.map((k) => r[k] as SQLInputValue));
    put += Number(res.changes);
  }
  db.prepare("DELETE FROM pending_cards WHERE thread IN (SELECT value FROM json_each(?1))").run(ids);
  db.prepare("DELETE FROM pending_system_cards WHERE thread IN (SELECT value FROM json_each(?1))").run(ids);
  const back = db.prepare("INSERT OR IGNORE INTO pending_cards (thread, n) VALUES (?, ?)");
  for (const p of pending) back.run(p.thread, p.n);
  const backSystem = db.prepare("INSERT OR IGNORE INTO pending_system_cards (thread, n) VALUES (?, ?)");
  for (const p of pendingSystem) backSystem.run(p.thread, p.n);
  // (an old card put back asks nobody again: a chat a connect keeps out of the lists stays out, `default_hidden_asked`)
  const keep = db.prepare("UPDATE threads SET default_hidden = ?2 WHERE id = ?1 AND default_hidden IS NOT ?2");
  for (const h of hidden) keep.run(h.id, h.default_hidden);
  return put;
}

/// The threads of `ids` let go to the cloud (bounded by the ids asked).
export function cloudEvictedThreads(db: DatabaseSync, ids: readonly number[]): number[] {
  if (ids.length === 0) return [];
  return all(db, "SELECT id FROM threads WHERE id IN (SELECT value FROM json_each(?1)) AND cloud_evicted_at IS NOT NULL", JSON.stringify(ids)).map((r) => Number(r.id));
}

/// Whether session `key` has its transcripts in the cloud.
export function cloudEvictedSession(db: DatabaseSync, key: string): boolean {
  return one(db, "SELECT 1 FROM sessions WHERE key = ? AND cloud_evicted_at IS NOT NULL", key) !== undefined;
}

/// Whether any session other than those of `keys` (archived ones too) goes on with runtime `runtime`'s session `id`:
/// store.ts TRANSCRIPT_REFERENCED for a whole conversation, so its own sessions never keep each other's transcripts.
export function transcriptReferencedOutside(db: DatabaseSync, runtime: string, id: string, keys: ReadonlySet<string>): boolean {
  const list = JSON.stringify([...keys]);
  return one(db, `SELECT 1 FROM runtime_sessions r INDEXED BY runtime_sessions_by_id CROSS JOIN sessions s ON s.key = r.session_key
      WHERE r.id = ?1 AND COALESCE(r.runtime, s.original_runtime, s.runtime) = ?2 AND s.key NOT IN (SELECT value FROM json_each(?3))
    UNION ALL SELECT 1 FROM sessions s INDEXED BY sessions_by_runtime_id
      WHERE s.runtime_session_id = ?1 AND s.runtime = ?2 AND s.key NOT IN (SELECT value FROM json_each(?3))
        AND NOT EXISTS (SELECT 1 FROM runtime_sessions r WHERE r.session_key = s.key AND r.id = ?1)
    LIMIT 1`, id, runtime, list) !== undefined;
}

/// Persistent outbox item for deleting a conversation's remote cloud archive objects on S3/R2.
export type CloudDeleteItem = {
  id: number;
  targetId: string;
  ws: string;
  origin: string;
  conversationKey: string;
  archiveId: string;
  manifestKey: string;
  manifestSha256: string;
  chatKey: string;
  candidates: string[] | null;
  createdAt: number;
  attempts: number;
  lastError: string;
};

function ensureCloudDeleteQueueInTx(db: DatabaseSync): void {
  if (!tableExists(db, "cloud_delete_queue")) {
    db.exec(`CREATE TABLE IF NOT EXISTS cloud_delete_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id TEXT NOT NULL,
      ws TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT '',
      conversation_key TEXT NOT NULL,
      archive_id TEXT NOT NULL,
      manifest_key TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL DEFAULT '',
      chat_key TEXT NOT NULL DEFAULT '',
      candidates_json TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS cloud_delete_queue_target ON cloud_delete_queue (target_id, id);`);
  }
}

/// Enqueues cloud_archives rows for `anchor` into `cloud_delete_queue` and removes them from `cloud_archives`
/// inside `deleteSession`'s `BEGIN IMMEDIATE` transaction. When `newAnchor` is non-null (a multi-member conversation
/// still has surviving members after re-anchoring), only non-evicted receipts are enqueued and evicted receipts are
/// re-anchored to `newAnchor`; when `allDeleted` is true, every receipt for `anchor` is enqueued and deleted.
export function enqueueCloudDeletesOnDeleteInTx(
  db: DatabaseSync,
  anchor: string,
  allDeleted: boolean,
  newAnchor: string | null,
  now: number,
): number {
  if (!tableExists(db, "cloud_archives")) return 0;
  ensureCloudDeleteQueueInTx(db);
  const rows = allDeleted
    ? all(db, "SELECT target_id, ws, origin, conversation_key, archive_id, manifest_key, manifest_sha256 FROM cloud_archives WHERE conversation_key = ? LIMIT 64", anchor)
    : all(db, "SELECT target_id, ws, origin, conversation_key, archive_id, manifest_key, manifest_sha256 FROM cloud_archives WHERE conversation_key = ? AND evicted_at IS NULL LIMIT 64", anchor);
  const ins = db.prepare(
    `INSERT INTO cloud_delete_queue (target_id, ws, origin, conversation_key, archive_id, manifest_key, manifest_sha256, candidates_json, created_at, attempts, last_error)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '', ?8, 0, '')`,
  );
  for (const r of rows) {
    ins.run(
      String(r.target_id),
      String(r.ws),
      r.origin == null ? "" : String(r.origin),
      String(r.conversation_key),
      String(r.archive_id),
      String(r.manifest_key),
      String(r.manifest_sha256 ?? ""),
      now,
    );
  }
  if (allDeleted) {
    db.prepare("DELETE FROM cloud_archives WHERE conversation_key = ?").run(anchor);
  } else {
    db.prepare("DELETE FROM cloud_archives WHERE conversation_key = ? AND evicted_at IS NULL").run(anchor);
    if (newAnchor !== null && newAnchor !== anchor) {
      db.prepare("UPDATE OR IGNORE cloud_archives SET conversation_key = ?1 WHERE conversation_key = ?2 AND evicted_at IS NOT NULL").run(newAnchor, anchor);
      db.prepare("DELETE FROM cloud_archives WHERE conversation_key = ?1").run(anchor);
    }
  }
  return rows.length;
}

/// Pending cloud delete queue items (fewest attempts first so deferred items rotate behind fresh ones, bounded).
export function cloudDeleteQueueList(db: DatabaseSync, limit = 64): CloudDeleteItem[] {
  if (!tableExists(db, "cloud_delete_queue")) return [];
  return all(db, "SELECT * FROM cloud_delete_queue ORDER BY attempts ASC, id ASC LIMIT ?", limit).map((r) => {
    let candidates: string[] | null = null;
    const raw = r.candidates_json == null ? "" : String(r.candidates_json);
    if (raw !== "") {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) candidates = parsed.map((x) => String(x));
      } catch {}
    }
    return {
      id: Number(r.id),
      targetId: String(r.target_id),
      ws: String(r.ws),
      origin: r.origin == null ? "" : String(r.origin),
      conversationKey: String(r.conversation_key),
      archiveId: String(r.archive_id),
      manifestKey: String(r.manifest_key),
      manifestSha256: r.manifest_sha256 == null ? "" : String(r.manifest_sha256),
      chatKey: r.chat_key == null ? "" : String(r.chat_key),
      candidates,
      createdAt: Number(r.created_at),
      attempts: Number(r.attempts ?? 0),
      lastError: r.last_error == null ? "" : String(r.last_error),
    };
  });
}

export function cloudDeleteQueueEnqueueOne(
  db: DatabaseSync,
  item: { targetId: string; ws: string; origin: string; conversationKey: string; archiveId: string; manifestKey: string; manifestSha256: string; chatKey?: string; candidates?: readonly string[] },
  now: number,
): void {
  ensureCloudDeleteQueueInTx(db);
  db.prepare(
    `INSERT INTO cloud_delete_queue (target_id, ws, origin, conversation_key, archive_id, manifest_key, manifest_sha256, chat_key, candidates_json, created_at, attempts, last_error)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, '')`,
  ).run(
    item.targetId,
    item.ws,
    item.origin,
    item.conversationKey,
    item.archiveId,
    item.manifestKey,
    item.manifestSha256,
    item.chatKey ?? "",
    item.candidates !== undefined ? JSON.stringify(item.candidates) : "",
    now,
  );
}

export function cloudDeleteQueueSetCandidates(db: DatabaseSync, id: number, candidates: readonly string[], chatKey?: string, bumpAttempts = false): void {
  if (bumpAttempts) {
    if (chatKey !== undefined && chatKey !== "") {
      db.prepare("UPDATE cloud_delete_queue SET candidates_json = ?2, chat_key = ?3, attempts = attempts + 1 WHERE id = ?1").run(id, JSON.stringify(candidates), chatKey);
    } else {
      db.prepare("UPDATE cloud_delete_queue SET candidates_json = ?2, attempts = attempts + 1 WHERE id = ?1").run(id, JSON.stringify(candidates));
    }
    return;
  }
  if (chatKey !== undefined && chatKey !== "") {
    db.prepare("UPDATE cloud_delete_queue SET candidates_json = ?2, chat_key = ?3 WHERE id = ?1").run(id, JSON.stringify(candidates), chatKey);
  } else {
    db.prepare("UPDATE cloud_delete_queue SET candidates_json = ?2 WHERE id = ?1").run(id, JSON.stringify(candidates));
  }
}

export function cloudDeleteQueueFail(db: DatabaseSync, id: number, error: string): void {
  db.prepare("UPDATE cloud_delete_queue SET attempts = attempts + 1, last_error = ?2 WHERE id = ?1").run(id, error.slice(0, 500));
}

export function cloudDeleteQueueDone(db: DatabaseSync, id: number): void {
  db.prepare("DELETE FROM cloud_delete_queue WHERE id = ?1").run(id);
}

/// Number of pending remote cloud-archive deletions queued for any of `targets`.
export function cloudDeletePending(db: DatabaseSync, targets: readonly string[]): number {
  if (targets.length === 0 || !tableExists(db, "cloud_delete_queue")) return 0;
  const r = one(db, "SELECT COUNT(*) AS n FROM cloud_delete_queue WHERE target_id IN (SELECT value FROM json_each(?1))", JSON.stringify(targets));
  return Number(r?.n ?? 0);
}

/// All undeleted cloud_archives receipts on `targetId` (paginated by rowid to stay bounded).
export function cloudArchivesForTarget(db: DatabaseSync, targetId: string, afterRowid = 0, limit = 500): { receipts: CloudReceipt[]; lastRowid: number } {
  if (!tableExists(db, "cloud_archives")) return { receipts: [], lastRowid: afterRowid };
  const rows = all(db, "SELECT rowid AS _rowid, * FROM cloud_archives WHERE target_id = ?1 AND rowid > ?2 ORDER BY rowid ASC LIMIT ?3", targetId, afterRowid, limit);
  const lastRowid = rows.length > 0 ? Number(rows[rows.length - 1]!._rowid) : afterRowid;
  return { receipts: rows.map(receiptOf), lastRowid };
}

function ensureRetireOldGensTable(db: DatabaseSync): void {
  if (!tableExists(db, "replica_retire_old_gens")) {
    db.exec("CREATE TABLE IF NOT EXISTS replica_retire_old_gens (ws TEXT NOT NULL, target_id TEXT NOT NULL, requested_at INTEGER NOT NULL, PRIMARY KEY (ws, target_id))");
  }
}

/// Records a privacy-delete request watermark for workspace `ws` (`''` = home/all) so each S3 target
/// independently retires older generations once its current generation is fully synced.
export function markRetireOldGensInTx(db: DatabaseSync, ws: string | null, now: number): void {
  ensureRetireOldGensTable(db);
  const w = ws ?? "";
  db.prepare(
    "INSERT INTO replica_retire_old_gens (ws, target_id, requested_at) VALUES (?1, '*', ?2) ON CONFLICT(ws, target_id) DO UPDATE SET requested_at = MAX(requested_at, excluded.requested_at)",
  ).run(w, Math.max(1, now));
}

/// Returns the pending privacy-delete watermark (> 0) for `(ws, targetId)`, or `0` if already retired.
export function retireOldGensNeeded(db: DatabaseSync, ws: string, targetId: string): number {
  if (!tableExists(db, "replica_retire_old_gens")) return 0;
  const req = one(
    db,
    "SELECT MAX(requested_at) AS at FROM replica_retire_old_gens WHERE target_id = '*' AND (ws = ?1 OR ws = '')",
    ws,
  );
  const requestedAt = Number(req?.at ?? 0);
  if (requestedAt <= 0) return 0;
  const done = one(
    db,
    "SELECT requested_at AS at FROM replica_retire_old_gens WHERE ws = ?1 AND target_id = ?2",
    ws,
    targetId,
  );
  const retiredAt = Number(done?.at ?? 0);
  return requestedAt > retiredAt ? requestedAt : 0;
}

/// Marks `(ws, targetId)` retired up to `retiredAt` without clearing other targets' pending retirements.
export function clearRetireOldGens(db: DatabaseSync, ws: string, targetId: string, retiredAt: number): void {
  ensureRetireOldGensTable(db);
  db.prepare(
    "INSERT INTO replica_retire_old_gens (ws, target_id, requested_at) VALUES (?1, ?2, ?3) ON CONFLICT(ws, target_id) DO UPDATE SET requested_at = MAX(requested_at, excluded.requested_at)",
  ).run(ws, targetId, Math.max(1, retiredAt));
}

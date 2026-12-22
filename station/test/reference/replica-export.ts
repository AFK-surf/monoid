// The export as the station did it in TypeScript before it was the reader's (stillfail-pion
// stillfail-pion, started by src/replica/runner.ts `exportThread`): the tests' only, their own stations' export
// (replica-work.ts `InlineRunner`) and what mb-replica.test.ts holds the program to, line for line.
//
// The export (replica/AGENTS.md): what must survive of this station's conversations, read from stillfail.db over a
// read-only connection of its own and written as batches, a generation of them per workspace, under
// <data>/replica/own/<workspace>/<gen>/. It runs in a worker thread (worker.ts), woken as the store says what changed;
// nothing of it is on the main thread's way to the database, and the main thread's writes run no statement more for it.
//
// What changed is found without anything written for it:
// - the logs that are only added to (entries, letters, turns) by their rowid, past the highest exported; a turn's end
//   by the turns_ended index; what a turn says after it ended (a card chosen, a wait stopped) is its session's latest,
//   read again when the store says the session changed;
// - the small tables whose rows change in place (sessions, threads, who is in which, the marks) by what the store says
//   changed, a row read again by its key and written only when it differs from what was written of it last (a digest
//   kept in <data>/replica/export.db, the exporter's own); and, as the exporter starts, every row of them once, so what
//   changed while it was not running is found too (some ten thousand rows on a busy station, read a page at a time);
// - a session or thread deleted, as the store says it (and, at that first reading, a session or thread written before
//   and there no more): a `gone` record.
// A batch is read inside one read transaction: what it says is the database at one moment.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { within } from "../../src/ops/paths.ts";
import { sessionRoomOfPath } from "../../src/replica/carry-paths.ts";
import { sessionUploadsDir } from "../../src/sessions/uploads-dir.ts";
import { runtimeKind } from "../../src/agents/runtime.ts";
import { type Places, type Passed, type Told, nothingTold } from "../../src/replica/export.ts";
import { MANIFEST_GC_GRACE_MS, MANIFEST_MAX_BYTES, type ManifestBudget, encodeTranscriptManifest, isHex2, parseLeafManifest, parseRootManifest } from "../../src/replica/manifest.ts";
import { type Head, type Rec, type Row, BATCH, BATCH_BYTES, Folded, TABLES, VERSION, attachedPaths, batchName, batchSpan, decodeBatch, encodeBatch, genMade, genName, keyOf, runsOf } from "./replica-format.ts";
import { type Look, type Looking, storage, transcriptSourcesLooking } from "./transcript-paths.ts";
export * from "../../src/replica/export.ts";

export const CHUNK_PLAIN_BYTES = 4 * 1024 * 1024;
export const TRANSCRIPT_PASS_FILES = 512;
/// What a pass's transcripts are budgeted (`#packTranscript`'s weighted bytes): a chunk written charges its plain bytes, a
/// chunk found written an eighth of them rounded up (read and hashed only). A bound at files' ends: a pass starts no
/// file once what it packed charged this, and packs a file it started whole, whatever it charges (one larger than this
/// goes in a pass of its own). Where every chunk is found written a pass reads about eight times this, past that by at
/// most its last file.
export const TRANSCRIPT_PASS_BYTES = 64 * 1024 * 1024;
export const TRANSCRIPT_PASS_DELETES = 2000;
/// A whole fold of a generation for what only takes room or is said twice (a chat evicted to its archive, a chat back
/// from it, a transcript gone from the disk: `Out.deferred`) waits, counted in `meta` (`compact_pending:<ws>`, and
/// `compact_since:<ws>` the first of them), until a pass with nothing more finds the first this long ago or this many
/// waiting; any whole fold takes them. A deletion and transcripts no longer wanted fold at once.
export const COMPACT_AFTER_MS = 20 * 3600 * 1000;
export const COMPACT_PENDING_MAX = 500;
/// How long the last whole transcript sweep (`meta("full_transcripts_at")`) spares a run's first pass another
/// (copies.ts FULL_TRANSCRIPT_SWEEP_MS).
export const FULL_TRANSCRIPT_SWEEP_MS = 30 * 60_000;
/// Keys or paths a statement when the transcripts of the sessions told are read by them (`#exportTranscriptSessions`).
const TR_KEYS_CHUNK = 200;

/// What a workspace's sessions were found to have: each path with its room (`paths` sorted by code units), what could
/// not be read, and what could not be packed whole this sweep (`packFailed`: never a twin kept in place).
type WsFound = { found: Map<string, string | null>; paths: string[]; unreadableDirs: Set<string>; unreadablePaths: Set<string>; packFailed: Set<string> };

/// The first of `sorted` (by code units) not before `k`.
function sortedAt(sorted: string[], k: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < k) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
export const CHUNK_GC_GRACE_MS = 10 * 60_000;
/** How long export.db's connection waits for its lock: longer than the process before holds it at a handover (copies.ts `#close`'s 10 s budget + runner.ts `closeGraceMs` 2 s). */
export const EXPORT_STATE_WAIT_MS = 15_000;

const ONE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.@+-]*$/;

function isMissingError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isPrunedBrainRel(relParts: readonly string[]): boolean {
  return (
    (relParts.length === 1 && relParts[0] === "scratch") ||
    (relParts.length === 2 && relParts[0] === ".system_generated" && relParts[1] === "steps") ||
    (relParts.length === 3 && relParts[0] === ".system_generated" && relParts[1] === "logs" && relParts[2] === "chunks") ||
    // (messages not yet delivered to the agent: each gone a moment after it is, never one to keep)
    (relParts.length === 3 && relParts[0] === ".system_generated" && relParts[1] === "messages" && relParts[2] === "undelivered")
  );
}

function isPrunedBrainPath(dataDir: string, p: string): boolean {
  const rel = relative(dataDir, p);
  if (rel === "" || rel.startsWith("..")) return false;
  const parts = rel.split(sep);
  if (
    parts.length < 8 ||
    parts[0] !== "homes" ||
    !ONE_SEGMENT.test(parts[1]!) ||
    parts[2] !== "agy" ||
    parts[3] !== ".gemini" ||
    parts[4] !== "antigravity-cli" ||
    parts[5] !== "brain" ||
    !ONE_SEGMENT.test(parts[6]!)
  ) {
    return false;
  }
  if (parts[7] === "scratch") return true;
  if (parts.length >= 9 && parts[7] === ".system_generated" && parts[8] === "steps") return true;
  if (parts.length >= 10 && parts[7] === ".system_generated" && parts[8] === "logs" && parts[9] === "chunks") return true;
  if (parts.length >= 10 && parts[7] === ".system_generated" && parts[8] === "messages" && parts[9] === "undelivered") return true;
  return false;
}

function pathUnderAnyDir(p: string, dirs: Set<string>): boolean {
  for (const d of dirs) {
    const prefix = d.endsWith(sep) ? d : d + sep;
    if (p === d || p.startsWith(prefix)) return true;
  }
  return false;
}

function isTranscriptPath(dataDir: string, path: string): boolean {
  const rel = relative(dataDir, path);
  if (rel === "" || rel.startsWith("..")) return false;
  const parts = rel.split(/[\\/]/);
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  if (parts.length > 1 && parts[0]!.startsWith("transcripts")) return true;
  return (
    parts.length >= 7 &&
    parts[0] === "homes" &&
    parts[2] === "agy" &&
    parts[3] === ".gemini" &&
    parts[4] === "antigravity-cli" &&
    (parts[5] === "conversations" || parts[5] === "brain" || parts[5] === "annotations")
  );
}

/// Rows read by one statement at most, and by one pass at most before it writes what it has and goes on in the next.
export const PAGE = 500;
export const PASS_ROWS = 5_000;
/// Batches folded into one when this many of about the same size follow each other at the end of a generation.
export const FOLD_RUN = 4;
/// Batches this small together are folded as they build up; bigger ones only with all the rest (a deletion).
export const FOLD_SMALL = 1 << 20;

/// Where each generation's batches and head are kept: `<root>/<ws>/<gen>/` (`own`), and the exporter's own state.
export const ownDir = (replica: string) => join(replica, "own");
export const genDir = (root: string, ws: string, gen: string) => join(root, ws, gen);
export const headFile = (dir: string) => join(dir, "head.json");

/// Fsync `path`'s parent directory on Unix so a preceding rename survives power loss (Btrfs/XFS/ext4).
function syncParentDir(path: string): void {
  if (process.platform === "win32") return;
  let dfd: number | null = null;
  try {
    dfd = openSync(dirname(path), "r"); // sync: in the export's own thread (worker.ts)
    fsyncSync(dfd); // sync: in the export's own thread (worker.ts)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (
      code !== "EINVAL" &&
      code !== "EROFS" &&
      code !== "EBADF" &&
      code !== "ENOTSUP" &&
      code !== "EOPNOTSUPP" &&
      code !== "ENOSYS" &&
      code !== "EPERM" &&
      code !== "EACCES"
    ) {
      throw e;
    }
  } finally {
    if (dfd !== null) closeSync(dfd); // sync: in the export's own thread (worker.ts)
  }
}

/// Written beside and renamed into place, synced unless `sync === false`: a reader sees it whole or not at all.
export function writeWhole(path: string, bytes: Uint8Array | string, sync = true): void {
  mkdirSync(dirname(path), { recursive: true }); // sync: in the export's own thread (worker.ts)
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "w"); // sync: in the export's own thread (worker.ts)
  try {
    writeSync(fd, typeof bytes === "string" ? Buffer.from(bytes) : bytes); // sync: in the export's own thread (worker.ts)
    if (sync) fsyncSync(fd); // sync: in the export's own thread (worker.ts)
  } finally {
    closeSync(fd); // sync: in the export's own thread (worker.ts)
  }
  renameSync(tmp, path); // sync: in the export's own thread (worker.ts)
  if (sync) syncParentDir(path);
}

export function readHead(dir: string): Head | null {
  try {
    const parsed = JSON.parse(readFileSync(headFile(dir), "utf8")); // sync: in the export's own thread (worker.ts)
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? expandHead(dir, parsed as Head) : null;
  } catch {
    return null;
  }
}

/// Where the manifests a generation directory's head names are (`<replica>/own/<ws>/<gen>` -> `<replica>/manifests`).
const manifestsOf = (dir: string) => join(dir, "..", "..", "..", "manifests");

/// The chunks the manifest `rootHash` in `manifestsDir` holds (root and every leaf checked as the keepers check them),
/// in their order; a file of it missing throws with `ENOENT`.
export function readManifestSync(manifestsDir: string, rootHash: string): Record<string, number> {
  const budget: ManifestBudget = { bytes: 0, entries: 0 };
  const read = (hash: string, most: number): Buffer => {
    const path = join(manifestsDir, hash);
    let size: number;
    try {
      size = statSync(path).size; // sync: in the export's own thread (worker.ts)
    } catch (e) {
      if (isMissingError(e)) throw new Error(`ENOENT: manifest object missing at ${path}`);
      throw e;
    }
    if (size > most) throw new Error(`transcript manifest exceeds max bytes (${MANIFEST_MAX_BYTES})`);
    return readFileSync(path); // sync: in the export's own thread (worker.ts)
  };
  const root = parseRootManifest(read(rootHash, MANIFEST_MAX_BYTES), rootHash, budget);
  const files: Record<string, number> = {};
  for (const bucket of Object.keys(root.buckets).sort()) {
    if (!isHex2(bucket)) throw new Error(`invalid manifest bucket key: ${bucket}`);
    const lh = root.buckets[bucket]!;
    const leaf = parseLeafManifest(read(lh, MANIFEST_MAX_BYTES - budget.bytes), lh, bucket, budget);
    for (const h of Object.keys(leaf.files).sort()) files[h] = leaf.files[h]!;
  }
  return files;
}

/// `head` as kept in memory: one naming its transcripts by `transcriptManifest` (as `compactHeads` writes `head.json`,
/// `#diskHead`) with the `transcriptFiles` that manifest holds in its place (export.pion `expand_head`).
export function expandHead(dir: string, head: Head): Head {
  if (typeof head.transcriptManifest !== "string") return head;
  const { transcriptManifest, ...rest } = head;
  const files = readManifestSync(manifestsOf(dir), transcriptManifest);
  if (rest.transcriptFiles === undefined) return { ...rest, transcriptFiles: files } as Head;
  // (a head carrying both: the union, in their order, as a head carrying them inline would)
  const both: Record<string, number> = { ...files, ...rest.transcriptFiles };
  const union: Record<string, number> = {};
  for (const h of Object.keys(both).sort()) union[h] = both[h]!;
  return { ...rest, transcriptFiles: union } as Head;
}

export type HeadCheck = { kind: "fresh" } | { kind: "use"; head: Head; needSaveState: boolean } | { kind: "rebuildLegacy" };

export function readHeadChecked(
  dir: string,
  ws?: string,
  gen?: string,
  origin?: string,
  hasProgress = false,
  committed?: { to: number; batches: string[] } | null,
): HeadCheck {
  const path = headFile(dir);
  const logDir = join(dir, "log");
  let text: string;
  try {
    text = readFileSync(path, "utf8"); // sync: in the export's own thread (worker.ts)
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      let hasBatches = false;
      try {
        hasBatches = readdirSync(logDir).length > 0;
      } catch (re) {
        hasBatches = !isMissingError(re);
      }
      if (hasBatches || committed != null || hasProgress) {
        throw new Error(`missing ${path} for existing generation ${gen ?? ""}`);
      }
      return { kind: "fresh" };
    }
    throw e;
  }
  let parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`corrupted ${path}: expected JSON object`);
  }
  // (whose head it is, and what it names, before anything it names is read)
  const raw = parsed as Record<string, unknown>;
  if ((gen !== undefined && raw.gen !== gen) || (ws !== undefined && raw.workspace !== ws) || (origin !== undefined && raw.origin !== origin)) {
    throw new Error(`corrupted ${path}: head identity mismatch`);
  }
  if (raw.transcriptManifest !== undefined && (typeof raw.transcriptManifest !== "string" || !/^[0-9a-f]{64}$/.test(raw.transcriptManifest))) {
    throw new Error(`corrupted ${path}: invalid transcriptManifest`);
  }
  try {
    parsed = expandHead(dir, parsed as Head);
  } catch (e) {
    // (the manifest it names is gone: its generation is made again, as one missing its batches)
    if ((e as Error).message.startsWith("ENOENT")) return { kind: "rebuildLegacy" };
    throw new Error(`corrupted ${path}: ${(e as Error).message}`);
  }
  const h = parsed as Record<string, unknown>;
  if ((gen !== undefined && h.gen !== gen) || (ws !== undefined && h.workspace !== ws) || (origin !== undefined && h.origin !== origin)) {
    throw new Error(`corrupted ${path}: head identity mismatch`);
  }
  if (typeof h.to !== "number" || !Number.isInteger(h.to) || h.to < 0) {
    throw new Error(`corrupted ${path}: invalid or missing to`);
  }
  if (!Array.isArray(h.batches)) {
    throw new Error(`corrupted ${path}: missing batches array`);
  }
  const batchNames: string[] = [];
  let firstFrom = 0;
  let prevFrom = 0;
  let prevTo = 0;
  for (let i = 0; i < h.batches.length; i++) {
    const b = h.batches[i];
    if (typeof b !== "string") throw new Error(`corrupted ${path}: invalid batch entry`);
    const span = batchSpan(b);
    if (span === null) throw new Error(`corrupted ${path}: invalid batch name`);
    if (span.from <= 0 || span.from > span.to) throw new Error(`corrupted ${path}: non-contiguous batches`);
    if (i === 0) {
      firstFrom = span.from;
    } else {
      if (span.from < prevFrom || span.from > prevTo + 1 || span.to < prevTo) {
        throw new Error(`corrupted ${path}: non-contiguous batches`);
      }
    }
    prevFrom = span.from;
    prevTo = span.to;
    batchNames.push(b);
  }
  if (batchNames.length > 0 && prevTo !== h.to) {
    throw new Error(`corrupted ${path}: non-contiguous batches`);
  }
  if (committed != null) {
    if (batchNames.length === 0) {
      if (h.to < committed.to) throw new Error(`stale ${path} for generation ${gen ?? ""}`);
      if (h.to === committed.to && committed.batches.length > 0) {
        throw new Error(`mismatched ${path} for generation ${gen ?? ""}`);
      }
      let onDisk: string[] | null = null;
      try {
        onDisk = readdirSync(logDir);
      } catch (re) {
        if (!isMissingError(re)) throw new Error(`cannot read ${logDir}`);
      }
      if (onDisk !== null) {
        const hasOldBatch = onDisk.some((nm) => {
          const sp = batchSpan(nm);
          return sp !== null && sp.to <= (h.to as number);
        });
        if (hasOldBatch) {
          if (h.to > committed.to) return { kind: "rebuildLegacy" };
          throw new Error(`corrupted ${path}: non-contiguous batches`);
        }
      }
      return { kind: "use", head: parsed as Head, needSaveState: false };
    }
    const expectedFirstFrom =
      committed.batches.length > 0 ? (batchSpan(committed.batches[0]!)?.from ?? 1) : committed.to + 1;
    if (firstFrom !== expectedFirstFrom) throw new Error(`corrupted ${path}: non-contiguous batches`);
    if (h.to < committed.to) throw new Error(`stale ${path} for generation ${gen ?? ""}`);
    if (h.to === committed.to && (batchNames.length !== committed.batches.length || batchNames.some((b, i) => b !== committed.batches[i]))) {
      throw new Error(`mismatched ${path} for generation ${gen ?? ""}`);
    }
    let onDisk: string[] | null = null;
    try {
      onDisk = readdirSync(logDir);
    } catch (re) {
      if (!isMissingError(re)) throw new Error(`cannot read ${logDir}`);
    }
    if (onDisk === null) return { kind: "rebuildLegacy" };
    const diskBatches = new Set(onDisk);
    for (const b of batchNames) {
      if (!diskBatches.has(b)) return { kind: "rebuildLegacy" };
    }
    return { kind: "use", head: parsed as Head, needSaveState: false };
  }
  const named = new Set(batchNames);
  let onDisk: string[] | null = null;
  try {
    onDisk = readdirSync(logDir);
  } catch (re) {
    if (!isMissingError(re)) throw new Error(`cannot read ${logDir}`);
  }
  if (onDisk === null) {
    if (batchNames.length > 0) return { kind: "rebuildLegacy" };
    return { kind: "use", head: parsed as Head, needSaveState: true };
  }
  const diskBatches = new Set<string>();
  for (const nm of onDisk) {
    if (batchSpan(nm) !== null) {
      if (!named.has(nm)) return { kind: "rebuildLegacy" };
      diskBatches.add(nm);
    }
  }
  for (const b of batchNames) {
    if (!diskBatches.has(b)) return { kind: "rebuildLegacy" };
  }
  return { kind: "use", head: parsed as Head, needSaveState: true };
}

const STATE = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS digests (ws TEXT NOT NULL, k TEXT NOT NULL, d TEXT NOT NULL, PRIMARY KEY (ws, k)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS threads (ws TEXT NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY (ws, thread)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS files_hash ON files (hash);
CREATE TABLE IF NOT EXISTS pending_thumbs (ws TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (ws, path)) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS sent (ws TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (ws, path)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS replaying (ws TEXT NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY (ws, thread)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS entering (ws TEXT NOT NULL, thread INTEGER NOT NULL, tbl TEXT NOT NULL, after INTEGER NOT NULL, upto INTEGER NOT NULL, PRIMARY KEY (ws, thread, tbl)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS transcript_files (ws TEXT NOT NULL, path TEXT NOT NULL, room TEXT, size INTEGER NOT NULL, mtime INTEGER NOT NULL, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL, PRIMARY KEY (ws, path)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS transcript_chunks (plain_hash TEXT PRIMARY KEY, chunk_hash TEXT NOT NULL, comp_size INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS transcript_chunks_hash ON transcript_chunks (chunk_hash);
CREATE TABLE IF NOT EXISTS transcript_chunk_gc (chunk_hash TEXT PRIMARY KEY, gone_at INTEGER NOT NULL) WITHOUT ROWID;
`;

/// The reads the export makes of stillfail.db, each by an index (or the rowid) and a limit, or by a key
/// (replica-export-bounded.test.ts reads each one's plan).
export const READS = {
  maxEntry: "SELECT MAX(rowid) AS m FROM entries",
  entries: "SELECT rowid AS _rowid, * FROM entries WHERE rowid > ? ORDER BY rowid LIMIT ?",
  letters: "SELECT rowid AS _rowid, * FROM letters WHERE rowid > ? ORDER BY rowid LIMIT ?",
  turns: "SELECT rowid AS _rowid, * FROM turns WHERE rowid > ? ORDER BY rowid LIMIT ?",
  ended: "SELECT rowid AS _rowid, * FROM turns INDEXED BY turns_ended WHERE ended_at > ?1 OR (ended_at = ?1 AND rowid > ?2) ORDER BY ended_at, rowid LIMIT ?3",
  attachmentSessions: "SELECT s.key, s.workspace FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ? AND s.cloud_evicted_at IS NULL",
  threadWs: "SELECT s.ws AS ws FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ?",
  sessionWs: "SELECT ws FROM sessions WHERE key = ?",
  session: "SELECT * FROM sessions WHERE key = ?",
  sessionThreads: "SELECT * FROM thread_sessions WHERE session = ?",
  sessionRuns: "SELECT * FROM runtime_sessions WHERE session_key = ?",
  sessionTurns: "SELECT rowid AS _rowid, * FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 2",
  sessionOpened: "SELECT * FROM opened_chats WHERE child_station = '' AND child = ?",
  thread: "SELECT * FROM threads WHERE id = ?",
  threadSessions: "SELECT * FROM thread_sessions WHERE thread = ?",
  threadCards: "SELECT * FROM closed_cards WHERE thread = ?",
  threadEntryProposals: "SELECT * FROM entry_proposals WHERE thread = ?",
  threadProposals: "SELECT * FROM proposal_outcomes WHERE thread = ?",
  threadDeferredFiles: "SELECT * FROM deferred_files WHERE thread = ?",
  threadEntries: "SELECT rowid AS _rowid, * FROM entries WHERE thread = ? AND n > ? ORDER BY n LIMIT ?",
  threadLetters: "SELECT rowid AS _rowid, * FROM letters WHERE thread = ? AND n > ? ORDER BY n LIMIT ?",
} as const;

/// The small tables read whole as the exporter starts, a page at a time by rowid.
export const SMALL = ["sessions", "threads", "thread_sessions", "runtime_sessions", "closed_cards", "entry_proposals", "proposal_outcomes", "deferred_files", "reads", "hidden_chats", "muted_chats", "thread_mentions", "kept_chats", "dismissed", "pins", "opened_chats", "shown_chats"] as const;
export const pageOf = (table: string) => `SELECT rowid AS _rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`;
/// A viewer's marks of one thread (or pins of one session): the table's viewers one by one (a few), each its row by key.
export const marksOf = (table: string, column: string) => `WITH RECURSIVE viewers(viewer) AS (
  SELECT (SELECT viewer FROM ${table} ORDER BY viewer LIMIT 1)
  UNION ALL SELECT (SELECT viewer FROM ${table} WHERE viewer > v.viewer ORDER BY viewer LIMIT 1) FROM viewers v WHERE v.viewer IS NOT NULL
) SELECT m.* FROM viewers v CROSS JOIN ${table} m ON m.viewer = v.viewer AND m.${column} = ? WHERE v.viewer IS NOT NULL`;
export const byKey = (table: string, cols: readonly string[]) => `SELECT * FROM ${table} WHERE ${cols.map((c) => `${c} = ?`).join(" AND ")}`;

/// The marks a viewer keeps of a thread, and of a session.
const THREAD_MARKS = ["reads", "hidden_chats", "muted_chats", "thread_mentions", "kept_chats", "dismissed", "shown_chats"];

const digest = (row: Row) => createHash("sha1").update(JSON.stringify(row)).digest("hex").slice(0, 16);
const strip = (row: Row): Row => {
  const { _rowid, ...rest } = row;
  return rest;
};
const num = (v: unknown) => (typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : 0);
/// The whole folds waiting of a workspace once a pass said `deferred` more (`COMPACT_AFTER_MS`): how many, since when
/// (0 for none), and whether one is due now: only in a pass with nothing more (never midway through a replay or a sweep
/// cut short) of a generation with batches, the first this long ago or this many waiting. The first waiting is now; a
/// clock gone back before it counts from now, never early (export.pion `compact_next`).
export function compactNext(
  oldPending: number, oldSince: number, deferred: number, more: boolean, hasBatches: boolean, now: number, afterMs: number, pendingMax: number,
): { pending: number; since: number; due: boolean } {
  const pending = oldPending + deferred;
  if (pending <= 0) return { pending: 0, since: 0, due: false };
  const since = oldSince <= 0 || now < oldSince ? now : oldSince;
  return { pending, since, due: !more && hasBatches && (now - since >= afterMs || pending >= pendingMax) };
}

/// Whether the last whole transcript sweep, ended at `last` (`meta("full_transcripts_at")`), spares a run's first pass
/// another at `now`: less than `sweepMs` before, the clock not gone back (export.pion `sweep_fresh`).
export function sweepFresh(last: number | null, now: number, sweepMs: number): boolean {
  return last !== null && last >= 0 && now >= last && now - last < sweepMs;
}

/// A number `meta` holds, `fallback` where it holds none (as export.pion `parse_double_or`: its text read as JSON).
const parseMetaNum = (v: string, fallback: number): number => {
  try {
    const n: unknown = JSON.parse(v.trim());
    return typeof n === "number" ? n : fallback;
  } catch {
    return fallback;
  }
};

/// A workspace's generation as it is being written: its head and what this pass adds to it, as record lines (`bytes`
/// of them), the files they name, whether one deletes a session or a thread (folded whole at once), and how many said
/// what a whole fold would let go of but need not at once (`deferred`: `COMPACT_AFTER_MS`).
// Mirror drive/thumbs and drive/posters without loading media generation in the 24 MiB reference worker.
const idOf = (path: string) => createHash("sha256").update(path).digest("hex").slice(0, 32);
const image = (path: string) => /\.(png|jpg|jpeg|webp)$/i.test(path);
const video = (path: string) => /\.(mp4|m4v|3gp|3g2|mov|webm|ogv|mkv|avi)$/i.test(path);
type Out = { light: Record<string, number>; head: Head; lines: Buffer[]; bytes: number; files: Record<string, number>; gone: boolean; deferred: number; messages: number };

export type ExporterOptions = {
  /// stillfail.db, read only.
  db: string;
  /// <data>/replica: the generations under own/, the exporter's state.
  replica: string;
  /// The data directory as the paths in this station's rows begin with it.
  dataDir: string;
  /// This station's id.
  origin: string;
  now: () => number;
  /// The database to read, where a test gives its own (a count of what is read).
  open?: (path: string) => DatabaseSync;
  /// How much a batch holds at most (BATCH_BYTES; a test's smaller, its memory with it).
  batchBytes?: number;
  /// Plaintext chunk size for transcript CAS (default 4 MiB; smaller in tests to verify multi-chunk dedup).
  chunkBytes?: number;
  /// Max changed transcript files processed per pass before yielding (default 64).
  transcriptPassFiles?: number;
  /// Max changed transcript bytes processed per pass before yielding (default 32 MiB).
  transcriptPassBytes?: number;
  /// Max deleted transcript records (`tr_del`) processed per pass before yielding (default 2000).
  transcriptPassDeletes?: number;
  /// Grace period (ms) before orphan transcript chunks are removed from disk (default 10 minutes; 0 for immediate GC).
  chunkGcGraceMs?: number;
  /// How long the first whole fold waiting waits at most (default `COMPACT_AFTER_MS`).
  compactAfterMs?: number;
  /// How many whole folds waiting fold at once (default `COMPACT_PENDING_MAX`).
  compactPendingMax?: number;
  /// How long the last whole transcript sweep spares a run's first pass another (default `FULL_TRANSCRIPT_SWEEP_MS`).
  fullTranscriptSweepMs?: number;
  /// False: batches left as they were written, never folded (a test's, to restore a generation from them as written).
  fold?: boolean;
  /// True: emit compact `transcriptManifest` heads in IPC `pass()` results (TS runner enables via `--compact-heads`; default false for MoonBit compatibility).
  compactHeads?: boolean;
  /// True (with `compactHeads`): `head.json` names the manifest too (`#diskHead`, `--compact-disk-heads`); off until every
  /// station a copy may be rolled back to reads such a head and keeps its manifest. Read either way.
  compactDiskHeads?: boolean;
  /// Optional test-only hooks to inject deterministic filesystem faults (works even when running as root).
  testFaults?: {
    onReaddir?: (dir: string) => void;
    readdirError?: (path: string) => NodeJS.ErrnoException | null;
    finderReaddirError?: (path: string) => NodeJS.ErrnoException | null;
    lstatError?: (path: string) => NodeJS.ErrnoException | null;
    readShort?: (path: string, offset: number) => boolean;
    otherKind?: (path: string) => boolean;
  };
};

export class Exporter {
  readonly #o: ExporterOptions;
  readonly #db: DatabaseSync;
  readonly #state: DatabaseSync;
  #places: Places = { home: null, workspaces: [] };
  /// Whether this run has read the small tables whole yet.
  #known = false;
  /// Whether a transcript scan was deferred or truncated by budget and must continue in the next pass.
  #transcriptsPending = false;
  /// No place wants the transcripts (`Told.noTranscripts`, the last word said): none packed, what was packed let go of.
  #noTranscripts = false;
  readonly #tfCache = new Map<string, Record<string, number>>();
  /// Where a transcript sweep cut short by the pass budget goes on, by workspace: the first path it did not get to.
  readonly #transcriptCursor = new Map<string, string>();
  /// Workspaces whose paths this sweep has gone through to the end; only their `tr_del`s may be left.
  readonly #transcriptScanDone = new Set<string>();
  /// Workspaces this sweep is done with, `tr_del`s too.
  readonly #transcriptWsDone = new Set<string>();
  /// A pass told of transcripts while a sweep was under way: what it told of may lie behind the cursor, so another
  /// sweep follows this one.
  #transcriptResweep = false;
  /// Sessions told of (`Told.transcriptSessions`) while a sweep was under way or the logs came first: looked at alone
  /// once it is over (what they wrote may lie behind its cursor), never a second sweep.
  readonly #pendingTr = new Set<string>();
  /// Sessions told while a look at the sessions told goes on from where it was cut short (`#trSessionsResume`): looked
  /// at once it is over, so what is told each pass never begins it again and the files past its cursor are reached.
  readonly #pendingTrNext = new Set<string>();
  /// The workspace a sweep was cut short in (by its budget, or its `tr_del`s), as its sessions were found to have: the
  /// passes going on with it begin at its cursor, without finding every session's transcripts again. One at most.
  #sweepWsCache: { ws: string; st: WsFound } | null = null;
  /// Where a look at the sessions told (`#exportTranscriptSessions`) was cut short by its budget: the workspaces it
  /// finished, and the one it stopped in as then found, with its AGY databases and where it stopped.
  #trSessionsResume: { doneWs: Set<string>; ws: string; st: WsFound; agy: [string, string][]; cursor: string } | null = null;
  /// Last observed `(gen, to)` per workspace (`-1` for `Fresh`): detects external exporter advancement.
  #seenHead = new Map<string, { gen: string; to: number }>();
  readonly #manifestCache = new Map<string, { rootHash: string; leafHashes: string[] }>();
  #manifestLive = new Set<string>();
  readonly #manifestSupersededAt = new Map<string, number>();
  #closed = false;
  /// This run of the exporter: a generation's head lists the runs that wrote it (a copy that holds a run this station's
  /// own does not know was written by one rolled back).
  readonly run = randomBytes(4).toString("hex");
  readonly #prepared = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  /// Rows of stillfail.db read in this pass.
  #read = 0;
  get #most(): number {
    return this.#o.batchBytes ?? BATCH_BYTES;
  }
  get #chunkBytes(): number {
    return this.#o.chunkBytes !== undefined && this.#o.chunkBytes > 0 ? this.#o.chunkBytes : CHUNK_PLAIN_BYTES;
  }
  get #transcriptPassFiles(): number {
    return this.#o.transcriptPassFiles !== undefined && this.#o.transcriptPassFiles > 0 ? this.#o.transcriptPassFiles : TRANSCRIPT_PASS_FILES;
  }
  get #transcriptPassBytes(): number {
    return this.#o.transcriptPassBytes !== undefined && this.#o.transcriptPassBytes > 0 ? this.#o.transcriptPassBytes : TRANSCRIPT_PASS_BYTES;
  }
  get #transcriptPassDeletes(): number {
    return this.#o.transcriptPassDeletes !== undefined && this.#o.transcriptPassDeletes > 0 ? this.#o.transcriptPassDeletes : TRANSCRIPT_PASS_DELETES;
  }
  get #compactAfterMs(): number {
    return this.#o.compactAfterMs !== undefined && this.#o.compactAfterMs >= 0 ? this.#o.compactAfterMs : COMPACT_AFTER_MS;
  }
  get #compactPendingMax(): number {
    return this.#o.compactPendingMax !== undefined && this.#o.compactPendingMax > 0 ? this.#o.compactPendingMax : COMPACT_PENDING_MAX;
  }
  get #fullTranscriptSweepMs(): number {
    return this.#o.fullTranscriptSweepMs !== undefined && this.#o.fullTranscriptSweepMs >= 0 ? this.#o.fullTranscriptSweepMs : FULL_TRANSCRIPT_SWEEP_MS;
  }
  get #chunkGcGraceMs(): number {
    return this.#o.chunkGcGraceMs !== undefined && this.#o.chunkGcGraceMs >= 0 ? this.#o.chunkGcGraceMs : CHUNK_GC_GRACE_MS;
  }

  constructor(o: ExporterOptions) {
    this.#o = o;
    this.#db = o.open ? o.open(o.db) : new DatabaseSync(o.db, { readOnly: true, timeout: 5000 });
    mkdirSync(o.replica, { recursive: true }); // sync: in the export's own thread (worker.ts)
    this.#state = new DatabaseSync(join(o.replica, "export.db"), { timeout: EXPORT_STATE_WAIT_MS });
    this.#state.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;");
    this.#state.exec(STATE);
    // A database rolled back under its exporter (a backup put back): what it says now was never exported as it is.
    const at = this.#meta("entries");
    const max = num((this.#q(READS.maxEntry).get() as Row | undefined)?.m);
    if (at !== null && Number(at) > max) this.#forget();
  }

  /** The busy timeout of the export.db connection, as SQLite says it. */
  stateBusyTimeoutMs(): number {
    return Number((this.#state.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
    this.#state.close();
  }

  #q(sql: string) {
    let s = this.#prepared.get(sql);
    if (s === undefined) this.#prepared.set(sql, (s = this.#db.prepare(sql)));
    return s;
  }

  #metaStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  #setMetaStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  #meta(k: string): string | null {
    return ((this.#metaStmt ??= this.#state.prepare("SELECT v FROM meta WHERE k = ?")).get(k) as { v: string } | undefined)?.v ?? null;
  }
  #setMeta(k: string, v: string): void {
    (this.#setMetaStmt ??= this.#state.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v")).run(k, v);
  }

  /// Everything exported is forgotten: the next pass writes it all again, in new generations.
  #forget(): void {
    this.#state.exec("DELETE FROM meta WHERE k <> 'after'; DELETE FROM digests; DELETE FROM threads; DELETE FROM sent; DELETE FROM pending_thumbs; DELETE FROM entering; DELETE FROM replaying; DELETE FROM transcript_files; DELETE FROM transcript_chunk_gc;");
    this.#known = false;
    this.#transcriptsPending = false;
    this.#forgetSweep();
    this.#pendingTr.clear();
    this.#pendingTrNext.clear();
    this.#seenHead.clear();
    this.#tfCache.clear();
    this.#manifestCache.clear();
    this.#manifestLive.clear();
    this.#manifestSupersededAt.clear();
  }

  #forgetSweep(): void {
    this.#endSweep();
    this.#transcriptResweep = false;
  }

  /// A sweep over: the next starts from each workspace's first path.
  #endSweep(): void {
    this.#sweepWsCache = null;
    this.#trSessionsResume = null;
    this.#transcriptCursor.clear();
    this.#transcriptScanDone.clear();
    this.#transcriptWsDone.clear();
  }

  #inTranscriptSweep(): boolean {
    return this.#transcriptCursor.size > 0 || this.#transcriptScanDone.size > 0 || this.#transcriptWsDone.size > 0;
  }

  setPlaces(places: Places): void {
    this.#places = places;
  }

  /// A new generation for each workspace: this station's own copy was found behind one held elsewhere (rolled back),
  /// and what it has is written again from the start, beside what is held. `after`: when the latest generation held
  /// there began, which the new ones begin after whatever this machine's clock says.
  newGenerations(after = 0): void {
    this.#forget();
    this.#setMeta("after", String(after));
  }

  #root() {
    return ownDir(this.#o.replica);
  }

  /// The generation being written for `ws`, made where there is none.
  #genOf(ws: string): string {
    const known = this.#meta(`gen:${ws}`);
    if (known !== null && existsSync(genDir(this.#root(), ws, known))) return known; // sync: in the export's own thread (worker.ts)
    const after = Number(this.#meta("after") ?? 0);
    const knownMade = known !== null ? genMade(known) : 0;
    const floor = Math.max(Number.isFinite(after) ? after : 0, Number.isFinite(knownMade) ? knownMade : 0);
    const gen = genName(Math.max(this.#o.now(), floor + 1), randomBytes(4).toString("hex"));
    this.#setMeta(`gen:${ws}`, gen);
    // (what waited for a whole fold was of the generation before)
    this.#state.prepare("DELETE FROM meta WHERE k IN (?, ?, ?, ?)").run(`head_state:${ws}`, `compact_pending:${ws}`, `compact_since:${ws}`, `replay_defer:${ws}`);
    // (what was written of this workspace before belongs to another generation)
    this.#state.prepare("DELETE FROM digests WHERE ws = ?").run(ws);
    this.#state.prepare("DELETE FROM threads WHERE ws = ?").run(ws);
    this.#state.prepare("DELETE FROM pending_thumbs WHERE ws = ?").run(ws);
    this.#state.prepare("DELETE FROM sent WHERE ws = ?").run(ws);
    this.#state.prepare("DELETE FROM entering WHERE ws = ?").run(ws);
    this.#state.prepare("DELETE FROM replaying WHERE ws = ?").run(ws);
    const dropped = Number(this.#state.prepare("DELETE FROM transcript_files WHERE ws = ?").run(ws).changes);
    this.#tfCache.delete(ws);
    this.#manifestCache.delete(ws);
    // Its transcripts are written again, all of them: none is behind a cursor of the generation before. A workspace
    // with none exported (one with nothing written has no generation directory, so comes here every pass) asks for no scan.
    this.#transcriptCursor.delete(ws);
    this.#transcriptScanDone.delete(ws);
    this.#transcriptWsDone.delete(ws);
    this.#sweepWsCache = null;
    this.#trSessionsResume = null;
    if (dropped > 0) this.#transcriptsPending = true;
    return gen;
  }

  /// The heads of this station's generations now, by workspace.
  heads(): Record<string, Head> {
    const out: Record<string, Head> = {};
    for (const { workspace } of this.#places.workspaces) {
      const gen = this.#meta(`gen:${workspace}`);
      const head = gen === null ? null : readHead(genDir(this.#root(), workspace, gen));
      if (head !== null) out[workspace] = head;
    }
    return out;
  }

  /// One pass: what changed, as told and as found, written as batches for each workspace it is of. `more`: there is
  /// more already, for the next pass. What the exporter keeps of where it is (export.db) is one transaction with the
  /// pass, committed once the heads that name its batches are written: a pass stopped or failing before that leaves
  /// export.db as it was, and the next one reads the same rows again (said twice where the heads were written: a fold
  /// keeps the last of a key).
  pass(told: Told): Passed {
    const { home, workspaces } = this.#places;
    if (home === null || workspaces.length === 0) return { heads: {}, more: false, wrote: 0, read: 0 };
    // A pass that fails leaves what it was to do as it found it: it may have said the transcripts were done.
    const known = this.#known;
    const pending = this.#transcriptsPending;
    const noTranscripts = this.#noTranscripts;
    const pendingTr = [...this.#pendingTr];
    const pendingTrNext = [...this.#pendingTrNext];
    const prevSeenHead = new Map(this.#seenHead);
    this.#state.exec("BEGIN IMMEDIATE");
    try {
      const passed = this.#pass(told, home, workspaces);
      this.#state.exec("COMMIT");
      return passed;
    } catch (e) {
      try {
        this.#state.exec("ROLLBACK");
      } catch {}
      this.#tfCache.clear();
      this.#manifestCache.clear();
      this.#forgetSweep();
      this.#seenHead = prevSeenHead;
      this.#known = known;
      this.#transcriptsPending = pending;
      this.#noTranscripts = noTranscripts;
      this.#pendingTr.clear();
      for (const k of pendingTr) this.#pendingTr.add(k);
      // (the look they waited for is dropped with the sweep: looked at with the rest)
      for (const k of pendingTrNext) this.#pendingTr.add(k);
      this.#pendingTrNext.clear();
      throw e;
    }
  }

  #hasWsProgress(ws: string): boolean {
    for (const t of ["digests", "threads", "pending_thumbs", "sent", "entering", "replaying", "transcript_files"]) {
      if (this.#state.prepare(`SELECT 1 FROM ${t} WHERE ws = ? LIMIT 1`).get(ws) !== undefined) return true;
    }
    return false;
  }

  #readCommittedHeadState(ws: string, gen: string): { to: number; batches: string[] } | null {
    const raw = this.#meta(`head_state:${ws}`);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as { gen?: unknown; to?: unknown; batches?: unknown };
      if (parsed.gen !== gen || typeof parsed.to !== "number" || !Array.isArray(parsed.batches)) return null;
      return { to: parsed.to, batches: parsed.batches.filter((b): b is string => typeof b === "string") };
    } catch {
      return null;
    }
  }

  #saveCommittedHeadState(ws: string, head: Head): void {
    this.#setMeta(`head_state:${ws}`, JSON.stringify({ gen: head.gen, to: head.to, batches: head.batches }));
  }

  #pass(told: Told, home: string, workspaces: Places["workspaces"]): Passed {
    const names = new Map(workspaces.map((w) => [w.workspace, w.name]));
    const wsOfSession = (ws: unknown) => (typeof ws === "string" && ws !== "" ? ws : home);
    // Brought up to date before anything is read: a generation begun now has nothing of before, and is read whole.
    const freshHead = (ws: string, gen: string): Head => ({
      v: VERSION, origin: this.#o.origin, workspace: ws, gen, name: names.get(ws) ?? "", dataDir: this.#o.dataDir, made: 0, to: 0,
      batches: [], files: {}, chats: 0, messages: 0, bytes: 0, runs: [],
    });
    const outs = new Map<string, Out>();
    let rebuildLegacy = false;
    for (const ws of names.keys()) {
      const gen = this.#genOf(ws);
      const dir = genDir(this.#root(), ws, gen);
      const check = readHeadChecked(dir, ws, gen, this.#o.origin, this.#hasWsProgress(ws), this.#readCommittedHeadState(ws, gen));
      if (check.kind === "rebuildLegacy") {
        rebuildLegacy = true;
        break;
      }
      if (check.kind === "use" && check.needSaveState) {
        this.#saveCommittedHeadState(ws, check.head);
      }
      const curTo = check.kind === "use" ? check.head.to : -1;
      const prevSeen = this.#seenHead.get(ws);
      const advanced =
        prevSeen !== undefined &&
        (curTo >= 0 ? prevSeen.gen !== gen || prevSeen.to !== curTo : prevSeen.to >= 0);
      if (advanced) {
        this.#tfCache.delete(ws);
        this.#manifestCache.delete(ws);
        this.#forgetSweep();
        this.#transcriptsPending = true;
      }
      this.#seenHead.set(ws, { gen, to: curTo });
      const head: Head = check.kind === "use" ? check.head : freshHead(ws, gen);
      outs.set(ws, { head, lines: [], bytes: 0, files: {}, light: {}, gone: false, deferred: 0, messages: 0 });
    }
    if (rebuildLegacy) {
      const oldAfter = Number(this.#meta("after") ?? 0);
      let nextAfter = Math.max(Number.isFinite(oldAfter) ? oldAfter : 0, this.#o.now());
      for (const ws of names.keys()) {
        const g = this.#meta(`gen:${ws}`);
        if (g !== null) {
          const gm = genMade(g);
          if (Number.isFinite(gm) && gm > nextAfter) nextAfter = gm;
        }
      }
      this.#forget();
      this.#setMeta("after", String(nextAfter));
      outs.clear();
      for (const ws of names.keys()) {
        const gen = this.#genOf(ws);
        this.#seenHead.set(ws, { gen, to: -1 });
        outs.set(ws, { head: freshHead(ws, gen), lines: [], bytes: 0, files: {}, light: {}, gone: false, deferred: 0, messages: 0 });
      }
    }
    if (this.#meta("entries") === null) {
      // (a generation begun: everything again, from the start)
      for (const k of ["entries", "letters", "turns"]) this.#setMeta(k, "0");
      this.#setMeta("ended", JSON.stringify([-1, 0]));
      this.#known = false;
    }
    // A session deleted this pass (`gone`), or before and its sweep not yet over (`meta("session_gone_sweep")`): the
    // transcripts are swept whole, each `tr_del` of that sweep folding at once (its transcripts go from the copy then).
    let goneKept = this.#meta("session_gone_sweep") !== null;
    // An export.db from before transcript deletions were kept across passes (`session_gone_sweep`): a session deleted
    // then may have left its transcripts unswept, so its first sweep here is swept as a deletion's (fail-closed); a
    // fresh one (no transcripts indexed) has nothing to sweep.
    if (this.#meta("transcript_deletes_tracked") === null) {
      if (this.#state.prepare("SELECT 1 FROM transcript_files LIMIT 1").get() !== undefined) goneKept = true;
      this.#setMeta("transcript_deletes_tracked", "1");
    }
    let goneNow = false;
    // `whole`: a `gone` said folds the generation whole at once (the history let go of what it held), as does a `tr_del`
    // while no place wants the transcripts or a deleted session's sweep goes on; another `tr_del` waits for its whole
    // fold (`Out.deferred`). Not for a `.db-wal` checkpointed into its database (the tail keeps its `tr_del`, nothing
    // earlier to let go of).
    const say = (ws: string, rec: Rec, whole = true) => {
      const out = outs.get(ws);
      if (out === undefined) return;
      const line = Buffer.from(JSON.stringify(rec) + "\n", "utf8");
      out.lines.push(line);
      out.bytes += line.length;
      if (whole && "gone" in rec) {
        out.gone = true;
        if (rec.gone === "session") goneNow = true;
      } else if (whole && "tr_del" in rec) {
        if (this.#noTranscripts || goneKept || goneNow) out.gone = true;
        else out.deferred++;
      }
      if ("file" in rec) out.files[rec.file] = rec.size;
    };
    /// Whether this pass has as much as a batch holds, or read as much as a pass reads: the rest is the next pass's.
    const enough = () => this.#read >= PASS_ROWS || [...outs.values()].some((o) => o.bytes >= this.#most);
    const getDigest = this.#state.prepare("SELECT d FROM digests WHERE ws = ? AND k = ?");
    const putDigest = this.#state.prepare("INSERT INTO digests (ws, k, d) VALUES (?, ?, ?) ON CONFLICT (ws, k) DO UPDATE SET d = excluded.d");
    const dropDigest = this.#state.prepare("DELETE FROM digests WHERE ws = ? AND k = ?");
    const hasThread = this.#state.prepare("SELECT 1 FROM threads WHERE ws = ? AND thread = ?");
    const addThread = this.#state.prepare("INSERT OR IGNORE INTO threads (ws, thread) VALUES (?, ?)");
    const dropThread = (ws: string, thread: number) => {
      for (const table of ["threads", "entering", "replaying"]) this.#state.prepare(`DELETE FROM ${table} WHERE ws = ? AND thread = ?`).run(ws, thread);
    };
    this.#read = 0;
    const all = (sql: string, ...args: (string | number | null)[]) => {
      const rows = this.#q(sql).all(...args) as Row[];
      this.#read += rows.length;
      return rows;
    };
    const replaying = new Set<string>();
    // The workspaces with a thread replaying: each folded whole once, as the replay ends (`replayDone`), not each pass
    // of it (a pass of a replay folding every batch of its generation again: O(passes × history)).
    const replayingWs = new Set<string>();
    const replayKey = (ws: string, thread: number) => `${ws}\0${thread}`;
    for (const r of this.#state.prepare("SELECT ws, thread FROM replaying").all() as { ws: string; thread: number }[]) {
      replaying.add(replayKey(r.ws, r.thread));
      replayingWs.add(r.ws);
    }
    // `fold`: a member gone from the thread (its previews of another workspace go only by a fold whole, at the replay's
    // end); else a chat back from its archive, whose fold waits only where all the workspace replays is such (kept in
    // `meta` across restarts as `replay_defer:<ws>`, written only as its replay begins: one left by an exporter from
    // before, or a member gone, folds whole).
    const replay = (ws: string, thread: number, fold: boolean) => {
      const had = replayingWs.has(ws);
      if (fold) this.#state.prepare("DELETE FROM meta WHERE k = ?").run(`replay_defer:${ws}`);
      else if (!had) this.#setMeta(`replay_defer:${ws}`, "1");
      replaying.add(replayKey(ws, thread));
      replayingWs.add(ws);
      this.#state.prepare("INSERT OR IGNORE INTO replaying (ws, thread) VALUES (?, ?)").run(ws, thread);
      for (const table of ["entries", "letters"] as const) {
        if (cursor[table] > 0) this.#state.prepare("INSERT OR REPLACE INTO entering (ws, thread, tbl, after, upto) VALUES (?, ?, ?, 0, ?)").run(ws, thread, table, cursor[table]);
      }
    };
    // (each row said once a pass, however often it is asked to be said again)
    const emittedThisPass = new Set<string>();
    /// A row of a table that changes in place, written where it differs from what was written of it; with `republish`,
    /// said again where it does not (a thread entered again: its retirement removed its rows from the copy).
    const changed = (ws: string, table: string, row: Row, republish = false) => {
      const clean = strip(row);
      const k = `${table}|${keyOf(table, clean)}`;
      const emitted = `${ws}\0${k}`;
      const again = () => {
        if (republish && !emittedThisPass.has(emitted)) {
          say(ws, { r: table, row: clean });
          emittedThisPass.add(emitted);
        }
      };
      const hash = digest(clean);
      const tracked = table === "threads" || table === "sessions";
      const cold = typeof clean.cloud_evicted_at === "number";
      const d = tracked ? (cold ? "cold:" : "live:") + hash : hash;
      const old = (getDigest.get(ws, k) as { d: string } | undefined)?.d;
      if (old === d) return again();
      putDigest.run(ws, k, d);
      if (tracked && old !== undefined) {
        if (!cold && old === hash) return again();
        // (its rows and files still in the batches before: let go of by the whole fold it waits for)
        if (cold && !old.startsWith("cold:")) outs.get(ws)!.deferred++;
        else if (!cold && !old.startsWith("live:")) {
          if (table === "threads") replay(ws, num(clean.id), false);
          else for (const link of all(READS.sessionThreads, String(clean.key))) replay(ws, num(link.thread), false);
        }
      }
      say(ws, { r: table, row: clean });
      emittedThisPass.add(emitted);
    };
    // The workspaces a thread is in (those of its sessions; one with none is the home one's), as of this pass.
    const threadWs = new Map<number, string[]>();
    const wsOfThread = (thread: number): string[] => {
      let ws = threadWs.get(thread);
      if (ws === undefined) {
        const of = all(READS.threadWs, thread).map((r) => wsOfSession(r.ws));
        ws = of.length === 0 ? [home] : [...new Set(of)];
        ws = ws.filter((w) => outs.has(w));
        threadWs.set(thread, ws);
      }
      return ws;
    };
    const filesSaid = new Map<string, Set<string>>();
    const resend = new Set<string>();
    const roots = new Map<number, string[]>();
    const attached = (ws: string, row: Row) => {
      const thread = num(row.thread);
      // (its rows recounted by (thread, n), the copy's from before eviction too, by the fold whole as the replay ends)
      const again = replaying.size > 0 && replaying.has(replayKey(ws, thread));
      for (const path of attachedPaths(row)) {
        if (again) {
          if (!roots.has(thread)) {
            const data = this.#o.dataDir;
            const sessions = this.#q(READS.attachmentSessions).all(thread) as { key: string; workspace: string }[];
            roots.set(thread, sessions.filter((s) => s.workspace).flatMap((s) => [
              sessionRoomOfPath(data, s.workspace) ?? s.workspace, sessionUploadsDir(data, s.key, s.workspace),
            ]));
          }
          if (!roots.get(thread)!.some((root) => within(path, root))) continue;
          resend.add(`${ws}\0${path}`);
        }
        let s = filesSaid.get(ws);
        if (s === undefined) filesSaid.set(ws, (s = new Set()));
        s.add(path);
      }
    };
    // What of a thread a workspace is told of all at once, as the thread is first of it (a chat whose session came
    // into it, or every chat of a generation begun): its rows as they are, and its logs up to where this pass began.
    const cursor = { entries: Number(this.#meta("entries")), letters: Number(this.#meta("letters")) };
    for (const { tails } of told.removedSessions) {
      if (!tails) continue;
      cursor.entries = Math.min(cursor.entries, tails.entries);
      cursor.letters = Math.min(cursor.letters, tails.letters);
    }
    // A session's own rows, but for its threads (which `sessionRows` enters).
    const sessionOwn = (ws: string, key: string) => {
      for (const r of all(READS.sessionRuns, key)) changed(ws, "runtime_sessions", r);
      for (const r of all(READS.sessionTurns, key)) changed(ws, "turns", r);
      for (const r of all(READS.sessionOpened, key)) changed(ws, "opened_chats", r);
      for (const r of all(marksOf("pins", "session"), key)) changed(ws, "pins", r);
    };
    const threadRows = (ws: string, thread: number, republish: boolean) => {
      const t = all(READS.thread, thread)[0];
      if (t !== undefined) changed(ws, "threads", t, republish);
      const members = all(READS.threadSessions, thread);
      if (members.length) {
        const prefix = "thread_sessions|[" + thread + ",";
        const keys = new Set(members.map((r) => "thread_sessions|" + keyOf("thread_sessions", r)));
        let left = false;
        for (const { k } of this.#state.prepare("SELECT k FROM digests WHERE ws = ? AND k >= ? AND k < ?").all(ws, prefix, prefix + "￿") as { k: string }[]) {
          if (!keys.has(k)) {
            dropDigest.run(ws, k);
            left = true;
          }
        }
        if (left) replay(ws, thread, true);
      }
      for (const r of members) {
        changed(ws, "thread_sessions", r, republish);
        // Its session too: a chat whose entries come before the session is told of (a pass between its commit and
        // the told note) is otherwise copied without its `sessions` row.
        const key = typeof r.session === "string" ? r.session : "";
        const s = all(READS.session, key)[0];
        if (s !== undefined && wsOfSession(s.ws) === ws) {
          changed(ws, "sessions", s);
          sessionOwn(ws, key);
        }
      }
      for (const r of all(READS.threadCards, thread)) changed(ws, "closed_cards", r, republish);
      if (this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entry_proposals'").get() !== undefined) {
        for (const r of all(READS.threadEntryProposals, thread)) changed(ws, "entry_proposals", r, republish);
      }
      if (this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'proposal_outcomes'").get() !== undefined) {
        for (const r of all(READS.threadProposals, thread)) changed(ws, "proposal_outcomes", r, republish);
      }
      if (this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deferred_files'").get() !== undefined) {
        for (const r of all(READS.threadDeferredFiles, thread)) changed(ws, "deferred_files", r, republish);
      }
      for (const table of THREAD_MARKS) for (const r of all(marksOf(table, "thread"), thread)) changed(ws, table, r, republish);
    };
    // (its logs up to there a page at a time, in this pass and those after it, as a batch has room: `entering`)
    const entering = this.#state.prepare("INSERT OR IGNORE INTO entering (ws, thread, tbl, after, upto) VALUES (?, ?, ?, 0, ?)");
    const enter = (thread: number) => {
      for (const ws of wsOfThread(thread)) {
        if (hasThread.get(ws, thread) !== undefined) continue;
        addThread.run(ws, thread);
        // (a previous retirement removed these rows, even if their digests still match)
        threadRows(ws, thread, true);
        if (cursor.entries > 0) entering.run(ws, thread, "entries", cursor.entries);
        if (cursor.letters > 0) entering.run(ws, thread, "letters", cursor.letters);
      }
    };
    const drainEntering = () => {
      const next = this.#state.prepare("SELECT ws, thread, tbl, after, upto FROM entering LIMIT 1");
      const moved = this.#state.prepare("UPDATE entering SET after = ? WHERE ws = ? AND thread = ? AND tbl = ?");
      const done = this.#state.prepare("DELETE FROM entering WHERE ws = ? AND thread = ? AND tbl = ?");
      for (;;) {
        if (enough()) return true;
        const e = next.get() as { ws: string; thread: number; tbl: "entries" | "letters"; after: number; upto: number } | undefined;
        if (e === undefined) return false;
        if (!outs.has(e.ws)) {
          done.run(e.ws, e.thread, e.tbl);
          continue;
        }
        const rows = all(e.tbl === "entries" ? READS.threadEntries : READS.threadLetters, e.thread, e.after, PAGE);
        for (const r of rows) {
          if (num(r._rowid) > e.upto) continue;
          say(e.ws, { r: e.tbl, row: strip(r) });
          attached(e.ws, r);
          if (e.tbl === "entries" && r.kind === "message") outs.get(e.ws)!.messages++;
        }
        if (rows.length < PAGE) done.run(e.ws, e.thread, e.tbl);
        else moved.run(num(rows[rows.length - 1]!.n), e.ws, e.thread, e.tbl);
      }
    };
    const sessionRows = (key: string) => {
      const s = all(READS.session, key)[0];
      if (s === undefined) return;
      const ws = wsOfSession(s.ws);
      if (!outs.has(ws)) return;
      changed(ws, "sessions", s);
      for (const r of all(READS.sessionThreads, key)) {
        changed(ws, "thread_sessions", r);
        enter(num(r.thread));
      }
      sessionOwn(ws, key);
    };
    let more = false;
    let replayDone = false;
    const wantTranscripts = told.transcripts === true;
    if (typeof told.noTranscripts === "boolean" && told.noTranscripts !== this.#noTranscripts) {
      // (a sweep of their own: every transcript packed again, or every one let go of)
      this.#noTranscripts = told.noTranscripts;
      this.#forgetSweep();
      this.#transcriptsPending = true;
    }
    // A run's first pass sweeps the transcripts whole unless the last whole sweep ended `fullTranscriptSweepMs` ago at
    // most (a restart soon after: what changed since is told by its session, and copies.ts sweeps once that is over).
    let fresh = false;
    if (!this.#known && !this.#noTranscripts) {
      const v = this.#meta("full_transcripts_at");
      fresh = sweepFresh(v === null ? null : parseMetaNum(v, -1), Math.floor(this.#o.now()), this.#fullTranscriptSweepMs);
    }
    let scanTranscripts = (!this.#known && !fresh) || wantTranscripts || this.#transcriptsPending;
    const sessRows: Row[] = [];
    const runRows = new Map<string, Row[]>();
    /// Whether `sessRows` and `runRows` hold the sessions already (the small tables were read whole this pass).
    let loadedTranscriptSessions = false;
    this.#db.exec("BEGIN");
    try {
      // What was deleted, as told.
      for (const { key, ws } of told.removedSessions) {
        const w = wsOfSession(ws);
        say(w, { gone: "session", key });
        this.#state.prepare("DELETE FROM digests WHERE ws = ? AND k >= ? AND k < ?").run(w, `sessions|${JSON.stringify([key])}`, `sessions|${JSON.stringify([key])}￿`);
      }
      for (const { id, ws } of told.removedThreads) {
        for (const w of ws === null || ws === undefined ? [...outs.keys()] : [wsOfSession(ws)]) {
          if (hasThread.get(w, id) === undefined) continue;
          say(w, { gone: "thread", id });
          dropThread(w, id);
        }
      }
      // The small tables whole, once a run: what changed while no exporter ran, and what went.
      if (!this.#known) {
        const hasEntryProposals = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entry_proposals'").get() !== undefined;
        const hasProposalOutcomes = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'proposal_outcomes'").get() !== undefined;
        const hasDeferredFiles = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deferred_files'").get() !== undefined;
        const seen = new Map<string, Set<string>>();
        // A thread new to a workspace is entered where the scan meets it, its rows said again as the scan reaches each
        // of its tables, not asked again one by one. With turns read before, its sessions' last turns are sent after.
        const turnsCursor = Number(this.#meta("turns") ?? 0);
        const enteredInScan = new Set<string>();
        const enteredSessions = new Map<string, [string, string]>();
        const sessionWsOf = new Map<string, string>();
        for (const table of SMALL) {
          if ((table === "entry_proposals" && !hasEntryProposals) || (table === "proposal_outcomes" && !hasProposalOutcomes) || (table === "deferred_files" && !hasDeferredFiles)) continue;
          for (let after = 0; ; ) {
            const rows = all(pageOf(table), after, PAGE);
            for (const r of rows) {
              if (table === "sessions") sessRows.push(r);
              else if (table === "runtime_sessions" && typeof r.session_key === "string") {
                let xs = runRows.get(r.session_key);
                if (xs === undefined) runRows.set(r.session_key, (xs = []));
                xs.push(r);
              }
              const bySession = table === "sessions" || table === "runtime_sessions" || table === "pins" || table === "opened_chats";
              const thread = bySession ? 0 : num(table === "threads" ? r.id : r.thread);
              const wss = bySession ? this.#sessionWs(table, r, wsOfSession) : wsOfThread(thread);
              if (table === "sessions" && typeof r.key === "string") sessionWsOf.set(r.key, wsOfSession(r.ws));
              for (const ws of wss) {
                if (!outs.has(ws)) continue;
                if (table === "threads" && hasThread.get(ws, thread) === undefined) {
                  addThread.run(ws, thread);
                  enteredInScan.add(`${ws}\0${thread}`);
                  if (cursor.entries > 0) entering.run(ws, thread, "entries", cursor.entries);
                  if (cursor.letters > 0) entering.run(ws, thread, "letters", cursor.letters);
                }
                const republish = !bySession && enteredInScan.has(`${ws}\0${thread}`);
                if (republish && table === "thread_sessions" && turnsCursor > 0 && typeof r.session === "string" && sessionWsOf.get(r.session) === ws) {
                  enteredSessions.set(`${ws}\0${r.session}`, [ws, r.session]);
                }
                changed(ws, table, r, republish);
                let s = seen.get(ws);
                if (s === undefined) seen.set(ws, (s = new Set()));
                s.add(`${table}|${keyOf(table, strip(r))}`);
              }
            }
            if (rows.length < PAGE) break;
            after = num(rows[rows.length - 1]!._rowid);
          }
        }
        for (const [ws, key] of enteredSessions.values()) for (const r of all(READS.sessionTurns, key)) changed(ws, "turns", r);
        // What was written of before and is not there now: gone (a member gone from a thread entered here too).
        for (const ws of outs.keys()) {
          const s = seen.get(ws) ?? new Set();
          for (const { k } of this.#state.prepare("SELECT k FROM digests WHERE ws = ?").all(ws) as { k: string }[]) {
            if (s.has(k) || k.startsWith("turns|")) continue;
            const bar = k.indexOf("|");
            const table = k.slice(0, bar);
            const key = JSON.parse(k.slice(bar + 1)) as unknown[];
            dropDigest.run(ws, k);
            if (table === "sessions") say(ws, { gone: "session", key: String(key[0]) });
            else if (table === "threads") {
              say(ws, { gone: "thread", id: num(key[0]) });
              dropThread(ws, num(key[0]));
            } else {
              if (table === "thread_sessions" && s.has("threads|[" + num(key[0]) + "]")) replay(ws, num(key[0]), true);
              const named: Row = {};
              keyColumns(table).forEach((c, i) => (named[c] = key[i] ?? null));
              say(ws, { del: table, key: named });
            }
          }
        }
        this.#known = true;
        loadedTranscriptSessions = true;
      }
      // What changed in place, as told.
      for (const key of told.sessions) sessionRows(key);
      for (const thread of told.threads) {
        enter(thread);
        for (const ws of wsOfThread(thread)) threadRows(ws, thread, false);
      }
      for (const { table, key } of told.marks) {
        const cols = keyColumns(table);
        const row = all(byKey(table, cols), ...cols.map((c) => key[c] as string | number))[0];
        const wss = table === "pins" ? this.#sessionWs("pins", key, wsOfSession) : wsOfThread(num(key.thread));
        for (const ws of wss) {
          const k = `${table}|${keyOf(table, key)}`;
          if (row !== undefined) changed(ws, table, row);
          else if (getDigest.get(ws, k) !== undefined) {
            dropDigest.run(ws, k);
            say(ws, { del: table, key });
          }
        }
      }
      // A thread new to a workspace: its logs before.
      if (drainEntering()) more = true;
      // The logs, past where they were exported.
      for (const [table, sql] of [["entries", READS.entries], ["letters", READS.letters]] as const) {
        let at = cursor[table];
        for (;;) {
          if (enough()) {
            more = true;
            break;
          }
          const rows = all(sql, at, PAGE);
          for (const r of rows) {
            const thread = num(r.thread);
            enter(thread);
            for (const ws of wsOfThread(thread)) {
              say(ws, { r: table, row: strip(r) });
              attached(ws, r);
              if (table === "entries" && r.kind === "message") outs.get(ws)!.messages++;
            }
            at = num(r._rowid);
          }
          if (rows.length < PAGE) break;
        }
        this.#setMeta(table, String(at));
      }
      if (!more && replaying.size > 0) {
        // Its rows are all said: each workspace a member left is folded whole this pass (another workspace's previews
        // go), each a chat came back to waits for a whole fold (what it said again); `replaying` emptied once the heads
        // are written (in this pass's transaction: a pass stopped before leaves it).
        replayDone = true;
        for (const ws of replayingWs) {
          const memberLeft = this.#meta(`replay_defer:${ws}`) !== "1";
          const out = outs.get(ws);
          if (out !== undefined) {
            if (memberLeft) out.gone = true;
            else out.deferred++;
          }
        }
      }
      for (const [k, sql] of [["turns", READS.turns], ["ended", READS.ended]] as const) {
        let at: [number, number] = k === "turns" ? [Number(this.#meta("turns")), 0] : (JSON.parse(this.#meta("ended")!) as [number, number]);
        for (;;) {
          if (enough()) {
            more = true;
            break;
          }
          const rows = k === "turns" ? all(sql, at[0], PAGE) : all(sql, at[0], at[1], PAGE);
          for (const r of rows) {
            const ws = this.#sessionWs("turns", r, wsOfSession)[0];
            if (ws !== undefined && outs.has(ws)) changed(ws, "turns", r);
            at = k === "turns" ? [num(r._rowid), 0] : [num(r.ended_at), num(r._rowid)];
          }
          if (rows.length < PAGE) break;
        }
        this.#setMeta(k, k === "turns" ? String(at[0]) : JSON.stringify(at));
      }
    } finally {
      this.#db.exec("COMMIT");
    }
    const previewOf = (ws: string, path: string, again: boolean) => {
      const light = outs.get(ws)!.light;
      for (const ext of image(path) ? ["jpg", "png"] : video(path) ? ["poster.jpg"] : []) {
        const id = idOf(path);
        const cached = (key: string) => this.#hashed(join(this.#o.dataDir, "thumbs", key + "." + ext), again);
        const thumb = cached(id) ?? (video(path) ? cached(id.slice(0, 16)) : null);
        if (!thumb) continue;
        light[thumb.hash] = thumb.size;
        say(ws, { thumb: thumb.hash, size: thumb.size, path, ext });
        return true;
      }
      return false;
    };
    const forget = this.#state.prepare("DELETE FROM pending_thumbs WHERE ws=? AND path=?");
    for (const ws of outs.keys()) {
      for (const row of this.#state.prepare("SELECT path FROM pending_thumbs WHERE ws=?").all(ws)) {
        const path = String(row.path);
        if (previewOf(ws, path, false) || !existsSync(path)) forget.run(ws, path);
      }
    }
    // A fold can drop a file that this generation sent before the chat left.
    for (const [ws, paths] of filesSaid) {
      const sent = this.#state.prepare("SELECT 1 FROM sent WHERE ws = ? AND path = ?");
      for (const path of paths) {
        const again = resend.has(`${ws}\0${path}`);
        if (!again && sent.get(ws, path) !== undefined) continue;
        const f = this.#hashed(path, again);
        if (f === null) continue;
        this.#state.prepare("INSERT OR IGNORE INTO sent (ws, path) VALUES (?, ?)").run(ws, path);
        say(ws, { file: f.hash, size: f.size, path });
        const light = outs.get(ws)!.light;
        const preview = previewOf(ws, path, again);
        if (image(path) || video(path)) {
          if (preview) forget.run(ws, path);
          else this.#state.prepare("INSERT OR IGNORE INTO pending_thumbs VALUES (?, ?)").run(ws, path);
        }
        if (!preview && !video(path) && f.size <= 256 * 1024) light[f.hash] = f.size;
      }
    }
    let sweepCompleted = false;
    // (a sweep under way before this pass, or one waiting on the logs: what the sessions told wrote may lie behind it)
    const sweptBefore = this.#inTranscriptSweep() || more;
    // A session deleted: a whole sweep, another after one under way (its cursor may be past the session's files).
    const goneSweep = goneKept || goneNow;
    if (goneNow && this.#inTranscriptSweep()) this.#transcriptResweep = true;
    if (goneSweep) scanTranscripts = true;
    if (scanTranscripts) {
      if (wantTranscripts && this.#inTranscriptSweep()) this.#transcriptResweep = true;
      if (more) {
        this.#transcriptsPending = true;
      } else {
        // The sessions the transcripts are found by, read only once the logs are caught up and outside the pass's row
        // budget: read before, on a station with more sessions than PASS_ROWS, they used up every pass's budget ahead
        // of the logs, so `more` never came false and nothing after them (logs, transcripts) was exported again.
        // (read once a workspace not found before asks for them: a sweep going on in the one it was cut short in reads
        // none of them)
        const loadSessions = !loadedTranscriptSessions && !this.#noTranscripts;
        // (none wanted: a sweep that finds nothing, so every one packed is let go of, as many a pass as ever)
        const transcriptsMore = this.#noTranscripts
          ? this.#exportTranscripts(outs, [], new Map(), false, wsOfSession, say)
          : this.#exportTranscripts(outs, sessRows, runRows, loadSessions, wsOfSession, say);
        if (transcriptsMore) {
          this.#transcriptsPending = true;
          more = true;
        } else {
          sweepCompleted = true;
          if (this.#transcriptResweep) {
            this.#transcriptResweep = false;
            this.#transcriptsPending = true;
            more = true;
          } else {
            this.#transcriptsPending = false;
          }
        }
      }
    }
    // The sessions told of alone (`transcriptSessions`): looked at now where no sweep goes on, else once it is over.
    const toldNow = told.transcriptSessions ?? [];
    // A look cut short going on this pass keeps on with the sessions it had: those told meanwhile wait for it to end (else
    // a session told every pass begins it again each time, and the files past its cursor are never reached).
    const lookGoesOn = this.#trSessionsResume !== null && !this.#noTranscripts && !scanTranscripts && this.#pendingTr.size > 0;
    let toldTr: string[];
    if (lookGoesOn) {
      for (const k of toldNow) this.#pendingTrNext.add(k);
      toldTr = [];
    } else {
      toldTr = [...this.#pendingTrNext, ...toldNow];
      this.#pendingTrNext.clear();
    }
    // (a session told again may have written behind where a look cut short stopped, or in a workspace it finished)
    if (toldTr.length > 0) this.#trSessionsResume = null;
    if (this.#noTranscripts) {
      this.#pendingTr.clear();
      this.#pendingTrNext.clear();
      this.#trSessionsResume = null;
    } else if (scanTranscripts) {
      if (sweptBefore) for (const k of toldTr) this.#pendingTr.add(k);
      if (sweepCompleted && this.#pendingTr.size > 0) more = true;
    } else {
      for (const k of toldTr) this.#pendingTr.add(k);
      if (this.#pendingTr.size > 0 && !more) {
        const keys = [...this.#pendingTr];
        this.#pendingTr.clear();
        if (this.#exportTranscriptSessions(keys, outs, wsOfSession, say)) {
          more = true;
          // (cut short by the budget: the next pass looks again, finding what was packed unchanged)
          if (!this.#transcriptsPending) for (const k of keys) this.#pendingTr.add(k);
        }
        // (the look over, the sessions told while it went on are looked at the next pass)
        if (this.#trSessionsResume === null && this.#pendingTrNext.size > 0) {
          for (const k of this.#pendingTrNext) this.#pendingTr.add(k);
          this.#pendingTrNext.clear();
          more = true;
        }
      }
    }
    // When the last whole sweep ended: gone with a sweep owed (cut short, wanted again, a generation begun) or none wanted.
    // (whole milliseconds, read once: what is kept, the age said and the folds waiting by one time)
    const nowMs = Math.floor(this.#o.now());
    // (a deleted session's sweep over once one ends with none owed after it)
    const goneOwed = goneSweep && !(sweepCompleted && !this.#transcriptsPending);
    if (goneSweep) {
      if (goneOwed) this.#setMeta("session_gone_sweep", "1");
      else this.#state.exec("DELETE FROM meta WHERE k = 'session_gone_sweep'");
    }
    if (this.#noTranscripts || this.#transcriptsPending || goneOwed) this.#state.exec("DELETE FROM meta WHERE k = 'full_transcripts_at'");
    else if (sweepCompleted) this.#setMeta("full_transcripts_at", String(nowMs));
    let fullTranscriptsAgeMs: number | undefined;
    const fullAt = this.#meta("full_transcripts_at");
    if (fullAt !== null) {
      const last = parseMetaNum(fullAt, -1);
      if (last >= 0 && nowMs >= last) fullTranscriptsAgeMs = nowMs - last;
    }
    let wrote = 0;
    const heads: Record<string, Head> = {};
    for (const [ws, out] of outs) {
      this.#compactDue(ws, out, more, nowMs);
      if (out.lines.length > 0) {
        this.#write(ws, out);
        wrote++;
      } else if (out.gone && out.head.batches.length > 0) {
        // (a replay ended or folds waiting due in a pass with nothing to say: its fold whole all the same, as a head one
        // further on, so no place holds another head of the same `to`)
        const dir = genDir(this.#root(), ws, out.head.gen);
        out.head = this.#fold(dir, this.#o.fold === false ? out.head : this.#headFurther(out.head), true);
        this.#saveCommittedHeadState(ws, out.head);
        this.#seenHead.set(ws, { gen: out.head.gen, to: out.head.to });
        wrote++;
      }
      heads[ws] = this.#o.compactHeads === true ? this.#compactHead(ws, out.head) : out.head;
    }
    if (replayDone) this.#state.exec("DELETE FROM replaying; DELETE FROM meta WHERE k LIKE 'replay_defer:%';");
    if (this.#o.compactHeads === true) {
      this.#gcManifests(outs);
    }
    // After each whole sweep, a sweep to follow or not: never in the middle of one.
    if (sweepCompleted) {
      this.#gcTranscriptChunks();
    }
    const passed: Passed = { heads, more, wrote, read: this.#read };
    if (fullTranscriptsAgeMs !== undefined) passed.fullTranscriptsAgeMs = fullTranscriptsAgeMs;
    if (sweepCompleted) passed.sweptTranscripts = true;
    return passed;
  }

  /// `out`'s whole folds waiting (`COMPACT_AFTER_MS`): those it said this pass counted in, a whole fold of its generation
  /// asked for (`out.gone`) where they are due, and none left waiting once a whole fold takes them. Within the pass's
  /// transaction: a pass failed counts nothing.
  #compactDue(ws: string, out: Out, more: boolean, now: number): void {
    const pk = `compact_pending:${ws}`;
    const sk = `compact_since:${ws}`;
    const oldPendingText = this.#meta(pk);
    const oldSinceText = this.#meta(sk);
    const oldPending = oldPendingText === null ? 0 : parseMetaNum(oldPendingText, 0);
    const oldSince = oldSinceText === null ? 0 : parseMetaNum(oldSinceText, 0);
    const { pending, since, due } = compactNext(oldPending, oldSince, out.deferred, more, out.head.batches.length > 0, now, this.#compactAfterMs, this.#compactPendingMax);
    if (due) out.gone = true;
    if (out.gone || pending <= 0) {
      if (oldPending !== 0 || oldSince !== 0) this.#state.prepare("DELETE FROM meta WHERE k IN (?, ?)").run(pk, sk);
      return;
    }
    if (pending !== oldPending) this.#setMeta(pk, String(pending));
    if (since !== oldSince) this.#setMeta(sk, String(since));
  }

  /// Every session and runtime session, for finding transcripts by: in a short read of their own, not counted in the
  /// pass's rows.
  #transcriptSessions(sessRows: Row[], runRows: Map<string, Row[]>): void {
    this.#db.exec("BEGIN");
    try {
      for (const table of ["sessions", "runtime_sessions"] as const) {
        for (let after = 0; ; ) {
          const rows = this.#q(pageOf(table)).all(after, PAGE) as Row[];
          for (const r of rows) {
            if (table === "sessions") sessRows.push(r);
            else if (typeof r.session_key === "string") {
              let xs = runRows.get(r.session_key);
              if (xs === undefined) runRows.set(r.session_key, (xs = []));
              xs.push(r);
            }
          }
          if (rows.length < PAGE) break;
          after = num(rows[rows.length - 1]!._rowid);
        }
      }
    } finally {
      this.#db.exec("COMMIT");
    }
  }

  #sessionWs(table: string, row: Row, wsOf: (ws: unknown) => string): string[] {
    const key = table === "sessions" ? row.key : table === "pins" ? row.session : table === "opened_chats" ? row.child : row.session_key;
    if (table === "opened_chats" && row.child_station !== "") return [];
    if (table === "sessions") return [wsOf(row.ws)];
    const s = this.#q(READS.sessionWs).get(key as string) as Row | undefined;
    if (s !== undefined) this.#read++;
    return s === undefined ? [] : [wsOf(s.ws)];
  }

  /// The hash and size of the file at `path`, read once while it is as it was; null where it is not there.
  #hashed(path: string, again: boolean): { hash: string; size: number } | null {
    let st;
    try {
      st = statSync(path, { bigint: true }); // sync: in the export's own thread (worker.ts)
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    const known = this.#state.prepare("SELECT size, mtime, hash FROM files WHERE path = ?").get(path) as { size: number; mtime: number; hash: string } | undefined;
    const size = Number(st.size);
    const mtime = Number(st.mtimeNs / 1_000_000n);
    if (!again && known !== undefined && known.size === size && known.mtime === mtime) return { hash: known.hash, size: known.size };
    const h = createHash("sha256");
    const fd = openSync(path, "r"); // sync: in the export's own thread (worker.ts)
    try {
      const buf = Buffer.alloc(1 << 20);
      for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n)); // sync: in the export's own thread (worker.ts)
    } finally {
      closeSync(fd); // sync: in the export's own thread (worker.ts)
    }
    const hash = h.digest("hex");
    this.#state.prepare("INSERT INTO files (path, size, mtime, hash) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, hash = excluded.hash").run(path, size, mtime, hash);
    return { hash, size };
  }

  /// Batches of what `out` says (as many as BATCH_BYTES makes it), then the head that names them; folded as batches
  /// build up.
  #write(ws: string, out: Out): void {
    const head = out.head;
    const dir = genDir(this.#root(), ws, head.gen);
    const made = this.#o.now();
    let n = head.to;
    const names: string[] = [];
    const first = n + 1;
    for (const run of runsOf(out.lines, this.#most)) {
      n++;
      const bytes = encodeBatch({ v: VERSION, gen: head.gen, from: n, to: n, made }, [], run);
      const name = batchName(n, n, bytes);
      writeWhole(join(dir, "log", name), bytes);
      names.push(name);
    }
    const runs = [...head.runs];
    if (runs.length === 0 || runs[runs.length - 1]!.run !== this.run) runs.push({ run: this.run, from: first });
    let tf = this.#tfCache.get(ws);
    if (tf === undefined) {
      tf = this.#transcriptFilesMap(ws);
      this.#tfCache.set(ws, tf);
    }
    const next: Head = {
      ...head, made, to: n, batches: [...head.batches, ...names], runs: runs.slice(-RUNS_KEPT), files: { ...head.files, ...out.files },
      ...(Object.keys(out.light).length ? { lightFiles: { ...head.lightFiles, ...out.light } } : {}),
      chats: (this.#state.prepare("SELECT COUNT(*) AS n FROM threads WHERE ws = ?").get(ws) as { n: number }).n,
      messages: head.messages + out.messages,
    };
    let hasTf = false;
    for (const _ in tf) {
      hasTf = true;
      break;
    }
    if (hasTf) next.transcriptFiles = tf;
    else delete next.transcriptFiles;
    out.head = this.#fold(dir, next, out.gone);
    this.#saveCommittedHeadState(ws, out.head);
    this.#seenHead.set(ws, { gen: out.head.gen, to: out.head.to });
  }

  /// `head` one further on (`to` + 1, made now, this run's), as `#write` makes a head of the batches it adds: a whole fold
  /// of a pass with nothing to say is a head no place holds already.
  #headFurther(head: Head): Head {
    const to = head.to + 1;
    const runs = [...head.runs];
    if (runs.length === 0 || runs[runs.length - 1]!.run !== this.run) runs.push({ run: this.run, from: to });
    return { ...head, made: this.#o.now(), to, runs: runs.slice(-RUNS_KEPT) };
  }

  /// The generation's batches folded where they built up: all of them where something was deleted (so a deletion
  /// deletes in the copies too, its files with it), else the last FOLD_RUN where they are small and of about one size.
  /// Folded through a working database on disk (`Folded`), written back as batches of at most BATCH_BYTES: nothing of
  /// it in memory grows with the copy.
  #fold(dir: string, head: Head, all: boolean): Head {
    const size = (b: string) => statSync(join(dir, "log", b)).size; // sync: in the export's own thread (worker.ts)
    const level = (b: string) => Math.floor(Math.log(Math.max(size(b), 4096) / 4096) / Math.log(FOLD_RUN));
    let h = head;
    for (;;) {
      if (this.#o.fold === false) break;
      const bs = h.batches;
      let take: string[];
      if (all) {
        if (bs.length === 0) break;
        take = bs;
      } else {
        if (bs.length < FOLD_RUN) break;
        const tail = bs.slice(-FOLD_RUN);
        const l = level(tail[0]!);
        // (a run as big as a batch is not folded again but with all of them)
        if (!tail.every((b) => level(b) === l) || tail.reduce((n, b) => n + size(b), 0) >= FOLD_SMALL) break;
        take = tail;
      }
      const work = join(this.#o.replica, "fold.db");
      rmSync(work, { force: true }); // sync: in the export's own thread (worker.ts)
      const folded = new Folded(work);
      try {
        for (const b of take) for (const line of decodeBatch(readFileSync(join(dir, "log", b))).lines) folded.apply(line); // sync: in the export's own thread (worker.ts)
        const from = batchSpan(take[0]!)!.from;
        // (a whole fold of a head gone further than its batches, `#headFurther`: up to it)
        const lastTo = batchSpan(take[take.length - 1]!)!.to;
        const to = all && h.to > lastTo ? h.to : lastTo;
        const whole = take.length === bs.length;
        const names: string[] = [];
        for (const run of runsOf(whole ? folded.records() : folded.partial(), this.#most)) {
          const bytes = encodeBatch({ v: VERSION, gen: h.gen, from, to, made: h.made }, [], run);
          const name = batchName(from, to, bytes);
          writeWhole(join(dir, "log", name), bytes);
          names.push(name);
        }
        const files: Record<string, number> = {};
        const lightFiles: Record<string, number> = {};
        if (whole) for (const f of folded.namedFiles()) {
          files[f.hash] = f.size;
          const thumb = folded.thumb(f.path);
          if (thumb) lightFiles[thumb.hash] = thumb.size;
          else if (!video(f.path) && f.size <= 256 * 1024) lightFiles[f.hash] = f.size;
        }
        if (whole && (h.lightFiles || Object.keys(lightFiles).length)) h = { ...h, lightFiles };
        const counts = whole ? folded.counts() : { chats: h.chats, messages: h.messages };
        h = { ...h, batches: [...bs.slice(0, bs.length - take.length), ...names], files: whole ? files : h.files, ...counts };
        writeWhole(headFile(dir), JSON.stringify(this.#diskHead(h), null, 1));
        for (const b of take) if (!names.includes(b)) rmSync(join(dir, "log", b), { force: true }); // sync: in the export's own thread (worker.ts)
      } finally {
        folded.close();
        rmSync(work, { force: true }); // sync: in the export's own thread (worker.ts)
      }
      // (done, or a run that folds into as many batches as it was, each as full as BATCH_BYTES lets it be: compressed
      // small, raw full; folding it again would make it again)
      if (all || h.batches.length >= bs.length) break;
    }
    h = { ...h, bytes: this.#bytes(dir, h) };
    writeWhole(headFile(dir), JSON.stringify(this.#diskHead(h), null, 1));
    // (a batch written by a run that ended before its head was, or half of one: never named, let go)
    for (const b of readdirSync(join(dir, "log"))) if (!h.batches.includes(b)) rmSync(join(dir, "log", b), { force: true }); // sync: in the export's own thread (worker.ts)
    return h;
  }

  #bytes(dir: string, h: Head): number {
    let n = 0;
    for (const b of h.batches) {
      try {
        n += statSync(join(dir, "log", b)).size; // sync: in the export's own thread (worker.ts)
      } catch {}
    }
    const seen = new Set<string>();
    for (const [k, size] of Object.entries(h.files)) {
      seen.add(k);
      n += size;
    }
    for (const [k, size] of Object.entries(h.transcriptFiles ?? {})) {
      if (!seen.has(k)) {
        seen.add(k);
        n += size;
      }
    }
    return n;
  }

  /// Whether this station has no chat of its own yet (a copy is taken back only into such a one).
  empty(): boolean {
    return this.#q("SELECT 1 FROM sessions LIMIT 1").get() === undefined && this.#q("SELECT 1 FROM threads LIMIT 1").get() === undefined;
  }

  /// Where the file of `hash` is now on this station, for a place that lacks it; null where none is.
  sourceOf(hash: string): string | null {
    for (const { path } of this.#state.prepare("SELECT path FROM files WHERE hash = ?").all(hash) as { path: string }[]) {
      try {
        if (statSync(path).isFile()) return path; // sync: in the export's own thread (worker.ts)
      } catch {}
    }
    const chunk = join(this.#o.replica, "chunks", hash);
    try {
      if (statSync(chunk).isFile()) return chunk; // sync: in the export's own thread (worker.ts)
    } catch {}
    const manifest = join(this.#o.replica, "manifests", hash);
    try {
      if (statSync(manifest).isFile()) return manifest; // sync: in the export's own thread (worker.ts)
    } catch {}
    return null;
  }

  #lstatPath(p: string) {
    const err = this.#o.testFaults?.lstatError?.(p);
    if (err) throw err;
    return lstatSync(p, { bigint: true }); // sync: in the export's own thread (worker.ts)
  }

  #readdirEntries(dir: string) {
    this.#o.testFaults?.onReaddir?.(dir);
    const err = this.#o.testFaults?.readdirError?.(dir);
    if (err) throw err;
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // sync: in the export's own thread (worker.ts)
  }

  #dirUnreadableChecked(dir: string): boolean {
    this.#o.testFaults?.onReaddir?.(dir);
    const faultErr = this.#o.testFaults?.readdirError?.(dir);
    if (faultErr) return !isMissingError(faultErr);
    try {
      const d = opendirSync(dir); // sync: in the export's own thread (worker.ts)
      d.closeSync();
      return false;
    } catch (e) {
      return !isMissingError(e);
    }
  }

  #walkTranscriptDir(
    dir: string,
    add: (path: string) => void,
    onError: (dir: string) => void = () => {},
    onUnreadablePath: (path: string) => void = () => {},
  ): void {
    let entries;
    try {
      entries = this.#readdirEntries(dir);
    } catch (e) {
      if (!isMissingError(e)) onError(dir);
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      const forceOther = this.#o.testFaults?.otherKind?.(p) === true;
      if (!forceOther && e.isDirectory()) this.#walkTranscriptDir(p, add, onError, onUnreadablePath);
      else if (!forceOther && e.isFile()) add(p);
      else if (forceOther || !e.isSymbolicLink()) {
        try {
          const st = this.#lstatPath(p);
          if (st.isFile()) add(p);
          else if (st.isDirectory()) this.#walkTranscriptDir(p, add, onError, onUnreadablePath);
        } catch (err) {
          if (!isMissingError(err)) {
            onUnreadablePath(p);
            onError(p);
          }
        }
      }
    }
  }

  #walkBrainDir(
    brainRoot: string,
    dir: string,
    relParts: string[],
    add: (path: string) => void,
    onError: (dir: string) => void,
    onUnreadablePath: (path: string) => void,
  ): void {
    if (isPrunedBrainRel(relParts)) return;
    let entries;
    try {
      entries = this.#readdirEntries(dir);
    } catch (e) {
      if (!isMissingError(e)) onError(dir);
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      const forceOther = this.#o.testFaults?.otherKind?.(p) === true;
      if (!forceOther && e.isDirectory()) {
        const nextRel = [...relParts, e.name];
        if (isPrunedBrainRel(nextRel)) continue;
        this.#walkBrainDir(brainRoot, p, nextRel, add, onError, onUnreadablePath);
      } else if (!forceOther && e.isFile()) {
        add(p);
      } else if (forceOther || !e.isSymbolicLink()) {
        try {
          const st = this.#lstatPath(p);
          if (st.isFile()) add(p);
          else if (st.isDirectory()) {
            const nextRel = [...relParts, e.name];
            if (!isPrunedBrainRel(nextRel)) this.#walkBrainDir(brainRoot, p, nextRel, add, onError, onUnreadablePath);
          }
        } catch (err) {
          if (!isMissingError(err)) {
            onUnreadablePath(p);
            onError(p);
          }
        }
      }
    }
  }

  #lookTranscriptSources<T>(looking: Looking<T>, onUnreadableDir: (dir: string) => void): T {
    const rolloutUnder = (dir: string, id: string): string | null => {
      let entries;
      try {
        const finderFault = this.#o.testFaults?.finderReaddirError?.(dir);
        if (finderFault) throw finderFault;
        entries = this.#readdirEntries(dir);
      } catch (e) {
        if (!isMissingError(e)) onUnreadableDir(dir);
        return null;
      }
      for (const entry of entries) {
        const name = entry.name;
        const p = join(dir, name);
        let isSubDir = entry.isDirectory();
        if (!isSubDir && !entry.isFile()) {
          try {
            isSubDir = statSync(p).isDirectory(); // sync: in the export's own thread (worker.ts)
          } catch {
            isSubDir = false;
          }
        }
        if (isSubDir) {
          const found = rolloutUnder(p, id);
          if (found !== null) return found;
        } else if (name.startsWith("rollout-") && name.endsWith(`${id}.jsonl`)) {
          return p;
        } else if (name.startsWith("rollout-") && name.endsWith(`${id}.jsonl.zst`)) {
          return p.slice(0, -".zst".length);
        }
      }
      return null;
    };
    const isFile = (p: string): boolean => {
      try {
        return statSync(p).isFile(); // sync: in the export's own thread (worker.ts)
      } catch {
        return false;
      }
    };
    const isStored = (p: string): boolean => isFile(p) || isFile(`${p}.zst`);
    const listNames = (dir: string): string[] | null => {
      try {
        this.#o.testFaults?.onReaddir?.(dir);
        const faultErr = this.#o.testFaults?.finderReaddirError?.(dir) ?? this.#o.testFaults?.readdirError?.(dir);
        if (faultErr) throw faultErr;
        return readdirSync(dir); // sync: in the export's own thread (worker.ts)
      } catch (e) {
        if (!isMissingError(e)) onUnreadableDir(dir);
        return null;
      }
    };
    const answer = (look: Look): unknown => {
      switch (look.ask) {
        case "there":
          return existsSync(look.path); // sync: in the export's own thread (worker.ts)
        case "file":
          return isFile(look.path);
        case "stored":
          return isStored(look.path);
        case "names":
          return listNames(look.path);
        case "real":
          try {
            return realpathSync(look.path); // sync: in the export's own thread (worker.ts)
          } catch {
            return null;
          }
        case "claudeProject": {
          const projects = listNames(look.path);
          if (projects === null) return undefined;
          for (const project of projects) {
            const p = join(look.path, project, `${look.id}.jsonl`);
            if (isStored(p)) return p;
          }
          return null;
        }
        case "rollout":
          return rolloutUnder(look.path, look.id);
      }
    };
    for (let step = looking.next(); ; step = looking.next(answer(step.value))) {
      if (step.done) return step.value;
    }
  }

  /// One session's transcripts as a sweep finds them (`#exportTranscripts`, `#exportTranscriptSessions`): each path into
  /// `foundMap` with the session's room, a brain walked once in `walked`. Its AGY conversations' databases with their
  /// `.db-wal`s, as `[db, wal]`.
  #findSessionTranscripts(
    sess: Row,
    runRows: Map<string, Row[]>,
    foundMap: Map<string, string | null>,
    walked: Set<string>,
    addUnreadableDir: (d: string) => void,
    addUnreadablePath: (p: string) => void,
  ): [string, string][] {
    const agy: [string, string][] = [];
    const key = typeof sess.key === "string" ? sess.key : "";
    const sRuntime = typeof sess.runtime === "string" ? sess.runtime : "";
    const origRuntime = typeof sess.original_runtime === "string" ? sess.original_runtime : sRuntime;
    const sProfile = typeof sess.profile === "string" ? sess.profile : null;
    const sWorkspace = typeof sess.workspace === "string" ? sess.workspace : "";
    const sCwd = typeof sess.cwd === "string" && sess.cwd !== "" ? sess.cwd : null;
    const room = sCwd ?? (sWorkspace !== "" ? sWorkspace : null);
    const places: string[] = [];
    if (sCwd !== null && sCwd !== sWorkspace) places.push(sCwd);
    if (sWorkspace !== "") places.push(sWorkspace);
    const sources: { id: string; runtime: string; profile: string | null }[] = [];
    const seenIds = new Set<string>();
    for (const r of runRows.get(key) ?? []) {
      const id = typeof r.id === "string" ? r.id : "";
      if (id === "") continue;
      const rt = typeof r.runtime === "string" ? r.runtime : origRuntime;
      const prof = typeof r.profile === "string" ? r.profile : sProfile;
      sources.push({ id, runtime: rt, profile: prof });
      seenIds.add(id);
    }
    if (typeof sess.runtime_session_id === "string" && sess.runtime_session_id !== "" && !seenIds.has(sess.runtime_session_id)) {
      sources.push({ id: sess.runtime_session_id, runtime: sRuntime, profile: sProfile });
    }
    if (sources.length === 0) return agy;
    const addPath = (p: string) => {
      if (isTranscriptPath(this.#o.dataDir, p) && !foundMap.has(p)) foundMap.set(p, room);
    };
    const validSources = sources
      .filter((r) => runtimeKind(r.runtime) !== null)
      .map((r) => ({ id: r.id, runtime: runtimeKind(r.runtime)!, profile: r.profile }));
    if (validSources.length > 0) {
      const found = this.#lookTranscriptSources(
        transcriptSourcesLooking(this.#o.dataDir, [], validSources, places, { anywhere: true }),
        addUnreadableDir,
      );
      for (const t of found.paths) {
        addPath(storage(t.path));
        if (t.runtime === "claude") {
          const id = t.path.slice(t.path.lastIndexOf(sep) + 1).replace(/\.jsonl$/, "");
          const sub = join(dirname(t.path), id);
          try {
            if (this.#lstatPath(sub).isDirectory()) this.#walkTranscriptDir(sub, addPath, addUnreadableDir, addUnreadablePath);
          } catch (e) {
            if (!isMissingError(e)) addUnreadableDir(sub);
          }
        }
      }
    }
    for (const r of sources) {
      if (r.runtime !== "agy" || r.profile === null || !ONE_SEGMENT.test(r.profile) || !ONE_SEGMENT.test(r.id)) continue;
      const cli = join(this.#o.dataDir, "homes", r.profile, "agy", ".gemini", "antigravity-cli");
      agy.push([join(cli, "conversations", `${r.id}.db`), join(cli, "conversations", `${r.id}.db-wal`)]);
      addPath(join(cli, "conversations", `${r.id}.db`));
      addPath(join(cli, "conversations", `${r.id}.db-wal`));
      addPath(join(cli, "annotations", `${r.id}.pbtxt`));
      const brain = join(cli, "brain", r.id);
      if (walked.has(brain)) continue;
      walked.add(brain);
      try {
        if (this.#lstatPath(brain).isDirectory()) this.#walkBrainDir(brain, brain, [], addPath, addUnreadableDir, addUnreadablePath);
      } catch (e) {
        if (!isMissingError(e)) addUnreadableDir(brain);
      }
    }
    return agy;
  }

  /// A whole sweep's pass: each workspace not done this sweep, its sessions' transcripts found (or, for the one a pass
  /// before was cut short in, taken as then found: `#sweepWsCache`), scanned from its cursor within the pass's budget,
  /// the rows of files no longer there let go of once its scan is through. `loadSessions`: `sessRows` and `runRows` are
  /// read here, only once a workspace's sessions are needed. True when there is more.
  #exportTranscripts(
    outs: Map<string, Out>,
    sessRows: Row[],
    runRows: Map<string, Row[]>,
    loadSessions: boolean,
    wsOfSession: (ws: unknown) => string,
    say: (ws: string, rec: Rec, whole?: boolean) => void,
  ): boolean {
    // Each workspace's sessions, in the order read: looked through only as the scan below comes to the workspace, so a
    // pass its budget ends early walks no directory of the workspaces after. Read and grouped only as the first
    // workspace not taken from `#sweepWsCache` needs them.
    let sessByWs: Map<string, Row[]> | null = null;
    const sessionsOf = (ws: string): Row[] => {
      if (sessByWs === null) {
        sessByWs = new Map();
        if (loadSessions) this.#transcriptSessions(sessRows, runRows);
        for (const sess of sessRows) {
          const w = wsOfSession(sess.ws);
          if (!outs.has(w) || this.#transcriptWsDone.has(w)) continue;
          let xs = sessByWs.get(w);
          if (xs === undefined) sessByWs.set(w, (xs = []));
          xs.push(sess);
        }
      }
      return sessByWs.get(ws) ?? [];
    };
    const maxFiles = this.#transcriptPassFiles;
    const maxBytes = this.#transcriptPassBytes;
    const maxDeletes = this.#transcriptPassDeletes;
    let doneFiles = 0;
    let doneBytes = 0;
    let doneDeletes = 0;
    let truncated = false;
    const parentUnreadableCache = new Map<string, boolean>();
    const ancestorLstatCache = new Map<string, "dir" | "other" | "err">();
    const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    for (const ws of [...outs.keys()].sort(byCodeUnits)) {
      if (truncated) break;
      if (this.#transcriptWsDone.has(ws)) continue;
      // As a pass before found them, where it was cut short in this workspace. Files made since are found by the next
      // sweep, or sooner where their session is told (`transcriptSessions`, after this one).
      const fromCache = this.#sweepWsCache !== null && this.#sweepWsCache.ws === ws;
      let st: WsFound;
      if (fromCache) {
        st = this.#sweepWsCache!.st;
      } else {
        st = { found: new Map(), paths: [], unreadableDirs: new Set(), unreadablePaths: new Set(), packFailed: new Set() };
        // (sessions of one workspace sharing a brain walk it once)
        const walked = new Set<string>();
        const found = st;
        for (const sess of sessionsOf(ws)) {
          this.#findSessionTranscripts(sess, runRows, found.found, walked, (d) => found.unreadableDirs.add(d), (p) => found.unreadablePaths.add(p));
        }
        st.paths = [...st.found.keys()].sort(byCodeUnits);
      }
      const foundMap = st.found;
      const unreadableDirs = st.unreadableDirs;
      const unreadablePaths = st.unreadablePaths;
      const packFailed = st.packFailed;
      const paths = st.paths;
      const existingByPath = new Map<string, { room: string | null; size: number; mtime: number }>();
      for (const row of this.#state.prepare("SELECT path, room, size, mtime FROM transcript_files WHERE ws = ?").all(ws) as { path: string; room: string | null; size: number; mtime: number }[]) {
        existingByPath.set(row.path, { room: row.room, size: row.size, mtime: row.mtime });
      }
      const active = new Set<string>();
      // The size and whole-ms mtime each file of `active` was found unchanged or packed at (`#dbStillAsFound`); one
      // behind the cursor as its row says.
      const foundAs = new Map<string, { size: number; mtime: number }>();
      let wsTruncated = false;
      const scanDone = this.#transcriptScanDone.has(ws);
      const cursor = this.#transcriptCursor.get(ws);
      // Paths before `start` were gone through already in this sweep: kept as found while still files, not read again
      // until the next sweep. Only a row's path can be among those to delete, so only it is looked at, and only after
      // the loop where it matters (below).
      const start = scanDone ? paths.length : cursor !== undefined ? sortedAt(paths, cursor) : 0;
      for (let pi = start; pi < paths.length; pi++) {
        const path = paths[pi]!;
        // A path is found whether or not it is there (a `.db-wal`, an annotation): one gone is not kept.
        let st;
        try {
          st = this.#lstatPath(path);
        } catch (e) {
          if (!isMissingError(e)) unreadablePaths.add(path);
          continue;
        }
        if (!st.isFile()) continue;
        const room = foundMap.get(path) ?? null;
        const size = Number(st.size);
        const mtime = Number(st.mtimeNs / 1_000_000n);
        const mode = Number(st.mode) & 0o777;
        const existing = existingByPath.get(path);
        if (existing !== undefined && existing.size === size && existing.mtime === mtime && existing.room === room) {
          active.add(path);
          foundAs.set(path, { size, mtime });
          continue;
        }
        if (doneFiles > 0 && (doneFiles >= maxFiles || doneBytes >= maxBytes)) {
          truncated = true;
          wsTruncated = true;
          this.#transcriptCursor.set(ws, path);
          break;
        }
        const packed = this.#packTranscript(ws, path, room, size, mtime, mode, say);
        if (packed === null) {
          unreadablePaths.add(path);
          packFailed.add(path);
          continue;
        }
        active.add(path);
        foundAs.set(path, { size, mtime });
        doneFiles++;
        doneBytes += packed;
      }
      // A row's path behind the cursor counts as seen while it is a file (what an earlier pass found unreadable, read
      // now, is no longer).
      const behind = (path: string) => {
        try {
          if (this.#lstatPath(path).isFile()) active.add(path);
          if (fromCache) unreadablePaths.delete(path);
        } catch (e) {
          if (!isMissingError(e)) unreadablePaths.add(path);
          else if (fromCache) unreadablePaths.delete(path);
        }
      };
      let deletesCut = false;
      if (wsTruncated) {
        // The derived caches no longer exported go whatever else is found: by their path alone, so a sweep that keeps
        // being cut short still lets them go. That path says it, not the disk: no readability check is needed. Where no
        // row is one, nothing is looked at.
        const prunedOld = [...existingByPath.keys()].filter((p) => isPrunedBrainPath(this.#o.dataDir, p)).sort(byCodeUnits);
        if (prunedOld.length > 0) {
          for (let pi = 0; pi < start; pi++) {
            const path = paths[pi]!;
            if (existingByPath.has(path) && isPrunedBrainPath(this.#o.dataDir, path)) behind(path);
          }
        }
        let deletedInWs = false;
        for (const oldPath of prunedOld) {
          if (active.has(oldPath)) continue;
          if (doneDeletes >= maxDeletes) break;
          this.#state.prepare("DELETE FROM transcript_files WHERE ws = ? AND path = ?").run(ws, oldPath);
          deletedInWs = true;
          say(ws, { tr_del: oldPath });
          doneDeletes++;
        }
        if (deletedInWs) {
          this.#tfCache.delete(ws);
          this.#manifestCache.delete(ws);
        }
      } else {
        for (let pi = 0; pi < start; pi++) {
          const path = paths[pi]!;
          if (existingByPath.has(path)) behind(path);
        }
        const oldPaths = [...existingByPath.keys()].sort(byCodeUnits);
        this.#transcriptCursor.delete(ws);
        this.#transcriptScanDone.add(ws);
        let deletedInWs = false;
        for (const oldPath of oldPaths) {
          if (active.has(oldPath) || unreadablePaths.has(oldPath) || pathUnderAnyDir(oldPath, unreadableDirs)) continue;
          if (!isPrunedBrainPath(this.#o.dataDir, oldPath)) {
            const dataRoot = resolve(this.#o.dataDir);
            const rel = relative(dataRoot, resolve(oldPath));
            if (rel !== "" && !rel.startsWith("..")) {
              const parts = rel.split(sep);
              const ancestors: string[] = [];
              let cur = dataRoot;
              let keep = false;
              let allRealDirs = true;
              for (let i = 0; i + 1 < parts.length; i++) {
                cur = join(cur, parts[i]!);
                let kind = ancestorLstatCache.get(cur);
                if (kind === undefined) {
                  try {
                    const st = this.#lstatPath(cur);
                    kind = st.isDirectory() ? "dir" : "other";
                  } catch (e) {
                    kind = isMissingError(e) ? "other" : "err";
                  }
                  ancestorLstatCache.set(cur, kind);
                }
                if (kind === "err") {
                  keep = true;
                  break;
                }
                if (kind !== "dir") {
                  allRealDirs = false;
                  break;
                }
                ancestors.push(cur);
              }
              if (keep) continue;
              if (allRealDirs) {
                let existsOnDisk = false;
                try {
                  this.#lstatPath(oldPath);
                  existsOnDisk = true;
                } catch (e) {
                  if (!isMissingError(e)) continue;
                }
                if (existsOnDisk) {
                  const checkDir = (d: string): boolean => {
                    let bad = parentUnreadableCache.get(d);
                    if (bad === undefined) {
                      bad = this.#dirUnreadableChecked(d);
                      parentUnreadableCache.set(d, bad);
                    }
                    return bad;
                  };
                  let ancestorUnreadable = checkDir(dataRoot);
                  if (!ancestorUnreadable) {
                    for (const a of ancestors) {
                      if (checkDir(a)) {
                        ancestorUnreadable = true;
                        break;
                      }
                    }
                  }
                  if (ancestorUnreadable) continue;
                }
              }
            }
          }
          let inPlace = this.#transcriptKeptInPlace(oldPath, active, packFailed);
          // A `.db-wal` gone beside a database a session of the workspace names: kept while that database cannot be
          // read, and in place only while it is as found and packed (a checkpoint landing after it was found leaves the
          // copy's database the one before, the row kept until a pass packs it as it is now). One whose database is
          // gone, or that no session names any more, is deleted as any other file.
          if (!this.#noTranscripts && oldPath.endsWith(".db-wal") && !isPrunedBrainPath(this.#o.dataDir, oldPath)) {
            const db = oldPath.slice(0, -"-wal".length);
            if (!foundMap.has(db)) {
              inPlace = false;
            } else if (unreadablePaths.has(db) || packFailed.has(db)) {
              continue;
            } else if (active.has(db)) {
              if (this.#dbStillAsFound(db, foundAs.get(db) ?? existingByPath.get(db)) !== true) continue;
              inPlace = true;
            } else {
              inPlace = false;
            }
          }
          if (doneDeletes >= maxDeletes) {
            truncated = true;
            deletesCut = true;
            break;
          }
          this.#state.prepare("DELETE FROM transcript_files WHERE ws = ? AND path = ?").run(ws, oldPath);
          deletedInWs = true;
          say(ws, { tr_del: oldPath }, !inPlace);
          doneDeletes++;
        }
        if (deletedInWs) {
          this.#tfCache.delete(ws);
          this.#manifestCache.delete(ws);
        }
      }
      if (wsTruncated || deletesCut) {
        // (the next pass goes on in this workspace from here)
        this.#sweepWsCache = { ws, st };
      } else {
        this.#sweepWsCache = null;
        this.#transcriptWsDone.add(ws);
      }
    }
    if (!truncated) this.#endSweep();
    return truncated;
  }

  /// `ws`'s file at `path` packed: its chunks written (or found written), its row put, said. What it charges the pass's
  /// budget (each chunk written its plain bytes, each found written an eighth of them, rounded up), or null where it could
  /// not be read whole.
  #packTranscript(
    ws: string,
    path: string,
    room: string | null,
    size: number,
    mtime: number,
    mode: number,
    say: (ws: string, rec: Rec) => void,
  ): number | null {
    const chunkBytes = this.#chunkBytes;
    const chunksDir = join(this.#o.replica, "chunks");
    const chunks: string[] = [];
    let readBytes = 0;
    let budgetBytes = 0;
    let readFailed = false;
    let fd: number | null = null;
    try {
      fd = openSync(path, "r"); // sync: in the export's own thread (worker.ts)
      const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(size, 1)));
      for (let offset = 0; offset < size; ) {
        const want = Math.min(chunkBytes, size - offset);
        const n = this.#o.testFaults?.readShort?.(path, offset) ? 0 : readSync(fd, buf, 0, want, offset); // sync: in the export's own thread (worker.ts)
        if (n <= 0) {
          readFailed = true;
          break;
        }
        const plain = buf.subarray(0, n);
        const alreadyZst = path.endsWith(".zst");
        const plainHash = createHash("sha256").update(plain).digest("hex");
        const cacheKey = alreadyZst ? `raw:${plainHash}` : plainHash;
        const known = this.#state.prepare("SELECT chunk_hash FROM transcript_chunks WHERE plain_hash = ?").get(cacheKey) as { chunk_hash: string } | undefined;
        let ch: string;
        // (a chunk named before charges an eighth, its file in `chunks/` or not, as the Pion export counts it)
        budgetBytes += known !== undefined ? Math.floor((n + 7) / 8) : n;
        if (known !== undefined && existsSync(join(chunksDir, known.chunk_hash))) { // sync: in the export's own thread (worker.ts)
          ch = known.chunk_hash;
        } else {
          const stored = alreadyZst ? Buffer.from(plain) : zstdCompressSync(plain); // sync: in the export's own thread (worker.ts)
          ch = alreadyZst ? plainHash : createHash("sha256").update(stored).digest("hex");
          const chunkPath = join(chunksDir, ch);
          if (!existsSync(chunkPath)) writeWhole(chunkPath, stored, false); // sync: in the export's own thread (worker.ts)
          this.#state.prepare("INSERT OR REPLACE INTO transcript_chunks (plain_hash, chunk_hash, comp_size) VALUES (?, ?, ?)").run(cacheKey, ch, stored.length);
        }
        chunks.push(ch);
        offset += n;
        readBytes = offset;
      }
    } catch {
      readFailed = true;
    } finally {
      if (fd !== null) closeSync(fd); // sync: in the export's own thread (worker.ts)
    }
    if (readFailed || readBytes !== size) return null;
    this.#state.prepare("INSERT OR REPLACE INTO transcript_files (ws, path, room, size, mtime, mode, chunks_json) VALUES (?, ?, ?, ?, ?, ?, ?)").run(ws, path, room, size, mtime, mode, JSON.stringify(chunks));
    this.#tfCache.delete(ws);
    this.#manifestCache.delete(ws);
    say(ws, path.endsWith(".zst") ? { tr: path, room, size, mtime, mode, chunks, raw: true } : { tr: path, room, size, mtime, mode, chunks });
    return budgetBytes;
  }

  /// A `.db-wal` gone while its database is still a file (`active`: found so this pass): SQLite checkpointed it into the
  /// database and removed it, which takes nothing away, so its `tr_del` needs no fold whole. Its database gone too, or
  /// any other path, it was deleted.
  #walCheckpointed(path: string, active: Set<string>): boolean {
    if (!path.endsWith(".db-wal") || isPrunedBrainPath(this.#o.dataDir, path)) return false;
    const db = path.slice(0, -"-wal".length);
    if (active.has(db)) return true;
    try {
      return this.#lstatPath(db).isFile();
    } catch {
      return false;
    }
  }

  /// Whether a `.db-wal`'s database is now the file found at `found` (size, whole-ms mtime) and packed or taken as packed:
  /// SQLite checkpointing the `.db-wal` into it after it was looked at changes it, and the copy's database is then the
  /// one before. Null where it is no longer a file or cannot be looked at.
  #dbStillAsFound(db: string, found: { size: number; mtime: number } | undefined): boolean | null {
    let lst;
    try {
      lst = this.#lstatPath(db);
    } catch {
      return null;
    }
    if (!lst.isFile()) return null;
    if (found === undefined) return false;
    return found.size === Number(lst.size) && found.mtime === Number(lst.mtimeNs / 1_000_000n);
  }

  /// A transcript gone while its packed or unpacked twin was found and packed this sweep (`active`, not `packFailed`):
  /// cold storage packed `.jsonl` into `.jsonl.zst` where it lay, or unpacked it back, which takes nothing away, so its
  /// `tr_del` needs no fold whole, as a `.db-wal` checkpointed into its database (`#walCheckpointed`). A twin only on
  /// disk (unread, or the transcripts not packed at all), or any other path, and it was deleted.
  #transcriptKeptInPlace(path: string, active: Set<string>, packFailed: Set<string>): boolean {
    if (this.#noTranscripts) return false;
    if (this.#walCheckpointed(path, active)) return true;
    if (isPrunedBrainPath(this.#o.dataDir, path)) return false;
    let twin: string;
    if (path.endsWith(".jsonl")) twin = path + ".zst";
    else if (path.endsWith(".jsonl.zst")) twin = path.slice(0, -".zst".length);
    else return false;
    return active.has(twin) && !packFailed.has(twin);
  }

  /// The transcripts of the sessions told (`Told.transcriptSessions`) alone, between whole sweeps: those sessions and
  /// their runtime sessions read by key, their files found as a sweep finds them (`#findSessionTranscripts`), the rows
  /// of those paths read by path, the new or changed ones packed within a pass's budget, and a `.db-wal` SQLite
  /// checkpointed away beside its database let go of (`#walCheckpointed`: no fold whole). Nothing else is deleted and
  /// the sweep's cursor stays: the next whole sweep reconciles the rest. True when there is more: the budget cut it
  /// short, or a `.db-wal` gone waits for its database to be packed as it is now.
  #exportTranscriptSessions(
    keys: string[],
    outs: Map<string, Out>,
    wsOfSession: (ws: unknown) => string,
    say: (ws: string, rec: Rec, whole?: boolean) => void,
  ): boolean {
    const sessRows: Row[] = [];
    const runRows = new Map<string, Row[]>();
    this.#db.exec("BEGIN");
    try {
      for (let at = 0; at < keys.length; at += TR_KEYS_CHUNK) {
        const part = keys.slice(at, at + TR_KEYS_CHUNK);
        const marks = part.map(() => "?").join(", ");
        sessRows.push(...(this.#db.prepare(`SELECT rowid AS _rowid, * FROM sessions WHERE key IN (${marks})`).all(...part) as Row[]));
        for (const r of this.#db.prepare(`SELECT * FROM runtime_sessions WHERE session_key IN (${marks}) ORDER BY rowid`).all(...part) as Row[]) {
          if (typeof r.session_key !== "string") continue;
          let xs = runRows.get(r.session_key);
          if (xs === undefined) runRows.set(r.session_key, (xs = []));
          xs.push(r);
        }
      }
    } finally {
      this.#db.exec("COMMIT");
    }
    sessRows.sort((a, b) => num(a._rowid) - num(b._rowid));
    const byWs = new Map<string, Row[]>();
    for (const sess of sessRows) {
      const ws = wsOfSession(sess.ws);
      if (!outs.has(ws)) continue;
      let xs = byWs.get(ws);
      if (xs === undefined) byWs.set(ws, (xs = []));
      xs.push(sess);
    }
    const maxFiles = this.#transcriptPassFiles;
    const maxBytes = this.#transcriptPassBytes;
    let doneFiles = 0;
    let doneBytes = 0;
    let truncated = false;
    const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    // (taken once: kept again only where this look is cut short too)
    const resume = this.#trSessionsResume;
    this.#trSessionsResume = null;
    // A `.db-wal` gone beside a database a pass before reached (behind where this look went on from), or checkpointed into
    // after this look found it: looked at again from the start, its database packed as it is now before the row goes.
    let recheckWal = false;
    // The workspaces finished by the look a pass before cut short, those after it gone on with where it stopped.
    const doneWs = resume?.doneWs ?? new Set<string>();
    for (const ws of [...byWs.keys()].sort(byCodeUnits)) {
      if (truncated) break;
      if (doneWs.has(ws)) continue;
      // As the look before found them where it stopped in this workspace, and from where it stopped: its sessions'
      // directories (an AGY brain of thousands of files) are not walked again each pass.
      let st: WsFound;
      let agy: [string, string][];
      let start = 0;
      if (resume !== null && resume.ws === ws) {
        st = resume.st;
        agy = resume.agy;
        start = sortedAt(st.paths, resume.cursor);
      } else {
        st = { found: new Map(), paths: [], unreadableDirs: new Set(), unreadablePaths: new Set(), packFailed: new Set() };
        const found = st;
        const walked = new Set<string>();
        agy = [];
        for (const sess of byWs.get(ws)!) {
          agy.push(...this.#findSessionTranscripts(sess, runRows, found.found, walked, (d) => found.unreadableDirs.add(d), (p) => found.unreadablePaths.add(p)));
        }
        st.paths = [...st.found.keys()].sort(byCodeUnits);
      }
      const foundMap = st.found;
      const unreadablePaths = st.unreadablePaths;
      const packFailed = st.packFailed;
      const paths = st.paths;
      // The rows of those paths not looked at before, and of the `.db-wal`s (each found or not), read by path.
      const asked = [...paths.slice(start), ...agy.map(([, wal]) => wal).filter((wal) => !foundMap.has(wal) || sortedAt(paths, wal) < start)];
      const existingByPath = new Map<string, { room: string | null; size: number; mtime: number }>();
      for (let at = 0; at < asked.length; at += TR_KEYS_CHUNK) {
        const part = asked.slice(at, at + TR_KEYS_CHUNK);
        const marks = part.map(() => "?").join(", ");
        for (const row of this.#state.prepare(`SELECT path, room, size, mtime FROM transcript_files WHERE ws = ? AND path IN (${marks})`).all(ws, ...part) as { path: string; room: string | null; size: number; mtime: number }[]) {
          existingByPath.set(row.path, { room: row.room, size: row.size, mtime: row.mtime });
        }
      }
      const active = new Set<string>();
      // The size and whole-ms mtime each file of `active` was found unchanged or packed at (`#dbStillAsFound`).
      const activeMeta = new Map<string, { size: number; mtime: number }>();
      for (let pi = start; pi < paths.length; pi++) {
        const path = paths[pi]!;
        let lst;
        try {
          lst = this.#lstatPath(path);
        } catch (e) {
          if (!isMissingError(e)) unreadablePaths.add(path);
          continue;
        }
        if (!lst.isFile()) continue;
        const room = foundMap.get(path) ?? null;
        const size = Number(lst.size);
        const mtime = Number(lst.mtimeNs / 1_000_000n);
        const mode = Number(lst.mode) & 0o777;
        const existing = existingByPath.get(path);
        if (existing !== undefined && existing.size === size && existing.mtime === mtime && existing.room === room) {
          active.add(path);
          activeMeta.set(path, { size, mtime });
          continue;
        }
        if (doneFiles > 0 && (doneFiles >= maxFiles || doneBytes >= maxBytes)) {
          truncated = true;
          this.#trSessionsResume = { doneWs, ws, st, agy, cursor: path };
          break;
        }
        const packed = this.#packTranscript(ws, path, room, size, mtime, mode, say);
        if (packed === null) {
          unreadablePaths.add(path);
          packFailed.add(path);
          continue;
        }
        active.add(path);
        activeMeta.set(path, { size, mtime });
        doneFiles++;
        doneBytes += packed;
      }
      // The `.db-wal`s checkpointed away: a row of one no longer there beside its database, packed by this look as it is
      // now. One whose database this look did not pack or find as its row says keeps its row.
      let wsRecheckWal = false;
      let deletedInWs = false;
      for (const [db, wal] of agy) {
        if (!existingByPath.has(wal) || active.has(wal) || unreadablePaths.has(wal)) continue;
        try {
          this.#lstatPath(wal);
          continue;
        } catch (e) {
          if (!isMissingError(e)) continue;
        }
        if (!active.has(db)) {
          // (reached by a pass before this look went on from: looked at again from the start, once)
          if (!truncated && resume !== null && resume.ws === ws && !unreadablePaths.has(db) && this.#walCheckpointed(wal, active)) {
            wsRecheckWal = true;
            recheckWal = true;
          }
          continue;
        }
        if (!this.#walCheckpointed(wal, active)) continue;
        const still = this.#dbStillAsFound(db, activeMeta.get(db));
        if (still !== true) {
          if (still === false && !truncated) {
            wsRecheckWal = true;
            recheckWal = true;
          }
          continue;
        }
        this.#state.prepare("DELETE FROM transcript_files WHERE ws = ? AND path = ?").run(ws, wal);
        existingByPath.delete(wal);
        deletedInWs = true;
        say(ws, { tr_del: wal }, false);
      }
      if (deletedInWs) {
        this.#tfCache.delete(ws);
        this.#manifestCache.delete(ws);
      }
      if (!truncated && !wsRecheckWal) doneWs.add(ws);
    }
    return truncated || recheckWal;
  }

  #transcriptFilesMap(ws: string): Record<string, number> {
    const rows = this.#state.prepare("SELECT chunks_json FROM transcript_files WHERE ws = ?").all(ws) as { chunks_json: string }[];
    if (rows.length === 0) return {};
    const chunkSizes = new Map<string, number>();
    for (const r of this.#state.prepare("SELECT chunk_hash, comp_size FROM transcript_chunks").all() as { chunk_hash: string; comp_size: number }[]) {
      if (!chunkSizes.has(r.chunk_hash)) chunkSizes.set(r.chunk_hash, num(r.comp_size));
    }
    const sizes = new Map<string, number>();
    for (const row of rows) {
      const chunks = JSON.parse(row.chunks_json) as string[];
      for (const ch of chunks) {
        if (sizes.has(ch)) continue;
        let sz = chunkSizes.get(ch);
        if (sz === undefined) {
          sz = 0;
          try {
            sz = statSync(join(this.#o.replica, "chunks", ch)).size; // sync: in the export's own thread (worker.ts)
          } catch {}
        }
        sizes.set(ch, sz);
      }
    }
    const out: Record<string, number> = {};
    for (const k of [...sizes.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) out[k] = sizes.get(k)!;
    return out;
  }

  #gcTranscriptChunks(): void {
    const now = this.#o.now();
    const graceMs = this.#chunkGcGraceMs;
    const chunksDir = join(this.#o.replica, "chunks");
    const live = new Set<string>();
    for (const row of this.#state.prepare("SELECT chunks_json FROM transcript_files").all() as { chunks_json: string }[]) {
      for (const ch of JSON.parse(row.chunks_json) as string[]) live.add(ch);
    }
    const pending = new Map<string, number>();
    for (const row of this.#state.prepare("SELECT chunk_hash, gone_at FROM transcript_chunk_gc").all() as { chunk_hash: string; gone_at: number }[]) {
      pending.set(row.chunk_hash, num(row.gone_at));
    }
    for (const ch of pending.keys()) {
      if (live.has(ch)) {
        this.#state.prepare("DELETE FROM transcript_chunk_gc WHERE chunk_hash = ?").run(ch);
      }
    }
    const keptOnDisk = new Set<string>();
    try {
      for (const name of readdirSync(chunksDir)) { // sync: in the export's own thread (worker.ts)
        if (live.has(name)) continue;
        if (graceMs <= 0) {
          rmSync(join(chunksDir, name), { force: true }); // sync: in the export's own thread (worker.ts)
          if (pending.has(name)) {
            this.#state.prepare("DELETE FROM transcript_chunk_gc WHERE chunk_hash = ?").run(name);
          }
          continue;
        }
        const goneAt = pending.get(name);
        if (goneAt === undefined) {
          this.#state.prepare("INSERT OR REPLACE INTO transcript_chunk_gc (chunk_hash, gone_at) VALUES (?, ?)").run(name, now);
          keptOnDisk.add(name);
        } else if (now - goneAt >= graceMs) {
          rmSync(join(chunksDir, name), { force: true }); // sync: in the export's own thread (worker.ts)
          this.#state.prepare("DELETE FROM transcript_chunk_gc WHERE chunk_hash = ?").run(name);
        } else {
          keptOnDisk.add(name);
        }
      }
    } catch {}
    for (const ch of pending.keys()) {
      if (!live.has(ch) && !keptOnDisk.has(ch)) {
        this.#state.prepare("DELETE FROM transcript_chunk_gc WHERE chunk_hash = ?").run(ch);
      }
    }
    for (const row of this.#state.prepare("SELECT plain_hash, chunk_hash FROM transcript_chunks").all() as { plain_hash: string; chunk_hash: string }[]) {
      if (!live.has(row.chunk_hash) && !keptOnDisk.has(row.chunk_hash)) {
        this.#state.prepare("DELETE FROM transcript_chunks WHERE plain_hash = ?").run(row.plain_hash);
      }
    }
  }

  /// `head` as `head.json` says it with `compactHeads`: its transcripts named by their manifest, written to `manifests/`
  /// first (`#compactHead`), in place of `transcriptFiles`; as it is without, with none, or with chunks no manifest holds
  /// (export.pion `disk_head`).
  #diskHead(head: Head): Head {
    if (this.#o.compactHeads !== true || this.#o.compactDiskHeads !== true) return head;
    const tf = head.transcriptFiles;
    if (tf === undefined) return head;
    let n = 0;
    for (const h in tf) {
      if (!Object.hasOwn(tf, h)) continue;
      n++;
      const size = tf[h];
      if (!/^[0-9a-f]{64}$/.test(h) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || Object.is(size, -0)) return head;
    }
    return n === 0 ? head : this.#compactHead(head.workspace, head);
  }

  #compactHead(ws: string, head: Head): Head {
    const tf = head.transcriptFiles;
    let hasTf = false;
    if (tf !== undefined) {
      for (const _ in tf) {
        hasTf = true;
        break;
      }
    }
    if (!hasTf || tf === undefined) {
      this.#manifestCache.delete(ws);
      const { transcriptManifest: _, ...rest } = head;
      return rest;
    }
    const manifestsDir = join(this.#o.replica, "manifests");
    const cached = this.#manifestCache.get(ws);
    let rootHash: string;
    // (made before: it stands while its root and every leaf are there still, else it is made again)
    const there = (h: string) => existsSync(join(manifestsDir, h)); // sync: in the export's own thread (worker.ts)
    if (cached !== undefined && there(cached.rootHash) && cached.leafHashes.every(there)) {
      rootHash = cached.rootHash;
    } else {
      const enc = encodeTranscriptManifest(tf);
      const leafHashes: string[] = [];
      for (const [lh, { bytes }] of enc.leaves) {
        leafHashes.push(lh);
        const lp = join(manifestsDir, lh);
        if (!existsSync(lp)) writeWhole(lp, bytes, true); // sync: in the export's own thread (worker.ts)
      }
      const rp = join(manifestsDir, enc.rootHash);
      if (!existsSync(rp)) writeWhole(rp, enc.rootBytes, true); // sync: in the export's own thread (worker.ts)
      this.#manifestCache.set(ws, { rootHash: enc.rootHash, leafHashes });
      rootHash = enc.rootHash;
    }
    const { transcriptFiles: _, ...rest } = head;
    return { ...rest, transcriptManifest: rootHash };
  }

  #gcManifests(outs: Map<string, Out>): void {
    const now = this.#o.now();
    const manifestsDir = join(this.#o.replica, "manifests");
    const live = new Set<string>();
    for (const [ws, out] of outs) {
      const cached = this.#manifestCache.get(ws);
      if (cached !== undefined) {
        live.add(cached.rootHash);
        for (const lh of cached.leafHashes) live.add(lh);
      } else if (out.head.transcriptFiles !== undefined) {
        let hasTf = false;
        for (const _ in out.head.transcriptFiles) {
          hasTf = true;
          break;
        }
        if (hasTf) {
          const enc = encodeTranscriptManifest(out.head.transcriptFiles);
          live.add(enc.rootHash);
          for (const lh of enc.leaves.keys()) live.add(lh);
        }
      }
    }
    for (const h of live) this.#manifestSupersededAt.delete(h);
    for (const prev of this.#manifestLive) {
      if (!live.has(prev) && !this.#manifestSupersededAt.has(prev)) {
        this.#manifestSupersededAt.set(prev, now);
      }
    }
    this.#manifestLive = live;
    let names: string[];
    try {
      const faultErr = this.#o.testFaults?.readdirError?.(manifestsDir);
      if (faultErr) throw faultErr;
      names = readdirSync(manifestsDir); // sync: in the export's own thread (worker.ts)
    } catch {
      return;
    }
    // (an older head or its root not read whole: nothing goes this time)
    const { kept: older, whole } = this.#olderHeadsManifests(manifestsDir);
    const onDisk = new Set<string>();
    for (const name of names) {
      onDisk.add(name);
      if (live.has(name) || older.has(name)) {
        // (named by a head on disk: its grace starts only once none names it)
        this.#manifestSupersededAt.delete(name);
        continue;
      }
      const supersededAt = this.#manifestSupersededAt.get(name);
      if (supersededAt === undefined) {
        // First time this process observes an unreferenced file on disk (e.g. after restart):
        // record `now` and grant a full 10-minute grace period before reclaiming.
        this.#manifestSupersededAt.set(name, now);
      } else if (whole && now - supersededAt >= MANIFEST_GC_GRACE_MS) {
        const p = join(manifestsDir, name);
        try {
          rmSync(p, { force: true }); // sync: in the export's own thread (worker.ts)
        } catch {}
        this.#manifestSupersededAt.delete(name);
      }
    }
    for (const k of [...this.#manifestSupersededAt.keys()]) {
      if (!onDisk.has(k)) this.#manifestSupersededAt.delete(k);
    }
  }

  /// The manifest files every `head.json` in `own/` names, each generation's (the current one's too: what is on disk may
  /// name another manifest than the head kept in memory): its `transcriptManifest` and the leaves that root names, with
  /// whether every one was read whole (a directory, head or root that could not be read, but for one not there, makes it
  /// not: export.pion `older_heads_manifests`).
  #olderHeadsManifests(manifestsDir: string): { kept: Set<string>; whole: boolean } {
    const kept = new Set<string>();
    let whole = true;
    const list = (dir: string): string[] => {
      try {
        return readdirSync(dir); // sync: in the export's own thread (worker.ts)
      } catch (e) {
        if (!isMissingError(e)) whole = false;
        return [];
      }
    };
    const root = this.#root();
    for (const ws of list(root)) {
      for (const gen of list(join(root, ws))) {
        let text: string;
        try {
          text = readFileSync(headFile(join(root, ws, gen)), "utf8"); // sync: in the export's own thread (worker.ts)
        } catch (e) {
          if (!isMissingError(e)) whole = false;
          continue;
        }
        let rh: unknown;
        try {
          const parsed = JSON.parse(text) as unknown;
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a head");
          rh = (parsed as { transcriptManifest?: unknown }).transcriptManifest;
        } catch {
          whole = false;
          continue;
        }
        if (rh === undefined) continue;
        if (typeof rh !== "string" || !/^[0-9a-f]{64}$/.test(rh)) {
          whole = false;
          continue;
        }
        kept.add(rh);
        let bytes: Buffer;
        try {
          bytes = readFileSync(join(manifestsDir, rh)); // sync: in the export's own thread (worker.ts)
        } catch (e) {
          if (!isMissingError(e)) whole = false;
          continue;
        }
        try {
          for (const lh of Object.values(parseRootManifest(bytes, rh).buckets)) kept.add(lh);
        } catch {
          whole = false;
        }
      }
    }
    return { kept, whole };
  }

  /// The batches of a generation of this station's, by name (what is in its log directory).
  static batchesIn(dir: string): string[] {
    try {
      return readdirSync(join(dir, "log")).filter((b) => BATCH.test(b)).sort(); // sync: in the export's own thread (worker.ts)
    } catch {
      return [];
    }
  }
}

/// The runs a head remembers (one a start of the exporter).
export const RUNS_KEPT = 512;

function keyColumns(table: string): readonly string[] {
  const cols = TABLES[table];
  if (cols === undefined) throw new Error(`no such table in a copy: ${table}`);
  return cols;
}

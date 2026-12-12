// The immutable cloud archive of archived conversations (replica/AGENTS.md "Cloud archive"; the user: 「在云端归档好了的
// 执行历史和聊天记录，本地归档超过 15 天的，在本地删掉」「没有在云端归档的，不删」). Apart from the live copies (`S3Place`,
// whose `drop`/`pruneOrphans` never look under it), each transcript-carrying S3/R2 target gets, under
// `<prefix>/archive/<wsTag>/<originTag>/`:
//   chunks/<tag>.enc                          a transcript's 4 MiB piece, zstd, SFB1 (shared by every archive: CAS)
//   blobs/<tag>.enc                           a file sent in the chat (`uploads/`), SFB1 (CAS)
//   conv/<archiveId>/chat.jsonl.zst.enc       the conversation's rows, a JSON line each (store/cloud-archive.ts `CloudRow`)
//   conv/<archiveId>/manifest.json.enc        what the archive holds (`Manifest`), written last
// Each object's SFB1 frames are bound to the workspace, this station and its logical name, so one never stands in for
// another. A conversation is sealed once it has been archived a day and is idle; a target's receipt
// (`cloud_archives`) is written only after the manifest is read back (`HEAD`) and the conversation, checked again in
// the receipt's own transaction, is as it was sealed. Past `backup.evictArchivedAfterDays` (15 by default) a
// conversation a fresh receipt names, whose manifest its target still answers for, lets go of its exclusive transcripts,
// its sent files and its chat's rows (each thread keeping its last entry and letter, each session its latest turn);
// reading it, its history or a file of it brings that part back from the archive (read/pool.ts `CloudBack`), and
// showing it again brings back all of it before it is shown.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createZstdCompress, createZstdDecompress, zstdCompress, zstdDecompress } from "node:zlib";
import { AGY_DERIVED, AGY_ID, agyHomes, agyKept, agyOwnReal, agyRemoveOneFs } from "../agents/agy-kept.ts";
import { runtimeNamed } from "../sessions/config.ts";
import { log } from "../ops/log.ts";
import { within } from "../ops/paths.ts";
import { walkBounded, yieldLoop } from "../ops/walk.ts";
import { homesFirst, sessionPlaces } from "../read/transcript.ts";
import { marFiles } from "../read/mar-files.ts";
import { transcriptPathsSoon } from "../read/transcript-soon.ts";
import { packed } from "../sessions/archive.ts";
import { sessionUploadsDir } from "../sessions/uploads-dir.ts";
import type { CloudConversation, CloudDeleteItem, CloudReceipt, CloudRow } from "../store/cloud-archive.ts";
import { CLOUD_ROWS_PAGE, cloudRows, receiptFresh, RESTORED_TABLES } from "../store/cloud-archive.ts";
import type { Store } from "../store/store.ts";
import type { NormalizedBackupConfig, NormalizedS3Target } from "./backup-config.ts";
import { DEFAULT_EVICT_ARCHIVED_AFTER_DAYS } from "./backup-config.ts";
import { type Sfb1Context, parseEncryptionKey, sfb1Open, sfb1OpenStream, sfb1Seal, sfb1SealStream } from "./crypto.ts";
import { S3Client, S3HttpError, type S3ClientOptions } from "./s3.ts";

const zstd = promisify(zstdCompress);
const unzstd = promisify(zstdDecompress);

export const DAY_MS = 86_400_000;
/// How long a conversation stays archived before it is sealed: one shown again within a day is not sent at all.
export const SEAL_AFTER_MS = DAY_MS;
/// How long a part brought back for reading stays on the disk before it is let go again.
export const BACK_KEEP_MS = DAY_MS;
/// A transcript's piece in the archive (as the live copies' chunks).
export const CHUNK_BYTES = 4 * 1024 * 1024;
/// Conversations looked at, sealed and let go in one round of archive upkeep (lifecycle.ts `runArchiveUpkeepIfDue`).
export const CHECK_MOST = 64;
export const SEAL_MOST = 2;
export const EVICT_MOST = 8;
/// The most bytes one manifest may hold (a conversation's file list): past it the archive is refused as read.
export const MANIFEST_MOST = 32 * 1024 * 1024;
/// Manifests kept in memory once read (attachments are read through them).
const MANIFESTS_KEPT = 32;
/// Objects asked after at once before a conversation is let go (`HEAD` each).
const HEADS_AT_ONCE = 8;
/// The most manifests a station restored from a copy reads to find its receipts again (`#recover`).
const RECOVER_MOST = 20_000;
/// How long a target's archives searched for receipts are not searched again.
const RECOVER_AGAIN_MS = 10 * 60_000;

/// The calls of an S3/R2 client the archive makes (s3.ts `S3Client`; a fake in tests).
export type ArchiveClient = Pick<S3Client, "headObject" | "putObject" | "putStream" | "getObject" | "getObjectStream" | "listPrefix" | "deleteObject" | "deleteObjects">;

export type TranscriptFile = {
  /// Relative to the station's data directory (real path), `/`-separated.
  path: string;
  session: string;
  size: number;
  sha256: string;
  chunks: { sha256: string; rawSize: number; compSize: number; key: string; raw?: boolean }[];
};

export type Attachment = { session: string; name: string; size: number; sha256: string; key: string };

/// What one archive holds (`conv/<archiveId>/manifest.json.enc`, plain JSON inside SFB1).
export type Manifest = {
  v: 1;
  ws: string;
  origin: string;
  archiveId: string;
  conversationKey: string;
  sealedAt: number;
  maxArchivedAt: number;
  maxEntryNByThread: Record<string, [number, number]>;
  members: string[];
  threads: number[];
  chatBlob: { key: string; sha256: string; rawSize: number; compSize: number; rows: number };
  attachments: Attachment[];
  transcripts: TranscriptFile[];
  transcriptsComplete: true;
};

export type CloudArchiveDeps = {
  store: Store;
  /// The station's data directory and its accounts (where runtimes keep transcripts).
  config: () => { dataDir: string; profiles: readonly { id: string; home: string }[] };
  backup: () => NormalizedBackupConfig;
  /// The station's home workspace (a session's `ws` null).
  home: () => string | null;
  /// This station's id (`origin`).
  origin: () => string;
  now: () => number;
  /// A session's files being restored from cold storage now (hub.ts `restoring`): not let go meanwhile.
  restoring?: (key: string) => boolean;
  /// Where a transcript copy of an archived session is kept (lifecycle.ts `transcriptCopy`), if any.
  transcriptCopy?: (key: string) => string;
  /// The stations this one took the place of (restore.ts `formerlyOf`): archives they sealed are found again by them.
  formerly?: () => readonly string[];
  client?: (target: NormalizedS3Target) => ArchiveClient;
  s3?: S3ClientOptions;
  /// A round's bounds where a test sets them (CHECK_MOST, SEAL_MOST, EVICT_MOST).
  most?: { check?: number; seal?: number; evict?: number };
  /// Optional provider of live replica `head.files` SHA-256 hashes for a workspace, used to protect live blobs in `RootSet`.
  liveHeadFiles?: (ws: string) => Promise<Iterable<string>> | Iterable<string>;
};

/// The archive cannot be read now: what to do next is said.
export class CloudArchiveUnavailable extends Error {}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const hmac = (key: Buffer, s: string) => createHmac("sha256", key).update(s).digest("hex");
const posix = (p: string) => p.split(sep).join("/");

type Target = { t: NormalizedS3Target; key: Buffer; client: ArchiveClient };

/// One file of a session that goes with its conversation: where it is (logical: as runtimes name it; `real`: the file
/// there now, the logical one or its packed `.zst`).
type Exclusive = { session: string; real: string };

export class CloudArchive {
  readonly #d: CloudArchiveDeps;
  /// One piece of work a conversation at a time (seal, evict, bring back), each after the one before.
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #manifests = new Map<string, Manifest>();
  /// Conversations currently being deleted: any in-flight `#seal`/`#evict` aborts immediately.
  readonly #deleting = new Set<string>();
  /// Refcounted CAS object keys (`chunks/` and `blobs/`) currently pinned by an in-flight `seal()`.
  readonly #inFlightCasPins = new Map<string, number>();
  /// Where the round of upkeep goes on from (an archived session, by `(archivedAt, key)`).
  #cursor: { archivedAt: number; key: string } | null = null;
  /// Where the last round of `#derivedOnly` stopped.
  #derivedCursor: { archivedAt: number; key: string } | null = null;

  constructor(d: CloudArchiveDeps) {
    this.#d = d;
  }

  #targets(transcriptsOnly: boolean): Target[] {
    return this.#d.backup().s3.filter((t) => !transcriptsOnly || t.includeTranscripts).map((t) => ({
      t,
      key: parseEncryptionKey(t.encryptionKey),
      client: this.#d.client?.(t) ?? new S3Client(t, this.#d.s3 ?? {}),
    }));
  }

  #wsOf(conv: Pick<CloudConversation, "ws">): string | null {
    return conv.ws ?? this.#d.home();
  }

  /// `<prefix>/archive/<wsTag>/<originTag>` of `origin`'s archives (this station's unless said).
  #base(target: Target, ws: string, origin = this.#d.origin()): string {
    const rel = `archive/${hmac(target.key, `ws:${ws}`).slice(0, 32)}/${hmac(target.key, `origin:${origin}`).slice(0, 32)}`;
    return target.t.prefix === "" ? rel : `${target.t.prefix}/${rel}`;
  }

  #ctx(ws: string, logicalPath: string, origin = this.#d.origin()): Sfb1Context {
    return { ws, origin, logicalPath };
  }

  /// The station that sealed a receipt's archive (one written before it was kept: this one).
  #originOf(receipt: CloudReceipt): string {
    return receipt.origin !== "" ? receipt.origin : this.#d.origin();
  }

  /// What `cloud_archive_objects` knows a target by: its id and the place it names (a target given another endpoint,
  /// bucket or prefix under the same id holds none of what the old one did).
  #scope(target: Target): string {
    return `${target.t.id}:${sha256(`${target.t.endpoint}\n${target.t.bucket}\n${target.t.prefix}`).slice(0, 16)}`;
  }

  /// Work on conversation `anchor`, after whatever else is under way on it.
  #locked<T>(anchor: string, work: () => Promise<T>): Promise<T> {
    const before = this.#locks.get(anchor) ?? Promise.resolve();
    const run = before.then(work, work);
    const settled = run.then(() => {}, () => {});
    this.#locks.set(anchor, settled);
    void settled.then(() => {
      if (this.#locks.get(anchor) === settled) this.#locks.delete(anchor);
    });
    return run;
  }

  // ── Upkeep ──

  #running: Promise<void> | null = null;
  #stopping = false;

  /// Starts a round of `upkeep` unless one runs (archive upkeep's beat, lifecycle.ts `runArchiveUpkeepIfDue`): never
  /// waited on there, so a first upload of gigabytes at the backup's pace holds up no other upkeep.
  kick(now: number): void {
    if (this.#running !== null || this.#stopping) return;
    this.#running = this.upkeep(now)
      .then(() => undefined, (error) => log.warn("copies", "keeping archived conversations' cloud archive failed", { error: (error as Error).message }))
      .finally(() => (this.#running = null));
  }

  /// Marks `anchor` as being deleted so any in-flight `#seal`/`#evict` aborts, and waits for its lock to drain.
  async cancelConversation(anchor: string): Promise<void> {
    this.#deleting.add(anchor);
    const pending = this.#locks.get(anchor);
    if (pending !== undefined) await pending.catch(() => undefined);
  }

  /// Releases the deleting mark on `anchor` once `deleteSession` has committed.
  releaseConversation(anchor: string): void {
    this.#deleting.delete(anchor);
  }

  #pinCas(key: string): void {
    this.#inFlightCasPins.set(key, (this.#inFlightCasPins.get(key) ?? 0) + 1);
  }

  #unpinCas(key: string): void {
    const n = (this.#inFlightCasPins.get(key) ?? 0) - 1;
    if (n <= 0) this.#inFlightCasPins.delete(key);
    else this.#inFlightCasPins.set(key, n);
  }

  /// No round starts from now; the one under way stops at its next conversation, waited for.
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#running;
  }

  /// A round of archive upkeep: drains pending remote deletions, seals archived conversations into each
  /// transcript-carrying target, and evicts those archived past `evictArchivedAfterDays` whose archive checks out.
  async upkeep(now: number): Promise<{ sealed: number; evicted: number }> {
    const done = { sealed: 0, evicted: 0 };
    // Recover restored stations' receipts BEFORE draining delete queue so shared CAS is never deleted during recovery.
    if (this.#targets(false).some((t) => this.#hasUnverifiedRecovery(t))) {
      await this.#recover().catch((error) => log.warn("copies", "receipts of a restored station's cloud archives not found", { error: (error as Error).message }));
    }
    await this.drainDeleteQueue().catch((error) => {
      log.warn("copies", "draining cloud archive delete queue failed", { error: (error as Error).message });
      return 0;
    });
    // (no target to seal into: what Antigravity makes again of an archived conversation goes all the same)
    if (this.#targets(true).length === 0) {
      await this.#derivedOnly(now);
      return done;
    }
    await this.#leftovers();
    await this.#recover().catch((error) => log.warn("copies", "receipts of a restored station's cloud archives not found", { error: (error as Error).message }));
    const days = this.#d.backup().evictArchivedAfterDays ?? DEFAULT_EVICT_ARCHIVED_AFTER_DAYS;
    const checkMost = this.#d.most?.check ?? CHECK_MOST;
    const sealMost = this.#d.most?.seal ?? SEAL_MOST;
    const evictMost = this.#d.most?.evict ?? EVICT_MOST;
    const seen = new Set<string>();
    let checked = 0;
    const through = now - SEAL_AFTER_MS;
    for (;;) {
      const page = this.#d.store.archivedSessions(this.#cursor, through);
      if (page.length === 0) {
        this.#cursor = null;
        break;
      }
      for (const s of page) {
        if (this.#stopping) return done;
        const anchor = this.#d.store.conversationOf(s.key);
        if (seen.has(anchor)) {
          this.#cursor = s;
          continue;
        }
        // (the cursor moves on only past a conversation looked at: one left for the next round is not skipped)
        if (checked >= checkMost || (done.sealed >= sealMost && done.evicted >= evictMost)) return done;
        // (one still to be sealed once this round sealed all it may: left for the next, not passed over)
        if (done.sealed >= sealMost && this.#needsSeal(anchor)) return done;
        seen.add(anchor);
        checked++;
        this.#cursor = s;
        try {
          await this.#locked(anchor, async () => {
            await this.dropDerivedCaches(anchor);
            if (done.sealed < sealMost && (await this.#wholeIfStale(anchor, now, days))) done.sealed++;
            if (done.sealed < sealMost && (await this.#sealIfStale(anchor))) done.sealed++;
            if (days > 0 && done.evicted < evictMost && (await this.#evictIfDue(anchor, now, days))) done.evicted++;
          });
        } catch (error) {
          log.warn("copies", "a conversation's cloud archive was not kept up", { conversation: anchor, error: (error as Error).message });
        }
        await yieldLoop();
      }
    }
    return done;
  }

  /// A round of `dropDerivedCaches` alone, over conversations archived a
  /// day (`SEAL_AFTER_MS`), where no target seals them: bounded by CHECK_MOST, going on next round from the first it did not look at (`#derivedCursor`).
  async #derivedOnly(now: number): Promise<void> {
    const seen = new Set<string>();
    let checked = 0;
    for (;;) {
      const page = this.#d.store.archivedSessions(this.#derivedCursor, now - SEAL_AFTER_MS);
      if (page.length === 0) {
        this.#derivedCursor = null;
        return;
      }
      for (const s of page) {
        if (this.#stopping) return;
        const anchor = this.#d.store.conversationOf(s.key);
        if (!seen.has(anchor)) {
          if (checked >= (this.#d.most?.check ?? CHECK_MOST)) return;
          seen.add(anchor);
          checked++;
          await this.#locked(anchor, () => this.dropDerivedCaches(anchor)).catch((error) =>
            log.warn("copies", "an archived conversation's derived caches were not let go", { conversation: anchor, error: (error as Error).message }));
          await yieldLoop();
        }
        this.#derivedCursor = s;
      }
    }
  }

  /// What a bringing back left in the replica directory as the station stopped (a chat read before it was checked).
  async #leftovers(): Promise<void> {
    const dir = join(this.#d.config().dataDir, "replica");
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (name.startsWith("cloud-chat-")) await rm(join(dir, name), { force: true }).catch(() => undefined);
    }
  }

  // ── Sealing ──

  /// A conversation partly in its archive that went on meanwhile (a platform's thread said more; its receipt no longer
  /// holds it) cannot be sealed anew from what is left on the disk: once it is due again, all of it comes back first, so
  /// this round seals it whole and lets it go again (never a conversation stuck half in an archive that is out of date).
  async #wholeIfStale(anchor: string, now: number, days: number): Promise<boolean> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null || !conv.evicted) return false;
    // (with eviction off, one that went on is brought back whole all the same: it stays on the disk from then)
    if (days > 0 && now - conv.maxArchivedAt < days * DAY_MS) return false;
    if (this.#d.store.cloudReceipts(anchor).some((r) => r.evictedAt !== null && receiptFresh(r, conv))) return false;
    await this.#chatBack(anchor);
    await this.#transcriptsBack(anchor);
    this.#d.store.cloudBack(anchor, this.#d.now());
    log.info("copies", "a conversation that went on in its cloud archive brought back to be sealed again", { conversation: anchor });
    return true;
  }

  /// Whether conversation `anchor` would be sealed into some target now (or brought back whole to be).
  #needsSeal(anchor: string): boolean {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null) return false;
    const receipts = this.#d.store.cloudReceipts(anchor);
    if (conv.evicted) return !receipts.some((r) => r.evictedAt !== null && receiptFresh(r, conv));
    return this.#targets(true).some((t) => !receipts.some((r) => r.targetId === t.t.id && receiptFresh(r, conv)));
  }

  async #sealIfStale(anchor: string): Promise<boolean> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null || conv.evicted) return false;
    const receipts = this.#d.store.cloudReceipts(anchor);
    let sealed = false;
    for (const target of this.#targets(true)) {
      const r = receipts.find((x) => x.targetId === target.t.id);
      if (r !== undefined && receiptFresh(r, conv)) continue;
      await this.seal(anchor, target.t.id);
      sealed = true;
    }
    return sealed;
  }

  /// Seals conversation `anchor` into target `targetId` and writes its receipt (throws: nothing written, any piece
  /// uploaded before is an unnamed object the next seal uses again).
  async seal(anchor: string, targetId: string): Promise<CloudReceipt> {
    if (this.#deleting.has(anchor)) throw new Error(`conversation ${anchor} is being deleted`);
    const target = this.#targets(true).find((t) => t.t.id === targetId);
    if (target === undefined) throw new Error(`no S3/R2 target ${targetId} that keeps transcripts`);
    const store = this.#d.store;
    const conv = store.cloudConversation(anchor);
    if (conv.blocked !== null) throw new Error(`conversation ${anchor} cannot be sealed: ${conv.blocked}`);
    if (conv.evicted) throw new Error(`conversation ${anchor} is in its cloud archive already`);
    const ws = this.#wsOf(conv);
    if (ws === null) throw new Error("this station is in no workspace");
    const base = this.#base(target, ws);
    const archiveId = randomBytes(16).toString("hex");
    const { realData, files } = await this.#exclusive(conv);
    const pinned: string[] = [];
    const pin = (k: string) => {
      this.#pinCas(k);
      pinned.push(k);
    };
    const chatKey = `${base}/conv/${archiveId}/chat.jsonl.zst.enc`;
    const manifestKey = `${base}/conv/${archiveId}/manifest.json.enc`;
    let chatAttempted = false;
    let manifestAttempted = false;
    let manifestSha256 = "";
    const cleanupOrphan = async () => {
      const orphanKeys: string[] = [];
      if (manifestAttempted) orphanKeys.push(manifestKey);
      if (chatAttempted) orphanKeys.push(chatKey);
      let directDeleted = false;
      if (orphanKeys.length > 0) {
        try {
          await this.#deleteObjectsStrict(target, orphanKeys);
          directDeleted = true;
        } catch {
          directDeleted = false;
        }
      }
      const needQueue = pinned.length > 0 || (orphanKeys.length > 0 && !directDeleted);
      if (needQueue) {
        store.cloudDeleteQueueEnqueueOne({
          targetId: target.t.id,
          ws,
          origin: this.#d.origin(),
          conversationKey: anchor,
          archiveId,
          manifestKey: !directDeleted && manifestAttempted ? manifestKey : "",
          manifestSha256,
          chatKey: !directDeleted && chatAttempted ? chatKey : "",
          candidates: [...new Set(pinned)],
        });
      }
    };
    try {
      const transcripts: TranscriptFile[] = [];
      let bytesTranscripts = 0;
      for (const f of files) {
        if (this.#stopping || this.#deleting.has(anchor)) throw new Error("the station is stopping or conversation is being deleted");
        const t = await this.#putFile(target, ws, base, realData, f, anchor, pin);
        transcripts.push(t);
        bytesTranscripts += t.size;
      }
      const attachments: Attachment[] = [];
      let bytesUploads = 0;
      const dataDir = this.#d.config().dataDir;
      for (const m of conv.members) {
        for (const file of await uploadsOf(dataDir, m.key, m.workspace, realData)) {
          if (this.#stopping || this.#deleting.has(anchor)) throw new Error("the station is stopping or conversation is being deleted");
          const a = await this.#putBlob(target, ws, base, m.key, file, pin);
          attachments.push(a);
          bytesUploads += a.size;
        }
      }
      // Mark attempted BEFORE S3 PUT so a timeout/error after server-side write still cleans up the object.
      chatAttempted = true;
      const chat = await this.#putChat(target, ws, chatKey, archiveId, conv, anchor);
      // Changed while it was sent (a message, shown again): clean up chat blob and seal again next round.
      if (this.#deleting.has(anchor)) throw new Error(`conversation ${anchor} is being deleted`);
      const after = store.cloudConversation(anchor);
      if (after.blocked !== null || !sameState(conv, after)) throw new Error(`conversation ${anchor} changed while it was sealed`);
      const manifest: Manifest = {
        v: 1,
        ws,
        origin: this.#d.origin(),
        archiveId,
        conversationKey: anchor,
        sealedAt: this.#d.now(),
        maxArchivedAt: conv.maxArchivedAt,
        maxEntryNByThread: conv.maxN,
        members: conv.members.map((m) => m.key),
        threads: conv.threads,
        chatBlob: chat,
        attachments,
        transcripts,
        transcriptsComplete: true,
      };
      const plain = Buffer.from(JSON.stringify(manifest), "utf8");
      manifestSha256 = sha256(plain);
      const sealed = sfb1Seal(target.key, this.#ctx(ws, `archive/conv/${archiveId}/manifest`), plain);
      manifestAttempted = true;
      await target.client.putObject(manifestKey, sealed);
      const head = await target.client.headObject(manifestKey);
      if (head === null || head.size === 0) throw new Error(`the manifest of ${anchor}'s archive is not there after it was written`);
      const receipt: CloudReceipt = {
        conversationKey: anchor,
        targetId: target.t.id,
        ws,
        archiveId,
        manifestKey,
        manifestSha256,
        maxArchivedAt: conv.maxArchivedAt,
        maxN: conv.maxN,
        hasChat: true,
        hasTranscripts: true,
        uploadedAt: this.#d.now(),
        evictedAt: null,
        touchedAt: null,
        bytesChat: chat.rawSize,
        bytesTranscripts,
        bytesUploads,
        origin: this.#d.origin(),
      };
      if (this.#deleting.has(anchor) || !store.putCloudReceiptIf(receipt, (now) => now.blocked === null && !now.evicted && sameState(conv, now))) {
        throw new Error(`conversation ${anchor} changed before its archive's receipt was written`);
      }
      this.#manifests.set(manifestKey, manifest);
      log.info("copies", "conversation sealed into its cloud archive", { conversation: anchor, target: target.t.id, transcripts: transcripts.length, attachments: attachments.length });
      return receipt;
    } catch (err) {
      await cleanupOrphan();
      throw err;
    } finally {
      for (const k of pinned) this.#unpinCas(k);
    }
  }

  /// A file's pieces put where they are not yet (checked against what the target was given before).
  /// Cold-stored `.jsonl.zst` files are already zstd-compressed and stored with `raw: true` without re-compressing.
  async #putFile(target: Target, ws: string, base: string, realData: string, f: Exclusive, anchor: string, pin: (k: string) => void): Promise<TranscriptFile> {
    const alreadyZst = f.real.endsWith(".zst");
    const handle = await open(f.real, "r");
    const whole = createHash("sha256");
    const chunks: TranscriptFile["chunks"] = [];
    let size = 0;
    try {
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      for (;;) {
        if (this.#stopping || this.#deleting.has(anchor)) throw new Error("the station is stopping or conversation is being deleted");
        let got = 0;
        while (got < CHUNK_BYTES) {
          const { bytesRead } = await handle.read(buf, got, CHUNK_BYTES - got, null);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        if (got === 0) break;
        const piece = Buffer.from(buf.subarray(0, got));
        whole.update(piece);
        size += got;
        const h = sha256(piece);
        const key = alreadyZst
          ? `${base}/chunks/${hmac(target.key, `archive-chunk-raw:${h}`)}.enc`
          : `${base}/chunks/${hmac(target.key, `archive-chunk:${h}`)}.enc`;
        pin(key);
        let compSize = this.#d.store.cloudObjectHeld(this.#scope(target), key);
        if (compSize === null) {
          const payload = alreadyZst ? piece : await zstd(piece);
          compSize = payload.length;
          const logical = alreadyZst ? `archive/chunks-raw/${h}` : `archive/chunks/${h}`;
          await target.client.putObject(key, sfb1Seal(target.key, this.#ctx(ws, logical), payload));
          this.#d.store.cloudObjectPut(this.#scope(target), key, h, compSize);
        }
        chunks.push(alreadyZst ? { sha256: h, rawSize: got, compSize, key, raw: true } : { sha256: h, rawSize: got, compSize, key });
        if (got < CHUNK_BYTES) break;
      }
    } finally {
      await handle.close();
    }
    return { path: posix(relative(realData, f.real)), session: f.session, size, sha256: whole.digest("hex"), chunks };
  }

  async #putBlob(target: Target, ws: string, base: string, session: string, file: string, pin: (k: string) => void): Promise<Attachment> {
    const h = await fileSha256(file);
    const size = (await stat(file)).size;
    const key = `${base}/blobs/${hmac(target.key, `archive-blob:${h}`)}.enc`;
    pin(key);
    if (this.#d.store.cloudObjectHeld(this.#scope(target), key) === null) {
      const handle = await open(file, "r");
      try {
        await target.client.putStream(key, sfb1SealStream(target.key, this.#ctx(ws, `archive/blobs/${h}`), handle.createReadStream({ highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>));
      } finally {
        await handle.close().catch(() => undefined);
      }
      this.#d.store.cloudObjectPut(this.#scope(target), key, h, size);
    }
    return { session, name: basename(file), size, sha256: h, key };
  }

  async #putChat(target: Target, ws: string, key: string, archiveId: string, conv: CloudConversation, anchor: string): Promise<Manifest["chatBlob"]> {
    const plain = createHash("sha256");
    let rawSize = 0;
    let compSize = 0;
    let rows = 0;
    const store = this.#d.store;
    const stopping = () => this.#stopping || this.#deleting.has(anchor);
    async function* lines(): AsyncIterable<Buffer> {
      for (const page of cloudRows(store.db, conv)) {
        if (stopping()) throw new Error("the station is stopping");
        const text = page.map((row) => `${JSON.stringify(row)}\n`).join("");
        const b = Buffer.from(text, "utf8");
        plain.update(b);
        rawSize += b.length;
        rows += page.length;
        yield b;
        await yieldLoop();
      }
    }
    // (composed, not piped: `pipe` leaves an error of the rows' stream (the station stopping, a read failing) with
    // no listener, which ended the station; made as it is first read, so an upload failing before never leaves it
    // flowing unheard, and its iterator, reading from its start, ends both streams with the error)
    async function* counted(): AsyncIterable<Buffer> {
      for await (const c of Readable.from(lines()).compose(createZstdCompress()) as AsyncIterable<Buffer>) {
        compSize += c.length;
        yield c;
      }
    }
    await target.client.putStream(key, sfb1SealStream(target.key, this.#ctx(ws, `archive/conv/${archiveId}/chat`), counted()));
    return { key, sha256: plain.digest("hex"), rawSize, compSize, rows };
  }

  /// The transcripts and files that go with conversation `conv` alone: under the data directory, of its sessions, and
  /// gone on with by no session of another conversation (store `transcriptReferencedOutside`). Unreadable: throws.
  async #exclusive(conv: CloudConversation): Promise<{ realData: string; files: Exclusive[] }> {
    const { dataDir, profiles } = this.#d.config();
    const realData = await realpath(dataDir);
    const keys = new Set(conv.members.map((m) => m.key));
    const out = new Map<string, Exclusive>();
    const add = async (session: string, path: string) => {
      const st = await lstat(path).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
      if (st === null || !st.isFile()) return;
      const real = await realpath(path);
      if (!within(real, realData)) return;
      if (!out.has(real)) out.set(real, { session, real });
    };
    for (const m of conv.members) {
      const row = this.#d.store.getSession(m.key);
      if (row === null) continue;
      const copy = this.#d.transcriptCopy?.(m.key);
      if (copy !== undefined) await add(m.key, copy);
      for (const source of this.#d.store.runtimeSessionSources(m.key, row)) {
        if (this.#d.store.transcriptReferencedOutside(source.runtime, source.id, keys)) continue;
        const runtime = runtimeNamed(source.runtime);
        if (!runtime) continue;
        const homes = homesFirst(profiles, source.profile);
        if (runtime === "mar") {
          for (const path of await marFiles(realData, source.id)) await add(m.key, path);
          continue;
        }
        const found = (await transcriptPathsSoon(runtime, dataDir, homes, [source.id], sessionPlaces(row))).paths[0];
        if (found !== undefined) {
          const logical = found.endsWith(".zst") ? found.slice(0, -4) : found;
          await add(m.key, logical);
          await add(m.key, packed(logical));
          if (runtime === "claude") {
            const sub = join(dirname(logical), basename(logical, ".jsonl"));
            for (const f of await filesUnder(sub, realData)) await add(m.key, f);
          }
        }
        if (runtime === "agy" && AGY_ID.test(source.id)) {
          for (const home of homes) {
            for (const f of await agyFiles(home, source.id, realData)) await add(m.key, f);
          }
        }
      }
    }
    return { realData, files: [...out.values()] };
  }

  /// What Antigravity makes again itself of an archived conversation's runs (agents/agy-kept.ts `AGY_REMADE`), let go
  /// once it is archived and idle, where no session of another conversation goes on with them, in every home of the
  /// station that keeps it (`agyHomes`), before it is sealed or with no target to seal into (`#derivedOnly`). Never its
  /// scratch: an agent's own work, which no archive holds (`agyFiles`), goes only with its session.
  async dropDerivedCaches(anchor: string): Promise<number> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null) return 0;
    const { dataDir, profiles } = this.#d.config();
    const realData = await realpath(dataDir).catch(() => null);
    if (realData === null) return 0;
    // (on the data directory's own file system alone: one mounted in or as what is made again stays, agy-kept.ts `agyRemoveOneFs`)
    const dev = (await lstat(realData, { bigint: true }).catch(() => null))?.dev;
    if (dev === undefined) return 0;
    const keys = new Set(conv.members.map((m) => m.key));
    let dropped = 0;
    for (const m of conv.members) {
      for (const source of this.#d.store.runtimeSessionSources(m.key)) {
        if (source.runtime !== "agy" || !AGY_ID.test(source.id)) continue;
        if (this.#d.store.transcriptReferencedOutside(source.runtime, source.id, keys)) continue;
        for (const home of await agyHomes(dataDir, homesFirst(profiles, source.profile))) {
          for (const dir of agyKept(home, source.id)?.remade ?? []) {
            const st = await lstat(dir).catch(() => null);
            if (st === null || !st.isDirectory()) continue;
            if ((await agyOwnReal(home, dir, realData)) === null) continue;
            await agyRemoveOneFs(dir, dev);
            dropped++;
          }
        }
      }
    }
    return dropped;
  }

  // ── Eviction ──

  /// The receipt of `anchor` that can be relied on now: on a target still configured to keep transcripts, sealed with
  /// the chat and transcripts whole and holding the conversation as it stands.
  #usableReceipt(anchor: string, conv: CloudConversation): { receipt: CloudReceipt; target: Target } | null {
    const targets = this.#targets(true);
    for (const receipt of this.#d.store.cloudReceipts(anchor)) {
      const target = targets.find((t) => t.t.id === receipt.targetId);
      if (target !== undefined && receiptFresh(receipt, conv)) return { receipt, target };
    }
    return null;
  }

  async #evictIfDue(anchor: string, now: number, days: number): Promise<boolean> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null || conv.wholly) return false;
    if (now - conv.maxArchivedAt < days * DAY_MS) return false;
    if (conv.members.some((m) => this.#d.restoring?.(m.key) === true)) return false;
    const usable = this.#usableReceipt(anchor, conv);
    if (usable === null) return false;
    // Brought back to be read lately: it stays a while.
    if (usable.receipt.touchedAt !== null && now - usable.receipt.touchedAt < BACK_KEEP_MS) return false;
    return await this.#evict(anchor, conv, usable);
  }

  /// Lets conversation `anchor` go from the disk now, whatever its age, if its archive checks out (tests, and an
  /// owner's explicit ask). False: it did not.
  evictNow(anchor: string): Promise<boolean> {
    return this.#locked(anchor, async () => {
      const conv = this.#d.store.cloudConversation(anchor);
      if (conv.blocked !== null || conv.wholly) return false;
      const usable = this.#usableReceipt(anchor, conv);
      return usable === null ? false : await this.#evict(anchor, conv, usable);
    });
  }

  async #evict(anchor: string, conv: CloudConversation, { receipt, target }: { receipt: CloudReceipt; target: Target }): Promise<boolean> {
    if (this.#deleting.has(anchor)) return false;
    // Its target answers for its manifest now; anything else (gone, refused, unreachable) leaves it as it is.
    let head: { size: number } | null;
    try {
      head = await target.client.headObject(receipt.manifestKey);
    } catch (error) {
      log.warn("copies", "a conversation's cloud archive was not reached: it stays on the disk", { conversation: anchor, error: (error as Error).message });
      return false;
    }
    if (head === null || head.size === 0) {
      log.warn("copies", "a conversation's cloud archive is not there: it stays on the disk", { conversation: anchor, target: target.t.id });
      return false;
    }
    const manifest = await this.#manifest(target, receipt);
    // Every object it names is there too (a chunk taken for held that went with a bucket emptied by hand): one missing
    // or not answered for keeps it, those missing never taken for held again, the receipt sealed anew.
    const keys = [...new Set([manifest.chatBlob.key, ...manifest.transcripts.flatMap((t) => t.chunks.map((c) => c.key)), ...manifest.attachments.map((a) => a.key)])];
    const missing: string[] = [];
    let unreached = false;
    for (let i = 0; i < keys.length && !unreached; i += HEADS_AT_ONCE) {
      await Promise.all(keys.slice(i, i + HEADS_AT_ONCE).map(async (k) => {
        try {
          const h = await target.client.headObject(k);
          if (h === null) missing.push(k);
        } catch {
          unreached = true;
        }
      }));
    }
    if (unreached || missing.length > 0) {
      log.warn("copies", "objects of a conversation's cloud archive not there: it stays on the disk", { conversation: anchor, missing: missing.length, unreached });
      if (missing.length > 0) {
        this.#d.store.cloudObjectsGone(this.#scope(target), missing);
        this.#d.store.cloudReceiptStale(anchor, receipt.targetId);
      }
      return false;
    }
    // What goes is what the archive holds byte for byte, of this conversation alone (found again now).
    const { realData, files } = await this.#exclusive(conv);
    const held = new Map(manifest.transcripts.map((t) => [t.path, t]));
    const going: string[] = [];
    for (const f of files) {
      const t = held.get(posix(relative(realData, f.real)));
      if (t === undefined || (await fileSha256(f.real)) !== t.sha256) {
        log.warn("copies", "a transcript is not in the conversation's cloud archive as it is: it stays on the disk, sealed again", { conversation: anchor, path: f.real });
        this.#d.store.cloudReceiptStale(anchor, receipt.targetId);
        return false;
      }
      going.push(f.real);
    }
    const uploads: string[] = [];
    const sent = new Set(manifest.attachments.map((a) => `${a.session}\n${a.name}\n${a.sha256}`));
    const dataDir = this.#d.config().dataDir;
    for (const m of conv.members) {
      for (const file of await uploadsOf(dataDir, m.key, m.workspace, realData)) {
        if (!sent.has(`${m.key}\n${basename(file)}\n${await fileSha256(file)}`)) {
          log.warn("copies", "a file sent in a conversation is not in its cloud archive: it stays on the disk, sealed again", { conversation: anchor, file });
          this.#d.store.cloudReceiptStale(anchor, receipt.targetId);
          return false;
        }
        uploads.push(file);
      }
    }
    const targets = this.#d.store.cloudReceipts(anchor).filter((r) => r.targetId === receipt.targetId || receiptFresh(r, conv)).map((r) => r.targetId);
    const plan = { anchor, members: conv.members.map((m) => m.key), threads: conv.threads, maxArchivedAt: conv.maxArchivedAt, maxN: conv.maxN, targets };
    // (its target as it was checked: one pointed elsewhere meanwhile holds none of it)
    if (this.#deleting.has(anchor)) return false;
    const now = this.#targets(true).find((t) => t.t.id === target.t.id);
    if (now === undefined || this.#scope(now) !== this.#scope(target) || now.t.encryptionKey !== target.t.encryptionKey) return false;
    if (!this.#d.store.cloudEvict(plan)) return false;
    for (const path of [...going, ...uploads]) {
      const real = await realpath(path).catch(() => null);
      if (real === null || !within(real, realData)) continue;
      await rm(path, { force: true }).catch((error) => log.warn("copies", "a file let go to the cloud archive was not removed", { path, error: (error as Error).message }));
    }
    log.info("copies", "an archived conversation let go to its cloud archive", { conversation: anchor, target: target.t.id, transcripts: going.length, uploads: uploads.length });
    return true;
  }

  // ── Bringing back ──

  async #manifest(target: Target, receipt: CloudReceipt, fresh = false): Promise<Manifest> {
    if (!fresh) {
      const kept = this.#manifests.get(receipt.manifestKey);
      if (kept !== undefined) return kept;
    }
    const enc = await target.client.getObject(receipt.manifestKey, MANIFEST_MOST + 1024 * 1024);
    const plain = sfb1Open(target.key, this.#ctx(receipt.ws, `archive/conv/${receipt.archiveId}/manifest`, this.#originOf(receipt)), enc);
    if (sha256(plain) !== receipt.manifestSha256) throw new Error("the cloud archive's manifest is not the one sealed");
    const m = JSON.parse(plain.toString("utf8")) as Manifest;
    if (m.v !== 1 || (m.conversationKey !== receipt.conversationKey && !m.members.includes(receipt.conversationKey)) || m.archiveId !== receipt.archiveId || m.transcriptsComplete !== true) {
      throw new Error("the cloud archive's manifest is not of this conversation");
    }
    this.#manifests.set(receipt.manifestKey, m);
    if (this.#manifests.size > MANIFESTS_KEPT) this.#manifests.delete(this.#manifests.keys().next().value!);
    return m;
  }

  /// The archive conversation `anchor` was let go to, on a target still configured (credentials there); one with no
  /// receipt here (a station restored from a copy) has its receipt found again in the targets first.
  async #evictedFrom(anchor: string): Promise<{ receipt: CloudReceipt; target: Target }> {
    if (this.#d.store.cloudReceipts(anchor).length === 0) await this.#recover();
    const receipts = this.#d.store.cloudReceipts(anchor).filter((r) => r.evictedAt !== null);
    const targets = this.#targets(false);
    for (const receipt of receipts) {
      const target = targets.find((t) => t.t.id === receipt.targetId);
      if (target !== undefined) return { receipt, target };
    }
    const named = receipts.map((r) => r.targetId).join(", ") || "none";
    throw new CloudArchiveUnavailable(`this conversation is kept in its cloud archive on the S3/R2 target ${named}, which is not configured on this station: add it again in the station's backup settings, with the same encryption key, to read it`);
  }

  #recovering: Promise<void> | null = null;

  /// The receipts of conversations let go to the cloud that have none here (a station restored from a copy, whose
  /// rows came without them), found again in the targets: the manifests this station and those it took the place of
  /// sealed, each read and checked, the newest of a conversation taken. One search at a time.
  #recover(): Promise<void> {
    this.#recovering ??= this.#recoverNow().finally(() => (this.#recovering = null));
    return this.#recovering;
  }

  /// When each `(target, workspace, origin)` was last searched: not searched again within RECOVER_AGAIN_MS (a
  /// conversation whose archive is nowhere would have every read list the bucket again).
  readonly #searched = new Map<string, number>();
  /// `(scope(target)\nws\norigin)` tuples that completed a full `listPrefix` + manifest verification pass with
  /// zero I/O errors and without hitting `RECOVER_MOST` truncation, unblocking CAS GC on that target.
  readonly #verifiedRecoveryScopes = new Set<string>();

  #hasUnverifiedRecovery(target: Target): boolean {
    const wss = this.#d.store.cloudUnreceiptedWs(target.t.id).map((w) => (w === "" ? this.#d.home() : w)).filter((w): w is string => w !== null);
    if (wss.length === 0) return false;
    const origins = [...new Set([this.#d.origin(), ...(this.#d.formerly?.() ?? [])])];
    const scope = this.#scope(target);
    for (const ws of new Set(wss)) {
      for (const origin of origins) {
        if (!this.#verifiedRecoveryScopes.has(`${scope}\n${ws}\n${origin}`)) return true;
      }
    }
    return false;
  }

  async #recoverNow(): Promise<void> {
    const origins = [...new Set([this.#d.origin(), ...(this.#d.formerly?.() ?? [])])];
    const now = this.#d.now();
    for (const target of this.#targets(false)) {
      const wss = this.#d.store.cloudUnreceiptedWs(target.t.id).map((w) => (w === "" ? this.#d.home() : w)).filter((w): w is string => w !== null);
      if (wss.length === 0) continue;
      for (const ws of new Set(wss)) {
        for (const origin of origins) {
          const at = `${this.#scope(target)}\n${ws}\n${origin}`;
          const last = this.#searched.get(at);
          if (last !== undefined && now - last < RECOVER_AGAIN_MS) continue;
          const base = this.#base(target, ws, origin);
          let keys: string[];
          try {
            keys = await target.client.listPrefix(`${base}/conv/`);
          } catch (error) {
            log.warn("copies", "a target's cloud archive listing failed during recovery", { target: target.t.id, ws, origin, error: (error as Error).message });
            continue;
          }
          // Every archive of a conversation away here with no receipt from this target is taken, the newest of each.
          const found = new Map<string, { receipt: CloudReceipt; sealedAt: number; members: string[] }>();
          let read = 0;
          let hadError = false;
          let truncated = false;
          for (const key of keys) {
            if (this.#stopping) return;
            if (!key.endsWith("/manifest.json.enc")) continue;
            if (++read > RECOVER_MOST) {
              truncated = true;
              break;
            }
            const archiveId = key.slice(`${base}/conv/`.length, -"/manifest.json.enc".length);
            try {
              const plain = sfb1Open(target.key, this.#ctx(ws, `archive/conv/${archiveId}/manifest`, origin), await target.client.getObject(key, MANIFEST_MOST + 1024 * 1024));
              const m = JSON.parse(plain.toString("utf8")) as Manifest;
              if (m.v !== 1 || m.archiveId !== archiveId || m.transcriptsComplete !== true || m.ws !== ws) continue;
              const was = found.get(m.conversationKey);
              if (was !== undefined && was.sealedAt >= m.sealedAt) continue;
              found.set(m.conversationKey, {
                sealedAt: m.sealedAt,
                members: Array.isArray(m.members) ? m.members : [],
                receipt: {
                  conversationKey: m.conversationKey, targetId: target.t.id, ws, archiveId, manifestKey: key, manifestSha256: sha256(plain),
                  maxArchivedAt: m.maxArchivedAt, maxN: m.maxEntryNByThread, hasChat: true, hasTranscripts: true, uploadedAt: m.sealedAt,
                  evictedAt: now, touchedAt: null, bytesChat: m.chatBlob.rawSize, bytesTranscripts: 0, bytesUploads: 0, origin,
                },
              });
            } catch (error) {
              hadError = true;
              log.warn("copies", "a cloud archive's manifest not read", { key, error: (error as Error).message });
            }
          }
          for (const { receipt, members } of found.values()) {
            try {
              let resolvedAnchor: string | null = null;
              const directConv = this.#d.store.cloudConversation(receipt.conversationKey);
              if (directConv.evicted) {
                resolvedAnchor = receipt.conversationKey;
              } else if (directConv.members.length === 0) {
                // Multi-member conversation re-anchored after original anchor deletion: resolve surviving member's current anchor.
                for (const mk of members) {
                  if (mk === "" || mk === receipt.conversationKey) continue;
                  const candidateAnchor = this.#d.store.conversationOf(mk);
                  if (candidateAnchor !== "" && this.#d.store.cloudConversation(candidateAnchor).evicted) {
                    resolvedAnchor = candidateAnchor;
                    break;
                  }
                }
              }
              if (resolvedAnchor === null) continue;
              const resolvedReceipt: CloudReceipt = resolvedAnchor === receipt.conversationKey ? receipt : { ...receipt, conversationKey: resolvedAnchor };
              if (this.#d.store.cloudReceipts(resolvedAnchor).some((r) => r.targetId === target.t.id)) continue;
              this.#d.store.putCloudReceiptIf(resolvedReceipt, (c) => c.evicted);
              log.info("copies", "a restored conversation's cloud archive found again", { conversation: resolvedAnchor, target: target.t.id });
            } catch (error) {
              hadError = true;
              log.warn("copies", "a cloud archive receipt recovery DB write failed", { conversation: receipt.conversationKey, target: target.t.id, error: (error as Error).message });
            }
          }
          this.#searched.set(at, now);
          if (!hadError && !truncated) {
            this.#verifiedRecoveryScopes.add(at);
          }
        }
      }
    }
  }

  #anchorOfThread(thread: number): string | null {
    const s = this.#d.store.threadSessions(thread)[0]?.session;
    return s === undefined ? null : this.#d.store.conversationOf(s);
  }

  /// The chats of `threads` read from their cloud archive back into the store (each conversation once).
  async chats(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    const anchors = new Set<string>();
    for (const t of this.#d.store.cloudEvictedThreads(threads)) {
      const a = this.#anchorOfThread(t);
      if (a !== null) anchors.add(a);
    }
    for (const a of anchors) {
      signal?.throwIfAborted();
      await this.#locked(a, () => this.#chatBack(a));
    }
    // (a read asks again only for what is back: one left away would be refused again and again)
    const left = this.#d.store.cloudEvictedThreads(threads);
    if (left.length > 0) throw new CloudArchiveUnavailable(`the chat of thread ${left.join(", ")} is in a cloud archive that names it no more: show its conversation again to bring all of it back`);
  }

  /// The transcripts (and files sent) of `sessions` read back from their cloud archive.
  async transcripts(sessions: readonly string[], signal?: AbortSignal): Promise<void> {
    const anchors = new Set<string>();
    for (const k of sessions) if (this.#d.store.cloudEvictedSession(k)) anchors.add(this.#d.store.conversationOf(k));
    for (const a of anchors) {
      signal?.throwIfAborted();
      await this.#locked(a, () => this.#transcriptsBack(a));
    }
    const left = sessions.filter((k) => this.#d.store.cloudEvictedSession(k));
    if (left.length > 0) throw new CloudArchiveUnavailable(`the history of ${left.join(", ")} is in a cloud archive that names it no more: show its conversation again to bring all of it back`);
  }

  /// Everything of conversation `anchor` back on the disk (as it is shown again): its chat, transcripts and files.
  /// Throws `CloudArchiveUnavailable` (or the target's error) when it cannot be: nothing of it is lost, it stays in its
  /// archive and is brought back the next time.
  /// `then`: done under the same lock once it is back (shown again: no eviction can come between).
  bringBack(anchor: string, then?: () => void): Promise<void> {
    return this.#locked(anchor, async () => {
      if (this.#d.store.cloudConversation(anchor).evicted) {
        await this.#chatBack(anchor);
        await this.#transcriptsBack(anchor);
        this.#d.store.cloudBack(anchor, this.#d.now());
      }
      then?.();
    });
  }

  /// Its receipts say it is back once nothing of it is away any more (its chat and history read back apart), else it
  /// was read now (its eviction waits a while).
  #broughtBack(anchor: string): void {
    if (this.#d.store.cloudConversation(anchor).evicted) this.#d.store.touchCloudArchive(anchor, this.#d.now());
    else this.#d.store.cloudBack(anchor, this.#d.now());
  }

  /// Whether any of conversation `anchor` is in its cloud archive rather than on the disk.
  evicted(anchor: string): boolean {
    return this.#d.store.cloudConversation(anchor).evicted;
  }

  async #chatBack(anchor: string): Promise<void> {
    const conv = this.#d.store.cloudConversation(anchor);
    const threads = this.#d.store.cloudEvictedThreads(conv.threads);
    if (threads.length === 0) return;
    const { receipt, target } = await this.#evictedFrom(anchor);
    const m = await this.#manifest(target, receipt);
    const wanted = new Set(threads);
    // (every turn of its sessions: one whose history came back first is out of the archive, its turns not yet)
    const sessions = new Set(conv.members.map((x) => x.key));
    // Read whole into a file first and checked against the manifest: nothing goes into the store from a chat that is
    // not the one sealed (cut short, or another).
    const dir = join(this.#d.config().dataDir, "replica");
    await mkdir(dir, { recursive: true });
    const scratch = join(dir, `cloud-chat-${randomBytes(6).toString("hex")}.jsonl`);
    try {
      const stream = await target.client.getObjectStream(m.chatBlob.key);
      const out = await open(scratch, "wx", 0o600);
      // (one pipeline: a stream that breaks midway, or is no zstd, ends every part of it with its error)
      await pipeline(
        Readable.from(sfb1OpenStream(target.key, this.#ctx(receipt.ws, `archive/conv/${receipt.archiveId}/chat`, this.#originOf(receipt)), stream)),
        createZstdDecompress(),
        out.createWriteStream(),
      );
      if ((await fileSha256(scratch)) !== m.chatBlob.sha256) throw new Error("the cloud archive's chat is not the one sealed");
      let batch: CloudRow[] = [];
      const flush = () => {
        if (batch.length > 0) this.#d.store.cloudRestoreRows(threads, batch);
        batch = [];
      };
      const take = (line: string) => {
        if (line === "") return;
        const row = JSON.parse(line) as CloudRow;
        if (!(RESTORED_TABLES as readonly string[]).includes(row.t)) return;
        const ofThread = row.t !== "turns" && wanted.has(Number(row.r.thread));
        const ofSession = row.t === "turns" && sessions.has(String(row.r.session_key));
        if (ofThread || ofSession) batch.push(row);
        if (batch.length >= CLOUD_ROWS_PAGE) flush();
      };
      const input = await open(scratch, "r");
      try {
        const decoder = new TextDecoder();
        let rest = "";
        for await (const piece of input.createReadStream({ highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
          rest += decoder.decode(piece, { stream: true });
          const lines = rest.split("\n");
          rest = lines.pop()!;
          for (const line of lines) take(line);
          flush();
          await yieldLoop();
        }
        rest += decoder.decode();
        take(rest);
        flush();
      } finally {
        await input.close();
      }
    } finally {
      await rm(scratch, { force: true });
    }
    this.#d.store.cloudChatBack(threads);
    this.#broughtBack(anchor);
    log.info("copies", "a conversation's chat brought back from its cloud archive", { conversation: anchor, threads: threads.length });
  }

  async #transcriptsBack(anchor: string): Promise<void> {
    const conv = this.#d.store.cloudConversation(anchor);
    const keys = conv.members.filter((m) => m.evictedAt !== null).map((m) => m.key);
    if (keys.length === 0) return;
    const { receipt, target } = await this.#evictedFrom(anchor);
    const m = await this.#manifest(target, receipt);
    const realData = await realpath(this.#d.config().dataDir);
    const origin = this.#originOf(receipt);
    for (const t of m.transcripts) {
      if (!keys.includes(t.session)) continue;
      const parts = t.path.split("/");
      const path = join(realData, ...parts);
      if (isAbsolute(t.path) || t.path.includes("\\") || parts.some((p) => p === "" || p === "." || p === "..") || !within(path, realData)) {
        throw new Error(`the cloud archive names a file outside the station's data: ${t.path}`);
      }
      if (await there(path)) continue;
      const logical = path.endsWith(".zst") ? path.slice(0, -4) : null;
      if (logical !== null && (await there(logical))) continue;
      await this.#fileBack(target, receipt.ws, origin, t, path);
    }
    const dataDir = this.#d.config().dataDir;
    for (const a of m.attachments) {
      if (!keys.includes(a.session)) continue;
      const row = this.#d.store.getSession(a.session);
      if (row === null || a.name.includes("/") || a.name.includes("\\") || a.name === "" || a.name === "." || a.name === "..") continue;
      // (only into a session's own directory under the station's data, never a person's own repository)
      const upDir = sessionUploadsDir(dataDir, a.session, row.workspace);
      await mkdir(upDir, { recursive: true });
      const realUp = await realpath(upDir).catch(() => null);
      if (realUp === null || !within(realUp, realData)) continue;
      const path = join(realUp, a.name);
      if (await there(path)) continue;
      await this.#blobBack(target, receipt.ws, origin, a, path);
    }
    this.#d.store.cloudTranscriptsBack(keys);
    this.#broughtBack(anchor);
    log.info("copies", "a conversation's transcripts brought back from its cloud archive", { conversation: anchor, sessions: keys.length });
  }

  async #fileBack(target: Target, ws: string, origin: string, t: TranscriptFile, path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const part = `${path}.cloud-${randomBytes(4).toString("hex")}.part`;
    const handle = await open(part, "wx", 0o600);
    const whole = createHash("sha256");
    try {
      for (const c of t.chunks) {
        const enc = await target.client.getObject(c.key, c.rawSize + 2 * 1024 * 1024);
        const logical = c.raw === true ? `archive/chunks-raw/${c.sha256}` : `archive/chunks/${c.sha256}`;
        const opened = sfb1Open(target.key, this.#ctx(ws, logical, origin), enc);
        const piece = c.raw === true ? opened : await unzstd(opened);
        if (piece.length !== c.rawSize || sha256(piece) !== c.sha256) throw new Error("a transcript piece in the cloud archive is not the one sealed");
        whole.update(piece);
        await handle.write(piece);
      }
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(part, { force: true });
      throw error;
    }
    await handle.close();
    if (whole.digest("hex") !== t.sha256) {
      await rm(part, { force: true });
      throw new Error("a transcript in the cloud archive is not the one sealed");
    }
    await rename(part, path);
  }

  async #blobBack(target: Target, ws: string, origin: string, a: Attachment, path: string): Promise<void> {
    const part = `${path}.cloud-${randomBytes(4).toString("hex")}.part`;
    const handle = await open(part, "wx", 0o600);
    const whole = createHash("sha256");
    try {
      for await (const piece of this.#blobStream(target, ws, origin, a)) {
        whole.update(piece);
        await handle.write(piece);
      }
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(part, { force: true });
      throw error;
    }
    await handle.close();
    if (whole.digest("hex") !== a.sha256) {
      await rm(part, { force: true });
      throw new Error("a file in the cloud archive is not the one sent");
    }
    await rename(part, path);
  }

  async *#blobStream(target: Target, ws: string, origin: string, a: Attachment): AsyncIterable<Buffer> {
    yield* sfb1OpenStream(target.key, this.#ctx(ws, `archive/blobs/${a.sha256}`, origin), await target.client.getObjectStream(a.key));
  }

  /// A file sent in session `key`'s chat whose upload is in the cloud archive: its bytes, decrypted as they come
  /// (null: the archive holds none of that name).
  async attachment(key: string, name: string): Promise<{ size: number; body: AsyncIterable<Buffer> } | null> {
    if (!this.#d.store.cloudEvictedSession(key)) return null;
    const anchor = this.#d.store.conversationOf(key);
    const { receipt, target } = await this.#evictedFrom(anchor);
    const m = await this.#manifest(target, receipt);
    const a = m.attachments.find((x) => x.session === key && x.name === name);
    if (a === undefined) return null;
    return { size: a.size, body: this.#blobStream(target, receipt.ws, this.#originOf(receipt), a) };
  }

  // ── Remote Deletion (`cloud_delete_queue`) ──

  /// Drains pending rows in `cloud_delete_queue`:
  ///   1. Fetch & decrypt remote `manifest.json.enc` (even after local `cloudEvict`), extract `chatBlob`,
  ///      `transcripts[].chunks`, and `attachments[]` into `candidateSet`, persist candidates, then immediately
  ///      `DeleteObjects` `manifest.json.enc` + `chat.jsonl.zst.enc`.
  ///   2. Compute `RootSet = inFlightCasPins ∪ Live head.files ∪ undeleted cloud_archives manifests` (strictly
  ///      fail-closed: any unreadable manifest aborts CAS deletion so shared objects are never destroyed).
  ///   3. `DeleteObjects` `Dead = candidateSet \ RootSet` and clear deleted keys from `cloud_archive_objects`.
  #draining: Promise<number> | null = null;

  async drainDeleteQueue(limit = 64): Promise<number> {
    if (this.#draining !== null) return this.#draining;
    const p = this.#drainDeleteQueueOnce(limit);
    this.#draining = p;
    try {
      return await p;
    } finally {
      if (this.#draining === p) this.#draining = null;
    }
  }

  async #drainDeleteQueueOnce(limit: number): Promise<number> {
    const items = this.#d.store.cloudDeleteQueueList(limit);
    if (items.length === 0) return 0;
    const targets = this.#targets(false);
    let done = 0;
    for (const item of items) {
      if (this.#stopping) break;
      const target = targets.find((t) => t.t.id === item.targetId);
      if (target === undefined) {
        this.#d.store.cloudDeleteQueueFail(item.id, `S3 target ${item.targetId} is not configured`);
        continue;
      }
      try {
        await this.#processDeleteItem(target, item);
        done++;
      } catch (error) {
        const msg = (error as Error).message || String(error);
        this.#d.store.cloudDeleteQueueFail(item.id, msg);
        log.warn("copies", "cloud archive remote deletion deferred", { id: item.id, target: item.targetId, conversation: item.conversationKey, error: msg });
      }
    }
    return done;
  }

  async #deleteObjectsStrict(target: Target, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const { errors } = await target.client.deleteObjects(keys);
    const real = errors.filter((e) => e.code !== "NoSuchKey");
    if (real.length > 0) {
      const first = real[0]!;
      throw new Error(`S3 DeleteObjects failed for ${real.length} key(s): ${first.key} (${first.code}: ${first.message})`);
    }
  }

  async #processDeleteItem(target: Target, item: CloudDeleteItem): Promise<void> {
    let candidates: string[];
    let chatKey = item.chatKey;
    if (item.candidates !== null) {
      candidates = item.candidates;
      // Idempotently ensure manifest & chat keys are deleted on every retry before CAS GC.
      const immediate: string[] = [];
      if (item.manifestKey !== "") immediate.push(item.manifestKey);
      if (chatKey !== "") immediate.push(chatKey);
      else if (item.manifestKey.endsWith("/manifest.json.enc")) {
        immediate.push(`${item.manifestKey.slice(0, -"/manifest.json.enc".length)}/chat.jsonl.zst.enc`);
      }
      if (item.manifestKey !== "") this.#manifests.delete(item.manifestKey);
      if (immediate.length > 0) await this.#deleteObjectsStrict(target, immediate);
    } else {
      const origin = item.origin !== "" ? item.origin : this.#d.origin();
      let enc: Buffer;
      try {
        enc = await target.client.getObject(item.manifestKey, MANIFEST_MOST + 1024 * 1024);
      } catch (e) {
        if (e instanceof S3HttpError && e.status === 404) {
          // Manifest already gone on S3: best-effort delete chat blob if derived path matches, then finish item.
          const fallbackChat = chatKey !== ""
            ? chatKey
            : item.manifestKey.endsWith("/manifest.json.enc")
              ? `${item.manifestKey.slice(0, -"/manifest.json.enc".length)}/chat.jsonl.zst.enc`
              : "";
          if (fallbackChat !== "") await this.#deleteObjectsStrict(target, [fallbackChat]);
          this.#manifests.delete(item.manifestKey);
          this.#d.store.cloudDeleteQueueDone(item.id);
          return;
        }
        throw e;
      }
      const plain = sfb1Open(target.key, this.#ctx(item.ws, `archive/conv/${item.archiveId}/manifest`, origin), enc);
      if (item.manifestSha256 !== "" && sha256(plain) !== item.manifestSha256) {
        throw new Error("cloud archive manifest sha256 mismatch during deletion");
      }
      const m = JSON.parse(plain.toString("utf8")) as Manifest;
      if (m.v !== 1 || m.archiveId !== item.archiveId) {
        throw new Error("cloud archive manifest archiveId mismatch during deletion");
      }
      const candSet = new Set<string>();
      for (const tr of m.transcripts) {
        for (const c of tr.chunks) candSet.add(c.key);
      }
      for (const a of m.attachments) candSet.add(a.key);
      candidates = [...candSet];
      chatKey = m.chatBlob?.key ?? chatKey;
      // Persist candidates + chatKey BEFORE deleting manifest so retries stay idempotent and never leak blobs/chunks.
      this.#d.store.cloudDeleteQueueSetCandidates(item.id, candidates, chatKey);
      this.#manifests.delete(item.manifestKey);
      const immediate = [item.manifestKey];
      if (chatKey !== "") immediate.push(chatKey);
      await this.#deleteObjectsStrict(target, immediate);
    }

    if (candidates.length > 0) {
      const { permanentRoots, transientRoots } = await this.#buildCasRootSet(target, item.ws, item.origin !== "" ? item.origin : this.#d.origin());
      const dead = candidates.filter((k) => !permanentRoots.has(k) && !transientRoots.has(k));
      const deferred = candidates.filter((k) => !permanentRoots.has(k) && transientRoots.has(k));
      if (dead.length > 0) {
        await this.#deleteObjectsStrict(target, dead);
        this.#d.store.cloudObjectsGone(this.#scope(target), dead);
      }
      if (deferred.length > 0) {
        // Keep candidates transiently protected by liveHeadFiles or in-flight pins queued and bump attempts so newer items rotate ahead.
        this.#d.store.cloudDeleteQueueSetCandidates(item.id, deferred, "", true);
        return;
      }
    }
    this.#d.store.cloudDeleteQueueDone(item.id);
  }

  /// Strictly fail-closed CAS root set for `target`:
  /// `permanentRoots = all undeleted cloud_archives manifests on target`,
  /// `transientRoots = inFlightCasPins ∪ Live head.files`.
  async #buildCasRootSet(target: Target, ws: string, origin: string): Promise<{ permanentRoots: Set<string>; transientRoots: Set<string> }> {
    // Fail closed while any evicted conversation is missing its receipt on an unverified recovery scope for this target.
    if (this.#hasUnverifiedRecovery(target)) {
      throw new Error("cloud archive CAS GC deferred while unreceipted evicted conversations are pending recovery");
    }
    const transientRoots = new Set<string>();
    for (const k of this.#inFlightCasPins.keys()) transientRoots.add(k);
    // Live head.files (mapped into archive blob namespace for this workspace/origin).
    if (this.#d.liveHeadFiles !== undefined) {
      const base = this.#base(target, ws, origin);
      for (const h of await this.#d.liveHeadFiles(ws)) {
        transientRoots.add(`${base}/blobs/${hmac(target.key, `archive-blob:${h}`)}.enc`);
      }
    }
    // Every undeleted cloud_archives manifest on this target (strictly fail-closed on any read/decrypt error).
    const permanentRoots = new Set<string>();
    let afterRowid = 0;
    for (;;) {
      const { receipts, lastRowid } = this.#d.store.cloudArchivesForTarget(target.t.id, afterRowid, 500);
      if (receipts.length === 0) break;
      for (const r of receipts) {
        const m = await this.#manifest(target, r, true);
        for (const tr of m.transcripts) {
          for (const c of tr.chunks) permanentRoots.add(c.key);
        }
        for (const a of m.attachments) permanentRoots.add(a.key);
      }
      afterRowid = lastRowid;
      if (receipts.length < 500) break;
    }
    return { permanentRoots, transientRoots };
  }
}

/// Whether two readings of a conversation are of the same state (members, threads, how far each went).
function sameState(a: CloudConversation, b: CloudConversation): boolean {
  if (a.maxArchivedAt !== b.maxArchivedAt) return false;
  if (a.members.map((m) => m.key).sort().join("\n") !== b.members.map((m) => m.key).sort().join("\n")) return false;
  if (a.threads.join(",") !== b.threads.join(",")) return false;
  return a.threads.every((t) => {
    const x = a.maxN[String(t)] ?? [0, 0];
    const y = b.maxN[String(t)] ?? [0, 0];
    return x[0] === y[0] && x[1] === y[1];
  });
}

/// What Antigravity makes again of a conversation (agents/agy-kept.ts).
export { AGY_DERIVED };

const there = (path: string) => lstat(path).then(() => true, () => false);

async function fileSha256(path: string): Promise<string> {
  const h = createHash("sha256");
  const handle = await open(path, "r");
  try {
    for await (const piece of handle.createReadStream({ highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) h.update(piece);
  } finally {
    await handle.close().catch(() => undefined);
  }
  return h.digest("hex");
}

/// Every file under `dir` (none outside `realData`), none under `skip`, which is not walked into; a walk cut short throws,
/// so nothing is let go half-known.
async function filesUnder(dir: string, realData: string, skip: readonly string[] = []): Promise<string[]> {
  const st = await lstat(dir).catch(() => null);
  if (st === null || !st.isDirectory()) return [];
  const real = await realpath(dir);
  if (!within(real, realData)) return [];
  const out: string[] = [];
  const skipped = new Set(skip);
  const walked = await walkBounded(dir, (entry) => {
    if (skipped.has(entry.path)) return "skip";
    if (entry.file) out.push(entry.path);
  });
  if (walked.truncated) throw new Error(`too many files to archive under ${dir}`);
  return out;
}

/// An Antigravity conversation's files in profile home `home` (agents/agy-kept.ts `agyKept`: its database, its brain
/// without what is made again, its annotations), under the data directory only.
async function agyFiles(home: string, id: string, realData: string): Promise<string[]> {
  const kept = agyKept(home, id);
  if (kept === null) return [];
  const real = await realpath(dirname(dirname(kept.brain))).catch(() => null);
  if (real === null || !within(real, realData)) return [];
  const out: string[] = [...kept.db];
  // (what no archive holds not walked into, so a large scratch, a checkout in it, never cuts the walk short)
  for (const f of await filesUnder(kept.brain, realData, kept.derived)) {
    if (!kept.derived.some((d) => f === d || f.startsWith(d + sep))) out.push(f);
  }
  if (await there(kept.annotations)) out.push(kept.annotations);
  return out;
}

/// The files sent in a session's chat that are on the disk (`<workspace>/uploads/` for managed rooms or
/// `<data>/session-uploads/<tag>/` for external workspaces), under the station's data only.
async function uploadsOf(dataDir: string, sessionKey: string, workspace: string, realData: string): Promise<string[]> {
  const dir = sessionUploadsDir(dataDir, sessionKey, workspace);
  const realDir = await realpath(dir).catch(() => null);
  if (realDir === null || !within(realDir, realData)) return [];
  const names = await readdir(realDir, { withFileTypes: true }).catch(() => []);
  return names.filter((e) => e.isFile() && !e.name.endsWith(".part") && !e.name.startsWith(".part-")).map((e) => join(realDir, e.name));
}

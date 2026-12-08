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
import { promisify } from "node:util";
import { createZstdCompress, createZstdDecompress, zstdCompress, zstdDecompress } from "node:zlib";
import { agyConversations } from "../agents/agy.ts";
import { runtimeNamed } from "../sessions/config.ts";
import { log } from "../ops/log.ts";
import { within } from "../ops/paths.ts";
import { walkBounded, yieldLoop } from "../ops/walk.ts";
import { homesFirst, sessionPlaces } from "../read/transcript.ts";
import { transcriptPathsSoon } from "../read/transcript-soon.ts";
import { packed } from "../sessions/archive.ts";
import type { CloudConversation, CloudReceipt, CloudRow } from "../store/cloud-archive.ts";
import { CLOUD_ROWS_PAGE, cloudRows, receiptFresh, RESTORED_TABLES } from "../store/cloud-archive.ts";
import type { Store } from "../store/store.ts";
import type { NormalizedBackupConfig, NormalizedS3Target } from "./backup-config.ts";
import { DEFAULT_EVICT_ARCHIVED_AFTER_DAYS } from "./backup-config.ts";
import { type Sfb1Context, parseEncryptionKey, sfb1Open, sfb1OpenStream, sfb1Seal, sfb1SealStream } from "./crypto.ts";
import { S3Client, type S3ClientOptions } from "./s3.ts";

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

/// The calls of an S3/R2 client the archive makes (s3.ts `S3Client`; a fake in tests).
export type ArchiveClient = Pick<S3Client, "headObject" | "putObject" | "putStream" | "getObject" | "getObjectStream">;

export type TranscriptFile = {
  /// Relative to the station's data directory (real path), `/`-separated.
  path: string;
  session: string;
  size: number;
  sha256: string;
  chunks: { sha256: string; rawSize: number; compSize: number; key: string }[];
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
  client?: (target: NormalizedS3Target) => ArchiveClient;
  s3?: S3ClientOptions;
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
  /// Where the round of upkeep goes on from (an archived session, by `(archivedAt, key)`).
  #cursor: { archivedAt: number; key: string } | null = null;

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

  #base(target: Target, ws: string): string {
    const rel = `archive/${hmac(target.key, `ws:${ws}`).slice(0, 32)}/${hmac(target.key, `origin:${this.#d.origin()}`).slice(0, 32)}`;
    return target.t.prefix === "" ? rel : `${target.t.prefix}/${rel}`;
  }

  #ctx(ws: string, logicalPath: string): Sfb1Context {
    return { ws, origin: this.#d.origin(), logicalPath };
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

  /// A round of archive upkeep: archived conversations sealed into each transcript-carrying target, and those archived
  /// past `evictArchivedAfterDays` whose archive checks out let go of the disk. Bounded (CHECK_MOST, SEAL_MOST,
  /// EVICT_MOST), going on next round where it stopped.
  async upkeep(now: number): Promise<{ sealed: number; evicted: number }> {
    const done = { sealed: 0, evicted: 0 };
    if (this.#targets(true).length === 0) return done;
    const days = this.#d.backup().evictArchivedAfterDays ?? DEFAULT_EVICT_ARCHIVED_AFTER_DAYS;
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
        this.#cursor = s;
        const anchor = this.#d.store.conversationOf(s.key);
        if (seen.has(anchor)) continue;
        seen.add(anchor);
        if (++checked > CHECK_MOST) return done;
        try {
          await this.#locked(anchor, async () => {
            await this.dropDerivedCaches(anchor);
            if (days > 0 && done.sealed < SEAL_MOST) await this.#wholeIfStale(anchor, now, days);
            if (done.sealed < SEAL_MOST && (await this.#sealIfStale(anchor))) done.sealed++;
            if (days > 0 && done.evicted < EVICT_MOST && (await this.#evictIfDue(anchor, now, days))) done.evicted++;
          });
        } catch (error) {
          log.warn("copies", "a conversation's cloud archive was not kept up", { conversation: anchor, error: (error as Error).message });
        }
        await yieldLoop();
      }
    }
    return done;
  }

  // ── Sealing ──

  /// A conversation partly in its archive that went on meanwhile (a platform's thread said more; its receipt no longer
  /// holds it) cannot be sealed anew from what is left on the disk: once it is due again, all of it comes back first, so
  /// this round seals it whole and lets it go again (never a conversation stuck half in an archive that is out of date).
  async #wholeIfStale(anchor: string, now: number, days: number): Promise<void> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null || !conv.evicted) return;
    if (now - conv.maxArchivedAt < days * DAY_MS) return;
    if (this.#d.store.cloudReceipts(anchor).some((r) => receiptFresh(r, conv))) return;
    await this.#chatBack(anchor);
    await this.#transcriptsBack(anchor);
    this.#d.store.cloudBack(anchor);
    log.info("copies", "a conversation that went on in its cloud archive brought back to be sealed again", { conversation: anchor });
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
    const transcripts: TranscriptFile[] = [];
    let bytesTranscripts = 0;
    for (const f of files) {
      const t = await this.#putFile(target, ws, base, realData, f);
      transcripts.push(t);
      bytesTranscripts += t.size;
    }
    const attachments: Attachment[] = [];
    let bytesUploads = 0;
    for (const m of conv.members) {
      for (const file of await uploadsOf(m.workspace)) {
        const a = await this.#putBlob(target, ws, base, m.key, file);
        attachments.push(a);
        bytesUploads += a.size;
      }
    }
    const chatKey = `${base}/conv/${archiveId}/chat.jsonl.zst.enc`;
    const chat = await this.#putChat(target, ws, chatKey, archiveId, conv);
    // Changed while it was sent (a message, shown again): it is sealed again next round.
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
    const manifestKey = `${base}/conv/${archiveId}/manifest.json.enc`;
    const plain = Buffer.from(JSON.stringify(manifest), "utf8");
    const sealed = sfb1Seal(target.key, this.#ctx(ws, `archive/conv/${archiveId}/manifest`), plain);
    await target.client.putObject(manifestKey, sealed);
    const head = await target.client.headObject(manifestKey);
    if (head === null || head.size === 0) throw new Error(`the manifest of ${anchor}'s archive is not there after it was written`);
    const receipt: CloudReceipt = {
      conversationKey: anchor,
      targetId: target.t.id,
      ws,
      archiveId,
      manifestKey,
      manifestSha256: sha256(plain),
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
    };
    if (!store.putCloudReceiptIf(receipt, (now) => now.blocked === null && !now.evicted && sameState(conv, now))) {
      throw new Error(`conversation ${anchor} changed before its archive's receipt was written`);
    }
    this.#manifests.set(manifestKey, manifest);
    log.info("copies", "conversation sealed into its cloud archive", { conversation: anchor, target: target.t.id, transcripts: transcripts.length, attachments: attachments.length });
    return receipt;
  }

  /// A file's pieces put where they are not yet (checked against what the target was given before).
  async #putFile(target: Target, ws: string, base: string, realData: string, f: Exclusive): Promise<TranscriptFile> {
    const handle = await open(f.real, "r");
    const whole = createHash("sha256");
    const chunks: TranscriptFile["chunks"] = [];
    let size = 0;
    try {
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      for (;;) {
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
        const key = `${base}/chunks/${hmac(target.key, `archive-chunk:${h}`)}.enc`;
        let compSize = this.#d.store.cloudObjectHeld(target.t.id, key);
        if (compSize === null) {
          const comp = await zstd(piece);
          compSize = comp.length;
          await target.client.putObject(key, sfb1Seal(target.key, this.#ctx(ws, `archive/chunks/${h}`), comp));
          this.#d.store.cloudObjectPut(target.t.id, key, h, compSize);
        }
        chunks.push({ sha256: h, rawSize: got, compSize, key });
        if (got < CHUNK_BYTES) break;
      }
    } finally {
      await handle.close();
    }
    return { path: posix(relative(realData, f.real)), session: f.session, size, sha256: whole.digest("hex"), chunks };
  }

  async #putBlob(target: Target, ws: string, base: string, session: string, file: string): Promise<Attachment> {
    const h = await fileSha256(file);
    const size = (await stat(file)).size;
    const key = `${base}/blobs/${hmac(target.key, `archive-blob:${h}`)}.enc`;
    if (this.#d.store.cloudObjectHeld(target.t.id, key) === null) {
      const handle = await open(file, "r");
      try {
        await target.client.putStream(key, sfb1SealStream(target.key, this.#ctx(ws, `archive/blobs/${h}`), handle.createReadStream({ highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>));
      } finally {
        await handle.close().catch(() => undefined);
      }
      this.#d.store.cloudObjectPut(target.t.id, key, h, size);
    }
    return { session, name: basename(file), size, sha256: h, key };
  }

  async #putChat(target: Target, ws: string, key: string, archiveId: string, conv: CloudConversation): Promise<Manifest["chatBlob"]> {
    const plain = createHash("sha256");
    let rawSize = 0;
    let compSize = 0;
    let rows = 0;
    const store = this.#d.store;
    async function* lines(): AsyncIterable<Buffer> {
      for (const page of cloudRows(store.db, conv)) {
        const text = page.map((row) => `${JSON.stringify(row)}\n`).join("");
        const b = Buffer.from(text, "utf8");
        plain.update(b);
        rawSize += b.length;
        rows += page.length;
        yield b;
        await yieldLoop();
      }
    }
    const compressed = Readable.from(lines()).pipe(createZstdCompress());
    async function* counted(): AsyncIterable<Buffer> {
      for await (const c of compressed as AsyncIterable<Buffer>) {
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
        if (runtime === "agy" && UUID.test(source.id)) {
          for (const home of homes) {
            for (const f of await agyFiles(home, source.id, realData)) await add(m.key, f);
          }
        }
      }
    }
    return { realData, files: [...out.values()] };
  }

  /// The derived caches of an archived conversation's Antigravity runs (`brain/<id>/.system_generated/steps`,
  /// `brain/<id>/.system_generated/logs/chunks`, `brain/<id>/scratch`, which no copy keeps either): let go once it is
  /// archived and idle, where no session of another conversation goes on with them.
  async dropDerivedCaches(anchor: string): Promise<number> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null) return 0;
    const { dataDir, profiles } = this.#d.config();
    const realData = await realpath(dataDir).catch(() => null);
    if (realData === null) return 0;
    const keys = new Set(conv.members.map((m) => m.key));
    let dropped = 0;
    for (const m of conv.members) {
      for (const source of this.#d.store.runtimeSessionSources(m.key)) {
        if (source.runtime !== "agy" || !UUID.test(source.id)) continue;
        if (this.#d.store.transcriptReferencedOutside(source.runtime, source.id, keys)) continue;
        for (const home of homesFirst(profiles, source.profile)) {
          const brain = join(agyRoot(home), "brain", source.id);
          for (const rel of AGY_DERIVED) {
            const dir = join(brain, rel);
            const st = await lstat(dir).catch(() => null);
            if (st === null || !st.isDirectory()) continue;
            const real = await realpath(dir).catch(() => null);
            if (real === null || !within(real, realData)) continue;
            await rm(dir, { recursive: true, force: true });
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
    for (const m of conv.members) {
      for (const file of await uploadsOf(m.workspace)) {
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

  async #manifest(target: Target, receipt: CloudReceipt): Promise<Manifest> {
    const kept = this.#manifests.get(receipt.manifestKey);
    if (kept !== undefined) return kept;
    const enc = await target.client.getObject(receipt.manifestKey, MANIFEST_MOST + 1024 * 1024);
    const plain = sfb1Open(target.key, this.#ctx(receipt.ws, `archive/conv/${receipt.archiveId}/manifest`), enc);
    if (sha256(plain) !== receipt.manifestSha256) throw new Error("the cloud archive's manifest is not the one sealed");
    const m = JSON.parse(plain.toString("utf8")) as Manifest;
    if (m.v !== 1 || m.conversationKey !== receipt.conversationKey || m.archiveId !== receipt.archiveId || m.transcriptsComplete !== true) {
      throw new Error("the cloud archive's manifest is not of this conversation");
    }
    this.#manifests.set(receipt.manifestKey, m);
    if (this.#manifests.size > MANIFESTS_KEPT) this.#manifests.delete(this.#manifests.keys().next().value!);
    return m;
  }

  /// The archive conversation `anchor` was let go to, on a target still configured (credentials there).
  #evictedFrom(anchor: string): { receipt: CloudReceipt; target: Target } {
    const receipts = this.#d.store.cloudReceipts(anchor).filter((r) => r.evictedAt !== null);
    const targets = this.#targets(false);
    for (const receipt of receipts) {
      const target = targets.find((t) => t.t.id === receipt.targetId);
      if (target !== undefined) return { receipt, target };
    }
    const named = receipts.map((r) => r.targetId).join(", ") || "none";
    throw new CloudArchiveUnavailable(`this conversation is kept in its cloud archive on the S3/R2 target ${named}, which is not configured on this station: add it again in the station's backup settings, with the same encryption key, to read it`);
  }

  #anchorOfThread(thread: number): string | null {
    const s = this.#d.store.threadSessions(thread)[0]?.session;
    return s === undefined ? null : this.#d.store.conversationOf(s);
  }

  /// The chats of `threads` read from their cloud archive back into the store (each conversation once).
  async chats(threads: readonly number[]): Promise<void> {
    const anchors = new Set<string>();
    for (const t of this.#d.store.cloudEvictedThreads(threads)) {
      const a = this.#anchorOfThread(t);
      if (a !== null) anchors.add(a);
    }
    for (const a of anchors) await this.#locked(a, () => this.#chatBack(a));
    // (a read asks again only for what is back: one left away would be refused again and again)
    const left = this.#d.store.cloudEvictedThreads(threads);
    if (left.length > 0) throw new CloudArchiveUnavailable(`the chat of thread ${left.join(", ")} is in a cloud archive that names it no more: show its conversation again to bring all of it back`);
  }

  /// The transcripts (and files sent) of `sessions` read back from their cloud archive.
  async transcripts(sessions: readonly string[]): Promise<void> {
    const anchors = new Set<string>();
    for (const k of sessions) if (this.#d.store.cloudEvictedSession(k)) anchors.add(this.#d.store.conversationOf(k));
    for (const a of anchors) await this.#locked(a, () => this.#transcriptsBack(a));
    const left = sessions.filter((k) => this.#d.store.cloudEvictedSession(k));
    if (left.length > 0) throw new CloudArchiveUnavailable(`the history of ${left.join(", ")} is in a cloud archive that names it no more: show its conversation again to bring all of it back`);
  }

  /// Everything of conversation `anchor` back on the disk (as it is shown again): its chat, transcripts and files.
  /// Throws `CloudArchiveUnavailable` (or the target's error) when it cannot be: nothing of it is lost, it stays in its
  /// archive and is brought back the next time.
  bringBack(anchor: string): Promise<void> {
    return this.#locked(anchor, async () => {
      if (!this.#d.store.cloudConversation(anchor).evicted) return;
      await this.#chatBack(anchor);
      await this.#transcriptsBack(anchor);
      this.#d.store.cloudBack(anchor);
    });
  }

  /// Whether any of conversation `anchor` is in its cloud archive rather than on the disk.
  evicted(anchor: string): boolean {
    return this.#d.store.cloudConversation(anchor).evicted;
  }

  async #chatBack(anchor: string): Promise<void> {
    const conv = this.#d.store.cloudConversation(anchor);
    const threads = this.#d.store.cloudEvictedThreads(conv.threads);
    if (threads.length === 0) return;
    const { receipt, target } = this.#evictedFrom(anchor);
    const m = await this.#manifest(target, receipt);
    const wanted = new Set(threads);
    const sessions = new Set(conv.members.filter((x) => x.evictedAt !== null).map((x) => x.key));
    const stream = await target.client.getObjectStream(m.chatBlob.key);
    const plain = Readable.from(sfb1OpenStream(target.key, this.#ctx(receipt.ws, `archive/conv/${receipt.archiveId}/chat`), stream)).pipe(createZstdDecompress());
    const hash = createHash("sha256");
    let batch: CloudRow[] = [];
    let rest = "";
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
    const decoder = new TextDecoder();
    for await (const piece of plain as AsyncIterable<Buffer>) {
      hash.update(piece);
      rest += decoder.decode(piece, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop()!;
      for (const line of lines) take(line);
      flush();
      await yieldLoop();
    }
    rest += decoder.decode();
    take(rest);
    if (hash.digest("hex") !== m.chatBlob.sha256) throw new Error("the cloud archive's chat is not the one sealed");
    flush();
    this.#d.store.cloudChatBack(threads);
    this.#d.store.touchCloudArchive(anchor, this.#d.now());
    log.info("copies", "a conversation's chat brought back from its cloud archive", { conversation: anchor, threads: threads.length });
  }

  async #transcriptsBack(anchor: string): Promise<void> {
    const conv = this.#d.store.cloudConversation(anchor);
    const keys = conv.members.filter((m) => m.evictedAt !== null).map((m) => m.key);
    if (keys.length === 0) return;
    const { receipt, target } = this.#evictedFrom(anchor);
    const m = await this.#manifest(target, receipt);
    const realData = await realpath(this.#d.config().dataDir);
    for (const t of m.transcripts) {
      if (!keys.includes(t.session)) continue;
      const path = join(realData, ...t.path.split("/"));
      if (isAbsolute(t.path) || t.path.split("/").includes("..") || !within(path, realData)) throw new Error(`the cloud archive names a file outside the station's data: ${t.path}`);
      if (await there(path)) continue;
      const logical = path.endsWith(".zst") ? path.slice(0, -4) : null;
      if (logical !== null && (await there(logical))) continue;
      await this.#fileBack(target, receipt.ws, t, path);
    }
    for (const a of m.attachments) {
      if (!keys.includes(a.session)) continue;
      const row = this.#d.store.getSession(a.session);
      if (row === null || a.name.includes("/") || a.name.includes("\\") || a.name === "" || a.name === "." || a.name === "..") continue;
      const path = join(row.workspace, "uploads", a.name);
      if (await there(path)) continue;
      await mkdir(dirname(path), { recursive: true });
      await this.#blobBack(target, receipt.ws, a, path);
    }
    this.#d.store.cloudTranscriptsBack(keys);
    this.#d.store.touchCloudArchive(anchor, this.#d.now());
    log.info("copies", "a conversation's transcripts brought back from its cloud archive", { conversation: anchor, sessions: keys.length });
  }

  async #fileBack(target: Target, ws: string, t: TranscriptFile, path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const part = `${path}.cloud-${randomBytes(4).toString("hex")}.part`;
    const handle = await open(part, "wx", 0o600);
    const whole = createHash("sha256");
    try {
      for (const c of t.chunks) {
        const enc = await target.client.getObject(c.key, c.rawSize + 2 * 1024 * 1024);
        const piece = await unzstd(sfb1Open(target.key, this.#ctx(ws, `archive/chunks/${c.sha256}`), enc));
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

  async #blobBack(target: Target, ws: string, a: Attachment, path: string): Promise<void> {
    const part = `${path}.cloud-${randomBytes(4).toString("hex")}.part`;
    const handle = await open(part, "wx", 0o600);
    const whole = createHash("sha256");
    try {
      for await (const piece of this.#blobStream(target, ws, a)) {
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

  async *#blobStream(target: Target, ws: string, a: Attachment): AsyncIterable<Buffer> {
    yield* sfb1OpenStream(target.key, this.#ctx(ws, `archive/blobs/${a.sha256}`), await target.client.getObjectStream(a.key));
  }

  /// A file sent in session `key`'s chat whose upload is in the cloud archive: its bytes, decrypted as they come
  /// (null: the archive holds none of that name).
  async attachment(key: string, name: string): Promise<{ size: number; body: AsyncIterable<Buffer> } | null> {
    const anchor = this.#d.store.conversationOf(key);
    if (!this.#d.store.cloudReceipts(anchor).some((r) => r.evictedAt !== null)) return null;
    const { receipt, target } = this.#evictedFrom(anchor);
    const m = await this.#manifest(target, receipt);
    const a = m.attachments.find((x) => x.session === key && x.name === name);
    if (a === undefined) return null;
    return { size: a.size, body: this.#blobStream(target, receipt.ws, a) };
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

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/// What Antigravity makes again of a conversation (replica/AGENTS.md: never in a copy).
export const AGY_DERIVED = [join(".system_generated", "steps"), join(".system_generated", "logs", "chunks"), "scratch"];
const agyRoot = (home: string) => dirname(agyConversations(home));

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

/// Every file under `dir` (none outside `realData`); a walk cut short throws, so nothing is let go half-known.
async function filesUnder(dir: string, realData: string): Promise<string[]> {
  const st = await lstat(dir).catch(() => null);
  if (st === null || !st.isDirectory()) return [];
  const real = await realpath(dir);
  if (!within(real, realData)) return [];
  const out: string[] = [];
  const walked = await walkBounded(dir, (entry) => {
    if (entry.file) out.push(entry.path);
  });
  if (walked.truncated) throw new Error(`too many files to archive under ${dir}`);
  return out;
}

/// An Antigravity conversation's files in profile home `home` (its database, its brain without what is made again,
/// its annotations), under the data directory only.
async function agyFiles(home: string, id: string, realData: string): Promise<string[]> {
  const root = agyRoot(home);
  const real = await realpath(root).catch(() => null);
  if (real === null || !within(real, realData)) return [];
  const out: string[] = [];
  for (const suffix of ["", "-wal", "-shm", "-journal"]) out.push(join(root, "conversations", `${id}.db${suffix}`));
  const brain = join(root, "brain", id);
  const derived = AGY_DERIVED.map((d) => join(brain, d));
  for (const f of await filesUnder(brain, realData)) {
    if (!derived.some((d) => f === d || f.startsWith(d + sep))) out.push(f);
  }
  const annotations = join(root, "annotations");
  for (const name of await readdir(annotations).catch(() => [] as string[])) {
    if (name.startsWith(id)) out.push(join(annotations, name));
  }
  return out;
}

/// The files sent in a session's chat that are on the disk (its workspace's `uploads/`, top level only).
async function uploadsOf(workspace: string): Promise<string[]> {
  const dir = join(workspace, "uploads");
  const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return names.filter((e) => e.isFile() && !e.name.endsWith(".part") && !e.name.startsWith(".part-")).map((e) => join(dir, e.name));
}

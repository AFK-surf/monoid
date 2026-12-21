// The places that keep a station's copies (replica/AGENTS.md), and how a copy is brought level with one: the other
// stations of its workspace, each keeping what it is sent under <data>/replicas/, without reading inside it:
//
//   <root>/<workspace>/<origin>/files/<sha256>           the attached files, shared by its generations
//   <root>/<workspace>/<origin>/<gen>/log/<batch>         a generation's batches
//   <root>/<workspace>/<origin>/<gen>/head.json           written after its batches and files, before anything goes
//
// A place keeps every generation it was given: what goes is only a generation's batches its head no longer names
// (folded into another) and files no head it holds names any more (their chat deleted).
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { type Fs, type Stat, direct } from "../drive/fs.ts";
import { BATCH, GEN, HASH, STATION, WORKSPACE, type Head, asHead, genMade, isHex64 } from "./format.ts";
import { MANIFEST_MAX_BYTES, MANIFEST_MAX_ENTRIES, type ManifestBudget, type ResolvedManifest, loadTranscriptManifest, manifestAllRefs, parseLeafManifest, parseRootManifest, readFileBounded, readStreamBounded } from "./manifest.ts";
import { isSkippableSendFileError, openVerifiedFile } from "./verified-file.ts";
import { HEAD_PATCH_MOST, applyPatch } from "./patch.ts";
import { HeadMoved } from "./head-moved.ts";
import { log } from "../ops/log.ts";

/// What a place holds of one station's copies in a workspace: each generation (its head, its batches) and the files.
export type Holding = { gen: string; head: Head | null; batches: string[] };
export type Held = { gens: Holding[]; files: string[]; hasUnverifiedHead?: boolean; unverifiedGens?: string[] };
export const nothingHeld = (): Held => ({ gens: [], files: [] });

export const DROP_FILES_PAGE = 2000;

/// The head a place last answered it holds of a generation: its digest, and its bytes where small enough to patch.
export type HeadBase = { digest: string; bytes?: Buffer };

export interface Place {
  held(ws: string, origin: string): Promise<Held>;
  /// A batch or the head of a generation (`head` optional parsed object avoids redundant JSON.parse in places like S3Place).
  put(ws: string, origin: string, gen: string, kind: "batch" | "head", name: string, bytes: Buffer, head?: Head): Promise<void>;
  /// A file, by its hash, read from `source` (a path on this station) or given whole.
  withPublication?<T>(ws: string, origin: string, run: () => Promise<T>): Promise<T>;
  putFile(ws: string, origin: string, hash: string, source: string | Buffer, role?: "attachment" | "chunk", size?: number): Promise<void>;
  drop(ws: string, origin: string, gen: string, batches: string[], files: string[], opts?: { allowCurrentGenTranscripts?: boolean }): Promise<void>;
  /// A head put that answers the digest of the head the place holds after it (undefined: it says none), sent as a patch of
  /// `base` (the head it last answered it holds) where the place takes patches (peers.ts `PeerPlace.putHead`).
  putHead?(ws: string, origin: string, gen: string, bytes: Buffer, base: HeadBase | undefined): Promise<string | undefined>;
  /// Optional post-head orphan file cleanup (e.g. S3Place after crash recovery when all heads are verified).
  pruneOrphans?(ws: string, origin: string, liveHead?: Head): Promise<void>;
  /// Optional retirement of older generations' heads/batches once `currentGen` is fully synced (e.g. S3Place),
  /// releasing `k.others` protection on deleted sessions' attachments.
  retireOldGens?(ws: string, origin: string, currentGen: string): Promise<string[]>;
  /// Whether it takes a head naming its transcripts by `transcriptManifest`, the manifest's root and leaves put before
  /// it, the chunks skipped (a keeper saying `manifest` in its `heads`; never S3, which keeps its own catalog).
  takesLight?(): boolean;
  takesManifest?(): boolean;
}

function check(ws: string, origin: string, gen?: string): void {
  if (!WORKSPACE.test(ws) || !STATION.test(origin) || (gen !== undefined && !GEN.test(gen))) throw new Error("not a copy's name");
}

const PIECE = 1 << 20;
/// The most of a held head read back to hash it (peers.ts `MOST`).
const MOST_HEAD_READ = 256 * 1024 * 1024;

async function* oneOf(bytes: Buffer): AsyncIterable<Buffer> {
  yield bytes;
}

const MAX_META_ENTRIES = 512;
const MAX_FILES_ENTRIES = 8;
const MAX_CACHED_FILE_HASHES = 500_000;

/// What a held head's manifest names (its root, leaves and chunks), asked one hash at a time: a `Set` or a `ManifestView`.
type ManifestRefs = { has(hash: string): boolean; readonly size: number };

/// A manifest leaf as read and checked once (`FolderPlace.#leaves`): its bucket, its file as it was looked at then (its
/// length and time), and its chunks.
type LeafRead = { bucket: string; bytes: number; mtimeMs: number; chunks: Map<string, number> };

/// A manifest held here, resolved with its leaves read once each (`FolderPlace.#resolveManifest`): a leaf named again by
/// a later root is looked at (there, as long) and not read again, so a head put each pass reads only the buckets that
/// changed. Its chunks as one map only when asked (`files`).
class ManifestView implements ManifestRefs {
  readonly rootHash: string;
  readonly leafHashes: string[];
  readonly #byBucket: Map<string, LeafRead>;
  readonly #parts: Set<string>;
  readonly size: number;
  #files: Record<string, number> | undefined;
  constructor(rootHash: string, leaves: [string, string, LeafRead][]) {
    this.rootHash = rootHash;
    this.leafHashes = leaves.map(([, lh]) => lh);
    this.#byBucket = new Map(leaves.map(([b, , l]) => [b, l]));
    this.#parts = new Set([rootHash, ...this.leafHashes]);
    let n = this.#parts.size;
    for (const [, , l] of leaves) n += l.chunks.size;
    this.size = n;
  }
  has(hash: string): boolean {
    return this.#parts.has(hash) || this.#byBucket.get(hash.slice(0, 2))?.chunks.has(hash) === true;
  }
  /// The root and leaves (`[...leafHashes, rootHash]` is what a sender puts before the head naming them).
  parts(): string[] {
    return [...this.leafHashes, this.rootHash];
  }
  get files(): Record<string, number> {
    if (this.#files === undefined) {
      const out: Record<string, number> = {};
      for (const l of this.#byBucket.values()) for (const [h, size] of l.chunks) out[h] = size;
      this.#files = out;
    }
    return this.#files;
  }
}

type HeadMeta = { mtimeMs: number; size: number; to: number; partial: boolean; batches: string[]; manifestRoot?: string; lastRun?: { run: string; from: number } };
type HeadFilesEntry = {
  mtimeMs: number;
  size: number;
  files: Record<string, number>;
  transcriptFiles?: Record<string, number>;
  manifestRoot?: string;
  manifestRefs?: ManifestRefs;
  count: number;
};

function countHeadFiles(head: Head, manifestRefs?: ManifestRefs): number {
  let count = 0;
  count += Object.keys(head.lightFiles ?? {}).length;
  for (const h in head.files) if (Object.hasOwn(head.files, h)) count++;
  if (head.transcriptFiles !== undefined) {
    for (const h in head.transcriptFiles) if (Object.hasOwn(head.transcriptFiles, h)) count++;
  }
  if (manifestRefs !== undefined) count += manifestRefs.size;
  return count;
}

function headFilesHas(entry: HeadFilesEntry, hash: string): boolean {
  return (
    Object.hasOwn(entry.files, hash) ||
    (entry.transcriptFiles !== undefined && Object.hasOwn(entry.transcriptFiles, hash)) ||
    (entry.manifestRefs !== undefined && entry.manifestRefs.has(hash))
  );
}

function isMissingFsError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/// Where a station keeps what other stations send it (`<data>/replicas`), on its own disk.
export class FolderPlace implements Place {
  readonly root: string;
  readonly fs: Fs;
  readonly #meta = new Map<string, HeadMeta>();
  readonly #headFiles = new Map<string, HeadFilesEntry>();
  readonly #locks = new Map<string, Promise<void>>();
  #cachedHashes = 0;
  /// Manifest leaves read and checked, by copy and hash (`ws\0origin\0hash`), the last used last (`#resolveManifest`),
  /// their chunks at most `MAX_CACHED_FILE_HASHES` in all: taken again only from that copy's file, still the one read
  /// (a file, its length and time unchanged).
  readonly #leaves = new Map<string, LeafRead>();
  #leafChunks = 0;
  constructor(root: string, fs: Fs = direct) {
    this.root = root;
    this.fs = fs;
  }

  async #withLock<T>(ws: string, origin: string, fn: () => Promise<T>): Promise<T> {
    const key = `${ws}\n${origin}`;
    const prev = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => next);
    this.#locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    }
  }

  #setMeta(key: string, meta: HeadMeta): void {
    this.#meta.delete(key);
    this.#meta.set(key, meta);
    while (this.#meta.size > MAX_META_ENTRIES) {
      const oldest = this.#meta.keys().next().value;
      if (oldest === undefined) break;
      this.#meta.delete(oldest);
    }
  }

  #deleteFiles(key: string): void {
    const old = this.#headFiles.get(key);
    if (old !== undefined) {
      this.#cachedHashes -= old.count;
      this.#headFiles.delete(key);
    }
  }

  #setFiles(key: string, entry: HeadFilesEntry): void {
    this.#deleteFiles(key);
    if (entry.count > MAX_CACHED_FILE_HASHES) return;
    while (this.#headFiles.size >= MAX_FILES_ENTRIES || this.#cachedHashes + entry.count > MAX_CACHED_FILE_HASHES) {
      const oldest = this.#headFiles.keys().next().value;
      if (oldest === undefined) break;
      this.#deleteFiles(oldest);
    }
    this.#headFiles.set(key, entry);
    this.#cachedHashes += entry.count;
  }

  #cacheHead(
    key: string,
    st: Stat,
    head: Head,
    manifestRefs?: ManifestRefs,
    cacheFiles = true,
  ): { meta: HeadMeta; files: HeadFilesEntry | null } {
    const meta: HeadMeta = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      to: head.to,
      partial: head.partial === true,
      batches: [...head.batches],
      ...(head.transcriptManifest !== undefined ? { manifestRoot: head.transcriptManifest } : {}),
      ...(head.runs.length > 0 ? { lastRun: { ...head.runs[head.runs.length - 1]! } } : {}),
    };
    this.#setMeta(key, meta);
    if (!cacheFiles) {
      this.#deleteFiles(key);
      return { meta, files: null };
    }
    const files: HeadFilesEntry = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      files: head.lightFiles ? { ...head.files, ...head.lightFiles } : head.files,
      ...(head.transcriptFiles !== undefined ? { transcriptFiles: head.transcriptFiles } : {}),
      ...(head.transcriptManifest !== undefined ? { manifestRoot: head.transcriptManifest } : {}),
      ...(manifestRefs !== undefined ? { manifestRefs } : {}),
      count: countHeadFiles(head, manifestRefs),
    };
    this.#setFiles(key, files);
    return { meta, files };
  }

  async #readBoundedPath(path: string, maxBytes: number): Promise<Buffer | null> {
    let st: Stat;
    try {
      st = await this.fs.stat(path);
    } catch (e) {
      if (isMissingFsError(e)) return null;
      throw e;
    }
    if (st.size > maxBytes) {
      throw new Error(`transcript manifest exceeds max bytes (${MANIFEST_MAX_BYTES})`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = maxBytes + 1;
    while (total < limit) {
      const want = Math.min(PIECE, limit - total);
      let res;
      try {
        res = await this.fs.read(path, total, want);
      } catch (e) {
        if (isMissingFsError(e)) return null;
        throw e;
      }
      if (res.bytes.length === 0) break;
      total += res.bytes.length;
      if (total > maxBytes) {
        throw new Error(`transcript manifest exceeds max bytes (${MANIFEST_MAX_BYTES})`);
      }
      chunks.push(res.bytes);
      if (total >= res.size) break;
    }
    return chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  }

  async #readManifestObject(ws: string, origin: string, hash: string, maxBytes: number): Promise<Buffer | null> {
    return this.#readBoundedPath(join(this.dir(ws, origin), "files", hash), maxBytes);
  }

  async #resolveHeadManifest(ws: string, origin: string, head: Head): Promise<ManifestView | null> {
    if (head.transcriptManifest === undefined) return null;
    return this.#resolveManifest(ws, origin, head.transcriptManifest);
  }

  /// The manifest `rootHash` held of `origin`'s copy, checked whole as `loadTranscriptManifest` checks it (its root and
  /// every leaf there, each hashing to its name, canonical, of its bucket, within the bounds), each leaf read only the
  /// first time it is named (`#leaves`): one read before is looked at, there and as long, its checked chunks taken again.
  async #resolveManifest(ws: string, origin: string, rootHash: string): Promise<ManifestView> {
    const budget: ManifestBudget = { bytes: 0, entries: 0 };
    const rootBytes = await this.#readManifestObject(ws, origin, rootHash, MANIFEST_MAX_BYTES);
    if (rootBytes === null) throw new Error(`transcript manifest root ${rootHash} is missing`);
    const root = parseRootManifest(rootBytes, rootHash, budget);
    const leaves: [string, string, LeafRead][] = [];
    const filesDir = join(this.dir(ws, origin), "files");
    for (const bucket of Object.keys(root.buckets).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const lh = root.buckets[bucket]!;
      const remaining = MANIFEST_MAX_BYTES - budget.bytes;
      if (remaining <= 0) throw new Error(`transcript manifest exceeds max bytes (${MANIFEST_MAX_BYTES})`);
      const key = `${ws}\0${origin}\0${lh}`;
      let st: Stat | null = null;
      try {
        st = await this.fs.stat(join(filesDir, lh));
      } catch (e) {
        if (!isMissingFsError(e)) throw e;
      }
      if (st === null) throw new Error(`transcript manifest leaf ${lh} (bucket ${bucket}) is missing`);
      const known = this.#leaves.get(key);
      if (known !== undefined && known.bucket === bucket && st.file && st.size === known.bytes && st.mtimeMs === known.mtimeMs) {
        budget.bytes += known.bytes;
        budget.entries += known.chunks.size;
        if (budget.bytes > MANIFEST_MAX_BYTES) throw new Error(`transcript manifest exceeds max bytes (${MANIFEST_MAX_BYTES})`);
        if (budget.entries > MANIFEST_MAX_ENTRIES) throw new Error(`transcript manifest exceeds max entries (${MANIFEST_MAX_ENTRIES})`);
        this.#leaves.delete(key);
        this.#leaves.set(key, known);
        leaves.push([bucket, lh, known]);
        continue;
      }
      const leafBytes = await this.#readManifestObject(ws, origin, lh, remaining);
      if (leafBytes === null) throw new Error(`transcript manifest leaf ${lh} (bucket ${bucket}) is missing`);
      const leaf = parseLeafManifest(leafBytes, lh, bucket, budget);
      // (kept as the file was looked at before it was read: one changed between them is read again next time)
      const read: LeafRead = { bucket, bytes: leafBytes.length, mtimeMs: st.size === leafBytes.length ? st.mtimeMs : -1, chunks: new Map(Object.entries(leaf.files)) };
      this.#keepLeaf(key, read);
      leaves.push([bucket, lh, read]);
    }
    return new ManifestView(rootHash, leaves);
  }

  #keepLeaf(key: string, read: LeafRead): void {
    const old = this.#leaves.get(key);
    if (old !== undefined) {
      this.#leafChunks -= old.chunks.size;
      this.#leaves.delete(key);
    }
    this.#leaves.set(key, read);
    this.#leafChunks += read.chunks.size;
    while (this.#leafChunks > MAX_CACHED_FILE_HASHES) {
      const oldest = this.#leaves.keys().next().value;
      if (oldest === undefined) break;
      this.#leafChunks -= this.#leaves.get(oldest)!.chunks.size;
      this.#leaves.delete(oldest);
    }
  }

  dir(ws: string, origin: string): string {
    return join(this.root, ws, origin);
  }

  #exists(path: string): Promise<boolean> {
    return this.fs.stat(path).then(() => true, () => false);
  }

  #list(dir: string): Promise<string[]> {
    return this.fs.names(dir).catch(() => [] as string[]);
  }

  async #listStrict(dir: string): Promise<string[]> {
    try {
      return await this.fs.names(dir);
    } catch (e) {
      if (isMissingFsError(e)) return [];
      throw e;
    }
  }

  /// Written beside and renamed into place, synced: whole or not at all.
  async #whole(path: string, bytes: AsyncIterable<Buffer>, verify?: { sha256?: string; sha256Prefix?: string }): Promise<Stat> {
    await this.fs.mkdir(dirname(path), true);
    const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    const hasher = verify !== undefined ? createHash("sha256") : null;
    let at = 0;
    let st: Stat;
    try {
      for await (const piece of bytes) {
        hasher?.update(piece);
        await this.fs.write(tmp, { create: at === 0, offset: at, data: piece });
        at += piece.length;
      }
      if (hasher !== null) {
        const actual = hasher.digest("hex");
        if (verify?.sha256 !== undefined && actual !== verify.sha256) {
          throw new Error(`refusing to store CAS object with sha256 mismatch: expected ${verify.sha256}, got ${actual}`);
        }
        if (verify?.sha256Prefix !== undefined && !actual.startsWith(verify.sha256Prefix)) {
          throw new Error(`refusing to store batch with sha256 prefix mismatch: expected ${verify.sha256Prefix}, got ${actual.slice(0, 8)}`);
        }
      }
      if (at === 0) await this.fs.write(tmp, { create: true, offset: 0, data: Buffer.alloc(0) });
      await this.fs.write(tmp, { create: false, offset: at, data: Buffer.alloc(0), truncate: at, sync: true });
      st = await this.fs.stat(tmp);
      await this.fs.rename(tmp, path);
    } catch (e) {
      await this.fs.unlink(tmp).catch(() => {});
      throw e;
    }
    return st;
  }

  async #head(path: string): Promise<Head | null> {
    try {
      return asHead(JSON.parse((await this.fs.readAll(path)).toString("utf8")));
    } catch {
      return null;
    }
  }

  async #readHeadStrict(path: string, ws: string, origin: string, gen: string): Promise<Head> {
    const raw = await this.fs.readAll(path);
    let parsed: Head | null = null;
    try {
      parsed = asHead(JSON.parse(raw.toString("utf8")));
    } catch {
      parsed = null;
    }
    if (parsed === null || parsed.gen !== gen || parsed.origin !== origin || parsed.workspace !== ws) {
      throw new Error(`corrupted head.json for ${ws}/${origin}/${gen}`);
    }
    return parsed;
  }

  async #headMetaStrict(ws: string, origin: string, gen: string): Promise<{ meta: HeadMeta; head?: Head } | null> {
    const key = `${ws}\n${origin}\n${gen}`;
    const path = join(this.dir(ws, origin), gen, "head.json");
    let st: Stat;
    try {
      st = await this.fs.stat(path);
    } catch (e) {
      if (!isMissingFsError(e)) throw e;
      this.#meta.delete(key);
      this.#deleteFiles(key);
      return null;
    }
    const cached = this.#meta.get(key);
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      // (a head naming a manifest: kept only while the manifest is still whole here, looked at again as leaves read once)
      if (cached.manifestRoot !== undefined) {
        try {
          await this.#resolveManifest(ws, origin, cached.manifestRoot);
        } catch (e) {
          this.#meta.delete(key);
          this.#deleteFiles(key);
          throw e;
        }
      }
      this.#meta.delete(key);
      this.#meta.set(key, cached);
      return { meta: cached };
    }
    let head: Head;
    try {
      head = await this.#readHeadStrict(path, ws, origin, gen);
    } catch (e) {
      this.#meta.delete(key);
      this.#deleteFiles(key);
      throw e;
    }
    let manifestRefs: ManifestRefs | undefined;
    if (head.transcriptManifest !== undefined) {
      try {
        const resolved = await this.#resolveHeadManifest(ws, origin, head);
        if (resolved === null) {
          this.#meta.delete(key);
          this.#deleteFiles(key);
          throw new Error(`transcript manifest root ${head.transcriptManifest} could not be resolved`);
        }
        manifestRefs = resolved;
      } catch (e) {
        this.#meta.delete(key);
        this.#deleteFiles(key);
        throw e;
      }
    }
    return { meta: this.#cacheHead(key, st, head, manifestRefs, true).meta, head };
  }

  async #headMeta(ws: string, origin: string, gen: string, strict = false): Promise<HeadMeta | null> {
    if (strict) return (await this.#headMetaStrict(ws, origin, gen))?.meta ?? null;
    const key = `${ws}\n${origin}\n${gen}`;
    const path = join(this.dir(ws, origin), gen, "head.json");
    let st: Stat;
    try {
      st = await this.fs.stat(path);
    } catch {
      this.#meta.delete(key);
      this.#deleteFiles(key);
      return null;
    }
    const cached = this.#meta.get(key);
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      this.#meta.delete(key);
      this.#meta.set(key, cached);
      return cached;
    }
    const head = await this.#head(path);
    if (head === null) {
      this.#meta.delete(key);
      this.#deleteFiles(key);
      return null;
    }
    let manifestRefs: ManifestRefs | undefined;
    let cacheFiles = true;
    if (head.transcriptManifest !== undefined) {
      try {
        const resolved = await this.#resolveHeadManifest(ws, origin, head);
        if (resolved === null) cacheFiles = false;
        else manifestRefs = resolved;
      } catch {
        cacheFiles = false;
      }
    }
    return this.#cacheHead(key, st, head, manifestRefs, cacheFiles).meta;
  }

  async #headFilesOfStrict(ws: string, origin: string, gen: string): Promise<HeadFilesEntry | null> {
    const key = `${ws}\n${origin}\n${gen}`;
    const path = join(this.dir(ws, origin), gen, "head.json");
    let st: Stat;
    try {
      st = await this.fs.stat(path);
    } catch (e) {
      if (!isMissingFsError(e)) throw e;
      this.#meta.delete(key);
      this.#deleteFiles(key);
      return null;
    }
    const cached = this.#headFiles.get(key);
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.manifestRoot === undefined) {
      this.#headFiles.delete(key);
      this.#headFiles.set(key, cached);
      return cached;
    }
    const head = await this.#head(path);
    if (head === null || head.gen !== gen || head.origin !== origin || head.workspace !== ws) {
      this.#meta.delete(key);
      this.#deleteFiles(key);
      throw new Error(`corrupted head.json for ${ws}/${origin}/${gen}`);
    }
    let manifestRefs: ManifestRefs | undefined;
    if (head.transcriptManifest !== undefined) {
      try {
        const resolved = await this.#resolveHeadManifest(ws, origin, head);
        if (resolved !== null) manifestRefs = resolved;
      } catch (e) {
        this.#deleteFiles(key);
        throw e;
      }
    }
    return this.#cacheHead(key, st, head, manifestRefs, true).files!;
  }

  async held(ws: string, origin: string): Promise<Held> {
    check(ws, origin);
    const dir = this.dir(ws, origin);
    const gens: Holding[] = [];
    for (const gen of await this.#list(dir)) {
      if (!GEN.test(gen)) continue;
      gens.push({ gen, head: await this.#head(join(dir, gen, "head.json")), batches: (await this.#list(join(dir, gen, "log"))).filter((b) => BATCH.test(b)).sort() });
    }
    gens.sort((a, b) => genMade(a.gen) - genMade(b.gen) || (a.gen < b.gen ? -1 : 1));
    return { gens, files: (await this.#list(join(dir, "files"))).filter(isHex64) };
  }

  /// Strict inventory for source-side handover: propagates `EACCES`/`EIO` from directory listing instead of returning
  /// empty, and marks `hasUnverifiedHead: true` if any generation's `head.json` exists but fails to read or parse.
  async heldStrict(ws: string, origin: string): Promise<Held> {
    check(ws, origin);
    const dir = this.dir(ws, origin);
    const gens: Holding[] = [];
    const unverifiedGens: string[] = [];
    for (const gen of await this.#listStrict(dir)) {
      if (!GEN.test(gen)) continue;
      const headPath = join(dir, gen, "head.json");
      let head: Head | null = null;
      let raw: Buffer | null = null;
      try {
        raw = await this.fs.readAll(headPath);
      } catch (e) {
        if (!isMissingFsError(e)) {
          unverifiedGens.push(gen);
        }
      }
      if (raw !== null) {
        try {
          const parsed = asHead(JSON.parse(raw.toString("utf8")));
          if (parsed !== null && parsed.gen === gen && parsed.origin === origin && parsed.workspace === ws) {
            head = parsed;
          } else {
            unverifiedGens.push(gen);
          }
        } catch {
          unverifiedGens.push(gen);
        }
      }
      const batches = (await this.#listStrict(join(dir, gen, "log"))).filter((b) => BATCH.test(b)).sort();
      gens.push({ gen, head, batches });
    }
    gens.sort((a, b) => genMade(a.gen) - genMade(b.gen) || (a.gen < b.gen ? -1 : 1));
    const files = (await this.#listStrict(join(dir, "files"))).filter(isHex64);
    return {
      gens,
      files,
      ...(unverifiedGens.length > 0 ? { hasUnverifiedHead: true, unverifiedGens } : {}),
    };
  }

  async put(ws: string, origin: string, gen: string, kind: "batch" | "head", name: string, bytes: Buffer): Promise<void> {
    check(ws, origin, gen);
    const dir = join(this.dir(ws, origin), gen);
    if (kind === "batch") {
      if (!BATCH.test(name)) throw new Error("not a batch's name");
      // (a batch is never written over: what it holds is what its name says)
      if (await this.#exists(join(dir, "log", name))) return;
      await this.#whole(join(dir, "log", name), oneOf(bytes));
    } else {
      await this.putWholeHead(ws, origin, gen, bytes);
    }
  }

  /// A whole head put: checked against what is held (never back, same-`to` rules), written verbatim; given `base`, only
  /// onto the head held that hashes to it (`head base mismatch` else: its sender's levelling starts again from what is
  /// held, where another run's head is found `behind`). Answers the SHA-256 of the `head.json` bytes held after it (that
  /// of `bytes` where they were written, of the head kept where not).
  async putWholeHead(ws: string, origin: string, gen: string, bytes: Buffer, base?: string): Promise<string> {
    check(ws, origin, gen);
    return this.#withLock(ws, origin, async () => {
      if (base !== undefined) await this.#heldIs(ws, origin, gen, base, MOST_HEAD_READ);
      return this.#putHeadLocked(ws, origin, gen, bytes);
    });
  }

  async #heldIs(ws: string, origin: string, gen: string, base: string, most: number): Promise<Buffer> {
    const held = await this.#readBoundedPath(join(this.dir(ws, origin), gen, "head.json"), most).catch(() => null);
    if (held === null || createHash("sha256").update(held).digest("hex") !== base) throw new Error("head base mismatch");
    return held;
  }

  /// A head sent as a patch of the head held (patch.ts): applied to the `head.json` bytes held now, which must hash to
  /// `base`, giving bytes that must hash to `target`, then put as a whole head, all under the copy's lock.
  async putHeadPatch(ws: string, origin: string, gen: string, base: string, target: string, size: number, patch: Buffer): Promise<string> {
    check(ws, origin, gen);
    return this.#withLock(ws, origin, async () => {
      const bytes = applyPatch(await this.#heldIs(ws, origin, gen, base, HEAD_PATCH_MOST), patch, size);
      if (createHash("sha256").update(bytes).digest("hex") !== target) throw new Error("head patch does not apply: target");
      return this.#putHeadLocked(ws, origin, gen, bytes);
    });
  }

  async #digestOf(dir: string): Promise<string> {
    const held = await this.#readBoundedPath(join(dir, "head.json"), MOST_HEAD_READ);
    return createHash("sha256").update(held ?? Buffer.alloc(0)).digest("hex");
  }

  async #putHeadLocked(ws: string, origin: string, gen: string, bytes: Buffer): Promise<string> {
    const dir = join(this.dir(ws, origin), gen);
    const head = asHead(JSON.parse(bytes.toString("utf8")));
    if (head === null || head.gen !== gen || head.origin !== origin || head.workspace !== ws) throw new Error("not a head of this copy");
    if (head.partial === true && head.transcriptManifest !== undefined) {
      throw new Error("partial head must not reference transcriptManifest");
    }
    // A head never goes back: one strictly older than what is held is ignored; same-to heads are checked
    // symmetrically below after validating incoming batches/manifest so conflicts throw explicitly.
    // Strict mode: only ENOENT returns null; stat/readAll I/O errors, corrupted JSON, or corrupt manifests abort.
    const wasInfo = await this.#headMetaStrict(ws, origin, gen);
    const was = wasInfo?.meta ?? null;
    if (was !== null && was.to > head.to) return await this.#digestOf(dir);
    // (a head goes on only from one of its own runs: one held of a run it does not know, handed here by another keeper,
    // is never written over; its sender, told so, finds itself `behind` from what is held and begins a generation)
    if (was !== null && was.to < head.to) {
      // (`behind` reads only the held head's `to` and last run, which its cached meta keeps)
      const existing = wasInfo?.head ?? (was.lastRun !== undefined
        ? ({ origin, gen, to: was.to, runs: [was.lastRun] } as Head)
        : await this.#readHeadStrict(join(dir, "head.json"), ws, origin, gen));
      if (behind(head, { gens: [{ gen, head: existing, batches: [] }], files: [] })) throw new Error("head base mismatch: the head held is of another run");
    }
    for (const b of head.batches) if (!(await this.#exists(join(dir, "log", b)))) throw new Error(`batch ${b} is not here yet`);
    // A manifest is taken only whole here (its root and every leaf, checked); the chunks it names need not be: a keeper
    // skips transcripts, as a head naming them inline names chunks it does not hold (replica/AGENTS.md).
    let resolvedIncoming: ManifestView | undefined;
    let manifestRefs: ManifestRefs | undefined;
    if (head.transcriptManifest !== undefined) {
      const resolved = await this.#resolveHeadManifest(ws, origin, head);
      if (resolved === null) throw new Error("transcript manifest could not be resolved");
      resolvedIncoming = resolved;
      manifestRefs = resolved;
    }
    if (was !== null && was.to === head.to) {
      // Under #withLock, reuse the head already read on cache miss (avoiding redundant readAll) or read strictly.
      const existing = wasInfo?.head ?? await this.#readHeadStrict(join(dir, "head.json"), ws, origin, gen);
      let existingTf: Record<string, number>;
      if (existing.transcriptManifest !== undefined) {
        let resolvedExisting: ManifestView | null;
        try {
          resolvedExisting = await this.#resolveHeadManifest(ws, origin, existing);
        } catch {
          throw new Error("head conflict: existing same-to head manifest unreadable");
        }
        if (resolvedExisting === null) {
          throw new Error("head conflict: existing same-to head manifest unreadable");
        }
        existingTf = { ...(existing.transcriptFiles ?? {}), ...resolvedExisting.files };
      } else {
        existingTf = existing.transcriptFiles ?? {};
      }
      const incomingTf = resolvedIncoming !== undefined
        ? { ...(head.transcriptFiles ?? {}), ...resolvedIncoming.files }
        : (head.transcriptFiles ?? {});
      const sameCore = sameBatches(head.batches, existing.batches) && sameFileMap(head.files, existing.files);
      if (!was.partial) {
        // Existing full head at same `to`: never overwrite disk. Succeed idempotently ONLY if existing
        // already covers incoming (replay, made-only bump, or subset partial); throw on conflict.
        if (sameCore && isSubsetFileMap(incomingTf, existingTf)) return await this.#digestOf(dir);
        throw new Error("head conflict: existing same-to full head does not cover incoming head");
      }
      // Existing partial head at same `to`: only allow upgrade/replacement when incoming strictly covers
      // existing (`incomingTf ⊇ existingTf`); throw explicit conflict otherwise.
      if (!sameCore || !isSubsetFileMap(existingTf, incomingTf)) {
        throw new Error("head conflict: incoming head does not cover existing same-to partial head");
      }
    }
    const st = await this.#whole(join(dir, "head.json"), oneOf(bytes));
    this.#cacheHead(`${ws}\n${origin}\n${gen}`, st, head, manifestRefs);
    return createHash("sha256").update(bytes).digest("hex");
  }

  async putFile(ws: string, origin: string, hash: string, source: string | Buffer): Promise<void> {
    check(ws, origin);
    if (!HASH.test(hash)) throw new Error("not a file's hash");
    const destPath = join(this.dir(ws, origin), "files", hash);
    if (await this.#exists(destPath)) return;
    if (Buffer.isBuffer(source)) {
      await this.#whole(destPath, oneOf(source));
      return;
    }
    const vf = await openVerifiedFile(source, hash);
    try {
      await this.#whole(destPath, vf.stream(), { sha256: hash });
    } finally {
      await vf.close();
    }
  }

  /// Takes a file sent as it comes (verifies SHA-256 before publishing into CAS).
  async putFileFrom(ws: string, origin: string, hash: string, bytes: AsyncIterable<Buffer>): Promise<void> {
    check(ws, origin);
    if (!HASH.test(hash)) throw new Error("not a file's hash");
    const path = join(this.dir(ws, origin), "files", hash);
    if (await this.#exists(path)) {
      for await (const _ of bytes) void _;
      return;
    }
    await this.#whole(path, bytes, { sha256: hash });
  }

  /// `allowCurrentGenTranscripts`: the transcripts generation `gen`'s own head names keep nothing (a keeper keeps the
  /// chats alone, copies.ts `#level`), as `S3Place.drop`; other generations' and its manifest's root and leaves still do.
  async drop(ws: string, origin: string, gen: string, batches: string[], files: string[], opts?: { allowCurrentGenTranscripts?: boolean }): Promise<void> {
    check(ws, origin, gen);
    await this.#withLock(ws, origin, async () => {
      const dir = this.dir(ws, origin);
      const meta = await this.#headMeta(ws, origin, gen, true);
      for (const b of batches) if (BATCH.test(b) && !(meta?.batches ?? []).includes(b)) await this.fs.unlink(join(dir, gen, "log", b)).catch(() => {});
      if (files.length === 0) return;
      // (a file stays while any generation held names it; fail-closed if any head or manifest is corrupted)
      const liveGens = new Set<string>();
      const entries: HeadFilesEntry[] = [];
      const currentGoes = opts?.allowCurrentGenTranscripts === true;
      for (const g of await this.#listStrict(dir)) {
        if (!GEN.test(g)) continue;
        liveGens.add(g);
        const e = await this.#headFilesOfStrict(ws, origin, g);
        if (e === null) continue;
        // (a manifest's chunks are not told from its root and leaves here: such a head keeps them all)
        entries.push(currentGoes && g === gen && e.manifestRefs === undefined ? { ...e, transcriptFiles: undefined } : e);
      }
      const prefix = `${ws}\n${origin}\n`;
      for (const key of this.#meta.keys()) {
        if (key.startsWith(prefix) && !liveGens.has(key.slice(prefix.length))) this.#meta.delete(key);
      }
      for (const key of this.#headFiles.keys()) {
        if (key.startsWith(prefix) && !liveGens.has(key.slice(prefix.length))) this.#deleteFiles(key);
      }
      for (const f of files) {
        if (!HASH.test(f)) continue;
        let referenced = false;
        for (const e of entries) {
          if (headFilesHas(e, f)) {
            referenced = true;
            break;
          }
        }
        if (!referenced) await this.fs.unlink(join(dir, "files", f)).catch(() => {});
      }
    });
  }

  #resolvePath(ws: string, origin: string, gen: string | null, name: string): string | null {
    check(ws, origin, gen ?? undefined);
    return gen === null
      ? (HASH.test(name) ? join(this.dir(ws, origin), "files", name) : null)
      : name === "head.json"
        ? join(this.dir(ws, origin), gen, "head.json")
        : BATCH.test(name)
          ? join(this.dir(ws, origin), gen, "log", name)
          : null;
  }

  /// Where a batch, a head or a file held here is, by its name; null where it is not (propagates non-ENOENT errors like EACCES/EIO).
  async pathOf(ws: string, origin: string, gen: string | null, name: string): Promise<string | null> {
    const path = this.#resolvePath(ws, origin, gen, name);
    if (path === null) return null;
    try {
      await this.fs.stat(path);
      return path;
    } catch (e) {
      if (isMissingFsError(e)) return null;
      throw e;
    }
  }

  /// A batch, a head or a file held here, whole; null where it is not (propagates non-ENOENT errors like EACCES/EIO).
  async read(ws: string, origin: string, gen: string | null, name: string): Promise<Buffer | null> {
    const path = this.#resolvePath(ws, origin, gen, name);
    if (path === null) return null;
    try {
      return await this.fs.readAll(path);
    } catch (e) {
      if (isMissingFsError(e)) return null;
      throw e;
    }
  }

  /// A batch, a head or a file held here, bounded to `maxBytes`; null where it is not (propagates non-ENOENT errors).
  async readBounded(ws: string, origin: string, gen: string | null, name: string, maxBytes: number): Promise<Buffer | null> {
    const path = this.#resolvePath(ws, origin, gen, name);
    return path === null ? null : this.#readBoundedPath(path, maxBytes);
  }

  /// A batch, a head or a file held here, a piece at a time (preserves original fs error codes like EACCES/EIO).
  async *stream(ws: string, origin: string, gen: string | null, name: string): AsyncIterable<Buffer> {
    const path = this.#resolvePath(ws, origin, gen, name);
    if (path === null) throw Object.assign(new Error(`ENOENT: ${name} is not there`), { code: "ENOENT" });
    for (let at = 0; ; ) {
      const { bytes, size } = await this.fs.read(path, at, PIECE);
      if (bytes.length > 0) yield bytes;
      at += bytes.length;
      if (bytes.length === 0 || at >= size) return;
    }
  }

  /// Every station whose copies are held here in `ws`, with each generation's head.
  async origins(ws: string): Promise<{ origin: string; heads: Head[] }[]> {
    if (!WORKSPACE.test(ws)) return [];
    const out: { origin: string; heads: Head[] }[] = [];
    for (const origin of await this.#list(join(this.root, ws))) {
      if (!STATION.test(origin)) continue;
      const heads = (await this.held(ws, origin)).gens.flatMap((g) => (g.head === null ? [] : [g.head]));
      if (heads.length > 0) out.push({ origin, heads });
    }
    return out;
  }

  /// Drops cached head metadata for a workspace, or for one origin station in it.
  forget(ws: string, origin?: string): void {
    const prefix = origin === undefined ? `${ws}\n` : `${ws}\n${origin}\n`;
    for (const key of this.#meta.keys()) {
      if (key.startsWith(prefix)) this.#meta.delete(key);
    }
    for (const key of this.#headFiles.keys()) {
      if (key.startsWith(prefix)) this.#deleteFiles(key);
    }
    const leafPrefix = origin === undefined ? `${ws}\0` : `${ws}\0${origin}\0`;
    for (const [key, l] of this.#leaves) {
      if (!key.startsWith(leafPrefix)) continue;
      this.#leafChunks -= l.chunks.size;
      this.#leaves.delete(key);
    }
  }

  /// It takes heads naming their transcripts by manifest (peers.ts `REPLICA_HEADS` `manifest`).
  takesManifest(): boolean {
    return true;
  }

  /// All it holds of a workspace (a station that left it), or of one station's copies there, let go.
  async remove(ws: string, origin?: string): Promise<void> {
    await this.fs.remove(origin === undefined ? join(this.root, ws) : this.dir(ws, origin)).catch(() => {});
    this.forget(ws, origin);
  }
}

/// The generation of this station's own copy being brought to a place: its head, its batches' bytes, where its files
/// are now.
export type Own = {
  head: Head;
  batch(name: string): Promise<Buffer>;
  sources(hashes: string[]): Promise<Map<string, string>>;
  /// Resolves a local compact `head.transcriptManifest` into its validated `chunkHash -> compSize` map.
  loadTranscriptFiles?(): Promise<Record<string, number>>;
  /// Where a manifest's root or leaf is on this station (`<replica>/manifests/<hash>`), to put to a place taking heads
  /// that name it (`Place.takesManifest`).
  manifestPath?(hash: string): string;
};

/// What a place holds of this station's generation, as this station last left it there (it alone writes that
/// generation there): the batches, the files, the files the place's other generations name, how far its head went. Kept
/// between levellings, so that one after a batch sends that batch and the head alone; the place is asked what it holds
/// only as this station starts, as the place comes back, after a failure and on a handover.
export type Known = {
  gen: string;
  batches: Set<string>;
  files: Set<string>;
  others: Set<string>;
  /// True when the target holds at least one generation other than `gen` (including text-only gens with no files).
  hasOlderGens?: boolean;
  hasUnverifiedHead?: boolean;
  unverifiedGens?: Set<string>;
  to: number;
  made: number;
  /// All file/manifest hashes referenced by a preserved same-to superset full head on the target, preventing `oldFiles`
  /// drop from reclaiming them on this or subsequent same-to `level()` calls.
  keptTargetFiles?: Set<string>;
  /// The preserved same-to superset full head on the target, passed to `pruneOrphans` so orphan reconciliation matches
  /// the live remote head.
  keptTargetHead?: Head;
  /// The head the place last answered it holds of this generation (its digest, and its bytes where small enough to
  /// patch): the next head is put only onto it. Gone with the rest of `Known` on any failure.
  head?: HeadBase;
  /// Confirmed manifest cache keyed by `(gen, strategy, rootHash)` to avoid re-expanding unchanged manifests.
  manifest?: {
    gen: string;
    strategy: "with-transcripts" | "no-transcripts";
    rootHash: string;
    /// Its chunks' names, where they were read (a keeper taking the head naming the manifest asks for none).
    transcriptFiles?: Record<string, number>;
    tfCount: number;
    complete: boolean;
    /// Its leaves then its root (`compactParts`), where read to be put beside a head naming it.
    parts?: string[];
  };
};

/// What bringing a place level found: `behind` where the place holds what this station's own copy does not (this
/// station's data was rolled back: a new generation is begun, and the place keeps both), else how far the place goes
/// now, the files that could not be sent (not on this station any more), and what it holds now.
export type Levelled = { behind: true } | { behind: false; to: number; missing: number; known: Known };

/// Whether what `place` holds of a generation was written by runs this station's own head does not account for.
export function behind(own: Head, held: Held): boolean {
  for (const g of held.gens) {
    const h = g.head;
    if (h === null || h.origin !== own.origin) continue;
    if (g.gen !== own.gen) {
      // (a generation begun after this station's own: written by this station before it was rolled back)
      if (genMade(g.gen) > genMade(own.gen)) return true;
      continue;
    }
    const last = h.runs[h.runs.length - 1];
    if (last === undefined) continue;
    const i = own.runs.findIndex((r) => r.run === last.run);
    if (i < 0) {
      // (a run this station does not know: one rolled back, unless it is one so far back that its head let it go)
      if (h.to > 0 && !(own.runs.length > 0 && h.to < own.runs[0]!.from)) return true;
      continue;
    }
    const end = i + 1 < own.runs.length ? own.runs[i + 1]!.from - 1 : own.to;
    if (h.to > end) return true;
  }
  return false;
}

/// `head` naming only the transcripts `held` (`partial`): what a place holds once the chats are sent and before the
/// transcripts are, a whole copy for a restorer as far as it goes. Always inline (never points at an unverified manifest).
function partialHead(head: Head, held: Set<string>, resolvedTf?: Record<string, number>): Head {
  const transcriptFiles: Record<string, number> = {};
  const tf = resolvedTf ?? head.transcriptFiles;
  if (tf !== undefined) {
    for (const h in tf) {
      if (Object.hasOwn(tf, h) && (held.has(h) || Object.hasOwn(head.files, h))) transcriptFiles[h] = tf[h]!;
    }
  }
  const { transcriptManifest: _, ...rest } = head;
  return { ...rest, transcriptFiles, partial: true };
}

/// Puts a head to `place` and keeps what it answers it holds: as a patch of what it last held where it can (`Known.head`).
/// A place answering it holds other bytes than these is not where this station thought: thrown as `HeadMoved` before
/// anything moves on or is dropped, so the next levelling starts from what it holds.
async function putHeadTo(place: Place, ws: string, origin: string, gen: string, head: Head, k: Known): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(head));
  if (place.putHead === undefined) {
    await place.put(ws, origin, gen, "head", "head.json", bytes, head);
    return;
  }
  const base = k.head;
  k.head = undefined;
  const digest = await place.putHead(ws, origin, gen, bytes, base);
  if (digest === undefined) return;
  if (digest !== createHash("sha256").update(bytes).digest("hex")) throw new HeadMoved("the place holds another head than the one put");
  k.head = bytes.length <= HEAD_PATCH_MOST ? { digest, bytes } : { digest };
}

// Transcript chunks are asked for this many at a time (4 MiB each), well under the exporter's 64 MiB chunk cache,
// so a first upload of every chunk never makes them all again on disk at once.
export const CHUNK_SOURCE_BATCH = 8;
// Local attachments are asked for this many at a time: thousands in one `sources` ask hold the exporter's pipe for
// seconds, and every pass waits behind it.
export const LOCAL_SOURCE_BATCH = 32;

const isEnoent = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === "ENOENT" || (e instanceof Error && e.message.startsWith("ENOENT:"));

/// Brings `place` level with this station's own copy of `ws`: its batches and the chats' files first, a partial head
/// while transcripts are lacking (`partialHead`), the transcripts, its head, then what is not named any more goes.
/// `known`: what the place held after it was levelled last (null: asked of it now). `onPartial`: told as the partial
/// head is put, how far it goes and at most how many transcripts are still to send (those lacking but the ones found
/// missing so far: later batches are not asked for ahead, which would make the whole chunk cache again). `onProgress`: told what the place holds as it
/// is known and after each batch or file sent, with how many this call sent, so a caller can go on from there when a
/// later step fails.
export async function level(
  place: Place,
  ws: string,
  own: Own,
  known: Known | null = null,
  opts: {
    tier?: "chat" | "full";
    includeAttachments?: boolean;
    includeTranscripts?: boolean;
    /// Explicitly retire older generations on S3 once current gen is fully synced (set after privacy deletion).
    retireOlderGens?: boolean;
    onPartial?: (to: number, lacking: number) => void;
    onProgress?: (known: Known, uploaded: number) => void;
    dropFilesPage?: number;
    onPruneError?: (err: unknown) => void;
  } = {},
): Promise<Levelled> {
  const run = () => publish(place,ws,own,known,opts);
  return place.withPublication ? place.withPublication(ws,own.head.origin,run) : run();
}

async function publish(place: Place, ws: string, own: Own, known: Known | null, opts: NonNullable<Parameters<typeof level>[4]>): Promise<Levelled> {
  const chat = opts.tier === "chat";
  const originals = !chat && opts.includeAttachments !== false;
  const includeTranscripts = !chat && opts.includeTranscripts !== false;
  const retireOlderGens = opts.retireOlderGens === true;
  const strategy = includeTranscripts ? "with-transcripts" : "no-transcripts";
  const origin = own.head.origin;
  let k = known;
  let initialHoldingHead: Head | null = null;
  let initialReadPlace: ReadPlaceObject | undefined;
  if (k === null || k.gen !== own.head.gen) {
    const held = await place.held(ws, origin);
    if (behind(own.head, held)) return { behind: true };
    const holding = held.gens.find((g) => g.gen === own.head.gen);
    initialHoldingHead = holding?.head ?? null;
    const others = new Set<string>();
    const unverifiedGens = new Set<string>(held.unverifiedGens ?? []);
    let hasUnverifiedHead = held.hasUnverifiedHead === true || unverifiedGens.size > 0;
    const readPlace = placeObjectReader(place, ws, origin);
    initialReadPlace = readPlace;
    for (const g of held.gens) {
      if (g.gen === own.head.gen) continue;
      if (g.head === null) {
        hasUnverifiedHead = true;
        unverifiedGens.add(g.gen);
        continue;
      }
      for (const h of Object.keys(g.head.lightFiles ?? {})) others.add(h);
      for (const h in g.head.files) if (Object.hasOwn(g.head.files, h)) others.add(h);
      if (g.head.transcriptFiles !== undefined) {
        for (const h in g.head.transcriptFiles) if (Object.hasOwn(g.head.transcriptFiles, h)) others.add(h);
      }
      if (g.head.transcriptManifest !== undefined) {
        if (readPlace !== undefined) {
          try {
            const resolved = await loadTranscriptManifest(g.head.transcriptManifest, readPlace);
            for (const h of manifestAllRefs(resolved)) others.add(h);
          } catch {
            others.add(g.head.transcriptManifest);
            hasUnverifiedHead = true;
            unverifiedGens.add(g.gen);
          }
        } else {
          others.add(g.head.transcriptManifest);
          hasUnverifiedHead = true;
          unverifiedGens.add(g.gen);
        }
      }
    }
    const hasOlderGens = held.gens.some((g) => g.gen !== own.head.gen);
    k = {
      gen: own.head.gen,
      batches: new Set(holding?.batches ?? []),
      files: new Set(held.files),
      others,
      ...(hasOlderGens ? { hasOlderGens: true } : {}),
      ...(hasUnverifiedHead ? { hasUnverifiedHead: true } : {}),
      ...(unverifiedGens.size > 0 ? { unverifiedGens } : {}),
      to: holding?.head?.to ?? -1,
      made: holding?.head?.partial === true ? -1 : (holding?.head?.made ?? -1),
    };
  }
  let uploaded = 0;
  opts.onProgress?.(k, 0);
  for (const b of own.head.batches) {
    if (k.batches.has(b)) continue;
    await place.put(ws, origin, own.head.gen, "batch", b, await own.batch(b));
    k.batches.add(b);
    uploaded++;
    opts.onProgress?.(k, uploaded);
  }
  const declared = own.head;
  const light = place.takesLight?.() !== false;
  if (!light || chat) {
    const { lightFiles, ...head } = own.head;
    own = { ...own, head: { ...head, ...(light && lightFiles ? { lightFiles } : {}),
      ...(chat ? { transcriptFiles: undefined, transcriptManifest: undefined, partial: true } : {}) } };
  }
  const ownFiles = originals
    ? (own.head.lightFiles ? { ...own.head.files, ...own.head.lightFiles } : own.head.files)
    : light ? own.head.lightFiles ?? {} : Object.fromEntries(Object.entries(own.head.files).filter(([,size]) => size <= 256 * 1024));
  let resolvedTf: Record<string, number> | undefined;
  let tfCount = 0;
  let manifestCacheHit = false;
  let cachedParts: string[] | undefined;
  // (a keeper taking a head that names the manifest, holding the chats alone, needs none of its chunks' names: they are
  // read only where something asks for them, `needTf`)
  const named = !includeTranscripts && !place.withPublication && place.takesManifest?.() === true && own.manifestPath !== undefined;
  let tfRead = false;
  // (what the manifest names, kept by its root in `Known.manifest`; a head carrying both has its inline ones added only
  // where they are used, `withInline`: the same root may come with other inline ones)
  let manifestTf: Record<string, number> | undefined;
  const withInline = (m: Record<string, number>): Record<string, number> =>
    own.head.transcriptManifest !== undefined && own.head.transcriptFiles !== undefined ? { ...m, ...own.head.transcriptFiles } : m;
  const needTf = async (): Promise<void> => {
    if (tfRead || own.head.transcriptManifest === undefined || resolvedTf !== undefined) return;
    tfRead = true;
    if (own.loadTranscriptFiles !== undefined) {
      manifestTf = await own.loadTranscriptFiles();
    } else if (own.head.transcriptFiles !== undefined) {
      manifestTf = own.head.transcriptFiles;
    } else {
      throw new Error("own.loadTranscriptFiles is required to resolve compact transcriptManifest");
    }
    resolvedTf = withInline(manifestTf);
    tfCount = 0;
    for (const h in resolvedTf) if (Object.hasOwn(resolvedTf, h)) tfCount++;
  };
  if (own.head.transcriptManifest !== undefined) {
    const cached = k.manifest;
    if (
      cached !== undefined &&
      cached.gen === own.head.gen &&
      cached.strategy === strategy &&
      cached.rootHash === own.head.transcriptManifest
    ) {
      manifestTf = cached.transcriptFiles;
      resolvedTf = manifestTf === undefined ? undefined : withInline(manifestTf);
      tfCount = cached.tfCount;
      if (resolvedTf !== undefined && resolvedTf !== manifestTf) {
        tfCount = 0;
        for (const h in resolvedTf) if (Object.hasOwn(resolvedTf, h)) tfCount++;
      }
      // (a head carrying inline ones too is looked at whole: the same root may come with other inline ones)
      manifestCacheHit = cached.complete && own.head.transcriptFiles === undefined;
      cachedParts = cached.parts;
    }
  } else {
    resolvedTf = own.head.transcriptFiles;
    if (resolvedTf !== undefined) {
      for (const h in resolvedTf) if (Object.hasOwn(resolvedTf, h)) tfCount++;
    }
  }
  if (!named) await needTf();
  const ownTf = includeTranscripts ? resolvedTf : undefined;
  // (the chats' own files first, then the transcripts: a transcript a file also names is the chat's)
  const lackingChat: string[] = [];
  const lackingTranscripts: string[] = [];
  let wantedCount = 0;
  let chatOverlapWithTf = 0;
  for (const h in ownFiles) {
    if (!Object.hasOwn(ownFiles, h)) continue;
    wantedCount++;
    if (ownTf !== undefined && Object.hasOwn(ownTf, h)) chatOverlapWithTf++;
    if (!k.files.has(h)) lackingChat.push(h);
  }
  if (ownTf !== undefined) {
    if (manifestCacheHit) {
      wantedCount += tfCount - chatOverlapWithTf;
    } else {
      for (const h in ownTf) {
        if (!Object.hasOwn(ownTf, h) || Object.hasOwn(ownFiles, h)) continue;
        wantedCount++;
        if (!k.files.has(h)) lackingTranscripts.push(h);
      }
    }
  }
  // Transcript chunks come from the exporter's bounded chunk cache, which keeps each asked-for chunk until the next ask:
  // asked a few at a time (`CHUNK_SOURCE_BATCH`, as live-publish.ts), never all at once, or a first copy of a station's
  // transcripts grows the cache back to all of them before one is sent.
  // (an attachment a transcript also names comes from the chunk cache too, kept or not: asked for as the chunks)
  if (lackingChat.length > 0) await needTf();
  const isChunk = (h: string) => resolvedTf !== undefined && Object.hasOwn(resolvedTf, h);
  const localChat = lackingChat.filter((h) => !isChunk(h));
  const sharedChat = lackingChat.filter(isChunk);
  let missing = 0;
  let missingTranscripts = 0;
  const putFile = (hash: string, source: string) =>
    place.putFile(ws, origin, hash, source, Object.hasOwn(ownFiles, hash) ? "attachment" : "chunk", ownFiles[hash] ?? ownTf?.[hash]);
  // `isTranscript`: one this place is to hold as a transcript, never skipped when gone; `chunk`: one the chunk cache may
  // have evicted since it was named, asked for again once.
  const send = async (hash: string, isTranscript: boolean, chunk: boolean, source: string | undefined): Promise<void> => {
    if (source === undefined) {
      missing++;
      if (isTranscript) missingTranscripts++;
      return;
    }
    try {
      try {
        await putFile(hash, source);
      } catch (e) {
        // (the chunk cache evicted the file since it was named: named again, it is made again)
        if (!(chunk && isEnoent(e))) throw e;
        const again = (await own.sources([hash])).get(hash);
        if (again === undefined) throw e;
        await putFile(hash, again);
      }
    } catch (e) {
      if (isSkippableSendFileError(e) && !(isEnoent(e) && isTranscript)) {
        log.warn("replica", "skipping single unverified/missing file during level", { hash: hash.slice(0, 12), error: (e as Error).message });
        missing++;
        if (isTranscript) missingTranscripts++;
        return;
      }
      throw e;
    }
    k.files.add(hash);
    uploaded++;
    opts.onProgress?.(k, uploaded);
  };
  for (let i = 0; i < localChat.length; i += LOCAL_SOURCE_BATCH) {
    const batch = localChat.slice(i, i + LOCAL_SOURCE_BATCH);
    const found = await own.sources(batch);
    for (const hash of batch) await send(hash, false, false, found.get(hash));
  }
  for (let i = 0; i < sharedChat.length; i += CHUNK_SOURCE_BATCH) {
    const batch = sharedChat.slice(i, i + CHUNK_SOURCE_BATCH);
    const found = await own.sources(batch);
    for (const hash of batch) await send(hash, ownTf !== undefined && Object.hasOwn(ownTf, hash), true, found.get(hash));
  }
  // The chats as far as they go now, before the transcripts still to send: a first copy of a station's transcripts is
  // hundreds of thousands of files, and its chats waited behind them for a day (2026-11-23). This head names only the
  // transcripts the place holds, and says it is partial, so that the whole one is put after them. It is put before the
  // first transcript there is to send; none to send, none is put.
  let partialSent = false;
  for (let i = 0; i < lackingTranscripts.length; i += CHUNK_SOURCE_BATCH) {
    const batch = lackingTranscripts.slice(i, i + CHUNK_SOURCE_BATCH);
    const found = await own.sources(batch);
    if (!partialSent && k.to !== own.head.to && batch.some((h) => found.has(h))) {
      partialSent = true;
      let unfound = 0;
      for (const h of batch) if (!found.has(h)) unfound++;
      const partial = partialHead(own.head, k.files, resolvedTf);
      await putHeadTo(place, ws, origin, own.head.gen, partial, k);
      k.to = own.head.to;
      k.made = -1;
      k.keptTargetFiles = undefined;
      k.keptTargetHead = undefined;
      opts.onPartial?.(own.head.to, lackingTranscripts.length - i - unfound);
    }
    for (const hash of batch) await send(hash, true, true, found.get(hash));
  }
  // A keeper taking heads that name their transcripts by manifest (`Place.takesManifest`; S3 keeps its own catalog) is
  // put the manifest's leaves and root it lacks, then the head naming it: a pass's changed buckets' leaves and a root,
  // not every chunk's name again. One saying nothing of it (a station from before), or a part not to be read here, is
  // put the head with them inline.
  let compactParts: string[] | undefined;
  const manifestRoot = own.head.transcriptManifest;
  if (manifestRoot !== undefined && !place.withPublication && place.takesManifest?.() === true && own.manifestPath !== undefined) {
    compactParts = cachedParts ?? await ownManifestParts(own.manifestPath, manifestRoot);
    for (const h of compactParts ?? []) {
      if (k.files.has(h)) continue;
      try {
        await place.putFile(ws, origin, h, own.manifestPath(h));
      } catch (e) {
        if (!isSkippableSendFileError(e)) throw e;
        log.warn("replica", "manifest part not sent: its head goes inline", { hash: h.slice(0, 12), error: (e as Error).message });
        compactParts = undefined;
        break;
      }
      k.files.add(h);
      uploaded++;
      opts.onProgress?.(k, uploaded);
    }
  }
  if (compactParts === undefined) await needTf();
  let wireHead: Head = own.head;
  if (manifestRoot !== undefined) {
    const { transcriptManifest: _, transcriptFiles: inline, ...rest } = own.head;
    if (compactParts !== undefined) {
      wireHead = { ...rest, ...(inline !== undefined ? { transcriptFiles: inline } : {}), transcriptManifest: manifestRoot };
    } else {
      // (the union where it carries both)
      const tf = inline === undefined ? resolvedTf : { ...(resolvedTf ?? {}), ...inline };
      let any = false;
      for (const _ in tf) {
        any = true;
        break;
      }
      wireHead = any ? { ...rest, transcriptFiles: tf } : rest;
    }
  }
  if (!includeTranscripts && place.withPublication) {
    // An S3 generation must only name chunks this target keeps. An existing same-to
    // superset is preserved below, including its references.
    const { transcriptFiles: _, ...chatOnly } = wireHead;
    wireHead = chatOnly;
  }
  const selfUnverified = k.unverifiedGens?.has(own.head.gen) === true;
  let preserveTargetHead = false;
  if (initialHoldingHead !== null && initialHoldingHead.to === own.head.to && !selfUnverified) {
    await needTf();
    const sameCore = sameBatches(own.head.batches, initialHoldingHead.batches) && sameFileMap(own.head.files, initialHoldingHead.files);
    const ownAllTf = own.head.transcriptManifest !== undefined
      ? { ...(own.head.transcriptFiles ?? {}), ...(resolvedTf ?? {}) }
      : (resolvedTf ?? {});
    let targetTf: Record<string, number> | null = null;
    let targetManifestMeta: string[] | undefined;
    if (initialHoldingHead.transcriptManifest !== undefined) {
      if (initialReadPlace !== undefined) {
        try {
          const resolvedTarget = await loadTranscriptManifest(initialHoldingHead.transcriptManifest, initialReadPlace);
          targetTf = { ...(initialHoldingHead.transcriptFiles ?? {}), ...resolvedTarget.files };
          targetManifestMeta = [resolvedTarget.rootHash, ...resolvedTarget.leafHashes];
        } catch {
          targetTf = null;
        }
      }
    } else {
      targetTf = initialHoldingHead.transcriptFiles ?? {};
    }
    if (initialHoldingHead.partial !== true) {
      const covered = sameCore && targetTf !== null && isSubsetFileMap(ownAllTf, targetTf);
      if (!covered) {
        throw new Error("head conflict: existing same-to full head does not cover incoming head");
      }
      preserveTargetHead = true;
      k.to = own.head.to;
      k.made = own.head.made;
      const kept = new Set<string>();
      for (const h of Object.keys(initialHoldingHead.lightFiles ?? {})) kept.add(h);
      for (const h in initialHoldingHead.files) if (Object.hasOwn(initialHoldingHead.files, h)) kept.add(h);
      if (targetManifestMeta !== undefined) {
        for (const h of targetManifestMeta) kept.add(h);
      }
      for (const h in targetTf) {
        if (Object.hasOwn(targetTf, h) && (includeTranscripts || !Object.hasOwn(ownAllTf, h))) kept.add(h);
      }
      k.keptTargetFiles = kept;
      k.keptTargetHead = initialHoldingHead;
    } else {
      const coversPartial = sameCore && targetTf !== null && isSubsetFileMap(targetTf, ownAllTf);
      if (!coversPartial) {
        throw new Error("head conflict: incoming head does not cover existing same-to partial head");
      }
    }
  }
  if (!preserveTargetHead && (k.to !== own.head.to || k.made !== own.head.made || selfUnverified)) {
    await putHeadTo(place, ws, origin, own.head.gen, wireHead, k);
    k.to = own.head.to;
    k.made = own.head.made;
    k.keptTargetFiles = undefined;
    k.keptTargetHead = undefined;
    if (k.unverifiedGens !== undefined) {
      k.unverifiedGens.delete(own.head.gen);
      if (k.unverifiedGens.size === 0) {
        k.unverifiedGens = undefined;
        k.hasUnverifiedHead = false;
      }
    }
  }
  // (kept by the root alone: a head carrying inline ones too keeps none, its count being theirs too)
  if (own.head.transcriptManifest !== undefined && own.head.transcriptFiles === undefined && (manifestTf !== undefined || compactParts !== undefined)) {
    k.manifest = {
      gen: own.head.gen,
      strategy,
      rootHash: own.head.transcriptManifest,
      transcriptFiles: manifestTf,
      tfCount,
      complete: !includeTranscripts || missingTranscripts === 0,
      ...(compactParts !== undefined ? { parts: compactParts } : {}),
    };
  } else {
    k.manifest = undefined;
  }
  if (!k.hasUnverifiedHead && missing === 0 && retireOlderGens && place.retireOldGens !== undefined && (k.hasOlderGens === true || k.others.size > 0)) {
    const retired = await place.retireOldGens(ws, origin, own.head.gen);
    if (retired.length > 0) {
      k.others.clear();
      k.hasOlderGens = false;
    }
  }
  const oldBatches = [...k.batches].filter((b) => !own.head.batches.includes(b));
  const oldFiles: string[] = [];
  const parts = new Set(compactParts ?? []);
  for (const h of parts) if (!Object.hasOwn(ownFiles, h)) wantedCount++;
  if (!k.hasUnverifiedHead && k.files.size > (originals ? wantedCount - missing : 0)) {
    for (const f of k.files) {
      if (
        !Object.hasOwn(declared.files, f) &&
        !(declared.lightFiles && Object.hasOwn(declared.lightFiles, f)) &&
        !(ownTf !== undefined && Object.hasOwn(ownTf, f)) &&
        !parts.has(f) &&
        !k.others.has(f) &&
        !(k.keptTargetFiles?.has(f) === true)
      ) {
        oldFiles.push(f);
      }
    }
  }
  const dropPage = opts.dropFilesPage !== undefined && opts.dropFilesPage > 0 ? opts.dropFilesPage : DROP_FILES_PAGE;
  const dropOpts = !includeTranscripts ? { allowCurrentGenTranscripts: true } : undefined;
  if (oldBatches.length > 0 || oldFiles.length > 0) {
    if (oldFiles.length === 0) {
      await place.drop(ws, origin, own.head.gen, oldBatches, [], dropOpts);
      for (const b of oldBatches) k.batches.delete(b);
    } else {
      for (let i = 0; i < oldFiles.length; i += dropPage) {
        const page = oldFiles.slice(i, i + dropPage);
        await place.drop(ws, origin, own.head.gen, i === 0 ? oldBatches : [], page, dropOpts);
        if (i === 0) {
          for (const b of oldBatches) k.batches.delete(b);
        }
        for (const f of page) k.files.delete(f);
      }
    }
  }
  if (!k.hasUnverifiedHead) {
    try {
      await place.pruneOrphans?.(ws, origin, k.keptTargetHead ?? wireHead);
    } catch (err) {
      // best-effort: head and drop already succeeded; retain remaining orphans for next sync
      opts.onPruneError?.(err);
    }
  }
  return { behind: false, to: own.head.to, missing, known: k };
}

/// The leaves (in their buckets' order) then the root of the manifest `rootHash` on this station, as its root there
/// names them; undefined where the root cannot be read or checked here (the head then goes with its transcripts inline).
async function ownManifestParts(pathOf: (hash: string) => string, rootHash: string): Promise<string[] | undefined> {
  try {
    const bytes = await readFileBounded(pathOf(rootHash), MANIFEST_MAX_BYTES);
    if (bytes === null) return undefined;
    const root = parseRootManifest(bytes, rootHash);
    const buckets = Object.keys(root.buckets).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return [...buckets.map((b) => root.buckets[b]!), rootHash];
  } catch {
    return undefined;
  }
}

function sameBatches(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameFileMap(a: Record<string, number> | undefined, b: Record<string, number> | undefined): boolean {
  if (a === b) return true;
  let countA = 0;
  if (a !== undefined) {
    for (const k in a) {
      if (!Object.hasOwn(a, k)) continue;
      countA++;
      if (b === undefined || !Object.hasOwn(b, k) || b[k] !== a[k]) return false;
    }
  }
  let countB = 0;
  if (b !== undefined) {
    for (const k in b) if (Object.hasOwn(b, k)) countB++;
  }
  return countA === countB;
}

function hasAllBatches(present: readonly string[], needed: readonly string[]): boolean {
  if (needed.length === 0) return true;
  const set = new Set(present);
  for (const b of needed) if (!set.has(b)) return false;
  return true;
}

function isSubsetFileMap(sub: Record<string, number> | undefined, sup: Record<string, number> | undefined): boolean {
  if (sub === sup) return true;
  if (sub === undefined) return true;
  for (const k in sub) {
    if (!Object.hasOwn(sub, k)) continue;
    if (sup === undefined || !Object.hasOwn(sup, k) || sup[k] !== sub[k]) return false;
  }
  return true;
}

type ReadPlaceObject = (hash: string, maxBytes: number) => Promise<Uint8Array | null>;

function placeObjectReader(place: Place, ws: string, origin: string): ReadPlaceObject | undefined {
  if (place instanceof FolderPlace) {
    return (hash, maxBytes) => place.readBounded(ws, origin, null, hash, maxBytes);
  }
  const maybeRead = (place as { read?: (ws: string, origin: string, gen: string | null, name: string) => Promise<AsyncIterable<Buffer>> }).read;
  if (typeof maybeRead === "function") {
    return async (hash, maxBytes) => {
      let stream: AsyncIterable<Buffer>;
      try {
        stream = await maybeRead.call(place, ws, origin, null, hash);
      } catch (e) {
        const status = (e as { status?: unknown } | null)?.status;
        if (isMissingFsError(e) || status === 404 || (e instanceof Error && /not kept here|not found|enoent/i.test(e.message))) {
          return null;
        }
        throw e;
      }
      return readStreamBounded(stream, maxBytes);
    };
  }
  return undefined;
}

/// Checks whether two heads are logically equivalent (same `gen`, `to`, `partial`, `batches`, `files`, and expanded
/// transcript file map — even when one carries inline `transcriptFiles` and the other carries `transcriptManifest`).
export async function headsLogicallyEqual(
  a: Head,
  b: Head,
  readA?: ReadPlaceObject,
  readB?: ReadPlaceObject,
): Promise<boolean> {
  if (a.gen !== b.gen || a.to !== b.to || (a.partial === true) !== (b.partial === true)) return false;
  if (!sameBatches(a.batches, b.batches) || !sameFileMap(a.files, b.files)) return false;
  const tfA = a.transcriptManifest !== undefined
    ? (readA !== undefined ? (await loadTranscriptManifest(a.transcriptManifest, readA)).files : null)
    : (a.transcriptFiles ?? {});
  const tfB = b.transcriptManifest !== undefined
    ? (readB !== undefined ? (await loadTranscriptManifest(b.transcriptManifest, readB)).files : null)
    : (b.transcriptFiles ?? {});
  if (tfA === null || tfB === null) return a.transcriptManifest !== undefined && a.transcriptManifest === b.transcriptManifest;
  return sameFileMap(tfA, tfB);
}

/// Brings `to` level with what `from` holds of another station's copies (a station that holds them and is not one of
/// those that should, handing them over): every generation, nothing dropped. Whether `to` holds all of it now.
/// Whether an unfinished generation (`g.head === null`, on-disk batches present) is provably covered by a complete
/// non-partial published head of the exact same generation on `theirs`: every batch in `g.batches` must be directly
/// referenced by `theirs`'s complete head and present on disk at `theirs`. When direct proof is absent (e.g. partial
/// head, unreferenced orphan batch on target, or a differently hashed batch), the unfinished generation is retained
/// safely while per-origin exponential handover backoff prevents polling storms.
function unfinishedGenCovered(g: Holding, theirs: Held): boolean {
  if (g.batches.length === 0) return true;
  const t = theirs.gens.find((x) => x.gen === g.gen);
  if (t?.head == null || t.head.partial === true) return false;
  if (!hasAllBatches(t.batches, t.head.batches)) return false;
  const referenced = new Set(t.head.batches);
  for (const b of g.batches) {
    if (!referenced.has(b)) return false;
  }
  return true;
}

export async function handOver(from: FolderPlace, to: Place, ws: string, origin: string, opts?: { mine?: Held; onUploaded?: () => void }): Promise<boolean> {
  let mine: Held;
  if (opts?.mine !== undefined) {
    mine = opts.mine;
  } else {
    try {
      mine = await from.heldStrict(ws, origin);
    } catch {
      return false;
    }
  }
  if (mine.hasUnverifiedHead === true) return false;
  const theirs = await to.held(ws, origin);
  const readMine: ReadPlaceObject = (hash, maxBytes) => from.readBounded(ws, origin, null, hash, maxBytes);
  const readTheirs = placeObjectReader(to, ws, origin);
  const files = mine.files.length > 0 ? new Set(theirs.files) : undefined;
  // (what `to` holds of the files now: a head naming a manifest goes as it is only where all of its parts are there)
  const there = new Set(theirs.files);
  let uploaded = false;
  for (const hash of mine.files) {
    if (files!.has(hash)) continue;
    const path = await from.pathOf(ws, origin, null, hash);
    if (path !== null) {
      try {
        await to.putFile(ws, origin, hash, path);
        there.add(hash);
        uploaded = true;
      } catch (e) {
        if (isSkippableSendFileError(e)) {
          log.warn("replica", "skipping single unverified/missing file during handOver", { hash: hash.slice(0, 12), error: (e as Error).message });
          continue;
        }
        throw e;
      }
    }
  }
  for (const g of mine.gens) {
    if (g.head === null) {
      // Unfinished generation with on-disk batches but no published head.json: only safe to drop if `to` already
      // holds a whole published head for this exact generation covering every orphan batch.
      if (!unfinishedGenCovered(g, theirs)) return false;
      continue;
    }
    const t = theirs.gens.find((x) => x.gen === g.gen);
    // 1. Always upload any batch files from `g.head.batches` missing on disk at `to`.
    const has = new Set(t?.batches ?? []);
    for (const b of g.head.batches) {
      if (has.has(b)) continue;
      const bytes = await from.read(ws, origin, g.gen, b);
      if (bytes !== null) {
        await to.put(ws, origin, g.gen, "batch", b, bytes);
        uploaded = true;
      }
    }
    // 2. Decide whether to put head independently from batch upload:
    //    NEVER call `to.put("head")` when `to` already holds a full head at `t.head.to >= g.head.to`
    //    (prevents overwriting a conflicting same-to full head on older peers); and when upgrading a
    //    same-to partial head to full, only overwrite when `g.head` strictly covers `t.head` (`mineTf ⊇ theirsTf`).
    const theirsFull = t?.head != null && t.head.partial !== true;
    const mineFull = g.head.partial !== true;
    let resolvedMineTf: Record<string, number> | undefined;
    let mineParts: string[] = [];
    const getMineTf = async (): Promise<Record<string, number>> => {
      if (resolvedMineTf !== undefined) return resolvedMineTf;
      if (g.head!.transcriptManifest !== undefined) {
        const resolved = await loadTranscriptManifest(g.head!.transcriptManifest, readMine);
        mineParts = [...resolved.leafHashes, resolved.rootHash];
        resolvedMineTf = { ...(g.head!.transcriptFiles ?? {}), ...resolved.files };
      } else {
        resolvedMineTf = g.head!.transcriptFiles ?? {};
      }
      return resolvedMineTf;
    };
    let shouldPutHead = t?.head == null || t.head.to < g.head.to;
    if (!shouldPutHead && t?.head != null && t.head.to === g.head.to && !theirsFull && mineFull) {
      if (sameBatches(g.head.batches, t.head.batches) && sameFileMap(g.head.files, t.head.files)) {
        shouldPutHead = await (async () => {
          const mineTf = await getMineTf();
          let theirsTf: Record<string, number>;
          if (t.head!.transcriptManifest !== undefined) {
            if (readTheirs === undefined) return false;
            const resolvedTheirs = await loadTranscriptManifest(t.head!.transcriptManifest, readTheirs);
            theirsTf = { ...(t.head!.transcriptFiles ?? {}), ...resolvedTheirs.files };
          } else {
            theirsTf = t.head!.transcriptFiles ?? {};
          }
          return isSubsetFileMap(theirsTf, mineTf);
        })().catch(() => false);
      }
    }
    if (!shouldPutHead) continue;
    // A head naming a manifest goes as it is to a keeper taking such heads (`Place.takesManifest`) holding every part of
    // it now; else with its transcripts inline, the union of both where it carries both.
    let wireHead: Head = g.head;
    if (g.head.transcriptManifest !== undefined) {
      const tf = await getMineTf();
      const named = !to.withPublication && to.takesManifest?.() === true && mineParts.every((h) => there.has(h));
      if (!named) {
        const { transcriptManifest: _, ...rest } = g.head;
        let hasTf = false;
        for (const _ in tf) {
          hasTf = true;
          break;
        }
        wireHead = hasTf ? { ...rest, transcriptFiles: tf } : rest;
      }
    }
    try {
      await to.put(ws, origin, g.gen, "head", "head.json", Buffer.from(JSON.stringify(wireHead)), wireHead);
      uploaded = true;
    } catch (e) {
      if (e instanceof Error && e.message.includes("head conflict:")) return false;
      throw e;
    }
  }
  if (uploaded) opts?.onUploaded?.();
  const after = uploaded ? await to.held(ws, origin) : theirs;
  return holdsAllLogical(mine, after, { readMine, readTheirs, ...(uploaded ? {} : { theirsFiles: files }) });
}

/// Synchronous check whether `theirs` holds as much as `mine` for inline heads (strictly refuses `partial` for full).
/// Whether head `t`, further on, is known to go on from head `g`: `t` names `g`'s last run, begun where `g` says it
/// began, and that run goes on in `t` at least as far as `g`. Positive evidence only (a copy is let go by it): a run
/// history cut short, or a run of that name begun elsewhere, is not (the senders' `behind` reads a history cut short the
/// other way, as nothing against), nor a head naming no run at all.
export function goesOnFrom(t: Head, g: Head): boolean {
  const last = g.runs[g.runs.length - 1];
  if (last === undefined) return false;
  const i = t.runs.findIndex((r) => r.run === last.run);
  if (i < 0 || t.runs[i]!.from !== last.from) return false;
  const end = i + 1 < t.runs.length ? t.runs[i + 1]!.from - 1 : t.to;
  return last.from <= g.to && g.to <= end;
}

export function holdsAll(mine: Held, theirs: Held): boolean {
  if (mine.files.length > 0) {
    const files = new Set(theirs.files);
    if (mine.files.some((f) => !files.has(f))) return false;
  }
  return mine.gens.every((g) => {
    if (g.head === null) return unfinishedGenCovered(g, theirs);
    const t = theirs.gens.find((x) => x.gen === g.gen);
    if (t?.head == null) return false;
    if (!hasAllBatches(t.batches, g.head.batches) || !hasAllBatches(t.batches, t.head.batches)) return false;
    if (g.head.partial !== true && t.head.partial === true) return false;
    if (t.head.to < g.head.to) return false;
    if (t.head.to > g.head.to) return goesOnFrom(t.head, g.head);
    if (!sameBatches(g.head.batches, t.head.batches) || !sameFileMap(g.head.files, t.head.files)) return false;
    if (g.head.transcriptManifest !== undefined || t.head.transcriptManifest !== undefined) {
      return (
        g.head.transcriptManifest !== undefined &&
        g.head.transcriptManifest === t.head.transcriptManifest &&
        isSubsetFileMap(g.head.transcriptFiles, t.head.transcriptFiles)
      );
    }
    if (!isSubsetFileMap(g.head.transcriptFiles, t.head.transcriptFiles)) return false;
    return true;
  });
}

/// Async logical check whether `theirs` holds as much as `mine`: strictly distinguishes `partial` vs full heads,
/// verifies actual on-disk batch files in `Holding.batches`, and compares expanded transcript maps so inline
/// `transcriptFiles` and `transcriptManifest` representations are equivalent.
export async function holdsAllLogical(
  mine: Held,
  theirs: Held,
  opts: { readMine?: ReadPlaceObject; readTheirs?: ReadPlaceObject; theirsFiles?: ReadonlySet<string> } = {},
): Promise<boolean> {
  if (mine.hasUnverifiedHead === true) return false;
  const mineManifestMeta = new Set<string>();
  for (const g of mine.gens) {
    if (g.head === null) {
      if (!unfinishedGenCovered(g, theirs)) return false;
      continue;
    }
    const t = theirs.gens.find((x) => x.gen === g.gen);
    if (t?.head == null) return false;
    if (!hasAllBatches(t.batches, g.head.batches) || !hasAllBatches(t.batches, t.head.batches)) return false;
    if (g.head.partial !== true && t.head.partial === true) return false;
    if (t.head.to < g.head.to) return false;
    let mineTf: Record<string, number>;
    if (g.head.transcriptManifest !== undefined) {
      if (opts.readMine === undefined) return false;
      let resolved: ResolvedManifest;
      try {
        resolved = await loadTranscriptManifest(g.head.transcriptManifest, opts.readMine);
      } catch {
        return false;
      }
      mineManifestMeta.add(resolved.rootHash);
      for (const lh of resolved.leafHashes) mineManifestMeta.add(lh);
      mineTf = { ...(g.head.transcriptFiles ?? {}), ...resolved.files };
    } else {
      mineTf = g.head.transcriptFiles ?? {};
    }
    if (t.head.to > g.head.to) {
      if (!goesOnFrom(t.head, g.head)) return false;
      if (t.head.transcriptManifest !== undefined && opts.readTheirs !== undefined) {
        try {
          await loadTranscriptManifest(t.head.transcriptManifest, opts.readTheirs);
        } catch {
          return false;
        }
      }
      continue;
    }
    if (t.head.to === g.head.to) {
      if (!sameBatches(g.head.batches, t.head.batches) || !sameFileMap(g.head.files, t.head.files)) return false;
      let theirsTf: Record<string, number>;
      if (t.head.transcriptManifest !== undefined) {
        if (opts.readTheirs === undefined) return false;
        try {
          const resolvedTheirs = await loadTranscriptManifest(t.head.transcriptManifest, opts.readTheirs);
          theirsTf = { ...(t.head.transcriptFiles ?? {}), ...resolvedTheirs.files };
        } catch {
          return false;
        }
      } else {
        theirsTf = t.head.transcriptFiles ?? {};
      }
      if (!isSubsetFileMap(mineTf, theirsTf)) return false;
    }
  }
  for (const g of mine.gens) {
    const replacement = theirs.gens.find(t => t.gen === g.gen)?.head;
    if (g.head?.lightFiles && (!replacement || !isSubsetFileMap(g.head.lightFiles, replacement.lightFiles ?? {}))) return false;
  }
  if (mine.files.length > 0) {
    const theirsFiles = opts.theirsFiles ?? new Set(theirs.files);
    for (const f of mine.files) {
      if (mineManifestMeta.has(f)) continue;
      if (!theirsFiles.has(f)) return false;
    }
  }
  return true;
}

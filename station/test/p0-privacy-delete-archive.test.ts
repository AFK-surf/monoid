// Deterministic unit tests for P0 privacy stop-bleeding & live-copies/cloud-archive fixes:
// 1. deleteSession cascades cloud_channel_sessions / cloud_channel_inbound & enqueues cloud_delete_queue
// 2. External Git repo upload routing (<data>/session-uploads/<hash24>/) & 4-gate legacy cleanup + cache cleanup
// 3. Cloud Archive remote delete after cloudEvict with shared-CAS protection and fail-closed RootSet
// 4. Cold-stored .jsonl.zst transcripts are not double-compressed in CloudArchive and restore byte-for-byte
// 5. Live Copies S3Place retires old head/<oldGen>.enc once current gen is synced and reclaims old attachments
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { idOf as thumbIdOf } from "../src/drive/thumbs.ts";
import { hash as remoteHash } from "../src/jobs/remote.ts";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { CloudArchive, DAY_MS, type Manifest } from "../src/replica/cloud-archive.ts";
import { parseEncryptionKey, sfb1Open, sfb1Seal } from "../src/replica/crypto.ts";
import { type Head } from "../src/replica/format.ts";
import { level } from "../src/replica/places.ts";
import { S3Place } from "../src/replica/s3.ts";
import { packed } from "../src/sessions/archive.ts";
import { ColdRooms } from "../src/sessions/cold.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { archive, deleteSession, expireArchived, transcriptCopy } from "../src/sessions/lifecycle.ts";
import { sessionUploadsDir, sessionUploadTag } from "../src/sessions/uploads-dir.ts";
import { Store } from "../src/store/store.ts";
import { Bucket, KEY, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, message, settle } from "./hub-fakes.ts";
import { encodeBatch } from "./reference/replica-format.ts";
import { build as buildReferenceRestore } from "./reference/replica-restore.ts";

function makeRig() {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucket = new Bucket();
  let now = 0;
  const cloud = new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup: () => readBackupConfig(targetConfig()),
    home: () => "ws",
    origin: () => "st",
    now: () => now,
    restoring: (k) => r.hub.restoring(k),
    transcriptCopy: (k) => transcriptCopy(r.hub, k),
    client: () => bucket.client(),
  });
  r.hub.cloudArchive = cloud;
  return { r, bucket, cloud, at: (ms: number) => (now = ms) };
}

async function makeArchived(r: Rig, ts: string, opts: { sharedPayload?: string; uniquePayload?: string; zstTranscript?: boolean } = {}) {
  const m = message({ threadTs: ts, ts });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: `reply-${ts}` });
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  const transcript = join(r.config.profiles[0]!.home, "projects", "x", `${r.session(key).runtimeSessionId}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  const rawJsonl = `{"type":"user","message":{"content":"hist-${ts}"}}\n`.repeat(50);
  if (opts.zstTranscript) {
    writeFileSync(packed(transcript), zstdCompressSync(Buffer.from(rawJsonl, "utf8")));
  } else {
    writeFileSync(transcript, rawJsonl);
  }
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  if (opts.sharedPayload !== undefined) writeFileSync(join(workspace, "uploads", "shared.bin"), opts.sharedPayload);
  if (opts.uniquePayload !== undefined) writeFileSync(join(workspace, "uploads", "unique.bin"), opts.uniquePayload);
  await archive(r.hub, key, true);
  const actor = r.hub.actor(r.session(key));
  await actor.evict();
  await actor.cleanArchive();
  await settle();
  await expireArchived(r.hub, r.session(key).archivedAt! + 7 * DAY_MS);
  const thread = r.store.sessionThreads(key)[0]!.thread.id;
  return { key, transcript, workspace, thread, archivedAt: r.session(key).archivedAt! };
}

test("cloudEvict then deleteSession erases remote manifest/chat/exclusive CAS while protecting shared CAS and failing closed", async () => {
  const { r, bucket, cloud } = makeRig();
  try {
    const s1 = await makeArchived(r, "1700000001.000100", { sharedPayload: "SHARED-BYTES", uniquePayload: "UNIQUE-S1" });
    const s2 = await makeArchived(r, "1700000002.000100", { sharedPayload: "SHARED-BYTES", uniquePayload: "UNIQUE-S2" });
    const tSeal = Math.max(s1.archivedAt, s2.archivedAt) + 14 * DAY_MS;

    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 2, evicted: 0 });
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 2 });

    const r1 = r.store.cloudReceipts(s1.key)[0]!;
    const r2 = r.store.cloudReceipts(s2.key)[0]!;
    assert.ok(r1.evictedAt !== null && r2.evictedAt !== null);

    // Inspect manifests before deletion to record expected blob/chunk keys.
    const encKey = parseEncryptionKey(KEY);
    const m1 = JSON.parse(sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/conv/${r1.archiveId}/manifest` }, bucket.objects.get(r1.manifestKey)!).toString("utf8")) as Manifest;
    const m2 = JSON.parse(sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/conv/${r2.archiveId}/manifest` }, bucket.objects.get(r2.manifestKey)!).toString("utf8")) as Manifest;
    const sharedBlobKey = m1.attachments.find((a) => a.name === "shared.bin")!.key;
    const uniqueS1BlobKey = m1.attachments.find((a) => a.name === "unique.bin")!.key;
    const uniqueS2BlobKey = m2.attachments.find((a) => a.name === "unique.bin")!.key;
    const s1ChunkKey = m1.transcripts[0]!.chunks[0]!.key;
    assert.equal(sharedBlobKey, m2.attachments.find((a) => a.name === "shared.bin")!.key);

    // Fail-closed test: corrupt S2's manifest before deleting S1 so that even when deleteSession kicks
    // remote drain immediately, S1's manifest & chat are deleted, candidates are persisted, and NO CAS
    // blob/chunk is deleted until S2's manifest is readable again.
    const savedM2 = bucket.objects.get(r2.manifestKey)!;
    bucket.objects.set(r2.manifestKey, Buffer.from("corrupted-ciphertext"));

    // Delete S1 while S2 is still alive and evicted.
    await deleteSession(r.hub, s1.key);
    assert.equal(r.store.cloudReceipts(s1.key).length, 0);
    assert.equal(await cloud.drainDeleteQueue(), 0);
    assert.equal(r.store.cloudDeletePending(["r2"]), 1, "delete outbox blocks S3 target removal before drain");
    assert.ok(!bucket.objects.has(r1.manifestKey), "S1 manifest deleted immediately");
    assert.ok(!bucket.objects.has(m1.chatBlob.key), "S1 chat deleted immediately");
    assert.ok(bucket.objects.has(uniqueS1BlobKey), "CAS deletion deferred when RootSet fails closed");
    assert.ok(bucket.objects.has(sharedBlobKey), "shared CAS protected when RootSet fails closed");

    // Restore S2's manifest and drain again: S1's exclusive blob & chunk are now erased, shared blob stays!
    bucket.objects.set(r2.manifestKey, savedM2);
    assert.equal(await cloud.drainDeleteQueue(), 1);
    assert.equal(r.store.cloudDeletePending(["r2"]), 0);
    assert.ok(!bucket.objects.has(uniqueS1BlobKey), "S1 exclusive blob physically deleted");
    assert.ok(!bucket.objects.has(s1ChunkKey), "S1 exclusive transcript chunk physically deleted");
    assert.ok(bucket.objects.has(sharedBlobKey), "shared blob preserved because S2 still references it");
    assert.ok(bucket.objects.has(uniqueS2BlobKey), "S2 exclusive blob untouched");

    // Now delete S2 and drain: shared blob and S2's objects are completely erased.
    await deleteSession(r.hub, s2.key);
    await cloud.drainDeleteQueue();
    assert.equal(r.store.cloudDeletePending(["r2"]), 0);
    assert.equal(bucket.objects.size, 0, "all remote archive objects erased after last conversation deleted");
  } finally {
    await r.close();
  }
});

test("deleteSession clears both poster keys for agent and member uploads through a data directory alias", async () => {
  const { r } = makeRig();
  const root = mkdtempSync(join(tmpdir(), "data-alias-"));
  try {
    const data = join(root, "named");
    symlinkSync(r.dir, data, "dir");
    r.config = { ...r.config, dataDir: data };
    const ts = "1700000012.000100";
    await r.accept(message({ threadTs: ts, ts }));
    await settle();
    const key = sessionKey("cl", "C1", ts);
    const workspace = join(data, "sessions", "cl", "named", "workspace");
    r.store.db.prepare("UPDATE sessions SET workspace=? WHERE key=?").run(workspace, key);
    const named = join(workspace, "uploads");
    mkdirSync(named, { recursive: true });
    const actual = realpathSync(named);
    assert.notEqual(actual, named);
    const files = [
      { name: "member.mp4", path: join(named, "member.mp4"), size: 5 },
      { name: "agent.mp4", path: join(actual, "agent.mp4"), size: 5 },
    ];
    for (const file of files) writeFileSync(file.path, "video");
    const other = join(data, "sessions", "cl", "other", "workspace", "uploads");
    mkdirSync(other, { recursive: true });
    symlinkSync(other, join(named, "link"), "dir");
    const thread = r.store.sessionThreads(key)[0]!.thread.id;
    r.store.db.prepare("UPDATE entries SET attachments=? WHERE thread=?").run(
      JSON.stringify([...files, { name: "other.mp4", path: join(named, "link", "other.mp4"), size: 5 }]), thread,
    );
    const thumbs = join(data, "thumbs");
    mkdirSync(thumbs, { recursive: true });
    const posters = (path: string) => [16, 32].map((n) => join(thumbs, thumbIdOf(path).slice(0, n) + ".poster.jpg"));
    const removed = files.flatMap(({ name }) => [named, actual].flatMap((dir) => posters(join(dir, name))));
    const keep = [
      ...posters(join(realpathSync(other), "other.mp4")),
      ...posters(join(actual, "link", "other.mp4")),
      join(thumbs, thumbIdOf(join(actual, "member.mp4")) + ".jpg"),
      removed[0] + ".tmp",
    ];
    for (const path of [...removed, ...keep]) writeFileSync(path, "cache");
    await deleteSession(r.hub, key);
    assert.ok(!existsSync(named));
    assert.deepEqual(removed.filter(existsSync), []);
    for (const path of keep) assert.ok(existsSync(path), path);
  } finally {
    await r.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("deleteSession cascades lazy cloud_channel tables and guards external Git repo uploads with 4 gates", async () => {
  const { r } = makeRig();
  const externalRepo = mkdtempSync(join(tmpdir(), "monoid-ext-repo-"));
  const outsideFile = join(tmpdir(), `monoid-outside-${Date.now()}.txt`);
  writeFileSync(outsideFile, "do-not-delete");
  try {
    // Initialize external Git repo with tracked & untracked files under uploads/.
    execFileSync("git", ["init", "-q"], { cwd: externalRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: externalRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: externalRepo });
    const repoUploads = join(externalRepo, "uploads");
    mkdirSync(repoUploads, { recursive: true });
    const trackedFile = join(repoUploads, "2026-12-12T00-00-00-aaaaaa-tracked.png");
    const userNamedFile = join(repoUploads, "logo.png");
    const symlinkFile = join(repoUploads, "2026-12-12T00-00-00-bbbbbb-link.png");
    const sharedLegacyFile = join(repoUploads, "2026-12-12T00-00-00-cccccc-shared.png");
    const exclusiveLegacyFile = join(repoUploads, "2026-12-12T00-00-00-dddddd-exclusive.png");
    writeFileSync(trackedFile, "tracked");
    writeFileSync(userNamedFile, "user-logo");
    symlinkSync(outsideFile, symlinkFile);
    writeFileSync(sharedLegacyFile, "shared");
    writeFileSync(exclusiveLegacyFile, "exclusive");
    execFileSync("git", ["add", "uploads/2026-12-12T00-00-00-aaaaaa-tracked.png"], { cwd: externalRepo });
    execFileSync("git", ["commit", "-q", "-m", "track upload"], { cwd: externalRepo });

    // Create two sessions pointing to the external repo.
    const m1 = message({ threadTs: "1700000010.000100", ts: "1700000010.000100" });
    const m2 = message({ threadTs: "1700000011.000100", ts: "1700000011.000100" });
    await r.accept(m1);
    await r.accept(m2);
    await settle();
    const k1 = sessionKey("cl", "C1", m1.threadTs);
    const k2 = sessionKey("cl", "C1", m2.threadTs);
    r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key IN (?, ?)").run(externalRepo, k1, k2);

    // Verify new external-workspace uploads route into `<data>/session-uploads/<hash24>/`.
    const managedUp = sessionUploadsDir(r.config.dataDir, k1, externalRepo);
    assert.ok(managedUp.endsWith(join("session-uploads", sessionUploadTag(k1))));
    mkdirSync(managedUp, { recursive: true });
    const newUpload = join(managedUp, "2026-12-12T00-00-00-eeeeee-new.png");
    writeFileSync(newUpload, "new-upload");

    // Seed lazy cloud_channel tables for k1.
    r.store.db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_channel_sessions (chat_key TEXT PRIMARY KEY, outbound_mode TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_channel_inbound (id TEXT PRIMARY KEY, chat_key TEXT NOT NULL, thread_key TEXT NOT NULL, metadata_json TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    r.store.db.prepare("INSERT INTO cloud_channel_sessions (chat_key, outbound_mode, updated_at) VALUES (?, 'mcp_only', 1)").run(k1);
    r.store.db.prepare("INSERT INTO cloud_channel_inbound (id, chat_key, thread_key, metadata_json, at) VALUES ('in1', ?, 't1', '{}', 1)").run(k1);

    // Attach all 5 legacy paths to k1's exclusive thread, and sharedLegacyFile also to k2's thread.
    const t1 = r.store.sessionThreads(k1)[0]!.thread.id;
    const t2 = r.store.sessionThreads(k2)[0]!.thread.id;
    const attJson = JSON.stringify([
      { name: "tracked.png", path: trackedFile, size: 7 },
      { name: "logo.png", path: userNamedFile, size: 9 },
      { name: "link.png", path: symlinkFile, size: 13 },
      { name: "shared.png", path: sharedLegacyFile, size: 6 },
      { name: "exclusive.png", path: exclusiveLegacyFile, size: 9 },
    ]);
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run(attJson, t1);
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run(JSON.stringify([{ name: "shared.png", path: sharedLegacyFile, size: 6 }]), t2);

    // Create derivative caches for exclusiveLegacyFile.
    const thumbsRoot = join(r.config.dataDir, "thumbs");
    const servedRoot = join(r.config.dataDir, "remote", "served");
    mkdirSync(thumbsRoot, { recursive: true });
    mkdirSync(servedRoot, { recursive: true });
    const thumbFile = join(thumbsRoot, `${thumbIdOf(exclusiveLegacyFile)}.jpg`);
    const servedFile = join(servedRoot, remoteHash([exclusiveLegacyFile]));
    const id = thumbIdOf(exclusiveLegacyFile);
    const posters = [id, id.slice(0, 16)].map((key) => join(thumbsRoot, key + ".poster.jpg"));
    const others = [posters[0] + ".bak", posters[1] + ".tmp", join(thumbsRoot, id.slice(0, 16) + ".jpg")];
    for (const path of [...posters, ...others]) writeFileSync(path, "poster");
    writeFileSync(thumbFile, "thumb");
    writeFileSync(servedFile, "served");

    await deleteSession(r.hub, k1);

    // Assert cloud_channel cascade.
    assert.equal(r.store.db.prepare("SELECT COUNT(*) AS n FROM cloud_channel_sessions WHERE chat_key = ?").get(k1)!.n, 0);
    assert.equal(r.store.db.prepare("SELECT COUNT(*) AS n FROM cloud_channel_inbound WHERE chat_key = ?").get(k1)!.n, 0);
    // Assert managed external uploads dir and exclusive legacy file + derivative caches removed.
    assert.ok(!existsSync(managedUp), "managed session-uploads dir removed");
    assert.ok(!existsSync(exclusiveLegacyFile), "exclusive untracked station-named legacy file removed");
    assert.ok(!existsSync(thumbFile), "thumbnail derivative cache removed");
    for (const path of posters) assert.ok(!existsSync(path), "Node and Pion posters removed");
    for (const path of others) assert.ok(existsSync(path), "unrelated files preserved");
    assert.ok(!existsSync(servedFile), "remote/served derivative cache removed");
    // Assert 4-gate protected files remain untouched.
    assert.ok(existsSync(trackedFile), "git-tracked file preserved");
    assert.ok(existsSync(userNamedFile), "non-station-named user file preserved");
    assert.ok(existsSync(symlinkFile) && existsSync(outsideFile), "symlink and target preserved");
    assert.ok(existsSync(sharedLegacyFile), "file still referenced by surviving session k2 preserved");
  } finally {
    await r.close();
    rmSync(externalRepo, { recursive: true, force: true });
    rmSync(outsideFile, { force: true });
  }
});

test("cold-stored .jsonl.zst transcript is not double-compressed in CloudArchive and restores byte-for-byte", async () => {
  const { r, bucket, cloud } = makeRig();
  try {
    const s = await makeArchived(r, "1700000020.000100", { zstTranscript: true });
    const zstPath = packed(s.transcript);
    const origBytes = readFileSync(zstPath);
    const tSeal = s.archivedAt + 14 * DAY_MS;

    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 1, evicted: 0 });
    const [receipt] = r.store.cloudReceipts(s.key);
    assert.ok(receipt !== undefined);
    const encKey = parseEncryptionKey(KEY);
    const manifest = JSON.parse(
      sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/conv/${receipt.archiveId}/manifest` }, bucket.objects.get(receipt.manifestKey)!).toString("utf8"),
    ) as Manifest;
    const zstEntry = manifest.transcripts.find((t) => t.path.endsWith(".jsonl.zst"));
    assert.ok(zstEntry !== undefined, "packed .jsonl.zst transcript recorded in manifest");
    assert.equal(zstEntry.chunks.length, 1);
    const chunk = zstEntry.chunks[0]!;
    assert.equal(chunk.raw, true, "chunk marked raw: true (no double zstd.compress)");
    assert.equal(chunk.compSize, chunk.rawSize, "no re-compression overhead");
    const opened = sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/chunks-raw/${chunk.sha256}` }, bucket.objects.get(chunk.key)!);
    assert.deepEqual(opened, origBytes, "stored bytes match original .jsonl.zst without double zstd");

    // Evict and bring back: restored .jsonl.zst must match original bytes identically.
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 1 });
    assert.ok(!existsSync(zstPath));
    await cloud.bringBack(s.key);
    assert.deepEqual(readFileSync(zstPath), origBytes, "restored .jsonl.zst matches original byte-for-byte");
  } finally {
    await r.close();
  }
});

test("S3Place retires old head/<oldGen>.enc once current gen syncs and reclaims deleted attachments", async () => {
  const target = readBackupConfig(targetConfig()).s3[0]!;
  const place = new S3Place(target, { now: () => 1700000000000 });
  const objects = new Map<string, Buffer>();
  // Wire in-memory S3Client methods onto place.client
  const fakeClient = place.client as unknown as Record<string, unknown>;
  fakeClient.listPrefix = async (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  fakeClient.getObject = async (key: string) => {
    const b = objects.get(key);
    if (!b) throw new Error(`404 ${key}`);
    return b;
  };
  fakeClient.putObject = async (key: string, bytes: Buffer) => { objects.set(key, bytes); };
  fakeClient.putStream = async (key: string, stream: AsyncIterable<Buffer>) => {
    const parts: Buffer[] = [];
    for await (const p of stream) parts.push(p);
    objects.set(key, Buffer.concat(parts));
  };
  fakeClient.deleteObjects = async (keys: string[]) => {
    for (const k of keys) objects.delete(k);
    return { deleted: keys, errors: [] };
  };

  const ws = "ws1";
  const origin = "a".repeat(64);
  const gen1 = "1700000000000-aaaaaaaa";
  const gen2 = "1700000010000-bbbbbbbb";
  const oldFileBytes = Buffer.from("deleted-session-attachment");
  const oldFileHash = createHash("sha256").update(oldFileBytes).digest("hex");
  const newFileBytes = Buffer.from("live-session-attachment");
  const newFileHash = createHash("sha256").update(newFileBytes).digest("hex");
  const encKey = parseEncryptionKey(KEY);
  const ot = place.originTag(origin);
  const base = `${target.prefix}/${place.wsTag(ws)}/${ot}`;
  const oldHead: Head = {
    v: 1, workspace: ws, name: "ws1", origin, gen: gen1, dataDir: "/tmp/d", made: 1, to: 1,
    batches: ["0000000001-0000000001-11111111.ndjson.zst"], runs: [{ run: "r1", from: 1 }],
    files: { [oldFileHash]: oldFileBytes.length }, chats: 1, messages: 1, bytes: 10,
  };
  objects.set(`${base}/head/${gen1}.enc`, sfb1Seal(encKey, { ws, origin: ot, logicalPath: `head/${gen1}` }, Buffer.from(JSON.stringify(oldHead))));
  objects.set(`${base}/log/${gen1}/0000000001-0000000001-11111111.ndjson.zst.enc`, Buffer.from("b1"));
  await place.putFile(ws, origin, oldFileHash, oldFileBytes);

  const newBatch = "0000000001-0000000001-22222222.ndjson.zst";
  const newHead: Head = {
    v: 1, workspace: ws, name: "ws1", origin, gen: gen2, dataDir: "/tmp/d", made: 2, to: 1,
    batches: [newBatch], runs: [{ run: "r2", from: 1 }],
    files: { [newFileHash]: newFileBytes.length }, chats: 1, messages: 1, bytes: 10,
  };
  const tmpFile = join(tmpdir(), `monoid-live-${Date.now()}.bin`);
  writeFileSync(tmpFile, newFileBytes);
  try {
    const res = await level(place, ws, {
      head: newHead,
      batch: async () => Buffer.from("b2"),
      sources: async () => new Map([[newFileHash, tmpFile]]),
    }, null, { retireOlderGens: true });
    assert.equal(res.behind, false);
    assert.ok(!objects.has(`${base}/head/${gen1}.enc`), "old gen1 head retired from S3");
    assert.ok(!objects.has(`${base}/log/${gen1}/0000000001-0000000001-11111111.ndjson.zst.enc`), "old gen1 batch retired from S3");
    assert.ok(!objects.has(`${base}/files/${place.fileTag(oldFileHash)}.enc`), "deleted attachment from gen1 reclaimed after k.others cleared");
    assert.ok(objects.has(`${base}/head/${gen2}.enc`), "current gen2 head present");
    assert.ok(objects.has(`${base}/files/${place.fileTag(newFileHash)}.enc`), "live attachment present");
  } finally {
    rmSync(tmpFile, { force: true });
  }
});

test("reference replica-restore restores raw .jsonl.zst transcript chunks byte-for-byte without double decompression", () => {
  const tmp = mkdtempSync(join(tmpdir(), "monoid-ref-zst-"));
  try {
    const srcData = join(tmp, "src-data");
    const dstData = join(tmp, "dst-data");
    const copyDir = join(tmp, "copy");
    const filesDir = join(tmp, "files");
    mkdirSync(join(copyDir, "log"), { recursive: true });
    mkdirSync(filesDir, { recursive: true });
    mkdirSync(dstData, { recursive: true });

    const originalZst = zstdCompressSync(Buffer.from('{"type":"user","text":"raw-zst-identity"}\n'));
    const chunkHash = createHash("sha256").update(originalZst).digest("hex");
    writeFileSync(join(filesDir, chunkHash), originalZst);

    const trPath = join(srcData, "transcripts", "room1", "session.jsonl.zst");
    const batchName = "0000000001-0000000001-33333333.ndjson.zst";
    const batchBytes = encodeBatch(
      { v: 1, gen: "1-aaaaaaaa", from: 1, to: 1, made: 1 },
      [
        {
          tr: trPath,
          room: join(srcData, "transcripts", "room1"),
          size: originalZst.length,
          mtime: 1000,
          mode: 0o644,
          chunks: [chunkHash],
          raw: true,
        },
      ],
    );
    writeFileSync(join(copyDir, "log", batchName), batchBytes);

    const head: Head = {
      v: 1,
      workspace: "ws1",
      name: "ws1",
      origin: "st1",
      gen: "1-aaaaaaaa",
      dataDir: srcData,
      made: 1,
      to: 1,
      batches: [batchName],
      runs: [{ run: "r1", from: 1 }],
      files: { [chunkHash]: originalZst.length },
      chats: 0,
      messages: 0,
      bytes: batchBytes.length,
    };
    writeFileSync(join(copyDir, "head.json"), JSON.stringify(head));

    const dstDb = join(dstData, "stillfail.db");
    Store.open(dstDb, join(dstData, "archive")).close();

    const built = buildReferenceRestore(dstDb, copyDir, filesDir, dstData, 100);
    assert.equal(built.missing, 0);
    assert.equal(built.files, 1);

    const restoredPath = join(dstData, "transcripts", "room1", "session.jsonl.zst");
    assert.ok(existsSync(restoredPath), "restored .jsonl.zst exists");
    assert.deepEqual(readFileSync(restoredPath), originalZst, "restored .jsonl.zst matches original bytes identically");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("external workspace symlink alias protects shared legacy upload when sibling session is deleted", async () => {
  const { r } = makeRig();
  const extRoot = mkdtempSync(join(tmpdir(), "monoid-ext-alias-"));
  const realRepo = join(extRoot, "real-repo");
  const linkRepo = join(extRoot, "link-repo");
  try {
    mkdirSync(join(realRepo, "uploads"), { recursive: true });
    symlinkSync(realRepo, linkRepo);

    const sharedName = "2026-12-11T10-00-00-abcdef-shared.png";
    const sharedRealPath = join(realRepo, "uploads", sharedName);
    const sharedLinkPath = join(linkRepo, "uploads", sharedName);
    writeFileSync(sharedRealPath, Buffer.from("shared-via-symlink"));

    const mReal = message({ threadTs: "1700000020.000100", ts: "1700000020.000100" });
    const mLink = message({ threadTs: "1700000021.000100", ts: "1700000021.000100" });
    await r.accept(mReal);
    await r.accept(mLink);
    await settle();
    const keyReal = sessionKey("cl", "C1", mReal.threadTs);
    const keyLink = sessionKey("cl", "C1", mLink.threadTs);
    r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(realRepo, keyReal);
    r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(linkRepo, keyLink);

    const tReal = r.store.sessionThreads(keyReal)[0]!.thread.id;
    const tLink = r.store.sessionThreads(keyLink)[0]!.thread.id;
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run(JSON.stringify([{ name: "shared.png", path: sharedRealPath, size: 18 }]), tReal);
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run(JSON.stringify([{ name: "shared.png", path: sharedLinkPath, size: 18 }]), tLink);

    // Deleting session on real path must NOT remove the file still referenced via symlink alias workspace.
    await deleteSession(r.hub, keyReal);
    assert.ok(existsSync(sharedRealPath), "shared upload preserved while symlink-alias sibling session survives");

    // Once the symlink-alias sibling session is also deleted, the untracked station upload is removed.
    await deleteSession(r.hub, keyLink);
    assert.ok(!existsSync(sharedRealPath), "shared upload removed after last sibling session is deleted");
  } finally {
    r.close();
    rmSync(extRoot, { recursive: true, force: true });
  }
});

test("multi-target recovery: newly added target Y verifies cleanly without deadlocking GC on target X evicted chats", async () => {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucketX = new Bucket();
  const bucketY = new Bucket();
  let failListY = true;
  const baseCfg = targetConfig();
  const baseTarget = baseCfg.backup.s3[0]!;
  const targetXCfg = {
    backup: {
      ...baseCfg.backup,
      s3: [{ ...baseTarget, id: "r2x", bucket: "archive-x" }],
    },
  };
  const targetYCfg = {
    backup: {
      ...baseCfg.backup,
      s3: [
        { ...baseTarget, id: "r2x", bucket: "archive-x" },
        { ...baseTarget, id: "r2y", bucket: "archive-y" },
      ],
    },
  };
  let useBoth = false;
  let now = 0;
  const clientFor = (t: { id: string }) => {
    const b = t.id === "r2y" ? bucketY : bucketX;
    const baseClient = b.client();
    if (t.id !== "r2y") return baseClient;
    return {
      ...baseClient,
      listPrefix: async (prefix: string) => {
        if (failListY) throw new Error("transient listPrefix failure on target Y");
        return baseClient.listPrefix(prefix);
      },
    };
  };
  const cloud = new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup: () => readBackupConfig(useBoth ? targetYCfg : targetXCfg),
    home: () => "ws",
    origin: () => "st",
    now: () => now,
    restoring: (k) => r.hub.restoring(k),
    transcriptCopy: (k) => transcriptCopy(r.hub, k),
    client: (t) => clientFor(t),
  });
  r.hub.cloudArchive = cloud;
  try {
    // s1 is sealed & evicted ONLY on target X.
    const s1 = await makeArchived(r, "1700000030.000100", { uniquePayload: "S1-ON-X" });
    const tSeal = s1.archivedAt + 14 * DAY_MS;
    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 1, evicted: 0 });
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 1 });

    // Now add target Y and seal s2 on both X and Y, then delete s2.
    useBoth = true;
    const s2 = await makeArchived(r, "1700000031.000100", { uniquePayload: "S2-ON-Y" });
    const tSeal2 = s2.archivedAt + 14 * DAY_MS;
    await cloud.upkeep(tSeal2);
    const r2y = r.store.cloudReceipts(s2.key).find((x) => x.targetId === "r2y");
    assert.ok(r2y !== undefined, "s2 sealed on target Y");
    const encKey = parseEncryptionKey(KEY);
    const m2y = JSON.parse(sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/conv/${r2y.archiveId}/manifest` }, bucketY.objects.get(r2y.manifestKey)!).toString("utf8")) as Manifest;
    const s2BlobY = m2y.attachments[0]!.key;

    await deleteSession(r.hub, s2.key);
    // While target Y listPrefix fails, target Y GC stays fail-closed (deferred).
    now = tSeal2 + 1000;
    await cloud.upkeep(now);
    assert.ok(bucketY.objects.has(s2BlobY), "target Y blob preserved while target Y recovery fails");

    // Once target Y listPrefix succeeds, target Y scope is verified and GC completes without deadlocking on s1.
    failListY = false;
    now = tSeal2 + 2000;
    await cloud.upkeep(now);
    assert.ok(!bucketY.objects.has(s2BlobY), "target Y blob reclaimed once target Y recovery verifies cleanly");
    assert.equal(r.store.cloudDeletePending(["r2y"]), 0);
  } finally {
    r.close();
  }
});

test("cloud_delete_queue rotates deferred items behind fresh items so 64 protected items never starve item 65", async () => {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucket = new Bucket();
  const protectedHash = createHash("sha256").update("PROTECTED").digest("hex");
  const cloud = new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup: () => readBackupConfig(targetConfig()),
    home: () => "ws",
    origin: () => "st",
    now: () => 1000,
    restoring: () => false,
    liveHeadFiles: async () => new Set([protectedHash]),
    client: () => bucket.client(),
  });
  try {
    // Seed 64 items referencing the transiently protected blob key + item #65 referencing an unprotected blob key.
    const encKey = parseEncryptionKey(KEY);
    const wsTag = createHash("sha256").update(Buffer.concat([Buffer.from("stillfail-s3-v1\0ws\0"), encKey, Buffer.from("ws")])).digest("hex").slice(0, 16);
    // Derive the exact blob key via a quick seed or put a fake unprotected key directly.
    const protectedKey = `live/${wsTag}/blobs/protected.enc`;
    const unprotectedKey = `live/${wsTag}/blobs/item65-unprotected.enc`;
    bucket.objects.set(protectedKey, Buffer.from("prot"));
    bucket.objects.set(unprotectedKey, Buffer.from("unprot"));
    // Use real liveHeadFiles blob key by letting CloudArchive pin the hash:
    const s1 = await makeArchived(r, "1700000040.000100", { uniquePayload: "PROTECTED" });
    const tSeal = s1.archivedAt + 14 * DAY_MS;
    await cloud.upkeep(tSeal);
    const r1 = r.store.cloudReceipts(s1.key)[0]!;
    const m1 = JSON.parse(sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/conv/${r1.archiveId}/manifest` }, bucket.objects.get(r1.manifestKey)!).toString("utf8")) as Manifest;
    const realProtectedKey = m1.attachments[0]!.key;
    // Remove s1 receipt so only liveHeadFiles transiently protects realProtectedKey.
    r.store.db.prepare("DELETE FROM cloud_archives").run();

    for (let i = 0; i < 64; i++) {
      r.store.cloudDeleteQueueEnqueueOne({
        targetId: "r2", ws: "ws", origin: "st", conversationKey: `c-${i}`, archiveId: `a-${i}`,
        manifestKey: "", manifestSha256: "", chatKey: "", candidates: [realProtectedKey],
      });
    }
    r.store.cloudDeleteQueueEnqueueOne({
      targetId: "r2", ws: "ws", origin: "st", conversationKey: "c-65", archiveId: "a-65",
      manifestKey: "", manifestSha256: "", chatKey: "", candidates: [unprotectedKey],
    });

    // Pass 1 processes items 1..64 (deferred, attempts bumped from 0 -> 1).
    await cloud.drainDeleteQueue();
    assert.ok(bucket.objects.has(realProtectedKey), "protected blob kept");
    // Pass 2 rotates item 65 (attempts=0) to the front and deletes unprotectedKey.
    await cloud.drainDeleteQueue();
    assert.ok(!bucket.objects.has(unprotectedKey), "item 65 rotated ahead and reclaimed without starvation");
    assert.ok(bucket.objects.has(realProtectedKey), "protected blob still kept");
  } finally {
    r.close();
  }
});

test("cancelled seal persists newly uploaded exclusive CAS to cloud_delete_queue while keeping shared CAS intact", async () => {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucket = new Bucket();
  let cancelOnManifestPut = false;
  const baseClient = bucket.client();
  const cloud = new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup: () => readBackupConfig(targetConfig()),
    home: () => "ws",
    origin: () => "st",
    now: () => 2000,
    restoring: (k) => r.hub.restoring(k),
    transcriptCopy: (k) => transcriptCopy(r.hub, k),
    client: () => ({
      ...baseClient,
      putObject: async (key: string, body: Buffer) => {
        if (cancelOnManifestPut && key.endsWith("/manifest.json.enc")) {
          throw new Error("simulated seal cancellation on manifest put");
        }
        return baseClient.putObject(key, body);
      },
    }),
  });
  r.hub.cloudArchive = cloud;
  try {
    // Seal s1 cleanly with SHARED-CANCEL.
    const s1 = await makeArchived(r, "1700000050.000100", { sharedPayload: "SHARED-CANCEL", uniquePayload: "S1-ONLY" });
    const tSeal1 = s1.archivedAt + 14 * DAY_MS;
    assert.deepEqual(await cloud.upkeep(tSeal1), { sealed: 1, evicted: 0 });
    const r1 = r.store.cloudReceipts(s1.key)[0]!;
    const encKey = parseEncryptionKey(KEY);
    const m1 = JSON.parse(sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/conv/${r1.archiveId}/manifest` }, bucket.objects.get(r1.manifestKey)!).toString("utf8")) as Manifest;
    const sharedKey = m1.attachments.find((a) => a.name === "shared.bin")!.key;
    const keysBeforeS2 = new Set(bucket.objects.keys());

    // Create s2 and cancel its seal on manifest PUT (after chunks, blobs, and chat blob were uploaded).
    const s2 = await makeArchived(r, "1700000051.000100", { sharedPayload: "SHARED-CANCEL", uniquePayload: "S2-EXCLUSIVE-CANCEL" });
    const tSeal2 = s2.archivedAt + 14 * DAY_MS;
    cancelOnManifestPut = true;
    await cloud.upkeep(tSeal2);
    assert.equal(r.store.cloudReceipts(s2.key).length, 0, "cancelled seal wrote no receipt");
    const uploadedByS2 = [...bucket.objects.keys()].filter((k) => !keysBeforeS2.has(k));
    assert.ok(uploadedByS2.length > 0, "s2 uploaded exclusive CAS objects before cancellation");
    assert.ok(r.store.cloudDeletePending(["r2"]) >= 1, "cancelled seal enqueued exclusive CAS candidates");

    // Drain delete queue: exclusive CAS objects uploaded by cancelled s2 are deleted, while s1's shared blob stays readable.
    await cloud.drainDeleteQueue();
    for (const k of uploadedByS2) {
      assert.ok(!bucket.objects.has(k), `cancelled seal exclusive CAS object ${k} reclaimed`);
    }
    assert.ok(bucket.objects.has(sharedKey), "shared CAS blob referenced by s1 remains intact");
    assert.equal(r.store.cloudDeletePending(["r2"]), 0);
  } finally {
    r.close();
  }
});

test("re-anchored multi-member archive recovers via manifest.members, protects shared CAS on C delete, and reads back from B", async () => {
  const { r, bucket, cloud, at } = makeRig();
  try {
    // Create multi-member conversation A + B (B joined to conv=A) and separate conversation C sharing a blob.
    const a = await makeArchived(r, "1700000060.000100", { sharedPayload: "SHARED-REANCHOR", uniquePayload: "A-ONLY" });
    const b = await makeArchived(r, "1700000061.000100", { sharedPayload: "SHARED-REANCHOR", uniquePayload: "B-ONLY" });
    const c = await makeArchived(r, "1700000062.000100", { sharedPayload: "SHARED-REANCHOR", uniquePayload: "C-ONLY" });
    // Bind B into conversation A so A is the original anchor and members = [A, B].
    r.store.db.prepare("UPDATE sessions SET conv = ? WHERE key = ?").run(a.key, b.key);

    const tSeal = Math.max(a.archivedAt, b.archivedAt, c.archivedAt) + 14 * DAY_MS;
    at(tSeal);
    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 2, evicted: 0 });
    at(tSeal + DAY_MS);
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 2 });

    const rA = r.store.cloudReceipts(a.key)[0]!;
    const rC = r.store.cloudReceipts(c.key)[0]!;
    const encKey = parseEncryptionKey(KEY);
    const mA = JSON.parse(sfb1Open(encKey, { ws: "ws", origin: "st", logicalPath: `archive/conv/${rA.archiveId}/manifest` }, bucket.objects.get(rA.manifestKey)!).toString("utf8")) as Manifest;
    const sharedKey = mA.attachments.find((x) => x.name === "shared.bin")!.key;
    assert.ok(mA.members.includes(a.key) && mA.members.includes(b.key), "manifest lists both A and B");

    // Delete original anchor A -> conversation re-anchors to surviving member B.
    await deleteSession(r.hub, a.key);
    assert.equal(r.store.cloudReceipts(b.key).length, 1, "evicted receipt re-anchored to B");

    // Simulate station restore without cloud_archives receipt for B.
    r.store.db.prepare("DELETE FROM cloud_archives WHERE conversation_key = ?").run(b.key);
    assert.equal(r.store.cloudReceipts(b.key).length, 0);

    // Delete C (which shares SHARED-REANCHOR) and run upkeep:
    // recovery must map manifest(conversationKey=A, members=[A, B]) to surviving anchor B, protect sharedKey, and delete C.
    await deleteSession(r.hub, c.key);
    at(tSeal + 2 * DAY_MS);
    await cloud.upkeep(tSeal + 2 * DAY_MS);
    assert.equal(r.store.cloudReceipts(b.key).length, 1, "B's receipt recovered via manifest.members");
    assert.ok(bucket.objects.has(sharedKey), "shared CAS blob protected by B's recovered receipt");
    assert.ok(!bucket.objects.has(rC.manifestKey), "C's manifest deleted");

    // Read back B from its recovered re-anchored archive.
    await cloud.bringBack(b.key);
    assert.equal(cloud.evicted(b.key), false, "B restored cleanly from re-anchored cloud archive");
    assert.ok(existsSync(join(b.workspace, "uploads", "shared.bin")), "B's shared attachment restored");
    assert.equal(readFileSync(join(b.workspace, "uploads", "shared.bin"), "utf8"), "SHARED-REANCHOR");
  } finally {
    r.close();
  }
});

test("seal() pre-marks chatAttempted and manifestAttempted so write-then-throw timeouts still clean up remote objects", async () => {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucket = new Bucket();
  const baseClient = bucket.client();
  let mode: "none" | "throw-after-chat" | "throw-after-manifest" = "none";
  const cloud = new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup: () => readBackupConfig(targetConfig()),
    home: () => "ws",
    origin: () => "st",
    now: () => 3000,
    restoring: (k) => r.hub.restoring(k),
    transcriptCopy: (k) => transcriptCopy(r.hub, k),
    client: () => ({
      ...baseClient,
      putStream: async (key: string, body: AsyncIterable<Buffer>) => {
        await baseClient.putStream(key, body);
        if (mode === "throw-after-chat" && key.endsWith("/chat.jsonl.zst.enc")) {
          throw new Error("simulated response timeout after chat write");
        }
      },
      putObject: async (key: string, body: Buffer) => {
        await baseClient.putObject(key, body);
        if (mode === "throw-after-manifest" && key.endsWith("/manifest.json.enc")) {
          throw new Error("simulated response timeout after manifest write");
        }
      },
    }),
  });
  r.hub.cloudArchive = cloud;
  try {
    const s1 = await makeArchived(r, "1700000070.000100", { uniquePayload: "TIMEOUT-CHAT" });
    const tSeal = s1.archivedAt + 14 * DAY_MS;

    // Case 1: putStream writes chat.jsonl.zst.enc to S3 and then throws timeout -> chatKey must be cleaned up!
    mode = "throw-after-chat";
    await cloud.upkeep(tSeal);
    assert.equal([...bucket.objects.keys()].filter((k) => k.endsWith("/chat.jsonl.zst.enc")).length, 0, "chatKey cleaned up after write-then-throw timeout");
    await cloud.drainDeleteQueue();
    assert.equal(bucket.objects.size, 0, "all exclusive CAS from timed-out chat seal reclaimed");

    // Case 2: putObject writes manifest.json.enc to S3 and then throws timeout -> both manifestKey and chatKey must be cleaned up!
    mode = "throw-after-manifest";
    await cloud.upkeep(tSeal + 1000);
    assert.equal([...bucket.objects.keys()].filter((k) => k.endsWith("/manifest.json.enc") || k.endsWith("/chat.jsonl.zst.enc")).length, 0, "manifestKey and chatKey cleaned up after write-then-throw timeout");
    await cloud.drainDeleteQueue();
    assert.equal(bucket.objects.size, 0, "all exclusive CAS from timed-out manifest seal reclaimed");
  } finally {
    r.close();
  }
});

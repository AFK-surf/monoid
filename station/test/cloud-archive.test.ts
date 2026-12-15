// The immutable cloud archive of archived conversations (src/replica/cloud-archive.ts): sealed into a transcript-carrying
// S3/R2 target, let go of the disk only past `evictArchivedAfterDays` and only while the archive checks out ("没有在云端
// 归档的，不删"), its chat, history and files brought back as they are read or the conversation is shown again.
import { CmftConnectRuntime } from "../src/comma/cmft.ts";
import { CMFT_READY } from "../src/store/cmft-retention.ts";
import { Admin } from "../src/api/admin.ts";
import { png4k } from "./cas-png.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { AGY_REMADE, AGY_SCRATCH, agyCli } from "../src/agents/agy-kept.ts";
import { agyConversations } from "../src/agents/agy.ts";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { ArchiveRead } from "../src/replica/archive-read.ts";
import { sfb1Seal } from "../src/replica/crypto.ts";
import { S3HttpError } from "../src/replica/s3.ts";
import { sessionReplays } from "../src/replica/cloud-deletes.ts";
import { catalogAccess, deleteRoutes } from "../src/replica/catalog-access.ts";
import { AGY_DERIVED, CloudArchive, CloudArchiveUnavailable, DAY_MS, EVICT_EVERY_MS, EVICT_MOST, keptOf, sameKept } from "../src/replica/cloud-archive.ts";
import { Copies, GATHER_MS } from "../src/replica/copies.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { dataDir as replicaDataDir } from "./replica-fakes.ts";
import { Exporter, nothingTold, type Told } from "./reference/replica-export.ts";
import { log } from "../src/ops/log.ts";
import { packed } from "../src/sessions/archive.ts";
import { ColdRooms } from "../src/sessions/cold.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { archive, archiveBy, expireArchived, transcriptCopy } from "../src/sessions/lifecycle.ts";
import { AUTO } from "../src/store/store.ts";
import { CLOUD_ROWS_PAGE, setCloudLastEvictAt, type CloudEvictPlan } from "../src/store/cloud-archive.ts";
import { targetsMoved } from "../src/replica/backup-config.ts";
import { takeTranscriptHints } from "../src/read/transcript.ts";
import { transcriptPathsSoon } from "../src/read/transcript-soon.ts";
import { Readers } from "../src/read/pool.ts";
import { CLOUD_CHAT_PENDING, CLOUD_TRANSCRIPTS_PENDING } from "../src/read/store.ts";
import { archiveCatalog, archivedObject, published } from "./cloud-archive-catalog.ts";
import { Bucket, ORIGIN, SUCCESSOR, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, message, reply, settle, testClock } from "./hub-fakes.ts";
import type { StoreChange } from "../src/store/rows.ts";


type Opts = { s3?: boolean; includeTranscripts?: boolean; days?: number; prefix?: string; encryptionKey?: string };

/// A rig whose hub keeps archived sessions cold, with a cloud archive over a bucket in memory. `cloudOf` makes another
/// over the same store (another station's origin, the ones it took the place of, another bucket name).
function rig(o: Opts = {}, clock?: ReturnType<typeof testClock>["clock"]) {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold, ...(clock ? { clock } : {}) });
  const bucket = new Bucket();
  let now = 0;
  const cloudOf = (c: { origin?: string; formerly?: string[]; bucket?: string; most?: { check?: number; seal?: number; evict?: number; evictEveryMs?: number } } = {}) => {
    const backup = () => readBackupConfig(o.s3 === false
      ? { backup: { evictArchivedAfterDays: o.days } }
      : targetConfig({ includeTranscripts: o.includeTranscripts, days: o.days, bucket: c.bucket, prefix: o.prefix, encryptionKey: o.encryptionKey }));
    const origin = c.origin ?? ORIGIN;
    const formerly = c.formerly ?? [];
    r.store.cloudDeleteRoutes = () => deleteRoutes(backup(), origin, formerly, "ws");
    return new CloudArchive({
      store: r.store, config: () => r.config, backup, home: () => "ws", origin: () => origin,
      now: () => now, restoring: (k) => r.hub.restoring(k), transcriptCopy: (k) => transcriptCopy(r.hub, k),
      formerly: () => formerly, client: (target) => bucket.client(target), most: c.most,
    });
  };
  const cloud = cloudOf();
  r.hub.cloudArchive = cloud;
  return { r, bucket, cloud, cloudOf, at: (ms: number) => (now = ms) };
}

/// An idle session with its history, a file sent in its chat, archived and packed.
async function archivedSession(r: Rig, ts = "1700000000.000100", runtimeId?: string) {
  const m = message({ threadTs: ts, ts });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "an answer" });
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  if (runtimeId !== undefined) r.store.db.prepare("UPDATE sessions SET runtime_session_id = ? WHERE key = ?").run(runtimeId, key);
  const transcript = join(r.config.profiles[0]!.home, "projects", "x", `${r.session(key).runtimeSessionId}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, `${'{"type":"user","message":{"content":"history"}}\n'.repeat(2000)}`);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  writeFileSync(join(workspace, "uploads", "shot.png"), "a picture");
  await archive(r.hub, key, true);
  const actor = r.hub.actor(r.session(key));
  await actor.evict();
  await actor.cleanArchive();
  await settle();
  // A week on, its workspace keeps only the files sent in its chat, on the disk again (expireArchived).
  await expireArchived(r.hub, r.session(key).archivedAt! + 7 * DAY_MS);
  assert.ok(existsSync(join(workspace, "uploads", "shot.png")));
  const thread = r.store.sessionThreads(key)[0]!.thread.id;
  return { m, key, transcript, workspace, thread };
}

const entriesOf = (r: Rig, thread: number) => r.store.db.prepare("SELECT * FROM entries WHERE thread = ? ORDER BY n").all(thread);
const turnsOf = (r: Rig, key: string) => r.store.db.prepare("SELECT * FROM turns WHERE session_key = ? ORDER BY started_at, rowid").all(key);
const evictedAt = (r: Rig, thread: number) => (r.store.db.prepare("SELECT cloud_evicted_at AS at FROM threads WHERE id = ?").get(thread) as { at: number | null }).at;
const receipts = (r: Rig, key: string) => r.store.cloudReceipts(r.store.conversationOf(key));
const onDisk = (transcript: string) => existsSync(transcript) || existsSync(packed(transcript));

test("no S3/R2 target, or none keeping transcripts: nothing is sealed and nothing leaves the disk", async () => {
  for (const o of [{ s3: false }, { includeTranscripts: false }] as Opts[]) {
    const { r, bucket, cloud } = rig(o);
    const { key, transcript, workspace, thread } = await archivedSession(r);
    const archivedAt = r.session(key).archivedAt!;
    assert.deepEqual(await cloud.upkeep(archivedAt + 100 * DAY_MS), { sealed: 0, evicted: 0 });
    assert.equal(bucket.objects.size, 0);
    assert.deepEqual(receipts(r, key), []);
    assert.ok(onDisk(transcript));
    assert.ok(existsSync(join(workspace, "uploads", "shot.png")));
    assert.equal(evictedAt(r, thread), null);
    await r.close();
  }
});

test("archived under 15 days: sealed into its cloud archive, nothing let go; past them, let go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, workspace, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const before = entriesOf(r, thread);
  assert.ok(before.length >= 2, "a person's message and the agent's answer");
  // Not even sealed in its first day: one shown again soon is never sent.
  assert.deepEqual(await cloud.upkeep(archivedAt + DAY_MS / 2), { sealed: 0, evicted: 0 });
  assert.equal(await cloud.upkeep(archivedAt + 14 * DAY_MS).then((d) => d.sealed), 1);
  const [receipt] = receipts(r, key);
  assert.ok(receipt !== undefined && receipt.hasChat && receipt.hasTranscripts && receipt.evictedAt === null);
  const { catalog, manifest } = await published(bucket, receipt);
  assert.equal(manifest.archiveId, receipt.archiveId);
  assert.equal(manifest.conversationKey, receipt.conversationKey);
  assert.match(manifest.chatBlob.key, /^b:r:[0-9a-f]{64}$/);
  const chatObject = await archivedObject(catalog, manifest.chatBlob.key);
  assert.ok(bucket.objects.has(chatObject), "the published chat has a bundle");
  assert.ok(onDisk(transcript) && existsSync(join(workspace, "uploads", "shot.png")) && evictedAt(r, thread) === null, "still on the disk at 14 days");
  // Sealed already: not sent again.
  const puts = bucket.puts;
  assert.deepEqual(await cloud.upkeep(archivedAt + 14.5 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.equal(bucket.puts, puts);
  assert.deepEqual(await cloud.upkeep(archivedAt + 15 * DAY_MS), { sealed: 0, evicted: 1 });
  assert.ok(!onDisk(transcript), "its exclusive transcript left the disk");
  assert.deepEqual(readdirSync(join(workspace, "uploads")), [], "the files sent in its chat left the disk");
  assert.ok(existsSync(workspace), "its session's directory stays");
  assert.ok(evictedAt(r, thread) !== null);
  const kept = entriesOf(r, thread);
  assert.equal(kept.length, 1, "its last entry stays, where its log goes on");
  assert.deepEqual(kept[0], before.at(-1));
  assert.equal(receipts(r, key)[0]!.evictedAt !== null, true);
  await r.close();
});

test("a conversation of a workspace this station left is held, never sealed into a fence", async (t) => {
  // (a station that left a workspace keeps its archived sessions as `retired:<id>`, which no fence takes)
  const { r, bucket, cloud } = rig();
  const { key, transcript } = await archivedSession(r);
  r.store.db.prepare("UPDATE sessions SET ws = 'retired:01M3HNG540559HJG7H4RCWW0TE' WHERE key = ?").run(key);
  const anchor = r.store.conversationOf(key);
  assert.equal(r.store.cloudConversation(anchor).blocked, "retired");
  const warned: string[] = [];
  t.mock.method(log, "warn", (_part: string, what: string) => { warned.push(what); });
  const archivedAt = r.session(key).archivedAt!;
  assert.deepEqual(await cloud.upkeep(archivedAt + 30 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.equal(bucket.puts, 0, "nothing sent");
  assert.ok(!warned.includes("archive batch deferred"), "no fence was tried");
  await assert.rejects(cloud.seal(anchor, readBackupConfig(targetConfig()).s3[0]!.id), /The conversation changed during seal/);
  assert.equal(bucket.puts, 0);
  assert.deepEqual(receipts(r, key), []);
  assert.ok(onDisk(transcript));
  await r.close();
});

test("a failed upload or fence update writes no receipt and lets nothing go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  bucket.failPuts = true;
  assert.deepEqual(await cloud.upkeep(archivedAt + 30 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.deepEqual(receipts(r, key), []);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  bucket.failPuts = false;
  bucket.rejectFenceUpdate = true;
  assert.deepEqual(await cloud.upkeep(archivedAt + 31 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.ok(bucket.rejectedFenceUpdates > 0, "the target rejected a versioned update");
  assert.deepEqual(receipts(r, key), []);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  bucket.rejectFenceUpdate = false;
  assert.deepEqual(await cloud.upkeep(archivedAt + 32 * DAY_MS), { sealed: 1, evicted: 1 });
  assert.ok(!onDisk(transcript));
  await r.close();
});

test("an archive whose target says its objects are gone, refused, or unreachable lets nothing go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  await cloud.upkeep(archivedAt + 2 * DAY_MS);
  assert.equal(receipts(r, key).length, 1);
  for (const head of ["refused", "offline", "missing"] as const) {
    bucket.head = head;
    assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false, head);
    assert.ok(onDisk(transcript), head);
    assert.equal(evictedAt(r, thread), null, head);
  }
  bucket.head = "ok";
  assert.equal((await cloud.upkeep(archivedAt + 30 * DAY_MS)).evicted, 1);
  await r.close();
});

test("shown again and gone on with: the old receipt no longer counts; sealed anew before anything goes", async () => {
  const { r, cloud } = rig();
  const { m, key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  await cloud.upkeep(archivedAt + 2 * DAY_MS);
  const first = receipts(r, key)[0]!;
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  await r.accept(reply(m, "1700000000.000200", "<@UBOT> one more thing", { addressed: true }));
  await settle();
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  await archive(r.hub, key, true);
  await settle();
  const later = r.session(key).archivedAt!;
  assert.ok(later >= archivedAt);
  // Its days counted from now: still on the disk 15 days after the first archiving, the old receipt stale.
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false, "the old receipt does not hold what was said since");
  assert.equal(evictedAt(r, thread), null);
  assert.equal((await cloud.upkeep(later + 2 * DAY_MS)).sealed, 1, "sealed again");
  assert.notEqual(receipts(r, key)[0]!.archiveId, first.archiveId);
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), true);
  await r.close();
});

test("a transcript another conversation goes on with is neither archived nor let go", async () => {
  const { r, cloud } = rig();
  const shared = "aaaaaaaa-0000-4000-8000-000000000001";
  const a = await archivedSession(r, "1700000000.000100", shared);
  // Another chat goes on with the same runtime session (shown, not archived).
  const m2 = message({ threadTs: "1700000001.000100", ts: "1700000001.000100", channel: "C2" });
  await r.accept(m2);
  await settle();
  const other = sessionKey("cl", "C2", m2.threadTs);
  r.store.db.prepare("UPDATE sessions SET runtime_session_id = ? WHERE key = ?").run(shared, other);
  const archivedAt = r.session(a.key).archivedAt!;
  assert.equal((await cloud.upkeep(archivedAt + 30 * DAY_MS)).evicted, 1, "the rest of it goes");
  assert.ok(existsSync(a.transcript) || existsSync(packed(a.transcript)), "the shared transcript stays");
  await r.close();
});

test("the archive checks other Claude projects again after a miss", async (t) => {
  const { r, cloud, bucket, at } = rig();
  t.after(() => r.close());
  const id = "late-transcript";
  const { key, transcript, workspace } = await archivedSession(r, undefined, id);
  const file = existsSync(packed(transcript)) ? packed(transcript) : transcript;
  const bytes = readFileSync(file);
  const home = r.config.profiles[0]!.home;
  takeTranscriptHints({ elsewhere: [[`${join(home, "projects")}\0${id}`, null]], rollouts: [], said: [] });
  const live = await transcriptPathsSoon("claude", r.config.dataDir, [home], [id], [workspace]);
  assert.deepEqual(live.paths, [], "an ordinary read still uses the miss");

  const now = at(r.session(key).archivedAt! + 16 * DAY_MS);
  assert.deepEqual(await cloud.upkeep(now), { sealed: 1, evicted: 1 });
  const { manifest } = await published(bucket, receipts(r, key)[0]!);
  const entry = manifest.transcripts.find((tr) => tr.path.endsWith(`/projects/x/${id}.jsonl${file === transcript ? "" : ".zst"}`));
  assert.equal(entry?.session, key);
  assert.equal(entry?.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.ok(!onDisk(transcript));
  await cloud.transcripts([key]);
  assert.deepEqual(readFileSync(file), bytes);
});

test("let go, then read: its chat, history and files come back byte for byte; shown again, all of it", async () => {
  const { r, cloud, at } = rig();
  const { key, transcript, workspace, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const entries = entriesOf(r, thread);
  const turns = turnsOf(r, key);
  const packedFile = existsSync(packed(transcript)) ? packed(transcript) : transcript;
  const history = readFileSync(packedFile);
  at(archivedAt + 16 * DAY_MS);
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  assert.ok(!existsSync(packedFile));
  assert.ok(turnsOf(r, key).length <= 1, "its latest turn stays");
  // A file of it is read from the archive as it is, nothing put on the disk.
  const got = await cloud.attachment(key, "shot.png");
  assert.ok(got !== null);
  const parts: Buffer[] = [];
  for await (const p of got.body) parts.push(p);
  assert.equal(Buffer.concat(parts).toString(), "a picture");
  assert.equal(await cloud.attachment(key, "none.png"), null);
  // Its chat read: back in the store as it was.
  await cloud.chats([thread]);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.equal(evictedAt(r, thread), null);
  // Read again soon: not let go again within a day of it.
  assert.equal((await cloud.upkeep(archivedAt + 16.5 * DAY_MS)).evicted, 0);
  // Its history read: back on the disk byte for byte.
  await cloud.transcripts([key]);
  assert.deepEqual(readFileSync(packedFile), history);
  assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), "a picture");
  assert.equal(r.store.cloudEvictedSession(key), false);
  // Let go again a day after it was read, the same archive (nothing new said).
  assert.equal((await cloud.upkeep(archivedAt + 18 * DAY_MS)).evicted, 1);
  assert.equal(entriesOf(r, thread).length, 1);
  // Shown again by hand: all of it back before it is shown.
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(r.session(key).archivedAt, null);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.deepEqual(turnsOf(r, key), turns);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(r.store.cloudEvictedSession(key), false);
  assert.equal(receipts(r, key)[0]!.evictedAt, null);
  await r.close();
});

test("shown again while its archive cannot be read: refused, it stays archived, nothing lost", async () => {
  const { r, bucket, cloud } = rig();
  const { key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  await cloud.upkeep(archivedAt + 16 * DAY_MS);
  assert.ok(evictedAt(r, thread) !== null);
  bucket.failGets = true;
  await assert.rejects(Promise.resolve(archive(r.hub, key, false)), /fetch failed/);
  assert.ok(r.session(key).archivedAt !== null, "it stays archived");
  assert.ok(evictedAt(r, thread) !== null, "still in its archive, to be brought back later");
  bucket.failGets = false;
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(r.session(key).archivedAt, null);
  assert.equal(evictedAt(r, thread), null);
  await r.close();
});

test("a target no longer configured: reading the chat says what to do", async () => {
  const { r, cloud } = rig();
  const { key, thread } = await archivedSession(r);
  await cloud.upkeep(r.session(key).archivedAt! + 16 * DAY_MS);
  const gone = new CloudArchive({
    store: r.store, config: () => r.config, backup: () => readBackupConfig({}), home: () => "ws", origin: () => "st", now: () => 0,
  });
  await assert.rejects(gone.chats([thread]), (e: Error) => e instanceof CloudArchiveUnavailable && /r2/.test(e.message));
  await r.close();
});

/// Antigravity conversation `id` of archived session `key`, kept in its profile's home: what it makes again, its scratch
/// and its plan.
function agyBrain(r: Rig, key: string, id: string) {
  r.store.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, 'cc', 0, 'agy')").run(key, id);
  const brain = join(dirname(agyConversations(r.config.profiles[0]!.home)), "brain", id);
  for (const d of AGY_DERIVED) {
    mkdirSync(join(brain, d), { recursive: true });
    writeFileSync(join(brain, d, "cache.bin"), "derived");
  }
  writeFileSync(join(brain, "plan.md"), "kept");
  return brain;
}

test("an archived Antigravity conversation's derived caches go; its scratch and what it ran by stay", async () => {
  const { r, cloud } = rig();
  const { key } = await archivedSession(r);
  const brain = agyBrain(r, key, "bbbbbbbb-0000-4000-8000-000000000002");
  assert.equal(await cloud.dropDerivedCaches(r.store.conversationOf(key)), AGY_REMADE.length);
  for (const d of AGY_REMADE) assert.ok(!existsSync(join(brain, d)));
  assert.equal(readFileSync(join(brain, AGY_SCRATCH, "cache.bin"), "utf8"), "derived", "its scratch stays: no archive holds it");
  assert.equal(readFileSync(join(brain, "plan.md"), "utf8"), "kept");
  await r.close();
});

test("an Antigravity conversation's scratch stays as its archive fails to upload, as it is sealed and as it is let go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript } = await archivedSession(r);
  const brain = agyBrain(r, key, "bbbbbbbb-0000-4000-8000-000000000003");
  const scratch = join(brain, AGY_SCRATCH, "cache.bin");
  const archivedAt = r.session(key).archivedAt!;
  bucket.failPuts = true;
  assert.deepEqual(await cloud.upkeep(archivedAt + 2 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.ok(existsSync(scratch), "upload failed: its scratch stays");
  bucket.failPuts = false;
  assert.deepEqual(await cloud.upkeep(archivedAt + 3 * DAY_MS), { sealed: 1, evicted: 0 });
  const [receipt] = receipts(r, key);
  assert.ok(receipt !== undefined);
  assert.ok(existsSync(scratch), "sealed: its scratch stays");
  assert.deepEqual(await cloud.upkeep(archivedAt + 30 * DAY_MS), { sealed: 0, evicted: 1 });
  assert.ok(!onDisk(transcript) && !existsSync(join(brain, "plan.md")), "let go: what its archive holds");
  assert.equal(readFileSync(scratch, "utf8"), "derived", "let go: its scratch stays all the same");
  await r.close();
});

test("an archived Antigravity conversation's caches reached through a link to another directory of the station stay", async () => {
  const { r, cloud } = rig();
  const { key } = await archivedSession(r);
  const id = "bbbbbbbb-0000-4000-8000-000000000004";
  r.store.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, 'cc', 0, 'agy')").run(key, id);
  const elsewhere = join(r.config.dataDir, "elsewhere");
  for (const d of AGY_REMADE) {
    mkdirSync(join(elsewhere, d), { recursive: true });
    writeFileSync(join(elsewhere, d, "theirs.bin"), "theirs");
  }
  const brain = join(dirname(agyConversations(r.config.profiles[0]!.home)), "brain", id);
  mkdirSync(dirname(brain), { recursive: true });
  symlinkSync(elsewhere, brain);
  assert.equal(await cloud.dropDerivedCaches(r.store.conversationOf(key)), 0);
  for (const d of AGY_REMADE) assert.equal(readFileSync(join(elsewhere, d, "theirs.bin"), "utf8"), "theirs");
  await r.close();
});

test("an Antigravity conversation whose scratch holds more than a walk takes (a checkout, deeper than it goes) is sealed all the same, its scratch not walked into and left where it is", async () => {
  const { r, cloud } = rig();
  const { key } = await archivedSession(r);
  const brain = agyBrain(r, key, "bbbbbbbb-0000-4000-8000-000000000005");
  let deep = join(brain, AGY_SCRATCH, "checkout");
  for (let i = 0; i < 40; i++) deep = join(deep, `d${i}`);
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "source.ts"), "deep");
  const archivedAt = r.session(key).archivedAt!;
  assert.deepEqual(await cloud.upkeep(archivedAt + 3 * DAY_MS), { sealed: 1, evicted: 0 }, "sealed, not cut short by its scratch");
  assert.deepEqual(await cloud.upkeep(archivedAt + 30 * DAY_MS), { sealed: 0, evicted: 1 });
  assert.ok(!existsSync(join(brain, "plan.md")), "what its archive holds is let go");
  assert.equal(readFileSync(join(deep, "source.ts"), "utf8"), "deep", "its scratch stays where it is");
  await r.close();
});

test("an archived Antigravity conversation's caches let go stay on the data directory's file system: one mounted in or as what is made again stays", { skip: (process.platform !== "linux" || process.getuid?.() !== 0) && "mounting a file system needs root on Linux" }, async (t) => {
  const { r, cloud } = rig();
  const { key } = await archivedSession(r);
  const brain = agyBrain(r, key, "bbbbbbbb-0000-4000-8000-000000000006");
  const [asIt, inIt] = AGY_REMADE.map((d) => join(brain, d)) as [string, string];
  const inner = join(inIt, "mnt");
  mkdirSync(inner);
  const mounted: string[] = [];
  try {
    for (const at of [asIt, inner]) {
      execFileSync("mount", ["-t", "tmpfs", "-o", "size=1m", "tmpfs", at], { stdio: "ignore" });
      mounted.push(at);
      writeFileSync(join(at, "theirs.bin"), "theirs");
    }
  } catch {
    for (const at of mounted) execFileSync("umount", [at], { stdio: "ignore" });
    t.skip("tmpfs cannot be mounted here");
    await r.close();
    return;
  }
  try {
    await cloud.dropDerivedCaches(r.store.conversationOf(key));
    for (const at of [asIt, inner]) assert.equal(readFileSync(join(at, "theirs.bin"), "utf8"), "theirs", `${at}: what the other file system keeps stays`);
    assert.ok(!existsSync(join(inIt, "cache.bin")), "what is on the data directory's goes");
  } finally {
    for (const at of mounted) execFileSync("umount", [at], { stdio: "ignore" });
  }
  await r.close();
});

test("the reader refuses a chat or history in its cloud archive; the station brings it back and reads the same bytes", async () => {
  const { r, cloud } = rig();
  const { key, thread } = await archivedSession(r);
  // (the reader finds the accounts' homes in config.json, as on a station)
  writeFileSync(join(r.dir, "config.json"), JSON.stringify(r.raw));
  const readers = new Readers(r.dir, 1);
  try {
    const entries = await readers.read("entries", { thread, params: [] }, "en");
    const letters = await readers.read("letters", { thread, params: [] }, "en");
    const timeline = await readers.read("timeline", { key, before: "100000", limit: "50", lang: "en" }, "en");
    assert.ok(JSON.parse(timeline).entries.length > 0, `a history to read: ${timeline.slice(0, 300)}`);
    assert.equal((await cloud.upkeep(r.session(key).archivedAt! + 16 * DAY_MS)).evicted, 1);
    // Without a way to bring it back, the reader's refusal says what to bring.
    await assert.rejects(readers.read("entries", { thread, params: [] }, "en"), (e: Error) => e.message === `${CLOUD_CHAT_PENDING}[${thread}]`);
    await assert.rejects(readers.read("timeline", { key, before: "100000", limit: "50", lang: "en" }, "en"), (e: Error) => e.message === `${CLOUD_TRANSCRIPTS_PENDING}["${key}"]`);
    readers.cloudBack = { chats: (t) => cloud.chats(t), transcripts: (k) => cloud.transcripts(k) };
    assert.equal(await readers.read("entries", { thread, params: [] }, "en"), entries, "the same page, byte for byte");
    assert.equal(await readers.read("letters", { thread, params: [] }, "en"), letters);
    assert.equal(await readers.read("timeline", { key, before: "100000", limit: "50", lang: "en" }, "en"), timeline);
  } finally {
    readers.close();
    await r.close();
  }
});

test("read back, then let go again: the same archive, nothing sent again, once its day of reading is over", async () => {
  const { r, bucket, cloud, at } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  const receipt = receipts(r, key)[0]!;
  const puts = bucket.puts;
  at(archivedAt + 16 * DAY_MS);
  await cloud.chats([thread]);
  await cloud.transcripts([key]);
  assert.ok(onDisk(transcript) && evictedAt(r, thread) === null);
  assert.deepEqual(await cloud.upkeep(archivedAt + 16.9 * DAY_MS), { sealed: 0, evicted: 0 }, "kept the day it was read");
  assert.deepEqual(await cloud.upkeep(archivedAt + 17.1 * DAY_MS), { sealed: 0, evicted: 1 }, "let go again");
  assert.equal(bucket.puts, puts, "nothing sent again");
  assert.equal(receipts(r, key)[0]!.archiveId, receipt.archiveId, "by the same archive");
  assert.ok(!onDisk(transcript));
  assert.equal(entriesOf(r, thread).length, 1);
  await r.close();
});

/// A receipt's `has_transcripts` as the table holds it (evicted or not).
const hasTranscriptsOf = (r: Rig, key: string) => (r.store.db.prepare("SELECT has_transcripts AS h FROM cloud_archives WHERE conversation_key = ?").get(r.store.conversationOf(key)) as { h: number }).h;

/// Let go, then only its chat read back: its session and receipt stay evicted while its thread is not (partly back).
async function partlyBack(r: Rig, cloud: CloudArchive, at: (ms: number) => number) {
  const s = await archivedSession(r);
  const archivedAt = r.session(s.key).archivedAt!;
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  const back = at(archivedAt + 16 * DAY_MS);
  await cloud.chats([s.thread]);
  assert.equal(evictedAt(r, s.thread), null, "its chat is back");
  assert.notEqual((r.store.db.prepare("SELECT cloud_evicted_at AS at FROM sessions WHERE key = ?").get(s.key) as { at: number | null }).at, null, "its session is not");
  assert.notEqual(receipts(r, s.key)[0]!.evictedAt, null, "its receipt stays evicted");
  assert.equal(hasTranscriptsOf(r, s.key), 1);
  return { ...s, back };
}

test("partly back with a transcript its archive does not hold: marked stale, then brought back whole, sealed anew and let go once", async () => {
  const { r, bucket, cloud, at } = rig();
  const { key, transcript, back } = await partlyBack(r, cloud, at);
  const first = receipts(r, key)[0]!;
  const since = '{"type":"user","message":{"content":"written since"}}\n';
  writeFileSync(transcript, since);
  assert.deepEqual(await cloud.upkeep(back + 1.1 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.ok(existsSync(transcript), "it stays on the disk");
  assert.equal(hasTranscriptsOf(r, key), 0, "its evicted receipt no longer counts");
  assert.deepEqual(await cloud.upkeep(back + 1.2 * DAY_MS), { sealed: 1, evicted: 1 }, "brought back whole, sealed anew, let go");
  assert.ok(!onDisk(transcript));
  const now = receipts(r, key)[0]!;
  assert.notEqual(now.archiveId, first.archiveId);
  assert.equal(now.hasTranscripts, true);
  assert.deepEqual(await cloud.upkeep(back + 1.3 * DAY_MS), { sealed: 0, evicted: 0 }, "nothing more to do");
  // (what that round sends is the old archive's cleanup; after it, nothing more is sent)
  const puts = bucket.puts;
  assert.deepEqual(await cloud.upkeep(back + 1.4 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.equal(bucket.puts, puts, "nothing sent again");
  await cloud.transcripts([key]);
  assert.equal(readFileSync(existsSync(transcript) ? transcript : packed(transcript)).length > 0, true);
  await r.close();
});

test("partly back with a file sent in its chat its archive does not hold: marked stale, then sealed anew and let go once", async () => {
  const { r, cloud, at } = rig();
  const { key, workspace, back } = await partlyBack(r, cloud, at);
  const first = receipts(r, key)[0]!;
  const later = join(workspace, "uploads", "later.png");
  mkdirSync(dirname(later), { recursive: true });
  writeFileSync(later, "another picture");
  assert.deepEqual(await cloud.upkeep(back + 1.1 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.ok(existsSync(later), "it stays on the disk");
  assert.equal(hasTranscriptsOf(r, key), 0, "its evicted receipt no longer counts");
  assert.deepEqual(await cloud.upkeep(back + 1.2 * DAY_MS), { sealed: 1, evicted: 1 }, "brought back whole, sealed anew, let go");
  assert.ok(!existsSync(later));
  assert.notEqual(receipts(r, key)[0]!.archiveId, first.archiveId);
  assert.deepEqual(await cloud.upkeep(back + 1.3 * DAY_MS), { sealed: 0, evicted: 0 }, "nothing more to do");
  await cloud.transcripts([key]);
  assert.equal(readFileSync(later, "utf8"), "another picture", "what was sent since comes back");
  await r.close();
});

test("a piece of a let go conversation's archive gone from the bucket: its evicted receipt still counts; one not evicted is sealed again", async () => {
  const { r, bucket, cloud, at } = rig();
  const { key, back } = await partlyBack(r, cloud, at);
  const { catalog, manifest } = await published(bucket, receipts(r, key)[0]!);
  const chunk = await archivedObject(catalog, manifest.transcripts[0]!.chunks[0]!.key);
  bucket.missing.add(chunk);
  assert.deepEqual(await cloud.upkeep(back + 1.1 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.equal(hasTranscriptsOf(r, key), 1, "the only archive of what was let go is not given up for a miss");
  // Wholly back, not evicted: a miss marks it to be sealed again.
  bucket.missing.delete(chunk);
  await cloud.transcripts([key]);
  assert.equal(receipts(r, key)[0]!.evictedAt, null);
  bucket.missing.add(chunk);
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false);
  assert.equal(hasTranscriptsOf(r, key), 0);
  await r.close();
});

test("a platform's thread that goes on while it is in its archive: numbered on, never over an archived message; sealed again before it goes again", async () => {
  const { r, cloud } = rig();
  const { m, key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const before = entriesOf(r, thread) as { n: number; text: string | null }[];
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  const first = receipts(r, key)[0]!;
  // Said in the thread meanwhile, not to its agent: recorded, the agent left asleep.
  await r.accept(reply(m, "1700000000.000300", "a word while it is away"));
  await settle();
  assert.ok(r.session(key).archivedAt !== null, "still archived");
  const kept = entriesOf(r, thread) as { n: number; text: string | null }[];
  const last = before.at(-1)!.n;
  assert.deepEqual(kept.map((e) => e.n), [last, last + 1], "numbered on after the last one kept");
  assert.equal(kept.at(-1)!.text, "a word while it is away");
  // Read: what the archive holds and what came since, each once, in order.
  await cloud.chats([thread]);
  const read = entriesOf(r, thread) as { n: number; text: string | null }[];
  assert.deepEqual(read.map((e) => e.n), [...before.map((e) => e.n), last + 1]);
  assert.deepEqual(read.slice(0, before.length), before);
  // The old receipt no longer holds it: nothing goes by it.
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false);
  // Due again: brought back whole, sealed anew with what came since, let go again.
  const later = await cloud.upkeep(archivedAt + 30 * DAY_MS);
  assert.equal(later.evicted, 1);
  assert.ok(later.sealed >= 1);
  assert.notEqual(receipts(r, key)[0]!.archiveId, first.archiveId);
  await cloud.chats([thread]);
  assert.deepEqual((entriesOf(r, thread) as { n: number }[]).map((e) => e.n), read.map((e) => e.n), "nothing of it lost");
  await r.close();
});

test("shown again while its upkeep lets it go: one after the other, never both at once", async () => {
  const { r, bucket, cloud, cloudOf, at } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const entries = entriesOf(r, thread);
  assert.equal((await cloud.upkeep(archivedAt + 2 * DAY_MS)).sealed, 1);
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const clientFor = bucket.client.bind(bucket);
  bucket.client = (target) => {
    const client = clientFor(target);
    return { ...client, getRange: async (...args) => {
      entered.resolve();
      await held.promise;
      return client.getRange(...args);
    } };
  };
  at(archivedAt + 16 * DAY_MS);
  const raced = cloudOf();
  r.hub.cloudArchive = raced;
  const upkeep = raced.upkeep(archivedAt + 16 * DAY_MS);
  try {
    await Promise.race([entered.promise, upkeep.then(() => assert.fail("eviction did not read the bundle"))]);
  } catch (error) {
    held.resolve();
    await upkeep;
    throw error;
  }
  // Shown again while the eviction waits on its target.
  const shown = Promise.resolve(archive(r.hub, key, false));
  held.resolve();
  const done = await upkeep;
  await shown;
  await r.hub.waitRestore(key);
  // (one lock a conversation: either the showing came first and nothing went, or it went and came back whole after)
  assert.ok(done.evicted === 0 || done.evicted === 1);
  assert.equal(r.session(key).archivedAt, null);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(r.store.cloudEvictedSession(key), false);
  await r.close();
});

test("let go, then shown again while it is still letting go: brought back after, all of it", async () => {
  const { r, cloud } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const entries = entriesOf(r, thread);
  // Both asked at once: the upkeep lets it go, the showing brings it back after it (one lock a conversation).
  const upkeep = cloud.upkeep(archivedAt + 16 * DAY_MS);
  await settle(5);
  const shown = Promise.resolve(archive(r.hub, key, false));
  await upkeep;
  await shown;
  await r.hub.waitRestore(key);
  assert.equal(r.session(key).archivedAt, null);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(r.store.cloudEvictedSession(key), false);
  await r.close();
});

test("archived by the station, let go, then said to again (no mention): all of it back before its runtime goes on; not reached, it does not start", async () => {
  for (const reachable of [true, false]) {
    const { r, bucket, cloud, at } = rig();
    const { m, key, transcript, thread } = await archivedSession(r);
    // (as the station archives it: a word in its thread brings it back by itself, store `#bringBack`)
    r.store.db.prepare("UPDATE sessions SET archived_by = ? WHERE key = ?").run(AUTO, key);
    const archivedAt = r.session(key).archivedAt!;
    at(archivedAt + 16 * DAY_MS);
    assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
    const opened = r.claude.count();
    let onDiskAtOpen: boolean | null = null;
    r.claude.openGate = async () => { onDiskAtOpen = onDisk(transcript); };
    bucket.failGets = !reachable;
    await r.accept(reply(m, "1700000000.000400", "and one more thing"));
    await settle();
    if (reachable) {
      assert.equal(r.claude.count(), opened + 1, "its runtime went on");
      assert.equal(onDiskAtOpen, true, "with its transcript back before it opened");
      assert.equal(evictedAt(r, thread), null);
      assert.equal(r.store.cloudEvictedSession(key), false);
    } else {
      assert.equal(r.claude.count(), opened, "no runtime started without what it ran by");
      assert.equal(onDisk(transcript), false);
      assert.ok(r.store.cloudEvictedSession(key), "still in its archive, nothing lost");
    }
    await r.close();
  }
});

test("a station restored from a copy, with no receipts, finds the archives of the station it replaced and reads them", async () => {
  const { r, cloud, cloudOf, at } = rig({ prefix: "team A/中文" });
  const { key, thread } = await archivedSession(r);
  const entries = entriesOf(r, thread);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
  // (the rows came with the copy; the receipts did not)
  r.store.db.exec("DELETE FROM cloud_archives");
  const restored = cloudOf({ origin: SUCCESSOR, formerly: [ORIGIN] });
  r.hub.cloudArchive = restored;
  await restored.chats([thread]);
  assert.deepEqual(entriesOf(r, thread), entries);
  const [found] = receipts(r, key);
  assert.equal(found!.origin, ORIGIN, "by the station that sealed it");
  await r.close();
});

test("its history read back before its chat: every turn comes back with the chat; wholly back once both are", async () => {
  const { r, cloud, at } = rig();
  const { key, thread } = await archivedSession(r);
  const turns = turnsOf(r, key);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  await cloud.upkeep(archivedAt + 16 * DAY_MS);
  await cloud.transcripts([key]);
  assert.notEqual(receipts(r, key)[0]!.evictedAt, null, "not wholly back yet");
  await cloud.chats([thread]);
  assert.deepEqual(turnsOf(r, key), turns);
  const back = receipts(r, key)[0]!;
  assert.equal(back.evictedAt, null, "wholly back");
  assert.equal(back.touchedAt, archivedAt + 16 * DAY_MS, "read now: its eviction waits");
  await r.close();
});

test("a truncated, corrupt, or changed chat bundle leaves the chat evicted", async () => {
  const { r, bucket, cloud, at } = rig();
  const { key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
  const { catalog, manifest } = await published(bucket, receipts(r, key)[0]!);
  const chatKey = await archivedObject(catalog, manifest.chatBlob.key);
  const whole = bucket.objects.get(chatKey)!;
  bucket.requireRangeKey = chatKey;
  for (const broken of [whole.subarray(0, whole.length - 40), Buffer.concat([whole.subarray(0, 30), Buffer.alloc(whole.length - 30)])]) {
    bucket.objects.set(chatKey, broken);
    await assert.rejects(cloud.chats([thread]));
    assert.equal(entriesOf(r, thread).length, 1, "only the entry kept");
    assert.notEqual(evictedAt(r, thread), null);
  }
  bucket.objects.set(chatKey, whole);
  let changed = false;
  bucket.beforeRange = (key, etag) => {
    if (key === chatKey && etag !== undefined && !changed) {
      const updated = Buffer.from(whole);
      updated[0] = updated[0]! ^ 1;
      bucket.objects.set(chatKey, updated);
      changed = true;
    }
  };
  await assert.rejects(cloud.chats([thread]), /412/);
  assert.equal(changed, true, "the second range carries the original version");
  assert.equal(entriesOf(r, thread).length, 1);
  assert.notEqual(evictedAt(r, thread), null);
  bucket.objects.set(chatKey, whole);
  delete bucket.beforeRange;
  const before = bucket.ranges.length;
  await cloud.chats([thread]);
  const ranges = bucket.ranges.slice(before).filter((range) => range.key === chatKey);
  assert.ok(ranges.length > 1 && ranges.every((range) => range.length < whole.length), "the bundle is read in bounded ranges");
  assert.equal(evictedAt(r, thread), null);
  await r.close();
});

test("a piece of its archive gone from the bucket: nothing let go, never taken for held again; another bucket under the same id is sent everything", async () => {
  const { r, bucket, cloud, cloudOf, at } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 2 * DAY_MS)).sealed, 1);
  const first = await published(bucket, receipts(r, key)[0]!);
  const chunkRef = first.manifest.transcripts[0]!.chunks[0]!.key;
  const chunk = await archivedObject(first.catalog, chunkRef);
  bucket.missing.add(chunk);
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(receipts(r, key)[0]!.hasTranscripts, false, "sealed again next round");
  bucket.missing.delete(chunk);
  bucket.objects.delete(chunk);
  const puts = bucket.puts;
  assert.equal((await cloud.upkeep(archivedAt + 3 * DAY_MS)).sealed, 1);
  const repaired = await published(bucket, receipts(r, key)[0]!);
  assert.equal(repaired.manifest.transcripts[0]!.chunks[0]!.key, chunkRef, "the same transcript content");
  const replacement = await archivedObject(repaired.catalog, chunkRef);
  assert.notEqual(replacement, chunk, "an immutable object gets a fresh key");
  assert.ok(bucket.objects.has(replacement), "the missing piece sent again");
  assert.ok(bucket.puts > puts);
  // The same id at another bucket: nothing it holds is taken for held there.
  r.store.db.prepare("UPDATE cloud_archives SET has_transcripts = 0").run();
  const moved = cloudOf({ bucket: "elsewhere" });
  const before = bucket.puts;
  await moved.seal(r.store.conversationOf(key), "r2");
  assert.ok(bucket.puts - before >= 3, "chunks, chat and manifest sent again for the other bucket");
  const elsewhere = await published(bucket, receipts(r, key)[0]!, readBackupConfig(targetConfig({ bucket: "elsewhere" })).s3[0]!);
  const movedChunk = await archivedObject(elsewhere.catalog, elsewhere.manifest.transcripts[0]!.chunks[0]!.key);
  assert.ok(bucket.objectsFor("elsewhere").has(movedChunk), "the other bucket has the transcript");
  await r.close();
});

test("a target holding the only archive of a conversation let go cannot be removed or pointed elsewhere", async () => {
  const { r, cloud, at } = rig();
  const { key } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  await cloud.upkeep(archivedAt + 16 * DAY_MS);
  const before = readBackupConfig(targetConfig());
  assert.deepEqual(targetsMoved(before, targetConfig().backup), []);
  assert.deepEqual(targetsMoved(before, targetConfig({ bucket: "elsewhere" }).backup), ["r2"]);
  assert.deepEqual(targetsMoved(before, { s3: [] }), ["r2"]);
  assert.equal(r.store.cloudStranded(["r2"]), 1);
  assert.equal(r.store.cloudStranded([]), 0);
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(r.store.cloudStranded(["r2"]), 0, "shown again: nothing holds it to that target");
  await r.close();
});

test("a chat its connect keeps out of the lists stays out as its old cards come back", async () => {
  const { r, cloud, at } = rig();
  const { key, thread } = await archivedSession(r);
  // (an old options card of its agent among what went, answered since)
  r.store.db.prepare(`INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at, options) VALUES (?, 0, 'message', 'old-card', 'agent', ?, 'pick', 1, '[{"label":"a"}]')`).run(thread, key);
  r.store.db.prepare("DELETE FROM pending_cards WHERE thread = ?").run(thread);
  r.store.db.prepare("UPDATE threads SET default_hidden = 1 WHERE id = ?").run(thread);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1, JSON.stringify(r.store.cloudConversation(r.store.conversationOf(key)).blocked));
  await cloud.chats([thread]);
  assert.equal((r.store.db.prepare("SELECT default_hidden AS h FROM threads WHERE id = ?").get(thread) as { h: number }).h, 1);
  assert.equal(r.store.db.prepare("SELECT 1 FROM pending_cards WHERE thread = ?").get(thread), undefined, "no card asks again");
  await r.close();
});

test("the files sent in a chat working in a person's own directory are neither archived nor let go", async () => {
  const { r, cloud, at } = rig();
  const { key } = await archivedSession(r);
  const own = mkdtempSync(join(tmpdir(), "own-repo-"));
  mkdirSync(join(own, "uploads"));
  writeFileSync(join(own, "uploads", "theirs.txt"), "the person's own");
  r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(own, key);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
  assert.equal(readFileSync(join(own, "uploads", "theirs.txt"), "utf8"), "the person's own");
  rmSync(own, { recursive: true, force: true });
  await r.close();
});

test("its upkeep is started on the archive's beat, never waited on there, and stopped with the station", async () => {
  const { r, bucket, cloud } = rig();
  const { key } = await archivedSession(r);
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  bucket.beforePut = async () => {
    entered.resolve();
    await held.promise;
  };
  const upkeep = cloud.upkeep.bind(cloud);
  const rounds: ReturnType<typeof upkeep>[] = [];
  cloud.upkeep = (now) => {
    const round = upkeep(now);
    rounds.push(round);
    return round;
  };
  try {
    cloud.kick(r.session(key).archivedAt! + 2 * DAY_MS);
    cloud.kick(r.session(key).archivedAt! + 2 * DAY_MS);
    assert.equal(rounds.length, 1);
    await Promise.race([entered.promise, rounds[0]!.then(() => assert.fail("upkeep did not write its target"))]);
    const stopped = cloud.stop();
    held.resolve();
    await stopped;
    assert.equal(receipts(r, key).length, 0, "the stopped round publishes no receipt");
  } finally {
    held.resolve();
    delete bucket.beforePut;
  }
  await r.close();
});

test("a station stopping while a conversation's chat is sent: its seal refused, nothing thrown out of the station", async () => {
  const { r, bucket, cloud, cloudOf } = rig();
  const { key, thread } = await archivedSession(r);
  const anchor = r.store.conversationOf(key);
  const entry = r.store.db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'person', 'lin@example.com', ?, ?)");
  for (let n = 10; n < 10 + CLOUD_ROWS_PAGE + 1; n++) entry.run(thread, n, `more-${n}`, "x".repeat(1200), n);
  const clientFor = bucket.client.bind(bucket);
  let interrupted = false;
  bucket.client = (target) => {
    const client = clientFor(target);
    return { ...client, putStream: (k, s) => {
      if (k.includes("/objects/chat/")) {
        interrupted = true;
        void cloud.stop();
      }
      return client.putStream(k, s);
    } };
  };
  // (an `error` with no listener: thrown out of an event, it ended the station)
  const thrown: unknown[] = [];
  const heard = (e: unknown) => thrown.push(e);
  process.on("uncaughtException", heard);
  process.on("unhandledRejection", heard);
  try {
    await assert.rejects(cloud.seal(anchor, "r2"), /the station is stopping/);
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("uncaughtException", heard);
    process.off("unhandledRejection", heard);
  }
  assert.equal(interrupted, true, "stopped in the streaming chat upload");
  assert.deepEqual(thrown, []);
  assert.equal(receipts(r, key).length, 0);
  assert.ok(![...bucket.objects.keys()].some((k) => k.includes("/objects/chat/")), "no partial chat object left");
  bucket.client = clientFor;
  await cloudOf().seal(anchor, "r2");
  assert.equal(receipts(r, key).length, 1, "sealed whole by the next station");
  await r.close();
});

test("a round that stops at its bound goes on next round from the first conversation it did not look at", async () => {
  const { r, cloudOf } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const cloud = cloudOf({ most: { check: 1 } });
  const later = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 2 * DAY_MS;
  assert.equal((await cloud.upkeep(later)).sealed, 1);
  assert.equal((await cloud.upkeep(later)).sealed, 1, "the other one, not skipped");
  assert.equal(receipts(r, one.key).length + receipts(r, two.key).length, 2);
  await r.close();
});

test("conversations are let go a round's worth at a time, the rounds between sealing as before; a round letting none go holds back none after it", async () => {
  assert.equal(EVICT_MOST, 64);
  assert.equal(EVICT_EVERY_MS, 2 * 60 * 60_000);
  const { r, cloudOf, at } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const cloud = cloudOf({ most: { seal: 1, evict: 1 } });
  r.hub.cloudArchive = cloud;
  const t = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 16 * DAY_MS;
  at(t);
  assert.deepEqual(await cloud.upkeep(t), { sealed: 1, evicted: 1 }, "the first round lets go at once");
  assert.equal(r.store.cloudEvictedSession(one.key), true);
  // Ten minutes on: the other is sealed, but none let go until the round's time has passed.
  at(t + 10 * 60_000);
  assert.deepEqual(await cloud.upkeep(t + 10 * 60_000), { sealed: 1, evicted: 0 });
  assert.equal(receipts(r, two.key).length, 1, "sealed as before");
  assert.equal(r.store.cloudEvictedSession(two.key), false);
  at(t + EVICT_EVERY_MS - 1);
  assert.equal((await cloud.upkeep(t + EVICT_EVERY_MS - 1)).evicted, 0, "not yet");
  at(t + EVICT_EVERY_MS);
  assert.equal((await cloud.upkeep(t + EVICT_EVERY_MS)).evicted, 1, "let go once the time passed");
  assert.equal(r.store.cloudEvictedSession(two.key), true);
  await r.close();
});

test("a round letting none go holds back no round after it", async () => {
  const { r, cloud, at } = rig();
  const { key } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  // (sealed, not yet due: none let go)
  at(archivedAt + 15 * DAY_MS - 30 * 60_000);
  assert.deepEqual(await cloud.upkeep(archivedAt + 15 * DAY_MS - 30 * 60_000), { sealed: 1, evicted: 0 });
  at(archivedAt + 15 * DAY_MS + 30 * 60_000);
  assert.deepEqual(await cloud.upkeep(archivedAt + 15 * DAY_MS + 30 * 60_000), { sealed: 0, evicted: 1 }, "due within the hour, let go");
  await r.close();
});

test("evictNow lets a conversation go while upkeep's rounds wait to", async () => {
  const { r, cloudOf, at } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const cloud = cloudOf({ most: { evict: 1 } });
  r.hub.cloudArchive = cloud;
  const t = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 16 * DAY_MS;
  at(t);
  assert.deepEqual(await cloud.upkeep(t), { sealed: 2, evicted: 1 });
  const left = r.store.cloudEvictedSession(one.key) ? two.key : one.key;
  at(t + 10 * 60_000);
  assert.deepEqual(await cloud.upkeep(t + 10 * 60_000), { sealed: 0, evicted: 0 }, "the round waits");
  assert.equal(await cloud.evictNow(r.store.conversationOf(left)), true, "asked by hand, at once");
  assert.equal(r.store.cloudEvictedSession(left), true);
  await r.close();
});

test("a clock set back holds back no round's letting go", async () => {
  const { r, cloudOf, at } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const cloud = cloudOf({ most: { evict: 1 } });
  r.hub.cloudArchive = cloud;
  const t = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 17 * DAY_MS;
  at(t);
  assert.equal((await cloud.upkeep(t)).evicted, 1);
  at(t - 60 * 60_000);
  assert.equal((await cloud.upkeep(t - 60 * 60_000)).evicted, 1, "an hour back: not held back");
  await r.close();
});

test("evictEveryMs 0: every round may let conversations go", async () => {
  const { r, cloudOf, at } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const cloud = cloudOf({ most: { evict: 1, evictEveryMs: 0 } });
  r.hub.cloudArchive = cloud;
  const t = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 16 * DAY_MS;
  at(t);
  assert.equal((await cloud.upkeep(t)).evicted, 1);
  at(t + 10 * 60_000);
  assert.equal((await cloud.upkeep(t + 10 * 60_000)).evicted, 1);
  await r.close();
});

/// A station whose store and rounds read one clock (as a station's do), two conversations archived, one let go by a
/// first `CloudArchive` at `t`; `again` makes another over the same store, as the station started again makes.
async function restarted(most: { evictEveryMs?: number } = {}) {
  const timer = testClock();
  await timer.adjust(1000);
  const { r, cloudOf, at } = rig({}, timer.clock);
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const first = cloudOf({ most: { seal: 1, evict: 1 } });
  r.hub.cloudArchive = first;
  await timer.adjust(16 * DAY_MS);
  const t = r.store.now();
  at(t);
  assert.deepEqual(await first.upkeep(t), { sealed: 1, evicted: 1 }, "the first round lets go at once");
  assert.equal(r.store.cloudLastEvictAt(), t, "kept");
  await first.stop();
  const again = () => {
    const next = cloudOf({ most: { seal: 1, evict: 1, ...most } });
    r.hub.cloudArchive = next;
    return next;
  };
  return { r, one, two, t, at, again, first };
}

test("a station started again keeps the time between rounds letting conversations go: sealing goes on, none let go until it passed", async () => {
  const { r, one, two, t, at, again } = await restarted();
  assert.equal(r.store.cloudEvictedSession(one.key), true);
  const next = again();
  at(t + 5 * 60_000);
  assert.deepEqual(await next.upkeep(t + 5 * 60_000), { sealed: 1, evicted: 0 }, "five minutes after: the other sealed, none let go");
  assert.equal(receipts(r, two.key).length, 1, "sealed as before");
  assert.equal(r.store.cloudEvictedSession(two.key), false);
  at(t + EVICT_EVERY_MS - 1);
  assert.equal((await next.upkeep(t + EVICT_EVERY_MS - 1)).evicted, 0, "not yet");
  at(t + EVICT_EVERY_MS);
  assert.equal((await next.upkeep(t + EVICT_EVERY_MS)).evicted, 1, "let go once the time passed");
  assert.equal(r.store.cloudEvictedSession(two.key), true);
  await r.close();
});

test("a station started again with its clock set back, or no time between rounds, holds back nothing", async () => {
  {
    const { r, two, t, at, again } = await restarted();
    const next = again();
    at(t - 1000);
    assert.deepEqual(await next.upkeep(t - 1000), { sealed: 1, evicted: 1 }, "a clock set back: not held back");
    assert.equal(r.store.cloudEvictedSession(two.key), true);
    await r.close();
  }
  {
    const { r, two, t, at, again } = await restarted({ evictEveryMs: 0 });
    const next = again();
    at(t + 5 * 60_000);
    assert.deepEqual(await next.upkeep(t + 5 * 60_000), { sealed: 1, evicted: 1 }, "evictEveryMs 0: not held back");
    assert.equal(r.store.cloudEvictedSession(two.key), true);
    await r.close();
  }
});

test("a station started again keeps the time between rounds though the one let go came back whole since", async () => {
  const { r, one, two, t, at, again, first } = await restarted();
  at(t + 60_000);
  await first.chats([one.thread]);
  await first.transcripts([one.key]);
  assert.equal(r.store.cloudEvictedSession(one.key), false, "back on the disk");
  assert.equal((r.store.db.prepare("SELECT COUNT(*) AS c FROM cloud_archives WHERE evicted_at IS NOT NULL").get() as { c: number }).c, 0, "no receipt says any was let go");
  assert.equal(r.store.cloudLastEvictAt(), t, "the round's time kept");
  const next = again();
  at(t + 5 * 60_000);
  assert.deepEqual(await next.upkeep(t + 5 * 60_000), { sealed: 1, evicted: 0 }, "five minutes after: the other sealed, none let go");
  assert.equal(r.store.cloudEvictedSession(two.key), false);
  at(t + EVICT_EVERY_MS);
  assert.equal((await next.upkeep(t + EVICT_EVERY_MS)).evicted, 1, "let go once the time passed");
  assert.equal(r.store.cloudEvictedSession(two.key), true);
  await r.close();
});

test("evictNow keeps no time between rounds: a station started again lets the rest go at once", async () => {
  const timer = testClock();
  await timer.adjust(1000);
  const { r, cloudOf, at } = rig({}, timer.clock);
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const first = cloudOf({ most: { evict: 0 } });
  r.hub.cloudArchive = first;
  await timer.adjust(16 * DAY_MS);
  const t = r.store.now();
  at(t);
  assert.deepEqual(await first.upkeep(t), { sealed: 2, evicted: 0 }, "sealed, none let go by the round");
  assert.equal(await first.evictNow(r.store.conversationOf(one.key)), true, "asked by hand");
  assert.equal(r.store.cloudLastEvictAt(), null, "no round let any go");
  await first.stop();
  const next = cloudOf({ most: { evict: 1 } });
  r.hub.cloudArchive = next;
  at(t + 5 * 60_000);
  assert.deepEqual(await next.upkeep(t + 5 * 60_000), { sealed: 0, evicted: 1 }, "not held back");
  assert.equal(r.store.cloudEvictedSession(two.key), true);
  await r.close();
});

test("a round's time is kept with its eviction, in one transaction: refused, the conversation stays; evictNow keeps none", async () => {
  const timer = testClock();
  await timer.adjust(1000);
  const { r, cloudOf, at } = rig({}, timer.clock);
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const three = await archivedSession(r, "1700000004.000100");
  const first = cloudOf({ most: { evict: 1 } });
  r.hub.cloudArchive = first;
  await timer.adjust(16 * DAY_MS);
  const t = r.store.now();
  at(t);
  r.store.db.exec(`CREATE TRIGGER no_cooldown_in BEFORE INSERT ON cloud_evict_cooldown BEGIN SELECT RAISE(ABORT, 'no cooldown'); END;
    CREATE TRIGGER no_cooldown_up BEFORE UPDATE ON cloud_evict_cooldown BEGIN SELECT RAISE(ABORT, 'no cooldown'); END;`);
  assert.deepEqual(await first.upkeep(t), { sealed: 3, evicted: 0 }, "its time refused: none let go");
  for (const s of [one, two, three]) assert.equal(r.store.cloudEvictedSession(s.key), false, "each still on the disk");
  assert.equal((r.store.db.prepare("SELECT COUNT(*) AS c FROM cloud_archives WHERE evicted_at IS NOT NULL").get() as { c: number }).c, 0, "no receipt says any was let go");
  assert.equal(await first.evictNow(r.store.conversationOf(one.key)), true, "by hand: no time written, so not refused");
  assert.equal(r.store.cloudLastEvictAt(), null);
  r.store.db.exec("DROP TRIGGER no_cooldown_in; DROP TRIGGER no_cooldown_up");
  at(t + 60_000);
  assert.deepEqual(await first.upkeep(t + 60_000), { sealed: 0, evicted: 1 }, "let go once it may be kept");
  assert.equal(r.store.cloudLastEvictAt(), t + 60_000, "kept with it");
  await first.stop();
  const next = cloudOf({ most: { evict: 1 } });
  r.hub.cloudArchive = next;
  at(t + 6 * 60_000);
  assert.deepEqual(await next.upkeep(t + 6 * 60_000), { sealed: 0, evicted: 0 }, "started again within the time: held");
  assert.equal([two, three].filter((s) => r.store.cloudEvictedSession(s.key)).length, 1, "one still on the disk");
  at(t + 60_000 + EVICT_EVERY_MS);
  assert.equal((await next.upkeep(t + 60_000 + EVICT_EVERY_MS)).evicted, 1, "let go once the time passed");
  for (const s of [two, three]) assert.equal(r.store.cloudEvictedSession(s.key), true);
  await r.close();
});

test("a station started again whose first read of the time between rounds fails reads it again in the next round", async () => {
  const { r, two, t, at, again } = await restarted();
  r.store.db.exec("DROP TABLE cloud_evict_cooldown; CREATE TABLE cloud_evict_cooldown (id INTEGER PRIMARY KEY)");
  const next = again();
  at(t + 5 * 60_000);
  await assert.rejects(next.upkeep(t + 5 * 60_000), /no such column/, "the round ends");
  r.store.db.exec("DROP TABLE cloud_evict_cooldown; CREATE TABLE cloud_evict_cooldown (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL) WITHOUT ROWID");
  setCloudLastEvictAt(r.store.db, t);
  at(t + 6 * 60_000);
  assert.deepEqual(await next.upkeep(t + 6 * 60_000), { sealed: 1, evicted: 0 }, "read again: none let go");
  assert.equal(r.store.cloudEvictedSession(two.key), false);
  await r.close();
});

test("a restored station with many conversations away and some archives nowhere: every one found in one search, a bucket not searched again soon", async () => {
  const { r, bucket, cloud, cloudOf, at } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const later = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 16 * DAY_MS;
  at(later);
  assert.equal((await cloud.upkeep(later)).evicted, 2);
  // (seventy more away whose archives are nowhere, ahead of them in any order)
  const fake = r.store.db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, archived_at, cloud_evicted_at) VALUES (?, 'cl', 'thread', 'claude', 'cc', '/nowhere', ?, 1, 1, 1, 1)");
  for (let i = 0; i < 70; i++) fake.run(`aaa-${i}`, `tok-gone-${i}`);
  r.store.db.exec("DELETE FROM cloud_archives");
  const restored = cloudOf({ origin: SUCCESSOR, formerly: [ORIGIN] });
  r.hub.cloudArchive = restored;
  await restored.chats([one.thread]);
  assert.equal(receipts(r, two.key).length, 1, "the other found in the same search");
  const lists = bucket.lists;
  await restored.chats([two.thread]);
  assert.equal(bucket.lists, lists, "found already: nothing listed");
  // A receipt lost again within the while: the bucket is not listed again, the read refused.
  r.store.db.exec("DELETE FROM cloud_archives");
  r.store.db.prepare("UPDATE threads SET cloud_evicted_at = 1 WHERE id = ?").run(two.thread);
  await assert.rejects(restored.chats([two.thread]));
  assert.equal(bucket.lists, lists, "not searched again so soon");
  at(later + 11 * 60_000);
  await restored.chats([two.thread]);
  assert.ok(bucket.lists > lists, "searched again after the while");
  await r.close();
});

test("a round that sealed all it may leaves the next conversation to be sealed for the next round, not passed over", async () => {
  const { r, cloudOf } = rig();
  const sessions = [await archivedSession(r, "1700000000.000100"), await archivedSession(r, "1700000002.000100"), await archivedSession(r, "1700000004.000100")];
  const cloud = cloudOf({ most: { seal: 1 } });
  const later = Math.max(...sessions.map((x) => r.session(x.key).archivedAt!)) + 2 * DAY_MS;
  for (let round = 1; round <= 3; round++) {
    assert.equal((await cloud.upkeep(later)).sealed, 1, `round ${round}`);
    assert.equal(sessions.filter((x) => receipts(r, x.key).length === 1).length, round);
  }
  await r.close();
});

test("eviction verifies each unversioned object and never trusts a dense listing", async () => {
  const { r, bucket, cloud } = rig();
  const { key, workspace, transcript } = await archivedSession(r);
  for (let i = 0; i < 20; i++) writeFileSync(join(workspace, "uploads", i + ".bin"), Buffer.alloc(512 << 10, i));
  bucket.pageSize = 1000;
  const at = r.session(key).archivedAt!;
  assert.equal((await cloud.upkeep(at + 2 * DAY_MS)).sealed, 1);
  const anchor = r.store.conversationOf(key);
  bucket.heads = bucket.lists = 0;
  const object = [...bucket.objects.keys()].find((k) => k.includes("/blobs/") || k.includes("/cas/"))!;
  assert.ok(object);
  bucket.missing.add(object);
  assert.equal(await cloud.evictNow(anchor), false);
  assert.ok(onDisk(transcript));
  assert.equal(bucket.heads, 0);
  assert.equal(bucket.lists, 0);
  assert.ok(bucket.gets.has(object));
  assert.equal(receipts(r, key)[0]!.hasTranscripts, false);
  await r.close();
});

test("a cloud 4K PNG serves a WebP preview and rechecks the fence for each part", async t => {
  const options: Opts = {};
  const { r, cloud, at, bucket } = rig(options);
  const readers = new Readers(r.dir, 1);
  const client = bucket.client.bind(bucket);
  let atFence: (() => void) | undefined;
  t.mock.method(bucket, "client", (...args: Parameters<typeof client>) => {
    const s3 = client(...args);
    const get = s3.getVersioned;
    s3.getVersioned = async (key, max) => {
      const object = await get(key, max);
      if (key.endsWith("/fence.enc")) {
        const hook = atFence;
        atFence = undefined;
        hook?.();
      }
      return object;
    };
    return s3;
  });
  try {
    const { key, workspace } = await archivedSession(r);
    const path = join(workspace, "uploads", "shot.png");
    const original = png4k();
    writeFileSync(path, original);
    const now = r.session(key).archivedAt! + 16 * DAY_MS;
    at(now);
    assert.deepEqual(await cloud.upkeep(now), { sealed: 1, evicted: 1 });
    assert.ok(!existsSync(path));
    const admin = new Admin(readers, { store: r.store, agents: { hub: r.hub } as any });
    const viewer = { sub: "u", email: "a@example.com", name: "A", role: "member", workspace: "ws", device: "d" };
    const ask = (route: string, thumb: string, offset: number, name = "shot.png") => admin.handle({
      method: "GET", path: `/sessions/${encodeURIComponent(key)}/${route}`,
      query: [["name",name],["thumb",thumb],["offset",String(offset)],["length","8"]],
      headers: {}, body: Buffer.alloc(0), viewer, lang: "en",
    });
    const readBody = async (body: unknown) => {
      if (Buffer.isBuffer(body)) return body;
      const chunks: Buffer[] = [];
      for await (const part of body as AsyncIterable<Buffer>) chunks.push(part);
      return Buffer.concat(chunks);
    };
    const [receipt] = receipts(r, key);
    const { fence } = await archiveCatalog(bucket, receipt!);
    const fenceKey = fence.base + "/fence.enc";
    const originalFence = bucket.objects.get(fenceKey)!;
    const config = readBackupConfig(targetConfig());
    const access = () => catalogAccess(r.store, config.s3[0]!, receipt!.ws, ORIGIN, ORIGIN, [], () => config);
    const reads = () => [...bucket.gets];
    const state = await fence.read(null, async () => {});
    assert.ok(state);
    assert.deepEqual(access().pin, state.pin);
    bucket.gets.clear();

    const whole = await ask("files","1",0);
    assert.equal(whole.status,200);
    assert.equal(whole.headers["content-type"],"image/webp");
    const bytes = await readBody(whole.body);
    assert.equal(bytes.toString("ascii",8,12),"WEBP");
    assert.ok(reads().some(([k]) => k.includes("/idx/")));
    assert.ok(reads().some(([k]) => k.includes("/objects/")));
    bucket.gets.clear();
    const a = await ask("parts","2",0);
    const b = await ask("parts","2",8);
    assert.equal(a.status,200);
    assert.equal(b.headers["content-type"],"image/webp");
    assert.equal(a.headers["stillfail-total"],String(bytes.length));
    assert.ok(Number(a.headers["stillfail-preview"]) > 0);
    assert.equal(a.headers["stillfail-preview"],b.headers["stillfail-preview"]);
    assert.deepEqual(Buffer.concat([a.body as Buffer,b.body as Buffer]),bytes.subarray(0,16));
    assert.ok(!existsSync(path) && r.store.cloudEvictedSession(key));
    assert.deepEqual(reads(), [[fenceKey, 2]]);

    bucket.gets.clear();
    const raw = await ask("files","0",0);
    assert.equal(raw.status, 200);
    assert.deepEqual(await readBody(raw.body), original);
    assert.ok(reads().some(([k]) => k.includes("/idx/")));
    assert.ok(reads().some(([k]) => k.includes("/objects/")));
    assert.equal((await ask("files","1",0,"different.png")).status, 404);
    assert.ok(r.store.cloudEvictedSession(key));

    const assertRefused = async (pattern: RegExp) => {
      const answer = await ask("parts","2",8);
      assert.equal(answer.status, 502);
      assert.equal(answer.headers["stillfail-preview"], undefined);
      assert.match((await readBody(answer.body)).toString(), pattern);
    };
    bucket.gets.clear();
    bucket.objects.delete(fenceKey);
    await assertRefused(/404|missing/i);
    assert.deepEqual(reads(), [[fenceKey, 1]]);
    bucket.objects.set(fenceKey, originalFence);

    atFence = () => r.store.cloudDeleteQueueEnqueueOne(receipt!);
    await assertRefused(/archive changed/i);
    const [queued] = r.store.cloudDeleteQueueList();
    assert.ok(queued);
    r.store.cloudDeleteQueueDone(queued.id);

    atFence = () => { options.prefix = "another"; };
    await assertRefused(/backup target changed/i);
    bucket.gets.clear();
    await assertRefused(/not configured/i);
    assert.deepEqual(reads(), []);
    delete options.prefix;

    atFence = () => r.store.db.prepare("UPDATE cloud_fence_pins SET hash=? WHERE ws=? AND origin=?")
      .run("3".repeat(64), receipt!.ws, ORIGIN);
    await assertRefused(/pin changed/i);
    r.store.db.prepare("DELETE FROM cloud_fence_pins WHERE ws=? AND origin=?").run(receipt!.ws, ORIGIN);
    bucket.gets.clear();
    assert.equal((await ask("parts","2",8)).status, 200);
    assert.ok(reads().some(([k]) => k.includes("/idx/")));
    assert.equal(access().pin, null);
    await access().save(state.pin, false);
    assert.equal((await ask("parts","2",8)).status, 200);

    const next = await fence.commit(state, ORIGIN, state.root, []);
    const nextFence = bucket.objects.get(fenceKey)!;
    bucket.gets.clear();
    assert.equal((await ask("parts","2",8)).status, 200);
    assert.equal(bucket.gets.get(fenceKey), 2);
    assert.ok(reads().some(([k]) => k.includes("/idx/")));
    assert.deepEqual(access().pin, state.pin);

    await access().save(next.pin, false);
    assert.equal((await ask("parts","2",8)).status, 200);
    bucket.gets.clear();
    bucket.objects.set(fenceKey, originalFence);
    await assertRefused(/rollback/i);
    assert.equal(bucket.gets.get(fenceKey), 2);
    bucket.objects.set(fenceKey, nextFence);
    assert.equal((await ask("parts","2",8)).status, 200);

    await fence.commit(next, ORIGIN, next.root, [{
      sessionTag: fence.sessionTag(key, r.session(key).createdAt), archiveId: null, deletedAt: now,
    }]);
    await assertRefused(/deleted session/i);
    assert.deepEqual(access().pin, next.pin);
    assert.ok(r.store.cloudEvictedSession(key));

    bucket.objects.set(fenceKey, nextFence);
    await cloud.transcripts([key]);
    assert.deepEqual(readFileSync(path),original);
  } finally { readers.close(); await r.close(); }
});

test("CMFT dispatch through completion and expiry preserves evidence until archive GC", async t => {
  const timer = testClock();
  await timer.adjust(1000);
  const { r, cloud, at, bucket } = rig({}, timer.clock);
  const requests = () => bucket.heads + bucket.lists + bucket.puts + bucket.deletes
    + [...bucket.gets.values()].reduce((sum, n) => sum + n, 0);
  const verify = t.mock.method(ArchiveRead.prototype, "verify");
  const evict = t.mock.method(r.store, "cloudEvict");
  const compact = cloud.compact.bind(cloud);
  let compactRequests = 0;
  t.mock.method(cloud, "compact", async (...args: Parameters<typeof compact>) => {
    const before = requests();
    const result = await compact(...args);
    compactRequests += requests() - before;
    return result;
  });
  r.edit(raw => {
    raw.archivedWorkspaceDays = 0;
    raw.autoArchiveKeep = 20;
    raw.connects = [{ id: "comma-9", kind: "comma", enabled: true, bind: { runtime: "claude", model: "opus", profiles: ["cc"] } }];
  });
  const server = "https://example.com";
  const cmft = new CmftConnectRuntime({ hub: r.hub, store: r.store, dataDir: r.dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  r.hub.setHostIsolated(key => cmft.hostIsolated(key));
  try {
    for (const id of ["early", "later", "revoked"]) {
      const archived = id !== "early";
      const msg = { id, thread_key: "cmft:worker:" + id, outbound_mode: "mcp_only", text: "work",
        project_id: "remote", attachments: [], metadata: { role: "worker", event_kind: "message", trusted_attachment_refs: [], ephemeral: true, retention_days: 30 } };
      const { chat_key: key } = await cmft.dispatch("comma-9",server,"ws",msg);
      await settle();
      await r.call(key, "chat_state", { kind: "final" });
      r.claude.last().complete();
      await settle();
      const turn = turnsOf(r,key)[0]!;
      assert.equal(turn.outcome,"completed");
      assert.equal(turn.declared,"all_done");
      const end = Number(turn.ended_at);
      assert.equal(r.session(key).archivedAt,null);
      let payload: string[] = [];
      let probe: string | undefined;
      if (archived) {
        await archive(r.hub,key,true);
        await r.hub.actor(r.session(key)).evict();
        await settle();
        const archivedAt = r.session(key).archivedAt!;
        at(archivedAt + 2 * DAY_MS);
        assert.deepEqual(await cloud.upkeep(archivedAt + 2 * DAY_MS), { sealed: 1, evicted: 0 });
        const anchor = r.store.conversationOf(key);
        const eligible = () => !!r.store.db.prepare(CMFT_READY).get(anchor, Number.MAX_SAFE_INTEGER);
        assert.equal(eligible(), true);
        if (id === "revoked") {
          r.store.setRead("lin@example.com", r.store.sessionThreads(key)[0]!.thread.id, 1);
          assert.equal(eligible(), false);
          at(archivedAt + 16 * DAY_MS);
          const before = verify.mock.callCount();
          assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 0, evicted: 1 });
          assert.equal(verify.mock.callCount() - before, 1);
          assert.equal(r.store.cloudEvictedSession(key), true);
          await expireArchived(r.hub,end + 30 * DAY_MS);
          assert.ok(r.store.getSession(key));
          continue;
        }
        const verified = verify.mock.callCount(), committed = evict.mock.callCount();
        for (const day of [16, 17]) {
          const now = archivedAt + day * DAY_MS;
          at(now);
          const before = requests();
          compactRequests = 0;
          assert.deepEqual(await cloud.upkeep(now), { sealed: 0, evicted: 0 });
          assert.ok(compactRequests > 0);
          assert.equal(requests() - before, compactRequests, `day ${day} only contacts S3 for compaction`);
          if (day === 16) {
            const beforeManual = requests();
            assert.equal(await cloud.evictNow(anchor), false);
            assert.equal(requests(), beforeManual, "evict now does not contact S3");
          }
        }
        assert.equal(verify.mock.callCount(), verified);
        assert.equal(evict.mock.callCount(), committed);
        assert.equal(r.store.cloudEvictedSession(key), false);

        // Temporarily remove the grant, then reinstate it once eviction is reading the archived bundle.
        const grant = r.store.db.prepare("SELECT * FROM cmft_short_lived WHERE session=?").get(anchor);
        assert.ok(grant);
        r.store.db.prepare("DELETE FROM cmft_short_lived WHERE session=?").run(anchor);
        assert.equal(eligible(), false);
        bucket.beforeRange = object => {
          if (!object.includes("/objects/bundle/")) return;
          delete bucket.beforeRange;
          r.store.db.prepare(`INSERT INTO cmft_short_lived (session,first_id,version,days,explicit,due)
            VALUES (:session,:first_id,:version,:days,:explicit,:due)`).run(grant);
        };
        try {
          assert.equal(await cloud.evictNow(anchor), false);
          assert.equal(eligible(), true);
          assert.equal(verify.mock.callCount() - verified, 1);
          assert.equal(evict.mock.callCount() - committed, 1);
          assert.equal(evict.mock.calls.at(-1)?.result, false);
          assert.equal(r.store.cloudEvictedSession(key), false);
        } finally { delete bucket.beforeRange; }
        payload = [...bucket.objects.keys()].filter(k => k.includes("/objects/"));
        assert.ok(payload.length > 0);
        const probes = [...bucket.objects.keys()].filter(k => /\/[0-9a-f]{64}\.probe$/.test(k));
        assert.equal(probes.length, 1);
        probe = probes[0];
      }
      await expireArchived(r.hub,end + 30 * DAY_MS - 1);
      assert.ok(r.store.getSession(key));
      await expireArchived(r.hub,end + 30 * DAY_MS);
      assert.equal(r.store.getSession(key),null);
      if (archived) {
        await cloud.drainDeleteQueue();
        assert.deepEqual(r.store.cloudDeleteQueueList(), []);
        for (const k of payload) assert.equal(bucket.objects.has(k), false, k);
        const cat = await archiveCatalog(bucket, { ws: "ws", origin: ORIGIN });
        assert.ok(cat.present && cat.ledger);
        assert.deepEqual(await cat.entries(""), []);
        const state = await cat.fence.read(null, async () => {});
        assert.ok(state?.root);
        for (const k of bucket.objects.keys()) {
          if (k === probe || k === cat.base + "/idx/" + state.root + ".enc") continue;
          assert.ok(k.startsWith(cat.base + "/"));
          assert.match(k.slice(cat.base.length + 1), /^(?:fence\.enc|[0-9a-f]{64}\/tombstones\.enc)$/);
        }
      }
    }
  } finally { await cmft.close(); await r.close(); }
});

test("eviction checks one bundle for many small attachments", async () => {
  const { r, bucket, cloud } = rig();
  try {
    const { key, workspace } = await archivedSession(r);
    for (let i = 0; i < 20; i++) writeFileSync(join(workspace, "uploads", i + ".png"), Buffer.alloc(256, i));
    const at = r.session(key).archivedAt!;
    assert.equal((await cloud.upkeep(at + 2 * DAY_MS)).sealed, 1);
    const { catalog, manifest } = await published(bucket, receipts(r, key)[0]!);
    assert.equal(manifest.attachments.length, 21);
    const packs = new Set<string>();
    for (const a of manifest.attachments) packs.add(await archivedObject(catalog, a.key));
    assert.equal(packs.size, 1);
    bucket.heads = bucket.ranges.length = 0;
    assert.equal(await cloud.evictNow(r.store.conversationOf(key)), true);
    assert.equal(bucket.heads, 0);
    assert.equal(bucket.ranges.filter(r => packs.has(r.key)).length, 1);
  } finally { await r.close(); }
});

test("cold replay can read the same archive and keep a new offline target after restart", async t => {
  const { r, bucket, cloud, at } = rig();
  t.after(() => r.close());
  const { key, workspace } = await archivedSession(r);
  const row = r.session(key);
  const now = row.archivedAt! + 20 * DAY_MS;
  at(now);
  assert.equal((await cloud.upkeep(now)).evicted, 1);
  const [receipt] = receipts(r, key);
  const { fence } = await archiveCatalog(bucket, receipt);
  const state = await fence.read(null, async () => {});
  assert.ok(state);
  const event = { sessionTag: fence.sessionTag(key, row.createdAt), archiveId: receipt.archiveId, deletedAt: now };
  const latest = await fence.commit(state, ORIGIN, state.root, [event]);
  const cfg = readBackupConfig(targetConfig());
  const src = cfg.s3[0]!;
  const access = () => catalogAccess(r.store, src, receipt.ws, ORIGIN, ORIGIN, [], () => cfg);
  const open = () => Catalog.open(bucket.s3Client(src), receipt.ws, ORIGIN, access());
  const work: (() => Promise<unknown>)[] = [];
  const start = () => sessionReplays(r.hub, { spawn(f) { work.push(f); } });
  r.store.cloudReplay = start();
  await assert.rejects(open(), /pending/);
  cfg.s3.push({ ...src, id: "later", bucket: "offline" });
  r.store.cloudDeleteRoutes = () => deleteRoutes(cfg, ORIGIN, [], "ws");
  await work.shift()!();
  assert.ok(cloud.evicted(key));
  assert.deepEqual(access().pin, state.pin);
  r.store.cloudReplay = start();
  await assert.rejects(open(), /pending/);
  const upload = join(workspace, "uploads", "shot.png");
  assert.ok(!existsSync(upload));
  await assert.rejects(cloud.bringBack(key));
  await cloud.bringBack(key, undefined, key);
  assert.equal(readFileSync(upload, "utf8"), "a picture");
  await assert.rejects(open(), /pending/);
  assert.equal(work.length, 1);
  assert.deepEqual(access().pin, state.pin);
  await work.shift()!();
  assert.equal(r.store.getSession(key), null);
  assert.ok(!existsSync(upload));
  assert.deepEqual(r.store.cloudDeleteQueueList().map(d => [d.targetId, d.sessionCreatedAt]), [["later", row.createdAt]]);
  await open();
  assert.deepEqual(access().pin, latest.pin);
});

test("archive reads respect the local pin without acknowledging new deletions", async t => {
  const { r, bucket, cloud, at } = rig();
  t.after(() => r.close());
  const a = await archivedSession(r);
  const b = await archivedSession(r, "1700000001.000100");
  const now = at(r.session(b.key).archivedAt! + 20 * DAY_MS);
  assert.equal((await cloud.upkeep(now)).evicted, 2);
  const [receipt] = receipts(r, a.key);
  const { fence } = await archiveCatalog(bucket, receipt);
  const state = await fence.read(null, async () => {});
  assert.ok(state);
  const name = fence.base + "/fence.enc";
  const original = bucket.objects.get(name)!;
  const config = readBackupConfig(targetConfig());
  const target = config.s3[0]!;
  const access = () => catalogAccess(r.store, target, receipt.ws, ORIGIN, ORIGIN, [], () => config);
  const prior = await cloud.attachment(a.key, "shot.png");
  assert.ok(prior);
  const next = await fence.commit(state, ORIGIN, state.root, []);
  await access().save(next.pin, false);
  const current = bucket.objects.get(name)!;
  await assert.rejects(async () => { for await (const _ of prior.body) assert.fail("stale attachment"); }, /pin changed/);
  bucket.objects.set(name, original);
  await assert.rejects(cloud.attachment(a.key, "shot.png"), /rollback/);
  bucket.objects.delete(name);
  await assert.rejects(cloud.attachment(a.key, "shot.png"));
  bucket.objects.set(name, current);
  const event = (key: string, at: number) => ({ sessionTag: fence.sessionTag(key, at), archiveId: null, deletedAt: now });
  await fence.commit(next, ORIGIN, next.root, [event(a.key, r.session(a.key).createdAt), event(b.key, r.session(b.key).createdAt + 1)]);
  await assert.rejects(cloud.bringBack(a.key), /deleted session/);
  await cloud.bringBack(b.key);
  assert.equal(readFileSync(join(b.workspace, "uploads", "shot.png"), "utf8"), "a picture");
  assert.deepEqual(access().pin, next.pin);
  assert.ok(cloud.evicted(a.key));
});

test("eviction verifies unversioned ciphertext before the first read and checks the fence again", async t => {
  const { r, bucket, cloud } = rig();
  t.after(() => r.close());
  const { key, transcript, workspace } = await archivedSession(r);
  const anchor = r.store.conversationOf(key);
  const file = join(workspace, "uploads", "raw.bin");
  const raw = Buffer.alloc((8 << 20) + 10, 7);
  writeFileSync(file, raw);
  assert.equal((await cloud.upkeep(r.session(key).archivedAt! + 2 * DAY_MS)).sealed, 1);
  const { catalog, manifest } = await published(bucket, receipts(r, key)[0]!);
  const bundle = await archivedObject(catalog, manifest.chatBlob.key);
  const direct = await archivedObject(catalog, manifest.attachments.find(a => a.name === "raw.bin")!.key);
  const fence = catalog.base + "/fence.enc";
  const saved = bucket.objects.get(fence)!;
  for (const [path, offset] of [[bundle, 0], [bundle, 36], [direct, 8 << 20]] as const) {
    const body = bucket.objects.get(path)!;
    assert.ok(offset < body.length);
    const changed = Buffer.from(body);
    changed[offset] ^= 1;
    bucket.objects.set(path, changed);
    assert.equal(await cloud.evictNow(anchor), false);
    assert.ok(onDisk(transcript) && existsSync(file));
    assert.ok(receipts(r, key)[0]!.hasTranscripts);
    bucket.objects.set(path, body);
  }
  assert.deepEqual(bucket.ranges.filter(x => x.key === direct).map(x => x.offset), [0, 8 << 20]);
  const state = await catalog.fence.read(null, async () => {});
  assert.ok(state);
  await catalog.fence.commit(state, state.pin.owner, state.root, []);
  const newer = bucket.objects.get(fence)!;
  assert.notDeepEqual(newer, saved);
  bucket.objects.set(fence, saved);
  bucket.beforeRange = () => { bucket.objects.set(fence, newer); };
  assert.equal(await cloud.evictNow(anchor), false);
  assert.ok(onDisk(transcript));
  delete bucket.beforeRange;
  assert.equal(await cloud.evictNow(anchor), true);
  await cloud.bringBack(key);
  assert.deepEqual(readFileSync(file), raw);
});

test("eviction refuses a missing catalog root without opening another generation", async t => {
  const { r, bucket, cloud } = rig();
  t.after(() => r.close());
  const { key, transcript } = await archivedSession(r);
  assert.equal((await cloud.upkeep(r.session(key).archivedAt! + 2 * DAY_MS)).sealed, 1);
  const { catalog } = await published(bucket, receipts(r, key)[0]!);
  const state = await catalog.fence.read(null, async () => {});
  assert.ok(state?.root);
  const path = catalog.base + "/idx/" + state.root + ".enc";
  bucket.missing.add(path);
  bucket.gets.clear();
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false);
  assert.equal(bucket.gets.get(path), 1);
  assert.ok(onDisk(transcript));
});

test("a mixed receipt verifies a v1 upload by content and requires a write proof for its new chat", async t => {
  const { r, bucket, cloud } = rig();
  t.after(() => r.close());
  const { key } = await archivedSession(r);
  assert.equal((await cloud.upkeep(r.session(key).archivedAt! + 2 * DAY_MS)).sealed, 1);
  const { catalog, manifest } = await published(bucket, receipts(r, key)[0]!);
  const bytes = Buffer.from("before migration");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const name = catalog.base + "/blobs/" + createHmac("sha256", catalog.key).update("archive-blob:" + sha256).digest("hex") + ".enc";
  const ctx = { ws: catalog.ws, origin: catalog.origin, logicalPath: "archive/blobs/" + sha256 };
  bucket.objects.set(name, sfb1Seal(catalog.key, ctx, bytes));
  const legacy = { session: key, name: "old", key: name, size: bytes.length, sha256 };
  manifest.attachments.push(legacy);
  const verify = () => new ArchiveRead(catalog, manifest).verify();
  await verify();
  const wrong = catalog.base + "/blobs/" + "0".repeat(64) + ".enc";
  bucket.objects.set(wrong, bucket.objects.get(name)!);
  legacy.key = wrong;
  await assert.rejects(verify(), /legacy archive path/);
  legacy.key = name;
  bucket.objects.set(name, sfb1Seal(catalog.key, ctx, Buffer.alloc(bytes.length)));
  await assert.rejects(verify());
  bucket.objects.set(name, sfb1Seal(catalog.key, ctx, bytes));
  const get = catalog.get.bind(catalog);
  catalog.get = async k => k.startsWith("p:") ? "1" : get(k);
  await assert.rejects(verify(), /object proof/);
});

test("letting a conversation's chat go and bringing it back tell the store's listeners quietly: no device reads it again", async () => {
  const { r, cloud } = rig();
  const { key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  assert.equal((await cloud.upkeep(archivedAt + 2 * DAY_MS)).sealed, 1);
  const heard: StoreChange[] = [];
  const off = r.store.subscribe((c) => heard.push(c));
  try {
    assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
    const gone = heard.filter((c) => c.type === "thread" || c.type === "session");
    assert.ok(gone.some((c) => c.type === "thread" && c.id === thread), "the copies still hear its chat went");
    assert.ok(gone.some((c) => c.type === "session" && c.key === key), "and its transcripts");
    assert.deepEqual(gone.filter((c) => c.type === "thread" && c.quiet !== true), [], "no device is told its chat changed: one would read it back at once");
    heard.length = 0;
    await cloud.chats([thread]);
    await cloud.transcripts([key]);
    const back = heard.filter((c) => c.type === "thread" || c.type === "session");
    assert.ok(back.some((c) => c.type === "thread" && c.id === thread) && back.some((c) => c.type === "session" && c.key === key));
    assert.deepEqual(back.filter((c) => c.type === "thread" && c.quiet !== true), [], "brought back: its rows say what they said before");
  } finally { off(); }
  await r.close();
});

/// `bytes` that do not compress (a hash chain), the same each run.
function incompressible(bytes: number): Buffer {
  const out = Buffer.alloc(bytes);
  let h = createHash("sha256").update("seed").digest();
  for (let at = 0; at < bytes; at += h.length) {
    h.copy(out, at);
    h = createHash("sha256").update(h).digest();
  }
  return out;
}

test("one round seals every conversation it looked at, a batch committed once it reaches 8 MiB and the next begun, never leaving the rest for a pass of the cursor", async () => {
  const { r, bucket, cloud, cloudOf } = rig();
  // (one sealed first: the fence there, each commit after is one write of it)
  const first = await archivedSession(r, "1699999998.000100");
  assert.equal((await cloud.upkeep(r.session(first.key).archivedAt! + 2 * DAY_MS)).sealed, 1);
  const sessions = [await archivedSession(r, "1700000000.000100"), await archivedSession(r, "1700000002.000100"), await archivedSession(r, "1700000004.000100")];
  for (const x of sessions) {
    // (a subagent's transcript beside its own, 5 MiB: two of them past a batch's 8 MiB)
    const sub = join(dirname(x.transcript), r.session(x.key).runtimeSessionId!, "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-a.jsonl"), incompressible(5 << 20));
  }
  const clientFor = bucket.client.bind(bucket);
  let commits = 0;
  bucket.client = (target) => {
    const client = clientFor(target);
    return { ...client, putConditional: (k: string, body: Buffer, etag: string | null) => {
      if (k.endsWith("/fence.enc")) commits++;
      return client.putConditional(k, body, etag);
    } };
  };
  const later = Math.max(...sessions.map((x) => r.session(x.key).archivedAt!)) + 2 * DAY_MS;
  assert.equal((await cloudOf().upkeep(later)).sealed, 3, "all sealed in the round, a batch past 8 MiB committed and the next begun");
  assert.equal(sessions.filter((x) => receipts(r, x.key).length === 1).length, 3);
  assert.ok(commits >= 2, `two commits at least, the first once it reached 8 MiB: ${commits}`);
  await r.close();
});

test("a round that let go all it may leaves the next due conversation for the next round, not passed over", async () => {
  const { r, cloudOf, at } = rig();
  const sessions = [await archivedSession(r, "1700000000.000100"), await archivedSession(r, "1700000002.000100"), await archivedSession(r, "1700000004.000100")];
  const later = Math.max(...sessions.map((x) => r.session(x.key).archivedAt!)) + 16 * DAY_MS;
  at(later);
  assert.deepEqual(await cloudOf().upkeep(later - 14 * DAY_MS), { sealed: 3, evicted: 0 });
  const cloud = cloudOf({ most: { check: 2, evict: 1, evictEveryMs: 0 } });
  for (let round = 1; round <= 3; round++) {
    assert.equal((await cloud.upkeep(later)).evicted, 1, `round ${round}`);
    assert.deepEqual(sessions.map((x) => evictedAt(r, x.thread) !== null), sessions.map((_, i) => i < round), `in order, round ${round}`);
  }
  await r.close();
});

test("a station started again goes past conversations whose archive is done and seals the next in its first round", async () => {
  const { r, cloud, cloudOf, at } = rig();
  const done = [await archivedSession(r, "1700000000.000100"), await archivedSession(r, "1700000002.000100")];
  const sealedOnly = await archivedSession(r, "1700000003.000100");
  const later = Math.max(...[...done, sealedOnly].map((x) => r.session(x.key).archivedAt!)) + 16 * DAY_MS;
  at(later);
  assert.deepEqual(await cloud.upkeep(later), { sealed: 3, evicted: 3 });
  // (its chat read back: sealed, on the disk again for its day of reading)
  await cloud.chats([sealedOnly.thread]);
  await cloud.transcripts([sealedOnly.key]);
  const next = await archivedSession(r, "1700000004.000100");
  // A new process: no cursor, one conversation a round to look at (no time between rounds letting conversations go: the
  // one let go above was this very moment, which a station started again keeps, as the tests of restarted ones say).
  const restarted = cloudOf({ most: { check: 1, evictEveryMs: 0 } });
  // (it is as old as the rest: sealed, then let go in the same round)
  assert.deepEqual(await restarted.upkeep(later), { sealed: 1, evicted: 1 }, "the conversation to seal, not one done already");
  assert.equal(receipts(r, next.key).length, 1);
  assert.ok(evictedAt(r, next.thread) !== null);
  assert.equal(evictedAt(r, sealedOnly.thread), null, "the one read back stays its day");
  await r.close();
});

test("its kick goes on round after round while each moves something, and stops at the first that moves nothing", async () => {
  const { r, bucket, cloudOf } = rig();
  const sessions = [await archivedSession(r, "1700000000.000100"), await archivedSession(r, "1700000002.000100"), await archivedSession(r, "1700000004.000100")];
  const cloud = cloudOf({ most: { seal: 1 } });
  const upkeep = cloud.upkeep.bind(cloud);
  let rounds = 0;
  cloud.upkeep = (now) => (rounds++, upkeep(now));
  const later = Math.max(...sessions.map((x) => r.session(x.key).archivedAt!)) + 2 * DAY_MS;
  cloud.kick(later);
  await cloud.whenIdle();
  assert.equal(sessions.filter((x) => receipts(r, x.key).length === 1).length, 3, "all sealed by one kick");
  assert.equal(rounds, 4, "three that sealed, one that found nothing");
  // Nothing left, or nothing that can go: one round, then it waits for the next kick.
  rounds = 0;
  cloud.kick(later);
  await cloud.whenIdle();
  assert.equal(rounds, 1);
  const more = await archivedSession(r, "1700000006.000100");
  bucket.failPuts = true;
  rounds = 0;
  cloud.kick(r.session(more.key).archivedAt! + 2 * DAY_MS);
  await cloud.whenIdle();
  assert.equal(rounds, 1, "a target that refuses: no round after round");
  assert.equal(receipts(r, more.key).length, 0);
  await r.close();
});

test("an Antigravity conversation kept in the home of a profile removed since is sealed, let go and brought back", async () => {
  const { r, cloud, at } = rig();
  const { key } = await archivedSession(r);
  const id = "bbbbbbbb-0000-4000-8000-000000000009";
  r.store.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, 'gone', 0, 'agy')").run(key, id);
  const home = join(r.config.dataDir, "homes", "gone");
  const cli = agyCli(home);
  mkdirSync(join(cli, "conversations"), { recursive: true });
  mkdirSync(join(cli, "brain", id), { recursive: true });
  writeFileSync(join(cli, "conversations", `${id}.db`), "the conversation");
  writeFileSync(join(cli, "brain", id, "plan.md"), "its plan");
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  assert.ok(!existsSync(join(cli, "conversations", `${id}.db`)), "its conversation left the disk with the rest");
  assert.ok(!existsSync(join(cli, "brain", id, "plan.md")));
  await cloud.transcripts([key]);
  assert.equal(readFileSync(join(cli, "conversations", `${id}.db`), "utf8"), "the conversation");
  assert.equal(readFileSync(join(cli, "brain", id, "plan.md"), "utf8"), "its plan");
  await r.close();
});

test("a conversation let go whose receipts are nowhere takes no place of one to seal", async () => {
  const { r, cloudOf } = rig();
  // (away, its archive not found: ahead of the rest)
  r.store.db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, archived_at, cloud_evicted_at) VALUES ('aaa-gone', 'cl', 'thread', 'claude', 'cc', '/nowhere', 'tok-gone', 1, 1, 1, 1)").run();
  r.store.db.prepare("INSERT INTO threads (id, surface, channel, thread_ts, created_at, cloud_evicted_at) VALUES (900, 'slack', 'C9', 't-gone', 1, 1)").run();
  r.store.db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (900, 'aaa-gone', 'cl', 1)").run();
  const real = await archivedSession(r);
  const cloud = cloudOf({ most: { seal: 1 } });
  assert.equal((await cloud.upkeep(r.session(real.key).archivedAt! + 2 * DAY_MS)).sealed, 1, "the one that can be sealed, sealed");
  assert.equal(receipts(r, real.key).length, 1);
  await r.close();
});

test("an Antigravity conversation's files reached through a link in a home are neither sealed nor let go: what the link leads to stays", async () => {
  const { r, cloud, at } = rig();
  const { key } = await archivedSession(r);
  const id = "bbbbbbbb-0000-4000-8000-00000000000a";
  r.store.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, 'gone', 0, 'agy')").run(key, id);
  // (somewhere else of the station's, no home: what a link in a removed profile's home leads to)
  const elsewhere = join(r.config.dataDir, "elsewhere");
  mkdirSync(join(elsewhere, "conversations"), { recursive: true });
  mkdirSync(join(elsewhere, "brain", id), { recursive: true });
  writeFileSync(join(elsewhere, "conversations", `${id}.db`), "not its own");
  writeFileSync(join(elsewhere, "brain", id, "plan.md"), "not its own either");
  const cli = agyCli(join(r.config.dataDir, "homes", "gone"));
  mkdirSync(cli, { recursive: true });
  symlinkSync(join(elsewhere, "conversations"), join(cli, "conversations"));
  symlinkSync(join(elsewhere, "brain"), join(cli, "brain"));
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  assert.equal(readFileSync(join(elsewhere, "conversations", `${id}.db`), "utf8"), "not its own");
  assert.equal(readFileSync(join(elsewhere, "brain", id, "plan.md"), "utf8"), "not its own either");
  await r.close();
});

test("while no round may let any go, those due are passed over and the next to seal is sealed", async () => {
  const { r, cloudOf, at } = rig();
  const x = await archivedSession(r, "1700000000.000100");
  const a = await archivedSession(r, "1700000002.000100");
  const later = Math.max(r.session(x.key).archivedAt!, r.session(a.key).archivedAt!) + 16 * DAY_MS;
  assert.deepEqual(await cloudOf().upkeep(later - 14 * DAY_MS), { sealed: 2, evicted: 0 });
  const b = await archivedSession(r, "1700000004.000100");
  at(later);
  const cloud = cloudOf({ most: { check: 1 } });
  assert.deepEqual(await cloud.upkeep(later), { sealed: 0, evicted: 1 }, "x let go: none may go for a while");
  assert.deepEqual(await cloud.upkeep(later + 60_000), { sealed: 1, evicted: 0 }, "a due, passed over uncounted; b sealed");
  assert.equal(receipts(r, b.key).length, 1);
  assert.equal(evictedAt(r, a.thread), null);
  await r.close();
});

/// `n` conversations archived and sealed, due to go at `due` (`cloud`: a round's bounds as `most` says).
async function sealedRound(n: number, most: { evict?: number; evictEveryMs?: number } = {}, o: Opts = {}, beforeSeal: (made: Awaited<ReturnType<typeof archivedSession>>[]) => void = () => {}) {
  const made = rig(o);
  const { r, cloudOf, at } = made;
  const sessions = [];
  for (let i = 0; i < n; i++) sessions.push(await archivedSession(r, `17000000${String(i).padStart(2, "0")}.000100`));
  beforeSeal(sessions);
  const cloud = cloudOf({ most });
  r.hub.cloudArchive = cloud;
  const archivedAt = Math.max(...sessions.map((s) => r.session(s.key).archivedAt!));
  at(archivedAt + 2 * DAY_MS);
  assert.deepEqual(await cloud.upkeep(archivedAt + 2 * DAY_MS), { sealed: n, evicted: 0 }, "sealed, not yet due");
  const due = archivedAt + 16 * DAY_MS;
  at(due);
  return { ...made, cloud, sessions, due, anchors: sessions.map((s) => r.store.conversationOf(s.key)) };
}

/// Each conversation's archive verified slowly (the event loop let go first, as an S3 read does), `during` told of each
/// as it is verified; every store eviction counted with the synchronous run it was written in (`runs`: a new one after
/// anything was awaited).
function slowRound(t: import("node:test").TestContext, r: Rig, during: (members: readonly string[], verified: number) => void | Promise<void> = () => {},
  hooks: { before?: (plan: CloudEvictPlan) => void; after?: (plan: CloudEvictPlan, done: boolean) => void } = {}) {
  const realVerify = ArchiveRead.prototype.verify;
  const seen = { verified: 0, committedWhileVerifying: 0, runs: [] as number[], evicted: [] as string[], byHand: [] as string[] };
  let open = false;
  let run = 0;
  t.mock.method(ArchiveRead.prototype, "verify", async function (this: ArchiveRead) {
    seen.verified++;
    seen.committedWhileVerifying += seen.runs.length;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await during(this.manifest.members, seen.verified);
    return realVerify.call(this);
  });
  const realEvict = r.store.cloudEvict.bind(r.store);
  t.mock.method(r.store, "cloudEvict", (plan: Parameters<typeof realEvict>[0], cooldownAt?: number) => {
    if (!open) {
      open = true;
      run++;
      queueMicrotask(() => { open = false; });
    }
    hooks.before?.(plan);
    const done = realEvict(plan, cooldownAt);
    hooks.after?.(plan, done);
    seen.runs.push(run);
    // (a round's, as its time is kept with it; `evictNow`'s apart)
    if (done) (cooldownAt !== undefined ? seen.evicted : seen.byHand).push(plan.anchor);
    return done;
  });
  return seen;
}

test("a round checks every conversation it lets go first, then lets them all go in one synchronous run", async (t) => {
  const { r, cloud, sessions, due } = await sealedRound(4);
  const seen = slowRound(t, r);
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 4 });
  assert.equal(seen.verified, 4, "each archive verified");
  assert.equal(seen.committedWhileVerifying, 0, "none let go while archives were still verified");
  assert.deepEqual(seen.runs, [1, 1, 1, 1], "all four in one run: nothing awaited between two, so the copies fold once");
  for (const s of sessions) {
    assert.equal(r.store.cloudEvictedSession(s.key), true);
    assert.equal(onDisk(s.transcript), false, "its transcript gone once let go");
  }
  assert.equal(r.store.cloudLastEvictAt(), due);
  await r.close();
});

test("a conversation changed while the round checked the others stays: read again, brought back, deleting, worked on, its files changed", async (t) => {
  const { r, cloud, sessions, anchors, due } = await sealedRound(6);
  const [read, said, deleting, workedOn, rewritten, untouched] = anchors as [string, string, string, string, string, string];
  let other: Promise<boolean> | null = null;
  const seen = slowRound(t, r, (_members, verified) => {
    if (verified !== 6) return;
    // As the last is verified, the five checked before it change under the round.
    r.store.touchCloudArchive(read, due - 60_000);
    const thread = r.store.sessionThreads(sessions[1]!.key)[0]!.thread.id;
    r.store.db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) SELECT thread, MAX(n) + 1, 'message', 'more', 'person', 'lin@example.com', 'more', 1 FROM entries WHERE thread = ?").run(thread);
    void cloud.cancelConversation(deleting);
    other = cloud.evictNow(workedOn);
    const file = existsSync(sessions[4]!.transcript) ? sessions[4]!.transcript : packed(sessions[4]!.transcript);
    utimesSync(file, new Date(due + 60_000), new Date(due + 60_000));
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 1 });
  assert.deepEqual(seen.evicted, [untouched], "only the one left as it was checked goes with the round");
  assert.equal(await other, true, "the work on it under way lets it go after, on its own");
  assert.deepEqual(seen.byHand, [workedOn]);
  assert.equal(r.store.cloudEvictedSession(sessions[3]!.key), true);
  for (const [i, anchor] of [[0, read], [1, said], [2, deleting], [4, rewritten]] as const) {
    assert.equal(r.store.cloudEvictedSession(sessions[i].key), false, `${anchor} stays`);
    assert.equal(onDisk(sessions[i].transcript), true, `${anchor}'s transcript stays`);
  }
  assert.equal(r.store.cloudEvictedSession(sessions[5]!.key), true);
  cloud.releaseConversation(deleting);
  await r.close();
});

test("a target pointed elsewhere, given another key, or a stop while a round checks archives: none let go, no round's time kept", async (t) => {
  const opts: Opts = {};
  const moved = await sealedRound(3, {}, opts);
  slowRound(t, moved.r, (_m, verified) => { if (verified === 3) opts.prefix = "elsewhere"; });
  assert.deepEqual(await moved.cloud.upkeep(moved.due), { sealed: 0, evicted: 0 });
  for (const s of moved.sessions) assert.equal(moved.r.store.cloudEvictedSession(s.key), false);
  assert.equal(moved.r.store.cloudLastEvictAt(), null);
  await moved.r.close();

  // (given another key: its receipt still names the target, which holds none of it under that key)
  const keyed: Opts = {};
  const rekeyed = await sealedRound(3, {}, keyed);
  slowRound(t, rekeyed.r, (_m, verified) => { if (verified === 3) keyed.encryptionKey = "22".repeat(32); });
  assert.deepEqual(await rekeyed.cloud.upkeep(rekeyed.due), { sealed: 0, evicted: 0 });
  for (const s of rekeyed.sessions) assert.equal(onDisk(s.transcript), true);
  assert.equal(rekeyed.r.store.cloudLastEvictAt(), null);
  await rekeyed.r.close();

  const stopped = await sealedRound(3);
  const seen = slowRound(t, stopped.r, (_m, verified) => { if (verified === 2) void stopped.cloud.stop(); });
  assert.deepEqual(await stopped.cloud.upkeep(stopped.due), { sealed: 0, evicted: 0 });
  assert.deepEqual(seen.runs, [], "nothing written");
  assert.equal(stopped.r.store.cloudLastEvictAt(), null);
  for (const s of stopped.sessions) assert.equal(onDisk(s.transcript), true);
  await stopped.r.close();
});

test("one conversation's archive not found, or its eviction failing in the store, holds back none of the others", async (t) => {
  const { r, cloud, sessions, anchors, due } = await sealedRound(3);
  const realVerify = ArchiveRead.prototype.verify;
  t.mock.method(ArchiveRead.prototype, "verify", async function (this: ArchiveRead) {
    if (this.manifest.members.includes(sessions[0]!.key)) throw new S3HttpError(404, "S3 GET gone (404)");
    return realVerify.call(this);
  });
  const realEvict = r.store.cloudEvict.bind(r.store);
  t.mock.method(r.store, "cloudEvict", (plan: Parameters<typeof realEvict>[0], cooldownAt?: number) => {
    if (plan.anchor === anchors[1]) throw new Error("a trigger refused it");
    return realEvict(plan, cooldownAt);
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 1 });
  assert.equal(receipts(r, sessions[0]!.key)[0]!.hasTranscripts, false, "its receipt marked stale, sealed again next round");
  assert.equal(r.store.cloudEvictedSession(sessions[1]!.key), false);
  assert.equal(onDisk(sessions[1]!.transcript), true, "its files stay");
  assert.equal(r.store.cloudEvictedSession(sessions[2]!.key), true);
  await r.close();

  // The only one failing: no round's time kept.
  const one = await sealedRound(1);
  t.mock.method(one.r.store, "cloudEvict", () => { throw new Error("a trigger refused it"); });
  assert.deepEqual(await one.cloud.upkeep(one.due), { sealed: 0, evicted: 0 });
  assert.equal(one.r.store.cloudLastEvictAt(), null);
  await one.r.close();
});

test("a round bounded at two of five due lets two go and the next round goes on from the third", async (t) => {
  const { r, cloud, sessions, anchors, due } = await sealedRound(5, { evict: 2, evictEveryMs: 0 });
  const seen = slowRound(t, r);
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 2 });
  assert.equal(seen.verified, 2, "only as many checked as may go");
  assert.deepEqual(seen.evicted, anchors.slice(0, 2));
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 2 });
  assert.deepEqual(seen.evicted, anchors.slice(0, 4), "from the third on");
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 1 });
  for (const s of sessions) assert.equal(r.store.cloudEvictedSession(s.key), true);
  await r.close();
});

test("a round's evictions in the store, refused in the middle by a trigger: the two either side go, their files removed, the copies told and the time kept", async (t) => {
  const { r, cloud, sessions, due } = await sealedRound(3);
  const middle = r.store.sessionThreads(sessions[1]!.key)[0]!.thread.id;
  r.store.db.exec(`CREATE TRIGGER refuse_middle BEFORE UPDATE OF cloud_evicted_at ON threads WHEN NEW.id = ${middle} BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  const told: string[] = [];
  const unsubscribe = r.store.subscribe((c) => { if (c.type === "session") told.push(c.key); });
  const seen = slowRound(t, r);
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 2 });
  unsubscribe();
  assert.deepEqual(seen.evicted, [r.store.conversationOf(sessions[0]!.key), r.store.conversationOf(sessions[2]!.key)]);
  assert.deepEqual(told.sort(), [sessions[0]!.key, sessions[2]!.key].sort(), "the copies told of the two that went");
  for (const i of [0, 2]) assert.equal(onDisk(sessions[i]!.transcript), false, "its files removed");
  assert.equal(onDisk(sessions[1]!.transcript), true, "the refused one keeps its files");
  assert.equal(r.store.cloudEvictedSession(sessions[1]!.key), false);
  assert.equal(r.store.cloudLastEvictAt(), due);
  await r.close();
});

test("brought back as a round removes the files of what it let go: the bringing back waits for them to go, then brings them back", async (t) => {
  // (the first has many files sent in its chat: removing them takes the event loop round many times before the last's go)
  const { r, cloud, sessions, anchors, due } = await sealedRound(3, {}, {}, (made) => {
    for (let i = 0; i < 300; i++) writeFileSync(join(made[0]!.workspace, "uploads", `sent-${i}.txt`), `file ${i}`);
  });
  let back: Promise<void> | null = null;
  slowRound(t, r, undefined, {
    // (asked as the last is let go, before any file of the round is removed)
    after: (plan, done) => { if (done && plan.anchor === anchors[2]) back = cloud.bringBack(anchors[2]!); },
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 3 });
  assert.ok(back, "asked during the round");
  await back;
  assert.equal(r.store.cloudEvictedSession(sessions[2]!.key), false, "back on the disk");
  assert.equal(onDisk(sessions[2]!.transcript), true, "its transcript there, never removed after it came back");
  assert.equal(onDisk(sessions[0]!.transcript), false);
  await r.close();
});

test("a file written again after its conversation was let go, before it was removed, stays", async (t) => {
  const { r, cloud, sessions, anchors, due } = await sealedRound(2);
  const file = existsSync(sessions[0]!.transcript) ? sessions[0]!.transcript : packed(sessions[0]!.transcript);
  slowRound(t, r, undefined, {
    after: (plan, done) => { if (done && plan.anchor === anchors[0]) writeFileSync(file + ".new", "written again"), renameSync(file + ".new", file); },
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 2 });
  assert.equal(existsSync(file), true, "the one written again stays");
  assert.equal(onDisk(sessions[1]!.transcript), false, "the other removed");
  await r.close();
});

test("a conversation whose session is being restored as the round lets go stays", async (t) => {
  const { r, cloud, sessions, due } = await sealedRound(2);
  let restoring = false;
  const real = r.hub.restoring.bind(r.hub);
  t.mock.method(r.hub, "restoring", (key: string) => (restoring && key === sessions[0]!.key) || real(key));
  slowRound(t, r, (_m, verified) => { if (verified === 2) restoring = true; });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 1 });
  assert.equal(r.store.cloudEvictedSession(sessions[0]!.key), false);
  assert.equal(onDisk(sessions[0]!.transcript), true);
  assert.equal(r.store.cloudEvictedSession(sessions[1]!.key), true);
  await r.close();
});

test("a transcript another conversation's session takes up while the round checks the others: it stays, and so does its conversation", async (t) => {
  const { r, cloud, sessions, due } = await sealedRound(3);
  const m = message({ threadTs: "1700009999.000100", ts: "1700009999.000100" });
  await r.accept(m);
  await settle();
  const other = sessionKey("cl", "C1", m.threadTs);
  const id = r.session(sessions[0]!.key).runtimeSessionId!;
  slowRound(t, r, (_m, verified) => {
    if (verified === 3) r.store.db.prepare("UPDATE sessions SET runtime = 'claude', runtime_session_id = ? WHERE key = ?").run(id, other);
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 2 });
  assert.equal(r.store.cloudEvictedSession(sessions[0]!.key), false, "refused in its transaction");
  assert.equal(onDisk(sessions[0]!.transcript), true, "the transcript another session goes on with stays");
  await r.close();
});

test("another receipt sealed on the same target, or the conversation read, just before the round's transaction: refused there", async (t) => {
  const { r, cloud, sessions, anchors, due } = await sealedRound(3);
  slowRound(t, r, undefined, {
    before: (plan) => {
      if (plan.anchor === anchors[0]) {
        r.store.db.prepare("UPDATE cloud_archives SET archive_id = ?, manifest_sha256 = ? WHERE conversation_key = ?").run("f".repeat(32), "0".repeat(64), plan.anchor);
      }
      if (plan.anchor === anchors[1]) r.store.touchCloudArchive(plan.anchor, due - 60_000);
    },
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 1 });
  for (const i of [0, 1]) {
    assert.equal(r.store.cloudEvictedSession(sessions[i]!.key), false);
    assert.equal(onDisk(sessions[i]!.transcript), true);
  }
  assert.equal(r.store.cloudEvictedSession(sessions[2]!.key), true);
  await r.close();
});

test("a file is the one hashed only by its device, file, size and time to the nanosecond; one the system names no file of never is", () => {
  const st = (o: Partial<{ dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; file: boolean }> = {}) =>
    ({ isFile: () => o.file ?? true, dev: o.dev ?? 1n, ino: o.ino ?? 2n, size: o.size ?? 3n, mtimeNs: o.mtimeNs ?? 4_000_000_001n });
  const was = keptOf("/f", st())!;
  assert.ok(was);
  assert.equal(sameKept(was, keptOf("/f", st())), true);
  assert.equal(sameKept(was, keptOf("/f", st({ dev: 9n }))), false, "another device");
  assert.equal(sameKept(was, keptOf("/f", st({ ino: 9n }))), false, "another file");
  assert.equal(sameKept(was, keptOf("/f", st({ size: 9n }))), false, "another size");
  assert.equal(sameKept(was, keptOf("/f", st({ mtimeNs: 4_000_000_002n }))), false, "a nanosecond later");
  assert.equal(keptOf("/f", st({ ino: 0n })), null, "no file named: never let go");
  assert.equal(keptOf("/f", st({ file: false })), null);
  assert.equal(sameKept({ ...was, ino: 0n }, { ...was, ino: 0n }), false);
});

test("the copies, told of a round's evictions while each archive takes over a second to verify, export and fold their generation once", async (t) => {
  const { r, cloud, due } = await sealedRound(4);
  const clock = testClock();
  const fibers = new Fibers("cloud-archive-round", clock.clock);
  // (the export as the station runs it, over this station's database: a pass exporting what was let go folds the whole
  // generation, as a deletion does)
  const exporter = new Exporter({ db: join(r.dir, "stillfail.db"), replica: join(r.dir, "replica-copy"), dataDir: r.dir, origin: ORIGIN, now: () => fibers.now() });
  exporter.setPlaces({ home: "ws", workspaces: [{ workspace: "ws", name: "a" }] });
  for (let p = exporter.pass(nothingTold()); p.more; p = exporter.pass(nothingTold()));
  const exported: number[] = [];
  const copies = new Copies({
    data: replicaDataDir("cloud-archive-round"),
    here: () => ORIGIN,
    places: () => ({ home: "ws", workspaces: [{ workspace: "ws", name: "a" }] }),
    roster: () => [{ id: ORIGIN, name: "a" }],
    ask: async () => { throw new Error("offline"); },
    runner: {
      places: async (places: Parameters<Exporter["setPlaces"]>[0]) => exporter.setPlaces(places),
      pass: async (told: Told) => {
        let p = exporter.pass(told);
        let wrote = p.wrote;
        while (p.more) { p = exporter.pass(nothingTold()); wrote += p.wrote; }
        if (wrote > 0) exported.push(fibers.now());
        return { ...p, wrote, empty: false };
      },
      newGenerations: async () => {},
      sources: async () => ({}),
      close: async () => {},
    } as unknown as ConstructorParameters<typeof Copies>[0]["runner"],
    fibers,
    changed: () => {},
    restart: async () => null,
    backup: () => ({ mode: "manual", stations: [], acceptOthers: true, s3: [] }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof Copies>[0]["backup"]>>,
  });
  const unsubscribe = r.store.subscribe((c) => copies.told(c));
  try {
    // (each archive a second and more to verify, as an S3 read of a bundle takes: the copies' gathering would end between two)
    slowRound(t, r, async () => { await clock.adjust(GATHER_MS + 100); });
    assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 4 });
    for (let i = 0; i < 3; i++) await clock.adjust(GATHER_MS + 100);
    await settle();
    assert.equal(exported.length, 1, "one export and whole fold of the generation for the round's four");
  } finally {
    unsubscribe();
    await copies.close();
    exporter.close();
    await fibers.close();
    await r.close();
  }
});

test("a file of a conversation let go that cannot be looked at, or whose removal throws, holds back none of the round's other holds, its bringing back or its time", async (t) => {
  const { r, cloud, sessions, anchors, due } = await sealedRound(3);
  const shut = join(sessions[0]!.workspace, "uploads");
  const file = existsSync(sessions[1]!.transcript) ? sessions[1]!.transcript : packed(sessions[1]!.transcript);
  let back: Promise<void> | null = null;
  // (the second's removal throws: its file written again, and saying so fails)
  const info = log.info.bind(log);
  t.mock.method(log, "info", (part: string, what: string, ...rest: unknown[]) => {
    if (what.startsWith("a file of a conversation let go changed")) throw new Error("the log is gone");
    return (info as (...a: unknown[]) => void)(part, what, ...rest);
  });
  slowRound(t, r, undefined, {
    after: (plan, done) => {
      if (!done) return;
      if (plan.anchor === anchors[0]) chmodSync(shut, 0o000);
      if (plan.anchor === anchors[1]) writeFileSync(file, "written again");
      if (plan.anchor === anchors[2]) back = cloud.bringBack(anchors[2]!);
    },
  });
  try {
    assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 3 });
    await back;
    assert.equal(r.store.cloudEvictedSession(sessions[2]!.key), false, "the last brought back after its files went");
    assert.equal(onDisk(sessions[2]!.transcript), true);
    assert.equal(r.store.cloudLastEvictAt(), due);
    assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 0 }, "the round's time kept: none let go within it");
  } finally {
    chmodSync(shut, 0o755);
    await r.close();
  }
});

test("a transcript another conversation's session takes up as its files are hashed: still checked by the round's transaction, which refuses it", async (t) => {
  const { r, cloud, sessions, due } = await sealedRound(2);
  const m = message({ threadTs: "1700009998.000100", ts: "1700009998.000100" });
  await r.accept(m);
  await settle();
  const other = sessionKey("cl", "C1", m.threadTs);
  const id = r.session(sessions[0]!.key).runtimeSessionId!;
  const real = r.store.transcriptReferencedOutside.bind(r.store);
  let taken = false;
  t.mock.method(r.store, "transcriptReferencedOutside", (runtime: string, sid: string, keys: ReadonlySet<string>) => {
    const outside = real(runtime, sid, keys);
    // (as soon as it was found its alone, before its files are hashed)
    if (!taken && sid === id && !outside) {
      taken = true;
      r.store.db.prepare("UPDATE sessions SET runtime = 'claude', runtime_session_id = ? WHERE key = ?").run(id, other);
    }
    return outside;
  });
  let checked: boolean | null = null;
  const seen = slowRound(t, r, undefined, {
    before: (plan) => { if (plan.anchor === r.store.conversationOf(sessions[0]!.key)) checked = plan.transcripts?.some((x) => x.id === id) ?? false; },
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 0, evicted: 1 });
  assert.ok(taken);
  assert.equal(checked, true, "in what its transaction checks");
  assert.deepEqual(seen.evicted, [r.store.conversationOf(sessions[1]!.key)]);
  assert.equal(onDisk(sessions[0]!.transcript), true);
  await r.close();
});

test("the store refuses an eviction whose receipt was marked stale since, though its archive is the same", async () => {
  const { r, sessions } = await sealedRound(2);
  const planOf = (key: string): CloudEvictPlan => {
    const anchor = r.store.conversationOf(key);
    const conv = r.store.cloudConversation(anchor);
    const receipt = r.store.cloudReceipts(anchor)[0]!;
    return {
      anchor, members: conv.members.map((m) => m.key), threads: conv.threads, maxArchivedAt: conv.maxArchivedAt, maxN: conv.maxN, targets: [receipt.targetId],
      evictedThreads: [], evictedSessions: [], maxTouchedAt: r.store.cloudMaxTouchedAt(anchor), transcripts: [],
      receipt: { targetId: receipt.targetId, archiveId: receipt.archiveId, manifestSha256: receipt.manifestSha256 },
    };
  };
  const stale = planOf(sessions[0]!.key);
  r.store.cloudReceiptStale(stale.anchor, stale.receipt!.targetId);
  assert.equal(r.store.cloudEvict(stale, 1), false, "stale: refused");
  assert.equal(r.store.cloudEvictedSession(sessions[0]!.key), false);
  assert.equal(r.store.cloudEvict(planOf(sessions[1]!.key), 1), true, "the other, whole: let go");
  await r.close();
});

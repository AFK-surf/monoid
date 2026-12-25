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
import { AUTO, Store } from "../src/store/store.ts";
import { CLOUD_ROWS_PAGE, cloudRestoreInTx, setCloudLastEvictAt, type CloudEvictPlan } from "../src/store/cloud-archive.ts";
import { targetsMoved } from "../src/replica/backup-config.ts";
import { takeTranscriptHints } from "../src/read/transcript.ts";
import { transcriptPathsSoon } from "../src/read/transcript-soon.ts";
import { Readers } from "../src/read/pool.ts";
import { CLOUD_CHAT_PENDING, CLOUD_TRANSCRIPTS_PENDING } from "../src/read/store.ts";
import { archiveCatalog, archivedObject, published } from "./cloud-archive-catalog.ts";
import { Bucket, ORIGIN, SUCCESSOR, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, message, reply, settle, testClock } from "./hub-fakes.ts";
import type { StoreChange } from "../src/store/rows.ts";


import { type Opts, archivedSession, entriesOf, evictedAt, onDisk, receipts, rig, turnsOf } from "./_cloud-archive-helpers.ts";

test("no S3/R2 target, or none keeping both attachments and transcripts: nothing is sealed and nothing leaves the disk", async () => {
  for (const o of [{ s3: false }, { includeTranscripts: false }, { includeAttachments: false }] as Opts[]) {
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

test("archived under 7 days: sealed into its cloud archive, nothing let go; past them, let go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, workspace, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const before = entriesOf(r, thread);
  assert.ok(before.length >= 2, "a person's message and the agent's answer");
  // Not even sealed in its first day: one shown again soon is never sent.
  assert.deepEqual(await cloud.upkeep(archivedAt + DAY_MS / 2), { sealed: 0, evicted: 0 });
  assert.equal(await cloud.upkeep(archivedAt + 6 * DAY_MS).then((d) => d.sealed), 1);
  const [receipt] = receipts(r, key);
  assert.ok(receipt !== undefined && receipt.hasChat && receipt.hasTranscripts && receipt.evictedAt === null);
  const { catalog, manifest } = await published(bucket, receipt);
  assert.equal(manifest.archiveId, receipt.archiveId);
  assert.equal(manifest.conversationKey, receipt.conversationKey);
  assert.match(manifest.chatBlob.key, /^b:r:[0-9a-f]{64}$/);
  const chatObject = await archivedObject(catalog, manifest.chatBlob.key);
  assert.ok(bucket.objects.has(chatObject), "the published chat has a bundle");
  assert.ok(onDisk(transcript) && existsSync(join(workspace, "uploads", "shot.png")) && evictedAt(r, thread) === null, "still on the disk at 6 days");
  // Sealed already: not sent again.
  const puts = bucket.puts;
  assert.deepEqual(await cloud.upkeep(archivedAt + 6.5 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.equal(bucket.puts, puts);
  assert.deepEqual(await cloud.upkeep(archivedAt + 7 * DAY_MS), { sealed: 0, evicted: 1 });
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
  await assert.rejects(cloud.seal(anchor, readBackupConfig(targetConfig(), "ws").s3[0]!.id), /The conversation changed during seal/);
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
  // Its days counted from now: still on the disk 7 days after the first archiving, the old receipt stale.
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
  const elsewhere = await published(bucket, receipts(r, key)[0]!, readBackupConfig(targetConfig({ bucket: "elsewhere" }), "ws").s3[0]!);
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
  const before = readBackupConfig(targetConfig(), "ws");
  assert.deepEqual(targetsMoved(before, readBackupConfig(targetConfig(), "ws")), []);
  assert.deepEqual(targetsMoved(before, readBackupConfig(targetConfig({ bucket: "elsewhere" }), "ws")), ["r2"]);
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
  at(archivedAt + 7 * DAY_MS - 30 * 60_000);
  assert.deepEqual(await cloud.upkeep(archivedAt + 7 * DAY_MS - 30 * 60_000), { sealed: 1, evicted: 0 });
  at(archivedAt + 7 * DAY_MS + 30 * 60_000);
  assert.deepEqual(await cloud.upkeep(archivedAt + 7 * DAY_MS + 30 * 60_000), { sealed: 0, evicted: 1 }, "due within the hour, let go");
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
    const config = readBackupConfig(targetConfig(), "ws");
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

test("open_proposals_entries_ai never resurrects resolved inline proposals on cloud restore (fresh and upgraded DB)", () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-cloud-open-proposals-"));
  const p1 = JSON.stringify({ id: "prop-id-1", status: "pending", proposer: "chat:s1", name: "prop-resolved", reason: "r1" });
  const p2 = JSON.stringify({ id: "prop-id-2", status: "pending", proposer: "chat:s1", name: "prop-still-open", reason: "r2" });
  try {
    // 1. Fresh DB: evict and restore both resolved (n=1) and unresolved (n=2) inline proposals.
    const freshPath = join(dir, "fresh.db");
    const sFresh = Store.open(freshPath);
    try {
      const tid = 101;
      sFresh.db.prepare("INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'web', 'CHAT', 'ts-101', 'open-proposals-restore', 1000)").run(tid);
      sFresh.db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at, proposal) VALUES (?, 1, 'message', 'agent', 'agent:a1', 'p1', 1001, ?)").run(tid, p1);
      sFresh.db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at, proposal) VALUES (?, 2, 'message', 'agent', 'agent:a1', 'p2', 1002, ?)").run(tid, p2);
      sFresh.db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, 3, 'message', 'person', 'u@example.com', 'tail', 1003)").run(tid);
      sFresh.db.prepare("INSERT INTO proposal_outcomes (thread, n, status, project, resolved_by, resolved_at) VALUES (?, 1, 'approved', 'proj-1', 'u@example.com', 1010)").run(tid);
      assert.equal(sFresh.findPendingProposal(tid, "chat:s1", "prop-resolved"), null);
      assert.equal(sFresh.findPendingProposal(tid, "chat:s1", "prop-still-open")?.n, 2);

      // Cloud eviction removes entries n < 3 while keeping proposal_outcomes.
      sFresh.db.prepare("DELETE FROM entries WHERE thread = ? AND n < 3").run(tid);
      const countOpen = (n: number) =>
        (sFresh.db.prepare("SELECT COUNT(*) AS c FROM open_proposals WHERE thread = ? AND n = ?").get(tid, n) as { c: number }).c;
      assert.equal(countOpen(1), 0);
      assert.equal(countOpen(2), 0);

      sFresh.db.exec("BEGIN IMMEDIATE");
      try {
        const put = cloudRestoreInTx(sFresh.db, [tid], [
          { t: "entries", r: { thread: tid, n: 1, kind: "message", author_kind: "agent", author: "agent:a1", text: "p1", at: 1001, proposal: p1 } },
          { t: "entries", r: { thread: tid, n: 2, kind: "message", author_kind: "agent", author: "agent:a1", text: "p2", at: 1002, proposal: p2 } },
        ]);
        sFresh.db.exec("COMMIT");
        assert.equal(put, 2);
      } catch (e) {
        sFresh.db.exec("ROLLBACK");
        throw e;
      }
      assert.equal(countOpen(1), 0, "resolved proposal n=1 must not resurrect into open_proposals on restore");
      assert.equal(sFresh.findPendingProposal(tid, "chat:s1", "prop-resolved"), null);
      assert.equal(countOpen(2), 1, "unresolved proposal n=2 must be restored into open_proposals");
      assert.equal(sFresh.findPendingProposal(tid, "chat:s1", "prop-still-open")?.n, 2);
    } finally {
      sFresh.close();
    }

    // 2. Existing v2 DB upgrade on Store.open: replaces old unguarded trigger, purges zombie row, and guards future restores.
    const upPath = join(dir, "upgrade.db");
    const threadId = 202;
    const sOld = Store.open(upPath);
    try {
      sOld.db.prepare("INSERT INTO threads (id, surface, channel, thread_ts, title, created_at) VALUES (?, 'web', 'CHAT', 'ts-202', 'open-proposals-upgrade', 2000)").run(threadId);
      // Downgrade to old v2 trigger & metadata, then seed a resolved proposal with a zombie open_proposals row.
      sOld.db.exec(`
        DROP TRIGGER IF EXISTS open_proposals_entries_ai;
        CREATE TRIGGER open_proposals_entries_ai AFTER INSERT ON entries
        WHEN NEW.proposal IS NOT NULL AND json_valid(NEW.proposal) AND json_extract(NEW.proposal, '$.status') = 'pending' BEGIN
          INSERT OR IGNORE INTO open_proposals (thread, proposer, name, n)
          VALUES (
            NEW.thread,
            COALESCE(NULLIF(json_extract(NEW.proposal, '$.proposer'), ''), NEW.author),
            COALESCE(json_extract(NEW.proposal, '$.name'), ''),
            NEW.n
          );
        END;
        DELETE FROM _project_index_meta WHERE key = 'open_proposals_v3';
        INSERT OR REPLACE INTO _project_index_meta (key, val) VALUES ('open_proposals_v2', '1');
      `);
      sOld.db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at, proposal) VALUES (?, 1, 'message', 'agent', 'agent:a1', 'p1', 2001, ?)").run(threadId, p1);
      sOld.db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at, proposal) VALUES (?, 2, 'message', 'agent', 'agent:a1', 'p2', 2002, ?)").run(threadId, p2);
      sOld.db.prepare("INSERT INTO proposal_outcomes (thread, n, status, project, resolved_by, resolved_at) VALUES (?, 1, 'approved', 'proj-1', 'u@example.com', 2010)").run(threadId);
      sOld.db.prepare("INSERT OR IGNORE INTO open_proposals (thread, proposer, name, n) VALUES (?, 'chat:s1', 'prop-resolved', 1)").run(threadId);
    } finally {
      sOld.close();
    }

    const sUp = Store.open(upPath);
    try {
      const trig = sUp.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'open_proposals_entries_ai'").get() as { sql: string } | undefined;
      assert.ok(trig?.sql.includes("NOT EXISTS (SELECT 1 FROM proposal_outcomes"), `upgraded trigger must guard on proposal_outcomes: ${trig?.sql}`);
      const countOpen = (n: number) =>
        (sUp.db.prepare("SELECT COUNT(*) AS c FROM open_proposals WHERE thread = ? AND n = ?").get(threadId, n) as { c: number }).c;
      assert.equal(countOpen(1), 0, "upgrade must purge pre-existing zombie open_proposals row");
      assert.equal(countOpen(2), 1, "upgrade must keep unresolved open_proposals row");

      sUp.db.prepare("DELETE FROM entries WHERE thread = ? AND n = 1").run(threadId);
      sUp.db.exec("BEGIN IMMEDIATE");
      try {
        cloudRestoreInTx(sUp.db, [threadId], [
          { t: "entries", r: { thread: threadId, n: 1, kind: "message", author_kind: "agent", author: "agent:a1", text: "p1", at: 2001, proposal: p1 } },
        ]);
        sUp.db.exec("COMMIT");
      } catch (e) {
        sUp.db.exec("ROLLBACK");
        throw e;
      }
      assert.equal(countOpen(1), 0, "restoring resolved entry n=1 after upgrade must not resurrect open_proposals");
      assert.equal(sUp.findPendingProposal(threadId, "chat:s1", "prop-resolved"), null);
    } finally {
      sUp.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


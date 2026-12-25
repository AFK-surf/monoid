// Second half of the cloud-archive suite (CMFT retention, batching, upkeep rounds, sealedRound/slowRound; see cloud-archive.test.ts).
import { CmftConnectRuntime } from "../src/comma/cmft.ts";
import { CMFT_READY } from "../src/store/cmft-retention.ts";
import { Admin } from "../src/api/admin.ts";
import { png4k } from "./cas-png.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, createHmac } from "node:crypto";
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
import { catalogAccess, deleteRoutes, withCatalogWriteLock } from "../src/replica/catalog-access.ts";
import { AGY_DERIVED, CloudArchive, CloudArchiveUnavailable, DAY_MS, DISK_LOW_EVICT_EVERY_MS, DISK_LOW_EVICT_MOST, EVICT_EVERY_MS, EVICT_MOST, keptOf, sameKept } from "../src/replica/cloud-archive.ts";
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


import { type Opts, archivedSession, entriesOf, evictedAt, onDisk, receipts, rig, turnsOf } from "./_cloud-archive-helpers.ts";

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
  const cfg = readBackupConfig(targetConfig(), "ws");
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
  const config = readBackupConfig(targetConfig(), "ws");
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

/// `bytes` that do not compress (deterministic AES-CTR keystream), the same each run.
function incompressible(bytes: number): Buffer {
  return createCipheriv("aes-128-ctr", Buffer.alloc(16, 1), Buffer.alloc(16, 0)).update(Buffer.alloc(bytes));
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
  const later = Math.max(...sessions.map((x) => r.session(x.key).archivedAt!)) + 8 * DAY_MS;
  at(later);
  assert.deepEqual(await cloudOf().upkeep(later - 6 * DAY_MS), { sealed: 3, evicted: 0 });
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
  const later = Math.max(r.session(x.key).archivedAt!, r.session(a.key).archivedAt!) + 8 * DAY_MS;
  assert.deepEqual(await cloudOf().upkeep(later - 6 * DAY_MS), { sealed: 2, evicted: 0 });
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

test("compact skips a busy writer only for a clean scope swept within a day", async t => {
  const { r, cloud, cloudOf, bucket, due } = await sealedRound(1);
  t.after(() => r.close());
  const db = r.store.db;
  const target = readBackupConfig(targetConfig(), "ws").s3[0]!;
  await cloud.compact(due, false);
  const reset = () => db.prepare("UPDATE cloud_catalog_upkeep SET swept_at=?,pending_legacy=0,pending_compaction=0").run(due);
  reset();
  const requests = () => bucket.heads + bucket.lists + bucket.puts + bucket.deletes + bucket.ranges.length
    + [...bucket.gets.values()].reduce((a, b) => a + b, 0);
  const before = requests();
  await withCatalogWriteLock(target, "ws", ORIGIN, async () => {
    await cloud.stop();
    await cloud.compact(due + DAY_MS - 1, false);
  });
  await cloud.compact(due, false);
  assert.equal(requests(), before);
  for (const [change, now, force] of [
    ["", due, true], ["", due - 1, false], ["", due + DAY_MS, false],
    ["UPDATE cloud_catalog_upkeep SET pending_legacy=1", due, false],
    ["UPDATE cloud_catalog_upkeep SET pending_compaction=1", due, false],
    ["UPDATE cloud_catalog_upkeep SET swept_at=NULL", due, false],
    ["DELETE FROM cloud_catalog_upkeep", due, false],
  ] as const) {
    reset();
    if (change) db.exec(change);
    const count = requests();
    await cloudOf().compact(now, force, "ws");
    assert.ok(requests() > count, change || String(now));
  }
});

for (const stop of [false, true]) test(`ready archive leaves before sealing starts (stop=${stop})`, async t => {
  const { r, cloud, bucket, sessions, due } = await sealedRound(1);
  t.after(() => r.close());
  const first = sessions[0]!;
  const next = await archivedSession(r, "1700000001.000100");
  await cloud.compact(due, false);
  const evict = t.mock.method(r.store, "cloudEvict");
  let goneAtUpload: boolean | undefined;
  bucket.beforePut = async () => {
    goneAtUpload ??= !onDisk(first.transcript) && evictedAt(r, first.thread) !== null;
    if (stop) await cloud.stop();
  };
  const done = await cloud.upkeep(due);
  assert.equal(goneAtUpload, true);
  assert.equal(done.evicted, 1);
  if (!stop) assert.equal(done.sealed, 1);
  assert.equal(evict.mock.callCount(), 1);
  assert.ok(onDisk(next.transcript));
});

test("a read that cancels the first eviction leaves the round free to evict a new seal", async t => {
  const { r, cloud, sessions, due, anchors } = await sealedRound(1);
  t.after(() => r.close());
  const next = await archivedSession(r, "1700000001.000100");
  const commit = r.store.cloudEvict.bind(r.store);
  const evict = t.mock.method(r.store, "cloudEvict", (plan: CloudEvictPlan, cooldownAt?: number) => {
    if (plan.anchor === anchors[0]) {
      r.store.db.prepare("UPDATE cloud_archives SET touched_at=? WHERE conversation_key=?").run(due, plan.anchor);
    }
    return commit(plan, cooldownAt);
  });
  assert.deepEqual(await cloud.upkeep(due), { sealed: 1, evicted: 1 });
  assert.equal(evict.mock.callCount(), 2);
  assert.ok(onDisk(sessions[0]!.transcript));
  assert.ok(!onDisk(next.transcript));
});

test("diskLow accelerates archive eviction cooldown and round cap while keeping seal cap", async t => {
  assert.equal(EVICT_MOST, 64);
  assert.equal(EVICT_EVERY_MS, 2 * 60 * 60_000);
  assert.equal(DISK_LOW_EVICT_MOST, 256);
  assert.equal(DISK_LOW_EVICT_EVERY_MS, 5 * 60_000);
  const { r, cloudOf, at, due } = await sealedRound(8);
  t.after(() => r.close());
  let low = true;
  const cloud = cloudOf({
    diskLow: () => low,
    most: { check: 2, seal: 2, evict: 2, evictEveryMs: EVICT_EVERY_MS, diskLowEvict: 4, diskLowEvictEveryMs: DISK_LOW_EVICT_EVERY_MS },
  });
  at(due);
  const r1 = await cloud.upkeep(due);
  assert.equal(r1.evicted, 4, "diskLow expands evictMost and checkMost to 4");

  // At 5m - 1 under diskLow=true: eviction is still held.
  at(due + DISK_LOW_EVICT_EVERY_MS - 1);
  assert.equal((await cloud.upkeep(due + DISK_LOW_EVICT_EVERY_MS - 1)).evicted, 0, "held at 5m - 1 under diskLow");

  // At 5m under diskLow=true: eviction runs again (4 remaining due sealed conversations).
  const t2 = due + DISK_LOW_EVICT_EVERY_MS;
  at(t2);
  assert.equal((await cloud.upkeep(t2)).evicted, 4, "evicts at 5m under diskLow");

  // Add 3 unsealed archived conversations: under diskLow=true, sealMost stays capped at 2 (not expanded to 4).
  for (let i = 9; i <= 11; i++) await archivedSession(r, `17000000${String(i).padStart(2, "0")}.000100`);
  at(t2 + 1000);
  const rSeal1 = await cloud.upkeep(t2 + 1000);
  assert.equal(rSeal1.sealed, 2, "diskLow keeps sealMost at 2 even with checkMost=4");
  assert.equal(rSeal1.evicted, 0, "still within 5m cooldown");
  assert.equal((await cloud.upkeep(t2 + 2000)).sealed, 1, "seals 3rd unsealed conversation");

  // Clear diskLow=false: immediately restores 2h cooldown and normal evictMost=2.
  low = false;
  at(t2 + DISK_LOW_EVICT_EVERY_MS);
  assert.equal((await cloud.upkeep(t2 + DISK_LOW_EVICT_EVERY_MS)).evicted, 0, "diskLow=false immediately restores 2h cooldown");

  at(t2 + EVICT_EVERY_MS);
  assert.equal((await cloud.upkeep(t2 + EVICT_EVERY_MS)).evicted, 2, "diskLow=false immediately restores evictMost=2");
});

test("stopping or AbortError during archive seal or verification logs info instead of warn", async t => {
  const { r, cloudOf, bucket, due } = await sealedRound(1);
  t.after(() => r.close());
  await archivedSession(r, "1700000001.000100");
  const infos: string[] = [];
  const warns: string[] = [];
  t.mock.method(log, "info", (_part: string, what: string) => { infos.push(what); });
  t.mock.method(log, "warn", (_part: string, what: string) => { warns.push(what); });

  const abortErr = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  const abortCloud = cloudOf();
  bucket.beforePut = async () => { throw abortErr; };
  bucket.beforeRange = () => { throw abortErr; };
  await abortCloud.upkeep(due);
  assert.equal(warns.filter((w) => w.includes("archive batch deferred") || w.includes("incomplete or unreachable") || w.includes("archive eviction deferred")).length, 0, `expected zero cancel warns, got: ${warns.join(" | ")}`);
  assert.ok(infos.includes("archive verification cancelled"), `expected archive verification cancelled info log, got: ${infos.join(" | ")}`);
  assert.ok(infos.includes("archive batch cancelled"), `expected archive batch cancelled info log, got: ${infos.join(" | ")}`);

  infos.length = 0;
  warns.length = 0;
  const realErr = new Error("network unreachable");
  bucket.beforePut = async () => { throw realErr; };
  bucket.beforeRange = () => { throw realErr; };
  await cloudOf().upkeep(due);
  assert.ok(warns.some((w) => w.includes("incomplete or unreachable")), "real verify error still logs warn");
  assert.ok(warns.some((w) => w.includes("archive batch deferred")), "real seal error still logs warn");
});

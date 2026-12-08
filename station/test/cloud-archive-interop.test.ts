// The cloud archive across the two stations (src/replica/cloud-archive.ts, pion/station-host/host_upkeep
// `cloud_seal.pion`): either may seal a conversation and let it go, and the other reads it back byte for byte. The Pion
// station sealed `fixtures/cloud-archive-pion.json` (its `cloud_interop_test.pion` makes it and holds it to the same
// digest); this station sealed `fixtures/cloud-archive-node.json` (`CloudArchive.upkeep` over the same conversation,
// sealed then let go past 15 days, its transcript a 5 MiB copy in two pieces), whose objects the Pion test reads back.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { type ArchiveClient, CloudArchive } from "../src/replica/cloud-archive.ts";
import { Store } from "../src/store/store.ts";
import { Bucket } from "./cloud-archive-fakes.ts";

/// The digest of the objects the Pion station seals for its golden conversation (`CLOUD_PION_GOLDEN`).
const PION_GOLDEN = "6eb5e145eb8f3ed7f7aba0880f04ec039a66be43268b31d4b283cbe532ea283f";
/// The digest of the objects this station sealed into `fixtures/cloud-archive-node.json` (`CLOUD_NODE_GOLDEN`).
const NODE_GOLDEN = "e37b1676ea55df1b080def0d137f912856024043062362d71742569656a5fda4";

type Fixture = {
  digest: string;
  key: string;
  receipt: Record<string, unknown>;
  files: Record<string, string>;
  upload: string;
  transcript?: { path: string; sha256: string; size: number };
  objects: Record<string, string>;
};

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as Fixture;

/// The sorted keys of a bucket with each object's SHA-256, hashed (the Pion test's `cloud_golden_digest`).
const digestOf = (objects: Map<string, Buffer>) => createHash("sha256")
  .update([...objects.keys()].sort().map((k) => `${k}\n${createHash("sha256").update(objects.get(k)!).digest("hex")}\n`).join(""))
  .digest("hex");

/// A station's store holding conversation `s1` as it is once let go: its thread's last entry and letter, its session's
/// latest turn, both marked away, and the receipt of the archive it went to.
function evictedStation(f: Fixture) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-interop-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const workspace = join(dir, "sessions", "thread", "s1", "workspace");
  mkdirSync(workspace, { recursive: true });
  const db = store.db;
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, archived_at, runtime_session_id, cloud_evicted_at)
    VALUES ('s1', 'stillfail', 'thread', 'claude', 'p1', ?, 'tok-s1', 1, 1, 1000000, 'rt-s1', 1383400000)`).run(workspace);
  db.prepare("INSERT INTO threads (id, surface, channel, thread_ts, created_at, cloud_evicted_at) VALUES (1, 'stillfail', 'CHAT', 't1', 1, 1383400000)").run();
  db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (1, 's1', 'stillfail', 1)").run();
  db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (1, 3, 'message', 's1-m3', 'person', 'lin@example.com', 'said 3', 3)").run();
  db.prepare("INSERT INTO letters (thread, n, ts, author_kind, author, text, at, letter) VALUES (1, 1, 's1-l1', 'agent', 's1', 'a letter', 1, 'l1')").run();
  db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome) VALUES ('s1-t2', 's1', 'prompt', 3, 4, 'completed')").run();
  const r = f.receipt;
  const cols = Object.keys(r);
  db.prepare(`INSERT INTO cloud_archives (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c] as string | number | null));
  const bucket = new Bucket();
  for (const [k, v] of Object.entries(f.objects)) bucket.objects.set(k, Buffer.from(v, "base64"));
  const cloud = new CloudArchive({
    store,
    config: () => ({ dataDir: dir, profiles: [] }),
    backup: () => readBackupConfig({ backup: { s3: [{ id: "r2", name: "R2", endpoint: "http://127.0.0.1:9000", bucket: "kept", prefix: "p", accessKeyId: "ak", secretAccessKey: "sk", encryptionKey: f.key, includeTranscripts: true }] } }),
    home: () => "ws1",
    // (another station reads it: what binds its objects is the receipt's origin, the station that sealed it)
    origin: () => "station-reader",
    now: () => 2_000_000_000,
    client: () => bucket.client() as ArchiveClient,
  });
  return { dir, store, cloud, bucket, workspace };
}

test("an archive the Pion station sealed and let go is read back by this station byte for byte", async () => {
  const f = fixture("cloud-archive-pion.json");
  const { dir, store, cloud, bucket, workspace } = evictedStation(f);
  try {
    assert.equal(digestOf(bucket.objects), PION_GOLDEN, "the fixture is what the Pion station seals (cloud_interop_test.pion)");
    assert.equal(f.digest, PION_GOLDEN);
    assert.equal(cloud.evicted("s1"), true);
    await cloud.bringBack("s1");
    for (const [rel, text] of Object.entries(f.files)) assert.equal(readFileSync(join(dir, rel), "utf8"), text, rel);
    assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), f.upload);
    const entries = store.db.prepare("SELECT n, ts, text FROM entries WHERE thread = 1 ORDER BY n").all();
    assert.deepEqual(entries.map((e) => [e.n, e.ts, e.text]), [[1, "s1-m1", "said 1"], [2, "s1-m2", "said 2"], [3, "s1-m3", "said 3"]]);
    assert.deepEqual(store.db.prepare("SELECT id FROM turns WHERE session_key = 's1' ORDER BY started_at").all().map((t) => t.id), ["s1-t1", "s1-t2"]);
    assert.equal(cloud.evicted("s1"), false, "wholly back");
    assert.equal(store.cloudReceipts("s1")[0]!.evictedAt, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an archive this station sealed, which the Pion station reads back, is still this station's to read", async () => {
  const f = fixture("cloud-archive-node.json");
  const { dir, store, cloud, bucket } = evictedStation(f);
  try {
    assert.equal(digestOf(bucket.objects), NODE_GOLDEN, "the objects cloud_interop_test.pion reads back");
    await cloud.bringBack("s1");
    const t = f.transcript!;
    const back = readFileSync(join(dir, t.path));
    assert.equal(back.length, t.size);
    assert.equal(createHash("sha256").update(back).digest("hex"), t.sha256, "its two pieces, byte for byte");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = 1").get()!.c, 3);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

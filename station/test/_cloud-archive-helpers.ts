// Shared harness helpers for cloud-archive*.test.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { deleteRoutes } from "../src/replica/catalog-access.ts";
import { CloudArchive, DAY_MS } from "../src/replica/cloud-archive.ts";
import { packed } from "../src/sessions/archive.ts";
import { ColdRooms } from "../src/sessions/cold.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { archive, expireArchived, transcriptCopy } from "../src/sessions/lifecycle.ts";
import { Bucket, ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, message, settle, testClock } from "./hub-fakes.ts";

export type Opts = { s3?: boolean; includeAttachments?: boolean; includeTranscripts?: boolean; days?: number; prefix?: string; encryptionKey?: string };

/// A rig whose hub keeps archived sessions cold, with a cloud archive over a bucket in memory. `cloudOf` makes another
/// over the same store (another station's origin, the ones it took the place of, another bucket name).
export function rig(o: Opts = {}, clock?: ReturnType<typeof testClock>["clock"]) {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold, workspaces: ["ws"], ...(clock ? { clock } : {}) });
  const bucket = new Bucket();
  let now = 0;
  const cloudOf = (c: { origin?: string; formerly?: string[]; bucket?: string; diskLow?: () => boolean; most?: { check?: number; seal?: number; evict?: number; evictEveryMs?: number; diskLowEvict?: number; diskLowEvictEveryMs?: number } } = {}) => {
    const backup = () => readBackupConfig(o.s3 === false
      ? { backup: { evictArchivedAfterDays: o.days } }
      : targetConfig({ includeAttachments: o.includeAttachments, includeTranscripts: o.includeTranscripts, days: o.days, bucket: c.bucket, prefix: o.prefix, encryptionKey: o.encryptionKey }), "ws");
    const origin = c.origin ?? ORIGIN;
    const formerly = c.formerly ?? [];
    r.store.cloudDeleteRoutes = () => deleteRoutes(backup(), origin, formerly, "ws");
    return new CloudArchive({
      store: r.store, config: () => r.config, backup, home: () => "ws", origin: () => origin,
      now: () => now, restoring: (k) => r.hub.restoring(k), transcriptCopy: (k) => transcriptCopy(r.hub, k),
      formerly: () => formerly, client: (target) => bucket.client(target), diskLow: c.diskLow, most: c.most,
    });
  };
  const cloud = cloudOf();
  r.hub.cloudArchive = cloud;
  return { r, bucket, cloud, cloudOf, at: (ms: number) => (now = ms) };
}

/// An idle session with its history, a file sent in its chat, archived and packed.
export async function archivedSession(r: Rig, ts = "1700000000.000100", runtimeId?: string) {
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

export const entriesOf = (r: Rig, thread: number) => r.store.db.prepare("SELECT * FROM entries WHERE thread = ? ORDER BY n").all(thread);
export const turnsOf = (r: Rig, key: string) => r.store.db.prepare("SELECT * FROM turns WHERE session_key = ? ORDER BY started_at, rowid").all(key);
export const evictedAt = (r: Rig, thread: number) => (r.store.db.prepare("SELECT cloud_evicted_at AS at FROM threads WHERE id = ?").get(thread) as { at: number | null }).at;
export const receipts = (r: Rig, key: string) => r.store.cloudReceipts(r.store.conversationOf(key));
export const onDisk = (transcript: string) => existsSync(transcript) || existsSync(packed(transcript));


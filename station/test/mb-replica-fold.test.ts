// Second half of the mb-replica export/restore parity suite (member-gone replay, archive fold, W22/W25 sweeps; see mb-replica.test.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { MbProcess, pionBinary } from "../src/read/mb-reader.ts";
import { claudeProject } from "../src/read/transcript.ts";
import { PeerPlace, serve } from "../src/replica/peers.ts";
import { FolderPlace, type Known, level } from "../src/replica/places.ts";
import { cloudRows } from "../src/store/cloud-archive.ts";
import { tell } from "../src/replica/copies.ts";
import { COMPACT_AFTER_MS, Exporter, type Told, genDir, nothingTold, ownDir } from "./reference/replica-export.ts";
import { type Head, decodeBatch } from "./reference/replica-format.ts";
import { readCopy, takeBack, takeBackSoon } from "./reference/replica-restore.ts";
import { ProgramRunner, exportThread } from "../src/replica/runner.ts";
import { sessionUploadsDir } from "../src/sessions/uploads-dir.ts";
import { Store } from "../src/store/store.ts";
import { HOME, ORIGIN, OTHER, attach, chat, dataDir, station } from "./replica-fakes.ts";
import { testClock } from "./hub-fakes.ts";

import { withoutCpuMs } from "./builder-cpu.ts";
import { Both, type ExportOptions, type Json, MbExport, NOW, batchOf, binary, genOf, headOf, keeper, metaOf, normal, places, skip, started, state, waiting, written } from "./_mb-replica-helpers.ts";

describe("mb-replica-fold", { concurrency: 4 }, () => {
test("a member gone replayed over many passes folds whole once as it ends, across a restart; an eviction meanwhile waits for it, a deletion folds at once", { skip }, async () => {
  const made = station();
  const s = made.store;
  const a = s.sessionThreads("chat:a")[0]!.thread.id;
  // (more entries than five pages: a replay of them takes a pass a page at a small batch)
  const add = s.db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, attachments, at) VALUES (?, ?, ?, 'message', 'person', 'lin@example.com', ?, '[]', ?)");
  const top = Number((s.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(a) as { n: number }).n);
  s.db.exec("BEGIN");
  for (let i = 1; i <= 3_200; i++) add.run(a, top + i, `many.${i}`, `entry ${i} ${"x".repeat(40)}`, i);
  s.db.exec("COMMIT");
  // A second member of the thread: its leaving replays the thread from its first entry.
  s.db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, 'chat:b', 'chat', 1)").run(a);
  const both = new Both(made, { batchBytes: 16_384 });
  await both.start();
  try {
    const first = await both.drain();
    const messages = first.heads[HOME].messages;
    const history = first.heads[HOME].batches as string[];
    assert.ok(history.length > 4, "a history of batches");
    const firstBatch = history[0]!;
    const replaying = (which: "ts" | "mb") => {
      const d = new DatabaseSync(join(both.replica(which), "export.db"), { readOnly: true });
      try {
        return (d.prepare("SELECT COUNT(*) AS n FROM replaying").get() as { n: number }).n;
      } finally {
        d.close();
      }
    };
    s.db.prepare("DELETE FROM thread_sessions WHERE thread = ? AND session = 'chat:b'").run(a);
    let p = await both.pass({ ...both.take(), threads: [a] });
    let passes = 0;
    // Each pass of the replay writes its own batches and folds only their tail: the history stays as it was, its
    // messages counted again until the fold whole recounts them.
    while (p.more && passes < 3) {
      passes++;
      assert.equal(p.heads[HOME].batches[0], firstBatch, `replay pass ${passes}: the history kept`);
      assert.ok(p.heads[HOME].messages > messages, `replay pass ${passes}: not recounted yet`);
      assert.equal(replaying("ts"), 1);
      p = await both.pass(nothingTold());
    }
    assert.ok(p.more, "still replaying");
    // Stopped half way (a station restarted): the replay goes on where it was.
    await both.close();
    await both.reopen();
    assert.equal(replaying("mb"), 1, "kept across a restart");
    assert.equal(metaOf(both, `replay_defer:${HOME}`), null, "a member gone's replay: none to defer, across a restart");
    p = await both.pass(nothingTold());
    passes++;
    assert.ok(p.more);
    assert.equal(p.heads[HOME].batches[0], firstBatch, "after the restart: the history kept");
    // A deletion during the replay folds the generation whole in its own pass.
    s.deleteSession(made.deleted);
    p = await both.pass();
    passes++;
    assert.ok(p.more, "the deletion's pass is one of the replay");
    assert.notEqual(p.heads[HOME].batches[0], firstBatch, "the deletion folded at once");
    let after = p.heads[HOME].batches[0];
    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 }, "the deletion's fold whole leaves none waiting");
    // An eviction waits for its fold whole: the history kept, one waiting from now.
    const conv = s.cloudConversation("chat:b");
    assert.ok(s.cloudEvict({ ...conv, members: ["chat:b"], targets: [] }));
    p = await both.pass();
    passes++;
    assert.ok(p.more, "the eviction's pass is one of the replay");
    assert.equal(p.heads[HOME].batches[0], after, "the eviction waits");
    // (its thread and its session evicted: one waiting each)
    assert.deepEqual(waiting(both, HOME), { pending: 2, since: both.now });
    while (p.more) {
      both.now += 1_000;
      const last = await both.pass(nothingTold());
      passes++;
      if (last.more) assert.equal(last.heads[HOME].batches[0], after, `replay pass ${passes}: the history kept`);
      p = last;
    }
    assert.ok(passes >= 6, `${passes} passes of the replay`);
    // A member gone: the replay's end folds whole at once (another workspace's previews go), what waited with it.
    assert.notEqual(p.heads[HOME].batches[0], after, "the replay's end folded whole");
    assert.equal(replaying("ts"), 0);
    assert.equal(replaying("mb"), 0);
    assert.equal(metaOf(both, `replay_defer:${HOME}`), null, "the member gone's fold done");
    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 }, "the fold whole took the eviction's wait");
    const settled = p.heads[HOME].messages;
    assert.ok(settled < messages, "recounted: the deleted and evicted chats' messages gone, the replayed ones once");
    assert.equal((await both.pass(nothingTold())).wrote, 0);
    // A pass that stopped after the heads were written and before `replaying` was emptied (with nothing to say then)
    // ends the replay again, its count the same.
    await both.close();
    for (const which of ["ts", "mb"] as const) {
      const d = new DatabaseSync(join(both.replica(which), "export.db"));
      d.prepare("INSERT INTO replaying (ws, thread) VALUES (?, ?)").run(HOME, a);
      d.close();
    }
    await both.reopen();
    const again = await both.drain(nothingTold());
    // (a run's first pass says the deleted chat's `gone` again: its fold whole takes the replay's end too)
    assert.equal(again.wrote, 1, "folded whole once");
    assert.equal(again.heads[HOME].messages, settled);
    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 });
    assert.equal(replaying("ts"), 0);
    assert.equal(replaying("mb"), 0);
    assert.equal((await both.pass(nothingTold())).wrote, 0);
  } finally {
    await both.close();
    s.close();
  }
});

test("a member gone's replay left unfinished by an exporter from before folds whole as it ends, a chat back from its archive meanwhile too", { skip }, async () => {
  const made = station();
  const s = made.store;
  const a = s.sessionThreads("chat:a")[0]!.thread.id;
  const add = s.db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, attachments, at) VALUES (?, ?, ?, 'message', 'person', 'lin@example.com', ?, '[]', ?)");
  const top = Number((s.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(a) as { n: number }).n);
  s.db.exec("BEGIN");
  for (let i = 1; i <= 3_200; i++) add.run(a, top + i, `many.${i}`, `entry ${i} ${"x".repeat(40)}`, i);
  s.db.exec("COMMIT");
  s.db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, 'chat:b', 'chat', 1)").run(a);
  const both = new Both(made, { batchBytes: 16_384 });
  await both.start();
  try {
    const first = await both.drain();
    const firstBatch = (first.heads[HOME].batches as string[])[0]!;
    const replaying = (which: "ts" | "mb") => {
      const d = new DatabaseSync(join(both.replica(which), "export.db"), { readOnly: true });
      try {
        return (d.prepare("SELECT COUNT(*) AS n FROM replaying").get() as { n: number }).n;
      } finally {
        d.close();
      }
    };
    // chat:b leaves the thread; its replay stopped half way by an exporter from before, which kept no mark of it.
    s.db.prepare("DELETE FROM thread_sessions WHERE thread = ? AND session = 'chat:b'").run(a);
    let p = await both.pass({ ...both.take(), threads: [a] });
    assert.ok(p.more, "replaying");
    p = await both.pass(nothingTold());
    assert.ok(p.more, "still replaying");
    await both.close();
    for (const which of ["ts", "mb"] as const) {
      const d = new DatabaseSync(join(both.replica(which), "export.db"));
      d.exec("DELETE FROM meta WHERE k LIKE 'replay_%'");
      d.close();
    }
    await both.reopen();
    assert.equal(replaying("mb"), 1, "kept across the upgrade");
    // A chat back from its archive in the same workspace while the replay goes on: no deferral for it either.
    both.now += 60_000;
    const conv = s.cloudConversation("chat:b");
    const archive = [...cloudRows(s.db, conv)].flat();
    assert.ok(s.cloudEvict({ ...conv, members: ["chat:b"], targets: [] }));
    p = await both.pass();
    s.cloudRestoreRows(conv.threads, archive);
    s.cloudChatBack(conv.threads);
    p = await both.pass();
    let after = p.heads[HOME].batches[0];
    if (p.more) assert.equal(metaOf(both, `replay_defer:${HOME}`), null, "the return joins a replay under way: never deferred");
    let passes = 0;
    while (p.more) {
      both.now += 1_000;
      after = p.heads[HOME].batches[0];
      p = await both.pass(nothingTold());
      passes++;
    }
    assert.ok(passes > 0, "the replay ends in a later pass");
    assert.notEqual(p.heads[HOME].batches[0], after, "the replay's end folded whole");
    assert.notEqual(p.heads[HOME].batches[0], firstBatch);
    assert.equal(replaying("ts"), 0);
    assert.equal(replaying("mb"), 0);
    assert.equal(metaOf(both, `replay_defer:${HOME}`), null);
    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 }, "the fold whole took what waited");
    assert.equal((await both.pass(nothingTold())).wrote, 0);
  } finally {
    await both.close();
    s.close();
  }
});

test("a chat back from its archive waits for its fold whole, the copy taken back the same; 20 hours on it folds once, a head further on", { skip }, async () => {
  const made = station();
  const s = made.store;
  const key = "chat:b";
  const conv = s.cloudConversation(key);
  assert.equal(conv.blocked, null);
  const archive = [...cloudRows(s.db, conv)].flat();
  const both = new Both(made);
  await both.start();
  try {
    const first = await both.drain();
    const history = first.heads[HOME].batches[0];
    const records = (p: Json) => [...readCopy(genDir(ownDir(both.replica("ts")), HOME, p.heads[HOME].gen)).folded.records()].sort();
    // Evicted: waiting, the history kept.
    both.now += 60_000;
    const since = both.now;
    assert.ok(s.cloudEvict({ ...conv, members: [key], targets: [] }));
    let p = await both.drain();
    assert.equal(p.heads[HOME].batches[0], history, "the eviction waits");
    assert.deepEqual(waiting(both, HOME), { pending: 2, since });
    // Back: its replay's end waits too.
    both.now += 60_000;
    s.cloudRestoreRows(conv.threads, archive);
    s.cloudChatBack(conv.threads);
    s.cloudTranscriptsBack([key]);
    p = await both.drain();
    assert.equal(p.heads[HOME].batches[0], history, "the return waits");
    assert.equal(metaOf(both, `replay_defer:${HOME}`), null, "its deferral done with its replay");
    assert.deepEqual(waiting(both, HOME), { pending: 3, since });
    const unfolded = records(p);
    // 20 hours after the first: one fold whole, by a pass with nothing to say, its head one further on.
    both.now = since + COMPACT_AFTER_MS;
    const due = await both.pass(nothingTold());
    assert.equal(due.wrote, 1);
    assert.equal(due.heads[HOME].to, p.heads[HOME].to + 1, "a head no place holds already");
    assert.notEqual(due.heads[HOME].batches[0], history);
    assert.ok(due.heads[HOME].batches.every((b: string) => b.startsWith("0000000001-" + String(due.heads[HOME].to).padStart(10, "0") + "-")), "its batches up to its `to`");
    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 });
    assert.deepEqual(records(due), unfolded, "the same copy, folded whole or not");
    assert.equal((await both.pass(nothingTold())).wrote, 0);
  } finally {
    await both.close();
    s.close();
  }
});

test("a session deleted and the station stopped before its export: the next run, however soon, sweeps and folds its transcripts away", { skip }, async () => {
  for (const transcriptPassFiles of [undefined, 1]) {
    const made = station();
    const s = made.store;
    const key = "chat:a";
    const id = "w31-gone";
    s.setRuntimeSessionId(key, id);
    const dir = join(made.data, "transcripts", "claude", claudeProject(s.getSession(key)!.workspace)!);
    mkdirSync(join(dir, id), { recursive: true });
    const paths = [join(dir, id + ".jsonl"), join(dir, id, "sub-1.jsonl"), join(dir, id, "sub-2.jsonl")];
    for (const [i, path] of paths.entries()) writeFileSync(path, `{"text":"only chat:a's ${i}"}\n`);
    // (chat:b's transcripts, written again while the station was stopped: a sweep of a pass a file where it is cut short)
    s.setRuntimeSessionId("chat:b", "w31-kept");
    const kept = join(made.data, "transcripts", "claude", claudeProject(s.getSession("chat:b")!.workspace)!);
    mkdirSync(join(kept, "w31-kept"), { recursive: true });
    const others = [join(kept, "w31-kept.jsonl"), join(kept, "w31-kept", "sub-1.jsonl"), join(kept, "w31-kept", "sub-2.jsonl")];
    for (const path of others) writeFileSync(path, '{"text":"chat:b"}\n');
    const both = new Both(made, { transcriptPassFiles });
    await both.start();
    try {
      const first = await both.drain({ ...both.take(), transcripts: true });
      assert.ok(paths.every((path) => trRows(both.replica("ts"))[path] !== undefined), "chat:a's transcripts exported");
      const chunks = paths.flatMap((path) => JSON.parse(trRows(both.replica("ts"))[path]!.chunks) as string[]);
      assert.equal(metaOf(both, "full_transcripts_at"), String(both.now));
      await both.close();
      // Deleted, the station stopping before the export heard of it (no `removedSessions` told).
      s.deleteSession(key);
      for (const path of others) writeFileSync(path, '{"text":"chat:b, again"}\n');
      both.take();
      both.now += 10 * 60_000;
      await both.reopen();
      let p = await both.pass(nothingTold());
      let passes = 1;
      while (p.more) {
        // (a sweep cut short: what it found gone so far folded at once, its end kept nowhere until it is over)
        assert.equal(metaOf(both, "full_transcripts_at"), null);
        p = await both.pass(nothingTold());
        passes++;
      }
      if (transcriptPassFiles === 1) assert.ok(passes > 1, `${passes} passes`);
      for (const path of paths) assert.equal(trRows(both.replica("ts"))[path], undefined, `${path}: its row gone`);
      assert.deepEqual(Object.keys(p.heads[HOME].transcriptFiles ?? {}).filter((c) => chunks.includes(c)), [], "the head names none of its chunks");
      const gen = genDir(ownDir(both.replica("ts")), HOME, p.heads[HOME].gen);
      for (const name of p.heads[HOME].batches as string[]) {
        const lines = [...decodeBatch(readFileSync(join(gen, "log", name))).lines].join("\n");
        for (const path of paths) assert.ok(!lines.includes(path), `${name}: no line of ${path}`);
        for (const chunk of chunks) assert.ok(!lines.includes(chunk), `${name}: no chunk of it`);
      }
      assert.equal(metaOf(both, "session_gone_sweep"), null, "its sweep over");
      assert.equal(metaOf(both, "full_transcripts_at"), String(both.now), "its end kept");
    } finally {
      await both.close();
      s.close();
    }
  }
});

test("an export.db from before, a deletion said and its transcripts not yet swept: its first sweep here folds them away at once, later ones wait", { skip }, async () => {
  for (const transcriptPassFiles of [undefined, 1]) {
    const made = station();
    const s = made.store;
    const key = "chat:a";
    const id = "w31-zgone";
    s.setRuntimeSessionId(key, id);
    const dir = join(made.data, "transcripts", "claude", claudeProject(s.getSession(key)!.workspace)!);
    mkdirSync(join(dir, id), { recursive: true });
    const paths = [join(dir, id + ".jsonl"), join(dir, id, "sub-1.jsonl"), join(dir, id, "sub-2.jsonl")];
    for (const [i, path] of paths.entries()) writeFileSync(path, `{"text":"only chat:a's ${i}"}\n`);
    s.setRuntimeSessionId("chat:b", "w31-kept");
    const kept = join(made.data, "transcripts", "claude", claudeProject(s.getSession("chat:b")!.workspace)!);
    mkdirSync(join(kept, "w31-kept"), { recursive: true });
    const others = [join(kept, "w31-kept.jsonl"), join(kept, "w31-kept", "sub-1.jsonl"), join(kept, "w31-kept", "sub-2.jsonl")];
    for (const path of others) writeFileSync(path, '{"text":"chat:b"}\n');
    const b = s.sessionThreads("chat:b")[0]!.thread.id;
    const both = new Both(made, { transcriptPassFiles, batchBytes: 16_384 });
    await both.start();
    try {
      await both.drain({ ...both.take(), transcripts: true });
      assert.equal(metaOf(both, "transcript_deletes_tracked"), "1", "tracked from its first pass");
      assert.ok(paths.every((path) => trRows(both.replica("ts"))[path] !== undefined), "chat:a's transcripts exported");
      const chunks = paths.flatMap((path) => JSON.parse(trRows(both.replica("ts"))[path]!.chunks) as string[]);
      // Deleted, its `gone` said in a pass with more of the logs to say (its sweep waits on them), then the station
      // stopped and an exporter from before put back: what it keeps of the owed sweep, none.
      const add = s.db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, attachments, at) VALUES (?, ?, ?, 'message', 'person', 'lin@example.com', ?, '[]', ?)");
      const top = Number((s.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(b) as { n: number }).n);
      s.db.exec("BEGIN");
      for (let i = 1; i <= 3_200; i++) add.run(b, top + i, `many.${i}`, `entry ${i} ${"x".repeat(40)}`, i);
      s.db.exec("COMMIT");
      s.deleteSession(key);
      const gone = await both.pass();
      assert.ok(gone.more, "the logs not all said");
      assert.ok(paths.every((path) => trRows(both.replica("ts"))[path] !== undefined), "its transcripts not swept yet");
      await both.close();
      for (const which of ["ts", "mb"] as const) {
        const d = new DatabaseSync(join(both.replica(which), "export.db"));
        d.exec("DELETE FROM meta WHERE k IN ('transcript_deletes_tracked', 'full_transcripts_at', 'session_gone_sweep')");
        d.close();
      }
      both.take();
      both.now += 60_000;
      await both.reopen();
      let p = await both.pass(nothingTold());
      let passes = 1;
      const before = p.heads[HOME].batches[0];
      let folded = false;
      while (p.more) {
        p = await both.pass(nothingTold());
        passes++;
        if (passes === 2) {
          // (stopped half way: the sweep owed kept across a restart)
          await both.close();
          await both.reopen();
        }
        if (p.heads[HOME].batches[0] !== before) folded = true;
      }
      if (transcriptPassFiles === 1) assert.ok(passes > 2, `${passes} passes`);
      assert.ok(folded || p.heads[HOME].batches[0] !== before, "folded whole");
      for (const path of paths) assert.equal(trRows(both.replica("ts"))[path], undefined, `${path}: its row gone`);
      assert.deepEqual(Object.keys(p.heads[HOME].transcriptFiles ?? {}).filter((c) => chunks.includes(c)), [], "the head names none of its chunks");
      const gen = genDir(ownDir(both.replica("ts")), HOME, p.heads[HOME].gen);
      for (const name of p.heads[HOME].batches as string[]) {
        const lines = [...decodeBatch(readFileSync(join(gen, "log", name))).lines].join("\n");
        for (const path of paths) assert.ok(!lines.includes(path), `${name}: no line of ${path}`);
        for (const chunk of chunks) assert.ok(!lines.includes(chunk), `${name}: no chunk of it`);
      }
      assert.equal(metaOf(both, "session_gone_sweep"), null, "its sweep over");
      assert.equal(metaOf(both, "transcript_deletes_tracked"), "1");
      assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 });
      // Then a transcript gone from the disk waits for its fold whole again.
      const history = p.heads[HOME].batches[0];
      rmSync(others[0]!);
      const end = await both.drain({ ...nothingTold(), transcripts: true });
      assert.equal(end.heads[HOME].batches[0], history, "the history kept");
      assert.ok(waiting(both, HOME).pending > 0, "its fold whole waits");
    } finally {
      await both.close();
      s.close();
    }
  }
});

test("a fold whole by a pass with nothing to say goes to the keepers, another keeper and S3 as a newer head, after a restart too", { skip }, async () => {
  const { levelLive } = await import("../src/replica/live-publish.ts");
  const { Catalog } = await import("../src/replica/catalog.ts");
  const { catalogAccess } = await import("../src/replica/catalog-access.ts");
  const { readBackupConfig } = await import("../src/replica/backup-config.ts");
  const { Bucket, targetConfig } = await import("./cloud-archive-fakes.ts");
  const { handOver } = await import("../src/replica/places.ts");
  const made = station();
  const s = made.store;
  const both = new Both(made);
  await both.start();
  const folder = new FolderPlace(join(made.data, "keeper"));
  const other = new FolderPlace(join(made.data, "keeper-2"));
  const serveCopy = serve({ place: folder, inWorkspace: () => true, acceptOthers: () => true, hello: () => [] });
  const peer = new PeerPlace("b".repeat(64), async (_, req) => serveCopy(ORIGIN, req, HOME));
  const bucket = new Bucket();
  const backup = () => readBackupConfig(targetConfig(), HOME);
  const client = bucket.s3Client(backup().s3[0]!);
  const open = () => Catalog.open(client, HOME, ORIGIN, catalogAccess(s, backup().s3[0]!, HOME, ORIGIN, ORIGIN, [], backup));
  let known: Known | null = null;
  let liveKnown: Known | null = null;
  const own = () => {
    const replica = both.replica("mb");
    const dir = genDir(ownDir(replica), HOME, readdirSync(join(ownDir(replica), HOME))[0]!);
    const head = JSON.parse(readFileSync(join(dir, "head.json"), "utf8")) as Head;
    return {
      head,
      batch: async (name: string) => readFileSync(join(dir, "log", name)),
      sources: async (hashes: string[]) => new Map(Object.entries(await both.mb.ask({ type: "sources", hashes })) as [string, string][]),
      loadTranscriptFiles: async () => head.transcriptFiles ?? {},
    };
  };
  const publish = async (when: string) => {
    const o = own();
    const kept = await level(peer, HOME, o, known, { includeTranscripts: false });
    assert.equal(kept.behind, false, `${when}: the keeper took it`);
    assert.equal(kept.missing, 0, `${when}: nothing missing at the keeper`);
    known = kept.known;
    const held = await folder.held(HOME, ORIGIN);
    assert.equal(held.gens.find((g) => g.gen === o.head.gen)?.head?.to, o.head.to, `${when}: the keeper holds this head`);
    const live = await levelLive(client, o, open, false, () => {}, liveKnown);
    assert.equal(live.behind, false, `${when}: S3 took it`);
    if (!live.behind) liveKnown = live.known;
    assert.equal(await handOver(folder, other, HOME, ORIGIN), true, `${when}: handed to another keeper`);
    return o.head;
  };
  try {
    await both.drain();
    await publish("first");
    both.now += 60_000;
    const since = both.now;
    const conv = s.cloudConversation("chat:b");
    assert.ok(s.cloudEvict({ ...conv, members: ["chat:b"], targets: [] }));
    await both.drain();
    const evicted = await publish("evicted");
    // Due 20 hours on, a pass with nothing to say folds whole: a head one further on, taken everywhere.
    both.now = since + COMPACT_AFTER_MS;
    const due = await both.pass(nothingTold());
    assert.equal(due.wrote, 1);
    assert.equal(due.heads[HOME].to, evicted.to + 1);
    const folded = await publish("folded whole");
    assert.equal(folded.to, evicted.to + 1);
    // Taken up again after a restart.
    await both.close();
    await both.reopen();
    await both.drain(nothingTold());
    known = null;
    liveKnown = null;
    await publish("after a restart");
  } finally {
    await both.close();
    s.close();
  }
});

/// The rows of `transcript_files` an export keeps, by path (what was packed of each file).
function trRows(replica: string): Record<string, { size: number; mtime: number; chunks: string }> {
  const d = new DatabaseSync(join(replica, "export.db"), { readOnly: true });
  try {
    const out: Record<string, { size: number; mtime: number; chunks: string }> = {};
    for (const r of d.prepare("SELECT path, size, mtime, chunks_json FROM transcript_files ORDER BY ws, path").all() as { path: string; size: number; mtime: number; chunks_json: string }[]) {
      out[r.path] = { size: r.size, mtime: r.mtime, chunks: r.chunks_json };
    }
    return out;
  } finally {
    d.close();
  }
}

/// An AGY conversation of `key` in profile p1's home: its database, `.db-wal`, annotation and a brain note.
function agyConversation(s: Store, data: string, key: string, id: string, at = 1_700_000_000) {
  s.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, 'p1', 1, 'agy')").run(key, id);
  const cli = join(data, "homes", "p1", "agy", ".gemini", "antigravity-cli");
  for (const d of ["conversations", "annotations", join("brain", id)]) mkdirSync(join(cli, d), { recursive: true });
  const paths = {
    db: join(cli, "conversations", `${id}.db`),
    wal: join(cli, "conversations", `${id}.db-wal`),
    pbtxt: join(cli, "annotations", `${id}.pbtxt`),
    note: join(cli, "brain", id, "notes.md"),
  };
  for (const [k, p] of Object.entries(paths)) put(p, `${k} of ${id}${k === "wal" ? " " + "w".repeat(300) : ""}`, at);
  return paths;
}

function put(path: string, body: string | Uint8Array, at: number) {
  writeFileSync(path, body);
  utimesSync(path, at, at);
}

const toldOnly = (...keys: string[]): Told => ({ ...nothingTold(), transcriptSessions: keys });
const toldWhole = (): Told => ({ ...nothingTold(), transcripts: true });

test("a .db-wal SQLite checkpointed beside its database folds nothing whole; one deleted with its database waits for its fold whole", { skip }, async () => {
  const made = station();
  const s = made.store;
  const a = s.sessionThreads("chat:a")[0]!.thread.id;
  const add = s.db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, attachments, at) VALUES (?, ?, ?, 'message', 'person', 'lin@example.com', ?, '[]', ?)");
  const top = Number((s.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(a) as { n: number }).n);
  s.db.exec("BEGIN");
  for (let i = 1; i <= 2_400; i++) add.run(a, top + i, `many.${i}`, `entry ${i} ${"x".repeat(40)}`, i);
  s.db.exec("COMMIT");
  const f = agyConversation(s, made.data, "chat:a", "cid-w20");
  const both = new Both(made, { batchBytes: 16_384 });
  await both.start();
  try {
    const first = await both.drain();
    const history = first.heads[HOME].batches as string[];
    assert.ok(history.length > 4, "a history of batches");
    const firstBatch = history[0]!;
    const rows = () => {
      const ts = trRows(both.replica("ts"));
      assert.deepEqual(trRows(both.replica("mb")), ts, "transcript_files");
      return ts;
    };
    assert.ok(rows()[f.wal] && rows()[f.db], "the database and its wal exported");
    const walChunks = JSON.parse(rows()[f.wal]!.chunks) as string[];
    assert.ok(walChunks[0]! in (first.heads[HOME].transcriptFiles ?? {}), "the head names the wal's chunk");

    // SQLite checkpoints the wal into its database and removes it: the sessions told looked at alone.
    rmSync(f.wal);
    put(f.db, "db of cid-w20 after a checkpoint", 1_700_000_100);
    let p = await both.drain(toldOnly("chat:a"));
    assert.equal(rows()[f.wal], undefined, "told alone: the wal's row gone");
    assert.equal(rows()[f.db]!.size, "db of cid-w20 after a checkpoint".length);
    assert.ok(!(walChunks[0]! in (p.heads[HOME].transcriptFiles ?? {})), "told alone: the head no longer names the wal's chunk");
    assert.equal(p.heads[HOME].batches[0], firstBatch, "told alone: the history kept");
    // A copy put back holds no wal beside the database.
    const copy = () => [...readCopy(genDir(ownDir(both.replica("ts")), HOME, p.heads[HOME].gen)).folded.records()].join("\n");
    assert.ok(!copy().includes("cid-w20.db-wal") && copy().includes("cid-w20.db\""), "restored: the database alone");

    // The same in a whole sweep.
    put(f.wal, `wal again ${"v".repeat(200)}`, 1_700_000_200);
    p = await both.drain(toldOnly("chat:a"));
    assert.ok(rows()[f.wal], "a new wal exported");
    assert.equal(p.heads[HOME].batches[0], firstBatch);
    rmSync(f.wal);
    p = await both.drain(toldWhole());
    assert.equal(rows()[f.wal], undefined, "whole: the wal's row gone");
    assert.equal(p.heads[HOME].batches[0], firstBatch, "whole: the history kept");
    assert.ok(!copy().includes("cid-w20.db-wal"), "restored: no wal");

    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 }, "a checkpoint waits for no fold whole");

    // Deleted with its database (or an annotation deleted): the copy lets go of it at once, the history once due.
    put(f.wal, `wal three ${"u".repeat(200)}`, 1_700_000_300);
    await both.drain(toldOnly("chat:a"));
    rmSync(f.wal);
    rmSync(f.db);
    p = await both.drain(toldWhole());
    assert.equal(rows()[f.db], undefined);
    assert.equal(p.heads[HOME].batches[0], firstBatch, "the database deleted waits");
    assert.ok(!copy().includes("cid-w20.db"), "restored: neither the database nor its wal");
    const since = both.now;
    const deleted = waiting(both, HOME);
    assert.equal(deleted.since, since);
    assert.ok(deleted.pending >= 1);
    both.now += 60_000;
    rmSync(f.pbtxt);
    p = await both.drain(toldWhole());
    assert.equal(rows()[f.pbtxt], undefined);
    assert.equal(p.heads[HOME].batches[0], firstBatch, "the annotation deleted waits");
    assert.deepEqual(waiting(both, HOME), { pending: deleted.pending + 1, since }, "counted from the first");
    assert.ok(!copy().includes("cid-w20.pbtxt"), "restored: no annotation");
    // Due 20 hours after the first: folded whole by the next pass, nothing said.
    both.now = since + COMPACT_AFTER_MS;
    p = await both.pass(nothingTold());
    assert.notEqual(p.heads[HOME].batches[0], firstBatch, "folded whole once due");
    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 });
    assert.ok(!copy().includes("cid-w20.db") && !copy().includes("cid-w20.pbtxt"), "restored: neither");
  } finally {
    await both.close();
    s.close();
  }
});

/// The copy `both`'s TypeScript export made of `ws` put back into a new station as a restore puts it (its files and
/// transcript chunks from where the export took them); that station's data directory.
function restoredFrom(both: Both, ws: string, gen: string): string {
  const dir = genDir(ownDir(both.replica("ts")), ws, gen);
  const head = JSON.parse(readFileSync(join(dir, "head.json"), "utf8")) as Head;
  const to = dataDir("w25-restore");
  Store.open(join(to, "stillfail.db"), join(to, "archive")).close();
  const copy = join(to, "restore", "copy");
  mkdirSync(join(copy, "files"), { recursive: true });
  cpSync(dir, join(copy, head.gen), { recursive: true });
  for (const h of [...Object.keys(head.files), ...Object.keys(head.transcriptFiles ?? {})]) copyFileSync(both.ts.sourceOf(h)!, join(copy, "files", h));
  writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: ORIGIN, workspace: ws, gen: head.gen, name: "laptop", from: "x" }));
  assert.ok(takeBack(to, join(to, "stillfail.db"), NOW + 1_000), "restored");
  return to;
}

test("a transcript packed or unpacked where it lies folds nothing whole; its twin gone or not a file waits for its fold whole (W25)", { skip }, async () => {
  const made = station();
  const s = made.store;
  const a = s.sessionThreads("chat:a")[0]!.thread.id;
  const add = s.db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, attachments, at) VALUES (?, ?, ?, 'message', 'person', 'lin@example.com', ?, '[]', ?)");
  const top = Number((s.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(a) as { n: number }).n);
  s.db.exec("BEGIN");
  for (let i = 1; i <= 2_400; i++) add.run(a, top + i, `many.${i}`, `entry ${i} ${"x".repeat(40)}`, i);
  s.db.exec("COMMIT");
  const f = agyConversation(s, made.data, "chat:a", "cid-w25");
  const brain = dirname(f.note);
  const plain = join(brain, ".system_generated", "logs", "transcript.jsonl");
  const packed = plain + ".zst";
  const delivered = join(brain, ".system_generated", "messages", "m1.json");
  const undelivered = join(brain, ".system_generated", "messages", "undelivered", "0f1e2d3c");
  for (const p of [plain, delivered, undelivered]) {
    mkdirSync(dirname(p), { recursive: true });
    put(p, `${p.slice(brain.length)} ${"t".repeat(200)}`, 1_700_000_000);
  }
  const both = new Both(made, { batchBytes: 16_384 });
  await both.start();
  try {
    const first = await both.drain();
    const firstBatch = (first.heads[HOME].batches as string[])[0]!;
    assert.ok((first.heads[HOME].batches as string[]).length > 4, "a history of batches");
    const rows = () => {
      const ts = trRows(both.replica("ts"));
      assert.deepEqual(trRows(both.replica("mb")), ts, "transcript_files");
      return ts;
    };
    assert.ok(rows()[plain] && rows()[delivered], "the transcript and a delivered message exported");
    assert.equal(rows()[undelivered], undefined, "a message not yet delivered is never exported");
    const copy = (p: Json) => [...readCopy(genDir(ownDir(both.replica("ts")), HOME, p.heads[HOME].gen)).folded.records()].join("\n");
    const plainBody = readFileSync(plain);
    const packedBody = zstdCompressSync(plainBody);
    const at = (dir: string, p: string) => join(dir, relative(made.data, p));

    // Cold storage packs it where it lies: the sessions told looked at alone, then a whole sweep.
    put(packed, packedBody, 1_700_000_100);
    rmSync(plain);
    let p = await both.drain(toldWhole());
    assert.equal(rows()[plain], undefined, "packed: the plain one's row gone");
    assert.equal(rows()[packed]!.size, packedBody.length, "packed: the packed one exported");
    assert.equal(p.heads[HOME].batches[0], firstBatch, "packed: the history kept (no fold whole)");
    assert.ok(copy(p).includes("transcript.jsonl.zst\"") && !copy(p).includes("transcript.jsonl\""), "restored: the packed one alone");
    let back = restoredFrom(both, HOME, p.heads[HOME].gen);
    assert.deepEqual(readFileSync(at(back, packed)), packedBody, "restored: the packed one byte for byte");
    assert.ok(!existsSync(at(back, plain)), "restored: no plain one");

    // Unpacked again where it lies.
    writeFileSync(plain, plainBody);
    utimesSync(plain, 1_700_000_200, 1_700_000_200);
    rmSync(packed);
    p = await both.drain(toldWhole());
    assert.equal(rows()[packed], undefined, "unpacked: the packed one's row gone");
    assert.equal(rows()[plain]!.size, plainBody.length);
    assert.equal(p.heads[HOME].batches[0], firstBatch, "unpacked: the history kept (no fold whole)");
    assert.ok(copy(p).includes("transcript.jsonl\"") && !copy(p).includes("transcript.jsonl.zst\""), "restored: the plain one alone");
    back = restoredFrom(both, HOME, p.heads[HOME].gen);
    assert.deepEqual(readFileSync(at(back, plain)), plainBody, "restored: the plain one byte for byte");
    assert.ok(!existsSync(at(back, packed)), "restored: no packed one");

    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 }, "packed or unpacked where it lies: none waiting");

    // Its twin there but unreadable (packed short): deleted, waiting for its fold whole.
    put(packed, "unreadable", 1_700_000_250);
    chmodSync(packed, 0o000);
    rmSync(plain);
    p = await both.drain(toldWhole());
    assert.equal(rows()[plain], undefined);
    assert.equal(rows()[packed], undefined, "the unreadable twin not exported");
    assert.equal(p.heads[HOME].batches[0], firstBatch, "a twin not packed: waits");
    assert.deepEqual(waiting(both, HOME), { pending: 1, since: both.now });
    assert.ok(!copy(p).includes("transcript.jsonl"), "restored: neither");
    chmodSync(packed, 0o644);
    rmSync(packed);
    put(plain, "plain again", 1_700_000_260);
    p = await both.drain(toldWhole());
    let after = p.heads[HOME].batches[0];

    // Its twin a directory, not a file: deleted, waiting.
    mkdirSync(packed);
    rmSync(plain);
    p = await both.drain(toldWhole());
    assert.equal(rows()[plain], undefined);
    assert.equal(p.heads[HOME].batches[0], after, "a twin not a file: waits");
    assert.equal(waiting(both, HOME).pending, 2);
    rmSync(packed, { recursive: true });

    // Both gone: deleted, waiting.
    put(plain, "plain once more", 1_700_000_300);
    p = await both.drain(toldWhole());
    assert.equal(p.heads[HOME].batches[0], after, "a new file folds nothing whole");
    rmSync(plain);
    p = await both.drain(toldWhole());
    assert.equal(rows()[plain], undefined);
    assert.equal(p.heads[HOME].batches[0], after, "both gone: waits");
    assert.equal(waiting(both, HOME).pending, 3);

    // Packed where it lies as the transcripts are no longer wanted: every row let go of, folded whole.
    put(plain, "plain for the last time", 1_700_000_400);
    p = await both.drain(toldWhole());
    after = p.heads[HOME].batches[0];
    put(packed, "packed for the last time", 1_700_000_410);
    rmSync(plain);
    p = await both.drain({ ...nothingTold(), transcripts: true, noTranscripts: true });
    assert.equal(rows()[plain], undefined);
    assert.equal(rows()[packed], undefined, "none packed");
    assert.notEqual(p.heads[HOME].batches[0], after, "no transcripts: folded whole at once");
    assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 }, "the fold whole took what waited");
    assert.ok(!copy(p).includes("transcript.jsonl"), "restored: neither");
    rmSync(packed);
    p = await both.drain({ ...toldWhole(), noTranscripts: false });
    assert.ok(rows()[delivered], "wanted again: packed again");

    // A row of an undelivered message an export from before kept: let go of by the next whole sweep.
    await both.close();
    for (const which of ["ts", "mb"] as const) {
      const d = new DatabaseSync(join(both.replica(which), "export.db"));
      d.prepare("INSERT INTO transcript_files (ws, path, room, size, mtime, mode, chunks_json) VALUES (?, ?, NULL, 1, 1, 420, '[]')").run(HOME, undelivered);
      d.close();
    }
    await both.reopen();
    p = await both.drain(toldWhole());
    assert.equal(rows()[undelivered], undefined, "an undelivered message's old row let go of");
    assert.ok(rows()[delivered], "a delivered message kept");
    assert.ok(!copy(p).includes("0f1e2d3c"), "restored: no undelivered message");
  } finally {
    await both.close();
    s.close();
  }
});

test("transcriptSessions looks only at the sessions told, the others' changes left to the whole sweep", { skip }, async () => {
  const made = station();
  const s = made.store;
  for (let i = 0; i < 200; i++) {
    chat(s, made.data, `chat:s${i}`, null, 0);
    agyConversation(s, made.data, `chat:s${i}`, `cid-s${i}`);
  }
  chat(s, made.data, "chat:active", null, 0);
  const active = agyConversation(s, made.data, "chat:active", "cid-active");
  const both = new Both(made);
  await both.start();
  try {
    await both.drain();
    const rows = () => {
      const ts = trRows(both.replica("ts"));
      assert.deepEqual(trRows(both.replica("mb")), ts, "transcript_files");
      return ts;
    };
    const stale = join(made.data, "homes", "p1", "agy", ".gemini", "antigravity-cli", "brain", "cid-s5", "notes.md");
    put(active.note, "notes of cid-active, longer now", 1_700_000_100);
    put(active.db, "db of cid-active after a checkpoint", 1_700_000_100);
    rmSync(active.wal);
    put(stale, "notes of cid-s5, changed unsaid", 1_700_000_100);
    both.take();
    const p = await both.drain(toldOnly("chat:active"));
    assert.equal(rows()[active.note]!.size, "notes of cid-active, longer now".length, "the session told looked at");
    assert.equal(rows()[active.wal], undefined, "its checkpointed wal let go of");
    assert.equal(rows()[stale]!.size, "note of cid-s5".length, "another session's change waits for the whole sweep");
    assert.ok((p.wrote as number) > 0, "what it found written");
    await both.drain(toldWhole());
    assert.equal(rows()[stale]!.size, "notes of cid-s5, changed unsaid".length, "the whole sweep finds it");
  } finally {
    await both.close();
    s.close();
  }
});

test("a sweep or a look at the sessions told cut short goes on where it stopped, as found then, by both alike (W22)", { skip }, async () => {
  const made = station();
  const s = made.store;
  const cli = join(made.data, "homes", "p1", "agy", ".gemini", "antigravity-cli");
  const brain = (i: number) => join(cli, "brain", `cid-w22-${i}`);
  for (let i = 0; i < 12; i++) {
    chat(s, made.data, `chat:w22-${i}`, null, 0);
    s.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, 'p1', 1, 'agy')").run(`chat:w22-${i}`, `cid-w22-${i}`);
    mkdirSync(brain(i), { recursive: true });
    for (let f = 0; f < 8; f++) put(join(brain(i), `f${f}.md`), `file ${f} of ${i}`, 1_700_000_000);
  }
  chat(s, made.data, "chat:w22-agy", null, 0);
  const agy = agyConversation(s, made.data, "chat:w22-agy", "cid-w22-agy");
  const both = new Both(made, { transcriptPassFiles: 10 });
  await both.start();
  const rows = () => {
    const ts = trRows(both.replica("ts"));
    assert.deepEqual(trRows(both.replica("mb")), ts, "transcript_files");
    return ts;
  };
  /// Passes until neither has more, compared pass by pass: how many.
  const drain = async (told: Told) => {
    let n = 1;
    let p = await both.pass(told);
    while (p.more) {
      p = await both.pass(nothingTold());
      n++;
    }
    return n;
  };
  try {
    assert.ok((await drain(both.take())) >= 8, "the first sweep over passes");
    assert.equal(rows()[join(brain(11), "f7.md")]!.size, "file 7 of 11".length);

    // A whole sweep over passes: a file gone behind its cursor, one changed and one made ahead of it (in the workspace it
    // goes on in, as found then: the made one waits for the next sweep), a wal checkpointed. (Brains sort as text:
    // cid-w22-0, -1, -10, -11, -2 … -9, -agy.)
    for (let i = 0; i < 12; i++) for (const f of [0, 4]) put(join(brain(i), `f${f}.md`), `changed ${f} of ${i}`, 1_700_000_100);
    let p = await both.pass(toldWhole());
    assert.ok(p.more);
    p = await both.pass(nothingTold());
    assert.ok(p.more);
    rmSync(join(brain(0), "f1.md"));
    put(join(brain(9), "f6.md"), "changed ahead", 1_700_000_200);
    put(join(brain(9), "new.md"), "made mid-sweep", 1_700_000_200);
    rmSync(agy.wal);
    while (p.more) p = await both.pass(nothingTold());
    assert.equal(rows()[join(brain(0), "f1.md")], undefined, "the file gone behind the cursor let go of");
    assert.equal(rows()[join(brain(9), "f6.md")]!.size, "changed ahead".length);
    assert.equal(rows()[agy.wal], undefined, "the checkpointed wal let go of");
    await drain(toldWhole());
    assert.equal(rows()[join(brain(9), "new.md")]!.size, "made mid-sweep".length, "the next sweep finds the file made mid-sweep");

    // A look at the sessions told cut short goes on where it stopped; a session told meanwhile waits for it.
    for (const i of [2, 5]) for (let f = 0; f < 8; f++) put(join(brain(i), `f${f}.md`), `told ${f} of ${i}`, 1_700_000_300);
    p = await both.pass(toldOnly("chat:w22-2", "chat:w22-5"));
    assert.ok(p.more, "cut short");
    put(join(brain(7), "f0.md"), "told mid-look", 1_700_000_300);
    p = await both.pass(toldOnly("chat:w22-7"));
    while (p.more) p = await both.pass(nothingTold());
    assert.equal(rows()[join(brain(5), "f7.md")]!.size, "told 7 of 5".length);
    assert.equal(rows()[join(brain(7), "f0.md")]!.size, "told mid-look".length, "the session told mid-look looked at");
    assert.equal(rows()[join(brain(8), "f1.md")]!.size, "file 1 of 8".length, "no other session looked at");
  } finally {
    await both.close();
    s.close();
  }
});
});

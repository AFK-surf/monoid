// The reader in the copies' export and restore threads' place (stillfail-pion; replica/runner.ts
// `exportThread`, restore.ts `takeBackSoon`) does as the TypeScript of before (reference/replica-export.ts,
// reference/replica-restore.ts) does: read the same station step by step, told the same, its answers, its state
// (export.db), its batches line for line and its heads are the TypeScript exporter's (what is random, the time a batch
// is compressed by and the zstd frame's bytes aside); a copy taken back by it makes the same database, files and
// outcome as one taken back by reference/replica-restore.ts, from either's copy.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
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
type Json = any;
const binary = pionBinary();
const skip = binary === null ? "stillfail-pion is not built here (pion/station/scripts/build.sh)" : false;
const places = { home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }, { workspace: OTHER, name: "laptop there" }] };
const NOW = 1_700_000_000_000;
/// The programs started, ended after the tests whatever came of them (one a failed assertion left running would keep
/// the test's process waiting).
const started = new Set<MbProcess>();
after(() => Promise.all([...started].map((p) => p.terminate())));

/// What both exporters are made with (the program's as its flags).
type ExportOptions = { batchBytes?: number; fold?: boolean; transcriptPassFiles?: number; compactAfterMs?: number; compactPendingMax?: number; fullTranscriptSweepMs?: number };

/// The program's export, asked as the runner asks it, the time said with each ask (the test's).
class MbExport {
  readonly #p: MbProcess;
  readonly #waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; close: boolean }>();
  #next = 0;
  now = NOW;

  constructor(db: string, replica: string, data: string, options: ExportOptions) {
    const args = ["--builder", "replica-export", "--db", db, "--replica", replica, "--data-dir", data, "--origin", ORIGIN, "--sep", sep];
    if (options.batchBytes !== undefined) args.push("--batch-bytes", String(options.batchBytes));
    if (options.transcriptPassFiles !== undefined) args.push("--transcript-pass-files", String(options.transcriptPassFiles));
    if (options.fold === false) args.push("--no-fold");
    if (options.compactAfterMs !== undefined) args.push("--compact-after-ms", String(options.compactAfterMs));
    if (options.compactPendingMax !== undefined) args.push("--compact-pending-max", String(options.compactPendingMax));
    if (options.fullTranscriptSweepMs !== undefined) args.push("--full-transcript-sweep-ms", String(options.fullTranscriptSweepMs));
    this.#p = new MbProcess(binary!, args);
    started.add(this.#p);
    this.#p.on("message", (m: Json) => {
      const w = this.#waiting.get(m.id);
      this.#waiting.delete(m.id);
      // (every answer but `close`'s says the thread CPU it took)
      if (w !== undefined && !w.close) m = withoutCpuMs(m, "a replica-export answer");
      if (m.error !== undefined) w?.reject(new Error(m.error));
      else w?.resolve(m.answer);
    });
    this.#p.on("exit", () => {
      for (const w of this.#waiting.values()) w.reject(new Error("the program ended"));
      this.#waiting.clear();
    });
  }

  ask(m: Json): Promise<Json> {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject, close: m.type === "close" });
      this.#p.postMessage({ ...m, id, now: this.now });
    });
  }
}

/// Both exporters on one station's database, each its own replica directory, asked the same in turn.
class Both {
  ts: Exporter;
  mb: MbExport;
  readonly made: ReturnType<typeof station>;
  readonly options: ExportOptions;
  now = NOW;
  told: Told = nothingTold();
  passes = 0;

  constructor(made: ReturnType<typeof station>, options: ExportOptions = {}) {
    this.made = made;
    this.options = options;
    made.store.subscribe((c) => void tell(this.told, c));
    this.ts = this.#ts();
    this.mb = new MbExport(made.db, this.replica("mb"), made.data, options);
  }

  replica(which: "ts" | "mb") {
    return join(this.made.data, `replica-${which}`);
  }

  #ts() {
    const e = new Exporter({ db: this.made.db, replica: this.replica("ts"), dataDir: this.made.data, origin: ORIGIN, now: () => this.now, ...this.options });
    e.setPlaces(places);
    return e;
  }

  async start() {
    this.mb.now = this.now;
    await this.mb.ask({ type: "places", places });
  }

  /// Both started again after they were closed (as a station does): their first pass reads the small tables whole.
  async reopen() {
    this.ts = this.#ts();
    this.mb = new MbExport(this.made.db, this.replica("mb"), this.made.data, this.options);
    await this.start();
  }

  /// A pass of each, told what the store said since the last; the answers compared, then what each wrote.
  async pass(told = this.take()): Promise<Json> {
    this.mb.now = this.now;
    const ts = { ...this.ts.pass(told), empty: this.ts.empty() };
    const mb = await this.mb.ask({ type: "pass", told });
    this.passes++;
    assert.deepEqual(normal(mb), normal(ts), `pass ${this.passes}: the answers`);
    this.same(`pass ${this.passes}`);
    return ts;
  }

  /// Passes until neither has more.
  async drain(told = this.take()) {
    let p = await this.pass(told);
    while (p.more) p = await this.pass(nothingTold());
    return p;
  }

  take(): Told {
    const t = this.told;
    this.told = nothingTold();
    return t;
  }

  /// What each wrote: its state, its generations' heads and batches, line for line.
  same(when: string) {
    assert.deepEqual(state(this.replica("mb")), state(this.replica("ts")), `${when}: export.db`);
    assert.deepEqual(written(this.replica("mb")), written(this.replica("ts")), `${when}: the generations`);
  }

  async close() {
    this.ts.close();
    await this.mb.ask({ type: "close" });
  }
}

/// A generation's name with its random part left out (its time kept).
const genOf = (g: string) => g.replace(/-[0-9a-f]{8}$/, "-*");
/// A batch's name with its bytes' hash left out: zstd's frame of the same lines differs between Node's and the shell's.
const batchOf = (b: string) => b.replace(/-[0-9a-f]{8}\.ndjson\.zst$/, "-*.ndjson.zst");

/// What a head says, its random parts (the generation's, each run's) left out.
function headOf(h: Head | Json): Json {
  return { ...h, gen: genOf(h.gen), batches: h.batches.map(batchOf), runs: h.runs.map((r: Json) => ({ ...r, run: "*" })), bytes: "(compressed)" };
}

function normal(passed: Json): Json {
  return { ...passed, heads: Object.fromEntries(Object.entries(passed.heads).map(([ws, h]) => [ws, headOf(h)])) };
}

/// The exporter's state: every row of export.db, generations' names and batch hashes without their random/zstd parts.
function headStateOf(v: string): string {
  const s = JSON.parse(v) as { gen: string; to: number; batches: string[] };
  return JSON.stringify({ gen: genOf(s.gen), to: s.to, batches: s.batches.map(batchOf) });
}

function state(replica: string): Json {
  const d = new DatabaseSync(join(replica, "export.db"), { readOnly: true });
  const out: Json = {};
  for (const t of ["meta", "digests", "threads", "files", "sent", "entering", "replaying"]) {
    out[t] = d.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all().map((r: Json) => {
      if (t === "meta" && String(r.k).startsWith("gen:")) return { ...r, v: genOf(r.v) };
      if (t === "meta" && String(r.k).startsWith("head_state:")) return { ...r, v: headStateOf(r.v) };
      return { ...r };
    });
  }
  d.close();
  return out;
}

/// Each workspace's generations under own/: the head (its text, as it is written, and what it says) and each batch's
/// header and lines; nothing else there.
function written(replica: string): Json {
  const own = ownDir(replica);
  const out: Json = {};
  if (!existsSync(own)) return out;
  for (const ws of readdirSync(own).sort()) {
    for (const gen of readdirSync(join(own, ws)).sort()) {
      const dir = join(own, ws, gen);
      const text = readFileSync(join(dir, "head.json"), "utf8");
      const head = JSON.parse(text) as Head;
      const log = existsSync(join(dir, "log")) ? readdirSync(join(dir, "log")).sort() : [];
      // (two generations of one time would be one key here: each test names them apart)
      assert.equal(out[`${ws}/${genOf(gen)}`], undefined, `two generations of ${ws} at one time`);
      out[`${ws}/${genOf(gen)}`] = {
        head: headOf(head),
        // (written by JSON.stringify(head, null, 1): the same text, its random parts and size aside)
        text: text.replaceAll(head.gen, genOf(head.gen)).replace(/"run": "[0-9a-f]{8}"/g, '"run": "*"').replace(/"bytes": \d+/, '"bytes": 0').replace(/-[0-9a-f]{8}\.ndjson\.zst/g, "-*.ndjson.zst"),
        log: log.map(batchOf),
        batches: head.batches.map((b) => {
          const { header, lines } = decodeBatch(readFileSync(join(dir, "log", b)));
          return { header: { ...header, gen: genOf(header.gen) }, lines: [...lines] };
        }),
      };
    }
  }
  return out;
}

/// What a station did after its copies were first made: messages, edits, turns, marks, a chat archived and back, a file
/// attached and another changed, then a chat deleted.
function work(made: ReturnType<typeof station>, round: number) {
  const s = made.store;
  const a = s.sessionThreads("chat:a")[0]!.thread.id;
  const b = s.sessionThreads("chat:b")[0]!.thread.id;
  s.startTurnFor(`turn-${round}`, "chat:a", "message", { profile: "cc", person: "p@x", thread: a });
  for (let i = 0; i < 3; i++) s.insertMessage({ thread: a, ts: `r${round}.${i}`, authorKind: "person", author: "p@x", text: `round ${round} 中文 ${i} "quoted"   😀` });
  // (long lines of characters outside the BMP and of CJK: a batch is cut by their bytes in UTF-8)
  for (let i = 0; i < 4; i++) s.insertMessage({ thread: a, ts: `r${round}.long${i}`, authorKind: "agent", author: "chat:a", text: "\ud83d\ude00".repeat(300 + i * 7) + "长".repeat(200) });
  s.endTurn(`turn-${round}`, "completed", null, "all_done", null);
  s.setRead("p@x", a, 30 + round);
  s.setRead("q@x", b, round);
  s.setPin("p@x", "chat:a", round % 2 === 0);
  s.setThreadHidden(b, round % 2 === 1, "p@x");
  if (round === 1) s.editMessage("ember", "C", "ts-chat:a", "r1.1", "round 1, edited");
  if (round === 2) s.setArchived("chat:b", false, "p@x");
  if (round === 2) s.setThreadTitle(a, "Renamed 改名");
  if (round === 3) {
    const doc = attach(made.data, "chat:a", "doc.txt", "a document");
    s.insertMessage({ thread: a, ts: "r3.doc", authorKind: "person", author: "p@x", text: "a doc", attachments: [doc] });
    s.insertLetter({ thread: a, ts: "r3.letter", authorKind: "agent", author: "chat:a", text: "dear o", letter: { way: "out", title: "Chat o", link: null } });
  }
  if (round === 4) {
    // (the picture written again: the same size, another time and other bytes, hashed again)
    const pic = Object.keys(made.files)[0]!;
    writeFileSync(pic, "a pictur2");
    utimesSync(pic, new Date(1_600_000_000_000), new Date(1_600_000_000_000));
  }
  if (round === 8) s.deleteSession(made.deleted);
}

test("the reader's export writes what export.ts writes, pass by pass: answers, state, heads and batches", { skip }, async () => {
  for (const options of [{}, { fold: false }, { batchBytes: 2048 }]) {
    const made = station();
    const both = new Both(made, options);
    await both.start();
    // the first passes: every chat entered, the small tables read whole
    both.take();
    const first = await both.drain();
    assert.equal(first.heads[HOME].chats, 3);
    // nothing changed: nothing written
    assert.equal((await both.pass(nothingTold())).wrote, 0);
    for (let round = 1; round <= 8; round++) {
      both.now += 60_000;
      work(made, round);
      await both.drain();
    }
    // a long chat: pages of entries past what a pass reads, a batch's worth past what one holds
    const big = chat(made.store, made.data, "chat:big", OTHER, 1_200);
    void big;
    both.now += 60_000;
    await both.drain();
    // stopped while a chat went and marks changed, nothing told: found as they start again
    await both.close();
    made.store.deleteSession("chat:o");
    made.store.setRead("z@x", made.store.sessionThreads("chat:a")[0]!.thread.id, 3);
    both.told = nothingTold();
    await both.reopen();
    await both.drain(nothingTold());
    // where the files are, for a place that lacks them
    const hashes = [...Object.keys(both.ts.heads()[HOME]!.files), "f".repeat(64)];
    const ts = Object.fromEntries(hashes.flatMap((h) => { const s = both.ts.sourceOf(h); return s === null ? [] : [[h, s]]; }));
    assert.deepEqual(await both.mb.ask({ type: "sources", hashes }), ts);
    // a new generation of each workspace, after one held elsewhere: everything written again
    both.ts.newGenerations(NOW + 10_000_000);
    await both.mb.ask({ type: "newGenerations", after: NOW + 10_000_000 });
    await both.drain(nothingTold());
    await both.close();
    made.store.close();
  }
});

test("the reader's export fails a pass as export.ts does, and takes up from the same place", { skip }, async () => {
  const made = station();
  const both = new Both(made);
  await both.start();
  both.take();
  await both.drain();
  made.store.insertMessage({ thread: made.store.sessionThreads("chat:a")[0]!.thread.id, ts: "lost?", authorKind: "person", author: "p@x", text: "said as the pass failed" });
  // each one's head cannot be written (a directory where it goes): the batch is written, the pass fails
  const heads = (which: "ts" | "mb") => {
    const own = ownDir(both.replica(which));
    const gen = readdirSync(join(own, HOME))[0]!;
    return join(own, HOME, gen);
  };
  for (const w of ["ts", "mb"] as const) {
    renameSync(join(heads(w), "head.json"), join(heads(w), "head.kept"));
    mkdirSync(join(heads(w), "head.json"));
  }
  const told = both.take();
  assert.throws(() => both.ts.pass(told));
  await assert.rejects(both.mb.ask({ type: "pass", told }));
  for (const w of ["ts", "mb"] as const) {
    rmSync(join(heads(w), "head.json"), { recursive: true });
    renameSync(join(heads(w), "head.kept"), join(heads(w), "head.json"));
  }
  await both.drain(nothingTold());
  await both.close();
  made.store.close();
});

test("the reader's export finds a database rolled back under it as export.ts does: written again", { skip }, async () => {
  const made = station();
  const backup = join(made.data, "backup.db");
  made.store.close();
  copyFileSync(made.db, backup);
  made.store = Store.open(made.db, join(made.data, "archive"));
  const both = new Both(made);
  await both.start();
  for (let i = 0; i < 40; i++) made.store.insertMessage({ thread: made.store.sessionThreads("chat:a")[0]!.thread.id, ts: `later.${i}`, authorKind: "person", author: "p@x", text: `later ${i}` });
  both.take();
  await both.drain();
  await both.close();
  made.store.close();
  for (const end of ["-wal", "-shm"]) rmSync(made.db + end, { force: true });
  copyFileSync(backup, made.db);
  made.store = Store.open(made.db, join(made.data, "archive"));
  // (a minute on: the generations written again are named after another time than those before)
  both.now += 60_000;
  await both.reopen();
  both.take();
  await both.drain(nothingTold());
  await both.close();
  made.store.close();
});

test("the export's runner runs the reader where it is built, its time the station's", { skip }, async () => {
  const made = station();
  const replica = join(made.data, "replica");
  const runner = new ProgramRunner({ db: made.db, replica, dataDir: made.data, origin: ORIGIN }, exportThread);
  await runner.places(places);
  let p = await runner.pass(nothingTold());
  while (p.more) p = await runner.pass(nothingTold());
  assert.equal(p.heads[HOME]!.chats, 3);
  assert.equal(p.empty, false);
  assert.ok(existsSync(join(genDir(ownDir(replica), HOME, p.heads[HOME]!.gen), "head.json")));
  await runner.close();
  made.store.close();
});

/// Everything of a database a restore made (the tables a copy holds, those the store's triggers derive from them, what
/// the restore keeps of itself), its rows in order; what each database draws as it is made left out.
function everything(db: string): Record<string, unknown[]> {
  const d = new DatabaseSync(db, { readOnly: true });
  const out: Record<string, unknown[]> = {};
  for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_stat%' ORDER BY name").all() as { name: string }[]) {
    if (name === "archive_last_meta") continue;
    const n = (d.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${name}')`).get() as { n: number }).n;
    out[name] = d.prepare(`SELECT * FROM "${name}" ORDER BY ${Array.from({ length: n }, (_, i) => i + 1).join(", ")}`).all();
  }
  d.close();
  return out;
}

/// Every file under `dir`, by its path from there, with what it holds.
function filesUnder(dir: string, at = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(join(dir, at))) return out;
  for (const name of readdirSync(join(dir, at)).sort()) {
    const p = join(at, name);
    if (statSync(join(dir, p)).isDirectory()) Object.assign(out, filesUnder(dir, p));
    else out[p] = readFileSync(join(dir, p), "utf8");
  }
  return out;
}

/// A new station with the copy of `ws` in `replica` brought to it as a restore brings it, ready to be put in.
function brought(made: { db: string; data: string }, replica: string, ws: string, clock: ReturnType<typeof testClock>, ready: Json = {}) {
  const head = JSON.parse(readFileSync(join(genDir(ownDir(replica), ws, readdirSync(join(ownDir(replica), ws))[0]!), "head.json"), "utf8")) as Head;
  const dir = genDir(ownDir(replica), ws, head.gen);
  const to = dataDir("new");
  Store.open(join(to, "stillfail.db"), join(to, "archive"), clock.clock).close();
  const copy = join(to, "restore", "copy");
  mkdirSync(join(copy, "files"), { recursive: true });
  cpSync(dir, join(copy, head.gen), { recursive: true });
  const src = new Exporter({ db: made.db, replica, dataDir: made.data, origin: ORIGIN, now: () => 1 });
  for (const hash of Object.keys(head.files)) copyFileSync(src.sourceOf(hash)!, join(copy, "files", hash));
  src.close();
  writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: ORIGIN, workspace: ws, gen: head.gen, name: "laptop", from: "x", ...ready }));
  return { to, head };
}

test("an external workspace's managed uploads survive export and restore to an empty station", { skip }, async () => {
  const data = dataDir("upload-source");
  const db = join(data, "stillfail.db");
  const store = Store.open(db);
  const workspace = dataDir("external-repo");
  const key = "chat:external";
  const thread = store.openThread("ember", "C", "upload-thread", "Uploads", "lin@example.com").id;
  store.insertSession({ key, connect: "chat", runtime: "claude", profile: "cc", workspace, token: "upload-token", createdAt: 1, lastActiveAt: 1, ws: null });
  store.joinThread(thread, key, "chat");
  const uploads = sessionUploadsDir(data, key, workspace);
  const names = ["direct.txt", join("0123456789ab", "forwarded.txt")];
  const attachments = names.map((name) => {
    const path = join(uploads, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name);
    return { name, size: Buffer.byteLength(name), path };
  });
  store.insertMessage({ thread, ts: "upload-entry", authorKind: "person", author: "lin@example.com", text: "Direct upload", attachments: [attachments[0]!] });
  store.insertLetter({ thread, ts: "upload-letter", authorKind: "agent", author: key, text: "Forwarded upload", attachments: [attachments[1]!], letter: { way: "out", title: "Letter", link: null } });
  store.close();

  const replica = join(data, "replica-test");
  const exporter = new MbExport(db, replica, data, {});
  await exporter.ask({ type: "places", places });
  for (let pass = await exporter.ask({ type: "pass", told: nothingTold() }); pass.more; ) {
    pass = await exporter.ask({ type: "pass", told: nothingTold() });
  }
  await exporter.ask({ type: "close" });

  for (const restore of [takeBackSoon, takeBack]) {
    const { to, head } = brought({ db, data }, replica, HOME, testClock());
    assert.equal(Object.keys(head.files).length, 2, "the export names both attachment blobs");
    await restore(to, join(to, "stillfail.db"), 5, binary!);
    const result = leftBy(to);
    assert.deepEqual({ error: result.restored.error, files: result.restored.files, missing: result.restored.missing }, { error: null, files: 2, missing: 0 });
    const dest = sessionUploadsDir(to, key, workspace);
    for (const name of names) assert.equal(readFileSync(join(dest, name), "utf8"), name);
    const relativeDest = relative(to, dest);
    assert.equal(JSON.parse(result.db.entries[0].attachments)[0].path, join("<to>", relativeDest, names[0]!));
    assert.equal(JSON.parse(result.db.letters[0].attachments)[0].path, join("<to>", relativeDest, names[1]!));
  }
  assert.deepEqual(readdirSync(workspace), []);
});

/// What a restore left: its database, the files it placed, what it said of itself, and whether what it brought stayed.
function leftBy(to: string): Json {
  // (each station's own directory said as one, what its rows' paths were moved to)
  return JSON.parse(JSON.stringify({
    db: everything(join(to, "stillfail.db")),
    sessions: filesUnder(join(to, "sessions")),
    restored: existsSync(join(to, "replica", "restored.json")) ? JSON.parse(readFileSync(join(to, "replica", "restored.json"), "utf8")) : null,
    formerly: existsSync(join(to, "replica", "formerly.json")) ? readFileSync(join(to, "replica", "formerly.json"), "utf8") : null,
    kept: filesUnder(join(to, "restore")),
  }).replaceAll(to, "<to>"));
}

/// Send successive heads to the same keeper. It drops batches and files that the new head no longer needs.
function keeper(both: Both) {
  const folder = new FolderPlace(join(both.made.data, "keeper"));
  const serveCopy = serve({ place: folder, inWorkspace: () => true, hello: () => [] });
  const peer = new PeerPlace("b".repeat(64), async (_, req) => serveCopy(ORIGIN, req, HOME));
  const replica = both.replica("mb");
  let known: Known | null = null;
  return async () => {
    const dir = genDir(ownDir(replica), HOME, readdirSync(join(ownDir(replica), HOME))[0]!);
    const head = JSON.parse(readFileSync(join(dir, "head.json"), "utf8")) as Head;
    const result = await level(peer, HOME, {
      head,
      batch: async (name) => readFileSync(join(dir, "log", name)),
      sources: async (hashes) => new Map(Object.entries(await both.mb.ask({ type: "sources", hashes }))),
    }, known, { includeTranscripts: false });
    assert.equal(result.behind, false);
    assert.equal(result.missing, 0);
    known = result.known;
    const held = await folder.held(HOME, ORIGIN);
    const gen = held.gens.find((g) => g.gen === head.gen)!;
    assert.deepEqual(gen.batches, [...head.batches].sort());
    return { dir: join(folder.dir(HOME, ORIGIN), head.gen), head: gen.head!, files: held.files };
  };
}

test("a cloud archive returns its files to the next copy and counts each message once", { skip }, async () => {
  for (const separate of [true, false]) {
    const made = station();
    const s = made.store;
    const key = "chat:a";
    const thread = s.sessionThreads(key)[0]!.thread.id;
    const pic = Object.keys(made.files)[0]!;
    const last = attach(made.data, key, "last.png", "last picture");
    s.insertMessage({ thread, ts: "last", authorKind: "person", author: "p@x", text: "last", attachments: [last] });
    s.setArchived(key, true, "p@x");
    const conv = s.cloudConversation(key);
    assert.equal(conv.blocked, null);
    const archive = [...cloudRows(s.db, conv)].flat();
    // (each eviction or return folded whole as its pass ends: one waiting is due)
    const both = new Both(made, { compactPendingMax: 1 });
    await both.start();
    const sync = keeper(both);
    const first = await both.drain();
    const before = await sync();
    assert.equal(before.files.length, 2);
    // The changed session line crosses the spool boundary.
    s.db.prepare("UPDATE sessions SET title = ? WHERE key = ?").run("x".repeat(270000), key);
    assert.ok(s.cloudEvict({ ...conv, members: [key], targets: [] }));
    rmSync(pic);
    rmSync(last.path);
    const cold = await both.pass();
    assert.deepEqual(cold.heads[HOME].files, {});
    assert.deepEqual((await sync()).files, []);
    s.cloudRestoreRows(conv.threads, archive);
    s.cloudChatBack(conv.threads);
    if (separate) {
      const chatOnly = await both.pass();
      assert.equal(chatOnly.heads[HOME].messages, before.head.messages);
      assert.deepEqual(chatOnly.heads[HOME].files, {});
    }
    writeFileSync(pic, made.files[pic]!);
    writeFileSync(last.path, "last picture");
    s.cloudTranscriptsBack([key]);
    const live = await both.pass();
    assert.equal(live.more, false);
    assert.deepEqual(live.heads[OTHER], first.heads[OTHER]);
    assert.equal(live.heads[HOME].messages, before.head.messages);
    assert.deepEqual(live.heads[HOME].files, before.head.files);
    const back = await sync();
    assert.equal(back.head.gen, before.head.gen);
    assert.deepEqual(back.files.sort(), before.files.sort());
    const to = dataDir("revived");
    const db = join(to, "stillfail.db");
    Store.open(db, join(to, "archive"), testClock().clock).close();
    cpSync(back.dir, join(to, "restore", "copy", back.head.gen), { recursive: true });
    cpSync(join(back.dir, "..", "files"), join(to, "restore", "copy", "files"), { recursive: true });
    writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: ORIGIN, workspace: HOME, gen: back.head.gen, name: "laptop", from: "x" }));
    assert.equal((await takeBackSoon(to, db, 5, binary!))?.gen, back.head.gen);
    const restored = new DatabaseSync(db, { readOnly: true });
    for (const [ts, path] of [["a.pic", pic], ["last", last.path]] as const) {
      const entry = restored.prepare("SELECT attachments FROM entries WHERE ts = ?").get(ts);
      const target = JSON.parse(String(entry?.attachments))[0].path;
      assert.equal(target, path.replace(made.data, to));
      const bytes = readFileSync(target);
      assert.deepEqual(bytes, readFileSync(path));
      assert.equal(back.head.files[createHash("sha256").update(bytes).digest("hex")], bytes.length);
    }
    restored.close();
    assert.equal((await both.pass()).wrote, 0);
    await both.close();
    s.close();
  }
});

test("an old export resumes below its cursor after a restart and checks the current session", { skip }, async () => {
  const made = station();
  const s = made.store;
  const key = "chat:a";
  const thread = s.sessionThreads(key)[0]!.thread.id;
  const pic = Object.keys(made.files)[0]!;
  const alien = attach(made.data, "chat:b", "other.png", "another chat");
  s.insertMessage({ thread, ts: "foreign", authorKind: "person", author: "p@x", text: "foreign", attachments: [alien] });
  s.insertMessage({ thread, ts: "end", authorKind: "person", author: "p@x", text: "end" });
  s.setArchived(key, true, "p@x");
  const conv = s.cloudConversation(key);
  const saved = [...cloudRows(s.db, conv)].flat();
  const rows = s.db.prepare("SELECT rowid, n FROM entries WHERE thread = ?").all(thread) as { rowid: number; n: number }[];
  assert.ok(s.cloudEvict({ ...conv, members: [key], targets: [] }));
  // (the replay's end folded whole as it ends, recounting its messages: one waiting is due)
  const both = new Both(made, { batchBytes: 2048, compactPendingMax: 1 });
  await both.start();
  const cold = await both.drain();
  await both.close();
  // Simulate an exporter that knew the path, without the state tags or replay table.
  for (const which of ["ts", "mb"] as const) {
    const db = new DatabaseSync(join(both.replica(which), "export.db"));
    db.exec("DROP TABLE replaying; UPDATE digests SET d = substr(d, 6) WHERE d LIKE 'cold:%' OR d LIKE 'live:%'");
    db.prepare("INSERT INTO sent (ws, path) VALUES (?, ?)").run(HOME, pic);
    db.close();
  }
  s.cloudRestoreRows(conv.threads, saved);
  const move = s.db.prepare("UPDATE entries SET rowid = ? WHERE thread = ? AND n = ?");
  for (const row of rows) move.run(row.rowid, thread, row.n);
  s.cloudChatBack(conv.threads);
  s.cloudTranscriptsBack([key]);
  both.take();
  await both.reopen();
  assert.ok((await both.pass()).more);
  await both.close();
  await both.reopen();
  const live = await both.drain();
  assert.equal(live.heads[HOME].gen, cold.heads[HOME].gen);
  const messages = saved.filter(({ t, r }) => t === "entries" && r.kind === "message").length;
  assert.equal(live.heads[HOME].messages, cold.heads[HOME].messages + messages - 1);
  const bytes = readFileSync(pic);
  assert.deepEqual(live.heads[HOME].files, { [createHash("sha256").update(bytes).digest("hex")]: bytes.length });
  await both.close();
  s.close();
});

test("a transcript gone from the disk leaves the head and the copy at once, the keeper's batches once its whole fold is due", { skip }, async () => {
  const made = station();
  const key = "chat:a";
  const id = "gone-transcript";
  made.store.setRuntimeSessionId(key, id);
  const project = claudeProject(made.store.getSession(key)!.workspace)!;
  const dir = join(made.data, "transcripts", "claude", project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, id + ".jsonl");
  writeFileSync(path, '{"text":"first"}\n');
  const both = new Both(made);
  await both.start();
  const sync = keeper(both);
  const first = await both.drain();
  const [chunk] = Object.keys(first.heads[HOME].transcriptFiles);
  assert.ok(chunk);
  await sync();
  const sweep = () => both.pass({ ...nothingTold(), transcripts: true });
  assert.equal((await sweep()).wrote, 0);
  rmSync(path);
  const end = await sweep();
  assert.equal(end.heads[HOME].transcriptFiles, undefined);
  assert.deepEqual(first.heads[HOME].batches[0], end.heads[HOME].batches[0], "the history kept");
  assert.deepEqual(waiting(both, HOME), { pending: 1, since: both.now });
  const unfolded = readCopy(genDir(ownDir(both.replica("ts")), HOME, end.heads[HOME].gen));
  assert.ok(![...unfolded.folded.records()].join("\n").includes(path), "a copy taken back holds no transcript");
  // 500 waiting fold at once, however soon.
  for (const which of ["ts", "mb"] as const) {
    const d = new DatabaseSync(join(both.replica(which), "export.db"));
    d.prepare("UPDATE meta SET v = '499' WHERE k = ?").run(`compact_pending:${HOME}`);
    d.close();
  }
  writeFileSync(path, '{"text":"again"}\n');
  assert.equal((await sweep()).wrote, 1);
  rmSync(path);
  const folded = await sweep();
  assert.notEqual(folded.heads[HOME].batches[0], end.heads[HOME].batches[0], "500 waiting: folded whole");
  assert.deepEqual(waiting(both, HOME), { pending: 0, since: 0 });
  const kept = await sync();
  for (const name of kept.head.batches) {
    const lines = [...decodeBatch(readFileSync(join(kept.dir, "log", name))).lines].join("\n");
    assert.ok(!lines.includes(path), "no old path or tombstone");
    assert.ok(!lines.includes(chunk), "no old chunk hash");
  }
  await both.close();
  made.store.close();
});

test("a copy taken back by the reader makes what restore.ts makes, from either's copy; refused and half placed alike", { skip }, async () => {
  const made = station();
  // (a session copied while it ran: taken back at rest)
  made.store.setRunning("chat:a", true);
  made.store.setRunning("chat:o", true);
  const both = new Both(made);
  await both.start();
  both.take();
  await both.drain();
  for (let round = 1; round <= 8; round++) {
    work(made, round);
    await both.drain();
  }
  await both.close();
  const clock = testClock();
  for (const ws of [HOME, OTHER]) {
    // restore.ts and the program, each from the TypeScript export's copy, and the program from its own
    const byTs = brought(made, both.replica("ts"), ws, clock);
    const byMb = brought(made, both.replica("ts"), ws, clock);
    const ofMb = brought(made, both.replica("mb"), ws, clock);
    const ready = takeBack(byTs.to, join(byTs.to, "stillfail.db"), 5);
    assert.deepEqual(await takeBackSoon(byMb.to, join(byMb.to, "stillfail.db"), 5, binary!), ready);
    assert.deepEqual(await takeBackSoon(ofMb.to, join(ofMb.to, "stillfail.db"), 5, binary!), { ...ready!, gen: ofMb.head.gen });
    const want = leftBy(byTs.to);
    assert.equal(want.restored.error, null);
    assert.ok(Object.keys(want.sessions).length > 0 || ws === OTHER, "its files placed");
    assert.deepEqual(leftBy(byMb.to), want, `${ws}: the same, from the same copy`);
    const theirs = leftBy(ofMb.to);
    // (the program's copy is another generation: its name in what the restore keeps of itself)
    theirs.db.replica_restored = theirs.db.replica_restored.map((r: Json) => ({ ...r, gen: byTs.head.gen }));
    assert.deepEqual(theirs, want, `${ws}: the same, from the program's copy`);
    // into the station that now has chats: refused, said, let go
    for (const to of [byTs.to, byMb.to]) {
      const again = join(to, "restore", "copy");
      mkdirSync(again, { recursive: true });
      cpSync(join(genDir(ownDir(both.replica("ts")), ws, byTs.head.gen)), join(again, "1-00000000"), { recursive: true });
      writeFileSync(join(again, "1-00000000", "head.json"), JSON.stringify({ ...byTs.head, gen: "1-00000000" }));
      writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: "b".repeat(64), workspace: ws, gen: "1-00000000", name: "other", from: "x" }));
    }
    takeBack(byTs.to, join(byTs.to, "stillfail.db"), 6);
    await takeBackSoon(byMb.to, join(byMb.to, "stillfail.db"), 6, binary!);
    assert.equal(leftBy(byTs.to).restored.reason, "notEmpty");
    assert.deepEqual(leftBy(byMb.to), leftBy(byTs.to), `${ws}: refused alike`);
  }
  // where the picture goes cannot be made: the rows in, the files pending, what was brought kept; then placed
  const pending = [brought(made, both.replica("ts"), HOME, clock), brought(made, both.replica("ts"), HOME, clock)];
  for (const { to } of pending) {
    const uploads = join(to, "sessions", "chat", "chat:a", "workspace", "uploads");
    mkdirSync(join(uploads, ".."), { recursive: true });
    writeFileSync(uploads, "in the way");
  }
  takeBack(pending[0]!.to, join(pending[0]!.to, "stillfail.db"), 7);
  await takeBackSoon(pending[1]!.to, join(pending[1]!.to, "stillfail.db"), 7, binary!);
  const [x, y] = pending.map(({ to }) => leftBy(to));
  assert.equal(x.restored.pending, true);
  // (what failed is said in each one's words: Node's and Rust's)
  assert.match(y.restored.error, /^the chats are in; 2 of their files not placed yet: /);
  for (const r of [x, y]) r.restored.error = r.restored.error.replace(/yet: .*/, "yet: (said)");
  assert.deepEqual(y, x, "pending alike");
  for (const { to } of pending) rmSync(join(to, "sessions", "chat", "chat:a", "workspace", "uploads"));
  takeBack(pending[0]!.to, join(pending[0]!.to, "stillfail.db"), 8);
  await takeBackSoon(pending[1]!.to, join(pending[1]!.to, "stillfail.db"), 8, binary!);
  assert.deepEqual(leftBy(pending[1]!.to), leftBy(pending[0]!.to), "placed alike");
  // nothing waiting: nothing said
  assert.equal(await takeBackSoon(pending[1]!.to, join(pending[1]!.to, "stillfail.db"), 9, binary!), null);
  made.store.close();
});

// A chat made after the small tables were read whole, whose entries a pass reads before the store's note of its
// session reaches the export (made between one pass's told notes being taken and the next pass's snapshot): its thread
// is entered by its entries, and its session goes with it, or a copy taken back has the chat without its session.
test("a chat whose entries a pass reads before its session is told of is copied with its session, by both, and taken back whole", { skip }, async () => {
  const made = station();
  const both = new Both(made);
  await both.start();
  both.take();
  await both.drain();
  chat(made.store, made.data, "chat:c3", null, 3);
  made.store.startTurnFor("turn-c3", "chat:c3", "message", { profile: "cc", person: "p@x", thread: made.store.sessionThreads("chat:c3")[0]!.thread.id });
  made.store.endTurn("turn-c3", "completed", null, "all_done", null);
  made.store.setPin("p@x", "chat:c3", true);
  // (nothing told: the note of its session not yet come)
  both.take();
  const p = await both.drain(nothingTold());
  assert.equal(p.heads[HOME].chats, 4);
  await both.close();
  const clock = testClock();
  const keys = (to: string, sql: string) => {
    const d = new DatabaseSync(join(to, "stillfail.db"), { readOnly: true });
    const out = (d.prepare(sql).all() as { key: string }[]).map((r) => r.key);
    d.close();
    return out;
  };
  for (const which of ["ts", "mb"] as const) {
    const { to } = brought(made, both.replica(which), HOME, clock);
    if (which === "ts") takeBack(to, join(to, "stillfail.db"), 5);
    else await takeBackSoon(to, join(to, "stillfail.db"), 5, binary!);
    assert.deepEqual(keys(to, "SELECT key FROM sessions ORDER BY key"), ["chat:a", "chat:b", "chat:c3", "chat:gone"], `${which}: its sessions`);
    assert.deepEqual(keys(to, "SELECT DISTINCT ts.session AS key FROM thread_sessions ts LEFT JOIN sessions s ON s.key = ts.session WHERE s.key IS NULL"), [], `${which}: no chat without its session`);
    assert.deepEqual(keys(to, "SELECT session AS key FROM pins WHERE session = 'chat:c3'"), ["chat:c3"], `${which}: its pin`);
  }
  made.store.close();
});

// A level of a first copy asks where every file a place lacks is (246k transcript chunks on a real station): each hash
// looked at once, the files table read once, each candidate stat'ed in the program (it took 25 minutes of a core, the
// answer's keys searched one by one and each candidate asked of the shell). How long it takes is held by how it grows,
// not by a machine's milliseconds, which a CI runner running four test files at once more than quadruples: four times
// the hashes take at most twice four times as long (on pvg-office-1 before, 12,500 took 0.73 s and 50,000 17 s, 23
// times; now 0.16 s and 0.52 s).
test("the reader's export says where 50,000 files are, as the TypeScript did, in time that grows with them", { skip }, async (t) => {
  const data = dataDir("sources");
  const db = join(data, "stillfail.db");
  const store = Store.open(db, join(data, "archive"));
  const replica = join(data, "replica-mb");
  const mb = new MbExport(db, replica, data, {});
  await mb.ask({ type: "places", places });
  const chunks = join(replica, "chunks");
  const uploads = join(data, "uploads");
  mkdirSync(chunks, { recursive: true });
  mkdirSync(uploads, { recursive: true });
  mkdirSync(join(data, "a-dir"));
  const hash = (i: number) => i.toString(16).padStart(64, "0");
  const rows: [string, string][] = [];
  const expected: Record<string, string> = {};
  const hashes: string[] = [];
  for (let i = 0; i < 50_000; i++) {
    const h = hash(i);
    hashes.push(h);
    const kind = i % 10;
    const file = join(uploads, h);
    const chunk = join(chunks, h);
    if (kind <= 2) {
      // an attachment
      writeFileSync(file, "a");
      rows.push([file, h]);
      expected[h] = file;
    } else if (kind <= 5) {
      // a transcript's chunk
      writeFileSync(chunk, "c");
      expected[h] = chunk;
    } else if (kind === 6) {
      // both: the attachment first; its first path gone, a link to a file next
      writeFileSync(file, "a");
      writeFileSync(chunk, "c");
      const link = join(uploads, `${h}.link`);
      symlinkSync(file, link);
      rows.push([join(uploads, `${h}.gone`), h], [link, h]);
      expected[h] = link;
    } else if (kind === 7) {
      // a link to a folder and one to nothing: not files, the chunk is
      const toDir = join(uploads, `${h}.dir`);
      const dangling = join(uploads, `${h}.dangling`);
      symlinkSync(join(data, "a-dir"), toDir);
      symlinkSync(join(data, "nowhere", h), dangling);
      writeFileSync(chunk, "c");
      rows.push([toDir, h], [dangling, h]);
      expected[h] = chunk;
    } else if (kind === 8) {
      // in the table, its file gone and no chunk
      rows.push([join(uploads, `${h}.gone`), h]);
    }
    // (9: nowhere)
  }
  const st = new DatabaseSync(join(replica, "export.db"));
  st.exec("BEGIN");
  const put = st.prepare("INSERT INTO files (path, size, mtime, hash) VALUES (?, 1, 0, ?)");
  for (const [path, h] of rows) put.run(path, h);
  st.exec("COMMIT");
  st.close();
  // what the TypeScript said (reference/replica-export.ts sourceOf): statSync, links followed, the table's order
  const pathsOf = new Map<string, string[]>();
  for (const [path, h] of rows) pathsOf.set(h, [...(pathsOf.get(h) ?? []), path]);
  for (const h of hashes) {
    const of = (pathsOf.get(h) ?? []).sort();
    const found = [...of, join(chunks, h)].find((p) => { try { return statSync(p).isFile(); } catch { return false; } });
    assert.equal(found, expected[h], `${h}: the fixture`);
  }
  // each asked twice: said once
  const asked = [...hashes, ...hashes.filter((_, i) => i % 7 === 0)];
  const answer = await mb.ask({ type: "sources", hashes: asked });
  assert.deepEqual(Object.keys(answer), hashes.filter((h) => expected[h] !== undefined), "each found once, in the order asked");
  assert.deepEqual(answer, expected);
  // (the least of two asks of each: a moment the machine was busy elsewhere is not the program's)
  const took = async (n: number) => {
    let least = Infinity;
    for (let i = 0; i < 2; i++) {
      const start = performance.now();
      await mb.ask({ type: "sources", hashes: hashes.slice(0, n) });
      least = Math.min(least, performance.now() - start);
    }
    return least;
  };
  const quarter = await took(12_500);
  const whole = await took(50_000);
  t.diagnostic(`sources of 12,500 hashes: ${Math.round(quarter)} ms, of 50,000: ${Math.round(whole)} ms`);
  assert.ok(whole < 8 * quarter, `50,000 hashes took ${Math.round(whole)} ms, 12,500 ${Math.round(quarter)} ms: more than linear`);
  // a few, asked one by one of the table
  const few = [hash(0), hash(3), hash(6), hash(7), hash(8), hash(9), hash(6), "f".repeat(64)];
  assert.deepEqual(await mb.ask({ type: "sources", hashes: few }), Object.fromEntries(few.flatMap((h) => (expected[h] === undefined ? [] : [[h, expected[h]]]))));
  await mb.ask({ type: "close" });
  store.close();
});

test("reader export, Live and Archive share the full transcript chunk and restore the short tail", { skip }, async (t) => {
  const { zstdDecompressSync } = await import("node:zlib");
  const { CloudArchive } = await import("../src/replica/cloud-archive.ts");
  const { Catalog } = await import("../src/replica/catalog.ts");
  const { catalogAccess, deleteRoutes } = await import("../src/replica/catalog-access.ts");
  const { levelLive } = await import("../src/replica/live-publish.ts");
  const { readBackupConfig } = await import("../src/replica/backup-config.ts");
  const { archiveCatalog, archivedObject, published } = await import("./cloud-archive-catalog.ts");
  const { Bucket, targetConfig } = await import("./cloud-archive-fakes.ts");
  const data = dataDir("shared-transcript");
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const db = join(data, "stillfail.db");
  const store = Store.open(db, join(data, "archive"));
  const replica = join(data, "replica-live");
  let mb: MbExport | null = null;
  try {
    const key = "chat:a";
    const id = "shared-transcript";
    chat(store, data, key, null, 2);
    store.setRuntimeSessionId(key, id);
    const workspace = store.getSession(key)!.workspace;
    mkdirSync(workspace, { recursive: true });
    const dir = join(data, "transcripts", "claude", claudeProject(workspace)!);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, id + ".jsonl");
    const fullSize = 4 << 20;
    const size = fullSize + 572;
    const original = Buffer.from('{"text":"' + "0123456789abcdef".repeat(Math.ceil(size / 16)).slice(0, size - 12) + '"}\n');
    assert.equal(original.length, size);
    writeFileSync(path, original);
    store.setArchived(key, true, "p@x");

    const bucket = new Bucket();
    const backup = () => readBackupConfig(targetConfig());
    const target = backup().s3[0]!;
    const client = bucket.s3Client(target);
    const domain = { ws: HOME, origin: ORIGIN };
    const open = () => Catalog.open(client, HOME, ORIGIN, catalogAccess(store, target, HOME, ORIGIN, ORIGIN, [], backup));
    store.cloudDeleteRoutes = () => deleteRoutes(backup(), ORIGIN, [], HOME);
    const cloud = new CloudArchive({
      store, config: () => ({ dataDir: data, profiles: [] }), home: () => HOME, origin: () => ORIGIN, now: () => NOW,
      backup, client: () => client, transcriptCopy: () => path,
    });

    const exporter = new MbExport(db, replica, data, {});
    mb = exporter;
    await exporter.ask({ type: "places", places });
    let result = await exporter.ask({ type: "pass", told: { ...nothingTold(), transcripts: true } });
    while (result.more) result = await exporter.ask({ type: "pass", told: nothingTold() });
    const gen = genDir(ownDir(replica), HOME, readdirSync(join(ownDir(replica), HOME))[0]!);
    const head = JSON.parse(readFileSync(join(gen, "head.json"), "utf8")) as Head;
    const hashes = Object.keys(head.transcriptFiles ?? {});
    assert.equal(hashes.length, 2);
    const sources = async (wanted: string[]) => new Map<string, string>(Object.entries(await exporter.ask({ type: "sources", hashes: wanted })));
    const files = await sources(hashes);
    assert.equal((await levelLive(client, {
      head, batch: async (name) => readFileSync(join(gen, "log", name)), sources,
      loadTranscriptFiles: async () => head.transcriptFiles!,
    }, open, false, () => {})).behind, false);

    const live = await archiveCatalog(bucket, domain, target);
    const exported = await Promise.all(hashes.map(async (hash) => {
      const item = "b:s:" + hash;
      assert.equal(await live.get("c:" + hash), item);
      const physical = await archivedObject(live, item);
      const stored = await live.readSmall(item);
      assert.deepEqual(stored, readFileSync(files.get(hash)!), "the Live object matches the reader's stored chunk");
      assert.equal(bucket.writes.get(physical), 1);
      return { hash, physical, stored, raw: zstdDecompressSync(stored) };
    }));
    const full = exported.find((part) => part.raw.length === fullSize);
    const tail = exported.find((part) => part.raw.length === 572);
    assert.ok(full && tail, "the reader exports a full chunk and the short tail");
    assert.equal(full.physical, tail.physical, "Live packs both compressed chunks together");
    assert.deepEqual(full.raw, original.subarray(0, fullSize));
    assert.deepEqual(tail.raw, original.subarray(fullSize));

    const receipt = await cloud.seal(key, "r2");
    const { catalog, manifest } = await published(bucket, receipt, target);
    const transcript = manifest.transcripts.find((tr) => tr.path.endsWith(id + ".jsonl"));
    assert.ok(transcript);
    assert.equal(transcript.size, original.length);
    assert.equal(transcript.sha256, createHash("sha256").update(original).digest("hex"));
    assert.deepEqual(transcript.chunks.map((c) => c.rawSize), [fullSize, 572]);
    const [archivedFull, archivedTail] = transcript.chunks;
    assert.equal(archivedFull!.key, "c:" + full.hash);
    assert.equal(archivedFull!.storedSha256, full.hash);
    assert.equal(await archivedObject(catalog, archivedFull!.key), full.physical, "Archive reuses the Live full chunk");
    const tailHash = createHash("sha256").update(tail.raw).digest("hex");
    assert.equal(archivedTail!.key, "b:r:" + tailHash);
    assert.equal(archivedTail!.storedSha256, tailHash);
    assert.equal(archivedTail!.raw, true);
    assert.deepEqual(await catalog.readSmall(archivedTail!.key), tail.raw, "Archive's solid tail matches Live's decoded tail");
    const bundle = await archivedObject(catalog, archivedTail!.key);
    assert.equal(await archivedObject(catalog, manifest.chatBlob.key), bundle, "the short tail and chat share one bundle");
    const keys = (kind: string) => [...bucket.objects.keys()].filter((k) => k.startsWith(catalog.base + "/objects/" + kind + "/"));
    assert.notEqual(bundle, full.physical);
    assert.deepEqual(keys("cas"), []);
    assert.deepEqual(keys("bundle").sort(), [full.physical, bundle].sort());
    assert.deepEqual(keys("chat"), []);
    assert.equal(keys("head").length, 1);
    assert.equal(keys("log").length, head.batches.length);
    for (const path of [full.physical, bundle]) assert.equal(bucket.writes.get(path), 1);
    t.diagnostic(`Live stores ${full.stored.length} and ${tail.stored.length} bytes in one PUT`);
    t.diagnostic(`Archive reuses the full chunk and stores the ${tail.raw.length}-byte tail with the chat in one PUT`);

    assert.equal(await cloud.evictNow(key), true);
    assert.equal(existsSync(path), false);
    await cloud.bringBack(key);
    assert.deepEqual(readFileSync(path), original, "Archive restores the whole transcript");
  } finally {
    try {
      await mb?.ask({ type: "close" });
    } finally {
      store.close();
    }
  }
});

test("shared uploads follow the surviving session to a peer, including a missed deletion notice", { skip }, async () => {
  const made = station();
  const s = made.store;
  const thread = s.sessionThreads("chat:a")[0]!.thread.id;
  chat(s, made.data, "chat:c", null, 0);
  for (const k of ["chat:b", "chat:c"]) s.joinThread(thread, k, "chat");
  const path = Object.keys(made.files)[0]!;
  s.insertLetter({ thread, ts: "shared", authorKind: "agent", author: "chat:a", text: "shared",
    attachments: [{ path, name: "pic.png", size: 9 }], letter: { way: "out", title: "Picture", link: null } });
  const both = new Both(made);
  const sync = keeper(both);
  await both.start();
  try {
    await both.drain();
    const before = await sync();
    let old = path;
    for (const [key, next] of [["chat:a", "chat:b"], ["chat:b", "chat:c"]] as const) {
      const restart = key === "chat:b";
      if (restart) await both.close();
      const { withPreparedUploads } = await import("../src/sessions/shared-uploads.ts");
      const transfer = await withPreparedUploads(s, made.data, key, HOME, (transfers, apply) => {
        assert.equal(transfers.length, 1);
        const transfer = transfers[0]!;
        assert.equal(transfer.owner, next);
        assert.equal(transfer.from, old);
        s.deleteSession(key, true, undefined, undefined, transfers, apply);
        return transfer;
      });
      rmSync(old);
      old = transfer.to;
      if (restart) {
        await both.reopen();
        both.take();
      }
      await both.drain();
      const back = await sync();
      assert.equal(back.head.gen, before.head.gen);
      assert.deepEqual(back.files, before.files);
      const to = dataDir("shared");
      const db = join(to, "stillfail.db");
      Store.open(db, join(to, "archive"), testClock().clock).close();
      cpSync(back.dir, join(to, "restore", "copy", back.head.gen), { recursive: true });
      cpSync(join(back.dir, "..", "files"), join(to, "restore", "copy", "files"), { recursive: true });
      writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: ORIGIN, workspace: HOME, gen: back.head.gen, name: "laptop", from: "x" }));
      assert.equal((await takeBackSoon(to, db, 5, binary!))?.gen, back.head.gen);
      const restored = new DatabaseSync(db, { readOnly: true });
      try {
        for (const [table, ts] of [["entries", "a.pic"], ["letters", "shared"]] as const) {
          const row = restored.prepare("SELECT author, attachments FROM " + table + " WHERE ts = ?").get(ts);
          if (table === "letters") assert.equal(row?.author, "chat:a");
          const target = JSON.parse(String(row?.attachments))[0].path;
          assert.equal(target, old.replace(made.data, to));
          assert.equal(readFileSync(target, "utf8"), "a picture");
        }
      } finally { restored.close(); }
      assert.equal((await both.pass()).wrote, 0);
    }
  } finally {
    await both.close();
    s.close();
  }
});

test("a deletion keeps its generation when a surviving thread reuses log rowids before export", { skip }, async () => {
  const made = station();
  const s = made.store;
  const kept = s.sessionThreads("chat:a")[0]!.thread.id;
  const gone = chat(s, made.data, "chat:tail", null, 3);
  const letter = (thread: number, author: string, ts: string) =>
    s.insertLetter({ thread, ts, authorKind: "agent", author, text: ts, letter: { way: "out", title: "Mail", link: null } });
  letter(gone, "chat:tail", "gone.letter");
  const both = new Both(made);
  const sync = keeper(both);
  await both.start();
  try {
    await both.drain();
    const before = await sync();
    const max = () => s.db.prepare("SELECT (SELECT MAX(rowid) FROM entries) AS e, (SELECT MAX(rowid) FROM letters) AS l").get()!;
    const old = max();
    s.deleteSession("chat:tail");
    s.insertMessage({ thread: kept, ts: "new.message", authorKind: "person", author: "lin@example.com", text: "new message" });
    letter(kept, "chat:a", "new.letter");
    // A later deletion reports higher tails. The first deletion still bounds the scan.
    s.deleteSession("chat:b");
    assert.ok(Number(max().e) < Number(old.e));
    assert.equal(max().l, old.l);
    await both.drain();
    await both.close();
    both.now += 60_000;
    await both.reopen();
    await both.drain();
    assert.deepEqual(readdirSync(join(ownDir(both.replica("mb")), HOME)), [before.head.gen]);
    const after = await keeper(both)();
    const { folded } = readCopy(after.dir);
    assert.equal(folded.table("entries").filter((r) => r.ts === "new.message").length, 1);
    assert.equal(folded.table("letters").filter((r) => r.ts === "new.letter").length, 1);
    assert.ok(!folded.table("entries").some((r) => r.thread === gone));
    assert.ok(!folded.table("letters").some((r) => r.thread === gone));
  } finally {
    await both.close();
    s.close();
  }
});

/// `meta(k)` of the exports (the TypeScript's: `Both.same` holds the reader's to it), null where there is none.
function metaOf(both: Both, k: string): string | null {
  const d = new DatabaseSync(join(both.replica("ts"), "export.db"), { readOnly: true });
  try {
    return (d.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)?.v ?? null;
  } finally {
    d.close();
  }
}

/// How many whole folds of `ws` wait (`compact_pending:<ws>`), and since when (`compact_since:<ws>`); 0 for none.
function waiting(both: Both, ws: string): { pending: number; since: number } {
  return { pending: Number(metaOf(both, `compact_pending:${ws}`) ?? 0), since: Number(metaOf(both, `compact_since:${ws}`) ?? 0) };
}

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
  const serveCopy = serve({ place: folder, inWorkspace: () => true, hello: () => [] });
  const peer = new PeerPlace("b".repeat(64), async (_, req) => serveCopy(ORIGIN, req, HOME));
  const bucket = new Bucket();
  const backup = () => readBackupConfig(targetConfig());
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

    // A look at the sessions told cut short goes on where it stopped; a session told meanwhile starts it again.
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

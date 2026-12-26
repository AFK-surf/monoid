// Shared export/restore comparison harness for mb-replica*.test.ts.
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
import { readerSkip } from "./prereq.ts";

export type Json = any;
export const binary = pionBinary();
export const skip = readerSkip(binary, "stillfail-pion is not built here (pion/station/scripts/build.sh)");
export const places = { home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }, { workspace: OTHER, name: "laptop there" }] };
export const NOW = 1_700_000_000_000;
/// The programs started, ended after the tests whatever came of them (one a failed assertion left running would keep
/// the test's process waiting).
export const started = new Set<MbProcess>();
after(() => Promise.all([...started].map((p) => p.terminate())));

/// What both exporters are made with (the program's as its flags).
export type ExportOptions = { batchBytes?: number; fold?: boolean; transcriptPassFiles?: number; compactAfterMs?: number; compactPendingMax?: number; fullTranscriptSweepMs?: number };

/// The program's export, asked as the runner asks it, the time said with each ask (the test's).
export class MbExport {
  readonly #p: MbProcess;
  readonly #waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; close: boolean }>();
  #next = 0;
  now = NOW;
  /// What the last answer said beside it (`"diag"`: a pass's, the steps a `sources` took).
  lastDiag: Json = undefined;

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
      else {
        this.lastDiag = m.diag;
        w?.resolve(m.answer);
      }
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
export class Both {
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
export const genOf = (g: string) => g.replace(/-[0-9a-f]{8}$/, "-*");
/// A batch's name with its bytes' hash left out: zstd's frame of the same lines differs between Node's and the shell's.
export const batchOf = (b: string) => b.replace(/-[0-9a-f]{8}\.ndjson\.zst$/, "-*.ndjson.zst");

/// What a head says, its random parts (the generation's, each run's) left out.
export function headOf(h: Head | Json): Json {
  return { ...h, gen: genOf(h.gen), batches: h.batches.map(batchOf), runs: h.runs.map((r: Json) => ({ ...r, run: "*" })), bytes: "(compressed)" };
}

export function normal(passed: Json): Json {
  return { ...passed, heads: Object.fromEntries(Object.entries(passed.heads).map(([ws, h]) => [ws, headOf(h)])) };
}

/// The exporter's state: every row of export.db, generations' names and batch hashes without their random/zstd parts.
export function headStateOf(v: string): string {
  const s = JSON.parse(v) as { gen: string; to: number; batches: string[] };
  return JSON.stringify({ gen: genOf(s.gen), to: s.to, batches: s.batches.map(batchOf) });
}

export function state(replica: string): Json {
  const d = new DatabaseSync(join(replica, "export.db"), { readOnly: true });
  const out: Json = {};
  for (const t of ["meta", "digests", "threads", "files", "sent", "entering", "replaying"]) {
    out[t] = (d.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all() as Json[])
      // `zst_raw_repack_v1` is a Pion-only one-time migration sentinel not written by the retired TS reference.
      .filter((r: Json) => !(t === "meta" && r.k === "zst_raw_repack_v1"))
      .map((r: Json) => {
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
export function written(replica: string): Json {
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


/// Send successive heads to the same keeper. It drops batches and files that the new head no longer needs.
export function keeper(both: Both) {
  const folder = new FolderPlace(join(both.made.data, "keeper"));
  const serveCopy = serve({ place: folder, inWorkspace: () => true, acceptOthers: () => true, hello: () => [] });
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

export function metaOf(both: Both, k: string): string | null {
  const d = new DatabaseSync(join(both.replica("ts"), "export.db"), { readOnly: true });
  try {
    return (d.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)?.v ?? null;
  } finally {
    d.close();
  }
}

/// How many whole folds of `ws` wait (`compact_pending:<ws>`), and since when (`compact_since:<ws>`); 0 for none.
export function waiting(both: Both, ws: string): { pending: number; since: number } {
  return { pending: Number(metaOf(both, `compact_pending:${ws}`) ?? 0), since: Number(metaOf(both, `compact_since:${ws}`) ?? 0) };
}

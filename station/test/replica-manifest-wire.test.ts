// A head naming its transcripts by manifest, on the wire to a keeper (places.ts `level`, `handOver`, `#putHeadLocked`):
// sent only to one saying it takes such heads (`heads`: `manifest`), the manifest's changed leaves and root put before
// it; checked whole there with each leaf read once; one from before gets the transcripts inline.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Fs, direct } from "../src/drive/fs.ts";
import { bytesOf, withBytes } from "../src/mesh/bus.ts";
import { oneBytes } from "../src/mesh/files.ts";
import { type Head, VERSION } from "../src/replica/format.ts";
import { encodeTranscriptManifest, loadLocalTranscriptFiles } from "../src/replica/manifest.ts";
import { expandHead } from "./reference/replica-export.ts";
import { PeerPlace, REPLICA_HEADS, serve } from "../src/replica/peers.ts";
import { FolderPlace, type Known, type Own, handOver, level } from "../src/replica/places.ts";
import { HOME, dataDir } from "./replica-fakes.ts";

const sid = (ch: string) => ch.repeat(64);
const ORIGIN = sid("a");
const GEN = "1-00000001";
const hex64 = (prefix: string, n: number) => (prefix + n.toString(16).padStart(62, "0")).slice(0, 64);
const batchOf = (n: number) => `${String(n).padStart(10, "0")}-${String(n).padStart(10, "0")}-aaaaaaaa.ndjson.zst`;

const dirs: string[] = [];
after(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (label: string) => {
  const d = dataDir(label);
  dirs.push(d);
  return d;
};

/// 4 chunks in each of 16 buckets (`00`..`0f`), `bump` buckets given one more.
function chunks(bump: string[] = []): Record<string, number> {
  const out: Record<string, number> = {};
  for (let b = 0; b < 16; b++) {
    const bucket = b.toString(16).padStart(2, "0");
    const n = bump.includes(bucket) ? 5 : 4;
    for (let i = 0; i < n; i++) out[hex64(bucket, i + 1)] = 1000 + i;
  }
  return out;
}

/// This station's own copy: its manifests written to `<replica>/manifests/`, as the exporter writes them.
function ownCopy(replica: string, tf: Record<string, number>, to: number, loads = { n: 0 }): Own & { head: Head } {
  const enc = encodeTranscriptManifest(tf);
  const manifests = join(replica, "manifests");
  mkdirSync(manifests, { recursive: true });
  writeFileSync(join(manifests, enc.rootHash), enc.rootBytes);
  for (const [lh, { bytes }] of enc.leaves) writeFileSync(join(manifests, lh), bytes);
  const batches: string[] = [];
  for (let i = 1; i <= to; i++) batches.push(batchOf(i));
  const head: Head = {
    v: VERSION, origin: ORIGIN, workspace: HOME, gen: GEN, name: "laptop", dataDir: "/tmp/a", made: 1000 + to, to,
    batches, files: {}, chats: 1, messages: to, bytes: 1, runs: [{ run: "11111111", from: 1 }], transcriptManifest: enc.rootHash,
  };
  return {
    head,
    batch: async () => Buffer.from("batch"),
    sources: async () => new Map(),
    loadTranscriptFiles: async () => {
      loads.n++;
      return tf;
    },
    manifestPath: (hash) => join(manifests, hash),
  };
}

/// A keeper counting what it is put and what it reads of `files/`.
class CountingKeeper extends FolderPlace {
  filesPut: string[] = [];
  heads: Head[] = [];
  constructor(root: string, readOf: Map<string, number>) {
    const counted: Fs = {
      ...direct,
      read: (path, offset, length) => {
        readOf.set(path, (readOf.get(path) ?? 0) + 1);
        return direct.read(path, offset, length);
      },
    };
    super(root, counted);
  }
  override async putFile(ws: string, origin: string, hash: string, source: string | Buffer): Promise<void> {
    this.filesPut.push(hash);
    return super.putFile(ws, origin, hash, source);
  }
  override async put(ws: string, origin: string, gen: string, kind: "batch" | "head", name: string, bytes: Buffer): Promise<void> {
    if (kind === "head") this.heads.push(JSON.parse(bytes.toString("utf8")) as Head);
    return super.put(ws, origin, gen, kind, name, bytes);
  }
}

class OldKeeper extends FolderPlace {
  override takesManifest(): boolean {
    return false;
  }
}

const readsUnder = (readOf: Map<string, number>, dir: string, hashes: Iterable<string>) => {
  let n = 0;
  for (const h of hashes) n += readOf.get(join(dir, h)) ?? 0;
  return n;
};

test("hello and held say `manifest` and `light` among the heads a station takes, and PeerPlace learns it from held", async () => {
  assert.deepEqual([...REPLICA_HEADS], ["patch", "manifest", "light"]);
  const place = new FolderPlace(tmp("w32-wire-serve"));
  const handler = serve({ place, inWorkspace: () => true, acceptOthers: () => true, hello: () => [], chat: async () => { throw new Error("unused"); } });
  const hello = await handler(sid("d"), { method: "replica.hello", workspace: HOME, formerly: [], acceptCopies: true, heads: [...REPLICA_HEADS] }, HOME);
  assert.ok(Array.isArray(hello.heads) && hello.heads.includes("manifest"), "hello answers manifest");
  assert.ok(hello.heads.includes("light"), "hello answers light");
  const ask = async (_s: string, req: any) => {
    const b = bytesOf(req);
    let r = req;
    if (b !== null) {
      const parts: Buffer[] = [];
      for await (const c of b) parts.push(c);
      r = withBytes(JSON.parse(JSON.stringify(req)), oneBytes(Buffer.concat(parts)));
    }
    return handler(sid("d"), r, HOME);
  };
  let told: boolean | undefined;
  const peer = new PeerPlace(sid("d"), ask, { onManifest: (v) => { told = v; } });
  assert.equal(peer.takesManifest(), false, "nothing said yet: inline");
  assert.equal(peer.takesLight(), false);
  await peer.held(HOME, ORIGIN);
  assert.equal(peer.takesManifest(), true);
  assert.equal(peer.takesLight(), true);
  assert.equal(told, true);
});

test("level to a keeper taking manifest heads: root and leaves put first, compact head held, only changed parts put after, superseded parts dropped", async () => {
  const replica = join(tmp("w32-wire-own"), "replica");
  const readOf = new Map<string, number>();
  const keeperRoot = tmp("w32-wire-keeper");
  const keeper = new CountingKeeper(keeperRoot, readOf);
  const filesDir = join(keeperRoot, HOME, ORIGIN, "files");

  // 1. First copy: every leaf, then the root, then the head naming the manifest (no transcriptFiles, no chunk sent).
  // Its chunks' names are never read here: the keeper takes the manifest's parts and the head alone.
  const loads = { n: 0 };
  const tf1 = chunks();
  const own1 = ownCopy(replica, tf1, 1, loads);
  const enc1 = encodeTranscriptManifest(tf1);
  const r1 = await level(keeper, HOME, own1, null, { includeTranscripts: false });
  assert.equal(r1.behind, false);
  const k1 = (r1 as { known: Known }).known;
  assert.deepEqual(keeper.filesPut, [...[...enc1.leaves.keys()].sort((a, b) => (enc1.leaves.get(a)!.bucket < enc1.leaves.get(b)!.bucket ? -1 : 1)), enc1.rootHash]);
  const held1 = (await keeper.held(HOME, ORIGIN)).gens[0]!.head!;
  assert.equal(held1.transcriptManifest, enc1.rootHash);
  assert.equal(held1.transcriptFiles, undefined, "the keeper holds the compact head");
  for (const h of Object.keys(tf1)) assert.equal(await keeper.pathOf(HOME, ORIGIN, null, h), null, "no chunk goes to a keeper");

  // 2. One bucket changed: its leaf and the new root alone are put; the keeper reads the root and that leaf alone.
  keeper.filesPut = [];
  readOf.clear();
  const tf2 = chunks(["07"]);
  const own2 = ownCopy(replica, tf2, 2, loads);
  const enc2 = encodeTranscriptManifest(tf2);
  const r2 = await level(keeper, HOME, own2, k1, { includeTranscripts: false });
  const k2 = (r2 as { known: Known }).known;
  assert.deepEqual(keeper.filesPut, [enc2.buckets["07"]!, enc2.rootHash], "the changed leaf and the root alone");
  assert.equal(readsUnder(readOf, filesDir, enc2.leaves.keys()) > 0, true);
  const leafReads = [...enc2.leaves.keys()].filter((lh) => (readOf.get(join(filesDir, lh)) ?? 0) > 0);
  assert.deepEqual(leafReads, [enc2.buckets["07"]!], "only the changed bucket's leaf is read at the keeper");
  assert.equal(keeper.heads.at(-1)!.transcriptManifest, enc2.rootHash);
  // (the superseded root and leaf no head names any more go; every part of the new one stays)
  assert.equal(await keeper.pathOf(HOME, ORIGIN, null, enc1.rootHash), null, "superseded root dropped");
  assert.equal(await keeper.pathOf(HOME, ORIGIN, null, enc1.buckets["07"]!), null, "superseded leaf dropped");
  for (const lh of enc2.leaves.keys()) assert.notEqual(await keeper.pathOf(HOME, ORIGIN, null, lh), null, "live leaf kept");
  assert.notEqual(await keeper.pathOf(HOME, ORIGIN, null, enc2.rootHash), null, "live root kept");

  // 3. forget(): every leaf is read and checked again at the next head.
  keeper.forget(HOME);
  readOf.clear();
  const tf3 = chunks(["07", "0a"]);
  const own3 = ownCopy(replica, tf3, 3, loads);
  const enc3 = encodeTranscriptManifest(tf3);
  await level(keeper, HOME, own3, k2, { includeTranscripts: false });
  const reread = [...enc3.leaves.keys()].filter((lh) => (readOf.get(join(filesDir, lh)) ?? 0) > 0);
  assert.equal(reread.length, enc3.leaves.size, "after forget() every leaf is read again");
  assert.equal(loads.n, 0, "the sender never reads the chunks' names for a keeper taking the manifest");
});

test("a keeper from before manifest heads gets the transcripts inline, and no manifest part", async () => {
  const replica = join(tmp("w32-wire-own-old"), "replica");
  const keeper = new OldKeeper(tmp("w32-wire-old-keeper"));
  const tf = chunks();
  const loads = { n: 0 };
  const own = ownCopy(replica, tf, 1, loads);
  await level(keeper, HOME, own, null, { includeTranscripts: false });
  assert.equal(loads.n, 1, "inline: the chunks' names are read once");
  const held = await keeper.held(HOME, ORIGIN);
  assert.equal(held.gens[0]!.head!.transcriptManifest, undefined);
  assert.deepEqual(held.gens[0]!.head!.transcriptFiles, tf);
  assert.deepEqual(held.files, [], "no manifest part, no chunk");
});

test("a manifest part that cannot be read here sends the head inline", async () => {
  const replica = join(tmp("w32-wire-own-gone"), "replica");
  const keeper = new FolderPlace(tmp("w32-wire-keeper-gone"));
  const tf = chunks();
  const own = ownCopy(replica, tf, 1);
  const enc = encodeTranscriptManifest(tf);
  rmSync(join(replica, "manifests", enc.buckets["03"]!));
  await level(keeper, HOME, own, null, { includeTranscripts: false });
  const head = (await keeper.held(HOME, ORIGIN)).gens[0]!.head!;
  assert.equal(head.transcriptManifest, undefined);
  assert.deepEqual(head.transcriptFiles, tf);
});

test("the keeper refuses a manifest head lacking a leaf, or a leaf of other bytes, and takes one whose chunks it skips", async () => {
  const keeper = new FolderPlace(tmp("w32-wire-check"));
  const tf = chunks();
  const enc = encodeTranscriptManifest(tf);
  await keeper.put(HOME, ORIGIN, GEN, "batch", batchOf(1), Buffer.from("batch"));
  const head: Head = {
    v: VERSION, origin: ORIGIN, workspace: HOME, gen: GEN, name: "laptop", dataDir: "/tmp/a", made: 1001, to: 1,
    batches: [batchOf(1)], files: {}, chats: 1, messages: 1, bytes: 1, runs: [{ run: "11111111", from: 1 }], transcriptManifest: enc.rootHash,
  };
  const bytes = Buffer.from(JSON.stringify(head));
  await keeper.putFile(HOME, ORIGIN, enc.rootHash, enc.rootBytes);
  const leaves = [...enc.leaves];
  for (const [lh, { bytes: lb }] of leaves.slice(1)) await keeper.putFile(HOME, ORIGIN, lh, lb);
  await assert.rejects(() => keeper.put(HOME, ORIGIN, GEN, "head", "head.json", bytes), /missing/);
  const [lh0, { bytes: lb0 }] = leaves[0]!;
  writeFileSync(join(keeper.dir(HOME, ORIGIN), "files", lh0), Buffer.from(lb0.toString("utf8").replace("1000", "1001")));
  await assert.rejects(() => keeper.put(HOME, ORIGIN, GEN, "head", "head.json", bytes), /hash mismatch/);
  writeFileSync(join(keeper.dir(HOME, ORIGIN), "files", lh0), lb0);
  await keeper.put(HOME, ORIGIN, GEN, "head", "head.json", bytes);
  assert.equal((await keeper.held(HOME, ORIGIN)).gens[0]!.head!.transcriptManifest, enc.rootHash);
  // (a leaf read once and changed in place since is read again: another length is not taken for the one read)
  writeFileSync(join(keeper.dir(HOME, ORIGIN), "files", lh0), Buffer.from(`${lb0.toString("utf8")} `));
  await assert.rejects(() => keeper.drop(HOME, ORIGIN, GEN, [], [hex64("ff", 1)]), /hash mismatch/);
});

test("handOver of a kept head naming a manifest: as it is to a keeper taking it, inline to one from before", async () => {
  const from = new FolderPlace(tmp("w32-wire-ho-from"));
  const tf = chunks();
  const enc = encodeTranscriptManifest(tf);
  await from.put(HOME, ORIGIN, GEN, "batch", batchOf(1), Buffer.from("batch"));
  await from.putFile(HOME, ORIGIN, enc.rootHash, enc.rootBytes);
  for (const [lh, { bytes }] of enc.leaves) await from.putFile(HOME, ORIGIN, lh, bytes);
  const head: Head = {
    v: VERSION, origin: ORIGIN, workspace: HOME, gen: GEN, name: "laptop", dataDir: "/tmp/a", made: 1001, to: 1,
    batches: [batchOf(1)], files: {}, chats: 1, messages: 1, bytes: 1, runs: [{ run: "11111111", from: 1 }], transcriptManifest: enc.rootHash,
  };
  await from.put(HOME, ORIGIN, GEN, "head", "head.json", Buffer.from(JSON.stringify(head)));
  const to = new FolderPlace(tmp("w32-wire-ho-to"));
  assert.equal(await handOver(from, to, HOME, ORIGIN), true);
  const got = (await to.held(HOME, ORIGIN)).gens[0]!.head!;
  assert.equal(got.transcriptManifest, enc.rootHash);
  assert.equal(got.transcriptFiles, undefined);
  const old = new OldKeeper(tmp("w32-wire-ho-old"));
  assert.equal(await handOver(from, old, HOME, ORIGIN), true);
  const inline = (await old.held(HOME, ORIGIN)).gens[0]!.head!;
  assert.equal(inline.transcriptManifest, undefined);
  assert.deepEqual(inline.transcriptFiles, tf);
});

test("a leaf read once is taken again only from the same copy's file as it was: another copy's of the same length, or one rewritten in place, is read and refused", async () => {
  const keeper = new FolderPlace(tmp("w32-wire-poison"));
  const tf = chunks();
  const enc = encodeTranscriptManifest(tf);
  const other = sid("b");
  const headOf = (origin: string, to: number): Buffer => {
    const batches: string[] = [];
    for (let i = 1; i <= to; i++) batches.push(batchOf(i));
    return Buffer.from(JSON.stringify({
      v: VERSION, origin, workspace: HOME, gen: GEN, name: "laptop", dataDir: "/tmp/a", made: 1000 + to, to, batches, files: {}, chats: 1,
      messages: 1, bytes: 1, runs: [{ run: "11111111", from: 1 }], transcriptManifest: enc.rootHash,
    }));
  };
  for (const origin of [ORIGIN, other]) {
    await keeper.put(HOME, origin, GEN, "batch", batchOf(1), Buffer.from("batch"));
    await keeper.put(HOME, origin, GEN, "batch", batchOf(2), Buffer.from("batch"));
    await keeper.putFile(HOME, origin, enc.rootHash, enc.rootBytes);
    for (const [lh, { bytes }] of enc.leaves) await keeper.putFile(HOME, origin, lh, bytes);
  }
  await keeper.put(HOME, ORIGIN, GEN, "head", "head.json", headOf(ORIGIN, 1));
  // (another copy's file of that leaf, of the same length and other bytes: read there, refused)
  const [lh0, { bytes: lb0 }] = [...enc.leaves][0]!;
  const tampered = Buffer.from(lb0);
  tampered[tampered.length - 3] = tampered[tampered.length - 3] === 0x31 ? 0x32 : 0x31;
  writeFileSync(join(keeper.dir(HOME, other), "files", lh0), tampered);
  await assert.rejects(() => keeper.put(HOME, other, GEN, "head", "head.json", headOf(other, 1)), /could not be resolved|hash mismatch/);
  // (the same copy's leaf rewritten in place, same length, a later time: read again, refused)
  const path = join(keeper.dir(HOME, ORIGIN), "files", lh0);
  writeFileSync(path, tampered);
  const later = new Date(Date.now() + 60_000);
  utimesSync(path, later, later);
  await assert.rejects(() => keeper.put(HOME, ORIGIN, GEN, "head", "head.json", headOf(ORIGIN, 2)), /could not be resolved|hash mismatch/);
});

test("a head carrying both a manifest and inline transcriptFiles keeps their union: read back by the exporter, and sent inline to a keeper from before", async () => {
  const replica = join(tmp("w32-wire-dual"), "replica");
  const tf = chunks();
  const own = ownCopy(replica, tf, 1);
  const extra = { [hex64("ab", 7)]: 4242 };
  const dual: Head = { ...own.head, transcriptFiles: extra };
  // (the exporter's reading of such a head.json: expandHead)
  const genDir = join(replica, "own", HOME, GEN);
  mkdirSync(genDir, { recursive: true });
  const expanded = expandHead(genDir, dual);
  assert.equal(expanded.transcriptManifest, undefined);
  assert.deepEqual(expanded.transcriptFiles, { ...tf, ...extra });
  assert.deepEqual(Object.keys(expanded.transcriptFiles!), Object.keys({ ...tf, ...extra }).sort(), "in their order");
  // (loaded here by its root: the manifest's alone, kept so; the inline ones are added where the head is used)
  assert.deepEqual(await loadLocalTranscriptFiles(replica, dual), tf);
  // (to a keeper from before: inline, the union, whatever the loader gives)
  const keeper = new OldKeeper(tmp("w32-wire-dual-old"));
  await level(keeper, HOME, { ...own, head: dual, loadTranscriptFiles: async () => tf }, null, { includeTranscripts: false });
  assert.deepEqual((await keeper.held(HOME, ORIGIN)).gens[0]!.head!.transcriptFiles, { ...tf, ...extra });
});

test("one root, other inline chunks beside it: each head to a keeper from before carries that head's union, never the last one's", async () => {
  const replica = join(tmp("w32-wire-dual-twice"), "replica");
  const tf = chunks();
  const own = ownCopy(replica, tf, 1);
  const b = { [hex64("ab", 1)]: 11 };
  const c = { [hex64("cd", 2)]: 22 };
  const keeper = new OldKeeper(tmp("w32-wire-dual-twice-old"));
  const sent: Head[] = [];
  const r1 = await level(keeper, HOME, { ...own, head: { ...own.head, transcriptFiles: b } }, null, { includeTranscripts: false });
  sent.push((await keeper.held(HOME, ORIGIN)).gens[0]!.head!);
  const own2 = ownCopy(replica, tf, 2);
  await level(keeper, HOME, { ...own2, head: { ...own2.head, transcriptFiles: c } }, (r1 as { known: Known }).known, { includeTranscripts: false });
  sent.push((await keeper.held(HOME, ORIGIN)).gens[0]!.head!);
  assert.equal(own2.head.transcriptManifest, own.head.transcriptManifest, "the same root");
  assert.deepEqual(sent[0]!.transcriptFiles, { ...tf, ...b });
  assert.deepEqual(sent[1]!.transcriptFiles, { ...tf, ...c }, "the second head's union: no B, C there");
});

test("with transcripts: one root, another inline chunk beside it the second time, that chunk is sent too", async () => {
  const replica = join(tmp("w32-wire-dual-tr"), "replica");
  const tf = chunks();
  const src = join(replica, "src");
  mkdirSync(src, { recursive: true });
  const body = (h: string) => Buffer.from(`chunk ${h}`);
  const hashOf = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const real: Record<string, number> = {};
  for (const h of Object.keys(tf)) {
    const b = body(h);
    const name = hashOf(b);
    writeFileSync(join(src, name), b);
    real[name] = b.length;
  }
  const own = ownCopy(replica, real, 1);
  const extraB = body("b");
  const extraC = body("c");
  for (const b of [extraB, extraC]) writeFileSync(join(src, hashOf(b)), b);
  const sources = async (hs: string[]) => new Map(hs.map((h) => [h, join(src, h)]));
  const keeper = new FolderPlace(tmp("w32-wire-dual-tr-keeper"));
  const r1 = await level(keeper, HOME, { ...own, sources, head: { ...own.head, transcriptFiles: { [hashOf(extraB)]: extraB.length } } }, null, { includeTranscripts: true });
  const own2 = ownCopy(replica, real, 2);
  const r2 = await level(keeper, HOME, { ...own2, sources, head: { ...own2.head, transcriptFiles: { [hashOf(extraC)]: extraC.length } } }, (r1 as { known: Known }).known, { includeTranscripts: true });
  assert.equal((r2 as { missing: number }).missing, 0);
  assert.notEqual(await keeper.pathOf(HOME, ORIGIN, null, hashOf(extraC)), null, "the second head's inline chunk is sent");
});

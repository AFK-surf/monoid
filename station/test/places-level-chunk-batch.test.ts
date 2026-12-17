// level() asks the exporter for transcript chunks a few at a time, so its bounded chunk cache never makes them all again
// on disk at once, puts the partial head before the first transcript it sends, and asks again for a chunk the cache
// evicted between its naming and its reading.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Head } from "../src/replica/format.ts";
import { CHUNK_SOURCE_BATCH, LOCAL_SOURCE_BATCH, type Levelled, type Place, level, nothingHeld } from "../src/replica/places.ts";

const missingOf = (done: Levelled): number => {
  if (done.behind) throw new Error("behind");
  return done.missing;
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const HOME = "home";
const origin = "a".repeat(64);
const gen = "1000-aaaaaaaa";

const chunks = Array.from({ length: 20 }, (_, i) => Buffer.from(`transcript chunk number ${i}`));
const attachments = Array.from({ length: 3 }, (_, i) => Buffer.from(`attachment number ${i}`));
const bytesOf = new Map([...chunks, ...attachments].map((b) => [digest(b), b]));
const chunkHashes = chunks.map(digest);
// Chunks 0..9 are attachments too (the chat's own files that a transcript also names).
const shared = chunkHashes.slice(0, 10);
const local = attachments.map(digest);

const head = (transcriptFiles: Record<string, number>): Head => ({
  v: 1, origin, workspace: HOME, gen, name: "n", dataDir: "/d", made: 1000, to: 1, batches: [],
  files: Object.fromEntries([...local, ...shared].map((h) => [h, bytesOf.get(h)!.length])),
  transcriptFiles, chats: 1, messages: 1, bytes: 0, runs: [{ run: "12345678", from: 1 }],
});

/// An exporter whose chunk cache holds only what it was asked for last: the rest is evicted as it is asked again,
/// as `chunk_cache.pion` keeps the asked-for chunks and evicts past its budget.
async function exporter(dir: string, opts: { absent?: Set<string>; evictOnce?: Set<string> } = {}) {
  const asks: string[][] = [];
  let peak = 0;
  const cached = new Set<string>();
  const evicted = new Set<string>();
  return {
    asks,
    peak: () => peak,
    async sources(hashes: string[]): Promise<Map<string, string>> {
      asks.push([...hashes]);
      const out = new Map<string, string>();
      for (const h of [...cached]) {
        if (!hashes.includes(h)) {
          await rm(join(dir, h), { force: true });
          cached.delete(h);
        }
      }
      for (const h of hashes) {
        if (opts.absent?.has(h)) continue;
        const path = join(dir, h);
        if (chunkHashes.includes(h)) {
          await writeFile(path, bytesOf.get(h)!);
          cached.add(h);
        } else {
          await writeFile(path, bytesOf.get(h)!);
        }
        out.set(h, path);
      }
      peak = Math.max(peak, (await readdir(dir)).filter((n) => chunkHashes.includes(n)).length);
      // (the cache evicts it again before it is read, once)
      for (const h of hashes) {
        if (opts.evictOnce?.has(h) && !evicted.has(h) && hashes.length > 1) {
          evicted.add(h);
          await unlink(join(dir, h));
          cached.delete(h);
        }
      }
      return out;
    },
  };
}

function place() {
  const events: string[] = [];
  const held = new Map<string, Buffer>();
  const p: Place = {
    async held() { return nothingHeld(); },
    async put(_ws, _o, _g, kind, _name, bytes) {
      if (kind === "head") events.push(JSON.parse(bytes.toString()).partial === true ? "partial-head" : "head");
    },
    async putFile(_ws, _o, hash, source) {
      const bytes = typeof source === "string" ? await readFile(source) : source;
      assert.equal(digest(bytes), hash);
      held.set(hash, bytes);
      events.push(chunkHashes.includes(hash) && !shared.includes(hash) ? "transcript" : "file");
    },
    async drop() {},
  };
  return { p, events, held };
}

const allTf = Object.fromEntries(chunks.map((c) => [digest(c), c.length]));

test("level() asks for transcript chunks CHUNK_SOURCE_BATCH at a time and puts the partial head before the first", async () => {
  const dir = await mkdtemp(join(tmpdir(), "level-batch-"));
  try {
    const ex = await exporter(dir);
    const { p, events, held } = place();
    const partials: [number, number][] = [];
    const done = await level(p, HOME, { head: head(allTf), batch: async () => Buffer.alloc(0), sources: (hs) => ex.sources(hs) }, null, {
      includeTranscripts: true,
      onPartial: (to, lacking) => partials.push([to, lacking]),
    });
    assert.equal(missingOf(done), 0);
    assert.equal(held.size, 23, "every attachment and chunk is sent");
    for (const ask of ex.asks) {
      const chunked = ask.filter((h) => chunkHashes.includes(h));
      assert.ok(chunked.length <= CHUNK_SOURCE_BATCH, `asked ${chunked.length} chunks at once`);
    }
    assert.ok(ex.peak() <= CHUNK_SOURCE_BATCH, `the chunk cache held ${ex.peak()} chunks at once`);
    const firstTranscript = events.indexOf("transcript");
    assert.ok(firstTranscript > 0);
    assert.deepEqual(events.slice(0, firstTranscript).filter((e) => e !== "file"), ["partial-head"]);
    assert.equal(events.at(-1), "head");
    assert.deepEqual(partials, [[1, 10]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("level() puts no partial head when no lacking transcript has a source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "level-batch-"));
  try {
    const ex = await exporter(dir, { absent: new Set(chunkHashes.slice(10)) });
    const { p, events } = place();
    const partials: [number, number][] = [];
    const done = await level(p, HOME, { head: head(allTf), batch: async () => Buffer.alloc(0), sources: (hs) => ex.sources(hs) }, null, {
      includeTranscripts: true,
      onPartial: (to, lacking) => partials.push([to, lacking]),
    });
    assert.equal(missingOf(done), 10);
    assert.equal(events.includes("partial-head"), false);
    assert.deepEqual(partials, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("level() counts only transcripts still to send when the first batches have none", async () => {
  const dir = await mkdtemp(join(tmpdir(), "level-batch-"));
  try {
    // The first transcript-only batch (chunks 10..17) has none but chunk 17: the partial head comes before chunk 17.
    const ex = await exporter(dir, { absent: new Set(chunkHashes.slice(10, 17)) });
    const { p } = place();
    const partials: [number, number][] = [];
    const done = await level(p, HOME, { head: head(allTf), batch: async () => Buffer.alloc(0), sources: (hs) => ex.sources(hs) }, null, {
      includeTranscripts: true,
      onPartial: (to, lacking) => partials.push([to, lacking]),
    });
    assert.equal(missingOf(done), 7);
    assert.deepEqual(partials, [[1, 3]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("level() asks again for a chunk the cache evicted after naming it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "level-batch-"));
  try {
    const evictOnce = new Set([chunkHashes[3]!, chunkHashes[12]!]);
    const ex = await exporter(dir, { evictOnce });
    const { p, held } = place();
    const done = await level(p, HOME, { head: head(allTf), batch: async () => Buffer.alloc(0), sources: (hs) => ex.sources(hs) }, null, {
      includeTranscripts: true,
    });
    assert.equal(missingOf(done), 0);
    assert.equal(held.size, 23);
    for (const h of evictOnce) assert.ok(ex.asks.some((a) => a.length === 1 && a[0] === h), "asked again alone");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("level() without transcripts asks for attachments that are chunks too a batch at a time and asks again for one evicted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "level-batch-"));
  try {
    const evictOnce = new Set([shared[2]!]);
    const ex = await exporter(dir, { evictOnce });
    const { p, events, held } = place();
    const done = await level(p, HOME, { head: head(allTf), batch: async () => Buffer.alloc(0), sources: (hs) => ex.sources(hs) }, null, {
      includeTranscripts: false,
    });
    assert.equal(missingOf(done), 0);
    assert.equal(held.size, local.length + shared.length, "the chat's files alone");
    assert.equal(events.includes("transcript"), false, "no transcript-only chunk sent");
    for (const ask of ex.asks) {
      const chunked = ask.filter((h) => chunkHashes.includes(h));
      assert.ok(chunked.length <= CHUNK_SOURCE_BATCH, `asked ${chunked.length} chunks at once`);
    }
    assert.ok(ex.peak() <= CHUNK_SOURCE_BATCH, `the chunk cache held ${ex.peak()} chunks at once`);
    assert.ok(ex.asks.some((a) => a.length === 1 && a[0] === shared[2]), "asked again alone");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("level() without transcripts counts an attachment that is a chunk, gone again when asked again, as missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "level-batch-"));
  try {
    const gone = shared[4]!;
    const ex = await exporter(dir, { evictOnce: new Set([gone]) });
    const { p, held } = place();
    const done = await level(p, HOME, {
      head: head(allTf),
      batch: async () => Buffer.alloc(0),
      sources: async (hs) => {
        const found = await ex.sources(hs);
        if (hs.length === 1 && hs[0] === gone) found.delete(gone);
        return found;
      },
    }, null, { includeTranscripts: false });
    assert.equal(missingOf(done), 1);
    assert.equal(held.has(gone), false);
    assert.equal(held.size, local.length + shared.length - 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("level() asks for local attachments LOCAL_SOURCE_BATCH at a time and sends them all", async () => {
  const dir = await mkdtemp(join(tmpdir(), "level-local-"));
  try {
    const files = Array.from({ length: 70 }, (_, i) => Buffer.from(`local attachment number ${i}`));
    const byHash = new Map(files.map((f) => [digest(f), f]));
    const h: Head = { ...head({}), files: Object.fromEntries(files.map((f) => [digest(f), f.length])) };
    const asked: number[] = [];
    const sources = async (hashes: string[]) => {
      asked.push(hashes.length);
      for (const x of hashes) await writeFile(join(dir, x), byHash.get(x)!);
      return new Map(hashes.map((x) => [x, join(dir, x)]));
    };
    const { p, held } = place();
    const done = await level(p, HOME, { head: h, batch: async () => Buffer.alloc(0), sources }, null, { includeTranscripts: true });
    assert.equal(missingOf(done), 0);
    assert.deepEqual(asked, [LOCAL_SOURCE_BATCH, LOCAL_SOURCE_BATCH, 70 - 2 * LOCAL_SOURCE_BATCH]);
    assert.ok(asked.every((n) => n > 0 && n <= LOCAL_SOURCE_BATCH), `batches of at most ${LOCAL_SOURCE_BATCH}: ${asked}`);
    assert.equal(asked.reduce((a, b) => a + b, 0), 70);
    assert.equal(held.size, 70, "every attachment reaches the place");
    for (const f of files) assert.deepEqual(held.get(digest(f)), f);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

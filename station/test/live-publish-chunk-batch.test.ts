// Live asks the exporter for pending transcript chunks a few at a time, and makes a staged small chunk again when the
// exporter's chunk cache evicted its file before the bundle commit read it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Catalog } from "../src/replica/catalog.ts";
import type { CatalogAccess } from "../src/replica/catalog-access.ts";
import type { Head } from "../src/replica/format.ts";
import { CHUNK_SOURCE_BATCH, LOCAL_SOURCE_BATCH, levelLive } from "../src/replica/live-publish.ts";
import { liveRestore } from "../src/replica/live-restore.ts";
import { readStreamBounded } from "../src/replica/manifest.ts";
import { S3HttpError, S3Place } from "../src/replica/s3.ts";
import { openVerifiedFile } from "../src/replica/verified-file.ts";
import type { FencePin } from "../src/replica/s3-fence.ts";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const origin = "a".repeat(64);
const ws = "workspace";
const gen = "abc-01234567";
const batch = "0000000001-0000000002-8da28525.ndjson.zst";
const chunks = Array.from({ length: 20 }, (_, i) => Buffer.from(`transcript chunk number ${i}`));
const head: Head = {
  v: 1, workspace: ws, gen, origin, name: "source", made: 123, to: 2, dataDir: "/example", runs: [{ from: 1, run: "run" }],
  files: {}, transcriptFiles: Object.fromEntries(chunks.map((c) => [digest(c), c.length])),
  batches: [batch], chats: 1, messages: 2, bytes: 50,
};

function bucket() {
  const place = new S3Place({
    id: "backup", name: "backup", endpoint: "https://example.com", region: "test", bucket: "example",
    prefix: "b: backup", forcePathStyle: true, accessKeyId: "test", secretAccessKey: "test",
    encryptionKey: "12".repeat(32), includeTranscripts: true,
  });
  const { client } = place;
  const objects = new Map<string, Buffer>();
  let pin: FencePin | null = null;
  const access = (): CatalogAccess => ({
    owner: origin, formerly: false, pin, check() {}, async save(p) { pin = p; }, replay() { return { async observe() {}, submit() {} }; },
  });
  const get = (key: string) => {
    const bytes = objects.get(key);
    if (!bytes) throw new S3HttpError(404, "missing");
    return bytes;
  };
  client.headObject = async (key) => objects.has(key) ? { size: get(key).length } : null;
  client.listPrefix = async (prefix) => [...objects.keys()].filter((k) => k.startsWith(prefix));
  client.putObject = async (key, bytes) => { objects.set(key, bytes); };
  client.putStream = async (key, stream) => client.putObject(key, await readStreamBounded(stream, 4 << 20));
  client.getObject = async (key) => get(key);
  client.getObjectStream = async (key) => {
    const bytes = get(key);
    return (async function* () { yield bytes; })();
  };
  client.getVersioned = async (key) => ({ body: get(key), etag: digest(get(key)) });
  client.putConditional = async (key, bytes, tag) => {
    if ((objects.has(key) ? digest(get(key)) : null) !== tag) throw new S3HttpError(412, "conflict");
    await client.putObject(key, bytes);
    return digest(bytes);
  };
  client.getRange = async (key, offset, length) => {
    const bytes = get(key);
    const at = offset ?? bytes.length - length;
    return { body: bytes.subarray(at, at + length), total: bytes.length, etag: digest(bytes) };
  };
  client.deleteObjects = async (keys) => {
    for (const k of keys) objects.delete(k);
    return { deleted: [...keys], errors: [] };
  };
  return { place, client, objects, open: () => Catalog.open(client, ws, origin, access()) };
}

async function readBack(place: S3Place) {
  const restore = await liveRestore(place, ws, origin, gen);
  for (const c of chunks) assert.deepEqual(await readStreamBounded(await restore.stream(null, digest(c)), 100), c);
}

test("Live asks for pending transcript chunks a batch at a time and uploads them all", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-batch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { place, client, open } = bucket();
  const byHash = new Map(chunks.map((c) => [digest(c), c]));
  const asked: number[] = [];
  const sources = async (hashes: string[]) => {
    asked.push(hashes.length);
    for (const h of hashes) await writeFile(join(dir, h), byHash.get(h)!);
    return new Map(hashes.map((h) => [h, join(dir, h)]));
  };
  let completed = 0;
  const result = await levelLive(client, { head, batch: async () => Buffer.from("log"), sources }, open, false, () => {}, null, 0,
    async () => { completed++; });
  assert.equal(result.behind, false);
  assert.equal(result.missing, 0);
  assert.equal(completed, 1);
  assert.ok(asked.every((n) => n > 0 && n <= CHUNK_SOURCE_BATCH), `batches of at most ${CHUNK_SOURCE_BATCH}: ${asked}`);
  assert.equal(asked.reduce((a, b) => a + b, 0), 20);
  await readBack(place);
});

test("Live asks for local attachments a batch at a time and uploads them all", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-local-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { place, client, open } = bucket();
  const files = Array.from({ length: 70 }, (_, i) => Buffer.from(`local attachment number ${i}`));
  const byHash = new Map(files.map((f) => [digest(f), f]));
  const h: Head = { ...head, files: Object.fromEntries(files.map((f) => [digest(f), f.length])), transcriptFiles: {} };
  const asked: number[] = [];
  const sources = async (hashes: string[]) => {
    asked.push(hashes.length);
    for (const x of hashes) await writeFile(join(dir, x), byHash.get(x)!);
    return new Map(hashes.map((x) => [x, join(dir, x)]));
  };
  const result = await levelLive(client, { head: h, batch: async () => Buffer.from("log"), sources }, open, false, () => {});
  assert.equal(result.behind, false);
  assert.equal(result.missing, 0);
  assert.deepEqual(asked, [LOCAL_SOURCE_BATCH, LOCAL_SOURCE_BATCH, 70 - 2 * LOCAL_SOURCE_BATCH]);
  assert.ok(asked.every((n) => n > 0 && n <= LOCAL_SOURCE_BATCH), `batches of at most ${LOCAL_SOURCE_BATCH}: ${asked}`);
  assert.equal(asked.reduce((a, b) => a + b, 0), 70);
  const restore = await liveRestore(place, ws, origin, gen);
  for (const f of files) assert.deepEqual(await readStreamBounded(await restore.stream(null, digest(f)), 100), f);
});

test("Live makes a staged small chunk again when the chunk cache evicted it before the bundle commit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-evict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { place, client, open } = bucket();
  const byHash = new Map(chunks.map((c) => [digest(c), c]));
  let written: string[] = [];
  let remade = 0;
  const sources = async (hashes: string[]) => {
    if (hashes.length === 1) remade++;
    else {
      // (a new batch evicts every chunk file written for those before, as a full cache would)
      for (const path of written) await unlink(path);
      written = [];
    }
    for (const h of hashes) {
      await writeFile(join(dir, h), byHash.get(h)!);
      written.push(join(dir, h));
    }
    return new Map(hashes.map((h) => [h, join(dir, h)]));
  };
  const result = await levelLive(client, { head, batch: async () => Buffer.from("log"), sources }, open, false, () => {});
  assert.equal(result.behind, false);
  assert.equal(result.missing, 0);
  assert.equal(remade, 16, "each chunk of the evicted batches made again once");
  await readBack(place);
});

test("Live asks again for a large chunk whose file the chunk cache evicted before it was read", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-large-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { place, client, open } = bucket();
  const large = [1, 2, 3].map((n) => Buffer.alloc(600 << 10, n));
  const byHash = new Map(large.map((c) => [digest(c), c]));
  const h: Head = { ...head, transcriptFiles: Object.fromEntries(large.map((c) => [digest(c), c.length])) };
  let remade = 0;
  const sources = async (hashes: string[]) => {
    // (a batch's files are gone before they are read; asked for one by one they are made again)
    if (hashes.length === 1) {
      remade++;
      await writeFile(join(dir, hashes[0]!), byHash.get(hashes[0]!)!);
    }
    return new Map(hashes.map((x) => [x, join(dir, x)]));
  };
  const result = await levelLive(client, { head: h, batch: async () => Buffer.from("log"), sources }, open, false, () => {});
  assert.equal(result.behind, false);
  assert.equal(result.missing, 0);
  assert.equal(remade, 3);
  const restore = await liveRestore(place, ws, origin, gen);
  for (const c of large) assert.deepEqual(await readStreamBounded(await restore.stream(null, digest(c)), 1 << 20), c);
});

test("Live asks for attachments that are also transcript chunks a batch at a time and makes evicted ones again", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-shared-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { place, client, open } = bucket();
  const byHash = new Map(chunks.map((c) => [digest(c), c]));
  const sizes = Object.fromEntries(chunks.map((c) => [digest(c), c.length]));
  const h: Head = { ...head, files: sizes, transcriptFiles: sizes };
  const asked: number[] = [];
  let written: string[] = [];
  let remade = 0;
  const sources = async (hashes: string[]) => {
    asked.push(hashes.length);
    if (hashes.length === 1) remade++;
    else {
      // (a new batch evicts every chunk file written for those before, as a full cache would)
      for (const path of written) await unlink(path);
      written = [];
    }
    for (const x of hashes) {
      await writeFile(join(dir, x), byHash.get(x)!);
      written.push(join(dir, x));
    }
    return new Map(hashes.map((x) => [x, join(dir, x)]));
  };
  const result = await levelLive(client, { head: h, batch: async () => Buffer.from("log"), sources }, open, false, () => {});
  assert.equal(result.behind, false);
  assert.equal(result.missing, 0);
  assert.ok(asked.every((n) => n > 0 && n <= CHUNK_SOURCE_BATCH), `batches of at most ${CHUNK_SOURCE_BATCH}: ${asked}`);
  assert.equal(remade, 16, "each shared file of the evicted batches made again once");
  await readBack(place);
});

test("a verified file says the bytes it read and streams them after its path is gone", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-verified-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const bytes of [Buffer.from("small chunk"), Buffer.alloc(3 << 20, 7)]) {
    const path = join(dir, digest(bytes));
    await writeFile(path, bytes);
    const file = await openVerifiedFile(path, digest(bytes));
    await unlink(path);
    assert.equal(file.size, bytes.length);
    const read: Buffer[] = [];
    for await (const piece of file.stream()) read.push(piece);
    assert.deepEqual(Buffer.concat(read), bytes);
  }
});

test("Live refuses a large chunk whose bytes are not the length the head says", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-length-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, open } = bucket();
  const large = Buffer.alloc(600 << 10, 9);
  await writeFile(join(dir, digest(large)), large);
  const h: Head = { ...head, transcriptFiles: { [digest(large)]: large.length + 1 } };
  const sources = async (hashes: string[]) => new Map(hashes.map((x) => [x, join(dir, x)]));
  await assert.rejects(levelLive(client, { head: h, batch: async () => Buffer.from("log"), sources }, open, false, () => {}),
    /Missing local transcript chunk/);
});

test("Live refuses an attachment kept from before that the transcript files name at another length", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-kept-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, open } = bucket();
  const file = Buffer.alloc(100, 3);
  await writeFile(join(dir, digest(file)), file);
  const sources = async (hashes: string[]) => new Map(hashes.map((x) => [x, join(dir, x)]));
  const first: Head = { ...head, files: { [digest(file)]: 100 }, transcriptFiles: {} };
  const ok = await levelLive(client, { head: first, batch: async () => Buffer.from("log"), sources }, open, false, () => {});
  assert.equal(ok.behind, false);
  const next: Head = { ...first, to: 3, messages: 3, transcriptFiles: { [digest(file)]: 101 } };
  await assert.rejects(levelLive(client, { head: next, batch: async () => Buffer.from("log"), sources }, open, false, () => {}),
    /Missing local transcript chunk/);
});

test("light S3 retirement preserves live originals across generations and drops missing CAS metadata", async t => {
  const dir = await mkdtemp(join(tmpdir(), "live-light-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { place, client, open, objects } = bucket();
  const bytes = Buffer.alloc(524288, 23);
  const hash = digest(bytes);
  const path = join(dir, hash);
  await writeFile(path, bytes);
  const h = { ...head, files: { [hash]: bytes.length }, transcriptFiles: {} };
  const publish = (h: Head, retire: boolean) => levelLive(client, {
    head: h, batch: async () => Buffer.from("log"),
    sources: async () => new Map([[hash, path]]),
  }, open, retire, () => {});
  await publish(h, false);
  const cas = [...objects.keys()].find(k => k.includes("/objects/cas/"))!;
  assert.ok(cas);
  client.target.includeAttachments = false;
  const next = { ...h, gen: "abd-01234567", made: h.made + 1 };
  await publish(next, true);
  assert.equal(await (await open()).get("h:" + gen), "-");
  const meta = async () => (await liveRestore(place, ws, origin, next.gen)).held.gens[0]!.head?.fileMeta?.[hash];
  assert.ok(await meta());
  objects.delete(cas);
  await publish({ ...next, made: next.made + 1 }, true);
  assert.equal(await meta(), undefined);
});

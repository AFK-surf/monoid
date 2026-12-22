// One writer of a fence at a time in this process (catalog-access.ts `withCatalogWriteLock`), a reader's one reopen past a
// root a commit deleted (catalog.ts `Catalog.open`), and no seal of a workspace this station left. Pion:
// pion/station-host/host_upkeep/src/catalog_write_lock_test.pion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { catalogWriteLocksHeld, withCatalogWriteLock } from "../src/replica/catalog-access.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { S3Client, S3HttpError } from "../src/replica/s3.ts";
import type { FencePin } from "../src/replica/s3-fence.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const origin = "a".repeat(64);
const target = {
  id: "target", name: "archive", bucket: "examples", endpoint: "https://s3.example.com", region: "auto", prefix: "backup",
  includeTranscripts: true, encryptionKey: "33".repeat(32), accessKeyId: "example", secretAccessKey: "example", forcePathStyle: true,
};

class Bucket extends S3Client {
  objects = new Map<string, Buffer>();
  /// Each S3 error status answered (a 404 of a catalog page, a 412 of the fence).
  failures: number[] = [];
  fenceReads = 0;
  /// Answers the next fence read (one read just before a writer committed).
  stale: Buffer | undefined;
  /// Awaited before each upload (a writer's upload in progress while another runs).
  beforePut?: (key: string) => Promise<void>;
  constructor() { super(target); }
  #fail(status: number, what: string): never {
    this.failures.push(status);
    throw new S3HttpError(status, what);
  }
  override async getObject(k: string) {
    const o = this.objects.get(k);
    if (!o) this.#fail(404, "missing " + k);
    return o;
  }
  override async getVersioned(k: string) {
    let body: Buffer;
    if (k.endsWith("/fence.enc")) {
      this.fenceReads++;
      body = this.stale ?? await this.getObject(k);
      this.stale = undefined;
    } else body = await this.getObject(k);
    return { body, etag: sha(body) };
  }
  override async getRange(k: string, offset: number | null, n: number) {
    const b = await this.getObject(k);
    const start = offset ?? b.length - n;
    return { body: b.subarray(start, start + n), total: b.length, etag: sha(b) };
  }
  override async putObject(k: string, b: Buffer) {
    await this.beforePut?.(k);
    this.objects.set(k, b);
  }
  override async putConditional(k: string, b: Buffer, etag: string | null) {
    const old = this.objects.get(k);
    if ((old ? sha(old) : null) !== etag) this.#fail(412, "conflict");
    this.objects.set(k, b);
    return sha(b);
  }
  override async listPrefix(p: string) { return [...this.objects.keys()].filter((k) => k.startsWith(p)); }
  override async deleteObjects(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
    return { deleted: keys, errors: [] };
  }
  fenceKey() { return [...this.objects.keys()].find((k) => k.endsWith("/fence.enc"))!; }
}

/// A station's writers of one fence, sharing its pin as the store would.
function station(bucket = new Bucket()) {
  let pin: FencePin | null = null;
  const open = () => Catalog.open(bucket, "workspace", origin, {
    owner: origin, formerly: false, pin, check() {},
    replay() { return { async observe() {}, submit() {} }; }, async save(next) { pin = next; },
  });
  const write = async (n: number, between = async () => {}) => {
    const cat = await open();
    await between();
    const b = Buffer.from("stored " + n);
    await cat.stageSmall(sha(b), b.length, "conversation", async () => b);
    await cat.commit([]);
    return cat;
  };
  return { bucket, open, write };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("two writers of one fence without the lock: the later one loses its page or its fence", async () => {
  // (what the lock prevents: Copies and CloudArchive in one process, each opening before the other committed)
  const { bucket, write } = station();
  await write(0);
  // (a first claim probes the bucket's conditional writes: 404s and 412s of its own)
  bucket.failures = [];
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const second = write(2, () => opened);
  await tick();
  await write(1);
  release();
  await assert.rejects(second, (e: unknown) => e instanceof S3HttpError && (e.status === 404 || e.status === 412));
  assert.ok(bucket.failures.some((s) => s === 404 || s === 412));
});

test("two writers of one fence under the lock: one after the other, no missing page and no lost fence", async () => {
  const { bucket, write } = station();
  await write(0);
  // (a first claim probes the bucket's conditional writes: 404s and 412s of its own)
  bucket.failures = [];
  const order: string[] = [];
  let gate!: () => void;
  const held = new Promise<void>((resolve) => { gate = resolve; });
  const run = (n: number) => withCatalogWriteLock(target, "workspace", origin, async () => {
    order.push("open " + n);
    const cat = await write(n, n === 1 ? () => held : async () => {});
    order.push("commit " + n);
    return cat.revision;
  });
  const first = run(1);
  const second = run(2);
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(order, ["open 1"], "the second writer waits while the first has not committed");
  gate();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(order, ["open 1", "commit 1", "open 2", "commit 2"]);
  assert.ok(b > a);
  assert.deepEqual(bucket.failures, []);
  assert.equal(catalogWriteLocksHeld(), 0);
});

test("the lock: other fences go at once, waiters in order, a stopped waiter leaves the queue", async () => {
  let release!: () => void;
  const held = withCatalogWriteLock(target, "w", origin, () => new Promise<void>((resolve) => { release = resolve; }));
  await tick();
  // (another workspace, origin or target is another fence)
  assert.equal(await withCatalogWriteLock(target, "w2", origin, async () => 1), 1);
  assert.equal(await withCatalogWriteLock(target, "w", "b".repeat(64), async () => 2), 2);
  assert.equal(await withCatalogWriteLock({ ...target, bucket: "other" }, "w", origin, async () => 3), 3);
  const order: string[] = [];
  const stop = new AbortController();
  const stopped = withCatalogWriteLock(target, "w", origin, async () => { order.push("stopped"); }, stop.signal);
  const next = withCatalogWriteLock(target, "w", origin, async () => { order.push("next"); });
  const last = withCatalogWriteLock(target, "w", origin, async () => { order.push("last"); });
  await tick();
  stop.abort();
  await assert.rejects(stopped, /Backup catalog wait cancelled/);
  assert.deepEqual(order, [], "nobody runs while the fence is held");
  release();
  await Promise.all([held, next, last]);
  assert.deepEqual(order, ["next", "last"]);
  assert.equal(catalogWriteLocksHeld(), 0);
  // (a stop holds back no writer that finds the fence free: a deletion drained as the station stops)
  assert.equal(await withCatalogWriteLock(target, "w", origin, async () => 5, stop.signal), 5);
  // (a writer that throws lets the next in)
  await assert.rejects(withCatalogWriteLock(target, "w", origin, async () => { throw new Error("upload failed"); }), /upload failed/);
  assert.equal(await withCatalogWriteLock(target, "w", origin, async () => 4), 4);
  assert.equal(catalogWriteLocksHeld(), 0);
});

test("a reader whose root a newer commit deleted reads the newer revision, once", async () => {
  const { bucket, write } = station();
  const first = await write(1);
  const old = bucket.objects.get(bucket.fenceKey())!;
  const second = await write(2);
  assert.ok(second.committedHash && second.committedHash !== first.committedHash);
  bucket.stale = old;
  bucket.fenceReads = 0;
  bucket.failures = [];
  const read = await Catalog.open(bucket, "workspace", origin, null);
  assert.equal(read.revisionHash, second.committedHash, "the newer revision");
  assert.deepEqual(bucket.failures, [404], "the old root was gone");
  assert.equal(bucket.fenceReads, 2, "one more fence read");
});

test("a reader's missing root at the same revision stays missing, and a writer never reopens", async () => {
  const { bucket, write, open } = station();
  const cat = await write(1);
  const root = [...bucket.objects.keys()].filter((k) => k.includes("/idx/"));
  for (const k of root) bucket.objects.delete(k);
  bucket.fenceReads = 0;
  await assert.rejects(Catalog.open(bucket, "workspace", origin, null), (e: unknown) => e instanceof S3HttpError && e.status === 404);
  assert.equal(bucket.fenceReads, 2, "read again once, no more");
  bucket.fenceReads = 0;
  await assert.rejects(open(), (e: unknown) => e instanceof S3HttpError && e.status === 404);
  assert.equal(bucket.fenceReads, 1, "a writer reads the fence once");
  assert.ok(cat.revision > 0);
});

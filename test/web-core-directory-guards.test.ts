import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { pionDirectory } from "../web/src/core/pion-directory.ts";
import type { PionMemory } from "../web/src/core/pion-host.ts";
import type { WebStorage } from "../web/src/core/web-idb.ts";

const encoder = new TextEncoder();

interface FakeMemOptions {
  suspending?: boolean;
  failAlloc?: () => Error | null;
  failWriteView?: (ptr: bigint, len: bigint) => Error | null;
}

function makeFakeMemory(opts: FakeMemOptions = {}) {
  const buf = new ArrayBuffer(4096);
  let nextPtr = 64n;
  const allocated = new Set<bigint>();
  const freed: bigint[] = [];

  const mem: PionMemory = {
    suspending: opts.suspending ?? false,
    view(ptr: bigint, len: bigint) {
      if (ptr < 0n || len < 0n || (ptr === 0n && len !== 0n) || ptr + len > BigInt(buf.byteLength)) {
        throw new RangeError("Invalid Pion core memory range");
      }
      const writeErr = opts.failWriteView?.(ptr, len);
      if (writeErr) throw writeErr;
      return new Uint8Array(buf, Number(ptr), Number(len));
    },
    cstr() {
      return "";
    },
    alloc(len: bigint) {
      const err = opts.failAlloc?.();
      if (err) throw err;
      const ptr = nextPtr;
      nextPtr += (len + 7n) & ~7n;
      allocated.add(ptr);
      return ptr;
    },
    free(ptr: bigint) {
      allocated.delete(ptr);
      freed.push(ptr);
    },
    answer() {
      return 0n;
    },
  };

  function writeBytes(bytes: Uint8Array): [bigint, bigint] {
    const len = BigInt(bytes.length);
    const ptr = nextPtr;
    nextPtr += ((len || 1n) + 7n) & ~7n;
    new Uint8Array(buf, Number(ptr), bytes.length).set(bytes);
    return [ptr, len];
  }

  function writeText(text: string): [bigint, bigint] {
    return writeBytes(encoder.encode(text));
  }

  return { mem, buf, allocated, freed, writeBytes, writeText };
}

function makeFakeWebStorage(overrides: Partial<{
  get: (key: string) => Promise<Uint8Array | undefined>;
  set: (key: string, value: Uint8Array, durability?: string) => Promise<void>;
  delete: (key: string, durability?: string) => Promise<void>;
  barrier: (key: string) => Promise<void>;
}> = {}) {
  return {
    get: overrides.get ?? (async () => undefined),
    set: overrides.set ?? (async () => {}),
    delete: overrides.delete ?? (async () => {}),
    barrier: overrides.barrier ?? (async () => {}),
  } as unknown as WebStorage;
}

test("attach() detach callback is idempotent and cannot revoke a later owner's lease", () => {
  const root = "dir-idempotent";
  const directory = pionDirectory(root, "lock-idempotent", () => true);

  const f1 = makeFakeMemory();
  const path1 = f1.writeText(root);
  const imp1 = directory.imports(f1.mem, { sync() {}, read: () => new Uint8Array([1, 2]) });
  const detach1 = directory.attach();
  const t1 = imp1.pion_core_dir_owner_lock_acquire(...path1);
  assert.ok(t1 > 0n);
  detach1();

  // Second owner attaches and acquires the directory.
  const f2 = makeFakeMemory();
  const path2 = f2.writeText(root);
  const imp2 = directory.imports(f2.mem, { sync() {}, read: () => new Uint8Array([3, 4, 5]) });
  const detach2 = directory.attach();
  const t2 = imp2.pion_core_dir_owner_lock_acquire(...path2);
  assert.ok(t2 > t1);
  assert.equal(imp2.pion_core_accounts_read(...path2), 1);
  assert.equal(directory.ownsDatabases(f2.mem, root), true);

  // Calling stale detach1 again must be a no-op and leave owner 2 intact.
  detach1();
  assert.equal(directory.ownsDatabases(f2.mem, root), true);
  assert.ok(imp2.pion_core_accounts_data() > 0n);
  assert.equal(imp2.pion_core_accounts_len(), 3n);
  assert.equal(imp2.pion_core_accounts_read(...path2), 1);

  detach2();
  assert.equal(directory.ownsDatabases(f2.mem, root), false);
});

test("run() rejects overlapping acquisition while attach() holds the lease without clobbering the attached owner", async (t: TestContext) => {
  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: async (_name: string, _opts: unknown, cb: (lock: unknown) => Promise<unknown>) => cb({ name: _name }),
      },
    },
  });
  t.after(() => {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
  });

  const root = "dir-run-overlap";
  const directory = pionDirectory(root, "lock-run-overlap", () => true);
  const f = makeFakeMemory();
  const path = f.writeText(root);
  const imp = directory.imports(f.mem, { sync() {}, read: () => new Uint8Array([7, 8]) });

  const detach = directory.attach();
  assert.ok(imp.pion_core_dir_owner_lock_acquire(...path) > 0n);
  assert.equal(imp.pion_core_accounts_read(...path), 1);
  assert.equal(directory.ownsDatabases(f.mem, root), true);

  let usedOverlap = false;
  await assert.rejects(
    directory.run(async () => {
      usedOverlap = true;
      return "should-not-run";
    }),
    /Directory lock already attached/,
  );

  assert.equal(usedOverlap, false);
  assert.equal(directory.ownsDatabases(f.mem, root), true);
  assert.ok(imp.pion_core_accounts_data() > 0n);
  assert.equal(imp.pion_core_accounts_len(), 2n);

  detach();
});

test("invalid UTF-8 and out-of-bounds memory pointers return -1n / -1 instead of throwing", async () => {
  const root = "dir-bad-pointers";
  const directory = pionDirectory(root, "lock-bad-pointers", () => true);

  // Sync imports
  const fs = makeFakeMemory({ suspending: false });
  const goodSync = fs.writeText(root);
  const badUtf8Sync = fs.writeBytes(new Uint8Array([0xff, 0xfe]));
  const syncImp = directory.imports(fs.mem, { sync() {}, read: () => new Uint8Array([1]) });

  const detachSync = directory.attach();
  assert.equal(syncImp.pion_core_dir_owner_lock_acquire(...badUtf8Sync), -1n);
  assert.equal(syncImp.pion_core_dir_owner_lock_acquire(100_000n, 4n), -1n);
  assert.ok(syncImp.pion_core_dir_owner_lock_acquire(...goodSync) > 0n);
  assert.equal(syncImp.pion_core_accounts_read(...badUtf8Sync), -1);
  assert.equal(syncImp.pion_core_accounts_read(100_000n, 4n), -1);
  detachSync();

  // Async imports
  let setCalls = 0;
  let deleteCalls = 0;
  const fa = makeFakeMemory({ suspending: true });
  const goodAsync = fa.writeText(root);
  const badUtf8Async = fa.writeBytes(new Uint8Array([0xff, 0xfe]));
  const valAsync = fa.writeBytes(new Uint8Array([1, 2]));
  const asyncImp = directory.imports(
    fa.mem,
    makeFakeWebStorage({
      get: async () => new Uint8Array([1]),
      set: async () => { setCalls++; },
      delete: async () => { deleteCalls++; },
    }),
  ) as {
    pion_core_dir_owner_lock_acquire(p: bigint, s: bigint): bigint;
    pion_core_accounts_read(p: bigint, s: bigint): Promise<number>;
    pion_core_accounts_write_atomic(p: bigint, s: bigint, v: bigint, n: bigint): Promise<number>;
    pion_core_accounts_remove_atomic(p: bigint, s: bigint): Promise<number>;
  };

  const detachAsync = directory.attach();
  assert.equal(asyncImp.pion_core_dir_owner_lock_acquire(...badUtf8Async), -1n);
  assert.equal(asyncImp.pion_core_dir_owner_lock_acquire(100_000n, 4n), -1n);
  assert.ok(asyncImp.pion_core_dir_owner_lock_acquire(...goodAsync) > 0n);
  assert.equal(await asyncImp.pion_core_accounts_read(...badUtf8Async), -1);
  assert.equal(await asyncImp.pion_core_accounts_read(100_000n, 4n), -1);
  assert.equal(await asyncImp.pion_core_accounts_write_atomic(...badUtf8Async, ...valAsync), -1);
  assert.equal(await asyncImp.pion_core_accounts_write_atomic(...goodAsync, 100_000n, 4n), -1);
  assert.equal(await asyncImp.pion_core_accounts_remove_atomic(...badUtf8Async), -1);
  assert.equal(await asyncImp.pion_core_accounts_remove_atomic(100_000n, 4n), -1);
  assert.equal(setCalls, 0);
  assert.equal(deleteCalls, 0);
  detachAsync();
});

test("publish failure on alloc or view write leaves data/len zeroed and frees partial allocations", async () => {
  const root = "dir-publish-fail";

  // Case A: mem.alloc throws on sync and async read
  for (const suspending of [false, true]) {
    const directory = pionDirectory(root, `lock-alloc-${suspending}`);
    let shouldFailAlloc = true;
    const f = makeFakeMemory({
      suspending,
      failAlloc: () => (shouldFailAlloc ? new Error("oom") : null),
    });
    const path = f.writeText(root);
    const imp = suspending
      ? directory.imports(f.mem, makeFakeWebStorage({ get: async () => new Uint8Array([1, 2, 3, 4]) }))
      : directory.imports(f.mem, { sync() {}, read: () => new Uint8Array([1, 2, 3, 4]) });

    const detach = directory.attach();
    assert.ok(imp.pion_core_dir_owner_lock_acquire(...path) > 0n);
    const result = await imp.pion_core_accounts_read(...path);
    assert.equal(result, -1);
    assert.equal(imp.pion_core_accounts_data(), 0n);
    assert.equal(imp.pion_core_accounts_len(), 0n, "len must remain 0n when alloc fails");
    shouldFailAlloc = false;
    assert.equal(await imp.pion_core_accounts_read(...path), 1);
    assert.equal(imp.pion_core_accounts_len(), 4n);
    detach();
  }

  // Case B: mem.view throws while copying published bytes after alloc
  for (const suspending of [false, true]) {
    const directory = pionDirectory(root, `lock-view-${suspending}`);
    let failCopy = false;
    const f = makeFakeMemory({
      suspending,
      failWriteView: (_ptr, len) => (failCopy && len === 4n ? new RangeError("copy failed") : null),
    });
    const path = f.writeText(root);
    const imp = suspending
      ? directory.imports(f.mem, makeFakeWebStorage({ get: async () => new Uint8Array([9, 8, 7, 6]) }))
      : directory.imports(f.mem, { sync() {}, read: () => new Uint8Array([9, 8, 7, 6]) });

    const detach = directory.attach();
    assert.ok(imp.pion_core_dir_owner_lock_acquire(...path) > 0n);
    failCopy = true;
    const result = await imp.pion_core_accounts_read(...path);
    assert.equal(result, -1);
    assert.equal(imp.pion_core_accounts_data(), 0n);
    assert.equal(imp.pion_core_accounts_len(), 0n);
    assert.equal(f.allocated.size, 0, "failed publish must free its Wasm allocation");
    detach();
  }
});

test("overlapping async account reads free the previous buffer before publishing a new one", async () => {
  const root = "dir-overlap-read";
  const directory = pionDirectory(root, "lock-overlap-read");
  const pending: PromiseWithResolvers<Uint8Array | undefined>[] = [];
  const f = makeFakeMemory({ suspending: true });
  const path = f.writeText(root);
  const imp = directory.imports(
    f.mem,
    makeFakeWebStorage({
      get: () => {
        const d = Promise.withResolvers<Uint8Array | undefined>();
        pending.push(d);
        return d.promise;
      },
    }),
  );

  const detach = directory.attach();
  assert.ok(imp.pion_core_dir_owner_lock_acquire(...path) > 0n);

  const r1 = imp.pion_core_accounts_read(...path);
  const r2 = imp.pion_core_accounts_read(...path);
  assert.equal(pending.length, 2);

  pending[0]!.resolve(new Uint8Array([1, 2, 3]));
  assert.equal(await r1, 1);
  const ptr1 = imp.pion_core_accounts_data();
  assert.ok(ptr1 > 0n);

  pending[1]!.resolve(new Uint8Array([4, 5, 6, 7]));
  assert.equal(await r2, 1);
  const ptr2 = imp.pion_core_accounts_data();
  assert.notEqual(ptr2, ptr1);
  assert.equal(f.allocated.has(ptr1), false, "first read buffer must be freed when second read publishes");
  assert.equal(f.allocated.size, 1);

  detach();
  assert.equal(f.allocated.size, 0);
});

// WebStorage strict IndexedDB durability enforcement and abort handling tests
// (web/src/core/web-idb.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { WebStorage } from "../web/src/core/web-idb.ts";

interface FakeIdbOptions {
  /** Override reported tx.durability; omit to echo requested durability (or "default"). */
  readonly reportedDurability?: IDBTransactionDurability | undefined;
  /** Whether to force tx.durability to reportedDurability (even when undefined). */
  readonly overrideDurability?: boolean;
  /** Optional tx.error populated when tx.abort() runs. */
  readonly abortError?: DOMException | null;
}

interface FakeIdbState {
  abortCount: number;
  storeCalls: number;
  readonly values: Map<string, Uint8Array>;
}

function installFakeIndexedDb(t: test.TestContext, opts: FakeIdbOptions = {}): FakeIdbState {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const state: FakeIdbState = { abortCount: 0, storeCalls: 0, values: new Map() };
  let created = false;
  const stores = new Set<string>();

  const fakeDb = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore(name: string) {
      stores.add(name);
    },
    close() {},
    onversionchange: null as (() => void) | null,
    transaction(
      _storeName: string,
      mode: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ): IDBTransaction {
      let aborted = false;
      let completionScheduled = false;
      const reported = opts.overrideDurability
        ? opts.reportedDurability
        : (options?.durability ?? "default");

      const tx = {
        mode,
        durability: reported,
        error: null as DOMException | null,
        onerror: null as ((event: Event) => void) | null,
        oncomplete: null as ((event: Event) => void) | null,
        onabort: null as ((event: Event) => void) | null,
        abort() {
          if (aborted) return;
          aborted = true;
          state.abortCount++;
          tx.error = opts.abortError ?? null;
          queueMicrotask(() => {
            tx.onabort?.(new Event("abort"));
          });
        },
        objectStore(_name: string) {
          state.storeCalls++;
          const scheduleComplete = () => {
            if (completionScheduled) return;
            completionScheduled = true;
            queueMicrotask(() => {
              if (!aborted) tx.oncomplete?.(new Event("complete"));
            });
          };
          return {
            get(key: string) {
              const req = { result: state.values.get(key) as unknown };
              scheduleComplete();
              return req;
            },
            getKey(key: string) {
              const req = { result: state.values.has(key) ? key : undefined };
              scheduleComplete();
              return req;
            },
            put(value: Uint8Array, key: string) {
              state.values.set(key, new Uint8Array(value));
              scheduleComplete();
              return { result: key };
            },
            delete(key: string) {
              state.values.delete(key);
              scheduleComplete();
              return { result: undefined };
            },
          };
        },
      };
      return tx as unknown as IDBTransaction;
    },
  };

  const fakeIndexedDb = {
    open(_name: string, _version?: number) {
      const req = {
        result: fakeDb,
        error: null as DOMException | null,
        transaction: null as { abort: () => void } | null,
        onupgradeneeded: null as ((event: { oldVersion: number }) => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      queueMicrotask(() => {
        if (!created) {
          let upgradeAborted = false;
          req.transaction = {
            abort() {
              upgradeAborted = true;
            },
          };
          req.onupgradeneeded?.({ oldVersion: 0 });
          if (upgradeAborted) {
            req.error = new DOMException("Upgrade aborted", "AbortError");
            req.onerror?.();
            return;
          }
          created = true;
        }
        req.onsuccess?.();
      });
      return req;
    },
  };

  Object.defineProperty(globalThis, "indexedDB", {
    value: fakeIndexedDb,
    configurable: true,
    writable: true,
  });

  t.after(() => {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, "indexedDB", prevDescriptor);
    } else {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    }
  });

  return state;
}

test("WebStorage strict durability rejects with explicit error when engine stays relaxed", async (t) => {
  const state = installFakeIndexedDb(t, {
    overrideDurability: true,
    reportedDurability: "relaxed",
    abortError: null,
  });
  const storage = new WebStorage((key) => key);
  t.after(() => storage.close());

  await assert.rejects(
    () => storage.set("k", new Uint8Array([1, 2]), "strict"),
    /Strict IndexedDB transactions unavailable/,
  );
  await assert.rejects(
    () => storage.delete("k", "strict"),
    /Strict IndexedDB transactions unavailable/,
  );
  await assert.rejects(
    () => storage.barrier("k"),
    /Strict IndexedDB transactions unavailable/,
  );

  assert.equal(state.abortCount, 3);
  assert.equal(state.storeCalls, 0);
});

test("WebStorage strict durability rejects with explicit error even when abort sets AbortError and durability is undefined", async (t) => {
  const state = installFakeIndexedDb(t, {
    overrideDurability: true,
    reportedDurability: undefined,
    abortError: new DOMException("The transaction was aborted", "AbortError"),
  });
  const storage = new WebStorage((key) => key);
  t.after(() => storage.close());

  await assert.rejects(
    () => storage.set("k", new Uint8Array([3]), "strict"),
    /Strict IndexedDB transactions unavailable/,
  );
  await assert.rejects(
    () => storage.barrier("k"),
    /Strict IndexedDB transactions unavailable/,
  );

  assert.equal(state.abortCount, 2);
  assert.equal(state.storeCalls, 0);
});

test("WebStorage relaxed/default durability succeeds on relaxed engine and strict succeeds when supported", async (t) => {
  const relaxedState = installFakeIndexedDb(t, {
    overrideDurability: true,
    reportedDurability: "relaxed",
  });
  const relaxedStorage = new WebStorage((key) => key);
  await relaxedStorage.set("a", new Uint8Array([10, 20]));
  assert.deepEqual(await relaxedStorage.get("a"), new Uint8Array([10, 20]));
  await relaxedStorage.delete("a");
  assert.equal(await relaxedStorage.get("a"), undefined);
  assert.equal(relaxedState.abortCount, 0);
  await relaxedStorage.close();

  const strictState = installFakeIndexedDb(t);
  const strictStorage = new WebStorage((key) => key);
  await strictStorage.set("b", new Uint8Array([30, 40]), "strict");
  await strictStorage.barrier("b");
  assert.deepEqual(await strictStorage.get("b"), new Uint8Array([30, 40]));
  await strictStorage.delete("b", "strict");
  assert.equal(await strictStorage.get("b"), undefined);
  assert.equal(strictState.abortCount, 0);
  await strictStorage.close();
});

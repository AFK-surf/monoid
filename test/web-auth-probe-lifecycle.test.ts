import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { type IdbFactory, parseStoredAccounts, probeAuth } from "../web/src/app/auth-probe.ts";

const ACCOUNT = {
  sub: "u1",
  email: "lin@example.com",
  name: "Lin",
  picture: "",
  access: "a",
  refresh: "r",
  access_expires: 1,
};

const none = () => [];

function bytesOf(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

test("timing out after IndexedDB open aborts the stalled transaction and closes the database", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let closed = 0;
    let aborted = 0;
    const hooks: { lateGetSuccess?: () => void } = {};
    const idb: IdbFactory = {
      open() {
        const request: Record<string, unknown> = {};
        queueMicrotask(() => {
          const tx: Record<string, unknown> = {
            abort: () => {
              aborted++;
              (tx.onabort as ((e: { preventDefault(): void }) => void) | undefined)?.({ preventDefault() {} });
            },
            objectStore: () => ({
              get: () => {
                const get: Record<string, unknown> = { result: bytesOf([ACCOUNT]) };
                hooks.lateGetSuccess = () => (get.onsuccess as (() => void) | undefined)?.();
                return get;
              },
            }),
          };
          request.result = {
            onversionchange: null,
            objectStoreNames: { contains: () => true },
            close: () => { closed++; },
            transaction: () => tx,
          };
          (request.onsuccess as (() => void) | undefined)?.();
        });
        return request as unknown as IDBOpenDBRequest;
      },
    };

    const probe = probeAuth({ readHanded: none, indexedDB: idb, timeoutMs: 1500 });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(closed, 0, "database is still open while get is pending");

    mock.timers.tick(1500);
    assert.equal(await probe, "unknown");
    assert.equal(aborted, 1, "stalled transaction must be aborted on timeout");
    assert.equal(closed, 1, "open database must be closed immediately on timeout");

    // Late get callback must not close the database again.
    hooks.lateGetSuccess?.();
    assert.equal(closed, 1);
  } finally {
    mock.timers.reset();
  }
});

test("onversionchange during a pending read fails open immediately without waiting for the deadline", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let closed = 0;
    let aborted = 0;
    const hooks: { versionChange?: () => void; txAbort?: () => void } = {};
    const idb: IdbFactory = {
      open() {
        const request: Record<string, unknown> = {};
        queueMicrotask(() => {
          const tx: Record<string, unknown> = {
            abort: () => { aborted++; },
            objectStore: () => ({
              get: () => ({}),
            }),
          };
          const db: Record<string, unknown> = {
            onversionchange: null,
            objectStoreNames: { contains: () => true },
            close: () => { closed++; },
            transaction: () => tx,
          };
          request.result = db;
          (request.onsuccess as (() => void) | undefined)?.();
          hooks.versionChange = () => (db.onversionchange as (() => void) | null)?.();
          hooks.txAbort = () => (tx.onabort as ((e: { preventDefault(): void }) => void) | null)?.({ preventDefault() {} });
        });
        return request as unknown as IDBOpenDBRequest;
      },
    };

    const probe = probeAuth({ readHanded: none, indexedDB: idb, timeoutMs: 1500 });
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(hooks.versionChange, "database opened and registered onversionchange");

    let settled = false;
    void probe.then(() => { settled = true; });
    hooks.versionChange();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(settled, true, "probe must settle immediately on versionchange without waiting 1500ms");
    assert.equal(await probe, "unknown");
    assert.equal(aborted, 1);
    assert.equal(closed, 1);

    hooks.txAbort?.();
    assert.equal(closed, 1, "subsequent tx.onabort must not close the database again");
  } finally {
    mock.timers.reset();
  }
});

test("error bubbling closes the database once and throwing db.close or get.result still settles immediately", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // Case 1: W3C IDB error bubbling fires get.onerror -> tx.onerror -> tx.onabort.
    let closed = 0;
    let prevented = 0;
    const bubblingIdb: IdbFactory = {
      open() {
        const request: Record<string, unknown> = {};
        queueMicrotask(() => {
          const tx: Record<string, unknown> = {
            objectStore: () => ({
              get: () => {
                const get: Record<string, unknown> = {};
                queueMicrotask(() => {
                  const ev = { preventDefault: () => { prevented++; } };
                  (get.onerror as ((e: typeof ev) => void) | undefined)?.(ev);
                  (tx.onerror as ((e: typeof ev) => void) | undefined)?.(ev);
                  (tx.onabort as ((e: typeof ev) => void) | undefined)?.(ev);
                });
                return get;
              },
            }),
          };
          request.result = {
            onversionchange: null,
            objectStoreNames: { contains: () => true },
            close: () => { closed++; },
            transaction: () => tx,
          };
          (request.onsuccess as (() => void) | undefined)?.();
        });
        return request as unknown as IDBOpenDBRequest;
      },
    };
    assert.equal(await probeAuth({ readHanded: none, indexedDB: bubblingIdb, timeoutMs: 1500 }), "unknown");
    assert.equal(closed, 1, "database must be closed only once across bubbled error and abort events");
    assert.equal(prevented, 3, "every bubbled error/abort event must be prevented");

    // Case 2: db.close() throws synchronously during get.onsuccess.
    const throwingCloseIdb: IdbFactory = {
      open() {
        const request: Record<string, unknown> = {};
        queueMicrotask(() => {
          const tx: Record<string, unknown> = {
            objectStore: () => ({
              get: () => {
                const get: Record<string, unknown> = { result: bytesOf([ACCOUNT]) };
                queueMicrotask(() => (get.onsuccess as (() => void) | undefined)?.());
                return get;
              },
            }),
          };
          request.result = {
            onversionchange: null,
            objectStoreNames: { contains: () => true },
            close: () => { throw new Error("close failed"); },
            transaction: () => tx,
          };
          (request.onsuccess as (() => void) | undefined)?.();
        });
        return request as unknown as IDBOpenDBRequest;
      },
    };
    let closeSettled = false;
    const closeProbe = probeAuth({ readHanded: none, indexedDB: throwingCloseIdb, timeoutMs: 1500 });
    void closeProbe.then(() => { closeSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(closeSettled, true, "throwing db.close() must not stall settlement until timeout");
    assert.equal(await closeProbe, "signed-in");

    // Case 3: get.result getter throws inside get.onsuccess.
    let resultClosed = 0;
    const throwingResultIdb: IdbFactory = {
      open() {
        const request: Record<string, unknown> = {};
        queueMicrotask(() => {
          const tx: Record<string, unknown> = {
            objectStore: () => ({
              get: () => {
                const get: Record<string, unknown> = {};
                Object.defineProperty(get, "result", {
                  get() { throw new Error("InvalidStateError"); },
                });
                queueMicrotask(() => (get.onsuccess as (() => void) | undefined)?.());
                return get;
              },
            }),
          };
          request.result = {
            onversionchange: null,
            objectStoreNames: { contains: () => true },
            close: () => { resultClosed++; },
            transaction: () => tx,
          };
          (request.onsuccess as (() => void) | undefined)?.();
        });
        return request as unknown as IDBOpenDBRequest;
      },
    };
    assert.equal(await probeAuth({ readHanded: none, indexedDB: throwingResultIdb, timeoutMs: 1500 }), "unknown");
    assert.equal(resultClosed, 1);
  } finally {
    mock.timers.reset();
  }
});

test("parseStoredAccounts decodes DataView and typed ArrayBufferViews by byte slice and fails open on throwing getters", () => {
  const utf8Account = bytesOf([{ ...ACCOUNT, name: "亮子" }]);
  // Pad with leading and trailing junk bytes to verify byteOffset and byteLength are respected.
  const padded = new Uint8Array(utf8Account.length + 6);
  padded.fill(0x21);
  padded.set(utf8Account, 2);

  const dv = new DataView(padded.buffer, 2, utf8Account.length);
  assert.equal(parseStoredAccounts(dv), "signed-in", "DataView slice must decode stored accounts");

  const emptyBytes = bytesOf([]);
  const emptyPadded = new Uint8Array(emptyBytes.length + 4);
  emptyPadded.set(emptyBytes, 2);
  assert.equal(parseStoredAccounts(new DataView(emptyPadded.buffer, 2, emptyBytes.length)), "signed-out");

  // Int8Array preserves raw UTF-8 bytes (including negative signed values) without reinterpreting elements.
  const int8 = new Int8Array(padded.buffer, 2, utf8Account.length);
  assert.equal(parseStoredAccounts(int8), "signed-in", "Int8Array view must decode UTF-8 bytes intact");

  // Uint16Array over an even-byte JSON payload (add a trailing space if odd) must read underlying bytes, not truncated u16 elements.
  const raw = bytesOf([ACCOUNT]);
  const even = raw.length % 2 === 0 ? raw : new Uint8Array([...raw, 0x20]);
  const u16 = new Uint16Array(even.buffer, even.byteOffset, even.byteLength / 2);
  assert.equal(parseStoredAccounts(u16), "signed-in", "Uint16Array view must decode underlying bytes");

  // Corrupt object with throwing length getter must fail open to "unknown", never throw.
  const hostile = {};
  Object.defineProperty(hostile, "length", {
    get() { throw new Error("boom"); },
  });
  assert.equal(parseStoredAccounts(hostile), "unknown");
});

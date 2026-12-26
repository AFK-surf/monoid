// Regression tests for operator console auth storage, refresh coalescing, closed-IDB recovery,
// and channel/retirement cleanup (web/src/admin/auth.ts).
import "./admin-words.ts";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { FakeDb, FakeIndexedDB, MemoryStorage } from "./admin-storage.ts";
import {
  accessToken,
  accounts,
  AuthError,
  isRetired,
  loadAccounts,
  merged,
  onAccounts,
  readStored,
  resetForTests,
  setServedForTests,
  type StoredAccount,
} from "../web/src/admin/auth.ts";

const NOW_S = () => Math.floor(Date.now() / 1000);
const encodeBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

function baseAccount(overrides: Partial<StoredAccount> = {}): StoredAccount {
  return {
    sub: "op",
    email: "op@example.test",
    name: "Op",
    picture: "",
    access: "a1",
    refresh: "r1",
    access_expires: NOW_S() + 3600,
    session: "01SESSION00000000000000000",
    ...overrides,
  };
}

function setupEnv() {
  const idb = new FakeIndexedDB();
  const local = new MemoryStorage();
  const db = new FakeDb();
  db.version = 2;
  db.createObjectStore("values");
  db.createObjectStore("records");
  idb.dbs.set("stillfail-core", db);
  Object.assign(globalThis, { indexedDB: idb, localStorage: local });
  Object.defineProperty(globalThis, "location", {
    value: new URL("https://admin.example.test/overview"),
    configurable: true,
  });
  return { idb, db, local };
}

afterEach(() => {
  resetForTests();
});

test("readStored, merged, and refresh reject non-finite expiry numbers before they corrupt IndexedDB", async () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(readStored([baseAccount({ access_expires: bad })]), null);
  }

  const disk = [baseAccount()];
  const m = merged(disk, [
    {
      sub: "bad",
      email: "bad@example.test",
      name: "Bad",
      picture: "",
      access: "ab",
      refresh: "rb",
      accessExpires: Number.NaN,
    },
    {
      sub: "op",
      email: "op@example.test",
      name: "Op",
      picture: "",
      access: "a2",
      refresh: "r2",
      accessExpires: Number.POSITIVE_INFINITY,
    },
  ]);
  assert.equal(m.changed, false);
  assert.deepEqual(m.list, disk);

  const { db } = setupEnv();
  db.stores.get("values")!.set("accounts", encodeBytes([baseAccount({ access_expires: NOW_S() - 10 })]));
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ access_token: "a-bad", refresh_token: "r-bad", expires_at: Number.NaN }),
  })) as unknown as typeof fetch;

  await loadAccounts();
  await assert.rejects(
    () => accessToken("op"),
    (err: unknown) => err instanceof AuthError && err.code === "refresh_failed",
  );
  // Stored accounts in IndexedDB remain readable and uncorrupted.
  const rawAfter = JSON.parse(new TextDecoder().decode(db.stores.get("values")!.get("accounts") as Uint8Array));
  assert.notEqual(readStored(rawAfter), null);
});

test("accessToken(sub, rejected) never resolves to the rejected token when piggybacking on an un-rejected refresh", async (t) => {
  const { db } = setupEnv();
  // In-memory account will load with expired a1, then another tab writes fresh a2 into IndexedDB.
  db.stores.get("values")!.set("accounts", encodeBytes([baseAccount({ access: "a1", refresh: "r1", access_expires: NOW_S() - 10 })]));
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let releaseLock!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let lockCalls = 0;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        async request(_name: string, fn: () => Promise<unknown>) {
          if (lockCalls++ === 0) await gate;
          return fn();
        },
      },
    },
  });
  t.after(() => {
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });

  let refreshFetchCalls = 0;
  globalThis.fetch = (async () => {
    refreshFetchCalls++;
    return new Response(
      JSON.stringify({ access_token: "a3", refresh_token: "r3", expires_at: NOW_S() + 3600 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  await loadAccounts();
  // Another tab rotated r1 -> r2 / a2 in IndexedDB.
  db.stores.get("values")!.set("accounts", encodeBytes([baseAccount({ access: "a2", refresh: "r2", access_expires: NOW_S() + 3600 })]));

  // Caller 1 asks without `rejected` (blocked at Web Lock gate).
  const firstAsk = accessToken("op");
  // Caller 2 already tried `a2`, received 401, and asks with `rejected = "a2"` while Caller 1 is still pending.
  const secondAsk = accessToken("op", "a2");

  releaseLock();
  const [firstToken, secondToken] = await Promise.all([firstAsk, secondAsk]);
  assert.equal(firstToken, "a2");
  assert.equal(secondToken, "a3");
  assert.equal(refreshFetchCalls, 1);
});

test("update reopens IndexedDB once when an idle connection throws InvalidStateError before onclose fires", async () => {
  const { idb, db } = setupEnv();
  db.stores.get("values")!.set("accounts", encodeBytes([baseAccount({ access_expires: NOW_S() - 10 })]));
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ access_token: "a-fresh", refresh_token: "r-fresh", expires_at: NOW_S() + 3600 }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  await loadAccounts();

  // Simulate browser closing the cached IDBDatabase handle silently without firing onclose yet.
  let closedDbCalls = 0;
  const origTx = db.transaction.bind(db);
  db.transaction = ((name: string) => {
    if (closedDbCalls++ === 0) {
      // Replace idb's stored db with a fresh live instance that open() will return on reopen.
      const replacement = new FakeDb();
      replacement.version = 2;
      replacement.createObjectStore("values");
      replacement.createObjectStore("records");
      replacement.stores.get("values")!.set("accounts", db.stores.get("values")!.get("accounts"));
      idb.dbs.set("stillfail-core", replacement);
      throw new DOMException("The database connection is closing", "InvalidStateError");
    }
    return origTx(name);
  }) as typeof db.transaction;

  const refreshed = await accessToken("op");
  assert.equal(refreshed, "a-fresh");
  assert.equal(closedDbCalls, 1);
});

test("listen closes partial BroadcastChannel on error, reload ignores completions after retire, and resetForTests closes IDB", async (t) => {
  const { db } = setupEnv();
  db.stores.get("values")!.set("accounts", encodeBytes([baseAccount()]));
  let dbClosed = 0;
  db.close = () => {
    dbClosed++;
  };

  const prevBC = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const channels: FakeBC[] = [];
  let failBuildsChannel = true;
  class FakeBC {
    readonly name: string;
    closed = false;
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(name: string) {
      if (failBuildsChannel && name === "stillfail-core-builds") {
        throw new Error("builds channel blocked");
      }
      this.name = name;
      channels.push(this);
    }
    postMessage(_msg: unknown) {}
    close() {
      this.closed = true;
    }
  }
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    writable: true,
    value: FakeBC,
  });
  t.after(() => {
    if (prevBC) Object.defineProperty(globalThis, "BroadcastChannel", prevBC);
    else delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  });

  // 1. Partial listen() failure must close the already-opened accounts channel instead of leaking it.
  await loadAccounts();
  assert.equal(channels.length, 1);
  assert.equal(channels[0]!.name, "stillfail-admin-accounts");
  assert.equal(channels[0]!.closed, true);

  // 2. resetForTests() must close the open IDBDatabase handle.
  resetForTests();
  await Promise.resolve();
  assert.equal(dbClosed, 1);

  // 3. Once retired, an in-flight reload() completion must not mutate accounts() or notify watchers.
  failBuildsChannel = false;
  channels.length = 0;
  setServedForTests(async () => "other");
  await loadAccounts();
  const accountsCh = channels.find((c) => c.name === "stillfail-admin-accounts")!;
  const buildsCh = channels.find((c) => c.name === "stillfail-core-builds")!;

  // Trigger an in-flight reload from another tab changing accounts in IndexedDB.
  db.stores.get("values")!.set(
    "accounts",
    encodeBytes([
      baseAccount(),
      baseAccount({ sub: "second", email: "second@example.test", session: "01SECOND000000000000000000" }),
    ]),
  );
  accountsCh.onmessage?.({ data: "accounts" } as MessageEvent);

  // Immediately retire this tab via older-build probe answering served() === "other".
  buildsCh.onmessage?.({ data: { built: 0 } } as MessageEvent);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(isRetired(), true);
  let notificationsAfterRetire = 0;
  const off = onAccounts(() => {
    notificationsAfterRetire++;
  });
  await new Promise((resolve) => setImmediate(resolve));
  off();
  assert.equal(notificationsAfterRetire, 0);
  assert.deepEqual(accounts()?.map((a) => a.sub), ["op"]);
});

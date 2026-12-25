// Admin API call session-boundary and Retry-After guards (web/src/admin/api.ts): never send a request or report a
// retryable network error after the sign-in has ended, and cap 429 Retry-After delays to safe 32-bit timer bounds.
import "./admin-words.ts";
import assert from "node:assert/strict";
import test, { after } from "node:test";

import { FakeDb, FakeIndexedDB, MemoryStorage } from "./admin-storage.ts";

const NOW_S = () => Math.floor(Date.now() / 1000);
const MAX_RETRY_AFTER_MS = 2_147_483_647;
const account = (over: Record<string, unknown> = {}) => ({
  sub: "op",
  email: "op@example.test",
  name: "Op",
  picture: "",
  access: "a1",
  refresh: "r1",
  access_expires: NOW_S() + 3600,
  session: "01OLD",
  ...over,
});
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

async function setup(list: Record<string, unknown>[]) {
  const idb = new FakeIndexedDB();
  const db = new FakeDb();
  db.version = 2;
  db.createObjectStore("values");
  db.createObjectStore("records");
  db.stores.get("values")!.set("accounts", bytes(list));
  idb.dbs.set("stillfail-core", db);
  Object.assign(globalThis, { indexedDB: idb, localStorage: new MemoryStorage() });
  Object.defineProperty(globalThis, "location", { value: new URL("https://admin.example.test/overview"), configurable: true });
  const auth = await import("../web/src/admin/auth.ts");
  const api = await import("../web/src/admin/api.ts");
  auth.resetForTests();
  await auth.loadAccounts();
  return { idb, auth, api };
}

async function otherTab(idb: FakeIndexedDB, list: Record<string, unknown>[]) {
  const { onAccounts } = await import("../web/src/admin/auth.ts");
  idb.dbs.get("stillfail-core")!.stores.get("values")!.set("accounts", bytes(list));
  const changed = new Promise<void>((done) => {
    const stop = onAccounts(() => { stop(); done(); });
  });
  const tab = new BroadcastChannel("stillfail-admin-accounts");
  tab.postMessage("accounts");
  tab.close();
  await changed;
}

after(async () => {
  (await import("../web/src/admin/auth.ts")).resetForTests();
});

test("call() aborts with signed_out before fetch when the sign-in ends while awaiting accessToken", async () => {
  const { auth, api } = await setup([account()]);
  const fetched: string[] = [];
  const tokens: string[] = [];
  globalThis.fetch = (async (url: string) => {
    fetched.push(String(url));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const pending = api.call("op", "POST", "/v1/admin/workspaces/w1/delete", null, (used) => tokens.push(used));
  // Session leaves before tokenOf(sub) finishes resuming call().
  auth.resetForTests();
  await assert.rejects(pending, (e: { code?: string; status?: number }) => e.code === "signed_out" && e.status === 401);
  assert.deepEqual(fetched, [], "must not send HTTP request after sign-in ended");
  assert.deepEqual(tokens, [], "must not report bearer token for a dropped request");
});

test("call() throws signed_out instead of retryable network error when fetch or body read fails after sign-out or re-sign-in", async () => {
  // Case 1: fetch rejects after sign-out in another tab.
  let { idb, api } = await setup([account({ session: "01OLD" })]);
  let failFetch!: (e: Error) => void;
  globalThis.fetch = (() => new Promise<Response>((_res, rej) => { failFetch = rej; })) as typeof fetch;

  const req1 = api.call("op", "GET", "/v1/admin/me");
  await new Promise<void>((r) => setImmediate(r));
  await otherTab(idb, []);
  failFetch(new TypeError("Failed to fetch"));
  await assert.rejects(
    req1,
    (e: { code?: string; status?: number }) => e.code === "signed_out" && e.status === 401 && !api.passing(e),
  );

  // Case 2: response body stream fails after re-sign-in in another tab.
  ({ idb, api } = await setup([account({ session: "01OLD" })]));
  let failBody!: (e: Error) => void;
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"email":'));
          failBody = (e) => c.error(e);
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  const req2 = api.call("op", "GET", "/v1/admin/me");
  await new Promise<void>((r) => setImmediate(r));
  await otherTab(idb, [account({ session: "02NEW", access: "a2", refresh: "r2" })]);
  failBody(new Error("connection reset"));
  await assert.rejects(
    req2,
    (e: { code?: string; status?: number }) => e.code === "signed_out" && e.status === 401 && !api.passing(e),
  );
});

test("call() caps oversized 429 Retry-After headers to safe 32-bit timer bounds while preserving normal values", async () => {
  const { api } = await setup([account()]);
  const cases: [string, number | undefined][] = [
    ["0", 0],
    ["45", 45_000],
    ["9999999999", MAX_RETRY_AFTER_MS],
    ["9".repeat(400), MAX_RETRY_AFTER_MS],
    ["not-a-number", undefined],
  ];
  for (const [header, expected] of cases) {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": header },
      })) as typeof fetch;
    await assert.rejects(
      api.call("op", "GET", "/v1/admin/users"),
      (e: { code?: string; status?: number; retryAfterMs?: number }) => {
        assert.equal(e.code, "rate_limited");
        assert.equal(e.status, 429);
        if (expected === undefined) {
          assert.equal(e.retryAfterMs, undefined, `Retry-After=${header}`);
        } else {
          assert.equal(Number.isFinite(e.retryAfterMs), true, `Retry-After=${header} must be finite`);
          assert.equal(e.retryAfterMs, expected, `Retry-After=${header}`);
        }
        return true;
      },
    );
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Admin, type Route } from "../src/api/admin.ts";
import type { Answer, Request } from "../src/api/request.ts";

const viewer = {
  sub: "u1",
  email: "a@example.com",
  name: "Alice",
  role: "owner",
  workspace: "w",
  device: "d1",
};

function makeReq(overrides: Partial<Request> = {}): Request {
  return {
    method: "POST",
    path: "/threads/7/messages",
    query: [],
    headers: {},
    body: Buffer.alloc(0),
    viewer,
    lang: "en",
    ...overrides,
  };
}

function makeFakeStore(onRelease: () => void) {
  return {
    chatWrites: {
      moving: () => false,
      writing: () => () => {
        onRelease();
      },
    },
    handedTo: () => null,
    sessionWs: () => "w",
    getThread: () => ({ id: 7, home: "s1", workspace: "w" }),
    threadSessions: () => [{ session: "s1" }],
    sessionWorkspace: () => "w",
    threadWorkspace: () => "w",
    jobWorkspace: () => "w",
    getSession: () => ({ key: "s1", workspace: "w" }),
    keptSend: () => null,
    keepSend: () => {},
    keptSendsOf: () => [],
  } as any;
}

function makeFakeAgents(store: any) {
  let seq = 1;
  return {
    takenUp: Promise.resolve(),
    previousGone: Promise.resolve(),
    hub: {
      store,
      nextTs: () => `1700000000.00000${seq++}`,
      quietIn: () => false,
      keptSendsRead: () => true,
    },
  } as any;
}

function makeReaders() {
  return {
    data: "/tmp",
    names: new Map<string, string>(),
  } as any;
}

test("Admin.keptSends, keptSendsAll, and claimSay ignore malformed percent-encoded thread paths instead of throwing URIError", async () => {
  let releases = 0;
  const store = makeFakeStore(() => releases++);
  const agents = makeFakeAgents(store);
  const admin = new Admin(makeReaders(), { store, agents });

  // Cache a 404 under a malformed percent-encoded thread path matching SEND_PATH.
  const bad = await admin.handle(
    makeReq({
      method: "POST",
      path: "/threads/%E0%A4%A/messages",
      headers: { "idempotency-key": "bad-pct" },
    }),
  );
  assert.equal(bad.status, 404);

  // Also settle a valid 200 send via claimSay.
  const claimed = await admin.claimSay(viewer, "/threads/7/messages", "good-key", "en");
  assert.ok("settle" in claimed);
  claimed.settle({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"ok":true}') });

  let carried!: ReturnType<Admin["keptSends"]>;
  assert.doesNotThrow(() => {
    carried = admin.keptSends(new Map([[7, 70]]));
  }, "keptSends must not throw URIError on malformed slot path");
  assert.equal(carried.length, 1);
  assert.equal(carried[0]!.thread, 70);
  assert.equal(carried[0]!.key, "good-key");

  let all!: ReturnType<Admin["keptSendsAll"]>;
  assert.doesNotThrow(() => {
    all = admin.keptSendsAll();
  }, "keptSendsAll must not throw URIError on malformed slot path");
  assert.equal(all.length, 1);
  assert.equal(all[0]!.thread, 7);

  // claimSay with malformed percent-encoding must also not throw URIError.
  const badClaim = await admin.claimSay(viewer, "/threads/%E0%A4%A/messages", null, "en");
  assert.ok("settle" in badClaim);
  badClaim.settle(null);
  assert.equal(releases, 2);
});

test("Admin.claimSay settle is idempotent so a follow-up settle(null) cannot erase a settled 2xx slot or double-release", async () => {
  let releases = 0;
  const store = makeFakeStore(() => releases++);
  const agents = makeFakeAgents(store);
  const admin = new Admin(makeReaders(), { store, agents });

  const claimed = await admin.claimSay(viewer, "/threads/7/messages", "k-idemp", "en");
  assert.ok("settle" in claimed);
  claimed.settle({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"id":42}') });
  // Simulate a finally/cleanup path invoking settle(null) after success.
  claimed.settle(null);

  assert.equal(releases, 1, "keyed claimSay settle must release exactly once");

  const replay = await admin.claimSay(viewer, "/threads/7/messages", "k-idemp", "en");
  assert.ok("kept" in replay, "follow-up settle(null) must not erase the settled 2xx idempotency slot");
  assert.equal(replay.kept.status, 200);
  assert.equal(replay.kept.body.toString("utf8"), '{"id":42}');

  // Reverse order: settle(null) followed by settle(200) must stay uncached and release once.
  const failed = await admin.claimSay(viewer, "/threads/7/messages", "k-fail-then-ok", "en");
  assert.ok("settle" in failed);
  failed.settle(null);
  failed.settle({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"late":true}') });
  assert.equal(releases, 2, "failed keyed claimSay settle must release exactly once");
  const afterFail = await admin.claimSay(viewer, "/threads/7/messages", "k-fail-then-ok", "en");
  assert.ok("settle" in afterFail, "late settle(200) after settle(null) must not resurrect slot");
  afterFail.settle(null);
  assert.equal(releases, 3);

  // Unkeyed claimSay settle must also be idempotent.
  const unkeyed = await admin.claimSay(viewer, "/threads/7/messages", null, "en");
  assert.ok("settle" in unkeyed);
  unkeyed.settle(null);
  unkeyed.settle(null);
  assert.equal(releases, 4, "unkeyed claimSay settle must release exactly once");
});

test("Admin.once guards slot deletion so a failed or uncached write cannot delete a replacement slot", async () => {
  const admin = new Admin(makeReaders(), {});
  const slots = (admin as any).slots as Map<string, unknown>;
  const replacement = { at: Date.now(), answer: Promise.resolve({ status: 200, headers: {}, body: Buffer.from("{}") }) };

  let mode: "throw" | "500" = "throw";
  const route: Route = {
    method: "POST",
    pattern: /^\/custom-once$/,
    handle: async () => {
      for (const k of slots.keys()) {
        if (k.includes("/custom-once")) slots.set(k, replacement);
      }
      if (mode === "throw") throw new Error("boom");
      return { status: 500, headers: {}, body: Buffer.from('{"error":"fail"}') };
    },
  };
  (admin as any).routes.push(route);

  await assert.rejects(
    admin.handle(makeReq({ method: "POST", path: "/custom-once", headers: { "idempotency-key": "k-throw" } })),
    /boom/,
  );
  const keyThrow = `${viewer.email}\0${viewer.workspace}\0POST\0/custom-once\0k-throw`;
  assert.equal(slots.get(keyThrow), replacement, "rejected write must not delete a replacement slot");

  mode = "500";
  const res500 = await admin.handle(makeReq({ method: "POST", path: "/custom-once", headers: { "idempotency-key": "k-500" } }));
  assert.equal(res500.status, 500);
  const key500 = `${viewer.email}\0${viewer.workspace}\0POST\0/custom-once\0k-500`;
  assert.equal(slots.get(key500), replacement, "5xx write must not delete a replacement slot");
});

test("Admin.batchLines returns done on abort error during batchRead and closes discarded stream bodies", async () => {
  const admin = new Admin(makeReaders(), {});
  let streamClosed = 0;

  // Case 1: route rejects on signal abort while batchLines.next() is awaiting.
  const abortRoute: Route = {
    method: "GET",
    pattern: /^\/threads\/1\/entries$/,
    handle: async (r: Request): Promise<Answer> =>
      new Promise((_resolve, reject) => {
        r.signal?.addEventListener("abort", () => reject(new Error("aborted read")), { once: true });
      }),
  };
  // Case 2: route returns an AsyncIterable body (non-Buffer) inside a batch read.
  const streamRoute: Route = {
    method: "GET",
    pattern: /^\/threads\/2\/entries$/,
    handle: async (): Promise<Answer> => {
      const iter: AsyncIterableIterator<Buffer> = {
        [Symbol.asyncIterator]: () => iter,
        next: async () => ({ done: true, value: undefined }),
        return: async () => {
          streamClosed++;
          return { done: true, value: undefined };
        },
      };
      return { status: 200, headers: { "content-type": "text/event-stream" }, body: iter };
    },
  };
  (admin as any).routes.unshift(abortRoute, streamRoute);

  const ndjsonAnswer = await admin.handle(
    makeReq({
      method: "POST",
      path: "/batch",
      headers: { accept: "application/x-ndjson" },
      body: Buffer.from(JSON.stringify({ gets: ["/threads/1/entries"] })),
    }),
  );
  assert.equal(ndjsonAnswer.status, 200);
  const ndjsonBody = ndjsonAnswer.body as AsyncIterableIterator<Buffer>;
  const pending = ndjsonBody.next();
  await ndjsonBody.return!();
  const ended = await pending;
  assert.equal(ended.done, true, "batchLines.next() must resolve done instead of rejecting when aborted");

  // JSON batch also returns 503 cleanly when r.signal aborts while batchRead rejects on abort.
  const controller = new AbortController();
  const pendingJson = admin.handle(
    makeReq({
      method: "POST",
      path: "/batch",
      headers: {},
      signal: controller.signal,
      body: Buffer.from(JSON.stringify({ gets: ["/threads/1/entries"] })),
    }),
  );
  controller.abort();
  const cancelledJson = await pendingJson;
  assert.equal(cancelledJson.status, 503, "aborted JSON batch must return 503 instead of rejecting");

  // Streaming body inside JSON batch and NDJSON batch must be closed cleanly.
  const jsonBatch = await admin.handle(
    makeReq({
      method: "POST",
      path: "/batch",
      headers: {},
      body: Buffer.from(JSON.stringify({ gets: ["/threads/2/entries"] })),
    }),
  );
  assert.equal(jsonBatch.status, 200);
  assert.equal(streamClosed, 1, "JSON batch must close discarded stream body");

  const ndjsonStreamBatch = await admin.handle(
    makeReq({
      method: "POST",
      path: "/batch",
      headers: { accept: "application/x-ndjson" },
      body: Buffer.from(JSON.stringify({ gets: ["/threads/2/entries"] })),
    }),
  );
  const iter2 = ndjsonStreamBatch.body as AsyncIterableIterator<Buffer>;
  const line = await iter2.next();
  assert.equal(line.done, false);
  assert.equal(streamClosed, 2, "NDJSON batchLines must close discarded stream body");
  await iter2.return!();
});

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { resourceRoutes, usageRoutes } from "../src/api/routes/usage.ts";
import { wall } from "../src/ops/fibers.ts";
import type { ResourceWatch } from "../src/resources/watch.ts";

const drain = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

const viewer = { workspace: "w", role: "owner", email: "a@example.com", sub: "u1", name: "A" };

function baseReq(overrides: Record<string, unknown> = {}) {
  return {
    method: "GET",
    path: "/usage",
    query: [],
    headers: { accept: "text/event-stream" },
    body: Buffer.alloc(0),
    viewer,
    lang: "en",
    ...overrides,
  } as any;
}

function fakeSnapshot() {
  return {
    at: 1,
    everyMs: 5000,
    counted: true,
    net: false,
    disk: false,
    total: { cpu: 1, memory: 1, netIn: 0, netOut: 0, diskRead: 0, diskWrite: 0 },
    history: [],
    groups: [],
  };
}

test("GET /usage and GET /resources match Accept: text/event-stream case-insensitively", async () => {
  const usageRead = async () => ({ status: 200, headers: {}, body: Buffer.from('{"ok":true}') });
  const usageRoute = usageRoutes({ read: usageRead } as any, () => false).find((r) => r.pattern.test("/usage"))!;
  const usageAnswer = await usageRoute.handle(baseReq({ headers: { Accept: "text/event-stream" } }), []);
  assert.equal(usageAnswer.headers["content-type"], "text/event-stream", "GET /usage must recognize uppercase Accept header");
  const usageBody = usageAnswer.body as AsyncIterableIterator<Buffer>;
  const usageChunk = (await usageBody.next()).value!.toString("utf8");
  assert.match(usageChunk, /^event: usage\ndata: /);
  await usageBody.return!();

  let follower: (() => void) | null = null;
  const watch = {
    follow: (told: () => void) => {
      follower = told;
      return () => {};
    },
    want: async () => {},
    snapshot: fakeSnapshot,
  } as unknown as ResourceWatch;
  const resRead = async () => ({ status: 200, headers: {}, body: Buffer.from("{}") });
  const [resRoute] = resourceRoutes({ read: resRead } as any, watch);
  const resAnswer = await resRoute!.handle(baseReq({ path: "/resources", headers: { Accept: "text/event-stream" } }), []);
  assert.equal(resAnswer.headers["content-type"], "text/event-stream", "GET /resources must recognize uppercase Accept header");
  const resBody = resAnswer.body as AsyncIterableIterator<Buffer>;
  follower!();
  const resChunk = (await resBody.next()).value!.toString("utf8");
  assert.match(resChunk, /^event: resources\ndata: /);
  await resBody.return!();
});

test("GET /resources SSE unfollows watch, aborts in-flight read, clears queued frames, and ends on signal abort", async () => {
  let follower: (() => void) | null = null;
  let stopped = 0;
  let readCall = 0;
  let secondSignal: AbortSignal | undefined;
  let resolveSecond!: () => void;

  const watch = {
    follow: (told: () => void) => {
      follower = told;
      return () => {
        stopped++;
      };
    },
    snapshot: fakeSnapshot,
  } as unknown as ResourceWatch;

  const read = (req: { signal?: AbortSignal }) => {
    readCall++;
    if (readCall === 1) {
      return Promise.resolve({ status: 200, headers: {}, body: Buffer.from("{}") });
    }
    secondSignal = req.signal;
    return new Promise((resolve) => {
      resolveSecond = () => resolve({ status: 200, headers: {}, body: Buffer.from("{}") });
    });
  };

  const ac = new AbortController();
  const [resRoute] = resourceRoutes({ read } as any, watch);
  const answer = await resRoute!.handle(baseReq({ path: "/resources", signal: ac.signal }), []);
  const body = answer.body as AsyncIterableIterator<Buffer>;

  // First snapshot queues into `queue` while consumer has not read yet.
  follower!();
  await drain();
  // Second snapshot starts an in-flight read.
  follower!();
  await drain();
  assert.equal(readCall, 2);

  ac.abort();
  assert.equal(stopped, 1, "signal abort must unfollow ResourceWatch immediately");
  assert.equal(secondSignal?.aborted, true, "signal abort must cancel in-flight resourceChats read");

  const next = await body.next();
  assert.equal(next.done, true, "next() after signal abort must end immediately without draining stale buffered frames");

  resolveSecond();
  await drain();
  assert.equal(stopped, 1, "repeated cleanup must remain idempotent");

  // Also verify watch === null ends promptly on signal abort while waiting in next().
  const acNull = new AbortController();
  const [nullRoute] = resourceRoutes({ read: async () => ({ status: 200, headers: {}, body: Buffer.from("{}") }) } as any, null);
  const nullAnswer = await nullRoute!.handle(baseReq({ path: "/resources", signal: acNull.signal }), []);
  const nullBody = nullAnswer.body as AsyncIterableIterator<Buffer>;
  const firstNull = await nullBody.next();
  assert.equal(firstNull.done, false);
  const waitingNext = nullBody.next();
  acNull.abort();
  assert.equal((await waitingNext).done, true, "watch === null stream must wake and end on signal abort");
});

test("GET /resources SSE with already-aborted signal does not subscribe to watch or query reader", async () => {
  let followCalls = 0;
  let readCalls = 0;
  const watch = {
    follow: () => {
      followCalls++;
      return () => {};
    },
    snapshot: fakeSnapshot,
  } as unknown as ResourceWatch;
  const read = async () => {
    readCalls++;
    return { status: 200, headers: {}, body: Buffer.from("{}") };
  };

  const ac = new AbortController();
  ac.abort();
  const [resRoute] = resourceRoutes({ read } as any, watch);
  const answer = await resRoute!.handle(baseReq({ path: "/resources", signal: ac.signal }), []);
  const body = answer.body as AsyncIterableIterator<Buffer>;

  assert.equal(followCalls, 0, "pre-aborted signal must not call watch.follow");
  assert.equal(readCalls, 0, "pre-aborted signal must not query reader");
  assert.equal((await body.next()).done, true);
});

test("GET /usage SSE skips work when signal is pre-aborted and stops heartbeat timer once on normal completion", async (t) => {
  let timerStarts = 0;
  let timerCancels = 0;
  const every = mock.method(wall, "every", () => {
    timerStarts++;
    return () => {
      timerCancels++;
    };
  });
  t.after(() => every.mock.restore());

  let readCalls = 0;
  const read = async () => {
    readCalls++;
    return { status: 200, headers: {}, body: Buffer.from('{"total":1}') };
  };
  const usageRoute = usageRoutes({ read } as any, () => false).find((r) => r.pattern.test("/usage"))!;

  // Case 1: already-aborted signal.
  const preAborted = new AbortController();
  preAborted.abort();
  const abortedAnswer = await usageRoute.handle(baseReq({ signal: preAborted.signal }), []);
  const abortedBody = abortedAnswer.body as AsyncIterableIterator<Buffer>;
  assert.equal((await abortedBody.next()).done, true);
  await drain();
  assert.equal(timerStarts, 0, "pre-aborted usage SSE must not arm heartbeat timer");
  assert.equal(readCalls, 0, "pre-aborted usage SSE must not invoke usage reader");

  // Case 2: normal completion stops heartbeat exactly once.
  const okAnswer = await usageRoute.handle(baseReq(), []);
  const okBody = okAnswer.body as AsyncIterableIterator<Buffer>;
  const first = await okBody.next();
  assert.equal(first.done, false);
  assert.match(first.value!.toString("utf8"), /^event: usage\ndata: \{"total":1\}\n\n$/);
  const second = await okBody.next();
  assert.equal(second.done, true);
  assert.equal(timerStarts, 1);
  assert.equal(timerCancels, 1, "heartbeat timer must be cancelled exactly once");
});

test("GET /usage SSE handles synchronous throws and non-Error rejections without leaking heartbeat timer or unhandled rejections", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let timerCancels = 0;
  const every = mock.method(wall, "every", () => () => {
    timerCancels++;
  });
  t.after(() => every.mock.restore());

  // Case 1: synchronous throw from read().
  const syncRoute = usageRoutes(
    {
      read: () => {
        throw new Error("sync usage failure");
      },
    } as any,
    () => false,
  ).find((r) => r.pattern.test("/usage"))!;

  const syncAnswer = await syncRoute.handle(baseReq(), []);
  const syncBody = syncAnswer.body as AsyncIterableIterator<Buffer>;
  const syncEvt = (await syncBody.next()).value!.toString("utf8");
  assert.match(syncEvt, /^event: error\ndata: /);
  assert.ok(syncEvt.includes("sync usage failure"));
  assert.equal((await syncBody.next()).done, true);
  assert.equal(timerCancels, 1, "synchronous read throw must still cancel heartbeat timer once");

  // Case 2: non-Error (null) rejection from read().
  const nullRoute = usageRoutes(
    {
      read: () => Promise.reject(null),
    } as any,
    () => false,
  ).find((r) => r.pattern.test("/usage"))!;

  const nullAnswer = await nullRoute.handle(baseReq(), []);
  const nullBody = nullAnswer.body as AsyncIterableIterator<Buffer>;
  const nullEvt = (await nullBody.next()).value!.toString("utf8");
  assert.match(nullEvt, /^event: error\ndata: /);
  assert.equal((await nullBody.next()).done, true);
  await drain();
  assert.equal(timerCancels, 2, "non-Error rejection must still cancel heartbeat timer once");
  assert.equal(unhandled.length, 0, "must not leak unhandled rejections");
});

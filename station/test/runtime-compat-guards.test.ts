import assert from "node:assert/strict";
import { test } from "node:test";
import { runtimeCompatible } from "../src/api/runtime-compat.ts";
import { json, type Answer, type Request } from "../src/api/request.ts";

const viewer = { sub: "u", email: "u@x", name: "", role: "owner", workspace: "w", device: "d" };
const req = (path: string, body: Buffer | string = "{}", headers: Record<string, string> = {}, method = "GET"): Request => ({
  path,
  headers,
  method,
  query: [],
  body: typeof body === "string" ? Buffer.from(body) : body,
  viewer,
  lang: "en",
});

test("runtimeCompatible returns original answer on malformed or empty JSON bodies and guards /batch entries", () => {
  const emptyAccount = json(204, "");
  assert.equal(runtimeCompatible(req("/connects/cc", "{}", {}, "DELETE"), emptyAccount), emptyAccount);

  const badOverview = json(200, "{not-json");
  assert.equal(runtimeCompatible(req("/overview"), badOverview), badOverview);

  const badNamed = json(200, 'not-json "agentIdentity"');
  assert.equal(runtimeCompatible(req("/custom"), badNamed), badNamed);

  const badBatchReq = json(200, JSON.stringify({ answers: [] }));
  assert.equal(runtimeCompatible(req("/batch", "{bad-req", {}, "POST"), badBatchReq), badBatchReq);

  const badBatchResp = json(200, "{bad-resp");
  assert.equal(runtimeCompatible(req("/batch", JSON.stringify({ gets: ["/overview"] }), {}, "POST"), badBatchResp), badBatchResp);

  const mixedBatch = runtimeCompatible(
    req("/batch", JSON.stringify({ gets: ["/overview", "/sessions/hm", "/sessions/hm"] }), {}, "POST"),
    json(
      200,
      JSON.stringify({
        answers: [
          null,
          { status: 200 },
          { status: 200, body: { session: { key: "hm", runtime: "hermes" } } },
        ],
      }),
    ),
  );
  assert.equal(mixedBatch.status, 200);
  const parsed = JSON.parse(String(mixedBatch.body));
  assert.equal(parsed.answers[0], null);
  assert.deepEqual(parsed.answers[1], { status: 200 });
  assert.equal(parsed.answers[2].status, 426);
});

test("runtimeCompatible SSE stream and relay keep non-JSON data lines intact without crashing subsequent frames", async () => {
  const raw = [
    'id: 1\nevent: session\ndata: not-json\n\n',
    'id: 2\nevent: custom\ndata: plain "agentIdentity" text\n\n',
    'id: 3\nevent: session\ndata: null\n\n',
    'id: 4\nevent: session\ndata: {"key":"hm","runtime":"hermes"}\n\n',
  ].join("");

  async function* chunks() {
    yield Buffer.from(raw);
  }
  const streamed = runtimeCompatible(req("/events"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: chunks(),
  });
  let out = "";
  for await (const c of streamed.body as AsyncIterable<Buffer>) out += c.toString("utf8");
  assert.ok(out.includes("id: 1\nevent: session\ndata: not-json\n\n"));
  assert.ok(out.includes('id: 2\nevent: custom\ndata: plain "agentIdentity" text\n\n'));
  assert.ok(out.includes('id: 4\nevent: session-removed\ndata: {"key":"hm"}\n\n'));

  // Relay piece path must also pass malformed frames without throwing.
  let sendFn: ((text: string) => void) | undefined;
  const relayed: string[] = [];
  const inner: any = {
    [Symbol.asyncIterator]: () => inner,
    next: async () => ({ done: true, value: undefined }),
    return: async () => ({ done: true, value: undefined }),
    relay: (send: (text: string) => void) => {
      sendFn = send;
    },
  };
  const compatRelayed = runtimeCompatible(req("/events"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: inner,
  }).body as any;
  compatRelayed.relay((t: string) => relayed.push(t), () => {});
  assert.doesNotThrow(() => sendFn!(raw));
  assert.equal(relayed.length, 1);
  assert.ok(relayed[0]!.includes('id: 4\nevent: session-removed\ndata: {"key":"hm"}\n\n'));
});

test("runtimeCompatible trailing SSE frame ignores prototype event names and event lines after data", async () => {
  // Trailing frame (no trailing \n\n) goes through frame().
  // Prototype event name "toString" must NOT match EVENTS["toString"] (Object.prototype.toString).
  async function* protoChunks() {
    yield Buffer.from('event: toString\ndata: { "x": 1 }');
  }
  const protoStream = runtimeCompatible(req("/events"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: protoChunks(),
  });
  let protoOut = "";
  for await (const c of protoStream.body as AsyncIterable<Buffer>) protoOut += c.toString("utf8");
  assert.equal(protoOut, 'event: toString\ndata: { "x": 1 }');

  // An event: line appearing AFTER data: must not be treated as the frame's event header.
  async function* afterDataChunks() {
    yield Buffer.from('data: {"key":"hm","runtime":"hermes"}\nevent: session');
  }
  const afterDataStream = runtimeCompatible(req("/events"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: afterDataChunks(),
  });
  let afterOut = "";
  for await (const c of afterDataStream.body as AsyncIterable<Buffer>) afterOut += c.toString("utf8");
  assert.equal(afterOut, 'data: {"key":"hm","runtime":"hermes"}\nevent: session');
});

test("compatStream invokes inner.return() at most once, drops buffered partial data on cancel, and closes on return error", async () => {
  // Case A: Mid-stream return after reading 1 of 2 frames in a single chunk must call inner.return() once.
  let returnsA = 0;
  let sentA = false;
  const innerA: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => innerA,
    next: async () => {
      if (sentA) return { done: true, value: undefined };
      sentA = true;
      return {
        done: false,
        value: Buffer.from(
          'id: 1\nevent: ping\ndata: {}\n\nid: 2\nevent: ping\ndata: {}\n\n',
        ),
      };
    },
    return: async () => {
      returnsA++;
      return { done: true, value: undefined };
    },
  };
  const bodyA = runtimeCompatible(req("/events"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: innerA,
  }).body as AsyncIterableIterator<Buffer>;
  const first = await bodyA.next();
  assert.equal(first.done, false);
  await bodyA.return!();
  await bodyA.return!();
  assert.equal(returnsA, 1, "inner.return() must be called exactly once even after mid-stream cancel and repeat return()");

  // Case B: Cancelling while a partial frame is buffered and inner.next() is pending must not yield the partial frame.
  let returnsB = 0;
  let stepB = 0;
  let resolvePending!: (v: IteratorResult<Buffer>) => void;
  const innerB: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => innerB,
    next: () => {
      stepB++;
      if (stepB === 1) return Promise.resolve({ done: false, value: Buffer.from('id: 9\nevent: ping\ndata: {"partial":1}') });
      return new Promise<IteratorResult<Buffer>>((resolve) => {
        resolvePending = resolve;
      });
    },
    return: async () => {
      returnsB++;
      resolvePending?.({ done: true, value: undefined });
      return { done: true, value: undefined };
    },
  };
  const bodyB = runtimeCompatible(req("/events"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: innerB,
  }).body as AsyncIterableIterator<Buffer>;
  const pendingNext = bodyB.next();
  // Yield one microtask turn so innerB.next() step 2 is armed while partial bytes sit in pending.
  await Promise.resolve();
  await Promise.resolve();
  await bodyB.return!();
  const ended = await pendingNext;
  assert.equal(ended.done, true, "pending next() must resolve done instead of flushing partial frame after return()");
  assert.equal(returnsB, 1);

  // Case C: If inner.return() rejects, read is still torn down so subsequent next() returns done.
  let chunksAfterFail = 0;
  const innerC: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => innerC,
    next: async () => {
      chunksAfterFail++;
      return { done: false, value: Buffer.from('id: 1\nevent: ping\ndata: {}\n\n') };
    },
    return: async () => {
      throw new Error("inner close failed");
    },
  };
  const bodyC = runtimeCompatible(req("/events"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: innerC,
  }).body as AsyncIterableIterator<Buffer>;
  await assert.rejects(() => bodyC.return!(), /inner close failed/);
  const afterErr = await bodyC.next();
  assert.equal(afterErr.done, true, "next() after failed return() must resolve done");
  assert.equal(chunksAfterFail, 0, "inner.next() must not be called after return()");
});

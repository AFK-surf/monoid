import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { pionNetwork, type NetworkCall } from "../web/src/core/pion-network.ts";
import { openSocket, type Socket } from "../web/src/core/pion-socket.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

function encodeFrame(id: bigint, text: string, bytes?: Uint8Array): Uint8Array {
  return encoder.encode(JSON.stringify({ id: Number(id), text, bytes: bytes ? Array.from(bytes) : undefined }));
}

function decodeFrame(buf: Uint8Array): { id: number; text: string; bytes?: number[] } {
  return JSON.parse(decoder.decode(buf));
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  static throwOnClose = false;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  url: string;
  protocols: string | string[];
  readyState = FakeWebSocket.CONNECTING;
  binaryType = "blob";
  bufferedAmount = 0;
  closeCount = 0;
  sent: unknown[] = [];

  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;

  constructor(url: string, protocols: string | string[] = []) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }

  send(data: unknown) {
    this.sent.push(data);
  }

  close() {
    this.closeCount++;
    if (FakeWebSocket.throwOnClose) {
      throw new Error("websocket close threw");
    }
    this.readyState = FakeWebSocket.CLOSED;
  }

  triggerOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  triggerMessage(data: unknown) {
    this.onmessage?.({ data });
  }

  triggerError() {
    this.onerror?.({});
  }

  triggerClose(code = 1006, reason = "") {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

function installFakeWebSocket(t: TestContext) {
  const original = globalThis.WebSocket;
  FakeWebSocket.instances = [];
  FakeWebSocket.throwOnClose = false;
  (globalThis as unknown as { WebSocket: typeof FakeWebSocket }).WebSocket = FakeWebSocket;
  t.after(() => {
    (globalThis as unknown as { WebSocket: typeof original }).WebSocket = original;
    FakeWebSocket.instances = [];
    FakeWebSocket.throwOnClose = false;
  });
}

function installMockFetch(t: TestContext, impl: typeof fetch) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = original;
  });
}

function makeFakeReader(opts: {
  read: () => Promise<ReadableStreamReadResult<Uint8Array>>;
  cancel?: () => Promise<void>;
  releaseLock?: () => void;
}) {
  return {
    read: opts.read,
    cancel: opts.cancel ?? (async () => {}),
    releaseLock: opts.releaseLock ?? (() => {}),
    closed: new Promise<undefined>(() => {}),
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;
}

function makeFakeResponse(reader: ReadableStreamDefaultReader<Uint8Array> | undefined, onBodyCancel?: () => Promise<void>) {
  return {
    type: "basic",
    status: 200,
    redirected: false,
    headers: new Headers({ "content-type": "application/octet-stream" }),
    body: reader
      ? {
          getReader: () => reader,
          cancel: onBodyCancel ?? (async () => {}),
        }
      : null,
  } as unknown as Response;
}

test("non-finite and sub-millisecond timeouts are ignored instead of looping forever or timing out immediately", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let armedTimers = 0;
  const origSetTimeout = globalThis.setTimeout;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    armedTimers++;
    return origSetTimeout(...args);
  }) as typeof setTimeout;
  t.after(() => {
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
  });

  const pending: PromiseWithResolvers<Response>[] = [];
  installMockFetch(t, () => {
    const p = Promise.withResolvers<Response>();
    pending.push(p);
    return p.promise;
  });

  const network = pionNetwork(encodeFrame);
  const infFetch = network.call(1n, "fetch", { method: "GET", url: "https://example.test/inf", timeoutMs: Infinity });
  const subMsFetch = network.call(2n, "fetch", { method: "GET", url: "https://example.test/sub", timeoutMs: 0.5 });

  let infSettled = false;
  let subMsSettled = false;
  void (infFetch as Promise<Uint8Array>).then(() => { infSettled = true; }, () => { infSettled = true; });
  void (subMsFetch as Promise<Uint8Array>).then(() => { subMsSettled = true; }, () => { subMsSettled = true; });

  assert.equal(armedTimers, 0, "non-finite and sub-millisecond timeouts must not arm timers");

  t.mock.timers.tick(10);
  await settled();
  assert.equal(subMsSettled, false, "sub-millisecond timeout must not expire immediately at 0 ms");
  assert.equal(infSettled, false);

  pending[0]!.resolve(makeFakeResponse(undefined));
  pending[1]!.resolve(makeFakeResponse(undefined));

  const [r1, r2] = await Promise.all([infFetch, subMsFetch]);
  assert.equal(JSON.parse(decodeFrame(r1).text).status, 200);
  assert.equal(JSON.parse(decodeFrame(r2).text).status, 200);
});

test("fetch omits empty Uint8Array body for GET and HEAD while keeping it for POST", async (t) => {
  const seen: { method: string | undefined; hasBody: boolean }[] = [];
  installMockFetch(t, async (_input, init) => {
    const method = init?.method;
    const upper = method?.toUpperCase();
    if ((upper === "GET" || upper === "HEAD") && init?.body !== undefined) {
      throw new TypeError("Request with GET/HEAD method cannot have body");
    }
    seen.push({ method, hasBody: init?.body !== undefined });
    return makeFakeResponse(undefined);
  });

  const network = pionNetwork(encodeFrame);
  await network.call(1n, "fetch", { method: "GET", url: "https://example.test/a" }, new Uint8Array(0));
  await network.call(2n, "fetch", { method: "head", url: "https://example.test/b" }, new Uint8Array(0));
  await network.call(3n, "fetch", { method: "POST", url: "https://example.test/c" }, new Uint8Array(0));

  assert.deepEqual(seen, [
    { method: "GET", hasBody: false },
    { method: "head", hasBody: false },
    { method: "POST", hasBody: true },
  ]);
});

test("ws.open rejects and closes socket without leaking handle when frame throws on open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  installFakeWebSocket(t);
  const network = pionNetwork((id, text, bytes) => {
    if (id === 1n) throw new Error("frame encode failed");
    return encodeFrame(id, text, bytes);
  });

  const openPromise = network.call(1n, "ws.open", { url: "wss://example.test/ws" }) as Promise<Uint8Array>;
  let openErr: unknown;
  void openPromise.catch((e) => { openErr = e; });
  const ws = FakeWebSocket.instances[0]!;
  assert.ok(ws);

  assert.doesNotThrow(() => ws.triggerOpen());
  await settled();
  assert.match(String(openErr), /frame encode failed/);
  assert.equal(ws.closeCount, 1);
  assert.throws(() => network.call(2n, "ws.next", { id: 1 }), /no handle 1/);
});

test("stream.open cleans up reader and aborts without leaking handle if cancelled during frame encoding", async (t) => {
  let cancelCount = 0;
  let capturedSignal: AbortSignal | undefined;
  const reader = makeFakeReader({
    read: () => new Promise(() => {}),
    cancel: async () => {
      cancelCount++;
    },
  });

  installMockFetch(t, async (_input, init) => {
    capturedSignal = init?.signal ?? undefined;
    return makeFakeResponse(reader);
  });

  let network!: ReturnType<typeof pionNetwork>;
  network = pionNetwork((id, text, bytes) => {
    if (id === 1n) {
      // Simulate re-entrant cancellation while encoding the stream.open response.
      network.cancel(JSON.stringify({ id: 1 }));
    }
    return encodeFrame(id, text, bytes);
  });

  const openPromise = network.call(1n, "stream.open", { method: "GET", url: "https://example.test/stream" }) as Promise<Uint8Array>;
  await assert.rejects(openPromise, /cancelled/);
  assert.equal(cancelCount, 1);
  assert.equal(capturedSignal?.aborted, true);
  assert.throws(() => network.call(2n, "stream.read", { id: 1 }), /no handle 1/);
});

test("shutdown isolates throwing releaseLock and aborts every stream and pending fetch", async (t) => {
  const signals: AbortSignal[] = [];
  const cancelResolvers: PromiseWithResolvers<void>[] = [];
  let releaseAttempts = 0;
  let releasedAfterCancel = false;

  installMockFetch(t, async (input, init) => {
    const url = String(input);
    const signal = init!.signal!;
    signals.push(signal);
    if (url.endsWith("/hang")) {
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    const cancelDeferred = Promise.withResolvers<void>();
    cancelResolvers.push(cancelDeferred);
    let cancelSettled = false;
    const reader = makeFakeReader({
      read: () => new Promise(() => {}),
      cancel: () => cancelDeferred.promise.then(() => { cancelSettled = true; }),
      releaseLock() {
        releaseAttempts++;
        if (!cancelSettled) {
          throw new TypeError("Cannot release lock with pending read requests");
        }
        releasedAfterCancel = true;
      },
    });
    return makeFakeResponse(reader);
  });

  const network = pionNetwork(encodeFrame);
  const s1Frame = await (network.call(1n, "stream.open", { method: "GET", url: "https://example.test/s1" }) as Promise<Uint8Array>);
  const s2Frame = await (network.call(2n, "stream.open", { method: "GET", url: "https://example.test/s2" }) as Promise<Uint8Array>);
  const s1 = JSON.parse(decodeFrame(s1Frame).text).id as number;
  const s2 = JSON.parse(decodeFrame(s2Frame).text).id as number;

  const r1 = network.call(3n, "stream.read", { id: s1 }) as Promise<Uint8Array>;
  const r2 = network.call(4n, "stream.read", { id: s2 }) as Promise<Uint8Array>;
  const f3 = network.call(5n, "fetch", { method: "GET", url: "https://example.test/hang" }) as Promise<Uint8Array>;

  assert.doesNotThrow(() => network.shutdown());

  await assert.rejects(r1, /cancelled/);
  await assert.rejects(r2, /cancelled/);
  await assert.rejects(f3, /cancelled/);
  assert.equal(signals.length, 3);
  assert.ok(signals.every((s) => s.aborted), "every stream and pending fetch controller must abort");

  // Once cancel() resolves, deferred releaseLock runs cleanly.
  for (const d of cancelResolvers) d.resolve();
  await settled();
  assert.ok(releaseAttempts >= 2);
  assert.equal(releasedAfterCancel, true);
});

test("stream does not redeliver a buffered chunk when frame throws on stream.read", async (t) => {
  const reads: PromiseWithResolvers<ReadableStreamReadResult<Uint8Array>>[] = [];
  const reader = makeFakeReader({
    read: () => {
      const p = Promise.withResolvers<ReadableStreamReadResult<Uint8Array>>();
      reads.push(p);
      return p.promise;
    },
  });
  installMockFetch(t, async () => makeFakeResponse(reader));

  let failId: bigint | null = null;
  const network = pionNetwork((id, text, bytes) => {
    if (id === failId) throw new Error("frame overflow");
    return encodeFrame(id, text, bytes);
  });

  const opened = await (network.call(1n, "stream.open", { method: "GET", url: "https://example.test/s" }) as Promise<Uint8Array>);
  const streamId = JSON.parse(decodeFrame(opened).text).id as number;

  // Cancel first read before chunk 1 arrives so chunk 1 is buffered in `piece`.
  const firstRead = network.call(2n, "stream.read", { id: streamId }) as Promise<Uint8Array>;
  network.cancel('{"id":2}');
  await assert.rejects(firstRead, /cancelled/);

  reads[0]!.resolve({ done: false, value: new Uint8Array([1, 2]) });
  await settled();

  // Second read hits a frame encoding error while consuming buffered chunk 1.
  failId = 3n;
  const secondRead = network.call(3n, "stream.read", { id: streamId }) as Promise<Uint8Array>;
  await assert.rejects(secondRead, /frame overflow/);

  // Third read must advance to chunk 2 instead of re-receiving chunk 1.
  failId = null;
  const thirdRead = network.call(4n, "stream.read", { id: streamId }) as Promise<Uint8Array>;
  await settled();
  assert.equal(reads.length, 2, "third read must pull next chunk from reader");
  reads[1]!.resolve({ done: false, value: new Uint8Array([3, 4]) });

  const frame3 = decodeFrame(await thirdRead);
  assert.deepEqual(frame3.bytes, [3, 4]);
});

test("stream read rejection still aborts and fails queued readers when releaseLock throws", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let signal!: AbortSignal;
  const firstPull = Promise.withResolvers<ReadableStreamReadResult<Uint8Array>>();
  const reader = makeFakeReader({
    read: () => firstPull.promise,
    releaseLock() {
      throw new TypeError("reader lock already released");
    },
  });
  installMockFetch(t, async (_input, init) => {
    signal = init!.signal!;
    return makeFakeResponse(reader);
  });

  const network = pionNetwork(encodeFrame);
  const opened = await (network.call(1n, "stream.open", { method: "GET", url: "https://example.test/s" }) as Promise<Uint8Array>);
  const streamId = JSON.parse(decodeFrame(opened).text).id as number;

  const r1 = network.call(2n, "stream.read", { id: streamId }) as Promise<Uint8Array>;
  const r2 = network.call(3n, "stream.read", { id: streamId }) as Promise<Uint8Array>;
  let r1Err: unknown;
  let r2Err: unknown;
  void r1.catch((e) => { r1Err = e; });
  void r2.catch((e) => { r2Err = e; });

  firstPull.reject(new Error("connection reset"));
  await settled();
  assert.match(String(r1Err), /connection reset/);
  assert.match(String(r2Err), /connection reset/);
  assert.equal(signal.aborted, true);

  const r3 = network.call(4n, "stream.read", { id: streamId }) as Promise<Uint8Array>;
  await assert.rejects(r3, /connection reset/);
  await settled();
  assert.deepEqual(unhandled, []);
});

test("openSocket fails at most once and detaches handlers when error precedes close before open", (t) => {
  installFakeWebSocket(t);
  const failures: unknown[] = [];
  let openedCount = 0;
  const call: NetworkCall = {
    active: () => true,
    cancellable: true,
    answer() {},
    fail(error) {
      // Do not synchronously invoke call.dispose() to test openSocket's own guard.
      failures.push(error);
    },
    dispose() {},
    deadline() {},
  };

  openSocket({ url: "wss://example.test/ws" }, call, () => {
    openedCount++;
  });
  const ws = FakeWebSocket.instances[0]!;

  ws.triggerError();
  ws.triggerClose(1006, "abnormal");
  ws.triggerOpen();

  assert.equal(failures.length, 1);
  assert.equal(openedCount, 0);
  assert.equal(ws.onopen, null);
  assert.equal(ws.onclose, null);
  assert.equal(ws.onerror, null);
});

test("openSocket settles waiting readers even when ws.close throws", (t) => {
  installFakeWebSocket(t);

  let socketA!: Socket;
  const openCallA: NetworkCall = {
    active: () => true,
    cancellable: true,
    answer() {},
    fail() {},
    dispose() {},
    deadline() {},
  };
  openSocket({ url: "wss://example.test/a" }, openCallA, (s) => { socketA = s; });
  const wsA = FakeWebSocket.instances[0]!;
  wsA.triggerOpen();

  const eventsA: string[] = [];
  const makeReaderCall = (label: string, active = true): NetworkCall => ({
    active: () => active,
    cancellable: true,
    answer(text) { eventsA.push(`${label}:answer:${text}`); },
    fail(err) { eventsA.push(`${label}:fail:${(err as Error).message}`); },
    dispose() {},
    deadline() {},
  });

  socketA.next(makeReaderCall("r1"));
  socketA.next(makeReaderCall("r2"));
  FakeWebSocket.throwOnClose = true;
  assert.doesNotThrow(() => wsA.triggerError());
  assert.deepEqual(eventsA, ["r1:fail:websocket error", 'r2:answer:{"end":true}']);
});

test("openSocket skips inactive readers without dropping queued frames or swallowing close codes", (t) => {
  installFakeWebSocket(t);

  let socketB!: Socket;
  const openCallB: NetworkCall = {
    active: () => true,
    cancellable: true,
    answer() {},
    fail() {},
    dispose() {},
    deadline() {},
  };
  openSocket({ url: "wss://example.test/b" }, openCallB, (s) => { socketB = s; });
  const wsB = FakeWebSocket.instances[0]!;
  wsB.triggerOpen();

  wsB.triggerMessage("keep-me");
  wsB.triggerClose(1008, "policy");

  const answersB: string[] = [];
  const inactiveCall: NetworkCall = {
    active: () => false,
    cancellable: true,
    answer(text) { answersB.push(`inactive:${text}`); },
    fail() { answersB.push("inactive:fail"); },
    dispose() {},
    deadline() {},
  };
  const activeCall: NetworkCall = {
    active: () => true,
    cancellable: true,
    answer(text) { answersB.push(text); },
    fail(err) { answersB.push(`fail:${(err as Error).message}`); },
    dispose() {},
    deadline() {},
  };

  // Inactive reader must not consume the queued frame.
  socketB.next(inactiveCall);
  socketB.next(activeCall);
  // Inactive reader must not consume the terminal close code.
  socketB.next(inactiveCall);
  socketB.next(activeCall);

  assert.deepEqual(answersB, [
    '{"text":"keep-me"}',
    '{"end":true,"code":1008,"reason":"policy"}',
  ]);
});

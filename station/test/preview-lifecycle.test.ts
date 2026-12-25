// Preview HTTP and WebSocket proxy lifecycle (src/jobs/preview.ts):
// streaming request bodies are destroyed on refusal/error/early close, closed ServiceSockets resolve immediately,
// and pumpSocket cancels its close-answer timer and stops writing to the client after returning.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import WebSocket from "ws";
import {
  type ByteSink,
  type ByteSource,
  FRAME_CLOSE,
  FrameReader,
  ServiceSocket,
  frame,
  proxyPreview,
  pumpSocket,
} from "../src/jobs/preview.ts";
import { given } from "./hub-fakes.ts";

class MockWebSocket extends EventEmitter {
  readyState: number;
  protocol: string;
  closeCalls = 0;
  terminateCalls = 0;
  private readonly answerClose: boolean;

  constructor(opts: { readyState?: number; protocol?: string; answerClose?: boolean } = {}) {
    super();
    this.readyState = opts.readyState ?? WebSocket.OPEN;
    this.protocol = opts.protocol ?? "";
    this.answerClose = opts.answerClose ?? true;
  }

  close(code = 1000, reason = "") {
    this.closeCalls++;
    if (this.readyState === WebSocket.CLOSED) return;
    if (this.answerClose) {
      this.readyState = WebSocket.CLOSED;
      this.emit("close", code, Buffer.from(reason));
    } else {
      this.readyState = WebSocket.CLOSING;
    }
  }

  terminate() {
    this.terminateCalls++;
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  }
}

async function drain(body: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

test("proxyPreview destroys streaming Readable body on invalid method and synchronous httpRequest throw", async () => {
  const badMethodBody = new Readable({ read() {} });
  const badMethodAnswer = await proxyPreview("BAD METHOD", [], badMethodBody, 8080, "/", "en", "peer");
  assert.equal(badMethodAnswer.status, 400);
  await drain(badMethodAnswer.body);
  assert.equal(badMethodBody.destroyed, true, "streaming body must be destroyed on bad HTTP method");

  const badPathBody = new Readable({ read() {} });
  const badPathAnswer = await proxyPreview("POST", [], badPathBody, 8080, "/bad path\r\n", "en", "peer");
  assert.equal(badPathAnswer.status, 502);
  await drain(badPathAnswer.body);
  assert.equal(badPathBody.destroyed, true, "streaming body must be destroyed when httpRequest throws synchronously");
});

test("proxyPreview unpipes and destroys streaming Readable body on ECONNREFUSED and early server close", async (t) => {
  // 1. Obtain a guaranteed-closed local port (ECONNREFUSED).
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const refusedBody = new Readable({ read() {} });
  t.after(() => {
    if (!refusedBody.destroyed) refusedBody.destroy();
  });
  const refused = await proxyPreview("POST", [], refusedBody, closedPort, "/upload", "en", "peer");
  assert.equal(refused.status, 502);
  await drain(refused.body);
  assert.equal(refusedBody.destroyed, true, "streaming body must be destroyed on upstream connection error");

  // 2. Server immediately sends 413 and closes the socket before the request body finishes streaming.
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.once("data", () => {
      sock.end("HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const earlyBodyClosed = Promise.withResolvers<void>();
  const earlyBody = new Readable({ read() {} });
  earlyBody.push("chunk-1");
  earlyBody.once("close", () => earlyBodyClosed.resolve());
  t.after(() => {
    if (!earlyBody.destroyed) earlyBody.destroy();
  });

  const early = await proxyPreview("POST", [], earlyBody, port, "/upload", "en", "peer");
  assert.equal(early.status, 413);
  await drain(early.body);
  await given(earlyBodyClosed.promise, "streaming request body closes when upstream finishes early");
  assert.equal(earlyBody.destroyed, true);
});

test("ServiceSocket resolves immediately for an already-closed WebSocket and on repeat next() after close", async () => {
  const alreadyClosed = new MockWebSocket({ readyState: WebSocket.CLOSED });
  const closedSock = new ServiceSocket(alreadyClosed as unknown as WebSocket);
  const first = await Promise.race([closedSock.next(), Promise.resolve("hung" as const)]);
  assert.notEqual(first, "hung", "ServiceSocket.next() must not hang on an already-closed WebSocket");
  assert.deepEqual(first, { kind: "close", code: 1006, reason: Buffer.alloc(0) });

  const second = await Promise.race([closedSock.next(), Promise.resolve("hung" as const)]);
  assert.notEqual(second, "hung", "repeat ServiceSocket.next() after close must not hang");
  assert.deepEqual(second, { kind: "close", code: 1006, reason: Buffer.alloc(0) });

  const openWs = new MockWebSocket({ readyState: WebSocket.OPEN });
  const openSock = new ServiceSocket(openWs as unknown as WebSocket);
  const pending = openSock.next();
  openWs.close(4000, "done");
  assert.deepEqual(await pending, { kind: "close", code: 4000, reason: Buffer.from("done") });
  const repeat = await Promise.race([openSock.next(), Promise.resolve("hung" as const)]);
  assert.deepEqual(repeat, { kind: "close", code: 4000, reason: Buffer.from("done") });
});

test("pumpSocket cancels its close-answer timer as soon as the service answers close", async () => {
  const ws = new MockWebSocket({ readyState: WebSocket.OPEN, answerClose: true });
  const socket = new ServiceSocket(ws as unknown as WebSocket);
  const frames = [frame(FRAME_CLOSE, Buffer.from([0x03, 0xe8]))];
  const source: ByteSource = {
    async read() {
      return frames.shift() ?? null;
    },
  };
  const written: Buffer[] = [];
  let finished = 0;
  const sink: ByteSink = {
    async write(b) {
      written.push(b);
    },
    async finish() {
      finished++;
    },
  };

  let armed = 0;
  let cancelled = 0;
  await pumpSocket(socket, new FrameReader(source), sink, {
    after(_ms: number, _f: () => void) {
      armed++;
      return () => {
        cancelled++;
      };
    },
  });

  assert.equal(ws.closeCalls, 1);
  assert.equal(written.length, 1);
  assert.equal(finished, 1);
  assert.equal(armed, 1, "close-answer timer must be armed via cancellable after()");
  assert.equal(cancelled, 1, "close-answer timer must be cancelled once service answers close");
});

test("pumpSocket does not write or finish toClient after returning on close-answer timeout", async () => {
  const ws = new MockWebSocket({ readyState: WebSocket.OPEN, answerClose: false });
  const socket = new ServiceSocket(ws as unknown as WebSocket);
  const frames = [frame(FRAME_CLOSE, Buffer.from([0x03, 0xe8]))];
  const source: ByteSource = {
    async read() {
      return frames.shift() ?? null;
    },
  };

  let writes = 0;
  let finishes = 0;
  const sink: ByteSink = {
    async write() {
      writes++;
    },
    async finish() {
      finishes++;
    },
  };

  const timerArmed = Promise.withResolvers<() => void>();
  let cancelled = 0;
  const pump = pumpSocket(socket, new FrameReader(source), sink, {
    after(_ms: number, f: () => void) {
      timerArmed.resolve(f);
      return () => {
        cancelled++;
      };
    },
  });

  const armed = await Promise.race([
    timerArmed.promise,
    pump.then(() => null),
  ]);
  if (armed !== null) armed();
  await pump;
  // Yield a turn so any post-terminate `down` continuation runs before assertions.
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(ws.terminateCalls, 1);
  assert.notEqual(armed, null, "close-answer timer must be armed via cancellable after()");
  assert.equal(cancelled, 1);
  assert.equal(writes, 0, "down must not write FRAME_CLOSE after close-answer timeout");
  assert.equal(finishes, 0, "down must not call toClient.finish() after close-answer timeout");
});

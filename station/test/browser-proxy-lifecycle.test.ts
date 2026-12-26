import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import WebSocket from "ws";
import { Gate, type GateParts } from "../src/browser/gate.ts";
import { browserDoor, pass, sessionOfPath, sessionPath } from "../src/browser/proxy.ts";

function fakeGateParts(): GateParts {
  return { context: "ctx-1", contextOf: () => "ctx-1" };
}

function makeFakeWs(readyState: number = WebSocket.OPEN) {
  const ee = new EventEmitter() as EventEmitter & {
    readyState: number;
    sent: unknown[];
    closes: number;
    terminates: number;
    send: (data: unknown, optsOrCb?: unknown, cb?: (err?: Error) => void) => void;
    close: () => void;
    terminate: () => void;
  };
  ee.readyState = readyState;
  ee.sent = [];
  ee.closes = 0;
  ee.terminates = 0;
  ee.send = (data, optsOrCb, cb) => {
    ee.sent.push(data);
    const done = typeof optsOrCb === "function" ? (optsOrCb as (err?: Error) => void) : cb;
    done?.();
  };
  ee.close = () => {
    ee.closes++;
    ee.readyState = WebSocket.CLOSED;
  };
  ee.terminate = () => {
    ee.terminates++;
    ee.readyState = WebSocket.CLOSED;
  };
  return ee;
}

test("sessionOfPath rejects base64url segments over 4096 bytes", () => {
  const maxOk = "a".repeat(3072);
  const okPath = sessionPath(maxOk);
  assert.equal(okPath.length - "/browser/".length, 4096);
  assert.equal(sessionOfPath(okPath), maxOk);

  const tooLong = "a".repeat(3073);
  const badPath = sessionPath(tooLong);
  assert.ok(badPath.length - "/browser/".length > 4096);
  assert.equal(sessionOfPath(badPath), null);
});

test("browserDoor.upgrade replies 502 instead of rejecting when opened.ws is an invalid URL", async () => {
  const route = browserDoor({
    open: async () => ({ ws: "not-a-valid-ws-url", gate: fakeGateParts() }),
  });
  const socket = new PassThrough();
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  const req = { url: sessionPath("chat:bad-ws"), headers: {} } as IncomingMessage;

  await route.upgrade!(req, socket, Buffer.alloc(0));

  const reply = Buffer.concat(chunks).toString("utf8");
  assert.match(reply, /^HTTP\/1\.1 502 /);
  assert.equal(socket.writableEnded, true);
});

test("browserDoor.upgrade aborts pending DevTools connect immediately when the client socket closes", async (t) => {
  const accepted: Socket[] = [];
  let onAccepted!: (s: Socket) => void;
  const acceptedP = new Promise<Socket>((resolve) => {
    onAccepted = resolve;
  });
  const server = createTcpServer((s) => {
    accepted.push(s);
    onAccepted(s);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => {
    for (const s of accepted) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;

  const route = browserDoor({
    open: async () => ({ ws: `ws://127.0.0.1:${port}/devtools/browser/slow`, gate: fakeGateParts() }),
  });
  const socket = new PassThrough();
  const req = { url: sessionPath("chat:early-close"), headers: {} } as IncomingMessage;

  const upgrading = route.upgrade!(req, socket, Buffer.alloc(0));
  const upstreamPeer = await acceptedP;
  const peerClosed = new Promise<void>((resolve) => upstreamPeer.once("close", () => resolve()));

  // Client disconnects before DevTools replies to the HTTP upgrade.
  socket.destroy();
  await upgrading;
  await peerClosed;
});

test("pass closes peer when one side is already non-OPEN, guards send failures, and closes both sides when close throws", () => {
  // 1. Upstream already CLOSED when pass() attaches must immediately close client.
  {
    const client = makeFakeWs(WebSocket.OPEN);
    const upstream = makeFakeWs(WebSocket.CLOSED);
    pass(client as unknown as WebSocket, upstream as unknown as WebSocket, new Gate(fakeGateParts()));
    assert.equal(client.closes, 1);
  }

  // 2. Synchronous throw from upstream.send inside client message handler must not throw and must close both sides.
  {
    const client = makeFakeWs(WebSocket.OPEN);
    const upstream = makeFakeWs(WebSocket.OPEN);
    upstream.send = () => {
      throw new Error("EPIPE");
    };
    pass(client as unknown as WebSocket, upstream as unknown as WebSocket, new Gate(fakeGateParts()));
    assert.doesNotThrow(() => {
      client.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "Browser.getVersion" })), false);
    });
    assert.equal(client.closes, 1);
    assert.equal(upstream.closes, 1);
  }

  // 3. Async error callback from client.send closes both peers cleanly.
  {
    const client = makeFakeWs(WebSocket.OPEN);
    const upstream = makeFakeWs(WebSocket.OPEN);
    client.send = (_data, optsOrCb, cb) => {
      const done = typeof optsOrCb === "function" ? (optsOrCb as (err?: Error) => void) : cb;
      done?.(new Error("ECONNRESET"));
    };
    pass(client as unknown as WebSocket, upstream as unknown as WebSocket, new Gate(fakeGateParts()));
    client.emit("message", Buffer.from(JSON.stringify({ id: 2, method: "Target.getBrowserContexts" })), false);
    assert.equal(client.closes, 1);
    assert.equal(upstream.closes, 1);
  }

  // 4. Synchronous throw from client.send on upstream binary passthrough closes both sides without crashing.
  {
    const client = makeFakeWs(WebSocket.OPEN);
    const upstream = makeFakeWs(WebSocket.OPEN);
    client.send = () => {
      throw new Error("ERR_STREAM_DESTROYED");
    };
    pass(client as unknown as WebSocket, upstream as unknown as WebSocket, new Gate(fakeGateParts()));
    assert.doesNotThrow(() => {
      upstream.emit("message", Buffer.from([1, 2, 3]), true);
    });
    assert.equal(client.closes, 1);
    assert.equal(upstream.closes, 1);
  }

  // 5. Synchronous throw from client.close() inside end() must still terminate client and close upstream.
  {
    const client = makeFakeWs(WebSocket.OPEN);
    const upstream = makeFakeWs(WebSocket.OPEN);
    client.close = () => {
      client.closes++;
      throw new Error("close failed");
    };
    const end = pass(client as unknown as WebSocket, upstream as unknown as WebSocket, new Gate(fakeGateParts()));
    assert.doesNotThrow(() => end());
    assert.equal(client.closes, 1);
    assert.equal(client.terminates, 1);
    assert.equal(upstream.closes, 1);
  }
});

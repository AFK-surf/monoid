import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { Cloud } from "../src/cloud/state.ts";
import { HttpRefusal, PEER_HTTP_ALPN, PeerHttp, serveHttp } from "../src/mesh/peer-http.ts";
import type { Connection, Endpoint, Stream } from "../src/mesh/native.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCloud(selfId: string, peerId: string, extras: Record<string, unknown> = {}): any {
  const peers = [
    { id: selfId, name: "Here" },
    { id: peerId, name: "Studio" },
  ];
  return Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "ws-1", workspace_name: "ws-1", name: "Here", station: selfId, peers, revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    listeners: new Set(),
    relays: () => [],
    ...extras,
  });
}

function fakeStream(chunks: (Buffer | null)[], opts: { onWrite?: (b: Buffer) => Promise<void>; onFinish?: () => Promise<void>; onReset?: (code: number) => void; stopped?: Promise<void> } = {}): Stream {
  let i = 0;
  return {
    async read() {
      if (i >= chunks.length) return null;
      return chunks[i++]!;
    },
    async write(b: Buffer) {
      if (opts.onWrite) return opts.onWrite(b);
    },
    async finish() {
      if (opts.onFinish) return opts.onFinish();
    },
    async reset(code: number) {
      opts.onReset?.(code);
    },
    stopped() {
      return opts.stopped ?? new Promise<void>(() => {});
    },
  } as unknown as Stream;
}

function fakeConn(remoteId: string, streams: Stream[], opts: { onClose?: () => void } = {}): Connection {
  let idx = 0;
  let closed = false;
  return {
    remoteId: () => remoteId,
    alpn: () => PEER_HTTP_ALPN,
    isClosed: () => closed,
    close: () => {
      closed = true;
      opts.onClose?.();
    },
    async openBi() {
      const s = streams[idx++];
      if (!s) throw new Error("no stream");
      return s;
    },
    async acceptBi() {
      return streams[idx++] ?? null;
    },
    paths: () => [],
  } as unknown as Connection;
}

test("PeerHttp.close() stops in-flight stream() before dialing and rejects subsequent calls", async () => {
  const gate = deferred<void>();
  let dials = 0;
  const endpoint = {
    id: () => "self-1",
    connect: () => {
      dials++;
      return Promise.resolve(fakeConn("peer-1", []));
    },
  } as unknown as Endpoint;
  const cloud = makeCloud("self-1", "peer-1", { rigFirst: () => gate.promise });
  const http = new PeerHttp(endpoint, cloud, (id) => ({ id }));

  const pending = http.tunnel("Studio", 8080);
  await Promise.resolve();
  http.close();
  gate.resolve();

  await assert.rejects(pending, (err: unknown) => err instanceof HttpRefusal && err.status === 503);
  assert.equal(dials, 0, "must not dial endpoint after close()");
  await assert.rejects(http.tunnel("Studio", 8080), (err: unknown) => err instanceof HttpRefusal && err.status === 503);
  assert.equal(dials, 0);
});

test("PeerHttp.upgrade() resets remote stream when handleUpgrade rejects invalid headers and skips dialing destroyed sockets", async () => {
  let resets = 0;
  let dials = 0;
  const peerStream = fakeStream([Buffer.from(JSON.stringify({ status: 101, headers: [] }) + "\n")], {
    onReset: () => void resets++,
  });
  const endpoint = {
    id: () => "self-1",
    connect: async () => {
      dials++;
      return fakeConn("peer-1", [peerStream]);
    },
  } as unknown as Endpoint;
  const cloud = makeCloud("self-1", "peer-1");
  const http = new PeerHttp(endpoint, cloud, (id) => ({ id }));
  const target = { station: "Studio", given: "Studio", port: 8080, path: "/ws" };

  // Already destroyed socket must not dial remote station.
  const dead = new PassThrough();
  dead.destroy();
  await http.upgrade({ headers: { upgrade: "websocket" }, rawHeaders: ["Upgrade", "websocket"] } as unknown as IncomingMessage, dead, Buffer.alloc(0), target);
  assert.equal(dials, 0, "destroyed socket must not trigger remote dial");

  // Malformed WebSocket upgrade (missing sec-websocket-key): ws rejects without invoking callback; stream must be reset.
  const badSocket = new PassThrough();
  const badReq = {
    method: "GET",
    url: "/peer/Studio/8080/ws",
    headers: { upgrade: "websocket" },
    rawHeaders: ["Upgrade", "websocket"],
  } as unknown as IncomingMessage;
  await http.upgrade(badReq, badSocket, Buffer.alloc(0), target);
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
  assert.equal(resets, 1, "remote peer stream must be reset when handleUpgrade rejects the handshake");
  http.close();
});

test("PeerHttp.request() finishes already-ended upload, orders writes before finish, cleans listeners, and removes res close handler", async () => {
  const writeStarted = deferred<void>();
  const writeGate = deferred<void>();
  const finishB = deferred<void>();
  let wrotePayload = false;
  let finishCalledBeforeWrite = false;
  let finishes = 0;
  const streamA = fakeStream([Buffer.from(JSON.stringify({ status: 200, headers: [] }) + "\nok")], {
    onFinish: async () => void finishes++,
  });
  const streamB = fakeStream([Buffer.from(JSON.stringify({ status: 200, headers: [] }) + "\nok")], {
    onWrite: async (b) => {
      if (b.toString().includes("payload")) {
        writeStarted.resolve();
        await writeGate.promise;
        wrotePayload = true;
      }
    },
    onFinish: async () => {
      if (!wrotePayload) finishCalledBeforeWrite = true;
      finishes++;
      finishB.resolve();
    },
  });
  const streamC = fakeStream([Buffer.from(JSON.stringify({ status: 200, headers: [] }) + "\nok")]);
  const conn = fakeConn("peer-1", [streamA, streamB, streamC]);
  const endpoint = { id: () => "self-1", connect: async () => conn } as unknown as Endpoint;
  const http = new PeerHttp(endpoint, makeCloud("self-1", "peer-1"), (id) => ({ id }));
  const target = { station: "Studio", given: "Studio", port: 8080, path: "/echo" };

  const makeRes = () => {
    const res = new EventEmitter() as any;
    res.headersSent = false;
    res.destroyed = false;
    res.writableFinished = false;
    res.writableEnded = false;
    res.writeHead = () => {
      res.headersSent = true;
      return res;
    };
    res.flushHeaders = () => {};
    res.write = () => true;
    res.end = () => {
      res.writableEnded = true;
      res.writableFinished = true;
      return res;
    };
    res.destroy = () => {
      res.destroyed = true;
    };
    return res as ServerResponse & EventEmitter;
  };

  // A: req already ended before request() calls upload(), and res close listener is cleaned up after completion.
  const reqAStream = new PassThrough();
  const reqA = Object.assign(reqAStream, {
    method: "POST",
    headers: { "content-length": "5" },
    rawHeaders: ["Content-Length", "5"],
  });
  const reqAEnded = new Promise<void>((r) => reqA.once("end", r));
  reqA.resume();
  reqA.end();
  await reqAEnded;
  assert.equal(reqA.readableEnded, true);
  const resA = makeRes();
  await http.request(reqA as unknown as IncomingMessage, resA, target);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(finishes, 1, "already-ended request must still call stream.finish()");
  assert.equal(resA.listenerCount("close"), 0, "res close listener must be removed after request finishes");

  // B: 'end' arrives while stream.write(chunk) is still pending; stream.finish() must wait for write completion.
  const reqB = new EventEmitter() as any;
  const attachedB = deferred<void>();
  reqB.once("newListener", (ev: string) => {
    if (ev === "data") attachedB.resolve();
  });
  reqB.method = "POST";
  reqB.headers = { "content-length": "7" };
  reqB.rawHeaders = ["Content-Length", "7"];
  reqB.readableEnded = false;
  reqB.destroyed = false;
  reqB.complete = false;
  reqB.pause = () => {};
  reqB.resume = () => {};
  const resB = makeRes();
  const doneB = http.request(reqB, resB, target);
  await attachedB.promise;
  // Let upload() finish registering end/error/close listeners in the same turn.
  await Promise.resolve();
  reqB.emit("data", Buffer.from("payload"));
  await writeStarted.promise;
  reqB.readableEnded = true;
  reqB.complete = true;
  reqB.emit("end");
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(finishCalledBeforeWrite, false, "stream.finish() must wait until in-flight stream.write() resolves");
  assert.equal(finishes, 1, "stream.finish() must not run before stream.write() completes");
  writeGate.resolve();
  await finishB.promise;
  await doneB;
  assert.equal(finishes, 2);

  // C: aborted request emits 'close' without 'end'; upload must clean up req listeners.
  const reqC = new EventEmitter() as any;
  const attachedC = deferred<void>();
  reqC.once("newListener", (ev: string) => {
    if (ev === "data") attachedC.resolve();
  });
  reqC.method = "POST";
  reqC.headers = { "content-length": "10" };
  reqC.rawHeaders = ["Content-Length", "10"];
  reqC.readableEnded = false;
  reqC.destroyed = false;
  reqC.complete = false;
  reqC.pause = () => {};
  reqC.resume = () => {};
  const resC = makeRes();
  const doneC = http.request(reqC, resC, target);
  await attachedC.promise;
  await Promise.resolve();
  assert.equal(reqC.listenerCount("data"), 1);
  reqC.destroyed = true;
  reqC.emit("close");
  await doneC;
  assert.equal(reqC.listenerCount("data"), 0, "aborted request must detach data listener");
  assert.equal(reqC.listenerCount("end"), 0, "aborted request must detach end listener");

  http.close();
});

test("PeerHttp.request() does not hang in drained() when res becomes destroyed during write", async () => {
  const peerStream = fakeStream([Buffer.from(JSON.stringify({ status: 200, headers: [] }) + "\nhello-body")]);
  const conn = fakeConn("peer-1", [peerStream]);
  const endpoint = { id: () => "self-1", connect: async () => conn } as unknown as Endpoint;
  const http = new PeerHttp(endpoint, makeCloud("self-1", "peer-1"), (id) => ({ id }));
  const target = { station: "Studio", given: "Studio", port: 8080, path: "/x" };

  const req = Object.assign(new PassThrough(), {
    method: "GET",
    headers: {},
    rawHeaders: [] as string[],
  });
  req.end();

  const res = new EventEmitter() as any;
  res.headersSent = false;
  res.destroyed = false;
  res.writableFinished = false;
  res.writableEnded = false;
  res.writeHead = () => {
    res.headersSent = true;
    return res;
  };
  res.flushHeaders = () => {};
  res.write = () => {
    // Destroyed mid-write with no subsequent drain/close event: drained() must not hang.
    res.destroyed = true;
    return false;
  };
  res.end = () => res;
  res.destroy = () => {
    res.destroyed = true;
  };

  const outcome = await Promise.race([
    http.request(req as unknown as IncomingMessage, res, target).then(() => "done"),
    new Promise<string>((r) => setImmediate(() => setImmediate(() => setImmediate(() => r("hung"))))),
  ]);
  assert.equal(outcome, "done", "drained(res) must resolve immediately when res is destroyed");
  assert.equal(res.listenerCount("drain"), 0);
  http.close();
});

test("serveHttp terminates opened upstream WebSocket when writing 101 head fails (Pion peer_http.pion:183 parity)", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", r));
  const port = (wss.address() as AddressInfo).port;
  const closed = deferred<void>();
  const writeFailed = deferred<void>();
  wss.on("connection", (ws) => {
    ws.on("close", () => closed.resolve());
  });
  try {
    const reqHead = JSON.stringify({ workspace: "ws-1", port, path: "/ws", socket: true, headers: [] }) + "\n";
    const s = fakeStream([Buffer.from(reqHead)], {
      onWrite: async () => {
        writeFailed.resolve();
        throw new Error("peer stream broken");
      },
    });
    const conn = fakeConn("peer-1", [s]);
    await serveHttp(conn, makeCloud("self-1", "peer-1"));
    await writeFailed.promise;
    const result = await Promise.race([
      closed.promise.then(() => "closed"),
      new Promise<string>((r) => setImmediate(() => setImmediate(() => setImmediate(() => setImmediate(() => r("leaked")))))),
    ]);
    assert.equal(result, "closed", "upstream ServiceSocket must be terminated when writeLine(101) fails");
  } finally {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

test("serveHttp destroys upstream HTTP response body when writing response fails (Pion peer_http.pion:253 parity)", async () => {
  const closed = deferred<void>();
  const started = deferred<void>();
  const writeFailed = deferred<void>();
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("open-stream");
    res.on("close", () => closed.resolve());
    started.resolve();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const reqHead = JSON.stringify({ workspace: "ws-1", port, method: "GET", path: "/stream", headers: [], body: false }) + "\n";
    const s = fakeStream([Buffer.from(reqHead)], {
      onWrite: async () => {
        writeFailed.resolve();
        throw new Error("peer stream broken");
      },
      // Simulate stream.stopped() never resolving so only finally cleanup can close got.body.
      stopped: new Promise<void>(() => {}),
    });
    const conn = fakeConn("peer-1", [s]);
    await serveHttp(conn, makeCloud("self-1", "peer-1"));
    await started.promise;
    await writeFailed.promise;
    const result = await Promise.race([
      closed.promise.then(() => "closed"),
      new Promise<string>((r) => setImmediate(() => setImmediate(() => setImmediate(() => setImmediate(() => r("leaked")))))),
    ]);
    assert.equal(result, "closed", "upstream HTTP body must be destroyed when stream write fails");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { Duplex } from "node:stream";
import { test } from "node:test";
import WebSocket from "ws";
import { CLOUD_ORIGIN, CloudTransport, dialCloud, type DialIO } from "../src/cloud/transport.ts";

const entry = { origin: CLOUD_ORIGIN, host: "entry.test", port: 24443 };

class FakeTLS extends Duplex {
  encrypted = true;
  alpnProtocol = "http/1.1";
  writes = "";
  written?: (bytes: string) => void;
  _read() {}
  _write(chunk: Buffer, _encoding: string, done: () => void) {
    this.writes += chunk.toString();
    this.written?.(this.writes);
    done();
  }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  setTimeout() { return this; }
  ref() { return this; }
  unref() { return this; }
}

function rig() {
  let now = 0;
  const waits = new Set<{ at: number; f: () => void }>();
  const attempts: { host: string; port: number; servername: string; socket: FakeTLS }[] = [];
  const told = new EventEmitter();
  const io: DialIO = {
    after: (ms, f) => {
      const w = { at: now + ms, f };
      waits.add(w);
      return () => void waits.delete(w);
    },
    tls: (host, port, servername) => {
      const socket = new FakeTLS();
      attempts.push({ host, port, servername, socket });
      told.emit("dial", socket);
      return socket;
    },
  };
  return {
    io,
    attempts,
    waits,
    async dial(index = 0): Promise<FakeTLS> {
      while (!attempts[index]) await once(told, "dial");
      return attempts[index]!.socket;
    },
    advance(ms: number) {
      now += ms;
      for (const w of [...waits]) if (w.at <= now && waits.delete(w)) w.f();
    },
  };
}

test("dialCloud starts entry immediately and fails fast when TLS sockets close cleanly before handshake", () => {
  const r = rig();
  const results: unknown[] = [];
  dialCloud(r.io, CLOUD_ORIGIN, entry, 10_000, (error, socket) => results.push(error ?? socket));

  assert.equal(r.attempts.length, 1);
  // Clean TCP EOF before TLS handshake emits "close" without "error".
  r.attempts[0]!.socket.emit("close");
  assert.equal(r.attempts.length, 2, "clean close on direct socket must start regional entry immediately");
  assert.equal(r.attempts[1]!.host, entry.host);

  r.attempts[1]!.socket.emit("close");
  assert.equal(results.length, 1, "clean close on all candidates must fail fast without waiting for budget timeout");
  assert.ok(results[0] instanceof AggregateError);
  assert.equal((results[0] as AggregateError).errors.length, 2);
  assert.equal(r.waits.size, 0, "all timers must be cleared on failure");
});

test("dialCloud does not double-record close after error and detaches close listener from winning socket", () => {
  const r = rig();
  const errs: unknown[] = [];
  dialCloud(r.io, CLOUD_ORIGIN, entry, 10_000, (error) => errs.push(error));
  r.attempts[0]!.socket.emit("error", new Error("direct reset"));
  r.attempts[0]!.socket.emit("close");
  r.attempts[1]!.socket.emit("error", new Error("entry reset"));
  r.attempts[1]!.socket.emit("close");
  assert.equal(errs.length, 1);
  assert.ok(errs[0] instanceof AggregateError);
  assert.equal((errs[0] as AggregateError).errors.length, 2, "destroy/close after error must not append duplicate failures");

  const r2 = rig();
  let winner: FakeTLS | undefined;
  dialCloud(r2.io, CLOUD_ORIGIN, entry, 10_000, (error, socket) => {
    assert.equal(error, null);
    winner = socket as FakeTLS;
  });
  r2.advance(1000);
  r2.attempts[1]!.socket.emit("secureConnect");
  assert.equal(winner, r2.attempts[1]!.socket);
  assert.equal(winner!.listenerCount("close"), 0, "winning socket must not keep handshake close listener");
  assert.equal(r2.attempts[0]!.socket.listenerCount("secureConnect"), 0, "losing socket must detach secureConnect listener");
  assert.equal(r2.attempts[0]!.socket.listenerCount("close"), 0, "losing socket must detach close listener");
});

test("CloudTransport.close aborts in-flight WebSocket HTTP Upgrade and clears its 20s deadline timer", async () => {
  const r = rig();
  const owner = new CloudTransport(() => entry, undefined, r.io);
  const socket = owner.websocket("wss://app.still.fail/v1/stations/connect", {}, WebSocket);
  let closeFired = false;
  socket.once("close", () => { closeFired = true; });
  socket.on("error", () => {});

  try {
    const tls = await r.dial();
    // TLS finishes, leaving the WebSocket stalled in HTTP Upgrade waiting for 101.
    tls.emit("secureConnect");
    assert.equal(r.waits.size, 1, "20s upgrade deadline timer is active while Upgrade is pending");

    await owner.close();
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));

    assert.equal(tls.destroyed, true, "closing transport must destroy socket stuck in HTTP Upgrade");
    assert.equal(r.waits.size, 0, "closing transport must cancel the 20s upgrade deadline timer");
    assert.equal(closeFired, true, "closing transport must terminate upgrading WebSocket");
  } finally {
    socket.terminate();
  }
});

test("CloudTransport.websocket does not arm timers after close and detaches handshake listeners on open", async () => {
  const rClosed = rig();
  const closedOwner = new CloudTransport(() => entry, undefined, rClosed.io);
  await closedOwner.close();

  const rejected = closedOwner.websocket("wss://app.still.fail/v1/stations/connect", {}, WebSocket);
  rejected.on("error", () => {});
  try {
    assert.equal(rClosed.waits.size, 0, "websocket on a closed transport must not arm a 20s deadline timer");
    assert.equal(rClosed.attempts.length, 0);
  } finally {
    rejected.terminate();
  }

  const rOpen = rig();
  const openOwner = new CloudTransport(() => entry, undefined, rOpen.io);
  const socket = openOwner.websocket("wss://app.still.fail/v1/stations/connect", {}, WebSocket);
  const onErr = () => {};
  socket.on("error", onErr);
  try {
    const tls = await rOpen.dial();
    const opened = once(socket, "open");
    tls.written = (bytes) => {
      if (!bytes.includes("\r\n\r\n")) return;
      const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(bytes)![1]!;
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      tls.push(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    };
    tls.emit("secureConnect");
    await opened;

    assert.equal(rOpen.waits.size, 0, "upgrade deadline timer clears on open");
    assert.equal(socket.listenerCount("error"), 1, "open socket must not retain temporary handshake error listener");
    assert.equal(socket.listenerCount("close"), 0, "open socket must not retain temporary handshake close listener");
  } finally {
    socket.terminate();
    await openOwner.close();
  }
});

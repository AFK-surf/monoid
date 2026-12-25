import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import test from "node:test";
import type { AndroidTvControlServer } from "../src/devices/android-tv/server.ts";
import { reachDevice } from "../src/devices/connect.ts";

function fakeUpstream(onWrite?: (chunk: Buffer) => void) {
  const received: Buffer[] = [];
  let ended = false;
  const stream = new Duplex({
    allowHalfOpen: true,
    read() {},
    write(chunk: Buffer, _encoding, cb) {
      const buf = Buffer.from(chunk);
      received.push(buf);
      onWrite?.(buf);
      cb();
    },
    final(cb) {
      ended = true;
      cb();
    },
  });
  stream.on("error", () => {});
  return { stream, received, isEnded: () => ended };
}

function fakeAndroidTv(impl: {
  open?: () => Duplex;
  ensureAdbConnected?: () => Promise<{ serial: string }>;
  openRawAdbConnection?: () => Promise<Duplex>;
}) {
  return {
    open: impl.open ?? (() => fakeUpstream().stream),
    ensureAdbConnected: impl.ensureAdbConnected ?? (async () => ({ serial: "10.0.0.1:5555" })),
    openRawAdbConnection: impl.openRawAdbConnection ?? (async () => fakeUpstream().stream),
  } as unknown as AndroidTvControlServer;
}

const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

test("reachAndroidTv destroy drains pending writes and end immediately while ADB connect is still in flight", async () => {
  let resolveAdb!: () => void;
  const adbReady = new Promise<void>((resolve) => { resolveAdb = resolve; });
  let openRawCalls = 0;

  const tv = fakeAndroidTv({
    ensureAdbConnected: async () => {
      await adbReady;
      return { serial: "10.0.0.1:5555" };
    },
    openRawAdbConnection: async () => {
      openRawCalls += 1;
      return fakeUpstream().stream;
    },
  });

  const demux = await reachDevice(
    { id: "tv-1", kind: "android_tv", target: "10.0.0.1:6466", name: "TV", protocols: ["adb"] },
    undefined,
    tv,
  );

  let w1Calls = 0;
  let w2Calls = 0;
  let endCalls = 0;
  let w1Err: Error | null | undefined;
  let w2Err: Error | null | undefined;

  demux.write(Buffer.from("000c"), (err) => { w1Calls += 1; w1Err = err; });
  demux.write(Buffer.from("host:version"), (err) => { w2Calls += 1; w2Err = err; });
  demux.end(() => { endCalls += 1; });

  demux.destroy(new Error("caller aborted"));
  await flushMicrotasks();

  // All caller callbacks must settle immediately on destroy, not hang waiting for ADB connect.
  assert.equal(w1Calls, 1);
  assert.equal(w2Calls, 1);
  assert.equal(endCalls, 1);
  assert.ok(w1Err instanceof Error);
  assert.ok(w2Err instanceof Error);

  // When the slow ADB connect eventually resolves after destroy, no raw ADB socket is opened and callbacks are not re-invoked.
  resolveAdb();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(openRawCalls, 0);
  assert.equal(w1Calls, 1);
  assert.equal(w2Calls, 1);
  assert.equal(endCalls, 1);
});

test("reachAndroidTv drains queued pendingWrites and pendingFinal and destroys late upstream when destroyed during raw open", async () => {
  let resolveRaw!: () => void;
  const rawReady = new Promise<void>((resolve) => { resolveRaw = resolve; });
  const lateUpstream = fakeUpstream();

  const tv = fakeAndroidTv({
    ensureAdbConnected: async () => ({ serial: "10.0.0.1:5555" }),
    openRawAdbConnection: async () => {
      await rawReady;
      return lateUpstream.stream;
    },
  });

  const demux = await reachDevice(
    { id: "tv-2", kind: "android_tv", target: "10.0.0.1:6466", name: "TV", protocols: ["adb"] },
    undefined,
    tv,
  );

  const internal = demux as unknown as {
    _write(chunk: Buffer, enc: BufferEncoding | "buffer", cb: (err?: Error | null) => void): void;
    _final(cb: (err?: Error | null) => void): void;
  };
  let p1Err: Error | null | undefined;
  let p2Err: Error | null | undefined;
  let pFinalErr: Error | null | undefined;
  let p1Calls = 0;
  let p2Calls = 0;
  let pFinalCalls = 0;

  internal._write(Buffer.from("000c"), "buffer", (err) => { p1Calls += 1; p1Err = err; });
  internal._write(Buffer.from("host:version"), "buffer", (err) => { p2Calls += 1; p2Err = err; });
  internal._final((err) => { pFinalCalls += 1; pFinalErr = err; });

  // Wait for ensureAdbConnected to resolve so openRawAdbConnection is in flight before destroy.
  await flushMicrotasks();

  demux.destroy();
  resolveRaw();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(lateUpstream.stream.destroyed, true);
  assert.equal(lateUpstream.received.length, 0);
  assert.equal(p1Calls, 1);
  assert.equal(p2Calls, 1);
  assert.equal(pFinalCalls, 1);
  assert.ok(p1Err instanceof Error);
  assert.ok(p2Err instanceof Error);
  assert.ok(pFinalErr instanceof Error);
});

test("reachAndroidTv turns synchronous androidTv.open throws into stream errors instead of throwing out of write", async () => {
  const tv = fakeAndroidTv({
    open: () => {
      throw new Error("control channel unavailable");
    },
  });

  const demux = await reachDevice(
    { id: "tv-3", kind: "android_tv", target: "10.0.0.1:6466", name: "TV", protocols: ["atv_remote"] },
    undefined,
    tv,
  );

  let writeErr: Error | null | undefined;
  assert.doesNotThrow(() => {
    demux.write(Buffer.from("GET /status HTTP/1.1\r\n\r\n"), (err) => { writeErr = err; });
  });
  await flushMicrotasks();
  await flushMicrotasks();

  assert.ok(writeErr instanceof Error);
  assert.match(writeErr.message, /control channel unavailable/);
  assert.equal(demux.destroyed, true);
});

test("reachAndroidTv demuxes ADB and HTTP traffic cleanly and forwards responses", async () => {
  const adbUp = fakeUpstream();
  const httpUp = fakeUpstream();
  const tv = fakeAndroidTv({
    open: () => httpUp.stream,
    openRawAdbConnection: async () => adbUp.stream,
  });

  // ADB route (4-byte hex frame header split across two writes)
  const adbDemux = await reachDevice(
    { id: "tv-adb", kind: "android_tv", target: "10.0.0.1:6466", name: "TV", protocols: ["adb"] },
    undefined,
    tv,
  );
  const adbReply: Buffer[] = [];
  adbDemux.on("data", (c: Buffer) => adbReply.push(c));
  adbDemux.resume();
  adbDemux.write(Buffer.from("00"));
  adbDemux.write(Buffer.from("0chost:version"));
  adbDemux.end();
  await flushMicrotasks();
  await flushMicrotasks();
  adbUp.stream.push(Buffer.from("OKAY00040029"));
  adbUp.stream.push(null);
  await flushMicrotasks();

  assert.equal(Buffer.concat(adbUp.received).toString("ascii"), "000chost:version");
  assert.equal(adbUp.isEnded(), true);
  assert.equal(Buffer.concat(adbReply).toString("ascii"), "OKAY00040029");

  // HTTP route (non-hex 4-byte header)
  const httpDemux = await reachDevice(
    { id: "tv-http", kind: "android_tv", target: "10.0.0.1:6466", name: "TV", protocols: ["adb", "atv_remote"] },
    undefined,
    tv,
  );
  const httpReply: Buffer[] = [];
  httpDemux.on("data", (c: Buffer) => httpReply.push(c));
  httpDemux.resume();
  httpDemux.write(Buffer.from("GET /status HTTP/1.1\r\n\r\n"));
  httpDemux.end();
  await flushMicrotasks();
  await flushMicrotasks();
  httpUp.stream.push(Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
  httpUp.stream.push(null);
  await flushMicrotasks();

  assert.equal(Buffer.concat(httpUp.received).toString("ascii"), "GET /status HTTP/1.1\r\n\r\n");
  assert.equal(httpUp.isEnded(), true);
  assert.equal(Buffer.concat(httpReply).toString("ascii"), "HTTP/1.1 200 OK\r\n\r\n");
});

test("reachAndroidTv preserves buffered response bytes when upstream closes cleanly while demux is paused", async () => {
  const httpUp = fakeUpstream();
  const tv = fakeAndroidTv({
    open: () => httpUp.stream,
  });

  const demux = await reachDevice(
    { id: "tv-paused", kind: "android_tv", target: "10.0.0.1:6466", name: "TV", protocols: ["atv_remote"] },
    undefined,
    tv,
  );
  const reply: Buffer[] = [];
  let sawEnd = false;
  let sawClose = false;
  demux.on("data", (c: Buffer) => reply.push(c));
  demux.on("end", () => { sawEnd = true; });
  demux.on("close", () => { sawClose = true; });

  // Leave demux paused (as returned by reachDevice, or while backpressured by pipeTcp).
  demux.write(Buffer.from("GET /status HTTP/1.1\r\n\r\n"));
  demux.end();
  await flushMicrotasks();
  await flushMicrotasks();

  // Upstream sends full response, EOF, and closes its socket immediately (Connection: close).
  httpUp.stream.push(Buffer.from("HTTP/1.1 200 OK\r\n\r\n{\"ok\":true}"));
  httpUp.stream.push(null);
  httpUp.stream.destroy();
  await flushMicrotasks();

  assert.equal(demux.destroyed, false);

  // Resuming delivers all buffered bytes and end before demux destroys itself.
  demux.resume();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(Buffer.concat(reply).toString("ascii"), "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true}");
  assert.equal(sawEnd, true);
  assert.equal(sawClose, true);
  assert.equal(demux.destroyed, true);
});

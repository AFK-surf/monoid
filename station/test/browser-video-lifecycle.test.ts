import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { HelperApp } from "../src/helper/app.ts";
import type { Frame, ScreenView } from "../src/screens/source.ts";
import {
  type BrowserVideoEncoder,
  FfmpegVideoEncoder,
  H264ScreenViewWrapper,
  HelperVideoEncoder,
  buildAvcC,
  buildMkvMjpegFrame,
  packAvccNalus,
} from "../src/browser/video-encode.ts";

const MAX_HELPER_FRAME = 16 * 1024 * 1024;

function helperMsg(kind: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function makeFakeHelperSocket() {
  const writes: Buffer[] = [];
  const sock = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    write(chunk: Buffer) {
      writes.push(Buffer.from(chunk));
      return true;
    },
    destroy() {
      this.destroyed = true;
      this.writable = false;
    },
  });
  return { sock, writes };
}

function fakeJpeg(width: number, height: number, fill = 0): Uint8Array {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Uint8Array.from([0xff, 0xd8, ...app0, ...sof, fill, 0xff, 0xd9]);
}

function flvHeader(): Buffer {
  return Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x01, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);
}

function flvAvcTag(key: boolean, avcType: number, body: Uint8Array): Buffer {
  const payload = Buffer.alloc(5 + body.length);
  payload[0] = key ? 0x17 : 0x27;
  payload[1] = avcType & 0xff;
  payload.set(body, 5);
  const n = payload.length;
  const out = Buffer.alloc(11 + n + 4);
  out[0] = 9;
  out[1] = (n >> 16) & 0xff;
  out[2] = (n >> 8) & 0xff;
  out[3] = n & 0xff;
  out.set(payload, 11);
  out.writeUInt32BE(11 + n, 11 + n);
  return out;
}

test("HelperVideoEncoder rejects oversized frames (> 16 MiB) and ignores invalid config dimensions", async () => {
  // Subcase A: oversized frame header before ready rejects ready and destroys socket.
  const pre = makeFakeHelperSocket();
  const encPre = new HelperVideoEncoder(pre.sock as unknown as Socket);
  const badHead = Buffer.alloc(5);
  badHead[0] = 1;
  badHead.writeUInt32BE(MAX_HELPER_FRAME + 1, 1);
  pre.sock.emit("data", badHead);
  await assert.rejects(encPre.ready, /oversized frame/);
  assert.equal(pre.sock.destroyed, true);
  assert.equal(await encPre.next(), null);

  // Subcase B: invalid config dimensions (0, negative, > 16384) are rejected, and oversized post-ready frame closes cleanly.
  const post = makeFakeHelperSocket();
  const encPost = new HelperVideoEncoder(post.sock as unknown as Socket);
  post.sock.emit("data", helperMsg(1, Buffer.from(JSON.stringify({ ok: true, encoder: "vt", hardware: true }))));
  await encPost.ready;

  post.sock.emit("data", helperMsg(2, Buffer.from(JSON.stringify({ width: 0, height: 720, avcc: "AQIDBAUGBw==" }))));
  post.sock.emit("data", helperMsg(2, Buffer.from(JSON.stringify({ width: 20000, height: 720, avcc: "AQIDBAUGBw==" }))));
  const sample = Buffer.alloc(13);
  sample[0] = 1;
  sample.writeBigUInt64BE(1234n, 1);
  sample.writeUInt32BE(0x11223344, 9);
  post.sock.emit("data", helperMsg(3, sample));
  const frame = await encPost.next();
  assert.ok(frame !== null);
  assert.equal(frame.config, undefined, "invalid config dimensions must not be attached to frames");

  const badBodyHead = Buffer.alloc(5);
  badBodyHead[0] = 3;
  badBodyHead.writeUInt32BE(MAX_HELPER_FRAME + 1, 1);
  post.sock.emit("data", badBodyHead);
  assert.equal(post.sock.destroyed, true, "oversized helper frame after ready must close the socket");
  assert.equal(await encPost.next(), null);
});

test("HelperVideoEncoder settles ready on close(), pre-ready error frames, non-ok handshake, and timeout", async () => {
  // Subcase A: close() before ready rejects ready instead of hanging when socket does not emit 'close'.
  const c = makeFakeHelperSocket();
  const encClose = new HelperVideoEncoder(c.sock as unknown as Socket);
  encClose.close();
  await assert.rejects(encClose.ready, /closed before ready/i);

  // Subcase B: case 4 error before case 1 rejects ready with the helper's error message.
  const e4 = makeFakeHelperSocket();
  const encErr = new HelperVideoEncoder(e4.sock as unknown as Socket);
  e4.sock.emit("data", helperMsg(4, Buffer.from("VideoToolbox session init failed")));
  await assert.rejects(encErr.ready, /VideoToolbox session init failed/);
  assert.equal(e4.sock.destroyed, true);

  // Subcase C: malformed JSON or ok:false on case 1 rejects ready instead of resolving.
  const badJson = makeFakeHelperSocket();
  const encBadJson = new HelperVideoEncoder(badJson.sock as unknown as Socket);
  badJson.sock.emit("data", helperMsg(1, Buffer.from("{bad-json")));
  await assert.rejects(encBadJson.ready);
  encBadJson.close();

  const notOk = makeFakeHelperSocket();
  const encNotOk = new HelperVideoEncoder(notOk.sock as unknown as Socket);
  notOk.sock.emit("data", helperMsg(1, Buffer.from(JSON.stringify({ ok: false }))));
  await assert.rejects(encNotOk.ready);
  encNotOk.close();

  // Subcase D: HelperVideoEncoder.open() times out and closes a silent helper socket.
  const silent = makeFakeHelperSocket();
  const fakeHelper = {
    connect: async () => silent.sock as unknown as Socket,
  } as unknown as HelperApp;
  await assert.rejects(
    HelperVideoEncoder.open(fakeHelper, { readyTimeoutMs: 1 }),
    /timed out/i,
  );
  assert.equal(silent.sock.destroyed, true, "timed-out helper socket must be destroyed");
});

test("HelperVideoEncoder.pushJpeg sanitizes non-finite timestamps without throwing RangeError", async () => {
  const { sock, writes } = makeFakeHelperSocket();
  const enc = new HelperVideoEncoder(sock as unknown as Socket);
  sock.emit("data", helperMsg(1, Buffer.from(JSON.stringify({ ok: true }))));
  await enc.ready;

  const jpeg = fakeJpeg(320, 240, 1);
  assert.doesNotThrow(() => enc.pushJpeg(jpeg, Number.NaN));
  assert.doesNotThrow(() => enc.pushJpeg(jpeg, Number.POSITIVE_INFINITY));
  assert.doesNotThrow(() => enc.pushJpeg(jpeg, -50));

  assert.equal(writes.length, 3);
  for (const w of writes) {
    assert.equal(w[0], 1);
    assert.equal(w.readBigUInt64BE(5), 0n);
  }
  enc.close();
});

test("FfmpegVideoEncoder and buildMkvMjpegFrame handle non-finite timestamps without poisoning state", async () => {
  const jpeg = fakeJpeg(320, 240, 2);
  assert.doesNotThrow(() => buildMkvMjpegFrame(Number.NaN, jpeg));
  assert.doesNotThrow(() => buildMkvMjpegFrame(Number.POSITIVE_INFINITY, jpeg));

  const avcc = buildAvcC(Uint8Array.from([0x67, 0x64, 0x00, 0x28, 0x01]), Uint8Array.from([0x68, 0xee, 0x3c, 0x80]));
  const idr = packAvccNalus([Uint8Array.from([0x65, 0x88, 0x01])]);
  const pFrame = packAvccNalus([Uint8Array.from([0x41, 0x9a, 0x02])]);

  let fakeStdout: PassThrough | null = null;
  const enc = new FfmpegVideoEncoder({
    width: 320,
    height: 240,
    spawn: () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      fakeStdout = stdout;
      return Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        kill() {},
      }) as unknown as ChildProcess;
    },
  });

  assert.doesNotThrow(() => enc.pushJpeg(jpeg, Number.NaN));
  assert.doesNotThrow(() => enc.pushJpeg(jpeg, 5_000));

  fakeStdout!.write(Buffer.concat([flvHeader(), flvAvcTag(true, 0, avcc), flvAvcTag(true, 1, idr), flvAvcTag(false, 1, pFrame)]));
  const f1 = await enc.next();
  const f2 = await enc.next();
  assert.ok(f1 !== null && Number.isFinite(f1.ts) && f1.ts > 0);
  assert.ok(f2 !== null && Number.isFinite(f2.ts) && f2.ts >= 5_000 && f2.ts > f1.ts);
  enc.close();
});

test("FfmpegVideoEncoder catches synchronous spawn throws and ends output queue cleanly", async () => {
  const enc = new FfmpegVideoEncoder({
    width: 320,
    height: 240,
    spawn: () => {
      throw new Error("EMFILE: too many open files");
    },
  });
  const waiting = enc.next();
  assert.doesNotThrow(() => enc.pushJpeg(fakeJpeg(320, 240, 3), 1000));
  assert.equal(await waiting, null, "synchronous spawn failure must end output queue instead of hanging waiters");
});

test("H264ScreenViewWrapper closes inner capture view when encoder ends", async () => {
  let innerClosed = false;
  const innerGate = Promise.withResolvers<Frame | null>();
  const inner: ScreenView = {
    next: () => innerGate.promise,
    keyframe() {},
    input: async () => {},
    close() {
      innerClosed = true;
      innerGate.resolve(null);
    },
  };

  let encoderClosed = false;
  const encoder: BrowserVideoEncoder = {
    pushJpeg() {},
    setBitrate() {},
    requestKeyframe() {},
    next: async () => null,
    info: () => ({ encoder: "fake", hardware: false }),
    close() {
      encoderClosed = true;
    },
  };

  const wrapper = new H264ScreenViewWrapper(inner, encoder);
  assert.equal(await wrapper.next(), null);
  assert.equal(innerClosed, true, "inner capture view must close when encoder returns null");
  assert.equal(encoderClosed, true);
});

import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { X11H264, type X11Spawn } from "../src/screens/x11-h264.ts";

const VALID_AVCC = Uint8Array.from([1, 0x42, 0xc0, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0xc0, 0x1f, 0x01, 0x00, 0x02, 0x68, 0xce]);
const VALID_IDR = Uint8Array.from([0, 0, 0, 3, 0x65, 0x88, 0x01]);
const RAW_4X4 = Buffer.alloc(4 * 4 * 3 / 2, 0x10);

function makeFakeChild(opts: { killThrows?: boolean; closeStdin?: boolean } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  if (opts.closeStdin) stdin.destroy();
  let killed = false;
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    kill() {
      killed = true;
      if (opts.killThrows) throw new Error("ESRCH");
      return true;
    },
  });
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    emitter: child,
    stdin,
    stdout,
    stderr,
    isKilled: () => killed,
  };
}

function flvHeader(version = 1, prev0 = 0): Buffer {
  const b = Buffer.from([0x46, 0x4c, 0x56, version, 0x01, 0, 0, 0, 9, 0, 0, 0, 0]);
  b.writeUInt32BE(prev0, 9);
  return b;
}

function flvAvcTag(key: boolean, avcType: number, body: Uint8Array, prevTagSize?: number): Buffer {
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
  out.writeUInt32BE(prevTagSize ?? 11 + n, 11 + n);
  return out;
}

test("X11H264 rejects malformed FLV headers, bad PreviousTagSize, short avcC, and empty video payloads", async () => {
  const cases: Array<{ name: string; bytes: Buffer; expected: RegExp }> = [
    {
      name: "bad FLV version",
      bytes: Buffer.concat([flvHeader(2, 0), flvAvcTag(true, 0, VALID_AVCC), flvAvcTag(true, 1, VALID_IDR)]),
      expected: /invalid H\.264 stream header/,
    },
    {
      name: "non-zero PreviousTagSize0",
      bytes: Buffer.concat([flvHeader(1, 4), flvAvcTag(true, 0, VALID_AVCC), flvAvcTag(true, 1, VALID_IDR)]),
      expected: /invalid H\.264 stream header/,
    },
    {
      name: "mismatched PreviousTagSize",
      bytes: Buffer.concat([flvHeader(), flvAvcTag(true, 0, VALID_AVCC, 0), flvAvcTag(true, 1, VALID_IDR)]),
      expected: /invalid FLV previous tag size/,
    },
    {
      name: "short avcC configuration (< 7 bytes)",
      bytes: Buffer.concat([flvHeader(), flvAvcTag(true, 0, Uint8Array.from([1, 2, 3])), flvAvcTag(true, 1, VALID_IDR)]),
      expected: /invalid H\.264 configuration record/,
    },
    {
      name: "empty video payload",
      bytes: Buffer.concat([flvHeader(), flvAvcTag(true, 0, VALID_AVCC), flvAvcTag(true, 1, new Uint8Array(0))]),
      expected: /empty H\.264 video payload/,
    },
  ];

  for (const c of cases) {
    const capture = makeFakeChild();
    const encoder = makeFakeChild();
    let spawnCount = 0;
    const spawnFn: X11Spawn = () => {
      spawnCount++;
      return spawnCount === 1 ? capture.child : encoder.child;
    };
    const v = new X11H264("fake-ffmpeg", { DISPLAY: ":99" }, { width: 4, height: 4 }, { width: 4, height: 4 }, 15, 1_500_000, () => {}, spawnFn);
    capture.stdout.write(RAW_4X4);
    encoder.stdout.write(c.bytes);
    await assert.rejects(v.ready, c.expected, c.name);
    assert.match(v.why() ?? "", c.expected, c.name);
    v.close();
  }
});

test("X11H264 caps buffered FLV carry at MAX_PACKET (16 MiB)", async () => {
  const capture = makeFakeChild();
  const encoder = makeFakeChild();
  let spawnCount = 0;
  const spawnFn: X11Spawn = () => (++spawnCount === 1 ? capture.child : encoder.child);

  const v = new X11H264("fake-ffmpeg", { DISPLAY: ":99" }, { width: 4, height: 4 }, { width: 4, height: 4 }, 15, 1_500_000, () => {}, spawnFn);
  capture.stdout.write(RAW_4X4);

  // Send a valid header plus a 16 MiB - 1 partial tag header, then two chunks exceeding 16 MiB total carry.
  const partialTag = Buffer.alloc(11);
  partialTag[0] = 9;
  const declared = 16 * 1024 * 1024 - 1;
  partialTag[1] = (declared >> 16) & 0xff;
  partialTag[2] = (declared >> 8) & 0xff;
  partialTag[3] = declared & 0xff;
  encoder.stdout.write(Buffer.concat([flvHeader(), partialTag]));
  encoder.stdout.write(Buffer.alloc(9 * 1024 * 1024));
  encoder.stdout.write(Buffer.alloc(8 * 1024 * 1024));

  await assert.rejects(v.ready, /H\.264 packet is too large/);
  assert.equal(encoder.isKilled(), true);
  v.close();
});

test("X11H264 sanitizes non-finite constructor bitrate instead of passing -b:v NaN", async () => {
  const capture = makeFakeChild();
  const encoder = makeFakeChild();
  let encoderArgs: string[] = [];
  let spawnCount = 0;
  const spawnFn: X11Spawn = (_cmd, args) => {
    spawnCount++;
    if (spawnCount === 1) return capture.child;
    encoderArgs = [...args];
    return encoder.child;
  };

  const v = new X11H264("fake-ffmpeg", { DISPLAY: ":99" }, { width: 4, height: 4 }, { width: 4, height: 4 }, 15, Number.NaN, () => {}, spawnFn);
  capture.stdout.write(RAW_4X4);
  encoder.stdout.write(Buffer.concat([flvHeader(), flvAvcTag(true, 0, VALID_AVCC), flvAvcTag(true, 1, VALID_IDR)]));
  await v.ready;

  const bv = encoderArgs[encoderArgs.indexOf("-b:v") + 1];
  assert.equal(bv, "1500000", "non-finite initial bitrate must fall back to default 1500000");
  const frame = await v.next();
  assert.ok(frame !== null && frame.key === true);
  v.close();
});

test("X11H264 attaches capture.stdin error listener and survives kill() throws on teardown", async () => {
  const capture = makeFakeChild({ killThrows: true });
  const encoder = makeFakeChild({ killThrows: true });
  let goneCount = 0;
  let spawnCount = 0;
  const spawnFn: X11Spawn = () => (++spawnCount === 1 ? capture.child : encoder.child);

  const v = new X11H264(
    "fake-ffmpeg",
    { DISPLAY: ":99" },
    { width: 4, height: 4 },
    { width: 4, height: 4 },
    15,
    1_500_000,
    () => { goneCount++; },
    spawnFn,
  );

  // capture.stdin emitting EPIPE must not throw an uncaught 'error' event.
  assert.doesNotThrow(() => capture.stdin.emit("error", new Error("EPIPE")));

  capture.stdout.write(RAW_4X4);
  encoder.stdout.write(Buffer.concat([flvHeader(), flvAvcTag(true, 0, VALID_AVCC), flvAvcTag(true, 1, VALID_IDR)]));
  await v.ready;
  assert.ok((await v.next()) !== null);

  const pending = v.next();
  assert.doesNotThrow(() => v.close());
  assert.equal(await pending, null, "pending next() must still resolve null when child.kill() throws");
  assert.equal(goneCount, 1, "gone callback must still run when child.kill() throws");
});

test("X11H264 catches synchronous capture and encoder spawn throws without unhandled rejection", async () => {
  // Subcase A: capture spawn throws synchronously.
  let goneA = 0;
  const vCaptureErr = new X11H264(
    "fake-ffmpeg",
    { DISPLAY: ":99" },
    { width: 4, height: 4 },
    { width: 4, height: 4 },
    15,
    1_500_000,
    () => { goneA++; },
    () => { throw new Error("EMFILE capture"); },
  );
  await assert.rejects(vCaptureErr.ready, /EMFILE capture/);
  assert.equal(goneA, 1);

  // Subcase B: encoder spawn throws synchronously inside capture.stdout 'data' callback.
  const capture = makeFakeChild();
  let goneB = 0;
  let spawnCount = 0;
  const vEncErr = new X11H264(
    "fake-ffmpeg",
    { DISPLAY: ":99" },
    { width: 4, height: 4 },
    { width: 4, height: 4 },
    15,
    1_500_000,
    () => { goneB++; },
    () => {
      spawnCount++;
      if (spawnCount === 1) return capture.child;
      throw new Error("EMFILE encoder");
    },
  );
  assert.doesNotThrow(() => capture.stdout.write(RAW_4X4));
  await assert.rejects(vEncErr.ready, /EMFILE encoder/);
  assert.equal(goneB, 1);
  assert.equal(capture.isKilled(), true);
});

test("X11H264 ends cleanly when encoder stdin is already destroyed instead of hanging", async () => {
  const capture = makeFakeChild();
  const encoder = makeFakeChild({ closeStdin: true });
  let spawnCount = 0;
  const spawnFn: X11Spawn = () => (++spawnCount === 1 ? capture.child : encoder.child);

  const v = new X11H264("fake-ffmpeg", { DISPLAY: ":99" }, { width: 4, height: 4 }, { width: 4, height: 4 }, 15, 1_500_000, () => {}, spawnFn);
  capture.stdout.write(RAW_4X4);
  await assert.rejects(v.ready, /H\.264 encoder closed before taking a frame/);
  v.close();
});

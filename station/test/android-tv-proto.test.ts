// Wire-format Protobuf codec, framing, and keycode resolution tests for Android TV Remote v2 (proto.ts).
import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeFields,
  decodeRemoteMessage,
  decodeVarint,
  encodeRemotePingResponse,
  encodeVarint,
  frameMessage,
  FrameReader,
  pbBytes,
  pbMessage,
  pbVarint,
  resolveAndroidKeyCode,
} from "../src/devices/android-tv/proto.ts";

test("decodeFields rejects length-delimited fields truncated within the varint length width", () => {
  // Field 1 (wire 2 = 0x0a), length = 4 (1-byte varint), only 3 payload bytes follow.
  // Before the fix, offset + len.value checked pre-varint offset (1 + 4 <= 5) and silently returned 3 bytes.
  const truncated1 = Buffer.from([0x0a, 0x04, 0x61, 0x62, 0x63]);
  assert.throws(() => decodeFields(truncated1), /truncated protobuf length-delimited field/);

  // Field 1 (wire 2 = 0x0a), length = 128 (2-byte varint: 0x80, 0x01), only 126 payload bytes follow.
  const truncated2 = Buffer.concat([Buffer.from([0x0a, 0x80, 0x01]), Buffer.alloc(126, 0x41)]);
  assert.throws(() => decodeFields(truncated2), /truncated protobuf length-delimited field/);

  // Exact length still decodes cleanly.
  const exact = pbBytes(1, Buffer.from("abcd"));
  const fields = decodeFields(exact);
  assert.equal(fields.length, 1);
  assert.equal(fields[0]!.wire, 2);
  assert.deepEqual(fields[0]!.value, Buffer.from("abcd"));
});

test("decodeVarint and pbVarint round-trip 9- and 10-byte varints including negative int32 RemotePingRequest values", () => {
  // Standard Protobuf3 10-byte two's-complement encoding of int32 -1 and -42 (e.g. Java Random.nextInt() ping val1).
  const minusOneWire = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
  assert.deepEqual(decodeVarint(minusOneWire, 0), { value: -1, next: 10 });

  // 9-byte unsigned 64-bit value (2^56).
  const nineByteWire = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
  assert.deepEqual(decodeVarint(nineByteWire, 0), { value: 2 ** 56, next: 9 });

  // Full RemotePingRequest -> decodeRemoteMessage -> encodeRemotePingResponse round-trip with negative int32 values.
  for (const val1 of [-1, -42, -2147483648, 0, 42, 2147483647]) {
    const pingReq = pbMessage(8, [pbVarint(1, val1)]);
    const decodedReq = decodeRemoteMessage(pingReq);
    assert.equal(decodedReq.kind, "remote_ping_request");
    if (decodedReq.kind === "remote_ping_request") {
      assert.equal(decodedReq.val1, val1);
    }

    const pingRes = encodeRemotePingResponse(val1);
    const decodedRes = decodeRemoteMessage(pingRes);
    assert.equal(decodedRes.kind, "remote_ping_response");
    if (decodedRes.kind === "remote_ping_response") {
      assert.equal(decodedRes.val1, val1);
    }
  }

  // Overlong (>10 bytes) or 10th-byte overflow (>0x01) varints still throw.
  const elevenBytes = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
  assert.throws(() => decodeVarint(elevenBytes, 0), /varint too long/);
  const overflowTenth = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
  assert.throws(() => decodeVarint(overflowTenth, 0), /varint too long/);

  // Unsigned encodeVarint still refuses negative values for lengths/tags.
  assert.throws(() => encodeVarint(-1), RangeError);
});

test("decodeFields rejects invalid field number 0, >32-bit tags, and negative/oversized length prefixes", () => {
  // Tag 0x00 => field 0, wire 0 (invalid per Protobuf spec).
  assert.throws(() => decodeFields(Buffer.from([0x00, 0x01])), /invalid protobuf tag/);
  // Tag > 0xffffffff (0x1_0000_0008 => wraps to field 1 if truncated with >>> 3).
  const wrappedTag = Buffer.from([0x88, 0x80, 0x80, 0x80, 0x10, 0x01]);
  assert.throws(() => decodeFields(wrappedTag), /invalid protobuf tag/);
  // 10-byte -1 as length-delimited field length must throw truncated, never slice backwards.
  const negLenField = Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x41]);
  assert.throws(() => decodeFields(negLenField), /truncated protobuf length-delimited field/);
});

test("FrameReader rejects oversized/negative frame lengths cleanly, resets buffer on error, and handles multi-frame chunks", () => {
  const reader = new FrameReader();

  // 10-byte negative varint (-1) as frame length must reject as >4 MB (not loop infinitely) and reset internal buffer.
  const negFrameLen = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00]);
  assert.throws(() => reader.push(negFrameLen), /frame exceeds 4 MB limit/);

  // Explicit >4 MB unsigned length prefix also throws and clears internal buffer so subsequent reads succeed.
  assert.throws(() => reader.push(encodeVarint(5 * 1024 * 1024)), /frame exceeds 4 MB limit/);

  // After an error, the reader must not stay poisoned and can parse subsequent valid frames cleanly.
  const p1 = Buffer.from("hello");
  const p2 = Buffer.from("world");
  const combined = Buffer.concat([frameMessage(p1), frameMessage(p2)]);
  const splitAt = frameMessage(p1).length + 2;
  const firstBatch = reader.push(combined.subarray(0, splitAt));
  assert.deepEqual(firstBatch, [p1]);
  const secondBatch = reader.push(combined.subarray(splitAt));
  assert.deepEqual(secondBatch, [p2]);

  // Malformed >10-byte length varint also throws and resets without poisoning subsequent frames.
  const badVarint = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
  assert.throws(() => reader.push(badVarint), /varint too long/);
  assert.deepEqual(reader.push(frameMessage(Buffer.from("ok"))), [Buffer.from("ok")]);
});

test("resolveAndroidKeyCode ignores Object.prototype keys", () => {
  for (const key of ["toString", "constructor", "valueOf", "__proto__", "hasOwnProperty"]) {
    assert.equal(resolveAndroidKeyCode(key), null, `prototype key ${key} must resolve to null`);
  }
  assert.equal(resolveAndroidKeyCode("select"), 23);
  assert.equal(resolveAndroidKeyCode("HOME"), 3);
  assert.equal(resolveAndroidKeyCode("26"), 26);
});

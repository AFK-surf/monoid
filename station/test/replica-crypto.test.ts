import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FRAME_PLAIN_MAX, SFB1_FRAME_HEADER_LEN, SFB1_HEADER_LEN,
  sfb1Open, sfb1OpenStream, sfb1Seal,
} from "../src/replica/crypto.ts";

const key = Buffer.alloc(32, 7);
const salt = Buffer.alloc(16, 11);
const ctx = { ws: "workspace", origin: "origin", logicalPath: "files/example" };
const empty = Buffer.alloc(0);

async function collect(stream: AsyncIterable<Buffer>) {
  const frames: Buffer[] = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}

async function* pieces(bytes: Buffer, size: number) {
  yield empty;
  for (let i = 0; i < bytes.length; i += size) {
    yield bytes.subarray(i, i + size);
    yield empty;
  }
}

test("SFB1 opens split headers, tags and adjacent frames byte for byte", async () => {
  for (const plain of [empty, Buffer.alloc(4099, "abcdefghijk")]) {
    const sealed = sfb1Seal(key, ctx, plain, { salt, frameMax: 43 });
    const expected = sfb1Open(key, ctx, sealed);
    for (const size of [1, 3, 5, 17, 1000, sealed.length]) {
      const frames = await collect(sfb1OpenStream(key, ctx, pieces(sealed, size)));
      assert.equal(frames.length, Math.ceil(plain.length / 43));
      assert.deepEqual(Buffer.concat(frames), expected);
    }
  }
});

test("SFB1 opens a full-size frame and its successor across 1000-byte chunks", async () => {
  const plain = Buffer.alloc(FRAME_PLAIN_MAX + 37, "fragment");
  const sealed = sfb1Seal(key, ctx, plain, { salt });
  const frames = await collect(sfb1OpenStream(key, ctx, pieces(sealed, 1000)));
  assert.deepEqual(frames.map(frame => frame.length), [FRAME_PLAIN_MAX, 37]);
  assert.deepEqual(Buffer.concat(frames), plain);
});

const sealed = sfb1Seal(key, ctx, Buffer.from("abcdef"), { salt, frameMax: 3 });
const headerEnd = SFB1_HEADER_LEN + SFB1_FRAME_HEADER_LEN;

test("SFB1 keeps split fields when the source reuses its buffer", async () => {
  async function* reused() {
    const part = Buffer.alloc(17);
    for (let i = 0; i < sealed.length; i += part.length) {
      const n = sealed.copy(part, 0, i, i + part.length);
      yield part.subarray(0, n);
    }
  }
  assert.deepEqual(await collect(sfb1OpenStream(key, ctx, reused())), [Buffer.from("abc"), Buffer.from("def")]);
});

async function* input(chunks: Buffer[], eof: boolean) {
  yield* chunks;
  if (!eof) assert.fail("read past the invalid input");
}

test("SFB1 rejects invalid headers before it asks for the payload", async () => {
  const magic = Buffer.from(sealed.subarray(0, SFB1_HEADER_LEN));
  magic[0] = 0;
  const flags = Buffer.from(sealed.subarray(0, headerEnd));
  flags[headerEnd - 1] = 2;
  const large = Buffer.from(sealed.subarray(0, headerEnd));
  large.writeUInt32BE(FRAME_PLAIN_MAX + 1, SFB1_HEADER_LEN);
  for (const [bytes, message] of [
    [magic, "invalid SFB1 magic"],
    [flags, "invalid SFB1 frame flags: 2"],
    [large, `SFB1 frame too large: ${FRAME_PLAIN_MAX + 1}`],
  ] as const) {
    const stream = input([bytes.subarray(0, -1), empty, bytes.subarray(-1)], false);
    await assert.rejects(collect(sfb1OpenStream(key, ctx, stream)), { message });
  }
});

test("SFB1 yields only verified frames and rejects every truncated prefix", async () => {
  for (let end = 0; end < sealed.length; end++) {
    const stream = sfb1OpenStream(key, ctx, pieces(sealed.subarray(0, end), 3));
    await assert.rejects(collect(stream), { message: "truncated SFB1 stream" });
  }
  const bad = Buffer.from(sealed);
  bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
  const chunks = input([bad.subarray(0, -1), bad.subarray(-1)], false);
  const frames = sfb1OpenStream(key, ctx, chunks)[Symbol.asyncIterator]();
  assert.deepEqual((await frames.next()).value, Buffer.from("abc"));
  await assert.rejects(frames.next(), /authenticate/i);
});

test("SFB1 rejects trailing bytes after yielding the final plaintext", async () => {
  const last = sfb1Seal(key, ctx, Buffer.from("end"), { salt });
  for (const length of [1, 2, 3, 4, 5]) {
    const tail = Buffer.alloc(length);
    const joined = Buffer.concat([last, tail]);
    for (const chunks of [[last, empty, tail], [joined], [joined, empty, tail]]) {
      const shortAtEof = chunks.length === 1 && length < SFB1_FRAME_HEADER_LEN;
      const frames = sfb1OpenStream(key, ctx, input(chunks, shortAtEof))[Symbol.asyncIterator]();
      assert.deepEqual((await frames.next()).value, Buffer.from("end"));
      const message = shortAtEof ? "truncated SFB1 stream" : "trailing bytes after final SFB1 frame";
      await assert.rejects(frames.next(), { message });
    }
  }
});

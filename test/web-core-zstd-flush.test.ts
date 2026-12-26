import assert from "node:assert/strict";
import test from "node:test";
import { constants as zlibConstants, createZstdCompress, zstdDecompressSync } from "node:zlib";
import { ZstdStream } from "../web/src/core/pion-zstd.ts";

const decoder = new TextDecoder();

async function compressFlushedParts(parts: readonly string[], checksum = false): Promise<Uint8Array[]> {
  const comp = createZstdCompress(
    checksum ? { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } } : undefined,
  );
  const wireParts: Uint8Array[] = [];
  for (let i = 0; i < parts.length; i++) {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
    };
    comp.on("data", onData);
    if (i < parts.length - 1) {
      await new Promise<void>((resolve, reject) => {
        comp.once("error", reject);
        comp.write(parts[i]!);
        comp.flush(zlibConstants.ZSTD_e_flush, () => {
          comp.off("error", reject);
          resolve();
        });
      });
    } else {
      await new Promise<void>((resolve, reject) => {
        comp.once("error", reject);
        comp.once("end", () => {
          comp.off("error", reject);
          resolve();
        });
        comp.end(parts[i]!);
      });
    }
    comp.off("data", onData);
    wireParts.push(new Uint8Array(Buffer.concat(chunks)));
  }
  return wireParts;
}

for (const checksum of [false, true]) {
  test(`ZstdStream emits small flushed SSE and 1-byte blocks immediately (checksum=${checksum})`, async () => {
    const sseParts = [":\n\n", "data: ok\n\n", "data: done\n\n"];
    const sseWire = await compressFlushedParts(sseParts, checksum);
    assert.ok(sseWire[0]!.byteLength < 18, `expected leading wire chunk < 18 bytes, got ${sseWire[0]!.byteLength}`);

    const sseStream = new ZstdStream();
    for (let i = 0; i < sseWire.length; i++) {
      const res = sseStream.push(sseWire[i]!, 1024 * 1024);
      assert.equal(decoder.decode(res.bytes), sseParts[i], `SSE block ${i} must flush immediately`);
      assert.equal(res.whole, i === sseWire.length - 1);
    }

    const tinyParts = ["1", "2", "3", "4", "5"];
    const tinyWire = await compressFlushedParts(tinyParts, checksum);
    const tinyStream = new ZstdStream();
    for (let i = 0; i < tinyWire.length; i++) {
      const res = tinyStream.push(tinyWire[i]!, 1024 * 1024);
      assert.equal(decoder.decode(res.bytes), tinyParts[i], `1-byte flush ${i} must emit immediately`);
      assert.equal(res.whole, i === tinyWire.length - 1);
    }
  });
}

test("ZstdStream flushes leading RLE blocks immediately and enforces most on that same push", () => {
  // Valid RFC 8878 frame: non-single window 4096B (6B header, wd=0x10) + RLE 4096x'Z' (4B, !last) + raw "!" (4B, last).
  const header = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x10);
  const rleHeader = (0) | (1 << 1) | (4096 << 3);
  const rleBlock = Uint8Array.of(rleHeader & 0xff, (rleHeader >> 8) & 0xff, (rleHeader >> 16) & 0xff, 0x5a);
  const endHeader = (1) | (0 << 1) | (1 << 3);
  const endBlock = Uint8Array.of(endHeader & 0xff, (endHeader >> 8) & 0xff, (endHeader >> 16) & 0xff, 0x21);

  const fullFrame = Buffer.concat([header, rleBlock, endBlock]);
  assert.equal(zstdDecompressSync(fullFrame).toString(), "Z".repeat(4096) + "!");

  const firstChunk = new Uint8Array(Buffer.concat([header, rleBlock]));
  assert.equal(firstChunk.byteLength, 10);

  const zs = new ZstdStream();
  const r1 = zs.push(firstChunk, 8192);
  assert.equal(decoder.decode(r1.bytes), "Z".repeat(4096));
  assert.equal(r1.whole, false);
  const r2 = zs.push(endBlock, 8192);
  assert.equal(decoder.decode(r2.bytes), "!");
  assert.equal(r2.whole, true);

  // Output cap `most` must trigger immediately on the leading flushed block rather than waiting for later pushes.
  const capped = new ZstdStream();
  assert.throws(() => capped.push(firstChunk, 100), /more than 100 bytes unpacked/);
  assert.throws(() => capped.push(endBlock, 8192), /zstd stream failed/);
});

test("ZstdStream preserves history window and back-references across a flushed <18B leading block", async () => {
  const parts = ["abcdefgh", "abcdefgh".repeat(20), "abcdefgh".repeat(5)];
  const wire = await compressFlushedParts(parts, true);
  assert.ok(wire[0]!.byteLength < 18, `expected first block < 18B, got ${wire[0]!.byteLength}`);

  const zs = new ZstdStream();
  const decoded: string[] = [];
  for (let i = 0; i < wire.length; i++) {
    const res = zs.push(wire[i]!, 1024 * 1024);
    decoded.push(decoder.decode(res.bytes));
    assert.equal(res.whole, i === wire.length - 1);
  }
  assert.deepEqual(decoded, parts);
});

test("ZstdStream flushes a leading block even when trailing partial bytes of the next block arrive in the same push", () => {
  // Single-segment frame (single=1, fcs=4) split into two 2-byte raw blocks ("ab" + "cd").
  const header = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x20, 4);
  const blk1 = Uint8Array.of(0x10, 0x00, 0x00, 0x61, 0x62);
  const blk2 = Uint8Array.of(0x11, 0x00, 0x00, 0x63, 0x64);
  assert.equal(zstdDecompressSync(Buffer.concat([header, blk1, blk2])).toString(), "abcd");

  const zs = new ZstdStream();
  // Push header + full blk1 + first 2 bytes of blk2 (< 18 bytes total).
  const first = zs.push(new Uint8Array(Buffer.concat([header, blk1, blk2.subarray(0, 2)])), 1024);
  assert.equal(decoder.decode(first.bytes), "ab");
  assert.equal(first.whole, false);

  // Push remaining 3 bytes of blk2.
  const second = zs.push(blk2.subarray(2), 1024);
  assert.equal(decoder.decode(second.bytes), "cd");
  assert.equal(second.whole, true);
});

test("ZstdStream flushes small leading blocks on concatenated frames independently", async () => {
  const frame1 = await compressFlushedParts([":\n\n", "event1\n\n"], false);
  const frame2 = await compressFlushedParts([":\n\n", "event2\n\n"], true);

  const zs = new ZstdStream();
  assert.equal(decoder.decode(zs.push(frame1[0]!, 1024).bytes), ":\n\n");
  const end1 = zs.push(frame1[1]!, 1024);
  assert.equal(decoder.decode(end1.bytes), "event1\n\n");
  assert.equal(end1.whole, true);

  const start2 = zs.push(frame2[0]!, 1024);
  assert.equal(decoder.decode(start2.bytes), ":\n\n");
  assert.equal(start2.whole, false);

  const end2 = zs.push(frame2[1]!, 1024);
  assert.equal(decoder.decode(end2.bytes), "event2\n\n");
  assert.equal(end2.whole, true);
});

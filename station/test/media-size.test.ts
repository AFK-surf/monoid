import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shownFacts, shownSize } from "./reference/image-size.ts";
import { shownSize as coreShown } from "../../shared/imageSize.ts";
import { facts, readAsync, readSync } from "../../shared/mediaFacts.ts";
import { exif, film, jpeg } from "./media-bytes.ts";

// A picture's or a film's size as the station reads it from the file, and as the core reads it from the same bytes
// going up: the same, so a message holds the box it was sent in.
test("pictures and films are measured as shown, as the core measures them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "media-size-"));
  const files: [string, Uint8Array, [number, number] | null][] = [
    ["screenshot.jpg", jpeg(1140, 2616), [1140, 2616]],
    ["photo.jpg", jpeg(4032, 3024, exif(6, true)), [3024, 4032]],
    ["photo-mm.jpg", jpeg(4032, 3024, exif(8, false)), [3024, 4032]],
    ["photo-thumb.jpg", jpeg(4032, 3024, exif(6, true, 70_000)), [3024, 4032]],
    ["recording.mp4", film(1140, 2616, { at: "end" }), [1140, 2616]],
    ["sideways.mp4", film(1920, 1080, { turn: 90 }), [1080, 1920]],
    ["sideways-v1.mov", film(1920, 1080, { turn: 270, version: 1 }), [1080, 1920]],
    ["with-sound.mp4", film(640, 360, { sound: true, large: true }), [640, 360]],
    ["sound.m4a", film(0, 0), null],
    ["notes.txt", new TextEncoder().encode("plain text"), null],
  ];
  for (const [name, bytes, want] of files) {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    assert.deepEqual(shownSize(path), want, name);
    const core = await coreShown(async (start, end) => bytes.slice(start, end), bytes.length);
    assert.deepEqual(core && [core.width, core.height], want, `${name} (the core's)`);
  }
});

// What a film says of itself beside its size, as a message keeps it: its picture track's length (else the film's own,
// from its header), how many frames that track has; nothing of the kind for a picture, nor for a film that says none
// (one written in fragments). A page shows them as the message comes, without reading the film's head and its end.
test("a film's length and frames are read from its header with its size", () => {
  const dir = mkdtempSync(join(tmpdir(), "media-facts-"));
  const files: [string, Uint8Array, ReturnType<typeof shownFacts>][] = [
    ["clip.mp4", film(1920, 1080, { ms: 12_500, frames: 375 }), { width: 1920, height: 1080, duration: 12_500, frames: 375 }],
    ["recording.mp4", film(1140, 2616, { at: "end", turn: 90, ms: 61_000, frames: 1830 }), { width: 2616, height: 1140, duration: 61_000, frames: 1830 }],
    ["long-v1.mov", film(3840, 2160, { version: 1, sound: true, ms: 7_200_000, frames: 216_000 }), { width: 3840, height: 2160, duration: 7_200_000, frames: 216_000 }],
    ["movie-time.mov", film(640, 360, { ms: 4000, movie: true }), { width: 640, height: 360, duration: 4000 }],
    ["fragments.mp4", film(640, 360), { width: 640, height: 360 }],
    ["photo.jpg", jpeg(4032, 3024, exif(6, true)), { width: 3024, height: 4032 }],
    ["notes.txt", new TextEncoder().encode("plain text"), null],
  ];
  for (const [name, bytes, want] of files) {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    assert.deepEqual(shownFacts(path), want, name);
  }
});

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, ...parts: number[][]) => {
  const body = parts.flat();
  return [...u32(body.length + 8), ...ascii(type), ...body];
};
const factsOfBytes = (b: Uint8Array) => readSync(facts(), (at, n) => b.subarray(at, at + n));
const factsOfBytesAsync = (b: Uint8Array) => readAsync(facts(), async (start, end) => b.subarray(start, end), b.length);

function mp4With(mdiaParts: number[][], mvhdMs: number): Uint8Array {
  const ftyp = box("ftyp", ascii("isom"), u32(512), ascii("isommp41"));
  const mvhd = box("mvhd", [0, 0, 0, 0], u32(0), u32(0), u32(1000), u32(mvhdMs), new Array<number>(80).fill(0));
  const tkhd = box(
    "tkhd",
    [0, 0, 0, 3],
    new Array<number>(20).fill(0),
    new Array<number>(16).fill(0),
    [...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)],
    u32(640 * 65536),
    u32(480 * 65536),
  );
  const hdlr = box("hdlr", [0, 0, 0, 0], u32(0), ascii("vide"), u32(0), u32(0), u32(0), [0]);
  const moov = box("moov", mvhd, box("trak", tkhd, box("mdia", hdlr, ...mdiaParts)));
  return new Uint8Array([...ftyp, ...moov]);
}

test("heif fallback honors irot appearing before ispe in ipco", async () => {
  const ftyp = box("ftyp", ascii("avif"), u32(0), ascii("avifmif1"));
  const ispe = box("ispe", [0, 0, 0, 0], u32(800), u32(600));
  const irot90 = box("irot", [1]);
  const irot180 = box("irot", [2]);
  const irot270 = box("irot", [3]);

  const makeAvif = (...props: number[][]) =>
    new Uint8Array([...ftyp, ...box("meta", [0, 0, 0, 0], box("iprp", box("ipco", ...props)))]);

  const rotated90 = makeAvif(irot90, ispe);
  assert.deepEqual(factsOfBytes(rotated90), { width: 600, height: 800 }, "irot(90) before ispe");
  assert.deepEqual(await factsOfBytesAsync(rotated90), { width: 600, height: 800 }, "irot(90) before ispe (async)");
  assert.deepEqual(factsOfBytes(makeAvif(irot270, ispe)), { width: 600, height: 800 }, "irot(270) before ispe");
  assert.deepEqual(factsOfBytes(makeAvif(irot180, ispe)), { width: 800, height: 600 }, "irot(180) before ispe");
  assert.deepEqual(factsOfBytes(makeAvif(irot90, ispe, irot90)), { width: 800, height: 600 }, "two quarter turns cancel out");
});

test("mp4 stsz and stz2 do not read frame count past truncated box bounds", () => {
  const sibling = box("free", u32(0x11223344), u32(0x55667788));
  for (const kind of ["stsz", "stz2"]) {
    const truncated = box(kind, [0, 0, 0, 0], u32(100));
    const bytes = mp4With([box("minf", box("stbl", truncated, sibling))], 5000);
    const got = factsOfBytes(bytes);
    assert.deepEqual(got, { width: 640, height: 480, duration: 5000 }, `truncated ${kind} must leave frames undefined`);
  }
  const validStsz = box("stsz", [0, 0, 0, 0], u32(100), u32(42));
  assert.deepEqual(
    factsOfBytes(mp4With([box("minf", box("stbl", validStsz, sibling))], 5000)),
    { width: 640, height: 480, duration: 5000, frames: 42 },
    "valid 12-byte stsz still reads frames",
  );
});

test("mp4 mdhd does not read past truncated box bounds or unsupported versions and falls back to mvhd", () => {
  // Sibling box whose bytes at +12..+20 from truncated mdhd.start look like non-zero scale and duration.
  const sibling = box("free", u32(0x66726565), u32(1000), u32(99000), u32(99000));

  const trunc8 = mp4With([box("mdhd", [0, 0, 0, 0], u32(0)), sibling], 5000);
  assert.deepEqual(factsOfBytes(trunc8), { width: 640, height: 480, duration: 5000 }, "8-byte mdhd falls back to mvhd");

  const emptyMdhd = mp4With([box("mdhd"), sibling], 5000);
  assert.deepEqual(factsOfBytes(emptyMdhd), { width: 640, height: 480, duration: 5000 }, "0-byte mdhd falls back to mvhd");

  const truncV1 = mp4With([box("mdhd", [1, 0, 0, 0], new Array<number>(20).fill(0)), sibling], 5000);
  assert.deepEqual(factsOfBytes(truncV1), { width: 640, height: 480, duration: 5000 }, "truncated v1 mdhd falls back to mvhd");

  const unsupportedV2 = mp4With([box("mdhd", [2, 0, 0, 0], u32(0), u32(0), u32(1000), u32(9000)), sibling], 5000);
  assert.deepEqual(factsOfBytes(unsupportedV2), { width: 640, height: 480, duration: 5000 }, "v2 mdhd falls back to mvhd");

  // Truncated JPEG SOF0 segment (length 4 < 7) followed by non-zero trailing bytes must return null.
  const truncSof = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x04, 0x08, 0x01, 0x02, 0x03, 0x04, 0xff, 0xd9]);
  assert.equal(factsOfBytes(truncSof), null, "truncated JPEG SOF segment returns null");

  // Unsupported tkhd version (2) must not be misparsed as version 0.
  const ftyp = box("ftyp", ascii("isom"), u32(512), ascii("isommp41"));
  const badTkhd = box(
    "tkhd",
    [2, 0, 0, 3],
    new Array<number>(20).fill(0),
    new Array<number>(16).fill(0),
    [...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)],
    u32(640 * 65536),
    u32(480 * 65536),
  );
  const v2Track = new Uint8Array([...ftyp, ...box("moov", box("trak", badTkhd))]);
  assert.equal(factsOfBytes(v2Track), null, "unsupported tkhd version returns null");
});

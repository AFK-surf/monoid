// Answers compressed for a client that asks so (src/mesh/compress.ts): JSON and text, whole or an event stream flushed
// after each event; nothing for one that does not ask, for a preview, for pictures, or for what is too small to gain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createZstdDecompress, zstdDecompressSync } from "node:zlib";
import type { Answer } from "../src/api/request.ts";
import { ZSTD, compressed } from "../src/mesh/compress.ts";
import type { Stream } from "../src/mesh/native.ts";
import { send, WIRE_ENCODING } from "../src/mesh/serve.ts";

const asks = { "accept-encoding": `gzip, ${ZSTD}` };
const json = (body: unknown): Answer => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) });
const rows = Array.from({ length: 200 }, (_, i) => ({ id: String(i), title: `部署 station ${i}`, agents: [], lastActiveAt: 1791478600000 + i }));

test("a whole JSON answer is compressed for a client that asks so, and only then", async () => {
  const answer = json(rows);
  const sent = await compressed(answer, asks, "/chats");
  assert.equal(sent.headers["content-encoding"], ZSTD);
  assert.deepEqual(JSON.parse(zstdDecompressSync(sent.body as Buffer).toString()), rows);
  assert.ok((sent.body as Buffer).length < (answer.body as Buffer).length / 5);
  // Not asked, a preview's, a picture, or small: as it is.
  assert.equal(await compressed(answer, {}, "/chats"), answer);
  assert.equal(await compressed(answer, { "accept-encoding": "gzip" }, "/chats"), answer);
  const page = { ...answer, headers: { "content-type": "text/html" } };
  assert.equal(await compressed(page, asks, "/preview/5173/index.html"), page);
  const picture = { ...answer, headers: { "content-type": "image/png" } };
  assert.equal(await compressed(picture, asks, "/sessions/k/files"), picture);
  const otherPlusJson = { ...answer, headers: { "content-type": "application/problem+json" } };
  assert.equal(await compressed(otherPlusJson, asks, "/chats", ["application/vnd.stillfail.batch-lines+json"]), otherPlusJson);
  const small = json({ ok: true });
  assert.equal(await compressed(small, asks, "/threads/1"), small);
});

const pages = Array.from({ length: 40 }, (_, p) => ({ status: 200, body: { last: 50, entries: Array.from({ length: 50 }, (_, i) => ({ n: i + 1, thread: p, kind: "message", authorKind: i % 2 ? "agent" : "person", author: i % 2 ? "chat:c-00be6a2584" : "a@x.com", text: `第 ${p}.${i} 条：${"部署 station 之后看日志 ".repeat(1 + ((p * 7 + i) % 5))}${(p * 131 + i * 17) % 997}`, attachments: [], quotes: [], at: 1791478600000 + p * 1000 + i })) } }));

test("several reads in one are compressed whole at the fast level, as any answer", async () => {
  const answer = json({ answers: pages });
  const batch = await compressed(answer, asks, "/batch");
  const one = await compressed(answer, asks, "/threads/1/entries");
  assert.deepEqual(JSON.parse(zstdDecompressSync(batch.body as Buffer).toString()), { answers: pages });
  assert.deepEqual(batch.body, one.body);
  assert.ok((batch.body as Buffer).length < (answer.body as Buffer).length / 5);
});

test("a batch's answers a line at a time are compressed line by line, each whole as it arrives, and let go of at once", async () => {
  // (admin.ts `batchLines`: one page read, one line given; the next page not read yet)
  const lines = pages.map((p) => `${JSON.stringify(p)}\n`);
  let at = 0;
  let let_go = false;
  const source: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => source,
    next: async () => (at < lines.length ? { done: false, value: Buffer.from(lines[at++]!) } : new Promise(() => {})),
    return: async () => {
      let_go = true;
      return { done: true, value: undefined };
    },
  };
  const batchLines = ["application/vnd.stillfail.batch-lines+json"];
  const sent = await compressed({ status: 200, headers: { "content-type": "application/vnd.stillfail.batch-lines+json", "cache-control": "no-store" }, body: source }, asks, "/batch", batchLines);
  assert.equal(sent.headers["content-encoding"], ZSTD);
  const it = (sent.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const read = createZstdDecompress();
  // (as bytes: a page's Chinese is split across the pieces it is decompressed in)
  const got: Buffer[] = [];
  read.on("data", (part: Buffer) => got.push(part));
  let sentBytes = 0;
  let raw = 0;
  for (let i = 0; i < lines.length; i++) {
    const next = await it.next();
    assert.equal(next.done, false);
    sentBytes += next.value.length;
    raw += Buffer.byteLength(lines[i]!);
    await new Promise((resolve) => read.write(next.value, resolve));
    // Each line reads whole as it comes, none waiting for the next page.
    const text = Buffer.concat(got).toString();
    assert.equal(text, lines.slice(0, i + 1).join(""));
    assert.deepEqual(JSON.parse(text.trimEnd().split("\n").at(-1)!), pages[i]);
  }
  // (each page against the pages before it)
  assert.ok(sentBytes < raw / 5, `${sentBytes} < ${raw} / 5`);
  read.close();
  await it.return?.();
  assert.equal(let_go, true);
});

test("a compressed stream finishes its zstd frame once on normal EOF (including empty) and never fakes a trailer on cancel or error", async () => {
  const batchLines = ["application/vnd.stillfail.batch-lines+json"];
  // Non-empty normal EOF: ends with a complete zstd frame readable by strict whole-frame decompression.
  const lines = pages.slice(0, 4).map((p) => `${JSON.stringify(p)}\n`);
  const finite = async function* () {
    for (const l of lines) yield Buffer.from(l);
  };
  const sent = await compressed({ status: 200, headers: { "content-type": "application/vnd.stillfail.batch-lines+json", "cache-control": "no-store" }, body: finite() }, asks, "/batch", batchLines);
  assert.equal(sent.headers["content-encoding"], ZSTD);
  const chunks: Buffer[] = [];
  for await (const c of sent.body as AsyncIterable<Buffer>) chunks.push(c);
  const packed = Buffer.concat(chunks);
  assert.equal(zstdDecompressSync(packed).toString(), lines.join(""));
  assert.ok(packed.length < Buffer.byteLength(lines.join("")) / 2);

  // Empty source normal EOF: still produces a valid empty zstd frame.
  const emptySource = async function* (): AsyncGenerator<Buffer> {};
  const emptySent = await compressed({ status: 200, headers: { "content-type": "application/vnd.stillfail.batch-lines+json" }, body: emptySource() }, asks, "/batch", batchLines);
  assert.equal(emptySent.headers["content-encoding"], ZSTD);
  const emptyChunks: Buffer[] = [];
  for await (const c of emptySent.body as AsyncIterable<Buffer>) emptyChunks.push(c);
  assert.ok(emptyChunks.length >= 1);
  assert.equal(zstdDecompressSync(Buffer.concat(emptyChunks)).length, 0);

  // Cancelled stream: closes without emitting a frame trailer, so strict decompression rejects it as incomplete.
  let released = false;
  let idx = 0;
  const cancellable: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => cancellable,
    next: async () => (idx < lines.length ? { done: false, value: Buffer.from(lines[idx++]!) } : { done: true, value: undefined }),
    return: async () => {
      released = true;
      return { done: true, value: undefined };
    },
  };
  const cancelSent = await compressed({ status: 200, headers: { "content-type": "application/vnd.stillfail.batch-lines+json" }, body: cancellable }, asks, "/batch", batchLines);
  const cancelIt = (cancelSent.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const first = await cancelIt.next();
  assert.equal(first.done, false);
  await cancelIt.return?.();
  assert.equal(released, true);
  assert.deepEqual(await cancelIt.next(), { done: true, value: undefined });
  assert.throws(() => zstdDecompressSync(first.value as Buffer));

  // Concurrent return() while next() is in-flight inside compress() or finish() settles cleanly without hanging.
  let releaseChunk!: () => void;
  let releasedInCompress = false;
  const bigChunk = Buffer.from(lines.join("").repeat(20));
  const raceCompressSource: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => raceCompressSource,
    next: () => new Promise((resolve) => { releaseChunk = () => resolve({ done: false, value: bigChunk }); }),
    return: async () => {
      releasedInCompress = true;
      return { done: true, value: undefined };
    },
  };
  const raceCompress = await compressed({ status: 200, headers: { "content-type": "application/vnd.stillfail.batch-lines+json" }, body: raceCompressSource }, asks, "/batch", batchLines);
  const rcIt = (raceCompress.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const rcNext = rcIt.next();
  releaseChunk();
  // Let microtask enter compress(chunk), then cancel while zstd flush is pending on libuv threadpool.
  await Promise.resolve();
  const [rcRes] = await Promise.all([rcNext, rcIt.return?.()]);
  assert.equal(releasedInCompress, true);
  assert.deepEqual(rcRes, { done: true, value: undefined });

  let releaseEof!: () => void;
  let releasedInFinish = false;
  const raceFinishSource: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => raceFinishSource,
    next: () => new Promise((resolve) => { releaseEof = () => resolve({ done: true, value: undefined }); }),
    return: async () => {
      releasedInFinish = true;
      return { done: true, value: undefined };
    },
  };
  const raceFinish = await compressed({ status: 200, headers: { "content-type": "application/vnd.stillfail.batch-lines+json" }, body: raceFinishSource }, asks, "/batch", batchLines);
  const rfIt = (raceFinish.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const rfNext = rfIt.next();
  releaseEof();
  // Let microtask enter finish(), then cancel while z.end() is pending.
  await Promise.resolve();
  const [rfRes] = await Promise.all([rfNext, rfIt.return?.()]);
  assert.equal(releasedInFinish, true);
  assert.deepEqual(rfRes, { done: true, value: undefined });

  // Errored source: propagates error without emitting a frame trailer.
  const failing: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]() {
      let step = 0;
      return {
        async next() {
          if (step++ === 0) return { done: false, value: Buffer.from(lines[0]!) };
          throw new Error("boom");
        },
      };
    },
  };
  const failSent = await compressed({ status: 200, headers: { "content-type": "application/x-ndjson" }, body: failing }, asks, "/batch", batchLines);
  const failChunks: Buffer[] = [];
  await assert.rejects(async () => {
    for await (const c of failSent.body as AsyncIterable<Buffer>) failChunks.push(c);
  }, /boom/);
  assert.equal(failChunks.length, 1);
  assert.throws(() => zstdDecompressSync(Buffer.concat(failChunks)));
});

test("an event stream is compressed event by event, each whole as it arrives, and let go of at once", async () => {
  const events = [
    ...Array.from({ length: 50 }, (_, i) => `id: 1f2e3d4c.${i}\nevent: session\ndata: ${JSON.stringify({ key: `chat:c-${i % 5}`, turns: i, process: "warm" })}\n\n`),
    // One far bigger than what a stream holds back unread.
    `event: live\ndata: ${JSON.stringify({ entries: Array.from({ length: 4000 }, (_, i) => ({ kind: "tool_call", text: `step ${i} ${"x".repeat(200)}` })) })}\n\n`,
    "event: session\ndata: {}\n\n",
  ];
  let at = 0;
  let let_go = false;
  const source: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => source,
    next: async () => (at < events.length ? { done: false, value: Buffer.from(events[at++]!) } : new Promise(() => {})),
    return: async () => {
      let_go = true;
      return { done: true, value: undefined };
    },
  };
  const sent = await compressed({ status: 200, headers: { "content-type": "text/event-stream" }, body: source }, asks, "/events");
  assert.equal(sent.headers["content-encoding"], ZSTD);
  const it = (sent.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  // As a client reads it: each piece as it comes.
  const read = createZstdDecompress();
  let got = "";
  read.on("data", (part: Buffer) => (got += part.toString()));
  let sentBytes = 0;
  let raw = 0;
  for (let i = 0; i < events.length; i++) {
    const next = await it.next();
    assert.equal(next.done, false);
    sentBytes += next.value.length;
    raw += Buffer.byteLength(events[i]!);
    await new Promise((resolve) => read.write(next.value, resolve));
    // All that came so far reads as all the events so far: none waits for the next.
    assert.equal(got, events.slice(0, i + 1).join(""));
  }
  assert.ok(sentBytes < raw / 5);
  read.close();
  await it.return?.();
  assert.equal(let_go, true);
});

test("an answer whose head cannot be written lets go of the stream it would have sent", async () => {
  // The caller went while its answer was being made (GET /events reads the sidebar first): the events' follower made
  // for it is let go of, not kept and told everything for good.
  let let_go = 0;
  const source: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => source,
    next: () => new Promise(() => {}),
    return: async () => {
      let_go++;
      return { done: true, value: undefined };
    },
  };
  const gone: Stream = {
    read: async () => null,
    write: async () => {
      throw new Error("Cannot call write after a stream was destroyed");
    },
    finish: async () => {},
    stopped: () => new Promise(() => {}),
    reset: async () => {},
  };
  await assert.rejects(send(gone, { status: 200, headers: { "content-type": "text/event-stream" }, body: source }), /destroyed/);
  assert.equal(let_go, 1);
});

test("a whole answer says its length, so a picture shows how far it has come; a compressed one does not", async () => {
  const written: Buffer[] = [];
  const to: Stream = {
    read: async () => null,
    write: async (b: Buffer) => void written.push(b),
    finish: async () => {},
    stopped: () => new Promise(() => {}),
    reset: async () => {},
  };
  const head = async (answer: Answer) => {
    written.length = 0;
    await send(to, answer);
    return JSON.parse(written[0]!.toString()).headers as Record<string, string>;
  };
  const picture = Buffer.alloc(170 * 1024, 1);
  assert.equal((await head({ status: 200, headers: { "content-type": "image/png" }, body: picture }))["content-length"], String(picture.length));
  assert.equal(written[1], picture);
  const zipped = await compressed(json(rows), asks, "/chats");
  assert.equal((await head(zipped))["content-length"], undefined);
});

test("preview responses use x-stillfail-wire-encoding: zstd when negotiated, preserving content-length and skipping binary/pre-encoded assets", async () => {
  const wireAsk = { [WIRE_ENCODING]: ZSTD };
  const wasmPayload = Buffer.from("\x00asm\x01\x00\x00\x00" + "func_body_payload_".repeat(2000));
  const wasmAnswer: Answer = {
    status: 200,
    headers: { "content-type": "application/wasm", "content-length": String(wasmPayload.length) },
    body: wasmPayload,
  };

  // Without x-stillfail-wire-encoding header (legacy client): never compressed even if accept-encoding: zstd is present.
  assert.equal(await compressed(wasmAnswer, asks, "/preview/5173/app.wasm", [], WIRE_ENCODING), wasmAnswer);
  // Without wireEncoding parameter: never compressed.
  assert.equal(await compressed(wasmAnswer, wireAsk, "/preview/5173/app.wasm"), wasmAnswer);

  // With x-stillfail-wire-encoding: zstd on a Buffer WASM asset: compressed, content-length preserved, content-encoding untouched.
  const sentWasm = await compressed(wasmAnswer, wireAsk, "/preview/5173/app.wasm", [], WIRE_ENCODING);
  assert.equal(sentWasm.headers[WIRE_ENCODING], ZSTD);
  assert.equal(sentWasm.headers["content-encoding"], undefined);
  assert.equal(sentWasm.headers["content-length"], String(wasmPayload.length));
  assert.deepEqual(zstdDecompressSync(sentWasm.body as Buffer), wasmPayload);
  assert.ok((sentWasm.body as Buffer).length < wasmPayload.length / 5);

  // Buffer without explicit content-length records original uncompressed length so send() does not overwrite with compressed length.
  const jsPayload = Buffer.from("export const value = " + JSON.stringify("hello-preview-world-".repeat(200)) + ";\n");
  const jsSent = await compressed({ status: 200, headers: { "content-type": "text/javascript; charset=utf-8" }, body: jsPayload }, wireAsk, "/preview/5173/app.js", [], WIRE_ENCODING);
  assert.equal(jsSent.headers[WIRE_ENCODING], ZSTD);
  assert.equal(jsSent.headers["content-length"], String(jsPayload.length));
  assert.deepEqual(zstdDecompressSync(jsSent.body as Buffer), jsPayload);

  // Streamed preview response (e.g. proxyPreview Readable): streaming zstd with complete frame on EOF and preserved content-length.
  const htmlChunks = [Buffer.from("<!doctype html><html><body>"), Buffer.from("<p>preview</p>".repeat(500)), Buffer.from("</body></html>")];
  const htmlFull = Buffer.concat(htmlChunks);
  const htmlStream = async function* () {
    for (const c of htmlChunks) yield c;
  };
  const sentStream = await compressed(
    { status: 200, headers: { "content-type": "text/html; charset=utf-8", "content-length": String(htmlFull.length) }, body: htmlStream() },
    { [WIRE_ENCODING]: "gzip, zstd" },
    "/preview/5173/index.html",
    [],
    WIRE_ENCODING,
  );
  assert.equal(sentStream.headers[WIRE_ENCODING], ZSTD);
  assert.equal(sentStream.headers["content-encoding"], undefined);
  assert.equal(sentStream.headers["content-length"], String(htmlFull.length));
  const outChunks: Buffer[] = [];
  for await (const c of sentStream.body as AsyncIterable<Buffer>) outChunks.push(c);
  const packedHtml = Buffer.concat(outChunks);
  assert.deepEqual(zstdDecompressSync(packedHtml), htmlFull);
  assert.ok(packedHtml.length < htmlFull.length / 5);

  // Binary media, fonts, already content-encoded, and tiny buffers are left untouched.
  const skipped: Answer[] = [
    { status: 200, headers: { "content-type": "image/png" }, body: wasmPayload },
    { status: 200, headers: { "content-type": "font/woff2" }, body: wasmPayload },
    { status: 200, headers: { "content-type": "text/javascript", "content-encoding": "gzip" }, body: wasmPayload },
    { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("tiny") },
  ];
  for (const skip of skipped) {
    assert.equal(await compressed(skip, wireAsk, "/preview/5173/asset", [], WIRE_ENCODING), skip);
  }

  // Upstream-spoofed x-stillfail-wire-encoding header is always stripped:
  // (a) Incompressible asset (image/png): stripped and body passed through uncompressed.
  const spoofedPng: Answer = { status: 200, headers: { "content-type": "image/png", "X-Stillfail-Wire-Encoding": ZSTD }, body: wasmPayload };
  const cleanedPng = await compressed(spoofedPng, wireAsk, "/preview/5173/logo.png", [], WIRE_ENCODING);
  assert.equal(cleanedPng.headers[WIRE_ENCODING], undefined);
  assert.equal(cleanedPng.headers["X-Stillfail-Wire-Encoding"], undefined);
  assert.equal(cleanedPng.body, wasmPayload);

  // (b) Compressible asset (application/wasm) with negotiated client: spoofed header stripped, body validly compressed.
  const spoofedWasm: Answer = { status: 200, headers: { "content-type": "application/wasm", "X-Stillfail-Wire-Encoding": ZSTD, "content-length": String(wasmPayload.length) }, body: wasmPayload };
  const compressedSpoofed = await compressed(spoofedWasm, wireAsk, "/preview/5173/app.wasm", [], WIRE_ENCODING);
  assert.equal(compressedSpoofed.headers[WIRE_ENCODING], ZSTD);
  assert.equal(compressedSpoofed.headers["X-Stillfail-Wire-Encoding"], undefined);
  assert.equal(compressedSpoofed.headers["content-length"], String(wasmPayload.length));
  assert.deepEqual(zstdDecompressSync(compressedSpoofed.body as Buffer), wasmPayload);

  // (c) Compressible asset with legacy client (no wire negotiation): spoofed header stripped, body passed through raw.
  const legacySpoofed = await compressed(spoofedWasm, {}, "/preview/5173/app.wasm", [], WIRE_ENCODING);
  assert.equal(legacySpoofed.headers[WIRE_ENCODING], undefined);
  assert.equal(legacySpoofed.headers["X-Stillfail-Wire-Encoding"], undefined);
  assert.equal(legacySpoofed.body, wasmPayload);

  // HEAD requests and bodyless status codes (1xx, 204, 304) must never be wire-compressed or open a zstd stream.
  const emptyStream = async function* (): AsyncGenerator<Buffer> {};
  const headStreamAnswer: Answer = { status: 200, headers: { "content-type": "application/wasm", "content-length": String(wasmPayload.length) }, body: emptyStream() };
  assert.equal(await compressed(headStreamAnswer, wireAsk, "/preview/5173/app.wasm", [], WIRE_ENCODING, "HEAD"), headStreamAnswer);
  const headBufAnswer: Answer = { status: 200, headers: { "content-type": "application/wasm", "content-length": String(wasmPayload.length) }, body: Buffer.alloc(0) };
  assert.equal(await compressed(headBufAnswer, wireAsk, "/preview/5173/app.wasm", [], WIRE_ENCODING, "head"), headBufAnswer);
  for (const status of [103, 204, 304]) {
    const bodylessStream: Answer = { status, headers: { "content-type": "application/wasm" }, body: emptyStream() };
    assert.equal(await compressed(bodylessStream, wireAsk, "/preview/5173/app.wasm", [], WIRE_ENCODING, "GET"), bodylessStream);
    const bodylessBuf: Answer = { status, headers: { "content-type": "application/wasm" }, body: wasmPayload };
    assert.equal(await compressed(bodylessBuf, wireAsk, "/preview/5173/app.wasm", [], WIRE_ENCODING, "GET"), bodylessBuf);
  }
});

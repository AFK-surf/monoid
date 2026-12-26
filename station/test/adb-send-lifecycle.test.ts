import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fetchOnPhone, staged } from "../src/adb/send.ts";
import type { Connection, Stream } from "../src/mesh/native.ts";
import { wall } from "../src/ops/fibers.ts";

function sha16(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex").slice(0, 16);
}

function flushTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeStream(opts: {
  chunks?: Array<Buffer | Error | null>;
  write?: (b: Buffer) => Promise<void>;
  finish?: () => Promise<void>;
  read?: () => Promise<Buffer | null>;
  onReset?: (code: number) => void;
} = {}): { stream: Stream; wrote: Buffer[]; resetCodes: number[] } {
  const wrote: Buffer[] = [];
  const resetCodes: number[] = [];
  const queue = [...(opts.chunks ?? [])];
  const stream: Stream = {
    read:
      opts.read ??
      (async () => {
        const next = queue.shift();
        if (next === undefined || next === null) return null;
        if (next instanceof Error) throw next;
        return next;
      }),
    write:
      opts.write ??
      (async (b) => {
        wrote.push(b);
      }),
    finish: opts.finish ?? (async () => {}),
    stopped: async () => null,
    reset: async (code) => {
      resetCodes.push(code);
      opts.onReset?.(code);
    },
  };
  return { stream, wrote, resetCodes };
}

test("staged() removes its temporary .part file when rename fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-send-lifecycle-"));
  try {
    writeFileSync(join(dir, "app.apk"), "apk bytes");
    const targetName = `${sha16("apk bytes")}-app.apk`;
    mkdirSync(join(dir, "uploads", targetName), { recursive: true });

    await assert.rejects(staged(dir, "app.apk"));

    const leftoverParts = readdirSync(join(dir, "uploads")).filter((entry) => entry.endsWith(".part"));
    assert.deepEqual(leftoverParts, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("staged() handles concurrent calls for the same file without .part collisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-send-lifecycle-"));
  try {
    const payload = Buffer.alloc(256 * 1024, 0x5a);
    writeFileSync(join(dir, "blob.bin"), payload);
    const expected = { name: `${sha16(payload)}-blob.bin`, size: payload.length };

    const results = await Promise.all(Array.from({ length: 16 }, () => staged(dir, "blob.bin")));
    for (const res of results) assert.deepEqual(res, expected);

    const written = readFileSync(join(dir, "uploads", expected.name));
    assert.equal(Buffer.compare(written, payload), 0);

    const leftoverParts = readdirSync(join(dir, "uploads")).filter((entry) => entry.endsWith(".part"));
    assert.deepEqual(leftoverParts, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("staged() handles empty files, preserves existing mtime, and rejects directories cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adb-send-lifecycle-"));
  try {
    const sub = join(dir, "subdir");
    mkdirSync(sub);
    await assert.rejects(staged(dir, "subdir"), /not a file/);
    assert.equal(readdirSync(dir).includes("uploads"), false);

    writeFileSync(join(dir, "empty.bin"), "");
    const first = await staged(dir, "empty.bin");
    assert.deepEqual(first, { name: `${sha16("")}-empty.bin`, size: 0 });
    const mtime = statSync(join(dir, "uploads", first.name)).mtimeMs;

    const second = await staged(dir, "empty.bin");
    assert.deepEqual(second, first);
    assert.equal(statSync(join(dir, "uploads", first.name)).mtimeMs, mtime);
    assert.deepEqual(readdirSync(join(dir, "uploads")).filter((entry) => entry.endsWith(".part")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchOnPhone() rejects immediately when signal is already aborted without calling openBi()", async () => {
  let openBiCalls = 0;
  const mock = makeStream({ chunks: [Buffer.from(`${JSON.stringify({ path: "/sdcard/a.apk" })}\n`)] });
  const conn = {
    openBi: async () => {
      openBiCalls += 1;
      return mock.stream;
    },
  } as unknown as Connection;

  const ac = new AbortController();
  ac.abort(new Error("already stopped"));

  await assert.rejects(fetchOnPhone(conn, "k1", "ab-a.apk", 9, undefined, ac.signal), /already stopped/);
  assert.equal(openBiCalls, 0);
  assert.equal(mock.wrote.length, 0);
});

test("fetchOnPhone() aborts while openBi() is pending and resets the late-opened stream", async () => {
  let resolveOpen!: (s: Stream) => void;
  const conn = {
    openBi: () =>
      new Promise<Stream>((resolve) => {
        resolveOpen = resolve;
      }),
  } as unknown as Connection;

  const ac = new AbortController();
  const pending = fetchOnPhone(conn, "k1", "ab-a.apk", 9, undefined, ac.signal);
  ac.abort(new Error("cancelled while opening"));

  await assert.rejects(pending, /cancelled while opening/);

  const late = makeStream();
  resolveOpen(late.stream);
  await flushTurn();

  assert.deepEqual(late.resetCodes, [0]);
  assert.equal(late.wrote.length, 0);
});

test("fetchOnPhone() resets a late-opened stream after FETCH_OPEN times out", async (t) => {
  t.mock.method(wall, "within", async () => {
    throw new Error("the phone did not take the file");
  });

  let resolveOpen!: (s: Stream) => void;
  const conn = {
    openBi: () =>
      new Promise<Stream>((resolve) => {
        resolveOpen = resolve;
      }),
  } as unknown as Connection;

  const result = await fetchOnPhone(conn, "k1", "ab-a.apk", 9);
  assert.deepEqual(result, { error: "the phone did not take the file", at: 0, old: false });

  const late = makeStream();
  resolveOpen(late.stream);
  await flushTurn();

  assert.deepEqual(late.resetCodes, [0]);
  assert.equal(late.wrote.length, 0);
});

test("fetchOnPhone() aborts immediately while reading even if stream.read() stays pending or returns EOF on reset", async () => {
  // Subcase A: stream.read() stays pending even after reset(0).
  {
    let notifyReading!: () => void;
    const readingStarted = new Promise<void>((resolve) => {
      notifyReading = resolve;
    });
    const mock = makeStream({
      read: () => {
        notifyReading();
        return new Promise<Buffer | null>(() => {});
      },
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    const ac = new AbortController();
    const pending = fetchOnPhone(conn, "k1", "ab-a.apk", 9, undefined, ac.signal);
    await readingStarted;
    ac.abort(new Error("cancelled while reading"));

    await assert.rejects(pending, /cancelled while reading/);
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // Subcase B: stream.read() resolves null (EOF) when reset(0) fires.
  {
    let notifyReading!: () => void;
    const readingStarted = new Promise<void>((resolve) => {
      notifyReading = resolve;
    });
    let resolveRead!: (v: Buffer | null) => void;
    const mock = makeStream({
      read: () => {
        notifyReading();
        return new Promise<Buffer | null>((resolve) => {
          resolveRead = resolve;
        });
      },
      onReset: () => {
        resolveRead(null);
      },
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    const ac = new AbortController();
    const pending = fetchOnPhone(conn, "k1", "ab-a.apk", 9, undefined, ac.signal);
    await readingStarted;
    ac.abort(new Error("cancelled with eof"));

    await assert.rejects(pending, /cancelled with eof/);
    assert.deepEqual(mock.resetCodes, [0]);
  }
});

test("fetchOnPhone() resets the stream on write, finish, JSON parse, and callback errors", async () => {
  // write error
  {
    const mock = makeStream({
      write: async () => {
        throw new Error("write broke");
      },
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9), { error: "write broke", at: 0, old: false });
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // finish error
  {
    const mock = makeStream({
      finish: async () => {
        throw new Error("finish broke");
      },
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9), { error: "finish broke", at: 0, old: false });
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // malformed JSON after progress
  {
    const mock = makeStream({
      chunks: [Buffer.from('{"at":4}\n'), Buffer.from("{bad-json\n")],
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    const res = await fetchOnPhone(conn, "k1", "ab-a.apk", 9);
    assert.equal("error" in res, true);
    if ("error" in res) {
      assert.equal(res.at, 4);
      assert.equal(res.old, false);
    }
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // heard callback throws
  {
    const mock = makeStream({
      chunks: [Buffer.from('{"at":4}\n'), Buffer.from('{"path":"/sdcard/a.apk"}\n')],
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    const res = await fetchOnPhone(conn, "k1", "ab-a.apk", 9, () => {
      throw new Error("callback boom");
    });
    assert.deepEqual(res, { error: "callback boom", at: 4, old: false });
    assert.deepEqual(mock.resetCodes, [0]);
  }
});

test("fetchOnPhone() rejects non-object or malformed JSON replies and guards invalid byte counts", async () => {
  // Non-object JSON scalar
  {
    const mock = makeStream({ chunks: [Buffer.from("123\n")] });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9), { error: "invalid phone fetch reply", at: 0, old: false });
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // JSON array
  {
    const mock = makeStream({ chunks: [Buffer.from('["unexpected"]\n')] });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9), { error: "invalid phone fetch reply", at: 0, old: false });
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // Negative progress byte count
  {
    const heard: number[] = [];
    const mock = makeStream({ chunks: [Buffer.from('{"at":-5}\n'), Buffer.from('{"path":"/sdcard/a.apk"}\n')] });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9, (at) => heard.push(at)), {
      error: "invalid phone fetch reply",
      at: 0,
      old: false,
    });
    assert.deepEqual(heard, []);
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // Non-integer progress byte count
  {
    const heard: number[] = [];
    const mock = makeStream({ chunks: [Buffer.from('{"at":1.5}\n')] });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9, (at) => heard.push(at)), {
      error: "invalid phone fetch reply",
      at: 0,
      old: false,
    });
    assert.deepEqual(heard, []);
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // Invalid `at` in an error reply preserves the last valid progress count
  {
    const mock = makeStream({ chunks: [Buffer.from('{"at":4}\n'), Buffer.from('{"error":"disk full","at":-1}\n')] });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9), { error: "disk full", at: 4, old: false });
    assert.deepEqual(mock.resetCodes, []);
  }

  // Wrong-typed `path` or `error` fields fail as invalid replies and reset the stream
  {
    const mock = makeStream({ chunks: [Buffer.from('{"path":123}\n')] });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    assert.deepEqual(await fetchOnPhone(conn, "k1", "ab-a.apk", 9), { error: "invalid phone fetch reply", at: 0, old: false });
    assert.deepEqual(mock.resetCodes, [0]);
  }

  // Aborting synchronously inside heard() stops without starting another read
  {
    let reads = 0;
    const mock = makeStream({
      read: async () => {
        reads += 1;
        return reads === 1 ? Buffer.from('{"at":4}\n') : Buffer.from('{"path":"/sdcard/a.apk"}\n');
      },
    });
    const conn = { openBi: async () => mock.stream } as unknown as Connection;
    const ac = new AbortController();
    await assert.rejects(
      fetchOnPhone(conn, "k1", "ab-a.apk", 9, () => ac.abort(new Error("stop in heard")), ac.signal),
      /stop in heard/,
    );
    assert.equal(reads, 1);
    assert.deepEqual(mock.resetCodes, [0]);
  }
});

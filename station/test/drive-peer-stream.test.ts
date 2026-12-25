// Remote Drive transfer byte-stream cleanup (src/drive/module.ts `peerSource`, src/drive/transfers.ts `Transfers`):
// every peer byte stream opened by `drive.part` (`whole: true`) must be closed via `return()` when a file finishes,
// when a transfer is cancelled or fails mid-file, when a stream read fails, or when a header carrying bytes is invalid.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Drive, DriveError } from "../src/drive/drive.ts";
import { peerSource } from "../src/drive/module.ts";
import { type Transfer, Transfers } from "../src/drive/transfers.ts";
import { type Bytes, withBytes } from "../src/mesh/bus.ts";
import { given } from "./hub-fakes.ts";

function makeStation(t: test.TestContext, name: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `drive-peer-stream-${name}-`)));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  mkdirSync(data, { recursive: true });
  const config = { drive: { roots: [root] } } as any;
  const drive = new Drive({ config: () => config, protect: () => [data], home: base });
  return { base, root, data, drive };
}

const baseSpec = (root: string, names: string[], over: Partial<Parameters<Transfers["start"]>[0]> = {}) => ({
  by: "a@x",
  workspace: "ws",
  home: true,
  anywhere: true,
  move: false,
  conflicts: {},
  from: { station: "A", grant: "g", root: "/remote", path: "", names },
  to: { root, path: "" },
  ...over,
});

function trackedBytes(chunks: Buffer[], onClose: () => void, opts?: { throwOnReturn?: boolean }): Bytes {
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      let closed = false;
      return {
        async next() {
          if (closed || i >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: chunks[i++]! };
        },
        async return() {
          if (!closed) {
            closed = true;
            onClose();
          }
          if (opts?.throwOnReturn) throw new Error("teardown boom");
          return { done: true, value: undefined };
        },
      };
    },
  };
}

test("completed remote copy closes peer byte streams for empty, single-chunk, and multi-chunk files", async (t) => {
  const s = makeStation(t, "eof");
  const small = Buffer.from("hello world");
  const multi = Buffer.from(Array.from({ length: 600 * 1024 }, (_, i) => i % 251));
  const files: Record<string, Buffer> = {
    "empty.txt": Buffer.alloc(0),
    "small.txt": small,
    "multi.bin": multi,
  };
  const opened: string[] = [];
  const closed: string[] = [];

  const ask = async (_station: string, req: any) => {
    if (req.method === "drive.walk") {
      return {
        items: Object.entries(files).map(([path, buf]) => ({ path, dir: false, size: buf.length })),
      };
    }
    if (req.method === "drive.part") {
      const buf = files[req.path];
      assert.ok(buf !== undefined, `unexpected path ${req.path}`);
      opened.push(req.path);
      // Deliver the entire file in one piece (as driveForPeer does for <= 1 MiB PIECE),
      // so peerSource finishes at c.at >= c.size without reading a trailing { done: true }.
      return withBytes(
        { size: buf.length, mtime: 1000 },
        trackedBytes(buf.length === 0 ? [Buffer.alloc(0)] : [buf.subarray(req.offset)], () => closed.push(req.path)),
      );
    }
    throw new Error(`unexpected method ${req.method}`);
  };

  let clock = 1_000_000;
  const transfers = new Transfers({
    dir: join(s.data, "drive-transfers"),
    driveFor: () => s.drive,
    remote: (tr) => peerSource(ask, tr),
    now: () => clock,
    changed: () => {},
  });
  t.after(() => transfers.close());

  const tr = transfers.start(baseSpec(s.root, ["empty.txt", "small.txt", "multi.bin"]));
  await transfers.idle();

  const done = transfers.get(tr.id)!;
  assert.equal(done.state, "done", done.error);
  assert.equal(readFileSync(join(s.root, "empty.txt")).length, 0);
  assert.deepEqual(readFileSync(join(s.root, "small.txt")), small);
  assert.deepEqual(readFileSync(join(s.root, "multi.bin")), multi);
  assert.deepEqual(opened, ["empty.txt", "small.txt", "multi.bin"]);
  assert.deepEqual(closed, ["empty.txt", "small.txt", "multi.bin"]);
});

test("cancelling a remote transfer mid-file closes the open peer byte stream", async (t) => {
  const s = makeStation(t, "cancel");
  const totalSize = 800 * 1024;
  const chunk = Buffer.alloc(256 * 1024, 0x41);
  let closed = 0;

  const ask = async (_station: string, req: any) => {
    if (req.method === "drive.walk") {
      return { items: [{ path: "big.bin", dir: false, size: totalSize }] };
    }
    if (req.method === "drive.part") {
      return withBytes(
        { size: totalSize, mtime: 2000 },
        trackedBytes([chunk, chunk, chunk, Buffer.alloc(totalSize - 3 * chunk.length, 0x42)], () => {
          closed++;
        }),
      );
    }
    throw new Error(`unexpected method ${req.method}`);
  };

  let trId = "";
  const origUpload = s.drive.upload.bind(s.drive);
  let uploads = 0;
  s.drive.upload = async (...args) => {
    uploads++;
    const res = await origUpload(...args);
    if (uploads === 1) transfers.cancel("a@x", trId);
    return res;
  };
  t.after(() => {
    s.drive.upload = origUpload;
  });

  const transfers = new Transfers({
    dir: join(s.data, "drive-transfers"),
    driveFor: () => s.drive,
    remote: (tr) => peerSource(ask, tr),
    now: () => 1_000_000,
    changed: () => {},
  });
  t.after(() => transfers.close());

  trId = transfers.start(baseSpec(s.root, ["big.bin"])).id;
  await transfers.idle();

  assert.equal(transfers.get(trId)!.state, "cancelled");
  assert.equal(uploads, 1);
  assert.equal(closed, 1, "active peer byte stream must be closed on cancel");
});

test("upload failure mid-file closes the open peer byte stream without masking the error", async (t) => {
  const s = makeStation(t, "upload-fail");
  const totalSize = 800 * 1024;
  const chunk = Buffer.alloc(256 * 1024, 0x55);
  let closed = 0;

  const ask = async (_station: string, req: any) => {
    if (req.method === "drive.walk") {
      return { items: [{ path: "big.bin", dir: false, size: totalSize }] };
    }
    if (req.method === "drive.part") {
      return withBytes(
        { size: totalSize, mtime: 3000 },
        trackedBytes(
          [chunk, chunk, chunk, Buffer.alloc(totalSize - 3 * chunk.length, 0x56)],
          () => {
            closed++;
          },
          { throwOnReturn: true },
        ),
      );
    }
    throw new Error(`unexpected method ${req.method}`);
  };

  const origUpload = s.drive.upload.bind(s.drive);
  s.drive.upload = async () => {
    throw new DriveError("io", "no space left on device");
  };
  t.after(() => {
    s.drive.upload = origUpload;
  });

  const transfers = new Transfers({
    dir: join(s.data, "drive-transfers"),
    driveFor: () => s.drive,
    remote: (tr) => peerSource(ask, tr),
    now: () => 1_000_000,
    changed: () => {},
  });
  t.after(() => transfers.close());

  const tr = transfers.start(baseSpec(s.root, ["big.bin"]));
  await transfers.idle();

  const failed = transfers.get(tr.id)!;
  assert.equal(failed.state, "failed");
  assert.match(failed.error!, /no space left on device/);
  assert.equal(closed, 1, "active peer byte stream must be closed on upload failure");
});

test("peerSource closes byte streams on invalid size header, mid-stream read error, and tolerates return() error at EOF", async () => {
  const dummyTransfer = {
    id: "t1",
    by: "a@x",
    workspace: "ws",
    home: true,
    anywhere: true,
    move: false,
    from: { station: "A", grant: "g", root: "/r", path: "", names: ["f"] },
    to: { root: "/dst", path: "" },
    conflicts: {},
    state: "copying",
    items: [],
    done: 0,
    at: 0,
    total: 0,
    copied: 0,
    placed: {},
    createdAt: 1,
  } as Transfer;

  // 1. Invalid / missing / negative size carrying [BYTES] closes the stream before throwing.
  let headerClosed = 0;
  let badHeaderCall = 0;
  const badHeaderSource = peerSource(async () => {
    badHeaderCall++;
    const meta = badHeaderCall === 1 ? { mtime: 1 } : { size: -5, mtime: 1 };
    return withBytes(meta, trackedBytes([Buffer.from("x")], () => { headerClosed++; }));
  }, dummyTransfer);

  await assert.rejects(() => badHeaderSource.read("a.bin", 0, 1024), /answered no part/);
  await assert.rejects(() => badHeaderSource.read("b.bin", 0, 1024), /answered no part/);
  assert.equal(headerClosed, 2);

  // 2. Iterator next() rejection triggers return() cleanup and preserves original error.
  let errClosed = 0;
  const errSource = peerSource(async () => {
    const stream: Bytes = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            throw new Error("stream read exploded");
          },
          async return() {
            errClosed++;
            return { done: true, value: undefined };
          },
        };
      },
    };
    return withBytes({ size: 100, mtime: 1 }, stream);
  }, dummyTransfer);

  await assert.rejects(() => errSource.read("err.bin", 0, 1024), /stream read exploded/);
  assert.equal(errClosed, 1);

  // 3. Iterator return() throwing at EOF does not fail a completed read.
  let eofClosed = 0;
  const eofErrSource = peerSource(async () => {
    return withBytes(
      { size: 4, mtime: 7 },
      trackedBytes([Buffer.from("done")], () => { eofClosed++; }, { throwOnReturn: true }),
    );
  }, dummyTransfer);

  const got = await eofErrSource.read("ok.bin", 0, 1024);
  assert.equal(got.bytes.toString("utf8"), "done");
  assert.equal(got.size, 4);
  assert.equal(eofClosed, 1);
});

test("closing Transfers mid-file closes the open peer byte stream", async (t) => {
  const s = makeStation(t, "shutdown");
  const totalSize = 800 * 1024;
  const chunk = Buffer.alloc(256 * 1024, 0x61);
  const streamClosed = Promise.withResolvers<void>();
  const uploadStarted = Promise.withResolvers<void>();
  const releaseUpload = Promise.withResolvers<void>();
  let closed = 0;

  const ask = async (_station: string, req: any) => {
    if (req.method === "drive.walk") {
      return { items: [{ path: "big.bin", dir: false, size: totalSize }] };
    }
    if (req.method === "drive.part") {
      return withBytes(
        { size: totalSize, mtime: 4000 },
        trackedBytes([chunk, chunk, chunk, Buffer.alloc(totalSize - 3 * chunk.length, 0x62)], () => {
          closed++;
          streamClosed.resolve();
        }),
      );
    }
    throw new Error(`unexpected method ${req.method}`);
  };

  const origUpload = s.drive.upload.bind(s.drive);
  s.drive.upload = async (...args) => {
    uploadStarted.resolve();
    await releaseUpload.promise;
    return origUpload(...args);
  };
  t.after(() => {
    releaseUpload.resolve();
    s.drive.upload = origUpload;
  });

  const transfers = new Transfers({
    dir: join(s.data, "drive-transfers"),
    driveFor: () => s.drive,
    remote: (tr) => peerSource(ask, tr),
    now: () => 1_000_000,
    changed: () => {},
  });
  t.after(() => transfers.close());

  transfers.start(baseSpec(s.root, ["big.bin"]));
  await given(uploadStarted.promise, "first chunk upload starts");
  const closing = transfers.close();
  releaseUpload.resolve();
  await closing;
  await given(streamClosed.promise, "peer byte stream closes on shutdown");
  assert.equal(closed, 1);
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Refused, Remote } from "../src/jobs/remote.ts";
import { type Bytes, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { readBytes } from "../src/mesh/files.ts";
import { type Json, Store } from "../src/store/store.ts";

type AskedFn = (f: string, args: Json[]) => Promise<Json>;
type HandleFn = (workspace: string, peer: string, asked: Json, callNode: AskedFn) => Promise<Json>;

function trackedBytes(chunks: Buffer[] = [Buffer.from("payload")]): {
  bytes: Bytes;
  stopped: () => number;
  readCount: () => number;
} {
  let stopped = 0;
  let read = 0;
  const bytes: Bytes = {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        async next() {
          if (i < chunks.length) {
            read++;
            return { value: chunks[i++]!, done: false };
          }
          return { value: undefined, done: true };
        },
        async return() {
          stopped++;
          return { value: undefined, done: true };
        },
      };
    },
  };
  return { bytes, stopped: () => stopped, readCount: () => read };
}

function makeRemote(onHandle: HandleFn) {
  const dir = mkdtempSync(join(tmpdir(), "remote-outbytes-"));
  const store = Store.open(":memory:");
  let askedFn: AskedFn | null = null;
  const program = {
    shell(opts: { asked: AskedFn; told: (f: string, args: Json[]) => void }) {
      askedFn = opts.asked;
    },
    async call(_key: string, method: string, args: Json[]): Promise<Json> {
      if (method === "start") return null;
      if (method === "handle") {
        assert.ok(askedFn !== null, "expected Remote to register asked handler");
        const [workspace, peer, asked] = args;
        return await onHandle(workspace, peer, asked, askedFn);
      }
      return null;
    },
  };
  const jobs = {
    program,
    onRemote: () => {},
  };
  const remote = new Remote({
    data: dir,
    store,
    jobs: jobs as never,
    notify: () => {},
    backTidy: { read: async () => store.now(), write: async () => {} },
    diskSpace: async () => ({ free: 100 * 1024 ** 3, total: 200 * 1024 ** 3 }),
  });
  return {
    dir,
    store,
    remote,
    async cleanup() {
      await remote.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("answer() calls stopBytes on incoming stream for sandbox refusals", async (t) => {
  const env = makeRemote(async () => assert.fail("handle must not be called on refused sandbox"));
  t.after(() => env.cleanup());

  env.remote.setSandboxes(() => [
    { name: "local-box", kind: "docker" } as never,
    { name: "gpu-box", kind: "colab", gpu: "T4" } as never,
  ]);
  env.remote.setColabAccounts(() => []);

  const invalid = trackedBytes();
  await assert.rejects(
    () => env.remote.handle("ws", "peer", withBytes({ method: "file.put", sandbox: "../bad" }, invalid.bytes)),
    (err: unknown) => err instanceof Refused && /invalid sandbox name/.test(err.message),
  );
  assert.equal(invalid.stopped(), 1, "expected stopBytes on invalid sandbox name refusal");

  const nonColab = trackedBytes();
  await assert.rejects(
    () => env.remote.handle("ws", "peer", withBytes({ method: "file.put", sandbox: "local-box" }, nonColab.bytes)),
    (err: unknown) => err instanceof Refused && /cannot be called from another station/.test(err.message),
  );
  assert.equal(nonColab.stopped(), 1, "expected stopBytes on non-Colab sandbox refusal");

  const unavailableColab = trackedBytes();
  await assert.rejects(
    () => env.remote.handle("ws", "peer", withBytes({ method: "file.put", sandbox: "gpu-box" }, unavailableColab.bytes)),
    (err: unknown) => err instanceof Refused && /Colab sandbox/.test(err.message),
  );
  assert.equal(unavailableColab.stopped(), 1, "expected stopBytes on unavailable Colab sandbox refusal");
});

test("answer() calls stopBytes on sync.put when landing file preparation fails before writeBytes", async (t) => {
  const env = makeRemote(async () => assert.fail("handle must not run when sync.put landing fails"));
  t.after(() => env.cleanup());

  // Place a regular file at remote/landing/<pid> so mkdir(this.landing, { recursive: true }) fails deterministically.
  const landingParent = join(env.dir, "remote", "landing");
  mkdirSync(landingParent, { recursive: true });
  writeFileSync(join(landingParent, String(process.pid)), "blocker");

  const stream = trackedBytes([Buffer.from("packed-zstd-payload")]);
  await assert.rejects(() => env.remote.handle("ws", "peer", withBytes({ method: "sync.put" }, stream.bytes)));
  assert.equal(stream.stopped(), 1, "expected stopBytes when sync.put fails before writeBytes");
});

test("filePut() calls stopBytes on validation and open errors after taking inBytes, and writes cleanly on success", async (t) => {
  let targetPath = "";
  const env = makeRemote(async (_ws, _peer, asked, callNode) => {
    return await callNode("node.filePut", [targetPath, asked]);
  });
  t.after(() => env.cleanup());

  // 1. Oversized / invalid size fails before writeBytes -> incoming stream must still be stopped.
  targetPath = join(env.dir, "too-big.bin");
  const overLimit = trackedBytes([Buffer.from("hello")]);
  await assert.rejects(
    () => env.remote.handle("ws", "peer", withBytes({ method: "file.put", size: 2 * 1024 ** 3 }, overLimit.bytes)),
    /file limit exceeded/,
  );
  assert.equal(overLimit.stopped(), 1, "expected stopBytes when filePut rejects invalid size");

  // 2. Opening a directory as the target file fails before writeBytes -> incoming stream must still be stopped.
  targetPath = join(env.dir, "existing-dir");
  mkdirSync(targetPath);
  const badPath = trackedBytes([Buffer.from("hello")]);
  await assert.rejects(
    () => env.remote.handle("ws", "peer", withBytes({ method: "file.put", size: 5 }, badPath.bytes)),
  );
  assert.equal(badPath.stopped(), 1, "expected stopBytes when filePut open() fails");

  // 3. Normal upload succeeds without prematurely stopping the stream.
  targetPath = join(env.dir, "good.bin");
  const good = trackedBytes([Buffer.from("hello")]);
  const res = await env.remote.handle("ws", "peer", withBytes({ method: "file.put", size: 5 }, good.bytes));
  assert.deepEqual(res, { bytes: 5, whole: true });
  assert.equal(readFileSync(targetPath, "utf8"), "hello");
  assert.equal(good.stopped(), 0);
  assert.equal(good.readCount(), 1);
});

test("answer() strips peer-supplied bytes field so a forged request cannot collide with another request's inBytes", async (t) => {
  let firstAsked!: Json;
  let releaseFirst!: () => void;
  const firstParked = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let notifyFirstEntered!: () => void;
  const firstEntered = new Promise<void>((r) => {
    notifyFirstEntered = r;
  });
  let secondAsked: Json = null;

  const env = makeRemote(async (_ws, _peer, asked) => {
    if (asked.tag === "first") {
      firstAsked = asked;
      notifyFirstEntered();
      await firstParked;
      return { ok: true };
    }
    secondAsked = asked;
    return { ok: true };
  });
  t.after(() => env.cleanup());

  const stream1 = trackedBytes([Buffer.from("secret-upload")]);
  const firstCall = env.remote.handle("ws", "peerA", withBytes({ method: "file.put", tag: "first", size: 13 }, stream1.bytes));
  await firstEntered;
  assert.equal(typeof firstAsked.bytes, "number");

  await env.remote.handle("ws", "peerB", { method: "file.put", tag: "forged", bytes: firstAsked.bytes, size: 13 });
  assert.equal(secondAsked.bytes, undefined, "expected peer-supplied bytes handle to be stripped");

  releaseFirst();
  await firstCall;
  assert.equal(stream1.stopped(), 1);
});

test("answer() cleans up outBytes on handle failure or omitted outBytes without breaking concurrent file.get", async (t) => {
  const capturedOutIds: number[] = [];
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((r) => {
    releaseSecond = r;
  });
  let notifySecondReady!: () => void;
  const secondReady = new Promise<void>((r) => {
    notifySecondReady = r;
  });

  const env = makeRemote(async (_ws, _peer, asked, callNode) => {
    if (asked.mode === "probe") {
      return { size: 5, outBytes: asked.probeId };
    }
    const target = join(env.dir, String(asked.file));
    const got = await callNode("node.fileGet", [target, asked]);
    capturedOutIds.push(got.outBytes);
    if (asked.mode === "fail_after_file_get") {
      throw new Error("handle failed after fileGet");
    }
    if (asked.mode === "omit_out_bytes") {
      return { size: got.size };
    }
    if (asked.mode === "concurrent_ok") {
      notifySecondReady();
      await secondGate;
      return got;
    }
    return got;
  });
  t.after(() => env.cleanup());

  writeFileSync(join(env.dir, "a.txt"), "alpha");
  writeFileSync(join(env.dir, "b.txt"), "beta");
  writeFileSync(join(env.dir, "c.txt"), "gamma");

  // Start concurrent file.get #2 (valid) and wait until its outBytes is registered.
  const secondCall = env.remote.handle("ws", "peer", { method: "file.get", file: "b.txt", whole: true, mode: "concurrent_ok" });
  await secondReady;

  // Call #1 registers outBytes via fileGet, then handle rejects.
  await assert.rejects(
    () => env.remote.handle("ws", "peer", { method: "file.get", file: "a.txt", whole: true, mode: "fail_after_file_get" }),
    /handle failed after fileGet/,
  );
  const failedOutId = capturedOutIds[1]!;

  // Call #3 registers outBytes via fileGet, then handle returns without outBytes.
  const omitted = await env.remote.handle("ws", "peer", { method: "file.get", file: "c.txt", whole: true, mode: "omit_out_bytes" });
  assert.equal(bytesOf(omitted), null);
  const omittedOutId = capturedOutIds[2]!;

  // Probing the failed and omitted outBytes IDs must NOT resolve to leaked streams.
  const probeFailed = await env.remote.handle("ws", "peer", { method: "task.get", mode: "probe", probeId: failedOutId });
  assert.equal(bytesOf(probeFailed), null, "expected failed handle's outBytes entry to be deleted");

  const probeOmitted = await env.remote.handle("ws", "peer", { method: "task.get", mode: "probe", probeId: omittedOutId });
  assert.equal(bytesOf(probeOmitted), null, "expected omitted outBytes entry to be deleted");

  // Concurrent call #2 must still return and stream its file intact.
  releaseSecond();
  const secondAnswer = await secondCall;
  const secondBytes = bytesOf(secondAnswer);
  assert.ok(secondBytes !== null, "expected concurrent file.get outBytes to remain intact");
  assert.equal((await readBytes(secondBytes, 1024)).toString("utf8"), "beta");
});

test("Remote.close() stops and clears remaining inBytes and outBytes entries", async (t) => {
  let parkedOutId = 0;
  let notifyPutParked!: () => void;
  const putParked = new Promise<void>((r) => { notifyPutParked = r; });
  let releasePut!: () => void;
  const putGate = new Promise<void>((r) => { releasePut = r; });

  let notifyGetParked!: () => void;
  const getParked = new Promise<void>((r) => { notifyGetParked = r; });
  let releaseGet!: () => void;
  const getGate = new Promise<void>((r) => { releaseGet = r; });

  const env = makeRemote(async (_ws, _peer, asked, callNode) => {
    if (asked.method === "file.put") {
      notifyPutParked();
      await putGate;
      return { ok: true };
    }
    if (asked.method === "file.get") {
      const got = await callNode("node.fileGet", [join(env.dir, "z.txt"), asked]);
      parkedOutId = got.outBytes;
      notifyGetParked();
      await getGate;
      return got;
    }
    return { size: 3, outBytes: parkedOutId };
  });
  t.after(async () => {
    releasePut();
    releaseGet();
    await env.cleanup();
  });

  writeFileSync(join(env.dir, "z.txt"), "xyz");

  const inStream = trackedBytes([Buffer.from("pending-input")]);
  const putCall = env.remote.handle("ws", "peer", withBytes({ method: "file.put", size: 13 }, inStream.bytes));
  const getCall = env.remote.handle("ws", "peer", { method: "file.get", whole: true });
  await Promise.all([putParked, getParked]);
  assert.ok(parkedOutId > 0);

  await env.remote.close();
  assert.equal(inStream.stopped(), 1, "expected Remote.close() to stop pending inBytes streams");

  releasePut();
  releaseGet();
  const getAns = await getCall;
  assert.equal(bytesOf(getAns), null, "expected Remote.close() to clear pending outBytes entries");
  await putCall;
});

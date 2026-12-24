// Tests for `sessions/packed-mb.ts` on `stillfail-pion --builder packed`:
// - the station's reader found (a missing one not kept missed), explicit `options.binary` always first
// - malformed JSON / non-object frames from child stdout are isolated with zero uncaughtException/unhandledRejection
// - real `STILLFAIL_PION_READER` binary E2E: table, pack/restore, >16 MiB lines, workspace pack/unpack,
//   and real mid-flight `workspace.pack` AbortSignal cancellation after output file begins writing
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { platform } from "../src/platform/index.ts";
import { MbProcess, pionBinary } from "../src/read/mb-reader.ts";
import {
  BackgroundPackProgram,
  PackAborted,
  PackedProgram,
  PackedProgramStopped,
  backgroundPackedProgram,
  closeBackgroundPackedProgram,
  runPackedOnce,
} from "../src/sessions/packed-mb.ts";
import { seekTable } from "./reference/packed.ts";
import { pinnedPion } from "./pion-pinned.ts";
import { missing } from "./prereq.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function freshDir(prefix = "packed-switch-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const skipPosixStubs = platform.os === "windows" ? "POSIX shell stubs are not directly spawnable without shell: true on Windows" : false;

function makeStubBinary(dir: string, name: string, jsBody: string): string {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, jsBody, "utf8");
  const shPath = join(dir, name);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function tagResponderBody(tag: string): string {
  return `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line) return;
  const ask = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: ask.id, tag: ${JSON.stringify(tag)} }) + "\\n");
});
`;
}

const MALFORMED_THEN_OK_BODY = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line) return;
  const ask = JSON.parse(line);
  process.stdout.write("{not valid json\\n");
  process.stdout.write("null\\n");
  process.stdout.write("[1,2,3]\\n");
  process.stdout.write("\\"bare-string\\"\\n");
  process.stdout.write(JSON.stringify({ id: ask.id, ok: true }) + "\\n");
});
`;

test("PackedProgram and runPackedOnce run the station's reader: none here fails naming it, one put there is found, and an explicit binary always wins", { skip: skipPosixStubs }, async () => {
  const dir = freshDir();
  const stationStub = makeStubBinary(dir, "stub-pion", tagResponderBody("pion"));
  const explicitStub = makeStubBinary(dir, "stub-explicit", tagResponderBody("explicit"));
  const deferredPionPath = join(dir, "deferred-pion");

  // 1. Not there yet: both fail naming the reader, and the miss is not kept.
  await withEnv({ STILLFAIL_PION_READER: deferredPionPath }, async () => {
    const p = new PackedProgram();
    try {
      await assert.rejects(p.ask<{ tag: string }>("table", {}), /stillfail-pion\) is not built here/);
    } finally {
      await p.close();
    }
    await assert.rejects(runPackedOnce<{ tag: string }>("table", {}), /stillfail-pion\) is not built here/);
    const createdDeferred = makeStubBinary(dir, "deferred-pion", tagResponderBody("deferred-pion"));
    assert.equal(createdDeferred, deferredPionPath);
    assert.equal(pionBinary(), deferredPionPath);
    assert.equal((await runPackedOnce<{ tag: string }>("table", {})).tag, "deferred-pion");
  });

  // 2. The station's reader runs both; an explicit options.binary wins over it.
  await withEnv({ STILLFAIL_PION_READER: stationStub }, async () => {
    const p = new PackedProgram();
    try {
      assert.equal((await p.ask<{ tag: string }>("table", {})).tag, "pion");
    } finally {
      await p.close();
    }
    assert.equal((await runPackedOnce<{ tag: string }>("table", {})).tag, "pion");
    const explicitP = new PackedProgram({ binary: explicitStub });
    try {
      assert.equal((await explicitP.ask<{ tag: string }>("table", {})).tag, "explicit");
    } finally {
      await explicitP.close();
    }
    assert.equal((await runPackedOnce<{ tag: string }>("table", {}, { binary: explicitStub })).tag, "explicit");
  });
});

test("malformed JSON and non-object stdout frames are isolated without uncaughtException or unhandledRejection", { skip: skipPosixStubs }, async () => {
  const dir = freshDir();
  const noisyStub = makeStubBinary(dir, "stub-noisy", MALFORMED_THEN_OK_BODY);

  const unhandled: unknown[] = [];
  const uncaught: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUncaught);

  try {
    const p = new PackedProgram({ binary: noisyStub });
    try {
      const ans = await p.ask<{ ok: boolean }>("table", {});
      assert.equal(ans.ok, true);
    } finally {
      await p.close();
    }
    const once = await runPackedOnce<{ ok: boolean }>("table", {}, { binary: noisyStub });
    assert.equal(once.ok, true);

    assert.deepEqual(unhandled, [], "malformed frames must never emit unhandledRejection");
    assert.deepEqual(uncaught, [], "malformed frames must never emit uncaughtException");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUncaught);
  }
});

test("stillfail-pion E2E: ops against the TS seek table, >16 MiB lines, and real mid-flight workspace.pack abort", async (t) => {
  const explicitEnv = pinnedPion();
  const realPion = pionBinary();
  if (explicitEnv) {
    assert.ok(realPion !== null, `STILLFAIL_PION_READER is set (${explicitEnv}) but resolved to null`);
  } else if (realPion === null) {
    missing(t, "STILLFAIL_PION_READER / built stillfail-pion binary not present in this environment");
    return;
  }
  const dir = freshDir("packed-real-pion-");
  const transcript = join(dir, "t.jsonl");
  const packedFile = join(dir, "t.jsonl.zst");
  const restored = join(dir, "t.restored.jsonl");
  const content = Buffer.from("{\"line\":1,\"text\":\"你好 Pion\"}\n{\"line\":2}\n");
  writeFileSync(transcript, content);

  const ws = join(dir, "ws");
  mkdirSync(join(ws, "sub"), { recursive: true });
  writeFileSync(join(ws, "sub/hello.txt"), "hello workspace\n");
  const archive = join(dir, "ws.tar.zst");
  const dest = join(dir, "dest");
  mkdirSync(dest);

  await withEnv({ STILLFAIL_PION_READER: realPion }, async () => {
    const p = new PackedProgram({ shellDir: join(dir, "shell") });
    try {
      const tbl = await p.ask<{ table: string }>("table", { frames: [[10, 20], [30, 40]] });
      assert.equal(tbl.table, seekTable([{ packed: 10, size: 20 }, { packed: 30, size: 40 }]).toString("hex"));

      await p.ask("pack", { path: transcript, temp: packedFile });
      const seg = await p.ask<{ segmented: boolean }>("segmented", { path: packedFile });
      assert.equal(seg.segmented, true);
      await p.ask("restore", { source: packedFile, temp: restored });
      assert.deepEqual(readFileSync(restored), content);

      // >16 MiB valid request line (16,777,252+ bytes) via PackedProgram must succeed without truncation or hang.
      const bigResp = await p.ask<{ table: string }>("table", { frames: [[1, 2]], pad: "x".repeat(16 * 1024 * 1024 + 64) });
      assert.equal(bigResp.table, seekTable([{ packed: 1, size: 2 }]).toString("hex"));
    } finally {
      await p.close();
    }

    // >16 MiB valid request via runPackedOnce as well.
    const bigOnce = await runPackedOnce<{ table: string }>(
      "table",
      { frames: [[3, 4]], pad: "y".repeat(16 * 1024 * 1024 + 64) },
      { shellDir: join(dir, "shell-big-once") },
    );
    assert.equal(bigOnce.table, seekTable([{ packed: 3, size: 4 }]).toString("hex"));

    await runPackedOnce("workspace.pack", { dir: ws, out: archive }, { shellDir: join(dir, "shell-once") });
    const unpacked = await runPackedOnce<{ refused: unknown[] }>(
      "workspace.unpack",
      { path: archive, dest },
      { shellDir: join(dir, "shell-unpack") },
    );
    assert.deepEqual(unpacked.refused, []);
    assert.equal(readFileSync(join(dest, "sub/hello.txt"), "utf8"), "hello workspace\n");

    // Real mid-flight AbortSignal on Pion `runPackedOnce("workspace.pack")` (matching cold-archive.test.ts:567):
    // write 24 MiB of incompressible pseudo-random bytes, wait until the target archive file actually starts
    // being written (`size > 0`), then abort and verify PackAborted, intact workspace, and zero lingering child.
    const bigWs = join(dir, "big-ws");
    mkdirSync(bigWs, { recursive: true });
    const blob = Buffer.allocUnsafe(24 << 20);
    let seed = 0x12345678;
    for (let i = 0; i < blob.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      blob.writeUInt32LE(seed, i);
    }
    const blobPath = join(bigWs, "data.bin");
    writeFileSync(blobPath, blob);

    const abortedOut = join(dir, "aborted.tar.zst");
    const abortAc = new AbortController();
    const abortShellDir = join(dir, "shell-abort");
    const packPromise = runPackedOnce(
      "workspace.pack",
      { dir: bigWs, out: abortedOut },
      { shellDir: abortShellDir, signal: abortAc.signal },
    );
    let sawWriting = false;
    for (let i = 0; i < 1000; i++) {
      if (existsSync(abortedOut) && statSync(abortedOut).size > 0) {
        sawWriting = true;
        break;
      }
      await new Promise((res) => setTimeout(res, 5));
    }
    assert.ok(sawWriting, "expected aborted.tar.zst to begin writing (size > 0) before abort");
    abortAc.abort();
    await assert.rejects(packPromise, PackAborted);
    assert.equal(statSync(blobPath).size, blob.length, "original workspace file must stay intact after abort");
    assert.equal(
      MbProcess.live().some((proc) => proc.args.includes(abortShellDir)),
      false,
      "aborted packed child process must exit and be removed from MbProcess.live()",
    );
  });
});

function makePackedStub(dir: string) {
  const startedDir = join(dir, "started");
  const releaseDir = join(dir, "release");
  mkdirSync(startedDir, { recursive: true });
  mkdirSync(releaseDir, { recursive: true });
  const script = join(dir, "stub.mjs");
  writeFileSync(
    script,
    `
import { existsSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";
const startedDir = ${JSON.stringify(startedDir)};
const releaseDir = ${JSON.stringify(releaseDir)};
const waitRelease = (name, fn) => {
  const target = join(releaseDir, name);
  if (existsSync(target)) return fn();
  const w = watch(releaseDir, () => {
    if (existsSync(target)) { w.close(); fn(); }
  });
  if (existsSync(target)) { w.close(); fn(); }
};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.op === "hold") {
    writeFileSync(join(startedDir, msg.tag), String(process.pid));
    return;
  }
  if (msg.op === "hold-reply") {
    writeFileSync(join(startedDir, msg.tag), String(process.pid));
    waitRelease(msg.tag, () => {
      process.stdout.write(JSON.stringify({ id: msg.id, pid: process.pid, tag: msg.tag }) + "\\n");
    });
    return;
  }
  process.stdout.write(JSON.stringify({ id: msg.id, pid: process.pid, tag: msg.tag }) + "\\n");
});
`,
  );
  const stub = join(dir, platform.os === "windows" ? "stub.cmd" : "stub.sh");
  if (platform.os === "windows") {
    writeFileSync(stub, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(stub, 0o755);
  }
  const waitMarker = (name: string) =>
    existsSync(join(startedDir, name))
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const w = watch(startedDir, () => {
            if (existsSync(join(startedDir, name))) {
              w.close();
              resolve();
            }
          });
          if (existsSync(join(startedDir, name))) {
            w.close();
            resolve();
          }
        });
  const release = (name: string) => writeFileSync(join(releaseDir, name), "go");
  return { stub, waitMarker, release };
}

test("BackgroundPackProgram reuses one child sequentially, isolates concurrent asks, and handles abort/trim/close", async () => {
  const dir = freshDir("packed-bg-");
  const { stub, waitMarker } = makePackedStub(dir);
  const pool = new BackgroundPackProgram({ binary: stub, shellDir: join(dir, "shell") });
  try {
    const r1 = await pool.run<{ pid: number; tag: string }>("echo", { tag: "a" });
    const r2 = await pool.run<{ pid: number; tag: string }>("echo", { tag: "b" });
    assert.equal(pool.started, 1);
    assert.equal(r1.pid, r2.pid);

    const ac = new AbortController();
    const heldMarker = waitMarker("hold-1");
    const held = pool.run("hold", { tag: "hold-1" }, { signal: ac.signal });
    await heldMarker;
    assert.equal(pool.busy, true);
    assert.equal(pool.trimIdle(), 0, "busy worker must not be trimmed");

    // Concurrent call runs in an isolated one-shot child without blocking or sharing the held worker.
    const concurrent = await pool.run<{ pid: number; tag: string }>("echo", { tag: "c" });
    assert.equal(concurrent.tag, "c");
    assert.notEqual(concurrent.pid, r1.pid);

    ac.abort();
    await assert.rejects(held, PackAborted);
    assert.equal(pool.busy, false);
    assert.equal(pool.running, false);

    // Next sequential call spawns a fresh reusable child.
    const r3 = await pool.run<{ pid: number; tag: string }>("echo", { tag: "d" });
    assert.equal(pool.started, 2);
    assert.notEqual(r3.pid, r1.pid);
    assert.equal(pool.trimIdle(), 1, "idle worker must be trimmed");
    assert.equal(pool.running, false);
  } finally {
    await pool.close();
  }
  await assert.rejects(pool.run("echo", { tag: "after-close" }), PackedProgramStopped);
});

test("BackgroundPackProgram ignores late exit from discarded child while a newer request runs", { skip: platform.os === "windows" && "POSIX exec PID identity" }, async () => {
  const dir = freshDir("packed-bg-race-");
  const { stub, waitMarker, release } = makePackedStub(dir);
  const pool = new BackgroundPackProgram({ binary: stub, shellDir: join(dir, "shell") });
  try {
    const r1 = await pool.run<{ pid: number; tag: string }>("echo", { tag: "first" });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    // Synchronous postMessage failure discards child1 (async SIGKILL) and clears #busy/#current immediately.
    await assert.rejects(pool.run("bad", { circular }), TypeError);

    // Immediately launch request #2 on child2 while child1 is still exiting.
    const started2 = waitMarker("req-2");
    const p2 = pool.run<{ pid: number; tag: string }>("hold-reply", { tag: "req-2" });
    await started2;

    // Wait until child1 has actually exited and let the event loop drain its close/exit callbacks.
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };
    while (alive(r1.pid)) await new Promise<void>((res) => setImmediate(res));
    for (let i = 0; i < 5; i++) await new Promise<void>((res) => setImmediate(res));

    assert.equal(pool.busy, true, "child1 exit must not clear child2 busy state");
    release("req-2");
    const r2 = await p2;
    assert.equal(r2.tag, "req-2");
    assert.notEqual(r2.pid, r1.pid);
    assert.equal(pool.started, 2);
  } finally {
    release("req-2");
    await pool.close();
  }
});

test("backgroundPackedProgram registers its beforeExit hook at most once across close/reopen cycles", async () => {
  await closeBackgroundPackedProgram();
  const base = process.listenerCount("beforeExit");
  let afterFirst = base;
  for (let i = 0; i < 3; i++) {
    backgroundPackedProgram();
    await closeBackgroundPackedProgram();
    if (i === 0) {
      afterFirst = process.listenerCount("beforeExit");
      assert.ok(afterFirst <= base + 1, `first cycle added ${afterFirst - base} beforeExit listeners`);
    } else {
      assert.equal(process.listenerCount("beforeExit"), afterFirst, `cycle ${i + 1} leaked a beforeExit listener`);
    }
  }
});

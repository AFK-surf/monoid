import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { CHECK_MS, DEFAULT_LIMIT, GIB, REMIND_MS, WorkspaceReader, WorkspaceWatch, type WorkspaceReading } from "../src/jobs/workspace-size.ts";
import type { Remote } from "../src/jobs/remote.ts";
import { PrivateFile } from "../src/ops/files.ts";
import { workspaceSizeTools } from "../src/tools/workspace-size.ts";
import { measuredUpTo } from "../src/sessions/footprint.ts";

const dirs: string[] = [];
const scopes: Scope.Closeable[] = [];
const watches: WorkspaceWatch[] = [];
after(async () => {
  for (const watch of watches) await watch.close();
  for (const scope of scopes) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function rig() {
  const data = mkdtempSync(join(tmpdir(), "workspace-size-"));
  dirs.push(data);
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const state = { working: true, readings: [] as WorkspaceReading[] };
  const told: [string, string][] = [];
  /// A watch, once it has read every chat's limit (as it does as the station starts).
  const make = async () => {
    const watch = new WorkspaceWatch({ data, clock, readings: async () => state.readings, working: () => state.working, notify: (s, text) => void told.push([s, text]) });
    watches.push(watch);
    await watch.ready();
    return watch;
  };
  return { clock, state, told, make };
}

test("a working chat is warned above its limit, reminded hourly, and warned anew after it cleans up", async () => {
  const r = rig();
  const watch = await r.make();
  const reading: WorkspaceReading = { session: "s1", station: "", name: "here", path: "/chat/workspace", bytes: 11 * GIB, complete: true };
  r.state.readings = [reading];
  await watch.look();
  assert.equal(watch.limit("s1", ""), DEFAULT_LIMIT);
  assert.equal(r.told.length, 1);
  assert.equal(r.told[0]![0], "s1");
  assert.match(r.told[0]![1], /11\.0 GiB.*10 GiB.*workspace_limit/s);
  await Effect.runPromise(r.clock.adjust(REMIND_MS - 1));
  await watch.look();
  assert.equal(r.told.length, 1);
  await Effect.runPromise(r.clock.adjust(1));
  await watch.look();
  assert.equal(r.told.length, 2, "still above the limit, remind it");
  reading.bytes = 9 * GIB;
  reading.complete = false;
  await watch.look();
  reading.bytes = 11 * GIB;
  await watch.look();
  assert.equal(r.told.length, 2, "a partial walk cannot prove the workspace was cleaned");
  reading.bytes = 9 * GIB;
  reading.complete = true;
  await watch.look();
  reading.bytes = 11 * GIB;
  await watch.look();
  assert.equal(r.told.length, 3, "after cleanup, crossing the limit is a new event");
  r.state.working = false;
  await Effect.runPromise(r.clock.adjust(REMIND_MS));
  await watch.look();
  assert.equal(r.told.length, 3, "a finished chat is not woken repeatedly");
});

test("limits and reminder state belong to the chat and station, and survive a restart", async () => {
  const r = rig();
  const first = await r.make();
  r.state.readings = [
    { session: "s1", station: "", name: "here", path: "/local", bytes: 11 * GIB, complete: true },
    { session: "s1", station: "studio-id", name: "Studio", path: "/remote", bytes: 12 * GIB, complete: true },
    { session: "s2", station: "studio-id", name: "Studio", path: "/other", bytes: 12 * GIB, complete: true },
  ];
  await first.setLimit("s1", "studio-id", 20);
  await first.look();
  assert.deepEqual(r.told.map(([session]) => session), ["s1", "s2"]);
  const next = await r.make();
  assert.equal(next.limit("s1", "studio-id"), 20 * GIB);
  assert.equal(next.limit("s1", ""), DEFAULT_LIMIT);
  assert.equal(next.limit("s2", "studio-id"), DEFAULT_LIMIT);
  await next.look();
  assert.equal(r.told.length, 2, "a restart does not repeat the last notice immediately");
  r.state.readings[1]!.bytes = 21 * GIB;
  r.state.readings[1]!.complete = false;
  await next.look();
  assert.equal(r.told.length, 3);
  assert.match(r.told[2]![1], /Studio.*at least 21\.0 GiB.*20 GiB.*station: "studio-id"/s);
});

test("a limit raised while a notice is being delivered is kept", async () => {
  const r = rig();
  let began!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { began = resolve; });
  const delivered = new Promise<void>((resolve) => { finish = resolve; });
  const watch = new WorkspaceWatch({
    data: dirs.at(-1)!, clock: r.clock,
    readings: async () => [{ session: "s1", station: "", name: "here", path: "/work", bytes: 11 * GIB, complete: true }],
    working: () => true,
    notify: async () => { began(); await delivered; },
  });
  watches.push(watch);
  const looking = watch.look();
  await started;
  await watch.setLimit("s1", "", 20);
  finish();
  await looking;
  assert.equal(watch.limit("s1", ""), 20 * GIB);
  assert.equal((await r.make()).limit("s1", ""), 20 * GIB, "the newer limit survives a restart");
});

test("one undeliverable notice does not prevent other chats being warned", async () => {
  const r = rig();
  const reading = (session: string): WorkspaceReading => ({ session, station: "", name: "here", path: "/work", bytes: 11 * GIB, complete: true });
  const watch = new WorkspaceWatch({
    data: dirs.at(-1)!, clock: r.clock,
    readings: async () => [reading("s1"), reading("s2")],
    working: () => true,
    notify: (session) => { if (session === "s1") throw new Error("unavailable"); r.told.push([session, "warned"]); },
  });
  watches.push(watch);
  await watch.look();
  assert.deepEqual(r.told, [["s2", "warned"]]);
});

test("the background watch keeps checking an over-limit working chat", async () => {
  const r = rig();
  let checks = 0;
  const watch = new WorkspaceWatch({
    data: dirs.at(-1)!, clock: r.clock,
    readings: async () => { checks++; return [{ session: "s1", station: "", name: "here", path: "/work", bytes: 11 * GIB, complete: true }]; },
    working: () => true,
    notify: (session, text) => void r.told.push([session, text]),
  });
  watches.push(watch);
  // A look ends once what it warned of is written (off the main thread); the next is due CHECK_MS after that.
  let looked = 0;
  const look = watch.look.bind(watch);
  watch.look = async () => { await look(); looked++; };
  const until = async (n: number) => {
    while (checks < n || looked < n) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  watch.start();
  await Effect.runPromise(r.clock.adjust("1 minute"));
  await until(1);
  assert.equal(r.told.length, 1);
  for (let n = 2; n <= 13; n++) {
    await Effect.runPromise(r.clock.adjust(CHECK_MS));
    await until(n);
  }
  assert.equal(r.told.length, 2, "the live schedule repeats after an hour");
});

test("the limit tool uses its caller's chat and validates the new limit", async () => {
  const r = rig();
  const watch = await r.make();
  const remote = { workspaceStation: async (_session: string, named: string) => named === "Studio" ? "studio-id" : "" } as Remote;
  const [tool] = workspaceSizeTools(watch, remote);
  await tool!.run("s1", { station: "Studio", limit_gib: 25 });
  assert.equal(watch.limit("s1", "studio-id"), 25 * GIB);
  assert.equal(watch.limit("s2", "studio-id"), DEFAULT_LIMIT);
  await assert.rejects(tool!.run("s1", { limit_gib: 0 }), /positive whole/);
  await assert.rejects(tool!.run("s1", { limit_gib: 1.5 }), /positive whole/);
  await assert.rejects(tool!.run("s1", { limit_gib: "20" }), /positive whole/);
});

test("disk walks are shared, asynchronous, refreshed, and limited to one at a time", async () => {
  let now = 0;
  const started: string[] = [];
  const finish: ((size: { bytes: number; complete: boolean }) => void)[] = [];
  const reader = new WorkspaceReader(() => now, async (path) => {
    started.push(path);
    return new Promise<{ bytes: number; complete: boolean }>((resolve) => finish.push(resolve));
  });
  assert.equal(reader.size("a", 2), null);
  assert.equal(reader.size("a", 2), null);
  assert.equal(reader.size("b", 2), null);
  assert.deepEqual(started, ["a"]);
  finish.shift()!({ bytes: 3, complete: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["a", "b"]);
  assert.deepEqual(reader.size("a", 2), { bytes: 3, complete: false });
  finish.shift()!({ bytes: 4, complete: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reader.size("b", 2), { bytes: 4, complete: true });
  assert.equal(reader.size("a", 4), null, "a higher limit needs more of an incomplete walk");
  finish.shift()!({ bytes: 5, complete: true });
  await new Promise((resolve) => setImmediate(resolve));
  now += CHECK_MS;
  assert.equal(reader.size("a", 2), null, "a stale value cannot falsely warn after cleanup");
  assert.deepEqual(started, ["a", "b", "a", "a"]);
  reader.close();
  finish.shift()!({ bytes: 2, complete: true });
});

test("what no round asks for again is let go: a running station keeps no measure of every workspace it ever had", async () => {
  let now = 10 * CHECK_MS;
  const finish: (() => void)[] = [];
  const reader = new WorkspaceReader(() => now, async () => new Promise<{ bytes: number; complete: boolean }>((resolve) => finish.push(() => resolve({ bytes: 1, complete: true }))));
  const settled = async () => {
    while (finish.length > 0) {
      finish.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  // A day of rounds, each of chats that come and go (archived, deleted): a workspace a round, and one kept throughout.
  for (let round = 0; round < 288; round++) {
    reader.size("kept");
    reader.size(`gone-${round}`);
    await settled();
    assert.deepEqual(reader.size("kept"), { bytes: 1, complete: true });
    assert.ok(reader.kept <= 4, `round ${round}: ${reader.kept} kept`);
    now += CHECK_MS;
  }
  // One being measured stays however long it takes.
  reader.size("slow");
  now += 10 * CHECK_MS;
  reader.size("other");
  assert.equal(reader.kept, 2);
  await settled();
  reader.close();
});

test("a size walk stops once over the limit, and counts hard links once without following symlinks", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-walk-"));
  dirs.push(root);
  const work = join(root, "work");
  mkdirSync(work);
  const file = join(work, "file");
  writeFileSync(file, Buffer.alloc(128 * 1024, 1));
  linkSync(file, join(work, "hard-link"));
  const outside = join(root, "outside");
  writeFileSync(outside, Buffer.alloc(1024 * 1024, 1));
  const link = join(work, "link");
  symlinkSync(outside, link);
  const expected = [work, file, link].reduce((total, p) => total + lstatSync(p).blocks * 512, 0);
  assert.deepEqual(await measuredUpTo(work, Number.MAX_SAFE_INTEGER), { bytes: expected, complete: true });
  const short = await measuredUpTo(work, 1);
  assert.equal(short.complete, false);
  assert.ok(short.bytes > 1 && short.bytes <= expected);
});

const limitPathOf = (data: string, session: string) =>
  join(data, "workspace-limits", `${createHash("sha256").update(session).digest("hex")}.json`);

test("calling limit() before ready() returns DEFAULT_LIMIT without poisoning persisted limits on disk", async () => {
  const r = rig();
  const data = dirs.at(-1)!;
  const first = await r.make();
  await first.setLimit("s1", "", 50);
  await first.close();

  const second = new WorkspaceWatch({
    data,
    clock: r.clock,
    readings: async () => [{ session: "s1", station: "", name: "here", path: "/work", bytes: 15 * GIB, complete: true }],
    working: () => true,
    notify: (s, text) => void r.told.push([s, text]),
  });
  watches.push(second);

  // Synchronous read before #readAll() finishes: returns DEFAULT_LIMIT without caching empty state.
  assert.equal(second.limit("s1", ""), DEFAULT_LIMIT);
  await second.ready();
  assert.equal(second.limit("s1", ""), 50 * GIB, "persisted 50 GiB limit must load after ready()");

  // A 15 GiB reading stays under 50 GiB and never clobbers the persisted limit on disk.
  await second.look();
  assert.equal(r.told.length, 0, "15 GiB must not warn when persisted limit is 50 GiB");
  const diskBefore = JSON.parse(readFileSync(limitPathOf(data, "s1"), "utf8")) as Record<string, { bytes: number }>;
  assert.equal(diskBefore.local?.bytes, 50 * GIB);

  // Saving another station's limit preserves the persisted local limit on disk too.
  await second.setLimit("s1", "studio-id", 30);
  const third = await r.make();
  assert.equal(third.limit("s1", ""), 50 * GIB);
  assert.equal(third.limit("s1", "studio-id"), 30 * GIB);
});

test("forget() while #readAll() is in flight does not repopulate the deleted chat's limit", async () => {
  const r = rig();
  const data = dirs.at(-1)!;
  const first = await r.make();
  await first.setLimit("s1", "", 50);
  await first.close();
  const file = limitPathOf(data, "s1");

  let readStarted!: () => void;
  let releaseRead!: () => void;
  const reading = new Promise<void>((resolve) => { readStarted = resolve; });
  const resumeRead = new Promise<void>((resolve) => { releaseRead = resolve; });
  const watch = new WorkspaceWatch({
    data,
    clock: r.clock,
    readings: async () => [],
    working: () => true,
    notify: () => {},
    readLimitFile: async (path) => {
      const content = await readFile(path, "utf8");
      if (path === file) {
        readStarted();
        await resumeRead;
      }
      return content;
    },
  });
  watches.push(watch);

  await reading;
  watch.forget("s1");
  releaseRead();
  await watch.ready();
  await watch.close();

  assert.equal(watch.limit("s1", ""), DEFAULT_LIMIT, "forgotten limit must not be resurrected by in-flight #readAll()");
  assert.equal(existsSync(file), false, "forgotten limit file must stay removed on disk");
});

test("forget() while #save() is in flight removes the file after the write settles, clears #files, and preserves a later setLimit()", async () => {
  const r = rig();
  const data = dirs.at(-1)!;

  let created = 0;
  let holdNextWrite = false;
  let writeStarted!: () => void;
  let releaseWrite!: () => void;
  let writeBegun = new Promise<void>((resolve) => { writeStarted = resolve; });
  let allowWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const armHold = () => {
    holdNextWrite = true;
    writeBegun = new Promise<void>((resolve) => { writeStarted = resolve; });
    allowWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
  };

  const createLimitFile = (path: string) => {
    created++;
    const real = new PrivateFile(path);
    let pending: Promise<void> | null = null;
    return {
      write(payload: string | Uint8Array) {
        if (!holdNextWrite) {
          const p = real.write(payload);
          pending = p;
          return p;
        }
        holdNextWrite = false;
        const gate = allowWrite;
        writeStarted();
        const p = gate.then(() => real.write(payload));
        pending = p;
        return p;
      },
      async written() {
        await pending?.catch(() => undefined);
        await real.written();
      },
    };
  };

  const watch = new WorkspaceWatch({
    data,
    clock: r.clock,
    readings: async () => [],
    working: () => true,
    notify: () => {},
    createLimitFile,
  });
  watches.push(watch);
  await watch.ready();

  // Case 1: forget("s1") while setLimit("s1") write is in flight -> file must be deleted after the write finishes.
  armHold();
  const saving1 = watch.setLimit("s1", "", 25);
  await writeBegun;
  assert.equal(created, 1);
  watch.forget("s1");
  releaseWrite();
  await saving1;
  await watch.close();
  assert.equal(existsSync(limitPathOf(data, "s1")), false, "in-flight save must not leave forgotten file behind on disk");

  // Case 2: forget("s2") mid-write clears #files, and an immediate subsequent setLimit("s2") writes cleanly on a fresh file handle.
  const watch2 = new WorkspaceWatch({
    data,
    clock: r.clock,
    readings: async () => [],
    working: () => true,
    notify: () => {},
    createLimitFile,
  });
  watches.push(watch2);
  await watch2.ready();
  created = 0;
  armHold();
  const saving2a = watch2.setLimit("s2", "", 25);
  await writeBegun;
  assert.equal(created, 1);
  watch2.forget("s2");
  const saving2b = watch2.setLimit("s2", "", 35);
  releaseWrite();
  await Promise.all([saving2a, saving2b]);
  await watch2.close();
  assert.equal(created, 2, "forget() must clear the old #files entry instead of leaking it");
  assert.equal(existsSync(limitPathOf(data, "s2")), true, "later setLimit() after forget() must persist");
  assert.equal((JSON.parse(readFileSync(limitPathOf(data, "s2"), "utf8")) as Record<string, { bytes: number }>).local?.bytes, 35 * GIB);
  assert.equal(watch2.limit("s2", ""), 35 * GIB);
});

test("forget() while a notice is being delivered in #consider() does not recreate the deleted limit file", async () => {
  const r = rig();
  const data = dirs.at(-1)!;
  let notifyStarted!: () => void;
  let releaseNotify!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const delivered = new Promise<void>((resolve) => { releaseNotify = resolve; });
  const watch = new WorkspaceWatch({
    data,
    clock: r.clock,
    readings: async () => [{ session: "s1", station: "", name: "here", path: "/work", bytes: 11 * GIB, complete: true }],
    working: () => true,
    notify: async () => { notifyStarted(); await delivered; },
  });
  watches.push(watch);
  await watch.ready();
  const looking = watch.look();
  await started;
  watch.forget("s1");
  releaseNotify();
  await looking;
  await watch.close();
  assert.equal(existsSync(limitPathOf(data, "s1")), false, "post-notify save must not recreate a forgotten chat's limit file");
  assert.equal(watch.limit("s1", ""), DEFAULT_LIMIT);
});

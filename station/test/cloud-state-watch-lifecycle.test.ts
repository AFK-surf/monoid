import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { Cloud, personChainsOf, writeState, type CloudState } from "../src/cloud/state.ts";
import { PersonChains } from "../src/mesh/person-chains.ts";
import { wall } from "../src/ops/fibers.ts";

const enrolled: CloudState = {
  origin: "https://app.still.fail",
  station: "a".repeat(64),
  workspace: "w",
  workspace_name: "Team",
  name: "s0",
  relay_url: "",
  relay_urls: [],
  grant_keys: { keys: [] },
  peers: [],
  revocations: [],
};

const drain = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

function makeTimers(t: test.TestContext) {
  const timers: { ms: number; cb: () => void; cancelled: boolean }[] = [];
  const after = mock.method(wall, "after", (ms: number, cb: () => void) => {
    const entry = { ms, cb, cancelled: false };
    timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  });
  t.after(() => after.mock.restore());
  return timers;
}

test("overlapping Cloud writes cancel the prior self-write debounce timer so the first timer cannot unmask the second write", async (t) => {
  const timers = makeTimers(t);
  const data = mkdtempSync(join(tmpdir(), "cloud-watch-debounce-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeState(data, enrolled);

  const cloud = new Cloud(data);
  t.after(() => cloud.close());

  let reloads = 0;
  const origReload = cloud.reload.bind(cloud);
  cloud.reload = ((tell?: boolean) => {
    reloads++;
    return origReload(tell);
  }) as typeof cloud.reload;

  cloud.update((s) => {
    s.name = "first";
  });
  assert.equal(timers.length, 1);
  assert.equal((cloud as any).writing, true);

  cloud.update((s) => {
    s.name = "second";
  });
  assert.equal(timers.length, 2);
  assert.equal(timers[0]!.cancelled, true, "second write must cancel the first write's debounce timer");

  // Simulate an external-order delivery where timer 1's callback would have fired early.
  if (!timers[0]!.cancelled) timers[0]!.cb();
  assert.equal((cloud as any).writing, true, "writing guard must stay active until the latest timer fires");

  const watcher = (cloud as any).watcher;
  assert.ok(watcher);
  watcher.emit("change", "change", "cloud.json");
  assert.equal(reloads, 0, "watcher event during second write's debounce window must not trigger spurious reload");

  timers[1]!.cb();
  assert.equal((cloud as any).writing, false, "latest debounce timer must clear writing flag");
  watcher.emit("change", "change", "cloud.json");
  assert.equal(reloads, 1, "watcher event after debounce window must trigger reload");
});

test("Cloud.close cancels pending debounce timers, clears watcher references so watching() is false, and ignores post-close events", async (t) => {
  const timers = makeTimers(t);
  const data = mkdtempSync(join(tmpdir(), "cloud-watch-close-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeState(data, enrolled);

  const cloud = new Cloud(data);
  assert.equal(cloud.watching(), true);

  const watcher = (cloud as any).watcher;
  const locksWatcher = (cloud as any).locksWatcher;
  assert.ok(watcher);
  assert.ok(locksWatcher);

  let watcherCloses = 0;
  let locksWatcherCloses = 0;
  const origWatcherClose = watcher.close.bind(watcher);
  const origLocksClose = locksWatcher.close.bind(locksWatcher);
  watcher.close = () => {
    watcherCloses++;
    return origWatcherClose();
  };
  locksWatcher.close = () => {
    locksWatcherCloses++;
    return origLocksClose();
  };

  let reloads = 0;
  cloud.reload = (() => {
    reloads++;
  }) as typeof cloud.reload;

  cloud.update((s) => {
    s.name = "before-close";
  });
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.cancelled, false);

  await cloud.close();
  await cloud.close();

  assert.equal(cloud.watching(), false, "watching() must report false after close()");
  assert.equal(timers[0]!.cancelled, true, "close() must cancel pending self-write debounce timer");
  assert.equal(watcherCloses, 1, "close() must close mesh watcher once");
  assert.equal(locksWatcherCloses, 1, "close() must close locks watcher once");

  watcher.emit("change", "change", "cloud.json");
  assert.equal(reloads, 0, "post-close watcher event must not invoke reload()");

  cloud.update((s) => {
    s.name = "after-close";
  });
  assert.equal(timers.length, 1, "writes after close() must not arm new debounce timers");
});

test("Cloud watcher and personChainsOf catch applyResets rejections without unhandled rejections", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const data = mkdtempSync(join(tmpdir(), "cloud-watch-resets-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeState(data, enrolled);

  const applyMock = mock.method(PersonChains.prototype, "applyResets", async () => {
    throw new Error("reset read failed");
  });
  t.after(() => applyMock.mock.restore());

  const cloud = new Cloud(data);
  t.after(() => cloud.close());

  // Path 1: startup reset check inside personChainsOf(cloud).
  personChainsOf(cloud);
  await drain();

  // Path 2: mesh watcher event for person-reset.json.
  const watcher = (cloud as any).watcher;
  assert.ok(watcher);
  watcher.emit("change", "change", "person-reset.json");
  await drain();

  assert.equal(applyMock.mock.callCount(), 2);
  assert.equal(unhandled.length, 0, "applyResets rejections must not become unhandled rejections");
});

test("Cloud.offWritten guards its write under the self-write debounce timer", async (t) => {
  const timers = makeTimers(t);
  const data = mkdtempSync(join(tmpdir(), "cloud-watch-off-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeState(data, enrolled);

  const cloud = new Cloud(data);
  t.after(() => cloud.close());

  (cloud as any).offWritten(join(data, "mesh", "lock.json"), { genesis: [], logs: {} });
  assert.equal((cloud as any).writing, true, "offWritten must hold writing guard during debounce");
  assert.equal(timers.length, 1, "offWritten must schedule self-write debounce timer");

  timers[0]!.cb();
  assert.equal((cloud as any).writing, false);
});

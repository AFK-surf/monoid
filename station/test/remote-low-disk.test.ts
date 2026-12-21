import assert from "node:assert/strict";
import { test } from "node:test";
import { DiskLowGate, type DiskSpace, nextDiskLowPaused } from "../src/ops/disk.ts";
import { REMOTE_DISK_LOW_REFUSAL, isRemoteDiskWriteMethod } from "../src/jobs/remote.ts";

test("DiskLowGate caches probes within TTL, single-flights concurrent probes, enforces hysteresis, and fails open", async () => {
  let now = 1_000;
  let probes = 0;
  let current: DiskSpace = { free: 40 * 2 ** 30, total: 100 * 2 ** 30 };
  let releaseProbe: (() => void) | null = null;
  let shouldThrow = false;

  const gate = new DiskLowGate(
    async () => {
      probes++;
      if (shouldThrow) throw new Error("statfs failed");
      if (releaseProbe !== null) {
        await new Promise<void>((resolve) => {
          const prev = releaseProbe;
          releaseProbe = () => {
            prev?.();
            resolve();
          };
        });
      }
      return current;
    },
    { now: () => now, cacheMs: 10_000 },
  );

  // 1. Initial probe -> ok
  assert.equal(await gate.isPaused(), false);
  assert.equal(probes, 1);

  // 2. Within TTL -> cached, no second probe
  current = { free: 1 * 2 ** 30, total: 100 * 2 ** 30 };
  now += 5_000;
  assert.equal(await gate.isPaused(), false);
  assert.equal(probes, 1);

  // 3. Past TTL -> concurrent callers single-flight into a single probe
  now += 5_000;
  let done = false;
  releaseProbe = () => {
    done = true;
  };
  const p1 = gate.isPaused();
  const p2 = gate.isPaused();
  assert.equal(probes, 2);
  assert.equal(done, false);
  releaseProbe!();
  releaseProbe = null;
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(probes, 2);

  // 4. Hysteresis: low -> soft stays paused
  current = { free: 12 * 2 ** 30, total: 100 * 2 ** 30 };
  now += 10_000;
  assert.equal(await gate.isPaused(), true);
  assert.equal(probes, 3);

  // 5. Probe failure fails open to last state without throwing
  shouldThrow = true;
  now += 10_000;
  assert.equal(await gate.isPaused(), true);
  assert.equal(probes, 4);

  // 6. Recovery to ok clears pause
  shouldThrow = false;
  current = { free: 40 * 2 ** 30, total: 100 * 2 ** 30 };
  now += 10_000;
  assert.equal(await gate.isPaused(), false);
  assert.equal(probes, 5);

  // 7. External update() applies hysteresis immediately and refreshes TTL
  assert.equal(gate.update({ free: 1 * 2 ** 30, total: 100 * 2 ** 30 }), true);
  assert.equal(gate.paused(), true);
  assert.equal(await gate.isPaused(), true);
  assert.equal(probes, 5, "external update refreshes cache TTL");
  assert.equal(gate.update({ free: 12 * 2 ** 30, total: 100 * 2 ** 30 }), true, "soft holds paused");
  assert.equal(gate.update({ free: 40 * 2 ** 30, total: 100 * 2 ** 30 }), false, "ok clears paused");
  assert.equal(nextDiskLowPaused(true, { free: 12 * 2 ** 30, total: 100 * 2 ** 30 }), true);
});

test("isRemoteDiskWriteMethod gates task/mirror/upload writes while leaving read, stop, download, and cleanup open", () => {
  const gated = [
    "task.prepare",
    "task.start",
    "sync.begin",
    "sync.put",
    "sync.commit",
    "file.put",
  ];
  for (const m of gated) {
    assert.equal(isRemoteDiskWriteMethod(m), true, `${m} must be refused under low disk`);
  }

  const allowed = [
    "describe",
    "task.get",
    "task.gets",
    "task.batch",
    "task.log",
    "task.list",
    "task.mirrors",
    "task.files",
    "task.stop",
    "task.clean",
    "task.collected",
    "task.release",
    "sync.manifest",
    "sync.base",
    "sync.have",
    "sync.changes",
    "file.get",
    "session.size",
    "session.close",
  ];
  for (const m of allowed) {
    assert.equal(isRemoteDiskWriteMethod(m), false, `${m} must remain allowed under low disk`);
  }

  assert.match(REMOTE_DISK_LOW_REFUSAL, /disk is low/i);
  assert.match(REMOTE_DISK_LOW_REFUSAL, /station_list/i);
});

test("resume and emergency are independent of proactive cleanup", () => {
  const g = 2 ** 30;
  for (const total of [20, 58.5, 100, 590, 4096].map(n => n * g)) {
    const low = Math.min(20 * g, total / 10);
    const resume = low + Math.min(5 * g, low / 2);
    const gate = new DiskLowGate(async () => ({ free: low, total }));
    const update = (free: number) => gate.update({ free, total });
    assert.equal(update(low), false);
    assert.equal(update(low - 1), true);
    assert.equal(update(low), true);
    assert.equal(update(resume - 1), true);
    assert.equal(update(resume), false);
    const floor = Math.min(2 * g, total / 50);
    update(floor - 1);
    assert.equal(gate.isEmergency(), true);
    update(floor);
    assert.equal(gate.isEmergency(), false);
  }
});

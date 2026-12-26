import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Host } from "../src/api/host.ts";
import { wall } from "../src/ops/fibers.ts";
import { platform } from "../src/platform/index.ts";

const drain = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

function captureUnhandled(t: test.TestContext): unknown[] {
  const reasons: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    reasons.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  return reasons;
}

test("Host.follow catches synchronous cpuTicks throws and makes stop idempotent", async (t) => {
  const unhandled = captureUnhandled(t);
  let beat: (() => void) | null = null;
  let timerStops = 0;
  let egressStops = 0;
  const every = mock.method(wall, "every", (_ms: number, f: () => void) => {
    beat = f;
    return () => {
      timerStops++;
    };
  });
  let calls = 0;
  const ticks = mock.method(platform.host, "cpuTicks", () => {
    calls++;
    if (calls === 1) throw new Error("sync cpuTicks failure");
    return [10, 20] as [number, number];
  });
  const sample = mock.method(platform.host, "sample", async () => ({
    osName: "Test",
    cpuModel: "Test",
    uptimeSec: 1,
    memory: { totalBytes: 8_000_000_000, usedBytes: 2_000_000_000, swapUsedBytes: 0 },
    ownRss: 1_000_000,
  }));
  t.after(() => {
    ticks.mock.restore();
    sample.mock.restore();
    every.mock.restore();
  });

  const host = new Host(
    "/tmp",
    { read: async () => null },
    undefined,
    {
      now: () => null,
      follow: () => () => {
        egressStops++;
      },
    },
  );

  let stop!: () => void;
  assert.doesNotThrow(() => {
    stop = host.follow();
  }, "follow() must not throw when cpuTicks throws synchronously");
  assert.equal(calls, 1);

  assert.doesNotThrow(() => beat!(), "heartbeat tick must survive and retry after sync cpuTicks failure");
  assert.equal(calls, 2);
  await drain();

  stop();
  stop();
  assert.equal(timerStops, 1, "stop() must cancel cpu interval exactly once");
  assert.equal(egressStops, 1, "stop() must stop egress follower exactly once");
  assert.equal(unhandled.length, 0);
});

test("Host.follow catches synchronous platform.host.sample throws during background memory sampling without unhandled rejections", async (t) => {
  const unhandled = captureUnhandled(t);
  let beat: (() => void) | null = null;
  const every = mock.method(wall, "every", (_ms: number, f: () => void) => {
    beat = f;
    return () => {};
  });
  const ticks = mock.method(platform.host, "cpuTicks", async () => [10, 20] as [number, number]);
  let sampleCalls = 0;
  const sample = mock.method(platform.host, "sample", (() => {
    sampleCalls++;
    throw new Error("sync vm_stat failure");
  }) as any);
  t.after(() => {
    ticks.mock.restore();
    sample.mock.restore();
    every.mock.restore();
  });

  const host = new Host("/tmp", { read: async () => null });
  const stop = host.follow();
  t.after(() => stop());
  await drain();

  assert.equal(sampleCalls, 1);
  beat!();
  await drain();
  assert.equal(sampleCalls, 2, "failed memory sample must clear memSampling so subsequent beats can retry");
  assert.equal(unhandled.length, 0, "background sampleMemoryAt errors must not leak unhandled rejections");
});

test("Host.sample degrades to null GPUs when gpus.read throws synchronously or gpus.cached throws on timeout", async (t) => {
  const readInfo = async () => ({
    info: { hostname: "test", checkedAt: 1_000, cpuBusy: 0.2 },
    seen: null,
    needsTicks: false,
  });

  // Case 1: gpus.read throws synchronously.
  const hostSync = new Host(
    "/tmp",
    {
      read: (() => {
        throw new Error("sync gpu probe failure");
      }) as any,
    },
    readInfo,
  );
  const resSync = await hostSync.sample("en");
  assert.equal(resSync.hostname, "test");
  assert.equal(resSync.gpus, null, "synchronous gpus.read failure must fall back to null");

  // Case 2: gpus.read stalls past GPU_SAMPLE_MS and gpus.cached throws inside the timeout callback.
  let timeoutCb: (() => void) | null = null;
  const after = mock.method(wall, "after", (_ms: number, f: () => void) => {
    timeoutCb = f;
    return () => {
      timeoutCb = null;
    };
  });
  t.after(() => after.mock.restore());

  const neverGpu = new Promise<any>(() => {});
  const hostTimeout = new Host(
    "/tmp",
    {
      read: () => neverGpu,
      cached: () => {
        throw new Error("cached gpu corrupt");
      },
    },
    readInfo,
  );
  const pending = hostTimeout.sample("en");
  await drain();
  assert.ok(timeoutCb, "GPU timeout callback must be registered");
  assert.doesNotThrow(() => timeoutCb!(), "throwing cached fallback must not crash wall.after timer");
  const resTimeout = await pending;
  assert.equal(resTimeout.hostname, "test");
  assert.equal(resTimeout.gpus, null, "throwing gpus.cached fallback must degrade to null");
});

test("Host.sample rejects cleanly and recovers when read() throws synchronously", async () => {
  let attempt = 0;
  const host = new Host(
    "/tmp",
    { read: async () => null },
    (() => {
      attempt++;
      if (attempt === 1) throw new Error("sync host read error");
      return Promise.resolve({
        info: { hostname: "recovered", checkedAt: 2_000, cpuBusy: 0.1 },
        seen: null,
        needsTicks: false,
      });
    }) as any,
  );

  let firstPromise!: Promise<any>;
  assert.doesNotThrow(() => {
    firstPromise = host.sample("en");
  }, "Host.sample must return a rejected promise rather than throwing synchronously");
  await assert.rejects(firstPromise, /sync host read error/);

  const second = await host.sample("en");
  assert.equal(second.hostname, "recovered", "subsequent Host.sample must succeed after sync read error");
});

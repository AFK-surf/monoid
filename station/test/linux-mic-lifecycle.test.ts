import assert from "node:assert/strict";
import { test } from "node:test";
import {
  consumers,
  LinuxVirtualMic,
  type MicDemand,
  type MicFeedProcess,
  MONITOR_NAME,
  ourModules,
  parseShortSources,
  parseSourceOutputsJson,
  parseSourceOutputsText,
  SINK_NAME,
  SOURCE_NAME,
  spawnFeed,
  watchLinuxMic,
} from "../src/screens/linux-mic.ts";

const SELF = 4242;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function fakeFeeds() {
  const started: { killed: boolean; written: Uint8Array[]; failWrite: boolean; drain: () => void; exit: () => void }[] = [];
  const spawn = (): MicFeedProcess => {
    const f = { killed: false, written: [] as Uint8Array[], failWrite: false, drain: () => {}, exit: () => {} };
    started.push(f);
    return {
      write: (chunk) => {
        if (f.failWrite) throw new Error("ERR_STREAM_DESTROYED");
        f.written.push(chunk);
        return true;
      },
      onDrain: (cb) => void (f.drain = cb),
      onExit: (cb) => void (f.exit = cb),
      kill: () => void (f.killed = true),
    };
  };
  return { started, spawn };
}

test("ourModules matches exact sink_name and source_name tokens, ignoring prefix-colliding modules", () => {
  const rows = [
    `10\tmodule-null-sink\tsink_name=${SINK_NAME} rate=48000`,
    `11\tmodule-remap-source\tmaster=${MONITOR_NAME} source_name=${SOURCE_NAME}`,
    `12\tmodule-null-sink\tsink_name=${SINK_NAME}_other rate=48000`,
    `13\tmodule-remap-source\tmaster=other.monitor source_name=${SOURCE_NAME}_backup`,
  ].join("\n");
  assert.deepEqual(ourModules(rows), [10, 11]);
});

test("remap module owner_module streams on monitor are excluded from demand in JSON, text, and sample()", async () => {
  const names = parseShortSources(`1\talsa_input\tm.c\ts16le\tIDLE\n2\t${MONITOR_NAME}\tm.c\ts16le\tIDLE\n3\t${SOURCE_NAME}\tm.c\ts16le\tRUNNING\n`);
  const json = parseSourceOutputsJson(
    JSON.stringify([
      { index: 9, source: 2, corked: false, owner_module: 31, properties: {} },
      { index: 10, source: 2, corked: false, owner_module: "31", properties: {} },
      { index: 11, source: 3, corked: false, properties: { "application.process.id": "99" } },
    ]),
    names,
  );
  const text = parseSourceOutputsText(
    [
      `Source Output #9\n\tOwner Module: 31\n\tSource: 2\n\tCorked: no`,
      `Source Output #10\n\tOwner Module: 31\n\tSource: 2\n\tCorked: no`,
      `Source Output #11\n\tSource: 3\n\tCorked: no\n\tProperties:\n\t\tapplication.process.id = "99"`,
    ].join("\n\n"),
    names,
  );
  assert.deepEqual(json, text);
  assert.deepEqual(consumers(json, SELF, 31), [11]);

  let nextId = 30;
  const outputs = [{ index: 9, source: 2, corked: false, owner_module: 31, properties: {} as Record<string, string> }];
  const f = fakeFeeds();
  const mic = new LinuxVirtualMic({
    pid: SELF,
    spawnFeed: f.spawn,
    run: async (_program, args) => {
      const joined = args.join(" ");
      if (joined === "list short modules") return { stdout: "" };
      if (args[0] === "load-module") return { stdout: `${nextId++}\n` };
      if (args[0] === "unload-module") return { stdout: "" };
      if (joined === "list short sources") return { stdout: `2\t${MONITOR_NAME}\tm\ts16le\tIDLE\n3\t${SOURCE_NAME}\tm\ts16le\tIDLE\n` };
      if (joined === "-f json list source-outputs") return { stdout: JSON.stringify(outputs) };
      throw new Error(`unexpected pactl ${joined}`);
    },
  });
  assert.deepEqual(await mic.open(), { ok: true });
  assert.deepEqual(await mic.sample(), { active: false, epoch: 0 });
  assert.equal(f.started.length, 0);

  outputs.push({ index: 11, source: 3, corked: false, owner_module: 99, properties: { "application.process.id": "123" } });
  assert.deepEqual(await mic.sample(), { active: true, epoch: 1, device: SOURCE_NAME });
  assert.equal(f.started.length, 1);
  await mic.close();
});

test("close() racing an in-flight open() unloads newly loaded modules and prevents post-close open()", async () => {
  // Race 1: close() arrives while loading the sink module.
  const loaded = new Set<number>();
  const unloaded: number[] = [];
  const sinkGate = deferred<{ stdout: string }>();
  let remapLoaded = false;
  const mic1 = new LinuxVirtualMic({
    pid: SELF,
    spawnFeed: fakeFeeds().spawn,
    run: async (_program, args) => {
      const joined = args.join(" ");
      if (joined === "list short modules") return { stdout: "" };
      if (args[0] === "load-module" && args[1] === "module-null-sink") {
        loaded.add(30);
        return sinkGate.promise;
      }
      if (args[0] === "load-module" && args[1] === "module-remap-source") {
        remapLoaded = true;
        loaded.add(31);
        return { stdout: "31\n" };
      }
      if (args[0] === "unload-module") {
        const id = Number(args[1]);
        loaded.delete(id);
        unloaded.push(id);
        return { stdout: "" };
      }
      throw new Error(`unexpected pactl ${joined}`);
    },
  });
  const open1 = mic1.open();
  await flushMicrotasks();
  await mic1.close();
  sinkGate.resolve({ stdout: "30\n" });
  const r1 = await open1;
  assert.equal(r1.ok, false);
  assert.equal(remapLoaded, false, "must not load remap-source after close()");
  assert.equal(loaded.size, 0, "sink loaded during close() race must be unloaded");
  assert.deepEqual(unloaded, [30]);
  assert.deepEqual(mic1.modules, []);

  // Race 2: close() arrives while loading the remap-source module after sink succeeded.
  const loaded2 = new Set<number>();
  const unloaded2: number[] = [];
  const sourceGate = deferred<{ stdout: string }>();
  const mic2 = new LinuxVirtualMic({
    pid: SELF,
    spawnFeed: fakeFeeds().spawn,
    run: async (_program, args) => {
      const joined = args.join(" ");
      if (joined === "list short modules") return { stdout: "" };
      if (args[0] === "load-module" && args[1] === "module-null-sink") {
        loaded2.add(40);
        return { stdout: "40\n" };
      }
      if (args[0] === "load-module" && args[1] === "module-remap-source") {
        loaded2.add(41);
        return sourceGate.promise;
      }
      if (args[0] === "unload-module") {
        const id = Number(args[1]);
        loaded2.delete(id);
        unloaded2.push(id);
        return { stdout: "" };
      }
      throw new Error(`unexpected pactl ${joined}`);
    },
  });
  const open2 = mic2.open();
  await flushMicrotasks();
  await mic2.close();
  sourceGate.resolve({ stdout: "41\n" });
  const r2 = await open2;
  assert.equal(r2.ok, false);
  assert.equal(loaded2.size, 0, "both sink and remap-source must be unloaded");
  assert.deepEqual(unloaded2.sort((a, b) => a - b), [40, 41]);
  assert.deepEqual(mic2.modules, []);

  // Calling open() after close() must not run pactl or load modules.
  let callsAfterClose = 0;
  const mic3 = new LinuxVirtualMic({
    pid: SELF,
    spawnFeed: fakeFeeds().spawn,
    run: async () => {
      callsAfterClose++;
      return { stdout: "" };
    },
  });
  await mic3.close();
  const r3 = await mic3.open();
  assert.equal(r3.ok, false);
  assert.equal(callsAfterClose, 0);
});

test("close() racing an in-flight sample() never resurrects active demand or emits post-close onDemand", async () => {
  let nextId = 30;
  let sampleGate: ReturnType<typeof deferred<{ stdout: string }>> | null = null;
  let activeIndex = 5;
  const f = fakeFeeds();
  const seenDemand: MicDemand[] = [];
  const mic = new LinuxVirtualMic({
    pid: SELF,
    spawnFeed: f.spawn,
    onDemand: (d) => seenDemand.push(d),
    run: async (_program, args) => {
      const joined = args.join(" ");
      if (joined === "list short modules") return { stdout: "" };
      if (args[0] === "load-module") return { stdout: `${nextId++}\n` };
      if (args[0] === "unload-module") return { stdout: "" };
      if (joined === "list short sources") return { stdout: `2\t${MONITOR_NAME}\tm\ts16le\tIDLE\n3\t${SOURCE_NAME}\tm\ts16le\tRUNNING\n` };
      if (joined === "-f json list source-outputs") {
        if (sampleGate) return sampleGate.promise;
        return { stdout: JSON.stringify([{ index: activeIndex, source: 3, corked: false, properties: { "application.process.id": "77" } }]) };
      }
      throw new Error(`unexpected pactl ${joined}`);
    },
  });
  assert.deepEqual(await mic.open(), { ok: true });
  assert.equal((await mic.sample()).active, true);
  assert.equal(f.started.length, 1);

  sampleGate = deferred<{ stdout: string }>();
  const pendingSample = mic.sample();
  await flushMicrotasks();

  await mic.close();
  assert.deepEqual(seenDemand, [
    { active: true, epoch: 1, device: SOURCE_NAME },
    { active: false, epoch: 2 },
  ]);

  sampleGate.resolve({
    stdout: JSON.stringify([{ index: 99, source: 3, corked: false, properties: { "application.process.id": "88" } }]),
  });
  const afterClose = await pendingSample;
  assert.equal(afterClose.active, false);
  assert.equal(mic.demand.active, false);
  assert.equal(mic.feeding, false);
  assert.equal(f.started.length, 1, "must not spawn a new pacat after close()");
  assert.deepEqual(seenDemand, [
    { active: true, epoch: 1, device: SOURCE_NAME },
    { active: false, epoch: 2 },
  ]);

  // A subsequent sample() after close() must not re-fire onDemand either.
  const lateSample = await mic.sample();
  assert.equal(lateSample.active, false);
  assert.equal(seenDemand.length, 2);
});

test("watchLinuxMic guards re-entrant stop(), rejected open()/close(), and throwing listeners", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1. Re-entrant stop() inside the initial open notification must not register the polling timer.
    let everyCalls = 0;
    let closeCalls = 0;
    const mic1 = {
      demand: { active: false, epoch: 0 } as MicDemand,
      open: async () => ({ ok: true as const }),
      sample: async () => ({ active: false, epoch: 0 }),
      feedPcm16: () => {},
      close: async () => {
        closeCalls++;
      },
    } as unknown as LinuxVirtualMic;
    let handle1!: ReturnType<typeof watchLinuxMic>;
    handle1 = watchLinuxMic(
      () => {
        handle1.stop();
      },
      {
        make: () => mic1,
        every: () => {
          everyCalls++;
          return () => {};
        },
      },
    );
    await flushMicrotasks();
    assert.equal(everyCalls, 0, "must not arm sampling interval after re-entrant stop()");
    assert.equal(closeCalls, 1);

    // 2. Rejected open() and rejected close() must not cause unhandled rejections.
    const notified: { available: boolean; active: boolean; epoch: number }[] = [];
    const mic2 = {
      demand: { active: false, epoch: 0 } as MicDemand,
      open: async () => {
        throw new Error("boom open");
      },
      sample: async () => ({ active: false, epoch: 0 }),
      feedPcm16: () => {},
      close: async () => {
        throw new Error("boom close");
      },
    } as unknown as LinuxVirtualMic;
    const handle2 = watchLinuxMic((m) => notified.push(m), { make: () => mic2, every: () => () => {} });
    await flushMicrotasks();
    assert.deepEqual(notified, [{ available: false, active: false, epoch: 0 }]);
    handle2.stop();
    await flushMicrotasks();

    // 3. Throwing heard listener during sample() must not reject unhandled or stick `looking`.
    const ticks: (() => void)[] = [];
    let sampleCount = 0;
    let shouldThrow = true;
    const seen3: number[] = [];
    const mic3 = {
      demand: { active: false, epoch: 0 } as MicDemand,
      open: async () => ({ ok: true as const }),
      sample: async () => {
        sampleCount++;
        return { active: true, epoch: sampleCount };
      },
      feedPcm16: () => {},
      close: async () => {},
    } as unknown as LinuxVirtualMic;
    const handle3 = watchLinuxMic(
      (m) => {
        seen3.push(m.epoch);
        if (m.epoch === 1 && shouldThrow) {
          shouldThrow = false;
          throw new Error("listener threw");
        }
      },
      {
        make: () => mic3,
        every: (_ms, fn) => {
          ticks.push(fn);
          return () => {
            ticks.length = 0;
          };
        },
      },
    );
    await flushMicrotasks();
    assert.equal(ticks.length, 1);
    ticks[0]!();
    await flushMicrotasks();
    ticks[0]!();
    await flushMicrotasks();
    assert.deepEqual(seen3, [0, 1, 2]);
    handle3.stop();
    await flushMicrotasks();

    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("LinuxVirtualMic.#pump stops and clears a feed whose write() throws synchronously", async () => {
  let nextId = 30;
  const f = fakeFeeds();
  const mic = new LinuxVirtualMic({
    pid: SELF,
    spawnFeed: f.spawn,
    run: async (_program, args) => {
      const joined = args.join(" ");
      if (joined === "list short modules") return { stdout: "" };
      if (args[0] === "load-module") return { stdout: `${nextId++}\n` };
      if (args[0] === "unload-module") return { stdout: "" };
      if (joined === "list short sources") return { stdout: `2\t${MONITOR_NAME}\tm\ts16le\tIDLE\n3\t${SOURCE_NAME}\tm\ts16le\tRUNNING\n` };
      if (joined === "-f json list source-outputs") {
        return { stdout: JSON.stringify([{ index: 3, source: 3, corked: false, properties: { "application.process.id": "9" } }]) };
      }
      throw new Error(`unexpected pactl ${joined}`);
    },
  });
  await mic.open();
  await mic.sample();
  const feed = f.started[0]!;
  feed.failWrite = true;
  assert.doesNotThrow(() => mic.feedPcm16(new Uint8Array(1920)));
  assert.equal(mic.feeding, false);
  assert.equal(mic.queuedBytes, 0);
  assert.equal(feed.killed, true);
  await mic.close();
});

test("spawnFeed invokes onExit at most once on spawn ENOENT and tolerates write() after kill()", async () => {
  let exits = 0;
  const exited = deferred<void>();
  const feed = spawnFeed("/nonexistent-stillfail-mic-feed-binary-check", []);
  feed.onExit(() => {
    exits++;
    exited.resolve();
  });
  await exited.promise;
  await flushMicrotasks();
  feed.kill();
  assert.doesNotThrow(() => feed.write(new Uint8Array(4)));
  assert.equal(exits, 1);
});

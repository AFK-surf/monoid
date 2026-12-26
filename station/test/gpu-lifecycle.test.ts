// GPU telemetry cache lifecycle and parser edge cases (jobs/gpu.ts):
// wall-clock step-backs, synchronous probe throws, cached null Apple reads, and Pion parser parity.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Gpus, type Run, appleGpu, windowsAmdGpus } from "../src/jobs/gpu.ts";
import { wall } from "../src/ops/fibers.ts";

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

test("backward clock steps refresh all GPU caches instead of freezing telemetry", async () => {
  // Apple Silicon + NVIDIA
  {
    let now = 50_000;
    let appleCalls = 0;
    let nvidiaCalls = 0;
    let appleBusy = 15;
    let nvidiaBusy = 20;
    const run: Run = async (file) => {
      if (file === "ioreg") {
        appleCalls++;
        return `"model" = "Apple M4 Max"\n"gpu-core-count" = 40\n"Device Utilization %"=${appleBusy}`;
      }
      if (file === "nvidia-smi") {
        nvidiaCalls++;
        return `NVIDIA RTX 4090, 24576, 1024, ${nvidiaBusy}`;
      }
      return undefined;
    };
    const gpus = new Gpus({ run, os: "macos", arch: "arm64", now: () => now });
    assert.deepEqual(await gpus.read(), [
      { name: "Apple M4 Max", cores: 40, busy: 0.15 },
      { name: "NVIDIA RTX 4090", memoryTotalBytes: 24 * 1024 ** 3, memoryUsedBytes: 1024 ** 3, busy: 0.2 },
    ]);
    // Forward step below 10s stays cached.
    now = 55_000;
    await gpus.read();
    assert.equal(appleCalls, 1);
    assert.equal(nvidiaCalls, 1);
    // Wall clock jumps backward by 1 hour: both caches must treat the reading as stale and refresh.
    now = 10_000;
    appleBusy = 80;
    nvidiaBusy = 90;
    await gpus.read();
    await flush();
    assert.equal(appleCalls, 2);
    assert.equal(nvidiaCalls, 2);
    assert.deepEqual(await gpus.read(), [
      { name: "Apple M4 Max", cores: 40, busy: 0.8 },
      { name: "NVIDIA RTX 4090", memoryTotalBytes: 24 * 1024 ** 3, memoryUsedBytes: 1024 ** 3, busy: 0.9 },
    ]);
  }

  // Linux DRM cache
  {
    let now = 50_000;
    let linuxCalls = 0;
    let busy = 0.25;
    const gpus = new Gpus({
      os: "linux",
      arch: "x64",
      now: () => now,
      run: async () => undefined,
      linux: async () => {
        linuxCalls++;
        return [{ vendor: "0x1002", gpu: { name: "AMD Radeon RX 7900", busy } }];
      },
    });
    assert.deepEqual(await gpus.read(), [{ name: "AMD Radeon RX 7900", busy: 0.25 }]);
    now = 10_000;
    busy = 0.75;
    await gpus.read();
    await flush();
    assert.equal(linuxCalls, 2);
    assert.deepEqual(await gpus.read(), [{ name: "AMD Radeon RX 7900", busy: 0.75 }]);
  }

  // Intel Mac system_profiler cache
  {
    let now = 120_000;
    let profileCalls = 0;
    let model = "AMD Radeon Pro 5500M";
    const gpus = new Gpus({
      os: "macos",
      arch: "x64",
      now: () => now,
      run: async (file) => {
        if (file !== "system_profiler") return undefined;
        profileCalls++;
        return JSON.stringify({
          SPDisplaysDataType: [
            { sppci_model: model, spdisplays_vendor: "sppci_vendor_amd", sppci_bus: "spdisplays_pcie_device", spdisplays_vram: "4 GB" },
          ],
        });
      },
    });
    assert.deepEqual(await gpus.read(), [{ name: "AMD Radeon Pro 5500M", memoryTotalBytes: 4 * 1024 ** 3 }]);
    now = 10_000;
    model = "AMD Radeon Pro W6800X";
    await gpus.read();
    await flush();
    assert.equal(profileCalls, 2);
    assert.deepEqual(await gpus.read(), [{ name: "AMD Radeon Pro W6800X", memoryTotalBytes: 4 * 1024 ** 3 }]);
  }

  // Windows AMD cache
  {
    let now = 50_000;
    let psCalls = 0;
    let card = "AMD Radeon RX 7900";
    const gpus = new Gpus({
      os: "windows",
      arch: "x64",
      now: () => now,
      run: async (file) => {
        if (file !== "powershell.exe") return undefined;
        psCalls++;
        return JSON.stringify({ Name: card, PNPDeviceID: "PCI\\VEN_1002&DEV_744C&SUBSYS_00000000" });
      },
    });
    assert.deepEqual(await gpus.read(), [{ name: "AMD Radeon RX 7900" }]);
    now = 10_000;
    card = "AMD Radeon RX 7900 XTX";
    await gpus.read();
    await flush();
    assert.equal(psCalls, 2);
    assert.deepEqual(await gpus.read(), [{ name: "AMD Radeon RX 7900 XTX" }]);
  }
});

test("default Gpus clock uses monotonic wall.mono rather than wall.now", async (t) => {
  let wallMs = 50_000;
  let monoMs = 50_000;
  t.mock.method(wall, "now", () => wallMs);
  t.mock.method(wall, "mono", () => monoMs);

  let nvidiaCalls = 0;
  const gpus = new Gpus({
    os: "linux",
    arch: "x64",
    linux: async () => [],
    run: async (file) => {
      if (file !== "nvidia-smi") return undefined;
      nvidiaCalls++;
      return "NVIDIA A10, 23028, 0, 10";
    },
  });
  await gpus.read();
  assert.equal(nvidiaCalls, 1);
  // Wall clock jumps forward by 60s, while monotonic time only advances 1s: cache must stay warm.
  wallMs = 110_000;
  monoMs = 51_000;
  await gpus.read();
  assert.equal(nvidiaCalls, 1);
  // Monotonic time advances past 10s: refresh triggers.
  monoMs = 60_000;
  await gpus.read();
  await flush();
  assert.equal(nvidiaCalls, 2);
});

test("synchronous throws in run or linux callbacks degrade cleanly without rejecting read()", async () => {
  // Synchronous throw from ioreg does not reject or block nvidia-smi reading.
  const appleAndNvidia = new Gpus({
    os: "macos",
    arch: "arm64",
    run: ((file: string) => {
      if (file === "ioreg") throw new Error("sync ioreg failure");
      return Promise.resolve("NVIDIA RTX 4090, 24576, 1024, 50");
    }) as Run,
  });
  assert.deepEqual(await appleAndNvidia.read(), [
    { name: "NVIDIA RTX 4090", memoryTotalBytes: 24 * 1024 ** 3, memoryUsedBytes: 1024 ** 3, busy: 0.5 },
  ]);

  // Synchronous throw from linux callback does not reject or block nvidia-smi reading.
  const linuxThrow = new Gpus({
    os: "linux",
    arch: "x64",
    linux: () => {
      throw new Error("sync drm failure");
    },
    run: async () => "NVIDIA A10, 23028, 0, 25",
  });
  assert.deepEqual(await linuxThrow.read(), [
    { name: "NVIDIA A10", memoryTotalBytes: 23028 * 1024 * 1024, memoryUsedBytes: 0, busy: 0.25 },
  ]);

  // Synchronous throw from powershell.exe / system_profiler / nvidia-smi degrades to null and recovers on next refresh.
  let now = 0;
  let attempts = 0;
  const winRecover = new Gpus({
    os: "windows",
    arch: "x64",
    now: () => now,
    run: ((file: string) => {
      if (file === "nvidia-smi") throw new Error("sync smi throw");
      attempts++;
      if (attempts === 1) throw new Error("sync powershell throw");
      return Promise.resolve(JSON.stringify({ Name: "AMD Radeon RX 7900", PNPDeviceID: "PCI\\VEN_1002&DEV_744C&SUBSYS_00000000" }));
    }) as Run,
  });
  assert.equal(await winRecover.read(), null);
  now = 10_000;
  await winRecover.read();
  await flush();
  assert.deepEqual(await winRecover.read(), [{ name: "AMD Radeon RX 7900" }]);

  const macThrow = new Gpus({
    os: "macos",
    arch: "x64",
    run: (() => {
      throw new Error("sync profiler throw");
    }) as Run,
  });
  assert.equal(await macThrow.read(), null);
});

test("cached null Apple GPU does not re-block read() while background refresh is in flight", async () => {
  let now = 0;
  let ioregCalls = 0;
  const pending: { release?: () => void } = {};
  const run: Run = async (file) => {
    if (file !== "ioreg") return undefined;
    ioregCalls++;
    if (ioregCalls === 1) return null;
    await new Promise<void>((resolve) => {
      pending.release = resolve;
    });
    return '"model" = "Apple M4"\n"gpu-core-count" = 10\n"Device Utilization %"=30';
  };
  const gpus = new Gpus({ os: "macos", arch: "arm64", now: () => now, run });
  try {
    assert.equal(await gpus.read(), null);
    assert.equal(ioregCalls, 1);

    // After 10s, read() kicks off a background refresh and returns cached null immediately without awaiting the slow second call.
    now = 10_000;
    let settled = false;
    const second = gpus.read().then((result) => {
      settled = true;
      return result;
    });
    await flush();
    assert.equal(ioregCalls, 2);
    assert.equal(settled, true, "subsequent refresh after cached null must not block read()");
    assert.equal(await second, null);

    // Once the background refresh completes, the new reading is returned.
    pending.release!();
    pending.release = undefined;
    await flush();
    assert.deepEqual(await gpus.read(), [{ name: "Apple M4", cores: 10, busy: 0.3 }]);
  } finally {
    pending.release?.();
  }
});

test("windowsAmdGpus excludes integrated AMD GPUs delimited by backslash without SUBSYS", () => {
  const integratedBackslash = {
    Name: "AMD Radeon Graphics",
    PNPDeviceID: "PCI\\VEN_1002&DEV_1636\\4&1A2B3C4D&0&0041",
  };
  const discreteBackslash = {
    Name: "AMD Radeon RX 7900",
    PNPDeviceID: "PCI\\VEN_1002&DEV_744C\\4&1A2B3C4D&0&0000",
  };
  const fiveHexToken = {
    Name: "AMD Radeon Custom",
    PNPDeviceID: "PCI\\VEN_1002&DEV_16360\\4&1A2B3C4D&0&0000",
  };
  assert.deepEqual(windowsAmdGpus(JSON.stringify(integratedBackslash)), []);
  assert.deepEqual(windowsAmdGpus(JSON.stringify([integratedBackslash, discreteBackslash, fiveHexToken])), [
    { name: "AMD Radeon RX 7900" },
    { name: "AMD Radeon Custom" },
  ]);
});

test("appleGpu parses ioreg model and gpu-core-count with flexible whitespace around =", () => {
  assert.deepEqual(
    appleGpu('{"model"="Apple M4 Max"\n"gpu-core-count"=40\n"Device Utilization %"=65}'),
    { name: "Apple M4 Max", cores: 40, busy: 0.65 },
  );
  assert.deepEqual(
    appleGpu('"model"   =   "Apple M3 Pro"\n"gpu-core-count"\t=\t18\n"Device Utilization %"  =  12'),
    { name: "Apple M3 Pro", cores: 18, busy: 0.12 },
  );
});

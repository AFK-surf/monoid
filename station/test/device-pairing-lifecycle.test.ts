// Deterministic zero-sleep lifecycle & concurrency tests for AirPlayPairingManager and AndroidTvPairingManager:
// cancel/close/TTL expiry across in-flight awaits and per-session / per-device serialization.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AirPlayPairingManager } from "../src/devices/airplay/pairing.ts";
import {
  AirPlayError,
  type AirPlayAdapter,
  type AirPlayPairFinishResult,
  type AirPlayPairStartResult,
  type AirPlayProtocol,
} from "../src/devices/airplay/types.ts";
import { AndroidTvPairingManager } from "../src/devices/android-tv/pairing.ts";
import {
  AndroidTvError,
  type AndroidTvAdapter,
  type AndroidTvPairFinishResult,
  type AndroidTvPairStartResult,
  type AndroidTvProtocol,
} from "../src/devices/android-tv/types.ts";
import { wall } from "../src/ops/fibers.ts";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function fakeTimers() {
  let seq = 0;
  const active = new Map<number, () => void>();
  const origAfter = wall.after;
  wall.after = (_ms: number, fn: () => void) => {
    const id = ++seq;
    active.set(id, fn);
    return () => {
      active.delete(id);
    };
  };
  return {
    activeCount: () => active.size,
    fireAll: () => {
      const fns = [...active.values()];
      active.clear();
      for (const fn of fns) fn();
    },
    restore: () => {
      wall.after = origAfter;
    },
  };
}

function stubAirPlayAdapter(hooks: {
  pairStart: (p: { identifier: string; address?: string; protocol: AirPlayProtocol }) => Promise<AirPlayPairStartResult>;
  pairFinish: (p: { pairToken: string; pin?: string }) => Promise<AirPlayPairFinishResult>;
  pairCancel: (p: { pairToken: string }) => Promise<void>;
}): AirPlayAdapter {
  return {
    envStatus: async () => ({ ready: true, python: "/usr/bin/python3", pyatvVersion: "0.16.0" }),
    installEnv: async () => ({ ok: true, pyatvVersion: "0.16.0", python: "/usr/bin/python3" }),
    scan: async () => [],
    pairStart: hooks.pairStart,
    pairFinish: hooks.pairFinish,
    pairCancel: hooks.pairCancel,
    control: async () => ({}),
    close: async () => {},
  };
}

function stubAndroidTvAdapter(hooks: {
  pairStart: (p: {
    identifier: string;
    address?: string;
    protocol: AndroidTvProtocol;
    pairPort?: number;
    adbPort?: number;
    adbMode?: "legacy_tcp" | "tls_wireless";
  }) => Promise<AndroidTvPairStartResult>;
  pairFinish: (p: {
    pairToken: string;
    pin?: string;
    pairPort?: number;
    adbPort?: number;
  }) => Promise<AndroidTvPairFinishResult>;
  pairCancel: (p: { pairToken: string }) => Promise<void>;
}): AndroidTvAdapter {
  return {
    envStatus: async () => ({ ready: true, adbAvailable: true }),
    scan: async () => [],
    pairStart: hooks.pairStart,
    pairFinish: hooks.pairFinish,
    pairCancel: hooks.pairCancel,
    control: async () => ({}),
    screenshot: async () => ({ png: Buffer.alloc(0), width: 0, height: 0 }),
    ensureAdbConnected: async () => ({ serial: "192.168.1.52:5555" }),
    openRawAdbConnection: async () => {
      throw new Error("unused");
    },
    close: async () => {},
  };
}

test("AirPlayPairingManager: cancel() mid-pairFinish aborts token, blocks next PIN prompt, and arms no zombie timer", async () => {
  const timers = fakeTimers();
  const starts: AirPlayProtocol[] = [];
  const cancelled: string[] = [];
  const finishGate = deferred<AirPlayPairFinishResult>();

  const mgr = new AirPlayPairingManager(
    stubAirPlayAdapter({
      pairStart: async (p) => {
        starts.push(p.protocol);
        return { pairToken: `tok-${starts.length}`, protocol: p.protocol, deviceProvidesPin: true };
      },
      pairFinish: async () => finishGate.promise,
      pairCancel: async (p) => {
        cancelled.push(p.pairToken);
      },
    }),
  );

  try {
    const s1 = await mgr.start({ ws: "ws", identifier: "AA:BB", protocols: ["airplay", "companion"] });
    assert.equal(s1.done, false);
    assert.deepEqual(starts, ["airplay"]);

    const finishPromise = mgr.finish("ws", s1.pairId, { pin: "1234" });
    await flushMicrotasks();

    // Cancel while pairFinish is in flight: must resolve immediately and cancel active token.
    await mgr.cancel("ws", s1.pairId);
    assert.deepEqual(cancelled, ["tok-1"], "cancel() must cancel the in-flight pairToken");
    assert.equal(timers.activeCount(), 0);

    // Resolving the stale pairFinish must NOT start companion, save credentials, or arm a zombie TTL timer.
    finishGate.resolve({ credentials: "cred-airplay", protocol: "airplay" });
    await assert.rejects(
      finishPromise,
      (err: unknown) => err instanceof AirPlayError && err.code === "invalid_pair_id" && err.message === "pairing session not found or expired",
    );
    assert.deepEqual(starts, ["airplay"], "must not start next protocol after cancel");
    assert.equal(mgr.peekCredentials("ws", s1.pairId), null);
    assert.equal(timers.activeCount(), 0, "must not re-arm TTL timer after cancel");
  } finally {
    await mgr.close();
    timers.restore();
  }
});

test("AirPlayPairingManager: cancel() and TTL expiry mid-pairStart cancel late tokens and prevent skip advancing", async () => {
  const timers = fakeTimers();
  try {
    // 1. Cancel during next-protocol pairStart cancels the freshly minted token.
    {
      const starts: AirPlayProtocol[] = [];
      const cancelled: string[] = [];
      const nextStartGate = deferred<AirPlayPairStartResult>();

      const mgr = new AirPlayPairingManager(
        stubAirPlayAdapter({
          pairStart: async (p) => {
            starts.push(p.protocol);
            if (p.protocol === "companion") return nextStartGate.promise;
            return { pairToken: "tok-ap", protocol: p.protocol, deviceProvidesPin: true };
          },
          pairFinish: async () => ({ credentials: "cred-ap", protocol: "airplay" }),
          pairCancel: async (p) => {
            cancelled.push(p.pairToken);
          },
        }),
      );

      const s1 = await mgr.start({ ws: "ws", identifier: "AA:BB", protocols: ["airplay", "companion"] });
      const finishPromise = mgr.finish("ws", s1.pairId, { pin: "1234" });
      await flushMicrotasks();
      assert.deepEqual(starts, ["airplay", "companion"]);

      await mgr.cancel("ws", s1.pairId);
      nextStartGate.resolve({ pairToken: "tok-comp-late", protocol: "companion", deviceProvidesPin: true });
      await assert.rejects(
        finishPromise,
        (err: unknown) => err instanceof AirPlayError && err.code === "invalid_pair_id",
      );
      assert.deepEqual(cancelled, ["tok-comp-late"], "late pairToken returned after cancel must be cancelled");
      assert.equal(timers.activeCount(), 0);
      await mgr.close();
    }

    // 2. TTL expiry during next-protocol pairStart cancels late token and arms no zombie timer.
    {
      const cancelled: string[] = [];
      const nextStartGate = deferred<AirPlayPairStartResult>();

      const mgr = new AirPlayPairingManager(
        stubAirPlayAdapter({
          pairStart: async (p) => {
            if (p.protocol === "companion") return nextStartGate.promise;
            return { pairToken: "tok-ap-ttl", protocol: p.protocol, deviceProvidesPin: true };
          },
          pairFinish: async () => ({ credentials: "cred-ap", protocol: "airplay" }),
          pairCancel: async (p) => {
            cancelled.push(p.pairToken);
          },
        }),
      );

      const s1 = await mgr.start({ ws: "ws", identifier: "AA:CC", protocols: ["airplay", "companion"] });
      const finishPromise = mgr.finish("ws", s1.pairId, { pin: "1234" });
      await flushMicrotasks();

      // Expire TTL deterministically while companion pairStart is awaiting.
      timers.fireAll();
      assert.equal(timers.activeCount(), 0);

      nextStartGate.resolve({ pairToken: "tok-comp-ttl-late", protocol: "companion", deviceProvidesPin: true });
      await assert.rejects(
        finishPromise,
        (err: unknown) => err instanceof AirPlayError && err.code === "invalid_pair_id",
      );
      assert.deepEqual(cancelled, ["tok-comp-ttl-late"]);
      assert.equal(timers.activeCount(), 0, "must not re-arm TTL timer after TTL expiry");
      await mgr.close();
    }

    // 3. Cancel during skip's pairCancel blocks advancing to next protocol.
    {
      const starts: AirPlayProtocol[] = [];
      const cancelGate = deferred<void>();
      const mgr = new AirPlayPairingManager(
        stubAirPlayAdapter({
          pairStart: async (p) => {
            starts.push(p.protocol);
            return { pairToken: `tok-${starts.length}`, protocol: p.protocol, deviceProvidesPin: true };
          },
          pairFinish: async () => ({ credentials: "unused", protocol: "airplay" }),
          pairCancel: async () => cancelGate.promise,
        }),
      );

      const s1 = await mgr.start({ ws: "ws", identifier: "AA:DD", protocols: ["airplay", "companion"] });
      const skipPromise = mgr.finish("ws", s1.pairId, { skip: true });
      await flushMicrotasks();

      await mgr.cancel("ws", s1.pairId);
      cancelGate.resolve();
      await assert.rejects(
        skipPromise,
        (err: unknown) => err instanceof AirPlayError && err.code === "invalid_pair_id",
      );
      assert.deepEqual(starts, ["airplay"], "skip after cancel must not start companion");
      assert.equal(timers.activeCount(), 0);
      await mgr.close();
    }
  } finally {
    timers.restore();
  }
});

test("AirPlayPairingManager: close() mid-start cancels late pairToken and rejects subsequent start()", async () => {
  const timers = fakeTimers();
  const startGate = deferred<AirPlayPairStartResult>();
  const cancelled: string[] = [];
  let startCalls = 0;

  const mgr = new AirPlayPairingManager(
    stubAirPlayAdapter({
      pairStart: async () => {
        startCalls++;
        return startGate.promise;
      },
      pairFinish: async () => ({ credentials: "unused", protocol: "airplay" }),
      pairCancel: async (p) => {
        cancelled.push(p.pairToken);
      },
    }),
  );

  try {
    const startPromise = mgr.start({ ws: "ws", identifier: "AA:EE", protocols: ["airplay"] });
    await flushMicrotasks();
    assert.equal(startCalls, 1);

    await mgr.close();
    startGate.resolve({ pairToken: "tok-after-close", protocol: "airplay", deviceProvidesPin: true });
    await assert.rejects(
      startPromise,
      (err: unknown) => err instanceof AirPlayError && err.code === "invalid_pair_id",
    );
    assert.deepEqual(cancelled, ["tok-after-close"]);
    assert.equal(timers.activeCount(), 0);

    await assert.rejects(
      mgr.start({ ws: "ws", identifier: "AA:EE", protocols: ["airplay"] }),
      (err: unknown) => err instanceof AirPlayError && err.code === "invalid_pair_id",
    );
    await assert.rejects(
      mgr.start({ ws: "ws", identifier: "AA:EE", protocols: [] }),
      (err: unknown) => err instanceof AirPlayError && err.code === "invalid_pair_id",
    );
    assert.equal(startCalls, 1, "start() on closed manager must not call adapter.pairStart");
    assert.equal(timers.activeCount(), 0);
  } finally {
    timers.restore();
  }
});

test("AirPlayPairingManager: concurrent finish() and same-device start() are serialized", async () => {
  const timers = fakeTimers();
  const starts: AirPlayProtocol[] = [];
  const finishes: Array<{ token: string; pin?: string }> = [];
  const finish1Gate = deferred<AirPlayPairFinishResult>();
  const finish2Gate = deferred<AirPlayPairFinishResult>();
  const startA1Gate = deferred<AirPlayPairStartResult>();

  const mgr = new AirPlayPairingManager(
    stubAirPlayAdapter({
      pairStart: async (p) => {
        starts.push(p.protocol);
        if (p.identifier === "DEV-SERIAL" && starts.length === 1) {
          return startA1Gate.promise;
        }
        return { pairToken: `tok-${starts.length}`, protocol: p.protocol, deviceProvidesPin: true };
      },
      pairFinish: async (p) => {
        finishes.push({ token: p.pairToken, ...(p.pin !== undefined ? { pin: p.pin } : {}) });
        if (finishes.length === 1) return finish1Gate.promise;
        return finish2Gate.promise;
      },
      pairCancel: async () => {},
    }),
  );

  try {
    // 1. Concurrent start() on the same device serializes adapter.pairStart.
    const sa = mgr.start({ ws: "ws", identifier: "DEV-SERIAL", protocols: ["airplay"] });
    const sb = mgr.start({ ws: "ws", identifier: "DEV-SERIAL", protocols: ["companion"] });
    await flushMicrotasks();
    assert.deepEqual(starts, ["airplay"], "second same-device start() must wait for first pairStart");
    startA1Gate.resolve({ pairToken: "tok-1", protocol: "airplay", deviceProvidesPin: true });
    const [ra, rb] = await Promise.all([sa, sb]);
    assert.equal(ra.done, false);
    assert.equal(rb.done, false);
    assert.deepEqual(starts, ["airplay", "companion"]);

    // 2. Concurrent finish() on the same multi-protocol session runs strictly sequentially.
    starts.length = 0;
    const s = await mgr.start({ ws: "ws", identifier: "DEV-MULTI", protocols: ["airplay", "companion"] });
    const f1 = mgr.finish("ws", s.pairId, { pin: "1111" });
    const f2 = mgr.finish("ws", s.pairId, { pin: "2222" });
    await flushMicrotasks();

    // While f1 is awaiting pairFinish, f2 must NOT have called pairStart or pairFinish.
    assert.deepEqual(starts, ["airplay"]);
    assert.deepEqual(finishes, [{ token: "tok-1", pin: "1111" }]);

    finish1Gate.resolve({ credentials: "cred-ap", protocol: "airplay" });
    const r1 = await f1;
    assert.equal(r1.done, false);
    if (!r1.done) {
      assert.equal(r1.step, 2);
      assert.equal(r1.protocol, "companion");
    }

    await flushMicrotasks();
    assert.deepEqual(starts, ["airplay", "companion"]);
    assert.deepEqual(finishes, [
      { token: "tok-1", pin: "1111" },
      { token: "tok-2", pin: "2222" },
    ]);

    finish2Gate.resolve({ credentials: "cred-comp", protocol: "companion" });
    const r2 = await f2;
    assert.equal(r2.done, true);
    assert.deepEqual(r2.pairedProtocols, ["airplay", "companion"]);

    // 3. Double-click finish() on single-protocol session completes once and returns done idempotently.
    const singleGate = deferred<AirPlayPairFinishResult>();
    let singleFinishes = 0;
    let singleStarts = 0;
    const singleMgr = new AirPlayPairingManager(
      stubAirPlayAdapter({
        pairStart: async (p) => {
          singleStarts++;
          return { pairToken: `s-${singleStarts}`, protocol: p.protocol, deviceProvidesPin: true };
        },
        pairFinish: async () => {
          singleFinishes++;
          return singleGate.promise;
        },
        pairCancel: async () => {},
      }),
    );
    const single = await singleMgr.start({ ws: "ws", identifier: "DEV-ONE", protocols: ["airplay"] });
    const d1 = singleMgr.finish("ws", single.pairId, { pin: "1234" });
    const d2 = singleMgr.finish("ws", single.pairId, { pin: "1234" });
    await flushMicrotasks();
    assert.equal(singleStarts, 1);
    assert.equal(singleFinishes, 1);
    singleGate.resolve({ credentials: "cred-one", protocol: "airplay" });
    const [dr1, dr2] = await Promise.all([d1, d2]);
    assert.equal(dr1.done, true);
    assert.equal(dr2.done, true);
    assert.equal(singleStarts, 1, "double-click finish() must not restart protocol");
    assert.equal(singleFinishes, 1, "double-click finish() must not call pairFinish twice");
    await singleMgr.close();
  } finally {
    await mgr.close();
    timers.restore();
  }
});

test("AndroidTvPairingManager: cancel() mid-pairFinish closes TLS token, blocks next step, and suppresses stale invalid_pin", async () => {
  const timers = fakeTimers();
  try {
    // 1. Cancel mid-pairFinish when pairFinish resolves later.
    {
      const starts: AndroidTvProtocol[] = [];
      const cancelled: string[] = [];
      const finishGate = deferred<AndroidTvPairFinishResult>();

      const mgr = new AndroidTvPairingManager(
        stubAndroidTvAdapter({
          pairStart: async (p) => {
            starts.push(p.protocol);
            return { pairToken: `atv-tok-${starts.length}`, protocol: p.protocol, deviceProvidesPin: true };
          },
          pairFinish: async () => finishGate.promise,
          pairCancel: async (p) => {
            cancelled.push(p.pairToken);
          },
        }),
      );

      const s1 = await mgr.start({ ws: "ws", identifier: "192.168.1.52", protocols: ["atv_remote", "adb"] });
      const finishPromise = mgr.finish("ws", s1.pairId, { pin: "A3F19C" });
      await flushMicrotasks();

      await mgr.cancel("ws", s1.pairId);
      assert.deepEqual(cancelled, ["atv-tok-1"], "cancel() must immediately cancel active TLS pairToken");
      assert.equal(timers.activeCount(), 0);

      finishGate.resolve({
        protocol: "atv_remote",
        model: "Shield TV",
        credentials: { certPem: "C", keyPem: "K", host: "192.168.1.52", remotePort: 6466, pairPort: 6467 },
      });
      await assert.rejects(
        finishPromise,
        (err: unknown) => err instanceof AndroidTvError && err.code === "invalid_pair_id" && err.message === "pairing session not found or expired",
      );
      assert.deepEqual(starts, ["atv_remote"], "must not start adb after cancel");
      assert.equal(mgr.peekCredentials("ws", s1.pairId), null);
      assert.equal(timers.activeCount(), 0);
      await mgr.close();
    }

    // 2. Cancel mid-pairFinish when pairFinish rejects with retryable invalid_pin -> still reports invalid_pair_id.
    {
      const finishGate = deferred<AndroidTvPairFinishResult>();
      const mgr = new AndroidTvPairingManager(
        stubAndroidTvAdapter({
          pairStart: async (p) => ({ pairToken: "atv-tok-err", protocol: p.protocol, deviceProvidesPin: true }),
          pairFinish: async () => finishGate.promise,
          pairCancel: async () => {},
        }),
      );
      const s1 = await mgr.start({ ws: "ws", identifier: "192.168.1.53", protocols: ["atv_remote"] });
      const finishPromise = mgr.finish("ws", s1.pairId, { pin: "000000" });
      await flushMicrotasks();
      await mgr.cancel("ws", s1.pairId);
      finishGate.reject(new AndroidTvError("invalid_pin", "wrong"));
      await assert.rejects(
        finishPromise,
        (err: unknown) => err instanceof AndroidTvError && err.code === "invalid_pair_id",
      );
      assert.equal(timers.activeCount(), 0);
      await mgr.close();
    }
  } finally {
    timers.restore();
  }
});

test("AndroidTvPairingManager: TTL expiry & close() mid-pairStart cancel late tokens and reject closed start()", async () => {
  const timers = fakeTimers();
  try {
    // 1. TTL expiry during next-protocol (adb) pairStart cancels late token and arms no zombie timer.
    {
      const cancelled: string[] = [];
      const adbStartGate = deferred<AndroidTvPairStartResult>();
      const mgr = new AndroidTvPairingManager(
        stubAndroidTvAdapter({
          pairStart: async (p) => {
            if (p.protocol === "adb") return adbStartGate.promise;
            return { pairToken: "atv-tok-rem", protocol: p.protocol, deviceProvidesPin: true };
          },
          pairFinish: async () => ({
            protocol: "atv_remote",
            credentials: { certPem: "C", keyPem: "K", host: "192.168.1.52", remotePort: 6466, pairPort: 6467 },
          }),
          pairCancel: async (p) => {
            cancelled.push(p.pairToken);
          },
        }),
      );

      const s1 = await mgr.start({ ws: "ws", identifier: "192.168.1.52", protocols: ["atv_remote", "adb"] });
      const finishPromise = mgr.finish("ws", s1.pairId, { pin: "A3F19C" });
      await flushMicrotasks();

      timers.fireAll();
      assert.equal(timers.activeCount(), 0);

      adbStartGate.resolve({ pairToken: "atv-tok-adb-late", protocol: "adb", deviceProvidesPin: false });
      await assert.rejects(
        finishPromise,
        (err: unknown) => err instanceof AndroidTvError && err.code === "invalid_pair_id",
      );
      assert.deepEqual(cancelled, ["atv-tok-adb-late"]);
      assert.equal(timers.activeCount(), 0);
      await mgr.close();
    }

    // 2. close() while start() is mid-pairStart cancels the leaked TLS token and rejects future start().
    {
      const startGate = deferred<AndroidTvPairStartResult>();
      const cancelled: string[] = [];
      let startCalls = 0;

      const mgr = new AndroidTvPairingManager(
        stubAndroidTvAdapter({
          pairStart: async () => {
            startCalls++;
            return startGate.promise;
          },
          pairFinish: async () => {
            throw new Error("unused");
          },
          pairCancel: async (p) => {
            cancelled.push(p.pairToken);
          },
        }),
      );

      const startPromise = mgr.start({ ws: "ws", identifier: "192.168.1.55", protocols: ["atv_remote"] });
      await flushMicrotasks();
      assert.equal(startCalls, 1);

      await mgr.close();
      startGate.resolve({ pairToken: "atv-tok-tls-leaked", protocol: "atv_remote", deviceProvidesPin: true });
      await assert.rejects(
        startPromise,
        (err: unknown) => err instanceof AndroidTvError && err.code === "invalid_pair_id",
      );
      assert.deepEqual(cancelled, ["atv-tok-tls-leaked"]);
      assert.equal(timers.activeCount(), 0);

      await assert.rejects(
        mgr.start({ ws: "ws", identifier: "192.168.1.55", protocols: ["atv_remote"] }),
        (err: unknown) => err instanceof AndroidTvError && err.code === "invalid_pair_id",
      );
      assert.equal(startCalls, 1);
    }
  } finally {
    timers.restore();
  }
});

test("AndroidTvPairingManager: concurrent finish() preserves retryable invalid_pin token and serializes same-device start()", async () => {
  const timers = fakeTimers();
  const starts: AndroidTvProtocol[] = [];
  const finishes: Array<{ token: string; pin?: string }> = [];
  const startGate = deferred<AndroidTvPairStartResult>();
  const finish1Gate = deferred<AndroidTvPairFinishResult>();
  const finish2Gate = deferred<AndroidTvPairFinishResult>();

  const mgr = new AndroidTvPairingManager(
    stubAndroidTvAdapter({
      pairStart: async (p) => {
        starts.push(p.protocol);
        if (p.identifier === "192.168.1.60" && starts.length === 1) return startGate.promise;
        return { pairToken: `atv-s-${starts.length}`, protocol: p.protocol, deviceProvidesPin: true };
      },
      pairFinish: async (p) => {
        finishes.push({ token: p.pairToken, ...(p.pin !== undefined ? { pin: p.pin } : {}) });
        if (finishes.length === 1) return finish1Gate.promise;
        return finish2Gate.promise;
      },
      pairCancel: async () => {},
    }),
  );

  try {
    // 1. Concurrent start() on the same device serializes pairStart.
    const sa = mgr.start({ ws: "ws", identifier: "192.168.1.60", protocols: ["atv_remote"] });
    const sb = mgr.start({ ws: "ws", identifier: "192.168.1.60", protocols: ["adb"] });
    await flushMicrotasks();
    assert.deepEqual(starts, ["atv_remote"]);
    startGate.resolve({ pairToken: "atv-s-1", protocol: "atv_remote", deviceProvidesPin: true });
    await Promise.all([sa, sb]);
    assert.deepEqual(starts, ["atv_remote", "adb"]);

    // 2. Concurrent finish() calls: first fails with retryable invalid_pin, second reuses same token cleanly.
    starts.length = 0;
    const s = await mgr.start({ ws: "ws", identifier: "192.168.1.61", protocols: ["atv_remote", "adb"] });
    const f1 = mgr.finish("ws", s.pairId, { pin: "000000" });
    const f2 = mgr.finish("ws", s.pairId, { pin: "A3F19C" });
    await flushMicrotasks();
    assert.deepEqual(starts, ["atv_remote"]);
    assert.deepEqual(finishes, [{ token: "atv-s-1", pin: "000000" }]);

    finish1Gate.reject(new AndroidTvError("invalid_pin", "wrong"));
    await assert.rejects(f1, (err: unknown) => err instanceof AndroidTvError && err.code === "invalid_pin");

    await flushMicrotasks();
    assert.deepEqual(finishes, [
      { token: "atv-s-1", pin: "000000" },
      { token: "atv-s-1", pin: "A3F19C" },
    ], "queued retry must reuse preserved pairToken without calling pairStart again");

    finish2Gate.resolve({
      protocol: "atv_remote",
      model: "Shield TV",
      credentials: { certPem: "C", keyPem: "K", host: "192.168.1.61", remotePort: 6466, pairPort: 6467 },
    });
    const r2 = await f2;
    assert.equal(r2.done, false);
    if (!r2.done) {
      assert.equal(r2.step, 2);
      assert.equal(r2.protocol, "adb");
    }
    assert.deepEqual(starts, ["atv_remote", "adb"]);
  } finally {
    await mgr.close();
    timers.restore();
  }
});

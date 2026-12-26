import assert from "node:assert/strict";
import { test } from "node:test";
import { overview, type OverviewRound } from "../src/api/overview.ts";
import { platform } from "../src/platform/index.ts";
import { Store } from "../src/store/store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const viewer = {
  sub: "s-a",
  email: "a@x",
  name: "a",
  role: "member",
  workspace: "w1",
  device: "d",
  home: false,
};

function makeStation() {
  const store = Store.open(":memory:");
  let now = 1_000_000;
  store.now = () => now;
  const hub: any = { processes: () => [], config: () => ({ dataDir: "/" }) };
  const accounts: any = {
    profilesView: () => [],
    loginsView: () => [],
    apiProviders: () => [],
    machineLogins: () => [],
    decisionModels: () => [],
  };
  const deps = { store, hub, accounts, cloud: { state: null } as any, config: () => ({ connects: [] }) };
  return {
    store,
    hub,
    deps,
    setNow: (t: number) => {
      now = t;
    },
    ask: (round?: OverviewRound) => overview(deps, viewer, "en", round) as Promise<any>,
  };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("keptMemory degrades to null rssMb on groupMemory failure without poisoning cache or causing unhandled rejections", async () => {
  const s = makeStation();
  const original = platform.groupMemory;
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    s.store.listProcesses = () => [{ pgid: 7, runtime: "claude" } as any];
    let calls = 0;
    platform.groupMemory = async () => {
      calls++;
      if (calls === 1) throw new Error("ps spawn failed");
      return new Map([[7, 3072]]);
    };

    // Call 1 fails groupMemory: overview still succeeds with rssMb: null.
    const first = await s.ask();
    assert.equal(first.processes[0].rssMb, null);
    assert.equal(calls, 1);

    // Failure must not poison the 5s cache: Call 2 at same timestamp retries and succeeds.
    const second = await s.ask();
    assert.equal(second.processes[0].rssMb, 3);
    assert.equal(calls, 2);

    // When both groupMemory and wsData fail concurrently, no unhandledRejection may fire.
    s.setNow(1_010_000);
    const memFail = deferred<Map<number, number>>();
    platform.groupMemory = () => memFail.promise;
    const origCounts = s.store.overviewSessionCounts.bind(s.store);
    s.store.overviewSessionCounts = () => null;
    s.hub.waitForSessionCounts = async () => {
      memFail.reject(new Error("ps failed during counts wait"));
      await settle();
      return false;
    };
    await assert.rejects(() => s.ask(), /session counts are not ready/);
    await settle();
    assert.equal(unhandled.length, 0, "failed processesPromise must not emit unhandledRejection");
    s.store.overviewSessionCounts = origCounts;
  } finally {
    process.off("unhandledRejection", onUnhandled);
    platform.groupMemory = original;
    s.store.close();
  }
});

test("keptMemory tracks per-pgids in-flight measurements and prevents stale out-of-order cache overwrites", async () => {
  const s = makeStation();
  const original = platform.groupMemory;
  try {
    let calls7 = 0;
    let calls78 = 0;
    const d1 = deferred<Map<number, number>>();
    const d2 = deferred<Map<number, number>>();
    platform.groupMemory = (pgids: number[]) => {
      const k = pgids.join(",");
      if (k === "7") {
        calls7++;
        return d1.promise;
      }
      if (k === "7,8") {
        calls78++;
        return d2.promise;
      }
      throw new Error(`unexpected pgids ${k}`);
    };

    // Call 1 starts measuring [7].
    s.store.listProcesses = () => [{ pgid: 7, runtime: "claude" } as any];
    const p1 = s.ask();
    await settle();
    assert.equal(calls7, 1);

    // Call 2 starts measuring [7, 8] while [7] is still in flight.
    s.store.listProcesses = () => [{ pgid: 7, runtime: "claude" } as any, { pgid: 8, runtime: "codex" } as any];
    const p2 = s.ask();
    await settle();
    assert.equal(calls78, 1);

    // Call 3 asks for [7] again while d1 is still in flight: must coalesce onto d1.
    s.store.listProcesses = () => [{ pgid: 7, runtime: "claude" } as any];
    const p3 = s.ask();
    await settle();
    assert.equal(calls7, 1, "concurrent [7] request must coalesce with in-flight [7] even after [7,8] started");

    // Newer [7, 8] finishes FIRST, then older [7] finishes SECOND.
    d2.resolve(new Map([[7, 4096], [8, 8192]]));
    const r2 = await p2;
    assert.equal(r2.processes[0].rssMb, 4);
    assert.equal(r2.processes[1].rssMb, 8);

    d1.resolve(new Map([[7, 1024]]));
    const [r1, r3] = await Promise.all([p1, p3]);
    assert.equal(r1.processes[0].rssMb, 1);
    assert.equal(r3.processes[0].rssMb, 1);

    // Older [7] must NOT have overwritten kept [7, 8]: a follow-up [7, 8] hits cache.
    s.store.listProcesses = () => [{ pgid: 7, runtime: "claude" } as any, { pgid: 8, runtime: "codex" } as any];
    const r4 = await s.ask();
    assert.equal(calls78, 1, "stale out-of-order [7] completion must not overwrite newer [7,8] cache entry");
    assert.equal(r4.processes[1].rssMb, 8);
  } finally {
    platform.groupMemory = original;
    s.store.close();
  }
});

test("keptMemory re-measures when store clock moves backward", async () => {
  const s = makeStation();
  const original = platform.groupMemory;
  try {
    s.store.listProcesses = () => [{ pgid: 7, runtime: "claude" } as any];
    let calls = 0;
    platform.groupMemory = async () => {
      calls++;
      return new Map([[7, calls * 1024]]);
    };
    const r1 = await s.ask();
    assert.equal(r1.processes[0].rssMb, 1);
    assert.equal(calls, 1);

    // Step clock backward by 1s: must not remain pinned to old measurement.
    s.setNow(999_000);
    const r2 = await s.ask();
    assert.equal(calls, 2, "backward clock jump must bypass stale keptMemory entry");
    assert.equal(r2.processes[0].rssMb, 2);
  } finally {
    platform.groupMemory = original;
    s.store.close();
  }
});

test("roundCached evicts rejected async entries so later viewers in the same OverviewRound recover", async () => {
  const s = makeStation();
  try {
    const round: OverviewRound = new Map();
    const origCounts = s.store.overviewSessionCounts.bind(s.store);
    let ready = false;
    s.store.overviewSessionCounts = (v, ids) => (ready ? origCounts(v, ids) : null);
    s.hub.waitForSessionCounts = async () => false;

    await assert.rejects(() => s.ask(round), /session counts are not ready/);

    ready = true;
    const recovered = await s.ask(round);
    assert.equal(recovered.counts.sessions, 0);
  } finally {
    s.store.close();
  }
});

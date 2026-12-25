// How busy a rig's machine is, said beside how the rig is (rig/module.ts `RigDeps.load`): in its answer to
// `rig.describe` and in `rig.hello` / `rig.changed`, so the stations that hear it can show it to their members with the
// rig (rigs/module.ts `heardLoad`: `GET /rigs`, the `rigs` event). Not measured, or not an object: nothing is said of it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { PeerBus } from "../src/mesh/bus.ts";
import { Rig } from "../src/rig/module.ts";
import { heardLoad } from "../src/rigs/module.ts";
import type { Json } from "../src/store/store.ts";

const RIG = "aa".repeat(32);
const STATION = "bb".repeat(32);

const LOAD = {
  os: "linux", arch: "x64", cpus: 8, cpuModel: "Example CPU", cpuBusy: { share: 0.25, seconds: 60 }, loadAvg: [2, 1.5, 1],
  memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 4 * 1024 ** 3 }, disk: { path: "/data", totalBytes: 500 * 1024 ** 3, freeBytes: 100 * 1024 ** 3 },
  gpus: null, running: { remoteTasks: 1, jobs: 0, services: 0, turns: 0 }, relay: null, checkedAt: 1000,
};

/// The rig's cloud.json in memory: a rig of `pat` in workspace "ws", with one station.
const cloudOf = (): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "ws", workspace_name: "ws", name: "", station: RIG, peers: [{ id: STATION }], revocations: [], rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: "genesis" } },
    lock: null,
    peersCurrent: true,
    listeners: new Set(),
    relays: () => [],
  });

/// What is due in this process is done (promises chained on what is already settled), nothing more: no clock.
const drained = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/// A rig on a fresh directory whose machine says `load` (none: not measured), on the mesh: what it told the station.
function rigWith(load?: () => Promise<Json | null>) {
  const dir = mkdtempSync(join(tmpdir(), "rig-load-"));
  const bus = new PeerBus({ sleep: () => new Promise<void>(() => {}) });
  const told: Json[] = [];
  const cloud = cloudOf();
  const rig = new Rig({ data: dir, cloud, bus, busy: () => false, stop: () => {}, running: () => [], ...(load !== undefined ? { load } : {}) });
  return {
    rig, told, cloud,
    ask: (request: Json) => bus.handle("ws", STATION, request),
    attach: () =>
      bus.attach(Object.assign(async (_to: string, _ws: string | null, request: Json) => {
        told.push(request);
        return { ok: true };
      }, {}) as any),
    close: async () => {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a rig whose machine is measured says how busy it is beside how it is, asked and as it tells", async () => {
  let asked = 0;
  const r = rigWith(async () => (asked++, LOAD));
  try {
    const described = await r.ask({ method: "rig.describe", workspace: "ws" });
    assert.deepEqual(described.load, LOAD);
    assert.equal(typeof described.boot, "string");
    assert.equal(described.rig.open, false, "how the rig is, as before");
    r.attach();
    await drained();
    assert.deepEqual(r.told.map((t) => [t.method, t.workspace, t.load, typeof t.rev]), [["rig.hello", "ws", LOAD, "number"]]);
    assert.equal(asked, 2, "measured for each, never on a timer");
  } finally {
    await r.close();
  }
});

test("a rig whose machine is not measured, or measured as nothing an object, says nothing of it", async () => {
  for (const load of [undefined, async () => null, async () => [1, 2] as Json, async () => "busy" as Json, async () => { throw new Error("no sample"); }]) {
    const r = rigWith(load);
    try {
      const described = await r.ask({ method: "rig.describe", workspace: "ws" });
      assert.equal("load" in described, false, `describe: ${String(load)}`);
      assert.equal(typeof described.boot, "string");
      r.attach();
      await drained();
      assert.equal(r.told.length, 1, `told once: ${String(load)}`);
      assert.equal(r.told[0]!.method, "rig.hello");
      assert.equal("load" in r.told[0]!, false, `hello: ${String(load)}`);
    } finally {
      await r.close();
    }
  }
});

test("a rig of no workspace answers `rig.describe` with nothing of its load", async () => {
  const r = rigWith(async () => LOAD);
  try {
    // (not a rig there: refused, or `{}` as `described` says it; never a load alone)
    r.rig.described = () => ({});
    const answered = await r.ask({ method: "rig.describe", workspace: "ws" }).catch(() => ({}));
    assert.deepEqual(answered, {});
  } finally {
    await r.close();
  }
});

test("a rig stopped while its load is measured tells nothing", async () => {
  const measured = Promise.withResolvers<Json | null>();
  const r = rigWith(() => measured.promise);
  r.attach();
  await drained();
  await r.close();
  measured.resolve(LOAD);
  await drained();
  assert.deepEqual(r.told, []);
});

test("a station taken out of the workspace while the rig's load is measured is not told", async () => {
  const measured = Promise.withResolvers<Json | null>();
  const r = rigWith(() => measured.promise);
  try {
    r.attach();
    await drained();
    r.cloud.state.peers = [];
    measured.resolve(LOAD);
    await drained();
    assert.deepEqual(r.told, []);
  } finally {
    await r.close();
  }
});

test("the stations show what a rig last said of its load: an object it said, none otherwise", () => {
  assert.deepEqual(heardLoad({ load: LOAD }), LOAD);
  assert.equal(heardLoad(undefined), undefined);
  assert.equal(heardLoad({}), undefined);
  assert.equal(heardLoad({ load: null }), undefined);
  assert.equal(heardLoad({ load: [LOAD] }), undefined);
  assert.equal(heardLoad({ load: "busy" }), undefined);
});

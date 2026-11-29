import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test from "node:test";
import {
  LOOP_LAG_RESOLUTION_MS,
  computeMeshReachable,
  healthOf,
  loopLagFromHistogram,
  pickProbeTargets,
  workingOf,
  type Health,
} from "../src/ops/health.ts";

test("LOOP_LAG_RESOLUTION_MS is fine enough to observe sub-50ms p99", () => {
  assert.equal(LOOP_LAG_RESOLUTION_MS, 10);
});

test("loopLagFromHistogram handles empty, negative, and populated histograms", () => {
  const empty = loopLagFromHistogram({ count: 0, max: Number.MIN_SAFE_INTEGER, percentile: () => 0 }, 10_000);
  assert.deepEqual(empty, { p50Ms: 0, p99Ms: 0, maxMs: 0, samples: 0, windowMs: 10_000 });

  const populated = loopLagFromHistogram(
    {
      count: 200,
      max: 42_400_000,
      percentile: (p) => (p === 50 ? 4_600_000 : p === 99 ? 18_200_000 : 0),
    },
    10_012,
  );
  assert.deepEqual(populated, { p50Ms: 5, p99Ms: 18, maxMs: 42, samples: 200, windowMs: 10_012 });

  // Sanity check against real Node monitorEventLoopDelay
  const real = monitorEventLoopDelay({ resolution: LOOP_LAG_RESOLUTION_MS });
  real.enable();
  const snap = loopLagFromHistogram(real, 100);
  real.disable();
  assert.ok(snap.p50Ms >= 0 && snap.p99Ms >= snap.p50Ms && snap.maxMs >= snap.p99Ms);
  assert.equal(snap.windowMs, 100);
});

test("computeMeshReachable breaks presenceOnline false-green blind spots", () => {
  assert.equal(computeMeshReachable({ front: "ok", frontAttached: true, relayConflict: false, peerProbe: null }), true);
  assert.equal(computeMeshReachable({ front: "reconnecting", frontAttached: true, relayConflict: false, peerProbe: null }), false);
  assert.equal(computeMeshReachable({ front: "ok", frontAttached: false, relayConflict: false, peerProbe: null }), false);
  assert.equal(computeMeshReachable({ front: "ok", frontAttached: true, relayConflict: true, peerProbe: null }), false);
  assert.equal(
    computeMeshReachable({
      front: "ok",
      frontAttached: true,
      relayConflict: false,
      peerProbe: { ok: false, checkedAt: 1000, peer: "peer-1", error: "peer describe timed out" },
    }),
    false,
  );
  assert.equal(
    computeMeshReachable({
      front: "ok",
      frontAttached: true,
      relayConflict: false,
      peerProbe: { ok: true, checkedAt: 1000, peer: "peer-1", rttMs: 14 },
    }),
    true,
  );
});

test("pickProbeTargets excludes self, deduplicates, and rotates deterministically", () => {
  const candidates = [
    { id: "self-id", workspace: "ws-1" },
    { id: "peer-a", workspace: "ws-1" },
    { id: "peer-a", workspace: "ws-2" },
    { id: "peer-b", workspace: "ws-1" },
    { id: "peer-c", workspace: "ws-1" },
  ];
  assert.deepEqual(pickProbeTargets(candidates, "self-id", 0, 2), [
    { id: "peer-a", workspace: "ws-1" },
    { id: "peer-b", workspace: "ws-1" },
  ]);
  assert.deepEqual(pickProbeTargets(candidates, "self-id", 2, 2), [
    { id: "peer-c", workspace: "ws-1" },
    { id: "peer-a", workspace: "ws-1" },
  ]);
  assert.deepEqual(pickProbeTargets([{ id: "self-id", workspace: "ws-1" }], "self-id", 0, 2), []);
});

test("healthOf round-trips loopLag and peerProbe while staying backward-compatible", () => {
  const full: Health = {
    pid: 1234,
    updatedAt: 50_000,
    heldMaxMs: 19,
    front: "ok",
    presenceOnline: true,
    frontAttached: true,
    meshReachable: true,
    loopLag: { p50Ms: 2, p99Ms: 14, maxMs: 19, samples: 100, windowMs: 10_000 },
    peerProbe: { ok: true, checkedAt: 49_500, peer: "station-b", rttMs: 23 },
    openFds: 80,
    rssBytes: 64 * 1024 * 1024,
  };
  assert.deepEqual(healthOf(JSON.parse(JSON.stringify(full))), full);

  const legacy = {
    pid: 1234,
    updatedAt: 50_000,
    heldMaxMs: 5,
    front: "direct",
    presenceOnline: true,
  };
  assert.deepEqual(healthOf(legacy), legacy);
});

test("workingOf marks front detached or meshReachable=false as front even when presenceOnline is true", () => {
  const base: Health = {
    pid: 10,
    updatedAt: 10_000,
    heldMaxMs: 3,
    front: "ok",
    presenceOnline: true,
    frontAttached: true,
    meshReachable: true,
  };
  assert.deepEqual(workingOf({ running: true, health: base, healthAlive: true, online: true, now: 15_000 }), { is: "normal" });
  assert.deepEqual(
    workingOf({ running: true, health: { ...base, frontAttached: false, meshReachable: false }, healthAlive: true, online: true, now: 15_000 }),
    { is: "front" },
  );
  assert.deepEqual(
    workingOf({
      running: true,
      health: {
        ...base,
        meshReachable: false,
        peerProbe: { ok: false, checkedAt: 12_000, peer: "peer-a", error: "dial failed" },
      },
      healthAlive: true,
      online: true,
      now: 15_000,
    }),
    { is: "front" },
  );
  assert.deepEqual(
    workingOf({
      running: true,
      health: { ...base, relayConflict: true, meshReachable: false },
      healthAlive: true,
      online: true,
      now: 15_000,
    }),
    { is: "conflict" },
  );
});

// Kept level through a hub (src/mesh/hub-sync.ts) against the mock hub (test/mock-hub.ts): a station connected before
// its roster is current reads the hub's state once it is (and says its workspaces to the hub again), and two stations'
// memories written at once come to one through the hub's compare-and-set, merged by MemorySync's own 3-way merge with
// no retry's backoff waited.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Clock, Duration, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { HubClient, HubError } from "../src/mesh/hub-client.ts";
import { HUB_PEER } from "../src/mesh/hub-protocol.ts";
import { HubMirror, HubSyncBridge, hubWorkspaces } from "../src/mesh/hub-sync.ts";
import { personChainsOf } from "../src/mesh/serve.ts";
import { StationMarks } from "../src/mesh/station-marks.ts";
import { Ways, setRelays } from "../src/mesh/ways.ts";
import { MemorySync, RETRY_MS } from "../src/share/memory.ts";
import { MockHub, manualTimers, settle } from "./mock-hub.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const OURS = ["https://app.still.fail"];
const A = "a".repeat(64);
const B = "b".repeat(64);

function roster(id: string, name: string) {
  return JSON.stringify({ type: "state", workspace: WS, workspace_name: "Team", name, origin: OURS[0], relay_url: OURS[0], relay_urls: OURS, peers: [{ id: A, name: "a" }, { id: B, name: "b" }], revocations: [] });
}

function station(hub: MockHub, id: string, current: boolean) {
  const data = mkdtempSync(join(tmpdir(), "hub-sync-"));
  writeState(data, { origin: OURS[0]!, station: id, workspace: WS, workspace_name: "Team", name: id.slice(0, 1), relay_url: OURS[0]!, relay_urls: OURS, grant_keys: { keys: [] }, peers: [], revocations: [] });
  const cloud = new Cloud(data, false);
  if (current) applyState(cloud, roster(id, id.slice(0, 1)));
  else cloud.peersCurrent = false;
  const ways = new Ways(cloud, join(data, "mesh", "ways.json"));
  const marks = new StationMarks(cloud, join(data, "mesh", "station-marks.json"));
  const timers = manualTimers();
  const client = new HubClient({ url: "ws://127.0.0.1/v1/hub/ws", station: id, workspaces: () => hubWorkspaces(cloud), cursorPath: null, dial: hub.dial, after: timers.after });
  const bridge = new HubSyncBridge(client, { cloud, chains: personChainsOf(cloud), ways, marks, after: timers.after, describe: async () => ({ name: id.slice(0, 1) }) });
  return { id, data, cloud, ways, marks, client, bridge };
}

test("a station connected before its roster is current reads the hub once it is, and is heard in its workspace", async () => {
  const hub = new MockHub();
  const a = station(hub, A, true);
  const b = station(hub, B, false);
  for (const s of [a, b]) {
    s.bridge.start();
    s.client.start();
  }
  await settle(hub);
  assert.equal(b.client.connected(), true);
  assert.deepEqual(hub.workspacesOf(B), [], "said no workspace: its roster not current");
  assert.equal(b.bridge.mirror.knows(WS), false);
  const record = setRelays(a.ways, WS, ["https://relay.example.test"], "test");
  await settle(hub);
  assert.equal(b.ways.record(WS), null, "not heard in the workspace yet");

  // Its roster comes: it says its workspace to the hub (a later epoch) and reads what the hub keeps of it.
  const epoch = b.client.epoch;
  applyState(b.cloud, roster(B, "b"));
  await settle(hub);
  assert.equal(b.client.epoch, epoch + 1);
  assert.deepEqual(hub.workspacesOf(B), [WS]);
  assert.equal(b.bridge.mirror.knows(WS), true);
  assert.deepEqual(b.ways.record(WS), record, "brought level with what the hub keeps");
  // From now on it hears the workspace's changes as they come.
  const mark = a.marks.change({ name: "renamed" }, { name: "a", emoji: "", icon: "" });
  await settle(hub);
  assert.deepEqual(b.marks.record(A), mark);
  // And what it changes reaches the other.
  const again = setRelays(b.ways, WS, ["https://relay2.example.test"], "test");
  await settle(hub);
  assert.deepEqual(a.ways.record(WS), again);
  for (const s of [a, b]) {
    s.bridge.stop();
    s.client.stop();
    await s.ways.written();
    await s.marks.written();
    rmSync(s.data, { recursive: true, force: true });
  }
});

/// A TestClock never moved, that says each wait begun on it.
function stillClock() {
  const scope = Effect.runSync(Scope.make());
  const clockTest = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const begun: number[] = [];
  const clock: Clock.Clock = { ...clockTest, sleep: (d) => Effect.suspend(() => (begun.push(Duration.toMillis(d)), clockTest.sleep(d))) };
  return { clock, begun, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

test("two stations' memories written at once come to one through the hub: the one that lost the compare-and-set merges and writes again", async () => {
  const hub = new MockHub();
  const time = stillClock();
  const names: Record<string, string> = { [A]: "ccvm", [B]: "Studio" };
  const peers = [{ id: A, name: "ccvm" }, { id: B, name: "Studio" }];
  // The first memory.put of each held until both are on their way: both over the same version of the hub's.
  let held = 0;
  let open!: () => void;
  const both = new Promise<void>((r) => (open = r));
  const made = [A, B].map((id) => {
    const data = mkdtempSync(join(tmpdir(), "hub-memory-"));
    const home = join(data, "agent");
    mkdirSync(join(home, "skills"), { recursive: true });
    const cloud = Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station: id, name: names[id], workspace: WS, workspace_name: "w", peers, revocations: [], joined: [] } as any;
      },
      listen() {
        return () => {};
      },
    })) as Cloud;
    const timers = manualTimers();
    const client = new HubClient({ url: "ws://127.0.0.1/v1/hub/ws", station: id, workspaces: () => [WS], cursorPath: null, dial: hub.dial, after: timers.after });
    const mirror = new HubMirror(client, () => WS);
    client.onStateEvent((e) => mirror.event(e));
    const asked: string[] = [];
    const sync = new MemorySync({
      data, cloud, agentHome: () => home, clock: time.clock, watch: () => ({ close() {}, on() {} }),
      ask: async (to, ws, request) => {
        asked.push(`${to}:${request?.method}`);
        if (request?.method === "memory.put" && held < 2) {
          if (++held === 2) open();
          await both;
        }
        return mirror.call(to, ws, request);
      },
    });
    return { id, data, home, client, mirror, sync, asked };
  });
  const [a, b] = made as [typeof made[0], typeof made[0]];
  const read = (s: typeof a) => (existsSync(join(s.home, "MEMORY.md")) ? readFileSync(join(s.home, "MEMORY.md"), "utf8") : null);
  try {
    for (const s of made) s.client.start();
    await settle(hub);
    for (const s of made) await s.mirror.load(WS);
    writeFileSync(join(a.home, "MEMORY.md"), "# 全局记忆\n\n- /tmp 各会话共用。\n- ccvm 盘小，不编译。\n");
    writeFileSync(join(b.home, "MEMORY.md"), "# 全局记忆\n\n- /tmp 各会话共用。\n- UI 改动先出图。\n");
    // Both set going at once: each writes MEMORY.md over the version it has of the hub's (none), one of them first.
    for (const s of made) {
      s.sync.useHub(s.mirror);
      s.sync.start();
    }
    let rounds = 0;
    for (; rounds < 200; rounds++) {
      await settle(hub);
      await Promise.all(made.map((s) => s.sync.written()));
      const x = read(a);
      if (x !== null && x === read(b) && /UI 改动先出图/.test(x) && /ccvm 盘小/.test(x) && hub.idle()) break;
    }
    const merged = read(a);
    assert.equal(merged, read(b), `level after ${rounds} rounds`);
    assert.match(merged!, /^- \/tmp 各会话共用。$/m);
    assert.match(merged!, /ccvm 盘小，不编译。$/m);
    assert.match(merged!, /UI 改动先出图。$/m);
    assert.equal(merged!.match(/全局记忆/g)!.length, 1);
    assert.equal(hub.frames("out", "state.put.err"), 1, "one lost the compare-and-set, once");
    assert.ok(!time.begun.includes(RETRY_MS), `no retry's backoff waited: ${time.begun.join(", ")}`);
    for (const s of made) assert.ok(s.asked.every((x) => x.startsWith(`${HUB_PEER}:`)), "asked the hub alone");
    assert.equal(hub.value(WS, "memory", "MEMORY.md")?.rec?.hash !== undefined, true);
  } finally {
    for (const s of made) {
      await s.sync.stop();
      s.client.stop();
      rmSync(s.data, { recursive: true, force: true });
    }
    await time.close();
  }
});

test("HubMirror head advances only from state.sync so a missed state.event is healed on reconnect", async () => {
  const hub = new MockHub();
  const a = station(hub, A, true);
  const b = station(hub, B, true);
  for (const s of [a, b]) {
    s.bridge.start();
    s.client.start();
  }
  await settle(hub);
  const headAfterLoad = b.bridge.mirror.head(WS);
  // Write k2 silently (simulating a Hub<->NATS disconnect that skipped event delivery to B), then write k3 normally.
  const seq2 = hub.writeSilent(WS, "memory", "k2", { v: 2 }, A, B);
  const seq3 = hub.writeSilent(WS, "memory", "k3", { v: 3 }, A);
  await settle(hub);
  assert.ok(seq3 > seq2);
  assert.equal(b.bridge.mirror.get(WS, "memory", "k3")?.value?.v, 3, "B heard k3 via state.event");
  assert.equal(b.bridge.mirror.get(WS, "memory", "k2"), null, "B missed k2 during gap");
  assert.equal(b.bridge.mirror.head(WS), headAfterLoad, "head did NOT advance on state.event");
  // Reconnect triggers state.sync(afterSeq = headAfterLoad) and heals k2!
  b.client.reconnect();
  await settle(hub);
  assert.equal(b.bridge.mirror.get(WS, "memory", "k2")?.value?.v, 2, "k2 healed on reconnect state.sync");
  assert.ok(b.bridge.mirror.head(WS) >= seq3, "head advanced after state.sync");
  for (const s of [a, b]) {
    s.bridge.stop();
    s.client.stop();
    await s.ways.written();
    await s.marks.written();
    rmSync(s.data, { recursive: true, force: true });
  }
});

test("HubMirror.put never regresses or wipes newer state on out-of-order completion, cas_mismatch, or non-CAS error", async () => {
  type Deferred = { resolve: (seq: number) => void; reject: (err: unknown) => void };
  const inflight: Deferred[] = [];
  const fakeHub = {
    station: A,
    statePut: () => new Promise<number>((resolve, reject) => {
      inflight.push({ resolve, reject });
    }),
  } as unknown as HubClient;
  const mirror = new HubMirror(fakeHub, () => WS);

  // 1) Late cas_mismatch (currentSeq <= now.seq) must not regress newer state.event; strictly newer currentSeq still advances.
  mirror.take(WS, [{ kind: "memory", key: "MEMORY.md", seq: 1, from: A, value: { v: 1 } }], false);
  const cas1 = mirror.put(WS, "memory", "MEMORY.md", { v: "mine" }, true);
  mirror.event({ type: "state.event", workspace: WS, kind: "memory", key: "MEMORY.md", seq: 5, from: B, value: { v: 5 } });
  inflight.shift()!.reject(new HubError("cas_mismatch", "conflict", { currentSeq: 3, currentValue: { v: 3 } }));
  await assert.rejects(cas1, (e: any) => e instanceof HubError && e.code === "cas_mismatch");
  assert.deepEqual(mirror.get(WS, "memory", "MEMORY.md"), { seq: 5, from: B, value: { v: 5 }, deleted: false }, "late cas_mismatch kept seq=5");

  const casEq = mirror.put(WS, "memory", "MEMORY.md", { v: "mine-eq" }, true);
  mirror.event({ type: "state.event", workspace: WS, kind: "memory", key: "MEMORY.md", seq: 6, from: B, value: { v: 6 } });
  inflight.shift()!.reject(new HubError("cas_mismatch", "conflict", { currentSeq: 6 }));
  await assert.rejects(casEq, (e: any) => e instanceof HubError && e.code === "cas_mismatch");
  assert.deepEqual(mirror.get(WS, "memory", "MEMORY.md"), { seq: 6, from: B, value: { v: 6 }, deleted: false }, "equal-seq cas_mismatch kept event state");

  const casNew = mirror.put(WS, "memory", "MEMORY.md", { v: "mine-new" }, true);
  inflight.shift()!.reject(new HubError("cas_mismatch", "conflict", { currentSeq: 7, currentValue: { v: 7 } }));
  await assert.rejects(casNew, (e: any) => e instanceof HubError && e.code === "cas_mismatch");
  assert.deepEqual(mirror.get(WS, "memory", "MEMORY.md"), { seq: 7, from: "", value: { v: 7 }, deleted: false }, "newer cas_mismatch advanced cache");

  // 2) Non-CAS error after intervening state.event or state.sync must not delete or revert newer state.
  const errNew = mirror.put(WS, "memory", "NEW.md", { v: "mine" });
  mirror.event({ type: "state.event", workspace: WS, kind: "memory", key: "NEW.md", seq: 2, from: B, value: { v: "from-b" } });
  inflight.shift()!.reject(new HubError("timeout", "timed out"));
  await assert.rejects(errNew, /timed out/);
  assert.deepEqual(mirror.get(WS, "memory", "NEW.md"), { seq: 2, from: B, value: { v: "from-b" }, deleted: false }, "non-CAS error kept newer event over empty baseline");

  mirror.take(WS, [{ kind: "memory", key: "KEEP.md", seq: 1, from: A, value: { v: "v1" } }], false);
  const errSync = mirror.put(WS, "memory", "KEEP.md", { v: "mine" });
  mirror.take(WS, [{ kind: "memory", key: "KEEP.md", seq: 4, from: B, value: { v: "synced-4" } }], false);
  inflight.shift()!.reject(new HubError("closed", "disconnected"));
  await assert.rejects(errSync, /disconnected/);
  assert.deepEqual(mirror.get(WS, "memory", "KEEP.md"), { seq: 4, from: B, value: { v: "synced-4" }, deleted: false }, "non-CAS error kept synced seq=4 instead of reverting to seq=1");

  // Concurrent puts failing non-CAS: first does not clobber second; second reverts to confirmed baseline, not failed first.
  mirror.take(WS, [{ kind: "memory", key: "CHAIN.md", seq: 1, from: A, value: { v: "base" } }], false);
  const p1 = mirror.put(WS, "memory", "CHAIN.md", { v: "p1" });
  const p2 = mirror.put(WS, "memory", "CHAIN.md", { v: "p2" });
  inflight.shift()!.reject(new HubError("busy", "busy 1"));
  await assert.rejects(p1, /busy 1/);
  assert.deepEqual(mirror.get(WS, "memory", "CHAIN.md")?.value, { v: "p2" }, "first failure kept newer in-flight put");
  inflight.shift()!.reject(new HubError("busy", "busy 2"));
  await assert.rejects(p2, /busy 2/);
  assert.deepEqual(mirror.get(WS, "memory", "CHAIN.md"), { seq: 1, from: A, value: { v: "base" }, deleted: false }, "second failure reverted to confirmed baseline");

  // Normal non-CAS failures with no intervening update still revert/delete cleanly.
  const errPlainEmpty = mirror.put(WS, "memory", "NONE.md", { v: "tmp" });
  inflight.shift()!.reject(new HubError("busy", "busy"));
  await assert.rejects(errPlainEmpty, /busy/);
  assert.equal(mirror.get(WS, "memory", "NONE.md"), null, "plain failure cleared empty baseline");

  mirror.take(WS, [{ kind: "memory", key: "BASE.md", seq: 1, from: A, value: { v: "base" } }], false);
  const errPlainBase = mirror.put(WS, "memory", "BASE.md", { v: "tmp" });
  inflight.shift()!.reject(new HubError("busy", "busy"));
  await assert.rejects(errPlainBase, /busy/);
  assert.deepEqual(mirror.get(WS, "memory", "BASE.md"), { seq: 1, from: A, value: { v: "base" }, deleted: false }, "plain failure reverted to baseline");

  // 3) Out-of-order state.put.ok: older seq preserves newer event; newer non-CAS seq advances past earlier event.
  const okLate = mirror.put(WS, "memory", "LATE.md", { v: "mine-3" });
  mirror.event({ type: "state.event", workspace: WS, kind: "memory", key: "LATE.md", seq: 5, from: B, value: { v: "event-5" } });
  inflight.shift()!.resolve(3);
  await okLate;
  assert.deepEqual(mirror.get(WS, "memory", "LATE.md"), { seq: 5, from: B, value: { v: "event-5" }, deleted: false }, "late state.put.ok preserved seq=5");

  mirror.take(WS, [{ kind: "ways", key: "record", seq: 1, from: A, value: { v: 1 } }], false);
  const okNewer = mirror.put(WS, "ways", "record", { v: "mine-3" });
  mirror.event({ type: "state.event", workspace: WS, kind: "ways", key: "record", seq: 2, from: B, value: { v: "other-2" } });
  inflight.shift()!.resolve(3);
  await okNewer;
  assert.deepEqual(mirror.get(WS, "ways", "record"), { seq: 3, from: A, value: { v: "mine-3" }, deleted: false }, "higher-seq state.put.ok updated cache past earlier event");
});

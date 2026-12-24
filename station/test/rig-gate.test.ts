// What ended a grant reaches the rig before what needs one is sent there (mesh/rig-gate.ts, rigs/carry.ts `rigFirst`): the
// rig as another station on a mesh in memory, the queue and what brings it the station's own.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { NoLink } from "../src/mesh/bus.ts";
import type { Endpoint } from "../src/mesh/native.ts";
import { HttpRefusal, PeerHttp } from "../src/mesh/peer-http.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, mayHaveRun, peerCall, servePeer } from "../src/mesh/peer.ts";
import { RIG_BRING_MS, RIG_NOT_BROUGHT } from "../src/mesh/rig-gate.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { RigOutbox, carrying, rigFirst } from "../src/rigs/carry.ts";
import type { RigRequests } from "../src/rigs/requests.ts";
import { testClock } from "./hub-fakes.ts";
import { memoryMesh } from "./memory-mesh.ts";

const WS = "ws";
const cloudOf = (station: string, peers: string[], rigs: string[]): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: WS, workspace_name: WS, name: "", station, peers: peers.map((id) => ({ id })), rigs: rigs.map((id) => ({ id, name: "rig-1", owner: "alice" })), revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });

/// A station and a rig. `asked`: what reached the rig, in order. A `rig.revoke` there waits for `hold` first.
async function setup() {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [here, rig] = await Promise.all([bind(), bind()]);
  const asked: string[] = [];
  const state: { hold: Promise<void> | null; heard: () => void } = { hold: null, heard: () => {} };
  const remote: any = {
    handle: async (_ws: string, _peer: string, request: any) => {
      if (request.method === "rig.revoke" && state.hold !== null) {
        state.heard();
        await state.hold;
      }
      asked.push(request.method);
      return { ok: true };
    },
  };
  void (async () => {
    for (;;) {
      const conn = await rig.accept();
      if (!conn) return;
      void servePeer(conn, cloudOf(rig.id(), [here.id()], []), remote).catch(() => {});
    }
  })();
  const cloud = cloudOf(here.id(), [], [rig.id()]);
  const call = peerCall(here, cloud, (id) => ({ id }), undefined, 60_000);
  const clock = testClock();
  const time = new Fibers("rigs", clock.clock);
  const link = { up: true };
  let tries = 0;
  const outbox = new RigOutbox(
    new DatabaseSync(":memory:"),
    (to, request) => (tries++, link.up ? call(to, WS, request) : Promise.reject(new Error("not reached"))),
    (ws, to) => carry.later(ws, to),
  );
  const carry = carrying(outbox, () => ({ undelivered: () => [] }) as unknown as RigRequests, time);
  cloud.rigFirst = rigFirst(outbox, carry, time);
  return {
    here, cloud, call, clock, outbox, carry, asked, state, link, rig: rig.id(), tries: () => tries,
    close: async () => (carry.close(), await time.close(), await Promise.all([here.close(), rig.close()])),
  };
}

const failed = (p: Promise<unknown>): Promise<Error> => p.then(() => assert.fail("it was sent"), (e: Error) => e);

test("with no end of a grant queued a task goes to a rig as it is and nothing more is sent", async () => {
  const s = await setup();
  try {
    await s.call(s.rig, WS, { method: "task.prepare" });
    // (nor by what else waits for it, or an end for the rig in another workspace or for another rig)
    s.link.up = false;
    s.outbox.queue(WS, s.rig, "settings", {});
    s.outbox.queue("ws-2", s.rig, "revoke", {});
    s.outbox.queue(WS, "another", "release", {});
    await s.call(s.rig, WS, { method: "task.start" });
    assert.deepEqual([s.asked, s.tries()], [["task.prepare", "task.start"], 0]);
  } finally {
    await s.close();
  }
});

test("a task asked after a grant ended waits for the rig to be told, and goes after it", async () => {
  const s = await setup();
  let release = () => {};
  s.state.hold = new Promise((resolve) => (release = resolve));
  const heard = new Promise<void>((resolve) => (s.state.heard = resolve));
  try {
    s.outbox.queue(WS, s.rig, "revoke", {});
    void s.outbox.flush(WS, s.rig);
    await heard;
    const task = s.call(s.rig, WS, { method: "task.prepare" });
    // What needs no grant does not wait: it is answered while the revoke is still held there.
    await s.call(s.rig, WS, { method: "task.stop" });
    assert.deepEqual(s.asked, ["task.stop"]);
    release();
    await task;
    assert.deepEqual([s.asked, s.tries()], [["task.stop", "rig.revoke", "task.prepare"], 1]);
  } finally {
    release();
    await s.close();
  }
});

test("a rig that cannot be told is sent nothing, the agent told why, and it goes once the rig was told", async () => {
  const s = await setup();
  s.link.up = false;
  try {
    s.outbox.queue(WS, s.rig, "release", {});
    const error = await failed(s.call(s.rig, WS, { method: "file.put" }));
    assert.ok(error instanceof NoLink);
    assert.deepEqual([error.message, mayHaveRun(error), s.asked], [RIG_NOT_BROUGHT, false, []]);
    // Its retry stays armed; asked again before that, it is brought at once.
    assert.equal(s.carry.armed(), 1);
    s.link.up = true;
    await s.call(s.rig, WS, { method: "file.put" });
    assert.deepEqual([s.asked, s.carry.armed()], [["rig.release", "file.put"], 0]);
  } finally {
    await s.close();
  }
});

test("a rig that takes too long to be told is sent nothing", async () => {
  const s = await setup();
  let release = () => {};
  s.state.hold = new Promise((resolve) => (release = resolve));
  const heard = new Promise<void>((resolve) => (s.state.heard = resolve));
  try {
    s.outbox.queue(WS, s.rig, "revoke", {});
    const task = failed(s.call(s.rig, WS, { method: "vault.run" }));
    await heard;
    await s.clock.begun(1);
    await s.clock.adjust(RIG_BRING_MS);
    assert.equal((await task).message, RIG_NOT_BROUGHT);
    assert.deepEqual(s.asked, []);
  } finally {
    release();
    await s.close();
  }
});

test("a device's or a port's connection to a rig waits the same way", async () => {
  const s = await setup();
  let dials = 0;
  const counted = new Proxy(s.here, {
    get(e, prop) {
      if (prop === "connect") return async () => (dials++, Promise.reject(new Error("dialed")));
      const v = (e as any)[prop];
      return typeof v === "function" ? v.bind(e) : v;
    },
  }) as Endpoint;
  const http = new PeerHttp(counted, s.cloud, (id) => ({ id }));
  s.link.up = false;
  try {
    s.outbox.queue(WS, s.rig, "revoke", {});
    for (const ask of [() => http.tunnel(s.rig, 80), () => http.tunnelDevice(s.rig, "d1", "s1")]) {
      const error = await failed(ask());
      assert.ok(error instanceof HttpRefusal);
      assert.deepEqual([error.status, error.message, dials], [503, RIG_NOT_BROUGHT, 0]);
    }
    s.link.up = true;
    assert.match((await failed(http.tunnel(s.rig, 80))).message, /dialed/);
    assert.deepEqual([s.asked, dials], [["rig.revoke"], 1]);
  } finally {
    http.close();
    await s.close();
  }
});

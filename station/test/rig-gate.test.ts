// What ended a grant reaches the rig before what needs one is sent there (mesh/rig-gate.ts, rigs/carry.ts `rigFirst`): the
// rig as another station on a mesh in memory, the queue and what brings it the station's own.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { NoLink } from "../src/mesh/bus.ts";
import type { Connection, Endpoint, Stream } from "../src/mesh/native.ts";
import { HttpRefusal, PEER_HTTP_ALPN, PeerHttp } from "../src/mesh/peer-http.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, mayHaveRun, peerCall, servePeer } from "../src/mesh/peer.ts";
import { RIG_BRING_MS, RIG_NOT_BROUGHT } from "../src/mesh/rig-gate.ts";
import { Reader } from "../src/mesh/serve.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { RigOutbox, carrying, rigFirst } from "../src/rigs/carry.ts";
import type { RigRequests } from "../src/rigs/requests.ts";
import { given, testClock } from "./hub-fakes.ts";
import { memoryMesh } from "./memory-mesh.ts";

const WS = "ws";
const cloudOf = (station: string, peers: string[], rigs: string[]): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: WS, workspace_name: WS, name: "", station, peers: peers.map((id) => ({ id })), rigs: rigs.map((id) => ({ id, name: "rig-1", owner: "alice" })), revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });

/// `e`, its calls as `with_` has them where it does.
const proxied = <T extends object>(e: T, with_: Record<string, unknown>): T =>
  new Proxy(e, {
    get(on, prop) {
      if (typeof prop === "string" && prop in with_) return with_[prop];
      const v = (on as any)[prop];
      return typeof v === "function" ? v.bind(on) : v;
    },
  });

function watched(e: Endpoint, streams: { writes: number }[], dial: { opened: (() => void) | null }): Endpoint {
  const stream = (s: Stream): Stream => {
    const seen = { writes: 0 };
    streams.push(seen);
    return proxied(s, { write: (b: Buffer) => (seen.writes++, s.write(b)) });
  };
  const conn = (c: Connection): Connection =>
    proxied(c, {
      openBi: async () => {
        const s = stream(await c.openBi());
        const opened = dial.opened;
        dial.opened = null;
        opened?.();
        return s;
      },
    });
  return proxied(e, { connect: async (...to: Parameters<Endpoint["connect"]>) => conn(await e.connect(...to)) });
}

/// A station and a rig. `asked`: what reached the rig, in order. A `rig.revoke` there waits for `hold` first.
async function setup() {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_HTTP_ALPN, PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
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
      if (conn.alpn().equals(PEER_HTTP_ALPN)) {
        // (a port there: the line that came is written down, and refused)
        void (async () => {
          for (let s = await conn.acceptBi(); s !== null; s = await conn.acceptBi()) {
            const line = await new Reader(s, 65_536).line().catch(() => null);
            if (line != null) {
              asked.push(`port ${line.port}`);
              await s.write(Buffer.from('{"status":404}\nno such port'));
            }
            await s.finish();
          }
        })();
        continue;
      }
      void servePeer(conn, cloudOf(rig.id(), [here.id()], []), remote).catch(() => {});
    }
  })();
  const cloud = cloudOf(here.id(), [], [rig.id()]);
  // The streams opened from here, in order, with how often each was written on. `opened` runs as the first one comes.
  const streams: { writes: number }[] = [];
  const dial: { opened: (() => void) | null } = { opened: null };
  const ours = watched(here, streams, dial);
  const call = peerCall(ours, cloud, (id) => ({ id }), undefined, 60_000);
  const clock = testClock();
  const time = new Fibers("rigs", clock.clock);
  const link: { up: boolean; first: Promise<unknown> | null } = { up: true, first: null };
  let tries = 0;
  const outbox = new RigOutbox(
    new DatabaseSync(":memory:"),
    (to, request) => {
      tries++;
      const first = link.first;
      link.first = null;
      return first ?? (link.up ? call(to, WS, request) : Promise.reject(new Error("not reached")));
    },
    (ws, to) => carry.later(ws, to),
  );
  const carry = carrying(outbox, () => ({ undelivered: () => [] }) as unknown as RigRequests, time);
  cloud.rigFirst = rigFirst(outbox, carry, time);
  return {
    here: ours, streams, dial, cloud, call, clock, outbox, carry, asked, state, link, rig: rig.id(), tries: () => tries,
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
  const counted = proxied(s.here, { connect: async () => (dials++, Promise.reject(new Error("dialed"))) });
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

test("a grant ended while a task's stream was opened: nothing of the task is written before the rig was told", async () => {
  const s = await setup();
  try {
    s.dial.opened = () => s.outbox.queue(WS, s.rig, "revoke", {});
    await s.call(s.rig, WS, { method: "task.prepare" });
    assert.deepEqual([s.asked, s.streams[0]], [["rig.revoke", "task.prepare"], { writes: 0 }]);
    // Not brought: refused with why, and nothing written either.
    s.link.up = false;
    const before = s.streams.length;
    s.dial.opened = () => s.outbox.queue(WS, s.rig, "release", {});
    const error = await failed(s.call(s.rig, WS, { method: "task.start" }));
    assert.deepEqual([error.message, mayHaveRun(error)], [RIG_NOT_BROUGHT, false]);
    assert.deepEqual([s.asked, s.streams.slice(before)], [["rig.revoke", "task.prepare"], [{ writes: 0 }]]);
  } finally {
    await s.close();
  }
});

test("a grant ended again as a task waits gives it no more time: its waits share one limit", async () => {
  const s = await setup();
  const releases: (() => void)[] = [];
  // The next `rig.revoke` is held at the rig until its release; resolves once it is there.
  const held = () => {
    s.state.hold = new Promise((resolve) => releases.push(resolve));
    return new Promise<void>((resolve) => (s.state.heard = resolve));
  };
  try {
    const first = held();
    s.outbox.queue(WS, s.rig, "revoke", {});
    const task = failed(s.call(s.rig, WS, { method: "task.prepare" }));
    await first;
    await s.clock.begun(1);
    await s.clock.adjust(RIG_BRING_MS - 1_000);
    const second = held();
    const asked = s.clock.asked();
    const before = s.streams.length;
    s.dial.opened = () => s.outbox.queue(WS, s.rig, "revoke", {});
    releases[0]!();
    await second;
    await s.clock.begun(asked + 1);
    await s.clock.adjust(1_000);
    assert.equal((await given(task, "it was given a whole wait anew")).message, RIG_NOT_BROUGHT);
    assert.deepEqual([s.asked, s.streams[before]], [["rig.revoke"], { writes: 0 }]);
  } finally {
    for (const release of releases) release();
    await s.close();
  }
});

test("a grant ended while a port's or a device's stream was opened: nothing of it is written before the rig was told", async () => {
  const s = await setup();
  const http = new PeerHttp(s.here, s.cloud, (id) => ({ id }));
  try {
    s.dial.opened = () => s.outbox.queue(WS, s.rig, "revoke", {});
    // (it got there: the refusal is the port's own)
    assert.equal((await failed(http.tunnel(s.rig, 80))).message, "no such port");
    assert.deepEqual([s.asked, s.streams[0]], [["rig.revoke", "port 80"], { writes: 0 }]);
    s.link.up = false;
    const before = s.streams.length;
    s.dial.opened = () => s.outbox.queue(WS, s.rig, "revoke", {});
    const error = await failed(http.tunnelDevice(s.rig, "d1", "s1"));
    assert.ok(error instanceof HttpRefusal);
    assert.deepEqual([error.status, error.message, s.asked.length, s.streams.slice(before)], [503, RIG_NOT_BROUGHT, 2, [{ writes: 0 }]]);
  } finally {
    http.close();
    await s.close();
  }
});

test("a task that waits on a try begun before it is not refused by that one's failure: another is made for it", async () => {
  const s = await setup();
  let fail = (_: Error) => {};
  s.link.first = new Promise((_, reject) => (fail = reject));
  // The task has joined the try once the queue is asked whether one is under way.
  const flush = s.outbox.flush.bind(s.outbox);
  try {
    s.outbox.queue(WS, s.rig, "revoke", {});
    void s.outbox.flush(WS, s.rig);
    const joined = new Promise<void>((resolve) => {
      s.outbox.flush = (ws, rig) => (resolve(), flush(ws, rig));
    });
    const task = s.call(s.rig, WS, { method: "task.prepare" });
    await Promise.race([joined, task]);
    assert.equal(s.tries(), 1);
    fail(new Error("not reached"));
    await task;
    assert.deepEqual([s.asked, s.tries()], [["rig.revoke", "task.prepare"], 2]);
  } finally {
    await s.close();
  }
});

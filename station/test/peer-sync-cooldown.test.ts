// A station whose dial timed out is not dialed again for a background sync (`isBackgroundSyncMethod`) for
// SYNC_OFFLINE_COOLDOWN_MS: each sync on its own timer, each workspace on its own, dialed it anew the moment the last
// dial gave up. Requests people or tasks wait on still dial, and anything connecting, either way, ends the cooldown
// (Pion host_mesh `peer_sync_cooldown_test.pion` says the same).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mock, test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { wall } from "../src/ops/fibers.ts";
import { NOT_CONNECTED, PEER_ALPN, PEER_BYTES_ALPN, SYNC_OFFLINE_COOLDOWN_MS, isBackgroundSyncMethod, peerCall, servePeer } from "../src/mesh/peer.ts";
import type { Connection, Endpoint } from "../src/mesh/native.ts";
import { NoLink, REUSE_ONLY } from "../src/mesh/bus.ts";
import { given, settle } from "./hub-fakes.ts";
import { memoryMesh } from "./memory-mesh.ts";

const cloudOf = (station: string, peers: string[]): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "ws", workspace_name: "ws", name: "", station, peers: peers.map((id) => ({ id })), revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });

const settled = <T>(p: Promise<T>) => p.then((v) => ({ v }), (e: Error) => ({ e }));
/// Whether a request reached the other station: answered, or refused there (the syncs' own handlers answer it, with
/// none of their stores here), never failed as not connected.
const reached = async (p: Promise<unknown>, what: string) => {
  const r = await given(settled(p), what);
  assert.ok(!("e" in r) || !(r.e instanceof NoLink), `${what}: reached, not ${"e" in r ? r.e.message : ""}`);
};

/// Two stations, the asking one's dials hanging until given up while `dial.hang`, refused at once while `dial.refuse`;
/// the asker's clock `clock.now` (`wall.now`).
async function setup(t: { after: (f: () => void | Promise<void>) => void }) {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [source, target] = await Promise.all([bind(), bind()]);
  const asked: string[] = [];
  const remote: any = { handle: async (_ws: string, _peer: string, request: any) => (asked.push(request.method), { ok: request.method }) };
  void (async () => {
    for (;;) {
      const conn = await target.accept();
      if (!conn) return;
      void servePeer(conn, cloudOf(target.id(), [source.id()]), remote).catch(() => {});
    }
  })();
  const dial = { hang: true, refuse: false, count: 0 };
  const proxied = new Proxy(source, {
    get(e, prop) {
      if (prop === "connect") return (addr: unknown, offered: unknown, more: unknown, gaveUp?: Promise<void>) => {
        dial.count++;
        if (dial.refuse) return Promise.reject(new Error("connection refused"));
        if (!dial.hang) return (e.connect as (...a: unknown[]) => Promise<Connection>)(addr, offered, more);
        return new Promise<Connection>((_, reject) => void gaveUp?.then(() => reject(new Error("dial given up"))));
      };
      const v = (e as any)[prop];
      return typeof v === "function" ? v.bind(e) : v;
    },
  });
  const clock = { now: 1_000_000 };
  mock.method(wall, "now", () => clock.now);
  const cloud = cloudOf(source.id(), [target.id()]);
  const call = peerCall(proxied as Endpoint, cloud, (id) => ({ id }), undefined, 40, { checkMs: 60_000 });
  t.after(async () => {
    mock.restoreAll();
    call.close?.();
    await Promise.all([source.close(), target.close()]);
  });
  const to = target.id();
  /// A sync whose dial times out (answer time 40 ms, a wall timer: waited for).
  const timeOut = async (method = "meshRelays.exchange") => {
    const failed = await settled(call(to, "ws", { method }));
    assert.ok("e" in failed && failed.e instanceof NoLink && failed.e.message === NOT_CONNECTED, `${method} timed out`);
    await settle();
  };
  return { call, cloud, to, dial, clock, asked, timeOut };
}

/// Fails at once with NoLink(NOT_CONNECTED), dialing nothing.
async function held(s: Awaited<ReturnType<typeof setup>>, method: string) {
  const before = s.dial.count;
  const failed = await given(settled(s.call(s.to, "ws", { method })), `${method} ended at once`);
  assert.ok("e" in failed, `${method} failed`);
  assert.ok(failed.e instanceof NoLink, `${method}: ${failed.e.message}`);
  assert.equal(failed.e.message, NOT_CONNECTED);
  assert.equal(s.dial.count, before, `${method}: nothing dialed`);
}

test("the background sync methods are the list Pion keeps, and nothing a person or task waits on", () => {
  for (const m of ["wsRecords.digest", "wsRecords.get", "wsRecords.put", "stationMarks.get", "stationMarks.put", "ways.get", "ways.put", "meshRelays.exchange", "meshScopes.exchange", "memory.get", "memory.blobs", "memory.put", "lock.kept", "lock.offer", "lock.get", "lock.head", "lock.put", "lock.bodies.kept", "lock.bodies.offer", "lock.bodies.get", "lock.person.kept", "lock.person.offer", "lock.person.get", "lock.person.heads", "lock.person.put"]) {
    assert.ok(isBackgroundSyncMethod(m), m);
  }
  for (const m of ["task.start", "task.list", "session.message", "xshare.changed", "rig.proof", "vault.use", "describe", "replica.held", "hub.ask", "forward.open", "sched.policy", "meshRelays.revoke", "lock", "", undefined, 1]) {
    assert.equal(isBackgroundSyncMethod(m), false, String(m));
  }
});

test("after a sync's dial timed out, every background sync to that station fails at once for 30 s, nothing dialed; then it dials again", async (t) => {
  const s = await setup(t);
  await s.timeOut();
  assert.equal(s.dial.count, 1);
  for (const m of ["wsRecords.digest", "ways.get", "memory.get", "lock.kept", "lock.person.heads", "meshScopes.exchange", "stationMarks.put"]) await held(s, m);
  s.clock.now += SYNC_OFFLINE_COOLDOWN_MS - 1;
  await held(s, "ways.put");
  // (its 30 s over: the next sync dials, the station there now)
  s.clock.now += 1;
  s.dial.hang = false;
  await reached(s.call(s.to, "ws", { method: "ways.get" }), "dialed again");
  assert.equal(s.dial.count, 2);
});

test("requests people or tasks wait on still dial while the station cools down; their connection ends the cooldown", async (t) => {
  const s = await setup(t);
  await s.timeOut("wsRecords.digest");
  s.dial.hang = false;
  for (const [i, m] of ["task.start", "session.message", "describe", "replica.held"].entries()) {
    await reached(s.call(s.to, "ws", { method: m }), `${m} answered`);
    assert.equal(s.dial.count, 2, `${m}: dialed once, the connection kept (${i})`);
  }
  for (const m of ["wsRecords.digest", "ways.get", "lock.kept"]) {
    await reached(s.call(s.to, "ws", { method: m }), `${m} answered`);
  }
  assert.equal(s.dial.count, 2, "the syncs go on the connection made");
});

test("a sync asked while a dial to the station is under way rides on it, cooldown or not", async (t) => {
  const s = await setup(t);
  await s.timeOut();
  // (a task's dial under way as the sync is asked)
  s.dial.hang = false;
  const asking = s.call(s.to, "ws", { method: "task.start" });
  const sync = s.call(s.to, "ws", { method: "wsRecords.digest" });
  await reached(asking, "task answered");
  await reached(sync, "sync answered on the same dial");
  assert.equal(s.dial.count, 2, "one dial for both");
});

test("a station connecting to this one ends its cooldown", async (t) => {
  const s = await setup(t);
  await s.timeOut();
  await held(s, "memory.get");
  s.call.arrived({ remoteId: () => s.to } as unknown as Connection);
  s.dial.hang = false;
  await reached(s.call(s.to, "ws", { method: "memory.get" }), "dialed at once");
  assert.equal(s.dial.count, 2);
});

test("a dial refused, a reuse-only ask, and a moved chain's lock ask set no cooldown and are not held by one", async (t) => {
  const s = await setup(t);
  s.dial.refuse = true;
  const refused = await settled(s.call(s.to, "ws", { method: "ways.get" }));
  assert.ok("e" in refused && refused.e instanceof NoLink && refused.e.message !== NOT_CONNECTED, "refused, not timed out");
  const refusedAgain = await settled(s.call(s.to, "ws", { method: "ways.get" }));
  assert.ok("e" in refusedAgain && refusedAgain.e.message !== NOT_CONNECTED);
  assert.equal(s.dial.count, 2, "a refused dial sets no cooldown: dialed again");
  s.dial.refuse = false;
  await s.timeOut();
  // (reuse only: never dials, says so as before)
  const reuse = await settled(s.call(s.to, "ws", { method: "ways.get", [REUSE_ONLY]: true } as any));
  assert.ok("e" in reuse && reuse.e instanceof NoLink && /no open connection/.test(reuse.e.message), "reuse-only says no connection");
  // (a joined workspace whose moved chain was offered: its lock asks go)
  s.cloud.movedOffered = new Set(["ws"]);
  s.cloud.state.joined = [{ workspace: "ws", peers: [{ id: s.to }] }];
  s.dial.hang = false;
  const before = s.dial.count;
  await reached(s.call(s.to, "ws", { method: "lock.get" }), "offered lock ask answered");
  assert.equal(s.dial.count, before + 1, "dialed");
});

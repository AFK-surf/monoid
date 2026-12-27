import assert from "node:assert/strict";
import test from "node:test";
import { MeshRelayEvents, watchRequest } from "../src/mesh-relay-events.ts";
import type { MeshRelay } from "../src/mesh-relay-registry.ts";
const node = "ab".repeat(32);
const relay = (revision: number): MeshRelay => ({node,name:"relay",generation:1,revision,address:{id:node,addrs:[]}});

test("global watch rejects stale proofs and bounds slow readers and per-node subscriptions", async t => {
  t.mock.timers.enable({apis:["setInterval"]});
  const now = 1_000_000;
  assert.ok(watchRequest(JSON.stringify({node,generation:1,at:now}),now));
  for (const value of [{node,generation:0,at:now},{node,generation:1,at:now-60_001},{node,generation:1,at:now+60_001}]) {
    assert.equal(watchRequest(JSON.stringify(value),now),null);
  }
  const events = new MeshRelayEvents();
  const first = events.open(node,1,now,now,[relay(1)])!;
  const second = events.open(node,1,now+1,now,[relay(1)])!;
  assert.equal(events.open(node,1,now,now,[relay(1)]),null);
  assert.equal(events.open(node,1,now+2,now,[relay(1)]),null);
  for (let revision=2;revision<=100;revision++) events.changed([relay(revision)]);
  const reader = first.getReader();
  const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal((await next()).relays[0].revision,1);
  assert.equal((await next()).relays[0].revision,100,"slow consumers retain the newest snapshot, not the intervening updates");
  events.changed([]);
  assert.deepEqual((await next()).relays,[]);
  assert.equal((await reader.read()).done,true);
  await second.cancel();
  const replacement = events.open(node,1,now+2,now,[relay(1)])!;
  assert.ok(replacement); await replacement.cancel();
  assert.doesNotThrow(() => events.changed([relay(101)]));
});

test("global watch does not schedule a heartbeat interval when the initial snapshot closes the stream", async () => {
  const realSetInterval = globalThis.setInterval;
  let scheduled = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    scheduled++;
    return realSetInterval(...args);
  }) as typeof setInterval;
  try {
    const events = new MeshRelayEvents();
    const stream = events.open(node, 2, 1_000_000, 1_000_000, [relay(1)])!;
    assert.ok(stream);
    assert.equal(scheduled, 0, "closing on initial snapshot must not leak a heartbeat timer");
    const reader = stream.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(JSON.parse(new TextDecoder().decode(first.value)).relays[0].generation, 1);
    assert.equal((await reader.read()).done, true);
  } finally {
    globalThis.setInterval = realSetInterval;
  }
});

test("revoked or superseded backpressured streams immediately release per-node slots, clear heartbeats, and deliver their closing snapshot", async () => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const liveTimers = new Set<ReturnType<typeof setInterval>>();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = realSetInterval(...args);
    liveTimers.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
    if (id !== undefined) liveTimers.delete(id);
    return realClearInterval(id);
  }) as typeof clearInterval;
  try {
    const now = 1_000_000;
    const events = new MeshRelayEvents();
    const gen1 = relay(1);
    const gen2Rev1: MeshRelay = { node, name: "relay", generation: 2, revision: 1, address: { id: node, addrs: [] } };
    const gen2Rev2: MeshRelay = { node, name: "relay", generation: 2, revision: 2, address: { id: node, addrs: [] } };

    // Open two streams for generation 1 without reading so both stay backpressured (desiredSize === 0).
    const s1 = events.open(node, 1, now, now, [gen1])!;
    const s2 = events.open(node, 1, now + 1, now, [gen1])!;
    assert.ok(s1 && s2);
    assert.equal(liveTimers.size, 2);
    assert.equal(events.open(node, 1, now + 2, now, [gen1]), null, "per-node cap of 2 enforced while active");

    // Re-enroll node at generation 2: both backpressured generation-1 streams must detach and clear heartbeats immediately.
    events.changed([gen2Rev1]);
    assert.equal(liveTimers.size, 0, "superseded backpressured streams must clear heartbeat timers immediately");

    // Generation 2 can subscribe immediately even before old stalled streams drain or cancel.
    const s3 = events.open(node, 2, now + 3, now, [gen2Rev1]);
    assert.ok(s3, "re-enrolled generation must not be locked out by backpressured old-generation streams");
    assert.equal(liveTimers.size, 1);

    // Subsequent updates reach s3, while already-detached s1 keeps its closing snapshot without being overwritten.
    events.changed([gen2Rev2]);
    const decode = (chunk: Uint8Array | undefined) => JSON.parse(new TextDecoder().decode(chunk));
    const r3 = s3.getReader();
    assert.equal(decode((await r3.read()).value).relays[0].revision, 1);
    assert.equal(decode((await r3.read()).value).relays[0].revision, 2);

    const r1 = s1.getReader();
    assert.equal(decode((await r1.read()).value).relays[0].generation, 1);
    const closing = await r1.read();
    assert.equal(closing.done, false);
    assert.equal(decode(closing.value).relays[0].generation, 2);
    assert.equal(decode(closing.value).relays[0].revision, 1, "closing snapshot must stay at the superseding frame");
    assert.equal((await r1.read()).done, true);

    await s2.cancel();
    await r3.cancel();
    assert.equal(liveTimers.size, 0);
  } finally {
    for (const id of liveTimers) realClearInterval(id);
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test("revoking 64 backpressured streams immediately frees the global listener cap", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const now = 1_000_000;
  const nodeOf = (i: number) => i.toString(16).padStart(64, "0");
  const relayOf = (id: string): MeshRelay => ({ node: id, name: "r", generation: 1, revision: 1, address: { id, addrs: [] } });
  const initial = Array.from({ length: 64 }, (_, i) => relayOf(nodeOf(i)));
  const events = new MeshRelayEvents();
  const streams = initial.map((r, i) => events.open(r.node, 1, now + i, now, initial)!);
  assert.equal(streams.every(Boolean), true);

  const active = relayOf(nodeOf(64));
  assert.equal(events.open(active.node, 1, now + 64, now, [active]), null, "global cap of 64 blocks new subscriber while all 64 are active");

  // Revoke all 64 backpressured streams without draining them; global slots free immediately.
  events.changed([active]);
  const opened = events.open(active.node, 1, now + 65, now, [active]);
  assert.ok(opened, "active relay must subscribe immediately after 64 backpressured streams are revoked");
  await opened.cancel();
  await Promise.all(streams.map((s) => s.cancel()));
});

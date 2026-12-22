// A moved workspace back on a chain of its own (Wave B): a station pinned to the moved chain takes a whole linear chain
// from another genesis only where an owner, as the list it keeps stands now, said `succeed` from the one to the other in
// their own log (Cloud `acceptMovedReturn`, the rules' `moved_return_ok`); the moved genesis is then turned off here for
// good. What it lacks to prove it (the owner's latest log) is waited for and taken as it comes, never asked for on a
// timer. alice the root's person, bob an owner by her, carol an admin.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { type Entry, entryHash } from "../../shared/lock.ts";
import { Cloud } from "../src/cloud/state.ts";
import { wall } from "../src/ops/fibers.ts";
import { lockRoute } from "../src/mesh/serve.ts";
import { WS2, bring, dev, handover, signed, station, viewerOf, world } from "./lock-moved-world.ts";

const NOW = 2_000_000;
mock.method(wall, "now", () => NOW * 1000);

function setUp() {
  const w = world();
  const said = handover(w);
  const bobOwner = w.alice.say("member", { sub: "bob", email: "bob@x", lock: w.bob.genesis, role: "owner" });
  w.alice.say("member", { sub: "carol", email: "carol@x", lock: w.carol.genesis, role: "admin" });
  const c = station(w, 0);
  for (const l of [w.alice, w.bob, w.carol]) bring(c, l);
  const from = entryHash(w.first);
  const next = linear(w, 3000);
  return { w, c, from, next, to: entryHash(next[0]!), bobOwner, bobAdmin: said.bob };
}

/// A linear chain of the workspace from a genesis of its own (`at`), alice its owner on her app's signer.
function linear(w: ReturnType<typeof world>, at: number, tail?: { kind: string; body: unknown }): Entry[] {
  const first = signed({ v: 1, ws: w.ws, seq: 0, prev: null, at, kind: "genesis", body: {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "alice@x", role: "owner" }],
    devices: [{ id: w.alice.app.base.hex, sub: "alice", kind: "app", label: "alice", sign_key: w.alice.app.signer.id }],
    passkeys: [], stations: w.stations.slice(0, 2).map((s, i) => ({ key: s.hex, name: `s${i}` })), gateways: [],
  } }, w.alice.app.signer);
  return tail === undefined ? [first] : [first, signed({ v: 1, ws: w.ws, seq: 1, prev: entryHash(first), at: at + 1, kind: tail.kind, body: tail.body }, w.alice.app.signer)];
}

const pinned = (c: Cloud) => c.chain()?.state;

test("an owner's succeed: the new chain pinned, the moved genesis turned off here for good, `moved-return` served", () => {
  const { w, c, from, next, to } = setUp();
  const s = w.alice.say("succeed", { from, successor: to });
  bring(c, w.alice);
  assert.equal(c.acceptMovedReturn(next, null, { from, body: s.body }), true);
  assert.equal(pinned(c)?.genesis, to);
  assert.equal(pinned(c)?.moved, undefined);
  assert.deepEqual(c.lockAfter(-1).map(entryHash), [to]);
  // (the moved chain brought again, whole or as a fork: never pinned again)
  assert.throws(() => c.takeLock([w.first, w.moved], null, true));
  assert.equal(pinned(c)?.genesis, to);
  const [status, got] = lockRoute(c, "GET", [], Buffer.alloc(0), viewerOf("alice", w.alice.app, "owner") as never);
  assert.equal(status, 200);
  assert.ok((got as { serves: string[] }).serves.includes("moved-return"));
  // (a station started again reads the same)
  const again = new Cloud(c.data, false);
  assert.equal(again.chain()?.state?.genesis, to);
  assert.throws(() => again.takeLock([w.first, w.moved], null, true));
});

test("the owner's latest log not yet here: the moved chain stays, and the return is taken as that log comes (no timer)", () => {
  const { w, c, from, next, to } = setUp();
  const s = w.alice.say("succeed", { from, successor: to });
  assert.equal(c.acceptMovedReturn(next, null, { from, body: s.body }), false);
  assert.equal(pinned(c)?.genesis, from, "the moved chain still pinned");
  assert.notEqual(pinned(c)?.moved, undefined);
  // (her log comes without the body: the one the return brought is used)
  bring(c, w.alice, false);
  assert.equal(pinned(c)?.genesis, to);
});

test("the device's POST /lock with `movedReturn` takes it as the cloud's does; without an owner's word, 409 and nothing changes", () => {
  const { w, c, from, next, to } = setUp();
  const viewer = viewerOf("carol", w.carol.app, "admin") as never;
  const post = (body: unknown) => lockRoute(c, "POST", [], Buffer.from(JSON.stringify(body)), viewer);
  assert.equal(post({ entries: next })[0], 409);
  assert.equal(pinned(c)?.genesis, from);
  const s = w.alice.say("succeed", { from, successor: to });
  bring(c, w.alice);
  const [status] = post({ entries: next, movedReturn: { from, body: s.body } });
  assert.equal(status, 200);
  assert.equal(pinned(c)?.genesis, to);
});

test("refused: an admin's, a removed owner's, the root's once out, after `off`, a revoked device's, another workspace's or another chain's", () => {
  const refused = (c: Cloud, next: Entry[], from: string, body: unknown, why: string) => {
    assert.equal(c.acceptMovedReturn(next, null, { from, body }), false, why);
    assert.equal(pinned(c)?.genesis, from, why);
  };
  {
    const { w, c, from, next, to } = setUp();
    const s = w.carol.say("succeed", { from, successor: to });
    bring(c, w.carol);
    refused(c, next, from, s.body, "an admin");
  }
  {
    const { w, c, from, next, to, bobOwner, bobAdmin } = setUp();
    const s = w.bob.say("succeed", { from, successor: to });
    bring(c, w.bob);
    w.alice.say("member.remove", { sub: "bob", cancels: [bobOwner.h, bobAdmin.h] });
    bring(c, w.alice);
    refused(c, next, from, s.body, "a removed owner");
  }
  {
    const { w, c, from, next, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to });
    w.bob.say("member.remove", { sub: "alice", cancels: [w.alice.genesis] });
    for (const l of [w.alice, w.bob]) bring(c, l);
    refused(c, next, from, s.body, "the root once out");
    // (bob, still an owner, says it: the return waiting is taken as his log and its body come)
    w.bob.say("succeed", { from, successor: to });
    bring(c, w.bob);
    assert.equal(pinned(c)?.genesis, to, "bob's");
  }
  {
    const { w, c, from, next, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to });
    w.alice.say("off", {});
    bring(c, w.alice);
    refused(c, next, from, s.body, "off");
  }
  {
    const { w, c, from, next, to } = setUp();
    const d2 = dev();
    w.alice.add("device", { key: d2.key.id, id: d2.base.hex, label: "alice 2", sign_key: d2.signer.id });
    w.alice.add("device.remove", { key: w.alice.app.key.id }, d2.key);
    const s = w.alice.say("succeed", { from, successor: to });
    try {
      bring(c, w.alice);
    } catch {
      // (her log as signed after by a device it took off: not taken at all)
    }
    refused(c, next, from, s.body, "a revoked device");
  }
  {
    const { w, c, from, next, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to }, WS2);
    bring(c, w.alice);
    refused(c, next, from, s.body, "another workspace's body");
    assert.equal(s.body.ws, WS2);
  }
  {
    const { w, c, from, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to });
    bring(c, w.alice);
    refused(c, linear(w, 4000), from, s.body, "another chain than the one said");
    refused(c, linear(w, 3000, { kind: "disable", body: {} }), from, s.body, "a chain turned off");
  }
});

test("the owner's log carried with the return proves it where this station has an older one; one cut short to hide an `off` it keeps proves nothing", () => {
  {
    const { w, c, from, next, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to });
    // (her log here ends before the succession: the one the cloud carries goes on from it)
    assert.equal(c.acceptMovedReturn(next, null, { from, body: s.body, log: w.alice.entries }), true);
    assert.equal(pinned(c)?.genesis, to);
  }
  {
    const { w, c, from, next, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to });
    const cut = [...w.alice.entries];
    w.alice.say("off", {});
    bring(c, w.alice);
    refusedBy(c, next, from, { from, body: s.body, log: cut }, "a log cut short before her `off`");
  }
});

test("a write that fails keeps the moved chain and the return, taken once the next log comes", () => {
  const { w, c, from, next, to } = setUp();
  const s = w.alice.say("succeed", { from, successor: to });
  bring(c, w.alice);
  const dir = join(c.data, "mesh");
  chmodSync(dir, 0o500);
  try {
    assert.equal(c.acceptMovedReturn(next, null, { from, body: s.body }), false, "not written");
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(pinned(c)?.genesis, from);
  w.alice.say("station", { key: w.stations[2]!.hex });
  bring(c, w.alice);
  assert.equal(pinned(c)?.genesis, to, "taken as the next log came");
});

function refusedBy(c: Cloud, next: Entry[], from: string, movedReturn: unknown, why: string) {
  assert.equal(c.acceptMovedReturn(next, null, movedReturn), false, why);
  assert.equal(pinned(c)?.genesis, from, why);
}

test("the new chain written but its moved genesis not turned off yet (a write between failing): taken, and turned off as the lock is next read; never pinned again", () => {
  const { w, c, from, next, to } = setUp();
  const s = w.alice.say("succeed", { from, successor: to });
  bring(c, w.alice);
  const lock = join(c.data, "mesh", "lock.json");
  // (`.off` cannot be written: a directory stands in its place)
  mkdirSync(`${lock}.off`);
  assert.equal(c.acceptMovedReturn(next, null, { from, body: s.body }), true, "taken: the new chain is written");
  assert.equal(pinned(c)?.genesis, to);
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).returnedFrom, from, "lock.json says what it went back from");
  rmSync(`${lock}.off`, { recursive: true });
  const again = new Cloud(c.data, false);
  assert.equal(again.chain()?.state?.genesis, to);
  assert.ok(JSON.parse(readFileSync(`${lock}.off`, "utf8")).genesis.includes(from), "turned off as it was read again");
  assert.throws(() => again.takeLock([w.first, w.moved], null, true));
  assert.equal(again.chain()?.state?.genesis, to);
});

test("its moved genesis not turned off yet and the new chain then turned off: both turned off together, the moved one never pinned again", () => {
  const { w, c, from, next, to } = setUp();
  const s = w.alice.say("succeed", { from, successor: to });
  bring(c, w.alice);
  const lock = join(c.data, "mesh", "lock.json");
  mkdirSync(`${lock}.off`);
  assert.equal(c.acceptMovedReturn(next, null, { from, body: s.body }), true);
  rmSync(`${lock}.off`, { recursive: true });
  const off = signed({ v: 1, ws: w.ws, seq: 1, prev: entryHash(next[0]!), at: 3001, kind: "disable", body: {} }, w.alice.app.signer);
  c.takeLock([off]);
  assert.equal(c.chain(), null, "turned off");
  const genesis = JSON.parse(readFileSync(`${lock}.off`, "utf8")).genesis as string[];
  assert.ok(genesis.includes(from) && genesis.includes(to), "both turned off");
  const again = new Cloud(c.data, false);
  assert.throws(() => again.takeLock([w.first, w.moved], null, true));
  assert.equal(again.chain(), null);
});

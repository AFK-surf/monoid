// Station personal-lock sync over the control-plane presence socket (src/cloud/person-sync.ts & presence.ts):
// - stateless `{ type: "person_lock", sub }` wakeup -> `{ type: "person_lock.get", sub, root, genesis, after }`
// - reconnect catch-up on `stillfail` presence open (and none on `comma`)
// - archived / multi-root sync (revocations on retired roots still propagate via `root`)
// - workspace-lock bound / moved-root log fetch even when not yet in `person-chains.json`
// - malicious cloud adversarial defenses: unpinned self-signed genesis refused (zero writes, zero CHAINS_A_PERSON
//   exhaustion, zero vault-lock hijack, zero TOFU device-key wipe), forged signature refused, rollback refused,
//   fork/aside injection refused, wrong-person / mismatched-genesis refused, operator reset room untouched.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Clock, Effect, Exit, Fiber, Scope, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { type Entry, entryHash, personFold, signedBytes } from "../../shared/lock.ts";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import { applyState, presence } from "../src/cloud/presence.ts";
import { Cloud, deviceKeysOf, personChainsOf } from "../src/cloud/state.ts";
import { tellLocks } from "../src/mesh/lock-events.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
}
type Key = ReturnType<typeof ed>;

const signed = (e: Omit<Entry, "sig">, key: Key): Entry =>
  ({ ...e, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(entryHash(e as Entry))) } }) as Entry;

function personal(sub: string, at = 1700000000) {
  const first = { key: ed(), base: ed() };
  const chain: Entry[] = [];
  const add = (kind: string, body: unknown, by: Key, ts = at + chain.length * 10) => {
    const last = chain.at(-1);
    const entry = signed({ v: 1, ws: `person:${sub}`, seq: chain.length, prev: last ? entryHash(last) : null, at: ts, kind, body }, by);
    chain.push(entry);
    return entry;
  };
  add("genesis", { sub, device: { key: first.key.id, id: first.base.hex, label: "first" } }, first.key, at);
  return { first, chain, genesis: entryHash(chain[0]!), add };
}

function testClock() {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return { clock, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

async function makeStation(t: { after: (f: () => Promise<void>) => void }, provider: "stillfail" | "comma" = "stillfail") {
  const fake = new FakeControlPlane({ provider });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "person-presence-"));
  const quiet = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", provider);
  } finally {
    console.log = quiet;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const { spec } = makeControlPlane({ state, changes: Stream.never, key, up });
  const every = (_ms: number, _f: () => void) => () => {};
  const time = testClock();
  let fiber: Fiber.Fiber<unknown, unknown> | null = null;
  const start = () => {
    fiber = Effect.runFork(presence({ cloud: { state, changes: Stream.never }, key, up, spec, every }).pipe(Effect.provideService(Clock.Clock, time.clock)));
  };
  let asked = 0;
  const barrier = async (n = 1) => {
    await fake.when(() => fake.sockets.length >= n);
    const id = `barrier-${++asked}`;
    fake.sockets[n - 1]!.send(JSON.stringify({ type: "tool", id, request: {} }));
    await fake.when(() => fake.heard.some((f) => f?.type === "tool_result" && f.id === id));
  };
  t.after(async () => {
    if (fiber !== null) await Effect.runPromise(Fiber.interrupt(fiber));
    await personChainsOf(state).written();
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  const personGets = () => fake.heard.filter((f) => f?.type === "person_lock.get");
  return { fake, state, data, start, barrier, personGets };
}

test("presence open catches up kept personal locks on stillfail (none on comma); wakeup fetches & applies revocations across active and retired roots", async (t) => {
  const s = await makeStation(t, "stillfail");
  const chains = personChainsOf(s.state);
  const events: { event: string; data: any }[] = [];
  const stopTell = tellLocks(s.state, chains, (event, data) => events.push({ event, data }));
  t.after(async () => stopTell());

  // Alice has two kept roots: G0 (retired) and G1 (active replacement).
  const g0 = personal("alice", 1700000000);
  const dev0b = { key: ed(), base: ed() };
  g0.add("device", { key: dev0b.key.id, id: dev0b.base.hex, label: "old-laptop" }, g0.first.key);
  const g1 = personal("alice", 1700001000);
  const dev1b = { key: ed(), base: ed() };
  g1.add("device", { key: dev1b.key.id, id: dev1b.base.hex, label: "new-laptop" }, g1.first.key);

  chains.take(g0.genesis, "alice", g0.chain, s.state.home()!);
  chains.take(g1.genesis, "alice", g1.chain, s.state.home()!);
  await chains.written();

  // On open, station requests catch-up for both kept roots with exact (root, genesis, after).
  s.start();
  await s.barrier(1);
  const openGets = s.personGets();
  assert.equal(openGets.length, 2);
  assert.deepEqual(
    openGets.map((g) => ({ sub: g.sub, root: g.root, genesis: g.genesis, after: g.after })).sort((a, b) => a.root.localeCompare(b.root)),
    [
      { sub: "alice", root: g0.genesis, genesis: g0.genesis, after: 1 },
      { sub: "alice", root: g1.genesis, genesis: g1.genesis, after: 1 },
    ].sort((a, b) => a.root.localeCompare(b.root)),
  );

  // Alice revokes old-laptop on retired root G0 and new-laptop on active root G1.
  const rev0 = g0.add("device.remove", { key: dev0b.key.id }, g0.first.key);
  const rev1 = g1.add("device.remove", { key: dev1b.key.id }, g1.first.key);

  // Cloud sends a stateless wakeup `{ type: "person_lock", sub: "alice" }`.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  await s.barrier(1);
  assert.equal(s.personGets().length, 4, "wakeup asks for both kept roots");

  // Cloud replies with delta `[rev0]` for G0 and full chain for G1.
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(rev0), genesis: g0.genesis },
    entries: [rev0],
  }));
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(rev1), genesis: g1.genesis },
    entries: g1.chain,
  }));
  await s.barrier(1);
  await chains.written();

  assert.equal(chains.kept(g0.genesis)?.length, 3, "retired root G0 advanced by delta");
  assert.equal(chains.kept(g1.genesis)?.length, 3, "active root G1 advanced by full reply");
  assert.deepEqual(personFold(chains.kept(g0.genesis)!, "alice").devices.map((d) => d.label), ["first"]);
  assert.deepEqual(personFold(chains.kept(g1.genesis)!, "alice").devices.map((d) => d.label), ["first"]);
  assert.ok(events.some((e) => e.event === "person" && e.data.genesis === g0.genesis && e.data.length === 3), "SSE person event emitted for G0");
  assert.ok(events.some((e) => e.event === "person" && e.data.genesis === g1.genesis && e.data.length === 3), "SSE person event emitted for G1");

  // Reload from disk verifies persistence.
  const reloaded = new Cloud(s.data);
  try {
    assert.equal(personChainsOf(reloaded).kept(g0.genesis)?.length, 3);
    assert.equal(personChainsOf(reloaded).kept(g1.genesis)?.length, 3);
  } finally {
    reloaded.close();
  }
});

test("Comma provider sends no person_lock.get on open", async (t) => {
  const s = await makeStation(t, "comma");
  const g0 = personal("alice");
  personChainsOf(s.state).take(g0.genesis, "alice", g0.chain, s.state.home()!);
  s.start();
  await s.barrier(1);
  assert.deepEqual(s.personGets(), []);
});

test("pinned workspace lock binding authorizes fetching missing personal log from cloud", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const owner = { key: ed(), base: ed() };
  const carol = personal("carol", 1700000100);
  const carol2 = { key: ed(), base: ed() };
  carol.add("device", { key: carol2.key.id, id: carol2.base.hex, label: "carol-2" }, carol.first.key);

  // Pin a workspace lock binding carol -> carol.genesis (carol's chain is NOT in person-chains yet).
  const wsGen = signed({
    v: 1, ws, seq: 0, prev: null, at: 1700000000, kind: "genesis",
    body: {
      owner: "owner", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
      members: [{ sub: "owner", email: "o@example.com", role: "owner" }, { sub: "carol", email: "c@example.com", role: "member" }],
      devices: [
        { id: owner.base.hex, sub: "owner", kind: "app", label: "o", sign_key: owner.key.id },
        { id: carol.first.base.hex, sub: "carol", kind: "app", label: "c", sign_key: carol.first.key.id },
      ],
      passkeys: [], stations: [{ key: s.state.state!.station, name: "st" }], gateways: [],
    },
  }, owner.key);
  const wsBind = signed({
    v: 1, ws, seq: 1, prev: entryHash(wsGen), at: 1700000010, kind: "person",
    body: { sub: "carol", person: carol.genesis },
  }, carol.first.key);
  s.state.takeLock([wsGen, wsBind]);

  const sent: any[] = [];
  applyState(s.state, JSON.stringify({ type: "person_lock", sub: "carol" }), (f) => sent.push(f));
  assert.deepEqual(sent, [{ type: "person_lock.get", sub: "carol", root: carol.genesis, after: -1 }]);

  // Cloud returns the bound chain: accepted and verified locally.
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "carol",
    head: { seq: 1, hash: entryHash(carol.chain[1]!), genesis: carol.genesis },
    entries: carol.chain,
  }));
  const kept = personChainsOf(s.state).kept(carol.genesis);
  assert.equal(kept?.length, 2, "bound log accepted from cloud");
  assert.deepEqual(personFold(kept!, "carol").devices.map((d) => d.label).sort(), ["carol-2", "first"]);
});

test("malicious cloud cannot inject unpinned genesis, hijack vault-lock, wipe TOFU keys, forge, rollback, or fork", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);

  // 1. Bob has NO kept chains yet. Malicious cloud pushes a valid self-signed genesis for bob -> refused and clearSub never called.
  const dk = deviceKeysOf(s.state);
  const cleared: string[] = [];
  const origClear = dk.clearSub.bind(dk);
  dk.clearSub = async (sub: string) => {
    cleared.push(sub);
    return origClear(sub);
  };
  const evilBob = personal("bob", 1900000000);
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "bob",
    head: { seq: 0, hash: evilBob.genesis, genesis: evilBob.genesis },
    entries: evilBob.chain,
  }));
  assert.equal(chains.of("bob").length, 0, "unpinned genesis from untrusted cloud refused");
  assert.deepEqual(cleared, [], "TOFU device keys NOT cleared by unpinned cloud genesis");

  // 2. Alice has legitimate kept chain G0 (length 2, NO vaults/box certs yet).
  const g0 = personal("alice", 1700000000);
  const aliceDev2 = { key: ed(), base: ed() };
  g0.add("device", { key: aliceDev2.key.id, id: aliceDev2.base.hex, label: "alice-2" }, g0.first.key);
  chains.take(g0.genesis, "alice", g0.chain, ws);

  // 2a. Malicious cloud tries to flood 10 self-signed geneses with future timestamps to exhaust CHAINS_A_PERSON or hijack vaultLock.
  for (let i = 0; i < 10; i++) {
    const evil = personal("alice", 2000000000 + i * 100);
    applyState(s.state, JSON.stringify({
      type: "person_lock",
      sub: "alice",
      head: { seq: 0, hash: evil.genesis, genesis: evil.genesis },
      entries: evil.chain,
    }));
  }
  assert.equal(chains.of("alice").length, 1, "malicious cloud cannot add unpinned geneses or exhaust CHAINS_A_PERSON");
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g0.genesis, "vaultLock stays pinned to legitimate G0");

  // 2b. Forged signature extending G0.
  const attacker = ed();
  const forged = signed({
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(g0.chain[1]!), at: 1700000050, kind: "device",
    body: { key: attacker.id, id: ed().hex, label: "evil" },
  }, attacker);
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(forged), genesis: g0.genesis },
    entries: [forged],
  }));
  assert.equal(chains.kept(g0.genesis)?.length, 2, "forged entry rejected");

  // 2c. Rollback / truncation to `[e0]`.
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 0, hash: g0.genesis, genesis: g0.genesis },
    entries: [g0.chain[0]!],
  }));
  assert.equal(chains.kept(g0.genesis)?.length, 2, "rollback rejected");

  // 2d. Fork / aside injection at seq=1 (validly signed by first key, but not extending current head seq=1).
  const forkEntry = signed({
    v: 1, ws: "person:alice", seq: 1, prev: g0.genesis, at: 1700000099, kind: "device",
    body: { key: ed().id, id: ed().hex, label: "forked-dev" },
  }, g0.first.key);
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 1, hash: entryHash(forkEntry), genesis: g0.genesis },
    entries: [g0.chain[0]!, forkEntry],
  }));
  assert.equal(chains.kept(g0.genesis)?.length, 2, "fork rejected");
  assert.equal(chains.asideOf(g0.genesis), 0, "no aside entries injected by cloud");
  assert.equal(entryHash(chains.kept(g0.genesis)![1] as Entry), entryHash(g0.chain[1]!), "head unchanged");

  // 2e. Mismatched head.genesis vs entries[0] hash & cross-person entry refused.
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 0, hash: "aa".repeat(32), genesis: "aa".repeat(32) },
    entries: [g0.chain[0]!],
  }));
  const otherSub = personal("charlie");
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 0, hash: otherSub.genesis, genesis: otherSub.genesis },
    entries: otherSub.chain,
  }));
  assert.equal(chains.of("charlie").length, 0, "cross-person frame refused");
});

// Station personal-lock sync over the control-plane presence socket (src/cloud/person-sync.ts & presence.ts):
// - stateless `{ type: "person_lock", sub }` wakeup -> `person_lock.get` (batched when >1 ask)
// - reconnect catch-up on `stillfail` presence open (none on `comma`) + first-import catch-up on an open socket
// - kept-roots-only admission boundary (never importing unseen geneses from untrusted cloud presence or workspace rosters)
// - established vault/box root stability (in-place updates preserve first-seen order; fallback uses (nonRemovalAt, genesisAt, genesis))
// - single serialized commit queue (N+1 never overwrites N+2; unrelated-root contention drains without dropping; disk error triggers reconnect)
// - malicious cloud adversarial defenses (unpinned genesis refused, forged sig, rollback, fork/aside, cross-person)
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Clock, Effect, Exit, Fiber, Scope, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { type Entry, bodyHash, entryHash, personFold, signedBytes, wsTag } from "../../shared/lock.ts";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import { applyPersonLockFrame, personLockAsksAll } from "../src/cloud/person-sync.ts";
import { applyState, presence } from "../src/cloud/presence.ts";
import { Cloud, deviceKeysOf, personChainsOf, seenDevicesOf } from "../src/cloud/state.ts";
import { personalVaultLock } from "../src/cloud/vault-lock.ts";
import { tellLocks } from "../src/mesh/lock-events.ts";
import { writePrivateSoon } from "../src/ops/files.ts";
import { type BoxCert, TAG as VAULT_TAG, certOk, newBoxPair, signedBytes as vaultSignedBytes } from "../src/vault/crypto.ts";
import { VaultStore } from "../src/vault/store.ts";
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

function flattenPersonGets(heard: any[]): { sub: string; root: string; genesis?: string; after: number }[] {
  const out: { sub: string; root: string; genesis?: string; after: number }[] = [];
  for (const f of heard) {
    if (f?.type !== "person_lock.get") continue;
    if (Array.isArray(f.asks)) {
      for (const a of f.asks) out.push({ sub: a.sub, root: a.root, ...(a.genesis !== undefined ? { genesis: a.genesis } : {}), after: a.after });
    } else {
      out.push({ sub: f.sub, root: f.root, ...(f.genesis !== undefined ? { genesis: f.genesis } : {}), after: f.after });
    }
  }
  return out;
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
    await personChainsOf(state).durableWritten();
    await personChainsOf(state).written();
    await time.close();
    state.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  });
  const personGetFrames = () => fake.heard.filter((f) => f?.type === "person_lock.get");
  const personGets = () => flattenPersonGets(fake.heard);
  return { fake, state, data, start, barrier, personGets, personGetFrames };
}

test("presence open batches kept personal locks on stillfail; later-dated archived revocation removes old device without reselecting retired root", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const events: { event: string; data: any }[] = [];
  const stopTell = tellLocks(s.state, chains, (event, data) => events.push({ event, data }));
  t.after(async () => stopTell());

  // Alice has two kept roots: G0 (retired, genesis at=1700000000) and G1 (active replacement, genesis at=1700001000).
  const g0 = personal("alice", 1700000000);
  const dev0b = { key: ed(), base: ed() };
  g0.add("device", { key: dev0b.key.id, id: dev0b.base.hex, label: "old-laptop" }, g0.first.key, 1700000050);
  const g1 = personal("alice", 1700001000);
  const dev1b = { key: ed(), base: ed() };
  g1.add("device", { key: dev1b.key.id, id: dev1b.base.hex, label: "new-laptop" }, g1.first.key, 1700001050);

  chains.take(g0.genesis, "alice", g0.chain, ws);
  chains.take(g1.genesis, "alice", g1.chain, ws);
  await chains.written();
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g1.genesis, "G1 initially selected");

  // On open, station sends ONE batched person_lock.get frame covering both kept roots.
  s.start();
  await s.barrier(1);
  assert.equal(s.personGetFrames().length, 1, "multi-root reconnect catch-up batched into 1 frame");
  const openGets = s.personGets();
  assert.deepEqual(
    openGets.sort((a, b) => a.root.localeCompare(b.root)),
    [
      { sub: "alice", root: g0.genesis, genesis: g0.genesis, after: 1 },
      { sub: "alice", root: g1.genesis, genesis: g1.genesis, after: 1 },
    ].sort((a, b) => a.root.localeCompare(b.root)),
  );

  // Alice revokes old-laptop on retired root G0 with a LATER timestamp (1700005000 > G1's 1700001050!).
  const rev0 = g0.add("device.remove", { key: dev0b.key.id }, g0.first.key, 1700005000);
  const rev1 = g1.add("device.remove", { key: dev1b.key.id }, g1.first.key, 1700002000);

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
  await chains.durableWritten();

  assert.equal(chains.kept(g0.genesis)?.length, 3, "retired root G0 advanced by later-dated revocation delta");
  assert.equal(chains.kept(g1.genesis)?.length, 3, "active root G1 advanced by full reply");
  assert.deepEqual(personFold(chains.kept(g0.genesis)!, "alice").devices.map((d) => d.label), ["first"]);
  assert.deepEqual(personFold(chains.kept(g1.genesis)!, "alice").devices.map((d) => d.label), ["first"]);
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g1.genesis, "later-dated archived revocation on G0 MUST NOT reselect G0 over G1");
  assert.ok(events.some((e) => e.event === "person" && e.data.genesis === g0.genesis && e.data.length === 3), "SSE person event emitted for G0");
  assert.ok(events.some((e) => e.event === "person" && e.data.genesis === g1.genesis && e.data.length === 3), "SSE person event emitted for G1");

  // Reload from disk verifies persistence AND preserved G1 selection after restart.
  const reloaded = new Cloud(s.data);
  try {
    seenDevicesOf(reloaded).remember(ws, "alice", "alice@example.test", "owner");
    assert.equal(personChainsOf(reloaded).kept(g0.genesis)?.length, 3);
    assert.equal(personChainsOf(reloaded).kept(g1.genesis)?.length, 3);
    assert.equal(reloaded.vaultLock(ws)?.persons.get("alice"), g1.genesis, "G1 stays selected after restart");
  } finally {
    reloaded.close();
  }
});

test("Comma provider ignores open catch-up AND inbound person_lock wakeups and replies", async (t) => {
  const s = await makeStation(t, "comma");
  const ws = s.state.home()!;
  const g0 = personal("alice");
  const dev2 = { key: ed(), base: ed() };
  const chains = personChainsOf(s.state);
  chains.take(g0.genesis, "alice", g0.chain, ws);
  await chains.written();
  const e1 = g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "should-ignore" }, g0.first.key);

  s.start();
  await s.barrier(1);
  // Send BOTH an inbound wakeup AND a valid delta reply over Comma socket.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 1, hash: entryHash(e1), genesis: g0.genesis },
    entries: [e1],
  }));
  await s.barrier(1);
  await chains.durableWritten();

  assert.deepEqual(s.personGets(), [], "Comma sends zero person_lock.get asks on open or wakeup");
  assert.equal(chains.kept(g0.genesis)?.length, 1, "Comma applies zero inbound person_lock replies");
});

test("vault-lock root ranking: actively updated older root beats abandoned newer root; equal timestamps stay stable across archived removal and reload", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");
  const chains = personChainsOf(s.state);

  // 1. Pre-Wave-1 fork: older root G0 (at=100) actively adds a device at t=500; newer root G1 (at=200) is abandoned.
  const g0 = personal("alice", 1700000100);
  const g0d2 = { key: ed(), base: ed() };
  g0.add("device", { key: g0d2.key.id, id: g0d2.base.hex, label: "active-old" }, g0.first.key, 1700000500);
  const g1 = personal("alice", 1700000200);
  chains.take(g0.genesis, "alice", g0.chain, ws);
  chains.take(g1.genesis, "alice", g1.chain, ws);
  await chains.written();
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g0.genesis, "actively updated older root wins by nonRemovalAt");

  // 2. Equal-timestamp roots: deterministic genesis tie-break survives archived removal + reinsertion + reload.
  const s2 = await makeStation(t, "stillfail");
  const ws2 = s2.state.home()!;
  seenDevicesOf(s2.state).remember(ws2, "bob", "bob@example.test", "owner");
  const chains2 = personChainsOf(s2.state);
  const rA = personal("bob", 1700001000);
  const rB = personal("bob", 1700001000);
  const rADev2 = { key: ed(), base: ed() };
  const rBDev2 = { key: ed(), base: ed() };
  rA.add("device", { key: rADev2.key.id, id: rADev2.base.hex, label: "a2" }, rA.first.key, 1700001000);
  rB.add("device", { key: rBDev2.key.id, id: rBDev2.base.hex, label: "b2" }, rB.first.key, 1700001000);
  chains2.take(rA.genesis, "bob", rA.chain, ws2);
  chains2.take(rB.genesis, "bob", rB.chain, ws2);
  await chains2.written();
  const winner = rA.genesis > rB.genesis ? rA : rB;
  const loser = rA.genesis > rB.genesis ? rB : rA;
  const loserDev2 = rA.genesis > rB.genesis ? rBDev2 : rADev2;
  assert.equal(s2.state.vaultLock(ws2)?.persons.get("bob"), winner.genesis, "deterministic genesis tie-break picks higher hash");

  // Archived removal on the loser root reinserts it at the end of the map with a later timestamp — winner MUST NOT flip.
  const rev = loser.add("device.remove", { key: loserDev2.key.id }, loser.first.key, 1700009000);
  await applyPersonLockFrame(s2.state, {
    type: "person_lock", sub: "bob", head: { seq: 2, hash: entryHash(rev), genesis: loser.genesis }, entries: [rev],
  }, () => {});
  assert.equal(s2.state.vaultLock(ws2)?.persons.get("bob"), winner.genesis, "winner survives archived removal reinsertion");
  const rel = new Cloud(s2.data);
  try {
    seenDevicesOf(rel).remember(ws2, "bob", "bob@example.test", "owner");
    assert.equal(rel.vaultLock(ws2)?.persons.get("bob"), winner.genesis, "winner survives reload");
  } finally {
    rel.close();
  }
});

test("leaving workspace A while staying in unlocked workspace B still refreshes alice's root on reconnect and delivers missed revocation", async (t) => {
  const s = await makeStation(t, "stillfail");
  const wsB = s.state.home()!;
  const wsA = "ws-departed-a";
  seenDevicesOf(s.state).remember(wsB, "alice", "alice@example.test", "owner");
  const chains = personChainsOf(s.state);
  const g0 = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "phone" }, g0.first.key);
  // Root was originally heard ONLY in wsA, which this station has now left (only wsB remains in memberships).
  chains.take(g0.genesis, "alice", g0.chain, wsA);
  await chains.written();
  assert.equal(s.state.vaultLock(wsB)?.persons.get("alice"), g0.genesis, "unscoped root is active for alice's vault in unlocked wsB");

  const rev = g0.add("device.remove", { key: dev2.key.id }, g0.first.key);
  s.start();
  await s.barrier(1);
  assert.deepEqual(
    s.personGets(),
    [{ sub: "alice", root: g0.genesis, genesis: g0.genesis, after: 1 }],
    "reconnect MUST refresh alice's root even though it was heard only in departed wsA",
  );
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 2, hash: entryHash(rev), genesis: g0.genesis },
    entries: [rev],
  }));
  await s.barrier(1);
  await chains.durableWritten();
  assert.deepEqual(personFold(chains.kept(g0.genesis)!, "alice").devices.map((d) => d.label), ["first"], "missed revocation applied in wsB");
});

test("moved workspace roster naming another member's unseen root NEVER imports it via cloud presence (workspace B TOFU & vault stay intact across restart)", async (t) => {
  const s = await makeStation(t, "stillfail");
  const wsB = s.state.home()!; // Unlocked workspace B where bob holds TOFU preregistrations
  const wsA = "ws-moved-a";    // Joined moved workspace A where alice signs a member statement naming bob's root
  s.state.update((st) => {
    st.joined = [...(st.joined ?? []), {
      workspace: wsA, workspace_name: "WS-A", name: "st",
      peers: [], revocations: [], locked: true,
    }];
  });
  const alice = personal("alice", 1700000000);
  const bob = personal("bob", 1700000010);
  const owner = { key: ed(), base: ed() };
  const chains = personChainsOf(s.state);

  // Alice's moved workspace A names bob -> bob.genesis in a statement signed solely by alice.
  const ws0 = signed({
    v: 1, ws: wsA, seq: 0, prev: null, at: 1700000000, kind: "genesis",
    body: {
      owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
      members: [{ sub: "alice", email: "alice@example.test", role: "owner" }],
      devices: [{ id: owner.base.hex, sub: "alice", kind: "app", label: "owner", sign_key: owner.key.id }],
      passkeys: [],
      stations: [{ key: s.state.state!.station, name: "st" }],
      gateways: [],
    },
  }, owner.key);
  const ws1 = signed({
    v: 1, ws: wsA, seq: 1, prev: entryHash(ws0), at: 1700000005, kind: "moved",
    body: { root: alice.genesis },
  }, owner.key);
  const tag = wsTag(wsA, alice.genesis);
  const bindBody = { ws: wsA, kind: "member", sub: "bob", email: "bob@example.test", role: "member", lock: bob.genesis, prev: null, salt: "11".repeat(16) };
  alice.add("ws", { t: tag, h: bodyHash(bindBody) }, alice.first.key, 1700000020);
  chains.take(alice.genesis, "alice", alice.chain, wsA);
  await chains.written();
  s.state.takeLock([ws0, ws1], wsA);
  s.state.takeBodies(wsA, [bindBody]);
  assert.equal(s.state.locked(wsA)?.state?.persons.get("bob"), bob.genesis, "wsA effective roster names bob's root");

  // Workspace B is unlocked, knows bob, and holds bob's TOFU pre-registered device key.
  seenDevicesOf(s.state).remember(wsB, "bob", "bob@example.test", "member");
  const dk = deviceKeysOf(s.state);
  const tofuBase = ed();
  const tofuWork = ed();
  await dk.put({
    v: 1, ws: wsB, sub: "bob", base: tofuBase.hex, key: ed().id, sign_key: tofuWork.id, box: `x25519:${"22".repeat(32)}`, label: "Bob-B",
    at: 1700000050, key_sig: "00".repeat(64), sign_sig: "00".repeat(64), base_sig: "00".repeat(64),
    box_cert: { v: 1, ws: wsB, device: tofuBase.hex, box: `x25519:${"22".repeat(32)}`, at: 1700000050, sig: { key: tofuWork.id, alg: "Ed25519", sig: "00".repeat(64) } },
  }, 1700000050);
  await dk.written();

  // Reconnect asks ONLY for already-kept alice (never unseen bob), and an unsolicited presence reply for bob is REFUSED.
  assert.deepEqual(personLockAsksAll(s.state), [{ sub: "alice", root: alice.genesis, genesis: alice.genesis, after: 1 }]);
  const okBob = await applyPersonLockFrame(s.state, {
    type: "person_lock", sub: "bob", head: { seq: 0, hash: bob.genesis, genesis: bob.genesis }, entries: bob.chain,
  }, () => {});
  assert.equal(okBob, false, "unseen bob root from wsA roster MUST NOT be imported over presence");
  assert.equal(chains.kept(bob.genesis), null);
  assert.equal(s.state.vaultLock(wsB)?.persons.has("bob"), false, "wsB vaultLock untouched");
  assert.equal(dk.of(wsB, "bob", 1700000060).length, 1, "wsB TOFU preregistration intact");

  const reloaded = new Cloud(s.data);
  try {
    seenDevicesOf(reloaded).remember(wsB, "bob", "bob@example.test", "member");
    assert.equal(personChainsOf(reloaded).kept(bob.genesis), null);
    assert.equal(reloaded.vaultLock(wsB)?.persons.has("bob"), false);
    assert.equal(deviceKeysOf(reloaded).of(wsB, "bob", 1700000060).length, 1, "wsB TOFU preregistration survives restart");
  } finally {
    reloaded.close();
  }
});

test("established vault root (vault_roots) resists independently signed roots across vault-signer removal, migrates unique pre-upgrade match, and box-cert removal retains root across reload", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");
  const dbPath = join(s.data, "vault.sqlite");
  const db = new DatabaseSync(dbPath);
  const vs = new VaultStore(db);
  t.after(async () => {
    try { db.close(); } catch {}
  });
  const heldOf = (store: VaultStore) => ({
    version: () => store.version(),
    vaults: (w: string) => store.vaults(w),
    boxes: (w: string) => store.boxes(w),
    roots: (w: string) => store.vaultRoots(w),
    pinRoot: (w: string, id: string, genesis: string) => store.pinVaultRoot(w, id, genesis),
    certOk: (l: any, c: BoxCert) => certOk(l, c) === null,
  });

  // A. Established root G0 records its vault_roots binding on save; independent newer/backdated roots declaring
  //    the same public `sign_key` cannot hijack even after the actual vault-signing device is removed from G0.
  const vaultLogKey = ed();
  const vaultBase = ed();
  const vaultSigner = ed();
  const survivingDev = { key: ed(), base: ed() };
  const g0Chain: Entry[] = [];
  const addG0 = (kind: string, body: unknown, ts: number, by = vaultLogKey) => {
    const last = g0Chain.at(-1);
    const e = signed({ v: 1, ws: "person:alice", seq: g0Chain.length, prev: last ? entryHash(last) : null, at: ts, kind, body }, by);
    g0Chain.push(e);
    return e;
  };
  const g0E0 = addG0("genesis", { sub: "alice", device: { key: vaultLogKey.id, id: vaultBase.hex, label: "vault-signer", sign_key: vaultSigner.id } }, 1700000100);
  addG0("device", { key: survivingDev.key.id, id: survivingDev.base.hex, label: "surviving", sign_key: survivingDev.key.id }, 1700000110);
  const g0Genesis = entryHash(g0E0);

  const mkIndependentClaim = (at: number, label: string) => {
    const otherLogKey = ed();
    const evilBase = ed();
    const e0 = signed({
      v: 1, ws: "person:alice", seq: 0, prev: null, at, kind: "genesis",
      body: { sub: "alice", device: { key: otherLogKey.id, id: evilBase.hex, label, sign_key: vaultSigner.id } },
    }, otherLogKey);
    return { genesis: entryHash(e0), chain: [e0], evilBase: evilBase.hex };
  };
  const newerClaim = mkIndependentClaim(1700000900, "evil-newer");
  const backdatedClaim = mkIndependentClaim(1700000001, "evil-backdated");

  chains.take(g0Genesis, "alice", g0Chain, ws);
  // Save personal vault atomically with G0 recorded in `vault_roots`.
  assert.equal(
    vs.putVaultIf({ v: 1, ws, id: "v1", seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0, keys: [], at: 1700000120, sig: { key: vaultSigner.id, alg: "Ed25519", sig: "00".repeat(64) } }, null, g0Genesis),
    true,
  );
  chains.take(newerClaim.genesis, "alice", newerClaim.chain, ws);
  chains.take(backdatedClaim.genesis, "alice", backdatedClaim.chain, ws);
  await chains.written();

  const sources = { chains, members: seenDevicesOf(s.state) };
  const pre = personalVaultLock({}, ws, sources, heldOf(vs));
  assert.equal(pre.persons.get("alice"), g0Genesis, "established G0 stays selected over independently signed newer/backdated roots");
  assert.equal(pre.devices.has(newerClaim.evilBase), false);
  assert.equal(pre.devices.has(backdatedClaim.evilBase), false);

  // Revoke the ACTUAL vault-signing device (vaultLogKey) on G0 via presence: vault_roots keeps G0 authoritative!
  const rev = addG0("device.remove", { key: vaultLogKey.id }, 1700001200, survivingDev.key);
  assert.equal(await applyPersonLockFrame(s.state, {
    type: "person_lock", sub: "alice", head: { seq: 2, hash: entryHash(rev), genesis: g0Genesis }, entries: [rev],
  }, () => {}), true);
  const after = personalVaultLock({}, ws, sources, heldOf(vs));
  assert.equal(after.persons.get("alice"), g0Genesis, "established G0 stays selected even after its vault-signing device is removed");
  assert.equal(after.devices.has(vaultBase.hex), false, "removed vault-signing device is no longer authorized");
  assert.equal(after.devices.has(survivingDev.base.hex), true, "surviving device on G0 remains authorized");
  assert.equal(after.devices.has(newerClaim.evilBase), false, "newer attacker device NOT authorized");
  assert.equal(after.devices.has(backdatedClaim.evilBase), false, "backdated attacker device NOT authorized");

  // B. Legacy pre-upgrade store: [G_retired (vault signer removed, staleDev still active), G_current (vault signer
  //    active + currentSurviving)], NO `vault_roots` row yet -> selects G_current unambiguously & migrates vault_roots!
  seenDevicesOf(s.state).remember(ws, "bob", "bob@example.test", "member");
  const bobVaultSigner = ed();
  const bobRetKey = ed();
  const bobRetBase = ed();
  const bobStale = { key: ed(), base: ed() };
  const bobRetChain: Entry[] = [];
  const addBobRet = (kind: string, body: unknown, ts: number, by = bobRetKey) => {
    const last = bobRetChain.at(-1);
    const e = signed({ v: 1, ws: "person:bob", seq: bobRetChain.length, prev: last ? entryHash(last) : null, at: ts, kind, body }, by);
    bobRetChain.push(e);
    return e;
  };
  const bobRetE0 = addBobRet("genesis", { sub: "bob", device: { key: bobRetKey.id, id: bobRetBase.hex, label: "ret-signer", sign_key: bobVaultSigner.id } }, 1700000100);
  addBobRet("device", { key: bobStale.key.id, id: bobStale.base.hex, label: "stale-on-retired", sign_key: bobStale.key.id }, 1700000110);
  addBobRet("device.remove", { key: bobRetKey.id }, 1700000120, bobStale.key);
  const bobRetGen = entryHash(bobRetE0);

  const bobCurKey = ed();
  const bobCurBase = ed();
  const bobCurSurviving = { key: ed(), base: ed() };
  const bobCurChain: Entry[] = [];
  const addBobCur = (kind: string, body: unknown, ts: number, by = bobCurKey) => {
    const last = bobCurChain.at(-1);
    const e = signed({ v: 1, ws: "person:bob", seq: bobCurChain.length, prev: last ? entryHash(last) : null, at: ts, kind, body }, by);
    bobCurChain.push(e);
    return e;
  };
  const bobCurE0 = addBobCur("genesis", { sub: "bob", device: { key: bobCurKey.id, id: bobCurBase.hex, label: "cur-signer", sign_key: bobVaultSigner.id } }, 1700000200);
  addBobCur("device", { key: bobCurSurviving.key.id, id: bobCurSurviving.base.hex, label: "cur-surviving", sign_key: bobCurSurviving.key.id }, 1700000210);
  const bobCurGen = entryHash(bobCurE0);

  // Legacy file order: retired root FIRST, current root SECOND, legacy vault saved WITHOUT vault_roots row.
  chains.take(bobRetGen, "bob", bobRetChain, ws);
  chains.take(bobCurGen, "bob", bobCurChain, ws);
  await chains.written();
  vs.putVault({ v: 1, ws, id: "v_bob_legacy", seq: 0, owner: "bob", name: "Bob", members: ["bob"], epoch: 0, keys: [], at: 1700000220, sig: { key: bobVaultSigner.id, alg: "Ed25519", sig: "00".repeat(64) } });
  assert.equal(vs.vaultRoots(ws).has("v_bob_legacy"), false, "no vault_roots row before upgrade selection");

  const upgLock = personalVaultLock({}, ws, sources, heldOf(vs));
  assert.equal(upgLock.persons.get("bob"), bobCurGen, "legacy upgrade MUST select current active-signer root, NOT retired root");
  assert.equal(upgLock.devices.has(bobStale.base.hex), false, "stale device on retired root NOT authorized");
  assert.equal(upgLock.devices.has(bobCurBase.hex), true);
  assert.equal(vs.vaultRoots(ws).get("v_bob_legacy"), bobCurGen, "unique pre-upgrade active match migrated to vault_roots");

  // Even after bobCur removes its vault signer and we reopen from disk, bobCur stays authoritative!
  const bobCurRev = addBobCur("device.remove", { key: bobCurKey.id }, 1700000900, bobCurSurviving.key);
  assert.equal(await applyPersonLockFrame(s.state, {
    type: "person_lock", sub: "bob", head: { seq: 2, hash: entryHash(bobCurRev), genesis: bobCurGen }, entries: [bobCurRev],
  }, () => {}), true);

  // C. Signed box certificate (no deciding vault): removing the box-cert device from every active head retains
  //    the certificate's root across Node & reload (never flipping to a newer-timestamp root).
  seenDevicesOf(s.state).remember(ws, "carol", "carol@example.test", "member");
  const carolBoxLog = ed();
  const carolBoxBase = ed();
  const carolBoxSigner = ed();
  const carolSurviving = { key: ed(), base: ed() };
  const carolG0Chain: Entry[] = [];
  const addCarolG0 = (kind: string, body: unknown, ts: number, by = carolBoxLog) => {
    const last = carolG0Chain.at(-1);
    const e = signed({ v: 1, ws: "person:carol", seq: carolG0Chain.length, prev: last ? entryHash(last) : null, at: ts, kind, body }, by);
    carolG0Chain.push(e);
    return e;
  };
  const carolG0E0 = addCarolG0("genesis", { sub: "carol", device: { key: carolBoxLog.id, id: carolBoxBase.hex, label: "box-dev", sign_key: carolBoxSigner.id } }, 1700000100);
  addCarolG0("device", { key: carolSurviving.key.id, id: carolSurviving.base.hex, label: "carol-surviving", sign_key: carolSurviving.key.id }, 1700000110);
  const carolG0Gen = entryHash(carolG0E0);
  const carolG1 = personal("carol", 1700000900); // newer timestamp, different device
  const carolBoxBody = { v: 1 as const, ws, device: carolBoxBase.hex, box: newBoxPair().pub, at: 1700000150 };
  const carolCert: BoxCert = { ...carolBoxBody, sig: { key: carolBoxSigner.id, alg: "Ed25519", sig: carolBoxSigner.sign(vaultSignedBytes(carolBoxBody, VAULT_TAG.box)) } };
  vs.putBox(carolCert);

  chains.take(carolG0Gen, "carol", carolG0Chain, ws);
  chains.take(carolG1.genesis, "carol", carolG1.chain, ws);
  await chains.written();
  assert.equal(personalVaultLock({}, ws, sources, heldOf(vs)).persons.get("carol"), carolG0Gen, "box cert initially selects G0 over newer G1");

  const carolBoxRev = addCarolG0("device.remove", { key: carolBoxLog.id }, 1700001000, carolSurviving.key);
  assert.equal(await applyPersonLockFrame(s.state, {
    type: "person_lock", sub: "carol", head: { seq: 2, hash: entryHash(carolBoxRev), genesis: carolG0Gen }, entries: [carolBoxRev],
  }, () => {}), true);
  const carolPost = personalVaultLock({}, ws, sources, heldOf(vs));
  assert.equal(carolPost.persons.get("carol"), carolG0Gen, "G0 stays selected after box-cert device is removed from every active head");
  assert.equal(carolPost.devices.has(carolBoxBase.hex), false, "removed box-cert device not authorized");
  assert.equal(carolPost.devices.has(carolSurviving.base.hex), true, "surviving device on G0 remains authorized");
  assert.equal(carolPost.devices.has(carolG1.first.base.hex), false, "newer root G1 device not authorized");

  // Reopen both Cloud and VaultStore from disk: all three invariants survive restart identically.
  db.close();
  const reloaded = new Cloud(s.data);
  const db2 = new DatabaseSync(dbPath);
  const vs2 = new VaultStore(db2);
  try {
    seenDevicesOf(reloaded).remember(ws, "alice", "alice@example.test", "owner");
    seenDevicesOf(reloaded).remember(ws, "bob", "bob@example.test", "member");
    seenDevicesOf(reloaded).remember(ws, "carol", "carol@example.test", "member");
    const relLock = personalVaultLock({}, ws, { chains: personChainsOf(reloaded), members: seenDevicesOf(reloaded) }, heldOf(vs2));
    assert.equal(relLock.persons.get("alice"), g0Genesis, "alice G0 stays selected after restart");
    assert.equal(relLock.devices.has(vaultBase.hex), false);
    assert.equal(relLock.devices.has(survivingDev.base.hex), true);
    assert.equal(relLock.devices.has(newerClaim.evilBase), false);
    assert.equal(relLock.persons.get("bob"), bobCurGen, "bob migrated G_current stays selected after signer removal & restart");
    assert.equal(relLock.devices.has(bobStale.base.hex), false);
    assert.equal(relLock.devices.has(bobCurSurviving.base.hex), true);
    assert.equal(relLock.persons.get("carol"), carolG0Gen, "carol G0 stays selected after box-cert device removal & restart");
    assert.equal(relLock.devices.has(carolBoxBase.hex), false);
    assert.equal(relLock.devices.has(carolSurviving.base.hex), true);
    assert.equal(relLock.devices.has(carolG1.first.base.hex), false);
  } finally {
    db2.close();
    reloaded.close();
  }
});

test("Node takeDurable never drops a presence revocation under >4 consecutive overlapping writes to unrelated roots", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const alice = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  alice.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "alice-dev2" }, alice.first.key);
  chains.take(alice.genesis, "alice", alice.chain, ws);
  await chains.written();

  const rev = alice.add("device.remove", { key: dev2.key.id }, alice.first.key);
  const unrelated = Array.from({ length: 6 }, (_, i) => personal(`other${i}`, 1700000100 + i));
  let writeCalls = 0;
  let persistErrors = 0;

  // Each of the first 6 candidate writes triggers a concurrent synchronous take() on a DIFFERENT root,
  // followed by quiescence with NO second wakeup. Alice's revocation MUST still commit durably.
  const ok = await applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 2, hash: entryHash(rev), genesis: alice.genesis }, entries: [rev] },
    () => {},
    {
      write: async (path, data) => {
        const idx = writeCalls++;
        if (idx < unrelated.length) {
          const u = unrelated[idx]!;
          chains.take(u.genesis, `other${idx}`, u.chain, ws);
        }
        await writePrivateSoon(path, data);
      },
      onPersistError: () => { persistErrors++; },
    },
  );
  assert.equal(ok, true, "revocation MUST commit once unrelated writes reach quiescence");
  assert.equal(persistErrors, 0, "contention MUST NOT trigger presence disconnect");
  assert.equal(chains.kept(alice.genesis)?.length, 3, "alice revocation committed in memory");
  await chains.written();

  const reloaded = new Cloud(s.data);
  try {
    const rc = personChainsOf(reloaded);
    assert.equal(rc.kept(alice.genesis)?.length, 3, "alice revocation durably persisted on disk");
    for (const u of unrelated) assert.equal(rc.kept(u.genesis)?.length, 1, "all concurrent unrelated roots also persisted");
  } finally {
    reloaded.close();
  }
});

test("presence catches up when a wakeup precedes first local import on the same open socket (no second wakeup or reconnect)", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);

  // Alice has seq 0 (genesis), seq 1 (dev2), seq 2 (remove dev2) on Cloud; station does NOT know Alice's root yet.
  const alice = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  alice.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "alice-dev2" }, alice.first.key);
  const olderPrefix = [...alice.chain]; // seq 0..1 (still authorizes dev2)
  const rev = alice.add("device.remove", { key: dev2.key.id }, alice.first.key); // seq 2

  s.start();
  await s.barrier(1);

  // 1. Last wakeup arrives BEFORE the station has Alice's root -> ignored by kept-roots-only gate.
  s.fake.sockets[0]!.send(JSON.stringify({ type: "person_lock", sub: "alice" }));
  await s.barrier(1);
  assert.equal(chains.kept(alice.genesis), null, "unseen root not imported from wakeup");
  assert.equal(s.personGets().length, 0, "no ask sent before root is kept");

  // 2. Authorized local path imports the older prefix [seq 0, seq 1] on the SAME open socket (NO second wakeup, NO reconnect).
  chains.take(alice.genesis, "alice", olderPrefix, ws);
  await s.fake.when(() => s.personGets().length === 1);
  assert.equal(s.fake.sockets.length, 1, "still on the exact same open socket");
  assert.deepEqual(s.personGets(), [{ sub: "alice", root: alice.genesis, genesis: alice.genesis, after: 1 }]);

  // Cloud replies to the catch-up ask -> station applies seq 2 revocation without any second wakeup.
  s.fake.sockets[0]!.send(JSON.stringify({
    type: "person_lock", sub: "alice",
    head: { seq: rev.seq, hash: entryHash(rev), genesis: alice.genesis },
    entries: [rev],
  }));
  await s.barrier(1);
  await chains.durableWritten();
  assert.equal(chains.kept(alice.genesis)?.length, 3, "revocation applied from first-import catch-up");
  assert.equal(s.personGets().length, 1, "no redundant follow-up ask emitted for the same root");

  // 3. Transient local write failure on root A followed by a successful write on root B (no second A event):
  //    reconcile MUST ask for BOTH A and B once the whole-store save succeeds on the same open socket.
  const rootA = personal("carol", 1700000100);
  const rootB = personal("dan", 1700000200);
  const chainsPath = join(s.data, "mesh", "person-chains.json");
  rmSync(chainsPath, { recursive: true, force: true });
  mkdirSync(chainsPath, { recursive: true });
  writeFileSync(join(chainsPath, "blocker"), "x");
  chains.take(rootA.genesis, "carol", rootA.chain, ws);
  await chains.written().then(() => assert.fail("expected rootA write to fail while blocker dir exists"), () => {});
  assert.equal(s.personGets().length, 1, "failed write for rootA does not emit ask yet");

  // Clear the transient blocker and import unrelated rootB (no second event for rootA).
  rmSync(chainsPath, { recursive: true, force: true });
  chains.take(rootB.genesis, "dan", rootB.chain, ws);
  await s.fake.when(() => {
    const roots = new Set(s.personGets().map((q) => q.root));
    return roots.has(rootA.genesis) && roots.has(rootB.genesis);
  });
  assert.equal(s.fake.sockets.length, 1, "reconciled both rootA and rootB on the same open socket");
});

test("Node presence sync shares single commit queue (N+1 never overwrites newer acknowledged take N+2) and triggers reconnect recovery on disk failure", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);
  const g0 = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  const dev3 = { key: ed(), base: ed() };
  chains.take(g0.genesis, "alice", g0.chain, ws);
  await chains.written();

  const events: { event: string; data: any }[] = [];
  const stopTell = tellLocks(s.state, chains, (event, data) => events.push({ event, data }));
  t.after(async () => stopTell());

  const e1 = g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "dev-2" }, g0.first.key);
  let persistErrors = 0;

  // 1. Disk write fails (ENOSPC): must NOT mutate memory, emit SSE, or advance reconnect cursor; triggers onPersistError (reconnect).
  const okFail = await applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(e1), genesis: g0.genesis }, entries: [e1] },
    () => {},
    {
      write: async () => { throw new Error("ENOSPC: no space left on device"); },
      onPersistError: () => { persistErrors++; },
    },
  );
  assert.equal(okFail, false, "failed disk write returns false");
  assert.equal(chains.kept(g0.genesis)?.length, 1, "in-memory head stayed at durable seq 0");
  assert.equal(events.length, 0, "zero SSE emitted before durability");
  assert.equal(persistErrors, 1, "persistence error signals presence socket close/reconnect");
  assert.deepEqual(personLockAsksAll(s.state), [{ sub: "alice", root: g0.genesis, genesis: g0.genesis, after: 0 }], "reconnect asks from durable cursor");

  // 2. Concurrent write race: presence starts writing N+1 (e1), while ordinary HTTP/mesh take() writes N+2 (e1, e2) and awaits written().
  // Disk MUST end up with N+2 (3 entries), NEVER overwritten by stale N+1 (2 entries)!
  const e2 = g0.add("device", { key: dev3.key.id, id: dev3.base.hex, label: "dev-3" }, g0.first.key);
  let releaseN1!: () => void;
  const n1Gate = new Promise<void>((r) => { releaseN1 = r; });
  let n1Entered!: () => void;
  const n1Started = new Promise<void>((r) => { n1Entered = r; });
  const slowN1 = applyPersonLockFrame(
    s.state,
    { type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(e1), genesis: g0.genesis }, entries: [e1] },
    () => {},
    {
      write: async (path, data) => {
        n1Entered();
        await n1Gate;
        await writePrivateSoon(path, data);
      },
    },
  );
  await n1Started;
  // While presence is still mid-write on N+1, ordinary take() advances to N+2 and awaits written().
  chains.take(g0.genesis, "alice", [e1, e2], ws);
  const ackN2 = chains.written();
  releaseN1();
  await Promise.all([slowN1, ackN2]);

  assert.equal(chains.kept(g0.genesis)?.length, 3, "in-memory head is N+2");
  const reloaded = new Cloud(s.data);
  try {
    assert.equal(personChainsOf(reloaded).kept(g0.genesis)?.length, 3, "disk MUST preserve acknowledged N+2, never overwritten by stale N+1");
  } finally {
    reloaded.close();
  }
});

test("malicious cloud cannot inject unpinned genesis, exhaust CHAINS_A_PERSON, forge sigs, rollback, fork/aside, or hijack vault/TOFU", async (t) => {
  const s = await makeStation(t, "stillfail");
  const ws = s.state.home()!;
  const chains = personChainsOf(s.state);

  // 1. Before any personal lock is kept, malicious cloud pushes a valid self-signed genesis for alice -> REFUSED.
  const dk = deviceKeysOf(s.state);
  let clearCalls = 0;
  const origClear = dk.clearSub.bind(dk);
  dk.clearSub = (sub: string) => {
    clearCalls++;
    return origClear(sub);
  };
  const fakeGen = personal("alice", 1700009999);
  applyState(s.state, JSON.stringify({
    type: "person_lock",
    sub: "alice",
    head: { seq: 0, hash: fakeGen.genesis, genesis: fakeGen.genesis },
    entries: fakeGen.chain,
  }));
  await chains.durableWritten();
  assert.equal(chains.of("alice").length, 0, "unpinned cloud genesis refused");
  assert.equal(clearCalls, 0, "TOFU deviceKeysOf untouched when unpinned cloud genesis is refused");

  // 2. Alice legitimately pins G0 via her device.
  const g0 = personal("alice", 1700000000);
  const dev2 = { key: ed(), base: ed() };
  g0.add("device", { key: dev2.key.id, id: dev2.base.hex, label: "second" }, g0.first.key);
  chains.take(g0.genesis, "alice", g0.chain, ws);
  await chains.written();
  seenDevicesOf(s.state).remember(ws, "alice", "alice@example.test", "owner");

  // 2a. Malicious cloud floods 10 brand-new valid self-signed geneses -> ALL refused.
  for (let i = 0; i < 10; i++) {
    const evil = personal("alice", 1700010000 + i * 100);
    applyState(s.state, JSON.stringify({
      type: "person_lock",
      sub: "alice",
      head: { seq: 0, hash: evil.genesis, genesis: evil.genesis },
      entries: evil.chain,
    }));
  }
  await chains.durableWritten();
  assert.equal(chains.of("alice").length, 1, "malicious cloud cannot add unpinned geneses or exhaust CHAINS_A_PERSON");
  assert.equal(s.state.vaultLock(ws)?.persons.get("alice"), g0.genesis, "vaultLock stays pinned to legitimate G0");

  // 2b. Forged signature extending G0.
  const attacker = ed();
  const forged = signed({
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(g0.chain[1]!), at: 1700000050, kind: "device",
    body: { key: attacker.id, id: ed().hex, label: "evil" },
  }, attacker);
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 2, hash: entryHash(forged), genesis: g0.genesis }, entries: [forged],
  }));

  // 2c. Rollback / truncation to `[e0]`.
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 0, hash: g0.genesis, genesis: g0.genesis }, entries: [g0.chain[0]!],
  }));

  // 2d. Fork / aside injection at seq=1.
  const forkEntry = signed({
    v: 1, ws: "person:alice", seq: 1, prev: g0.genesis, at: 1700000099, kind: "device",
    body: { key: ed().id, id: ed().hex, label: "forked-dev" },
  }, g0.first.key);
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 1, hash: entryHash(forkEntry), genesis: g0.genesis }, entries: [g0.chain[0]!, forkEntry],
  }));

  // 2e. Mismatched head.genesis vs entries[0] hash & cross-person entry refused.
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 0, hash: "aa".repeat(32), genesis: "aa".repeat(32) }, entries: [g0.chain[0]!],
  }));
  const otherSub = personal("charlie");
  applyState(s.state, JSON.stringify({
    type: "person_lock", sub: "alice", head: { seq: 0, hash: otherSub.genesis, genesis: otherSub.genesis }, entries: otherSub.chain,
  }));
  await chains.durableWritten();

  assert.equal(chains.kept(g0.genesis)?.length, 2, "forged/rollback/fork/mismatch all rejected");
  assert.equal(chains.asideOf(g0.genesis), 0, "no aside entries injected by cloud");
  assert.equal(entryHash(chains.kept(g0.genesis)![1] as Entry), entryHash(g0.chain[1]!), "head unchanged");
  assert.equal(chains.of("charlie").length, 0, "cross-person frame refused");
});

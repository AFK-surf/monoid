// A person's own lock as the rules read it (shared/lock.ts, which the cloud decides by): only a member's own device
// binds it to them, a chain holds only as signed by a device on it, and a workspace whose lock moved to its people's
// own locks under an older build's rules still reads as it did.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { test } from "node:test";
import { type Entry, apply, entryHash, genesis, personFold, signedBytes, state4, state4Moved } from "../../shared/lock.ts";
import * as movedWorld from "./support/lock/moved-world.ts";

const WS = "w1";

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
}
type Key = ReturnType<typeof ed>;
const signed = (e: Omit<Entry, "sig">, key: Key): Entry => ({ ...e, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(entryHash(e as Entry))) } } as Entry);
const next = (s: { seq: number; head: string }, kind: string, body: unknown): Omit<Entry, "sig"> => ({ v: 1, ws: WS, seq: s.seq + 1, prev: s.head, at: 1000, kind, body });

/// A workspace: owner alice, admin bob, member carol, each with a device that signs.
function workspace() {
  const p = (sub: string) => ({ sub, signer: ed(), base: ed() });
  const alice = p("alice"), bob = p("bob"), carol = p("carol");
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "a@x", role: "owner" }, { sub: "bob", email: "b@x", role: "admin" }, { sub: "carol", email: "c@x", role: "member" }],
    devices: [alice, bob, carol].map((d) => ({ id: d.base.hex, sub: d.sub, kind: "app", label: d.sub, sign_key: d.signer.id })),
    passkeys: [], stations: [], gateways: [],
  };
  return { alice, bob, carol, state: genesis(signed({ v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body }, alice.signer)) };
}

/// A person's lock: `chain`, entries of it as made so far.
function personal(sub: string) {
  const first = { key: ed(), base: ed() };
  const chain: Entry[] = [];
  const add = (kind: string, body: unknown, by: Key) => {
    const last = chain[chain.length - 1];
    chain.push(signed({ v: 1, ws: `person:${sub}`, seq: chain.length, prev: last ? entryHash(last) : null, at: 1000, kind, body }, by));
  };
  add("genesis", { sub, device: { key: first.key.id, id: first.base.hex, label: "first" } }, first.key);
  return { first, chain, add };
}
const genesisOf = (chain: Entry[]) => entryHash(chain[0]!);

test("only a member's own device binds them to a lock", () => {
  const w = workspace();
  const lock = personal("carol");
  const bind = (sub: string) => ({ sub, person: genesisOf(lock.chain) });
  // Their own.
  const bound = apply(w.state, signed(next(w.state, "person", bind("carol")), w.carol.signer), 2000);
  assert.equal(bound.persons.get("carol"), genesisOf(lock.chain));
  // Another member's, or an admin's, or the owner's: no one binds someone else.
  assert.throws(() => apply(w.state, signed(next(w.state, "person", bind("alice")), w.carol.signer), 2000), /bind only themselves/);
  assert.throws(() => apply(w.state, signed(next(w.state, "person", bind("carol")), w.bob.signer), 2000), /bind only themselves/);
  assert.throws(() => apply(w.state, signed(next(w.state, "person", bind("carol")), w.alice.signer), 2000), /bind only themselves/);
  // A device an admin put in under carol's name is not her own: stays in the chain, and binds no one.
  const planted = ed(), plantedBase = ed();
  const withPlanted = apply(w.state, signed(next(w.state, "device", { id: plantedBase.hex, sub: "carol", kind: "app", label: "x", sign_key: planted.id }), w.bob.signer), 2000);
  assert.throws(() => apply(withPlanted, signed(next(withPlanted, "person", bind("carol")), planted), 2000), /bind only themselves/);
  // Not a lock's name, not a member.
  assert.throws(() => apply(w.state, signed(next(w.state, "person", { sub: "carol", person: "nope" }), w.carol.signer), 2000), /genesis's hash/);
  assert.throws(() => apply(w.state, signed(next(w.state, "person", { sub: "dan", person: genesisOf(lock.chain) }), w.carol.signer), 2000), /member's/);
  // Taken out of the workspace, the binding goes too.
  const removed = apply(bound, signed(next(bound, "member.remove", { sub: "carol" }), w.alice.signer), 2000);
  assert.equal(removed.persons.has("carol"), false);
});

test("a chain holds only as signed by a device on it", () => {
  const lock = personal("carol");
  const second = { key: ed(), base: ed() };
  lock.add("device", { key: second.key.id, id: second.base.hex, label: "second" }, lock.first.key);
  assert.deepEqual(personFold(lock.chain, "carol").devices.map((d) => d.label).sort(), ["first", "second"]);
  assert.throws(() => personFold(lock.chain, "alice"), /another lock/);
  assert.throws(() => personFold(lock.chain.slice(1), "carol"), /genesis|follow/);
  const stranger = ed();
  const forged = personal("carol");
  forged.add("device", { key: stranger.id, id: ed().hex, label: "x" }, stranger);
  assert.throws(() => personFold(forged.chain, "carol"), /not signed by a device/);
  const lastGoes = personal("carol");
  lastGoes.add("device.remove", { key: lastGoes.first.key.id }, lastGoes.first.key);
  assert.throws(() => personFold(lastGoes.chain, "carol"), /its last/);
  const changed = [...lock.chain];
  changed[1] = { ...changed[1]!, body: { key: stranger.id, id: second.base.hex, label: "x" } };
  assert.throws(() => personFold(changed, "carol"), /signature invalid|follow/);
});

/// The build-9040 world's clock, in seconds.
const NOW = 2_000_000;

test("a workspace that moved under build 9040's rules, everything said in its people's logs: the same state as those rules gave, but for a web page of the chain's that move shut out", () => {
  const { WS, ed, handover, signed, world } = movedWorld;
  const w = world();
  const said = handover(w);
  // after that move: alice takes carol out by her admit alone, makes bob a member (removal, admit) and takes station s1
  // out by its statement alone, each naming what was in force then (none names the `moved`)
  w.alice.say("member.remove", { sub: "carol", cancels: [said.carol.h] });
  w.alice.say("member.remove", { sub: "bob", cancels: [said.bob.h] });
  w.alice.say("member", { sub: "bob", email: "bob@x", lock: w.bob.genesis, role: "member" });
  w.alice.say("station.remove", { key: w.stations[1]!.hex, cancels: [said.s1.h] });
  const chains = [w.alice, w.bob, w.carol].map((l) => l.entries);
  const bodies = [w.alice, w.bob, w.carol].flatMap((l) => [...l.bodies.values()]);
  const said4 = (s: any) => ({ members: [...s.members].sort(), persons: [...s.persons].sort(), devices: [...s.devices.keys()].sort(), stations: [...s.stations.keys()].sort(), settings: [s.origins, s.rp_id] });
  const old = state4(WS, w.alice.genesis, chains, bodies, NOW);
  const now = state4Moved(WS, [w.first, w.moved], chains, bodies, NOW);
  assert.equal(old.on, "on");
  assert.equal(now.on, "on");
  assert.deepEqual(said4(now.state), said4(old.state), "the same state: carol out, bob a member, s1 out");
  assert.equal(now.state.members.has("carol"), false);
  // the chain had a web page of bob's the old move shut out (another member's, not said again by his app): in now,
  // until its exp there
  const page = { id: ed().hex, sub: "bob", kind: "web", label: "bob's browser", exp: NOW + 86400 };
  const g = signed({ ...w.first, body: { ...w.first.body, devices: [...(w.first.body as any).devices, page] } } as any, w.alice.app.signer);
  const moved = signed({ v: 1, ws: WS, seq: 1, prev: entryHash(g), at: 1000, kind: "moved", body: { root: w.alice.genesis } }, w.alice.app.signer);
  const paged = state4Moved(WS, [g, moved], chains, bodies, NOW);
  assert.deepEqual([...paged.state.devices.keys()].sort(), [...old.state.devices.keys(), page.id].sort());
  assert.equal(paged.state.devices.get(page.id)?.by, "chain");
  assert.equal(state4Moved(WS, [g, moved], chains, bodies, NOW + 86400).state.devices.has(page.id), false, "out at its exp");
  // and a member the chain names with only a web page (no app, no log of theirs: nothing holds a move back for them, the
  // owner's 2026-11-14): in by the chain, their page too until its exp, then still a member with no device
  const dora = { id: ed().hex, sub: "dora", kind: "web", label: "dora's browser", exp: NOW + 86400 };
  const gd = signed({ ...w.first, body: { ...w.first.body, members: [...(w.first.body as any).members, { sub: "dora", email: "dora@x", role: "member" }], devices: [...(w.first.body as any).devices, dora] } } as any, w.alice.app.signer);
  const movedD = signed({ v: 1, ws: WS, seq: 1, prev: entryHash(gd), at: 1000, kind: "moved", body: { root: w.alice.genesis } }, w.alice.app.signer);
  const doraIn = state4Moved(WS, [gd, movedD], chains, bodies, NOW).state;
  assert.equal(doraIn.members.get("dora")?.role, "member", "the web-only member in by the chain");
  assert.equal(doraIn.devices.get(dora.id)?.by, "chain", "their page carried");
  const doraLater = state4Moved(WS, [gd, movedD], chains, bodies, NOW + 86400).state;
  assert.equal(doraLater.devices.has(dora.id), false, "their page out at its exp");
  assert.equal(doraLater.members.has("dora"), true, "still a member, with no device in");
});

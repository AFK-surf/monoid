// The workspace lock's own rules (shared/lock.ts, which the cloud decides by): who may sign what, passkeys, which
// device a connection is, and the hash and the security code every part reads alike. Keys are made per run; nothing
// depends on time or on how fast the machine is.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { type Entry, admit, apply, canonical, devicesFor, endpointBytes, entryHash, fold, genesis, LockRefusal, memberWithEmail, membersWithEmail, shortCode, signedBytes } from "../../shared/lock.ts";

const VECTOR_HASH = "27e965570b626031e9640b781bdba3b5bb111ba2307b81bd9af8d14158f8578a";
const VECTOR_CODE = "UJV-HA9";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const hexOf = (k: KeyObject) => Buffer.from(k.export({ format: "jwk" }).x as string, "base64url").toString("hex");

/// An Ed25519 key: an app's signing key (`ed25519:<hex>`) or a device's base key (its hex id).
function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = hexOf(publicKey);
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
}

/// A P-256 key, as a passkey's or a hardware-kept app key's: `p256:<uncompressed point>`.
function p256() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x as string, "base64url"), Buffer.from(jwk.y as string, "base64url")]);
  return { id: `p256:${point.toString("base64url")}`, privateKey };
}

type Key = ReturnType<typeof ed>;
const signed = (e: Omit<Entry, "sig">, key: Key): Entry => ({ ...e, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(entryHash(e as Entry))) } });
const after = (head: { seq: number; head: string }, kind: string, body: unknown, at = 1000): Omit<Entry, "sig"> => ({ v: 1, ws: WS, seq: head.seq + 1, prev: head.head, at, kind, body });

/// A workspace (`ws`, WS by default): owner alice (an app device that signs), admin bob, member carol, two stations.
function workspace(ws = WS) {
  const alice = { sub: "alice", signer: ed(), base: ed() };
  const bob = { sub: "bob", signer: ed(), base: ed() };
  const carol = { sub: "carol", signer: ed(), base: ed() };
  const grant = { ...generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }), kid: "k1", alg: "EdDSA", use: "sig" };
  const stations = [ed(), ed()];
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [grant] },
    members: [{ sub: "alice", email: "a@x", role: "owner" }, { sub: "bob", email: "b@x", role: "admin" }, { sub: "carol", email: "c@x", role: "member" }],
    devices: [alice, bob, carol].map((p) => ({ id: p.base.hex, sub: p.sub, kind: "app", label: p.sub, sign_key: p.signer.id })),
    passkeys: [], stations: stations.map((s, i) => ({ key: s.hex, name: `s${i}` })), gateways: [],
  };
  const first = signed({ v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body }, alice.signer);
  return { alice, bob, carol, stations, first, state: genesis(first) };
}

test("the hash is of the canonical entry, the same in the cloud and the core (their tests hold the same values)", () => {
  const e = { v: 1, ws: WS, seq: 3, prev: "ab".repeat(32), at: 1700000000, kind: "device", body: { sub: "s", id: "cd".repeat(32), kind: "web", label: "Chrome · 名字", exp: 1702592000 } } as const;
  assert.equal(canonical(e.body), '{"exp":1702592000,"id":"cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","kind":"web","label":"Chrome · 名字","sub":"s"}');
  assert.equal(entryHash(e as unknown as Entry), VECTOR_HASH);
  assert.equal(shortCode("cd".repeat(32)), VECTOR_CODE);
  assert.throws(() => canonical({ x: 1.5 }), /integers/);
});

test("a genesis is its owner's, signed by the owner's own device in it", () => {
  const w = workspace();
  assert.equal(w.state.seq, 0);
  assert.equal(w.state.members.get("bob")?.role, "admin");
  // Signed by an admin, not the owner.
  assert.throws(() => genesis(signed({ ...w.first, sig: undefined } as any, w.bob.signer)), /owner/);
  // Changed after signing.
  assert.throws(() => genesis({ ...w.first, body: { ...w.first.body, members: [...w.first.body.members, { sub: "eve", email: "e@x", role: "owner" }] } }), /signed/);
});

test("person and device lookups follow each lock snapshot", () => {
  const w = workspace();
  assert.equal(memberWithEmail(w.state, "b@x")?.sub, "bob");
  assert.deepEqual(devicesFor(w.state, "bob"), [w.bob.base.hex]);
  const changed = apply(w.state, signed(after(w.state, "member", { sub: "bob", email: "New@x", role: "admin" }), w.alice.signer), 2000);
  assert.equal(memberWithEmail(changed, "b@x"), null);
  assert.equal(memberWithEmail(changed, "new@x")?.sub, "bob");
  assert.equal(memberWithEmail(w.state, "b@x")?.sub, "bob", "the earlier snapshot stays as it was");
  const removed = apply(changed, signed(after(changed, "member.remove", { sub: "bob" }), w.alice.signer), 2000);
  assert.equal(memberWithEmail(removed, "new@x"), null);
  assert.deepEqual(devicesFor(removed, "bob"), []);
  assert.deepEqual(devicesFor(changed, "bob"), [w.bob.base.hex]);
  const sameEmail = apply(changed, signed(after(changed, "member", { sub: "carol", email: "NEW@x", role: "member" }), w.alice.signer), 2000);
  assert.deepEqual(membersWithEmail(sameEmail, "new@x").map((m) => m.sub), ["bob", "carol"]);
  assert.equal(memberWithEmail(sameEmail, "new@x")?.sub, "bob");
  assert.deepEqual(membersWithEmail(changed, "new@x").map((m) => m.sub), ["bob"]);
});

test("who may sign what: admins manage, members add only their own devices, owners alone touch owners", () => {
  const w = workspace();
  let s = w.state;
  const step = (kind: string, body: unknown, by: Key) => apply(s, signed(after(s, kind, body), by), 2000);
  // A member adds a device of their own, not someone else's, and no member.
  const carolPhone = ed();
  s = step("device", { id: carolPhone.hex, sub: "carol", kind: "app", label: "phone" }, w.carol.signer);
  assert.ok(s.devices.has(carolPhone.hex));
  assert.throws(() => step("device", { id: ed().hex, sub: "bob", kind: "app", label: "x" }, w.carol.signer), /own devices/);
  assert.throws(() => step("member", { sub: "eve", email: "e@x", role: "member" }, w.carol.signer), /owners and admins/);
  // An admin adds a member, not an owner; the owner does.
  s = step("member", { sub: "dave", email: "d@x", role: "member" }, w.bob.signer);
  assert.throws(() => step("member", { sub: "dave", email: "d@x", role: "owner" }, w.bob.signer), /owners/);
  s = step("member", { sub: "bob", email: "b@x", role: "owner" }, w.alice.signer);
  // The last owner stays.
  s = step("member.remove", { sub: "bob" }, w.alice.signer);
  assert.throws(() => step("member.remove", { sub: "alice" }, w.alice.signer), /keeps an owner/);
  // bob is gone, and so are his devices: his key signs nothing now.
  assert.equal(s.devices.has(w.bob.base.hex), false);
  assert.throws(() => step("station", { key: ed().hex, name: "x" }, w.bob.signer), /not signed by a device/);
  // A web page's device: no signing key, at most 30 days.
  assert.throws(() => step("device", { id: ed().hex, sub: "carol", kind: "web", label: "Chrome", sign_key: ed().id, exp: 2000 + 86400 }, w.alice.signer), /only an app/);
  assert.throws(() => step("device", { id: ed().hex, sub: "carol", kind: "web", label: "Chrome", exp: 2000 + 40 * 86400 }, w.alice.signer), /30 days/);
  s = step("device", { id: ed().hex, sub: "carol", kind: "web", label: "Chrome", exp: 2000 + 30 * 86400 }, w.alice.signer);
  // Only owners change the control plane's keys or turn the lock off.
  assert.throws(() => apply(s, signed(after(s, "disable", {}), w.carol.signer), 2000), /owners/);
  const off = apply(s, signed(after(s, "disable", {}), w.alice.signer), 2000);
  assert.equal(off.disabled, true);
  assert.throws(() => apply(off, signed(after(off, "member", { sub: "x", email: "x", role: "member" }), w.alice.signer), 2000), /turned off/);
});

test("only a web page's device runs out: an app's device with exp is refused, so no station judges a signer out by its own clock", () => {
  const w = workspace();
  const tablet = { signer: ed(), base: ed() };
  const body = { id: tablet.base.hex, sub: "carol", kind: "app", label: "tablet", sign_key: tablet.signer.id };
  assert.throws(() => apply(w.state, signed(after(w.state, "device", { ...body, exp: 3000 }), w.carol.signer), 2000), /only a web page's device runs out/);
  assert.equal(apply(w.state, signed(after(w.state, "device", body), w.carol.signer), 2000).seq, w.state.seq + 1);
});

test("a person's own devices: an admin puts in only their first; one put in under someone else's name signs nothing", () => {
  const w = workspace();
  let s = w.state;
  const step = (kind: string, body: unknown, by: Key) => (s = apply(s, signed(after(s, kind, body), by), 2000));
  // The genesis's devices are each person's own.
  assert.ok([w.alice, w.bob, w.carol].every((p) => s.devices.get(p.base.hex)?.own));
  // bob (an admin) puts a device of his making in under alice's name, the owner: it is in the lock, not hers.
  const fake = { signer: ed(), base: ed() };
  step("device", { id: fake.base.hex, sub: "alice", kind: "app", label: "alice?", sign_key: fake.signer.id }, w.bob.signer);
  assert.equal(s.devices.get(fake.base.hex)?.own, false);
  // What it signs keeps the chain going and changes nothing: no owner made, the lock not turned off, no device put in.
  const head = s.head;
  step("member", { sub: "bob", email: "b@x", role: "owner" }, fake.signer);
  assert.equal(s.members.get("bob")?.role, "admin");
  assert.notEqual(s.head, head);
  step("disable", {}, fake.signer);
  assert.equal(s.disabled, false);
  const more = ed();
  step("device", { id: more.hex, sub: "alice", kind: "app", label: "more", sign_key: ed().id }, fake.signer);
  assert.equal(s.devices.has(more.hex), false);
  // One taken off its own person's signing key by an admin (same id, his key): no longer theirs.
  const swap = ed();
  step("device", { id: w.carol.base.hex, sub: "carol", kind: "app", label: "carol", sign_key: swap.id }, w.bob.signer);
  assert.equal(s.devices.get(w.carol.base.hex)?.own, false);
  // A passkey an admin puts in under alice's name: not hers either.
  step("passkey", { id: "cred-x", sub: "alice", key: p256().id, label: "x" }, w.bob.signer);
  assert.equal([...s.passkeys.values()].find((p) => p.id === "cred-x")?.own, false);
  // A new member: their first device is put in by an admin (face to face), and is theirs; the next one only by them.
  step("member", { sub: "dave", email: "d@x", role: "member" }, w.bob.signer);
  const dave = { signer: ed(), base: ed() };
  step("device", { id: dave.base.hex, sub: "dave", kind: "app", label: "dave", sign_key: dave.signer.id }, w.bob.signer);
  assert.equal(s.devices.get(dave.base.hex)?.own, true);
  const daveAdmins = ed();
  step("device", { id: daveAdmins.hex, sub: "dave", kind: "app", label: "dave 2?", sign_key: ed().id }, w.bob.signer);
  assert.equal(s.devices.get(daveAdmins.hex)?.own, false);
  const davePhone = ed();
  step("device", { id: davePhone.hex, sub: "dave", kind: "app", label: "dave 2", sign_key: ed().id }, dave.signer);
  assert.equal(s.devices.get(davePhone.hex)?.own, true);
  // dave's web page, renewed by an admin under the same (no) key: stays his.
  const page = ed();
  step("device", { id: page.hex, sub: "dave", kind: "web", label: "Chrome", exp: 2000 + 86400 }, dave.signer);
  step("device", { id: page.hex, sub: "dave", kind: "web", label: "Chrome", exp: 2000 + 2 * 86400 }, w.bob.signer);
  assert.equal(s.devices.get(page.hex)?.own, true);
  // Every device of dave's gone (lost): an admin's new one is still not his ...
  for (const id of [dave.base.hex, daveAdmins.hex, davePhone.hex, page.hex]) step("device.remove", { id }, w.bob.signer);
  const again = ed();
  step("device", { id: again.hex, sub: "dave", kind: "app", label: "dave 3?", sign_key: ed().id }, w.bob.signer);
  assert.equal(s.devices.get(again.hex)?.own, false);
  // ... until dave is taken out and made a member again, in the open: then his first is put in as anyone's first.
  step("member.remove", { sub: "dave" }, w.bob.signer);
  step("member", { sub: "dave", email: "d@x", role: "member" }, w.bob.signer);
  step("device", { id: again.hex, sub: "dave", kind: "app", label: "dave 3", sign_key: ed().id }, w.bob.signer);
  assert.equal(s.devices.get(again.hex)?.own, true);
});

test("a device moved to another person's name is not kept theirs: own is kept only for the same person with the same key", () => {
  const w = workspace();
  let s = w.state;
  const step = (kind: string, body: unknown, by: Key) => (s = apply(s, signed(after(s, kind, body), by), 2000));
  // bob (an admin) relabels alice's own device, its key unchanged: still hers.
  step("device", { id: w.alice.base.hex, sub: "alice", kind: "app", label: "alice's phone", sign_key: w.alice.signer.id }, w.bob.signer);
  assert.equal(s.devices.get(w.alice.base.hex)?.own, true);
  // bob moves his own device, its id and key unchanged, to alice's name (the owner): in the lock, not hers.
  step("device", { id: w.bob.base.hex, sub: "alice", kind: "app", label: "alice?", sign_key: w.bob.signer.id }, w.bob.signer);
  assert.equal(s.devices.get(w.bob.base.hex)?.sub, "alice");
  assert.equal(s.devices.get(w.bob.base.hex)?.own, false);
  // What it signs changes nothing an owner's own device would: no owner made, the lock not turned off.
  step("member", { sub: "bob", email: "b@x", role: "owner" }, w.bob.signer);
  assert.equal(s.members.get("bob")?.role, "admin");
  step("disable", {}, w.bob.signer);
  assert.equal(s.disabled, false);
});

test("an entry follows the head it names, signed as it is", () => {
  const w = workspace();
  const e = signed(after(w.state, "station", { key: ed().hex, name: "new" }), w.alice.signer);
  assert.throws(() => apply(w.state, { ...e, prev: "00".repeat(32) }, 2000), /does not follow/);
  assert.throws(() => apply(w.state, { ...e, seq: 5 }, 2000), /does not follow/);
  assert.throws(() => apply(w.state, { ...e, body: { key: ed().hex, name: "other" } }, 2000), /signature invalid/);
  assert.throws(() => apply(w.state, { ...e, ws: "OTHER" }, 2000), /another lock/);
  const s = apply(w.state, e, 2000);
  assert.deepEqual(fold([w.first, e], null).head, s.head);
});

test("a passkey signs as WebAuthn does: on the lock's origin, for its relying party, with the user present", () => {
  const w = workspace();
  const pk = p256();
  const added = signed(after(w.state, "passkey", { id: "cred-1", sub: "bob", key: pk.id, label: "bob's" }), w.bob.signer);
  let s = apply(w.state, added, 2000);
  const e = after(s, "station", { key: ed().hex, name: "by passkey" });
  const hash = entryHash(e as Entry);
  const assertion = (o: { origin?: string; challenge?: string; rp?: string; flags?: number }) => {
    const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: o.challenge ?? Buffer.from(hash, "hex").toString("base64url"), origin: o.origin ?? "https://app.still.fail" }));
    const auth = Buffer.concat([createHash("sha256").update(o.rp ?? "app.still.fail").digest(), Buffer.from([o.flags ?? 1]), Buffer.alloc(4)]);
    const sig = nodeSign("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), { key: pk.privateKey, dsaEncoding: "der" });
    return { ...e, sig: { key: pk.id, alg: "webauthn" as const, authenticator_data: auth.toString("base64url"), client_data: client.toString("base64url"), sig: sig.toString("base64url") } } as Entry;
  };
  s = apply(s, assertion({}), 2000);
  assert.equal(s.stations.get((e.body as any).key)?.name, "by passkey");
  for (const [why, o] of [["another page", { origin: "https://evil.example" }], ["another entry", { challenge: "AAAA" }], ["another site", { rp: "evil.example" }], ["nobody present", { flags: 0 }]] as const) {
    assert.throws(() => apply(apply(w.state, added, 2000), assertion(o), 2000), /signature invalid/, why);
  }
});

test("a connection is the device whose base key vouches for its endpoint, or an older client's endpoint", () => {
  const w = workspace();
  const endpoint = ed().hex;
  const proof = w.carol.base.sign(endpointBytes(WS, endpoint));
  assert.deepEqual(admit(w.state, { sub: "carol", endpoint, base: w.carol.base.hex, proof }, 2000).role, "member");
  // The proof is for one endpoint, in one workspace, by that key.
  assert.throws(() => admit(w.state, { sub: "carol", endpoint: ed().hex, base: w.carol.base.hex, proof }, 2000), LockRefusal);
  assert.throws(() => admit(w.state, { sub: "carol", endpoint, base: w.bob.base.hex, proof }, 2000), LockRefusal);
  // Someone else's device.
  const bobs = w.bob.base.sign(endpointBytes(WS, endpoint));
  assert.throws(() => admit(w.state, { sub: "carol", endpoint, base: w.bob.base.hex, proof: bobs }, 2000), /someone else's/);
  // An older client, by the endpoint the lock lists; a web device that ran out.
  const old = ed().hex;
  let s = apply(w.state, signed(after(w.state, "device", { id: old, sub: "carol", kind: "app", label: "old", endpoints: [old, endpoint] }), w.alice.signer), 2000);
  assert.equal(admit(s, { sub: "carol", endpoint }, 2000).device.id, old);
  const web = ed();
  s = apply(s, signed(after(s, "device", { id: web.hex, sub: "carol", kind: "web", label: "Chrome", exp: 3000 }), w.alice.signer), 2000);
  const webProof = web.sign(endpointBytes(WS, endpoint + ""));
  assert.equal(admit(s, { sub: "carol", endpoint, base: web.hex, proof: webProof }, 2999).device.id, web.hex);
  assert.throws(() => admit(s, { sub: "carol", endpoint, base: web.hex, proof: webProof }, 3000), /ran out/);
});

test("a security code is read off a station's id as the app reads it (lock-form.ts `shortCodeOf`), the same as sfpages' `station_short_code`", () => {
  assert.equal(shortCode("0".repeat(64)), "3EL-E55");
  assert.equal(shortCode("a7".repeat(32)), "5XC-L6N");
  assert.equal(shortCode("0123456789abcdef".repeat(4)), "D4A-K4W");
});

// A person's own lock as the cloud coordinates it (src/personal-lock.ts): strict linear CAS per account once latched
// (`cas: true` or `replace`), legacy compat for un-updated clients before latching, and cryptographic proof-of-life
// reclaim from `prior` so a stolen session's `replace` can never lock out a live trusted device.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { entryHash, personFold, signedBytes, type Entry } from "../../shared/lock.ts";
import { coordinatePersonal, extendPersonal, personalHead, PersonalLockRefused, type PersonalEntry, type PersonalState } from "../src/personal-lock.ts";

const SUB = "s1";

function key() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id: `ed25519:${raw.toString("hex")}`, privateKey };
}

function entry(by: ReturnType<typeof key>, seq: number, prev: string | null, kind: string, body: unknown, ws = `person:${SUB}`): PersonalEntry {
  const e = { v: 1 as const, ws, seq, prev, at: 1, kind, body };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: sign(null, signedBytes(hash), by.privateKey).toString("hex") } };
}
const hashOf = (e: PersonalEntry) => entryHash(e as unknown as Entry);
const device = (k: ReturnType<typeof key>) => ({ key: k.id, id: "ab".repeat(32), label: "x" });

test("a lock begins with its device's own genesis, and grows only by linear CAS from a device on it", () => {
  const a = key(), b = key(), stranger = key();
  const first = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  const r1 = extendPersonal(SUB, [], [first]);
  assert.equal(r1.changed, true);
  assert.equal(r1.replaced, false);
  const kept = r1.entries;
  assert.deepEqual(personalHead(kept), { seq: 0, hash: hashOf(first), genesis: hashOf(first) });

  // Re-sending the same genesis is idempotent.
  const idem = extendPersonal(SUB, kept, [first]);
  assert.equal(idem.changed, false);
  assert.equal(idem.entries.length, 1);

  const added = entry(a, 1, hashOf(first), "device", device(b));
  const r2 = extendPersonal(SUB, kept, [added]);
  assert.equal(r2.changed, true);
  const two = r2.entries;
  assert.equal(two.length, 2);
  assert.deepEqual(personFold(two, SUB).devices.map((d) => d.key).sort(), [a.id, b.id].sort());

  // A device not on it, a stolen login's.
  assert.throws(() => extendPersonal(SUB, two, [entry(stranger, 2, hashOf(added), "device", device(stranger))]), /lock_refused/);
  // Not following the current head (stale prev / fork / gap) returns lock_conflict (conflict=true).
  assert.throws(
    () => extendPersonal(SUB, two, [entry(a, 2, "00", "device", device(stranger))]),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_conflict" && err.conflict === true,
  );
  assert.throws(
    () => extendPersonal(SUB, two, [entry(a, 1, hashOf(first), "device", device(stranger))]),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_conflict" && err.conflict === true,
  );
  assert.throws(
    () => extendPersonal(SUB, two, [entry(a, 3, hashOf(added), "device", device(stranger))]),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_conflict" && err.conflict === true,
  );
  // Another person's.
  assert.throws(() => extendPersonal("s2", [], [first]), /lock_refused/);
  // A genesis signed by another than the device it names.
  assert.throws(() => extendPersonal(SUB, [], [entry(stranger, 0, null, "genesis", { sub: SUB, device: device(a) })]), /lock_refused/);
  // Signature not its own.
  const forged = { ...added, body: device(stranger) };
  assert.throws(() => extendPersonal(SUB, kept, [forged]), /lock_refused/);
});

test("replacing genesis requires explicit matching replace; live device on prior reclaims even after repeated spam replaces", () => {
  const a = key(), b = key(), c = key(), d = key(), eKey = key();
  const first = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  assert.throws(() => extendPersonal(SUB, [first], [entry(a, 1, hashOf(first), "device.remove", { key: a.id })]), /lock_refused/);
  const added = entry(a, 1, hashOf(first), "device", device(b));
  const gone = entry(b, 2, hashOf(added), "device.remove", { key: a.id });
  const kept = extendPersonal(SUB, [first, added], [gone]).entries;
  assert.throws(() => extendPersonal(SUB, kept, [entry(a, 3, hashOf(gone), "device", device(c))]), /lock_refused/);

  let state: PersonalState = { entries: kept, prior: [], fromReplace: false, strict: true };
  const secondGenesis = entry(c, 0, null, "genesis", { sub: SUB, device: device(c) });
  // Without explicit replace, a second genesis is refused with lock_exists (conflict=true).
  assert.throws(
    () => coordinatePersonal(SUB, state, [secondGenesis], { cas: true }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists" && err.conflict === true,
  );
  // Wrong replace hash is also refused with lock_exists.
  assert.throws(
    () => coordinatePersonal(SUB, state, [secondGenesis], { cas: true, replace: "00".repeat(32) }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists" && err.conflict === true,
  );
  // Explicit replace matching current genesis succeeds and preserves `kept` in `prior`.
  const r1 = coordinatePersonal(SUB, state, [secondGenesis], { cas: true, replace: hashOf(first) });
  assert.equal(r1.changed, true);
  assert.equal(r1.replaced, true);
  assert.equal(r1.fromReplace, true);
  assert.deepEqual(r1.prior, kept);
  state = { entries: r1.entries, prior: r1.prior, fromReplace: r1.fromReplace, strict: r1.strict };

  // Attacker appends on replaced chain and performs a second replace: `prior` MUST NOT be evicted!
  const attackerStep = entry(c, 1, hashOf(secondGenesis), "device", device(d));
  const rAttacker = coordinatePersonal(SUB, state, [attackerStep], { cas: true });
  assert.equal(rAttacker.fromReplace, true);
  assert.deepEqual(rAttacker.prior, kept);
  state = { entries: rAttacker.entries, prior: rAttacker.prior, fromReplace: rAttacker.fromReplace, strict: rAttacker.strict };

  const thirdGenesis = entry(d, 0, null, "genesis", { sub: SUB, device: device(d) });
  const r2 = coordinatePersonal(SUB, state, [thirdGenesis], { cas: true, replace: hashOf(secondGenesis) });
  assert.equal(r2.replaced, true);
  assert.equal(r2.fromReplace, true);
  assert.deepEqual(r2.prior, kept, "spam/double replace cannot evict original prior chain");
  state = { entries: r2.entries, prior: r2.prior, fromReplace: r2.fromReplace, strict: r2.strict };

  // Replaying `prior` without a new signed entry does NOT reclaim.
  assert.throws(
    () => coordinatePersonal(SUB, state, kept, { cas: true }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists",
  );
  // A removed device (`a`) signing on `prior` is refused.
  assert.throws(
    () => coordinatePersonal(SUB, state, [entry(a, 3, hashOf(gone), "device", device(eKey))], { cas: true }),
    /lock_refused/,
  );
  // A live device (`b`) signing a valid linear extension of `prior` cryptographically reclaims `active`!
  const proofOfLife = entry(b, 3, hashOf(gone), "device", device(eKey));
  const reclaimed = coordinatePersonal(SUB, state, [proofOfLife], { cas: true });
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.changed, true);
  assert.equal(reclaimed.fromReplace, false);
  assert.deepEqual(reclaimed.prior, []);
  assert.equal(hashOf(reclaimed.entries[0]!), hashOf(first));
  assert.equal(reclaimed.entries.length, 4);
});

test("legacy pre-CAS mode preserves old client restart compat until latched by cas: true", () => {
  const a = key(), b = key(), c = key();
  const g1 = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  const g2 = entry(b, 0, null, "genesis", { sub: SUB, device: device(b) });
  const g3 = entry(c, 0, null, "genesis", { sub: SUB, device: device(c) });

  let state: PersonalState = { entries: [], prior: [], fromReplace: false, strict: false };
  const s1 = coordinatePersonal(SUB, state, [g1]);
  assert.equal(s1.strict, false);
  state = { entries: s1.entries, prior: s1.prior, fromReplace: s1.fromReplace, strict: s1.strict };

  // Un-updated client restart without `replace` still works before strict latch, while preserving `prior`.
  const s2 = coordinatePersonal(SUB, state, [g2]);
  assert.equal(s2.replaced, true);
  assert.equal(s2.strict, false);
  assert.deepEqual(s2.prior, [g1]);
  state = { entries: s2.entries, prior: s2.prior, fromReplace: s2.fromReplace, strict: s2.strict };

  // Once a CAS client touches the account, strict mode latches permanently.
  const e1 = entry(b, 1, hashOf(g2), "device", device(c));
  const s3 = coordinatePersonal(SUB, state, [e1], { cas: true });
  assert.equal(s3.strict, true);
  state = { entries: s3.entries, prior: s3.prior, fromReplace: s3.fromReplace, strict: s3.strict };

  // Now even a legacy client without `cas` cannot silently overwrite genesis.
  assert.throws(
    () => coordinatePersonal(SUB, state, [g3]),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists" && err.conflict === true,
  );
});

test("what is not an entry is refused", () => {
  assert.throws(() => extendPersonal(SUB, [], []), /invalid_lock_entries/);
  assert.throws(() => extendPersonal(SUB, [], [{ v: 2 }]), /invalid_lock_entries/);
  assert.throws(() => extendPersonal(SUB, [], [{ v: 2, seq: 0 }]), /lock_refused/);
  assert.throws(() => extendPersonal(SUB, [], "x"), /invalid_lock_entries/);
});

test("a chain with web devices and a workspace's commitments is kept as it is; one of today as before", () => {
  const a = key();
  const first = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  const today = extendPersonal(SUB, [], [first]).entries;
  assert.deepEqual(personFold(today, SUB).devices.map((d) => d.key), [a.id]);
  const web = entry(a, 1, hashOf(first), "web", { id: "bb".repeat(32), label: "a browser", exp: 1 + 31 * 86400 });
  const ws = entry(a, 2, hashOf(web), "ws", { t: "cc".repeat(32), h: "dd".repeat(32) });
  const gone = entry(a, 3, hashOf(ws), "web.remove", { id: "bb".repeat(32) });
  const kept = extendPersonal(SUB, today, [web, ws, gone]).entries;
  assert.equal(kept.length, 4);
  assert.deepEqual(personFold(kept, SUB).devices.map((d) => d.key), [a.id], "its devices as they were");
  // Round three's statements in the clear: refused, as before.
  assert.throws(() => extendPersonal(SUB, kept, [entry(a, 4, hashOf(gone), "ws.member", { ws: "w1", sub: "dan", lock: "ee".repeat(32), role: "member" })]), /lock_refused/);
  // Past its bounds: refused.
  assert.throws(() => extendPersonal(SUB, today, [entry(a, 1, hashOf(first), "web", { id: "bb".repeat(32), label: "x", exp: 1 + 31 * 86400 + 1 })]), /lock_refused/);
});

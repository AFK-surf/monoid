// A person's own lock as the cloud coordinates it (src/personal-lock.ts): strict linear CAS per account once latched
// (`cas: true` or `replace`), legacy compat for un-updated clients before latching, and single-chain monotonicity so
// stale pending entries or stolen old devices can never silently flip an active replaced root back to an old root.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { entryHash, PERSON_RECOVERY_PUB_TAG, personFold, personRecoveryPubDigest, recoveryAccountTag, signedBytes, type Entry } from "../../shared/lock.ts";
import { coordinatePersonal, extendPersonal, extendReplacedRevoke, personalHead, PersonalLockRefused, validateExternalRetired, type PersonalEntry, type PersonalState } from "../src/personal-lock.ts";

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

test("replacing genesis requires explicit matching replace; stale entries on old root never flip active root back", () => {
  const a = key(), b = key(), c = key(), d = key();
  const first = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  assert.throws(() => extendPersonal(SUB, [first], [entry(a, 1, hashOf(first), "device.remove", { key: a.id })]), /lock_refused/);
  const added = entry(a, 1, hashOf(first), "device", device(b));
  const gone = entry(b, 2, hashOf(added), "device.remove", { key: a.id });
  const kept = extendPersonal(SUB, [first, added], [gone]).entries;
  assert.throws(() => extendPersonal(SUB, kept, [entry(a, 3, hashOf(gone), "device", device(c))]), /lock_refused/);

  let state: PersonalState = { entries: kept, strict: true };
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
  // Explicit replace matching current genesis succeeds cleanly.
  const r1 = coordinatePersonal(SUB, state, [secondGenesis], { cas: true, replace: hashOf(first) });
  assert.equal(r1.changed, true);
  assert.equal(r1.replaced, true);
  state = { entries: r1.entries, strict: r1.strict };

  // A delayed/pending signed entry from an old device (or stolen device) on the replaced root MUST be refused with
  // 409 lock_conflict (conflict=true) and MUST NEVER flip the active root back to `first`!
  const delayedOldAppend = entry(b, 3, hashOf(gone), "device", device(d));
  assert.throws(
    () => coordinatePersonal(SUB, state, [delayedOldAppend], { cas: true }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_conflict" && err.conflict === true,
  );
  assert.throws(
    () => coordinatePersonal(SUB, state, [...kept, delayedOldAppend], { cas: true }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists" && err.conflict === true,
  );
  assert.equal(hashOf(state.entries[0]!), hashOf(secondGenesis), "active root stays on secondGenesis");
});

test("legacy pre-CAS mode preserves old client restart compat until latched by cas: true", () => {
  const a = key(), b = key(), c = key();
  const g1 = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  const g2 = entry(b, 0, null, "genesis", { sub: SUB, device: device(b) });
  const g3 = entry(c, 0, null, "genesis", { sub: SUB, device: device(c) });

  let state: PersonalState = { entries: [], strict: false };
  const s1 = coordinatePersonal(SUB, state, [g1]);
  assert.equal(s1.strict, false);
  state = { entries: s1.entries, strict: s1.strict };

  // Un-updated client restart without `replace` still works before strict latch.
  const s2 = coordinatePersonal(SUB, state, [g2]);
  assert.equal(s2.replaced, true);
  assert.equal(s2.strict, false);
  state = { entries: s2.entries, strict: s2.strict };

  // Once a CAS client touches the account, strict mode latches permanently.
  const e1 = entry(b, 1, hashOf(g2), "device", device(c));
  const s3 = coordinatePersonal(SUB, state, [e1], { cas: true });
  assert.equal(s3.strict, true);
  state = { entries: s3.entries, strict: s3.strict };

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

test("chain.retire Phase 1 (Refs #11352): retiring active lock allows fresh genesis without replace; new genesis cannot start retired; archived roots accept chain.retire", () => {
  const a = key(), b = key(), c = key();
  const gA = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  const rA = entry(a, 1, hashOf(gA), "chain.retire", { by: "device" });
  const gB = entry(b, 0, null, "genesis", { sub: SUB, device: device(b) });
  const rB = entry(b, 1, hashOf(gB), "chain.retire", { by: "device" });

  // 1. Brand-new genesis cannot start already retired
  assert.throws(() => coordinatePersonal(SUB, { entries: [], strict: true }, [gA, rA], { cas: true }), /lock_refused/);

  // 2. Active chain can be retired via linear append
  const s1 = coordinatePersonal(SUB, { entries: [], strict: true }, [gA], { cas: true });
  const s2 = coordinatePersonal(SUB, { entries: s1.entries, strict: true }, [rA], { cas: true });
  assert.equal(s2.changed, true);
  assert.equal(personFold(s2.entries, SUB).retired, true);

  // 3. Once active chain is retired, a fresh active genesis succeeds without `replace` (archiving retired gA),
  //    while a mismatched explicit `replace` is still refused, and an already-retired new genesis is refused.
  assert.throws(
    () => coordinatePersonal(SUB, { entries: s2.entries, strict: true }, [gB], { cas: true, replace: "00".repeat(32) }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists",
  );
  assert.throws(() => coordinatePersonal(SUB, { entries: s2.entries, strict: true }, [gB, rB], { cas: true }), /lock_refused/);
  const s3 = coordinatePersonal(SUB, { entries: s2.entries, strict: true }, [gB], { cas: true });
  assert.equal(s3.replaced, true);
  assert.equal(hashOf(s3.entries[0]!), hashOf(gB));

  // 4. Archived replaced root accepts `chain.retire` in `extendReplacedRevoke`
  const gC = entry(c, 0, null, "genesis", { sub: SUB, device: device(c) });
  const rC = entry(c, 1, hashOf(gC), "chain.retire", { by: "device" });
  const ext = extendReplacedRevoke(SUB, [gC], [rC]);
  assert.equal(ext.changed, true);
  assert.equal(personFold(ext.entries, SUB).retired, true);

  // 5. validateExternalRetired accepts complete valid retired chain and rejects active or mismatched root
  assert.equal(validateExternalRetired(SUB, hashOf(gC), [gC, rC]).length, 2);
  assert.throws(() => validateExternalRetired(SUB, hashOf(gC), [gC]), /lock_refused/);
  assert.throws(() => validateExternalRetired(SUB, "00".repeat(32), [gC, rC]), /lock_conflict/);
});

test("chain.retire Phase 1 reconcile (Opus R2 P1-A): recovery retire overrides stolen live device, stolen device cannot undo recovery retire, removed sole-pinner backdated retire refused", () => {
  const signTagged = (k: ReturnType<typeof key>, tag: string, digest: string) =>
    sign(null, Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]), k.privateKey).toString("hex");
  const d1 = key(), d2 = key(), d3 = key(), rec = key(), evilRec = key();
  const tAcct = recoveryAccountTag(SUB);

  // 1. Stolen D2 removes D3 (while honest sole-pinner D1 stays alive) vs honest 24-word recovery retires at same parent:
  //    reconcile: true MUST let honest recovery retire override stolen D2, and MUST refuse stolen D2 trying to undo recovery retire!
  const g = entry(d1, 0, null, "genesis", { sub: SUB, device: device(d1) });
  const gH = hashOf(g);
  const pin = entry(d1, 1, gH, "device", {
    ...device(d1),
    recovery_pub: { t: tAcct, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(SUB, tAcct, gH, rec.id)) },
  });
  const addD2 = entry(d1, 2, hashOf(pin), "device", { ...device(d2), id: "22".repeat(32) });
  const addD3 = entry(d1, 3, hashOf(addD2), "device", { ...device(d3), id: "33".repeat(32) });
  const stolenRmD3 = entry(d2, 4, hashOf(addD3), "device.remove", { key: d3.id });
  const recRetire = entry(rec, 4, hashOf(addD3), "chain.retire", { by: "recovery", recovery_t: tAcct });

  // Cloud holds stolen D2's branch -> honest recovery retire reconciles cleanly
  const cloudStolen: PersonalState = { entries: [g, pin, addD2, addD3, stolenRmD3], strict: true };
  const won = coordinatePersonal(SUB, cloudStolen, [recRetire], { cas: true, reconcile: true });
  assert.equal(won.changed, true);
  assert.equal(personFold(won.entries, SUB).retired, true);
  assert.equal(personFold(won.entries, SUB).retired_by, "recovery");

  // Cloud holds recovery retire -> stolen D2 trying to reconcile back is refused with 409 lock_conflict!
  assert.throws(
    () => coordinatePersonal(SUB, { entries: won.entries, strict: true }, [stolenRmD3], { cas: true, reconcile: true }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_conflict",
  );

  // 2. Removed sole-pinner D1 trying to use its pre-removal pin OR a backdated pin to recovery-retire MUST be refused!
  const g2 = entry(d1, 0, null, "genesis", { sub: SUB, device: device(d1) });
  const g2H = hashOf(g2);
  const prePin = entry(d1, 1, g2H, "device", {
    ...device(d1),
    recovery_pub: { t: tAcct, pub: evilRec.id, sig: signTagged(evilRec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(SUB, tAcct, g2H, evilRec.id)) },
  });
  const kAdd2 = entry(d1, 2, hashOf(prePin), "device", { ...device(d2), id: "22".repeat(32) });
  const kAdd3 = entry(d2, 3, hashOf(kAdd2), "device", { ...device(d3), id: "33".repeat(32) });
  const kRm1 = entry(d2, 4, hashOf(kAdd3), "device.remove", { key: d1.id });
  const evilRetLate = entry(evilRec, 4, hashOf(kAdd3), "chain.retire", { by: "recovery", recovery_t: tAcct });
  assert.throws(
    () => coordinatePersonal(SUB, { entries: [g2, prePin, kAdd2, kAdd3, kRm1], strict: true }, [evilRetLate], { cas: true, reconcile: true }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_conflict",
  );
  const evilPinEarly = entry(d1, 1, g2H, "device", {
    ...device(d1),
    label: "backdated",
    recovery_pub: { t: tAcct, pub: evilRec.id, sig: signTagged(evilRec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(SUB, tAcct, g2H, evilRec.id)) },
  });
  const evilRetEarly = entry(evilRec, 2, hashOf(evilPinEarly), "chain.retire", { by: "recovery", recovery_t: tAcct });
  assert.throws(
    () => coordinatePersonal(SUB, { entries: [g2, prePin, kAdd2, kAdd3, kRm1], strict: true }, [evilPinEarly, evilRetEarly], { cas: true, reconcile: true }),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_conflict",
  );
});

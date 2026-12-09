// A same-root fork of a person's own lock settled by the rules' fork choice (src/personal-lock.ts `reconcile`): the
// cloud gives up its branch only for one every keeper's `personChain` prefers, never for a lower branch, a device taken
// off coming back or another root, and a write without `reconcile` stays strictly linear.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { entryHash, personChain, signedBytes, type Entry } from "../../shared/lock.ts";
import { coordinatePersonal, PersonalLockRefused, type PersonalEntry } from "../src/personal-lock.ts";

const SUB = "alice";

function key() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id: `ed25519:${raw.toString("hex")}`, privateKey };
}
type Key = ReturnType<typeof key>;

function entry(by: Key, seq: number, prev: string | null, kind: string, body: unknown, sub = SUB): PersonalEntry {
  const e = { v: 1 as const, ws: `person:${sub}`, seq, prev, at: 1000 + seq, kind, body };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: sign(null, signedBytes(hash), by.privateKey).toString("hex") } };
}
const hashOf = (e: PersonalEntry) => entryHash(e as unknown as Entry);
const device = (k: Key, id: string) => ({ key: k.id, id, label: "x" });
const conflict = (code: string) => (err: unknown) => err instanceof PersonalLockRefused && err.code === code && err.conflict === true;

/// Devices `a` and `b` on the lock, then two branches at seq 2: `a` takes `b` off (`removal`), `b` adds `c` (`added`).
function forked() {
  const a = key(), b = key(), c = key(), d = key();
  const g = entry(a, 0, null, "genesis", { sub: SUB, device: device(a, "aa".repeat(32)) });
  const addB = entry(a, 1, hashOf(g), "device", device(b, "bb".repeat(32)));
  const removal = entry(a, 2, hashOf(addB), "device.remove", { key: b.id });
  const added = entry(b, 2, hashOf(addB), "device", device(c, "cc".repeat(32)));
  const winner = personChain([g, addB, removal, added], hashOf(g)).hashes.at(-1);
  return { a, b, c, d, g, addB, removal, added, winner };
}

test("a branch the rules prefer replaces the cloud's at the fork; the same entries again change nothing", () => {
  const f = forked();
  assert.equal(f.winner, hashOf(f.removal), "a removal beats an addition of equal weight at one parent");
  const lost = [f.g, f.addB, f.added];
  const state = { entries: lost, strict: true };
  // Strict linear CAS alone keeps refusing it: the deadlock seen in the field.
  assert.throws(() => coordinatePersonal(SUB, state, [f.removal], { cas: true }), conflict("lock_conflict"));
  const r = coordinatePersonal(SUB, state, [f.removal], { cas: true, reconcile: true });
  assert.equal(r.changed, true);
  assert.equal(r.replaced, false);
  assert.deepEqual(r.entries.map(hashOf), [f.g, f.addB, f.removal].map(hashOf));
  // Then a linear append on the winning branch goes through as any other.
  const next = entry(f.a, 3, hashOf(f.removal), "device", device(f.d, "dd".repeat(32)));
  const r2 = coordinatePersonal(SUB, { entries: r.entries, strict: true }, [next], { cas: true });
  assert.deepEqual(r2.entries.map(hashOf), [f.g, f.addB, f.removal, next].map(hashOf));
  // Reconciling what is kept already is a linear no-op.
  const again = coordinatePersonal(SUB, { entries: r.entries, strict: true }, [f.removal], { cas: true, reconcile: true });
  assert.equal(again.changed, false);
});

test("a whole chain from its genesis, longer behind the fork, reconciles too", () => {
  const f = forked();
  const next = entry(f.a, 3, hashOf(f.removal), "device", device(f.d, "dd".repeat(32)));
  const r = coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added], strict: true }, [f.g, f.addB, f.removal, next], { cas: true, reconcile: true });
  assert.deepEqual(r.entries.map(hashOf), [f.g, f.addB, f.removal, next].map(hashOf));
});

test("a lower branch, or a device taken off trying to come back, never replaces the cloud's", () => {
  const f = forked();
  const won = [f.g, f.addB, f.removal];
  // `b` was taken off at the fork; its branch loses there whatever it carries on with.
  assert.throws(() => coordinatePersonal(SUB, { entries: won, strict: true }, [f.added], { cas: true, reconcile: true }), conflict("lock_conflict"));
  const more = entry(f.b, 3, hashOf(f.added), "device", device(f.d, "dd".repeat(32)));
  assert.throws(() => coordinatePersonal(SUB, { entries: won, strict: true }, [f.added, more], { cas: true, reconcile: true }), conflict("lock_conflict"));
  // A branch hung off no entry the cloud keeps.
  const loose = entry(f.a, 2, "00".repeat(32), "device", device(f.d, "dd".repeat(32)));
  assert.throws(() => coordinatePersonal(SUB, { entries: won, strict: true }, [loose], { cas: true, reconcile: true }), conflict("lock_conflict"));
  // Entries of another person's log.
  const other = entry(f.a, 2, hashOf(f.addB), "device.remove", { key: f.b.id }, "mallory");
  assert.throws(() => coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added], strict: true }, [other], { cas: true, reconcile: true }), conflict("lock_conflict"));
});

test("an entry the rules refuse, signed by a device not on the lock, is no branch that wins", () => {
  const f = forked();
  const stranger = key();
  const forged = entry(stranger, 2, hashOf(f.addB), "device.remove", { key: f.b.id });
  assert.throws(() => coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added], strict: true }, [forged], { cas: true, reconcile: true }), conflict("lock_conflict"));
});

test("reconcile never crosses roots: another genesis is still lock_exists", () => {
  const f = forked();
  const other = entry(f.a, 0, null, "genesis", { sub: SUB, device: device(f.a, "ee".repeat(32)) });
  assert.throws(() => coordinatePersonal(SUB, { entries: [f.g, f.addB, f.added], strict: true }, [other], { cas: true, reconcile: true }), conflict("lock_exists"));
  // Nor does it start a lock where none is kept by anything but its own genesis.
  const r = coordinatePersonal(SUB, { entries: [], strict: true }, [f.g], { cas: true, reconcile: true });
  assert.deepEqual(r.entries.map(hashOf), [hashOf(f.g)]);
});

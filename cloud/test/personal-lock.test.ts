// A person's own lock as the cloud coordinates it (src/personal-lock.ts): strict linear CAS per account so chains do
// not fork and a second genesis never silently overwrites an existing lock (only explicit `replace` matching the
// current genesis may replace it), while still validating every entry with `personFold`.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { entryHash, personFold, signedBytes, type Entry } from "../../shared/lock.ts";
import { extendPersonal, extendPersonalKept, personalHead, PersonalLockRefused, type PersonalEntry } from "../src/personal-lock.ts";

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

test("the last device is not removed; one taken off signs no more; replacing genesis requires explicit matching replace", () => {
  const a = key(), b = key(), c = key();
  const first = entry(a, 0, null, "genesis", { sub: SUB, device: device(a) });
  assert.throws(() => extendPersonal(SUB, [first], [entry(a, 1, hashOf(first), "device.remove", { key: a.id })]), /lock_refused/);
  const added = entry(a, 1, hashOf(first), "device", device(b));
  const gone = entry(b, 2, hashOf(added), "device.remove", { key: a.id });
  const kept = extendPersonal(SUB, [first, added], [gone]).entries;
  assert.throws(() => extendPersonal(SUB, kept, [entry(a, 3, hashOf(gone), "device", device(c))]), /lock_refused/);

  const secondGenesis = entry(c, 0, null, "genesis", { sub: SUB, device: device(c) });
  // Without explicit replace, a second genesis is refused with lock_exists (conflict=true).
  assert.throws(
    () => extendPersonal(SUB, kept, [secondGenesis]),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists" && err.conflict === true,
  );
  // Wrong replace hash is also refused with lock_exists.
  assert.throws(
    () => extendPersonal(SUB, kept, [secondGenesis], "00".repeat(32)),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists" && err.conflict === true,
  );
  // Legacy keep=true mirror also refuses silently overwriting an existing genesis.
  assert.throws(
    () => extendPersonalKept(SUB, { entries: kept, aside: [] }, [secondGenesis]),
    (err: unknown) => err instanceof PersonalLockRefused && err.code === "lock_exists" && err.conflict === true,
  );
  // Explicit replace matching the current genesis replaces cleanly.
  const anew = extendPersonal(SUB, kept, [secondGenesis], hashOf(first));
  assert.equal(anew.changed, true);
  assert.equal(anew.replaced, true);
  assert.equal(anew.entries.length, 1);
  assert.equal(hashOf(anew.entries[0]!), hashOf(secondGenesis));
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
  // As another keeper's, by the fork choice, too.
  assert.equal(extendPersonalKept(SUB, { entries: today, aside: [] }, [first, web, ws, gone]).entries.length, 4);
  // Round three's statements in the clear: refused, as before.
  assert.throws(() => extendPersonal(SUB, kept, [entry(a, 4, hashOf(gone), "ws.member", { ws: "w1", sub: "dan", lock: "ee".repeat(32), role: "member" })]), /lock_refused/);
  // Past its bounds: refused.
  assert.throws(() => extendPersonal(SUB, today, [entry(a, 1, hashOf(first), "web", { id: "bb".repeat(32), label: "x", exp: 1 + 31 * 86400 + 1 })]), /lock_refused/);
});

// Regression tests for personal-lock archived revoke hashing and rig revocation mailbox chain guards.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import test from "node:test";
import { entryHash, signedBytes as lockSignedBytes, type Entry } from "../../shared/lock.ts";
import { signedBytes as rigSignedBytes, type RevokeBody, type Signed } from "../../shared/rig-form.ts";
import {
  coordinatePersonal,
  extendReplacedRevoke,
  MAX_ENTRY,
  PersonalLockRefused,
  type PersonalEntry,
} from "../src/personal-lock.ts";
import { handleRigRevokePut, resolveAnchoredOwnerKeys } from "../src/rig-revoke.ts";
import type { Env } from "../src/env.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

function edKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return {
    hex: rawHex,
    id: `ed25519:${rawHex}`,
    sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex"),
  };
}
type EdKey = ReturnType<typeof edKey>;

function personalEntry(sub: string, by: EdKey, seq: number, prev: string | null, kind: string, body: unknown): PersonalEntry {
  const e = { v: 1 as const, ws: `person:${sub}`, seq, prev, at: 1000 + seq, kind, body };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: by.sign(lockSignedBytes(hash)) } };
}

function signRevoke(by: EdKey, body: RevokeBody): Signed<RevokeBody> {
  return {
    body,
    sig: { key: by.id, sig: by.sign(rigSignedBytes("revoke", body, sha256)) },
  };
}

test("extendReplacedRevoke refuses unhashable float entries at seq 0 with PersonalLockRefused(409, lock_refused) and rejects array entries", () => {
  const sub = "u-arch";
  const k1 = edKey();
  const g = personalEntry(sub, k1, 0, null, "genesis", {
    sub,
    device: { key: k1.id, id: "11".repeat(32), label: "phone" },
  });

  // Float fields pass JSON parsing and integer seq check, and must throw PersonalLockRefused rather than raw Error.
  for (const malformed of [
    [{ v: 1.5, seq: 0 }],
    [{ ...g, at: 1000.5 }],
    [{ ...g, body: { sub, bad: 0.25 } }],
  ]) {
    assert.throws(
      () => extendReplacedRevoke(sub, [g], malformed),
      (err: unknown) => err instanceof PersonalLockRefused && err.status === 409 && err.code === "lock_refused",
    );
  }

  // Programmatic array-with-seq input must be rejected at shape validation (400 invalid_lock_entries).
  const arrayWithSeq = Object.assign([], { seq: 0 });
  assert.throws(
    () => coordinatePersonal(sub, { entries: [] }, [arrayWithSeq]),
    (err: unknown) => err instanceof PersonalLockRefused && err.status === 400 && err.code === "invalid_lock_entries",
  );
});

test("rig_revoke rejects empty or non-array brought chains instead of falling back to active keys", async () => {
  const sub = "u-empty-chain";
  const ws = "ws-1";
  const rig = "aa".repeat(32);
  const k1 = edKey();
  const g1 = personalEntry(sub, k1, 0, null, "genesis", {
    sub,
    device: { key: k1.id, id: "11".repeat(32), label: "phone" },
  });
  const head = { genesis: entryHash(g1 as unknown as Entry) };
  const accountReader = {
    async personalLockState() {
      return { head, entries: [g1] };
    },
  };

  // Explicit empty array or non-array non-null broughtChain must fail closed.
  assert.deepEqual(await resolveAnchoredOwnerKeys(accountReader, sub, []), {
    ok: false,
    error: "invalid_signature",
  });
  assert.deepEqual(await resolveAnchoredOwnerKeys(accountReader, sub, "not-a-chain"), {
    ok: false,
    error: "invalid_signature",
  });

  // Null/undefined still resolve against the active personal lock.
  const activeOk = await resolveAnchoredOwnerKeys(accountReader, sub, null);
  assert.equal(activeOk.ok, true);

  // Wire handler rejects chain: [] as invalid_payload before touching Account or Station DOs.
  let accountCalled = false;
  const env = {
    ACCOUNTS: {
      getByName() {
        accountCalled = true;
        return accountReader;
      },
    },
  } as unknown as Env;
  const signed = signRevoke(k1, { v: 1, sub, ws, rig, request: "rq-empty", at: 2000 });
  const ack = JSON.parse(
    await handleRigRevokePut({
      env,
      sender: "bb".repeat(32),
      rawBytesLength: 256,
      parsed: { type: "rig_revoke.put", id: "p-empty", workspace: ws, rig, signed, chain: [] },
      authorize: () => true,
      now: 2000,
    }),
  );
  assert.equal(accountCalled, false);
  assert.deepEqual(ack, {
    type: "rig_revoke.put.ack",
    id: "p-empty",
    workspace: ws,
    rig,
    request: "rq-empty",
    ok: false,
    error: "invalid_payload",
    retryable: false,
  });
});

test("resolveAnchoredOwnerKeys refuses forks that un-retire a retired root or add new devices onto an archived replaced root", async () => {
  const sub = "u-retire-fork";
  const k1 = edKey();
  const k2 = edKey();
  const kNew = edKey();
  const g1 = personalEntry(sub, k1, 0, null, "genesis", {
    sub,
    device: { key: k1.id, id: "11".repeat(32), label: "old-phone" },
  });
  const g1Hash = entryHash(g1 as unknown as Entry);
  const retireG1 = personalEntry(sub, k1, 1, g1Hash, "chain.retire", { by: "device" });
  const forkAddK2 = personalEntry(sub, k1, 1, g1Hash, "device", {
    key: k2.id,
    id: "22".repeat(32),
    label: "smuggled-laptop",
  });
  const g2 = personalEntry(sub, kNew, 0, null, "genesis", {
    sub,
    device: { key: kNew.id, id: "33".repeat(32), label: "new-phone" },
  });
  const g2Hash = entryHash(g2 as unknown as Entry);

  // 1. Active chain on Account DO is retired ([g1, retireG1]): brought fork [g1, forkAddK2] must NOT un-retire it.
  const retiredActiveReader = {
    async personalLockState() {
      return { head: { genesis: g1Hash }, entries: [g1, retireG1] };
    },
  };
  assert.deepEqual(await resolveAnchoredOwnerKeys(retiredActiveReader, sub, [g1, forkAddK2]), {
    ok: false,
    error: "invalid_signature",
  });

  // 2. Archived retired chain ([g1, retireG1]) after replacement by g2: neither [g1] nor [g1, forkAddK2] may authorize keys.
  const retiredArchivedReader = {
    async personalLockState(root?: string) {
      if (!root) return { head: { genesis: g2Hash }, entries: [g2] };
      if (root === g1Hash) return { head: { genesis: g1Hash }, entries: [g1, retireG1] };
      return { head: null, entries: [] };
    },
  };
  assert.deepEqual(await resolveAnchoredOwnerKeys(retiredArchivedReader, sub, [g1, forkAddK2]), {
    ok: false,
    error: "invalid_signature",
  });

  // 3. Unretired archived replaced root ([g1]) still allows existing key k1 with [g1],
  //    but refuses a brought chain [g1, forkAddK2] that adds a brand-new device k2 onto the replaced root.
  const replacedUnretiredReader = {
    async personalLockState(root?: string) {
      if (!root) return { head: { genesis: g2Hash }, entries: [g2] };
      if (root === g1Hash) return { head: { genesis: g1Hash }, entries: [g1] };
      return { head: null, entries: [] };
    },
  };
  const existingArchivedOk = await resolveAnchoredOwnerKeys(replacedUnretiredReader, sub, [g1]);
  assert.equal(existingArchivedOk.ok, true);
  if (existingArchivedOk.ok) {
    assert.deepEqual([...existingArchivedOk.keys], [k1.id]);
  }
  assert.deepEqual(await resolveAnchoredOwnerKeys(replacedUnretiredReader, sub, [g1, forkAddK2]), {
    ok: false,
    error: "invalid_signature",
  });
});

test("resolveAnchoredOwnerKeys enforces MAX_ENTRY size and strips unauthenticated wrapper fields from chainToStore", async () => {
  const sub = "u-sanitize";
  const k1 = edKey();
  const k2 = edKey();
  const g1 = personalEntry(sub, k1, 0, null, "genesis", {
    sub,
    device: { key: k1.id, id: "11".repeat(32), label: "phone" },
  });
  const g1Hash = entryHash(g1 as unknown as Entry);
  const addK2 = personalEntry(sub, k1, 1, g1Hash, "device", {
    key: k2.id,
    id: "22".repeat(32),
    label: "tablet",
  });
  const activeReader = {
    async personalLockState() {
      return { head: { genesis: g1Hash }, entries: [g1] };
    },
  };

  // Oversized entry (> MAX_ENTRY) in broughtChain is rejected even though total WS frame is under 512 KiB.
  const oversized = { ...addK2, smuggled: "x".repeat(MAX_ENTRY + 100) };
  assert.deepEqual(await resolveAnchoredOwnerKeys(activeReader, sub, [g1, oversized]), {
    ok: false,
    error: "invalid_signature",
  });

  // Small extra wrapper properties on broughtChain entries and sig are stripped from chainToStore.
  const withWrapperNoise = {
    ...addK2,
    extraTop: "drop-me",
    sig: { ...(addK2.sig as Record<string, unknown>), extraSig: "drop-me-too" },
  };
  const res = await resolveAnchoredOwnerKeys(activeReader, sub, [g1, withWrapperNoise]);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.ok(res.keys.has(k2.id));
    assert.ok(Array.isArray(res.chainToStore));
    const storedSecond = res.chainToStore![1] as Record<string, unknown>;
    assert.equal("extraTop" in storedSecond, false);
    assert.equal("extraSig" in (storedSecond.sig as Record<string, unknown>), false);
  }
});

// Zero-sleep tests for `rig.revoke.carry` verification, outbox dedupe & retry classification,
// revoked tombstone / delayed `adopt` refusal, and `#16282` P2-1/P2-2 regressions.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { entryHash, fold, signedBytes as lockSignedBytes, type Entry } from "../../shared/lock.ts";
import { latest, signedBytes as rigSignedBytes, type GrantBody, type Kind, type RevokeBody, type Signed, type Timeout } from "../../shared/rig-form.ts";
import { Cloud, personChainsOf, writeState, type Rig as CloudRig } from "../src/cloud/state.ts";
import { PeerBus, Refused as PeerRefused } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Rig } from "../src/rig/module.ts";
import { RigOutbox, isTransientRigRefusal } from "../src/rigs/carry.ts";
import { handleCarriedRigRevokeRpc, verifyCarriedRigRevoke } from "../src/rigs/module.ts";
import { Refused, RigRequests } from "../src/rigs/requests.ts";
import { STILLFAIL_SURFACE, type Json } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const WS = "01WORKSPACE";
const RIG = "aa".repeat(32);
const CHILD_ST = "cc".repeat(32);
const START = 1_800_000_000_000;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex: rawHex, id: `ed25519:${rawHex}`, sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex") };
}
type EdKey = ReturnType<typeof ed>;

function person(sub: string) {
  const first = ed();
  const chain: Entry[] = [];
  const add = (kind: string, body: unknown, by: EdKey = first) => {
    const last = chain[chain.length - 1];
    const e = { v: 1, ws: `person:${sub}`, seq: chain.length, prev: last ? entryHash(last) : null, at: 1000, kind, body } as Omit<Entry, "sig">;
    chain.push({ ...e, sig: { key: by.id, alg: "Ed25519", sig: by.sign(lockSignedBytes(entryHash(e as Entry))) } } as Entry);
  };
  const firstDevId = ed().hex;
  add("genesis", { sub, device: { key: first.id, id: firstDevId, label: "first" } }, first);
  const says = <B>(kind: Kind, body: B, by: EdKey = first) => ({ body, sig: { key: by.id, sig: by.sign(rigSignedBytes(kind, body, sha256)) } });
  return { sub, first, firstDevId, chain, add, says, genesis: () => entryHash(chain[0]!) };
}

function makeWorkspaceLock(ownerSub: string, ownerGenesis?: string) {
  const root = ed();
  const entries: Entry[] = [];
  const add = (kind: string, body: unknown, by: EdKey = root) => {
    const last = entries[entries.length - 1];
    const e = { v: 1, ws: WS, seq: entries.length, prev: last ? entryHash(last) : null, at: 1000, kind, body } as Omit<Entry, "sig">;
    entries.push({ ...e, sig: { key: by.id, alg: "Ed25519", sig: by.sign(lockSignedBytes(entryHash(e as Entry))) } } as Entry);
  };
  add("genesis", {
    owner: ownerSub,
    origins: ["https://stillfail.test"],
    rp_id: "stillfail.test",
    cloud_keys: { keys: [] },
    members: [{ sub: ownerSub, email: "pat@example.com", role: "owner" }],
    devices: [{ id: "11".repeat(32), sub: ownerSub, kind: "app", label: "mac", sign_key: root.id }],
    passkeys: [],
    stations: [{ key: CHILD_ST, name: "child" }],
    gateways: [],
  });
  const base = fold(entries, 1_800_000_000);
  const persons = new Map(base.persons);
  if (ownerGenesis !== undefined) persons.set(ownerSub, ownerGenesis);
  return { state: { ...base, persons }, root };
}

test("verifyCarriedRigRevoke enforces full-station caller, signature, lock anchors, non-rollback, and transient lock waits", () => {
  const pat = person("pat");
  const evil = person("pat");
  const other = person("lee");
  const rigObj: CloudRig = { id: RIG, name: "Rig", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" };
  const now = 1_800_000_000;
  const rev = pat.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-1", at: now });
  const evilRev = evil.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-1", at: now });
  const base = {
    isRigPeer: false,
    isSelfRigInWs: false,
    ws: WS,
    rigId: RIG,
    rig: rigObj,
    signed: rev,
    chain: pat.chain,
    waitingForLock: false,
    lock: null,
    now,
    heardPerson: "",
    requestChainGenesis: "",
    keptChain: () => null,
  };

  // Rig peer or rig-mode receiver permanently refused.
  const r1 = verifyCarriedRigRevoke({ ...base, isRigPeer: true });
  assert.equal(r1.ok, false);
  assert.equal(!r1.ok && r1.transient, false);
  const r2 = verifyCarriedRigRevoke({ ...base, isSelfRigInWs: true });
  assert.equal(r2.ok, false);
  assert.equal(!r2.ok && r2.transient, false);

  // Forged signature or wrong owner permanently refused.
  const forged = { ...rev, sig: { ...rev.sig, sig: "00".repeat(64) } };
  assert.equal(verifyCarriedRigRevoke({ ...base, signed: forged }).ok, false);
  const wrongOwner = other.says("revoke", { v: 1, sub: "lee", ws: WS, rig: RIG, request: "rq-1", at: now });
  assert.equal(verifyCarriedRigRevoke({ ...base, signed: wrongOwner, chain: other.chain }).ok, false);

  // Waiting for workspace lock -> transient retryable refusal.
  const rWait = verifyCarriedRigRevoke({ ...base, waitingForLock: true });
  assert.equal(rWait.ok, false);
  assert.equal(!rWait.ok && rWait.transient, true);
  assert.equal(!rWait.ok && isTransientRigRefusal(rWait.error), true);

  // Locked workspace bound to pat.genesis(): missing chain -> transient; valid chain -> ok; evil chain -> permanent refusal.
  const lockedBound = makeWorkspaceLock("pat", pat.genesis());
  const rNoChain = verifyCarriedRigRevoke({ ...base, lock: lockedBound.state, chain: null });
  assert.equal(rNoChain.ok, false);
  assert.equal(!rNoChain.ok && rNoChain.transient, true);
  assert.equal(!rNoChain.ok && isTransientRigRefusal(rNoChain.error), true);

  const rBoundOk = verifyCarriedRigRevoke({ ...base, lock: lockedBound.state, chain: pat.chain });
  assert.equal(rBoundOk.ok, true);

  const rBoundEvil = verifyCarriedRigRevoke({ ...base, lock: lockedBound.state, signed: evilRev, chain: evil.chain });
  assert.equal(rBoundEvil.ok, false);
  assert.equal(!rBoundEvil.ok && rBoundEvil.transient, false);

  // Non-rollback: if station B already keeps a newer chain where pat.first was removed, sending the old 1-entry prefix fails.
  const second = ed();
  const secondDevId = ed().hex;
  const oldPrefix = [...pat.chain];
  pat.add("device", { key: second.id, id: secondDevId, label: "second" }, pat.first);
  pat.add("device.remove", { key: pat.first.id }, second);
  const rRollback = verifyCarriedRigRevoke({
    ...base,
    lock: lockedBound.state,
    signed: rev,
    chain: oldPrefix,
    keptChain: (g) => (g === pat.genesis() ? pat.chain : null),
  });
  assert.equal(rRollback.ok, false);
  assert.equal(!rRollback.ok && rRollback.transient, false);

  // Valid revoke signed by active second key succeeds and returns reconciled chain containing second key.
  const rev2 = pat.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-1", at: now }, second);
  const rSecondOk = verifyCarriedRigRevoke({
    ...base,
    lock: lockedBound.state,
    signed: rev2,
    chain: oldPrefix,
    keptChain: (g) => (g === pat.genesis() ? pat.chain : null),
  });
  assert.equal(rSecondOk.ok, true);
  assert.equal(rSecondOk.ok && Array.isArray(rSecondOk.chain) && rSecondOk.chain.length === pat.chain.length, true);

  // Unlocked workspace anchored to requestChainGenesis rejects mismatched chain against a live grant.
  const rUnlockedForged = verifyCarriedRigRevoke({
    ...base,
    signed: evilRev,
    chain: evil.chain,
    requestChainGenesis: pat.genesis(),
  });
  assert.equal(rUnlockedForged.ok, false);
  assert.equal(!rUnlockedForged.ok && rUnlockedForged.transient, false);

  // Unlocked workspace unanchored never self-anchors incoming chain -> transient wait.
  const rUnanchoredWithChain = verifyCarriedRigRevoke({ ...base, signed: evilRev, chain: evil.chain });
  assert.equal(rUnanchoredWithChain.ok, false);
  assert.equal(!rUnanchoredWithChain.ok && rUnanchoredWithChain.transient, true);
  assert.equal(!rUnanchoredWithChain.ok && rUnanchoredWithChain.error, "waiting for owner's personal lock");

  // Unlocked workspace unanchored with no chain -> transient wait.
  const rUnanchoredWait = verifyCarriedRigRevoke({ ...base, signed: rev2, chain: null });
  assert.equal(rUnanchoredWait.ok, false);
  assert.equal(!rUnanchoredWait.ok && rUnanchoredWait.transient, true);
  assert.equal(!rUnanchoredWait.ok && rUnanchoredWait.error, "waiting for owner's personal lock");
});

test("P1-R adversarial: lock.person.offer poisoning on unlocked unanchored workspace cannot revoke active grant or write tombstone", async () => {
  const pat = person("pat");
  const evil = person("pat");
  const rigObj: CloudRig = { id: RIG, name: "Rig", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" };
  const nowSec = Math.floor(START / 1000);
  const evilRevLive = evil.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-live-poison", at: nowSec });
  const evilRevTomb = evil.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-tomb-poison", at: nowSec });

  const dir = mkdtempSync(join(tmpdir(), "sf-carry-p1r-"));
  const dbPath = join(dir, "test.db");
  try {
    writeState(dir, {
      workspace: WS,
      workspace_name: "WS",
      station: CHILD_ST,
      name: "Child",
      origin: "https://app.still.fail",
      relay_url: "",
      relay_urls: [],
      peers: [],
      grant_keys: [],
      revocations: [],
    });
    const cloud = new Cloud(dir);
    // Simulate in-roster malicious peer poisoning `personChains` via `lock.person.offer` with a forged `sub="pat"` chain.
    personChainsOf(cloud).take(evil.genesis(), "pat", evil.chain, WS);
    assert.equal(personChainsOf(cloud).of("pat").length, 1);
    (cloud as any).rigsNamed = () => [rigObj];
    (cloud as any).rigOf = () => null;
    (cloud as any).rigIn = () => null;
    (cloud as any).waiting = () => false;
    (cloud as any).locked = () => null;

    const db = new DatabaseSync(dbPath);
    const hub = {
      store: {
        getSession: () => ({ ws: WS }),
        starter: () => "lee@example.com",
        latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }) as any,
        sessionThreadById: () => null,
        insertMessage: () => [1],
        pendingCardHeader: (): null => null,
        withdrawCard: () => true,
        restateCard: () => true,
        subscribe: () => {},
      },
      chat: () => ({ post: async () => "t1" }),
      shared: () => {},
      notify: () => {},
    };
    const reqs = new RigRequests({
      db,
      hub: hub as any,
      home: () => WS,
      self: () => CHILD_ST,
      title: () => "Child",
      bring: async () => ({ until: nowSec + 3600 }),
      release: () => {},
      now: () => START,
    });
    const to: Timeout = { kind: "fixed", seconds: 3600 };
    const gLive: Signed<GrantBody> = pat.says("grant", {
      v: 1 as const, sub: "pat", ws: WS, rig: RIG, station: CHILD_ST, session: "sess-poison",
      chat: "CHAT/sess-poison", title: "Child", by: "lee@example.com",
      request: "rq-live-poison", timeout: to, at: nowSec, exp: latest(nowSec, to),
    });
    // Active grant with no local chain on an unlocked workspace whose rig has not yet reported heardPerson.
    await reqs.adopt({
      id: "rq-live-poison", ws: WS, session: "sess-poison", chat: "CHAT/sess-poison",
      rig: RIG, rigName: "Rig", owner: "pat", ownerEmail: "pat@example.com",
      reason: "build", timeout: to, at: nowSec, title: "Child", by: "lee@example.com",
      signed: gLive,
    });
    const queued: unknown[] = [];

    for (const [rev, chain] of [
      [evilRevLive, null],
      [evilRevLive, evil.chain],
      [evilRevTomb, null],
      [evilRevTomb, evil.chain],
    ] as const) {
      assert.throws(
        () => handleCarriedRigRevokeRpc({
          peer: "dd".repeat(32),
          request: { method: "rig.revoke.carry", rig: RIG, signed: rev, chain } as unknown as Json,
          ws: WS,
          cloud,
          requests: reqs,
          heardPerson: "",
          now: nowSec,
          queue: (ws, rig, kind, body) => queued.push({ ws, rig, kind, body }),
          flush: () => {},
        }),
        (err: unknown) => err instanceof PeerRefused && isTransientRigRefusal(err.message) && err.message === "waiting for owner's personal lock",
      );
    }

    assert.equal(reqs.get("rq-live-poison")?.status, "granted", "active grant must remain granted");
    assert.equal(reqs.get("rq-tomb-poison"), null, "no tombstone may be written");
    assert.equal(queued.length, 0, "no revoke may be queued to rig_outbox");
    await reqs.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handleCarriedRigRevokeRpc treats {state:null} lock as transient waiting, forwards reconciled chain, and caps payload size", () => {
  const pat = person("pat");
  const second = ed();
  const secondDevId = ed().hex;
  const oldPrefix = [...pat.chain];
  pat.add("device", { key: second.id, id: secondDevId, label: "second" }, pat.first);
  const rigObj: CloudRig = { id: RIG, name: "Rig", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" };
  const now = 1_800_000_000;
  const rev2 = pat.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-rpc-1", at: now }, second);
  const lockedBound = makeWorkspaceLock("pat", pat.genesis());

  const dir = mkdtempSync(join(tmpdir(), "sf-carry-rpc-"));
  try {
    writeState(dir, {
      workspace: WS,
      workspace_name: "WS",
      station: CHILD_ST,
      name: "Child",
      origin: "https://app.still.fail",
      relay_url: "",
      relay_urls: [],
      peers: [],
      grant_keys: [],
      revocations: [],
    });
    const cloud = new Cloud(dir);
    personChainsOf(cloud).take(pat.genesis(), "pat", pat.chain, WS);
    let lockedReturn: ReturnType<Cloud["locked"]> = null;
    (cloud as any).rigsNamed = () => [rigObj];
    (cloud as any).rigOf = () => null;
    (cloud as any).rigIn = () => null;
    (cloud as any).waiting = () => false;
    (cloud as any).locked = () => lockedReturn;

    const queued: { ws: string; rig: string; kind: string; body: Json }[] = [];
    const fakeRequests = {
      get: () => null,
      revokeFromCarry: () => ({ ended: false, tombstone: true }),
    };

    // 1. Oversized request rejected immediately.
    assert.throws(
      () => handleCarriedRigRevokeRpc({
        peer: "dd".repeat(32),
        request: { method: "rig.revoke.carry", rig: RIG, signed: rev2, pad: "x".repeat(600_000) } as unknown as Json,
        ws: WS,
        cloud,
        requests: fakeRequests,
        heardPerson: pat.genesis(),
        now,
        queue: (ws, rig, kind, body) => queued.push({ ws, rig, kind, body }),
        flush: () => {},
      }),
      (err: unknown) => err instanceof PeerRefused && err.message === "too large",
    );

    // 2. Workspace lock present with { state: null } (waiting == false) -> transient "waiting for workspace lock".
    lockedReturn = { state: null, hash: "00".repeat(32), seq: 0, chain: [] } as unknown as ReturnType<Cloud["locked"]>;
    assert.throws(
      () => handleCarriedRigRevokeRpc({
        peer: "dd".repeat(32),
        request: { method: "rig.revoke.carry", rig: RIG, signed: rev2, chain: oldPrefix } as unknown as Json,
        ws: WS,
        cloud,
        requests: fakeRequests,
        heardPerson: pat.genesis(),
        now,
        queue: (ws, rig, kind, body) => queued.push({ ws, rig, kind, body }),
        flush: () => {},
      }),
      (err: unknown) => err instanceof PeerRefused && isTransientRigRefusal(err.message) && err.message === "waiting for workspace lock",
    );

    // 3. Valid carry with older prefix forwards reconciled 2-entry chain to rig_outbox("revoke").
    lockedReturn = { state: lockedBound.state, hash: "00".repeat(32), seq: 0, chain: [] } as unknown as ReturnType<Cloud["locked"]>;
    const res = handleCarriedRigRevokeRpc({
      peer: "dd".repeat(32),
      request: { method: "rig.revoke.carry", rig: RIG, signed: rev2, chain: oldPrefix } as unknown as Json,
      ws: WS,
      cloud,
      requests: fakeRequests,
      heardPerson: pat.genesis(),
      now,
      queue: (ws, rig, kind, body) => queued.push({ ws, rig, kind, body }),
      flush: () => {},
    });
    assert.deepEqual(res, { ok: true, ended: false, tombstone: true, queued: true });
    assert.equal(queued.length, 1);
    assert.equal((queued[0]!.body as any).chain.length, pat.chain.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RigOutbox deduplicates revoke & revoke.carry, excludes revoke.carry from hasEnd, and retries transient lock waits", async () => {
  const db = new DatabaseSync(":memory:");
  const pat = person("pat");
  const rev = pat.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-dedupe", at: 1_800_000_000 });
  const asked: { rig: string; req: Json }[] = [];
  let failMode: "lock_wait" | "perm" | "ok" = "lock_wait";
  const failed: string[] = [];
  const outbox = new RigOutbox(
    db,
    async (rig, req) => {
      asked.push({ rig, req });
      if (failMode === "lock_wait") throw new PeerRefused("waiting for owner's personal lock");
      if (failMode === "perm") throw new PeerRefused("the signature does not hold");
      return { ok: true };
    },
    (ws, rig) => failed.push(`${ws}:${rig}`),
  );

  // Queue revoke.carry twice (second with chain) -> single row upgraded in place, NOT counted by hasEnd.
  outbox.queue(WS, CHILD_ST, "revoke.carry", { rig: RIG, signed: rev, chain: null } as unknown as Json);
  outbox.queue(WS, CHILD_ST, "revoke.carry", { rig: RIG, signed: rev, chain: pat.chain } as unknown as Json);
  assert.equal(outbox.has(WS, CHILD_ST), true);
  assert.equal(outbox.hasEnd(WS, CHILD_ST), false);
  const carryRows = db.prepare("SELECT kind, body FROM rig_outbox WHERE ws = ? AND rig = ?").all(WS, CHILD_ST) as { kind: string; body: string }[];
  assert.equal(carryRows.length, 1);
  assert.equal(carryRows[0]!.kind, "revoke.carry");
  assert.equal(JSON.parse(carryRows[0]!.body).chain.length, 1);

  // Transient lock wait keeps row in outbox; success drains it.
  assert.equal(await outbox.flush(WS, CHILD_ST), false);
  assert.equal(outbox.has(WS, CHILD_ST), true);
  assert.equal(failed.length, 1);
  assert.equal(asked[0]!.req.method, "rig.revoke.carry");

  failMode = "ok";
  assert.equal(await outbox.flush(WS, CHILD_ST), true);
  assert.equal(outbox.has(WS, CHILD_ST), false);

  // Dedupe revoke rows for the same request while keeping hasEnd true.
  outbox.queue(WS, RIG, "revoke", { signed: rev, chain: null } as unknown as Json);
  outbox.queue(WS, RIG, "revoke", { signed: rev, chain: pat.chain } as unknown as Json);
  assert.equal(outbox.hasEnd(WS, RIG), true);
  const revRows = db.prepare("SELECT n FROM rig_outbox WHERE ws = ? AND rig = ? AND kind = 'revoke'").all(WS, RIG);
  assert.equal(revRows.length, 1);
  db.close();
});

test("RigOutbox prevents revoke.carry head-of-line blocking, bounds retries by elapsed CARRY_FOR_MS, resets on upgrade, and guards permanent delete", async () => {
  const db = new DatabaseSync(":memory:");
  const pat = person("pat");
  const rev = pat.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-hol", at: 1_800_000_000 });
  const deliveredMethods: string[] = [];
  let carryBehavior: "transient_missing" | "perm_after_upgrade" = "transient_missing";
  let upgradeOnNextAsk = false;
  let nowMs = 1_000_000;
  const outbox = new RigOutbox(
    db,
    async (_rig, req) => {
      const m = String(req.method);
      if (m === "rig.revoke.carry") {
        if (upgradeOnNextAsk) {
          upgradeOnNextAsk = false;
          // Simulate concurrent in-place chain upgrade while the old body is in flight.
          outbox.queue(WS, CHILD_ST, "revoke.carry", { rig: RIG, signed: rev, chain: pat.chain } as unknown as Json);
          throw new PeerRefused("signed by a key that is not on this rig's person's own lock");
        }
        if (carryBehavior === "transient_missing") throw new PeerRefused("no such rig in this workspace");
      }
      deliveredMethods.push(m);
      return { ok: true };
    },
    () => {},
    undefined,
    () => nowMs,
  );

  // 1. HOL prevention: revoke.carry queued BEFORE release must NOT block release on transient failure.
  outbox.queue(WS, CHILD_ST, "revoke.carry", { rig: RIG, signed: rev, chain: null } as unknown as Json);
  outbox.queue(WS, CHILD_ST, "release", { request: "rq-other", ws: WS } as unknown as Json);
  const ok1 = await outbox.flush(WS, CHILD_ST);
  assert.equal(ok1, false);
  assert.deepEqual(deliveredMethods, ["rig.release"]);
  assert.equal(outbox.has(WS, CHILD_ST), true);

  // 2. Rapid burst (20 flushes in 10s, simulating bus.heard wakeups) must NOT drop revoke.carry within 1h.
  for (let i = 0; i < 20; i++) {
    nowMs += 500;
    await outbox.flush(WS, CHILD_ST);
  }
  assert.equal(outbox.has(WS, CHILD_ST), true);

  // 3. Body-guarded permanent refusal delete (P2-A) AND in-place upgrade resets first-failed timer (P2-2).
  nowMs += 50 * 60_000; // 50m after first failure
  upgradeOnNextAsk = true;
  await outbox.flush(WS, CHILD_ST);
  const rowsAfterUpgrade = db.prepare("SELECT body FROM rig_outbox WHERE ws = ? AND rig = ? AND kind = 'revoke.carry'").all(WS, CHILD_ST) as { body: string }[];
  assert.equal(rowsAfterUpgrade.length, 1);
  assert.equal(JSON.parse(rowsAfterUpgrade[0]!.body).chain.length, 1);

  // 4. First transient failure after upgrade starts a fresh 1h window: +50m still kept, +60m drops.
  carryBehavior = "transient_missing";
  await outbox.flush(WS, CHILD_ST);
  assert.equal(outbox.has(WS, CHILD_ST), true);
  nowMs += 50 * 60_000;
  await outbox.flush(WS, CHILD_ST);
  assert.equal(outbox.has(WS, CHILD_ST), true);
  nowMs += 10 * 60_000;
  await outbox.flush(WS, CHILD_ST);
  assert.equal(outbox.has(WS, CHILD_ST), false);
  db.close();
});

test("RigRequests.revokeFromCarry ends live local grant without re-emitting release and tombstones early carry before delayed adopt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-carry-req-"));
  const dbPath = join(dir, "test.db");
  const pat = person("pat");
  const nowSec = Math.floor(START / 1000);
  const mkGrant = (reqId: string, session: string): Signed<GrantBody> => {
    const to: Timeout = { kind: "fixed", seconds: 3600 };
    return pat.says("grant", {
      v: 1, sub: "pat", ws: WS, rig: RIG, station: CHILD_ST, session,
      chat: `CHAT/${session}`, title: "Child", by: "lee@example.com",
      request: reqId, timeout: to, at: nowSec, exp: latest(nowSec, to),
    });
  };

  try {
    const db1 = new DatabaseSync(dbPath);
    const hub = {
      store: {
        getSession: () => ({ ws: WS }),
        starter: () => "lee@example.com",
        latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }) as any,
        sessionThreadById: () => null,
        insertMessage: () => [1],
        pendingCardHeader: (): null => null,
        withdrawCard: () => true,
        restateCard: () => true,
        subscribe: () => {},
      },
      chat: () => ({ post: async () => "t1" }),
      shared: () => {},
      notify: () => {},
    };
    const releaseCalls: string[] = [];
    const reqs1 = new RigRequests({
      db: db1,
      hub: hub as any,
      home: () => WS,
      self: () => CHILD_ST,
      title: () => "Child",
      bring: async () => ({ until: nowSec + 3600 }),
      release: (r) => releaseCalls.push(r.id),
      now: () => START,
    });

    // Adopt a live grant, then end via revokeFromCarry -> ended locally, release callback NOT re-invoked.
    const g1 = mkGrant("rq-live", "sess-live");
    await reqs1.adopt({
      id: "rq-live", ws: WS, session: "sess-live", chat: "CHAT/sess-live",
      rig: RIG, rigName: "Rig", owner: "pat", ownerEmail: "pat@example.com",
      reason: "build", timeout: g1.body.timeout, at: nowSec, title: "Child", by: "lee@example.com",
      signed: g1, chain: pat.chain,
    });
    assert.equal(reqs1.get("rq-live")?.status, "granted");
    const out1 = reqs1.revokeFromCarry(WS, RIG, "rq-live");
    assert.deepEqual(out1, { ended: true, tombstone: false });
    assert.equal(reqs1.get("rq-live")?.status, "ended");
    assert.equal(releaseCalls.length, 0);

    // Early revokeFromCarry before adopt -> persists revoked tombstone.
    const out2 = reqs1.revokeFromCarry(WS, RIG, "rq-late");
    assert.deepEqual(out2, { ended: false, tombstone: true });
    await reqs1.close();
    db1.close();

    // Reopen DB (restart) -> delayed adopt for rq-late is permanently refused as already revoked.
    const db2 = new DatabaseSync(dbPath);
    const reqs2 = new RigRequests({
      db: db2,
      hub: hub as any,
      home: () => WS,
      self: () => CHILD_ST,
      title: () => "Child",
      bring: async () => ({ until: nowSec + 3600 }),
      release: (r) => releaseCalls.push(r.id),
      now: () => START,
    });
    const g2 = mkGrant("rq-late", "sess-late");
    await assert.rejects(
      () => reqs2.adopt({
        id: "rq-late", ws: WS, session: "sess-late", chat: "CHAT/sess-late",
        rig: RIG, rigName: "Rig", owner: "pat", ownerEmail: "pat@example.com",
        reason: "build", timeout: g2.body.timeout, at: nowSec, title: "Child", by: "lee@example.com",
        signed: g2, chain: pat.chain,
      }),
      (err: unknown) => err instanceof Refused && err.message === "the grant was already revoked",
    );
    await reqs2.close();
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Rig cloud mailbox P2-1 & P2-2: cold-start revSeq=0 sets needsFullCloudSync and live push persists in 1 write", async () => {
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-p2", clock.clock);
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-p2-"));
  const pat = person("pat");
  const nowSec = () => Math.floor(fibers.now() / 1000);
  try {
    writeState(dir, {
      workspace: WS,
      workspace_name: "WS",
      station: RIG,
      name: "Rig",
      origin: "https://app.still.fail",
      relay_url: "",
      relay_urls: [],
      peers: [],
      grant_keys: [],
      revocations: [],
      rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: pat.genesis() },
    });
    const cloud = new Cloud(dir, false, clock.clock);
    const bus = new PeerBus({ sleep: async () => {} });
    const rig = new Rig({
      data: dir,
      cloud,
      bus,
      busy: () => false,
      stop: () => {},
      running: () => [],
      fibers,
    });

    const sent: unknown[] = [];
    let sendAllowed = false;
    cloud.rigRevokeReceiver!.onOpen((frame) => {
      sent.push(frame);
      return sendAllowed;
    });
    // Initial sync at revSeq=0 failed to send -> retry scheduled with full=true (P2-1).
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { type: "rig_revoke.sync", after: 0 });

    // Live push seq=1 arrives while revSeq is still 0 (before full sync succeeded):
    // must persist in a single write (rev increments once for grants+revSeq, not 3 times) and advance revSeq to 1.
    const revBefore = rig.grants.rev();
    const rev1 = pat.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: "rq-live-1", at: nowSec() });
    cloud.rigRevokeReceiver!.onFrame(
      { type: "rig_revoke", seq: 1, workspace: WS, signed: rev1, chain: pat.chain },
      () => true,
    );
    await rig.cloudRevokeSettled();
    assert.equal(rig.grants.revSeq(), 1);
    assert.equal(rig.grants.rev() - revBefore, 1, "live push must perform 1 atomic grants.json write, not 3");

    // Because P2-1 set #needsFullCloudSync=true on cold start, the pending retry still sends after: 0 (not after: 1)!
    sent.length = 0;
    sendAllowed = true;
    await clock.adjust(5_000);
    await settle(4);
    assert.deepEqual([...sent], [{ type: "rig_revoke.sync", after: 0 }]);

    // Completing the full sync clears #needsFullCloudSync so reconnect syncs from revSeq=1.
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 1, more: false, entries: [] }, () => true);
    await rig.cloudRevokeSettled();
    sent.length = 0;
    cloud.rigRevokeReceiver!.onClose();
    cloud.rigRevokeReceiver!.onOpen((frame) => {
      sent.push(frame);
      return true;
    });
    assert.deepEqual([...sent], [{ type: "rig_revoke.sync", after: 1 }]);

    await rig.close();
    await fibers.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

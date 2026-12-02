// Wave 6C-2: 24-word persistent `recoveryAnchor` re-anchoring after personal-lock `replace` (`root A -> root B`)
// on a non-safe-mode Node station, preserving protection against unanchored replacement roots, `recoverySignPub`
// mutation, lagging-station divergence after subsequent updates/tombstones, same-seq sibling forks, key-collision
// ambiguity, missing roots, and `GET /vault/boxes` `ownChains` delivery.
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign as nodeSign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, signedBytes as lockBytes } from "../../shared/lock.ts";
import { personalOwnVaultChains, personalVaultLock, personalVaultLockWithOverride, type PersonalSources, type VaultsHeld } from "../src/cloud/vault-lock.ts";
import { routes } from "../src/api/routes/vault.ts";
import type { Request } from "../src/api/request.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import {
  type BoxCert, type Item, type RecoveryAnchor, type Sig, type Vault, TAG, boxPublic, certOk, encryptWith, itemContext, keyContext,
  recoveryPair, recoverySignPair, sealWith, signedBytes,
} from "../src/vault/crypto.ts";
import { VaultStore } from "../src/vault/store.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZR";
const V1 = "v_01HZZZZZZZZZZZZZZZZZZZZZZ1";
const V2 = "v_01HZZZZZZZZZZZZZZZZZZZZZZ2";
const ITEM1 = "i_01HZZZZZZZZZZZZZZZZZZZZZZ1";

function ed(seed: Uint8Array) {
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

function makePersonChain(sub: string, personalKey: Key, devId: string, signKeyId: string, at: number): { genesis: string; entries: Entry[] } {
  const g: Omit<Entry, "sig"> = {
    v: 1,
    ws: `person:${sub}`,
    seq: 0,
    prev: null,
    at,
    kind: "genesis",
    body: { sub, device: { key: personalKey.id, id: devId, label: `${sub}-${at}`, sign_key: signKeyId } },
  };
  const h = entryHash(g as Entry);
  const entry: Entry = { ...g, sig: { key: personalKey.id, alg: "Ed25519", sig: personalKey.sign(Buffer.from(lockBytes(h))) } };
  return { genesis: h, entries: [entry] };
}

function signed<T extends Record<string, unknown>>(o: T, tag: string, k: Key): T & { sig: Sig } {
  return { ...o, sig: { key: k.id, alg: "Ed25519", sig: k.sign(signedBytes(o, tag)) } };
}

function signAnchor(
  payload: { ws: string; id: string; owner: string; root: string; epoch: number },
  rec: ReturnType<typeof recoverySignPair>,
): RecoveryAnchor {
  return {
    root: payload.root,
    epoch: payload.epoch,
    sig: { key: rec.pub, alg: "Ed25519", sig: nodeSign(null, signedBytes(payload, TAG.recover), rec.priv).toString("hex") },
  };
}

function makeStationHarness(chains: [string, Entry[]][]) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const cacheOwner = {};
  let chainsVer = 1;
  const chainList = [...chains];
  const membersMap = new Map([["alice", "alice@example.com"]]);
  const rolesMap = new Map([["alice", "owner"]]);
  const sources: PersonalSources = {
    chains: {
      version: () => chainsVer,
      every: () => chainList,
    },
    members: {
      version: () => 1,
      members: () => membersMap,
      roles: () => rolesMap,
    },
  };
  const held: VaultsHeld = {
    version: () => vaults.version(),
    vaults: (ws) => vaults.vaults(ws),
    boxes: (ws) => vaults.boxes(ws),
    certOk: (lock, cert) => certOk(lock, cert) === null,
  };
  const getLock = (ws: string) => personalVaultLock(cacheOwner, ws, sources, held);
  const getRecoveryLock = (ws: string, sub: string, gen: string) => personalVaultLockWithOverride(ws, sources, held, sub, gen);
  const getOwnChains = (ws: string, sub: string) => personalOwnVaultChains(ws, sources, sub);
  const api = routes({
    vaults,
    lock: (ws) => getLock(ws),
    recoveryLock: getRecoveryLock,
    ownChains: getOwnChains,
  });
  const call = async (method: string, url: string, bodyObj?: unknown, device = "", sub = "alice") => {
    const [path, queryStr] = url.split("?");
    const route = api.find((r) => r.method === method && r.pattern.test(path!));
    assert.ok(route, `no route for ${method} ${path}`);
    const match = route.pattern.exec(path!)!;
    const viewer: Viewer = { sub, email: `${sub}@example.com`, name: sub, workspace: WS, role: "owner", device };
    const req: Request = {
      method,
      path: path!,
      query: queryStr ? (queryStr.split("&").map((kv) => kv.split("=")) as [string, string][]) : [],
      headers: {},
      body: bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj)),
      viewer,
      lang: "en",
    };
    const ans = await route.handle(req, match.slice(1));
    return { status: ans.status, body: JSON.parse(String(ans.body)) };
  };
  return {
    vaults,
    getLock,
    call,
    addChain(gen: string, entries: Entry[]) {
      chainList.push([gen, entries]);
      chainsVer++;
    },
  };
}

test("Wave 6C-2: persistent recoveryAnchor re-anchors across lagging stations, tombstones, and immutability checks", async () => {
  const aliceOldPerson = ed(fill(1));
  const aliceOldDev = ed(fill(2));
  const aliceOldSigner = ed(fill(3));
  const aliceOldBox = boxPublic(fill(4));

  const aliceNewPerson = ed(fill(11));
  const aliceNewDev = ed(fill(12));
  const aliceNewSigner = ed(fill(13));
  const aliceNewBox = boxPublic(fill(14));

  const thiefPerson = ed(fill(21));
  const thiefDev = ed(fill(22));
  const thiefSigner = ed(fill(23));
  const thiefBox = boxPublic(fill(24));

  const rootA = makePersonChain("alice", aliceOldPerson, aliceOldDev.hex, aliceOldSigner.id, 1000);
  const rootB = makePersonChain("alice", aliceNewPerson, aliceNewDev.hex, aliceNewSigner.id, 2000);
  const rootEvil = makePersonChain("alice", thiefPerson, thiefDev.hex, thiefSigner.id, 2500);

  const entropy = fill(0x42);
  const recBox = recoveryPair(entropy);
  const recSign = recoverySignPair(entropy);
  const wrongRecSign = recoverySignPair(fill(0x99));

  const st1 = makeStationHarness([[rootA.genesis, rootA.entries]]);
  const st2 = makeStationHarness([[rootA.genesis, rootA.entries]]);

  // 1. Alice sets up two personal vaults V1 (at=1000) and V2 (at=5000, pre-6C-2 without recoverySignPub) on root A.
  const certOld: BoxCert = signed({ v: 1 as const, ws: WS, device: aliceOldDev.hex, box: aliceOldBox, recovery: recBox.pub, at: 1000 }, TAG.box, aliceOldSigner);
  assert.equal((await st1.call("PUT", "/vault/boxes", certOld, aliceOldDev.hex)).status, 200);
  assert.equal((await st2.call("PUT", "/vault/boxes", certOld, aliceOldDev.hex)).status, 200);

  const dek0 = fill(0xaa);
  const v1Seq0: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 0, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 0,
    keys: [{ cert: certOld, wrapped: sealWith(aliceOldBox, dek0, keyContext(WS, V1, 0), fill(0x31)) }],
    recovery: sealWith(recBox.pub, dek0, keyContext(WS, V1, 0), fill(0x32)),
    recoveryPub: recBox.pub, recoveryEpoch: 0, recoverySignPub: recSign.pub, at: 1000,
  }, TAG.vault, aliceOldSigner);
  const v2Seq0: Vault = signed({
    v: 1 as const, ws: WS, id: V2, seq: 0, owner: "alice", name: "Legacy Personal", members: ["alice"], epoch: 0,
    keys: [{ cert: certOld, wrapped: sealWith(aliceOldBox, dek0, keyContext(WS, V2, 0), fill(0x33)) }],
    recovery: sealWith(recBox.pub, dek0, keyContext(WS, V2, 0), fill(0x34)),
    recoveryPub: recBox.pub, recoveryEpoch: 0, at: 5000,
  }, TAG.vault, aliceOldSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1Seq0)).status, 200);
  assert.equal((await st1.call("PUT", "/vault/vaults", v2Seq0)).status, 200);
  assert.equal((await st2.call("PUT", "/vault/vaults", v1Seq0)).status, 200);
  assert.equal((await st2.call("PUT", "/vault/vaults", v2Seq0)).status, 200);

  // 1b. Stolen root-A device MUST NOT change or remove `recoverySignPub` once set!
  const { sig: _s0, ...v1Seq0Rest } = v1Seq0;
  const v1HijackRsp = signed({ ...v1Seq0Rest, seq: 1, recoverySignPub: wrongRecSign.pub, at: 1005 }, TAG.vault, aliceOldSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1HijackRsp)).status, 400);
  const { recoverySignPub: _dropRsp, ...v1DropBase } = v1Seq0Rest;
  const v1DropRsp = signed({ ...v1DropBase, seq: 1, at: 1006 }, TAG.vault, aliceOldSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1DropRsp)).status, 400);

  const item0: Item = signed({
    v: 1 as const, ws: WS, vault: V1, id: ITEM1, version: 0, epoch: 0,
    ct: encryptWith(dek0, Buffer.from("secret-v0"), itemContext(WS, V1, ITEM1, 0, 0), fill(0x51, 12)),
    at: 1001,
  }, TAG.item, aliceOldSigner);
  assert.equal((await st1.call("PUT", "/vault/items", item0)).status, 200);

  // 2. Before rootB arrives on st1, valid recoveryAnchor MUST fail closed with 409 vault_recovery_root_missing (NEVER fall back to rootA).
  const certNew: BoxCert = signed({ v: 1 as const, ws: WS, device: aliceNewDev.hex, box: aliceNewBox, recovery: recBox.pub, at: 2100 }, TAG.box, aliceNewSigner);
  const dek1 = fill(0xbb);
  const anchorB = signAnchor({ ws: WS, id: V1, owner: "alice", root: rootB.genesis, epoch: 1 }, recSign);
  const v1New: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 1,
    keys: [{ cert: certNew, wrapped: sealWith(aliceNewBox, dek1, keyContext(WS, V1, 1), fill(0x71)) }],
    recovery: sealWith(recBox.pub, dek1, keyContext(WS, V1, 1), fill(0x72)),
    recoveryPub: recBox.pub, recoveryEpoch: 1, recoverySignPub: recSign.pub,
    recoveryAnchor: anchorB, at: 2100,
  }, TAG.vault, aliceNewSigner);
  const missingRootRes = await st1.call("PUT", "/vault/vaults", v1New);
  assert.equal(missingRootRes.status, 409);
  assert.equal(missingRootRes.body.code, "vault_recovery_root_missing");
  assert.equal(st1.getLock(WS).persons.get("alice"), rootA.genesis);

  // 3. Now rootB and rootEvil arrive on st1; st2 also receives rootB later when it reconnects.
  st1.addChain(rootB.genesis, rootB.entries);
  st1.addChain(rootEvil.genesis, rootEvil.entries);
  assert.equal(st1.getLock(WS).persons.get("alice"), rootA.genesis);

  // 4. Thief without words or with wrong words or replaying anchorB for rootEvil MUST fail.
  const certEvil: BoxCert = signed({ v: 1 as const, ws: WS, device: thiefDev.hex, box: thiefBox, at: 2600 }, TAG.box, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/boxes", certEvil, thiefDev.hex)).status, 400);
  const dekEvil = fill(0xee);
  const v1ThiefWrongWords: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 1,
    keys: [{ cert: certEvil, wrapped: sealWith(thiefBox, dekEvil, keyContext(WS, V1, 1), fill(0x62)) }],
    recoverySignPub: recSign.pub,
    recoveryAnchor: signAnchor({ ws: WS, id: V1, owner: "alice", root: rootEvil.genesis, epoch: 1 }, wrongRecSign),
    at: 2602,
  }, TAG.vault, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1ThiefWrongWords)).status, 400);
  const v1ReplayThiefSigner: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 1,
    keys: [{ cert: certEvil, wrapped: sealWith(thiefBox, dekEvil, keyContext(WS, V1, 1), fill(0x63)) }],
    recoverySignPub: recSign.pub,
    recoveryAnchor: anchorB,
    at: 2603,
  }, TAG.vault, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1ReplayThiefSigner)).status, 400);
  assert.equal(st1.getLock(WS).persons.get("alice"), rootA.genesis);

  // 5. Legitimate re-anchor succeeds on st1 and switches chosen() to rootB EVEN THOUGH V2 (un-anchored) has higher at=5000!
  assert.equal((await st1.call("PUT", "/vault/vaults", v1New)).status, 200);
  assert.equal(st1.getLock(WS).persons.get("alice"), rootB.genesis);
  assert.equal((await st1.call("PUT", "/vault/boxes", certNew, aliceNewDev.hex)).status, 200);

  // 6. Subsequent ordinary update (seq=2, setLasts) preserves `recoveryAnchor` unchanged (and stripping it is rejected!).
  const { sig: _s1, ...v1NewRest } = v1New;
  const { recoveryAnchor: _dropAnchor, ...v1StripAnchor } = v1NewRest;
  const v1Stripped = signed({ ...v1StripAnchor, seq: 2, lasts: "hour" as const, at: 2105 }, TAG.vault, aliceNewSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1Stripped)).status, 400);

  const v1Seq2: Vault = signed({ ...v1NewRest, seq: 2, lasts: "hour" as const, at: 2105 }, TAG.vault, aliceNewSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1Seq2)).status, 200);

  // 7. Offline lagging station st2 reconnects (gets rootB) and ONLY receives latest seq=2 (missed seq=1!):
  //    Persistent `recoveryAnchor` lets st2 catch up directly from seq=0 to seq=2 and immediately switch to rootB!
  st2.addChain(rootB.genesis, rootB.entries);
  assert.equal(st2.getLock(WS).persons.get("alice"), rootA.genesis);
  const lagRes = await st2.call("PUT", "/vault/vaults?copy=1", v1Seq2);
  assert.equal(lagRes.status, 200);
  assert.equal(st2.getLock(WS).persons.get("alice"), rootB.genesis);
  // Retired rootA device can NO LONGER write on st2!
  const oldWriteAfterLag = signed({ ...v1NewRest, seq: 3, lasts: "chat" as const, at: 6000 }, TAG.vault, aliceOldSigner);
  assert.equal((await st2.call("PUT", "/vault/vaults", oldWriteAfterLag)).status, 400);

  // 8. Deleting V1 (tombstone preserves `recoveryAnchor`) MUST NOT revert chosen() back to rootA even with legacy V2 still on rootA!
  const { sig: _s2, recovery: _r2, recoveryPub: _rp2, recoveryEpoch: _re2, recoverySignPub: _rsp2, ...v1DelRest } = v1Seq2;
  const v1Deleted: Vault = signed({
    ...v1DelRest, seq: 3, epoch: 2, keys: [], deleted: true as const, at: 2110,
  }, TAG.vault, aliceNewSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1Deleted)).status, 200);
  assert.equal(st1.getLock(WS).persons.get("alice"), rootB.genesis);
  // A third lagging station that missed seq=1 AND seq=2 even catches up directly to the tombstone seq=3!
  const st3 = makeStationHarness([[rootA.genesis, rootA.entries]]);
  assert.equal((await st3.call("PUT", "/vault/vaults", v1Seq0)).status, 200);
  assert.equal((await st3.call("PUT", "/vault/vaults", v2Seq0)).status, 200);
  st3.addChain(rootB.genesis, rootB.entries);
  assert.equal(st3.getLock(WS).persons.get("alice"), rootA.genesis);
  assert.equal((await st3.call("PUT", "/vault/vaults?copy=1", v1Deleted)).status, 200);
  assert.equal(st3.getLock(WS).persons.get("alice"), rootB.genesis);

  // 9. Same-seq sibling fork convergence (st4 has seq=1 epoch=0 normal edit on rootA; copy brings seq=1 epoch=1 re-anchor on rootB)
  //    AND GET /vault/boxes exposes `ownChains` containing both rootA and rootB for fresh-device verification.
  const st4 = makeStationHarness([[rootA.genesis, rootA.entries]]);
  assert.equal((await st4.call("PUT", "/vault/vaults", v1Seq0)).status, 200);
  const v1NormalSeq1: Vault = signed({ ...v1Seq0Rest, seq: 1, lasts: "hour" as const, at: 1500 }, TAG.vault, aliceOldSigner);
  assert.equal((await st4.call("PUT", "/vault/vaults", v1NormalSeq1)).status, 200);
  st4.addChain(rootB.genesis, rootB.entries);
  const boxesRes = await st4.call("GET", "/vault/boxes");
  assert.equal(boxesRes.status, 200);
  assert.equal(Array.isArray(boxesRes.body.ownChains), true);
  assert.equal(boxesRes.body.ownChains.length, 2);
  // Same-seq sibling copy with valid recoveryAnchor MUST converge cleanly to rootB (200) and switch chosen() to rootB!
  const sibRes = await st4.call("PUT", "/vault/vaults?copy=1", v1New);
  assert.equal(sibRes.status, 200);
  assert.equal(st4.getLock(WS).persons.get("alice"), rootB.genesis);
  assert.equal(st4.vaults.vault(WS, V1)?.epoch, 1);
  // Same-seq sibling trying to swap recoverySignPub MUST still be rejected (400).
  const v1BadSib: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 1,
    keys: [{ cert: certNew, wrapped: sealWith(aliceNewBox, dek1, keyContext(WS, V1, 1), fill(0x73)) }],
    recovery: sealWith(recBox.pub, dek1, keyContext(WS, V1, 1), fill(0x74)),
    recoveryPub: recBox.pub, recoveryEpoch: 1, recoverySignPub: wrongRecSign.pub,
    recoveryAnchor: anchorB, at: 2100,
  }, TAG.vault, aliceNewSigner);
  const st5 = makeStationHarness([[rootA.genesis, rootA.entries]]);
  assert.equal((await st5.call("PUT", "/vault/vaults", v1Seq0)).status, 200);
  assert.equal((await st5.call("PUT", "/vault/vaults", v1NormalSeq1)).status, 200);
  st5.addChain(rootB.genesis, rootB.entries);
  assert.equal((await st5.call("PUT", "/vault/vaults?copy=1", v1BadSib)).status, 400);
});

test("Wave 6C-2: chosen() uses recoveryAnchor.root to disambiguate chains sharing a signing key", async () => {
  const sharedSigner = ed(fill(41));
  const personA = ed(fill(42));
  const personB = ed(fill(43));
  const devA = ed(fill(44));
  const devB = ed(fill(45));
  const rootA = makePersonChain("alice", personA, devA.hex, sharedSigner.id, 1000);
  const rootB = makePersonChain("alice", personB, devB.hex, sharedSigner.id, 2000);
  const recSign = recoverySignPair(fill(46));
  const recBox = recoveryPair(fill(46));
  const boxB = boxPublic(fill(47));

  // Both rootA and rootB have a device using `sharedSigner.id`!
  const st = makeStationHarness([[rootA.genesis, rootA.entries], [rootB.genesis, rootB.entries]]);
  const certA: BoxCert = signed({ v: 1 as const, ws: WS, device: devA.hex, box: boxB, at: 1000 }, TAG.box, sharedSigner);
  const certB: BoxCert = signed({ v: 1 as const, ws: WS, device: devB.hex, box: boxB, at: 2000 }, TAG.box, sharedSigner);
  const dek0 = fill(0x55);
  const v0: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
    keys: [{ cert: certA, wrapped: sealWith(boxB, dek0, keyContext(WS, V1, 0), fill(0x81)) }],
    recovery: sealWith(recBox.pub, dek0, keyContext(WS, V1, 0), fill(0x82)),
    recoveryPub: recBox.pub, recoveryEpoch: 0, recoverySignPub: recSign.pub, at: 1000,
  }, TAG.vault, sharedSigner);
  // Seed st on rootA first via a rootA-only harness, or check override directly:
  const stOnlyA = makeStationHarness([[rootA.genesis, rootA.entries]]);
  assert.equal((await stOnlyA.call("PUT", "/vault/vaults", v0)).status, 200);
  assert.equal(stOnlyA.getLock(WS).persons.get("alice"), rootA.genesis);
  // Even if rootB is missing, a recoveryAnchor targeting rootB MUST fail closed with 409 (NOT fall back to rootA via sharedSigner)!
  const anchorB = signAnchor({ ws: WS, id: V1, owner: "alice", root: rootB.genesis, epoch: 1 }, recSign);
  const v1OnA: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal", members: ["alice"], epoch: 1,
    keys: [{ cert: certA, wrapped: sealWith(boxB, fill(0x66), keyContext(WS, V1, 1), fill(0x83)) }],
    recovery: sealWith(recBox.pub, fill(0x66), keyContext(WS, V1, 1), fill(0x85)),
    recoveryPub: recBox.pub, recoveryEpoch: 1, recoverySignPub: recSign.pub, recoveryAnchor: anchorB, at: 2100,
  }, TAG.vault, sharedSigner);
  assert.equal((await stOnlyA.call("PUT", "/vault/vaults", v1OnA)).status, 409);

  // Now add rootB and submit v1 anchored to rootB -> chosen() MUST pick rootB (not rootA despite sharedSigner appearing in rootA first)!
  stOnlyA.addChain(rootB.genesis, rootB.entries);
  const v1OnB: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal", members: ["alice"], epoch: 1,
    keys: [{ cert: certB, wrapped: sealWith(boxB, fill(0x66), keyContext(WS, V1, 1), fill(0x84)) }],
    recovery: sealWith(recBox.pub, fill(0x66), keyContext(WS, V1, 1), fill(0x86)),
    recoveryPub: recBox.pub, recoveryEpoch: 1, recoverySignPub: recSign.pub, recoveryAnchor: anchorB, at: 2100,
  }, TAG.vault, sharedSigner);
  assert.equal((await stOnlyA.call("PUT", "/vault/vaults", v1OnB)).status, 200);
  assert.equal(stOnlyA.getLock(WS).persons.get("alice"), rootB.genesis);
  void st;
});

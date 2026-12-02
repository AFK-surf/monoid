// Wave 6C-2: 24-word recovery after personal-lock `replace` (`root A -> root B`) on a non-safe-mode Node station,
// preserving full protection against a Cloud-login thief without the 24 recovery words.
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign as nodeSign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, signedBytes as lockBytes } from "../../shared/lock.ts";
import { personalVaultLock, personalVaultLockWithOverride, type PersonalSources, type VaultsHeld } from "../src/cloud/vault-lock.ts";
import { routes } from "../src/api/routes/vault.ts";
import type { Request } from "../src/api/request.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import {
  type BoxCert, type Item, type Sig, type Vault, TAG, boxPublic, certOk, encryptWith, itemContext, keyContext,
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

function signRecovery(o: Record<string, unknown>, rec: ReturnType<typeof recoverySignPair>): Sig {
  const { sig: _s, recoverySig: _r, ...rest } = o;
  return { key: rec.pub, alg: "Ed25519", sig: nodeSign(null, signedBytes(rest, TAG.recover), rec.priv).toString("hex") };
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
  const api = routes({
    vaults,
    lock: (ws) => getLock(ws),
    recoveryLock: getRecoveryLock,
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

test("Wave 6C-2: 24-word recoverySig re-anchors personal vault onto replacement root while rejecting thieves without words", async () => {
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

  // 1. Alice sets up two personal vaults V1 (at=1000) and V2 (at=1500) + an item on root A.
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
    v: 1 as const, ws: WS, id: V2, seq: 0, owner: "alice", name: "Personal 2", members: ["alice"], epoch: 0,
    keys: [{ cert: certOld, wrapped: sealWith(aliceOldBox, dek0, keyContext(WS, V2, 0), fill(0x33)) }],
    recovery: sealWith(recBox.pub, dek0, keyContext(WS, V2, 0), fill(0x34)),
    recoveryPub: recBox.pub, recoveryEpoch: 0, recoverySignPub: recSign.pub, at: 1500,
  }, TAG.vault, aliceOldSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1Seq0)).status, 200);
  assert.equal((await st1.call("PUT", "/vault/vaults", v2Seq0)).status, 200);
  assert.equal((await st2.call("PUT", "/vault/vaults", v1Seq0)).status, 200);

  const item0: Item = signed({
    v: 1 as const, ws: WS, vault: V1, id: ITEM1, version: 0, epoch: 0,
    ct: encryptWith(dek0, Buffer.from("secret-v0"), itemContext(WS, V1, ITEM1, 0, 0), fill(0x51, 12)),
    at: 1001,
  }, TAG.item, aliceOldSigner);
  assert.equal((await st1.call("PUT", "/vault/items", item0)).status, 200);

  // 2. Both root B (legitimate replace) and rootEvil (Cloud-login thief) arrive on st1; st2 also gets root B.
  st1.addChain(rootB.genesis, rootB.entries);
  st1.addChain(rootEvil.genesis, rootEvil.entries);
  st2.addChain(rootB.genesis, rootB.entries);

  // Station MUST stay pinned on root A (anti-hijack).
  assert.equal(st1.getLock(WS).persons.get("alice"), rootA.genesis);

  // 3. Thief on rootEvil cannot publish BoxCert or take over V1 without the 24 words.
  const certEvil: BoxCert = signed({ v: 1 as const, ws: WS, device: thiefDev.hex, box: thiefBox, at: 2600 }, TAG.box, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/boxes", certEvil, thiefDev.hex)).status, 400);

  const dekEvil = fill(0xee);
  const v1ThiefNoSig: Vault = signed({
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 1,
    keys: [{ cert: certEvil, wrapped: sealWith(thiefBox, dekEvil, keyContext(WS, V1, 1), fill(0x61)) }],
    at: 2601,
  }, TAG.vault, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1ThiefNoSig)).status, 400);

  const v1ThiefWrongWordsBase = {
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 1,
    keys: [{ cert: certEvil, wrapped: sealWith(thiefBox, dekEvil, keyContext(WS, V1, 1), fill(0x62)) }],
    recoverySignPub: recSign.pub, recoveryRoot: rootEvil.genesis, at: 2602,
  };
  const v1ThiefWrongWords = signed({ ...v1ThiefWrongWordsBase, recoverySig: signRecovery(v1ThiefWrongWordsBase, wrongRecSign) }, TAG.vault, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1ThiefWrongWords)).status, 400);
  assert.equal(st1.getLock(WS).persons.get("alice"), rootA.genesis);

  // 4. Legitimate D_new builds V1 (seq=1, epoch=1, at=2100 > V2.at=1500) bound to rootB with valid recoverySig.
  const certNew: BoxCert = signed({ v: 1 as const, ws: WS, device: aliceNewDev.hex, box: aliceNewBox, recovery: recBox.pub, at: 2100 }, TAG.box, aliceNewSigner);
  // Before re-anchor, D_new's BoxCert is still refused because st1 is on root A.
  assert.equal((await st1.call("PUT", "/vault/boxes", certNew, aliceNewDev.hex)).status, 400);

  const dek1 = fill(0xbb);
  const v1NewBase = {
    v: 1 as const, ws: WS, id: V1, seq: 1, owner: "alice", name: "Personal 1", members: ["alice"], epoch: 1,
    keys: [{ cert: certNew, wrapped: sealWith(aliceNewBox, dek1, keyContext(WS, V1, 1), fill(0x71)) }],
    recovery: sealWith(recBox.pub, dek1, keyContext(WS, V1, 1), fill(0x72)),
    recoveryPub: recBox.pub, recoveryEpoch: 1, recoverySignPub: recSign.pub,
    recoveryRoot: rootB.genesis, at: 2100,
  };
  const v1RecSig = signRecovery(v1NewBase, recSign);
  const v1New: Vault = signed({ ...v1NewBase, recoverySig: v1RecSig }, TAG.vault, aliceNewSigner);

  // Transit interception attack: thief copies v1RecSig onto a record claiming rootEvil (or with thief's signer on rootB) -> MUST fail!
  const v1ReplayRootEvil = signed({ ...v1NewBase, recoveryRoot: rootEvil.genesis, recoverySig: v1RecSig }, TAG.vault, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1ReplayRootEvil)).status, 400);
  const v1ReplayThiefSigner = signed({ ...v1NewBase, recoverySig: v1RecSig }, TAG.vault, thiefSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1ReplayThiefSigner)).status, 400);
  // Unknown recoveryRoot (not kept on station) MUST fail closed.
  const v1UnknownRootBase = { ...v1NewBase, recoveryRoot: "f".repeat(64) };
  const v1UnknownRoot = signed({ ...v1UnknownRootBase, recoverySig: signRecovery(v1UnknownRootBase, recSign) }, TAG.vault, aliceNewSigner);
  assert.equal((await st1.call("PUT", "/vault/vaults", v1UnknownRoot)).status, 400);
  assert.equal(st1.getLock(WS).persons.get("alice"), rootA.genesis);

  // 5. Legitimate PUT /vault/vaults succeeds and IMMEDIATELY switches st1's personalVaultLock to root B (even while V2 is still on root A)!
  const okRes = await st1.call("PUT", "/vault/vaults", v1New);
  assert.equal(okRes.status, 200);
  assert.equal(st1.getLock(WS).persons.get("alice"), rootB.genesis);

  // 6. Now D_new can publish BoxCert and migrate item0 to version=1, epoch=1 on st1!
  assert.equal((await st1.call("PUT", "/vault/boxes", certNew, aliceNewDev.hex)).status, 200);
  const item1: Item = signed({
    v: 1 as const, ws: WS, vault: V1, id: ITEM1, version: 1, epoch: 1,
    ct: encryptWith(dek1, Buffer.from("secret-v0"), itemContext(WS, V1, ITEM1, 1, 1), fill(0x52, 12)),
    at: 2101,
  }, TAG.item, aliceNewSigner);
  assert.equal((await st1.call("PUT", "/vault/items", item1)).status, 200);

  // 7. Lagging station st2 (still on root A) accepts V1 seq=1 via ?copy=1 and switches immediately to root B!
  assert.equal(st2.getLock(WS).persons.get("alice"), rootA.genesis);
  const copyRes = await st2.call("PUT", "/vault/vaults?copy=1", v1New);
  assert.equal(copyRes.status, 200);
  assert.equal(st2.getLock(WS).persons.get("alice"), rootB.genesis);
});

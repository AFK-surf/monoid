// Wave 6C-2: End-to-end client-core <-> REAL Node station (`station/src/api/routes/vault.ts` + SQLite `VaultStore` +
// `personalVaultLock` / `personalVaultLockWithOverride` / `personalOwnVaultChains`) tests for 24-word personal-vault
// re-anchoring after personal-lock `replace` (`root A -> root B`), covering:
// 1) Main chain: `vault.setup` stamps `recoverySignPub` + initial `recoveryAnchor(rootA, epoch=0)`; `D_new` sees
//    `canRecoverReplaced: true` with `vaults: []`; wrong 24 words return `{ recovered: 0, others: 0 }`; missing target
//    root returns `vault_recovery_root_missing`; unverified altered vault fails closed (`vault_recovery_unverified`);
//    valid recovery authenticates `v0` + items under `anchorLock(rootA)` via `ownChains`, preserves verified metadata
//    and listings, survives transient item-write failure + full Core restart (keeping `canRecoverReplaced: true` until
//    all items finish), and migrates late-arriving offline-station (`st2`) items using retained `before[id][0]`;
// 2) Concurrent dual-station recovery from two partitioned new devices (`D1` on `st1`, `D2` on `st2`) derives the exact
//    same deterministic `recoveryNextKey` so cross-station vault/item tie-breaks never leave undecryptable items;
// 3) Normal same-root 24-word recovery succeeds when an earlier-epoch item exists without interrupting other vaults;
// 4) Device retaining `vaultTook` from root A after switching to root B enters re-anchor cleanly (not `vault_waiting`);
// 5) Missing/stale `PUT /vault/items` 200 response fails with `vault_recovery_incomplete`, while a permanently
//    unverifiable earlier-epoch item reports `{ recovered: 1, unrecoverable: 1 }` without looping forever.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { type Entry, entryHash, next } from "../src/lock.ts";
import { PERSONAL_KEY } from "../src/personal-lock.ts";
import type { HttpRequest, HttpResponse } from "../src/host.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type Item, type Vault, TAG, decrypt, fromWords, itemContext, keyContext, openSeal, recoveryPair, recoverySignPair, sealWith, sign, toWords,
} from "../src/vault/crypto.ts";
import { vaultCome, vaultsView } from "../src/views/vault.ts";
import { signerKnown } from "../src/views/lock.ts";
import { account, call } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { started, stationLater, stationReplies } from "./station-fixture.ts";
import {
  personalOwnVaultChains, personalVaultChains, personalVaultLock, personalVaultLockWithOverride, type PersonalSources, type VaultsHeld,
} from "../../../station/src/cloud/vault-lock.ts";
import { routes as vaultRoutes } from "../../../station/src/api/routes/vault.ts";
import { certOk } from "../../../station/src/vault/crypto.ts";
import { VaultStore } from "../../../station/src/vault/store.ts";
import type { Request as StationRequest } from "../../../station/src/api/request.ts";
import type { Viewer } from "../../../station/src/mesh/credential.ts";

const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

function edKey(seed: Uint8Array) {
  const pubHex = hex(ed25519.getPublicKey(seed));
  return { id: `ed25519:${pubHex}`, hex: pubHex, signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)) };
}

function makePersonalChain(sub: string, devId: string, personalSeed: Uint8Array, signKeyId: string, at: number): { genesis: string; entries: Entry[] } {
  const pk = edKey(personalSeed);
  const e = next(`person:${sub}`, null, at, "genesis", { sub, device: { key: pk.id, id: devId, label: `${sub}-${at}`, sign_key: signKeyId } });
  const h = entryHash(e);
  const entry: Entry = {
    ...e,
    sig: { key: pk.id, alg: "Ed25519", sig: pk.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(h)])) },
  };
  return { genesis: h, entries: [entry] };
}

/// Real Node station backed by SQLite `VaultStore`, real `personalVaultLock` / `personalVaultLockWithOverride`, and
/// real `station/src/api/routes/vault.ts` handlers. Zero hand-written lock shims.
function makeRealNodeStation(ws: string, sub: string) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const cacheOwner = {};
  let chainsVer = 1;
  const chains: [string, Entry[]][] = [];
  const membersMap = new Map([[sub, `${sub}@example.com`], ["eve", "eve@example.com"]]);
  const rolesMap = new Map([[sub, "owner"], ["eve", "member"]]);
  const sources: PersonalSources = {
    chains: {
      version: () => chainsVer,
      every: () => chains,
    },
    members: {
      version: () => 1,
      members: () => membersMap,
      roles: () => rolesMap,
    },
  };
  const held: VaultsHeld = {
    version: () => vaults.version(),
    vaults: (w) => vaults.vaults(w),
    boxes: (w) => vaults.boxes(w),
    certOk: (lock, cert) => certOk(lock, cert) === null,
  };
  const getLock = (w: string) => personalVaultLock(cacheOwner, w, sources, held);
  const getRecoveryLock = (w: string, s: string, gen: string) => personalVaultLockWithOverride(w, sources, held, s, gen);
  const getChains = (w: string) => personalVaultChains(w, sources, held);
  const getOwnChains = (w: string, s: string) => personalOwnVaultChains(w, sources, s);
  const api = vaultRoutes({
    vaults,
    lock: (w) => getLock(w),
    recoveryLock: getRecoveryLock,
    chains: (w) => getChains(w),
    ownChains: (w, s) => getOwnChains(w, s),
  });

  let overrideGetVaults: ((vs: Vault[]) => Vault[]) | null = null;
  let overrideGetItems: ((its: Item[]) => Item[]) | null = null;
  let failPutItemOnce: ((it: Item) => boolean) | null = null;
  let overridePutItemBody: ((it: Item) => unknown | null) | null = null;

  const callRoute = async (method: string, pathWithQuery: string, bodyBytes?: Uint8Array, device = ""): Promise<{ status: number; body: string }> => {
    const [path, queryStr] = pathWithQuery.split("?");
    const route = api.find((r) => r.method === method && r.pattern.test(path!));
    if (!route) return { status: 404, body: JSON.stringify({ error: "no route" }) };
    const match = route.pattern.exec(path!)!;
    const viewer: Viewer = { sub, email: `${sub}@example.com`, name: sub, workspace: ws, role: "owner", device };
    const req: StationRequest = {
      method,
      path: path!,
      query: queryStr ? (queryStr.split("&").map((kv) => kv.split("=").map(decodeURIComponent)) as [string, string][]) : [],
      headers: {},
      body: bodyBytes ? Buffer.from(bodyBytes) : Buffer.alloc(0),
      viewer,
      lang: "en",
    };
    const ans = await route.handle(req, match.slice(1));
    return { status: ans.status, body: String(ans.body) };
  };

  const handler = (device: string) => (req: HttpRequest): Promise<HttpResponse> | undefined => {
    const urlPath = req.url.replace("https://stillfail.test/admin/api", "");
    if (!urlPath.startsWith("/vault/")) return undefined;
    return (async () => {
      if (req.method === "PUT" && urlPath.startsWith("/vault/items") && failPutItemOnce !== null && req.body) {
        const parsed = JSON.parse(new TextDecoder().decode(req.body)) as Item;
        if (failPutItemOnce(parsed)) {
          return {
            status: 503,
            headers: [["content-type", "application/json"]],
            body: utf8(JSON.stringify({ error: "transient item write error", code: "unavailable" })),
          };
        }
      }
      if (req.method === "PUT" && urlPath.startsWith("/vault/items") && overridePutItemBody !== null && req.body) {
        const parsed = JSON.parse(new TextDecoder().decode(req.body)) as Item;
        const custom = overridePutItemBody(parsed);
        if (custom !== null) {
          return {
            status: 200,
            headers: [["content-type", "application/json"]],
            body: utf8(JSON.stringify(custom)),
          };
        }
      }
      const res = await callRoute(req.method, urlPath, req.body ?? undefined, device);
      let outBody = res.body;
      if (res.status === 200 && req.method === "GET" && urlPath === "/vault/vaults" && overrideGetVaults !== null) {
        const parsed = JSON.parse(outBody) as { vaults: Vault[] };
        outBody = JSON.stringify({ vaults: overrideGetVaults(parsed.vaults) });
      }
      if (res.status === 200 && req.method === "GET" && urlPath.startsWith("/vault/items") && overrideGetItems !== null) {
        const parsed = JSON.parse(outBody) as { items: Item[] };
        outBody = JSON.stringify({ items: overrideGetItems(parsed.items) });
      }
      return { status: res.status, headers: [["content-type", "application/json"]], body: utf8(outBody) };
    })();
  };

  return {
    vaults,
    getLock: () => getLock(ws),
    addChain(gen: string, entries: Entry[]) {
      if (!chains.some(([g]) => g === gen)) {
        chains.push([gen, entries]);
        chainsVer++;
      }
    },
    callRoute,
    handler,
    setOverride(vFn: ((vs: Vault[]) => Vault[]) | null, iFn: ((its: Item[]) => Item[]) | null) {
      overrideGetVaults = vFn;
      overrideGetItems = iFn;
    },
    setFailPutItemOnce(fn: ((it: Item) => boolean) | null) {
      failPutItemOnce = fn;
    },
    setOverridePutItemBody(fn: ((it: Item) => unknown | null) | null) {
      overridePutItemBody = fn;
    },
  };
}

let devSeq = 1;
async function bootDevice(opts: {
  sub: string;
  email: string;
  devId: string;
  signerSeed: Uint8Array;
  personalSeed: Uint8Array;
  chain: Entry[];
  st: ReturnType<typeof makeRealNodeStation>;
  persistStorage?: Map<string, Uint8Array>;
  persistSecure?: Map<string, { value: Uint8Array; user: boolean }>;
  persistVault?: unknown;
  persistItems?: { vaultId: string; items: unknown };
  persistTook?: unknown;
}) {
  const signer = edKey(opts.signerSeed);
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    if (opts.persistStorage) {
      for (const [k, v] of opts.persistStorage.entries()) x.host.storage.set(k, v.slice());
    }
    if (opts.persistSecure) {
      for (const [k, v] of opts.persistSecure.entries()) x.host.secure.set(k, { value: v.value.slice(), user: v.user });
    }
    x.host.store(STORAGE_KEY, [account(opts.sub, opts.email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: opts.signerSeed, user: false });
    x.host.secure.set(PERSONAL_KEY, { value: opts.personalSeed, user: false });
    x.host.storage.set("personal-signer-id", utf8(edKey(opts.personalSeed).id));
    x.host.store(`personal-lock-${hex(utf8(opts.sub))}`, opts.chain);
    x.cloud.role = "owner";
    x.cloud.also = { locked: false, members: [{ sub: opts.sub, email: opts.email, name: "Alice", role: "owner" }] };
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: opts.chain };
      if (req.url.includes("/lock/person")) return { ok: true };
      return undefined;
    });
    stationLater(x.host, opts.st.handler(opts.devId));
  });
  s.core.inner.mesh = () => withoutMesh(opts.devId);
  if (opts.persistVault !== undefined) s.core.inner.data.put("vault", "ws", opts.persistVault);
  if (opts.persistItems !== undefined) s.core.inner.data.put("vaultItems", `ws/${opts.persistItems.vaultId}`, opts.persistItems.items);
  if (opts.persistTook !== undefined) s.core.inner.data.put("vaultTook", "ws", opts.persistTook);
  signerKnown(s.core.inner, signer.id);
  await s.host.time.pass(1000 * (++devSeq));
  s.core.inner.runner.fork(Effect.ignore(s.core.inner.adb.personal().refresh(opts.sub)));
  await s.host.time.pass(200);
  vaultCome(s.core.inner, "ws");
  const ui = s.core.connect();
  let nextId = 100;
  const askRaw = async (name: string, params: Record<string, unknown> = {}) => {
    const id = ++nextId;
    s.host.takeEmitted();
    call(s.core, ui, id, name, { workspace: "ws", ...params });
    let found: any;
    for (let i = 0; i < 80 && found === undefined; i++) {
      await s.host.time.pass(50);
      for (const [, m] of s.host.takeEmitted()) {
        const r = m as any;
        if (r.id === id && ("ok" in r || "error" in r)) found = r;
      }
    }
    assert.ok(found !== undefined, `${name}: no answer`);
    return found;
  };
  const ask = async (name: string, params: Record<string, unknown> = {}) => {
    const r = await askRaw(name, params);
    assert.equal(r.error, undefined, `${name}: ${JSON.stringify(r.error)}`);
    return r.ok as any;
  };
  const sync = async () => {
    for (const a of s.core.inner.stations.also) {
      s.core.inner.runner.fork(Effect.ignore(a.read("ws/st")));
    }
    await s.host.time.pass(300);
  };
  return { s, ask, askRaw, sync };
}

test("Wave 6C-2 E2E (real Node stations): replace -> cryptographic anchor verification -> crash resume -> post-restart UI -> late st2 item", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(1)).hex;
  const oldSignerSeed = fill(2);
  const oldPersonalSeed = fill(3);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(11)).hex;
  const newSignerSeed = fill(12);
  const newPersonalSeed = fill(13);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st1 = makeRealNodeStation("ws", sub);
  const st2 = makeRealNodeStation("ws", sub);
  st1.addChain(rootA.genesis, rootA.entries);
  st2.addChain(rootA.genesis, rootA.entries);

  // 1. D_old on root A sets up personal vault (with initial seq=0 recoveryAnchor) + saves 2 items on st1,
  //    plus a 3rd item ONLY on st2 (simulating an offline secondary station before recovery).
  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st1,
  });
  let vaultId = "";
  let words = "";
  let itemId1 = "";
  let itemId2 = "";
  let itemIdSt2 = "";
  let itemSt2Record!: Item;
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const v0 = st1.vaults.vault("ws", vaultId)!;
    assert.ok(v0);
    assert.equal(v0.recoverySignPub, recoverySignPair(fromWords(words)).pub);
    assert.equal(v0.recoveryAnchor?.root, rootA.genesis);
    assert.equal(v0.recoveryAnchor?.epoch, 0);

    const p1 = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Prod Token", fields: { value: "tok_secret_1" }, domains: ["api.example.com"], notes: "n1" },
      listing: { name: "Prod Token", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] },
    });
    const p2 = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Second Token", fields: { value: "tok_secret_2" }, domains: ["db.example.com"], notes: "n2" },
      listing: { name: "Second Token", kind: "token", modes: ["proxy"], hosts: ["db.example.com"] },
    });
    itemId1 = p1.id;
    itemId2 = p2.id;

    // Write a 3rd item signed by D_old ONLY to st2 (absent from st1 during initial recovery).
    const dOldSt2 = await bootDevice({
      sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st2,
      persistStorage: new Map(dOld.s.host.storage), persistSecure: new Map(dOld.s.host.secure),
    });
    try {
      for (const b of st1.vaults.boxes("ws")) {
        assert.equal((await st2.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(b)), oldDevId)).status, 200);
      }
      assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
      await dOldSt2.sync();
      const p3 = await dOldSt2.ask("vault.putItem", {
        vault: vaultId,
        plain: { kind: "token", name: "Offline Station Token", fields: { value: "tok_secret_st2" }, domains: ["st2.example.com"], notes: "n3" },
        listing: { name: "Offline Station Token", kind: "token", modes: ["proxy"], hosts: ["st2.example.com"] },
      });
      itemIdSt2 = p3.id;
      itemSt2Record = st2.vaults.items("ws", vaultId).find((i) => i.id === itemIdSt2)!;
      assert.equal(itemSt2Record.epoch, 0);
    } finally {
      dOldSt2.s.core.close();
    }

    assert.equal(st1.getLock().persons.get(sub), rootA.genesis);
    assert.equal(st2.getLock().persons.get(sub), rootA.genesis);
  } finally {
    dOld.s.core.close();
  }

  // 2. D_new boots fresh on replacement root B BEFORE st1 has received root B!
  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
  });
  let storageSnap!: Map<string, Uint8Array>;
  let secureSnap!: Map<string, { value: Uint8Array; user: boolean }>;
  let vaultRecordSnap: unknown;
  let itemsRecordSnap: unknown;
  try {
    await dNew.sync();

    // 2a. UI visibility: vaultsView exposes `canRecoverReplaced: true` while `vaults` is empty!
    const viewBefore = vaultsView(dNew.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewBefore.canRecoverReplaced, true);
    assert.equal(viewBefore.vaults.length, 0);

    // 2b. Wrong 24 words return `{ recovered: 0, others: 0 }` and leave st1 on root A.
    const wrongWords = toWords(fill(0x77));
    assert.notEqual(wrongWords, words);
    const wrongRes = await dNew.ask("vault.recover", { words: wrongWords });
    assert.deepEqual(wrongRes, { recovered: 0, others: 0 });
    assert.equal(st1.getLock().persons.get(sub), rootA.genesis);

    // 2c. Correct 24 words BEFORE root B reaches st1 MUST fail closed with explicit `vault_recovery_root_missing`!
    const missingRoot = await dNew.askRaw("vault.recover", { words });
    assert.equal(missingRoot.error?.code, "vault_recovery_root_missing");
    assert.equal(st1.getLock().persons.get(sub), rootA.genesis);

    // 2d. Astra P1-5: if station serves an unverified modified vault record (breaking v0.sig under anchorLock(rootA)),
    //     fresh D_new MUST fail closed with `vault_recovery_unverified` and NEVER accept or re-sign it!
    st1.addChain(rootB.genesis, rootB.entries);
    st1.setOverride(
      (vs) => vs.map((v) => v.epoch === 0 ? { ...v, name: "ALT_NAME", members: [sub, "eve"], lasts: "chat" } : v),
      null,
    );
    const dAltered = await bootDevice({
      sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
    });
    try {
      await dAltered.sync();
      const unverifiedRes = await dAltered.askRaw("vault.recover", { words });
      assert.equal(unverifiedRes.error?.code, "vault_recovery_unverified");
      assert.equal(st1.getLock().persons.get(sub), rootA.genesis);
    } finally {
      dAltered.s.core.close();
    }
    st1.setOverride(null, null);

    // 3. With genuine v0 + ownChains, inject a transient PUT /vault/items 503 on item #2 to verify:
    //    - verified metadata and item #1 listing are preserved intact (cryptographically verified under anchorLock(rootA)),
    //    - transient failure surfaces `vault_recovery_incomplete` and leaves `canRecoverReplaced: true` across restart!
    let failedItem2Once = false;
    st1.setFailPutItemOnce((it) => {
      if (it.id === itemId2 && !failedItem2Once) {
        failedItem2Once = true;
        return true;
      }
      return false;
    });
    await dNew.sync();

    const incomplete = await dNew.askRaw("vault.recover", { words });
    assert.equal(incomplete.error?.code, "vault_recovery_incomplete");
    st1.setFailPutItemOnce(null);

    assert.equal(st1.getLock().persons.get(sub), rootB.genesis);
    const v1 = st1.vaults.vault("ws", vaultId)!;
    assert.equal(v1.seq, 1);
    assert.equal(v1.epoch, 1);
    assert.deepEqual(v1.members, [sub]);
    assert.equal(v1.recoveryAnchor?.root, rootB.genesis);
    assert.equal(v1.recoveryAnchor?.epoch, 1);
    const migrated1 = st1.vaults.items("ws", vaultId).find((i) => i.id === itemId1)!;
    assert.equal(migrated1.epoch, 1);
    assert.equal(migrated1.listing?.name, "Prod Token", "verified item listing must be preserved");
    const stuck2 = st1.vaults.items("ws", vaultId).find((i) => i.id === itemId2)!;
    assert.equal(stuck2.epoch, 0);

    storageSnap = new Map(dNew.s.host.storage);
    secureSnap = new Map(dNew.s.host.secure);
    vaultRecordSnap = structuredClone(dNew.s.core.inner.data.record("vault", "ws"));
    itemsRecordSnap = structuredClone(dNew.s.core.inner.data.record("vaultItems", `ws/${vaultId}`));
  } finally {
    dNew.s.core.close();
  }

  // 4. Full app crash/restart (brand-new Core with persisted storage/secure/SQLite from D_new, zero RAM keys):
  //    Astra P1-2: `vaultsView` MUST STILL expose `canRecoverReplaced: true` while item #2 is at epoch 0!
  const dRestart = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
    persistStorage: storageSnap, persistSecure: secureSnap,
    persistVault: vaultRecordSnap, persistItems: { vaultId, items: itemsRecordSnap },
  });
  try {
    await dRestart.sync();
    const viewMid = vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewMid.canRecoverReplaced, true, "post-restart partial migration MUST keep canRecoverReplaced: true");
    assert.equal(viewMid.vaults.length, 1);

    const resumeRes = await dRestart.ask("vault.recover", { words });
    assert.equal(resumeRes.recovered, 1);
    const migrated2 = st1.vaults.items("ws", vaultId).find((i) => i.id === itemId2)!;
    assert.equal(migrated2.epoch, 1);
    assert.equal(migrated2.listing?.name, "Second Token");

    const open1 = await dRestart.ask("vault.open", { vault: vaultId, item: itemId1 });
    const open2 = await dRestart.ask("vault.open", { vault: vaultId, item: itemId2 });
    assert.equal(open1.plain.fields.value, "tok_secret_1");
    assert.equal(open2.plain.fields.value, "tok_secret_2");

    const viewAfter = vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewAfter.canRecoverReplaced, undefined);
    assert.equal(viewAfter.vaults.length, 1);

    // 5. Ordinary subsequent write (`vault.setLasts`) preserves `recoveryAnchor` unchanged (seq=2),
    //    and offline lagging station `st2` (missed seq=1!) catches up directly from seq=0 to seq=2!
    const v1 = st1.vaults.vault("ws", vaultId)!;
    await dRestart.ask("vault.setLasts", { vault: vaultId, lasts: "hour" });
    const v2 = st1.vaults.vault("ws", vaultId)!;
    assert.equal(v2.seq, 2);
    assert.equal(v2.lasts, "hour");
    assert.deepEqual(v2.recoveryAnchor, v1.recoveryAnchor);

    st2.addChain(rootB.genesis, rootB.entries);
    assert.equal(st2.getLock().persons.get(sub), rootA.genesis);
    const copyRes = await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v2)), newDevId);
    assert.equal(copyRes.status, 200);
    assert.equal(st2.getLock().persons.get(sub), rootB.genesis);

    // 6. Astra P1-1: late-arriving epoch-0 item from offline `st2` appears on sync AFTER `st1` finished and settled.
    //    Because `settleBefore` retained `before[vaultId]["0"]`, `canRecoverReplaced` flips back to `true` and
    //    re-entering the 24 words migrates `itemIdSt2` cleanly to epoch 1!
    st1.setOverride(null, (its) => (its.some((i) => i.id === itemIdSt2) ? its : [...its, itemSt2Record]));
    await dRestart.sync();
    st1.setOverride(null, null);
    const viewLate = vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean };
    assert.equal(viewLate.canRecoverReplaced, true, "late offline-station epoch-0 item MUST surface canRecoverReplaced: true");
    const lateRes = await dRestart.ask("vault.recover", { words });
    assert.equal(lateRes.recovered, 1);
    const migrated3 = st1.vaults.items("ws", vaultId).find((i) => i.id === itemIdSt2)!;
    assert.equal(migrated3.epoch, 1);
    const open3 = await dRestart.ask("vault.open", { vault: vaultId, item: itemIdSt2 });
    assert.equal(open3.plain.fields.value, "tok_secret_st2");
    assert.equal((vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, undefined);
  } finally {
    dRestart.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra P1-6): concurrent dual-station recovery from same prev epoch derives identical DEK so cross-station items decrypt", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(31)).hex;
  const oldSignerSeed = fill(32);
  const oldPersonalSeed = fill(33);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const d1DevId = edKey(fill(41)).hex;
  const d1SignerSeed = fill(42);
  const d1PersonalSeed = fill(43);
  const rootB1 = makePersonalChain(sub, d1DevId, d1PersonalSeed, edKey(d1SignerSeed).id, 2000);

  const d2DevId = edKey(fill(51)).hex;
  const d2SignerSeed = fill(52);
  const d2PersonalSeed = fill(53);
  const rootB2 = makePersonalChain(sub, d2DevId, d2PersonalSeed, edKey(d2SignerSeed).id, 2000);

  const st1 = makeRealNodeStation("ws", sub);
  const st2 = makeRealNodeStation("ws", sub);
  st1.addChain(rootA.genesis, rootA.entries);
  st2.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st1,
  });
  let vaultId = "";
  let words = "";
  let itemId = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const put = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Shared Key", fields: { value: "concurrent_secret_ok" }, domains: [], notes: "" },
    });
    itemId = put.id;
    const v0 = st1.vaults.vault("ws", vaultId)!;
    const it0 = st1.vaults.items("ws", vaultId)[0]!;
    for (const b of st1.vaults.boxes("ws")) {
      assert.equal((await st2.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(b)), oldDevId)).status, 200);
    }
    assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
    assert.equal((await st2.callRoute("PUT", "/vault/items?copy=1", utf8(JSON.stringify(it0)), oldDevId)).status, 200);
  } finally {
    dOld.s.core.close();
  }

  st1.addChain(rootB1.genesis, rootB1.entries);
  st2.addChain(rootB2.genesis, rootB2.entries);
  const dev1 = await bootDevice({
    sub, email, devId: d1DevId, signerSeed: d1SignerSeed, personalSeed: d1PersonalSeed, chain: rootB1.entries, st: st1,
  });
  const dev2 = await bootDevice({
    sub, email, devId: d2DevId, signerSeed: d2SignerSeed, personalSeed: d2PersonalSeed, chain: rootB2.entries, st: st2,
  });
  try {
    await dev1.sync();
    await dev2.sync();
    const r1 = await dev1.ask("vault.recover", { words });
    assert.equal(r1.recovered, 1);
    assert.equal(r1.unrecoverable, undefined);
    const r2 = await dev2.ask("vault.recover", { words });
    assert.equal(r2.recovered, 1);
    assert.equal(r2.unrecoverable, undefined);

    const vSt1 = st1.vaults.vault("ws", vaultId)!;
    const vSt2 = st2.vaults.vault("ws", vaultId)!;
    const itFromSt2 = st2.vaults.items("ws", vaultId).find((i) => i.id === itemId)!;
    assert.equal(itFromSt2.epoch, 1);
    assert.equal(itFromSt2.version, 1);

    // Cross-station verification: winning vault on st1 and winning item on st2 share the EXACT same deterministic DEK!
    const rec = recoveryPair(fromWords(words));
    const dek1 = openSeal(rec.priv, vSt1.recovery!, keyContext("ws", vaultId, 1));
    const dek2 = openSeal(rec.priv, vSt2.recovery!, keyContext("ws", vaultId, 1));
    assert.deepEqual(dek1, dek2, "concurrent recoveries from same epoch MUST derive identical DEK");
    const plainFromSt2UnderSt1Key = JSON.parse(
      new TextDecoder().decode(decrypt(dek1, itFromSt2.ct, itemContext("ws", vaultId, itemId, 1, 1))),
    ) as { fields: { value: string } };
    assert.equal(plainFromSt2UnderSt1Key.fields.value, "concurrent_secret_ok");
  } finally {
    dev1.s.core.close();
    dev2.s.core.close();
  }
});

test("Wave 6C-2 E2E (Opus R2 P1-A): normal same-root 24-word recovery succeeds when an earlier-epoch item exists and does not interrupt remaining vaults", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const dev1Id = edKey(fill(61)).hex;
  const dev1SignerSeed = fill(62);
  const dev1PersonalSeed = fill(63);
  const dev2Id = edKey(fill(64)).hex;
  const dev2SignerSeed = fill(65);
  const dev2PersonalSeed = fill(66);

  // Build one personal chain containing BOTH dev1 and dev2 under the SAME root (normal paired device, no replace).
  const root1 = makePersonalChain(sub, dev1Id, dev1PersonalSeed, edKey(dev1SignerSeed).id, 1000);
  const pk1 = edKey(dev1PersonalSeed);
  const pk2 = edKey(dev2PersonalSeed);
  const e2Body = next(`person:${sub}`, { seq: 0, hash: root1.genesis, genesis: root1.genesis }, 1010, "device", {
    key: pk2.id, id: dev2Id, label: "alice-dev2", sign_key: edKey(dev2SignerSeed).id,
  });
  const e2Hash = entryHash(e2Body);
  const e2: Entry = {
    ...e2Body,
    sig: { key: pk1.id, alg: "Ed25519", sig: pk1.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(e2Hash)])) },
  };
  const sameRootChain = [root1.entries[0]!, e2];

  const st1 = makeRealNodeStation("ws", sub);
  st1.addChain(root1.genesis, sameRootChain);

  const d1 = await bootDevice({
    sub, email, devId: dev1Id, signerSeed: dev1SignerSeed, personalSeed: dev1PersonalSeed, chain: sameRootChain, st: st1,
  });
  let words = "";
  let v1Id = "";
  let v2Id = "";
  try {
    await d1.sync();
    const setupRes = await d1.ask("vault.setup");
    v1Id = setupRes.made;
    words = setupRes.words;
    await d1.ask("vault.putItem", {
      vault: v1Id,
      plain: { kind: "token", name: "Earlier Epoch Item", fields: { value: "old_epoch_secret" }, domains: [], notes: "" },
    });
    const created2 = await d1.ask("vault.create", { name: "Second Personal" });
    v2Id = created2.id;

    // Advance v1 to epoch 1 on st1 (simulating a prior rekey whose old epoch-0 item has not been carried over yet).
    const v1Cur = st1.vaults.vault("ws", v1Id)!;
    const { sig: _sv, ...v1Rest } = v1Cur;
    const recPub = recoveryPair(fromWords(words)).pub;
    const newDek = fill(0x91);
    const d1Cert = v1Cur.keys[0]!.cert;
    const d1SignerKey = edKey(dev1SignerSeed);
    const v1Ep1 = sign(
      {
        ...v1Rest,
        seq: v1Cur.seq + 1,
        epoch: 1,
        keys: [{ cert: d1Cert, wrapped: sealWith(d1Cert.box, newDek, keyContext("ws", v1Id, 1), fill(0x92)) }],
        recovery: sealWith(recPub, newDek, keyContext("ws", v1Id, 1), fill(0x93)),
        recoveryPub: recPub,
        recoveryEpoch: 1,
        at: v1Cur.at + 10,
      },
      TAG.vault,
      d1SignerKey,
    );
    assert.equal((await st1.callRoute("PUT", "/vault/vaults", utf8(JSON.stringify(v1Ep1)), dev1Id)).status, 200);
  } finally {
    d1.s.core.close();
  }

  // Dev2 (fresh paired device on SAME root) publishes its box cert and runs normal `vault.recover(words)`:
  // must NOT fail with `vault_recovery_incomplete` even though v1 still holds an epoch-0 item!
  const d2 = await bootDevice({
    sub, email, devId: dev2Id, signerSeed: dev2SignerSeed, personalSeed: dev2PersonalSeed, chain: sameRootChain, st: st1,
  });
  try {
    await d2.sync();
    await d2.ask("vault.setup");
    await d2.sync();
    const res = await d2.ask("vault.recover", { words });
    assert.equal(res.recovered, 2, "both personal vaults must recover without failing on uncarried epoch-0 item");
    assert.equal(res.unrecoverable, undefined);
    assert.equal(st1.vaults.vault("ws", v1Id)!.keys.some((k) => k.cert.device === dev2Id), true);
    assert.equal(st1.vaults.vault("ws", v2Id)!.keys.some((k) => k.cert.device === dev2Id), true);
  } finally {
    d2.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra P1-3): device retaining root-A vaultTook snapshot after replace enters re-anchor instead of vault_waiting", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(71)).hex;
  const oldSignerSeed = fill(72);
  const oldPersonalSeed = fill(73);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(81)).hex;
  const newSignerSeed = fill(82);
  const newPersonalSeed = fill(83);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st = makeRealNodeStation("ws", sub);
  st.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st,
  });
  let words = "";
  let vaultId = "";
  let itemId = "";
  let tookSnap: unknown;
  let vaultSnap: unknown;
  let itemsSnap: unknown;
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const p = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Kept Secret", fields: { value: "took_secret_ok" }, domains: [], notes: "" },
    });
    itemId = p.id;
    tookSnap = structuredClone(dOld.s.core.inner.data.record("vaultTook", "ws"));
    vaultSnap = structuredClone(dOld.s.core.inner.data.record("vault", "ws"));
    itemsSnap = structuredClone(dOld.s.core.inner.data.record("vaultItems", `ws/${vaultId}`));
  } finally {
    dOld.s.core.close();
  }

  // Now device switches to rootB while STILL holding rootA's `vaultTook` record in local SQLite!
  st.addChain(rootB.genesis, rootB.entries);
  const dSwitched = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st,
    persistVault: vaultSnap, persistItems: { vaultId, items: itemsSnap }, persistTook: tookSnap,
  });
  try {
    await dSwitched.sync();
    const viewBefore = vaultsView(dSwitched.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewBefore.canRecoverReplaced, true, "device holding old rootA vaultTook must still see canRecoverReplaced: true");
    assert.equal(viewBefore.vaults.length, 0, "retired rootA vault must not appear as waiting on rootB");
    const recRes = await dSwitched.ask("vault.recover", { words });
    assert.equal(recRes.recovered, 1);
    const opened = await dSwitched.ask("vault.open", { vault: vaultId, item: itemId });
    assert.equal(opened.plain.fields.value, "took_secret_ok");
  } finally {
    dSwitched.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra P1-6 & Opus P2-C): strict PUT /vault/items response verification + non-looping unrecoverable item handling", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(91)).hex;
  const oldSignerSeed = fill(92);
  const oldPersonalSeed = fill(93);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(101)).hex;
  const newSignerSeed = fill(102);
  const newPersonalSeed = fill(103);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st = makeRealNodeStation("ws", sub);
  st.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st,
  });
  let words = "";
  let vaultId = "";
  let goodItemId = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const p = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Good Item", fields: { value: "good_val" }, domains: [], notes: "" },
    });
    goodItemId = p.id;
  } finally {
    dOld.s.core.close();
  }

  // Inject an extra unverified earlier-epoch item (signed by an unrelated key) alongside the valid item,
  // AND on the first PUT /vault/items return 200 with an empty `{}` body (missing verified item).
  const otherKey = edKey(fill(109));
  const badItem: Item = sign(
    { v: 1 as const, ws: "ws", vault: vaultId, id: "i_01HZZZZZZZZZZZZZZZZZZZZ99", version: 0, epoch: 0, ct: "A".repeat(48), at: 1005 },
    TAG.item,
    otherKey,
  );
  st.addChain(rootB.genesis, rootB.entries);
  st.setOverride(null, (its) => [...its, badItem]);
  let returnedEmptyBodyOnce = false;
  st.setOverridePutItemBody((it) => {
    if (it.id === goodItemId && !returnedEmptyBodyOnce) {
      returnedEmptyBodyOnce = true;
      return {};
    }
    return null;
  });

  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st,
  });
  try {
    await dNew.sync();
    // 1. Astra P1-6: 200 response missing verified `item` MUST fail with `vault_recovery_incomplete`!
    const firstTry = await dNew.askRaw("vault.recover", { words });
    assert.equal(firstTry.error?.code, "vault_recovery_incomplete");
    assert.equal(st.vaults.items("ws", vaultId).find((i) => i.id === goodItemId)!.epoch, 0);

    // 2. Opus P2-C: once station responds normally, valid item migrates and unverified `badItem` is reported as
    //    `unrecoverable: 1` (succeeding without infinite `vault_recovery_incomplete` loop and clearing `canRecoverReplaced`).
    st.setOverridePutItemBody(null);
    const secondTry = await dNew.ask("vault.recover", { words });
    assert.equal(secondTry.recovered, 1);
    assert.equal(secondTry.unrecoverable, 1);
    const opened = await dNew.ask("vault.open", { vault: vaultId, item: goodItemId });
    assert.equal(opened.plain.fields.value, "good_val");
    assert.equal((vaultsView(dNew.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, undefined);
  } finally {
    dNew.s.core.close();
  }
});

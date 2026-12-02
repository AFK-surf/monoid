// Wave 6C-2: End-to-end client-core test for 24-word personal-vault recovery after personal-lock `replace`
// (`root A -> root B`) in a non-safe-mode workspace, verifying:
// 1) `vault.setup` stamps `recoverySignPub` on seq=0;
// 2) After `D_old` (`root A`) is lost and `D_new` starts fresh on `root B`, the station remains pinned on `root A`
//    and rejects `PUT /vault/boxes` from `D_new`;
// 3) Wrong 24 words on `D_new` return `{ recovered: 0, others: 0 }` and leave the station on `root A`;
// 4) Correct 24 words via `vault.recover(words)` re-anchor the personal vault (`seq=1, epoch=1, recoveryRoot=rootB,
//    recoverySig`), switch the station to `root B`, publish `D_new`'s `BoxCert`, migrate `epoch=0` items to `epoch=1`,
//    and allow `D_new` to decrypt the original secret;
// 5) Subsequent vault updates (`vault.setLasts`) strip transient `recoveryRoot`/`recoverySig` while preserving
//    `recoverySignPub` for any future recovery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { type Entry, entryHash, next } from "../src/lock.ts";
import { PERSONAL_KEY } from "../src/personal-lock.ts";
import type { HttpRequest } from "../src/host.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type BoxCert, type Item, type Vault, TAG, fromWords, recoverySignPair, rulesCrypto, signedOk, toWords,
} from "../src/vault/crypto.ts";
import { vaultCome } from "../src/views/vault.ts";
import { signerKnown } from "../src/views/lock.ts";
import { account, call } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { started, stationReplies, status } from "./station-fixture.ts";
// @ts-ignore: the MoonBit build's JS, untyped
import * as rules from "../../../rules/js/rules.js";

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

/// Faithful non-safe-mode station shim enforcing real `rules/js/rules.js` (`cert_ok_js`, `vault_ok_js`, `item_ok_js`)
/// and exact Wave 6C-2 `personalVaultLock` / `recoveryLock` root selection semantics.
function makeLockEnforcingStation(ws: string, sub: string) {
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const chains: { genesis: string; devId: string; signKey: string; entries: Entry[]; at: number }[] = [];

  const lockForChain = (c: { genesis: string; devId: string; signKey: string }) => ({
    ws,
    seq: 0,
    head: "",
    genesis: "",
    origins: [],
    rp_id: "",
    cloud_keys: null,
    disabled: false,
    members: new Map([[sub, { sub, email: `${sub}@example.com`, role: "owner" }]]),
    devices: new Map([[c.devId, { id: c.devId, sub, kind: "app", label: "dev", sign_key: c.signKey, own: true }]]),
    signKeys: new Map([[c.devId, [c.signKey]]]),
    passkeys: new Map(),
    signed: new Set([sub]),
    stations: new Map(),
    gateways: new Set(),
    persons: new Map([[sub, c.genesis]]),
  });

  const activeChain = () => {
    const ownVaults = [...vaults.values()]
      .filter((v) => v.owner === sub && !v.deleted)
      .sort((a, b) => (b.at - a.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const v of ownVaults) {
      const hit = chains.find((c) => c.signKey === v.sig?.key);
      if (hit) return hit;
    }
    const sortedBoxes = [...boxes.values()].sort((a, b) => b.at - a.at);
    for (const b of sortedBoxes) {
      const hit = chains.find((c) => c.devId === b.device && rules.cert_ok_js(lockForChain(c), b, false, rulesCrypto) === null);
      if (hit) return hit;
    }
    return [...chains].sort((a, b) => a.at - b.at).at(-1)!;
  };

  const replyFor = (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    if (!path.startsWith("/vault/")) return undefined;
    const body = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
    const [route, query] = path.split("?");
    const k = `${req.method} ${route}`;
    const lock = lockForChain(activeChain());
    switch (k) {
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/asks":
        return { asks: [] };
      case "GET /vault/joins":
        return { joins: [], dismisses: [] };
      case "GET /vault/vaults":
        return { vaults: [...vaults.values()].filter((v) => v.members.includes(sub)) };
      case "GET /vault/items": {
        const of = new URLSearchParams(query).get("vault");
        return { items: [...items.values()].filter((i) => !of || i.vault === of) };
      }
      case "GET /vault/boxes": {
        const kept = [...boxes.values()].filter((b) => rules.cert_ok_js(lock, b, false, rulesCrypto) === null);
        return { boxes: kept, chains: { [sub]: activeChain().entries }, roles: { [sub]: "owner" } };
      }
      case "PUT /vault/boxes": {
        const why = rules.cert_ok_js(lock, body, false, rulesCrypto);
        if (why !== null) return status(400, { error: why, code: "vault_invalid" });
        boxes.set(`${body.device}\0${body.sig?.key ?? ""}`, body);
        return { box: body };
      }
      case "PUT /vault/vaults": {
        const prev = vaults.get(body.id) ?? null;
        const copy = query === "copy=1";
        if (!copy && body.seq !== (prev ? prev.seq + 1 : 0)) {
          return status(409, { error: "seq", code: "vault_conflict", vault: prev });
        }
        let checkLock = lock;
        if (
          prev !== null
          && prev.scope !== "workspace"
          && body.scope !== "workspace"
          && typeof prev.recoverySignPub === "string"
          && typeof body.recoveryRoot === "string"
          && body.recoverySig?.key === prev.recoverySignPub
          && body.epoch > prev.epoch
        ) {
          const target = chains.find((c) => c.genesis === body.recoveryRoot);
          if (target !== undefined) checkLock = lockForChain(target);
        }
        const why = rules.vault_ok_js(checkLock, prev, body, copy, rulesCrypto);
        if (why !== null) return status(400, { error: why, code: "vault_invalid" });
        vaults.set(body.id, body);
        return { vault: body };
      }
      case "PUT /vault/items": {
        const v = vaults.get(body.vault);
        if (!v) return status(404, { error: "no vault", code: "vault_unknown" });
        const prev = items.get(body.id) ?? null;
        const copy = query === "copy=1";
        if (!copy && body.version !== (prev ? prev.version + 1 : 0)) {
          return status(409, { error: "version", code: "vault_conflict", item: prev });
        }
        const why = rules.item_ok_js(lock, v, prev, body, copy, rulesCrypto);
        if (why !== null) return status(400, { error: why, code: "vault_invalid" });
        items.set(body.id, body);
        return { item: body };
      }
      default:
        return undefined;
    }
  };

  return {
    vaults,
    items,
    boxes,
    activeGenesis: () => activeChain().genesis,
    addChain(c: { genesis: string; devId: string; signKey: string; entries: Entry[]; at: number }) {
      chains.push(c);
    },
    replyFor,
  };
}

let devSeq = 0;

async function bootDevice(opts: {
  sub: string;
  email: string;
  devId: string;
  signerSeed: Uint8Array;
  personalSeed: Uint8Array;
  chain: Entry[];
  st: ReturnType<typeof makeLockEnforcingStation>;
}) {
  const signer = edKey(opts.signerSeed);
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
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
      return opts.st.replyFor(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(opts.devId);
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
    await s.host.time.pass(250);
  };
  return { s, ask, askRaw, sync };
}

test("Wave 6C-2 E2E: vault.recover(words) re-anchors personal vault and migrates items after personal-lock replace", async () => {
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

  const st = makeLockEnforcingStation("ws", sub);
  st.addChain({ genesis: rootA.genesis, devId: oldDevId, signKey: edKey(oldSignerSeed).id, entries: rootA.entries, at: 1000 });

  // 1. Old device sets up personal vault and stores a secret item.
  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st,
  });
  await dOld.sync();
  const setupRes = await dOld.ask("vault.setup");
  assert.equal(typeof setupRes.words, "string");
  assert.equal(typeof setupRes.made, "string");
  const vaultId: string = setupRes.made;
  const words: string = setupRes.words;

  const v0 = st.vaults.get(vaultId);
  assert.ok(v0, "personal vault should be committed on station");
  const expectedRecSignPub = recoverySignPair(fromWords(words)).pub;
  assert.equal(v0.recoverySignPub, expectedRecSignPub);

  const putRes = await dOld.ask("vault.putItem", {
    vault: vaultId,
    plain: { kind: "token", name: "Prod API", fields: { value: "tok_super_secret_6c2" }, domains: ["api.example.com"], notes: "primary" },
    listing: { name: "Prod API", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] },
  });
  const itemId: string = putRes.id;
  assert.equal(st.items.get(itemId)?.epoch, 0);
  assert.equal(st.items.get(itemId)?.version, 0);
  dOld.s.core.close();

  // 2. Old device is lost; new device replaces personal lock with root B, and station keeps both root A & root B.
  st.addChain({ genesis: rootB.genesis, devId: newDevId, signKey: edKey(newSignerSeed).id, entries: rootB.entries, at: 2000 });
  assert.equal(st.activeGenesis(), rootA.genesis, "station must remain locked on root A before recovery");

  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st,
  });
  await dNew.sync();
  assert.equal(st.activeGenesis(), rootA.genesis, "sync alone must not switch station off root A");

  // 3. Wrong 24 words must fail cleanly (0 recovered) without switching station root.
  const wrongWords = toWords(fill(0xee));
  const wrongRes = await dNew.ask("vault.recover", { words: wrongWords });
  assert.equal(wrongRes.recovered, 0);
  assert.equal(st.activeGenesis(), rootA.genesis);

  // 4. Correct 24 words re-anchor vault onto root B, switch station lock, publish BoxCert, and migrate item to epoch=1.
  const recRes = await dNew.ask("vault.recover", { words });
  assert.equal(recRes.recovered, 1);
  assert.equal(st.activeGenesis(), rootB.genesis, "station must switch to root B immediately after recovery");

  const v1 = st.vaults.get(vaultId)!;
  assert.equal(v1.seq, 1);
  assert.equal(v1.epoch, 1);
  assert.equal(v1.recoveryRoot, rootB.genesis);
  assert.equal(v1.recoverySignPub, expectedRecSignPub);
  assert.ok(v1.recoverySig, "re-anchored vault must carry recoverySig");
  assert.equal(v1.sig.key, edKey(newSignerSeed).id);

  // New device's BoxCert is now accepted on the station under root B.
  assert.ok(
    [...st.boxes.values()].some((b) => b.device === newDevId && b.sig.key === edKey(newSignerSeed).id && signedOk(b, TAG.box)),
    "new device BoxCert should be published on station after re-anchor",
  );

  // Item was migrated from epoch=0/version=0 to epoch=1/version=1 and decrypts cleanly on D_new!
  const migratedItem = st.items.get(itemId)!;
  assert.equal(migratedItem.epoch, 1);
  assert.equal(migratedItem.version, 1);
  assert.equal(migratedItem.sig.key, edKey(newSignerSeed).id);

  const opened = await dNew.ask("vault.open", { item: itemId });
  assert.equal(opened.plain.fields.value, "tok_super_secret_6c2");

  // 5. Subsequent vault metadata update (setLasts) strips transient recoveryRoot/recoverySig while preserving recoverySignPub.
  await dNew.ask("vault.setLasts", { vault: vaultId, lasts: "hour" });
  const v2 = st.vaults.get(vaultId)!;
  assert.equal(v2.seq, 2);
  assert.equal(v2.lasts, "hour");
  assert.equal(v2.recoveryRoot, undefined);
  assert.equal(v2.recoverySig, undefined);
  assert.equal(v2.recoverySignPub, expectedRecSignPub);

  dNew.s.core.close();
});

// FB-241 R2 Node Station regression suite.
// Every test uses DISTINCT seeds for device log `key` vs vault `sign_key` (P0-3).
// Covers:
//   - P1-1: DDL `WITHOUT ROWID` + `PRIMARY KEY (ws, sub, gen, hash)` + same-gen fork storage + order-independent convergence
//   - P0-1: exact `(ws, sub, gen, hash)` retry returns `200 { ok: true, idempotent: true, cancelled: [] }`
//   - P0-2 / P2-7: truncated `toChain` merges via `prepareResetChain` (`keepRevoked`), rejects removed device, forbids `from == to`, enforces 8+4 chain cap
//   - P0-3: post-reset add D2 + remove D1 keeps `personalVaultLock` on `new_root` with D2 active; log-key-signed reset fails closed; retired chain verified via historical `sign_key`
//   - P0-4: `VaultModule` (`move` / `move.vault.put`) sends only `ownerSub`'s resets + `resetChains`, rejects foreign `sub`, missing `resetChains`, and legacy receiver lacking `serves: ["vault-reset"]`, runs zero-leak cleanup via `applyResetEntriesForMove`
//   - P0-5: `Secrets.renewed` (`#renewSealed`) on `scope: "workspace"` shared vault seals ONLY to `(device, signer)` currently in `vault.keys`
//   - P1-1 / P1-2: 2-gen catch-up batch (`chain` + `chains`) succeeds regardless of local Rule 1/2/3 guess
//   - P1-7: `Keeper.revokeForSub` revokes `cross.workspace === ws` held grant
//   - P1-9: `safeModeCheck` refuses `lock-pending.json` and `rig_due` (with valid `rig_pending`) with 403 `vault_safe_mode`; `lockOffSafeRoots` OFF boundary fails closed on unrelated pre-safe-mode reset
//   - P2-3: mismatched `viewer.device` returns 403 `vault_not_device`
//   - P2-5: winning reset gen ignores unlinked orphan `gen=99`

import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign as nodeSign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, type LockState, apply, entryHash, genesis, personFold, signedBytes as lockBytes } from "../../shared/lock.ts";
import { Cloud } from "../src/cloud/state.ts";
import { lockOffSafeRoots, personalVaultLock, selectWinningReset } from "../src/cloud/vault-lock.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import { VaultModule } from "../src/move/vault.ts";
import { cardEditPage, cardMessagePage, cardOutcomeHeads, installCardOutbox } from "../src/store/card-outbox.ts";
import { CardOutcomeWorker } from "../src/store/card-outbox-worker.ts";
import { Store } from "../src/store/store.ts";
import {
  type BoxCert,
  type Sig,
  type Vault,
  type VaultReset,
  TAG,
  boxPublic,
  certOk,
  signedBytes,
  vaultResetHash,
  vaultResetHistoryOk,
  vaultResetOk,
} from "../src/vault/crypto.ts";
import { Keeper } from "../src/vault/keeper.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { handlePutVaultReset, applyResetEntriesForMove, type ResetHeld } from "../src/vault/reset.ts";
import { vaultResetOwnersOf } from "../src/move/live.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";

function seed32(tag: number): Uint8Array {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = (tag + i * 17) & 0xff;
  return b;
}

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

function signPersonEntry(
  sub: string,
  seq: number,
  prev: string | null,
  at: number,
  kind: string,
  body: Record<string, unknown>,
  authKey: Key,
): Entry {
  const u = { v: 1 as const, ws: `person:${sub}`, seq, prev, at, kind, body };
  const h = entryHash(u as unknown as Entry);
  const sig: Sig = { key: authKey.id, alg: "Ed25519", sig: authKey.sign(Buffer.from(lockBytes(h))) };
  return { ...u, sig } as unknown as Entry;
}

function makePersonGenesis(sub: string, logSeed: number, signSeed: number, at = 1000) {
  const logK = ed(seed32(logSeed));
  const signK = ed(seed32(signSeed));
  const e = signPersonEntry(sub, 0, null, at, "genesis", {
    sub,
    device: { key: logK.id, id: logK.hex, label: `Dev-${logSeed}`, sign_key: signK.id },
  }, logK);
  const root = entryHash(e);
  return { logK, signK, dev: logK.hex, entry: e, chain: [e] as Entry[], root };
}

function signReset(
  ws: string,
  sub: string,
  gen: number,
  prev: string,
  from: string,
  to: string,
  device: string,
  at: number,
  signK: Key,
): { rec: VaultReset; hash: string } {
  const base = { v: 1 as const, kind: "vault.reset" as const, ws, sub, gen, prev, from, to, device, at };
  const rec: VaultReset = { ...base, sig: { key: signK.id, alg: "Ed25519", sig: signK.sign(signedBytes(base, TAG.reset)) } };
  return { rec, hash: vaultResetHash(rec) };
}

function makeCloudDir(ws: string, stId: string, sub: string, email: string, chains: Record<string, Entry[]>, opts?: { rigDue?: boolean; pendingLock?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "sf-fb241-r2-"));
  mkdirSync(join(dir, "mesh"), { recursive: true });
  mkdirSync(join(dir, "move"), { recursive: true });
  const cloudJson: Record<string, unknown> = {
    workspace: ws,
    station: stId,
    name: "Willow",
    origin: "http://127.0.0.1:1",
    peers: [],
    joined: [],
    revocations: [],
    members: [{ sub, email, role: "owner" }],
  };
  if (opts?.rigDue) {
    cloudJson.rig_pending = {
      [ws]: { owner: sub, owner_email: email, owner_name: "Alice", person: "11".repeat(32), at: 1000 },
    };
    cloudJson.rig_due = [ws];
  }
  writeFileSync(join(dir, "mesh", "cloud.json"), JSON.stringify(cloudJson));
  writeFileSync(join(dir, "mesh", "person-chains.json"), JSON.stringify({ chains }));
  if (opts?.pendingLock) {
    writeFileSync(join(dir, "mesh", "lock-pending.json"), "{}");
  }
  return dir;
}

function makeHeld(vaults: VaultStore): ResetHeld {
  return {
    version: () => vaults.version(),
    vaults: (w) => vaults.vaults(w),
    boxes: (w) => vaults.boxes(w),
    resets: (w) => vaults.resets(w),
    certOk: (l, c) => certOk(l, c) === null,
    resetOk: (l, r) => vaultResetOk(l, r) === null,
  };
}

function seedSecretsTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_requests (ws TEXT NOT NULL, id TEXT NOT NULL, session TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (ws, id));
    CREATE TABLE IF NOT EXISTS vault_renewals (ws TEXT NOT NULL, item TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (ws, item));
    CREATE TABLE IF NOT EXISTS vault_audit (ws TEXT NOT NULL, at INTEGER NOT NULL, request TEXT NOT NULL, vault TEXT NOT NULL, item TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
  `);
}

function makeCert(ws: string, dev: string, boxPrivSeed: number, signK: Key, at = 100): BoxCert {
  const box = boxPublic(seed32(boxPrivSeed));
  const o = { v: 1 as const, ws, device: dev, box, at };
  return { ...o, sig: { key: signK.id, alg: "Ed25519", sig: signK.sign(signedBytes(o, TAG.box)) } };
}

test("FB-241 R2 Node P0-1/2/3 + P1-1/9 + P2-3/5/7: DDL, idempotency, anti-rollback, D1->D2 rotation, safe mode, quota cap", () => {
  const ws = "ws_fb241_node";
  const sub = "u_alice";
  const email = "alice@example.com";
  const stId = "st-fb241-node";

  const oldP = makePersonGenesis(sub, 61, 161, 1000);
  const newP = makePersonGenesis(sub, 62, 162, 1010);
  const altP = makePersonGenesis(sub, 63, 163, 1020);
  const d2Log = ed(seed32(64));
  const d2Sign = ed(seed32(164));

  const dir = makeCloudDir(ws, stId, sub, email, { [oldP.root]: oldP.chain });
  const db = new DatabaseSync(":memory:");
  try {
    const vaults = new VaultStore(db, false);
    seedSecretsTables(db);
    const cloud = new Cloud(dir, false);
    const held = makeHeld(vaults);

    // P1-1: Verify real SQLite DDL uses `WITHOUT ROWID` and `PRIMARY KEY (ws, sub, gen, hash)`.
    const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='vault_resets'").get() as { sql: string }).sql;
    assert.match(ddl, /WITHOUT ROWID/);
    assert.match(ddl, /PRIMARY KEY \(ws, sub, gen, hash\)/);

    // Seed V_old, shared workspace vault, pending request, join, and renewal.
    const vOldRaw = JSON.stringify({ v: 1, ws, id: "v_old", seq: 0, owner: sub, name: "Old Personal", members: [sub], epoch: 1, sig: { key: oldP.signK.id } });
    const vWsRaw = JSON.stringify({ v: 1, ws, id: "v_ws", seq: 0, scope: "workspace", owner: sub, name: "Team", members: [sub, "u_bob"], epoch: 1, sig: { key: oldP.signK.id } });
    db.prepare("INSERT INTO vaults (ws, id, seq, body) VALUES (?, 'v_old', 0, ?)").run(ws, vOldRaw);
    db.prepare("INSERT INTO vaults (ws, id, seq, body) VALUES (?, 'v_ws', 0, ?)").run(ws, vWsRaw);
    db.prepare("INSERT INTO vault_items (ws, vault, id, version, body) VALUES (?, 'v_old', 'it_1', 1, '{}')").run(ws);
    db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, 'req_1', 's1', 'pending', ?)").run(ws, JSON.stringify({ id: "req_1", owner: email, vault: "v_old", status: "pending" }));
    db.prepare("INSERT INTO vault_joins (ws, vault, sub, at, state, body) VALUES (?, 'v_ws', ?, 1000, 'pending', '{}')").run(ws, sub);
    db.prepare("INSERT INTO vault_renewals (ws, item, body) VALUES (?, 'it_1', '{}')").run(ws);

    const events: string[] = [];
    const deps = {
      db,
      vaults,
      cloud,
      now: () => 2_000_000,
      tellReset: (_r: VaultReset, h: string) => { events.push(h); },
    };
    const viewer: Viewer = { sub, email, name: "Alice", workspace: ws, role: "owner", device: newP.dev };

    // P1-9: `lock-pending.json` and `rig_due` (with valid `rig_pending`) both refuse with 403 `vault_safe_mode`.
    const r1 = signReset(ws, sub, 1, "", oldP.root, newP.root, newP.dev, 2000, newP.signK);
    const pendingDir = makeCloudDir(ws, stId, sub, email, { [oldP.root]: oldP.chain }, { pendingLock: true });
    try {
      const pendingRes = handlePutVaultReset({ ...deps, cloud: new Cloud(pendingDir, false) }, viewer, { reset: r1.rec, toChain: newP.chain }, held);
      assert.equal(pendingRes.status, 403);
      assert.equal(pendingRes.body.code, "vault_safe_mode");
    } finally {
      rmSync(pendingDir, { recursive: true, force: true });
    }
    const rigDir = makeCloudDir(ws, stId, sub, email, { [oldP.root]: oldP.chain }, { rigDue: true });
    try {
      const rigRes = handlePutVaultReset({ ...deps, cloud: new Cloud(rigDir, false) }, viewer, { reset: r1.rec, toChain: newP.chain }, held);
      assert.equal(rigRes.status, 403);
      assert.equal(rigRes.body.code, "vault_safe_mode");
    } finally {
      rmSync(rigDir, { recursive: true, force: true });
    }

    // P2-3: mismatched authenticated device returns 403 `vault_not_device`.
    const wrongDev = handlePutVaultReset(deps, { ...viewer, device: altP.dev }, { reset: r1.rec, toChain: newP.chain }, held);
    assert.equal(wrongDev.status, 403);
    assert.equal(wrongDev.body.code, "vault_not_device");

    // P0-2: `from == to` returns 400.
    const selfR = signReset(ws, sub, 1, "", newP.root, newP.root, newP.dev, 2000, newP.signK);
    assert.equal(handlePutVaultReset(deps, viewer, { reset: selfR.rec, toChain: newP.chain }, held).status, 400);

    // P0-3: Reset signed by device log `key` instead of `sign_key` is rejected.
    const badLogSig = signReset(ws, sub, 1, "", oldP.root, newP.root, newP.dev, 2000, newP.logK);
    assert.equal(handlePutVaultReset(deps, viewer, { reset: badLogSig.rec, toChain: newP.chain }, held).status, 400);

    // Valid gen=1 reset succeeds atomically.
    const ok1 = handlePutVaultReset(deps, viewer, { reset: r1.rec, toChain: newP.chain }, held);
    assert.equal(ok1.status, 200);
    assert.equal(ok1.body.hash, r1.hash);
    assert.deepEqual(events, [r1.hash]);

    // V_old and shared workspace vault untouched byte-for-byte.
    assert.equal((db.prepare("SELECT body FROM vaults WHERE ws=? AND id='v_old'").get(ws) as { body: string }).body, vOldRaw);
    assert.equal((db.prepare("SELECT body FROM vaults WHERE ws=? AND id='v_ws'").get(ws) as { body: string }).body, vWsRaw);
    // Zero-leak cleanup checks.
    const reqAfter = db.prepare("SELECT status, body FROM vault_requests WHERE ws=? AND id='req_1'").get(ws) as { status: string; body: string };
    assert.equal(reqAfter.status, "withdrawn");
    assert.match(reqAfter.body, /vault_reset/);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM vault_joins WHERE ws=? AND sub=?").get(ws, sub) as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM vault_renewals WHERE ws=?").get(ws) as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM vault_mine_ended WHERE ws=? AND vault='v_old'").get(ws) as { n: number }).n, 1);

    // P0-1: Exact `(ws, sub, gen, hash)` retry returns `200 { ok: true, idempotent: true, cancelled: [] }`.
    const retry = handlePutVaultReset(deps, viewer, { reset: r1.rec, toChain: newP.chain }, held);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.idempotent, true);
    assert.deepEqual(retry.body.cancelled, []);

    // Competing same-gen fork rejected via HTTP with 409, yet real SQLite stores both forks cleanly (P1-1).
    const r1Alt = signReset(ws, sub, 1, "", oldP.root, altP.root, altP.dev, 2005, altP.signK);
    const conflict = handlePutVaultReset(deps, { ...viewer, device: altP.dev }, { reset: r1Alt.rec, toChain: altP.chain }, held);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "vault_reset_conflict");

    // Deterministic fork convergence: ignore future `at`, pick smallest hash, order-independent.
    const fHighAt = signReset(ws, sub, 1, "", oldP.root, newP.root, newP.dev, 999999999, newP.signK);
    const fLowAt = signReset(ws, sub, 1, "", oldP.root, altP.root, altP.dev, 1, altP.signK);
    const wantHash = fHighAt.hash < fLowAt.hash ? fHighAt.hash : fLowAt.hash;
    const winAB = selectWinningReset(ws, sub, [fHighAt.rec, fLowAt.rec]);
    const winBA = selectWinningReset(ws, sub, [fLowAt.rec, fHighAt.rec]);
    assert.equal(vaultResetHash(winAB.winner!), wantHash);
    assert.equal(vaultResetHash(winBA.winner!), wantHash);

    // P2-5: Orphan row at gen=99 is ignored by `selectWinningReset`.
    const orphan = signReset(ws, sub, 99, "0".repeat(64), newP.root, altP.root, altP.dev, 99999, altP.signK);
    db.prepare("INSERT INTO vault_resets (ws, sub, gen, hash, prev, from_root, to_root, device, at, body) VALUES (?, ?, 99, ?, ?, ?, ?, ?, ?, ?)").run(
      ws, sub, orphan.hash, orphan.rec.prev, orphan.rec.from, orphan.rec.to, orphan.rec.device, orphan.rec.at, JSON.stringify(orphan.rec),
    );
    assert.equal(selectWinningReset(ws, sub, vaults.resets(ws, sub)).winner?.gen, 1);

    // P0-3: Post-reset add D2 + remove D1 on `newP.root` keeps `personalVaultLock` on `newP.root` with D2 active!
    const eD2 = signPersonEntry(sub, 1, newP.root, 2100, "device", {
      key: d2Log.id, id: d2Log.hex, label: "D2", sign_key: d2Sign.id,
    }, newP.logK);
    const eRm = signPersonEntry(sub, 2, entryHash(eD2), 2200, "device.remove", {
      key: newP.logK.id,
    }, d2Log);
    const newChainWithD2Rm = [newP.entry, eD2, eRm];
    const d2Dir = makeCloudDir(ws, stId, sub, email, {
      [oldP.root]: oldP.chain,
      [newP.root]: newChainWithD2Rm,
    });
    try {
      const d2Cloud = new Cloud(d2Dir, false);
      const pl = personalVaultLock(
        d2Cloud,
        ws,
        {
          chains: { version: () => 1, every: () => [[oldP.root, oldP.chain], [newP.root, newChainWithD2Rm]] },
          members: { version: () => 1, members: () => new Map([[sub, email]]), roles: () => new Map([[sub, "owner"]]) },
        },
        held,
      );
      assert.ok(pl !== null, "personalVaultLock must NOT fail closed after D1->D2 rotation");
      assert.equal(pl!.persons.get(sub), newP.root);
      assert.ok(pl!.devices.has(d2Log.hex), "D2 must be active");
      assert.ok(!pl!.devices.has(newP.dev), "removed D1 must be absent");

      // P0-2: Removed D1 tries sending truncated genesis-only `toChain` to roll back its removal -> rejected 400!
      const d1Trunc = signReset(ws, sub, 2, r1.hash, newP.root, newP.root, newP.dev, 2300, newP.signK);
      assert.equal(handlePutVaultReset({ ...deps, cloud: d2Cloud }, viewer, { reset: d1Trunc.rec, toChain: [newP.entry] }, held).status, 400);
      const d1Trunc2 = signReset(ws, sub, 2, r1.hash, oldP.root, newP.root, newP.dev, 2300, newP.signK);
      assert.equal(handlePutVaultReset({ ...deps, cloud: d2Cloud }, viewer, { reset: d1Trunc2.rec, toChain: [newP.entry] }, held).status, 400);

      // P0-3: Verify historical `vaultResetHistoryOk` passes even on a retired chain using historical `sign_key` (not log key).
      const eRet = signPersonEntry(sub, 3, entryHash(eRm), 2400, "chain.retire", { by: "device", successor: oldP.root }, d2Log);
      const retiredChain = [newP.entry, eD2, eRm, eRet];
      assert.equal(personFold(retiredChain, sub).retired, true);
      assert.equal(vaultResetHistoryOk(ws, sub, retiredChain, r1.rec), null);
      assert.notEqual(vaultResetHistoryOk(ws, sub, retiredChain, badLogSig.rec), null);
    } finally {
      rmSync(d2Dir, { recursive: true, force: true });
    }

    // P2-7: 8 + 4 chain quota cap (12 active chains allowed, 13th rejected).
    const capChains: Record<string, Entry[]> = {};
    const gens = [];
    for (let i = 0; i < 13; i++) {
      const g = makePersonGenesis("u_cap", 200 + i, 300 + i, 1000 + i);
      gens.push(g);
      if (i < 11) capChains[g.root] = g.chain;
    }
    const capDir = makeCloudDir(ws, stId, "u_cap", "cap@example.com", capChains);
    try {
      const capCloud = new Cloud(capDir, false);
      const capViewer: Viewer = { sub: "u_cap", email: "cap@example.com", name: "Cap", workspace: ws, role: "owner", device: gens[11]!.dev };
      const r12 = signReset(ws, "u_cap", 1, "", gens[0]!.root, gens[11]!.root, gens[11]!.dev, 5000, gens[11]!.signK);
      const ok12 = handlePutVaultReset({ ...deps, cloud: capCloud }, capViewer, { reset: r12.rec, toChain: gens[11]!.chain }, held);
      assert.equal(ok12.status, 200, `12th active chain (8+4) must succeed, got ${JSON.stringify(ok12.body)}`);
      const r13 = signReset(ws, "u_cap", 2, r12.hash, gens[11]!.root, gens[12]!.root, gens[12]!.dev, 5001, gens[12]!.signK);
      const rej13 = handlePutVaultReset({ ...deps, cloud: capCloud }, { ...capViewer, device: gens[12]!.dev }, { reset: r13.rec, toChain: gens[12]!.chain }, held);
      assert.equal(rej13.status, 400, "13th active chain must exceed 8+4 quota");
      assert.match(String(rej13.body.error), /quota/);
    } finally {
      rmSync(capDir, { recursive: true, force: true });
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FB-241 R2 Node P0-4 + P1-1/P1-2: move.vault.put validates ownerSub/resetChains, catches up 2 gens, rejects legacy receiver", async () => {
  const ws = "ws_fb241_mv_node";
  const sub = "u_alice";
  const email = "alice@example.com";
  const oldP = makePersonGenesis(sub, 71, 171, 1000);
  const newP = makePersonGenesis(sub, 72, 172, 1010);
  const r1 = signReset(ws, sub, 1, "", oldP.root, newP.root, newP.dev, 2000, newP.signK);
  const r2 = signReset(ws, sub, 2, r1.hash, newP.root, oldP.root, oldP.dev, 3000, oldP.signK);
  const bobR = signReset(ws, "u_bob", 1, "", oldP.root, newP.root, newP.dev, 2000, newP.signK);

  const dir = makeCloudDir(ws, "st-mv-node", sub, email, { [oldP.root]: oldP.chain });
  const db = new DatabaseSync(":memory:");
  try {
    const vaults = new VaultStore(db, false);
    seedSecretsTables(db);
    db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, 'req_mv', 's1', 'pending', ?)").run(
      ws, JSON.stringify({ id: "req_mv", owner: email, vault: "v_old", status: "pending" }),
    );
    const cloud = new Cloud(dir, false);
    const held = makeHeld(vaults);
    const deps = { db, vaults, cloud, now: () => 3_000_000 };
    const plain = new PlainStore(db);

    const mod = new VaultModule({
      data: dir,
      owners: () => [email],
      plain: { items: (w, o) => plain.items(w, o), item: (w, id) => plain.item(w, id), put: (i) => plain.put(i), forget: (w, id) => plain.forget(w, id) },
      vaults: {
        vaults: (w) => vaults.vaults(w),
        vault: (w, id) => vaults.vault(w, id),
        items: (w, v) => vaults.items(w, v),
        item: (w, v, id) => vaults.item(w, v, id),
        putVault: (v) => vaults.putVault(v),
        putItem: (i) => vaults.putItem(i),
        forgetItem: (w, v, id) => vaults.forgetItem(w, v, id),
        forgetVault: (w, id) => vaults.forgetVault(w, id),
        resets: (w, s) => vaults.resets(w, s),
        ownerSub: () => sub,
        chainsFor: () => ({ [oldP.root]: oldP.chain, [newP.root]: newP.chain }),
        applyResets: (w, oSub, oEmail, resets, resetChains) =>
          applyResetEntriesForMove(deps, w, oSub, oEmail, resets as VaultReset[], new Map(Object.entries(resetChains)), held),
      },
      ask: async () => ({ ok: true }),
    });

    // Rejects foreign `sub`.
    await assert.rejects(() => mod.answer({ method: "move.vault.put", ws, owner: email, ownerSub: sub, resets: [bobR.rec], resetChains: { [newP.root]: newP.chain } }));
    // Rejects missing `resetChains`.
    await assert.rejects(() => mod.answer({ method: "move.vault.put", ws, owner: email, ownerSub: sub, resets: [r1.rec], resetChains: {} }));

    // Valid 2-gen catch-up succeeds, runs zero-leak cleanup, returns `serves: ["vault-reset"]` and `resetsAccepted: 2`.
    const ans = await mod.answer({
      method: "move.vault.put",
      ws,
      owner: email,
      ownerSub: sub,
      resets: [r1.rec, r2.rec],
      resetChains: { [oldP.root]: oldP.chain, [newP.root]: newP.chain },
    });
    assert.deepEqual(ans.serves, ["vault-reset"]);
    assert.equal(ans.resetsAccepted, 2);
    assert.equal((db.prepare("SELECT status FROM vault_requests WHERE ws=? AND id='req_mv'").get(ws) as { status: string }).status, "withdrawn");

    // Sender refuses legacy receiver lacking `serves: ["vault-reset"]`.
    const legacySender = new VaultModule({
      data: dir,
      owners: () => [email],
      plain: { items: () => [], item: () => null, put: () => {}, forget: () => {} },
      vaults: {
        vaults: () => [], vault: () => null, items: () => [], item: () => null,
        putVault: () => {}, putItem: () => {}, forgetItem: () => {}, forgetVault: () => {},
        resets: () => [r1.rec],
        ownerSub: () => sub,
        chainsFor: () => ({ [oldP.root]: oldP.chain, [newP.root]: newP.chain }),
      },
      ask: async () => ({ ok: true }),
    });
    await assert.rejects(() => legacySender.move({ module: "vault", id: `vault:${email}@${ws}`, label: "Alice", needs: [] }, "st_legacy"), /vault-reset/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FB-241 R2 Node P0-5 + P1-7 + P1-9: shared renewal isolation, cross_ws grant revoke, lockOff OFF boundary", () => {
  const ws = "ws_shared_node";
  const bob = makePersonGenesis("sub_bob", 81, 181, 1000);
  const aliceOld = makePersonGenesis("sub_alice", 82, 182, 1000);
  const aliceNew = makePersonGenesis("sub_alice", 83, 183, 1100);

  const bobCert = makeCert(ws, bob.dev, 91, bob.signK, 100);
  const aliceNewCert = makeCert(ws, aliceNew.dev, 92, aliceNew.signK, 200);

  const db = new DatabaseSync(":memory:");
  try {
    const vaults = new VaultStore(db, false);
    seedSecretsTables(db);
    db.exec("CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, ws TEXT, token TEXT, created_by TEXT, archived_at INTEGER)");
    const lock: LockState = {
      ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null,
      members: new Map([
        ["sub_bob", { sub: "sub_bob", email: "bob@example.com", role: "member" }],
        ["sub_alice", { sub: "sub_alice", email: "alice@example.com", role: "member" }],
      ]),
      devices: new Map([
        [bob.dev, { id: bob.dev, sub: "sub_bob", kind: "app", label: "Bob", sign_key: bob.signK.id, own: true }],
        [aliceNew.dev, { id: aliceNew.dev, sub: "sub_alice", kind: "app", label: "AliceNew", sign_key: aliceNew.signK.id, own: true }],
      ]),
      signKeys: new Map([
        [bob.dev, [bob.signK.id]],
        [aliceNew.dev, [aliceNew.signK.id]],
      ]),
      passkeys: new Map(),
      signed: new Set(["sub_bob", "sub_alice"]),
      stations: new Map(),
      gateways: new Set(),
      persons: new Map([["sub_bob", bob.root], ["sub_alice", aliceNew.root]]),
      disabled: false,
    };

    vaults.putBox(bobCert);
    vaults.putBox(aliceNewCert);
    const sharedVault: Vault = {
      v: 1, ws, id: "v_team", seq: 1, scope: "workspace", owner: "sub_bob", name: "Team",
      members: ["sub_bob", "sub_alice"], epoch: 0,
      keys: [{ cert: bobCert, wrapped: "WRAPPED_BOB" }],
      at: 100, sig: { key: bob.signK.id, alg: "Ed25519", sig: "00" },
    };
    db.prepare("INSERT INTO vaults (ws, id, seq, body) VALUES (?, 'v_team', 1, ?)").run(ws, JSON.stringify(sharedVault));
    db.prepare("INSERT INTO vault_items (ws, vault, id, version, body) VALUES (?, 'v_team', 'i_cookie', 1, ?)").run(
      ws, JSON.stringify({ listing: { kind: "browser", modes: ["browser"], hosts: ["signin.example.test"] } }),
    );
    db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, 'r_p05', 's_bob', 'granted', ?)").run(
      ws, JSON.stringify({ ws, id: "r_p05", session: "s_bob", vault: "v_team", item: "i_cookie", mode: "browser", status: "granted", at: 100, owner: "bob@example.com", box: "", sealed: [] }),
    );
    const secrets = new Secrets({
      db, vaults, plain: new PlainStore(db), data: ".", now: () => 200_000, home: () => ws, lock: () => lock,
      hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
      proxy: {} as never,
    });
    secrets.renewed("s_bob", "r_p05", "sid=team-cookie", ws);
    const kept = JSON.parse((db.prepare("SELECT body FROM vault_renewals WHERE ws=? AND item='i_cookie'").get(ws) as { body: string }).body) as { sealed: { device: string }[] };
    assert.equal(kept.sealed.length, 1);
    assert.equal(kept.sealed[0]!.device, bob.dev, "P0-5: shared vault renewal must NOT seal to Alice's unapproved reset device");

    // P1-7: `Keeper.revokeForSub` revokes a held grant whose `cross.workspace === ws`.
    const revokedIds: string[] = [];
    const keeper = new Keeper(() => 100, { revoked: (h) => { revokedIds.push(h.request.id); } });
    keeper.restore({
      request: {
        ws: "dest_ws", id: "g_cross", session: "s_cross", vault: "v_old", item: "it_1", mode: "env", status: "granted", at: 100,
        owner: "alice@example.com", box: "", sealed: [],
        cross: { workspace: ws, workspaceName: "Src", vaultName: "Mine" },
      } as never,
      grant: { v: 1, ws: "dest_ws", request: "g_cross", vault: "v_old", item: "it_1", mode: "env", hosts: [], scope: "hour", exp: 3700, secret: "", at: 100 } as never,
      secret: { kind: "token", name: "t", fields: { value: "sec" }, domains: [], notes: "" } as never,
      signer: { sub: "sub_alice", device: aliceOld.dev, signKey: aliceOld.signK.id },
      uses: 0,
    });
    keeper.revokeForSub(ws, "sub_alice", new Set());
    assert.deepEqual(revokedIds, ["g_cross"]);

    // P1-9: `lockOffSafeRoots` OFF boundary fails closed on unrelated pre-safe-mode reset.
    const adminLog = ed(seed32(190));
    const genUnsigned = {
      v: 1 as const, ws, seq: 0, prev: null, at: 1000, kind: "genesis",
      body: {
        owner: "sub_alice",
        origins: [],
        rp_id: "",
        cloud_keys: { keys: [] },
        members: [{ sub: "sub_alice", email: "alice@example.com", role: "owner" }],
        devices: [{ sub: "sub_alice", kind: "app", label: "A", id: adminLog.hex, sign_key: adminLog.id }],
        passkeys: [],
        stations: [],
        gateways: [],
      },
    };
    const signedGen = { ...genUnsigned, sig: { key: adminLog.id, alg: "Ed25519" as const, sig: adminLog.sign(Buffer.from(lockBytes(entryHash(genUnsigned as unknown as Entry)))) } } as unknown as Entry;
    const bindUnsigned = {
      v: 1 as const, ws, seq: 1, prev: entryHash(signedGen), at: 1001, kind: "person",
      body: { sub: "sub_alice", person: aliceOld.root },
    };
    const signedBind = { ...bindUnsigned, sig: { key: adminLog.id, alg: "Ed25519" as const, sig: adminLog.sign(Buffer.from(lockBytes(entryHash(bindUnsigned as unknown as Entry)))) } } as unknown as Entry;
    const safeRoots = lockOffSafeRoots({ entries: [signedGen, signedBind] }, ws);
    assert.equal(safeRoots.get("sub_alice"), aliceOld.root);

    // Pre-safe-mode reset goes `unrelated -> aliceNew.root` (neither targeting `aliceOld.root` nor starting from `aliceOld.root`).
    const unrelated = makePersonGenesis("sub_alice", 84, 184, 950);
    const staleReset = signReset(ws, "sub_alice", 1, "", unrelated.root, aliceNew.root, aliceNew.dev, 960, aliceNew.signK);
    const dirOff = makeCloudDir(ws, "st-off", "sub_alice", "alice@example.com", { [aliceOld.root]: aliceOld.chain, [aliceNew.root]: aliceNew.chain });
    try {
      const offLock = personalVaultLock(
        new Cloud(dirOff, false),
        ws,
        {
          chains: { version: () => 1, every: () => [[aliceOld.root, aliceOld.chain], [aliceNew.root, aliceNew.chain]] },
          members: { version: () => 1, members: () => new Map([["sub_alice", "alice@example.com"]]), roles: () => new Map([["sub_alice", "owner"]]) },
        },
        { ...makeHeld(vaults), resets: () => [staleReset.rec] },
        safeRoots,
      );
      assert.equal(offLock?.persons.get("sub_alice"), undefined, "P1-9: unrelated pre-safe-mode reset MUST fail closed on safe-mode OFF boundary");
    } finally {
      rmSync(dirOff, { recursive: true, force: true });
    }
  } finally {
    db.close();
  }
});

function signRecoveryEntry(
  sub: string,
  ws: string,
  seq: number,
  prev: string,
  at: number,
  authLogK: Key,
  authSignK: Key,
  recK: Key,
  genesisRoot: string,
  succeedsRoot?: string,
): Entry {
  const tag = createHash("sha256").update(`stillfail-person-recovery-ws/1:${sub}:${ws}`).digest("hex");
  const pubObj = { genesis: genesisRoot, pub: recK.id, sub, t: tag, v: 1 };
  const pubDig = createHash("sha256").update(JSON.stringify(pubObj)).digest();
  const pubSig = recK.sign(Buffer.concat([Buffer.from("stillfail-person-recovery-pub/1\0"), pubDig]));
  const body: Record<string, unknown> = {
    key: authLogK.id,
    id: authLogK.hex,
    label: "Device",
    sign_key: authSignK.id,
    recovery_pub: { t: tag, pub: recK.id, sig: pubSig },
  };
  if (succeedsRoot) {
    const sucObj = { genesis: genesisRoot, root: succeedsRoot, sub, t: tag, v: 1 };
    const sucDig = createHash("sha256").update(JSON.stringify(sucObj)).digest();
    const sucSig = recK.sign(Buffer.concat([Buffer.from("stillfail-person-succeed/1\0"), sucDig]));
    body.recovery_succeeds = { t: tag, roots: [{ root: succeedsRoot, sig: sucSig }] };
  }
  return signPersonEntry(sub, seq, prev, at, "device", body, authLogK);
}

test("FB-241 R3 Node P0-A/P0-B/P1-1/P1-2/P1-3/P1-8: explicit mode, losing-branch 409, A->B->B2 Secrets, safe_root A->A2->B, safe-mode move, owner=sub cleanup, vault_resets-only owner", async () => {
  const ws = "ws_fb241_r3_node";
  const sub = "u_alice";
  const email = "alice@example.com";
  const stId = "st-fb241-r3-node";

  const aG = makePersonGenesis(sub, 11, 111, 1000);
  const aRec = ed(seed32(211));
  const aChain = [aG.entry, signRecoveryEntry(sub, ws, 1, aG.root, 1001, aG.logK, aG.signK, aRec, aG.root)];

  const a2G = makePersonGenesis(sub, 12, 112, 1010);
  const a2Chain = [a2G.entry, signRecoveryEntry(sub, ws, 1, a2G.root, 1011, a2G.logK, a2G.signK, aRec, a2G.root, aG.root)];

  const bG = makePersonGenesis(sub, 13, 113, 1020);
  const bRec = ed(seed32(213));
  const b1 = signRecoveryEntry(sub, ws, 1, bG.root, 1021, bG.logK, bG.signK, bRec, bG.root);
  const bChain = [bG.entry, b1];

  const b2G = makePersonGenesis(sub, 14, 114, 1030);
  const b2Chain = [b2G.entry, signRecoveryEntry(sub, ws, 1, b2G.root, 1031, b2G.logK, b2G.signK, bRec, b2G.root, bG.root)];

  const cG = makePersonGenesis(sub, 15, 115, 1040);
  const bD2Log = ed(seed32(16));
  const bD2Sign = ed(seed32(116));

  const dir = makeCloudDir(ws, stId, sub, email, { [aG.root]: aChain, [a2G.root]: a2Chain });
  const db = new DatabaseSync(":memory:");
  try {
    const vaults = new VaultStore(db, false);
    seedSecretsTables(db);
    const cloud = new Cloud(dir, false);
    const held = makeHeld(vaults);
    const deps = { db, vaults, cloud, now: () => 2_000_000 };

    const rB = signReset(ws, sub, 1, "", a2G.root, bG.root, bG.dev, 2000, bG.signK);
    const rC = signReset(ws, sub, 1, "", a2G.root, cG.root, cG.dev, 2001, cG.signK);
    const [win, winCh, winDev, lose, loseCh, loseDev] = rB.hash < rC.hash
      ? [rB, bChain, bG.dev, rC, cG.chain, cG.dev]
      : [rC, cG.chain, cG.dev, rB, bChain, bG.dev];
    const winViewer: Viewer = { sub, email, name: "Alice", workspace: ws, role: "owner", device: winDev };
    const loseViewer: Viewer = { sub, email, name: "Alice", workspace: ws, role: "owner", device: loseDev };

    // 1) Interactive payload WITH `chain` + `chains` + `toChain` still enforces `viewer.device` (403).
    const winPayload = { reset: win.rec, toChain: winCh, chain: [win.rec], chains: { [win.rec.to]: winCh } };
    assert.equal(handlePutVaultReset(deps, loseViewer, winPayload, held).status, 403);

    // 2) Retired `toChain` WITH `chain` still returns 400.
    const cRet = signPersonEntry(sub, 1, cG.root, 1045, "chain.retire", { by: "device" }, cG.logK);
    const retPayload = { reset: rC.rec, toChain: [cG.entry, cRet], chain: [rC.rec], chains: { [cG.root]: [cG.entry, cRet] } };
    assert.equal(handlePutVaultReset(deps, { ...winViewer, device: cG.dev }, retPayload, held).status, 400);

    // 3) Interactive win succeeds with `winnerHash`.
    const okWin = handlePutVaultReset(deps, winViewer, winPayload, held);
    assert.equal(okWin.status, 200);
    assert.equal(okWin.body.winnerHash, win.hash);
    assert.equal(okWin.body.hash, win.hash);

    // 4) Interactive competing gen=1 WITH `chain` returns 409 with real `winnerHash`.
    const losePayload = { reset: lose.rec, toChain: loseCh, chain: [lose.rec], chains: { [lose.rec.to]: loseCh } };
    const c409 = handlePutVaultReset(deps, loseViewer, losePayload, held);
    assert.equal(c409.status, 409);
    assert.equal(c409.body.winnerHash, win.hash);

    // 5) Explicit `mode: "sync"` stores losing fork and returns real `winnerHash` / `hash` (NOT lose.hash).
    const syncLose = handlePutVaultReset(deps, loseViewer, { mode: "sync", ...losePayload }, held);
    assert.equal(syncLose.status, 200);
    assert.equal(syncLose.body.winnerHash, win.hash);
    assert.equal(syncLose.body.hash, win.hash);
    assert.equal(syncLose.body.winnerChanged, false);

    // 6) Retrying losing branch interactively returns 409 (NOT 200).
    const retryLose = handlePutVaultReset(deps, loseViewer, losePayload, held);
    assert.equal(retryLose.status, 409);
    assert.equal(retryLose.body.winnerHash, win.hash);

    // 7) `mode: "sync"` anti-forgery gate blocks removed tip signer + removed caller device; allows active D2.
    // Put D2 + remove(D1) on a fresh target chain `targetG` (guaranteed `!= win.rec.to`, so never hits `from == to`).
    const dG = makePersonGenesis(sub, 17, 117, 1050);
    const dRec = ed(seed32(217));
    const d1 = signRecoveryEntry(sub, ws, 1, dG.root, 1051, dG.logK, dG.signK, dRec, dG.root);
    const eDD2 = signPersonEntry(sub, 2, entryHash(d1), 2010, "device", { key: bD2Log.id, id: bD2Log.hex, label: "BD2", sign_key: bD2Sign.id }, dG.logK);
    const eDRm = signPersonEntry(sub, 3, entryHash(eDD2), 2020, "device.remove", { key: dG.logK.id }, bD2Log);
    const dChainRm = [dG.entry, d1, eDD2, eDRm];
    const forgedG2 = signReset(ws, sub, 2, win.hash, win.rec.to, dG.root, dG.dev, 2030, dG.signK);
    const forgedSync = { mode: "sync", reset: forgedG2.rec, toChain: dChainRm, chain: [forgedG2.rec], chains: { [dG.root]: dChainRm } };
    assert.equal(handlePutVaultReset(deps, { ...winViewer, device: dG.dev }, forgedSync, held).status, 400);
    assert.equal(handlePutVaultReset(deps, { ...winViewer, device: bD2Log.hex }, forgedSync, held).status, 200);

    // P0-B: After winning reset to `dG.root` (gen=2), 24-word recovery to `b2G.root` keeps `personalVaultLock` on `b2G.root`.
    const d2G = makePersonGenesis(sub, 18, 118, 1060);
    const d2Chain = [d2G.entry, signRecoveryEntry(sub, ws, 1, d2G.root, 1061, d2G.logK, d2G.signK, dRec, d2G.root, dG.root)];
    const allChains: [string, Entry[]][] = [[aG.root, aChain], [a2G.root, a2Chain], [win.rec.to, winCh], [dG.root, dChainRm], [d2G.root, d2Chain]];
    const plB2 = personalVaultLock(
      cloud, ws,
      { chains: { version: () => 1, every: () => allChains }, members: { version: () => 1, members: () => new Map([[sub, email]]), roles: () => new Map([[sub, "owner"]]) } },
      held,
    );
    assert.equal(plB2?.persons.get(sub), d2G.root);

    // P1-1: `safe_root = aG.root -> recovery a2G.root -> reset a2G.root -> win.rec.to -> gen=2 dG.root -> recovery d2G.root` does NOT deadlock!
    const safeRoots = new Map([[sub, aG.root]]);
    const plOff = personalVaultLock(
      cloud, ws,
      { chains: { version: () => 1, every: () => allChains }, members: { version: () => 1, members: () => new Map([[sub, email]]), roles: () => new Map([[sub, "owner"]]) } },
      held,
      safeRoots,
    );
    assert.equal(plOff?.persons.get(sub), d2G.root);

    // P1-2 & P1-3: Safe mode ON allows `move.vault.put` (skips cleanup), and `owner = sub` with `vault: ""` pending save resolves `ownerEmail`!
    const mvSafeDir = makeCloudDir(ws, stId, sub, email, { [aG.root]: aChain }, { pendingLock: true });
    const mvDb = new DatabaseSync(":memory:");
    try {
      const mvVaults = new VaultStore(mvDb, false);
      seedSecretsTables(mvDb);
      mvDb.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, 'req_ev', 's1', 'pending', ?)").run(
        ws, JSON.stringify({ id: "req_ev", owner: email, ownerSub: sub, vault: "", status: "pending" }),
      );
      const mvCloudSafe = new Cloud(mvSafeDir, false);
      const mvPlain = new PlainStore(mvDb);
      const modSafe = new VaultModule({
        data: mvSafeDir,
        owners: () => [sub],
        plain: { items: (w, o) => mvPlain.items(w, o), item: (w, id) => mvPlain.item(w, id), put: (i) => mvPlain.put(i), forget: (w, id) => mvPlain.forget(w, id) },
        vaults: {
          vaults: (w) => mvVaults.vaults(w), vault: (w, id) => mvVaults.vault(w, id), items: (w, v) => mvVaults.items(w, v), item: (w, v, id) => mvVaults.item(w, v, id),
          putVault: (v) => mvVaults.putVault(v), putItem: (i) => mvVaults.putItem(i), forgetItem: (w, v, id) => mvVaults.forgetItem(w, v, id), forgetVault: (w, id) => mvVaults.forgetVault(w, id),
          resets: (w, s) => mvVaults.resets(w, s),
          ownerSub: () => sub,
          ownerEmail: (_w, oSub) => (oSub === sub ? email : ""),
          chainsFor: () => ({ [aG.root]: aChain, [bG.root]: bChain }),
          applyResets: (w, oSub, oEmail, resets, resetChains) =>
            applyResetEntriesForMove({ db: mvDb, vaults: mvVaults, cloud: mvCloudSafe, now: () => 3_000_000 }, w, oSub, oEmail, resets as VaultReset[], new Map(Object.entries(resetChains)), makeHeld(mvVaults)),
        },
        ask: async () => ({ ok: true }),
      });
      const safeAns = await modSafe.answer({ method: "move.vault.put", ws, owner: sub, ownerSub: sub, resets: [rB.rec], resetChains: { [bG.root]: bChain } });
      assert.equal(safeAns.resetsAccepted, 1);
      assert.equal((mvDb.prepare("SELECT status FROM vault_requests WHERE ws=? AND id='req_ev'").get(ws) as { status: string }).status, "pending");

      // Safe mode OFF + `owner = sub` resolves `ownerEmail` and withdraws `vault: ""` pending save!
      rmSync(join(mvSafeDir, "mesh", "lock-pending.json"));
      const mvCloudOff = new Cloud(mvSafeDir, false);
      const rB2 = signReset(ws, sub, 2, rB.hash, bG.root, aG.root, aG.dev, 3100, aG.signK);
      const modOff = new VaultModule({
        data: mvSafeDir,
        owners: () => [sub],
        plain: { items: (w, o) => mvPlain.items(w, o), item: (w, id) => mvPlain.item(w, id), put: (i) => mvPlain.put(i), forget: (w, id) => mvPlain.forget(w, id) },
        vaults: {
          vaults: (w) => mvVaults.vaults(w), vault: (w, id) => mvVaults.vault(w, id), items: (w, v) => mvVaults.items(w, v), item: (w, v, id) => mvVaults.item(w, v, id),
          putVault: (v) => mvVaults.putVault(v), putItem: (i) => mvVaults.putItem(i), forgetItem: (w, v, id) => mvVaults.forgetItem(w, v, id), forgetVault: (w, id) => mvVaults.forgetVault(w, id),
          resets: (w, s) => mvVaults.resets(w, s),
          ownerSub: () => sub,
          ownerEmail: (_w, oSub) => (oSub === sub ? email : ""),
          chainsFor: () => ({ [aG.root]: aChain, [bG.root]: bChain }),
          applyResets: (w, oSub, oEmail, resets, resetChains) =>
            applyResetEntriesForMove({ db: mvDb, vaults: mvVaults, cloud: mvCloudOff, now: () => 3_100_000 }, w, oSub, oEmail, resets as VaultReset[], new Map(Object.entries(resetChains)), makeHeld(mvVaults)),
        },
        ask: async () => ({ ok: true }),
      });
      await modOff.answer({ method: "move.vault.put", ws, owner: sub, ownerSub: sub, resets: [rB2.rec], resetChains: { [aG.root]: aChain } });
      assert.equal((mvDb.prepare("SELECT status FROM vault_requests WHERE ws=? AND id='req_ev'").get(ws) as { status: string }).status, "withdrawn");

      // P1-8: `vault_resets`-only owner query includes `u_alice`.
      const resetSubs = (mvDb.prepare("SELECT DISTINCT sub FROM vault_resets WHERE ws = ? LIMIT 500").all(ws) as { sub: string }[]).map((r) => r.sub);
      assert.deepEqual(resetSubs, [sub]);
    } finally {
      mvDb.close();
      rmSync(mvSafeDir, { recursive: true, force: true });
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FB-241 R4 Node P1-2/P1-5/P2-1/P2-3 + Astra P2-1: sync retired-to descendant caller, ancestor-only safeRoot escape, interactive prev mismatch 409, ownerEmail empty, and 501-user cursor pagination", async () => {
  const ws = "ws_fb241_r4_node";
  const sub = "u_alice";
  const email = "alice@example.com";
  const stId = "st-fb241-r4-node";

  const safeG = makePersonGenesis(sub, 36, 136, 900);
  const aG = makePersonGenesis(sub, 31, 131, 1000);
  const aRec = ed(seed32(231));
  const a1 = signRecoveryEntry(sub, ws, 1, aG.root, 1001, aG.logK, aG.signK, aRec, aG.root);
  const aRet = signPersonEntry(sub, 2, entryHash(a1), 1005, "chain.retire", { by: "device" }, aG.logK);
  const aChainRet = [aG.entry, a1, aRet];

  const a2G = makePersonGenesis(sub, 32, 132, 1010);
  const a2Chain = [a2G.entry, signRecoveryEntry(sub, ws, 1, a2G.root, 1011, a2G.logK, a2G.signK, aRec, a2G.root, aG.root)];

  const bG = makePersonGenesis(sub, 33, 133, 1020);
  const cG = makePersonGenesis(sub, 35, 135, 1040);

  const dir = makeCloudDir(ws, stId, sub, email, { [safeG.root]: safeG.chain });
  const db = new DatabaseSync(":memory:");
  try {
    const vaults = new VaultStore(db, false);
    seedSecretsTables(db);
    const cloud = new Cloud(dir, false);
    const held = makeHeld(vaults);
    const deps = { db, vaults, cloud, now: () => 2_000_000 };

    // P1-2: `mode: "sync"` with retired `to` succeeds when caller is active on verified non-retired descendant `a2G`,
    // and fails 400 when caller is on unrelated `cG`.
    const rA = signReset(ws, sub, 1, "", safeG.root, aG.root, aG.dev, 2000, aG.signK);
    const syncRet = { mode: "sync", reset: rA.rec, toChain: aChainRet, chain: [rA.rec], chains: { [aG.root]: aChainRet, [a2G.root]: a2Chain } };
    const vC: Viewer = { sub, email, name: "Alice", workspace: ws, role: "owner", device: cG.dev };
    assert.equal(handlePutVaultReset(deps, vC, syncRet, held).status, 400);
    const vA2: Viewer = { sub, email, name: "Alice", workspace: ws, role: "owner", device: a2G.dev };
    assert.equal(handlePutVaultReset(deps, vA2, syncRet, held).status, 200);

    // P2-1: Interactive `gen > curWinGen` (2 > 1) with `prev !== curWinHash` returns 409!
    const badPrev = signReset(ws, sub, 2, "0".repeat(64), a2G.root, cG.root, cG.dev, 2010, cG.signK);
    const bpRes = handlePutVaultReset(deps, vC, { reset: badPrev.rec, toChain: cG.chain }, held);
    assert.equal(bpRes.status, 409);
    assert.equal(bpRes.body.code, "vault_reset_conflict");

    // P1-5: Deterministic ancestor-only `safeRoot` escape hatch!
    const escDir = makeCloudDir(ws, stId, sub, email, { [safeG.root]: safeG.chain, [bG.root]: bG.chain, [cG.root]: cG.chain });
    const adminLog = ed(seed32(199));
    const genU = {
      v: 1 as const, ws, seq: 0, prev: null, at: 800, kind: "genesis",
      body: {
        owner: sub, origins: [], rp_id: "", cloud_keys: { keys: [] },
        members: [{ sub, email, role: "owner" }],
        devices: [{ sub, kind: "app", label: "A", id: adminLog.hex, sign_key: adminLog.id }],
        passkeys: [], stations: [], gateways: [],
      },
    };
    const signedGen = { ...genU, sig: { key: adminLog.id, alg: "Ed25519" as const, sig: adminLog.sign(Buffer.from(lockBytes(entryHash(genU as unknown as Entry)))) } } as unknown as Entry;
    const bindU = { v: 1 as const, ws, seq: 1, prev: entryHash(signedGen), at: 801, kind: "person", body: { sub, person: safeG.root } };
    const signedBind = { ...bindU, sig: { key: adminLog.id, alg: "Ed25519" as const, sig: adminLog.sign(Buffer.from(lockBytes(entryHash(bindU as unknown as Entry)))) } } as unknown as Entry;
    const gh = entryHash(signedGen);
    writeFileSync(
      join(escDir, "mesh", "lock.json.off"),
      JSON.stringify({ genesis: [gh], logs: { [gh]: { entries: [signedGen, signedBind], aside: [] } } }),
    );
    const escDb = new DatabaseSync(":memory:");
    try {
      const escVaults = new VaultStore(escDb, false);
      seedSecretsTables(escDb);
      const escDeps = { db: escDb, vaults: escVaults, cloud: new Cloud(escDir, false), now: () => 2_000_000 };
      const g1Off = signReset(ws, sub, 1, "", bG.root, cG.root, cG.dev, 1900, cG.signK);
      const g2Esc = signReset(ws, sub, 2, g1Off.hash, safeG.root, bG.root, bG.dev, 1950, bG.signK);
      // Under R6 preflight, an interactive gen=1 that does not cover `safeRoot` is rejected with 409;
      // seed it via `sync` (historical record prior to safe-mode off) so we can verify the gen=2 escape hatch.
      const g1Rejected = handlePutVaultReset(escDeps, vC, { reset: g1Off.rec, toChain: cG.chain }, makeHeld(escVaults));
      assert.equal(g1Rejected.status, 409);
      assert.equal(g1Rejected.body.code, "vault_reset_conflict");
      assert.equal(escVaults.resets(ws, sub).length, 0);
      assert.equal(handlePutVaultReset(escDeps, vC, { reset: g1Off.rec, toChain: cG.chain, mode: "sync" }, makeHeld(escVaults)).status, 200);
      const escRes = handlePutVaultReset(escDeps, { ...vC, device: bG.dev }, { reset: g2Esc.rec, toChain: bG.chain }, makeHeld(escVaults));
      assert.equal(escRes.status, 200);
      assert.equal(escRes.body.hash, g2Esc.hash);
    } finally {
      escDb.close();
      rmSync(escDir, { recursive: true, force: true });
    }

    // P2-3: `move/vault.ts` passes `""` (not `sub`) when no `@` email resolves.
    const seenOwnerEmails: string[] = [];
    const plain = new PlainStore(db);
    const modNoEmail = new VaultModule({
      data: dir,
      owners: () => [sub],
      plain: { items: (w, o) => plain.items(w, o), item: (w, id) => plain.item(w, id), put: (i) => plain.put(i), forget: (w, id) => plain.forget(w, id) },
      vaults: {
        vaults: (w) => vaults.vaults(w), vault: (w, id) => vaults.vault(w, id), items: (w, v) => vaults.items(w, v), item: (w, v, id) => vaults.item(w, v, id),
        putVault: (v) => vaults.putVault(v), putItem: (i) => vaults.putItem(i), forgetItem: (w, v, id) => vaults.forgetItem(w, v, id), forgetVault: (w, id) => vaults.forgetVault(w, id),
        resets: (w, s) => vaults.resets(w, s),
        ownerSub: () => sub,
        ownerEmail: () => "",
        chainsFor: () => ({ [safeG.root]: safeG.chain, [bG.root]: bG.chain }),
        applyResets: (_w, _oSub, oEmail) => { seenOwnerEmails.push(oEmail); return { ok: true, accepted: 0 }; },
      },
      ask: async () => ({ ok: true }),
    });
    const rNoEm = signReset(ws, sub, 1, "", safeG.root, bG.root, bG.dev, 2000, bG.signK);
    await modNoEmail.answer({ method: "move.vault.put", ws, owner: sub, ownerSub: sub, resets: [rNoEm.rec], resetChains: { [bG.root]: bG.chain } });
    assert.deepEqual(seenOwnerEmails, [""], "P2-3: missing email must pass empty string, never sub");

    // Astra P2-1: 501 distinct `sub` rows in `vault_resets` are ALL returned by cursor-paginated `vaultResetOwnersOf`.
    const pgDb = new DatabaseSync(":memory:");
    try {
      new VaultStore(pgDb, false);
      const ins = pgDb.prepare("INSERT INTO vault_resets (ws, sub, gen, hash, prev, from_root, to_root, device, at, body) VALUES (?, ?, 1, ?, '', ?, ?, ?, 1000, '{}')");
      for (let i = 0; i < 501; i++) {
        const s = `u_${String(i).padStart(4, "0")}`;
        const h = createHash("sha256").update(s).digest("hex");
        ins.run(ws, s, h, safeG.root, bG.root, bG.dev);
      }
      const owners = vaultResetOwnersOf(pgDb, ws);
      assert.equal(owners.length, 501, `expected all 501 distinct subs, got ${owners.length}`);
      assert.equal(owners[0], "u_0000");
      assert.equal(owners[500], "u_0500");
    } finally {
      pgDb.close();
    }

    // R5 Item 2: Station no longer rejects `rec.from !== parent.rec.to`, and without `.off` file
    // (after `stillfail lock reset`), `sync` / move converges cleanly.
    const diffFromG2 = signReset(ws, sub, 2, rA.hash, cG.root, bG.root, bG.dev, 2050, bG.signK);
    const diffFromRes = handlePutVaultReset(deps, { ...vC, device: bG.dev }, { reset: diffFromG2.rec, toChain: bG.chain }, held);
    assert.equal(diffFromRes.status, 200, `R5 Item 2: station must accept rec.from !== parent.rec.to: ${JSON.stringify(diffFromRes.body)}`);

    const noOffDir = makeCloudDir(ws, "st-nooff", sub, email, { [cG.root]: cG.chain });
    const noOffDb = new DatabaseSync(":memory:");
    try {
      const noOffVaults = new VaultStore(noOffDb, false);
      seedSecretsTables(noOffDb);
      const noOffCloud = new Cloud(noOffDir, false);
      const noOffHeld = makeHeld(noOffVaults);
      const noOffG1 = signReset(ws, sub, 1, "", cG.root, bG.root, bG.dev, 2100, bG.signK);
      const syncAns = applyResetEntriesForMove(
        { db: noOffDb, vaults: noOffVaults, cloud: noOffCloud, now: () => 2_200_000 },
        ws, sub, email, [noOffG1.rec], new Map([[bG.root, bG.chain]]), noOffHeld,
      );
      assert.equal(syncAns.ok, true, `R5 Item 2: move without .off file must converge cleanly: ${JSON.stringify(syncAns)}`);
      assert.equal(noOffVaults.resets(ws, sub).length, 1);
    } finally {
      noOffDb.close();
      rmSync(noOffDir, { recursive: true, force: true });
    }

    // R6 Opus P1-2 + Astra P1-4: Interactive reset whose `from` does not cover `safeRoot` (e.g. `from = B`
    // when `safeRoot = B2`) must roll back with 409 + `safeRoot: B2` and leave `vault_resets` empty.
    const pfDir = makeCloudDir(ws, "st-r6pf", sub, email, { [bG.root]: bG.chain, [cG.root]: cG.chain });
    const pfDb = new DatabaseSync(":memory:");
    try {
      const pfAdm = ed(seed32(249));
      const pfGenU = {
        v: 1 as const, ws, seq: 0, prev: null, at: 800, kind: "genesis",
        body: {
          owner: sub, origins: [], rp_id: "", cloud_keys: { keys: [] },
          members: [{ sub, email, role: "owner" }],
          devices: [{ sub, kind: "app", label: "Adm", id: pfAdm.hex, sign_key: pfAdm.id }],
          passkeys: [], stations: [], gateways: [],
        },
      };
      const pfWsG = { ...pfGenU, sig: { key: pfAdm.id, alg: "Ed25519" as const, sig: pfAdm.sign(Buffer.from(lockBytes(entryHash(pfGenU as unknown as Entry)))) } } as unknown as Entry;
      const pfWsGH = entryHash(pfWsG);
      const pfBindU = { v: 1 as const, ws, seq: 1, prev: pfWsGH, at: 801, kind: "person", body: { sub, person: cG.root } };
      const pfBind = { ...pfBindU, sig: { key: pfAdm.id, alg: "Ed25519" as const, sig: pfAdm.sign(Buffer.from(lockBytes(entryHash(pfBindU as unknown as Entry)))) } } as unknown as Entry;
      writeFileSync(join(pfDir, "mesh", "lock.json.off"), JSON.stringify({
        genesis: [pfWsGH],
        logs: { [pfWsGH]: { entries: [pfWsG, pfBind], aside: [] } },
      }));
      const pfVaults = new VaultStore(pfDb, false);
      seedSecretsTables(pfDb);
      const pfCloud = new Cloud(pfDir, false);
      const pfHeld = makeHeld(pfVaults);
      const dG = makePersonGenesis(sub, 55, 155, 1100);
      const chainsPath = join(pfDir, "mesh", "person-chains.json");
      const chainsBefore = readFileSync(chainsPath, "utf8");
      const pfBad = signReset(ws, sub, 1, "", bG.root, dG.root, dG.dev, 2200, dG.signK);
      const pfRes = handlePutVaultReset(
        { db: pfDb, vaults: pfVaults, cloud: pfCloud, now: () => 2_200_000 },
        { ...vC, device: dG.dev },
        { reset: pfBad.rec, toChain: dG.chain },
        pfHeld,
      );
      assert.equal(pfRes.status, 409, `R6 Item 3 preflight expected 409, got ${pfRes.status} ${JSON.stringify(pfRes.body)}`);
      assert.equal(pfRes.body.code, "vault_reset_conflict");
      assert.equal(pfRes.body.safeRoot, cG.root);
      assert.equal(pfVaults.resets(ws, sub).length, 0, "R6 Item 3 preflight must not insert rejected record");
      // R7 Item 5: Preflight 409 rejection must NOT persist candidate chain or consume CHAINS_A_PERSON quota.
      const chainsAfter = readFileSync(chainsPath, "utf8");
      assert.equal(chainsAfter, chainsBefore, "R7 Item 5: preflight 409 must leave person-chains.json byte-identical");
      assert.ok(!chainsAfter.includes(dG.root), "R7 Item 5: rejected candidate toChain must not be persisted on disk");
    } finally {
      pfDb.close();
      rmSync(pfDir, { recursive: true, force: true });
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#15600: PUT /vault/reset atomically closes cards, queues card_outbox withdrawn outcomes, rolls back on failure, and wakes worker", async () => {
  const ws = "ws_reset_outbox_node";
  const sub = "u_alice";
  const email = "alice@example.com";
  const oldP = makePersonGenesis(sub, 71, 171, 1000);
  const newP = makePersonGenesis(sub, 72, 172, 1100);
  const dir = makeCloudDir(ws, "st-reset-outbox", sub, email, { [oldP.root]: oldP.chain });
  const store = Store.open(":memory:");
  const db = store.db;
  installCardOutbox(db);
  const prior = Promise.withResolvers<void>();
  const worker = new CardOutcomeWorker(
    store,
    prior.promise,
    async (t, target, before) => cardEditPage(db, t, target, before),
    async (t, target, before) => cardMessagePage(db, t, target, before),
  );
  let wakeCalls = 0;
  const origWake = worker.wake.bind(worker);
  worker.wake = () => {
    wakeCalls++;
    origWake();
  };
  const plain = new PlainStore(db);
  const vaults = new VaultStore(db, false);
  const cloud = new Cloud(dir, false);
  const held = makeHeld(vaults);
  const backfill = Promise.withResolvers<void>();
  const secrets = new Secrets({
    db,
    vaults,
    plain,
    cardOutcomes: worker,
    hub: {
      store: {
        getSession: () => ({ archivedAt: null }),
        withdrawCard: store.withdrawCard.bind(store),
        restateCard: store.restateCard.bind(store),
        subscribe: () => {},
      },
      notify: () => {},
    },
    proxy: {},
    data: dir,
    now: () => 2_000_000,
    home: () => ws,
    lock: () => null,
    backfill: { previousGone: backfill.promise },
  } as any);

  try {
    const thread = store.openThread("ember", "CHAT", "vault-reset", null, null).id;
    db.prepare(
      `INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,card)
       VALUES(?,1,'message','card-reset','agent','s1','Use API key',1000,?)`,
    ).run(thread, JSON.stringify({ type: "options", vault: { request: "req_card", reason: "test" } }));
    db.prepare("INSERT INTO vaults (ws, id, seq, body) VALUES (?, 'v_old', 0, ?)").run(
      ws,
      JSON.stringify({ v: 1, ws, id: "v_old", seq: 0, owner: sub, name: "Personal", members: [sub], epoch: 1, sig: { key: oldP.signK.id } }),
    );
    db.prepare(
      "INSERT INTO vault_requests (ws, id, session, status, body, thread, card_ts) VALUES (?, 'req_card', 's1', 'pending', ?, ?, 'card-reset')",
    ).run(
      ws,
      JSON.stringify({ id: "req_card", ws, vault: "v_old", owner: email, session: "s1", status: "pending" }),
      thread,
    );

    const viewer: Viewer = { sub, email, name: "Alice", workspace: ws, role: "owner", device: newP.dev };
    const r1 = signReset(ws, sub, 1, "", oldP.root, newP.root, newP.dev, 2000, newP.signK);
    const deps = {
      db,
      vaults,
      cloud,
      now: () => 2_000_000,
      beginReset: (w: string, s: string, g: number) => secrets.beginReset(w, s, g),
      endReset: (w: string, s: string, g: number) => secrets.endReset(w, s, g),
      applyResetCleanup: (w: string, s: string, e: string, c: any[]) => secrets.applyResetCleanup(w, s, e, c),
    };

    // Atomic rollback when card_outbox insert fails.
    db.exec("CREATE TRIGGER fail_reset_outbox BEFORE INSERT ON card_outbox BEGIN SELECT RAISE(ABORT,'reset_outbox_fail'); END");
    const failRes = handlePutVaultReset(deps, viewer, { reset: r1.rec, toChain: newP.chain }, held);
    assert.equal(failRes.status, 500);
    assert.equal(vaults.resets(ws, sub).length, 0);
    assert.equal(db.prepare("SELECT status FROM vault_requests WHERE ws=? AND id='req_card'").get(ws)?.status, "pending");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM closed_cards WHERE thread=?").get(thread)?.n, 0);
    assert.equal(cardOutcomeHeads(db, "0").length, 0);
    assert.equal(wakeCalls, 0);
    db.exec("DROP TRIGGER fail_reset_outbox");

    // Happy path: commits reset, closes card, queues withdrawn outcome, and wakes CardOutcomeWorker.
    const okRes = handlePutVaultReset(deps, viewer, { reset: r1.rec, toChain: newP.chain }, held);
    assert.equal(okRes.status, 200);
    assert.equal(wakeCalls, 1);
    assert.deepEqual(okRes.body.cancelled, ["req_card"]);
    assert.equal(db.prepare("SELECT status FROM vault_requests WHERE ws=? AND id='req_card'").get(ws)?.status, "withdrawn");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM closed_cards WHERE thread=? AND n=1").get(thread)?.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread=? AND n>1").get(thread)?.n, 0);
    const heads = cardOutcomeHeads(db, "0");
    assert.equal(heads.length, 1);
    assert.equal(heads[0]?.thread, thread);
    assert.equal(heads[0]?.ts, "card-reset");
    assert.equal(heads[0]?.field, "vault");
    assert.equal(heads[0]?.close, true);
    assert.deepEqual(heads[0]?.outcome, { status: "withdrawn" });

    // Once handover completes, CardOutcomeWorker drains the queued outcome and restates the card.
    const drained = Promise.withResolvers<void>();
    const off = store.subscribe((c) => {
      if (c.type === "thread" && c.id === thread && c.entries.length > 0) drained.resolve();
    });
    try {
      prior.resolve();
      await drained.promise;
    } finally {
      off();
    }
    assert.equal(cardOutcomeHeads(db, "0").length, 0);
    const last = db.prepare("SELECT card FROM entries WHERE thread=? ORDER BY n DESC LIMIT 1").get(thread) as { card: string };
    assert.deepEqual(JSON.parse(last.card).vault.outcome, { status: "withdrawn" });
  } finally {
    prior.resolve();
    await worker.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

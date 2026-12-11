// Deterministic station boundary tests for 1Password-style vault hardening (Opus P0-2 + Astra #1 & #2):
// - Rejects far-future `BoxCert.at` (> 300s clock skew) on `PUT /vault/boxes`
// - Maps `"lock is retired"` under personal lock to `station.refused.vault.personalLockRetired`
// - Verifies unauthenticated foreign-root `PUT /vault/boxes` cannot hijack pending `vault_requests`
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, type LockState, entryHash, signedBytes as lockBytes } from "../../shared/lock.ts";
import { routes as vaultRoutes } from "../src/api/routes/vault.ts";
import { personalVaultLock } from "../src/cloud/vault-lock.ts";
import { type Sig, TAG, certOk, newBoxPair, signedBytes } from "../src/vault/crypto.ts";
import { vaultRefusalCode } from "../src/vault/refusal-codes.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";

const WS = "ws-1";

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
const signed = <T extends Record<string, unknown>>(o: T, tag: string, key: Key): T & { sig: Sig } => ({
  ...o,
  sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) },
});

test("vaultRefusalCode maps 'lock is retired' and 'this personal lock has been retired' under personal lock to station.refused.vault.personalLockRetired", () => {
  assert.deepEqual(
    vaultRefusalCode("vault_invalid", "lock is retired", { personal: true }),
    { key: "station.refused.vault.personalLockRetired" },
  );
  assert.deepEqual(
    vaultRefusalCode("vault_invalid", "this personal lock has been retired", { personal: true }),
    { key: "station.refused.vault.personalLockRetired" },
  );
  assert.equal(vaultRefusalCode("vault_invalid", "lock is retired", { personal: false }), undefined);
});

test("PUT /vault/boxes rejects far-future BoxCert.at past 300s skew and accepts in-skew timestamp", async () => {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const dev = ed();
  const signer = ed();
  const box = newBoxPair();

  const nowSec = 1_700_000_000;
  const gBase = {
    v: 1 as const,
    ws: "person:alice",
    seq: 0,
    prev: null,
    at: nowSec - 10,
    kind: "genesis",
    body: { sub: "alice", device: { key: dev.id, id: dev.hex, label: "Mac", sign_key: signer.id } },
  } as Omit<Entry, "sig">;
  const g = { ...gBase, sig: { key: dev.id, alg: "Ed25519" as const, sig: dev.sign(lockBytes(entryHash(gBase as Entry))) } } as Entry;
  const chains = [[entryHash(g), [g]] as [string, unknown[]]];
  const sources = {
    chains: { version: () => 1, every: () => chains },
    members: { version: () => 1, members: () => new Map([["alice", "alice@example.com"]]) },
  };
  const owner = {};
  const lock = (): LockState =>
    personalVaultLock(owner, WS, sources, {
      version: () => vaults.version(),
      vaults: (w) => vaults.vaults(w),
      boxes: (w) => vaults.boxes(w),
      certOk: (l, c) => certOk(l, c) === null,
    });

  const put = vaultRoutes({ vaults, lock, now: () => nowSec * 1000 })
    .find((x) => x.method === "PUT" && x.pattern.test("/vault/boxes"))!;
  const viewer = { sub: "alice", workspace: WS, email: "alice@example.com", name: "Alice", role: "member", device: dev.hex };

  // Far-future timestamp (+301s) MUST be refused 400
  const futureCert = signed({ v: 1 as const, ws: WS, device: dev.hex, box: box.pub, at: nowSec + 301 }, TAG.box, signer);
  const rFuture = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(futureCert)), viewer, lang: "en" } as never, []);
  assert.equal(rFuture.status, 400);
  assert.ok(rFuture.body.toString().includes("too far in the future"));

  // In-skew timestamp (+120s) MUST be accepted 200
  const okCert = signed({ v: 1 as const, ws: WS, device: dev.hex, box: box.pub, at: nowSec + 120 }, TAG.box, signer);
  const rOk = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(okCert)), viewer, lang: "en" } as never, []);
  assert.equal(rOk.status, 200);
});

test("unauthenticated foreign-root PUT /vault/boxes cannot hijack pending #unsaved vault_requests (P0-5 #5)", async () => {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const aliceDev = ed();
  const aliceSigner = ed();
  const aliceBox = newBoxPair();
  const attackerDev = ed();
  const attackerSigner = ed();
  const attackerBox = newBoxPair();

  const nowSec = 1_700_000_000;
  const gBase = {
    v: 1 as const,
    ws: "person:alice",
    seq: 0,
    prev: null,
    at: nowSec - 10,
    kind: "genesis",
    body: { sub: "alice", device: { key: aliceDev.id, id: aliceDev.hex, label: "Alice Mac", sign_key: aliceSigner.id } },
  } as Omit<Entry, "sig">;
  const g = { ...gBase, sig: { key: aliceDev.id, alg: "Ed25519" as const, sig: aliceDev.sign(lockBytes(entryHash(gBase as Entry))) } } as Entry;
  const chains = [[entryHash(g), [g]] as [string, unknown[]]];
  const sources = {
    chains: { version: () => 1, every: () => chains },
    members: { version: () => 1, members: () => new Map([["alice", "alice@example.com"]]) },
  };
  const owner = {};
  const lock = (): LockState =>
    personalVaultLock(owner, WS, sources, {
      version: () => vaults.version(),
      vaults: (w) => vaults.vaults(w),
      boxes: (w) => vaults.boxes(w),
      certOk: (l, c) => certOk(l, c) === null,
    });

  const secrets = new Secrets({
    db,
    vaults,
    data: ".",
    now: () => nowSec * 1000,
    home: () => WS,
    lock: () => lock(),
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never,
    plain: {} as never,
  });
  try {
    // Seed a pending `#unsaved` save request in `vault_requests` for Alice (fields live in memory `#unsaved`).
    const saveReq = {
      id: "req-unsaved-1",
      ws: WS,
      vault: "",
      item: "",
      session: "s-1",
      chat: "",
      mode: "env",
      reason: "save",
      box: "",
      owner: "alice@example.com",
      status: "pending",
      save: { name: "Stripe Key", kind: "token", about: "prod" },
      at: nowSec,
    };
    db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, ?, ?, ?, ?)")
      .run(WS, saveReq.id, saveReq.session, saveReq.status, JSON.stringify(saveReq));
    secrets.carry({
      keeper: { boxes: [], held: [], pool: [] },
      unsaved: [["req-unsaved-1", { value: "sk_live_super_secret_000" }, [{ ws: WS, owner: "alice@example.com" }]]],
    });

    const put = vaultRoutes({ vaults, lock, now: () => nowSec * 1000, boxed: (l, c) => secrets.boxed(l, c) })
      .find((x) => x.method === "PUT" && x.pattern.test("/vault/boxes"))!;

    // Attacker on an unapproved foreign root attempts PUT /vault/boxes -> MUST be refused 400 and NEVER receive sealed secret
    const attackerViewer = { sub: "alice", workspace: WS, email: "alice@example.com", name: "Alice", role: "member", device: attackerDev.hex };
    const attackerCert = signed({ v: 1 as const, ws: WS, device: attackerDev.hex, box: attackerBox.pub, at: nowSec }, TAG.box, attackerSigner);
    const rAttacker = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(attackerCert)), viewer: attackerViewer, lang: "en" } as never, []);
    assert.equal(rAttacker.status, 400, "foreign-root PUT /vault/boxes must be rejected");
    const reqAfterAttack = secrets.pending(WS, lock(), { sub: "alice", email: "alice@example.com" }).find((r) => r.id === "req-unsaved-1");
    assert.equal(reqAfterAttack?.sealed?.some((s) => s.box === attackerBox.pub) ?? false, false, "pending #unsaved secret MUST NOT be sealed to foreign-root attacker");

    // Genuine Alice device on authorized root A publishes BoxCert -> accepted 200 and receives sealed pending secret
    const aliceViewer = { sub: "alice", workspace: WS, email: "alice@example.com", name: "Alice", role: "member", device: aliceDev.hex };
    const aliceCert = signed({ v: 1 as const, ws: WS, device: aliceDev.hex, box: aliceBox.pub, at: nowSec }, TAG.box, aliceSigner);
    const rAlice = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(aliceCert)), viewer: aliceViewer, lang: "en" } as never, []);
    assert.equal(rAlice.status, 200, "authorized Alice PUT /vault/boxes must succeed");
    const reqAfterAlice = secrets.pending(WS, lock(), { sub: "alice", email: "alice@example.com" }).find((r) => r.id === "req-unsaved-1");
    assert.equal(reqAfterAlice?.sealed?.some((s) => s.box === aliceBox.pub), true, "authorized Alice device receives sealed #unsaved secret");
    assert.equal(reqAfterAlice?.sealed?.some((s) => s.box === attackerBox.pub), false, "attacker still has no sealed copy");
  } finally {
    secrets.close();
  }
});

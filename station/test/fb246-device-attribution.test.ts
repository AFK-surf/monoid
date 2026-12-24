// FB-246 PR 1: exact (sub, device, sign_key) attribution when two devices of the same account share a sign_key.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, type LockState, endpointBytes, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import { type BrowseAnswer, type BoxCert, type Deny, type Grant, type Item, type Listing, type Request as VaultRequest, type Sig, type Vault, TAG, encryptWith, grantContext, itemContext, keyContext, newBoxPair, seal, signedBytes } from "../src/vault/crypto.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { routes as vaultRequestsRoutes } from "../src/api/routes/vault-requests.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";
import { wall } from "../src/ops/fibers.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const STATION = "st-here";
const VAULT = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const ITEM2 = "i_01HZZZZZZZZZZZZZZZZZZZZZZY";
const ITEM3 = "i_01HZZZZZZZZZZZZZZZZZZZZZZX";
const TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);
const signed = <T extends Record<string, unknown>>(o: T, tag: string, key: Key): T & { sig: Sig } => ({
  ...o,
  sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) },
});

function harness() {
  const nowSec = Math.floor(wall.now() / 1000);
  const sharedSigner = ed();
  const baseA = ed();
  const baseB = ed();
  const endpointB = ed();
  const body = {
    owner: "alice",
    origins: ["https://app.still.fail"],
    rp_id: "app.still.fail",
    cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "alice@example.com", role: "owner" }],
    devices: [
      { id: baseA.hex, sub: "alice", kind: "app", label: "OldApp", sign_key: sharedSigner.id },
      { id: baseB.hex, sub: "alice", kind: "app", label: "NewApp", sign_key: sharedSigner.id },
    ],
    passkeys: [],
    stations: [],
    gateways: [],
  };
  const e = { v: 1, ws: WS, seq: 0, prev: null, at: nowSec - 60, kind: "genesis", body } as Omit<Entry, "sig">;
  let lock: LockState = genesis({ ...e, sig: { key: sharedSigner.id, alg: "Ed25519", sig: sharedSigner.sign(lockBytes(entryHash(e as Entry))) } });
  const cert: BoxCert = signed({ v: 1 as const, ws: WS, device: baseA.hex, box: newBoxPair().pub, at: nowSec - 60 }, TAG.box, sharedSigner);
  const vault: Vault = signed(
    {
      v: 1 as const,
      ws: WS,
      id: VAULT,
      seq: 0,
      owner: "alice",
      name: "Personal",
      members: ["alice"],
      epoch: 0,
      keys: [{ cert, wrapped: seal(cert.box, fill(4), keyContext(WS, VAULT, 0)) }],
      at: nowSec - 60,
    },
    TAG.vault,
    sharedSigner,
  );
  const listing: Listing = { name: "API Token", kind: "token", modes: ["proxy", "env"], hosts: ["api.example.com"], env: "API_TOKEN", mine: true };
  const listing2: Listing = { name: "API Token 2", kind: "token", modes: ["proxy", "env"], hosts: ["api.example.com"], env: "API_TOKEN_2" };
  const listing3: Listing = { name: "API Token 3", kind: "token", modes: ["proxy", "env"], hosts: ["api.example.com"], env: "API_TOKEN_3" };
  const secret = { kind: "token", name: "API Token", fields: { value: TOKEN }, domains: [], notes: "" };
  const mkItem = (id: string, l: Listing): Item => signed(
    {
      v: 1 as const,
      ws: WS,
      vault: VAULT,
      id,
      version: 0,
      epoch: 0,
      ct: encryptWith(fill(4), Buffer.from(JSON.stringify({ ...secret, name: l.name })), itemContext(WS, VAULT, id, 0, 0), fill(5, 12)),
      listing: l,
      at: nowSec - 60,
    },
    TAG.item,
    sharedSigner,
  );

  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  vaults.putVault(vault);
  vaults.putItem(mkItem(ITEM, listing));
  vaults.putItem(mkItem(ITEM2, listing2));
  vaults.putItem(mkItem(ITEM3, listing3));

  const chats = new Map<string, { starter: string }>();
  const threadOf = (k: string) => ({ connect: "c", thread: { id: [...chats.keys()].indexOf(k) + 1, channel: `CH-${k}`, threadTs: "1.0", surface: STILLFAIL_SURFACE } });
  let ts = 0;
  const store = {
    getSession: (k: string) => (chats.has(k) ? { key: k, ws: null, workspace: "/tmp", archivedAt: null } : null),
    starter: (k: string) => chats.get(k)?.starter ?? null,
    participants: (k: string) => new Map(chats.has(k) ? [[k, [chats.get(k)!.starter]]] : []),
    openerOf: () => null,
    agentAuthors: () => [],
    movedHere: () => false,
    ledChildren: () => [],
    latestThread: (k: string) => (chats.has(k) ? threadOf(k) : null),
    sessionThreadById: (k: string) => threadOf(k),
    withdrawCard: () => true,
    restateCard: () => true,
    insertMessage: () => [1],
    pendingCardHeader: () => null,
    subscribe: () => () => {},
  };
  const chat = () => ({ post: async () => String(++ts) });
  const hub = { store, chat, shared: () => {}, notify: () => {}, deps: { store, chat } };
  const dir = mkdtempSync(join(tmpdir(), "fb246-vault-"));

  const secrets = new Secrets({
    db,
    vaults,
    plain,
    home: () => WS,
    hub: hub as never,
    data: dir,
    lock: () => lock,
    now: () => nowSec * 1000,
    station: () => STATION,
    peer: (g) => ({ id: "st-other", name: g }),
    ask: async () => ({ timeouts: true }),
    browsers: {
      cookies: async () => "[]",
      signIn: async () => {},
      extendSignIn: () => {},
      revokeSignIn: async () => {},
    },
  });

  const routes = vaultRequestsRoutes({ secrets, plain, lock: () => lock });
  const callRoute = async (method: string, path: string, viewer: Record<string, unknown>, payload: unknown) => {
    const r = routes.find((rt) => rt.method === method && rt.pattern.test(path));
    assert.ok(r, `route ${method} ${path}`);
    const ans = await r.handle({
      method,
      path,
      url: new URL(`http://station.local${path}`),
      body: Buffer.from(JSON.stringify(payload)),
      viewer: { sub: "alice", email: "alice@example.com", name: "Alice", role: "owner", workspace: WS, ...viewer },
      signal: new AbortController().signal,
    } as never, []);
    return { status: ans.status, body: Buffer.isBuffer(ans.body) ? ans.body.toString("utf8") : "" };
  };
  chats.set("s1", { starter: "alice@example.com" });
  const allPending = (session: string): VaultRequest[] =>
    secrets.pending(WS, lock, { sub: "alice", email: "alice@example.com" }).filter((r) => r.session === session);
  const pendingByItem = (session: string, itemId: string): VaultRequest => {
    const hits = allPending(session).filter((r) => r.item === itemId && !r.save && r.browse === undefined);
    assert.equal(hits.length, 1, `expected unique pending request for item ${itemId}, got ${hits.length}`);
    return hits[0]!;
  };
  const pendingBrowse = (session: string): VaultRequest => {
    const hits = allPending(session).filter((r) => r.browse !== undefined);
    assert.equal(hits.length, 1, `expected unique pending browse request, got ${hits.length}`);
    return hits[0]!;
  };
  const pendingSave = (session: string, name: string): VaultRequest => {
    const hits = allPending(session).filter((r) => r.save?.name === name);
    assert.equal(hits.length, 1, `expected unique pending save request for ${name}, got ${hits.length}`);
    return hits[0]!;
  };
  const statusOf = (id: string): string => {
    const row = db.prepare("SELECT status FROM vault_requests WHERE ws = ? AND id = ?").get(WS, id) as { status: string } | undefined;
    return row?.status ?? "";
  };

  return {
    nowSec,
    sharedSigner,
    baseA,
    baseB,
    endpointB,
    vaults,
    mkItem,
    secret,
    secrets,
    allPending,
    pendingByItem,
    pendingBrowse,
    pendingSave,
    statusOf,
    callRoute,
    getLock: () => lock,
    setLock: (next: LockState) => { lock = next; },
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeGrant(ws: string, req: VaultRequest, at: number, key: Key, extra: Record<string, unknown> = {}): Grant {
  const g: Record<string, unknown> = {
    v: 1,
    ws,
    request: req.id,
    vault: req.vault,
    item: req.item,
    mode: req.mode === "browse" ? "proxy" : req.mode,
    hosts: req.hosts ?? ["api.example.com"],
    scope: "chat",
    exp: at + 3600,
    timeout: { kind: "idle", seconds: 3600 },
    mine: true,
    secret: seal(req.box, Buffer.from(JSON.stringify({ kind: "token", name: "API Token", fields: { value: TOKEN } })), grantContext(ws, req.id)),
    at,
    ...extra,
  };
  for (const k of Object.keys(g)) if (g[k] === undefined) delete g[k];
  return signed(g, TAG.grant, key) as unknown as Grant;
}

test("FB-246 A & C: device B sharing sign_key with A is attributed for normal, pool, cross-ws, and save grants via direct device or lockDevice proof", async () => {
  const h = harness();
  try {
    // 1. Normal + mine pool grant via endpointB + lockDevice proof for baseB (Scenario C).
    assert.match(await h.secrets.ask("s1", { item: "API Token", mode: "proxy", reason: "test" }), /^Asked for/);
    const r = h.pendingByItem("s1", ITEM);
    const proofB = { base: h.baseB.hex, proof: h.baseB.sign(endpointBytes(WS, h.endpointB.hex)) };
    const grant = makeGrant(WS, r, h.nowSec, h.sharedSigner);
    const res = await h.callRoute("POST", "/vault/grants", { device: h.endpointB.hex, lockDevice: proofB }, grant);
    assert.equal(res.status, 200, res.body);

    const grantsBefore = await h.secrets.grantsFor(WS, h.getLock(), { sub: "alice", email: "alice@example.com" });
    assert.equal(grantsBefore.find((g) => g.id === r.id && !g.isPool)?.signerDevice, h.baseB.hex);
    assert.equal(grantsBefore.find((g) => g.id === r.id && g.isPool)?.signerDevice, h.baseB.hex);

    // 2. Cross-workspace grant attributed to baseB.
    assert.match(await h.secrets.browse("s1", { reason: "list" }), /Asked/);
    const browseReq = h.pendingBrowse("s1");
    const browseAns = signed(
      {
        v: 1 as const,
        ws: WS,
        request: browseReq.id,
        items: [{
          sourceWs: "ws_home",
          sourceWsName: "Home",
          vault: "v_home",
          vaultName: "Home Personal",
          item: "i_home",
          listing: { name: "Home GH", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] },
        }],
        at: h.nowSec,
      },
      TAG.browse,
      h.sharedSigner,
    ) as unknown as BrowseAnswer;
    const bRes = await h.callRoute("POST", "/vault/browses", { device: h.baseB.hex }, browseAns);
    assert.equal(bRes.status, 200, bRes.body);
    assert.match(await h.secrets.ask("s1", { item: "Home GH", mode: "proxy", reason: "cross" }), /^Asked for/);
    const crossReq = h.pendingByItem("s1", "i_home");
    const crossGrant = makeGrant(WS, crossReq, h.nowSec, h.sharedSigner, {
      sourceWs: "ws_home",
      vault: "v_home",
      item: "i_home",
      hosts: ["api.example.com"],
      mine: undefined,
    });
    const cRes = await h.callRoute("POST", "/vault/grants", { device: h.baseB.hex }, crossGrant);
    assert.equal(cRes.status, 200, cRes.body);

    // 3. POST /vault/saves with attached grant attributed to baseB.
    assert.match(await h.secrets.save("s1", { name: "Saved GH", kind: "token", reason: "keep", value: TOKEN } as never), /Asked/);
    const saveReq = h.pendingSave("s1", "Saved GH");
    const saveListing: Listing = { name: "Saved GH", kind: "token", modes: ["env"], hosts: [] };
    h.vaults.putItem(h.mkItem(saveReq.item, saveListing));
    const saveGrant = makeGrant(WS, saveReq, h.nowSec, h.sharedSigner, {
      vault: VAULT,
      item: saveReq.item,
      mode: "env",
      hosts: [],
      mine: undefined,
      secret: seal(saveReq.box, Buffer.from(JSON.stringify({ kind: "token", name: "Saved GH", fields: { value: TOKEN } })), grantContext(WS, saveReq.id)),
    });
    const sRes = await h.callRoute("POST", "/vault/saves", { device: h.baseB.hex }, { request: saveReq.id, vault: VAULT, grant: saveGrant });
    assert.equal(sRes.status, 200, sRes.body);

    // Remove old device A; B's normal, mine-pool, cross-ws, and save grants must all remain active with signerDevice === baseB.
    const nextDevices = new Map(h.getLock().devices);
    nextDevices.delete(h.baseA.hex);
    h.setLock({ ...h.getLock(), devices: nextDevices });
    const grants = await h.secrets.grantsFor(WS, h.getLock(), { sub: "alice", email: "alice@example.com" });
    assert.equal(grants.find((g) => g.id === r.id && !g.isPool)?.signerDevice, h.baseB.hex);
    assert.equal(grants.find((g) => g.id === r.id && g.isPool)?.signerDevice, h.baseB.hex);
    assert.equal(grants.find((g) => g.id === crossReq.id)?.signerDevice, h.baseB.hex);
    assert.equal(grants.find((g) => g.id === saveReq.id)?.signerDevice, h.baseB.hex);
  } finally {
    h.close();
  }
});

test("FB-246 B: removed device B sharing sign_key with A is rejected on grants, revoke, amend, browse, and deny (with 1:1 personal lock parity)", async () => {
  const h = harness();
  try {
    assert.match(await h.secrets.ask("s1", { item: "API Token", mode: "proxy", reason: "active" }), /^Asked for/);
    const req = h.pendingByItem("s1", ITEM);
    const grant = makeGrant(WS, req, h.nowSec, h.sharedSigner);
    const okRes = await h.callRoute("POST", "/vault/grants", { device: h.baseB.hex }, grant);
    assert.equal(okRes.status, 200, okRes.body);

    assert.match(await h.secrets.ask("s1", { item: "API Token 2", mode: "proxy", reason: "pending" }), /^Asked for/);
    const pendingGrantReq = h.pendingByItem("s1", ITEM2);
    assert.match(await h.secrets.browse("s1", { reason: "list" }), /Asked/);
    const browseReq = h.pendingBrowse("s1");
    assert.match(await h.secrets.ask("s1", { item: "API Token 3", mode: "proxy", reason: "deny" }), /^Asked for/);
    const denyReq = h.pendingByItem("s1", ITEM3);
    assert.equal(new Set([pendingGrantReq.id, browseReq.id, denyReq.id]).size, 3, "request IDs must be distinct");

    // Remove device B while device A still holds the exact same sign_key.
    const nextDevices = new Map(h.getLock().devices);
    nextDevices.delete(h.baseB.hex);
    h.setLock({ ...h.getLock(), devices: nextDevices });

    // Active grant approved by B is gone once B is removed.
    const grantsAfter = await h.secrets.grantsFor(WS, h.getLock(), { sub: "alice", email: "alice@example.com" });
    assert.equal(grantsAfter.filter((g) => g.id === req.id).length, 0, "B's grants must be invalidated when B is removed");

    // POST /vault/grants rejected; request stays pending.
    const g2 = makeGrant(WS, pendingGrantReq, h.nowSec, h.sharedSigner, { mine: undefined });
    const gRes = await h.callRoute("POST", "/vault/grants", { device: h.baseB.hex }, g2);
    assert.equal(gRes.status, 409, gRes.body);
    assert.match(gRes.body, /vault member's device in the lock/);
    assert.equal(h.statusOf(pendingGrantReq.id), "pending");

    // POST /vault/grants/revoke rejected.
    const revoke = signed({ v: 1 as const, ws: WS, station: STATION, request: req.id, kind: "grant", at: h.nowSec }, TAG.grantRevoke, h.sharedSigner);
    const rRes = await h.callRoute("POST", "/vault/grants/revoke", { device: h.baseB.hex }, revoke);
    assert.equal(rRes.status, 403, rRes.body);
    assert.match(rRes.body, /one of your own devices/);

    // POST /vault/grants/amend rejected.
    const amend = signed({ v: 1 as const, ws: WS, station: STATION, request: req.id, kind: "grant", scope: "hour", exp: h.nowSec + 900, timeout: { kind: "idle", seconds: 900 }, at: h.nowSec }, TAG.grantAmend, h.sharedSigner);
    const aRes = await h.callRoute("POST", "/vault/grants/amend", { device: h.baseB.hex }, amend);
    assert.equal(aRes.status, 403, aRes.body);
    assert.match(aRes.body, /one of your own devices/);

    // POST /vault/browses rejected; request stays pending.
    const browseAns = signed(
      {
        v: 1 as const,
        ws: WS,
        request: browseReq.id,
        items: [{ sourceWs: "ws_other", sourceWsName: "Other", vault: "v_p", vaultName: "Personal", item: "i_1", listing: { name: "GH", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] } }],
        at: h.nowSec,
      },
      TAG.browse,
      h.sharedSigner,
    ) as unknown as BrowseAnswer;
    const bRes = await h.callRoute("POST", "/vault/browses", { device: h.baseB.hex }, browseAns);
    assert.equal(bRes.status, 409, bRes.body);
    assert.match(bRes.body, /owner's device in the lock/);
    assert.equal(h.statusOf(browseReq.id), "pending");

    // POST /vault/denials rejected under workspace lock; request stays pending.
    const deny = signed({ v: 1 as const, ws: WS, request: denyReq.id, at: h.nowSec }, TAG.deny, h.sharedSigner) as unknown as Deny;
    const dRes = await h.callRoute("POST", "/vault/denials", { device: h.baseB.hex }, deny);
    assert.equal(dRes.status, 409, dRes.body);
    assert.match(dRes.body, /vault member's device in the lock/);
    assert.equal(h.statusOf(denyReq.id), "pending");

    // Personal lock 1:1 with Pion: A remains in lock. B reusing A's key is rejected for both browse and use denials,
    // while B signing with a fresh unknown key (not in signersOf) is allowed for both.
    const personalLock: LockState = { ...h.getLock(), genesis: "" };
    h.setLock(personalLock);
    const dBrowseReused = signed({ v: 1 as const, ws: WS, request: browseReq.id, at: h.nowSec }, TAG.deny, h.sharedSigner) as unknown as Deny;
    const pRes = await h.callRoute("POST", "/vault/denials", { device: h.baseB.hex }, dBrowseReused);
    assert.equal(pRes.status, 409, pRes.body);
    assert.match(pRes.body, /one of their devices in the lock/);
    assert.equal(h.statusOf(browseReq.id), "pending");

    const unknownKey = ed();
    const dBrowseOk = signed({ v: 1 as const, ws: WS, request: browseReq.id, at: h.nowSec }, TAG.deny, unknownKey) as unknown as Deny;
    const okBrowseDeny = await h.callRoute("POST", "/vault/denials", { device: h.baseB.hex }, dBrowseOk);
    assert.equal(okBrowseDeny.status, 200, okBrowseDeny.body);
    assert.equal(h.statusOf(browseReq.id), "denied");

    const dUseReused = signed({ v: 1 as const, ws: WS, request: denyReq.id, at: h.nowSec }, TAG.deny, h.sharedSigner) as unknown as Deny;
    const uBad = await h.callRoute("POST", "/vault/denials", { device: h.baseB.hex }, dUseReused);
    assert.equal(uBad.status, 409, uBad.body);
    assert.match(uBad.body, /vault member's device in the lock/);
    assert.equal(h.statusOf(denyReq.id), "pending");

    const dUseOk = signed({ v: 1 as const, ws: WS, request: denyReq.id, at: h.nowSec }, TAG.deny, unknownKey) as unknown as Deny;
    const uOk = await h.callRoute("POST", "/vault/denials", { device: h.baseB.hex }, dUseOk);
    assert.equal(uOk.status, 200, uOk.body);
    assert.equal(h.statusOf(denyReq.id), "denied");
  } finally {
    h.close();
  }
});

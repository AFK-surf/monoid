import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, admit, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import type { Request } from "../src/api/request.ts";
import { routes } from "../src/api/routes/vault.ts";
import { Browsers } from "../src/browser/browsers.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import { FarviewTabs, chatDir, farviewConfig } from "../src/browser/farview.ts";
import { Authenticators } from "../src/browser/passkeys.ts";
import { stateOf } from "../src/browser/signins.ts";
import { boxPublic, certOk, grantContext, seal, signedBytes, TAG, type BoxCert, type Grant, type Item, type Request as VaultRequest, type Vault } from "../src/vault/crypto.ts";
import { browserSignIns } from "../src/vault/module.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { vaultWriteGate } from "../src/vault/write-gate.ts";

function fixture() {
  const v = JSON.parse(readFileSync(new URL("./fixtures/vault-vectors.json", import.meta.url), "utf8")) as {
    ws: string; signer: { key: string; seed: string }; device: { id: string }; cert: BoxCert;
  };
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(v.signer.seed, "hex")]), format: "der", type: "pkcs8" });
  const body = { owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "a@x", role: "owner" }],
    devices: [{ id: v.device.id, sub: "alice", kind: "app", label: "alice", sign_key: v.signer.key }], passkeys: [], stations: [], gateways: [] };
  const unsigned = { v: 1, ws: v.ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const state = genesis({ ...unsigned, sig: { key: v.signer.key, alg: "Ed25519", sig: sign(null, lockBytes(entryHash(unsigned as Entry)), key).toString("hex") } });
  assert.equal(admit(state, { sub: "alice", endpoint: v.device.id }, 0).device.id, v.device.id);
  const makeCert = (at: number, keyByte: number): BoxCert => {
    const { sig: _, ...base } = v.cert;
    const next = { ...base, at, box: boxPublic(new Uint8Array(32).fill(keyByte)) };
    return { ...next, sig: { key: v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(next, TAG.box), key).toString("hex") } };
  };
  const dir = mkdtempSync(join(process.cwd(), "vault-box-version-"));
  const db = new DatabaseSync(join(dir, "data.sqlite")), other = new DatabaseSync(join(dir, "data.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  const vaults = new VaultStore(db), fromOther = new VaultStore(other);
  const request = (cert: BoxCert): Request => ({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(cert)),
    viewer: { sub: "alice", workspace: v.ws, email: "a@x", name: "Alice", role: "owner", device: v.device.id }, lang: "en" });
  let oldClosed = false;
  const closeOther = () => { if (!oldClosed) { other.close(); oldClosed = true; } };
  const close = () => { closeOther(); db.close(); rmSync(dir, { recursive: true, force: true }); };
  return { v, key, db, other, state, makeCert, vaults, fromOther, request, closeOther, close };
}

test("an older certificate validated before a newer one does not replace it", async () => {
  const f = fixture();
  try {
    const stale = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    assert.equal(certOk(f.state, stale), null);
    assert.equal(certOk(f.state, newer), null);
    f.vaults.putBox(f.v.cert);
    let raced = false;
    const interleaved = new Proxy(f.vaults, { get(target, property) {
      if (property === "putBoxIf") return (cert: BoxCert, previous: string | null) => {
        if (!raced) { raced = true; f.fromOther.putBox(newer); }
        return target.putBoxIf(cert, previous);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const boxed: BoxCert[] = [];
    const route = routes({ vaults: interleaved, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const answer = await route.handle(f.request(stale), []);
    assert.equal(raced, true);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), newer);
    assert.deepEqual(JSON.parse((answer.body as Buffer).toString()).box, newer);
    assert.deepEqual(boxed, [newer], "only the certificate actually held can be reboxed");
  } finally { f.close(); }
});

test("a newer certificate is retried if another connection writes an older one", async () => {
  const f = fixture();
  try {
    const newer = f.makeCert(1200, 5), other = f.makeCert(1100, 4);
    const boxed: BoxCert[] = [];
    let raced = false;
    const interleaved = new Proxy(f.vaults, { get(target, property) {
      if (property === "putBoxIf") return (cert: BoxCert, previous: string | null) => {
        if (!raced) { raced = true; f.fromOther.putBox(other); }
        return target.putBoxIf(cert, previous);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const put = routes({ vaults: interleaved, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const answer = await put.handle(f.request(newer), []);
    assert.equal(raced, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), newer);
    assert.deepEqual(boxed, [newer]);
  } finally { f.close(); }
});

test("certificates with the same timestamp keep the existing last-write behavior", async () => {
  const f = fixture();
  try {
    const one = f.makeCert(1200, 4), other = f.makeCert(1200, 5);
    f.vaults.putBox(one);
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    assert.equal((await put.handle(f.request(other), [])).status, 200);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), other);
    assert.deepEqual(boxed, [other]);
  } finally { f.close(); }
});

test("a certificate waits for old prepared writes, then checks the last one", async () => {
  const f = fixture();
  const previous = Promise.withResolvers<void>();
  const gate = vaultWriteGate(previous.promise);
  try {
    const stale = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    f.vaults.putBox(f.v.cert);
    const old = f.other.prepare("INSERT INTO vault_boxes (ws, device, body) VALUES (?, ?, ?) ON CONFLICT (ws, device) DO UPDATE SET body = excluded.body");
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, beforeWrite: () => gate.wait(), boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    let answered = false;
    const pending = put.handle(f.request(stale), []).then((answer) => { answered = true; return answer; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(answered, false);
    old.run(newer.ws, newer.device, JSON.stringify(newer));
    f.closeOther(); previous.resolve();
    const answer = await pending;
    assert.deepEqual(JSON.parse((answer.body as Buffer).toString()).box, newer);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), newer);
    assert.deepEqual(boxed, [newer]);
  } finally { gate.close(); f.close(); }
});

test("a failed certificate write sends no reboxing notification", async () => {
  const f = fixture();
  try {
    f.db.exec("CREATE TRIGGER reject_box BEFORE INSERT ON vault_boxes BEGIN SELECT RAISE(ABORT, 'box write failed'); END");
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    await assert.rejects(put.handle(f.request(f.makeCert(1100, 4)), []), /box write failed/);
    assert.equal(f.vaults.box(f.v.ws, f.v.device.id), null);
    assert.deepEqual(boxed, []);
  } finally { f.close(); }
});

test("a reboxing conflict asks the device to retry and can finish with a newer certificate", async () => {
  const f = fixture();
  try {
    const first = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, boxed: (_lock, cert) => {
      boxed.push(cert);
      return boxed.length > 1;
    } }).find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    assert.equal((await put.handle(f.request(first), [])).status, 503);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), first);
    f.fromOther.putBox(newer);
    const retried = await put.handle(f.request(first), []);
    assert.equal(retried.status, 200);
    assert.deepEqual(JSON.parse((retried.body as Buffer).toString()).box, newer);
    assert.deepEqual(boxed, [first, newer]);
  } finally { f.close(); }
});

test("a stale CAS write does not clobber a newer legacy vault_boxes row written during rolling handover", async () => {
  const f = fixture();
  try {
    const stale = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    f.vaults.putBox(f.v.cert);
    let raced = false;
    const oldWrite = f.other.prepare("INSERT INTO vault_boxes (ws, device, body) VALUES (?, ?, ?) ON CONFLICT (ws, device) DO UPDATE SET body = excluded.body");
    const interleaved = new Proxy(f.vaults, { get(target, property) {
      if (property === "putBoxIf") return (cert: BoxCert, previous: string | null) => {
        if (!raced) {
          raced = true;
          // Simulate an older station writing only to legacy `vault_boxes` after our snapshot read.
          oldWrite.run(newer.ws, newer.device, JSON.stringify(newer));
        }
        return target.putBoxIf(cert, previous);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: interleaved, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const answer = await put.handle(f.request(stale), []);
    assert.equal(raced, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id, f.v.signer.key), newer);
    assert.deepEqual(JSON.parse((answer.body as Buffer).toString()).box, newer);
    assert.deepEqual(boxed, [newer]);
  } finally { f.close(); }
});

test("R7 P1-2: same-at legacy vault_boxes overwrite wins consistently across boxSnapshot, signer snapshot, and boxesFor", () => {
  const f = fixture();
  try {
    const first = f.makeCert(1500, 11);
    const second = f.makeCert(1500, 12);
    f.vaults.putBox(first);
    // Older station writes a different box at the exact same `at` ONLY to legacy `vault_boxes`.
    f.other.prepare("INSERT INTO vault_boxes (ws, device, body) VALUES (?, ?, ?) ON CONFLICT (ws, device) DO UPDATE SET body = excluded.body")
      .run(second.ws, second.device, JSON.stringify(second));
    assert.deepEqual(f.vaults.boxSnapshot(f.v.ws, f.v.device.id)?.value, second, "bare boxSnapshot sees second");
    assert.deepEqual(f.vaults.boxSnapshot(f.v.ws, f.v.device.id, f.v.signer.key)?.value, second, "signer boxSnapshot sees second");
    assert.deepEqual(f.vaults.boxesFor(f.v.ws, [f.v.device.id]), [second], "boxesFor sees second");
  } finally { f.close(); }
});

test("R7 P1-1: Node encrypted grants attribute signer to authenticated viewer and revoke live on member or sign_key removal", async () => {
  const f = fixture();
  const memDb = new DatabaseSync(":memory:");
  const memVaults = new VaultStore(memDb);
  const nowSec = 2000;
  const curLock: typeof f.state | null = f.state;
  const bobDev = "b".repeat(64);
  f.state.members.set("bob", { sub: "bob", email: "b@x", role: "member" });
  f.state.extraDevices = [{
    device: { id: bobDev, sub: "bob", kind: "app", label: "bob", own: true, sign_key: f.v.signer.key },
    signKeys: [f.v.signer.key],
  }];
  const vault: Vault = {
    v: 1, ws: f.v.ws, id: "v_enc", seq: 0, owner: "alice", name: "Team", members: ["alice", "bob"], epoch: 0,
    keys: [], at: 1000, sig: f.v.cert.sig,
  };
  const item: Item = {
    v: 1, ws: f.v.ws, vault: "v_enc", id: "i_1", version: 0, epoch: 0, ct: "AA==",
    listing: { name: "Tok", kind: "token", modes: ["env"], hosts: [] }, at: 1000, sig: f.v.cert.sig,
  };
  memVaults.putVault(vault);
  memVaults.putItem(item);
  const secrets = new Secrets({
    db: memDb, data: ".", now: () => nowSec * 1000, home: () => f.v.ws, lock: () => curLock,
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never, vaults: memVaults, plain: {} as never,
  });
  try {
    const reqPub = secrets.keeper.open("r1");
    const req: VaultRequest = {
      ws: f.v.ws, id: "r1", vault: "v_enc", item: "i_1", session: "s1", chat: "c1", mode: "env", hosts: [],
      reason: "use", at: nowSec, box: reqPub, status: "pending",
    };
    const unsignedGrant = {
      v: 1 as const, ws: f.v.ws, request: "r1", vault: "v_enc", item: "i_1", mode: "env" as const,
      hosts: [], scope: "hour" as const, exp: nowSec + 3600,
      secret: seal(reqPub, Buffer.from(JSON.stringify({ kind: "token", name: "Tok", fields: { value: "sk_live" } })), grantContext(f.v.ws, "r1")),
      at: nowSec,
    };
    const grant: Grant = {
      ...unsignedGrant,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedGrant, TAG.grant), f.key).toString("hex") },
    };
    assert.equal(secrets.keeper.accept(f.state, vault, item, req, grant, "bob"), null);
    assert.equal(secrets.keeper.active("s1", "r1"), true, "grant is initially active for bob");

    // Removing alice (not the approving viewer) MUST NOT revoke bob's lease!
    f.state.devices.delete(f.v.device.id);
    f.state.members.delete("alice");
    assert.equal(secrets.keeper.active("s1", "r1"), true, "removing non-approving alice must keep bob's lease active");
    assert.equal(typeof secrets.keeper.usable("s1", "r1"), "object", "bob's lease stays usable after alice leaves");

    // Removing bob's sign_key / extraDevice MUST IMMEDIATELY revoke bob's lease on both usable() and active()!
    f.state.extraDevices = [];
    assert.equal(secrets.keeper.active("s1", "r1"), false, "revoking approving bob's device must immediately revoke lease");
    assert.equal(typeof secrets.keeper.usable("s1", "r1"), "string", "revoked lease must no longer be usable");
  } finally {
    await secrets.close();
    memDb.close();
    f.close();
  }
});

test("R8/R9/R10: production adapter, VaultStore.onChange (HTTP + move), multi-engine + stopped Farview profile cleanup, handover resume, and mid-write signIn/passkeysIn race", async () => {
  const f = fixture();
  const memDb = new DatabaseSync(":memory:");
  const memVaults = new VaultStore(memDb);
  const bDir = mkdtempSync(join("/tmp", "sf-browsers-r10-"));
  const nowSec = 3000;
  const takenOutRenewal: string[] = [];
  let fvActive = true;
  let fvRunning = true;
  let fvOnHostReady: ((session: string) => Promise<void> | void) | null = null;
  const fvCookies = new Map<string, { name: string; value: string; domain: string }[]>();
  const fvPasskeys = new Map<string, { id: string; rpId: string }[]>();
  let putCookiesHook: ((session: string) => Promise<void>) | null = null;
  let putPasskeysCalls = 0;

  // Seed a Chrome sign-in from a previous station process (handover before Chrome resume).
  writeFileSync(join(bDir, "contexts.json"), JSON.stringify({
    ws: "ws://prev-chrome",
    contexts: { s_handover: "ctx_handover", s_br: "ctx_br" },
    signedIn: {
      s_handover: [{ request: "r_handover", workspace: f.v.ws, sites: ["handover.example"], until: nowSec + 3600, engine: "chrome" }],
    },
  }));
  const browsers = new Browsers({ dir: bDir, chrome: { binary: () => null } as never });
  browsers.onTakenOut((_s, req) => { takenOutRenewal.push(req); });
  browsers.useFarview({
    activeFor: () => fvActive,
    onHostReady: (cb: (session: string) => Promise<void> | void) => { fvOnHostReady = cb; },
    tabs: () => [],
    form: async () => { throw new Error("unused"); },
    cookies: async (session: string) => fvCookies.get(session) ?? [],
    passkeys: async (session: string) => fvPasskeys.get(session) ?? [],
    putCookies: async (session: string, cookies: { name: string; value: string; domain: string }[]) => {
      if (putCookiesHook) await putCookiesHook(session);
      fvCookies.set(session, [...(fvCookies.get(session) ?? []), ...cookies]);
    },
    putPasskeys: async (session: string, passkeys: { id: string; rpId: string }[]) => {
      putPasskeysCalls++;
      fvPasskeys.set(session, [...(fvPasskeys.get(session) ?? []), ...passkeys]);
    },
    takeOut: async (session: string, _sites: string[]) => {
      if (!fvRunning) return { cookies: [], passkeys: [], cleared: false };
      const cookies = fvCookies.get(session) ?? [];
      const passkeys = fvPasskeys.get(session) ?? [];
      fvCookies.set(session, []);
      fvPasskeys.set(session, []);
      return { cookies, passkeys, cleared: true };
    },
    status: () => ({ running: fvRunning }),
  } as never);
  const bobDev = "b".repeat(64);
  const bobKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 7)]), format: "der", type: "pkcs8" });
  const bobPubHex = createPublicKey(bobKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const bobSignKey = `ed25519:${bobPubHex}`;
  f.state.members.set("bob", { sub: "bob", email: "b@x", role: "member" });
  f.state.devices.set(bobDev, { id: bobDev, sub: "bob", kind: "app", label: "bob", own: true, sign_key: bobSignKey });
  f.state.signKeys.set(bobDev, [bobSignKey]);
  const vaultId = "v_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const unsignedVault0 = {
    v: 1 as const, ws: f.v.ws, id: vaultId, seq: 0, owner: "alice", name: "Web", members: ["alice", "bob"], epoch: 0,
    keys: [], at: 1000,
  };
  const vault0: Vault = {
    ...unsignedVault0,
    sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedVault0, TAG.vault), f.key).toString("hex") },
  };
  const item: Item = {
    v: 1, ws: f.v.ws, vault: vaultId, id: "i_01ARZ3NDEKTSV4RRFFQ69G5FAV", version: 0, epoch: 0, ct: "AA==",
    listing: { name: "Site", kind: "browser", modes: ["browser"], hosts: ["example.com"] }, at: 1000, sig: f.v.cert.sig,
  };
  memVaults.putVault(vault0);
  memVaults.putItem(item);
  // P1-1: use the EXACT production `browserSignIns(browsers)` adapter AND `VaultStore.onChange` wiring from `vault/module.ts`!
  const secrets = new Secrets({
    db: memDb, data: bDir, now: () => nowSec * 1000, home: () => f.v.ws, lock: () => f.state,
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never, vaults: memVaults, plain: {} as never, browsers: browserSignIns(browsers),
  });
  const stopVaults = memVaults.onChange((ws) => secrets.recheck(ws));
  const putVaultRoute = routes({ vaults: memVaults, lock: () => f.state })
    .find((r) => r.method === "PUT" && r.pattern.test("/vault/vaults"))!;
  try {
    // 1. Handover before Chrome resume: carrying an unattributed Chrome browser grant drops it in Keeper,
    // marks it revoked in `contexts.json` while Chrome is not yet resumed, and clears cookies+passkeys on `resume()`!
    let chromeRunning = false;
    const chromeSetCookies: unknown[] = [];
    const chromePasskeyPuts: unknown[] = [];
    const chromePasskeyTakeOuts: { ctx: string; sites: string[] }[] = [];
    const stAny = browsers.station as unknown as Record<string, unknown>;
    stAny.status = () => ({ running: chromeRunning, ws: "ws://prev-chrome" });
    stAny.endpoint = async () => ({ running: true, ws: "ws://prev-chrome" });
    stAny.resume = async () => { chromeRunning = true; };
    stAny.send = async (method: string, params: Record<string, unknown>) => {
      if (method === "Storage.getCookies") {
        const ctx = params.browserContextId;
        if (ctx === "ctx_handover") return { cookies: [{ name: "c", value: "1", domain: "handover.example" }] };
        if (ctx === "ctx_br") return { cookies: [{ name: "c", value: "2", domain: "example.com" }] };
        return { cookies: [] };
      }
      if (method === "Storage.setCookies") { chromeSetCookies.push(params); return {}; }
      return {};
    };
    stAny.passkeys = async () => ({
      put: async (ctx: string, pks: unknown[]) => { chromePasskeyPuts.push({ ctx, pks }); },
      takeOut: async (ctx: string, sites: string[]) => { chromePasskeyTakeOuts.push({ ctx, sites: [...sites] }); return []; },
    });
    secrets.carry({
      keeper: {
        boxes: [],
        held: [{
          request: { ws: f.v.ws, id: "r_handover", vault: vaultId, item: item.id, session: "s_handover", chat: "c1", mode: "browser", hosts: ["handover.example"], reason: "login", at: nowSec, box: "", status: "granted" },
          grant: { v: 1, ws: f.v.ws, request: "r_handover", vault: vaultId, item: item.id, mode: "browser", hosts: ["handover.example"], scope: "hour", exp: nowSec + 3600, secret: "", at: nowSec, sig: f.v.cert.sig },
          secret: { kind: "browser", name: "Site", fields: { cookies: JSON.stringify({ cookies: [], passkeys: [] }) } },
          uses: 0,
        }],
      },
      unsaved: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(secrets.keeper.hasGrant("r_handover"), false, "unattributed carried encrypted grant must be dropped");
    assert.equal(chromeSetCookies.length, 0, "Chrome not resumed yet; pending revocation must wait");
    await browsers.resume();
    assert.equal(chromeSetCookies.length, 1, "resuming Chrome must immediately expire the revoked handover sign-in cookies");
    assert.deepEqual(chromePasskeyTakeOuts, [{ ctx: "ctx_handover", sites: ["handover.example"] }], "resuming Chrome must immediately clear revoked handover passkeys");
    assert.deepEqual(takenOutRenewal, [], "handover revocation must not trigger renewal write-back");

    // 2. Multi-engine (Farview -> stop Farview -> Chrome `signInAgain`) + proactive `PUT /vault/vaults` member removal
    // -> Chrome clears immediately while stopped Farview keeps pending revocation and scrubs profile when Farview restarts!
    const reqPub = secrets.keeper.open("r_br");
    const req: VaultRequest = {
      ws: f.v.ws, id: "r_br", vault: vaultId, item: item.id, session: "s_br", chat: "c2", mode: "browser", hosts: ["example.com"],
      reason: "login", at: nowSec, box: reqPub, status: "pending",
    };
    const unsignedGrant = {
      v: 1 as const, ws: f.v.ws, request: "r_br", vault: vaultId, item: item.id, mode: "browser" as const,
      hosts: ["example.com"], scope: "hour" as const, exp: nowSec + 3600,
      secret: seal(reqPub, Buffer.from(JSON.stringify({ kind: "browser", name: "Site", fields: { cookies: JSON.stringify({ cookies: [{ name: "sid", value: "v", domain: "example.com" }], passkeys: [] }) } })), grantContext(f.v.ws, "r_br")),
      at: nowSec,
    };
    const grant: Grant = {
      ...unsignedGrant,
      sig: { key: bobSignKey, alg: "Ed25519", sig: sign(null, signedBytes(unsignedGrant, TAG.grant), bobKey).toString("hex") },
    };
    assert.equal(secrets.keeper.accept(f.state, vault0, item, req, grant, "bob"), null);
    await browsers.signIn("s_br", { request: "r_br", workspace: f.v.ws, sites: ["example.com"], cookies: JSON.stringify({ cookies: [{ name: "sid", value: "v", domain: "example.com" }], passkeys: [] }), until: nowSec + 3600 });
    assert.equal((fvCookies.get("s_br") ?? []).length, 1, "precondition: Farview profile holds sid cookie");

    // Switch chat to Chrome (stopping Farview host while profile stays on disk) and re-inject same request into Chrome!
    fvActive = false;
    fvRunning = false;
    await browsers.signIn("s_br", { request: "r_br", workspace: f.v.ws, sites: ["example.com"], cookies: JSON.stringify({ cookies: [{ name: "sid", value: "v", domain: "example.com" }], passkeys: [] }), until: nowSec + 3600 });

    // Remove Bob via `PUT /vault/vaults` (no `browserUsed` call!): VaultStore.onChange triggers `secrets.recheck(ws)`.
    const unsignedVault1 = {
      v: 1 as const, ws: f.v.ws, id: vaultId, seq: 1, owner: "alice", name: "Web", members: ["alice"], epoch: 1,
      keys: [], at: 1001,
    };
    const vault1: Vault = {
      ...unsignedVault1,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedVault1, TAG.vault), f.key).toString("hex") },
    };
    const chromeSetBeforeRevoke = chromeSetCookies.length;
    const putAns = await putVaultRoute.handle({
      method: "PUT", path: "/vault/vaults", query: [], headers: {},
      body: Buffer.from(JSON.stringify(vault1)),
      viewer: { sub: "alice", email: "a@x", workspace: f.v.ws, role: "owner", device: f.v.device.id },
    } as unknown as Request, []);
    assert.equal(putAns.status, 200, "PUT /vault/vaults removing Bob must succeed");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(secrets.keeper.hasGrant("r_br"), false, "vault member removal must proactively drop Bob's grant");
    assert.equal(chromeSetCookies.length, chromeSetBeforeRevoke + 1, "Chrome context must be expired immediately");
    assert.equal((fvCookies.get("s_br") ?? []).length, 1, "stopped Farview profile still holds cookie until host restarts");

    // Now Farview restarts (`fvOnHostReady` fires before first use) -> MUST clear the pending Farview profile!
    fvRunning = true;
    await fvOnHostReady!("s_br");
    assert.deepEqual(fvCookies.get("s_br"), [], "restarting Farview must immediately clear pending revoked profile cookies");
    assert.deepEqual(takenOutRenewal, [], "revoking a browser grant must not trigger renewal write-back");

    // 3. P1-4 (direct VaultStore `forgetVault` as used by `move.vault.back`): revokes active grant immediately!
    const reqPubMove = secrets.keeper.open("r_move");
    const reqMove: VaultRequest = {
      ws: f.v.ws, id: "r_move", vault: vaultId, item: item.id, session: "s_move", chat: "c3", mode: "browser", hosts: ["example.com"],
      reason: "login", at: nowSec, box: reqPubMove, status: "pending",
    };
    const uGrantMove = {
      v: 1 as const, ws: f.v.ws, request: "r_move", vault: vaultId, item: item.id, mode: "browser" as const,
      hosts: ["example.com"], scope: "hour" as const, exp: nowSec + 3600,
      secret: seal(reqPubMove, Buffer.from(JSON.stringify({ kind: "browser", name: "Site", fields: { cookies: JSON.stringify({ cookies: [], passkeys: [] }) } })), grantContext(f.v.ws, "r_move")),
      at: nowSec,
    };
    const grantMove: Grant = {
      ...uGrantMove,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(uGrantMove, TAG.grant), f.key).toString("hex") },
    };
    assert.equal(secrets.keeper.accept(f.state, vault1, item, reqMove, grantMove, "alice"), null);
    assert.equal(secrets.keeper.hasGrant("r_move"), true);
    memVaults.forgetVault(f.v.ws, vaultId);
    assert.equal(secrets.keeper.hasGrant("r_move"), false, "direct VaultStore.forgetVault (move.vault.back) must proactively revoke active grant");

    // 4. Opus R9 P1 & Astra R9/R10 P1-3: mid-write `putCookies` deferred race + queued `passkeysIn` with REAL `credentialId`
    // passkey leave ZERO credentials in the target engine even after `revokeSignIn` clears `#revokedReqs`!
    fvActive = true;
    fvRunning = true;
    let releasePutCookies!: () => void;
    const putCookiesGate = new Promise<void>((r) => { releasePutCookies = r; });
    putCookiesHook = async () => putCookiesGate;
    putPasskeysCalls = 0;
    const samplePasskey = { credentialId: "Y3JlZC0x", rpId: "race.example", userHandle: "dQ==", privateKey: "cGs=", signCount: 1 };
    const racePayload = JSON.stringify({
      cookies: [{ name: "tok", value: "secret", domain: "race.example" }],
      passkeys: [samplePasskey],
    });
    assert.equal(stateOf(racePayload).passkeys.length, 1, "precondition: sample payload must parse as 1 valid passkey");
    const signInP = browsers.signIn("s_mid", {
      request: "r_mid", workspace: f.v.ws, sites: ["race.example"], cookies: racePayload, until: nowSec + 3600,
    });
    // Wait a tick so `signIn` has registered `x` and is paused inside `putCookies`.
    await new Promise((r) => setTimeout(r, 10));
    const revokeP = browsers.revokeSignIn("s_mid", "r_mid");
    const pkRaceP = browsers.passkeysIn("s_mid", { request: "r_mid", sites: ["race.example"], cookies: racePayload });
    releasePutCookies();
    await Promise.all([signInP, revokeP, pkRaceP]);
    // Even a subsequent `passkeysIn` after `revokeSignIn` fully completed and cleared `#revokedReqs` must NOT inject!
    await browsers.passkeysIn("s_mid", { request: "r_mid", sites: ["race.example"], cookies: racePayload });
    putCookiesHook = null;
    assert.equal(putPasskeysCalls, 0, "revoked mid-write signIn and queued/later passkeysIn must not write passkeys after revoke");
    assert.deepEqual(fvCookies.get("s_mid"), [], "mid-write revoked cookies must be completely cleared after signIn completes");
    assert.deepEqual(fvPasskeys.get("s_mid") ?? [], [], "mid-write revoked passkeys must remain empty");

    // 5. VaultStore.onChange isolates listener exceptions without rolling back or breaking committed writes.
    const seenChange: string[] = [];
    const offThrow = memVaults.onChange(() => { throw new Error("boom listener"); });
    const offOk = memVaults.onChange((ws) => seenChange.push(ws));
    try {
      const unsignedVaultDel = {
        v: 1 as const, ws: f.v.ws, id: vaultId, seq: 2, owner: "alice", name: "Web", members: ["alice"], epoch: 1,
        keys: [], deleted: true as const, at: 1002,
      };
      const vaultDel: Vault = {
        ...unsignedVaultDel,
        sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedVaultDel, TAG.vault), f.key).toString("hex") },
      };
      assert.equal(memVaults.putVaultChecked(vaultDel, null), "saved", "committed delete must return saved even when a listener throws");
      assert.deepEqual(seenChange, [f.v.ws], "subsequent listeners must still run after another listener throws");
    } finally {
      offThrow();
      offOk();
    }
  } finally {
    stopVaults();
    await browsers.close();
    await secrets.close();
    memDb.close();
    rmSync(bDir, { recursive: true, force: true });
    f.close();
  }
});

test("Farview scrubs revoked credentials on about:blank before first navigation and fails closed on read errors", { skip: process.platform === "win32" && "fake host uses #!" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "fv-revoke-real-"));
  const releaseBin = join(root, "release", "bin");
  mkdirSync(releaseBin, { recursive: true });
  const hostPath = join(releaseBin, "host.exe");
  // Real fake Farview host speaking farview-agent binary wire protocol, persisting cookies & passkeys in FV_PROFILE_DIR,
  // and logging every spawn's startup URL + what cookies/passkeys were present on disk at process launch!
  const fakeHost = `#!/usr/bin/env node
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FV_STATE_DIR;
const profile = process.env.FV_PROFILE_DIR;
const url = process.argv[process.argv.length - 1];
const cookiesFile = path.join(profile, "cookies.json");
const passkeysFile = path.join(profile, "passkeys.json");
const failFlag = path.join(profile, "fail_read");
const logFile = path.join(profile, "spawns.jsonl");
const readArr = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return []; } };
const writeArr = (p, v) => fs.writeFileSync(p, JSON.stringify(v));
const of = (host, d) => { const h = host.replace(/^\\./, ""); return d === "" || h === d || h.endsWith("." + d); };
fs.appendFileSync(logFile, JSON.stringify({ url, cookiesAtStart: readArr(cookiesFile), passkeysAtStart: readArr(passkeysFile) }) + "\\n");
fs.writeFileSync(path.join(dir, "url"), url);
const listen = (on) => new Promise((r) => { const s = net.createServer(on); s.listen(0, "127.0.0.1", () => r(s.address().port)); });
(async () => {
  const port = await listen(() => {});
  const agent = await listen((s) => {
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const body = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + body.length);
        let i = 0;
        const int = () => { let shift = 0, u = 0; for (;;) { const c = body[i++]; u |= (c & 0x7f) << shift; shift += 7; if (c < 0x80) break; } u >>>= 0; return (u >>> 1) ^ -(u & 1); };
        const str = () => { const k = int(); const v = body.subarray(i, i + k).toString("utf8"); i += k; return v; };
        const kind = int();
        const value = (v) => { const b = Buffer.from(v, "utf8"); const out = [66]; let n = b.length * 2; while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; } out.push(n); const msg = Buffer.concat([Buffer.from(out), b]); const head = Buffer.alloc(4); head.writeUInt32BE(msg.length); s.write(Buffer.concat([head, msg])); };
        if (kind === 32) { str(); value("true"); continue; }
        const verb = str(), arg = str();
        if (verb === "get" && fs.existsSync(failFlag)) { value("error:db busy"); continue; }
        if (kind === 35) {
          if (verb === "get") value(JSON.stringify(readArr(cookiesFile)));
          else if (verb === "set") { writeArr(cookiesFile, [...readArr(cookiesFile), ...JSON.parse(arg)]); value("ok"); }
          else { writeArr(cookiesFile, readArr(cookiesFile).filter((c) => !of(c.domain, arg))); value("ok"); }
        } else if (kind === 42) {
          if (verb === "get") value(JSON.stringify(readArr(passkeysFile)));
          else if (verb === "set") { writeArr(passkeysFile, [...readArr(passkeysFile), ...JSON.parse(arg)]); value("ok"); }
          else { writeArr(passkeysFile, readArr(passkeysFile).filter((p) => !of(p.rpId, arg))); value("ok"); }
        }
      }
    });
  });
  const frame = await listen(() => {});
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify({ pid: process.pid, port, agent, frame }));
})();
process.on("SIGTERM", () => process.exit(0));
`;
  writeFileSync(hostPath, fakeHost);
  chmodSync(hostPath, 0o755);

  const session = "chat:fv-scrub";
  const fvData = join(root, "fv");
  const brData = join(root, "br");
  mkdirSync(brData, { recursive: true });
  const chatPath = join(fvData, chatDir(session));
  const profileDir = join(chatPath, "profile");
  const tab0Dir = join(chatPath, "tabs", "0");
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(tab0Dir, { recursive: true });
  writeFileSync(join(tab0Dir, "url"), "https://revoked.example/dashboard");
  writeFileSync(join(profileDir, "cookies.json"), JSON.stringify([
    { name: "sid", value: "secret-cookie", domain: "revoked.example" },
    { name: "keep", value: "ok", domain: "other.example" },
  ]));
  writeFileSync(join(profileDir, "passkeys.json"), JSON.stringify([
    { credentialId: "Y3JlZC1yZXY=", rpId: "revoked.example", privateKey: "cGs=", signCount: 2 },
  ]));
  // Persist a revoked Farview sign-in as if revoked while Farview was stopped.
  writeFileSync(join(brData, "contexts.json"), JSON.stringify({
    ws: "",
    contexts: {},
    signedIn: {
      [session]: [{ request: "r_fv_rev", sites: ["revoked.example"], until: 0, engine: "farview", revoked: true }],
    },
  }));

  const fv = new FarviewTabs({
    dir: fvData,
    config: () => farviewConfig({ browser: { farview: join(root, "release"), engine: "farview" } }),
  });
  const browsers = new Browsers({
    dir: brData,
    chrome: { find: async () => null, start: async () => { throw new Error("unused"); }, installed: () => false } as never,
    expectFarview: true,
  });
  browsers.useFarview(fv);
  try {
    // Part A: If reading cookies returns `error:db busy`, startup MUST fail closed (never launch target URL) and retain record!
    writeFileSync(join(profileDir, "fail_read"), "1");
    await assert.rejects(fv.endpoint(session), /could not read cookies/);
    const afterFailSpawns = readFileSync(join(profileDir, "spawns.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(afterFailSpawns.map((s) => s.url), ["about:blank"], "failed scrub must never spawn targetUrl");
    assert.equal(fv.status(session).running, false, "failed scrub must not leave a running host");
    await new Promise((r) => setTimeout(r, 20));
    const keptAfterFail = JSON.parse(readFileSync(join(brData, "contexts.json"), "utf8"));
    assert.equal(keptAfterFail.signedIn?.[session]?.length, 1, "revoked record must stay persisted after read failure");

    // Part B: Once reads succeed, `endpoint(session)` scrubs on `about:blank` FIRST, then spawns `https://revoked.example/dashboard`
    // with ZERO revoked cookies and ZERO revoked passkeys on disk at first navigation!
    rmSync(join(profileDir, "fail_read"));
    writeFileSync(join(profileDir, "spawns.jsonl"), "");
    await fv.endpoint(session);
    const spawns = readFileSync(join(profileDir, "spawns.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(spawns.length, 2, "must spawn about:blank scrub host first, then real targetUrl host");
    assert.equal(spawns[0].url, "about:blank");
    assert.equal(spawns[1].url, "https://revoked.example/dashboard");
    assert.deepEqual(spawns[1].cookiesAtStart, [{ name: "keep", value: "ok", domain: "other.example" }], "first navigation to targetUrl must see ZERO revoked cookies");
    assert.deepEqual(spawns[1].passkeysAtStart, [], "first navigation to targetUrl must see ZERO revoked passkeys");
    await new Promise((r) => setTimeout(r, 20));
    const keptAfterClean = JSON.parse(readFileSync(join(brData, "contexts.json"), "utf8"));
    assert.equal(keptAfterClean.signedIn?.[session], undefined, "confirmed clean record must be removed after scrub");
  } finally {
    await fv.closeOf(session).catch(() => {});
    fv.close();
    await browsers.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Chrome WebAuthn.removeCredential error and pre-useFarview startup retain pending revocations", async () => {
  // 1. Authenticators.takeOut propagates active-tab WebAuthn.removeCredential error and keeps credential in memory.
  const listeners = new Set<(e: CdpEvent) => void>();
  let failRemove = true;
  const cred = { credentialId: "Y3JlZC1jaHI=", rpId: "chrome.example", privateKey: "cGs=", signCount: 1 };
  let tabCreds = [cred];
  const cdp: Cdp = {
    async send(method, params: any = {}) {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: "t1", type: "page", browserContextId: "ctx1" }] };
      if (method === "Target.attachToTarget") return { sessionId: "s1" };
      if (method === "Page.enable" || method === "WebAuthn.enable") return {};
      if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "auth1" };
      if (method === "WebAuthn.addCredential") return {};
      if (method === "WebAuthn.getCredentials") return { credentials: [...tabCreds] };
      if (method === "WebAuthn.removeCredential") {
        if (failRemove) throw new Error("CDP transport failure");
        tabCreds = tabCreds.filter((c) => c.credentialId !== params.credentialId);
        return {};
      }
      return {};
    },
    on(f) { listeners.add(f); return () => listeners.delete(f); },
    closed: new Promise(() => {}),
    close() {},
  };
  const auth = new Authenticators(cdp, (ctx) => ctx === "ctx1");
  await auth.start();
  await auth.put("ctx1", [cred]);
  await assert.rejects(auth.takeOut("ctx1", ["chrome.example"]), /CDP transport failure/);
  assert.equal((await auth.read("ctx1", ["chrome.example"])).length, 1, "failed removeCredential must keep passkey tracked");
  failRemove = false;
  const taken = await auth.takeOut("ctx1", ["chrome.example"]);
  assert.equal(taken.length, 1);
  assert.equal((await auth.read("ctx1", ["chrome.example"])).length, 0);
  auth.close();

  // 2. Legacy untagged record (no `engine`) with `expectFarview: true` is NOT dropped if Chrome cleans before `useFarview`.
  const dir = mkdtempSync(join(process.cwd(), "br-legacy-fv-"));
  writeFileSync(join(dir, "contexts.json"), JSON.stringify({
    ws: "ws://chrome-1",
    contexts: { s_leg: "ctx_leg" },
    signedIn: {
      s_leg: [{ request: "r_leg", sites: ["leg.example"], until: 0, revoked: true }],
    },
  }));
  const browsers = new Browsers({
    dir,
    chrome: { find: async () => null, start: async () => { throw new Error("unused"); }, installed: () => false } as never,
    expectFarview: true,
  });
  const stAny = browsers.station as unknown as Record<string, unknown>;
  stAny.status = () => ({ running: true, ws: "ws://chrome-1" });
  stAny.resume = async () => {};
  stAny.send = async (method: string) => (method === "Storage.getCookies" ? { cookies: [] } : {});
  stAny.passkeys = async () => ({ put: async () => {}, takeOut: async () => [] });
  try {
    await browsers.resume();
    await new Promise((r) => setTimeout(r, 20));
    const mid = JSON.parse(readFileSync(join(dir, "contexts.json"), "utf8"));
    assert.equal(mid.signedIn?.s_leg?.length, 1, "legacy record must survive Chrome cleanup while awaiting useFarview");
    assert.equal(mid.signedIn.s_leg[0].engine, "farview", "legacy record must narrow to farview until Farview confirms");

    const fvTaken: string[] = [];
    browsers.useFarview({
      activeFor: () => true,
      onHostReady: () => {},
      takeOut: async (session: string, sites: string[]) => {
        fvTaken.push(`${session}:${sites.join(",")}`);
        return { cookies: [], passkeys: [], cleared: true };
      },
    } as never);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(fvTaken, ["s_leg:leg.example"], "wiring useFarview must immediately clean the narrowed legacy Farview record");
    const after = JSON.parse(readFileSync(join(dir, "contexts.json"), "utf8"));
    assert.equal(after.signedIn?.s_leg, undefined, "legacy record must be deleted once Farview confirms cleanup");
  } finally {
    await browsers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, admit, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import type { Request } from "../src/api/request.ts";
import { routes } from "../src/api/routes/vault.ts";
import { Browsers } from "../src/browser/browsers.ts";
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

    // 4. Opus R9 P1 & Astra R9 P1-3: mid-write `putCookies` deferred race + `passkeysIn` race leave ZERO credentials!
    fvActive = true;
    fvRunning = true;
    let releasePutCookies!: () => void;
    const putCookiesGate = new Promise<void>((r) => { releasePutCookies = r; });
    putCookiesHook = async () => putCookiesGate;
    putPasskeysCalls = 0;
    const samplePasskey = { id: "pk1", rpId: "race.example", userHandle: "u", privateKey: "k", signCount: 0, isResidentCredential: true };
    const racePayload = JSON.stringify({
      cookies: [{ name: "tok", value: "secret", domain: "race.example" }],
      passkeys: [samplePasskey],
    });
    const signInP = browsers.signIn("s_mid", {
      request: "r_mid", workspace: f.v.ws, sites: ["race.example"], cookies: racePayload, until: nowSec + 3600,
    });
    // Wait a tick so `signIn` has registered `x` and is paused inside `putCookies`.
    await new Promise((r) => setTimeout(r, 10));
    const revokeP = browsers.revokeSignIn("s_mid", "r_mid");
    const pkRaceP = browsers.passkeysIn("s_mid", { request: "r_mid", sites: ["race.example"], cookies: racePayload });
    releasePutCookies();
    await Promise.all([signInP, revokeP, pkRaceP]);
    putCookiesHook = null;
    assert.equal(putPasskeysCalls, 0, "revoked mid-write signIn and passkeysIn must not write passkeys after revoke");
    assert.deepEqual(fvCookies.get("s_mid"), [], "mid-write revoked cookies must be completely cleared after signIn completes");
    assert.deepEqual(fvPasskeys.get("s_mid") ?? [], [], "mid-write revoked passkeys must remain empty");
  } finally {
    stopVaults();
    await browsers.close();
    await secrets.close();
    memDb.close();
    rmSync(bDir, { recursive: true, force: true });
    f.close();
  }
});

// End-to-end tests for third-party password-manager requests, cards, signed grants/denials,
// lock-device verification, generic secret-run execution, and handover (with a fake device).
import assert from "node:assert/strict";
import { passwordRefusalCode } from "../src/vault/refusal-codes.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync as mkdtempFs, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, type LockState, endpointBytes, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import {
  PASSWORD_SEAL_INFO,
  PASSWORD_TAG,
  type PasswordDeny,
  type PasswordGrant,
  type PasswordSecret,
  passwordGrantContext,
  seal,
  signedBytes,
} from "../src/passwords/crypto.ts";
import { Passwords } from "../src/passwords/passwords.ts";
import { routes as passwordRoutes } from "../src/api/routes/passwords.ts";
import { Proxy } from "../src/secret-run/proxy.ts";
import { TAG as VAULT_TAG, newBoxPair, signedBytes as vaultBytes } from "../src/vault/crypto.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";

function fakeDevice(sub: string, email: string, deviceId = "dev-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPub = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const hex = rawPub.toString("hex");
  const key = `ed25519:${hex}`;
  const signRaw = (bytes: Buffer) => sign(null, bytes, privateKey).toString("hex");
  const signObj = <T extends Record<string, unknown>>(obj: T, tag: string): T & { sig: { key: string; alg: "Ed25519"; sig: string } } => {
    const bytes = signedBytes(obj, tag);
    return { ...obj, sig: { key, alg: "Ed25519", sig: signRaw(bytes) } };
  };
  return { sub, email, deviceId, hex, key, signRaw, signObj };
}

function lockWith(devices: ReturnType<typeof fakeDevice>[], ws = "ws_test"): LockState {
  const first = devices[0]!;
  const seen = new Set<string>();
  const members: { sub: string; email: string; role: "owner" | "member" }[] = [];
  for (const d of devices) {
    if (!seen.has(d.sub)) {
      seen.add(d.sub);
      members.push({ sub: d.sub, email: d.email, role: d.sub === first.sub ? "owner" : "member" });
    }
  }
  const body = {
    owner: first.sub,
    origins: ["https://app.still.fail"],
    rp_id: "app.still.fail",
    cloud_keys: { keys: [] },
    members,
    devices: devices.map((d) => ({ id: d.hex, sub: d.sub, kind: "app", label: d.deviceId, sign_key: d.key })),
    passkeys: [],
    stations: [],
    gateways: [],
  };
  const e = { v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  return genesis({ ...e, sig: { key: first.key, alg: "Ed25519" as const, sig: first.signRaw(lockBytes(entryHash(e as Entry))) } });
}

function fakeHub(ws: string, starterEmail: string) {
  const notifications: { session: string; text: string }[] = [];
  const withdrawn: string[] = [];
  const inserted: Record<string, unknown>[] = [];
  const subscribers: ((c: { type: string; key?: string }) => void)[] = [];
  const archived = new Set<string>();
  let seq = 0;
  return {
    notifications,
    withdrawn,
    inserted,
    archive(session: string) {
      archived.add(session);
      for (const s of subscribers) s({ type: "session", key: session });
    },
    hub: {
      store: {
        getSession(key: string) {
          return { workspace: ws, archivedAt: archived.has(key) ? 1 : null };
        },
        sessionWs() {
          return ws;
        },
        starter() {
          return starterEmail;
        },
        latestThread() {
          return { thread: { id: 1, connect: "chat", surface: "chat", channel: "CHAT", threadTs: "1.0" } } as any;
        },
        sessionThreadById() {
          return { thread: { id: 1, connect: "chat", surface: "chat", channel: "CHAT", threadTs: "1.0" } } as any;
        },
        pendingCardHeader() {
          return null;
        },
        insertMessage(m: Record<string, unknown>) {
          inserted.push(m);
          seq++;
          return [{ ts: `card-${seq}`, n: seq }];
        },
        withdrawCard(_agent: string, _thread: number, ts: string) {
          withdrawn.push(ts);
          return true;
        },
        restateCard() {
          return true;
        },
        subscribe(f: (c: { type: string; key?: string }) => void) {
          subscribers.push(f);
        },
      },
      chat() {
        return {
          async post() {
            seq++;
            return `card-${seq}`;
          },
        };
      },
      shared() {},
      notify(session: string, text: string) {
        notifications.push({ session, text });
      },
    },
  };
}

test("password_use -> fake device approval -> password_run (env + scrubbing) -> single-use expiry", async () => {
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-test-"));
  const db = new DatabaseSync(":memory:");
  let nowMs = 1_795_945_000_000;
  const ws = "ws_test";
  const owner = fakeDevice("u_alice", "alice@example.com", "dev-alice");
  const bob = fakeDevice("u_bob", "bob@example.com", "dev-bob");
  const lock = lockWith([owner, bob]);
  const { hub, notifications, inserted } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
  try {
    const asked = JSON.parse(
      await pw.ask("chat:c-1", {
        name: "GitHub Deploy Token",
        uri: "https://api.github.com",
        reason: "trigger deploy workflow",
        command: "curl https://api.github.com",
        mode: "env",
        env: "GH_TOKEN",
      }),
    );
    assert.equal(asked.status, "pending");
    assert.ok(asked.request.startsWith("p_"));
    assert.equal((inserted[0]?.card as { type?: string } | undefined)?.type, "password");

    const pending = pw.pending(ws, owner.email);
    assert.equal(pending.length, 1);
    const req = pending[0]!;
    assert.equal(req.id, asked.request);
    assert.equal(req.query, "GitHub Deploy Token");
    assert.equal(req.uri, "https://api.github.com");

    // Non-owner device cannot approve
    const secret: PasswordSecret = {
      kind: "token",
      name: "GitHub Deploy Token (Work)",
      provider: "bitwarden",
      fields: { value: "ghp_super_secret_token_987654321" },
    };
    const sealed = seal(req.box, Buffer.from(JSON.stringify(secret), "utf8"), passwordGrantContext(ws, req.id), PASSWORD_SEAL_INFO);
    const at = Math.floor(nowMs / 1000);
    const baseGrant = {
      v: 1 as const,
      ws,
      request: req.id,
      mode: "env" as const,
      hosts: [] as string[],
      scope: "once" as const,
      exp: at + 300,
      provider: "bitwarden",
      matchedName: "GitHub Deploy Token (Work)",
      secret: sealed,
      at,
    };

    // Wrong signature tag (vault tag) must be rejected
    const wrongTag = owner.signObj(baseGrant, "stillfail-vault-grant/1") as PasswordGrant;
    assert.match(pw.grant(lock, ws, owner.sub, owner.email, wrongTag) ?? "", /signature is invalid/);

    // Different user signing on their own device must be rejected
    const wrongSigner = bob.signObj(baseGrant, PASSWORD_TAG.grant) as PasswordGrant;
    assert.match(pw.grant(lock, ws, owner.sub, owner.email, wrongSigner) ?? "", /device of the owner currently on their lock/);

    // Cross-workspace viewer cannot approve a request belonging to another workspace
    const goodGrant = owner.signObj(baseGrant, PASSWORD_TAG.grant) as PasswordGrant;
    assert.match(pw.grant(lock, "ws_other", owner.sub, owner.email, goodGrant) ?? "", /no such password request/);
    assert.equal(passwordRefusalCode("password_refused", pw.grant(lock, "ws_other", owner.sub, owner.email, goodGrant) ?? "")?.key, "station.refused.request.gone");

    // Valid grant from owner's device on lock succeeds
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, goodGrant), null);
    assert.equal(pw.pending(ws, owner.email).length, 0);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]!.text, /GitHub Deploy Token \(Work\)/);

    // Run command with grant: secret is injected into GH_TOKEN and STILLFAIL_SECRET, and scrubbed from output!
    const out = await pw.run("chat:c-1", {
      grant: req.id,
      command: 'printf "len=%d raw=%s" "${#GH_TOKEN}" "$GH_TOKEN"',
      workspace: dir,
    });
    assert.match(out, /len=32/);
    assert.match(out, /\[已隐藏\]/);
    assert.ok(!out.includes("ghp_super_secret_token_987654321"));

    // Single-use grant is spent after one run
    await assert.rejects(
      pw.run("chat:c-1", { grant: req.id, command: "echo again", workspace: dir }),
      /no active password grant/,
    );
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("password_use -> fake device denial, cancel, handover carry, and HTTP routes", async () => {
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-routes-"));
  const db = new DatabaseSync(":memory:");
  const nowMs = 1_795_945_000_000;
  const ws = "ws_test";
  const owner = fakeDevice("u_alice", "alice@example.com", "dev-alice");
  const lock = lockWith([owner]);
  const { hub, notifications, inserted } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
  const rts = passwordRoutes({ passwords: pw, lock: () => lock });
  const call = async (method: string, path: string, bodyObj?: unknown) => {
    const rt = rts.find((r) => r.method === method && r.pattern.test(path));
    assert.ok(rt, `route ${method} ${path}`);
    return rt.handle({
      method,
      path,
      body: Buffer.from(bodyObj ? JSON.stringify(bodyObj) : "", "utf8"),
      viewer: { workspace: ws, sub: owner.sub, email: owner.email, device: owner.hex } as any,
    } as any, []);
  };
  try {
    // Ask + deny via route
    const a1 = JSON.parse(await pw.ask("chat:c-2", { uri: "https://stripe.com", reason: "check invoice", mode: "proxy", hosts: ["api.stripe.com"] }));
    const listRes = await call("GET", "/passwords/requests");
    assert.equal(listRes.status, 200);
    assert.equal(JSON.parse(Buffer.isBuffer(listRes.body) ? listRes.body.toString("utf8") : String(listRes.body)).requests.length, 1);

    const denyObj = owner.signObj(
      { v: 1 as const, ws, request: a1.request, reason: "wrong account", at: Math.floor(nowMs / 1000) },
      PASSWORD_TAG.deny,
    ) as PasswordDeny;
    const denyRes = await call("POST", "/passwords/denials", denyObj);
    assert.equal(denyRes.status, 200);
    assert.match(notifications[0]!.text, /denied: wrong account/);

    // Ask + cancel
    const a2 = JSON.parse(await pw.ask("chat:c-2", { name: "NPM", reason: "publish", mode: "env" }));
    const cancelled = JSON.parse(pw.cancel("chat:c-2", a2.request));
    assert.equal(cancelled.status, "withdrawn");
    assert.equal(pw.pending(ws, owner.email).length, 0);

    // Handover carries pending box and held grants
    const a3 = JSON.parse(await pw.ask("chat:c-3", { name: "DB Login", reason: "migrate", mode: "env" }));
    const carried = pw.carried();
    const pw2 = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
    pw2.carry(carried);
    const req3 = pw2.pending(ws, owner.email)[0]!;
    const secret3: PasswordSecret = {
      kind: "login",
      name: "DB Login",
      provider: "bitwarden",
      fields: { username: "dbadmin", password: "pw_secret_value_12345" },
    };
    const sealed3 = seal(req3.box, Buffer.from(JSON.stringify(secret3), "utf8"), passwordGrantContext(ws, req3.id), PASSWORD_SEAL_INFO);
    const at = Math.floor(nowMs / 1000);
    const grant3 = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: req3.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "hour" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "DB Login",
        secret: sealed3,
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw2.grant(lock, ws, owner.sub, owner.email, grant3), null);
    const out = await pw2.run("chat:c-3", {
      grant: req3.id,
      command: 'printf "%s:%s" "$STILLFAIL_USERNAME" "$STILLFAIL_SECRET"',
      workspace: dir,
    });
    assert.match(out, /dbadmin:\[已隐藏\]/);
    // History records requested, granted, uses (with command & host/detail), denied, and withdrawn
    const histRes = await call("GET", "/passwords/requests");
    const histJson = JSON.parse(Buffer.isBuffer(histRes.body) ? histRes.body.toString("utf8") : String(histRes.body));
    assert.ok(Array.isArray(histJson.history));
    const h3 = histJson.history.find((h: any) => h.id === req3.id);
    assert.ok(h3, "granted request appears in history");
    assert.equal(h3.status, "granted");
    assert.equal(h3.provider, "bitwarden");
    assert.equal(h3.matchedName, "DB Login");
    assert.equal(h3.uses.length, 1);
    assert.match(h3.uses[0].command, /STILLFAIL_USERNAME/);
    assert.equal(h3.uses[0].host, "environment");
    assert.equal(histJson.history.find((h: any) => h.id === a1.request)?.status, "denied");
    assert.equal(histJson.history.find((h: any) => h.id === a2.request)?.status, "withdrawn");

    // R5 P1: Node carry() and run() enforce SQLite revokedAt & row existence (fail-closed)
    const carried3 = pw2.carried();
    db.prepare("UPDATE password_requests SET body = json_set(body, '$.revokedAt', ?) WHERE id = ?").run(at + 20, req3.id);
    // Even while pw2 holds req3 in memory and session is unarchived, run() MUST refuse once revokedAt is set in SQLite
    await assert.rejects(
      pw2.run("chat:c-3", { grant: req3.id, command: "echo hi", workspace: dir }),
      /no active password grant/,
    );
    // And a successor Passwords.carry() MUST drop req3 (even though session is unarchived)
    const pw3 = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, proxy, hub });
    pw3.carry(carried3);
    await assert.rejects(
      pw3.run("chat:c-3", { grant: req3.id, command: "echo hi", workspace: dir }),
      /no active password grant/,
    );
    await pw3.close();
    // Missing DB row is also fail-closed on carry()
    db.prepare("DELETE FROM password_requests WHERE id = ?").run(req3.id);
    const pw4 = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, proxy, hub });
    pw4.carry(carried3);
    await assert.rejects(
      pw4.run("chat:c-3", { grant: req3.id, command: "echo hi", workspace: dir }),
      /no active password grant/,
    );
    await pw4.close();

    await pw2.close();
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-layer fixed vector: Node PasswordKeeper accepts client-format grant & denial", async () => {
  // Deterministic vector shared verbatim with `client/core-ts/test/passwords.test.ts`
  // (and historical `git show 487d755fb9:pion/station-main/packages/station_passwords/src/passwords_test.pion`).
  // Fixed keys: Ed25519 seed = 32x0x11, box priv = 32x0x22, eph priv = 32x0x33.
  const edKeyId = "ed25519:d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737";
  const boxPub = "x25519:0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20";
  const boxPriv = new Uint8Array(32).fill(0x22);
  const ws = "ws_vec";
  const reqId = "p_01J00000000000000000000001";
  const at = 1700000000;
  const exp = 1700000600;
  const sealed = "ew1H2TQn-DERYHgcfHM_2J-IlwrvSQ2KoO4ZpMuKGxSv-6-5IUdEqOB7uoURe-Wb2EubcCG0L4vsSBLU0SLBwiCB1nsW27CRtdVTozXGAwOn0Mg9M0Cf2rR79RehaJRUtJ0KDstWIHtN_GwnH38GZfgAYcmwlnOBRxpdG5Zk2yGr0b366iiUDQNr_NJMniTbM0JppsByy0xG";
  const grant: PasswordGrant = {
    v: 1,
    ws,
    request: reqId,
    provider: "bitwarden",
    matchedName: "GitHub Deploy",
    mode: "proxy",
    hosts: ["api.github.com"],
    scope: "once",
    exp,
    secret: sealed,
    at,
    sig: {
      key: edKeyId,
      alg: "Ed25519",
      sig: "064f8b2de2436be7b2572787b311784fe4b956ad19c019549c0d62611aff1eb9a70487b384f1b00c7d2dd47a973073e2b534aa5023509afc8b0425755da25c0d",
    },
  };
  const deny: PasswordDeny = {
    v: 1,
    ws,
    request: reqId,
    at,
    sig: {
      key: edKeyId,
      alg: "Ed25519",
      sig: "e7d4038f880ab594f6be4d972cb603b1d9331bf97a1a2c8ef10c9ea9d2edc72def15a8db6ee432e16af94adadda3cf886dcf6267b655ff9d435a647ae768d80f",
    },
  };
  const lock: LockState = {
    ws,
    genesis: "g1",
    head: "h1",
    seq: 1,
    disabled: false,
    origins: [],
    rp_id: "app.still.fail",
    cloud_keys: {},
    members: new Map([["u_vec", { sub: "u_vec", email: "vec@example.com", role: "owner" }]]),
    devices: new Map([
      ["dev-vec", { id: "dev-vec", sub: "u_vec", kind: "app", label: "Vec Mac", sign_key: edKeyId, own: true, by: "u_vec" }],
    ]),
    passkeys: new Map(),
    stations: new Map(),
    gateways: new Set(),
    signKeys: new Map([["dev-vec", [edKeyId]]]),
    signed: new Set(),
    persons: new Map(),
  };
  const req = {
    id: reqId,
    ws,
    session: "chat:c-vec",
    chat: "vec",
    owner: "vec@example.com",
    query: "GitHub Deploy",
    uri: "https://github.com",
    kind: "token" as const,
    reason: "deploy",
    command: "gh release list",
    mode: "proxy" as const,
    hosts: ["api.github.com"],
    box: boxPub,
    at,
    status: "pending" as const,
  };
  const { PasswordKeeper } = await import("../src/passwords/keeper.ts");
  const keeper = new PasswordKeeper(() => at + 10);
  keeper.carry({ boxes: [[reqId, Buffer.from(boxPriv).toString("base64")]], held: [] });
  assert.equal(keeper.verifyDeny(lock, req, deny, "u_vec"), null);
  const prepared = keeper.prepareAccept(lock, req, grant, "u_vec");
  assert.equal(typeof prepared, "function", `prepareAccept failed: ${String(prepared)}`);
  const committed = (prepared as () => { error: string | null; held?: any })();
  assert.equal(committed.error, null);
  assert.equal(committed.held.secret.fields.value, "ghp_vector_secret_123");
  assert.equal(committed.held.grant.matchedName, "GitHub Deploy");
  keeper.close();
});

test("vault requests, renewals, and remote commands keep their IDs out of the password namespace", async () => {
  const db = new DatabaseSync(":memory:");
  const ws = "ws_test";
  const session = "chat:c-vault";
  const owner = fakeDevice("u_alice", "alice@example.com");
  const { hub } = fakeHub(ws, owner.email);
  const plain = new PlainStore(db);
  const vaults = new VaultStore(db);
  let lock: LockState | null = null;
  const peer = { id: "st-peer", name: "peer" };
  let remoteCalls = 0;
  const vaultId = (id: unknown, prefix: string) => {
    assert.ok(typeof id === "string", "expected a vault ID");
    assert.match(id, /^[rnx]_/);
    assert.ok(!id.startsWith("p_"));
    assert.ok(id.startsWith(prefix), `expected ${prefix}, got ${id}`);
    return id;
  };
  const requestId = (reply: string) => /\(request ([^)]+)\)/.exec(reply)?.[1];
  const secrets: Secrets = new Secrets({
    db, plain, vaults, data: ".", now: () => 1_000_000, home: () => ws, lock: () => lock,
    hub: { ...hub, store: { ...hub.store, latestThread: () => null } } as never,
    browsers: { cookies: async () => "[]", signIn: async () => {} },
    peer: () => peer,
    async ask(station, message) {
      remoteCalls++;
      assert.equal(station, peer.id);
      assert.ok(message && typeof message === "object" && !Array.isArray(message));
      assert.equal(message.method, "vault.capture");
      const id = vaultId(message.id, "x_");
      await secrets.heard(station, ws, {
        method: "vault.done", id,
        result: { code: 0, out: "sample-token", err: "" },
      });
      return { started: true };
    },
  });
  try {
    const saved = await secrets.save(session, {
      name: "Deploy token", kind: "token", reason: "deploy", command: "print-token", station: peer.name, cwd: ".",
    });
    assert.equal(remoteCalls, 1);
    const savedId = vaultId(requestId(saved), "r_");
    const kept = secrets.savedPlain(ws, null, owner.email, { request: savedId });
    assert.ok(typeof kept !== "string", String(kept));
    const item = "Deploy token";
    for (const reply of [
      await secrets.ask(session, { item, reason: "deploy" }),
      await secrets.describe(session, { item, about: "Deployment credential", reason: "document" }),
      await secrets.remove(session, { item, reason: "retire" }),
      await secrets.browse(session, { reason: "find a token" }),
    ]) {
      vaultId(requestId(reply), "r_");
    }

    lock = lockWith([owner], ws);
    const signVault = <T extends Record<string, unknown>>(body: T, tag: string) => ({
      ...body, sig: { key: owner.key, alg: "Ed25519" as const, sig: owner.signRaw(vaultBytes(body, tag)) },
    });
    const box = newBoxPair();
    const cert = signVault({ v: 1 as const, ws, device: owner.hex, box: box.pub, at: 1000 }, VAULT_TAG.box);
    const vault = `v_${"0".repeat(26)}`;
    const signIn = `i_${"0".repeat(26)}`;
    vaults.putBox(cert);
    vaults.putVault(signVault({ v: 1 as const, ws, id: vault, seq: 0, owner: owner.sub, name: "Personal", members: [owner.sub], epoch: 0, keys: [], at: 1000 }, VAULT_TAG.vault));
    vaults.putItem(signVault({
      v: 1 as const, ws, vault, id: signIn, version: 0, epoch: 0, ct: "", at: 1000,
      listing: { name: "Sign-in", kind: "browser" as const, modes: ["browser" as const], hosts: ["example.com"] },
    }, VAULT_TAG.item));
    const browserRequest = requestId(await secrets.ask(session, { item: signIn, reason: "sign in" }));
    assert.ok(browserRequest);
    secrets.renewed(session, browserRequest, '[{"name":"session","value":"renewed","domain":"example.com","path":"/"}]', ws);
    const nextRequest = requestId(await secrets.ask(session, { item: signIn, reason: "sign in again" }));
    const renewed = secrets.pending(ws, lock, owner).find((r) => r.id === nextRequest);
    vaultId(renewed?.renewal?.id, "n_");
  } finally {
    await secrets.close();
    db.close();
  }
});

test("PasswordKeeper accepts closed provider set (typed, bitwarden, 1password) and rejects unknown providers", async () => {
  const { PasswordKeeper } = await import("../src/passwords/keeper.ts");
  const { PASSWORD_SEAL_INFO, PASSWORD_TAG, passwordGrantContext, seal, signedBytes } = await import("../src/passwords/crypto.ts");
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const keyId = `ed25519:${rawPub.toString("hex")}`;
  const ws = "ws_prov";
  const at = 1_795_900_000;
  const lock: LockState = {
    ws,
    genesis: "g1",
    head: "h1",
    seq: 1,
    disabled: false,
    origins: [],
    rp_id: "app.still.fail",
    cloud_keys: {},
    members: new Map([["u_p", { sub: "u_p", email: "p@example.com", role: "owner" }]]),
    devices: new Map([["dev-p", { id: "dev-p", sub: "u_p", kind: "app", label: "Mac", sign_key: keyId, own: true, by: "u_p" }]]),
    passkeys: new Map(),
    stations: new Map(),
    gateways: new Set(),
    signKeys: new Map([["dev-p", [keyId]]]),
    signed: new Set(),
    persons: new Map(),
  };
  const keeper = new PasswordKeeper(() => at + 5);
  const makeSigned = (reqId: string, boxPub: string, provider: string, secretProvider = provider): PasswordGrant => {
    const sealed = seal(
      boxPub,
      Buffer.from(JSON.stringify({ kind: "token", name: "Stripe Key", provider: secretProvider, fields: { value: "sk_live_typed_1" } })),
      passwordGrantContext(ws, reqId),
      PASSWORD_SEAL_INFO,
    );
    const body = {
      v: 1 as const,
      ws,
      request: reqId,
      provider,
      matchedName: "Stripe Key",
      mode: "proxy" as const,
      hosts: ["api.stripe.com"],
      scope: "once" as const,
      exp: at + 600,
      secret: sealed,
      at,
    };
    const sig = sign(null, signedBytes(body, PASSWORD_TAG.grant), privateKey).toString("hex");
    return { ...body, sig: { key: keyId, alg: "Ed25519", sig } };
  };
  for (const prov of ["typed", "1password"]) {
    const reqId = `p_prov_${prov}`;
    const boxPub = keeper.open(reqId);
    const req = {
      id: reqId,
      ws,
      session: "chat:c-prov",
      chat: "prov",
      owner: "p@example.com",
      query: "Stripe Key",
      reason: "test",
      mode: "proxy" as const,
      hosts: ["api.stripe.com"],
      box: boxPub,
      at,
      status: "pending" as const,
    };
    const prep = keeper.prepareAccept(lock, req, makeSigned(reqId, boxPub, prov), "u_p");
    assert.equal(typeof prep, "function", `expected ${prov} grant accepted, got: ${String(prep)}`);
    const res = (prep as () => { error: string | null; held?: any })();
    assert.equal(res.error, null);
    assert.equal(res.held.request.matched.provider, prov);
    assert.equal(res.held.secret.fields.value, "sk_live_typed_1");
  }
  const badId = "p_prov_bad";
  const badBox = keeper.open(badId);
  const badReq = {
    id: badId,
    ws,
    session: "chat:c-prov",
    chat: "prov",
    owner: "p@example.com",
    query: "Stripe Key",
    reason: "test",
    mode: "proxy" as const,
    hosts: ["api.stripe.com"],
    box: badBox,
    at,
    status: "pending" as const,
  };
  const badRes = keeper.prepareAccept(lock, badReq, makeSigned(badId, badBox, "unknown"), "u_p");
  assert.equal(typeof badRes, "string", "unknown provider must be rejected");
  keeper.close();
});

test("security boundaries: external person refused, file mode writes exact plaintext, kind mismatch and 24h expiry rejected", async () => {
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-sec-"));
  const db = new DatabaseSync(":memory:");
  let nowMs = 1_795_945_000_000;
  const ws = "ws_sec";
  const owner = fakeDevice("u_alice", "alice@example.com", "dev-alice");
  const lock = lockWith([owner]);
  const { hub } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
  try {
    // 1. External person not in chat is refused
    await assert.rejects(
      pw.ask("chat:c-sec", { name: "Prod Token", reason: "test", mode: "env", person: "outsider@example.com" }),
      /has not written in this chat/,
    );

    // 2. file mode delivers exact UTF-8 plaintext (not corrupted by base64 decode)
    const askedFile = JSON.parse(
      await pw.ask("chat:c-sec", { name: "TLS Cert", kind: "token", reason: "mount cert file", mode: "file" }),
    );
    const reqFile = pw.pending(ws, owner.email).find((r) => r.id === askedFile.request)!;
    const at = Math.floor(nowMs / 1000);

    // 3. Kind mismatch (requested token, device returns login) is rejected
    const wrongKindSecret: PasswordSecret = { kind: "login", name: "TLS Cert", provider: "bitwarden", fields: { username: "u", password: "p" } };
    const wrongKindGrant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: reqFile.id,
        mode: "file" as const,
        hosts: [] as string[],
        scope: "once" as const,
        exp: at + 300,
        provider: "bitwarden",
        matchedName: "TLS Cert",
        secret: seal(reqFile.box, Buffer.from(JSON.stringify(wrongKindSecret), "utf8"), passwordGrantContext(ws, reqFile.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.match(pw.grant(lock, ws, owner.sub, owner.email, wrongKindGrant) ?? "", /requires a token item/);

    // 4. Valid file grant writes exact plaintext
    const fileSecret: PasswordSecret = { kind: "token", name: "TLS Cert", provider: "bitwarden", fields: { value: "line1-cert-value\nline2-ok!" } };
    const goodFileGrant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: reqFile.id,
        mode: "file" as const,
        hosts: [] as string[],
        scope: "once" as const,
        exp: at + 300,
        provider: "bitwarden",
        matchedName: "TLS Cert",
        secret: seal(reqFile.box, Buffer.from(JSON.stringify(fileSecret), "utf8"), passwordGrantContext(ws, reqFile.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, goodFileGrant), null);
    const out = await pw.run("chat:c-sec", {
      grant: reqFile.id,
      command: 'wc -c < "$STILLFAIL_SECRET" && grep -q "line2-ok!" "$STILLFAIL_SECRET" && echo FILE_EXACT_OK',
      workspace: dir,
    });
    assert.match(out, /26/);
    assert.match(out, /FILE_EXACT_OK/);

    // 5. Pending request older than 24h cannot be approved even if pending() was never called
    const askedOld = JSON.parse(await pw.ask("chat:c-sec", { name: "Old Key", reason: "test", mode: "env" }));
    const oldReq = pw.pending(ws, owner.email).find((r) => r.id === askedOld.request)!;
    nowMs += 86401 * 1000;
    const oldAt = Math.floor(nowMs / 1000);
    const oldSecret: PasswordSecret = { kind: "token", name: "Old Key", provider: "bitwarden", fields: { value: "tok_old_123" } };
    const oldGrant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: oldReq.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "once" as const,
        exp: oldAt + 300,
        provider: "bitwarden",
        matchedName: "Old Key",
        secret: seal(oldReq.box, Buffer.from(JSON.stringify(oldSecret), "utf8"), passwordGrantContext(ws, oldReq.id), PASSWORD_SEAL_INFO),
        at: oldAt,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.match(pw.grant(lock, ws, owner.sub, owner.email, oldGrant) ?? "", /expired/);
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R6 P1: Node Store.setArchived atomically withdraws pending & revokes granted; unarchive cannot resurrect via run() or carry()", async () => {
  const { Store } = await import("../src/store/store.ts");
  const dir = mkdtempFs(join(tmpdir(), "pw-store-arch-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const nowMs = 1_700_000_000_000;
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const ws = "ws_arch";
  const owner = fakeDevice("u_arch", "arch@example.com", "d_arch");
  const lock = lockWith([owner], ws);
  const sessionKey = "chat:c-arch";
  store.db
    .prepare(
      `INSERT INTO sessions (key, connect, scope, title, ws, workspace, runtime, profile, token, created_by, created_at, last_active_at)
       VALUES (?, 'chat', 'chat', 'Archive Test', ?, ?, 'claude', 'default', 'tok-arch', ?, ?, ?)`,
    )
    .run(sessionKey, ws, dir, owner.email, nowMs, nowMs);
  let postSeq = 0;
  const hub: any = {
    store,
    chat: () => ({ post: async () => `t${++postSeq}` }),
    shared: () => {},
    notify: () => {},
  };
  const pw = new Passwords({ db: store.db, data: dir, home: () => ws, now: () => nowMs, proxy, hub });
  try {
    // 1. Grant an hour credential and leave a second request pending
    const a1 = JSON.parse(await pw.ask(sessionKey, { name: "Granted Key", reason: "test", mode: "env" }));
    const req1 = pw.pending(ws, owner.email).find((r) => r.id === a1.request)!;
    const at = Math.floor(nowMs / 1000);
    const sec1: PasswordSecret = { kind: "token", name: "Granted Key", provider: "bitwarden", fields: { value: "tok_arch_1" } };
    const grant1 = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: req1.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "hour" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Granted Key",
        secret: seal(req1.box, Buffer.from(JSON.stringify(sec1), "utf8"), passwordGrantContext(ws, req1.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, grant1), null);
    const a2 = JSON.parse(await pw.ask(sessionKey, { name: "Pending Key", reason: "test", mode: "env" }));
    const preArchiveCarried = pw.carried();
    assert.equal(preArchiveCarried.held.length, 1);
    assert.equal(preArchiveCarried.boxes.length, 1);

    // 2. Archive via real Store.setArchived -> atomically updates SQLite AND triggers Passwords subscribe hook
    store.setArchived(sessionKey, true, "manual");
    const row1 = store.db.prepare("SELECT status, json_extract(body, '$.revokedAt') AS revoked_at FROM password_requests WHERE id = ?").get(req1.id) as any;
    const row2 = store.db.prepare("SELECT status FROM password_requests WHERE id = ?").get(a2.request) as any;
    assert.equal(row1.status, "granted");
    assert.ok(row1.revoked_at !== null && row1.revoked_at !== undefined, "revokedAt set in archive tx");
    assert.equal(row2.status, "withdrawn", "pending withdrawn in archive tx");

    // 3. Unarchive session -> neither run() nor carry() on a successor may resurrect the pre-archive grant or box
    store.setArchived(sessionKey, false, "manual");
    await assert.rejects(
      pw.run(sessionKey, { grant: req1.id, command: "echo hi", workspace: dir }),
      /no active password grant/,
    );
    const pw2 = new Passwords({ db: store.db, data: dir, home: () => ws, now: () => nowMs, proxy, hub });
    pw2.carry(preArchiveCarried);
    assert.equal(pw2.carried().held.length, 0);
    assert.equal(pw2.carried().boxes.length, 0);
    await assert.rejects(
      pw2.run(sessionKey, { grant: req1.id, command: "echo hi", workspace: dir }),
      /no active password grant/,
    );
    await pw2.close();
  } finally {
    await pw.close();
    proxy.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cardOutcomes.save failure rolls back both password_requests and keeper state so retry succeeds", async () => {
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-atomic-"));
  const db = new DatabaseSync(":memory:");
  const nowMs = 1_795_945_000_000;
  const ws = "ws_atomic";
  const owner = fakeDevice("u_alice", "alice@example.com", "dev-alice");
  const lock = lockWith([owner], ws);
  const { hub } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  let failSave = true;
  let savedOutcomes = 0;
  const cardOutcomes = {
    save(_item: unknown, save: () => void): string {
      db.exec("SAVEPOINT test_pw_atomic");
      try {
        save();
        if (failSave) throw new Error("simulated card_outbox failure");
        savedOutcomes++;
        db.exec("RELEASE test_pw_atomic");
        return String(savedOutcomes);
      } catch (err) {
        db.exec("ROLLBACK TO test_pw_atomic; RELEASE test_pw_atomic");
        throw err;
      }
    },
  };
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy, cardOutcomes });
  try {
    const asked = JSON.parse(await pw.ask("chat:c-atomic", { name: "Prod Token", reason: "test", mode: "env" }));
    const req = pw.pending(ws, owner.email).find((r) => r.id === asked.request)!;
    const at = Math.floor(nowMs / 1000);
    const secret: PasswordSecret = { kind: "token", name: "Prod Token", provider: "bitwarden", fields: { value: "tok_atomic_1" } };
    const grant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: req.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "hour" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Prod Token",
        secret: seal(req.box, Buffer.from(JSON.stringify(secret), "utf8"), passwordGrantContext(ws, req.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;

    // First grant throws in cardOutcomes.save -> DB stays pending and keeper still holds the box (no held grant leaked)
    assert.throws(() => pw.grant(lock, ws, owner.sub, owner.email, grant), /simulated card_outbox failure/);
    const rowAfterFail = db.prepare("SELECT status FROM password_requests WHERE id = ?").get(req.id) as { status: string };
    assert.equal(rowAfterFail.status, "pending");
    assert.equal(pw.carried().boxes.length, 1);
    assert.equal(pw.carried().held.length, 0);

    // Retry once cardOutcomes.save succeeds -> completes cleanly with the preserved box
    failSave = false;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, grant), null);
    const rowAfterRetry = db.prepare("SELECT status FROM password_requests WHERE id = ?").get(req.id) as { status: string };
    assert.equal(rowAfterRetry.status, "granted");
    assert.equal(savedOutcomes, 1);
    assert.equal(pw.carried().boxes.length, 0);
    assert.equal(pw.carried().held.length, 1);
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CommaBot custom fields hardening (Node): proxy omits hidden (#2), NUL rejected without leaking value (#3), <4B hidden omitted (#4), control chars folded in notice (#7)", async () => {
  const dir = mkdtempFs(join(tmpdir(), "pw-custom-sec-"));
  const db = new DatabaseSync(":memory:");
  const ws = "ws_custom";
  const owner = fakeDevice("u_custom", "custom@example.com", "d_custom");
  const lock = lockWith([owner], ws);
  let nowMs = 1_795_945_500_000;
  const { hub, notifications } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
  const at = Math.floor(nowMs / 1000);
  try {
    // 1. env grant: visible field in notice (CR/LF folded in name & value, #7) + env; >=4B hidden in env & scrubbed; <4B hidden omitted (#4)
    const askedEnv = JSON.parse(await pw.ask("chat:c-custom", { name: "Env Item", reason: "test env", mode: "env" }));
    const reqEnv = pw.pending(ws, owner.email).find((r) => r.id === askedEnv.request)!;
    const envSecret: PasswordSecret = {
      kind: "token",
      name: "Env Item",
      provider: "bitwarden",
      fields: {
        value: "tok_main_env_secret",
        custom: JSON.stringify([
          { name: "Host\r\nFake\u2028Line\u2029End", value: "prod.example.com\nInjected\u2028More\u2029Tail", hidden: false },
          { name: "OTP Seed", value: "JBSWY3DPEHPK3PXP", hidden: true },
          { name: "Short Pin", value: "123", hidden: true },
        ]),
      },
    };
    const envGrant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: reqEnv.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "hour" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Env Item",
        secret: seal(reqEnv.box, Buffer.from(JSON.stringify(envSecret), "utf8"), passwordGrantContext(ws, reqEnv.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, envGrant), null);
    const noticeText = notifications.at(-1)?.text ?? "";
    assert.match(noticeText, /Field Host Fake Line End \(in STILLFAIL_FIELD_HOST_FAKE_LINE_END\): prod\.example\.com Injected More Tail/);
    assert.match(noticeText, /Hidden field OTP Seed in STILLFAIL_FIELD_OTP_SEED/);
    assert.ok(
      !noticeText.includes("Host\r\nFake") &&
        !noticeText.includes("\u2028") &&
        !noticeText.includes("\u2029") &&
        !noticeText.includes("prod.example.com\nInjected"),
      "control chars and U+2028/U+2029 folded in notice",
    );
    assert.ok(!noticeText.includes("Short Pin"), "<4B hidden field omitted from notice");
    assert.ok(!noticeText.includes("JBSWY3DPEHPK3PXP") && !noticeText.includes("123"), "hidden values absent from notice");

    const envOut = await pw.run("chat:c-custom", {
      grant: reqEnv.id,
      command: 'printf "host=%s|otp_len=%d|otp=%s|pin=%s" "$STILLFAIL_FIELD_HOST_FAKE_LINE_END" "${#STILLFAIL_FIELD_OTP_SEED}" "$STILLFAIL_FIELD_OTP_SEED" "${STILLFAIL_FIELD_SHORT_PIN:-UNSET}"',
      workspace: dir,
    });
    assert.match(envOut, /host=prod\.example\.com/);
    assert.match(envOut, /otp_len=16/);
    assert.match(envOut, /otp=\[已隐藏\]/);
    assert.ok(!envOut.includes("JBSWY3DPEHPK3PXP"), "hidden field scrubbed");
    assert.match(envOut, /pin=UNSET/, "<4-byte hidden field must NOT be exported");

    // 2. proxy grant: hidden fields MUST NOT be exported (#2)
    const askedProxy = JSON.parse(await pw.ask("chat:c-custom", { name: "Proxy Item", reason: "test proxy", mode: "proxy", hosts: ["api.example.com"] }));
    const reqProxy = pw.pending(ws, owner.email).find((r) => r.id === askedProxy.request)!;
    const proxySecret: PasswordSecret = {
      kind: "token",
      name: "Proxy Item",
      provider: "bitwarden",
      fields: {
        value: "tok_proxy_secret_1234",
        custom: JSON.stringify([
          { name: "Org", value: "acme", hidden: false },
          { name: "OTP Seed", value: "JBSWY3DPEHPK3PXP", hidden: true },
        ]),
      },
    };
    const proxyGrant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: reqProxy.id,
        mode: "proxy" as const,
        hosts: ["api.example.com"],
        scope: "hour" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Proxy Item",
        secret: seal(reqProxy.box, Buffer.from(JSON.stringify(proxySecret), "utf8"), passwordGrantContext(ws, reqProxy.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, proxyGrant), null);
    const proxyOut = await pw.run("chat:c-custom", {
      grant: reqProxy.id,
      command: 'printf "org=%s|otp=%s" "$STILLFAIL_FIELD_ORG" "${STILLFAIL_FIELD_OTP_SEED:-UNSET}"',
      workspace: dir,
    });
    assert.match(proxyOut, /org=acme/);
    assert.match(proxyOut, /otp=UNSET/, "proxy grant must NOT export hidden fields");

    // 3. NUL byte in field value rejected at Node process boundary, naming ONLY the env var key, NEVER the value (#3)
    const askedNul = JSON.parse(await pw.ask("chat:c-custom", { name: "Nul Item", reason: "test nul", mode: "env" }));
    const reqNul = pw.pending(ws, owner.email).find((r) => r.id === askedNul.request)!;
    const nulSecret: PasswordSecret = {
      kind: "token",
      name: "Nul Item",
      provider: "bitwarden",
      fields: {
        value: "tok_nul_secret_1234",
        custom: JSON.stringify([{ name: "Bad Nul", value: "SENSITIVE_BEFORE\0SENSITIVE_AFTER", hidden: true }]),
      },
    };
    const nulGrant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: reqNul.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "once" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Nul Item",
        secret: seal(reqNul.box, Buffer.from(JSON.stringify(nulSecret), "utf8"), passwordGrantContext(ws, reqNul.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, nulGrant), null);
    const nulOut = await pw.run("chat:c-custom", { grant: reqNul.id, command: "echo SHOULD_NOT_RUN", workspace: dir });
    assert.match(nulOut, /STILLFAIL_FIELD_BAD_NUL/);
    assert.match(nulOut, /NUL/);
    assert.ok(!nulOut.includes("SHOULD_NOT_RUN"), `command must not run when env contains NUL: ${nulOut}`);
    assert.ok(!nulOut.includes("SENSITIVE_BEFORE") && !nulOut.includes("SENSITIVE_AFTER"), `error leaked field value: ${nulOut}`);
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Round 3 #6: handover notice redaction strips password item username and custom field values before handover.json write", async () => {
  const { redactPasswordNoticeForHandover } = await import("../src/sessions/hub.ts");
  const rawNotice = [
    "Password manager request p_01ABC was approved (bitwarden: Prod Bastion).",
    'Use password_run with grant="p_01ABC" (mode: env).',
    "Username in STILLFAIL_USERNAME: ops-secret-user",
    "Field Host (in STILLFAIL_FIELD_HOST): bastion-internal.example.com",
    "Field Recovery: super-sensitive-recovery-note",
    "Hidden field OTP Seed in STILLFAIL_FIELD_OTP_SEED (redacted in output)",
  ].join("\n");
  const redacted = redactPasswordNoticeForHandover(rawNotice);
  assert.ok(redacted.includes("Password manager request p_01ABC was approved (bitwarden: Prod Bastion)."));
  assert.ok(redacted.includes('Use password_run with grant="p_01ABC" (mode: env).'));
  assert.ok(redacted.includes("Hidden field OTP Seed in STILLFAIL_FIELD_OTP_SEED (redacted in output)"));
  assert.ok(!redacted.includes("ops-secret-user"), `username leaked into handover notice:\n${redacted}`);
  assert.ok(!redacted.includes("bastion-internal.example.com"), `field value leaked into handover notice:\n${redacted}`);
  assert.ok(!redacted.includes("super-sensitive-recovery-note"), `recovery note leaked into handover notice:\n${redacted}`);
  // Non-password notices are untouched
  assert.equal(redactPasswordNoticeForHandover("Field foo: bar\nordinary notice"), "Field foo: bar\nordinary notice");
  assert.equal(redactPasswordNoticeForHandover("Password manager request p_01ABC (Prod) was denied."), "Password manager request p_01ABC (Prod) was denied.");
});

test("Round 4 #4: multiline username (LF and U+2028) is folded to one line in approval notice and stripped completely on handover", async () => {
  const { foldNoticeValue } = await import("../src/passwords/crypto.ts");
  const { redactPasswordNoticeForHandover } = await import("../src/sessions/hub.ts");
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-r4-user-"));
  const db = new DatabaseSync(":memory:");
  const ws = "ws_r4_user";
  const owner = fakeDevice("u_r4_user", "owner@example.com", "d_r4_user");
  const lock = lockWith([owner], ws);
  const nowMs = 1_795_946_500_000;
  const { hub, notifications } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
  const at = Math.floor(nowMs / 1000);
  try {
    const asked = JSON.parse(await pw.ask("chat:c-r4-user", { name: "Multiline User Login", reason: "test user fold", mode: "env" }));
    const req = pw.pending(ws, owner.email).find((r) => r.id === asked.request)!;
    const secret: PasswordSecret = {
      kind: "login",
      name: "Multiline User Login",
      provider: "bitwarden",
      fields: {
        username: "ops-user\nInjected second line\u2028Injected unicode sep",
        password: "super-secret-password-999",
      },
    };
    const grant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: req.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "once" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Multiline User Login",
        secret: seal(req.box, Buffer.from(JSON.stringify(secret), "utf8"), passwordGrantContext(ws, req.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, grant), null);
    const notice = notifications.at(-1)?.text ?? "";
    assert.equal(foldNoticeValue("ops-user\nInjected second line\u2028Injected unicode sep"), "ops-user Injected second line Injected unicode sep");
    assert.ok(notice.includes("Username in STILLFAIL_USERNAME: ops-user Injected second line Injected unicode sep"), `notice did not fold username:\n${notice}`);
    assert.ok(!notice.includes("\u2028"), `raw U+2028 remained in notice:\n${notice}`);
    const redacted = redactPasswordNoticeForHandover(notice);
    assert.ok(!redacted.includes("ops-user"), `username leaked into handover:\n${redacted}`);
    assert.ok(!redacted.includes("Injected second line"), `second line of username leaked into handover:\n${redacted}`);
    assert.ok(!redacted.includes("Injected unicode sep"), `unicode-sep tail of username leaked into handover:\n${redacted}`);
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("password_use timed grant records scope and timeout in card outcome and allows reuse within timeout", async () => {
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-timed-outcome-"));
  const db = new DatabaseSync(":memory:");
  const ws = "ws_timed";
  const owner = fakeDevice("u_timed", "owner@example.com", "d_timed");
  const lock = lockWith([owner], ws);
  let nowMs = 1_795_947_000_000;
  const { hub } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const savedOutcomes: Record<string, unknown>[] = [];
  const cardOutcomes = {
    save(item: Record<string, unknown>, save: () => void): string {
      save();
      savedOutcomes.push(item);
      return String(savedOutcomes.length);
    },
  };
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy, cardOutcomes: cardOutcomes as any });
  try {
    const asked = JSON.parse(
      await pw.ask("chat:c-timed", {
        name: "Deploy Token",
        reason: "multi-step deploy",
        mode: "env",
        timeout: { kind: "idle", seconds: 3600 },
      }),
    );
    const req = pw.pending(ws, owner.email).find((r) => r.id === asked.request)!;
    assert.deepEqual(req.timeout, { kind: "idle", seconds: 3600 });
    const at = Math.floor(nowMs / 1000);
    const secret: PasswordSecret = { kind: "token", name: "Deploy Token", provider: "bitwarden", fields: { value: "tok_timed_123456" } };
    const grant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: req.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "chat" as const,
        timeout: { kind: "fixed" as const, seconds: 7200 },
        exp: at + 7200,
        provider: "bitwarden",
        matchedName: "Deploy Token",
        secret: seal(req.box, Buffer.from(JSON.stringify(secret), "utf8"), passwordGrantContext(ws, req.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, grant), null);
    assert.equal(savedOutcomes.length, 1);
    const outcome = savedOutcomes[0]!.outcome as Record<string, unknown>;
    assert.equal(outcome.status, "granted");
    assert.equal(outcome.scope, "chat");
    assert.deepEqual(outcome.timeout, { kind: "fixed", seconds: 7200 });
    // Reusable twice within the fixed timeout window
    const out1 = await pw.run("chat:c-timed", { grant: req.id, command: "echo ok1", workspace: dir });
    assert.match(out1, /ok1/);
    nowMs += 3600 * 1000;
    const out2 = await pw.run("chat:c-timed", { grant: req.id, command: "echo ok2", workspace: dir });
    assert.match(out2, /ok2/);
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idle 60m grant with scope=chat renews past at+3600 when used at minute 59 and expires after 60m idle", async () => {
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-idle60-"));
  const db = new DatabaseSync(":memory:");
  const ws = "ws_idle60";
  const owner = fakeDevice("u_idle60", "owner@example.com", "d_idle60");
  const lock = lockWith([owner], ws);
  let nowMs = 1_795_947_000_000;
  const { hub } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
  try {
    const asked = JSON.parse(
      await pw.ask("chat:c-idle60", {
        name: "Idle Token",
        reason: "renew test",
        mode: "env",
        timeout: { kind: "idle", seconds: 3600 },
      }),
    );
    const req = pw.pending(ws, owner.email).find((r) => r.id === asked.request)!;
    const at = Math.floor(nowMs / 1000);
    const secret: PasswordSecret = { kind: "token", name: "Idle Token", provider: "bitwarden", fields: { value: "tok-idle-60" } };
    const grant = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: req.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "chat" as const,
        timeout: { kind: "idle" as const, seconds: 3600 },
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Idle Token",
        secret: seal(req.box, Buffer.from(JSON.stringify(secret), "utf8"), passwordGrantContext(ws, req.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, grant), null);

    // Use at minute 59 -> renews idle deadline to minute 119 (past at + 3600)
    nowMs += 59 * 60 * 1000;
    const out1 = await pw.run("chat:c-idle60", { grant: req.id, command: "echo min59", workspace: dir });
    assert.match(out1, /min59/);

    // At minute 90 (30 min past original at+3600, 31 min since last use), grant must still work and renew to minute 150
    nowMs += 31 * 60 * 1000;
    const out2 = await pw.run("chat:c-idle60", { grant: req.id, command: "echo min90", workspace: dir });
    assert.match(out2, /min90/);

    // After 61 minutes of inactivity (minute 151), grant must be expired
    nowMs += 61 * 60 * 1000;
    await assert.rejects(
      () => pw.run("chat:c-idle60", { grant: req.id, command: "echo min151", workspace: dir }),
      /expired|invalid|not found|unknown/i,
    );
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FB-246: dual devices sharing sign_key — B approved via direct device or lockDevice proof; removed B rejected on grants and denials", async () => {
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-fb246-"));
  const db = new DatabaseSync(":memory:");
  const nowMs = 1_795_945_000_000;
  const at = Math.floor(nowMs / 1000);
  const ws = "ws_test";
  const shared = fakeDevice("u_alice", "alice@example.com", "shared-sign");
  const baseA = fakeDevice("u_alice", "alice@example.com", "dev-a");
  const baseB = fakeDevice("u_alice", "alice@example.com", "dev-b");
  const endpointB = fakeDevice("u_alice", "alice@example.com", "ep-b");
  const body = {
    owner: "u_alice",
    origins: ["https://app.still.fail"],
    rp_id: "app.still.fail",
    cloud_keys: { keys: [] },
    members: [{ sub: "u_alice", email: "alice@example.com", role: "owner" as const }],
    devices: [
      { id: baseA.hex, sub: "u_alice", kind: "app" as const, label: "Old A", sign_key: shared.key },
      { id: baseB.hex, sub: "u_alice", kind: "app" as const, label: "New B", sign_key: shared.key },
    ],
    passkeys: [],
    stations: [],
    gateways: [],
  };
  const gEntry = { v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  let lock: LockState = genesis({
    ...gEntry,
    sig: { key: shared.key, alg: "Ed25519" as const, sig: shared.signRaw(lockBytes(entryHash(gEntry as Entry))) },
  });
  const { hub } = fakeHub(ws, "alice@example.com");
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => nowMs, hub, proxy });
  const rts = passwordRoutes({ passwords: pw, lock: () => lock });
  const call = async (method: string, path: string, viewer: Record<string, unknown>, payload: unknown) => {
    const rt = rts.find((r) => r.method === method && r.pattern.test(path));
    assert.ok(rt, `route ${method} ${path}`);
    return rt.handle({
      method,
      path,
      body: Buffer.from(JSON.stringify(payload), "utf8"),
      viewer: { workspace: ws, sub: "u_alice", email: "alice@example.com", ...viewer } as any,
    } as any, []);
  };
  const makeGrant = (reqId: string, boxPub: string) => {
    const secret: PasswordSecret = { kind: "token", name: "Tok", provider: "bitwarden", fields: { value: "tok_secret_value_123456" } };
    const sealed = seal(boxPub, Buffer.from(JSON.stringify(secret), "utf8"), passwordGrantContext(ws, reqId), PASSWORD_SEAL_INFO);
    return shared.signObj(
      { v: 1 as const, ws, request: reqId, mode: "env" as const, hosts: [] as string[], scope: "once" as const, exp: at + 300, provider: "bitwarden", matchedName: "Tok", secret: sealed, at },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
  };
  try {
    // 1. Direct device B succeeds.
    const a1 = JSON.parse(await pw.ask("chat:c-fb1", { name: "Tok1", reason: "r1", mode: "env" }));
    const req1 = pw.pending(ws, "alice@example.com").find((r) => r.id === a1.request)!;
    const ok1 = await call("POST", "/passwords/grants", { device: baseB.hex }, makeGrant(req1.id, req1.box));
    assert.equal(ok1.status, 200);

    // 2. endpointB + lockDevice proof for baseB succeeds.
    const a2 = JSON.parse(await pw.ask("chat:c-fb2", { name: "Tok2", reason: "r2", mode: "env" }));
    const req2 = pw.pending(ws, "alice@example.com").find((r) => r.id === a2.request)!;
    const proofB = { base: baseB.hex, proof: baseB.signRaw(endpointBytes(ws, endpointB.hex)) };
    const ok2 = await call("POST", "/passwords/grants", { device: endpointB.hex, lockDevice: proofB }, makeGrant(req2.id, req2.box));
    assert.equal(ok2.status, 200);

    // 3. Remove B while A remains with the exact same sign_key: B is rejected on grants (direct & proof) and denials.
    const nextDevs = new Map(lock.devices);
    nextDevs.delete(baseB.hex);
    lock = { ...lock, devices: nextDevs };
    const a3 = JSON.parse(await pw.ask("chat:c-fb3", { name: "Tok3", reason: "r3", mode: "env" }));
    const req3 = pw.pending(ws, "alice@example.com").find((r) => r.id === a3.request)!;
    const gDirect = await call("POST", "/passwords/grants", { device: baseB.hex }, makeGrant(req3.id, req3.box));
    assert.equal(gDirect.status, 409);
    const gProof = await call("POST", "/passwords/grants", { device: endpointB.hex, lockDevice: proofB }, makeGrant(req3.id, req3.box));
    assert.equal(gProof.status, 409);
    const denyB = shared.signObj({ v: 1 as const, ws, request: req3.id, reason: "no", at }, PASSWORD_TAG.deny) as PasswordDeny;
    const dDirect = await call("POST", "/passwords/denials", { device: baseB.hex }, denyB);
    assert.equal(dDirect.status, 409);
    const dProof = await call("POST", "/passwords/denials", { device: endpointB.hex, lockDevice: proofB }, denyB);
    assert.equal(dProof.status, 409);
    assert.equal(pw.pending(ws, "alice@example.com").filter((r) => r.id === req3.id).length, 1);
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#15620: direct Store.deleteSession on unarchived session withdraws pending password requests, closes cards in card_outbox, emits events, and revokes grants", async () => {
  const { Store } = await import("../src/store/store.ts");
  const { cardEditPage, cardMessagePage, cardOutcomeHeads, installCardOutbox } = await import("../src/store/card-outbox.ts");
  const { CardOutcomeWorker } = await import("../src/store/card-outbox-worker.ts");
  const dir = mkdtempFs(join(tmpdir(), "pw-store-del-"));
  const store = Store.open(join(dir, "stillfail.db"));
  installCardOutbox(store.db);
  const nowMs = 1_700_000_000_000;
  const proxy = new Proxy(join(dir, "proxy"), () => nowMs);
  const ws = "ws_del";
  const owner = fakeDevice("u_del", "del@example.com", "d_del");
  const lock = lockWith([owner], ws);
  const sessionDel = "chat:c-del";
  const sessionKeep = "chat:c-keep";
  store.db
    .prepare(
      `INSERT INTO sessions (key, connect, scope, title, ws, workspace, runtime, profile, token, created_by, created_at, last_active_at)
       VALUES (?, 'chat', 'chat', 'Delete Test', ?, ?, 'claude', 'default', 'tok-del', ?, ?, ?),
              (?, 'chat', 'chat', 'Keep Test', ?, ?, 'claude', 'default', 'tok-keep', ?, ?, ?)`,
    )
    .run(sessionDel, ws, dir, owner.email, nowMs, nowMs, sessionKeep, ws, dir, owner.email, nowMs, nowMs);

  // Share one thread between sessionDel and sessionKeep so the card entry survives deleteSession(sessionDel).
  const thread = store.openThread("chat", "CHAT", "del-shared", null, null).id;
  store.db
    .prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'chat', ?), (?, ?, 'chat', ?)")
    .run(thread, sessionDel, nowMs, thread, sessionKeep, nowMs);

  const prior = Promise.withResolvers<void>();
  const worker = new CardOutcomeWorker(
    store,
    prior.promise,
    async (t, target, before) => cardEditPage(store.db, t, target, before),
    async (t, target, before) => cardMessagePage(store.db, t, target, before),
  );
  let postSeq = 0;
  const hub: any = {
    store,
    chat: () => ({ post: async () => `t${++postSeq}` }),
    shared: () => {},
    notify: () => {},
  };
  const pw = new Passwords({ db: store.db, data: dir, home: () => ws, now: () => nowMs, proxy, hub, cardOutcomes: worker });
  const emitted: { id: string; status: string }[] = [];
  pw.listen((r) => emitted.push({ id: r.id, status: r.status }));

  try {
    // 1. Grant an hour credential and leave a second request pending with a real card posted in the shared thread.
    const a1 = JSON.parse(await pw.ask(sessionDel, { name: "Granted Key", reason: "test", mode: "env" }));
    const req1 = pw.pending(ws, owner.email).find((r) => r.id === a1.request)!;
    const at = Math.floor(nowMs / 1000);
    const sec1: PasswordSecret = { kind: "token", name: "Granted Key", provider: "bitwarden", fields: { value: "tok_del_1" } };
    const grant1 = owner.signObj(
      {
        v: 1 as const,
        ws,
        request: req1.id,
        mode: "env" as const,
        hosts: [] as string[],
        scope: "hour" as const,
        exp: at + 3600,
        provider: "bitwarden",
        matchedName: "Granted Key",
        secret: seal(req1.box, Buffer.from(JSON.stringify(sec1), "utf8"), passwordGrantContext(ws, req1.id), PASSWORD_SEAL_INFO),
        at,
      },
      PASSWORD_TAG.grant,
    ) as PasswordGrant;
    assert.equal(pw.grant(lock, ws, owner.sub, owner.email, grant1), null);
    const a2 = JSON.parse(await pw.ask(sessionDel, { name: "Pending Key", reason: "test", mode: "env" }));
    assert.equal(pw.carried().held.length, 1);
    assert.equal(pw.carried().boxes.length, 1);
    const outboxBefore = cardOutcomeHeads(store.db, "0").length;
    emitted.length = 0;

    // 2. Delete the unarchived session directly via Store.deleteSession.
    store.deleteSession(sessionDel);

    const row1 = store.db
      .prepare("SELECT status, json_extract(body, '$.revokedAt') AS revoked_at FROM password_requests WHERE id = ?")
      .get(req1.id) as { status: string; revoked_at: unknown };
    const row2 = store.db
      .prepare("SELECT status, json_extract(body, '$.archivePendingNotify') AS notify_flag, json_extract(body, '$.cardTs') AS card_ts FROM password_requests WHERE id = ?")
      .get(a2.request) as { status: string; notify_flag: unknown; card_ts: string };
    assert.equal(row1.status, "granted");
    assert.ok(row1.revoked_at !== null && row1.revoked_at !== undefined, "revokedAt set on deleteSession");
    assert.equal(row2.status, "withdrawn", "pending request withdrawn on deleteSession");
    assert.equal(row2.notify_flag, null, "archivePendingNotify cleared by sessionRemoved listener");
    assert.equal(pw.carried().held.length, 0, "in-memory held grant dropped");
    assert.equal(pw.carried().boxes.length, 0, "in-memory box dropped");
    assert.ok(emitted.some((e) => e.id === a2.request && e.status === "withdrawn"), "password-request withdrawn event emitted");
    await assert.rejects(
      pw.run(sessionDel, { grant: req1.id, command: "echo hi", workspace: dir }),
      /no active password grant/,
    );

    // Card for req2 is closed in closed_cards and queued in card_outbox with withdrawn outcome.
    const cardEntry = store.db
      .prepare("SELECT n FROM entries WHERE thread = ? AND ts = ? AND kind = 'message'")
      .get(thread, row2.card_ts) as { n: number };
    assert.equal(
      (store.db.prepare("SELECT COUNT(*) AS n FROM closed_cards WHERE thread = ? AND n = ?").get(thread, cardEntry.n) as { n: number }).n,
      1,
      "pending password card closed in closed_cards",
    );
    const heads = cardOutcomeHeads(store.db, "0");
    assert.ok(heads.length > outboxBefore, "withdrawn outcome queued in card_outbox");
    const withdrawnHead = heads.find((h) => h.thread === thread && h.ts === row2.card_ts);
    assert.ok(withdrawnHead, "found queued outcome for pending password card");
    assert.equal(withdrawnHead.field, "password");
    assert.equal(withdrawnHead.close, true);
    assert.deepEqual(withdrawnHead.outcome, { status: "withdrawn" });

    // Once handover finishes, CardOutcomeWorker drains outbox and restates the card.
    const drained = Promise.withResolvers<void>();
    const off = store.subscribe((c) => {
      if (c.type === "thread" && c.id === thread && c.entries.length > 0 && cardOutcomeHeads(store.db, "0").length === 0) {
        drained.resolve();
      }
    });
    try {
      prior.resolve();
      await drained.promise;
    } finally {
      off();
    }
    const lastEdit = store.db
      .prepare("SELECT card FROM entries WHERE thread = ? AND kind = 'edit' AND target = ? ORDER BY n DESC LIMIT 1")
      .get(thread, cardEntry.n) as { card: string };
    assert.deepEqual(JSON.parse(lastEdit.card).password.outcome, { status: "withdrawn" });
  } finally {
    prior.resolve();
    await worker.close();
    await pw.close();
    proxy.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

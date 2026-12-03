// End-to-end tests for third-party password-manager requests, cards, signed grants/denials,
// lock-device verification, generic secret-run execution, and handover (with a fake device).
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync as mkdtempFs, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, type LockState, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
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
import { stationLang, tr } from "../src/ops/i18n.ts";
import type { Refusal } from "../src/passwords/keeper.ts";
import { Passwords } from "../src/passwords/passwords.ts";
import { routes as passwordRoutes } from "../src/api/routes/passwords.ts";
import { Proxy } from "../src/secret-run/proxy.ts";

/// The words of a refusal of a decision (a keeper's is a string, a request's own a code with its words).
const said = (r: Refusal | null): string => (r === null ? "" : typeof r === "string" ? r : r.text);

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
      for (const s of subscribers) s({ type: "archived", key: session });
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
    assert.match(said(pw.grant(lock, ws, owner.sub, owner.email, wrongTag)), /signature is invalid/);

    // Different user signing on their own device must be rejected
    const wrongSigner = bob.signObj(baseGrant, PASSWORD_TAG.grant) as PasswordGrant;
    assert.match(said(pw.grant(lock, ws, owner.sub, owner.email, wrongSigner)), /device of the owner currently on their lock/);

    // Cross-workspace viewer cannot approve a request belonging to another workspace
    const goodGrant = owner.signObj(baseGrant, PASSWORD_TAG.grant) as PasswordGrant;
    assert.deepEqual((pw.grant(lock, "ws_other", owner.sub, owner.email, goodGrant) as { code: unknown }).code, { key: "station.refused.request.gone" });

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
      viewer: { workspace: ws, sub: owner.sub, email: owner.email, device: owner.deviceId } as any,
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
    await pw2.close();
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-layer fixed vector: Node PasswordKeeper accepts client-format grant & denial, and vault ids never start with p_", async () => {
  // Deterministic vector shared verbatim with `client/core-ts/test/passwords.test.ts` and
  // `pion/station-main/packages/station_passwords/src/passwords_test.pion`.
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

  // Vault grant/request IDs always start with `r_` (`r_<ULID>`), never `p_`, so `p_` prefix dispatch cannot misroute.
  const vaultSecretsSrc = readFileSync(join(import.meta.dirname, "../src/vault/secrets.ts"), "utf8");
  const idMatches = [...vaultSecretsSrc.matchAll(/const id = `([^`]+)`/g)].map((m) => m[1]);
  assert.ok(idMatches.length > 0, "found vault request id templates");
  for (const tpl of idMatches) {
    assert.ok(/^[rnx]_/.test(tpl), `vault request id template must start with r_, n_, or x_, got: ${tpl}`);
    assert.ok(!tpl.startsWith("p_"), `vault request id template must never start with p_: ${tpl}`);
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
    assert.match(said(pw.grant(lock, ws, owner.sub, owner.email, wrongKindGrant)), /requires a token item/);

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
    assert.deepEqual((pw.grant(lock, ws, owner.sub, owner.email, oldGrant) as { code: unknown }).code, { key: "station.refused.request.expired" });
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("password routes refuse with an errorCode beside the legacy code", async () => {
  const db = new DatabaseSync(":memory:");
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-codes-"));
  const ws = "ws_test";
  const owner = fakeDevice("u_alice", "alice@example.com", "dev-alice");
  const { hub } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => 1_795_945_000_000);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => 1_795_945_000_000, hub, proxy });
  const ask = async (lock: LockState | null, path: string, body: string) => {
    const rt = passwordRoutes({ passwords: pw, lock: () => lock }).find((r) => r.method === "POST" && r.pattern.test(path))!;
    const answer = await rt.handle({ method: "POST", path, body: Buffer.from(body), lang: "en", viewer: { workspace: ws, sub: owner.sub, email: owner.email, device: owner.deviceId } } as any, []);
    return { status: answer.status, json: JSON.parse(answer.body.toString("utf8")) };
  };
  try {
    const noLock = await ask(null, "/passwords/grants", "{}");
    assert.equal(noLock.status, 409);
    assert.equal(noLock.json.code, "password_needs_lock");
    assert.deepEqual(noLock.json.errorCode, { key: "station.refused.password.needsLock" });
    assert.match(noLock.json.error, /security mode/);
    const notJson = await ask(lockWith([owner]), "/passwords/denials", "nope");
    assert.equal(notJson.status, 400);
    assert.equal(notJson.json.code, "password_invalid");
    assert.deepEqual(notJson.json.errorCode, { key: "station.refused.badRequest", args: { status: 400 } });
    // a request of another workspace is none here: its own key, its words in the asker's language
    const gone = await ask(lockWith([owner]), "/passwords/denials", JSON.stringify({ request: "nope" }));
    assert.equal(gone.status, 409);
    assert.equal(gone.json.code, "password_refused");
    assert.deepEqual(gone.json.errorCode, { key: "station.refused.request.gone" });
  } finally {
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a request decided already is refused with the key of how it ended, on the keeper's and the routes' side", async () => {
  const { PasswordKeeper } = await import("../src/passwords/keeper.ts");
  const ws = "ws_test";
  const owner = fakeDevice("u_alice", "alice@example.com", "dev-alice");
  const lock = lockWith([owner]);
  const keeper = new PasswordKeeper(() => 1_795_945_000);
  const request = (status: "pending" | "granted" | "denied" | "expired" | "withdrawn") => ({
    id: "p_ended", ws, session: "chat:c-1", chat: "1", owner: owner.email, query: "q", reason: "r", mode: "env" as const, hosts: [], box: "x", at: 1_795_944_000, status,
  });
  const deny = owner.signObj({ v: 1 as const, ws, request: "p_ended", at: 1_795_944_100 }, PASSWORD_TAG.deny) as PasswordDeny;
  const grant = owner.signObj({ v: 1 as const, ws, request: "p_ended", at: 1_795_944_100 }, PASSWORD_TAG.grant) as unknown as PasswordGrant;
  for (const status of ["granted", "denied", "expired", "withdrawn"] as const) {
    const key = `station.refused.request.${status}`;
    const denied = keeper.verifyDeny(lock, request(status), deny, owner.sub) as { text: string; code: unknown };
    assert.deepEqual(denied.code, { key });
    assert.equal(denied.text, tr(stationLang(), key));
    const accepted = keeper.prepareAccept(lock, request(status), { ...grant, v: 1, mode: "env" } as PasswordGrant, owner.sub) as { code: unknown };
    assert.notEqual(typeof accepted, "function");
    assert.deepEqual(typeof accepted === "string" ? null : accepted.code, { key });
  }
  keeper.close();

  const db = new DatabaseSync(":memory:");
  const dir = mkdtempFs(join(tmpdir(), "sf-pw-ended-"));
  const { hub } = fakeHub(ws, owner.email);
  const proxy = new Proxy(join(dir, "proxy"), () => 1_795_945_000_000);
  const pw = new Passwords({ db, data: dir, home: () => ws, now: () => 1_795_945_000_000, hub, proxy });
  const ask = async (path: string, body: object, lang: "en" | "zh" = "en") => {
    const rt = passwordRoutes({ passwords: pw, lock: () => lock }).find((r) => r.method === "POST" && r.pattern.test(path))!;
    const answer = await rt.handle({ method: "POST", path, body: Buffer.from(JSON.stringify(body)), lang, viewer: { workspace: ws, sub: owner.sub, email: owner.email, device: owner.deviceId } } as any, []);
    return { status: answer.status, json: JSON.parse(answer.body.toString("utf8")) };
  };
  try {
    const asked = JSON.parse(await pw.ask("chat:c-1", { name: "Token", uri: "https://example.com", reason: "r", command: "curl", mode: "env", env: "T" }));
    const id = asked.request as string;
    const signed = owner.signObj({ v: 1 as const, ws, request: id, at: Math.floor(1_795_945_000_000 / 1000) }, PASSWORD_TAG.deny);
    assert.deepEqual((await ask("/passwords/denials", signed)).json, { ok: true });
    // (denied now: the same decision again says so beside the page's own code, its words in every language the English an
    // older core matches for a request's end, ops/notice-code.ts `OLD_CORE_ENGLISH`; a new core says the code)
    for (const lang of ["en", "zh"] as const) {
      const again = await ask("/passwords/denials", signed, lang);
      assert.equal(again.status, 409);
      assert.deepEqual(again.json, { error: "the request is denied", errorCode: { key: "station.refused.request.denied" }, code: "password_refused" });
    }
    const granted = await ask("/passwords/grants", { v: 1, ws, request: id });
    assert.deepEqual(granted.json.errorCode, { key: "station.refused.request.denied" });
    // (a protocol's refusal keeps its English cause under the generic code)
    const other = JSON.parse(await pw.ask("chat:c-1", { name: "Token two", uri: "https://example.com", reason: "r", command: "curl", mode: "env", env: "T" }));
    const bad = await ask("/passwords/grants", { v: 2, ws, request: other.request });
    assert.deepEqual(bad.json, { error: "a grant is {v: 1, …}", errorCode: { key: "station.refused.conflict", args: { status: 409 } }, code: "password_refused" });
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// End-to-end tests for third-party password-manager requests, cards, signed grants/denials,
// lock-device verification, generic secret-run execution, and handover (with a fake device).
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync as mkdtempFs, rmSync } from "node:fs";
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
import { Passwords } from "../src/passwords/passwords.ts";
import { routes as passwordRoutes } from "../src/api/routes/passwords.ts";
import { Proxy } from "../src/secret-run/proxy.ts";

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
  const subscribers: ((c: { type: string; key?: string }) => void)[] = [];
  const archived = new Set<string>();
  let seq = 0;
  return {
    notifications,
    withdrawn,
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
        insertMessage() {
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
  const { hub, notifications } = fakeHub(ws, owner.email);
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
    assert.match(pw.grant(lock, owner.sub, owner.email, wrongTag) ?? "", /signature is invalid/);

    // Different user signing on their own device must be rejected
    const wrongSigner = bob.signObj(baseGrant, PASSWORD_TAG.grant) as PasswordGrant;
    assert.match(pw.grant(lock, owner.sub, owner.email, wrongSigner) ?? "", /device of the owner currently on their lock/);

    // Valid grant from owner's device on lock succeeds
    const goodGrant = owner.signObj(baseGrant, PASSWORD_TAG.grant) as PasswordGrant;
    assert.equal(pw.grant(lock, owner.sub, owner.email, goodGrant), null);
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
  const { hub, notifications } = fakeHub(ws, owner.email);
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
    assert.equal(pw2.grant(lock, owner.sub, owner.email, grant3), null);
    const out = await pw2.run("chat:c-3", {
      grant: req3.id,
      command: 'printf "%s:%s" "$STILLFAIL_USERNAME" "$STILLFAIL_SECRET"',
      workspace: dir,
    });
    assert.match(out, /dbadmin:\[已隐藏\]/);
    await pw2.close();
  } finally {
    await pw.close();
    proxy.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

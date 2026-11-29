// Generic one-time secret (`secret_once` / `POST /vault/once`):
// - App-signed `OnceGrant` (using `client/core-ts/src/vault/crypto.ts` `sign(..., TAG.once)` and `sealWith(..., onceContext)`)
//   verified and accepted by Node station `Keeper` + `Secrets`.
// - `action: "fetch"` executes `fetch_command` on station, never persists the secret to SQLite, enforces exact approved
//   `command` in `secret_run`, scrubs output, and consumes the grant on first use.
// - Failed `fetch_command` returns `{ ok: false, fetchError }`, keeps the request pending, updates the card with the error,
//   and allows manual fallback (`action: "typed"` with X25519-sealed secret under `onceContext`).
// - `grant()` (`POST /vault/grants`) refuses `once` requests; `deny()` enforces `ownerOnly`.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { TAG as APP_TAG, type Sig, onceContext as appOnceContext, seal, signedBytes } from "../src/vault/crypto.ts";
import { type Entry, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import { HIDDEN } from "../src/secret-run/scrub.ts";
import { describeOnceSource } from "../src/vault/once-display.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";

function makeSigner() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  const id = `ed25519:${hex}`;
  return {
    hex,
    id,
    signBytes: (bytes: Uint8Array) => nodeSign(null, Buffer.from(bytes), key).toString("hex"),
  };
}

function appSign<T extends Record<string, unknown>>(
  body: T,
  tag: string,
  signer: ReturnType<typeof makeSigner>,
): T & { sig: Sig } {
  return { ...body, sig: { key: signer.id, alg: "Ed25519", sig: signer.signBytes(signedBytes(body, tag)) } };
}

function appSealWith(box: string, plain: Uint8Array, ctx: string, _seed?: Uint8Array) {
  return seal(box, plain, ctx);
}

function makeWorld() {
  const alice = makeSigner();
  const bob = makeSigner();
  const aliceDev = randomBytes(32).toString("hex");
  const bobDev = randomBytes(32).toString("hex");
  const body = {
    owner: "alice",
    origins: ["https://app.still.fail"],
    rp_id: "app.still.fail",
    cloud_keys: { keys: [] },
    members: [
      { sub: "alice", email: "alice@example.com", role: "owner" },
      { sub: "bob", email: "bob@example.com", role: "member" },
    ],
    devices: [
      { id: aliceDev, sub: "alice", kind: "app", label: "alice-phone", sign_key: alice.id },
      { id: bobDev, sub: "bob", kind: "app", label: "bob-phone", sign_key: bob.id },
    ],
    passkeys: [],
    stations: [],
    gateways: [],
  };
  const e = { v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const state = genesis({
    ...e,
    sig: { key: alice.id, alg: "Ed25519" as const, sig: alice.signBytes(lockBytes(entryHash(e as Entry))) },
  });
  return { alice, bob, state };
}

function makeSecrets(state: ReturnType<typeof makeWorld>["state"]) {
  const dir = mkdtempSync(join(tmpdir(), "sf-vault-once-"));
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const notified: [string, string][] = [];
  const hub = {
    store: {
      getSession: (k: string) => (k === "s1" ? { key: "s1", ws: null, workspace: dir, archivedAt: null } : null),
      starter: () => "alice@example.com",
      latestThread: () => null,
      withdrawCard: () => true,
      subscribe: () => () => {},
    },
    notify: (k: string, text: string) => {
      notified.push([k, text]);
    },
  };
  const secrets = new Secrets({
    db,
    vaults,
    plain,
    home: () => WS,
    hub: hub as never,
    data: dir,
    lock: () => state,
    now: () => 2_000_000,
  });
  return {
    dir,
    db,
    secrets,
    notified,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("secret_once fetch flow: app-signed OnceGrant executes fetch_command, enforces exact command, scrubs output, consumes once, and never persists to SQLite", async () => {
  const w = makeWorld();
  const env = makeSecrets(w.state);
  try {
    const secretVal = "once_tok_super_secret_987654321";
    const approvedCmd = `printf "seen=%s" "$MY_ONCE_TOK"`;
    const askedText = await env.secrets.askOnce("s1", {
      mode: "env",
      kind: "token",
      env: "MY_ONCE_TOK",
      fetchCommand: `printf '%s\\n' '${secretVal}'`,
      command: approvedCmd,
      cwd: env.dir,
      reason: "Call staging API once",
      hosts: [],
    });
    assert.match(askedText, /Asked for a one-time secret/);
    const [req] = env.secrets.pending(WS, w.state, { sub: "alice", email: "alice@example.com" });
    assert.ok(req, "alice should see pending secret_once request");
    const reqId = req.id;
    assert.equal(req.status, "pending");
    assert.equal(req.once?.kind, "token");
    assert.equal(req.once?.env, "MY_ONCE_TOK");
    assert.deepEqual(env.secrets.pending(WS, w.state, { sub: "bob", email: "bob@example.com" }), [], "only owner sees secret_once request");

    // Regular POST /vault/grants must refuse a secret_once request.
    const badRegular = env.secrets.grant(w.state, "alice", {
      v: 1,
      ws: WS,
      request: reqId,
      vault: "",
      item: "",
      mode: "env",
      hosts: [],
      scope: "once",
      exp: 3000,
      secret: "dummy",
      at: 2000,
      sig: { key: w.alice.id, alg: "Ed25519", sig: "00".repeat(64) },
    });
    assert.match(String(badRegular), /one-time secret|vault\/once/);

    // Bob (not the requester/owner) cannot approve alice's one-time request.
    const bobGrant = appSign(
      { v: 1 as const, ws: WS, request: reqId, action: "fetch" as const, mode: "env" as const, hosts: [], at: 2000 },
      APP_TAG.once,
      w.bob,
    );
    const bobRes = await env.secrets.approveOnce(w.state, "bob", "bob@example.com", bobGrant);
    assert.equal(typeof bobRes, "string");

    // Alice signs OnceGrant using client/core-ts's `sign(..., TAG.once)`.
    const aliceGrant = appSign(
      { v: 1 as const, ws: WS, request: reqId, action: "fetch" as const, mode: "env" as const, hosts: [], at: 2000 },
      APP_TAG.once,
      w.alice,
    );
    const res = await env.secrets.approveOnce(w.state, "alice", "alice@example.com", aliceGrant);
    assert.deepEqual(res, { ok: true });
    assert.equal(env.db.prepare("SELECT status FROM vault_requests WHERE ws=? AND id=?").get(WS, reqId)?.status, "granted");

    // Nothing persisted to vault_grants table in SQLite.
    const persisted = env.db.prepare("SELECT COUNT(*) AS n FROM vault_grants").get() as { n: number };
    assert.equal(persisted.n, 0);

    // Mismatched command is strictly refused (and does NOT consume the grant).
    await assert.rejects(
      () => env.secrets.run("s1", { grant: reqId, command: "echo wrong-command", cwd: env.dir }),
      /command does not match/,
    );

    // Exact approved command runs, injects MY_ONCE_TOK, and scrubs the secret from stdout!
    const ran = await env.secrets.run("s1", {
      grant: reqId,
      command: approvedCmd,
      cwd: env.dir,
    });
    assert.ok(!ran.includes(secretVal), "output must never contain raw secret");
    assert.ok(ran.includes(HIDDEN), "output must contain scrubbed placeholder");

    // Grant is consumed after a single run: second execution is refused.
    await assert.rejects(
      () => env.secrets.run("s1", { grant: reqId, command: approvedCmd, cwd: env.dir }),
      /no grant|not held|no active grant|unknown|grant/i,
    );
  } finally {
    env.cleanup();
  }
});


test("secret_once failed fetch_command keeps request pending with fetchError and allows manual app-sealed fallback", async () => {
  const w = makeWorld();
  const env = makeSecrets(w.state);
  try {
    const approvedCmd = `printf "pw=%s" "$MANUAL_TOK"`;
    await env.secrets.askOnce("s1", {
      mode: "env",
      kind: "token",
      env: "MANUAL_TOK",
      fetchCommand: "echo 'vault is locked' >&2; exit 1",
      command: approvedCmd,
      cwd: env.dir,
      reason: "Deploy preview",
      hosts: [],
    });
    const [req] = env.secrets.pending(WS, w.state, { sub: "alice", email: "alice@example.com" });
    assert.ok(req);
    const reqId = req.id;

    // 1. Fetch fails -> returns { ok: false, fetchError }, request stays pending.
    const fetchGrant = appSign(
      { v: 1 as const, ws: WS, request: reqId, action: "fetch" as const, mode: "env" as const, hosts: [], at: 2000 },
      APP_TAG.once,
      w.alice,
    );
    const failed = await env.secrets.approveOnce(w.state, "alice", "alice@example.com", fetchGrant);
    assert.equal(typeof failed, "object");
    assert.equal((failed as { ok: boolean }).ok, false);
    assert.match((failed as { fetchError: string }).fetchError, /vault is locked/);
    const [stillPending] = env.secrets.pending(WS, w.state, { sub: "alice", email: "alice@example.com" });
    assert.ok(stillPending);
    assert.equal(stillPending.status, "pending");
    assert.match(stillPending.once?.fetchError ?? "", /vault is locked/);

    // 2. Manual fallback: app seals secret with `sealWith(..., onceContext(ws, reqId))` and signs `action: "typed"`.
    const manualSecret = "manual_secret_value_xyz12345";
    const plainBytes = Buffer.from(JSON.stringify({ kind: "token", name: "", fields: { value: manualSecret } }));
    const sealed = appSealWith(stillPending.box, plainBytes, appOnceContext(WS, reqId), randomBytes(32));
    const typedGrant = appSign(
      { v: 1 as const, ws: WS, request: reqId, action: "typed" as const, mode: "env" as const, hosts: [], secret: sealed, at: 2001 },
      APP_TAG.once,
      w.alice,
    );
    const ok = await env.secrets.approveOnce(w.state, "alice", "alice@example.com", typedGrant);
    assert.deepEqual(ok, { ok: true });
    assert.equal(env.db.prepare("SELECT status FROM vault_requests WHERE ws=? AND id=?").get(WS, reqId)?.status, "granted");

    // 3. Approved command executes with manual secret and scrubs it.
    const ran = await env.secrets.run("s1", {
      grant: reqId,
      command: approvedCmd,
      cwd: env.dir,
    });
    assert.ok(!ran.includes(manualSecret));
    assert.ok(ran.includes(HIDDEN));
  } finally {
    env.cleanup();
  }
});


test("secret_once fetch_env: passes BW_SESSION to fetch_command without persisting or leaking value, and localizes fetchError in zh and en", async () => {
  const w = makeWorld();
  const env = makeSecrets(w.state);
  try {
    const bwSession = "bw_session_super_secret_token_42";
    const fetchedVal = "fetched_from_bw_99887766";
    const approvedCmd = `printf "got=%s" "$BW_TOK"`;

    // 1. Failing fetch_command that echoes $BW_SESSION to stderr: value must be scrubbed, error localized in zh & en.
    await env.secrets.askOnce("s1", {
      mode: "env",
      kind: "token",
      env: "BW_TOK",
      fetchCommand: `printf "bad session %s\\n" "$BW_SESSION" >&2; exit 2`,
      fetchEnv: { BW_SESSION: bwSession },
      command: approvedCmd,
      cwd: env.dir,
      reason: "Test fetch_env scrubbing and i18n",
      hosts: [],
    });
    const [reqFail] = env.secrets.pending(WS, w.state, { sub: "alice", email: "alice@example.com" });
    assert.ok(reqFail);
    assert.deepEqual(reqFail.once?.fetchEnvNames, ["BW_SESSION"]);
    // Ensure fetch_env value NEVER appears in SQLite vault_requests body or audit log.
    const rawRow = env.db.prepare("SELECT body FROM vault_requests WHERE ws=? AND id=?").get(WS, reqFail.id) as { body: string };
    assert.ok(!rawRow.body.includes(bwSession), "fetch_env value must never be stored in vault_requests");
    assert.ok(rawRow.body.includes("BW_SESSION"), "only variable name should be stored");

    const grantFail = appSign(
      { v: 1 as const, ws: WS, request: reqFail.id, action: "fetch" as const, mode: "env" as const, hosts: [], at: 2000 },
      APP_TAG.once,
      w.alice,
    );
    const zhErr = (await env.secrets.approveOnce(w.state, "alice", "alice@example.com", grantFail, "zh")) as { ok: boolean; fetchError: string };
    assert.equal(zhErr.ok, false);
    assert.match(zhErr.fetchError, /取值命令退出码 2/);
    assert.ok(!zhErr.fetchError.includes(bwSession), "zh fetchError must scrub fetch_env value");
    assert.ok(zhErr.fetchError.includes(HIDDEN), "zh fetchError must contain scrubbed placeholder");

    const enErr = (await env.secrets.approveOnce(w.state, "alice", "alice@example.com", grantFail, "en")) as { ok: boolean; fetchError: string };
    assert.equal(enErr.ok, false);
    assert.match(enErr.fetchError, /Fetch command exited with code 2/);
    assert.ok(!enErr.fetchError.includes(bwSession), "en fetchError must scrub fetch_env value");

    // 2. Succeeding fetch_command that requires $BW_SESSION to print the secret.
    await env.secrets.askOnce("s1", {
      mode: "env",
      kind: "token",
      env: "BW_TOK",
      fetchCommand: `test "$BW_SESSION" = "${bwSession}" && printf '%s\\n' '${fetchedVal}'`,
      fetchEnv: { BW_SESSION: bwSession },
      command: approvedCmd,
      cwd: env.dir,
      reason: "Read staging token via bw",
      hosts: [],
    });
    const pendingAll = env.secrets.pending(WS, w.state, { sub: "alice", email: "alice@example.com" });
    const reqOk = pendingAll.find((r) => r.id !== reqFail.id)!;
    assert.ok(reqOk);
    assert.deepEqual(reqOk.once?.fetchEnvNames, ["BW_SESSION"]);
    const grantOk = appSign(
      { v: 1 as const, ws: WS, request: reqOk.id, action: "fetch" as const, mode: "env" as const, hosts: [], at: 2001 },
      APP_TAG.once,
      w.alice,
    );
    const resOk = await env.secrets.approveOnce(w.state, "alice", "alice@example.com", grantOk, "en");
    assert.deepEqual(resOk, { ok: true });
    const ran = await env.secrets.run("s1", { grant: reqOk.id, command: approvedCmd, cwd: env.dir });
    assert.ok(!ran.includes(fetchedVal));
    assert.ok(ran.includes(HIDDEN));
  } finally {
    env.cleanup();
  }
});


test("describeOnceSource: parses 1Password, Bitwarden, pass, keychain, custom command, and manual entry", () => {
  assert.deepEqual(describeOnceSource("op read 'op://Work/Stripe/api_key'"), { icon: "shield-check", source: "1Password", item: "Stripe / api_key" });
  assert.deepEqual(describeOnceSource("bw get password stripe-prod"), { icon: "shield-check", source: "Bitwarden", item: "stripe-prod" });
  assert.deepEqual(describeOnceSource("pass show work/stripe-api"), { icon: "shield-check", source: "pass", item: "work/stripe-api" });
  assert.deepEqual(describeOnceSource("security find-generic-password -s stripe-api -w"), { icon: "key", source: "keychain", item: "stripe-api" });
  assert.deepEqual(describeOnceSource("my-custom-script --token"), { icon: "terminal", source: "", item: "" });
  assert.deepEqual(describeOnceSource(undefined), { icon: "key", source: "", item: "" });
});

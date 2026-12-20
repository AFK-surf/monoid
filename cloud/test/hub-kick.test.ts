import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import esbuild from "esbuild";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import type { Env } from "../src/env.ts";
import {
  CREDENTIAL_ISSUER,
  HUB_KICK_JWT_TYPE,
  HUB_KICK_MAX_BODY_BYTES,
  HUB_KICK_TTL_SEC,
  generateHubSigningSeed,
  hubKickUrl,
  hubPublicKeyFromSeed,
  signHubJwtWithSeed,
  signHubKickJwtWithSeed,
  validKeyHex,
} from "../src/grants.ts";
import { MOVE_SKIPPED } from "../src/directory/types.ts";
import { harness, type OutboundRequest, type PushAnswer } from "./harness.ts";
import { enroll, json, later, orgSetUp, stationKey } from "./org-fixture.ts";

type HubKeyEntry = { kid: string; alg?: string; public_key: string };

type KickVerificationResult =
  | { ok: true; header: Record<string, unknown>; payload: Record<string, unknown> }
  | { ok: false; status: number; reason: string };

function b64urlDecodeStrict(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const buf = Buffer.from(padded, "base64");
  if (buf.toString("base64url") !== text) return null;
  return new Uint8Array(buf);
}

/** Strict Contract A v1 verifier matching W5 Cue's `POST /v1/hub/kick` validation rules. */
function verifyKickJws(
  rawBody: string | Uint8Array,
  expectedAud: string,
  keys: HubKeyEntry[],
  nowSec: number,
): KickVerificationResult {
  const bytes = typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
  if (bytes.byteLength > HUB_KICK_MAX_BODY_BYTES) return { ok: false, status: 413, reason: "too_large" };
  const token = typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody);
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { ok: false, status: 400, reason: "malformed_jws" };
  }
  const headBytes = b64urlDecodeStrict(parts[0]!);
  const bodyBytes = b64urlDecodeStrict(parts[1]!);
  const sigBytes = b64urlDecodeStrict(parts[2]!);
  if (!headBytes || !bodyBytes || !sigBytes) return { ok: false, status: 400, reason: "malformed_b64url" };

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(headBytes));
    payload = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return { ok: false, status: 400, reason: "malformed_json" };
  }

  if (header.alg !== "ML-DSA-87") return { ok: false, status: 401, reason: "bad_alg" };
  if (header.typ !== HUB_KICK_JWT_TYPE) return { ok: false, status: 401, reason: "bad_typ" };
  if (typeof header.kid !== "string" || header.kid.length === 0) return { ok: false, status: 401, reason: "missing_kid" };

  const matched = keys.find((k) => k.kid === header.kid);
  if (!matched) return { ok: false, status: 401, reason: "unknown_kid" };
  const pubBytes = b64urlDecodeStrict(matched.public_key);
  if (!pubBytes || pubBytes.length !== 2592 || sigBytes.length !== 4627) {
    return { ok: false, status: 401, reason: "bad_key_or_sig_length" };
  }

  const ok = ml_dsa87.verify(sigBytes, new TextEncoder().encode(`${parts[0]}.${parts[1]}`), pubBytes);
  if (!ok) return { ok: false, status: 401, reason: "bad_signature" };

  const required = ["iss", "aud", "sub", "workspace", "device", "cutoff", "iat", "exp", "jti"];
  for (const field of required) {
    if (!(field in payload) || payload[field] === undefined || payload[field] === null) {
      return { ok: false, status: 401, reason: "missing_field" };
    }
  }
  if (payload.iss !== CREDENTIAL_ISSUER) return { ok: false, status: 401, reason: "bad_iss" };
  if (payload.aud !== expectedAud) return { ok: false, status: 401, reason: "bad_aud" };
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.startsWith("cli-")) {
    return { ok: false, status: 401, reason: "bad_sub" };
  }
  if (typeof payload.workspace !== "string" || payload.workspace.length === 0) {
    return { ok: false, status: 401, reason: "bad_workspace" };
  }
  if (payload.device !== "*" && !validKeyHex(payload.device)) {
    return { ok: false, status: 401, reason: "bad_device" };
  }
  if (typeof payload.jti !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(payload.jti)) {
    return { ok: false, status: 401, reason: "bad_jti" };
  }

  const cutoff = payload.cutoff;
  const iat = payload.iat;
  const exp = payload.exp;
  if (!Number.isSafeInteger(cutoff) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) {
    return { ok: false, status: 401, reason: "non_integer_time" };
  }
  if ((cutoff as number) > (iat as number)) return { ok: false, status: 401, reason: "cutoff_after_iat" };
  if ((iat as number) > nowSec + 5) return { ok: false, status: 401, reason: "iat_in_future" };
  if (nowSec >= (exp as number) + 5) return { ok: false, status: 401, reason: "expired" };
  if ((exp as number) - (iat as number) > 120 || (exp as number) <= (iat as number)) {
    return { ok: false, status: 401, reason: "bad_ttl" };
  }

  return { ok: true, header, payload };
}

test("golden vectors fixture: Contract A v1 ML-DSA-87 vectors verify and reject as specified", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/hub-kick-vectors.json", import.meta.url), "utf8"));
  assert.equal(fixture.seed_hex, "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20");
  assert.equal(fixture.kid, "k-test-v1");
  assert.equal(fixture.aud, "http://127.0.0.1:18080/v1/hub/kick");
  assert.equal(fixture.sub, "acc_test_1");
  assert.equal(fixture.workspace, "ws_ent_1");
  assert.equal(fixture.device, "*");
  assert.equal(fixture.cutoff, 1700000000);
  assert.equal(fixture.iat, 1700000005);
  assert.equal(fixture.exp, 1700000065);
  assert.equal(fixture.jti, "0123456789abcdefghijkl");

  const seedB64 = Buffer.from(fixture.seed_hex, "hex").toString("base64url");
  assert.equal(hubPublicKeyFromSeed(seedB64), fixture.public_key_b64url);
  assert.equal(fixture.public_key_bytes, 2592);
  assert.equal(fixture.signature_bytes, 4627);

  const keys: HubKeyEntry[] = [{ kid: fixture.kid, public_key: fixture.public_key_b64url }];

  const validRes = verifyKickJws(fixture.valid.token, fixture.aud, keys, fixture.valid.now_sec);
  assert.equal(validRes.ok, true);
  if (validRes.ok) {
    assert.equal(validRes.header.kid, fixture.kid);
    assert.equal(validRes.header.typ, HUB_KICK_JWT_TYPE);
    assert.equal(validRes.payload.sub, fixture.sub);
    assert.equal(validRes.payload.workspace, fixture.workspace);
    assert.equal(validRes.payload.device, "*");
    assert.equal(validRes.payload.cutoff, fixture.cutoff);
    assert.equal(validRes.payload.iat, fixture.iat);
    assert.equal(validRes.payload.exp, fixture.exp);
    assert.equal(validRes.payload.jti, fixture.jti);
  }

  const explicitRes = verifyKickJws(fixture.valid_explicit_device.token, fixture.aud, keys, fixture.valid_explicit_device.now_sec);
  assert.equal(explicitRes.ok, true);
  if (explicitRes.ok) {
    assert.equal(explicitRes.payload.device, fixture.explicit_device);
    assert.equal(validKeyHex(explicitRes.payload.device), true);
  }

  const expectedInvalidNames = [
    "tampered_payload",
    "tampered_signature",
    "expired",
    "wrong_aud",
    "wrong_typ",
    "wrong_kid",
    "missing_field",
    "cutoff_after_iat",
  ] as const;
  for (const name of expectedInvalidNames) {
    const vec = fixture.invalid[name];
    assert.ok(vec, `missing invalid vector ${name}`);
    const res = verifyKickJws(vec.token, fixture.aud, keys, vec.now_sec);
    assert.equal(res.ok, false, `vector ${name} must be rejected`);
    if (!res.ok) {
      assert.equal(res.status, vec.expected_status, `vector ${name} status`);
      assert.equal(res.reason, vec.reason, `vector ${name} reason`);
    }
  }

  assert.equal(MOVE_SKIPPED.has("hub_kick_outbox"), true);
  assert.equal(MOVE_SKIPPED.has("hub_kick_cutoffs"), true);
});

test("hubKickUrl and signHubKickJwtWithSeed enforce URL normalization and claim guards", () => {
  assert.equal(hubKickUrl("wss://hub.example.test/v1/hub/ws"), "https://hub.example.test/v1/hub/kick");
  assert.equal(hubKickUrl("wss://hub.example.test:8443/custom/prefix/ws?a=1#frag"), "https://hub.example.test:8443/v1/hub/kick");
  assert.equal(hubKickUrl("ws://127.0.0.1:18080/v1/hub/ws", true), "http://127.0.0.1:18080/v1/hub/kick");
  assert.equal(hubKickUrl("ws://localhost:18080/v1/hub/ws", true), "http://localhost:18080/v1/hub/kick");
  assert.equal(hubKickUrl("ws://[::1]:18080/v1/hub/ws", true), "http://[::1]:18080/v1/hub/kick");
  assert.equal(hubKickUrl("ws://127.0.0.1:18080/v1/hub/ws", false), null);
  assert.equal(hubKickUrl("ws://hub.example.test/v1/hub/ws", true), null);
  assert.equal(hubKickUrl("wss://user:pass@hub.example.test/v1/hub/ws", true), null);
  assert.equal(hubKickUrl("https://203.0.113.10/v1/hub/ws", false), null);

  const seed = generateHubSigningSeed();
  const base = { aud: "https://hub.example.test/v1/hub/kick", sub: "acc_1", workspace: "ws_1", device: "*", cutoff: 1700000000, iat: 1700000005 };
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, sub: "cli-deadbeef" }, "k1"), /cli-/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, device: "ABCDEF".padEnd(64, "0") }, "k1"), /device/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, device: "not-hex" }, "k1"), /device/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, cutoff: 1700000010, iat: 1700000005 }, "k1"), /cutoff/);
  assert.throws(() => signHubKickJwtWithSeed(seed, base, ""), /kid/);
  assert.throws(() => signHubKickJwtWithSeed(seed, { ...base, workspace: "" }, "k1"), /workspace/);

  const signed = signHubKickJwtWithSeed(seed, base, "k1");
  assert.equal(signed.exp, base.iat + HUB_KICK_TTL_SEC);
  assert.match(signed.jti, /^[A-Za-z0-9_-]{22}$/);
});

test("enterprise Hub kick outbox: org suspend/remove/offboard/org-suspend, personal/off silence, no lazy keygen", async () => {
  const received: Array<{ url: string; method: string; contentType: string; body: string }> = [];
  const h = await harness({
    push: async (req: OutboundRequest) => {
      if (req.url === "https://hub.example.test/v1/hub/kick") {
        received.push({
          url: req.url,
          method: req.method,
          contentType: req.headers["content-type"] ?? "",
          body: Buffer.from(req.body).toString("utf8"),
        });
        return { status: 202, body: JSON.stringify({ accepted: true }) };
      }
      return { status: 404, body: "unexpected" };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, gus, mia, sub } = await orgSetUp(h);

    // Create org workspaces wsOn (will enable hub) and wsOff (kept disabled), plus personal workspace wsPersonal.
    const wsOn = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Ent On" }))).id as string;
    const wsOff = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Ent Off" }))).id as string;
    const wsPersonal = (await json(gus("POST", "/v1/workspaces", { name: "Personal" }))).id as string;

    // Invite mia to personal workspace too.
    const pInv = await json(gus("POST", `/v1/workspaces/${wsPersonal}/invitations`, { email: "mia@example.test", role: "member" }));
    await json(mia("POST", "/v1/invitations/accept", { token: pInv.token }));

    // Add IAM bindings for olga, mia and max in org workspaces.
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsOn}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsOn}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsOff}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsOn}/access`, { principal_type: "user", principal_id: sub.max, role: "member" }));

    // Before Hub config exists, removing a member MUST NOT lazily create a signing key in hub_config.
    const cfgBefore = await dir.sqlRows("SELECT id FROM hub_config");
    assert.equal(cfgBefore.length, 0);
    await json(gus("DELETE", `/v1/workspaces/${wsPersonal}/members/${sub.mia}`));
    await h.settled();
    assert.equal((await dir.sqlRows("SELECT id FROM hub_config")).length, 0, "must never lazily create hub signing key on revoke");
    assert.equal(received.length, 0);

    // Re-add mia to wsPersonal so we can verify personal workspaces still emit zero kicks when Hub IS enabled.
    const pInv2 = await json(gus("POST", `/v1/workspaces/${wsPersonal}/invitations`, { email: "mia@example.test", role: "member" }));
    await json(mia("POST", "/v1/invitations/accept", { token: pInv2.token }));

    // Configure Hub in allowlist mode, enable wsOn and wsPersonal (NOT wsOff).
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${wsOn}/hub`, { enabled: true }));
    await json(operator("POST", `/v1/admin/workspaces/${wsPersonal}/hub`, { enabled: true }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    // 1. Personal workspace member removal -> ZERO kicks.
    await json(gus("DELETE", `/v1/workspaces/${wsPersonal}/members/${sub.mia}`));
    await h.settled();
    assert.equal(received.length, 0, "personal workspace must never emit hub kick");

    // 2. Org suspend on mia: should emit kick ONLY for enabled enterprise wsOn, NOT disabled wsOff!
    const suspAt = h.now();
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();
    assert.equal(received.length, 1, "only enabled enterprise workspace wsOn emits kick on member suspend");
    assert.equal(received[0]!.url, "https://hub.example.test/v1/hub/kick");
    assert.equal(received[0]!.method, "POST");
    assert.equal(received[0]!.contentType, "application/jwt");
    const k1 = verifyKickJws(received[0]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, h.now());
    assert.equal(k1.ok, true);
    if (k1.ok) {
      assert.equal(k1.payload.sub, sub.mia);
      assert.equal(k1.payload.workspace, wsOn);
      assert.equal(k1.payload.device, "*");
      assert.equal(k1.payload.cutoff, suspAt);
      assert.equal(k1.payload.exp, (k1.payload.iat as number) + HUB_KICK_TTL_SEC);
    }

    // 3. Re-enable mia -> emits no kick.
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "active" }));
    await h.settled();
    assert.equal(received.length, 1, "re-activating emits no kick");

    // 4. Offboard max -> emits kick for wsOn.
    const offAt = await later(h, 5);
    await json(olga("POST", `/v1/orgs/${org}/members/${sub.max}/offboard`, { mode: "remove" }));
    await h.settled();
    assert.equal(received.length, 2, "offboard emits kick for wsOn");
    const k2 = verifyKickJws(received[1]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, offAt);
    assert.equal(k2.ok, true);
    if (k2.ok) {
      assert.equal(k2.payload.sub, sub.max);
      assert.equal(k2.payload.workspace, wsOn);
      assert.equal(k2.payload.cutoff, offAt);
    }

    // 5. Turn mode=off, suspend mia -> ZERO kicks.
    await json(operator("POST", "/v1/admin/hub", { mode: "off" }));
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();
    assert.equal(received.length, 2, "mode=off emits no kick");

    // 6. Re-enable mode=allowlist & mia, then operator suspends the entire org -> emits kicks for wsOn members.
    await json(operator("POST", "/v1/admin/hub", { mode: "allowlist" }));
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "active" }));
    const orgSuspAt = await later(h, 5);
    await json(operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" }));
    await h.settled();
    const orgKicks = received.slice(2).map((r) => verifyKickJws(r.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, orgSuspAt));
    assert.equal(orgKicks.length, 2, "org suspend emits kicks for exact enabled org workspace members (olga, mia)");
    const kickedSubs = new Set<string>();
    for (const kr of orgKicks) {
      assert.equal(kr.ok, true, kr.ok ? "" : `org kick verify failed: ${kr.reason}`);
      if (kr.ok) {
        assert.equal(kr.payload.workspace, wsOn);
        assert.equal(kr.payload.cutoff, orgSuspAt);
        kickedSubs.add(kr.payload.sub as string);
      }
    }
    assert.deepEqual(kickedSubs, new Set([sub.olga, sub.mia]), "exact member set must be kicked on org suspend");

    // Outbox is completely drained after 202s.
    const remaining = await dir.sqlRows("SELECT id FROM hub_kick_outbox");
    assert.equal(remaining.length, 0);
  } finally {
    await h.close();
  }
});

test("rollback sends nothing; direct remove emits kick; network/5xx/429 retry swaps jti preserving cutoff; 4xx/3xx alert without rollback", async () => {
  const attempts: Array<{ url: string; body: string }> = [];
  let mode: "fail_network" | "status_503" | "status_429" | "status_400" | "status_302" | "ok" = "fail_network";
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (!req.url.endsWith("/v1/hub/kick")) return { status: 404, body: "unexpected" };
      attempts.push({ url: req.url, body: Buffer.from(req.body).toString("utf8") });
      if (mode === "fail_network") throw new Error("network_down");
      if (mode === "status_503") return { status: 503, body: "unavailable" };
      if (mode === "status_429") return { status: 429, headers: { "retry-after": "15" }, body: "slow_down" };
      if (mode === "status_400") return { status: 400, body: "bad_request" };
      if (mode === "status_302") return { status: 302, headers: { location: "https://evil.example/kick" } };
      return { status: 202, body: JSON.stringify({ accepted: true }) };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Retry WS" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub1.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    // A. Transaction rollback sends NOTHING: install SQLite trigger aborting inside transactionSync AFTER hub_kick_outbox insert.
    await dir.sqlRun("CREATE TRIGGER abort_after_kick_enqueue AFTER INSERT ON hub_kick_outbox BEGIN SELECT RAISE(ABORT, 'simulated_tx_failure'); END");
    const failedResp = await olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" });
    assert.ok(failedResp.status >= 500, `expected aborted tx error, got ${failedResp.status}`);
    await h.settled();
    assert.equal(attempts.length, 0, "rolled back transaction must send zero kicks");
    assert.equal((await dir.sqlRows("SELECT id FROM hub_kick_outbox")).length, 0, "rolled back transaction leaves zero outbox rows");
    const miaStatus = await dir.sqlRows("SELECT status FROM org_members WHERE org = ? AND sub = ?", org, sub.mia);
    assert.equal(miaStatus[0]?.status, "active", "member status stayed active after rollback");
    await dir.sqlRun("DROP TRIGGER abort_after_kick_enqueue");

    // B. Network failure on suspend: revocation COMMITTED, row stays pending with backoff, never rolls back.
    const cutoff = h.now();
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();
    assert.equal(attempts.length, 1);
    const miaAfter = await dir.sqlRows("SELECT status FROM org_members WHERE org = ? AND sub = ?", org, sub.mia);
    assert.equal(miaAfter[0]?.status, "suspended", "network failure must NOT roll back revocation");
    let rows = await dir.sqlRows("SELECT state, tries, next_at, aud, cutoff, last_jti FROM hub_kick_outbox");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.state, "pending");
    assert.equal(rows[0]!.tries, 1);
    assert.equal(rows[0]!.aud, "https://hub1.example.test/v1/hub/kick");
    assert.equal(rows[0]!.cutoff, cutoff);
    const firstAlarm = await dir.alarmAt();
    assert.ok(firstAlarm !== null && firstAlarm <= (rows[0]!.next_at as number) * 1000);

    // Calling retry/alarm before next_at sends nothing (respects backoff).
    await later(h, 1);
    await dir.sqlRun("SELECT 1");
    const beforeWait = attempts.length;
    await dir.sqlRows("SELECT 1");
    // Advance via /__test/later + hub flush check: alarm without touching outbox.next_at
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, beforeWait, "must not retry before next_at");

    // Change hub_config URL before retry: queued kick MUST keep its original fixed `aud`.
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub2.example.test/v1/hub/ws" }));

    // C. Advance past 65s (JWT TTL expired!) and hit 503 then 429 then 202.
    const nowAfter65 = await later(h, 65);
    mode = "status_503";
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1]!.url, "https://hub1.example.test/v1/hub/kick", "queued kick keeps fixed original aud");

    const v1 = verifyKickJws(attempts[0]!.body, "https://hub1.example.test/v1/hub/kick", keysRes.keys, cutoff);
    const v2 = verifyKickJws(attempts[1]!.body, "https://hub1.example.test/v1/hub/kick", keysRes.keys, nowAfter65);
    assert.equal(v1.ok, true);
    assert.equal(v2.ok, true);
    if (v1.ok && v2.ok) {
      assert.notEqual(v2.payload.jti, v1.payload.jti, "expired retry must mint fresh jti");
      assert.equal(v2.payload.cutoff, cutoff, "expired retry must preserve original cutoff");
      assert.ok((v2.payload.iat as number) >= cutoff + 65, "re-signed iat reflects current clock");
    }

    // 429 respects Retry-After: 15s.
    const now429 = await later(h, 10);
    mode = "status_429";
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, 3);
    rows = await dir.sqlRows("SELECT state, tries, next_at, last_status FROM hub_kick_outbox");
    assert.equal(rows[0]!.last_status, 429);
    assert.equal(rows[0]!.next_at, now429 + 15);

    await later(h, 14);
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, 3, "429 Retry-After blocks early send at 14s");

    await later(h, 1);
    mode = "ok";
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, 4);
    assert.equal((await dir.sqlRows("SELECT id FROM hub_kick_outbox")).length, 0, "row deleted on 202");

    // D. Permanent 400 marks state='failed', emits hub_kick_failed warning, does NOT retry infinitely, does NOT roll back.
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub1.example.test/v1/hub/ws" }));
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "active" }));
    await h.takeLogs();
    mode = "status_400";
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();
    assert.equal(attempts.length, 5);
    const failedRows = await dir.sqlRows("SELECT state, last_status, last_error FROM hub_kick_outbox");
    assert.equal(failedRows.length, 1);
    assert.equal(failedRows[0]!.state, "failed");
    assert.equal(failedRows[0]!.last_status, 400);
    const logs = await h.takeLogs();
    assert.ok(logs.some((l) => l.level === "warn" && l.text.includes("hub_kick_failed") && l.text.includes("400")), `expected hub_kick_failed warn log, got: ${JSON.stringify(logs)}`);
    const miaStillSuspended = await dir.sqlRows("SELECT status FROM org_members WHERE org = ? AND sub = ?", org, sub.mia);
    assert.equal(miaStillSuspended[0]?.status, "suspended", "4xx must NOT roll back revocation");

    // E. 302 redirect (manual mode) also marks failed and alerts without following redirect.
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "active" }));
    mode = "status_302";
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();
    assert.equal(attempts.length, 6);
    const redirRows = await dir.sqlRows("SELECT state, last_status FROM hub_kick_outbox WHERE last_status = 302");
    assert.equal(redirRows.length, 1);
    assert.equal(redirRows[0]!.state, "failed");
    const redirLogs = await h.takeLogs();
    assert.ok(redirLogs.some((l) => l.level === "warn" && l.text.includes("hub_kick_failed") && l.text.includes("302")), `expected 302 warn log, got: ${JSON.stringify(redirLogs)}`);

    // Neither failed 400 nor failed 302 row is retried infinitely even +3600s later.
    await later(h, 3600);
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, 6, "failed 4xx/3xx rows must NOT be retried infinitely");
  } finally {
    await h.close();
  }
});

test("real loopback HTTP stub server receives signed POST /v1/hub/kick with ws:->http: normalization", async (t) => {
  const received: Array<{ path: string; method: string; contentType: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        method: req.method ?? "",
        contentType: String(req.headers["content-type"] ?? ""),
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const expectedAud = `http://127.0.0.1:${addr.port}/v1/hub/kick`;

  const h = await harness({
    origin: "http://127.0.0.1:8787",
    push: async (req: OutboundRequest) => {
      const resp = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        redirect: "manual",
      });
      return {
        status: resp.status,
        headers: Object.fromEntries(resp.headers.entries()),
        body: await resp.text(),
      };
    },
  });
  try {
    const { operator, org, olga, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Loopback WS" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(operator("POST", "/v1/admin/hub", { url: `ws://127.0.0.1:${addr.port}/custom/ws`, mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    const cutoff = h.now();
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();

    assert.equal(received.length, 1);
    assert.equal(received[0]!.method, "POST");
    assert.equal(received[0]!.path, "/v1/hub/kick");
    assert.equal(received[0]!.contentType, "application/jwt");
    const verified = verifyKickJws(received[0]!.body, expectedAud, keysRes.keys, h.now());
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.equal(verified.payload.sub, sub.mia);
      assert.equal(verified.payload.workspace, ws);
      assert.equal(verified.payload.cutoff, cutoff);
    }
  } finally {
    await h.close();
  }
});

test("sign-vs-revoke iat race guard: snapshot iat captured in Directory never leapfrogs revocation cutoff", async () => {
  const h = await harness({
    push: async () => ({ status: 202, body: JSON.stringify({ accepted: true }) }),
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Race WS" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));

    // 1. Directory captures snapshot `iat` BEFORE revocation.
    const ctx = await dir.hubTokenContextForUser(sub.mia, ws);
    const snapshotIat = ctx.iat as number;
    assert.equal(snapshotIat, h.now());

    // 2. Advance virtual clock and suspend mia: revocation cutoff is snapshotIat + 10.
    const cutoff = await later(h, 10);
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();

    // 3. Delayed signing finishes with ctx.iat: resulting JWT MUST have iat <= cutoff so Hub rejects it!
    const signed = signHubJwtWithSeed(ctx.seed, {
      role: "client",
      sub: "cli-test-race",
      account: sub.mia,
      iat: ctx.iat,
      workspaces: ctx.workspaces,
      org_workspaces: ctx.orgWorkspaces,
      pk_sha256: "d".repeat(64),
    }, ctx.keyId, ctx.expiresAt);
    const payload = JSON.parse(Buffer.from(signed.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(payload.iat, snapshotIat, "JWT must keep snapshot iat from Directory");
    assert.ok(payload.iat <= cutoff, `JWT iat (${payload.iat}) must not exceed revocation cutoff (${cutoff})`);
  } finally {
    await h.close();
  }
});

test("P0 pagination: suspending an org with 40 members delivers all 40 signed kicks in a single drain", async () => {
  const received: Array<{ url: string; body: string }> = [];
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (req.url === "https://hub.example.test/v1/hub/kick") {
        received.push({ url: req.url, body: Buffer.from(req.body).toString("utf8") });
        return { status: 202, body: JSON.stringify({ accepted: true }) };
      }
      return { status: 404, body: "unexpected" };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, sub } = await orgSetUp(h, { max_seats: 100 });
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Large Org WS" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin" }));
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    // Populate 39 additional members so the org workspace has exactly 40 distinct members (> LIMIT 32 page size).
    const expectedSubs = new Set<string>([sub.olga]);
    const now = h.now();
    for (let i = 1; i <= 39; i++) {
      const memberSub = `acc_bulk_${String(i).padStart(2, "0")}`;
      expectedSubs.add(memberSub);
      await dir.sqlRun("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, ?, ?, '', ?)", memberSub, `m${i}@example.test`, `Member ${i}`, now);
      await dir.sqlRun("INSERT INTO org_members (org, sub, status, added_at, added_by) VALUES (?, ?, 'active', ?, ?)", org, memberSub, now, sub.olga);
      await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at, source) VALUES (?, ?, 'member', ?, 'iam')", ws, memberSub, now);
    }
    assert.equal(expectedSubs.size, 40);

    const cutoff = await later(h, 2);
    await json(operator("PATCH", `/v1/admin/orgs/${org}`, { status: "suspended" }));
    await h.settled();

    assert.equal(received.length, 40, "all 40 members must receive signed kicks without getting stuck after LIMIT 32");
    const kickedSubs = new Set<string>();
    for (const r of received) {
      const v = verifyKickJws(r.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, cutoff);
      assert.equal(v.ok, true, v.ok ? "" : `invalid bulk kick: ${v.reason}`);
      if (v.ok) {
        assert.equal(v.payload.workspace, ws);
        assert.equal(v.payload.cutoff, cutoff);
        kickedSubs.add(v.payload.sub as string);
      }
    }
    assert.deepEqual(kickedSubs, expectedSubs);
    assert.equal((await dir.sqlRows("SELECT id FROM hub_kick_outbox")).length, 0, "outbox must be drained completely");
  } finally {
    await h.close();
  }
});

test("P1 workspace delete, role downgrade, and rollback isolation with pending backoff row", async () => {
  const attempts: Array<{ url: string; body: string }> = [];
  let mode: "status_503" | "ok" = "ok";
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (req.url !== "https://hub.example.test/v1/hub/kick") return { status: 404, body: "unexpected" };
      attempts.push({ url: req.url, body: Buffer.from(req.body).toString("utf8") });
      if (mode === "status_503") return { status: 503, body: "unavailable" };
      return { status: 202, body: JSON.stringify({ accepted: true }) };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Ent Lifecycle WS" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    // Non-IAM owner/admin on the org workspace so PATCH /v1/workspaces/:id/members/:sub exercises direct setRole downgrade without IAM overwriting olga's role.
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at, source) VALUES (?, ?, 'owner', ?, 'legacy')", ws, sub.olga, h.now());
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at, source) VALUES (?, ?, 'admin', ?, 'legacy')", ws, sub.max, h.now());

    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    // 1. Role downgrade (admin -> member) via PATCH /v1/workspaces/:id/members/:sub emits valid kick matching revocations.at.
    const downgradeAt = await later(h, 3);
    await json(olga("PATCH", `/v1/workspaces/${ws}/members/${sub.max}`, { role: "member" }));
    await h.settled();
    assert.equal(attempts.length, 1);
    const dgKick = verifyKickJws(attempts[0]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, downgradeAt);
    assert.equal(dgKick.ok, true, dgKick.ok ? "" : `role downgrade kick invalid: ${dgKick.reason}`);
    if (dgKick.ok) {
      assert.equal(dgKick.payload.sub, sub.max);
      assert.equal(dgKick.payload.workspace, ws);
      assert.equal(dgKick.payload.cutoff, downgradeAt);
    }
    const revRow = await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws, sub.max);
    assert.equal(revRow[0]?.at, downgradeAt, "revocations.at aligns with kick cutoff");

    // 2. Existing pending backoff row (mia hits 503 -> next_at > now) is unaffected when another tx (max) rolls back.
    mode = "status_503";
    const backoffAt = await later(h, 5);
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();
    assert.equal(attempts.length, 2);
    const miaBackoff = await dir.sqlRows("SELECT id, state, tries, next_at FROM hub_kick_outbox WHERE sub = ?", sub.mia);
    assert.equal(miaBackoff.length, 1);
    assert.equal(miaBackoff[0]!.state, "pending");
    assert.ok((miaBackoff[0]!.next_at as number) > backoffAt, "mia row must be in future backoff");

    await dir.sqlRun(`CREATE TRIGGER abort_max_kick AFTER INSERT ON hub_kick_outbox WHEN NEW.sub = '${sub.max}' BEGIN SELECT RAISE(ABORT, 'simulated_max_tx_failure'); END`);
    const maxFail = await olga("PATCH", `/v1/workspaces/${ws}/members/${sub.max}`, { role: "member" });
    assert.ok(maxFail.status >= 500, `expected aborted tx for max, got ${maxFail.status}`);
    await h.settled();
    await dir.sqlRun("DROP TRIGGER abort_max_kick");

    assert.equal(attempts.length, 2, "rollback must neither send max kick nor prematurely retry mia backoff row");
    assert.equal((await dir.sqlRows("SELECT id FROM hub_kick_outbox WHERE sub = ?", sub.max)).length, 0);
    const miaBackoffAfter = await dir.sqlRows("SELECT tries, next_at FROM hub_kick_outbox WHERE sub = ?", sub.mia);
    assert.equal(miaBackoffAfter[0]!.tries, miaBackoff[0]!.tries);
    assert.equal(miaBackoffAfter[0]!.next_at, miaBackoff[0]!.next_at);

    // 3. Delete Hub-enabled enterprise workspace via admin API -> remaining members (olga, max) receive signed kicks at delAt,
    //    and mia's earlier backoff row (now due after +10s) retries preserving backoffAt.
    mode = "ok";
    const delAt = await later(h, 10);
    await json(operator("POST", `/v1/admin/workspaces/${ws}/delete`, {}));
    await h.settled();
    const afterAttempts = attempts.slice(2).map((a) => verifyKickJws(a.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, delAt));
    assert.equal(afterAttempts.length, 3, `expected exact 3 kicks (mia retry + olga/max delete), got ${afterAttempts.length}`);
    const seenPairs = new Set<string>();
    for (const dk of afterAttempts) {
      assert.equal(dk.ok, true, dk.ok ? "" : `delete/retry kick invalid: ${dk.reason}`);
      if (dk.ok) {
        assert.equal(dk.payload.workspace, ws);
        seenPairs.add(`${dk.payload.sub}@${dk.payload.cutoff}`);
      }
    }
    assert.deepEqual(
      seenPairs,
      new Set([`${sub.mia}@${backoffAt}`, `${sub.olga}@${delAt}`, `${sub.max}@${delAt}`]),
      "exact (sub, cutoff) set must cover mia retry (backoffAt) and olga/max delete (delAt)",
    );
  } finally {
    await h.close();
  }
});

test("P1-1 same-second revocation/re-issue returns 503 Retry-After: 1 without decrementing cutoff", async () => {
  const received: Array<{ url: string; body: string }> = [];
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (req.url === "https://hub.example.test/v1/hub/kick") {
        received.push({ url: req.url, body: Buffer.from(req.body).toString("utf8") });
        return { status: 202, body: JSON.stringify({ accepted: true }) };
      }
      return { status: 404, body: "unexpected" };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, mia, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Cooldown WS" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));

    const revAt = h.now();
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "suspended" }));
    await h.settled();
    assert.equal(received.length, 1);
    const cutoffRows1 = await dir.sqlRows("SELECT cutoff FROM hub_kick_cutoffs WHERE workspace = ? AND sub = ?", ws, sub.mia);
    assert.equal(cutoffRows1[0]?.cutoff, revAt);

    // Re-activate mia in the SAME second: token issuance MUST return 503 + Retry-After: 1.
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.mia}`, { status: "active" }));
    const pk = "1".repeat(64);
    const refusedRes = await mia("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws });
    assert.equal(refusedRes.status, 503);
    assert.equal(refusedRes.headers.get("retry-after"), "1");
    assert.deepEqual(await refusedRes.json(), { error: "hub_kick_cooldown" });

    // Cutoff must NOT have been decremented by the refused issuance.
    const cutoffRows2 = await dir.sqlRows("SELECT cutoff FROM hub_kick_cutoffs WHERE workspace = ? AND sub = ?", ws, sub.mia);
    assert.equal(cutoffRows2[0]?.cutoff, revAt);

    // Advance +1s (iat > cutoff): issuance succeeds cleanly.
    const nextSec = await later(h, 1);
    const okRes = await mia("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { token: string };
    const payload = JSON.parse(Buffer.from(okBody.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(payload.iat, nextSec);
    assert.ok(payload.iat > revAt);
  } finally {
    await h.close();
  }
});

async function loadAlarmBundle(): Promise<{
  DirectoryHub: new (db: unknown, host: unknown) => {
    nextKickAt(): number | null;
    flushKicks(): Promise<void>;
    kicksSettled(): Promise<void>;
  };
  DirectorySockets: new (db: unknown, host: unknown, meshEvents: unknown) => {
    alarm(sweepFn: (now: number) => boolean): Promise<void>;
    settled(): Promise<void>;
    arm(): Promise<void>;
  };
  initSchema: (db: unknown, runMigrations: { freePlan(): void; stationMembers(): void; stationCapFloor(): void }) => void;
  clock: { now: () => number };
}> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const cloudSrc = resolve(testDir, "../src");
  const cfStubPlugin: esbuild.Plugin = {
    name: "cf-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
        path: args.path,
        namespace: "cf-stub",
      }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
        if (args.path === "cloudflare:workers") {
          return {
            loader: "js",
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
          };
        }
        return {
          loader: "js",
          contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
        };
      });
    },
  };
  const built = await esbuild.build({
    stdin: {
      contents: `
        export { DirectoryHub } from "./directory/hub.ts";
        export { DirectorySockets } from "./directory/sockets.ts";
        export { initSchema } from "./directory/schema.ts";
        export { clock } from "./auth.ts";
      `,
      resolveDir: cloudSrc,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [cfStubPlugin],
  });
  const code = built.outputFiles[0]!.text;
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(url)) as Awaited<ReturnType<typeof loadAlarmBundle>>;
}

test("P1-new + P2-1 + P2-2: alarm() returns immediately while push is held, nextKickAt() returns null during drain, and backoff alarm arms after 503", async () => {
  const { DirectoryHub, DirectorySockets, initSchema, clock } = await loadAlarmBundle();
  // Use Node's built-in SQLite via dynamic import so tsgo keeps compiling under @types/node 22.
  const sqlite = (await import("node:sqlite" as string)) as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...params: unknown[]): { changes: number; lastInsertRowid: number };
        all(...params: unknown[]): Array<Record<string, unknown>>;
        get(...params: unknown[]): Record<string, unknown> | undefined;
      };
      close(): void;
    };
  };
  const sqlDb = new sqlite.DatabaseSync(":memory:");
  let scheduledAlarm: number | null = null;
  const nowSec = Math.floor(Date.now() / 1000) + 100;
  const origNow = clock.now;
  const origFetch = globalThis.fetch;
  clock.now = () => nowSec * 1000;

  let pushStartedResolve!: () => void;
  const pushStarted = new Promise<void>((resolve) => {
    pushStartedResolve = resolve;
  });
  let releasePush!: (res: Response) => void;
  const heldPush = new Promise<Response>((resolve) => {
    releasePush = resolve;
  });
  let fetchCalls = 0;

  globalThis.fetch = (async () => {
    fetchCalls += 1;
    pushStartedResolve();
    return heldPush;
  }) as typeof fetch;

  try {
    const db = {
      ctx: {
        storage: {
          getAlarm: async () => scheduledAlarm,
          setAlarm: async (ms: number) => {
            scheduledAlarm = ms;
          },
          transactionSync: <T>(fn: () => T): T => fn(),
          sql: {
            exec: (sql: string, ...params: unknown[]) => {
              if (params.length === 0 && !/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)) {
                sqlDb.exec(sql);
                return { toArray: () => [], one: () => undefined };
              }
              const stmt = sqlDb.prepare(sql);
              if (/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)) {
                const rows = stmt.all(...params);
                return {
                  toArray: () => rows,
                  one: () => rows[0],
                };
              }
              stmt.run(...params);
              return { toArray: () => [], one: () => undefined };
            },
          },
        },
        getWebSockets: () => [],
      },
      env: {},
      lowerEmails: () => {},
      one: (sql: string, ...params: unknown[]) => sqlDb.prepare(sql).get(...params) ?? null,
      rows: (sql: string, ...params: unknown[]) => sqlDb.prepare(sql).all(...params),
      run: (sql: string, ...params: unknown[]) => (params.length === 0 ? sqlDb.exec(sql) : sqlDb.prepare(sql).run(...params)),
    };

    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    const seed = generateHubSigningSeed();
    db.run(
      `INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by)
       VALUES (1, ?, 'allowlist', ?, 'k-alarm', ?, 'alice@example.test')`,
      "https://hub-held.example.test/v1/hub/ws",
      seed,
      nowSec,
    );
    db.run(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
      "https://hub-held.example.test/v1/hub/kick",
      "acc_held_1",
      "ws_held_1",
      nowSec,
      nowSec,
      nowSec,
    );

    let hub!: InstanceType<typeof DirectoryHub>;
    let sockets!: InstanceType<typeof DirectorySockets>;
    const host = {
      flushHubKicks: () => hub.flushKicks(),
      nextHubKickAt: () => hub.nextKickAt(),
      hubKicksSettled: () => hub.kicksSettled(),
      scheduleAlarm: async (atMs: number) => {
        if (scheduledAlarm === null || atMs < scheduledAlarm) scheduledAlarm = atMs;
      },
    };
    hub = new DirectoryHub(db, host);
    sockets = new DirectorySockets(db, host, {});

    // 1. Trigger alarm() while push stays held.
    let alarmReturned = false;
    const alarmPromise = sockets.alarm(() => false).then(() => {
      alarmReturned = true;
    });
    await pushStarted;
    assert.equal(fetchCalls, 1, "push fetch must be in flight");

    // 2. alarm() MUST return BEFORE the held push resolves (void, not await) — bounded microtask/setImmediate turns, zero timers.
    for (let i = 0; i < 10 && !alarmReturned; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(alarmReturned, true, "alarm() must return immediately without awaiting in-flight flushHubKicks()");
    await alarmPromise;

    // 3. While push is still held (#kickFlushing !== null), alarm() MUST NOT arm an immediate tight-loop alarm!
    assert.equal(
      scheduledAlarm,
      null,
      `alarm during in-flight kick drain must not arm an alarm when no other work is due, got ${scheduledAlarm}`,
    );
    assert.equal(hub.nextKickAt(), null, "nextKickAt() must return null while drain is in flight");

    // 4. Release push with transient 503 Retry-After: 25s, wait for drain to settle, verify exact backoff alarm.
    releasePush(new Response("unavailable", { status: 503, headers: { "retry-after": "25" } }));
    await hub.kicksSettled();

    const expectedNextAt = nowSec + 25;
    const row = db.one("SELECT state, tries, next_at, last_status FROM hub_kick_outbox") as {
      state: string;
      tries: number;
      next_at: number;
      last_status: number;
    };
    assert.equal(row.state, "pending");
    assert.equal(row.tries, 1);
    assert.equal(row.last_status, 503);
    assert.equal(row.next_at, expectedNextAt);
    assert.equal(scheduledAlarm, expectedNextAt * 1000, "alarm must be armed precisely at deferred retry next_at");
    assert.equal(hub.nextKickAt(), expectedNextAt, "nextKickAt() resumes reporting pending retry once drain ends");

    // Also verify P2-2: rejected flushHubKicks() inside alarm() is caught (no unhandled rejection).
    const origError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    const origFlush = hub.flushKicks.bind(hub);
    hub.flushKicks = () => Promise.reject(new Error("simulated_flush_rejection"));
    try {
      await sockets.alarm(() => false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(
        logged.some((a) => String(a[0]).includes("hub kick flush failed")),
        "alarm() must catch and log rejected flushHubKicks()",
      );
    } finally {
      hub.flushKicks = origFlush;
      console.error = origError;
    }
  } finally {
    clock.now = origNow;
    globalThis.fetch = origFetch;
    sqlDb.close();
  }
});

test("P1-2 + P2-3: Hub outage short-circuits per aud (1 fetch, single bulk UPDATE), honors 503 Retry-After, does not starve alarm()", async () => {
  const attempts: string[] = [];
  let statusCode = 503;
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (!req.url.endsWith("/v1/hub/kick")) return { status: 404, body: "unexpected" };
      attempts.push(req.url);
      if (statusCode === 503) return { status: 503, headers: { "retry-after": "25" }, body: "unavailable" };
      return { status: 202, body: JSON.stringify({ accepted: true }) };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Outage WS" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub-outage.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));

    // Insert 3 due pending rows for the SAME aud directly.
    const now = h.now();
    for (const s of [sub.mia, sub.max, sub.adam]) {
      await dir.sqlRun(
        `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
         VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
        "https://hub-outage.example.test/v1/hub/kick",
        s,
        ws,
        now,
        now,
        now,
      );
    }

    // Trigger DO alarm (which runs `void flushHubKicks()` without blocking station outbox arm()).
    await dir.retry();
    await h.settled();

    // Must short-circuit after FIRST 503 -> exactly 1 fetch, NOT 3!
    assert.equal(attempts.length, 1, "must stop draining an aud after its first transient failure");
    const rows = await dir.sqlRows("SELECT sub, tries, next_at, last_status FROM hub_kick_outbox ORDER BY id");
    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.tries, 1);
    assert.equal(rows[0]!.last_status, 503);
    assert.equal(rows[1]!.tries, 0, "short-circuited sibling rows keep tries unchanged");
    assert.equal(rows[2]!.tries, 0, "short-circuited sibling rows keep tries unchanged");
    const expectedNextAt = now + 25;
    assert.equal(rows[0]!.next_at, expectedNextAt, "503 Retry-After: 25s honored");
    assert.equal(rows[1]!.next_at, expectedNextAt, "sibling row deferred in same bulk UPDATE");
    assert.equal(rows[2]!.next_at, expectedNextAt, "sibling row deferred in same bulk UPDATE");
    const alarm = await dir.alarmAt();
    assert.ok(alarm !== null && alarm <= expectedNextAt * 1000, "alarm armed for deferred retry deadline");

    // Verify station outbox is unaffected & early retry at +24s sends nothing.
    await later(h, 24);
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, 1, "503 Retry-After blocks early send at +24s");

    // At +25s with Hub recovered, all 3 rows deliver and clear.
    await later(h, 1);
    statusCode = 202;
    await dir.retry();
    await h.settled();
    assert.equal(attempts.length, 4);
    assert.equal((await dir.sqlRows("SELECT id FROM hub_kick_outbox")).length, 0);
  } finally {
    await h.close();
  }
});

test("P1-4 enterprise removeMember and deleteAccount emit kicks matching revocations.at", async () => {
  const received: Array<{ url: string; body: string }> = [];
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (req.url === "https://hub.example.test/v1/hub/kick") {
        received.push({ url: req.url, body: Buffer.from(req.body).toString("utf8") });
        return { status: 202, body: JSON.stringify({ accepted: true }) };
      }
      return { status: 404, body: "unexpected" };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, max, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Remove/Delete WS" }))).id as string;
    // Allow non-IAM members on ws so direct removeMember and deleteAccount run cleanly on enterprise ws.
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at, source) VALUES (?, ?, 'owner', ?, 'legacy')", ws, sub.olga, h.now());
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at, source) VALUES (?, ?, 'member', ?, 'legacy')", ws, sub.mia, h.now());
    await dir.sqlRun("INSERT INTO members (workspace, sub, role, added_at, source) VALUES (?, ?, 'member', ?, 'legacy')", ws, sub.max, h.now());
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    // 1. Direct enterprise removeMember (DELETE /v1/workspaces/:ws/members/:sub).
    const rmAt = await later(h, 4);
    await json(olga("DELETE", `/v1/workspaces/${ws}/members/${sub.mia}`));
    await h.settled();
    assert.equal(received.length, 1);
    const rmKick = verifyKickJws(received[0]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, rmAt);
    assert.equal(rmKick.ok, true, rmKick.ok ? "" : rmKick.reason);
    if (rmKick.ok) {
      assert.equal(rmKick.payload.sub, sub.mia);
      assert.equal(rmKick.payload.workspace, ws);
      assert.equal(rmKick.payload.cutoff, rmAt);
    }
    const miaRev = await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws, sub.mia);
    assert.equal(miaRev[0]?.at, rmAt);

    // 2. Enterprise deleteAccount (DELETE /v1/me).
    const delAccAt = await later(h, 5);
    await json(max("DELETE", "/v1/me"));
    await h.settled();
    assert.equal(received.length, 2);
    const daKick = verifyKickJws(received[1]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, delAccAt);
    assert.equal(daKick.ok, true, daKick.ok ? "" : daKick.reason);
    if (daKick.ok) {
      assert.equal(daKick.payload.sub, sub.max);
      assert.equal(daKick.payload.workspace, ws);
      assert.equal(daKick.payload.cutoff, delAccAt);
    }
    const maxRev = await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws, sub.max);
    assert.equal(maxRev[0]?.at, delAccAt);
  } finally {
    await h.close();
  }
});

async function loadApiBundle(): Promise<{
  api: (req: Request, env: Env, url: URL) => Promise<Response | null>;
  clock: { now: () => number };
  signToken: (
    env: Env,
    purpose: string,
    payload: Record<string, unknown>,
    exp: number,
    iat?: number,
  ) => Promise<string>;
}> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const cloudSrc = resolve(testDir, "../src");
  const cfStubPlugin: esbuild.Plugin = {
    name: "cf-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
        path: args.path,
        namespace: "cf-stub",
      }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
        if (args.path === "cloudflare:workers") {
          return {
            loader: "js",
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
          };
        }
        return {
          loader: "js",
          contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
        };
      });
    },
  };
  const built = await esbuild.build({
    stdin: {
      contents: `export { api } from "./api.ts"; export { clock, signToken } from "./auth.ts";`,
      resolveDir: cloudSrc,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [cfStubPlugin],
  });
  const code = built.outputFiles[0]!.text;
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(url)) as Awaited<ReturnType<typeof loadApiBundle>>;
}

test("P2-1 real api() /v1/hub/token and /v1/stations/hub/token preserve snapshot ctx.iat when clock advances before signing", async () => {
  const { api, clock, signToken } = await loadApiBundle();
  const seed = generateHubSigningSeed();
  const snapshotIat = 1700010000;
  let fakeNowMs = snapshotIat * 1000;
  const origNow = clock.now;
  clock.now = () => fakeNowMs;
  try {
    const authKey = "k".repeat(48);
    const userSub = "acc_api_race";
    const wsId = "ws_ent_race";
    const pkSha = "f".repeat(64);
    const stPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const stId = Buffer.from((await crypto.subtle.exportKey("raw", stPair.publicKey)) as ArrayBuffer).toString("hex");
    const origin = "https://relay.example";

    const fakeEnv = {
      PUBLIC_ORIGIN: origin,
      ADMIN_ORIGIN: "https://admin.relay.example",
      AUTH_SIGNING_KEY: authKey,
      ACCOUNTS: {
        getByName: () => ({
          live: async () => true,
        }),
      },
      STATIONS: {
        getByName: () => ({
          isStation: async () => true,
        }),
      },
      DIRECTORY: {
        getByName: () => ({
          isStation: async () => true,
          hubTokenContextForUser: async () => {
            // Advance virtual clock between Directory RPC snapshot and api.ts signHubJwtWithSeed().
            fakeNowMs = (snapshotIat + 10) * 1000;
            return {
              hubUrl: "wss://hub.example.test/v1/hub/ws",
              seed,
              keyId: "k-race",
              iat: snapshotIat,
              workspaces: [wsId],
              adminWorkspaces: [],
              orgWorkspaces: [wsId],
              readOnly: false,
            };
          },
          hubTokenContextForStation: async () => {
            fakeNowMs = (snapshotIat + 10) * 1000;
            return {
              hubUrl: "wss://hub.example.test/v1/hub/ws",
              seed,
              keyId: "k-race",
              iat: snapshotIat,
              workspaces: [wsId],
            };
          },
        }),
      },
    } as unknown as Env;

    // 1. User POST /v1/hub/token via real api()
    const accessToken = await signToken(
      fakeEnv,
      "access",
      { sub: userSub, email: "lin@example.com", sid: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
      snapshotIat + 300,
      snapshotIat,
    );
    const userReq = new Request(`${origin}/v1/hub/token`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ pk_sha256: pkSha, workspace: wsId }),
    });
    const userRes = await api(userReq, fakeEnv, new URL(userReq.url));
    assert.ok(userRes);
    assert.equal(userRes.status, 200);
    const userJson = (await userRes.json()) as { token: string };
    const userPayload = JSON.parse(Buffer.from(userJson.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(userPayload.iat, snapshotIat, "user /v1/hub/token must keep Directory snapshot ctx.iat");

    // 2. Station POST /v1/stations/hub/token via real api()
    fakeNowMs = snapshotIat * 1000;
    const stBody = JSON.stringify({ pk_sha256: pkSha });
    const digest = createHash("sha256").update(stBody).digest("hex");
    const ts = snapshotIat;
    const sigHex = Buffer.from(
      await crypto.subtle.sign("Ed25519", stPair.privateKey, new TextEncoder().encode(`stillfail-station-hub-token-v1:${origin}:${stId}:${ts}:${digest}`)),
    ).toString("hex");
    const stReq = new Request(`${origin}/v1/stations/hub/token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stillfail-station": stId,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": sigHex,
      },
      body: stBody,
    });
    const stRes = await api(stReq, fakeEnv, new URL(stReq.url));
    assert.ok(stRes);
    assert.equal(stRes.status, 200);
    const stJson = (await stRes.json()) as { token: string };
    const stPayload = JSON.parse(Buffer.from(stJson.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(stPayload.iat, snapshotIat, "station /v1/stations/hub/token must keep Directory snapshot ctx.iat");
  } finally {
    clock.now = origNow;
  }
});

test("P2-4 + P2-5: expiration/pruning, hub_key_missing, mode=all, revokeSessions(null), #dropGuests, adoptWorkspace demotion", async () => {
  const received: Array<{ url: string; body: string }> = [];
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (req.url === "https://hub.example.test/v1/hub/kick") {
        received.push({ url: req.url, body: Buffer.from(req.body).toString("utf8") });
        return { status: 202, body: JSON.stringify({ accepted: true }) };
      }
      return { status: 404, body: "unexpected" };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, gus, mia, sub } = await orgSetUp(h);
    const wsModeAll = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "ModeAll WS" }))).id as string;
    const wsPersonal = (await json(olga("POST", "/v1/workspaces", { name: "Personal Adopt" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsModeAll}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    // Personal workspace owned by olga with external admin gus (not in org).
    const admInv = await json(olga("POST", `/v1/workspaces/${wsPersonal}/invitations`, { email: "gus@example.test", role: "admin" }));
    await json(gus("POST", "/v1/invitations/accept", { token: admInv.token }));

    // Configure Hub in mode="all" (wsModeAll does NOT have hub_enabled=1, yet still emits kicks; wsPersonal does NOT).
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "all" }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    // 1. mode=all: revokeSessions(sub.mia, null) emits kick for wsModeAll.
    const rsAt = h.now();
    await dir.revokeSessions(sub.mia, null);
    await h.settled();
    assert.equal(received.length, 1);
    const rsKick = verifyKickJws(received[0]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, rsAt);
    assert.equal(rsKick.ok, true, rsKick.ok ? "" : rsKick.reason);
    if (rsKick.ok) {
      assert.equal(rsKick.payload.sub, sub.mia);
      assert.equal(rsKick.payload.workspace, wsModeAll);
      assert.equal(rsKick.payload.cutoff, rsAt);
    }

    // 2. adoptWorkspace demotion: org allows guests, adopts wsPersonal -> external admin gus is demoted to guest/member
    //    and org owner olga is projected from owner to ws_admin; both receive kicks at adoptAt.
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" }));
    const adoptAt = await later(h, 2);
    const adopted = await json(olga("POST", `/v1/orgs/${org}/workspaces/adopt`, { workspace: wsPersonal }));
    assert.equal(adopted.adopted, true);
    await h.settled();
    assert.equal(received.length, 3, "adoptWorkspace emits kicks for olga (owner->ws_admin) and external admin gus (admin->member)");
    const adoptSubs = new Set<string>();
    for (const r of received.slice(1, 3)) {
      const adKick = verifyKickJws(r.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, adoptAt);
      assert.equal(adKick.ok, true, adKick.ok ? "" : adKick.reason);
      if (adKick.ok) {
        assert.equal(adKick.payload.workspace, wsPersonal);
        assert.equal(adKick.payload.cutoff, adoptAt);
        adoptSubs.add(adKick.payload.sub as string);
      }
    }
    assert.deepEqual(adoptSubs, new Set([sub.olga, sub.gus]));
    const gusRev = await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", wsPersonal, sub.gus);
    assert.equal(gusRev[0]?.at, adoptAt);

    // 3. #dropGuests: switching guests_policy from 'allow' to 'deny' evicts guest gus and emits kick.
    const dropAt = await later(h, 2);
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "deny" }));
    await h.settled();
    assert.equal(received.length, 4, "#dropGuests emits kick for evicted guest gus");
    const dgKick = verifyKickJws(received[3]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, dropAt);
    assert.equal(dgKick.ok, true, dgKick.ok ? "" : dgKick.reason);
    if (dgKick.ok) {
      assert.equal(dgKick.payload.sub, sub.gus);
      assert.equal(dgKick.payload.workspace, wsPersonal);
      assert.equal(dgKick.payload.cutoff, dropAt);
    }

    // 4. hub_key_missing: pending row drained when signing_seed is empty fails with hub_key_missing & warns without lazy keygen.
    await h.takeLogs();
    const savedCfg = await dir.sqlRows("SELECT signing_seed, key_id FROM hub_config WHERE id = 1");
    await dir.sqlRun("UPDATE hub_config SET signing_seed = '' WHERE id = 1");
    await dir.sqlRun(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, '*', ?, 'pending', 0, 0, ?, ?)`,
      "https://hub.example.test/v1/hub/kick",
      sub.mia,
      wsModeAll,
      dropAt,
      dropAt,
      dropAt,
    );
    await dir.retry();
    await h.settled();
    const missRow = await dir.sqlRows("SELECT state, last_error FROM hub_kick_outbox WHERE last_error = 'hub_key_missing'");
    assert.equal(missRow.length, 1);
    assert.equal(missRow[0]!.state, "failed");
    const missLogs = await h.takeLogs();
    assert.ok(missLogs.some((l) => l.level === "warn" && l.text.includes("hub_key_missing")));
    assert.equal((await dir.sqlRows("SELECT signing_seed FROM hub_config WHERE id = 1"))[0]?.signing_seed, "", "must not lazily regenerate missing seed");
    await dir.sqlRun("UPDATE hub_config SET signing_seed = ?, key_id = ? WHERE id = 1", savedCfg[0]!.signing_seed, savedCfg[0]!.key_id);

    // 5. P2-4 expiration & pruning: pending row past cutoff + 86400 -> failed('expired'), old cutoffs pruned, old failed pruned at 7d.
    const oldCutoff = dropAt;
    await dir.sqlRun(
      `INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
       VALUES (?, ?, ?, '*', ?, 'pending', 0, ?, ?, ?)`,
      "https://hub.example.test/v1/hub/kick",
      sub.max,
      wsModeAll,
      oldCutoff,
      oldCutoff + 999999,
      oldCutoff,
      oldCutoff,
    );
    await dir.sqlRun("INSERT OR REPLACE INTO hub_kick_cutoffs (workspace, sub, cutoff) VALUES (?, ?, ?)", wsModeAll, sub.max, oldCutoff);

    await h.takeLogs();
    await later(h, 86401);
    await dir.retry();
    await h.settled();
    assert.equal(received.length, 4, "expired pending row must not send HTTP request");
    const expRow = await dir.sqlRows("SELECT state, last_error FROM hub_kick_outbox WHERE sub = ? AND last_error = 'expired'", sub.max);
    assert.equal(expRow.length, 1);
    assert.equal(expRow[0]!.state, "failed");
    const expLogs = await h.takeLogs();
    assert.ok(expLogs.some((l) => l.level === "warn" && l.text.includes("expired")));
    assert.equal((await dir.sqlRows("SELECT cutoff FROM hub_kick_cutoffs WHERE workspace = ? AND sub = ?", wsModeAll, sub.max)).length, 0, "stale hub_kick_cutoffs pruned");

    await later(h, 7 * 86400 + 1);
    await dir.retry();
    await h.settled();
    assert.equal((await dir.sqlRows("SELECT id FROM hub_kick_outbox WHERE state = 'failed'")).length, 0, "old failed rows pruned after 7d");
  } finally {
    await h.close();
  }
});

test("expiry-driven lazy downgrade uses cutoff = now - 1 without self-locking, while explicit admin revoke keeps cutoff = now cooldown", async () => {
  const received: Array<{ url: string; body: string }> = [];
  const h = await harness({
    push: async (req: OutboundRequest): Promise<PushAnswer> => {
      if (req.url === "https://hub.example.test/v1/hub/kick") {
        received.push({ url: req.url, body: Buffer.from(req.body).toString("utf8") });
        return { status: 202, body: JSON.stringify({ accepted: true }) };
      }
      return { status: 404, body: "unexpected" };
    },
  });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const { operator, org, olga, aud, sub } = await orgSetUp(h);
    const ws = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Expiry Downgrade WS" }))).id as string;
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${ws}/hub`, { enabled: true }));
    const keysRes = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: HubKeyEntry[] };

    const t0 = await later(h, 0);
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "member" }));
    const tempAdmin = await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "admin", expires_at: t0 + 60 }));
    const pk = "a".repeat(64);
    const adminTok = await json(aud("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws }));
    assert.equal(adminTok.expires_at, t0 + 60);
    const adminPayload = JSON.parse(Buffer.from(adminTok.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.deepEqual(adminPayload.admin_workspaces, [ws]);

    // (a) Advance past temporary admin expiry without running the alarm sweep first.
    // credentialLimit lazily projects the downgrade with revokeAt = now - 1, emitting a kick that invalidates
    // all iat <= now - 1 tokens while letting the same-second downgraded member token issue immediately.
    const downgradedAt = await later(h, 90);
    const memberRes = await aud("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws });
    assert.equal(memberRes.status, 200, "expiry-driven lazy downgrade must not self-lock with 503 hub_kick_cooldown");
    const memberBody = (await memberRes.json()) as { token: string; expires_at: number };
    assert.equal(memberBody.expires_at, downgradedAt + 1800);
    const memberPayload = JSON.parse(Buffer.from(memberBody.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(memberPayload.iat, downgradedAt);
    assert.deepEqual(memberPayload.admin_workspaces, []);
    await h.settled();

    assert.equal(received.length, 1, "expiry-driven lazy downgrade must emit a signed Hub kick");
    const expKick = verifyKickJws(received[0]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, downgradedAt);
    assert.equal(expKick.ok, true, expKick.ok ? "" : expKick.reason);
    if (expKick.ok) {
      assert.equal(expKick.payload.sub, sub.aud);
      assert.equal(expKick.payload.workspace, ws);
      assert.equal(expKick.payload.cutoff, downgradedAt - 1);
    }
    const expRev = await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws, sub.aud);
    assert.equal(expRev[0]?.at, downgradedAt - 1);
    const expCutoff = await dir.sqlRows("SELECT cutoff FROM hub_kick_cutoffs WHERE workspace = ? AND sub = ?", ws, sub.aud);
    assert.equal(expCutoff[0]?.cutoff, downgradedAt - 1);

    // (b) Explicit admin downgrade/revoke in the same second MUST keep cutoff = now and return 503 hub_kick_cooldown.
    assert.ok(tempAdmin);
    const explicitAt = await later(h, 5);
    const explicitAdmin = await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "admin" }));
    await json(olga("DELETE", `/v1/orgs/${org}/workspaces/${ws}/access/${explicitAdmin.id}`));
    await h.settled();

    assert.equal(received.length, 2, "explicit admin downgrade must emit a signed Hub kick");
    const exp2Kick = verifyKickJws(received[1]!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, explicitAt);
    assert.equal(exp2Kick.ok, true, exp2Kick.ok ? "" : exp2Kick.reason);
    if (exp2Kick.ok) {
      assert.equal(exp2Kick.payload.sub, sub.aud);
      assert.equal(exp2Kick.payload.workspace, ws);
      assert.equal(exp2Kick.payload.cutoff, explicitAt);
    }
    const revAfterExplicit = await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws, sub.aud);
    assert.equal(revAfterExplicit[0]?.at, explicitAt);
    const cutoffAfterExplicit = await dir.sqlRows("SELECT cutoff FROM hub_kick_cutoffs WHERE workspace = ? AND sub = ?", ws, sub.aud);
    assert.equal(cutoffAfterExplicit[0]?.cutoff, explicitAt);

    const blockedRes = await aud("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws });
    assert.equal(blockedRes.status, 503);
    assert.equal(blockedRes.headers.get("retry-after"), "1");
    assert.deepEqual(await blockedRes.json(), { error: "hub_kick_cooldown" });

    // (c) Monotonicity: an expiry-driven lazy downgrade in the same second as an explicit admin revoke must not
    // regress revocations.at, hub_kick_cutoffs.cutoff, Hub kick cutoff, or the station revoke frame below monoAt.
    const station = await stationKey();
    assert.equal((await enroll(h, station, (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "mono-box" }))).token)).status, 200);
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${station.id}`, { workspace: ws }));
    const connTs = h.now();
    const conn = await h.fetch("/v1/stations/connect", {
      headers: {
        upgrade: "websocket",
        "x-stillfail-station": station.id,
        "x-stillfail-ts": String(connTs),
        "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${connTs}`),
      },
    });
    assert.equal(conn.status, 101);
    const stWs = conn.webSocket!;
    const stFrames: Array<Record<string, unknown>> = [];
    stWs.addEventListener("message", (event) => {
      if (event.data !== "pong") stFrames.push(JSON.parse(event.data as string));
    });
    stWs.accept();
    await h.settled();
    await h.heard(stWs);

    const nextAdmin = await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.aud, role: "admin", expires_at: explicitAt + 10 }));
    assert.ok(nextAdmin);
    const monoAt = await later(h, 20);
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.aud}`, { status: "suspended" }));
    await json(olga("PATCH", `/v1/orgs/${org}/members/${sub.aud}`, { status: "active" }));
    await h.settled();
    await h.heard(stWs);
    stFrames.length = 0;
    const kicksBeforeMono = received.length;

    // Force stale IAM role='admin' so credentialLimit enters its lazy-downgrade #project path with revokeAt = monoAt - 1.
    await dir.sqlRun("UPDATE members SET role = 'admin' WHERE workspace = ? AND sub = ? AND source = 'iam'", ws, sub.aud);
    const monoRes = await aud("POST", "/v1/hub/token", { pk_sha256: pk, workspace: ws });
    assert.equal(monoRes.status, 503);
    assert.deepEqual(await monoRes.json(), { error: "hub_kick_cooldown" });
    await h.settled();
    await h.heard(stWs);
    stWs.close(1000);

    const revAfterMono = await dir.sqlRows("SELECT at FROM revocations WHERE workspace = ? AND kind = 'sub' AND id = ?", ws, sub.aud);
    assert.equal(revAfterMono[0]?.at, monoAt);
    const cutoffAfterMono = await dir.sqlRows("SELECT cutoff FROM hub_kick_cutoffs WHERE workspace = ? AND sub = ?", ws, sub.aud);
    assert.equal(cutoffAfterMono[0]?.cutoff, monoAt);

    const monoRevokeFrames = stFrames.filter((f) => f.type === "revoke" && f.workspace === ws && f.kind === "sub" && f.id === sub.aud);
    assert.equal(monoRevokeFrames.length, 1, "lazy-expiry revoke after same-second explicit revoke must emit one station revoke frame");
    assert.equal(monoRevokeFrames[0]?.at, monoAt, "station revoke frame must emit stored MAX effectiveAt, never monoAt - 1");

    assert.equal(received.length, kicksBeforeMono + 1, "lazy-expiry revoke after same-second explicit revoke must emit one Hub kick");
    const monoKick = verifyKickJws(received.at(-1)!.body, "https://hub.example.test/v1/hub/kick", keysRes.keys, monoAt);
    assert.equal(monoKick.ok, true, monoKick.ok ? "" : monoKick.reason);
    if (monoKick.ok) {
      assert.equal(monoKick.payload.cutoff, monoAt, "Hub kick must emit stored MAX effectiveAt, never monoAt - 1");
    }
  } finally {
    await h.close();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { MOVE_SKIPPED } from "../src/directory/types";
import {
  HUB_JWT_TTL_SEC,
  HUB_JWT_TYPE,
  HUB_ORG_JWT_TTL_SEC,
  generateHubSigningSeed,
  hubPublicKeyFromSeed,
  normalizeHubUrl,
  signHubJwtWithSeed,
} from "../src/grants.ts";
import { HUB_KEY_ROTATION_GRACE_SEC } from "../src/directory/hub.ts";
import { harness } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";
import { json, later, orgSetUp } from "./org-fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

function b64urlDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

async function ed25519Key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

async function enrollStation(h: Harness, token: string) {
  const station = await ed25519Key();
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const res = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0" }),
  });
  assert.equal(res.status, 200);
  return station;
}

async function signStationPost(h: Harness, station: { id: string; sign: (m: string) => Promise<string> }, path: string, tag: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const ts = h.now();
  const digest = createHash("sha256").update(body).digest("hex");
  const sig = await station.sign(`${tag}:${h.origin}:${station.id}:${ts}:${digest}`);
  return h.fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": sig,
    },
    body,
  });
}

function verifyHubJwt(token: string, keys: Array<{ kid: string; public_key: string }>) {
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(b64urlDecode(parts[0]!)).toString("utf8"));
  const payload = JSON.parse(Buffer.from(b64urlDecode(parts[1]!)).toString("utf8"));
  const sigBytes = b64urlDecode(parts[2]!);
  assert.equal(header.alg, "ML-DSA-87");
  assert.equal(header.typ, HUB_JWT_TYPE);
  assert.equal(sigBytes.length, 4627);
  const matched = keys.find((k) => k.kid === header.kid);
  assert.ok(matched, `expected key ${header.kid} in published keyset`);
  const pubBytes = b64urlDecode(matched!.public_key);
  assert.equal(pubBytes.length, 2592);
  const ok = ml_dsa87.verify(sigBytes, new TextEncoder().encode(`${parts[0]}.${parts[1]}`), pubBytes);
  assert.equal(ok, true, "ML-DSA-87 JWT signature must verify");
  return { header, payload };
}

test("signHubJwtWithSeed: signs pure post-quantum ML-DSA-87 monoid-hub+jwt and normalizes URLs", () => {
  const seed = generateHubSigningSeed();
  const pubB64 = hubPublicKeyFromSeed(seed);
  assert.equal(b64urlDecode(pubB64).length, 2592, "FIPS 204 ML-DSA-87 raw public key is 2592 bytes");

  const pkSha256 = "a".repeat(64);
  const signed = signHubJwtWithSeed(seed, {
    role: "client",
    sub: "cli-aaaa",
    account: "lin@example.com",
    readOnly: true,
    workspaces: ["ws-1", "ws-2"],
    pk_sha256: pkSha256,
  }, "hub-k1");

  const { header, payload } = verifyHubJwt(signed.token, [{ kid: "hub-k1", public_key: pubB64 }]);
  assert.equal(header.kid, "hub-k1");
  assert.equal(payload.role, "client");
  assert.equal(payload.sub, "cli-aaaa");
  assert.equal(payload.account, "lin@example.com");
  assert.equal(payload.readOnly, true);
  assert.deepEqual(payload.workspaces, ["ws-1", "ws-2"]);
  assert.equal("admin_workspaces" in payload, false);
  assert.equal(payload.pk_sha256, pkSha256);
  assert.equal(payload.exp, signed.expires_at);

  assert.equal(normalizeHubUrl("https://hub.example.test"), "wss://hub.example.test/v1/hub/ws");
  assert.equal(normalizeHubUrl("wss://hub.example.test/custom"), "wss://hub.example.test/custom");
  assert.equal(normalizeHubUrl("http://127.0.0.1:8080"), "ws://127.0.0.1:8080/v1/hub/ws");
  assert.equal(normalizeHubUrl("http://hub.example.test", false), null);
  assert.equal(normalizeHubUrl("ftp://hub.example.test"), null);
});

test("admin-managed Hub config, workspace allowlist, dynamic ML-DSA-87 key rotation, and station/client auto-JWT", async () => {
  // Zero Hub env vars configured on Workers!
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const alice = h.as(aliceTokens);
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);

    // Non-admin cannot reach admin hub routes.
    assert.equal((await bob("GET", "/v1/admin/hub")).status, 404);

    // Create two workspaces as alice.
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "Alpha" })).json()) as any).id as string;
    const ws2 = ((await (await alice("POST", "/v1/workspaces", { name: "Beta" })).json()) as any).id as string;
    assert.ok(ws1 && ws2);

    // Enroll a station into ws1.
    const enr = (await (await alice("POST", `/v1/workspaces/${ws1}/enrollments`, { name: "st-1" })).json()) as any;
    const st = await enrollStation(h, enr.token);

    // Open station presence socket to observe live state pushes.
    const connectTs = h.now();
    const connectSig = await st.sign(`stillfail-station-connect-v1:${h.origin}:${st.id}:${connectTs}`);
    const wsRes = await h.fetch("/v1/stations/connect", {
      headers: {
        upgrade: "websocket",
        "x-stillfail-station": st.id,
        "x-stillfail-ts": String(connectTs),
        "x-stillfail-signature": connectSig,
        "x-stillfail-version": "0.5.0",
      },
    });
    assert.equal(wsRes.status, 101);
    const ws = wsRes.webSocket!;
    const stateFrames: any[] = [];
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "state") stateFrames.push(msg);
      } catch {}
    });
    ws.accept();
    await h.settled();
    await h.heard(ws);
    assert.ok(stateFrames.length >= 1);
    assert.equal(stateFrames.at(-1).hub, undefined, "no hub pushed before admin configures it");

    // Public keys endpoint dynamically generates an ML-DSA-87 signing key with zero env vars.
    const keysRes1 = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: Array<{ kid: string; alg: string; public_key: string }> };
    assert.equal(keysRes1.keys.length, 1);
    assert.equal(keysRes1.keys[0]!.alg, "ML-DSA-87");
    assert.equal(b64urlDecode(keysRes1.keys[0]!.public_key).length, 2592);

    // Admin GET /v1/admin/hub exposes public metadata & cloud_url, never signing_seed or static tokens.
    const initialCfg = (await (await admin("GET", "/v1/admin/hub")).json()) as any;
    assert.equal(initialCfg.url, "");
    assert.equal(initialCfg.mode, "allowlist");
    assert.equal(initialCfg.key_id, keysRes1.keys[0]!.kid);
    assert.equal(initialCfg.cloud_url, h.origin);
    assert.equal("keys_url" in initialCfg, false);
    assert.equal("signing_seed" in initialCfg, false);

    // Before URL is configured, token endpoints return 404 hub_not_configured.
    const pkSha = "b".repeat(64);
    assert.equal((await alice("POST", "/v1/hub/token", { pk_sha256: pkSha })).status, 404);
    assert.equal((await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: pkSha })).status, 404);

    // Admin configures Hub URL in allowlist mode.
    const cfgRes = await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" });
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as any;
    assert.equal(cfg.url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(cfg.mode, "allowlist");

    // Still not allowlisted -> /v1/me has no hub_url and token endpoints return 403 hub_not_enabled.
    const meBefore = (await (await alice("GET", "/v1/me")).json()) as any;
    assert.equal(meBefore.hub_url, undefined);
    assert.equal(meBefore.workspaces.every((w: any) => w.hub_url === undefined), true);
    assert.equal((await alice("POST", "/v1/hub/token", { pk_sha256: pkSha })).status, 403);
    assert.equal((await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: pkSha })).status, 403);

    // Admin enables Hub allowlist ONLY for ws1.
    const beforeFrames = stateFrames.length;
    const toggleRes = await admin("POST", `/v1/admin/workspaces/${ws1}/hub`, { enabled: true });
    assert.equal(toggleRes.status, 200);
    assert.deepEqual(await toggleRes.json(), { id: ws1, hub_enabled: true });
    await h.settled();
    await h.heard(ws);

    // Station presence socket immediately receives updated state frame with hub routing!
    assert.ok(stateFrames.length > beforeFrames, "station received pushed state frame");
    assert.deepEqual(stateFrames.at(-1).hub, { url: "wss://hub.example.test/v1/hub/ws", workspaces: [ws1] });

    // /v1/me advertises hub_url ONLY on ws1, NOT ws2.
    const meAllow = (await (await alice("GET", "/v1/me")).json()) as any;
    const meWs1 = meAllow.workspaces.find((w: any) => w.id === ws1);
    const meWs2 = meAllow.workspaces.find((w: any) => w.id === ws2);
    assert.equal(meWs1.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(meWs2.hub_url, undefined);

    // Client ML-DSA-87 JWT includes ONLY allowlisted ws1, verifies against /.well-known/monoid-hub-keys.
    const cliTokRes = await alice("POST", "/v1/hub/token", { pk_sha256: pkSha });
    assert.equal(cliTokRes.status, 200);
    const cliTok = (await cliTokRes.json()) as any;
    assert.deepEqual(cliTok.workspaces, [ws1]);
    const cliVerified = verifyHubJwt(cliTok.token, keysRes1.keys);
    assert.equal(cliVerified.payload.role, "client");
    assert.equal(cliVerified.payload.account, meAllow.user.sub, "client Hub JWT account claim carries real user sub, not email");
    assert.deepEqual(cliVerified.payload.workspaces, [ws1]);
    assert.deepEqual(cliVerified.payload.admin_workspaces, [ws1]);
    assert.equal(cliVerified.payload.pk_sha256, pkSha);

    for (const [workspace, role] of [[ws1, "member"], [ws2, "admin"]]) {
      const invite = await alice("POST", `/v1/workspaces/${workspace}/invitations`, { email: "bob@example.test", role });
      assert.equal(invite.status, 200);
      const { token } = await invite.json() as { token: string };
      assert.equal((await bob("POST", "/v1/invitations/accept", { token })).status, 200);
    }
    const bobToken = async (workspace?: string) => {
      const response = await bob("POST", "/v1/hub/token", { pk_sha256: pkSha, workspace });
      assert.equal(response.status, 200);
      const { token } = await response.json() as { token: string };
      return verifyHubJwt(token, keysRes1.keys).payload;
    };
    assert.deepEqual((await bobToken()).admin_workspaces, [], "admin of a disabled workspace receives no write grants");
    assert.equal((await admin("POST", `/v1/admin/workspaces/${ws2}/hub`, { enabled: true })).status, 200);
    const mixed = await bobToken();
    assert.deepEqual(new Set(mixed.workspaces), new Set([ws1, ws2]));
    assert.deepEqual(mixed.admin_workspaces, [ws2]);
    assert.deepEqual((await bobToken(ws1)).admin_workspaces, []);
    assert.deepEqual((await bobToken(ws2)).admin_workspaces, [ws2]);
    assert.equal((await admin("POST", `/v1/admin/workspaces/${ws2}/hub`, { enabled: false })).status, 200);

    // Station ML-DSA-87 JWT signed via station key, role="station", sub=st.id, verifies against /.well-known/monoid-hub-keys!
    const stPkSha = "c".repeat(64);
    const stTokRes = await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: stPkSha });
    assert.equal(stTokRes.status, 200);
    const stTok = (await stTokRes.json()) as any;
    assert.equal(stTok.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(stTok.station, st.id);
    assert.deepEqual(stTok.workspaces, [ws1]);
    const stVerified = verifyHubJwt(stTok.token, keysRes1.keys);
    assert.equal(stVerified.payload.role, "station");
    assert.equal(stVerified.payload.sub, st.id);
    assert.deepEqual(stVerified.payload.workspaces, [ws1]);
    assert.equal("admin_workspaces" in stVerified.payload, false);
    assert.equal(stVerified.payload.pk_sha256, stPkSha);

    // Rotate ML-DSA-87 key dynamically: /.well-known/monoid-hub-keys publishes BOTH new + previous key (24h grace).
    const rotRes = await admin("POST", "/v1/admin/hub/rotate-key", {});
    assert.equal(rotRes.status, 200);
    const rotated = (await rotRes.json()) as any;
    assert.notEqual(rotated.key_id, initialCfg.key_id);
    assert.equal(rotated.prev_key_id, initialCfg.key_id);

    const keysRes2 = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: Array<{ kid: string; public_key: string }> };
    assert.equal(keysRes2.keys.length, 2);
    assert.equal(keysRes2.keys[0]!.kid, rotated.key_id);
    assert.equal(keysRes2.keys[1]!.kid, initialCfg.key_id);

    // Old station token still verifies under previous key; newly minted token verifies under new active key.
    verifyHubJwt(stTok.token, keysRes2.keys);
    const stTok2 = (await (await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: stPkSha })).json()) as any;
    const stVerified2 = verifyHubJwt(stTok2.token, keysRes2.keys);
    assert.equal(stVerified2.header.kid, rotated.key_id);

    // Mode "all" enables ws2 as well; mode "off" clears hub from station state frame.
    assert.equal((await admin("POST", "/v1/admin/hub", { mode: "all" })).status, 200);
    const meAll = (await (await alice("GET", "/v1/me")).json()) as any;
    assert.equal(meAll.workspaces.every((w: any) => w.hub_url === "wss://hub.example.test/v1/hub/ws"), true);

    const beforeOff = stateFrames.length;
    assert.equal((await admin("POST", "/v1/admin/hub", { mode: "off" })).status, 200);
    await h.settled();
    await h.heard(ws);
    assert.ok(stateFrames.length > beforeOff);
    assert.equal(stateFrames.at(-1).hub, undefined, "turning Hub off removes hub from station state frame");

    // Admin workspace list reports hub_enabled and audit records all 3 actions.
    const adminWs = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces as any[];
    assert.equal(adminWs.find((w) => w.id === ws1).hub_enabled, true);
    assert.equal(adminWs.find((w) => w.id === ws2).hub_enabled, false);
    const auditActions = (((await (await admin("GET", "/v1/admin/audit")).json()) as any).audit as any[]).map((a) => a.action);
    assert.ok(auditActions.includes("hub.config"));
    assert.ok(auditActions.includes("workspace.hub"));
    assert.ok(auditActions.includes("hub.rotate_key"));

    // URL validation matches station/client rules (no userinfo, no non-loopback ws://) and hub_config is skipped on cloud move.
    assert.equal(normalizeHubUrl("wss://user:pass@hub.example.com/v1/hub/ws", true), null);
    assert.equal(normalizeHubUrl("ws://hub.example.com/v1/hub/ws", true), null);
    assert.equal(normalizeHubUrl("http://hub.example.com", true), null);
    assert.equal(normalizeHubUrl("http://127.0.0.1:8080", false), "ws://127.0.0.1:8080/v1/hub/ws");
    assert.equal(normalizeHubUrl("https://hub.example.com", false), "wss://hub.example.com/v1/hub/ws");
    assert.equal(MOVE_SKIPPED.has("hub_config"), true);

    ws.close(1000, "done");
  } finally {
    await h.close();
  }
});

test("Contract B: enterprise Hub JWT TTL (1800s), mixed personal continuity (43200s + org_exp), IAM cap, rotation grace", async () => {
  assert.equal(HUB_JWT_TTL_SEC, 43200);
  assert.equal(HUB_ORG_JWT_TTL_SEC, 1800);
  assert.equal(HUB_KEY_ROTATION_GRACE_SEC, 86400);

  // Pure unit checks for signHubJwtWithSeed with explicit snapshot `iat`.
  const seed = generateHubSigningSeed();
  const pubB64 = hubPublicKeyFromSeed(seed);
  const pk = "e".repeat(64);
  const iat = 1700001000;

  // 1. Pure personal omits org_workspaces/org_exp and keeps 43200s TTL.
  const personal = signHubJwtWithSeed(seed, { role: "client", sub: "cli-p", account: "acc_p", workspaces: ["ws_p"], iat, pk_sha256: pk }, "k1");
  const pVer = verifyHubJwt(personal.token, [{ kid: "k1", public_key: pubB64 }]);
  assert.equal(pVer.payload.iat, iat);
  assert.equal(pVer.payload.exp, iat + 43200);
  assert.equal(personal.expires_at, iat + 43200);
  assert.equal("org_workspaces" in pVer.payload, false);
  assert.equal("org_exp" in pVer.payload, false);

  // 2. Pure enterprise: exp = org_exp = iat + 1800.
  const pureOrg = signHubJwtWithSeed(seed, { role: "client", sub: "cli-o", account: "acc_o", workspaces: ["ws_o"], org_workspaces: ["ws_o"], iat, pk_sha256: pk }, "k1");
  const oVer = verifyHubJwt(pureOrg.token, [{ kid: "k1", public_key: pubB64 }]);
  assert.equal(oVer.payload.exp, iat + 1800);
  assert.equal(oVer.payload.org_exp, iat + 1800);
  assert.deepEqual(oVer.payload.org_workspaces, ["ws_o"]);
  assert.equal(pureOrg.org_exp, iat + 1800);

  // 3. Pure enterprise with earlier IAM expiresAt: exp = org_exp = min(iat + 1800, iamExpiresAt).
  const iamCap = iat + 900;
  const pureOrgCapped = signHubJwtWithSeed(seed, { role: "client", sub: "cli-oc", account: "acc_o", workspaces: ["ws_o"], org_workspaces: ["ws_o"], iat, pk_sha256: pk }, "k1", iamCap);
  const ocVer = verifyHubJwt(pureOrgCapped.token, [{ kid: "k1", public_key: pubB64 }]);
  assert.equal(ocVer.payload.exp, iamCap);
  assert.equal(ocVer.payload.org_exp, iamCap);
  assert.equal(pureOrgCapped.expires_at, iamCap);

  // 4. Mixed personal + enterprise: exp stays 43200s (personal stream continuity), org_exp = min(iat + 1800, iamExpiresAt).
  const mixed = signHubJwtWithSeed(seed, {
    role: "client",
    sub: "cli-m",
    account: "acc_m",
    workspaces: ["ws_p", "ws_o"],
    org_workspaces: ["ws_o"],
    iat,
    pk_sha256: pk,
  }, "k1", iamCap);
  const mVer = verifyHubJwt(mixed.token, [{ kid: "k1", public_key: pubB64 }]);
  assert.equal(mVer.payload.exp, iat + 43200, "mixed ticket keeps 43200s exp for personal stream continuity");
  assert.equal(mVer.payload.org_exp, iamCap, "mixed ticket caps org_exp to min(iat+1800, iamExpiresAt)");
  assert.deepEqual(mVer.payload.org_workspaces, ["ws_o"]);

  // End-to-end Miniflare DO check with org workspace + personal workspace + key rotation grace.
  const h = await harness();
  try {
    const { operator, org, olga, mia, sub } = await orgSetUp(h);
    const wsOrg = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Corp" }))).id as string;
    const wsOrg2 = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Corp Indefinite" }))).id as string;
    const wsPersonal = (await json(mia("POST", "/v1/workspaces", { name: "Mia Personal" }))).id as string;
    const iamEnd = h.now() + 720;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsOrg}/access`, {
      principal_type: "user",
      principal_id: sub.mia,
      role: "member",
      expires_at: iamEnd,
    }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsOrg2}/access`, {
      principal_type: "user",
      principal_id: sub.mia,
      role: "member",
    }));

    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test/v1/hub/ws", mode: "allowlist" }));
    await json(operator("POST", `/v1/admin/workspaces/${wsOrg}/hub`, { enabled: true }));
    await json(operator("POST", `/v1/admin/workspaces/${wsOrg2}/hub`, { enabled: true }));

    const keys1 = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: Array<{ kid: string; public_key: string }> };

    // A. Pure multi-enterprise request (wsPersonal not yet enabled): exp = org_exp = iamEnd even though wsOrg2 has indefinite IAM.
    const multiOrgRes = await json(mia("POST", "/v1/hub/token", { pk_sha256: pk }));
    const multiOrgJwt = verifyHubJwt(multiOrgRes.token, keys1.keys);
    assert.deepEqual(new Set(multiOrgJwt.payload.workspaces), new Set([wsOrg, wsOrg2]));
    assert.deepEqual(new Set(multiOrgJwt.payload.org_workspaces), new Set([wsOrg, wsOrg2]));
    assert.equal(multiOrgJwt.payload.exp, iamEnd);
    assert.equal(multiOrgJwt.payload.org_exp, iamEnd);
    assert.equal(multiOrgRes.expires_at, iamEnd);
    assert.equal(multiOrgRes.org_exp, iamEnd);

    await json(operator("POST", `/v1/admin/workspaces/${wsPersonal}/hub`, { enabled: true }));

    // B. Pure personal request.
    const pRes = await json(mia("POST", "/v1/hub/token", { pk_sha256: pk, workspace: wsPersonal }));
    const pJwt = verifyHubJwt(pRes.token, keys1.keys);
    assert.equal(pJwt.payload.exp, pJwt.payload.iat + 43200);
    assert.equal("org_workspaces" in pJwt.payload, false);
    assert.equal("org_exp" in pJwt.payload, false);

    // C. Pure single enterprise request capped by earlier IAM expires_at.
    const oRes = await json(mia("POST", "/v1/hub/token", { pk_sha256: pk, workspace: wsOrg }));
    const oJwt = verifyHubJwt(oRes.token, keys1.keys);
    assert.equal(oJwt.payload.exp, iamEnd);
    assert.equal(oJwt.payload.org_exp, iamEnd);
    assert.deepEqual(oJwt.payload.org_workspaces, [wsOrg]);
    assert.equal(oRes.expires_at, iamEnd);
    assert.equal(oRes.org_exp, iamEnd);
    assert.deepEqual(oRes.org_workspaces, [wsOrg]);

    // D. Mixed personal + multi-enterprise request preserves personal 43200s exp while capping org_exp to earliest IAM expiry.
    const mxRes = await json(mia("POST", "/v1/hub/token", { pk_sha256: pk }));
    const mxJwt = verifyHubJwt(mxRes.token, keys1.keys);
    assert.deepEqual(new Set(mxJwt.payload.workspaces), new Set([wsPersonal, wsOrg, wsOrg2]));
    assert.deepEqual(new Set(mxJwt.payload.org_workspaces), new Set([wsOrg, wsOrg2]));
    assert.equal(mxJwt.payload.exp, mxJwt.payload.iat + 43200);
    assert.equal(mxJwt.payload.org_exp, iamEnd);
    assert.equal(mxRes.expires_at, mxJwt.payload.iat + 43200);
    assert.equal(mxRes.org_exp, iamEnd);

    // D. Rotate signing key: previous key stays valid during 24h (86400s) grace window, dropped after.
    await json(operator("POST", "/v1/admin/hub/rotate-key", {}));
    await later(h, 86400 - 10);
    const keysGrace = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: Array<{ kid: string; public_key: string }> };
    assert.equal(keysGrace.keys.length, 2, "previous key remains published inside 86400s grace window");
    verifyHubJwt(mxRes.token, keysGrace.keys);

    await later(h, 20);
    const keysAfter = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: Array<{ kid: string; public_key: string }> };
    assert.equal(keysAfter.keys.length, 1, "previous key retires after 86400s grace window");
  } finally {
    await h.close();
  }
});

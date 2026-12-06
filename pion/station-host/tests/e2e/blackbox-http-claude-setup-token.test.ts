// Black-box HTTP member-door parity tests (Batch 6A): claude-setup-token.test.ts
// (POST /profiles/claude-token token validation, line-wrap stripping, Anthropic /v1/models 401->400 &
// unreachable->502 refusal without creating a profile, 200 profile creation + credentials file,
// POST /profiles/:id/reset-quota refusal for token logins, POST /profiles/:id/login-token replacement
// & non-claude/unknown refusal, and read-only viewer 403 with owner 200 positive control)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /profiles/claude-token & /login-token validate, check Anthropic, persist credentials, and enforce RBAC", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  let mockMode: "ok" | "unauthorized" | "error" = "ok";
  let anthropicHits = 0;
  let lastAuthHeader = "";
  const anthropic = createServer((req, res) => {
    anthropicHits++;
    lastAuthHeader = String(req.headers["authorization"] ?? "");
    if (req.url?.startsWith("/v1/models")) {
      if (mockMode === "unauthorized") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "authentication_error", message: "invalid bearer token" } }));
        return;
      }
      if (mockMode === "error") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "overloaded_error", message: "try later" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }, { id: "claude-haiku-5-5" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => anthropic.listen(0, "127.0.0.1", r));
  const anthropicPort = (anthropic.address() as AddressInfo).port;

  const a = stationDir({
    language: "en",
    profiles: [
      { id: "sub-cc", name: "Claude Sub", runtime: "claude", home: "homes/sub-cc", access: { kind: "subscription" }, models: ["claude-opus-5-5"] },
      { id: "api-cc", name: "Claude API", runtime: "claude", home: "homes/api-cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  // Seed an old subscription credential in homes/sub-cc to verify login-token replaces it.
  mkdirSync(join(a.data, "homes/sub-cc"), { recursive: true });
  writeFileSync(join(a.data, "homes/sub-cc/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old-oauth-token", refreshToken: "old-refresh" } }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_ANTHROPIC_API: `http://127.0.0.1:${anthropicPort}`,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const validToken = "sk-ant-oat01-ABCDEFGH1234567890_validtoken";
    const wrappedToken = "  sk-ant-oat01-ABCDEFGH\n1234567890_validtoken  \r\n";

    // 1. Read-only viewer refused with 403 (positive control follows below with 200).
    assert.equal((await ask(viewer, "POST", "/profiles/claude-token", { token: validToken })).status, 403);
    assert.equal((await ask(viewer, "POST", "/profiles/sub-cc/login-token", { token: validToken })).status, 403);

    // 2. Non-token formats (API key, short code) rejected 400 before hitting Anthropic.
    const hitsBefore = anthropicHits;
    assert.equal((await ask(owner, "POST", "/profiles/claude-token", { token: "sk-ant-api03-1234567890abcdef1234567890" })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/claude-token", { token: "short-code" })).status, 400);
    assert.equal(anthropicHits, hitsBefore, "invalid token format must be rejected without calling Anthropic");

    // 3. Anthropic 401 -> 400 refusal and no new profile created.
    mockMode = "unauthorized";
    const ref401 = await ask(owner, "POST", "/profiles/claude-token", { token: validToken });
    assert.equal(ref401.status, 400, ref401.text);
    const ovAfter401 = await ask(owner, "GET", "/overview");
    assert.equal(ovAfter401.status, 200);
    assert.equal(ovAfter401.json.profiles.length, 2, "401 refusal must not create a profile");

    // 4. Anthropic 503 -> 502 upstream refusal and no new profile created.
    mockMode = "error";
    const ref502 = await ask(owner, "POST", "/profiles/claude-token", { token: validToken });
    assert.equal(ref502.status, 502, ref502.text);
    const ovAfter502 = await ask(owner, "GET", "/overview");
    assert.equal(ovAfter502.json.profiles.length, 2, "502 refusal must not create a profile");

    // 5. Positive control: valid terminal-wrapped token with Anthropic 200 creates profile & writes credentials.
    mockMode = "ok";
    const created = await ask(owner, "POST", "/profiles/claude-token", { token: wrappedToken });
    assert.equal(created.status, 200, created.text);
    assert.equal(lastAuthHeader, `Bearer ${validToken}`, "terminal line wrapping must be stripped before calling Anthropic");
    const newId = created.json.id as string;
    assert.ok(typeof newId === "string" && newId.length > 0, created.text);
    const ovAfterCreate = await ask(owner, "GET", "/overview");
    assert.equal(ovAfterCreate.status, 200);
    const found = ovAfterCreate.json.profiles.find((x: any) => x.id === newId);
    assert.ok(found, `created profile ${newId} must appear in GET /overview`);
    assert.equal(found.runtime, "claude");
    const credPath = join(a.data, "homes", newId, ".credentials.json");
    assert.ok(existsSync(credPath), `credentials file must exist at ${credPath}`);
    const cred = JSON.parse(readFileSync(credPath, "utf8"));
    assert.equal(cred.claudeAiOauth?.accessToken, validToken);

    // 6. POST /profiles/:id/reset-quota: missing idempotency-key -> 400; with key on setup-token login -> 409 claudeTokenNoReset;
    //    control on non-subscription api-cc with key -> 400 (not 409).
    const resetNoKey = await ask(owner, "POST", `/profiles/${encodeURIComponent(newId)}/reset-quota`, {});
    assert.equal(resetNoKey.status, 400, resetNoKey.text);
    assert.equal(resetNoKey.json?.error, "reset requires an idempotency key");

    const resetRes = await ask(owner, "POST", `/profiles/${encodeURIComponent(newId)}/reset-quota`, {}, { "idempotency-key": "k-reset-1" });
    assert.equal(resetRes.status, 409, `reset-quota with idempotency-key must return 409 for setup-token login, got ${resetRes.status}: ${resetRes.text}`);
    assert.equal(resetRes.json?.error, "Accounts signed in with claude setup-token can't reset limits", resetRes.text);

    const resetApiCtrl = await ask(owner, "POST", "/profiles/api-cc/reset-quota", {}, { "idempotency-key": "k-reset-api" });
    assert.equal(resetApiCtrl.status, 400, resetApiCtrl.text);

    // 7. POST /profiles/:id/login-token: 404 unknown, 400 non-subscription (api-cc), 200 on sub-cc replaces old login
    //    and causes subsequent reset-quota on sub-cc with idempotency-key to also return 409 claudeTokenNoReset.
    assert.equal((await ask(owner, "POST", "/profiles/no-such-profile/login-token", { token: validToken })).status, 404);
    assert.equal((await ask(owner, "POST", "/profiles/api-cc/login-token", { token: validToken })).status, 400);
    const newToken2 = "sk-ant-oat01-ZYXWVUTS9876543210_replaced";
    const relogin = await ask(owner, "POST", "/profiles/sub-cc/login-token", { token: newToken2 });
    assert.equal(relogin.status, 200, relogin.text);
    const subCred = JSON.parse(readFileSync(join(a.data, "homes/sub-cc/.credentials.json"), "utf8"));
    assert.equal(subCred.claudeAiOauth?.accessToken, newToken2);
    assert.equal(subCred.claudeAiOauth?.refreshToken, undefined, "replaced login must drop old refreshToken");

    const resetSubAfter = await ask(owner, "POST", "/profiles/sub-cc/reset-quota", {}, { "idempotency-key": "k-reset-sub" });
    assert.equal(resetSubAfter.status, 409, resetSubAfter.text);
    assert.equal(resetSubAfter.json?.error, "Accounts signed in with claude setup-token can't reset limits", resetSubAfter.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await new Promise<void>((r) => anthropic.close(() => r()));
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { createLocalJWKSet, jwtVerify } from "jose";
import { ulid } from "ulid";
import { digest, randomSecret, signSupportToken, type Tokens } from "../src/auth.ts";
import { IDENTITY_TOKEN_TTL_SEC, IDENTITY_TOKEN_TYPE } from "../src/grants.ts";
import type { Env } from "../src/env.ts";
import { harness, NOW_MS } from "./harness.ts";

type H = Awaited<ReturnType<typeof harness>>;

interface IdentityResponse {
  identity_token: string;
  token_type: string;
  audience: string;
  expires_at: number;
  subject?: string;
  name?: string;
}

async function verifyIdentityJwt(h: H, token: string, expectedNonce: string, expectedSub: string) {
  const keysRes = await h.fetch("/.well-known/stillfail-grant-keys");
  assert.equal(keysRes.status, 200);
  const jwks = (await keysRes.json()) as { keys: Record<string, unknown>[] };
  const verified = await jwtVerify(token, createLocalJWKSet(jwks as { keys: any[] }), {
    algorithms: ["EdDSA"],
    typ: IDENTITY_TOKEN_TYPE,
    issuer: "stillfail-cloud",
    audience: "monoid.link",
    currentDate: new Date(NOW_MS),
  });
  assert.equal(verified.protectedHeader.alg, "EdDSA");
  assert.equal(verified.protectedHeader.typ, IDENTITY_TOKEN_TYPE);
  assert.equal(typeof verified.protectedHeader.kid, "string");
  const p = verified.payload as Record<string, unknown>;
  assert.equal(p.iss, "stillfail-cloud");
  assert.equal(p.aud, "monoid.link");
  assert.equal(p.sub, expectedSub);
  assert.equal(p.nonce, expectedNonce);
  assert.equal(typeof p.jti, "string");
  assert.match(p.jti as string, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(typeof p.iat, "number");
  assert.equal(typeof p.exp, "number");
  assert.equal((p.exp as number) - (p.iat as number), IDENTITY_TOKEN_TTL_SEC);
  assert.equal("email" in p, false, "identity JWT must never include email");
  assert.equal("sid" in p, false, "identity JWT must never include session ID");
  assert.deepEqual(
    Object.keys(p).sort(),
    ["aud", "exp", "iat", "iss", "jti", "name", "nonce", "sub"],
  );
  return p;
}

function assertIdentityBodyOnly(body: Record<string, unknown>, includeProfile: boolean) {
  assert.equal(body.token_type, IDENTITY_TOKEN_TYPE);
  assert.equal(body.audience, "monoid.link");
  assert.equal(typeof body.identity_token, "string");
  assert.equal(typeof body.expires_at, "number");
  for (const forbidden of ["access_token", "refresh_token", "email", "session_id", "session_expires_at", "refresh_expires_at", "picture"]) {
    assert.equal(forbidden in body, false, `identity response must omit ${forbidden}`);
  }
  const expectedKeys = includeProfile
    ? ["audience", "expires_at", "identity_token", "name", "subject", "token_type"]
    : ["audience", "expires_at", "identity_token", "token_type"];
  assert.deepEqual(Object.keys(body).sort(), expectedKeys);
}

async function sessionCount(h: H, tokens: Tokens): Promise<number> {
  const res = await h.as(tokens)("GET", "/v1/auth/sessions");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { sessions: unknown[] };
  return body.sessions.length;
}

async function startIdentityFlow(
  h: H,
  ip: string,
  sub: string,
  callback: string,
  identityNonce: string,
  lang = "zh",
) {
  const verifier = randomSecret();
  const state = randomSecret();
  const query = new URLSearchParams({
    state,
    redirect_uri: callback,
    code_challenge: await digest(verifier),
    code_challenge_method: "S256",
    name: "monoid.link desktop",
    client_id: "monoid-link",
    nonce: identityNonce,
    lang,
  });
  const start = await h.fetch(`/v1/auth/google/start?${query}`, {
    redirect: "manual",
    headers: { "cf-connecting-ip": ip },
  });
  assert.equal(start.status, 200);
  const chooseHtml = await start.text();
  const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(chooseHtml)![1]!;
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = cookie.split("=")[1]!;

  const post = (fields: Record<string, string>) =>
    h.fetch(`/v1/auth/login/${id}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: h.origin,
        cookie,
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ csrf, ...fields }).toString(),
    });

  const completeViaGoogle = async () => {
    const gone = await post({ via: "google" });
    assert.equal(gone.status, 302);
    const google = new URL(gone.headers.get("location")!);
    assert.equal(google.origin, "https://accounts.google.com");
    assert.notEqual(google.searchParams.get("nonce"), identityNonce, "OIDC nonce must stay distinct from identity nonce");
    const googleCode = randomSecret();
    h.codes.set(googleCode, {
      nonce: google.searchParams.get("nonce")!,
      challenge: google.searchParams.get("code_challenge")!,
      sub,
    });
    const finished = await h.fetch(
      `/v1/auth/google/callback?${new URLSearchParams({ state: google.searchParams.get("state")!, code: googleCode })}`,
      { headers: { cookie: gone.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" },
    );
    assert.equal(finished.status, 302);
    const loc = new URL(finished.headers.get("location")!);
    assert.equal(loc.searchParams.get("state"), state);
    assert.equal(finished.headers.get("location")!.split("?")[0], callback);
    return loc.searchParams.get("code")!;
  };

  return { chooseHtml, post, completeViaGoogle, verifier };
}

test("standalone PKCE flow issues scoped monoid-identity+jwt without creating sessions or returning tokens", async () => {
  const h = await harness({ mail: true });
  try {
    const existingTokens = await h.login("lin");
    const before = await sessionCount(h, existingTokens);
    assert.equal(before, 1);

    for (const [i, callback] of ["monoidlink://auth/callback", "http://127.0.0.1:43210/oauth/callback"].entries()) {
      const nonce = randomSecret();
      const lang = i === 0 ? "zh" : "en";
      const flow = await startIdentityFlow(h, `10.5.0.${i + 1}`, "lin", callback, nonce, lang);
      assert.match(flow.chooseHtml, /monoid\.link/);
      assert.match(flow.chooseHtml, /class="card"/);
      assert.match(flow.chooseHtml, /class="idp-bar"/);
      assert.match(flow.chooseHtml, /class="scope-foot"/);
      assert.match(flow.chooseHtml, /class="legal-out"/);
      assert.doesNotMatch(flow.chooseHtml, /A phone, a laptop and a station/);
      assert.doesNotMatch(flow.chooseHtml, /class="identity"/);
      if (lang === "zh") {
        assert.match(flow.chooseHtml, /仅向 <strong>monoid\.link<\/strong> 共享账号 ID 和显示名称，不含邮箱。首次使用将自动创建 Monoid 账号。/);
        assert.match(flow.chooseHtml, /class="divider">或使用邮箱<\/div>/);
      } else {
        assert.match(flow.chooseHtml, /Shares only your account ID and display name with <strong>monoid\.link<\/strong> — never your email\. New here\? A Monoid account is created automatically\./);
        assert.match(flow.chooseHtml, /class="divider">or<\/div>/);
      }

      const code = await flow.completeViaGoogle();
      // Swapping redirect_uri during token exchange must fail.
      const wrongRedirect = i === 0 ? "http://127.0.0.1:43210/oauth/callback" : "monoidlink://auth/callback";
      const mismatch = await h.fetch("/v1/auth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, code_verifier: flow.verifier, redirect_uri: wrongRedirect }),
      });
      assert.equal(mismatch.status, 401);

      const exchanged = await h.fetch("/v1/auth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, code_verifier: flow.verifier, redirect_uri: callback }),
      });
      assert.equal(exchanged.status, 200);
      const body = (await exchanged.json()) as Record<string, unknown>;
      assertIdentityBodyOnly(body, true);
      assert.equal(body.subject, "lin");
      assert.equal(body.name, "Name of lin");
      const claims = await verifyIdentityJwt(h, body.identity_token as string, nonce, "lin");
      assert.equal(claims.name, "Name of lin");
    }

    assert.equal(await sessionCount(h, existingTokens), before, "standalone identity logins must leave session count unchanged");

    // Brand-new account signing in via monoid-link creates zero Account DO sessions.
    const freshNonce = randomSecret();
    const freshFlow = await startIdentityFlow(h, "10.5.0.9", "brand-new", "monoidlink://auth/callback", freshNonce, "en");
    const freshCode = await freshFlow.completeViaGoogle();
    const freshRes = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: freshCode, code_verifier: freshFlow.verifier, redirect_uri: "monoidlink://auth/callback" }),
    });
    assert.equal(freshRes.status, 200);
    const freshBody = (await freshRes.json()) as IdentityResponse;
    await verifyIdentityJwt(h, freshBody.identity_token, freshNonce, "brand-new");
    const freshStatus = await (await h.object("ACCOUNTS", "brand-new")).identityStatus();
    assert.equal(freshStatus, null, "brand-new identity login must not create an Account DO record or session");
    const freshProfile = await (await h.object("DIRECTORY", "primary")).identityProfile("brand-new");
    assert.deepEqual(
      freshProfile ? { blocked: freshProfile.blocked, name: freshProfile.name, picture: freshProfile.picture } : null,
      { blocked: false, name: "Name of brand-new", picture: "https://example.test/p.png" },
    );
  } finally {
    await h.close();
  }
});

test("email code page discloses monoid.link and keeps monoidlink: in CSP form-action", async () => {
  const h = await harness({ mail: true });
  try {
    const nonce = randomSecret();
    const flow = await startIdentityFlow(h, "10.6.0.1", "lin", "monoidlink://auth/callback", nonce, "zh");
    const sent = await flow.post({ via: "email", email: "lin@example.com" });
    assert.equal(sent.status, 200);
    assert.match(sent.headers.get("content-security-policy") ?? "", /form-action[^;]*monoidlink:/);
    const codeHtml = await sent.text();
    assert.match(codeHtml, /monoid\.link/);
    assert.match(codeHtml, /class="card"/);
    assert.match(codeHtml, /class="idp-bar"/);
    assert.match(codeHtml, /class="scope-foot"/);
    assert.doesNotMatch(codeHtml, /A phone, a laptop and a station/);
    assert.doesNotMatch(codeHtml, /首次使用将自动创建 Monoid 账号/);
    assert.match(codeHtml, /已向 <strong>lin@example\.com<\/strong> 发送 6 位验证码（10 分钟内有效）/);
    assert.match(codeHtml, /仅向 <strong>monoid\.link<\/strong> 共享账号 ID 和显示名称，不含邮箱。/);
    const mail = h.mails.at(-1)!;
    assert.match(mail.text, /monoid\.link/);
    assert.match(mail.html, /monoid\.link/);
    const match = /\b(\d{3}) (\d{3})\b/.exec(mail.text)!;
    const finished = await flow.post({ via: "code", code: match[1]! + match[2]! });
    assert.equal(finished.status, 302);
    const loc = new URL(finished.headers.get("location")!);
    assert.equal(finished.headers.get("location")!.split("?")[0], "monoidlink://auth/callback");
    const res = await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: loc.searchParams.get("code"), code_verifier: flow.verifier, redirect_uri: "monoidlink://auth/callback" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assertIdentityBodyOnly(body, true);
    await verifyIdentityJwt(h, body.identity_token as string, nonce, body.subject as string);
  } finally {
    await h.close();
  }
});

test("device code flow discloses monoid.link, preserves session count, supports retry, and cancels cleanly", async () => {
  const h = await harness({ mail: true });
  try {
    const existingTokens = await h.login("lin");
    const before = await sessionCount(h, existingTokens);

    const id = randomSecret();
    const verifier = randomSecret();
    const nonce = randomSecret();
    const startRes = await h.fetch("/v1/auth/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.7.0.1" },
      body: JSON.stringify({
        id,
        code_challenge: await digest(verifier),
        name: "monoid.link CLI",
        client_id: "monoid-link",
        nonce,
      }),
    });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as { verification_uri: string };

    const verifyPath = new URL(started.verification_uri).pathname;
    const authPageRes = await h.fetch(`${verifyPath}?lang=en`);
    assert.equal(authPageRes.status, 200);
    const authHtml = await authPageRes.text();
    assert.match(authHtml, /monoid\.link/);
    assert.match(authHtml, /class="card"/);
    assert.match(authHtml, /class="device-row"/);
    assert.match(authHtml, /<h1>Authorize monoid\.link<\/h1>/);
    assert.match(authHtml, /Device: <strong>monoid\.link CLI<\/strong>/);
    assert.match(authHtml, /Shares only your account ID and display name with <strong>monoid\.link<\/strong> — never your email\. New here\? A Monoid account is created automatically\./);
    assert.doesNotMatch(authHtml, /A phone, a laptop and a station/);
    assert.doesNotMatch(authHtml, /class="identity"/);
    assert.doesNotMatch(authHtml, /Signing in to .* for .*monoid\.link CLI/);
    assert.doesNotMatch(authHtml, /reach stations in your workspaces/);
    const cookie = authPageRes.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = cookie.split("=")[1]!;

    const gone = await h.fetch(`/v1/auth/login/${id}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": "10.7.0.1" },
      body: new URLSearchParams({ csrf, via: "google" }).toString(),
    });
    assert.equal(gone.status, 302);
    const google = new URL(gone.headers.get("location")!);
    const googleCode = randomSecret();
    h.codes.set(googleCode, { nonce: google.searchParams.get("nonce")!, challenge: google.searchParams.get("code_challenge")!, sub: "lin" });
    const callback = await h.fetch(
      `/v1/auth/google/callback?${new URLSearchParams({ state: google.searchParams.get("state")!, code: googleCode })}`,
      { headers: { cookie: gone.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" },
    );
    assert.equal(callback.status, 302);
    const completeUrl = new URL(callback.headers.get("location")!);
    assert.equal(completeUrl.pathname, "/v1/auth/device/complete");
    assert.equal(completeUrl.searchParams.get("client"), "monoid-link");

    for (const [lang, pattern] of [
      ["zh", /<h1>已完成登录确认<\/h1><p class="subtitle">你可以返回 <strong>monoid\.link<\/strong> 继续，现在可以关闭此页面。<\/p>/],
      ["en", /<h1>Sign-in confirmed<\/h1><p class="subtitle">Return to <strong>monoid\.link<\/strong> to continue\. You can close this page\.<\/p>/],
    ] as const) {
      const doneRes = await h.fetch(`${completeUrl.pathname}?client=monoid-link&lang=${lang}`);
      assert.equal(doneRes.status, 200);
      const doneHtml = await doneRes.text();
      assert.match(doneHtml, /class="card"/);
      assert.match(doneHtml, /class="state-icon ok"/);
      assert.doesNotMatch(doneHtml, /class="scope-foot"/);
      assert.doesNotMatch(doneHtml, /A phone, a laptop and a station/);
      assert.match(doneHtml, pattern);
    }
    // Unknown client param falls back to standard completion copy without reflecting input.
    const unknownRes = await h.fetch(`${completeUrl.pathname}?client=%3Cscript%3E&lang=en`);
    const unknownHtml = await unknownRes.text();
    assert.doesNotMatch(unknownHtml, /<script>/i);
    assert.match(unknownHtml, /A phone, a laptop and a station/);

    const poll1 = await h.fetch("/v1/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, code_verifier: verifier }),
    });
    assert.equal(poll1.status, 200);
    const body1 = (await poll1.json()) as Record<string, unknown>;
    assertIdentityBodyOnly(body1, true);
    await verifyIdentityJwt(h, body1.identity_token as string, nonce, "lin");

    // Retry returns sealed identical identity response.
    const poll2 = await h.fetch("/v1/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, code_verifier: verifier }),
    });
    assert.equal(poll2.status, 200);
    assert.deepEqual(await poll2.json(), body1);

    // Cancelling after sealed identity issuance succeeds without touching Account sessions.
    const cancelRes = await h.fetch("/v1/auth/device/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, code_verifier: verifier }),
    });
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(await cancelRes.json(), { cancelled: true });

    assert.equal(await sessionCount(h, existingTokens), before, "device identity flow must leave session count unchanged");
  } finally {
    await h.close();
  }
});

test("Google-only device authorize page also discloses monoid.link", async () => {
  const h = await harness();
  try {
    const id = randomSecret();
    const startRes = await h.fetch("/v1/auth/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.7.0.9" },
      body: JSON.stringify({
        id,
        code_challenge: await digest(randomSecret()),
        name: "monoid.link desktop",
        client_id: "monoid-link",
        nonce: randomSecret(),
      }),
    });
    assert.equal(startRes.status, 200);
    const { verification_uri } = (await startRes.json()) as { verification_uri: string };
    const verifyPath = new URL(verification_uri).pathname;
    const zh = await (await h.fetch(`${verifyPath}?lang=zh`)).text();
    assert.match(zh, /monoid\.link/);
    assert.match(zh, /class="card"/);
    assert.match(zh, /class="device-row"/);
    assert.match(zh, /<h1>授权 monoid\.link<\/h1>/);
    assert.match(zh, /设备：<strong>monoid\.link desktop<\/strong>/);
    assert.match(zh, /仅向 <strong>monoid\.link<\/strong> 共享账号 ID 和显示名称，不含邮箱。首次使用将自动创建 Monoid 账号。/);
    assert.doesNotMatch(zh, /A phone, a laptop and a station/);
    assert.doesNotMatch(zh, /class="identity"/);
    assert.doesNotMatch(zh, /访问你所在 workspace 里的 station/);
  } finally {
    await h.close();
  }
});

test("POST /v1/auth/identity-token mints scoped JWT for first-party sessions and refuses disallowed callers/inputs", async () => {
  const h = await harness();
  try {
    const tokens = await h.login("lin");
    const nonce = randomSecret();

    const ok = await h.as(tokens)("POST", "/v1/auth/identity-token", { audience: "monoid.link", nonce });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as Record<string, unknown>;
    assertIdentityBodyOnly(body, false);
    const claims = await verifyIdentityJwt(h, body.identity_token as string, nonce, "lin");
    assert.equal(claims.name, "Name of lin");

    // The same request again (its first answer lost on the way) is answered as well, and leaves no session behind.
    const sessions = await sessionCount(h, tokens);
    const again = await h.as(tokens)("POST", "/v1/auth/identity-token", { audience: "monoid.link", nonce });
    assert.equal(again.status, 200);
    const second = await verifyIdentityJwt(h, ((await again.json()) as IdentityResponse).identity_token, nonce, "lin");
    assert.notEqual(second.jti, claims.jti);
    assert.equal(await sessionCount(h, tokens), sessions);

    // Non-allowlisted audience and invalid nonces rejected with 400.
    for (const bad of [
      { audience: "evil.example", nonce },
      { audience: "", nonce },
      { nonce },
      { audience: "monoid.link" },
      { audience: "monoid.link", nonce: "short" },
      { audience: "monoid.link", nonce: nonce.slice(0, 42) + "=" },
      { audience: "monoid.link", nonce: 123 },
    ]) {
      const res = await h.as(tokens)("POST", "/v1/auth/identity-token", bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }

    // org_support token, admin token, refresh token, missing auth, and identity token itself are rejected with 401.
    const supportToken = await signSupportToken(
      { AUTH_SIGNING_KEY: h.signingKey, PUBLIC_ORIGIN: h.origin } as Env,
      {
        sub: "lin",
        email: "lin@example.com",
        org: `org_${ulid()}`,
        type: "org_support",
        gen: 0,
        iat: h.now(),
        exp: h.now() + 300,
      },
    );
    const idToken = body.identity_token as string;
    for (const [label, authHeader] of [
      ["missing", undefined],
      ["org_support", `Bearer ${supportToken}`],
      ["admin_token", `Bearer ${h.adminToken}`],
      ["admin_key_prefix", `Bearer sfa_${randomSecret()}`],
      ["refresh_token", `Bearer ${tokens.refresh_token}`],
      ["identity_token", `Bearer ${idToken}`],
    ] as const) {
      const res = await h.fetch("/v1/auth/identity-token", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authHeader ? { authorization: authHeader } : {}),
        },
        body: JSON.stringify({ audience: "monoid.link", nonce: randomSecret() }),
      });
      assert.equal(res.status, 401, label);
    }

    // Presenting monoid-identity+jwt to Cloud API endpoints is always rejected with 401.
    assert.equal(
      (await h.fetch("/v1/me", { headers: { authorization: `Bearer ${idToken}` } })).status,
      401,
    );
    assert.equal(
      (await h.fetch("/v1/auth/sessions", { headers: { authorization: `Bearer ${idToken}` } })).status,
      401,
    );
    assert.equal(
      (await h.fetch("/v1/auth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ request_id: ulid() }),
      })).status,
      401,
    );
  } finally {
    await h.close();
  }
});

test("blocked accounts cannot obtain monoid-identity+jwt from standalone, device, or exchange endpoints", async () => {
  const h = await harness({ mail: true });
  try {
    const tokens = await h.login("blocked-user");
    const pkceNonce = randomSecret();
    const flow = await startIdentityFlow(h, "10.8.0.1", "blocked-user", "monoidlink://auth/callback", pkceNonce, "en");
    const code = await flow.completeViaGoogle();

    const devId = randomSecret();
    const devVerifier = randomSecret();
    const devNonce = randomSecret();
    const devStart = await h.fetch("/v1/auth/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.8.0.2" },
      body: JSON.stringify({
        id: devId,
        code_challenge: await digest(devVerifier),
        name: "monoid.link app",
        client_id: "monoid-link",
        nonce: devNonce,
      }),
    });
    assert.equal(devStart.status, 200);
    const { verification_uri } = (await devStart.json()) as { verification_uri: string };
    const pageRes = await h.fetch(new URL(verification_uri).pathname);
    const cookie = pageRes.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = cookie.split("=")[1]!;
    const gone = await h.fetch(`/v1/auth/login/${devId}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": "10.8.0.2" },
      body: new URLSearchParams({ csrf, via: "google" }).toString(),
    });
    const google = new URL(gone.headers.get("location")!);
    const gCode = randomSecret();
    h.codes.set(gCode, { nonce: google.searchParams.get("nonce")!, challenge: google.searchParams.get("code_challenge")!, sub: "blocked-user" });
    assert.equal(
      (await h.fetch(`/v1/auth/google/callback?${new URLSearchParams({ state: google.searchParams.get("state")!, code: gCode })}`, {
        headers: { cookie: gone.headers.get("set-cookie")!.split(";")[0]! },
        redirect: "manual",
      })).status,
      302,
    );

    const blockRes = await h.fetch("/v1/admin/accounts/blocked-user", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${h.adminToken}` },
      body: JSON.stringify({ blocked: true }),
    });
    assert.equal(blockRes.status, 200);

    assert.equal(
      (await h.fetch("/v1/auth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, code_verifier: flow.verifier, redirect_uri: "monoidlink://auth/callback" }),
      })).status,
      403,
    );
    assert.equal(
      (await h.fetch("/v1/auth/device/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: devId, code_verifier: devVerifier }),
      })).status,
      403,
    );
    assert.equal(
      (await h.as(tokens)("POST", "/v1/auth/identity-token", { audience: "monoid.link", nonce: randomSecret() })).status,
      401,
    );
  } finally {
    await h.close();
  }
});

test("invalid client_id, nonce, and redirect_uri are rejected with 400", async () => {
  const h = await harness();
  try {
    const challenge = await digest(randomSecret());
    const validNonce = randomSecret();
    const cases: Array<Record<string, string>> = [
      { client_id: "unknown-client", nonce: validNonce, redirect_uri: "monoidlink://auth/callback" },
      { client_id: "monoid-link", redirect_uri: "monoidlink://auth/callback" },
      { nonce: validNonce, redirect_uri: "http://127.0.0.1:43210/oauth/callback" },
      { client_id: "monoid-link", nonce: "too-short", redirect_uri: "monoidlink://auth/callback" },
      { client_id: "monoid-link", nonce: validNonce, redirect_uri: "https://evil.example/cb" },
      { client_id: "monoid-link", nonce: validNonce, redirect_uri: "https://monoid.link/callback" },
      { client_id: "monoid-link", nonce: validNonce, redirect_uri: "monoid://auth/callback" },
      { client_id: "monoid-link", nonce: validNonce, redirect_uri: "stillfail://auth/callback" },
      { client_id: "monoid-link", nonce: validNonce, redirect_uri: "https://relay.example/auth/callback" },
      // Normal login without client_id must never redirect to monoidlink://
      { redirect_uri: "monoidlink://auth/callback" },
    ];
    for (const [i, extra] of cases.entries()) {
      const q = new URLSearchParams({
        state: randomSecret(),
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...extra,
      });
      const res = await h.fetch(`/v1/auth/google/start?${q}`, {
        redirect: "manual",
        headers: { "cf-connecting-ip": `10.9.0.${i + 1}` },
      });
      assert.equal(res.status, 400, JSON.stringify(extra));
    }

    for (const [i, extra] of [
      { client_id: "unknown", nonce: validNonce },
      { client_id: "monoid-link" },
      { nonce: validNonce },
      { client_id: "monoid-link", nonce: "bad" },
      { client_id: 42, nonce: validNonce },
    ].entries()) {
      const res = await h.fetch("/v1/auth/device", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": `10.9.1.${i + 1}` },
        body: JSON.stringify({ id: randomSecret(), code_challenge: challenge, name: "cli", ...extra }),
      });
      assert.equal(res.status, 400, JSON.stringify(extra));
    }
  } finally {
    await h.close();
  }
});

async function startIdentityEmailStep(
  h: H,
  ip: string,
  email: string,
  callback: string,
  nonce: string,
  lang = "zh",
) {
  const flow = await startIdentityFlow(h, ip, "unused", callback, nonce, lang);
  const sent = await flow.post({ via: "email", email });
  assert.equal(sent.status, 200);
  const mail = [...h.mails].reverse().find((m) => m.to === email)!;
  const match = /\b(\d{3}) (\d{3})\b/.exec(mail.text)!;
  const otp = match[1]! + match[2]!;
  return { flow, otp, mail };
}

async function exchangeIdentityCode(h: H, code: string, verifier: string, callback: string) {
  const res = await h.fetch("/v1/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: callback }),
  });
  return res;
}

async function startStandardGoogleFlow(h: H, ip: string, sub: string, callback = "http://127.0.0.1:43210/oauth/callback") {
  const verifier = randomSecret();
  const state = randomSecret();
  const q = new URLSearchParams({
    state,
    redirect_uri: callback,
    code_challenge: await digest(verifier),
    code_challenge_method: "S256",
    name: "Monoid Desktop",
  });
  const start = await h.fetch(`/v1/auth/google/start?${q}`, { redirect: "manual", headers: { "cf-connecting-ip": ip } });
  let cookie: string;
  let loc: URL;
  if (start.status === 200) {
    const html = await start.text();
    const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
    cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = cookie.split("=")[1]!;
    const gone = await h.fetch(`/v1/auth/login/${id}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": ip },
      body: new URLSearchParams({ csrf, via: "google" }).toString(),
    });
    assert.equal(gone.status, 302);
    loc = new URL(gone.headers.get("location")!);
    cookie = gone.headers.get("set-cookie")!.split(";")[0]!;
  } else {
    assert.equal(start.status, 302);
    loc = new URL(start.headers.get("location")!);
    cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  }
  const gCode = randomSecret();
  h.codes.set(gCode, { nonce: loc.searchParams.get("nonce")!, challenge: loc.searchParams.get("code_challenge")!, sub });
  const cb = await h.fetch(`/v1/auth/google/callback?${new URLSearchParams({ state: loc.searchParams.get("state")!, code: gCode })}`, {
    headers: { cookie },
    redirect: "manual",
  });
  assert.equal(cb.status, 302);
  const code = new URL(cb.headers.get("location")!).searchParams.get("code")!;
  return () =>
    h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: callback }),
    });
}

test("first-time Google and email OTP logins for monoid.link converge on one stable sub in both directions", async () => {
  const h = await harness({ mail: true });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const cb = "monoidlink://auth/callback";

    // Direction 1: Google -> Email OTP
    const n1 = randomSecret();
    const g1 = await startIdentityFlow(h, "10.10.0.1", "lin-ge", cb, n1, "zh");
    const b1 = (await (await exchangeIdentityCode(h, await g1.completeViaGoogle(), g1.verifier, cb)).json()) as IdentityResponse;
    await verifyIdentityJwt(h, b1.identity_token, n1, "lin-ge");

    const n2 = randomSecret();
    const e1 = await startIdentityEmailStep(h, "10.10.0.2", "lin-ge@example.test", cb, n2, "zh");
    const e1Done = await e1.flow.post({ via: "code", code: e1.otp });
    assert.equal(e1Done.status, 302);
    const e1Code = new URL(e1Done.headers.get("location")!).searchParams.get("code")!;
    const b2 = (await (await exchangeIdentityCode(h, e1Code, e1.flow.verifier, cb)).json()) as IdentityResponse;
    assert.equal(b2.subject, b1.subject);
    await verifyIdentityJwt(h, b2.identity_token, n2, b1.subject!);
    assert.equal((await dir.sqlRows("SELECT sub FROM users WHERE email_lower = ?", "lin-ge@example.test")).length, 1);

    // Direction 2: Email OTP -> Google
    const n3 = randomSecret();
    const e2 = await startIdentityEmailStep(h, "10.10.0.3", "lin-eg@example.test", cb, n3, "en");
    const e2Done = await e2.flow.post({ via: "code", code: e2.otp });
    assert.equal(e2Done.status, 302);
    const e2Code = new URL(e2Done.headers.get("location")!).searchParams.get("code")!;
    const b3 = (await (await exchangeIdentityCode(h, e2Code, e2.flow.verifier, cb)).json()) as IdentityResponse;
    assert.match(b3.subject!, /^em-/);
    await verifyIdentityJwt(h, b3.identity_token, n3, b3.subject!);

    const n4 = randomSecret();
    const g2 = await startIdentityFlow(h, "10.10.0.4", "lin-eg", cb, n4, "en");
    const b4 = (await (await exchangeIdentityCode(h, await g2.completeViaGoogle(), g2.verifier, cb)).json()) as IdentityResponse;
    assert.equal(b4.subject, b3.subject);
    await verifyIdentityJwt(h, b4.identity_token, n4, b3.subject!);
    assert.equal((await dir.sqlRows("SELECT sub FROM users WHERE email_lower = ?", "lin-eg@example.test")).length, 1);
  } finally {
    await h.close();
  }
});

test("monoid.link login followed by normal Monoid login via the other method keeps the same sub for identity-token", async () => {
  const h = await harness({ mail: true });
  try {
    const cb = "monoidlink://auth/callback";

    // Email OTP on monoid.link -> normal Google Monoid login -> POST /v1/auth/identity-token
    const n1 = randomSecret();
    const e1 = await startIdentityEmailStep(h, "10.11.0.1", "cross-a@example.test", cb, n1, "zh");
    const e1Done = await e1.flow.post({ via: "code", code: e1.otp });
    const e1Res = (await (await exchangeIdentityCode(h, new URL(e1Done.headers.get("location")!).searchParams.get("code")!, e1.flow.verifier, cb)).json()) as IdentityResponse;
    const exchangeNormal = await startStandardGoogleFlow(h, "10.11.0.2", "cross-a");
    const normalTokens = (await (await exchangeNormal()).json()) as Tokens;
    assert.equal(normalTokens.subject, e1Res.subject);
    const n2 = randomSecret();
    const idRes = (await (await h.as(normalTokens)("POST", "/v1/auth/identity-token", { audience: "monoid.link", nonce: n2 })).json()) as IdentityResponse;
    await verifyIdentityJwt(h, idRes.identity_token, n2, e1Res.subject!);

    // Google on monoid.link -> normal Email OTP Monoid login -> POST /v1/auth/identity-token
    const n3 = randomSecret();
    const g1 = await startIdentityFlow(h, "10.11.0.3", "cross-b", cb, n3, "en");
    const g1Res = (await (await exchangeIdentityCode(h, await g1.completeViaGoogle(), g1.verifier, cb)).json()) as IdentityResponse;
    assert.equal(g1Res.subject, "cross-b");
    const verifier = randomSecret();
    const state = randomSecret();
    const normalCb = "http://127.0.0.1:43210/oauth/callback";
    const start = await h.fetch(`/v1/auth/google/start?${new URLSearchParams({ state, redirect_uri: normalCb, code_challenge: await digest(verifier), code_challenge_method: "S256" })}`, {
      redirect: "manual",
      headers: { "cf-connecting-ip": "10.11.0.4" },
    });
    const html = await start.text();
    const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = cookie.split("=")[1]!;
    const postNormal = (fields: Record<string, string>) =>
      h.fetch(`/v1/auth/login/${id}`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": "10.11.0.4" },
        body: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    assert.equal((await postNormal({ via: "email", email: "cross-b@example.test" })).status, 200);
    const mail = [...h.mails].reverse().find((m) => m.to === "cross-b@example.test")!;
    const match = /\b(\d{3}) (\d{3})\b/.exec(mail.text)!;
    const finished = await postNormal({ via: "code", code: match[1]! + match[2]! });
    const normalTokensB = (await (await h.fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: new URL(finished.headers.get("location")!).searchParams.get("code"), code_verifier: verifier, redirect_uri: normalCb }),
    })).json()) as Tokens;
    assert.equal(normalTokensB.subject, "cross-b");
    const n4 = randomSecret();
    const idResB = (await (await h.as(normalTokensB)("POST", "/v1/auth/identity-token", { audience: "monoid.link", nonce: n4 })).json()) as IdentityResponse;
    await verifyIdentityJwt(h, idResB.identity_token, n4, "cross-b");
  } finally {
    await h.close();
  }
});

test("concurrent first-time Google and email OTP logins for monoid.link create one users row and return the same sub", async () => {
  const h = await harness({ mail: true });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const cb = "monoidlink://auth/callback";
    const gNonce = randomSecret();
    const eNonce = randomSecret();

    const gFlow = await startIdentityFlow(h, "10.12.0.1", "race-user", cb, gNonce, "en");
    const gone = await gFlow.post({ via: "google" });
    const googleUrl = new URL(gone.headers.get("location")!);
    const googleCode = randomSecret();
    h.codes.set(googleCode, {
      nonce: googleUrl.searchParams.get("nonce")!,
      challenge: googleUrl.searchParams.get("code_challenge")!,
      sub: "race-user",
    });

    const eStep = await startIdentityEmailStep(h, "10.12.0.2", "race-user@example.test", cb, eNonce, "zh");

    const [gCb, eCb] = await Promise.all([
      h.fetch(`/v1/auth/google/callback?${new URLSearchParams({ state: googleUrl.searchParams.get("state")!, code: googleCode })}`, {
        headers: { cookie: gone.headers.get("set-cookie")!.split(";")[0]! },
        redirect: "manual",
      }),
      eStep.flow.post({ via: "code", code: eStep.otp }),
    ]);
    assert.equal(gCb.status, 302);
    assert.equal(eCb.status, 302);
    const gRes = (await (await exchangeIdentityCode(h, new URL(gCb.headers.get("location")!).searchParams.get("code")!, gFlow.verifier, cb)).json()) as IdentityResponse;
    const eRes = (await (await exchangeIdentityCode(h, new URL(eCb.headers.get("location")!).searchParams.get("code")!, eStep.flow.verifier, cb)).json()) as IdentityResponse;
    assert.equal(gRes.subject, eRes.subject);
    assert.equal((await dir.sqlRows("SELECT sub FROM users WHERE email_lower = ?", "race-user@example.test")).length, 1);
  } finally {
    await h.close();
  }
});

test("Apple login on monoid.link never auto-merges matching email without OTP and creates minimal row for new Apple account", async () => {
  const h = await harness({ apple: true, mail: true });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const cb = "monoidlink://auth/callback";

    // Seed an existing Google-only monoid.link user (minimal users row, no Account DO).
    const gNonce = randomSecret();
    const gFlow = await startIdentityFlow(h, "10.13.0.1", "apple-target", cb, gNonce, "zh");
    const gRes = (await (await exchangeIdentityCode(h, await gFlow.completeViaGoogle(), gFlow.verifier, cb)).json()) as IdentityResponse;
    assert.equal(gRes.subject, "apple-target");

    const runApple = async (ip: string, appleSub: string, email: string, nonce: string) => {
      const flow = await startIdentityFlow(h, ip, "unused", cb, nonce, "zh");
      const gone = await flow.post({ via: "apple" });
      assert.equal(gone.status, 302);
      const auth = new URL(gone.headers.get("location")!);
      const cookie = gone.headers.get("set-cookie")!.split(";")[0]!;
      const appleCode = ulid();
      h.appleCodes.set(appleCode, { nonce: auth.searchParams.get("nonce")!, sub: appleSub, email, refreshToken: `rt-${appleSub}` });
      const posted = await h.fetch("/v1/auth/apple/callback", {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
        body: new URLSearchParams({ state: auth.searchParams.get("state")!, code: appleCode, user: JSON.stringify({ name: { firstName: "Lin", lastName: "Test" } }) }).toString(),
      });
      assert.equal(posted.status, 303);
      const again = new URL(posted.headers.get("location")!);
      const back = await h.fetch(again.pathname + again.search, { headers: { cookie, "cf-connecting-ip": ip }, redirect: "manual" });
      return { flow, back };
    };

    // Matching email MUST enter OTP confirmation instead of auto-merging.
    const conflictNonce = randomSecret();
    const conflict = await runApple("10.13.0.2", "001234.conflict.0001", "apple-target@example.test", conflictNonce);
    assert.equal(conflict.back.status, 200);
    const conflictHtml = await conflict.back.text();
    assert.match(conflictHtml, /apple-target@example\.test/);
    assert.match(conflictHtml, /验证邮箱以关联 Apple 登录/);
    assert.deepEqual(await dir.sqlRows("SELECT user_sub FROM apple_identities WHERE apple_sub = ?", "001234.conflict.0001"), []);
    const linkMail = [...h.mails].reverse().find((m) => m.to === "apple-target@example.test")!;
    assert.match(linkMail.text, /monoid\.link/);
    const otpMatch = /\b(\d{3}) (\d{3})\b/.exec(linkMail.text)!;
    const linked = await conflict.flow.post({ via: "code", code: otpMatch[1]! + otpMatch[2]! });
    assert.equal(linked.status, 302);
    const linkedRes = (await (await exchangeIdentityCode(h, new URL(linked.headers.get("location")!).searchParams.get("code")!, conflict.flow.verifier, cb)).json()) as IdentityResponse;
    assert.equal(linkedRes.subject, "apple-target");
    assert.deepEqual(await dir.sqlRows("SELECT user_sub FROM apple_identities WHERE apple_sub = ?", "001234.conflict.0001"), [{ user_sub: "apple-target" }]);
    assert.equal(await (await h.object("ACCOUNTS", "apple-target")).identityStatus(), null);

    // Brand-new Apple email creates minimal users row with zero Account DO data.
    const newNonce = randomSecret();
    const fresh = await runApple("10.13.0.3", "001234.fresh.0002", "fresh-relay@privaterelay.appleid.com", newNonce);
    assert.equal(fresh.back.status, 302);
    const freshRes = (await (await exchangeIdentityCode(h, new URL(fresh.back.headers.get("location")!).searchParams.get("code")!, fresh.flow.verifier, cb)).json()) as IdentityResponse;
    assert.match(freshRes.subject!, /^apple_/);
    assert.equal(await (await h.object("ACCOUNTS", freshRes.subject!)).identityStatus(), null);
    assert.ok(await dir.identityProfile(freshRes.subject!));
  } finally {
    await h.close();
  }
});

test("first monoid.link login creates minimal users row without joining workspaces or claiming pending rights until normal login", async () => {
  const h = await harness({ afk: true, mail: true });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const owner = await h.login("ws-owner");
    const ws = (await (await h.as(owner)("POST", "/v1/workspaces", { name: "Pending Studio" })).json()) as { id: string };
    const cb = "monoidlink://auth/callback";

    // Google monoid.link login leaves added workspace & pending rights untouched until normal login.
    const inviteeEmail = "invitee@example.test";
    await dir.sqlRun("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'member', ?, ?)", ws.id, inviteeEmail, owner.subject, h.now());
    await dir.sqlRun("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, 1, 1, ?, ?)", inviteeEmail, owner.subject, h.now());

    const gFlow = await startIdentityFlow(h, "10.14.0.1", "invitee", cb, randomSecret(), "zh");
    const gRes = (await (await exchangeIdentityCode(h, await gFlow.completeViaGoogle(), gFlow.verifier, cb)).json()) as IdentityResponse;
    assert.equal(gRes.subject, "invitee");
    assert.equal(await (await h.object("ACCOUNTS", "invitee")).identityStatus(), null);
    assert.deepEqual(await dir.sqlRows("SELECT sub FROM members WHERE workspace = ? AND sub = ?", ws.id, "invitee"), []);
    assert.equal((await dir.sqlRows("SELECT email FROM pending WHERE email = ?", inviteeEmail)).length, 1);
    assert.equal((await dir.sqlRows("SELECT email FROM added WHERE workspace = ? AND email = ?", ws.id, inviteeEmail)).length, 1);
    assert.deepEqual(await dir.sqlRows("SELECT beta, admitted FROM users WHERE sub = ?", "invitee"), [{ beta: null, admitted: null }]);

    const normalInvitee = (await (await (await startStandardGoogleFlow(h, "10.14.0.2", "invitee"))()).json()) as Tokens;
    assert.equal(normalInvitee.subject, "invitee");
    assert.deepEqual(await dir.sqlRows("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws.id, "invitee"), [{ role: "member" }]);
    assert.deepEqual(await dir.sqlRows("SELECT email FROM pending WHERE email = ?", inviteeEmail), []);
    assert.deepEqual(await dir.sqlRows("SELECT email FROM added WHERE workspace = ? AND email = ?", ws.id, inviteeEmail), []);
    assert.deepEqual(await dir.sqlRows("SELECT beta, admitted FROM users WHERE sub = ?", "invitee"), [{ beta: 1, admitted: "granted" }]);

    // AFK monoid.link login also creates a minimal users row without claiming pending rights or creating Account DO data.
    const afkSub = "usr_afk_link";
    const afkEmail = "afk-link@example.test";
    await dir.sqlRun("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'member', ?, ?)", ws.id, afkEmail, owner.subject, h.now());
    await dir.sqlRun("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, 1, 1, ?, ?)", afkEmail, owner.subject, h.now());
    const afkNonce = randomSecret();
    const afkVerifier = randomSecret();
    const afkStart = await h.fetch(`/v1/auth/afk/start?${new URLSearchParams({
      state: randomSecret(),
      redirect_uri: cb,
      code_challenge: await digest(afkVerifier),
      code_challenge_method: "S256",
      client_id: "monoid-link",
      nonce: afkNonce,
    })}`, { redirect: "manual", headers: { "cf-connecting-ip": "10.14.0.3" } });
    assert.equal(afkStart.status, 302);
    const afkAuth = new URL(afkStart.headers.get("location")!);
    const afkCode = randomSecret();
    h.codes.set(afkCode, { sub: afkSub, claims: { email: afkEmail, name: "AFK Lin" }, nonce: afkAuth.searchParams.get("nonce")!, challenge: afkAuth.searchParams.get("code_challenge")! });
    const afkCb = await h.fetch(`/v1/auth/afk/callback?state=${afkAuth.searchParams.get("state")!}&code=${afkCode}`, {
      headers: { cookie: afkStart.headers.get("set-cookie")!.split(";")[0]! },
      redirect: "manual",
    });
    assert.equal(afkCb.status, 302);
    const afkRes = (await (await exchangeIdentityCode(h, new URL(afkCb.headers.get("location")!).searchParams.get("code")!, afkVerifier, cb)).json()) as IdentityResponse;
    assert.equal(afkRes.subject, afkSub);
    assert.equal(await (await h.object("ACCOUNTS", afkSub)).identityStatus(), null);
    assert.deepEqual(await dir.sqlRows("SELECT beta, admitted FROM users WHERE sub = ?", afkSub), [{ beta: null, admitted: null }]);
    assert.deepEqual(await dir.sqlRows("SELECT sub FROM members WHERE workspace = ? AND sub = ?", ws.id, afkSub), []);
    assert.equal((await dir.sqlRows("SELECT email FROM pending WHERE email = ?", afkEmail)).length, 1);
  } finally {
    await h.close();
  }
});

test("admin can block and delete a monoid.link-only user (users row with zero Account DO data)", async () => {
  const h = await harness({ mail: true });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const cb = "monoidlink://auth/callback";

    // Create minimal users row via monoid.link only.
    const first = await startIdentityFlow(h, "10.15.0.1", "only-link", cb, randomSecret(), "zh");
    const firstRes = (await (await exchangeIdentityCode(h, await first.completeViaGoogle(), first.verifier, cb)).json()) as IdentityResponse;
    assert.equal(firstRes.subject, "only-link");
    assert.equal(await (await h.object("ACCOUNTS", "only-link")).identityStatus(), null);

    // Prepare pending standalone, device, and normal Monoid exchanges.
    const pkce = await startIdentityFlow(h, "10.15.0.2", "only-link", cb, randomSecret(), "en");
    const pkceCode = await pkce.completeViaGoogle();
    const normalExchange = await startStandardGoogleFlow(h, "10.15.0.3", "only-link");

    const devId = randomSecret();
    const devVerifier = randomSecret();
    const devStart = await h.fetch("/v1/auth/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.15.0.4" },
      body: JSON.stringify({ id: devId, code_challenge: await digest(devVerifier), name: "My Laptop", client_id: "monoid-link", nonce: randomSecret() }),
    });
    const { verification_uri } = (await devStart.json()) as { verification_uri: string };
    const pageRes = await h.fetch(new URL(verification_uri).pathname);
    const cookie = pageRes.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = cookie.split("=")[1]!;
    const gone = await h.fetch(`/v1/auth/login/${devId}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": "10.15.0.4" },
      body: new URLSearchParams({ csrf, via: "google" }).toString(),
    });
    const gUrl = new URL(gone.headers.get("location")!);
    const gCode = randomSecret();
    h.codes.set(gCode, { nonce: gUrl.searchParams.get("nonce")!, challenge: gUrl.searchParams.get("code_challenge")!, sub: "only-link" });
    assert.equal((await h.fetch(`/v1/auth/google/callback?${new URLSearchParams({ state: gUrl.searchParams.get("state")!, code: gCode })}`, {
      headers: { cookie: gone.headers.get("set-cookie")!.split(";")[0]! },
      redirect: "manual",
    })).status, 302);

    // Blocking a monoid.link-only user succeeds with 200 and does NOT fabricate an Account DO row.
    const blockRes = await h.fetch("/v1/admin/accounts/only-link", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${h.adminToken}` },
      body: JSON.stringify({ blocked: true }),
    });
    assert.equal(blockRes.status, 200);
    assert.deepEqual(await blockRes.json(), { blocked: true });
    assert.equal(await (await h.object("ACCOUNTS", "only-link")).identityStatus(), null);

    // Standalone, device, and normal Monoid login are all blocked with 403.
    assert.equal((await exchangeIdentityCode(h, pkceCode, pkce.verifier, cb)).status, 403);
    assert.equal((await h.fetch("/v1/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: devId, code_verifier: devVerifier }),
    })).status, 403);
    assert.equal((await normalExchange()).status, 403);

    // A live session whose Directory row is blocked also gets 403 from POST /v1/auth/identity-token.
    const fullTokens = await h.login("dir-blocked");
    await dir.setBlocked("dir-blocked", true);
    assert.equal((await h.as(fullTokens)("POST", "/v1/auth/identity-token", { audience: "monoid.link", nonce: randomSecret() })).status, 403);

    // Deleting a monoid.link-only user succeeds cleanly (no HTTP admin DELETE route exists; exercise dir.deleteAccount).
    const deleted = await dir.deleteAccount("only-link");
    assert.deepEqual({ appleTokens: [...deleted.appleTokens] }, { appleTokens: [] });
    assert.equal(await dir.identityProfile("only-link"), null);
  } finally {
    await h.close();
  }
});

test("endedPage and OTP emails explicitly name monoid.link instead of still.fail", async () => {
  const h = await harness({ mail: true, origin: "https://app.monoid.build" });
  try {
    const cb = "monoidlink://auth/callback";

    // Standalone email OTP mail names monoid.link; 5 wrong codes render endedPage naming monoid.link (not still.fail).
    const step = await startIdentityEmailStep(h, "10.16.0.1", "ended-user@example.test", cb, randomSecret(), "zh");
    assert.match(step.mail.text, /monoid\.link/);
    assert.match(step.mail.html, /monoid\.link/);
    const wrongCode = step.otp === "000000" ? "111111" : "000000";
    let endedHtml = "";
    for (let i = 0; i < 5; i++) {
      const res = await step.flow.post({ via: "code", code: wrongCode });
      assert.equal(res.status, 200);
      if (i === 4) endedHtml = await res.text();
    }
    assert.match(endedHtml, /class="card"/);
    assert.match(endedHtml, /class="state-icon info"/);
    assert.doesNotMatch(endedHtml, /class="scope-foot"/);
    assert.doesNotMatch(endedHtml, /A phone, a laptop and a station/);
    assert.match(endedHtml, /返回 <strong>monoid\.link<\/strong> 重新发起登录/);
    assert.doesNotMatch(endedHtml, /still\.fail/);

    // Device flow with custom name includes both monoid.link and device name in OTP email; cancelled device endedPage names monoid.link.
    const devId = randomSecret();
    const devVerifier = randomSecret();
    const devStart = await h.fetch("/v1/auth/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.16.0.2" },
      body: JSON.stringify({ id: devId, code_challenge: await digest(devVerifier), name: "Desk Mac", client_id: "monoid-link", nonce: randomSecret() }),
    });
    const { verification_uri } = (await devStart.json()) as { verification_uri: string };
    const authRes = await h.fetch(`${new URL(verification_uri).pathname}?lang=en`);
    const cookie = authRes.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = cookie.split("=")[1]!;
    const sentRes = await h.fetch(`/v1/auth/login/${devId}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: h.origin, cookie, "cf-connecting-ip": "10.16.0.2" },
      body: new URLSearchParams({ csrf, via: "email", email: "dev-mail@example.test" }).toString(),
    });
    assert.equal(sentRes.status, 200);
    const devMail = [...h.mails].reverse().find((m) => m.to === "dev-mail@example.test")!;
    assert.match(devMail.text, /monoid\.link \(Desk Mac\)/);

    assert.equal((await h.fetch("/v1/auth/device/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: devId, code_verifier: devVerifier }),
    })).status, 200);
    const devEndedHtml = await (await h.fetch(`${new URL(verification_uri).pathname}?lang=en`)).text();
    assert.match(devEndedHtml, /class="card"/);
    assert.match(devEndedHtml, /class="state-icon info"/);
    assert.doesNotMatch(devEndedHtml, /class="scope-foot"/);
    assert.doesNotMatch(devEndedHtml, /A phone, a laptop and a station/);
    assert.match(devEndedHtml, /Return to <strong>monoid\.link<\/strong> and sign in again/);
    assert.doesNotMatch(devEndedHtml, /still\.fail/);
  } finally {
    await h.close();
  }
});

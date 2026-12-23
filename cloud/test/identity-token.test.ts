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
  picture?: string;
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
    ["aud", "exp", "iat", "iss", "jti", "name", "nonce", "picture", "sub"],
  );
  return p;
}

function assertIdentityBodyOnly(body: Record<string, unknown>, includeProfile: boolean) {
  assert.equal(body.token_type, IDENTITY_TOKEN_TYPE);
  assert.equal(body.audience, "monoid.link");
  assert.equal(typeof body.identity_token, "string");
  assert.equal(typeof body.expires_at, "number");
  for (const forbidden of ["access_token", "refresh_token", "email", "session_id", "session_expires_at", "refresh_expires_at"]) {
    assert.equal(forbidden in body, false, `identity response must omit ${forbidden}`);
  }
  const expectedKeys = includeProfile
    ? ["audience", "expires_at", "identity_token", "name", "picture", "subject", "token_type"]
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
      if (lang === "zh") {
        assert.match(flow.chooseHtml, /仅共享账号标识、显示名称与头像，不包含邮箱/);
      } else {
        assert.match(flow.chooseHtml, /shares your account ID, display name, and avatar only — not your email/);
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
      assert.equal(body.picture, "https://example.test/p.png");
      const claims = await verifyIdentityJwt(h, body.identity_token as string, nonce, "lin");
      assert.equal(claims.name, "Name of lin");
      assert.equal(claims.picture, "https://example.test/p.png");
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
    assert.match(codeHtml, /仅共享账号标识、显示名称与头像，不包含邮箱/);
    const mail = h.mails.at(-1)!;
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
    assert.match(authHtml, /shares your account ID, display name, and avatar only — not your email/);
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
      ["zh", /已完成 .*monoid\.link.* 登录确认/],
      ["en", /finished confirming sign-in for .*monoid\.link/],
    ] as const) {
      const doneRes = await h.fetch(`${completeUrl.pathname}?client=monoid-link&lang=${lang}`);
      assert.equal(doneRes.status, 200);
      assert.match(await doneRes.text(), pattern);
    }
    // Unknown client param falls back to standard completion copy without reflecting input.
    const unknownRes = await h.fetch(`${completeUrl.pathname}?client=%3Cscript%3E&lang=en`);
    const unknownHtml = await unknownRes.text();
    assert.doesNotMatch(unknownHtml, /<script>/i);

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
    assert.match(zh, /仅共享账号标识、显示名称与头像，不包含邮箱/);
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
    assert.equal(claims.picture, "https://example.test/p.png");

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

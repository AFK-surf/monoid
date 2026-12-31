import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { clock, digest, randomSecret, validRedirect } from "../src/auth.ts";
import { asOrigin } from "../src/guests.ts";
import {
  buildOrgOidcAuthorizationUrl,
  canonicalOrgSsoCallbackUri,
  discoverOrgOidc,
  exchangeOrgOidcCode,
  newOrgOidcPkce,
  ORG_OIDC_CACHE_MAX_ENTRIES,
  ORG_OIDC_MAX_BYTES,
  OrgOidcError,
  orgSsoRateKey,
  resetOrgOidcCachesForTests,
  verifyOrgOidcIdToken,
  type OrgOidcConfig,
} from "../src/org-oidc.ts";
import { harness } from "./harness.ts";

const ISSUER = "https://idp.acme.example";
const CLIENT_ID = "monoid-acme";
const CLIENT_SECRET = "acme-secret-value";
const REDIRECT_URI = "https://relay.example/v1/auth/sso/callback";

async function makeKey(alg: "RS256" | "PS256" | "ES256" | "EdDSA", kid: string) {
  const pair = await generateKeyPair(alg, { extractable: true });
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid, alg, use: "sig" };
  return { ...pair, jwk, kid, alg };
}

function makeMockFetch(opts: {
  issuer?: string;
  issParamSupported?: boolean;
  keys: JWK[];
  onJwks?: () => JWK[] | Promise<JWK[]>;
  onToken?: (url: string, init: RequestInit) => Response | Promise<Response>;
  onDiscovery?: (url: string, init: RequestInit) => Response | Promise<Response>;
  discoveryCount?: { n: number };
  jwksCount?: { n: number };
  tokenCount?: { n: number };
  signIdToken?: (params: { nonce: string; code: string }) => Promise<string>;
}) {
  const iss = opts.issuer ?? ISSUER;
  const base = iss.endsWith("/") ? iss.slice(0, -1) : iss;
  const discUrl = `${iss.endsWith("/") ? iss : `${iss}/`}.well-known/openid-configuration`;
  const authUrl = `${base}/oauth2/authorize`;
  const tokenUrl = `${base}/oauth2/token`;
  const jwksUrl = `${base}/oauth2/jwks`;

  const mockFetch: typeof fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === discUrl) {
      if (opts.discoveryCount) opts.discoveryCount.n++;
      if (opts.onDiscovery) return opts.onDiscovery(url, init);
      return Response.json({
        issuer: iss,
        authorization_endpoint: authUrl,
        token_endpoint: tokenUrl,
        jwks_uri: jwksUrl,
        ...(opts.issParamSupported ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    }
    if (url === jwksUrl) {
      if (opts.jwksCount) opts.jwksCount.n++;
      const keys = opts.onJwks ? await opts.onJwks() : opts.keys;
      return Response.json({ keys });
    }
    if (url === tokenUrl) {
      if (opts.tokenCount) opts.tokenCount.n++;
      if (opts.onToken) return opts.onToken(url, init);
      const idToken = opts.signIdToken ? await opts.signIdToken({ nonce: "n", code: "c" }) : "";
      return Response.json({ id_token: idToken, token_type: "Bearer", access_token: "at" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return { mockFetch, discUrl, authUrl, tokenUrl, jwksUrl };
}

async function assertOidcError(fn: () => Promise<unknown>, code: string) {
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof OrgOidcError, `expected OrgOidcError(${code}), got ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  });
}

test("RS256, PS256, ES256, and EdDSA succeed; auth URL uses S256 PKCE without prompt=login/max_age; email is optional", async () => {
  for (const alg of ["RS256", "PS256", "ES256", "EdDSA"] as const) {
    resetOrgOidcCachesForTests();
    const key = await makeKey(alg, `k-${alg}`);
    const pkce = newOrgOidcPkce();
    const config: OrgOidcConfig = { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
    let seenAuth = "";
    const { mockFetch } = makeMockFetch({
      keys: [key.jwk],
      onToken: async (_url, init) => {
        const headers = new Headers(init.headers);
        seenAuth = headers.get("authorization") ?? "";
        const now = Math.floor(clock.now() / 1000);
        const idToken = await new SignJWT({
          iss: ISSUER,
          aud: CLIENT_ID,
          sub: `corp-user-${alg}`,
          nonce: pkce.nonce,
          email_verified: false,
          ...(alg === "RS256" ? { email: "  Lin@Acme.Example  " } : {}),
        })
          .setProtectedHeader({ alg, kid: key.kid, typ: "JWT" })
          .setIssuedAt(now)
          .setExpirationTime(now + 300)
          .sign(key.privateKey);
        return Response.json({ id_token: idToken, token_type: "Bearer" });
      },
    });

    const authUrl = new URL(await buildOrgOidcAuthorizationUrl(config, { redirectUri: REDIRECT_URI, ...pkce }, mockFetch));
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("scope"), "openid email");
    assert.equal(authUrl.searchParams.get("prompt"), null);
    assert.equal(authUrl.searchParams.get("max_age"), null);

    const claims = await exchangeOrgOidcCode(
      config,
      { code: "code-1", state: pkce.state, expectedState: pkce.state, redirectUri: REDIRECT_URI, nonce: pkce.nonce, codeVerifier: pkce.codeVerifier },
      mockFetch,
    );
    assert.ok(seenAuth.startsWith("Basic "), "default auth method must be client_secret_basic");
    assert.equal(claims.sub, `corp-user-${alg}`);
    assert.equal(claims.issuer, ISSUER);
    assert.equal(claims.email, alg === "RS256" ? "lin@acme.example" : undefined);
  }
});

test("client_secret_post sends credentials in form body and succeeds", async () => {
  resetOrgOidcCachesForTests();
  const key = await makeKey("ES256", "post-k");
  const pkce = newOrgOidcPkce();
  let seenAuth: string | null = null;
  let seenBody = "";
  const { mockFetch } = makeMockFetch({
    keys: [key.jwk],
    onToken: async (_url, init) => {
      seenAuth = new Headers(init.headers).get("authorization");
      seenBody = typeof init.body === "string" ? init.body : new URLSearchParams(init.body as URLSearchParams).toString();
      const now = Math.floor(clock.now() / 1000);
      const idToken = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "lin-post", nonce: pkce.nonce })
        .setProtectedHeader({ alg: "ES256", kid: key.kid })
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(key.privateKey);
      return Response.json({ id_token: idToken, token_type: "Bearer" });
    },
  });
  const claims = await exchangeOrgOidcCode(
    { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, authMethod: "client_secret_post" },
    { code: "c", state: pkce.state, expectedState: pkce.state, redirectUri: REDIRECT_URI, nonce: pkce.nonce, codeVerifier: pkce.codeVerifier },
    mockFetch,
  );
  assert.equal(seenAuth, null);
  const form = new URLSearchParams(seenBody);
  assert.equal(form.get("client_id"), CLIENT_ID);
  assert.equal(form.get("client_secret"), CLIENT_SECRET);
  assert.equal(claims.sub, "lin-post");
});

test("issuer trailing slash mismatch, HTTP non-loopback, and RFC 9207 wrong iss are rejected", async () => {
  resetOrgOidcCachesForTests();
  const key = await makeKey("RS256", "k1");
  const config: OrgOidcConfig = { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };

  // Discovery returns trailing slash while config omits it.
  const { mockFetch: slashFetch } = makeMockFetch({
    keys: [key.jwk],
    onDiscovery: () =>
      Response.json({
        issuer: `${ISSUER}/`,
        authorization_endpoint: `${ISSUER}/auth`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
      }),
  });
  await assertOidcError(() => discoverOrgOidc(config, slashFetch), "oidc_invalid_issuer");

  // Discovery omits trailing slash while config has one.
  const { mockFetch: missingSlashFetch } = makeMockFetch({
    issuer: `${ISSUER}/`,
    keys: [key.jwk],
    onDiscovery: () =>
      Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/auth`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
      }),
  });
  await assertOidcError(() => discoverOrgOidc({ ...config, issuer: `${ISSUER}/` }, missingSlashFetch), "oidc_invalid_issuer");

  // HTTP refused unless allowInsecureLoopback is explicitly enabled AND host is loopback.
  await assertOidcError(() => discoverOrgOidc({ ...config, issuer: "http://127.0.0.1:9999" }), "oidc_invalid_issuer");
  await assertOidcError(
    () => discoverOrgOidc({ ...config, issuer: "http://evil.example", allowInsecureLoopback: true }),
    "oidc_invalid_issuer",
  );
  const { mockFetch: loopFetch } = makeMockFetch({ issuer: "http://127.0.0.1:4321", keys: [key.jwk] });
  const loopDoc = await discoverOrgOidc({ ...config, issuer: "http://127.0.0.1:4321", allowInsecureLoopback: true }, loopFetch);
  assert.equal(loopDoc.issuer, "http://127.0.0.1:4321");

  // RFC 9207 wrong `iss` param rejected, and missing `iss` rejected when advertised.
  const pkce = newOrgOidcPkce();
  const { mockFetch: issFetch } = makeMockFetch({ keys: [key.jwk], issParamSupported: true });
  await assertOidcError(
    () =>
      exchangeOrgOidcCode(
        config,
        { code: "c", state: pkce.state, expectedState: pkce.state, iss: `${ISSUER}/`, redirectUri: REDIRECT_URI, nonce: pkce.nonce, codeVerifier: pkce.codeVerifier },
        issFetch,
      ),
    "oidc_invalid_iss_param",
  );
  await assertOidcError(
    () =>
      exchangeOrgOidcCode(
        config,
        { code: "c", state: pkce.state, expectedState: pkce.state, redirectUri: REDIRECT_URI, nonce: pkce.nonce, codeVerifier: pkce.codeVerifier },
        issFetch,
      ),
    "oidc_invalid_iss_param",
  );
});

test("rejects alg=none, HS256, tampered signature, bad aud/azp/nonce/exp/iat, and forbidden headers", async (t) => {
  // One moment for the tokens and their checks: a second on, one issued 61 s ahead is within the 60 s of skew.
  const { now: running } = clock;
  const moment = running();
  clock.now = () => moment;
  t.after(() => {
    clock.now = running;
  });
  resetOrgOidcCachesForTests();
  const key = await makeKey("RS256", "good");
  const config: OrgOidcConfig = { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
  const jwksUri = `${ISSUER}/oauth2/jwks`;
  const { mockFetch } = makeMockFetch({ keys: [key.jwk] });
  const now = Math.floor(clock.now() / 1000);
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");

  // alg=none
  const noneTok = `${b64({ alg: "none", kid: "good" })}.${b64({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1", iat: now, exp: now + 300 })}.sig`;
  await assertOidcError(() => verifyOrgOidcIdToken(config, noneTok, jwksUri, "n1", mockFetch), "oidc_invalid_alg");

  // HS256
  const hsTok = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "HS256", kid: "good" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(new TextEncoder().encode("super-secret-symmetric-key-32-bytes"));
  await assertOidcError(() => verifyOrgOidcIdToken(config, hsTok, jwksUri, "n1", mockFetch), "oidc_invalid_alg");

  // crit / jwk header (built manually because jose.SignJWT refuses to emit unrecognized crit parameters)
  const critTok = `${b64({ alg: "RS256", kid: "good", crit: ["exp"] })}.${b64({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1", iat: now, exp: now + 300 })}.sig`;
  await assertOidcError(() => verifyOrgOidcIdToken(config, critTok, jwksUri, "n1", mockFetch), "oidc_invalid_claims");
  const jwkHeaderTok = `${b64({ alg: "RS256", kid: "good", jwk: key.jwk })}.${b64({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1", iat: now, exp: now + 300 })}.sig`;
  await assertOidcError(() => verifyOrgOidcIdToken(config, jwkHeaderTok, jwksUri, "n1", mockFetch), "oidc_invalid_claims");

  // Tampered signature
  const goodTok = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "RS256", kid: "good" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(key.privateKey);
  const [h, p, s] = goodTok.split(".");
  // Flip a byte in the middle of the signature (the last base64url char contains RSA padding bits).
  const tampered = `${h}.${p}.${s!.slice(0, 10)}${s![10] === "A" ? "B" : "A"}${s!.slice(11)}`;
  await assertOidcError(() => verifyOrgOidcIdToken(config, tampered, jwksUri, "n1", mockFetch), "oidc_invalid_signature");

  // Wrong aud
  const badAud = await new SignJWT({ iss: ISSUER, aud: "other-client", sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "RS256", kid: "good" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(key.privateKey);
  await assertOidcError(() => verifyOrgOidcIdToken(config, badAud, jwksUri, "n1", mockFetch), "oidc_invalid_claims");

  // Multi-aud without matching azp
  const badAzp = await new SignJWT({ iss: ISSUER, aud: [CLIENT_ID, "other"], azp: "other", sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "RS256", kid: "good" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(key.privateKey);
  await assertOidcError(() => verifyOrgOidcIdToken(config, badAzp, jwksUri, "n1", mockFetch), "oidc_invalid_claims");

  // Wrong nonce
  await assertOidcError(() => verifyOrgOidcIdToken(config, goodTok, jwksUri, "wrong-nonce", mockFetch), "oidc_invalid_claims");

  // Expired past clock skew (60s)
  const expired = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "RS256", kid: "good" })
    .setIssuedAt(now - 600)
    .setExpirationTime(now - 61)
    .sign(key.privateKey);
  await assertOidcError(() => verifyOrgOidcIdToken(config, expired, jwksUri, "n1", mockFetch), "oidc_invalid_claims");

  // Future iat past clock skew (60s)
  const futureIat = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "RS256", kid: "good" })
    .setIssuedAt(now + 61)
    .setExpirationTime(now + 600)
    .sign(key.privateKey);
  await assertOidcError(() => verifyOrgOidcIdToken(config, futureIat, jwksUri, "n1", mockFetch), "oidc_invalid_claims");
});

test("unknown kid triggers single cooled JWKS refetch; still unknown fails", async () => {
  resetOrgOidcCachesForTests();
  const k1 = await makeKey("ES256", "k1");
  const k2 = await makeKey("ES256", "k2");
  const jwksCount = { n: 0 };
  let active = [k1.jwk];
  const { mockFetch } = makeMockFetch({
    keys: [k1.jwk],
    jwksCount,
    onJwks: () => active,
  });
  const config: OrgOidcConfig = { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
  const jwksUri = `${ISSUER}/oauth2/jwks`;
  const now = Math.floor(clock.now() / 1000);

  const tok1 = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(k1.privateKey);
  await verifyOrgOidcIdToken(config, tok1, jwksUri, "n1", mockFetch);
  assert.equal(jwksCount.n, 1);

  // Rotate to k2: first k2 token triggers one refetch and succeeds.
  active = [k1.jwk, k2.jwk];
  const tok2 = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "ES256", kid: "k2" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(k2.privateKey);
  const verified = await verifyOrgOidcIdToken(config, tok2, jwksUri, "n1", mockFetch);
  assert.equal(verified.sub, "u1");
  assert.equal(jwksCount.n, 2);

  // Unknown k3 hits cooldown (no extra refetch!).
  const tok3 = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "ES256", kid: "k3" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(k2.privateKey);
  await assertOidcError(() => verifyOrgOidcIdToken(config, tok3, jwksUri, "n1", mockFetch), "oidc_jwks_cooldown");
  assert.equal(jwksCount.n, 2);

  // Single-key JWKS omitting `kid` is supported (RFC 7517 §4.5), while explicit `kid` never matches the sentinel.
  resetOrgOidcCachesForTests();
  const barePair = await generateKeyPair("ES256", { extractable: true });
  const bareJwk: JWK = { ...(await exportJWK(barePair.publicKey)), alg: "ES256", use: "sig" };
  const { mockFetch: bareFetch } = makeMockFetch({ keys: [bareJwk] });
  const noKidToken = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u-nokid", nonce: "n1" })
    .setProtectedHeader({ alg: "ES256" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(barePair.privateKey);
  const noKidClaims = await verifyOrgOidcIdToken(config, noKidToken, jwksUri, "n1", bareFetch);
  assert.equal(noKidClaims.sub, "u-nokid");
  const withKidToken = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u-kid", nonce: "n1" })
    .setProtectedHeader({ alg: "ES256", kid: "unexpected" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(barePair.privateKey);
  await assertOidcError(() => verifyOrgOidcIdToken(config, withKidToken, jwksUri, "n1", bareFetch), "oidc_unknown_kid");
  // Multiple no-`kid` signing keys stay ambiguous and are rejected.
  resetOrgOidcCachesForTests();
  const barePair2 = await generateKeyPair("ES256", { extractable: true });
  const bareJwk2: JWK = { ...(await exportJWK(barePair2.publicKey)), alg: "ES256", use: "sig" };
  const { mockFetch: multiBareFetch } = makeMockFetch({ keys: [bareJwk, bareJwk2] });
  await assertOidcError(() => verifyOrgOidcIdToken(config, noKidToken, jwksUri, "n1", multiBareFetch), "oidc_jwks_invalid");

  // With a fresh cache, unknown k4 refetches once and fails with oidc_unknown_kid.
  resetOrgOidcCachesForTests();
  jwksCount.n = 0;
  await verifyOrgOidcIdToken(config, tok1, jwksUri, "n1", mockFetch);
  const tok4 = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, sub: "u1", nonce: "n1" })
    .setProtectedHeader({ alg: "ES256", kid: "k4" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(k2.privateKey);
  await assertOidcError(() => verifyOrgOidcIdToken(config, tok4, jwksUri, "n1", mockFetch), "oidc_unknown_kid");
  assert.equal(jwksCount.n, 2);
});

test("refuses 302 redirects, oversized responses (>64 KB), and timeouts; bounds discovery cache", async () => {
  resetOrgOidcCachesForTests();
  const config: OrgOidcConfig = { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
  const key = await makeKey("ES256", "k1");

  // 302 redirect on discovery
  const { mockFetch: redirFetch } = makeMockFetch({
    keys: [key.jwk],
    onDiscovery: () => new Response(null, { status: 302, headers: { location: "https://evil.example/disc" } }),
  });
  await assertOidcError(() => discoverOrgOidc(config, redirFetch), "oidc_redirect_refused");

  // Oversized body (with Content-Length and chunked without Content-Length)
  const big = "x".repeat(ORG_OIDC_MAX_BYTES + 10);
  const { mockFetch: bigFetch } = makeMockFetch({
    keys: [key.jwk],
    onDiscovery: () => new Response(big, { status: 200, headers: { "content-length": String(big.length) } }),
  });
  await assertOidcError(() => discoverOrgOidc(config, bigFetch), "oidc_response_too_large");

  const { mockFetch: chunkedBigFetch } = makeMockFetch({
    keys: [key.jwk],
    onDiscovery: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(big));
            controller.close();
          },
        }),
        { status: 200 },
      ),
  });
  await assertOidcError(() => discoverOrgOidc(config, chunkedBigFetch), "oidc_response_too_large");

  // Timeout failure
  const { mockFetch: timeoutFetch } = makeMockFetch({
    keys: [key.jwk],
    onDiscovery: () => Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })),
  });
  await assertOidcError(() => discoverOrgOidc(config, timeoutFetch), "oidc_timeout");

  // Bounded cache eviction (128 max)
  const discCount = { n: 0 };
  for (let i = 0; i < ORG_OIDC_CACHE_MAX_ENTRIES + 5; i++) {
    const iss = `https://idp-${i}.example`;
    const { mockFetch } = makeMockFetch({ issuer: iss, keys: [key.jwk], discoveryCount: discCount });
    await discoverOrgOidc({ ...config, issuer: iss }, mockFetch);
  }
  assert.equal(discCount.n, ORG_OIDC_CACHE_MAX_ENTRIES + 5);
  // First issuer should have been evicted.
  const firstIss = "https://idp-0.example";
  const { mockFetch: refetchFirst } = makeMockFetch({ issuer: firstIss, keys: [key.jwk], discoveryCount: discCount });
  await discoverOrgOidc({ ...config, issuer: firstIss }, refetchFirst);
  assert.equal(discCount.n, ORG_OIDC_CACHE_MAX_ENTRIES + 6);
});

test("step-up callback, canonical origin redirect across asOrigin, validRedirect, single-use LoginAttempt binding, and (org, sub) rate limit", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  assert.equal(canonicalOrgSsoCallbackUri({ PUBLIC_ORIGIN: h.origin }), `${h.origin}/v1/auth/sso/callback`);
  // Guest origin rewrite via asOrigin preserves CANONICAL_ORIGIN for IdP-registered callback URIs.
  const baseEnv = {
    PUBLIC_ORIGIN: "https://app.monoid.build",
    GUESTS: JSON.stringify([{ origin: "https://app.still.fail", beta: "https://app.youdid.wtf" }]),
  } as Parameters<typeof asOrigin>[0];
  const guestEnv = asOrigin(baseEnv, "https://app.still.fail");
  assert.equal(guestEnv.PUBLIC_ORIGIN, "https://app.still.fail");
  assert.equal(guestEnv.CANONICAL_ORIGIN, "https://app.monoid.build");
  assert.equal(canonicalOrgSsoCallbackUri(guestEnv), "https://app.monoid.build/v1/auth/sso/callback");
  const envForRedirect = { PUBLIC_ORIGIN: h.origin, ADMIN_ORIGIN: "https://admin.relay.example", BETA_ORIGIN: h.betaOrigin } as Parameters<typeof validRedirect>[0];
  assert.equal(validRedirect(envForRedirect, `${h.origin}/sso/complete`), true);
  assert.equal(validRedirect(envForRedirect, `${h.betaOrigin}/sso/complete`), true);
  assert.equal(validRedirect(envForRedirect, "https://evil.example/sso/complete"), false);

  // Non-canonical origin redirects callback to canonical PUBLIC_ORIGIN.
  const betaCb = await h.fetchBeta("/v1/auth/sso/callback?state=abc&code=123", { redirect: "manual" });
  assert.equal(betaCb.status, 302);
  assert.equal(betaCb.headers.get("location"), `${h.origin}/v1/auth/sso/callback?state=abc&code=123`);

  // Invalid or unknown state redirects cleanly to /sso/complete?error=sso_expired.
  for (const badState of ["not-a-valid-state", randomSecret()]) {
    const expiredCb = await h.fetch(`/v1/auth/sso/callback?state=${badState}&code=123`, { redirect: "manual" });
    assert.equal(expiredCb.status, 302);
    assert.equal(expiredCb.headers.get("cache-control"), "no-store");
    assert.equal(expiredCb.headers.get("referrer-policy"), "no-referrer");
    assert.equal(expiredCb.headers.get("location"), `${h.origin}/sso/complete?error=sso_expired`);
  }

  // Begin step-up attempt bound to (org, sub, sid, redirect).
  const state = randomSecret();
  const pkce = newOrgOidcPkce();
  const login = await h.object("LOGINS", state);
  const begun = await login.beginOrgSso(
    state,
    {
      org: "org_acme",
      gen: 1,
      sub: "user_lin",
      sid: "sid_1",
      issuer: ISSUER,
      redirect: `${h.origin}/sso/complete`,
      verifier: pkce.codeVerifier,
      nonce: pkce.nonce,
    },
    h.origin,
  );
  assert.equal(begun.status, 200);

  // Callback exchanges nothing and redirects with no-store & no-referrer.
  const cb = await h.fetch(`/v1/auth/sso/callback?state=${state}&code=idp-code-1&iss=${encodeURIComponent(ISSUER)}`, { redirect: "manual" });
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get("cache-control"), "no-store");
  assert.equal(cb.headers.get("referrer-policy"), "no-referrer");
  const loc = new URL(cb.headers.get("location")!);
  assert.equal(`${loc.origin}${loc.pathname}`, `${h.origin}/sso/complete`);
  assert.equal(loc.searchParams.get("sso"), "1");
  assert.equal(loc.searchParams.get("org"), "org_acme");
  assert.equal(loc.searchParams.get("state"), state);
  assert.equal(loc.searchParams.get("code"), "idp-code-1");
  assert.equal(loc.searchParams.get("iss"), ISSUER);

  // Callback with error maps to sso_denied.
  const deniedCb = await h.fetch(`/v1/auth/sso/callback?state=${state}&error=access_denied`, { redirect: "manual" });
  assert.equal(new URL(deniedCb.headers.get("location")!).searchParams.get("error"), "sso_denied");

  // Org SSO attempt cannot be exchanged via /v1/auth/token.
  const tokenTry = await h.fetch("/v1/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: `${state}.${randomSecret()}`, code_verifier: pkce.codeVerifier, redirect_uri: `${h.origin}/sso/complete` }),
  });
  assert.equal(tokenTry.status, 401);

  // Wrong org, sub, sid, or redirect return reason:"mismatch" WITHOUT burning the legitimate owner's state.
  for (const bad of [
    { state, org: "org_other", sub: "user_lin", sid: "sid_1" },
    { state, org: "org_acme", sub: "user_eve", sid: "sid_1" },
    { state, org: "org_acme", sub: "user_lin", sid: "sid_2" },
    { state, org: "org_acme", sub: "user_lin", sid: "sid_1", redirect: `${h.betaOrigin}/sso/complete` },
  ]) {
    const res = await login.takeOrgSso(bad);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "mismatch");
  }

  // Legitimate consume succeeds ONCE; replay returns reason:"expired".
  const taken = await login.takeOrgSso({ state, org: "org_acme", sub: "user_lin", sid: "sid_1", redirect: `${h.origin}/sso/complete` });
  assert.equal(taken.ok, true);
  if (taken.ok) {
    assert.equal(taken.record.org, "org_acme");
    assert.equal(taken.record.nonce, pkce.nonce);
  }
  const replay = await login.takeOrgSso({ state, org: "org_acme", sub: "user_lin", sid: "sid_1" });
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.reason, "expired");

  // (org, sub) rate buckets are isolated per user within the same org AND across orgs on the same NAT IP.
  const keyA1 = await digest(orgSsoRateKey(h.signingKey, "org_a", "user_lin"));
  const keyA2 = await digest(orgSsoRateKey(h.signingKey, "org_a", "user_ada"));
  const keyB1 = await digest(orgSsoRateKey(h.signingKey, "org_b", "user_lin"));
  assert.notEqual(keyA1, keyA2, "different users in the same org behind one NAT must have distinct rate buckets");
  assert.notEqual(keyA1, keyB1, "same user across different orgs must have distinct rate buckets");
  const limitsNs = (await h.mf.getDurableObjectNamespace("LOGIN_LIMITS", "api")) as unknown as { getByName(name: string): { consume(): Promise<boolean> } };
  const limA1 = limitsNs.getByName(keyA1);
  const limA2 = limitsNs.getByName(keyA2);
  const limB1 = limitsNs.getByName(keyB1);
  for (let i = 0; i < 10; i++) assert.equal(await limA1.consume(), true);
  assert.equal(await limA1.consume(), false, "org_a/user_lin hits its 10/min cap");
  assert.equal(await limA2.consume(), true, "org_a/user_ada behind the same corporate NAT stays unaffected");
  assert.equal(await limB1.consume(), true, "org_b/user_lin stays unaffected");
});

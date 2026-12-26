import assert from "node:assert/strict";
import test from "node:test";
import { decodeJwt, decodeProtectedHeader, exportJWK, exportPKCS8, generateKeyPair, SignJWT } from "jose";
import { appleAuthorizeUrl, appleConfigured, appleIdentity, appleName, revokeAppleToken } from "../src/apple.ts";
import { nowSeconds } from "../src/auth.ts";
import type { Env } from "../src/env.ts";

async function makeAppleEnv(overrides: Partial<Env> = {}): Promise<Env> {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  return {
    PUBLIC_ORIGIN: "https://relay.example",
    APPLE_CLIENT_ID: "test-apple-services",
    APPLE_TEAM_ID: "TEAMID1234",
    APPLE_KEY_ID: "KEYID12345",
    APPLE_PRIVATE_KEY: await exportPKCS8(privateKey),
    ...overrides,
  } as unknown as Env;
}

test("appleConfigured() rejects whitespace-only env values", async () => {
  const base = await makeAppleEnv();
  assert.equal(appleConfigured(base), true);
  assert.equal(appleConfigured({ ...base, APPLE_CLIENT_ID: "   " }), false);
  assert.equal(appleConfigured({ ...base, APPLE_TEAM_ID: "\n\t" }), false);
  assert.equal(appleConfigured({ ...base, APPLE_KEY_ID: "  " }), false);
  assert.equal(appleConfigured({ ...base, APPLE_PRIVATE_KEY: " \r\n " }), false);
});

test("appleAuthorizeUrl() trims client_id and strips trailing slashes from origin", async () => {
  const env = await makeAppleEnv({
    PUBLIC_ORIGIN: "  https://app.example///  ",
    APPLE_CLIENT_ID: "  com.example.web\n",
  });
  const url = new URL(appleAuthorizeUrl(env, "state-1", "nonce-1"));
  assert.equal(url.searchParams.get("client_id"), "com.example.web");
  assert.equal(url.searchParams.get("redirect_uri"), "https://app.example/v1/auth/apple/callback");
});

test("appleName() keeps UTF-16 surrogate pairs intact and trims boundary spaces", () => {
  const withEmoji = `${"a".repeat(119)}😀`;
  const clipped = appleName({ name: { firstName: withEmoji } });
  assert.equal(clipped, "a".repeat(119));
  assert.equal(/[\ud800-\udfff]/.test(clipped), false);

  const exactEmoji = `${"a".repeat(118)}😀`;
  assert.equal(appleName({ name: { firstName: exactEmoji } }), exactEmoji);

  const boundarySpace = `${"a".repeat(119)}   extra`;
  assert.equal(appleName({ name: { firstName: boundarySpace } }), "a".repeat(119));
});

test("appleIdentity() maps invalid or non-object token JSON to typed errors", async () => {
  const env = await makeAppleEnv();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("<html>502</html>", { status: 200, headers: { "content-type": "text/html" } });
    await assert.rejects(() => appleIdentity(env, "code-1", "nonce-1", ""), /^Error: apple_exchange_failed$/);

    for (const body of ["null", "123", '"str"', "[]"]) {
      globalThis.fetch = async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      await assert.rejects(() => appleIdentity(env, "code-1", "nonce-1", ""), /^Error: apple_identity_missing$/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("appleIdentity() trims padded config, normalizes name without splitting surrogates, and drops blank refresh_token", async () => {
  const base = await makeAppleEnv();
  const env = {
    ...base,
    PUBLIC_ORIGIN: "  https://app.example/  ",
    APPLE_CLIENT_ID: "  test-apple-services\n",
    APPLE_TEAM_ID: " TEAMID1234 ",
    APPLE_KEY_ID: " KEYID12345\n",
    APPLE_PRIVATE_KEY: `\n${base.APPLE_PRIVATE_KEY}\n`,
  } as unknown as Env;

  const rsa = await generateKeyPair("RS256", { extractable: true });
  const pubJwk = { ...(await exportJWK(rsa.publicKey)), kid: "apple-test-kid", alg: "RS256", use: "sig" };
  const now = nowSeconds();
  const idToken = await new SignJWT({
    email: "Alice@Example.com",
    email_verified: "true",
    nonce: "nonce-1",
  })
    .setProtectedHeader({ alg: "RS256", kid: "apple-test-kid" })
    .setIssuer("https://appleid.apple.com")
    .setSubject("001234.abcd.5678")
    .setAudience("test-apple-services")
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(rsa.privateKey);

  const originalFetch = globalThis.fetch;
  let tokenForm: URLSearchParams | null = null;
  try {
    globalThis.fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === "https://appleid.apple.com/auth/keys") {
        return new Response(JSON.stringify({ keys: [pubJwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target === "https://appleid.apple.com/auth/token") {
        tokenForm = new URLSearchParams(String(init?.body ?? ""));
        return new Response(JSON.stringify({ id_token: idToken, refresh_token: "   " }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${target}`);
    };

    const verified = await appleIdentity(env, "code-1", "nonce-1", `  ${"b".repeat(119)}😀  `);
    assert.ok(tokenForm);
    assert.equal((tokenForm as URLSearchParams).get("client_id"), "test-apple-services");
    assert.equal((tokenForm as URLSearchParams).get("redirect_uri"), "https://app.example/v1/auth/apple/callback");
    const secret = (tokenForm as URLSearchParams).get("client_secret")!;
    assert.equal(decodeProtectedHeader(secret).kid, "KEYID12345");
    assert.equal(decodeJwt(secret).iss, "TEAMID1234");
    assert.equal(decodeJwt(secret).sub, "test-apple-services");

    assert.equal(verified.appleSub, "001234.abcd.5678");
    assert.equal(verified.email, "alice@example.com");
    assert.equal(verified.name, "b".repeat(119));
    assert.equal(/[\ud800-\udfff]/.test(verified.name), false);
    assert.equal(verified.refreshToken, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("revokeAppleToken() skips blank tokens or config and sends trimmed values", async () => {
  const base = await makeAppleEnv();
  const paddedEnv = {
    ...base,
    APPLE_CLIENT_ID: " test-apple-services\n",
    APPLE_TEAM_ID: " TEAMID1234 ",
    APPLE_KEY_ID: " KEYID12345 ",
    APPLE_PRIVATE_KEY: `\n${base.APPLE_PRIVATE_KEY}\n`,
  } as unknown as Env;

  const originalFetch = globalThis.fetch;
  let calls = 0;
  let revokeForm: URLSearchParams | null = null;
  try {
    globalThis.fetch = async (_input, init) => {
      calls++;
      revokeForm = new URLSearchParams(String(init?.body ?? ""));
      return new Response(null, { status: 200 });
    };

    await revokeAppleToken(base, "   ");
    await revokeAppleToken({ ...base, APPLE_CLIENT_ID: "   " } as Env, "rt-1");
    assert.equal(calls, 0);

    await revokeAppleToken(paddedEnv, "  rt-valid  ");
    assert.equal(calls, 1);
    assert.ok(revokeForm);
    assert.equal((revokeForm as URLSearchParams).get("client_id"), "test-apple-services");
    assert.equal((revokeForm as URLSearchParams).get("token"), "rt-valid");
    const secret = (revokeForm as URLSearchParams).get("client_secret")!;
    assert.equal(decodeProtectedHeader(secret).kid, "KEYID12345");
    assert.equal(decodeJwt(secret).iss, "TEAMID1234");
    assert.equal(decodeJwt(secret).sub, "test-apple-services");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

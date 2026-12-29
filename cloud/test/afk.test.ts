import assert from "node:assert/strict";
import test from "node:test";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { GRANT_MLDSA87_KTY, MLDSA87_ALG } from "../../shared/pq-sig.ts";
import { afkIdentity, afkProvider, resetAfkCacheForTests } from "../src/afk.ts";
import { clock } from "../src/auth.ts";
import type { Env } from "../src/env.ts";

const ISSUER = "https://auth.example.test";
const ORIGIN = "https://app.example.test";
const GUEST_ORIGIN = "https://guest.example.test";
const CLIENT_ID = "afk-client";
const CLIENT_SECRET = "test-client-secret";
const JWKS_URI = `${ISSUER}/.well-known/jwks.json`;
const TOKEN_URI = `${ISSUER}/oauth/token`;
const AUTH_URI = `${ISSUER}/oauth/authorize`;
const encoder = new TextEncoder();

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    PUBLIC_ORIGIN: ORIGIN,
    AFK_OIDC_ISSUER: ISSUER,
    AFK_OIDC_CLIENT_ID: CLIENT_ID,
    AFK_OIDC_CLIENT_SECRET: CLIENT_SECRET,
    ...overrides,
  } as Env;
}

function discoveryDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    issuer: ISSUER,
    authorization_endpoint: AUTH_URI,
    token_endpoint: TOKEN_URI,
    jwks_uri: JWKS_URI,
    id_token_signing_alg_values_supported: [MLDSA87_ALG],
    ...overrides,
  };
}

function b64uJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function makeKey(kid: string) {
  const pair = ml_dsa87.keygen();
  const jwk = {
    kty: GRANT_MLDSA87_KTY,
    alg: MLDSA87_ALG,
    use: "sig",
    kid,
    pub: Buffer.from(pair.publicKey).toString("base64url"),
  };
  return { kid, pair, jwk };
}

function signIdToken(
  key: ReturnType<typeof makeKey>,
  nowSec: number,
  overrides: { header?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
): string {
  const header = {
    alg: MLDSA87_ALG,
    typ: "JWT",
    kid: key.kid,
    ...overrides.header,
  };
  const payload = {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: "usr_example_1",
    email: "member@example.test",
    email_verified: true,
    nonce: "nonce-123",
    iat: nowSec,
    exp: nowSec + 300,
    ...overrides.payload,
  };
  const signingInput = `${b64uJson(header)}.${b64uJson(payload)}`;
  const sig = ml_dsa87.sign(encoder.encode(signingInput), key.pair.secretKey);
  return `${signingInput}.${Buffer.from(sig).toString("base64url")}`;
}

class MemoryCache {
  readonly store = new Map<string, Response>();
  matches = 0;
  puts = 0;
  failMatch = false;
  failPut = false;
  onMatch?: (key: string, response: Response | undefined) => Promise<Response | undefined>;

  async match(request: Request | URL | string): Promise<Response | undefined> {
    this.matches++;
    if (this.failMatch) throw new Error("cache_match_boom");
    const key = typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
    const hit = this.store.get(key);
    const cloned = hit ? hit.clone() : undefined;
    if (this.onMatch) return this.onMatch(key, cloned);
    return cloned;
  }

  async put(request: Request | URL | string, response: Response): Promise<void> {
    this.puts++;
    if (this.failPut) throw new Error("cache_put_boom");
    const key = typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
    this.store.set(key, response.clone());
  }
}

function cachedJsonResponse(body: unknown, cachedAt: number, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=600",
      "x-afk-cached-at": String(cachedAt),
    },
  });
}

function installGlobals(t: test.TestContext, options: {
  cache?: MemoryCache | "missing" | "throws";
  fetch: typeof globalThis.fetch;
}) {
  const prevCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const prevFetch = globalThis.fetch;
  const prevNow = clock.now;

  let nowMs = 1_800_000_000_000;
  clock.now = () => nowMs;
  globalThis.fetch = options.fetch;

  if (options.cache === "missing") {
    Object.defineProperty(globalThis, "caches", { configurable: true, value: undefined });
  } else if (options.cache === "throws") {
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      get() {
        throw new Error("caches_unavailable");
      },
    });
  } else {
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: { default: options.cache },
    });
  }

  resetAfkCacheForTests();
  t.after(() => {
    resetAfkCacheForTests();
    clock.now = prevNow;
    globalThis.fetch = prevFetch;
    if (prevCaches) Object.defineProperty(globalThis, "caches", prevCaches);
    else Reflect.deleteProperty(globalThis, "caches");
  });

  return {
    nowMs: () => nowMs,
    nowSec: () => Math.floor(nowMs / 1000),
    advanceMs: (ms: number) => { nowMs += ms; },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("afk discovery and JWKS hit caches.default after isolate memory reset with 0 origin fetches", async (t) => {
  const cache = new MemoryCache();
  const key1 = makeKey("afk-1");
  let discoveryFetches = 0;
  let jwksFetches = 0;
  let tokenFetches = 0;

  const time = installGlobals(t, {
    cache,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        discoveryFetches++;
        return jsonResponse(discoveryDoc());
      }
      if (url === JWKS_URI) {
        jwksFetches++;
        return jsonResponse({ keys: [key1.jwk] });
      }
      if (url === TOKEN_URI) {
        tokenFetches++;
        return jsonResponse({ id_token: signIdToken(key1, time.nowSec()) });
      }
      throw new Error(`unexpected_fetch:${url}`);
    },
  });

  const env = baseEnv();
  const first = await afkIdentity(env, "code-1", "verifier-1", "nonce-123", ORIGIN);
  assert.equal(first.externalSub, "usr_example_1");
  assert.equal(discoveryFetches, 1);
  assert.equal(jwksFetches, 1);
  assert.equal(tokenFetches, 1);

  const keys = [...cache.store.keys()];
  assert.equal(keys.length, 2);
  for (const k of keys) {
    const u = new URL(k);
    assert.equal(u.protocol, "https:");
    assert.equal(u.origin, ORIGIN);
    assert.ok(!k.includes(CLIENT_SECRET));
    assert.ok(!k.includes("code-1"));
    assert.equal(cache.store.get(k)!.headers.get("cache-control"), "public, max-age=600");
    assert.equal(cache.store.get(k)!.headers.get("x-afk-cached-at"), String(time.nowMs()));
  }

  // Simulate Worker isolate cold start: wipe in-memory caches only.
  resetAfkCacheForTests();
  const second = await afkIdentity(env, "code-2", "verifier-2", "nonce-123", ORIGIN);
  assert.equal(second.externalSub, "usr_example_1");
  assert.equal(discoveryFetches, 1);
  assert.equal(jwksFetches, 1);
  assert.equal(tokenFetches, 2);
});

test("unknown kid triggers forceRefresh bypassing stale edge cache and overwrites it", async (t) => {
  const cache = new MemoryCache();
  const key1 = makeKey("afk-1");
  const key2 = makeKey("afk-2");
  let activeKey = key1;
  let jwksFetches = 0;

  const time = installGlobals(t, {
    cache,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) return jsonResponse(discoveryDoc());
      if (url === JWKS_URI) {
        jwksFetches++;
        return jsonResponse({ keys: [activeKey.jwk] });
      }
      if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(activeKey, time.nowSec()) });
      throw new Error(`unexpected_fetch:${url}`);
    },
  });

  const env = baseEnv();
  await afkIdentity(env, "code-1", "verifier-1", "nonce-123", ORIGIN);
  assert.equal(jwksFetches, 1);

  // Rotate to key2 on the issuer and simulate a cold isolate hitting the stale key1 edge cache.
  activeKey = key2;
  resetAfkCacheForTests();
  const rotated = await afkIdentity(env, "code-2", "verifier-2", "nonce-123", ORIGIN);
  assert.equal(rotated.externalSub, "usr_example_1");
  assert.equal(jwksFetches, 2);

  // Subsequent cold isolate should now hit the updated key2 edge cache with 0 extra JWKS fetches.
  resetAfkCacheForTests();
  const cachedKey2 = await afkIdentity(env, "code-3", "verifier-3", "nonce-123", ORIGIN);
  assert.equal(cachedKey2.externalSub, "usr_example_1");
  assert.equal(jwksFetches, 2);
});

test("late cold edge cache read never overwrites freshly refreshed JWKS in memory", async (t) => {
  const cache = new MemoryCache();
  const key1 = makeKey("afk-1");
  const key2 = makeKey("afk-2");
  let activeKey = key1;
  let jwksFetches = 0;

  const time = installGlobals(t, {
    cache,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) return jsonResponse(discoveryDoc());
      if (url === JWKS_URI) {
        jwksFetches++;
        return jsonResponse({ keys: [activeKey.jwk] });
      }
      if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(activeKey, time.nowSec()) });
      throw new Error(`unexpected_fetch:${url}`);
    },
  });

  const env = baseEnv();
  // Warm edge cache with old key1.
  await afkIdentity(env, "warm-k1", "v0", "nonce-123", ORIGIN);
  assert.equal(jwksFetches, 1);

  // Rotate issuer to key2 and simulate a cold isolate.
  activeKey = key2;
  resetAfkCacheForTests();
  // Warm discovery in memory so callbacks A and B race specifically on the JWKS edge read.
  await afkProvider(env);

  const jwksKey = `${ORIGIN}/__internal/afk-oidc/jwks?uri=${encodeURIComponent(JWKS_URI)}`;
  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  let resolveBEntered!: () => void;
  const bEntered = new Promise<void>((resolve) => { resolveBEntered = resolve; });
  let matchCount = 0;
  cache.onMatch = async (key, response) => {
    if (key !== jwksKey) return response;
    matchCount++;
    if (matchCount === 2) {
      resolveBEntered();
      await gateB;
    }
    return response;
  };

  // Start A and B concurrently; both receive the stale K1 edge snapshot, but B stalls before returning it.
  const pA = afkIdentity(env, "code-a", "va", "nonce-123", ORIGIN);
  const pB = afkIdentity(env, "code-b", "vb", "nonce-123", ORIGIN);
  await bEntered;

  // A completes K2 refresh and writes K2 to memory and edge cache.
  const resA = await pA;
  assert.equal(resA.externalSub, "usr_example_1");
  assert.equal(jwksFetches, 2);

  // Now release B with its stale K1 snapshot. It must NOT overwrite K2 in memory or trip cooldown.
  releaseB();
  const resB = await pB;
  assert.equal(resB.externalSub, "usr_example_1");
  assert.equal(jwksFetches, 2);

  // A third K2 callback immediately afterward must also succeed with 0 extra JWKS fetches.
  const resC = await afkIdentity(env, "code-c", "vc", "nonce-123", ORIGIN);
  assert.equal(resC.externalSub, "usr_example_1");
  assert.equal(jwksFetches, 2);
});

test("guest origin reuses CANONICAL_ORIGIN edge cache key and missing HTTPS origin skips edge cache", async (t) => {
  const cache = new MemoryCache();
  const key1 = makeKey("afk-1");
  let discoveryFetches = 0;
  let jwksFetches = 0;

  const time = installGlobals(t, {
    cache,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        discoveryFetches++;
        return jsonResponse(discoveryDoc());
      }
      if (url === JWKS_URI) {
        jwksFetches++;
        return jsonResponse({ keys: [key1.jwk] });
      }
      if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(key1, time.nowSec()) });
      throw new Error(`unexpected_fetch:${url}`);
    },
  });

  // Warm edge cache on canonical origin.
  await afkIdentity(baseEnv({ PUBLIC_ORIGIN: ORIGIN }), "c1", "v1", "nonce-123", ORIGIN);
  assert.equal(discoveryFetches, 1);
  assert.equal(jwksFetches, 1);
  assert.equal(cache.store.size, 2);

  // Guest request carries guest PUBLIC_ORIGIN alongside canonical CANONICAL_ORIGIN.
  resetAfkCacheForTests();
  const guestEnv = baseEnv({ PUBLIC_ORIGIN: GUEST_ORIGIN, CANONICAL_ORIGIN: ORIGIN });
  const guestRes = await afkIdentity(guestEnv, "c2", "v2", "nonce-123", GUEST_ORIGIN);
  assert.equal(guestRes.externalSub, "usr_example_1");
  assert.equal(discoveryFetches, 1);
  assert.equal(jwksFetches, 1);
  // No redundant guest-origin entries were created.
  for (const k of cache.store.keys()) assert.equal(new URL(k).origin, ORIGIN);

  // Missing or non-HTTPS origin skips caches.default completely.
  const matchesBefore = cache.matches;
  const putsBefore = cache.puts;
  resetAfkCacheForTests();
  const insecureEnv = baseEnv({ PUBLIC_ORIGIN: "http://localhost:8787", CANONICAL_ORIGIN: undefined });
  await afkProvider(insecureEnv);
  assert.equal(cache.matches, matchesBefore);
  assert.equal(cache.puts, putsBefore);
});

test("corrupted or non-ML-DSA-87 edge cache entries fail closed and refetch from origin", async (t) => {
  const cache = new MemoryCache();
  const key1 = makeKey("afk-1");
  let discoveryFetches = 0;
  let jwksFetches = 0;

  const time = installGlobals(t, {
    cache,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        discoveryFetches++;
        return jsonResponse(discoveryDoc());
      }
      if (url === JWKS_URI) {
        jwksFetches++;
        return jsonResponse({ keys: [key1.jwk] });
      }
      if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(key1, time.nowSec()) });
      throw new Error(`unexpected_fetch:${url}`);
    },
  });

  const env = baseEnv();
  const discoveryKey = `${ORIGIN}/__internal/afk-oidc/discovery?issuer=${encodeURIComponent(ISSUER)}`;
  const jwksKey = `${ORIGIN}/__internal/afk-oidc/jwks?uri=${encodeURIComponent(JWKS_URI)}`;

  // Poison caches WITH valid x-afk-cached-at so validation actually runs parseProviderDoc / parseJwksDoc.
  cache.store.set(discoveryKey, cachedJsonResponse(discoveryDoc({ id_token_signing_alg_values_supported: ["RS256"] }), time.nowMs()));
  cache.store.set(jwksKey, cachedJsonResponse({ keys: [{ kty: "RSA", alg: "RS256", kid: "old", n: "abc", e: "AQAB" }] }, time.nowMs()));

  const first = await afkIdentity(env, "code-1", "verifier-1", "nonce-123", ORIGIN);
  assert.equal(first.externalSub, "usr_example_1");
  assert.equal(discoveryFetches, 1);
  assert.equal(jwksFetches, 1);

  // Valid origin responses should have replaced the poisoned entries.
  resetAfkCacheForTests();
  const second = await afkIdentity(env, "code-2", "verifier-2", "nonce-123", ORIGIN);
  assert.equal(second.externalSub, "usr_example_1");
  assert.equal(discoveryFetches, 1);
  assert.equal(jwksFetches, 1);

  // Corrupted JSON (with valid timestamp header) must also fail closed and refetch.
  cache.store.set(discoveryKey, cachedJsonResponse("{not-json", time.nowMs()));
  cache.store.set(jwksKey, cachedJsonResponse("{not-json", time.nowMs()));
  resetAfkCacheForTests();
  await afkIdentity(env, "code-3", "verifier-3", "nonce-123", ORIGIN);
  assert.equal(discoveryFetches, 2);
  assert.equal(jwksFetches, 2);
});

test("invalid or partial origin responses are rejected and never written to caches.default", async (t) => {
  const cache = new MemoryCache();
  let mode: "partial-discovery" | "missing-alg-discovery" | "bad-jwks" | "partial-jwks" = "partial-discovery";

  const time = installGlobals(t, {
    cache,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        if (mode === "partial-discovery") return jsonResponse(discoveryDoc(), 206);
        if (mode === "missing-alg-discovery") {
          const doc = discoveryDoc();
          delete doc.id_token_signing_alg_values_supported;
          return jsonResponse(doc);
        }
        return jsonResponse(discoveryDoc());
      }
      if (url === JWKS_URI) {
        if (mode === "partial-jwks") return jsonResponse({ keys: [] }, 206);
        return jsonResponse({ keys: [{ kty: "RSA", alg: "RS256", kid: "rsa-1", n: "abc", e: "AQAB" }] });
      }
      if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(makeKey("afk-1"), time.nowSec()) });
      throw new Error(`unexpected_fetch:${url}`);
    },
  });

  const env = baseEnv();
  await assert.rejects(() => afkProvider(env), /afk_discovery_failed/);
  assert.equal(cache.puts, 0);

  mode = "missing-alg-discovery";
  time.advanceMs(31_000);
  await assert.rejects(() => afkProvider(env), /invalid_afk_alg/);
  assert.equal(cache.puts, 0);

  mode = "bad-jwks";
  time.advanceMs(31_000);
  await assert.rejects(() => afkIdentity(env, "code-1", "verifier-1", "nonce-123", ORIGIN), /invalid_afk_jwks/);
  assert.equal(cache.puts, 1); // Only the valid discovery doc was cached.

  mode = "partial-jwks";
  time.advanceMs(31_000);
  await assert.rejects(() => afkIdentity(env, "code-2", "verifier-2", "nonce-123", ORIGIN), /afk_jwks_failed/);
  assert.equal(cache.puts, 1);
});

test("missing or expired x-afk-cached-at entry is ignored and refetched", async (t) => {
  const cache = new MemoryCache();
  let discoveryFetches = 0;

  const time = installGlobals(t, {
    cache,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        discoveryFetches++;
        return jsonResponse(discoveryDoc());
      }
      throw new Error(`unexpected_fetch:${url}`);
    },
  });

  const env = baseEnv();
  const discoveryKey = `${ORIGIN}/__internal/afk-oidc/discovery?issuer=${encodeURIComponent(ISSUER)}`;

  // Missing x-afk-cached-at must be treated as invalid and refetched.
  cache.store.set(discoveryKey, jsonResponse(discoveryDoc()));
  await afkProvider(env);
  assert.equal(discoveryFetches, 1);

  // Expired x-afk-cached-at must be ignored and refetched.
  cache.store.set(discoveryKey, cachedJsonResponse(discoveryDoc(), time.nowMs() - 600_000));
  resetAfkCacheForTests();
  await afkProvider(env);
  assert.equal(discoveryFetches, 2);

  // Entry expiring while reading body must also be rejected and refetched.
  const payload = JSON.stringify(discoveryDoc());
  const almostExpired = cachedJsonResponse(payload, time.nowMs() - 599_999);
  Object.defineProperty(almostExpired, "clone", {
    value: () => {
      const copy = cachedJsonResponse(payload, time.nowMs() - 599_999);
      Object.defineProperty(copy, "body", {
        get() {
          return new ReadableStream({
            start(controller) {
              time.advanceMs(5);
              controller.enqueue(encoder.encode(payload));
              controller.close();
            },
          });
        },
      });
      return copy;
    },
  });
  cache.store.set(discoveryKey, almostExpired);
  resetAfkCacheForTests();
  await afkProvider(env);
  assert.equal(discoveryFetches, 3);
});

test("missing or throwing caches.default degrades silently without blocking sign-in", async (t) => {
  const key1 = makeKey("afk-1");
  const env = baseEnv();

  await t.test("caches undefined", async (sub) => {
    const time = installGlobals(sub, {
      cache: "missing",
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `${ISSUER}/.well-known/openid-configuration`) return jsonResponse(discoveryDoc());
        if (url === JWKS_URI) return jsonResponse({ keys: [key1.jwk] });
        if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(key1, time.nowSec()) });
        throw new Error(`unexpected_fetch:${url}`);
      },
    });
    assert.equal((await afkIdentity(env, "c1", "v1", "nonce-123", ORIGIN)).externalSub, "usr_example_1");
  });

  await t.test("caches getter throws", async (sub) => {
    const time = installGlobals(sub, {
      cache: "throws",
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `${ISSUER}/.well-known/openid-configuration`) return jsonResponse(discoveryDoc());
        if (url === JWKS_URI) return jsonResponse({ keys: [key1.jwk] });
        if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(key1, time.nowSec()) });
        throw new Error(`unexpected_fetch:${url}`);
      },
    });
    assert.equal((await afkIdentity(env, "c2", "v2", "nonce-123", ORIGIN)).externalSub, "usr_example_1");
  });

  await t.test("cache.match and cache.put reject", async (sub) => {
    const cache = new MemoryCache();
    cache.failMatch = true;
    cache.failPut = true;
    const time = installGlobals(sub, {
      cache,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `${ISSUER}/.well-known/openid-configuration`) return jsonResponse(discoveryDoc());
        if (url === JWKS_URI) return jsonResponse({ keys: [key1.jwk] });
        if (url === TOKEN_URI) return jsonResponse({ id_token: signIdToken(key1, time.nowSec()) });
        throw new Error(`unexpected_fetch:${url}`);
      },
    });
    assert.equal((await afkIdentity(env, "c3", "v3", "nonce-123", ORIGIN)).externalSub, "usr_example_1");
    assert.ok(cache.matches > 0);
    assert.ok(cache.puts > 0);
  });
});

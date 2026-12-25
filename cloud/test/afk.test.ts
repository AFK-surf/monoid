import assert from "node:assert/strict";
import test from "node:test";
import { afkIdentity, afkProvider } from "../src/afk.ts";
import { clock } from "../src/auth.ts";
import type { Env } from "../src/env.ts";

function afkEnv(issuer: string): Env {
  return {
    AFK_OIDC_ISSUER: issuer,
    AFK_OIDC_CLIENT_ID: "afk-client",
    AFK_OIDC_CLIENT_SECRET: "afk-secret",
  } as unknown as Env;
}

function discoveryDoc(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
  };
}

function makeTrackedResponse(status: number, onCancel: () => void, rejectCancel = false): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("error body"));
    },
    cancel() {
      onCancel();
      if (rejectCancel) return Promise.reject(new Error("cancel exploded"));
    },
  });
  return new Response(stream, { status });
}

test("afkProvider cancels error response bodies and ignores cancel rejections", async () => {
  const origFetch = globalThis.fetch;
  const origNow = clock.now;
  let now = 1_900_000_000_000;
  clock.now = () => now;
  try {
    let cancelled = 0;
    globalThis.fetch = (async () => makeTrackedResponse(503, () => { cancelled += 1; })) as unknown as typeof fetch;
    await assert.rejects(() => afkProvider(afkEnv("https://disc-cancel-1.example.test")), /^Error: afk_discovery_failed$/);
    assert.equal(cancelled, 1);

    let cancelThrew = 0;
    globalThis.fetch = (async () => makeTrackedResponse(502, () => { cancelThrew += 1; }, true)) as unknown as typeof fetch;
    await assert.rejects(() => afkProvider(afkEnv("https://disc-cancel-2.example.test")), /^Error: afk_discovery_failed$/);
    assert.equal(cancelThrew, 1);
  } finally {
    globalThis.fetch = origFetch;
    clock.now = origNow;
  }
});

test("afkIdentity cancels error response bodies and ignores cancel rejections", async () => {
  const origFetch = globalThis.fetch;
  const origNow = clock.now;
  const issuer = "https://token-cancel.example.test";
  let now = 1_900_000_000_000;
  clock.now = () => now;
  try {
    let cancelled = 0;
    let rejectCancel = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify(discoveryDoc(issuer)), { status: 200, headers: { "content-type": "application/json" } });
      }
      return makeTrackedResponse(500, () => { cancelled += 1; }, rejectCancel);
    }) as unknown as typeof fetch;

    await assert.rejects(() => afkIdentity(afkEnv(issuer), "code-1", "verifier", "nonce", "https://app.example"), /^Error: afk_exchange_failed$/);
    assert.equal(cancelled, 1);

    rejectCancel = true;
    await assert.rejects(() => afkIdentity(afkEnv(issuer), "code-2", "verifier", "nonce", "https://app.example"), /^Error: afk_exchange_failed$/);
    assert.equal(cancelled, 2);
  } finally {
    globalThis.fetch = origFetch;
    clock.now = origNow;
  }
});

test("afkProvider handles backward clock jumps for cached and unavailable entries and clears unavailable on recovery", async () => {
  const origFetch = globalThis.fetch;
  const origNow = clock.now;
  const issuer = "https://clock-guard.example.test";
  let now = 1_900_000_100_000;
  clock.now = () => now;
  let fetches = 0;
  let failDiscovery = false;
  try {
    globalThis.fetch = (async () => {
      fetches += 1;
      if (failDiscovery) return new Response("down", { status: 503 });
      return new Response(JSON.stringify(discoveryDoc(issuer)), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    // Initial discovery succeeds and is cached while clock advances within TTL.
    await afkProvider(afkEnv(issuer));
    assert.equal(fetches, 1);
    now += 10_000;
    await afkProvider(afkEnv(issuer));
    assert.equal(fetches, 1);

    // A backward clock jump below the cached timestamp invalidates the cache instead of extending TTL.
    now = 1_900_000_050_000;
    await afkProvider(afkEnv(issuer));
    assert.equal(fetches, 2);

    // Expire cache and trigger discovery failure -> unavailable backoff starts at `now`.
    now += 600_001;
    failDiscovery = true;
    await assert.rejects(() => afkProvider(afkEnv(issuer)), /^Error: afk_discovery_failed$/);
    assert.equal(fetches, 3);

    // Within 30 s, backoff suppresses redundant fetches.
    now += 5_000;
    await assert.rejects(() => afkProvider(afkEnv(issuer)), /^Error: afk_discovery_failed$/);
    assert.equal(fetches, 3);

    // A backward clock jump below the backoff start does not extend lockout past 30 s; it retries.
    const failedAt = now - 5_000;
    now -= 10_000;
    failDiscovery = false;
    await afkProvider(afkEnv(issuer));
    assert.equal(fetches, 4);

    // Expire the recovery cache, step into the old failure window, and confirm unavailable was cleared.
    now = failedAt + 1_000;
    await afkProvider(afkEnv(issuer));
    assert.equal(fetches, 4);

    // Force a new failure -> recovery cycle, then step back into the old backoff window after clearing cache via clock jump.
    now += 700_000;
    failDiscovery = true;
    await assert.rejects(() => afkProvider(afkEnv(issuer)), /^Error: afk_discovery_failed$/);
    const secondFailAt = now;
    assert.equal(fetches, 5);
    now += 31_000;
    failDiscovery = false;
    await afkProvider(afkEnv(issuer));
    assert.equal(fetches, 6);
    // Stepping back into [secondFailAt, secondFailAt + 30_000) invalidates cached (since now < cached.at)
    // and must succeed instead of re-tripping the cleared unavailable backoff.
    now = secondFailAt + 10_000;
    await afkProvider(afkEnv(issuer));
    assert.equal(fetches, 7);
  } finally {
    globalThis.fetch = origFetch;
    clock.now = origNow;
  }
});

test("afkProvider and afkIdentity reject null/non-object JSON and empty id_token without TypeError or cache eviction", async () => {
  const origFetch = globalThis.fetch;
  const origNow = clock.now;
  let now = 1_900_000_500_000;
  clock.now = () => now;
  try {
    // Null and array discovery documents throw invalid_afk_issuer instead of TypeError.
    globalThis.fetch = (async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await assert.rejects(() => afkProvider(afkEnv("https://null-doc.example.test")), /^Error: invalid_afk_issuer$/);

    globalThis.fetch = (async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await assert.rejects(() => afkProvider(afkEnv("https://array-doc.example.test")), /^Error: invalid_afk_issuer$/);

    // Token endpoint returning null JSON or empty id_token throws afk_token_missing and preserves discovery cache.
    const issuer = "https://empty-token.example.test";
    let discoveryFetches = 0;
    let tokenBody = "null";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        discoveryFetches += 1;
        return new Response(JSON.stringify(discoveryDoc(issuer)), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(tokenBody, { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    await assert.rejects(() => afkIdentity(afkEnv(issuer), "c1", "v", "n", "https://app.example"), /^Error: afk_token_missing$/);
    assert.equal(discoveryFetches, 1);

    tokenBody = JSON.stringify({ id_token: "" });
    await assert.rejects(() => afkIdentity(afkEnv(issuer), "c2", "v", "n", "https://app.example"), /^Error: afk_token_missing$/);
    assert.equal(discoveryFetches, 1);

    // Discovery cache must still be intact after empty id_token rejection (not evicted by jwtVerify).
    await afkProvider(afkEnv(issuer));
    assert.equal(discoveryFetches, 1);
  } finally {
    globalThis.fetch = origFetch;
    clock.now = origNow;
  }
});

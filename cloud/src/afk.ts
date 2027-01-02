// AFK sign-in uses one client with a redirect URI on each product origin.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  GRANT_MLDSA87_KTY,
  MLDSA87_ALG,
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SIGNATURE_BYTES,
  decodeBase64UrlStrict,
} from "../../shared/pq-sig.ts";
import { clock, digest, nowSeconds, readText } from "./auth";
import type { EnvBase } from "./env";

const MAX_JSON_BYTES = 64 * 1024;
const MAX_JWT_CHARS = 16 * 1024;
const MAX_KID_CHARS = 256;
const CACHE_TTL_MS = 600_000;
const CACHE_TTL_SECONDS = CACHE_TTL_MS / 1000;
const CACHED_AT_HEADER = "x-afk-cached-at";
const FAILURE_BACKOFF_MS = 30_000;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const CLOCK_SKEW_SEC = 30;
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function edgeCache(): Cache | undefined {
  try {
    return typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default : undefined;
  } catch {
    return undefined;
  }
}

function edgeCacheOrigin(env: EnvBase): string | null {
  const raw = env.CANONICAL_ORIGIN?.trim() || env.PUBLIC_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function discoveryCacheRequest(env: EnvBase, issuer: string): Request | null {
  const origin = edgeCacheOrigin(env);
  if (!origin) return null;
  return new Request(`${origin}/__internal/afk-oidc/discovery?issuer=${encodeURIComponent(issuer)}`, { method: "GET" });
}

function jwksCacheRequest(env: EnvBase, jwksUri: URL): Request | null {
  const origin = edgeCacheOrigin(env);
  if (!origin) return null;
  return new Request(`${origin}/__internal/afk-oidc/jwks?uri=${encodeURIComponent(jwksUri.href)}`, { method: "GET" });
}

async function readEdgeCache<T>(request: Request | null, parse: (text: string) => T): Promise<{ value: T; expires: number } | undefined> {
  if (!request) return undefined;
  const cache = edgeCache();
  if (!cache) return undefined;
  try {
    const hit = await cache.match(request);
    if (!hit) return undefined;
    if (hit.status !== 200) {
      void hit.body?.cancel().catch(() => {});
      return undefined;
    }
    const cachedAtRaw = hit.headers.get(CACHED_AT_HEADER);
    if (cachedAtRaw === null) {
      void hit.body?.cancel().catch(() => {});
      return undefined;
    }
    const now = clock.now();
    const cachedAt = Number(cachedAtRaw);
    if (!Number.isFinite(cachedAt) || cachedAt > now || cachedAt + CACHE_TTL_MS <= now) {
      void hit.body?.cancel().catch(() => {});
      return undefined;
    }
    const expires = cachedAt + CACHE_TTL_MS;
    const text = await readText(hit, MAX_JSON_BYTES);
    if (expires <= clock.now()) return undefined;
    return { value: parse(text), expires };
  } catch {
    return undefined;
  }
}

async function writeEdgeCache(request: Request | null, text: string, cachedAt: number): Promise<void> {
  if (!request) return;
  const cache = edgeCache();
  if (!cache) return;
  try {
    await cache.put(
      request,
      new Response(text, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${CACHE_TTL_SECONDS}`,
          [CACHED_AT_HEADER]: String(cachedAt),
        },
      }),
    );
  } catch {
    // Ignore edge cache write failures so sign-in continues unaffected.
  }
}

function afkConfig(env: EnvBase) {
  const issuer = env.AFK_OIDC_ISSUER?.trim().replace(/\/+$/, "");
  const client = env.AFK_OIDC_CLIENT_ID?.trim();
  const secret = env.AFK_OIDC_CLIENT_SECRET?.trim();
  return issuer && client && secret ? { issuer, client, secret } : null;
}

export function afkConfigured(env: EnvBase): boolean {
  return afkConfig(env) !== null;
}

export function afkPrimary(env: EnvBase): boolean {
  if (!afkConfigured(env)) return false;
  const value = env.AFK_OIDC_PRIMARY?.trim().toLowerCase();
  return value === "1" || value === "true";
}

function endpoint(value: unknown): URL {
  if (typeof value !== "string") throw new Error("invalid_afk_endpoint");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("invalid_afk_endpoint");
  return url;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function validKid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_KID_CHARS && !/[\x00-\x1f\x7f]/.test(value);
}

type Provider = { issuer: string; authorization: URL; token: URL; jwksUri: URL };
type JwksCache = { keys: Map<string, Uint8Array>; expires: number };

let cached: { provider: Provider; expires: number } | undefined;
let discoveryVersion = 0;
let unavailable: { issuer: string; until: number } | undefined;
const jwksCaches = new Map<string, JwksCache>();
const jwksVersions = new Map<string, number>();
const jwksCooldowns = new Map<string, number>();
const jwksInFlight = new Map<string, Promise<Map<string, Uint8Array>>>();

export function resetAfkCacheForTests(): void {
  cached = undefined;
  discoveryVersion = 0;
  unavailable = undefined;
  jwksCaches.clear();
  jwksVersions.clear();
  jwksCooldowns.clear();
  jwksInFlight.clear();
}

function parseProviderDoc(issuer: string, text: string): Provider {
  const doc = parseJsonObject(text);
  if (!doc || doc.issuer !== issuer) throw new Error("invalid_afk_issuer");
  if (!Array.isArray(doc.id_token_signing_alg_values_supported) || !doc.id_token_signing_alg_values_supported.includes(MLDSA87_ALG)) {
    throw new Error("invalid_afk_alg");
  }
  return {
    issuer,
    authorization: endpoint(doc.authorization_endpoint),
    token: endpoint(doc.token_endpoint),
    jwksUri: endpoint(doc.jwks_uri),
  };
}

function parseJwksDoc(text: string): Map<string, Uint8Array> {
  const doc = parseJsonObject(text);
  if (!doc || !Array.isArray(doc.keys)) throw new Error("invalid_afk_jwks");
  const keys = new Map<string, Uint8Array>();
  for (const item of doc.keys) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (entry.kty !== GRANT_MLDSA87_KTY || entry.alg !== MLDSA87_ALG) continue;
    if (entry.use !== undefined && entry.use !== "sig") continue;
    if (!validKid(entry.kid) || typeof entry.pub !== "string") continue;
    const pub = decodeBase64UrlStrict(entry.pub);
    if (!pub || pub.byteLength !== MLDSA87_PUBLIC_KEY_BYTES) continue;
    if (keys.has(entry.kid)) throw new Error("invalid_afk_jwks");
    keys.set(entry.kid, pub);
  }
  if (keys.size === 0) throw new Error("invalid_afk_jwks");
  return keys;
}

export async function afkProvider(env: EnvBase): Promise<Provider> {
  const config = afkConfig(env);
  if (!config) throw new Error("afk_not_configured");
  const { issuer } = config;
  if (cached?.provider.issuer === issuer && cached.expires > clock.now()) return cached.provider;
  if (unavailable?.issuer === issuer && unavailable.until > clock.now()) throw new Error("afk_discovery_failed");
  try {
    endpoint(issuer);
    const cacheRequest = discoveryCacheRequest(env, issuer);
    const startVersion = discoveryVersion;
    const fromEdge = await readEdgeCache(cacheRequest, (text) => parseProviderDoc(issuer, text));
    // Re-check isolate memory after awaiting edge cache so a late cold snapshot never overwrites a fresher entry.
    if (cached?.provider.issuer === issuer && cached.expires > clock.now()) return cached.provider;
    if (fromEdge && discoveryVersion === startVersion) {
      discoveryVersion++;
      cached = { provider: fromEdge.value, expires: fromEdge.expires };
      if (unavailable?.issuer === issuer) unavailable = undefined;
      return fromEdge.value;
    }
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (response.status !== 200) {
      void response.body?.cancel();
      throw new Error("afk_discovery_failed");
    }
    const text = await readText(response, MAX_JSON_BYTES);
    const provider = parseProviderDoc(issuer, text);
    const cachedAt = clock.now();
    await writeEdgeCache(cacheRequest, text, cachedAt);
    discoveryVersion++;
    cached = { provider, expires: cachedAt + CACHE_TTL_MS };
    if (unavailable?.issuer === issuer) unavailable = undefined;
    return provider;
  } catch (error) {
    unavailable = { issuer, until: clock.now() + FAILURE_BACKOFF_MS };
    throw error;
  }
}

async function fetchAfkJwks(env: EnvBase, jwksUri: URL): Promise<{ keys: Map<string, Uint8Array>; expires: number }> {
  const response = await fetch(jwksUri, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (response.status !== 200) {
    void response.body?.cancel();
    throw new Error("afk_jwks_failed");
  }
  const text = await readText(response, MAX_JSON_BYTES);
  const keys = parseJwksDoc(text);
  const cachedAt = clock.now();
  await writeEdgeCache(jwksCacheRequest(env, jwksUri), text, cachedAt);
  return { keys, expires: cachedAt + CACHE_TTL_MS };
}

async function loadAfkJwks(env: EnvBase, cacheKey: string, jwksUri: URL, forceRefresh: boolean): Promise<Map<string, Uint8Array>> {
  // Reuse an in-flight refresh before checking or writing cooldown so concurrent callbacks share one fetch.
  const existing = jwksInFlight.get(cacheKey);
  if (existing) return existing;
  const now = clock.now();
  if ((jwksCooldowns.get(cacheKey) ?? 0) > now) throw new Error("afk_jwks_cooldown");
  if (forceRefresh) jwksCooldowns.set(cacheKey, now + JWKS_REFRESH_COOLDOWN_MS);
  const promise = fetchAfkJwks(env, jwksUri).then(
    ({ keys, expires }) => {
      jwksVersions.set(cacheKey, (jwksVersions.get(cacheKey) ?? 0) + 1);
      jwksCaches.set(cacheKey, { keys, expires });
      if (!forceRefresh) jwksCooldowns.delete(cacheKey);
      return keys;
    },
    (error) => {
      jwksCooldowns.set(cacheKey, Math.max(jwksCooldowns.get(cacheKey) ?? 0, clock.now() + JWKS_REFRESH_COOLDOWN_MS));
      throw error;
    },
  ).finally(() => {
    if (jwksInFlight.get(cacheKey) === promise) jwksInFlight.delete(cacheKey);
  });
  jwksInFlight.set(cacheKey, promise);
  return promise;
}

async function lookupAfkKey(env: EnvBase, issuer: string, jwksUri: URL, kid: string): Promise<Uint8Array> {
  const cacheKey = `${issuer}\0${jwksUri.href}`;
  const now = clock.now();
  const current = jwksCaches.get(cacheKey);
  if (current && current.expires > now) {
    const hit = current.keys.get(kid);
    if (hit) return hit;
    const refreshed = await loadAfkJwks(env, cacheKey, jwksUri, true);
    const key = refreshed.get(kid);
    if (!key) throw new Error("invalid_afk_identity");
    return key;
  }
  if (current) jwksCaches.delete(cacheKey);
  const startVersion = jwksVersions.get(cacheKey) ?? 0;
  const fromEdge = await readEdgeCache(jwksCacheRequest(env, jwksUri), parseJwksDoc);
  // If another callback started refreshing while we waited on caches.default, reuse that refresh directly.
  const inFlight = jwksInFlight.get(cacheKey);
  if (inFlight) {
    const keys = await inFlight;
    const key = keys.get(kid);
    if (!key) throw new Error("invalid_afk_identity");
    return key;
  }
  // Never overwrite a newer isolate memory cache with a stale edge snapshot.
  const updated = jwksCaches.get(cacheKey);
  if (updated && updated.expires > clock.now()) {
    const hit = updated.keys.get(kid);
    if (hit) return hit;
    const refreshed = await loadAfkJwks(env, cacheKey, jwksUri, true);
    const key = refreshed.get(kid);
    if (!key) throw new Error("invalid_afk_identity");
    return key;
  }
  if (fromEdge && (jwksVersions.get(cacheKey) ?? 0) === startVersion) {
    jwksVersions.set(cacheKey, startVersion + 1);
    jwksCaches.set(cacheKey, { keys: fromEdge.value, expires: fromEdge.expires });
    const hit = fromEdge.value.get(kid);
    if (hit) return hit;
    const refreshed = await loadAfkJwks(env, cacheKey, jwksUri, true);
    const key = refreshed.get(kid);
    if (!key) throw new Error("invalid_afk_identity");
    return key;
  }
  const keys = await loadAfkJwks(env, cacheKey, jwksUri, false);
  const key = keys.get(kid);
  if (!key) throw new Error("invalid_afk_identity");
  return key;
}

export async function afkAuthorizeUrl(env: EnvBase, state: string, verifier: string, nonce: string, origin: string, prompt?: "select_account"): Promise<string> {
  const url = new URL((await afkProvider(env)).authorization);
  for (const [k, v] of Object.entries({ client_id: afkConfig(env)!.client, redirect_uri: `${origin}/v1/auth/afk/callback`,
    response_type: "code", scope: "openid email profile", state, nonce, code_challenge_method: "S256", code_challenge: await digest(verifier) })) url.searchParams.set(k, v);
  if (prompt === "select_account") url.searchParams.set("prompt", prompt);
  return url.href;
}

export async function afkIdentity(env: EnvBase, code: string, verifier: string, nonce: string, origin: string) {
  const provider = await afkProvider(env);
  const { client, secret } = afkConfig(env)!;
  const response = await fetch(provider.token, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({ code, grant_type: "authorization_code", code_verifier: verifier, client_id: client,
      client_secret: secret, redirect_uri: `${origin}/v1/auth/afk/callback` }) });
  if (!response.ok) {
    void response.body?.cancel();
    throw new Error("afk_exchange_failed");
  }
  const tokenBody = parseJsonObject(await readText(response, MAX_JSON_BYTES));
  const idToken = tokenBody?.id_token;
  if (typeof idToken !== "string") throw new Error("afk_token_missing");
  if (idToken.length === 0 || idToken.length > MAX_JWT_CHARS) throw new Error("invalid_afk_identity");
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("invalid_afk_identity");
  const [hB64, pB64, sB64] = parts as [string, string, string];
  if (!hB64 || !pB64 || !sB64) throw new Error("invalid_afk_identity");
  const hBytes = decodeBase64UrlStrict(hB64);
  const pBytes = decodeBase64UrlStrict(pB64);
  const sigBytes = decodeBase64UrlStrict(sB64);
  if (!hBytes || !pBytes || !sigBytes || sigBytes.byteLength !== MLDSA87_SIGNATURE_BYTES) throw new Error("invalid_afk_identity");
  let header: Record<string, unknown> | null;
  let payload: Record<string, unknown> | null;
  try {
    header = parseJsonObject(utf8.decode(hBytes));
    payload = parseJsonObject(utf8.decode(pBytes));
  } catch {
    throw new Error("invalid_afk_identity");
  }
  if (!header || !payload) throw new Error("invalid_afk_identity");
  if (
    header.alg !== MLDSA87_ALG ||
    (header.typ !== undefined && (typeof header.typ !== "string" || header.typ.toLowerCase() !== "jwt")) ||
    !validKid(header.kid) ||
    header.crit !== undefined ||
    header.jwk !== undefined ||
    header.jku !== undefined ||
    header.x5c !== undefined ||
    header.x5u !== undefined
  ) {
    throw new Error("invalid_afk_identity");
  }
  const aud = payload.aud;
  const audValid = aud === client || (Array.isArray(aud) && aud.length > 0 && aud.every((entry) => typeof entry === "string") && aud.includes(client));
  const now = nowSeconds();
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (
    payload.iss !== provider.issuer ||
    !audValid ||
    ((Array.isArray(aud) && aud.length > 1 || payload.azp !== undefined) && payload.azp !== client) ||
    typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= now ||
    typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat > now + CLOCK_SKEW_SEC ||
    (payload.nbf !== undefined && (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > now + CLOCK_SKEW_SEC)) ||
    payload.nonce !== nonce ||
    payload.email_verified !== true ||
    !/^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email) || email.length > 254 ||
    typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(payload.sub)
  ) {
    throw new Error("invalid_afk_identity");
  }
  const pubKey = await lookupAfkKey(env, provider.issuer, provider.jwksUri, header.kid);
  let verified = false;
  try {
    verified = ml_dsa87.verify(sigBytes, encoder.encode(`${hB64}.${pB64}`), pubKey);
  } catch {
    verified = false;
  }
  if (!verified || payload.exp <= nowSeconds()) throw new Error("invalid_afk_identity");
  return { issuer: provider.issuer, externalSub: payload.sub, email, name: typeof payload.name === "string" ? payload.name.slice(0, 120) : "",
    picture: typeof payload.picture === "string" && URL.canParse(payload.picture) && new URL(payload.picture).protocol === "https:" ? payload.picture.slice(0, 1024) : "" };
}

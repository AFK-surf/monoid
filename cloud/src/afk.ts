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
import type { Env } from "./env";

const MAX_JSON_BYTES = 64 * 1024;
const MAX_JWT_CHARS = 16 * 1024;
const MAX_KID_CHARS = 256;
const CACHE_TTL_MS = 600_000;
const FAILURE_BACKOFF_MS = 30_000;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const CLOCK_SKEW_SEC = 30;
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function afkConfig(env: Env) {
  const issuer = env.AFK_OIDC_ISSUER?.trim().replace(/\/+$/, "");
  const client = env.AFK_OIDC_CLIENT_ID?.trim();
  const secret = env.AFK_OIDC_CLIENT_SECRET?.trim();
  return issuer && client && secret ? { issuer, client, secret } : null;
}

export function afkConfigured(env: Env): boolean {
  return afkConfig(env) !== null;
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
type JwksCache = { jwksUri: string; keys: Map<string, Uint8Array>; expires: number };

let cached: { provider: Provider; expires: number } | undefined;
let unavailable: { issuer: string; until: number } | undefined;
let jwksCache: JwksCache | undefined;
let jwksRefreshCooldownUntil = 0;
let jwksInFlight: { jwksUri: string; promise: Promise<Map<string, Uint8Array>> } | undefined;

export function resetAfkCacheForTests(): void {
  cached = undefined;
  unavailable = undefined;
  jwksCache = undefined;
  jwksRefreshCooldownUntil = 0;
  jwksInFlight = undefined;
}

export async function afkProvider(env: Env): Promise<Provider> {
  const config = afkConfig(env);
  if (!config) throw new Error("afk_not_configured");
  const { issuer } = config;
  if (cached?.provider.issuer === issuer && cached.expires > clock.now()) return cached.provider;
  if (unavailable?.issuer === issuer && unavailable.until > clock.now()) throw new Error("afk_discovery_failed");
  try {
    endpoint(issuer);
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      void response.body?.cancel();
      throw new Error("afk_discovery_failed");
    }
    const doc = parseJsonObject(await readText(response, MAX_JSON_BYTES));
    if (!doc || doc.issuer !== issuer) throw new Error("invalid_afk_issuer");
    if (Array.isArray(doc.id_token_signing_alg_values_supported) && !doc.id_token_signing_alg_values_supported.includes(MLDSA87_ALG)) {
      throw new Error("invalid_afk_alg");
    }
    const provider: Provider = {
      issuer,
      authorization: endpoint(doc.authorization_endpoint),
      token: endpoint(doc.token_endpoint),
      jwksUri: endpoint(doc.jwks_uri),
    };
    cached = { provider, expires: clock.now() + CACHE_TTL_MS };
    if (unavailable?.issuer === issuer) unavailable = undefined;
    return provider;
  } catch (error) {
    unavailable = { issuer, until: clock.now() + FAILURE_BACKOFF_MS };
    throw error;
  }
}

async function fetchAfkJwks(jwksUri: URL): Promise<Map<string, Uint8Array>> {
  const response = await fetch(jwksUri, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    void response.body?.cancel();
    throw new Error("afk_jwks_failed");
  }
  const doc = parseJsonObject(await readText(response, MAX_JSON_BYTES));
  if (!doc || !Array.isArray(doc.keys)) throw new Error("invalid_afk_jwks");
  const keys = new Map<string, Uint8Array>();
  for (const item of doc.keys) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (entry.kty !== GRANT_MLDSA87_KTY || entry.alg !== MLDSA87_ALG) continue;
    if (entry.use !== undefined && entry.use !== null && entry.use !== "sig") continue;
    if (!validKid(entry.kid) || typeof entry.pub !== "string") continue;
    const pub = decodeBase64UrlStrict(entry.pub);
    if (!pub || pub.byteLength !== MLDSA87_PUBLIC_KEY_BYTES) continue;
    if (keys.has(entry.kid)) throw new Error("invalid_afk_jwks");
    keys.set(entry.kid, pub);
  }
  if (keys.size === 0) throw new Error("invalid_afk_jwks");
  return keys;
}

async function loadAfkJwks(jwksUri: URL, forceRefresh: boolean): Promise<Map<string, Uint8Array>> {
  const href = jwksUri.href;
  const now = clock.now();
  if (forceRefresh) {
    if (jwksRefreshCooldownUntil > now) throw new Error("afk_jwks_cooldown");
    jwksRefreshCooldownUntil = now + JWKS_REFRESH_COOLDOWN_MS;
  }
  if (jwksInFlight?.jwksUri === href) return jwksInFlight.promise;
  const promise = fetchAfkJwks(jwksUri).then(
    (keys) => {
      jwksCache = { jwksUri: href, keys, expires: clock.now() + CACHE_TTL_MS };
      return keys;
    },
    (error) => {
      if (!forceRefresh) jwksRefreshCooldownUntil = Math.max(jwksRefreshCooldownUntil, clock.now() + JWKS_REFRESH_COOLDOWN_MS);
      throw error;
    },
  ).finally(() => {
    if (jwksInFlight?.promise === promise) jwksInFlight = undefined;
  });
  jwksInFlight = { jwksUri: href, promise };
  return promise;
}

async function lookupAfkKey(jwksUri: URL, kid: string): Promise<Uint8Array> {
  const href = jwksUri.href;
  const now = clock.now();
  const current = jwksCache?.jwksUri === href ? jwksCache : undefined;
  if (current && current.expires > now) {
    const hit = current.keys.get(kid);
    if (hit) return hit;
    const refreshed = await loadAfkJwks(jwksUri, true);
    const key = refreshed.get(kid);
    if (!key) throw new Error("invalid_afk_identity");
    return key;
  }
  if (current && jwksRefreshCooldownUntil > now) {
    const stale = current.keys.get(kid);
    if (stale) return stale;
    throw new Error("afk_jwks_cooldown");
  }
  if (!current && jwksRefreshCooldownUntil > now) throw new Error("afk_jwks_cooldown");
  const keys = await loadAfkJwks(jwksUri, false);
  const key = keys.get(kid);
  if (!key) throw new Error("invalid_afk_identity");
  return key;
}

export async function afkAuthorizeUrl(env: Env, state: string, verifier: string, nonce: string, origin: string, prompt?: "select_account"): Promise<string> {
  const url = new URL((await afkProvider(env)).authorization);
  for (const [k, v] of Object.entries({ client_id: afkConfig(env)!.client, redirect_uri: `${origin}/v1/auth/afk/callback`,
    response_type: "code", scope: "openid email profile", state, nonce, code_challenge_method: "S256", code_challenge: await digest(verifier) })) url.searchParams.set(k, v);
  if (prompt === "select_account") url.searchParams.set("prompt", prompt);
  return url.href;
}

export async function afkIdentity(env: Env, code: string, verifier: string, nonce: string, origin: string) {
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
  const pubKey = await lookupAfkKey(provider.jwksUri, header.kid);
  let verified = false;
  try {
    verified = ml_dsa87.verify(sigBytes, encoder.encode(`${hB64}.${pB64}`), pubKey);
  } catch {
    verified = false;
  }
  if (!verified) throw new Error("invalid_afk_identity");
  return { issuer: provider.issuer, externalSub: payload.sub, email, name: typeof payload.name === "string" ? payload.name.slice(0, 120) : "",
    picture: typeof payload.picture === "string" && URL.canParse(payload.picture) && new URL(payload.picture).protocol === "https:" ? payload.picture.slice(0, 1024) : "" };
}

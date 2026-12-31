// Standard OpenID Connect client for enterprise org SSO (step-up and conditional one-step login).
// Kept separate from `auth.ts` `discover()` (which strips trailing slashes and caches indefinitely):
// - exact byte-for-byte issuer equality (never strips trailing `/`)
// - HTTPS only (loopback HTTP allowed strictly when `allowInsecureLoopback` is set by tests)
// - `redirect: "manual"` with explicit 3xx refusal, bounded response size (64 KB), and per-phase timeouts
// - bounded TTL caches (10 min, max 128 entries) for discovery and JWKS, with cooled single refetch on unknown `kid`
// - explicit cryptographic ID token signature verification (`jose.jwtVerify`) with strict algorithm allowlist
// - `/v1/auth/sso/callback` exchanges nothing and redirects with `302` (`no-store`, `no-referrer`)
// - `canonicalOrgSsoCallbackUri` uses `CANONICAL_ORIGIN ?? PUBLIC_ORIGIN` so `asOrigin` guest rewrites cannot drift it
// - SSO rate limiting keys on `(org, sub)` instead of IP so shared corporate NATs never starve colleagues
// - Workspace SSO gates are enabled only when `CloudEnterprise.ssoEnabled` is true (zero extra RPC under `NO_ENTERPRISE`)
import { importJWK, jwtVerify, type JWK } from "jose";
import * as oauth from "oauth4webapi";
import { clock, nowSeconds, readText, reply, validRedirect, validSecret } from "./auth";
import { publicOrigins } from "./compat";
import type { Env } from "./env";

export const ORG_OIDC_ALLOWED_ALGS = ["RS256", "PS256", "ES256", "EdDSA"] as const;
export type OrgOidcAlg = (typeof ORG_OIDC_ALLOWED_ALGS)[number];
const ALLOWED_ALG_SET: ReadonlySet<string> = new Set(ORG_OIDC_ALLOWED_ALGS);

export const ORG_OIDC_MAX_BYTES = 64 * 1024;
export const ORG_OIDC_MAX_JWT_CHARS = 16 * 1024;
export const ORG_OIDC_CACHE_TTL_MS = 10 * 60 * 1000;
export const ORG_OIDC_CACHE_MAX_ENTRIES = 128;
export const ORG_OIDC_JWKS_COOLDOWN_MS = 30_000;
export const ORG_OIDC_CLOCK_SKEW_SEC = 60;
export const ORG_OIDC_TIMEOUT_MS = {
  discovery: 5_000,
  token: 10_000,
  jwks: 5_000,
} as const;

export type OrgOidcAuthMethod = "client_secret_basic" | "client_secret_post";

export interface OrgOidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  authMethod?: OrgOidcAuthMethod;
  /** Optional space-separated scopes requested at the authorization endpoint; defaults to `"openid email"`. */
  scopes?: string;
  /** Test-only escape hatch allowing `http://127.0.0.1` or `http://localhost`. Never set in production. */
  allowInsecureLoopback?: boolean;
}

export interface OrgOidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  authorization_response_iss_parameter_supported?: boolean;
}

export interface OrgOidcClaims {
  issuer: string;
  sub: string;
  email?: string;
  iat: number;
  exp: number;
  nonce: string;
}

export class OrgOidcError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "OrgOidcError";
    this.code = code;
  }
}

type CacheEntry<T> = { value: T; expiresAt: number };
type JwksMap = Map<string, JWK>;

const discoveryCache = new Map<string, CacheEntry<OrgOidcDiscovery>>();
const jwksCache = new Map<string, CacheEntry<JwksMap>>();
const jwksCooldowns = new Map<string, number>();
const jwksInFlight = new Map<string, Promise<JwksMap>>();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function resetOrgOidcCachesForTests(): void {
  discoveryCache.clear();
  jwksCache.clear();
  jwksCooldowns.clear();
  jwksInFlight.clear();
}

/** Always uses the unrewritten canonical origin (`CANONICAL_ORIGIN ?? PUBLIC_ORIGIN`) so the IdP redirect URI never drifts on guest origins. */
export function canonicalOrgSsoCallbackUri(env: { PUBLIC_ORIGIN: string; CANONICAL_ORIGIN?: string }): string {
  return `${env.CANONICAL_ORIGIN ?? env.PUBLIC_ORIGIN}/v1/auth/sso/callback`;
}

/** Key material for per-`(org, sub)` SSO rate limiting (shared corporate NATs never starve other employees). */
export function orgSsoRateKey(signingKey: string, org: string, sub: string): string {
  return `${signingKey}:sso:${org}:${sub}`;
}

/** Key material for per-`(org, ip)` one-step SSO login rate limiting (isolates corporate NATs from the 10/min global bucket). */
export function orgSsoLoginRateKey(signingKey: string, org: string, ip: string): string {
  return `${signingKey}:sso-login:${org}:${ip}`;
}

export function newOrgOidcPkce(): { state: string; nonce: string; codeVerifier: string } {
  return {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    codeVerifier: oauth.generateRandomCodeVerifier(),
  };
}

function setBounded<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, now: number): void {
  if (cache.has(key)) cache.delete(key);
  while (cache.size >= ORG_OIDC_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: now + ORG_OIDC_CACHE_TTL_MS });
}

function getBounded<T>(cache: Map<string, CacheEntry<T>>, key: string, now: number): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  // Refresh insertion order for simple LRU eviction.
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}

function validateEndpointUrl(raw: unknown, allowInsecureLoopback: boolean, code = "oidc_invalid_endpoint"): URL {
  if (typeof raw !== "string" || !raw || raw.trim() !== raw) throw new OrgOidcError(code);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OrgOidcError(code);
  }
  if (url.username || url.password || url.hash) throw new OrgOidcError(code);
  if (url.protocol === "https:") return url;
  if (allowInsecureLoopback && isLoopbackHttp(url)) return url;
  throw new OrgOidcError(code);
}

function validateIssuer(issuer: string, allowInsecureLoopback: boolean): string {
  const url = validateEndpointUrl(issuer, allowInsecureLoopback, "oidc_invalid_issuer");
  if (url.search) throw new OrgOidcError("oidc_invalid_issuer");
  return issuer;
}

function parseJsonObject(text: string, code: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new OrgOidcError(code);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OrgOidcError(code);
  return value as Record<string, unknown>;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function decodeBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const pad = (4 - (input.length % 4)) % 4;
  if (pad === 3) return null;
  try {
    const raw = atob(input.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat(pad));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function boundedFetch(
  input: string | URL,
  init: RequestInit,
  timeoutMs: number,
  allowInsecureLoopback: boolean,
  fetchImpl: typeof fetch,
  failCode: string,
): Promise<{ response: Response; text: string }> {
  const target = validateEndpointUrl(typeof input === "string" ? input : input.href, allowInsecureLoopback);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await fetchImpl(target.href, {
      ...init,
      redirect: "manual",
      signal,
    });
  } catch (err) {
    if (isTimeoutError(err)) throw new OrgOidcError("oidc_timeout");
    throw new OrgOidcError(failCode);
  }
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {});
    throw new OrgOidcError("oidc_redirect_refused");
  }
  const cl = response.headers.get("content-length");
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > ORG_OIDC_MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new OrgOidcError("oidc_response_too_large");
  }
  let text: string;
  try {
    text = response.body ? await readText(response, ORG_OIDC_MAX_BYTES) : "";
  } catch (err) {
    if (err instanceof Error && err.message === "body_too_large") {
      throw new OrgOidcError("oidc_response_too_large");
    }
    if (isTimeoutError(err)) throw new OrgOidcError("oidc_timeout");
    throw new OrgOidcError(failCode);
  }
  return { response, text };
}

function discoveryUrlFor(issuer: string): string {
  return `${issuer.endsWith("/") ? issuer : `${issuer}/`}.well-known/openid-configuration`;
}

export async function discoverOrgOidc(config: OrgOidcConfig, fetchImpl: typeof fetch = fetch): Promise<OrgOidcDiscovery> {
  const insecure = config.allowInsecureLoopback === true;
  const issuer = validateIssuer(config.issuer, insecure);
  const now = clock.now();
  const cached = getBounded(discoveryCache, issuer, now);
  if (cached) return cached;

  const { response, text } = await boundedFetch(
    discoveryUrlFor(issuer),
    { method: "GET", headers: { accept: "application/json" } },
    ORG_OIDC_TIMEOUT_MS.discovery,
    insecure,
    fetchImpl,
    "oidc_discovery_failed",
  );
  if (!response.ok) throw new OrgOidcError("oidc_discovery_failed");
  const doc = parseJsonObject(text, "oidc_discovery_invalid");
  // Strict byte-for-byte issuer comparison: never strip or normalize trailing slashes.
  if (doc.issuer !== issuer) throw new OrgOidcError("oidc_invalid_issuer");
  const authEndpoint = validateEndpointUrl(doc.authorization_endpoint, insecure, "oidc_discovery_invalid");
  const tokenEndpoint = validateEndpointUrl(doc.token_endpoint, insecure, "oidc_discovery_invalid");
  const jwksEndpoint = validateEndpointUrl(doc.jwks_uri, insecure, "oidc_discovery_invalid");
  const discovered: OrgOidcDiscovery = {
    issuer,
    authorization_endpoint: authEndpoint.href,
    token_endpoint: tokenEndpoint.href,
    jwks_uri: jwksEndpoint.href,
    ...(doc.authorization_response_iss_parameter_supported === true
      ? { authorization_response_iss_parameter_supported: true }
      : {}),
  };
  setBounded(discoveryCache, issuer, discovered, clock.now());
  return discovered;
}

function toAuthServer(doc: OrgOidcDiscovery): oauth.AuthorizationServer {
  return {
    issuer: doc.issuer,
    authorization_endpoint: doc.authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    jwks_uri: doc.jwks_uri,
    authorization_response_iss_parameter_supported: doc.authorization_response_iss_parameter_supported,
  };
}

export async function buildOrgOidcAuthorizationUrl(
  config: OrgOidcConfig,
  params: { redirectUri: string; state: string; nonce: string; codeVerifier: string },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const discovered = await discoverOrgOidc(config, fetchImpl);
  const url = new URL(discovered.authorization_endpoint);
  const challenge = await oauth.calculatePKCECodeChallenge(params.codeVerifier);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", config.scopes?.trim() || "openid email");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  // Intentionally omit `prompt=login` and `max_age`.
  return url.href;
}

async function fetchJwks(jwksUri: string, insecure: boolean, fetchImpl: typeof fetch): Promise<JwksMap> {
  const { response, text } = await boundedFetch(
    jwksUri,
    { method: "GET", headers: { accept: "application/json" } },
    ORG_OIDC_TIMEOUT_MS.jwks,
    insecure,
    fetchImpl,
    "oidc_jwks_failed",
  );
  if (!response.ok) throw new OrgOidcError("oidc_jwks_failed");
  const doc = parseJsonObject(text, "oidc_jwks_invalid");
  if (!Array.isArray(doc.keys)) throw new OrgOidcError("oidc_jwks_invalid");
  const keys: JwksMap = new Map();
  const sigNoKid: JWK[] = [];
  for (const item of doc.keys) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const jwk = item as Record<string, unknown>;
    if (jwk.use !== undefined && jwk.use !== "sig") continue;
    if (jwk.kty !== "RSA" && jwk.kty !== "EC" && jwk.kty !== "OKP") continue;
    if (typeof jwk.alg === "string" && !ALLOWED_ALG_SET.has(jwk.alg)) continue;
    if (jwk.kid === undefined) {
      sigNoKid.push(jwk as JWK);
      continue;
    }
    if (typeof jwk.kid !== "string" || !jwk.kid || jwk.kid.length > 256 || /[\x00-\x1f\x7f]/.test(jwk.kid)) continue;
    if (keys.has(jwk.kid)) continue;
    keys.set(jwk.kid, jwk as JWK);
  }
  // Support single-key JWKS documents that omit `kid` (RFC 7517 §4.5); never match an explicit `kid` against this sentinel.
  if (keys.size === 0 && sigNoKid.length === 1) {
    keys.set("\0__no_kid__", sigNoKid[0]!);
  }
  if (keys.size === 0) throw new OrgOidcError("oidc_jwks_invalid");
  return keys;
}

async function loadJwks(cacheKey: string, jwksUri: string, forceRefresh: boolean, insecure: boolean, fetchImpl: typeof fetch): Promise<JwksMap> {
  const existing = jwksInFlight.get(cacheKey);
  if (existing) return existing;
  const now = clock.now();
  if (forceRefresh && (jwksCooldowns.get(cacheKey) ?? 0) > now) {
    throw new OrgOidcError("oidc_jwks_cooldown");
  }
  if (forceRefresh) jwksCooldowns.set(cacheKey, now + ORG_OIDC_JWKS_COOLDOWN_MS);
  const promise = fetchJwks(jwksUri, insecure, fetchImpl).then(
    (keys) => {
      setBounded(jwksCache, cacheKey, keys, clock.now());
      if (!forceRefresh) jwksCooldowns.delete(cacheKey);
      return keys;
    },
    (err) => {
      if (forceRefresh) {
        jwksCooldowns.set(cacheKey, Math.max(jwksCooldowns.get(cacheKey) ?? 0, clock.now() + ORG_OIDC_JWKS_COOLDOWN_MS));
      }
      throw err;
    },
  ).finally(() => {
    if (jwksInFlight.get(cacheKey) === promise) jwksInFlight.delete(cacheKey);
  });
  jwksInFlight.set(cacheKey, promise);
  return promise;
}

async function findJwk(
  issuer: string,
  jwksUri: string,
  kid: string | undefined,
  alg: OrgOidcAlg,
  insecure: boolean,
  fetchImpl: typeof fetch,
): Promise<JWK[]> {
  const cacheKey = `${issuer}\0${jwksUri}`;
  const pick = (keys: JwksMap): JWK[] => {
    if (kid !== undefined) {
      const hit = keys.get(kid);
      return hit ? [hit] : [];
    }
    const candidates: JWK[] = [];
    for (const jwk of keys.values()) {
      if (jwk.alg === undefined || jwk.alg === alg) candidates.push(jwk);
    }
    return candidates;
  };
  const now = clock.now();
  const cached = getBounded(jwksCache, cacheKey, now);
  if (cached) {
    const found = pick(cached);
    if (found.length > 0) return found;
    // Unknown `kid`: allow one cooled refetch.
    if (kid !== undefined) {
      const refreshed = await loadJwks(cacheKey, jwksUri, true, insecure, fetchImpl);
      const after = pick(refreshed);
      if (after.length > 0) return after;
      throw new OrgOidcError("oidc_unknown_kid");
    }
  }
  const fresh = await loadJwks(cacheKey, jwksUri, false, insecure, fetchImpl);
  const found = pick(fresh);
  if (found.length === 0) throw new OrgOidcError("oidc_unknown_kid");
  return found;
}

export async function verifyOrgOidcIdToken(
  config: OrgOidcConfig,
  idToken: string,
  jwksUri: string,
  nonce: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OrgOidcClaims> {
  const insecure = config.allowInsecureLoopback === true;
  const issuer = validateIssuer(config.issuer, insecure);
  validateEndpointUrl(jwksUri, insecure, "oidc_jwks_invalid");
  if (typeof idToken !== "string" || !idToken || idToken.length > ORG_OIDC_MAX_JWT_CHARS) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  const headerBytes = decodeBase64Url(parts[0]);
  const payloadBytes = decodeBase64Url(parts[1]);
  if (!headerBytes || !payloadBytes) throw new OrgOidcError("oidc_invalid_claims");
  let header: Record<string, unknown>;
  let rawPayload: Record<string, unknown>;
  try {
    header = parseJsonObject(utf8.decode(headerBytes), "oidc_invalid_claims");
    rawPayload = parseJsonObject(utf8.decode(payloadBytes), "oidc_invalid_claims");
  } catch {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  // Strict algorithm whitelist before touching keys: rejects `none`, `HS256`, etc.
  if (typeof header.alg !== "string" || !ALLOWED_ALG_SET.has(header.alg)) {
    throw new OrgOidcError("oidc_invalid_alg");
  }
  if (
    header.crit !== undefined ||
    header.jwk !== undefined ||
    header.jku !== undefined ||
    header.x5c !== undefined ||
    header.x5u !== undefined
  ) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  const alg = header.alg as OrgOidcAlg;
  const kid = typeof header.kid === "string" && header.kid ? header.kid : undefined;
  if (header.kid !== undefined && kid === undefined) {
    throw new OrgOidcError("oidc_invalid_claims");
  }

  // Validate structural claims before network JWKS fetch.
  const now = nowSeconds();
  if (rawPayload.iss !== issuer) throw new OrgOidcError("oidc_invalid_issuer");
  const aud = rawPayload.aud;
  const audOk =
    aud === config.clientId ||
    (Array.isArray(aud) && aud.length > 0 && aud.every((a) => typeof a === "string") && aud.includes(config.clientId));
  if (!audOk) throw new OrgOidcError("oidc_invalid_claims");
  if (((Array.isArray(aud) && aud.length > 1) || rawPayload.azp !== undefined) && rawPayload.azp !== config.clientId) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  if (typeof rawPayload.exp !== "number" || !Number.isFinite(rawPayload.exp) || rawPayload.exp + ORG_OIDC_CLOCK_SKEW_SEC <= now) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  if (typeof rawPayload.iat !== "number" || !Number.isFinite(rawPayload.iat) || rawPayload.iat > now + ORG_OIDC_CLOCK_SKEW_SEC) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  if (
    rawPayload.nbf !== undefined &&
    (typeof rawPayload.nbf !== "number" || !Number.isFinite(rawPayload.nbf) || rawPayload.nbf > now + ORG_OIDC_CLOCK_SKEW_SEC)
  ) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  if (typeof rawPayload.nonce !== "string" || rawPayload.nonce !== nonce) {
    throw new OrgOidcError("oidc_invalid_claims");
  }
  if (typeof rawPayload.sub !== "string" || rawPayload.sub.length < 1 || rawPayload.sub.length > 255 || /[\x00-\x1f\x7f]/.test(rawPayload.sub)) {
    throw new OrgOidcError("oidc_invalid_claims");
  }

  const candidates = await findJwk(issuer, jwksUri, kid, alg, insecure, fetchImpl);
  let verifiedPayload: Record<string, unknown> | null = null;
  for (const jwk of candidates) {
    try {
      const key = await importJWK(jwk, alg);
      const { payload } = await jwtVerify(idToken, key, {
        algorithms: [alg],
        issuer,
        audience: config.clientId,
        clockTolerance: ORG_OIDC_CLOCK_SKEW_SEC,
        currentDate: new Date(clock.now()),
      });
      verifiedPayload = payload as Record<string, unknown>;
      break;
    } catch {
      // Try next candidate when `kid` was omitted; single candidate fails below.
    }
  }
  if (!verifiedPayload) throw new OrgOidcError("oidc_invalid_signature");

  const emailRaw = typeof verifiedPayload.email === "string" ? verifiedPayload.email.trim().toLowerCase() : "";
  const email = emailRaw && emailRaw.length <= 254 ? emailRaw : undefined;
  return {
    issuer,
    sub: verifiedPayload.sub as string,
    ...(email ? { email } : {}),
    iat: verifiedPayload.iat as number,
    exp: verifiedPayload.exp as number,
    nonce,
  };
}

export async function exchangeOrgOidcCode(
  config: OrgOidcConfig,
  params: {
    code: string;
    state: string;
    expectedState: string;
    iss?: string | null;
    redirectUri: string;
    nonce: string;
    codeVerifier: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<OrgOidcClaims> {
  const insecure = config.allowInsecureLoopback === true;
  const issuer = validateIssuer(config.issuer, insecure);
  if (!params.code || params.code.length > 4096 || !params.state || params.state !== params.expectedState) {
    throw new OrgOidcError("oidc_invalid_state");
  }
  if (params.iss !== undefined && params.iss !== null && params.iss !== "" && params.iss !== issuer) {
    throw new OrgOidcError("oidc_invalid_iss_param");
  }
  const discovered = await discoverOrgOidc(config, fetchImpl);
  if (discovered.authorization_response_iss_parameter_supported && !params.iss) {
    throw new OrgOidcError("oidc_invalid_iss_param");
  }
  const as = toAuthServer(discovered);
  const client: oauth.Client = { client_id: config.clientId };
  const clientAuth =
    config.authMethod === "client_secret_post"
      ? oauth.ClientSecretPost(config.clientSecret)
      : oauth.ClientSecretBasic(config.clientSecret);

  const callbackParams = new URLSearchParams({
    code: params.code,
    state: params.state,
    ...(params.iss ? { iss: params.iss } : {}),
  });
  let validatedParams: URLSearchParams;
  try {
    validatedParams = oauth.validateAuthResponse(as, client, callbackParams, params.expectedState);
  } catch {
    throw new OrgOidcError("oidc_invalid_iss_param");
  }

  let boundedText = "";
  const safeTokenFetch: typeof fetch = async (input, init) => {
    const res = await boundedFetch(
      typeof input === "string" || input instanceof URL ? input : input.url,
      init ?? {},
      ORG_OIDC_TIMEOUT_MS.token,
      insecure,
      fetchImpl,
      "oidc_exchange_failed",
    );
    boundedText = res.text;
    const headers = new Headers(res.response.headers);
    headers.delete("content-length");
    return new Response(res.response.status === 204 || res.response.status === 304 ? null : boundedText, {
      status: res.response.status,
      statusText: res.response.statusText,
      headers,
    });
  };

  let response: Response;
  try {
    response = await oauth.authorizationCodeGrantRequest(
      as,
      client,
      clientAuth,
      validatedParams,
      params.redirectUri,
      params.codeVerifier,
      {
        [oauth.customFetch]: safeTokenFetch,
        ...(insecure ? { [oauth.allowInsecureRequests]: true } : {}),
      },
    );
  } catch (err) {
    if (err instanceof OrgOidcError) throw err;
    if (isTimeoutError(err)) throw new OrgOidcError("oidc_timeout");
    throw new OrgOidcError("oidc_exchange_failed");
  }
  if (!response.ok) throw new OrgOidcError("oidc_exchange_failed");
  const body = parseJsonObject(boundedText, "oidc_exchange_failed");
  if (typeof body.id_token !== "string" || !body.id_token) {
    throw new OrgOidcError("oidc_id_token_missing");
  }
  return verifyOrgOidcIdToken(config, body.id_token, discovered.jwks_uri, params.nonce, fetchImpl);
}

function expiredOrgSsoRedirect(env: Env): Response {
  const dest = new URL("/sso/complete", env.PUBLIC_ORIGIN);
  dest.searchParams.set("error", "sso_expired");
  return new Response(null, {
    status: 302,
    headers: {
      location: dest.href,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * `GET /v1/auth/sso/callback`: exchanges nothing for step-up (RFC 9700 §4.7, matching `l4es.ts`).
 * For `kind === "login"`, delegates directly on the owning origin or 302-forwards to the guest origin's
 * `/v1/auth/sso/login/callback` so its SameSite=Lax login cookie can be verified.
 */
export async function orgSsoCallback(url: URL, env: Env, request?: Request): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  if (!validSecret(state)) return expiredOrgSsoRedirect(env);
  const found = await env.LOGINS.getByName(state).peekOrgSso(state);
  if (!found) return expiredOrgSsoRedirect(env);
  if (found.kind === "login") {
    if (!publicOrigins(env).includes(found.origin)) return expiredOrgSsoRedirect(env);
    if (url.origin === found.origin) {
      if (!request) return expiredOrgSsoRedirect(env);
      return env.LOGINS.getByName(state).orgSsoLoginCallback(state, request);
    }
    const dest = new URL("/v1/auth/sso/login/callback", found.origin);
    dest.searchParams.set("state", state);
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const iss = url.searchParams.get("iss");
    if (error && error.length <= 128) dest.searchParams.set("error", error);
    if (code && code.length <= 4096) dest.searchParams.set("code", code);
    if (iss && iss.length <= 512) dest.searchParams.set("iss", iss);
    return new Response(null, {
      status: 302,
      headers: {
        location: dest.href,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  if (!validRedirect(env, found.redirect)) {
    return expiredOrgSsoRedirect(env);
  }
  const dest = new URL(found.redirect);
  dest.searchParams.set("sso", "1");
  dest.searchParams.set("org", found.org);
  dest.searchParams.set("state", state);
  const error = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  const iss = url.searchParams.get("iss");
  if (error) {
    dest.searchParams.set("error", error === "access_denied" ? "sso_denied" : "sso_refused");
  } else if (code && code.length <= 4096) {
    dest.searchParams.set("code", code);
    if (iss && iss.length <= 512) dest.searchParams.set("iss", iss);
  } else {
    dest.searchParams.set("error", "sso_refused");
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: dest.href,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

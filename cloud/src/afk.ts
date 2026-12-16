// AFK sign-in uses one client with a redirect URI on each product origin.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { clock, digest, nowSeconds } from "./auth";
import type { Env } from "./env";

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

type Provider = { issuer: string; authorization: URL; token: URL; keys: ReturnType<typeof createRemoteJWKSet> };
let cached: { provider: Provider; expires: number } | undefined;

let unavailable: { issuer: string; until: number } | undefined;

export async function afkProvider(env: Env): Promise<Provider> {
  const config = afkConfig(env);
  if (!config) throw new Error("afk_not_configured");
  const { issuer } = config;
  if (cached?.provider.issuer === issuer && cached.expires > clock.now()) return cached.provider;
  if (unavailable?.issuer === issuer && unavailable.until > clock.now()) throw new Error("afk_discovery_failed");
  try {
    endpoint(issuer);
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("afk_discovery_failed");
    const doc = await response.json() as Record<string, unknown>;
    if (doc.issuer !== issuer) throw new Error("invalid_afk_issuer");
    const provider = { issuer, authorization: endpoint(doc.authorization_endpoint), token: endpoint(doc.token_endpoint),
      keys: createRemoteJWKSet(endpoint(doc.jwks_uri), { cacheMaxAge: 600_000 }) };
    cached = { provider, expires: clock.now() + 600_000 };
    return provider;
  } catch (error) {
    unavailable = { issuer, until: clock.now() + 30_000 };
    throw error;
  }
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
  if (!response.ok) throw new Error("afk_exchange_failed");
  const { id_token } = await response.json() as { id_token?: unknown };
  if (typeof id_token !== "string") throw new Error("afk_token_missing");
  const { protectedHeader, payload } = await jwtVerify(id_token, provider.keys, { issuer: provider.issuer, audience: client,
    algorithms: ["RS256"], requiredClaims: ["sub", "iat", "exp", "nonce", "email", "email_verified"], currentDate: new Date(clock.now()) }).catch(error => {
      if (cached?.provider === provider) cached = undefined;
      throw error;
    });
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if ((protectedHeader.typ !== undefined && protectedHeader.typ.toLowerCase() !== "jwt") ||
      ((Array.isArray(payload.aud) && payload.aud.length > 1 || payload.azp !== undefined) && payload.azp !== client) ||
      payload.nonce !== nonce || payload.email_verified !== true || !/^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email) || email.length > 254 ||
      typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(payload.sub) || typeof payload.iat !== "number" || payload.iat > nowSeconds() + 30)
    throw new Error("invalid_afk_identity");
  return { issuer: provider.issuer, externalSub: payload.sub, email, name: typeof payload.name === "string" ? payload.name.slice(0, 120) : "",
    picture: typeof payload.picture === "string" && URL.canParse(payload.picture) && new URL(payload.picture).protocol === "https:" ? payload.picture.slice(0, 1024) : "" };
}

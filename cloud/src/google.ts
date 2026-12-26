// A Google service account's access token: the account signs an RS256 JWT, Google's token endpoint trades it for an
// access token, kept in memory until a few minutes before it ends. Used by FCM (fcm.ts) and the traces and logs sent
// to Google Cloud (tracing.ts).
import { importPKCS8, SignJWT } from "jose";

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const TOKEN_URI = "https://oauth2.googleapis.com/token";
const DEFAULT_TTL_S = 3600;

type CacheEntry = { token: Promise<string | null>; until: number };

/** Each account's access token for a scope, keyed by client_email, scope, token_uri, and private_key. */
const cached = new Map<string, CacheEntry>();

const cacheKey = (account: ServiceAccount, scope: string): string =>
  `${account.client_email}\0${scope}\0${account.token_uri ?? TOKEN_URI}\0${account.private_key}`;

function cacheTtlSeconds(rawExpiresIn: unknown): number | null {
  if (rawExpiresIn === undefined) return DEFAULT_TTL_S - 300;
  if (typeof rawExpiresIn !== "number" || !Number.isFinite(rawExpiresIn)) return 0;
  if (rawExpiresIn <= 0) return null;
  return rawExpiresIn > 600 ? Math.floor(rawExpiresIn) - 300 : Math.floor(rawExpiresIn / 2);
}

/** The service account in `json`, or null when it is not one. */
export function serviceAccount(json: string | undefined): ServiceAccount | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as Partial<ServiceAccount>;
    if (typeof value.project_id !== "string" || typeof value.client_email !== "string" || typeof value.private_key !== "string") return null;
    return value as ServiceAccount;
  } catch {
    return null;
  }
}

/** The access token for `scope`, asked for once however many calls want it at the same time; null when Google refused. */
export function accessToken(account: ServiceAccount, scope: string): Promise<string | null> {
  const key = cacheKey(account, scope);
  const now = Math.floor(Date.now() / 1000);
  const kept = cached.get(key);
  if (kept && kept.until > now) return kept.token;
  const entry: CacheEntry = { token: Promise.resolve(null), until: now + 60 };
  const token = newToken(account, scope, now).then(
    (result) => {
      if (!result) {
        if (cached.get(key) === entry) cached.delete(key);
        return null;
      }
      if (cached.get(key) === entry) {
        if (result.ttl > 0) entry.until = now + result.ttl;
        else cached.delete(key);
      }
      return result.accessToken;
    },
    (error) => {
      console.warn(`google token: ${error}`);
      if (cached.get(key) === entry) cached.delete(key);
      return null;
    },
  );
  entry.token = token;
  cached.set(key, entry);
  return token;
}

/** Forget the account's token for `scope` (Google answered 401 with it). When `ifToken` is given, only evict if it is still the cached promise. */
export function dropToken(account: ServiceAccount, scope: string, ifToken?: Promise<string | null>): void {
  const key = cacheKey(account, scope);
  if (ifToken !== undefined && cached.get(key)?.token !== ifToken) return;
  cached.delete(key);
}

async function newToken(account: ServiceAccount, scope: string, now: number): Promise<{ accessToken: string; ttl: number } | null> {
  const audience = account.token_uri ?? TOKEN_URI;
  const assertion = await new SignJWT({ scope })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(account.client_email)
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(await importPKCS8(account.private_key, "RS256"));
  const response = await fetch(audience, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  if (!response.ok || typeof body?.access_token !== "string" || body.access_token.length === 0) {
    console.warn(`google token: ${response.status}`);
    return null;
  }
  const ttl = cacheTtlSeconds(body.expires_in);
  if (ttl === null) {
    console.warn("google token: non-positive expires_in");
    return null;
  }
  return { accessToken: body.access_token, ttl };
}

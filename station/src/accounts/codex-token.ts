// Short-lived Codex access token minting for `POST /profiles/:id/codex-token`.
// SECURITY: `refresh_token` and `id_token` MUST NEVER leave the station; returned payloads carry
// strictly `{ access_token, account_id, email, sub, expires_at_ms }`.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { codexAuthFile, linkCodexAuthSoon, type Env } from "../agents/machine-logins.ts";
import { readOnly, type Viewer } from "../mesh/credential.ts";
import { accessKind } from "../agents/profiles.ts";
import { allowedIn, type Profile } from "../sessions/config.ts";
import { writePrivateSoon } from "../ops/files.ts";

function isBorrowedProfile(p: Profile): boolean {
  const sh = (p as { share?: unknown }).share;
  return sh !== null && typeof sh === "object" && (sh as { borrowed?: unknown }).borrowed === true;
}

export const CODEX_TOKEN_MIN_LEFT_MS = 300_000;
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

export type CodexTokenPayload = {
  access_token: string;
  account_id: string;
  email: string;
  sub: string;
  expires_at_ms: number;
};

export type CodexTokenRefusal = { ok: false; status: 400 | 401 | 403 | 404 | 409 | 503; message: string };
export type CodexTokenSuccess = { ok: true; status: 200; body: CodexTokenPayload };
export type CodexTokenResult = CodexTokenSuccess | CodexTokenRefusal;

export type CodexTokenDeps = {
  env: Env;
  now: () => number;
  fetchImpl?: typeof fetch;
  tokenUrl?: string;
  codexRenewRunning?: (profileId: string) => Promise<boolean>;
  lendCodex?: (profile: Profile, rejected: boolean) => Promise<number>;
};

function decodeJwtClaims(token: unknown): Record<string, any> | null {
  if (typeof token !== "string" || token === "") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part.replace(/=+$/, ""), "base64url").toString("utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function claimEmail(claims: Record<string, any> | null): string {
  if (!claims) return "";
  if (typeof claims.email === "string" && claims.email !== "") return claims.email;
  const nested = claims["https://api.openai.com/profile"]?.email;
  return typeof nested === "string" ? nested : "";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function codexTokenFromAuth(auth: any): { payload: CodexTokenPayload; hasRefresh: boolean } {
  const toks = auth?.tokens;
  const access_token = str(toks?.access_token);
  const account_id = str(toks?.account_id);
  const id_token = str(toks?.id_token);
  const refresh_token = str(toks?.refresh_token);
  const idClaims = decodeJwtClaims(id_token);
  const accClaims = decodeJwtClaims(access_token);
  const expRaw = accClaims?.exp;
  const expires_at_ms = typeof expRaw === "number" && Number.isFinite(expRaw) && expRaw > 0 ? Math.trunc(expRaw * 1000) : 0;
  const email = claimEmail(idClaims) || claimEmail(accClaims);
  const sub = str(accClaims?.sub) || str(idClaims?.sub);
  // Explicit whitelist only: NEVER copy refresh_token, id_token, or raw auth.json.
  return {
    payload: { access_token, account_id, email, sub, expires_at_ms },
    hasRefresh: refresh_token !== "",
  };
}

export function codexTokenFresh(payload: CodexTokenPayload, nowMs: number): boolean {
  return payload.access_token !== "" && (payload.expires_at_ms === 0 || payload.expires_at_ms - nowMs >= CODEX_TOKEN_MIN_LEFT_MS);
}

export function codexTokenUnexpired(payload: CodexTokenPayload, nowMs: number): boolean {
  return payload.access_token !== "" && (payload.expires_at_ms === 0 || payload.expires_at_ms > nowMs);
}

function isAuthOverError(msg: string): boolean {
  const low = msg.toLowerCase();
  return [
    "401",
    "invalid_grant",
    "refresh_token_reused",
    "refresh_token_expired",
    "refresh_token_invalidated",
    "token_revoked",
    "invalidated oauth token",
    "expired",
    "not signed in",
    "no refresh token",
    "revoked",
  ].some((p) => low.includes(p));
}

function profileAllowedForCodexToken(profile: Profile, ws: string | null, homeWs: string | null): boolean {
  if (!allowedIn(profile, ws, homeWs)) return false;
  if (ws !== null && ws !== "" && ws !== homeWs && !isBorrowedProfile(profile)) {
    const listed = (profile as { workspaces?: unknown }).workspaces;
    if (Array.isArray(listed)) return listed.includes(ws);
  }
  return true;
}

/// Fail-closed admission check matching Pion `codex_token_admit`.
/// Allows console-managed and pool Codex subscriptions (use is allowed even when edits are blocked).
export function codexTokenAdmit(
  profile: Profile | undefined,
  id: string,
  viewer: Pick<Viewer, "role" | "workspace">,
  homeWs: string | null,
): CodexTokenRefusal | null {
  if (readOnly(viewer)) {
    return { ok: false, status: 403, message: "read-only members cannot mint Codex access tokens" };
  }
  if (!profile) {
    return { ok: false, status: 404, message: `unknown profile ${id}` };
  }
  if (profile.runtime !== "codex" || accessKind(profile) !== "subscription") {
    return { ok: false, status: 400, message: "codex-token requires a Codex subscription profile" };
  }
  if (profile.enabled === false) {
    return { ok: false, status: 409, message: `profile ${profile.name || id} is disabled` };
  }
  if (!profileAllowedForCodexToken(profile, viewer.workspace || null, homeWs)) {
    return { ok: false, status: 403, message: "profile is not allowed in this workspace" };
  }
  return null;
}

async function readAuthJson(file: string): Promise<any | null> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

function answerOrAuthError(parsed: { payload: CodexTokenPayload } | null, nowMs: number): CodexTokenSuccess | { ok: false; status: 401; message: string } {
  if (parsed && codexTokenUnexpired(parsed.payload, nowMs)) {
    return { ok: true, status: 200, body: parsed.payload };
  }
  return { ok: false, status: 401, message: "Codex access token is missing or expired; sign in again" };
}

export async function mintCodexToken(
  profile: Profile,
  forceRefresh: boolean,
  deps: CodexTokenDeps,
): Promise<CodexTokenResult> {
  const isBorrowed = isBorrowedProfile(profile);
  const authFile = isBorrowed
    ? join(profile.home, "auth.json")
    : profile.machine === true
      ? codexAuthFile(deps.env)
      : join(profile.home, "auth.json");

  if (isBorrowed) {
    if (!forceRefresh) {
      const existing = await readAuthJson(authFile);
      const parsed = existing ? codexTokenFromAuth(existing) : null;
      if (parsed && codexTokenFresh(parsed.payload, deps.now())) {
        return { ok: true, status: 200, body: parsed.payload };
      }
    }
    if (!deps.lendCodex) {
      return { ok: false, status: 503, message: "sharing is unavailable; cannot refresh borrowed Codex login" };
    }
    try {
      await deps.lendCodex(profile, forceRefresh);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, status: isAuthOverError(msg) ? 401 : 503, message: msg || "host could not lend Codex token" };
    }
    const fresh = await readAuthJson(authFile);
    return answerOrAuthError(fresh ? codexTokenFromAuth(fresh) : null, deps.now());
  }

  // Local / machine profile
  if (profile.machine === true && profile.home) {
    await linkCodexAuthSoon(profile.home, deps.env).catch(() => {});
  }
  const initial = await readAuthJson(authFile);
  const initialParsed = initial ? codexTokenFromAuth(initial) : null;
  if (initialParsed && !forceRefresh && codexTokenFresh(initialParsed.payload, deps.now())) {
    return { ok: true, status: 200, body: initialParsed.payload };
  }
  if (!initial || (!initialParsed?.payload.access_token && !initialParsed?.hasRefresh)) {
    return { ok: false, status: 401, message: "Codex account is not signed in" };
  }

  // Single-writer discipline: if a Codex app-server is running on this profile, ask it to renew instead of racing.
  if (deps.codexRenewRunning) {
    let renewed = false;
    try {
      renewed = await deps.codexRenewRunning(profile.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, status: isAuthOverError(msg) ? 401 : 503, message: msg || "running Codex app-server failed to renew token" };
    }
    if (renewed) {
      const after = await readAuthJson(authFile);
      return answerOrAuthError(after ? codexTokenFromAuth(after) : null, deps.now());
    }
  }

  const refresh = initial?.tokens?.refresh_token;
  if (typeof refresh !== "string" || refresh === "") {
    return answerOrAuthError(initialParsed, deps.now());
  }

  const doFetch = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(deps.tokenUrl ?? CODEX_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: CODEX_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refresh,
        scope: "openid profile email",
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, status: 503, message: msg || "Codex token refresh failed" };
  }

  if (response.status === 400 || response.status === 401 || response.status === 403) {
    return { ok: false, status: 401, message: `Codex token renewal was refused (${response.status})` };
  }
  if (!response.ok) {
    return { ok: false, status: 503, message: `Codex token endpoint answered ${response.status}` };
  }

  let got: any;
  try {
    got = await response.json();
  } catch {
    return { ok: false, status: 503, message: "Codex token endpoint returned invalid JSON" };
  }

  const next = structuredClone(initial);
  next.tokens = { ...next.tokens };
  for (const k of ["id_token", "access_token", "refresh_token"]) {
    if (typeof got?.[k] === "string" && got[k] !== "") next.tokens[k] = got[k];
  }
  next.last_refresh = new Date(deps.now()).toISOString();
  await writePrivateSoon(authFile, JSON.stringify(next, null, 2));
  return answerOrAuthError(codexTokenFromAuth(next), deps.now());
}

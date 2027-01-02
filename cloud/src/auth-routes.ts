// Signing in on the API Worker, shared by every Worker that runs these routes (index.ts, and a downstream cloud's entry):
// an app's device sign-in, and the providers' callbacks, the code exchange and the review accounts' password. Nothing
// here holds state; each route reads only the bindings it names and reaches the sign-in attempts through `LOGINS`'s
// calls alone, the rate of sign-ins through the `consumeRate` it is given. Each answers null for a request not its own.
import { appleConfigured } from "./apple";
import { bearerToken, denied, readJson, readText, reply, validSecret, verifyToken } from "./auth";
import { lookupIdentityClient } from "./grants";
import { passwordSignIn } from "./password";
import type { EnvBase } from "./env";

/** The calls of a sign-in attempt (login.ts `LoginAttempt`) these routes make. */
export interface LoginRouteCalls {
  startDevice(id: string, challenge: string, name: string, origin?: string, identity?: { clientId: string; nonce: string }, handover?: boolean): Promise<Response>;
  pollDevice(verifier: string): Promise<Response>;
  cancelDevice(verifier: string): Promise<Response>;
  approveDevice(challenge: string, token: string, sub: string): Promise<Response>;
  revokeApproval(challenge: string, token: string, sub: string): Promise<Response>;
  callback(id: string, request: Request, provider?: "afk"): Promise<Response>;
  applePosted(id: string, form: { code: string | null; error: boolean; user: string | null }, origin?: string): Promise<Response>;
  appleCallback(id: string, request: Request): Promise<Response>;
  exchange(secret: string, verifier: string, redirectUri: string): Promise<Response>;
}

/** The sign-in attempts by name, with just the calls these routes make. */
export type LoginRoutes = { LOGINS: { getByName(name: string): LoginRouteCalls } };

/** Whether one more sign-in may be tried now from where `request` came (login-limiter.ts `consumeLoginRate`). */
export type ConsumeLoginRate = (request: Request) => Promise<boolean>;

/**
 * An app's sign-in through the browser (`/v1/auth/device`, its `/token` and `/cancel`), and a device let in by another
 * app of the person's with that app's own session (`/v1/auth/device/approve`, `/approve/revoke`: login.ts
 * `approveDevice`). The two may be on different origins of this cloud (guests.ts): the attempt keeps the one it began on.
 */
export async function handleDeviceLoginRoutes(
  request: Request,
  env: Pick<EnvBase, "AUTH_SIGNING_KEY" | "PUBLIC_ORIGIN" | "PUBLIC_ORIGIN_ALIASES" | "GUESTS"> & LoginRoutes,
  path: string,
  consumeLoginRate: ConsumeLoginRate,
): Promise<Response | null> {
  if ((path === "/v1/auth/device" || path === "/v1/auth/device/token" || path === "/v1/auth/device/cancel") && request.method === "POST") {
    try {
      const body = await readJson(request);
      if (!validSecret(body.id)) return reply({ error: "invalid_login" }, 400);
      if (path.endsWith("/token") || path.endsWith("/cancel")) {
        if (!validSecret(body.code_verifier)) return reply({ error: "invalid_grant" }, 401);
        return path.endsWith("/cancel") ? env.LOGINS.getByName(body.id).cancelDevice(body.code_verifier) : env.LOGINS.getByName(body.id).pollDevice(body.code_verifier);
      }
      if (!validSecret(body.code_challenge) || typeof body.name !== "string") return reply({ error: "invalid_login" }, 400);
      let identity: { clientId: string; nonce: string } | undefined;
      if (body.client_id !== undefined || body.nonce !== undefined) {
        const client = lookupIdentityClient(body.client_id);
        if (!client || !validSecret(body.nonce)) return reply({ error: "invalid_login" }, 400);
        identity = { clientId: client.id, nonce: body.nonce };
      }
      if (body.handover !== undefined && typeof body.handover !== "boolean") return reply({ error: "invalid_login" }, 400);
      if (!(await consumeLoginRate(request))) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
      return env.LOGINS.getByName(body.id).startDevice(body.id, body.code_challenge, body.name, env.PUBLIC_ORIGIN, identity, body.handover === true);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
  }
  if ((path === "/v1/auth/device/approve" || path === "/v1/auth/device/approve/revoke") && request.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
    if (!validSecret(body.id) || !validSecret(body.code_challenge)) return reply({ error: "invalid_login" }, 400);
    if (!(await consumeLoginRate(request))) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
    const token = bearerToken(request);
    const claims = token ? await verifyToken(env, token, "refresh") : null;
    if (!token || !claims) return denied();
    const login = env.LOGINS.getByName(body.id);
    return path.endsWith("/revoke") ? login.revokeApproval(body.code_challenge, token, claims.sub) : login.approveDevice(body.code_challenge, token, claims.sub);
  }
  return null;
}

/**
 * The providers calling back (Google's and AFK's, Apple's posted form and its GET), an app exchanging its sign-in's
 * code for credentials (`/v1/auth/token`), and the review accounts' password (`/v1/auth/password`, password.ts).
 */
export async function handlePublicAuthRoutes(
  request: Request,
  env: Pick<EnvBase, "PUBLIC_ORIGIN" | "APPLE_CLIENT_ID" | "APPLE_TEAM_ID" | "APPLE_KEY_ID" | "APPLE_PRIVATE_KEY" | "REVIEW_ACCOUNTS" | "ACCOUNTS"> & LoginRoutes,
  url: URL,
  path: string,
  consumeLoginRate: ConsumeLoginRate,
): Promise<Response | null> {
  if ((path === "/v1/auth/google/callback" || path === "/v1/auth/afk/callback") && request.method === "GET") {
    const state = url.searchParams.get("state");
    if (!validSecret(state)) return reply({ error: "invalid_login_state" }, 400);
    return env.LOGINS.getByName(state).callback(state, request, path === "/v1/auth/afk/callback" ? "afk" : undefined);
  }
  if (path === "/v1/auth/apple/callback" && request.method === "POST") {
    if (!appleConfigured(env)) return reply({ error: "apple_login_not_configured" }, 503);
    try {
      if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return reply({ error: "invalid_login_state" }, 400);
      const form = new URLSearchParams(await readText(request, 8192));
      const state = form.get("state");
      if (!validSecret(state)) return reply({ error: "invalid_login_state" }, 400);
      return env.LOGINS.getByName(state).applePosted(state, { code: form.get("code"), error: form.has("error"), user: form.get("user") }, env.PUBLIC_ORIGIN);
    } catch {
      return reply({ error: "invalid_login_state" }, 400);
    }
  }
  if (path === "/v1/auth/apple/callback" && request.method === "GET") {
    if (!appleConfigured(env)) return reply({ error: "apple_login_not_configured" }, 503);
    const state = url.searchParams.get("state");
    if (!validSecret(state)) return reply({ error: "invalid_login_state" }, 400);
    return env.LOGINS.getByName(state).appleCallback(state, request);
  }
  if (path === "/v1/auth/token" && request.method === "POST") {
    try {
      const body = await readJson(request);
      if (typeof body.code !== "string") return denied();
      const [id, secret, extra] = body.code.split(".");
      if (!validSecret(id) || !validSecret(secret) || extra !== undefined || !validSecret(body.code_verifier) || typeof body.redirect_uri !== "string") return denied();
      return env.LOGINS.getByName(id).exchange(secret, body.code_verifier, body.redirect_uri);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
  }
  if (path === "/v1/auth/password" && request.method === "POST") return passwordSignIn(env, request, consumeLoginRate);
  return null;
}

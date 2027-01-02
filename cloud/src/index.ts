// still.fail cloud's open-source API (the Worker stillfail-cloud): accounts and sign-in, workspaces and their stations,
// basic relay registration, and installing a station. It answers only the paths routed to it (wrangler.jsonc) on
// PUBLIC_ORIGIN's hosts; the web apps are static Workers of their own on those hosts' Custom Domains (routes take
// precedence over them), and the relay is a Worker of its own (relay-worker.ts), so deploying this one drops no relay
// connection and serves no page. Each host has an old name too (ember.3720.org: PUBLIC_ORIGIN_ALIASES, compat.ts),
// answered the same; links, and signing in with Google, use the new ones.
import { DurableObject } from "cloudflare:workers";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import rulesWasm from "../../pion/rules/js/rules.wasm";
import { initWasm } from "../../shared/rules-runtime.ts";
import { verifyMlDsa87With } from "../../shared/lock.ts";

initWasm(rulesWasm);

// Cloudflare workerd's `node:crypto` does not implement OpenSSL 3.5 ML-DSA-87 SPKI; register audited `@noble/post-quantum`
// once at the Worker entrypoint (keeping `cloud/src/{lock,personal-lock}.ts` free of cloud-only npm deps for station tests).
verifyMlDsa87With((publicKey, signature, message) => {
  try {
    return ml_dsa87.verify(signature, message, publicKey);
  } catch {
    return false;
  }
});
import { requestLang, setCloud, tr } from "./i18n.ts";
import { lookupIdentityClient } from "./grants.ts";
import { cachedRelease, serveRelease } from "./releases.ts";
import { assetLinks, onLongOrigin, serveInstallOrRelease, toPublic } from "./worker-routes.ts";
import { afkConfigured } from "./afk";
import { appleConfigured } from "./apple";
import { authConfigured, bearerToken, clock, denied, digest, nowSeconds, readJson, readText, reply, validId, validSecret, verifyToken, providerConfigured } from "./auth";
import { devicePage, googleStart, consumeLoginRate, signedInPage } from "./login";
import { CHECK_ICON, escape, identityPage } from "./page";
import { mailConfigured } from "./mail";
import { privacyPage } from "./privacy";
import { passwordAccounts, passwordSignIn } from "./password";
import { adminOrigins, betaOrigin, errorMessage, header, onceMore, publicOrigins } from "./compat";
import { asOrigin, forward, guestOrigins, served } from "./guests";
import { reachedAt } from "./changelog";
import { isMoveCall, moveApi, moving } from "./move";
import { asProductOf } from "./here";
import { strictTransport } from "./hsts";
import type { Env } from "./env";
import { api, directory, relayAdmin, notBeta, notBetaReply } from "./api";
export { Account } from "./account";
export { CoreDirectory, Directory } from "./directory";
export { LoginAttempt, LoginLimiter } from "./login";
export { Pairing } from "./pairing";
export { ServiceStatus } from "./status";
export { Station } from "./station";
// Zero-binding, zero-logic compatibility shells kept solely so in-place upgrades of older public Workers
// do not fail with Cloudflare error 10064. Not bound in wrangler.jsonc, not created on fresh installs, and no deleted_classes.
export class TelemetryLimiter extends DurableObject<Env> {}
export class RelayLoad extends DurableObject<Env> {}
import { checkServices, stageNative } from "./status";
import { checkModels } from "./models";
import { CLASSIC_SWITCH_IDS } from "./types";

/** The minute of each hour the models' catalog is made afresh (`scheduled`). */
const MODELS_MINUTE = 7;

/** The sockets the cloud keeps (a device's events, a station's presence). */
const SOCKETS = new Set(["/v1/events", "/v1/stations/connect"]);
/** A socket's refusal's WARN line's fields, by the note of its span each is (api.ts). */
const WHY_REFUSED = { reason: "stillfail.ws.reason", skewSec: "stillfail.ws.skew_sec", station: "stillfail.station", version: "stillfail.version" } as const;

const notFound = () => new Response("Not found", { status: 404 });

export function createCloudWorker() {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      return strictTransport(request, await reach(request, env, ctx));
    },
    async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
      return scheduled(controller, env, ctx);
    },
  } satisfies ExportedHandler<Env>;
}

export default createCloudWorker();

/** The API's answer to `request` before HSTS (`fetch`). */
async function reach(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  setCloud(env.PUBLIC_ORIGIN);
  request = onLongOrigin(request, env);
  // (before anything is forwarded: each cloud answers its own hosts, with the page of its own deploy)
  const privacy = privacyPage(request);
  if (privacy) return privacy;
  // A cloud that moved into another (guests.ts): what reaches it goes there, but for its releases, which stay here.
  if (env.FORWARD_TO && !new URL(request.url).pathname.startsWith("/releases/")) return forward(request, env);
  // A request a guest forwarded is answered as made on its origin, as its product (guests.ts); this Worker's own
  // zone is still the one it reached (changelog.ts popChangelogKey).
  const zone = new URL(request.url).origin;
  request = served(request, env);
  reachedAt(request, zone);
  const origin = new URL(request.url).origin;
  env = asOrigin(env, origin);
  return asProductOf(env.PUBLIC_ORIGIN === origin || betaOrigin(env) === origin ? origin : env.PUBLIC_ORIGIN, () => answer(request, env, ctx));
}

async function answer(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const path = new URL(request.url).pathname;
  try {
    return await handle(request, env, ctx);
  } catch (error) {
    console.error(`${request.method} ${path}: ${errorMessage(error)}`);
    throw error;
  }
}

async function runCron<T>(task: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    console.error(`cron ${task}: ${errorMessage(error)}`);
    return fallback;
  }
}

async function scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  if (env.FORWARD_TO) return;
  const minute = Math.floor(controller.scheduledTime / 60_000);
  const full = !env.RELAY_URL && env.RELAY_BUDGET
    ? await runCron("relayStanding", [] as string[], async () => {
        const standing = await env.RELAY_BUDGET!.getByName("primary").standing();
        const over: string[] = [];
        if (standing.bytes >= standing.limitBytes) over.push("bytes");
        if (standing.frames >= standing.limitFrames) over.push("frames");
        return over;
      })
    : [];
  ctx.waitUntil(runCron("checkServices", undefined, () => checkServices(env, full)));
  if (minute % 60 === MODELS_MINUTE) ctx.waitUntil(runCron("checkModels", undefined, () => checkModels(env)));
}

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/healthz" && request.method === "GET") {
    // The Worker's name, which it keeps (Cloudflare knows it by it).
    return Response.json({ service: "stillfail-cloud", google_login: authConfigured(env), afk_login: authConfigured(env) && afkConfigured(env), apple_login: authConfigured(env) && appleConfigured(env) });
  }
  const onPublic = publicOrigins(env).includes(url.origin);
  const onBeta = url.origin === betaOrigin(env);
  const onAdmin = adminOrigins(env).includes(url.origin);
  if (onPublic && path.startsWith("/releases/ci-natives")) {
    if (path === "/releases/ci-natives" && (request.method === "POST" || (request.method === "PUT" && !env.RELEASES_UPSTREAM))) {
      return stageNative(request, env);
    }
    const receipt = /^\/releases\/ci-natives\/(\d{10}-[0-9a-f]{40}\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(path);
    if (receipt && request.method === "GET") {
      if (!env.RELEASES_UPSTREAM || env.CI_NATIVE_R2_ACCOUNT_ID) {
        const file = `staged/ci-natives/${receipt[1]}`;
        return cachedRelease(
          request,
          ctx,
          file,
          () => serveRelease(request, env.RELEASES, file, "application/octet-stream", "public, max-age=604800, immutable"),
          async () => null,
          { immutable: true, revalidate: false },
        );
      }
    }
    return notFound();
  }
  const installed = await serveInstallOrRelease(request, env, ctx, { onPublic, onBeta });
  if (installed) return installed;
  if (path.startsWith("/v1/")) {
    const adminAuthPath =
      path === "/v1/auth/methods" ||
      path === "/v1/auth/google/start" ||
      path === "/v1/auth/afk/start" ||
      path === "/v1/auth/apple/start";
    const adminTokenPath = path.startsWith("/v1/admin/relays/") || isMoveCall(path) || adminAuthPath;
    if (!onPublic && !onBeta && !(onAdmin && adminTokenPath)) return reply({ error: "invalid_origin" }, 421);
    // Moving into another cloud (move.ts): only the move's own calls and the icons it copies, the rest asked to wait.
    if (isMoveCall(path)) return moveApi(request, env, path);
    if (env.MOVING && !path.startsWith("/v1/icons/")) return moving();
    // The ways to sign in here, for a page that offers them before sending a browser to sign in (the org console):
    // nothing but whether each is set up, so any host the API answers may ask.
    if (path === "/v1/auth/methods" && request.method === "GET") {
      const enabled = authConfigured(env);
      return reply({
        afk: enabled && afkConfigured(env),
        afk_name: env.AFK_OIDC_NAME?.trim() || "AFK",
        google: enabled && providerConfigured(env),
        apple: enabled && appleConfigured(env),
        email: enabled && mailConfigured(env),
        password: enabled && passwordAccounts(env).length > 0,
      });
    }
    if (path.startsWith("/v1/auth/") && !authConfigured(env)) return reply({ error: "login_not_configured" }, 503);
    // Signing in, refreshing and signing out stay open to it, so a login completes and the page or app can be told.
    const ofBeta = onBeta || header(request, "channel") === "beta";
    if (ofBeta && !path.startsWith("/v1/auth/") && (await notBeta(request, env))) return notBetaReply(env, request);
  }
  // A browser signing in on an old host, or on the test channel's, goes on to the new one, which Google and Apple call back.
  if (url.origin !== env.PUBLIC_ORIGIN && request.method === "GET" && (path === "/v1/auth/google/start" || path === "/v1/auth/afk/start" || path === "/v1/auth/apple/start" || /^\/v1\/auth\/device\/[A-Za-z0-9_-]{43}$/.test(path))) return toPublic(env, url);
  if (path === "/v1/auth/google/start" && request.method === "GET") {
    return googleStart(env, request);
  }
  if (path === "/v1/auth/afk/start" && request.method === "GET") {
    if (!afkConfigured(env)) return reply({ error: "afk_login_not_configured" }, 503);
    return googleStart(env, request, "afk");
  }
  if (path === "/v1/auth/apple/start" && request.method === "GET") {
    if (!appleConfigured(env)) return reply({ error: "apple_login_not_configured" }, 503);
    return googleStart(env, request, "apple");
  }
  if (path === "/v1/auth/device/complete" && request.method === "GET") {
    const lang = requestLang(request);
    const client = lookupIdentityClient(url.searchParams.get("client"));
    if (client) {
      const title = tr(lang, "cloud.login.identity.completeTitle", { client: client.displayName });
      const body = tr(lang, "cloud.login.identity.completeBody", { client: `<strong>${escape(client.displayName)}</strong>` });
      return identityPage(
        lang,
        title,
        `<div class="state-icon ok">${CHECK_ICON}</div><h1>${escape(title)}</h1><p class="subtitle">${body}</p>`,
        { idpLabel: tr(lang, "cloud.login.identity.idp") },
      );
    }
    return devicePage(lang, tr(lang, "cloud.login.complete.title"), `<p>${tr(lang, "cloud.login.complete.body")}</p>`);
  }
  // Where an app's browser sign-in ends once the browser has come back to it (Invar's browser_login `done`): it is
  // signed in, the page can be closed; on Android, `app` its package, a link back to it should it not come forward.
  if (path === "/v1/auth/done" && request.method === "GET") return signedInPage(requestLang(request), url.searchParams.get("app"));
  // The sign-in page's forms and same-origin reload path (Google, or a code sent to an email: login.ts `choose`).
  const choice = /^\/v1\/auth\/login\/([A-Za-z0-9_-]{43})$/.exec(path);
  if (choice && (request.method === "GET" || request.method === "POST")) return env.LOGINS.getByName(choice[1]!).choose(choice[1]!, request);
  const device = /^\/v1\/auth\/device\/([A-Za-z0-9_-]{43})$/.exec(path);
  if (device && (request.method === "GET" || request.method === "POST")) {
    return env.LOGINS.getByName(device[1]).authorizeDevice(device[1], request);
  }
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
      if (!(await consumeLoginRate(env, request))) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
      return env.LOGINS.getByName(body.id).startDevice(body.id, body.code_challenge, body.name, env.PUBLIC_ORIGIN, identity, body.handover === true);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
  }
  // A device let in by another app of the person's, with that app's own session (login.ts `approveDevice`). The two may
  // be on different origins of this cloud (guests.ts): the attempt keeps the one it began on.
  if ((path === "/v1/auth/device/approve" || path === "/v1/auth/device/approve/revoke") && request.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
    if (!validSecret(body.id) || !validSecret(body.code_challenge)) return reply({ error: "invalid_login" }, 400);
    if (!(await consumeLoginRate(env, request))) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
    const token = bearerToken(request);
    const claims = token ? await verifyToken(env, token, "refresh") : null;
    if (!token || !claims) return denied();
    const login = env.LOGINS.getByName(body.id);
    return path.endsWith("/revoke") ? login.revokeApproval(body.code_challenge, token, claims.sub) : login.approveDevice(body.code_challenge, token, claims.sub);
  }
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
  if (path === "/v1/auth/password" && request.method === "POST") return passwordSignIn(env, request, (asked) => consumeLoginRate(env, asked));
  if ((path === "/v1/auth/refresh" || path === "/v1/auth/logout") && request.method === "POST") {
    const token = bearerToken(request);
    const claims = token ? await verifyToken(env, token, "refresh") : null;
    if (!claims || !token) return path.endsWith("/refresh") ? denied() : denied();
    // Only a body that is not JSON is the caller's fault: the account's object failing is not answered as it.
    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
    // A refresh, and ending one session, are asked once more when the object moved or restarted: a refresh that rotated
    // before its answer was lost answers its retry with the same credentials (`session.retry`), and ending a session
    // ends it again. Ending all of them is not: a second ask finds its credential revoked and is refused.
    if (path.endsWith("/refresh")) {
      const requestId = body.request_id;
      if (!validId(requestId)) return reply({ error: "invalid_request" }, 400);
      return onceMore(() => env.ACCOUNTS.getByName(claims.sub).refresh(token, requestId));
    }
    if (typeof body.all !== "boolean") return reply({ error: "invalid_request" }, 400);
    if (!body.all) return onceMore(() => env.ACCOUNTS.getByName(claims.sub).logout(token, false));
    return env.ACCOUNTS.getByName(claims.sub).logout(token, true);
  }
  // The cloud's list of relays with ADMIN_TOKEN, for self-hosted scripts (api.ts relayAdmin).
  if (path.startsWith("/v1/admin/relays/") && request.method === "POST") {
    const supplied = bearerToken(request);
    if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 43 || !supplied || (await digest(supplied)) !== (await digest(env.ADMIN_TOKEN))) {
      console.warn("admin denied", path);
      return denied();
    }
    // (a list asked with no body)
    const body: Record<string, unknown> = await readJson(request).catch(() => ({}));
    return (await relayAdmin(env, "admin-token", path, request.method, body)) ?? notFound();
  }
  // The Android app opens an item's link (/o/…) itself: this says the domain is its (App Links).
  if (path === "/.well-known/assetlinks.json") {
    return new Response(JSON.stringify(assetLinks()), { headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" } });
  }
  const handled = await api(request, env, url, ctx);
  if (handled) return handled;
  if (path === "/v1/auth/session" || path === "/v1/auth/sessions" || /^\/v1\/auth\/sessions\/[^/]+$/.test(path)) {
    const token = bearerToken(request);
    const claims = token ? await verifyToken(env, token, "access") : null;
    if (!claims) return denied();
    return env.ACCOUNTS.getByName(claims.sub).fetch(request);
  }
  return notFound();
}

// still.fail cloud's API (the Worker stillfail-cloud): accounts and sign-in, workspaces and their stations, the operator's
// console API, and installing a station. It answers only the paths routed to it (wrangler.jsonc) on PUBLIC_ORIGIN's
// and ADMIN_ORIGIN's hosts; the web apps are static Workers of their own on those hosts' Custom Domains (routes take
// precedence over them), and the relay is a Worker of its own (relay-worker.ts), so deploying this one drops no relay
// connection and serves no page. Each host has an old name too (ember.3720.org, admin.ember.3720.org: the
// *_ORIGIN_ALIASES, compat.ts), answered the same; links, and signing in with Google, use the new ones.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import rulesWasm from "../../pion/rules/js/rules.wasm";
import { initWasm } from "../../shared/rules-runtime.ts";
import { verifyMlDsa87With } from "../../shared/lock.ts";
import { installScript, releaseType, sharedRelease, tuiInstallScript } from "./install.ts";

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
import { TUI_FEED } from "./install-tui.ts";
import { verifyTuiFeedResponse } from "./tui-feed-verify.ts";
import { windowsInstallScript } from "./install-windows.ts";
import { cloudProduct, isLang, requestLang, setCloud, tr } from "./i18n.ts";
import { lookupIdentityClient } from "./grants.ts";
import { cachedRelease, latestDownload, releaseEtag, serveRelease, unavailable, upstreamRelease } from "./releases.ts";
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
import { api, blockAccount, directory, relayAdmin, liveOf, notBetaReply, onTestChannel } from "./api";
export { Account } from "./account";
export { CoreDirectory, Directory } from "./directory";
export { LoginAttempt, LoginLimiter } from "./login";
export { Pairing } from "./pairing";
export { ServiceStatus } from "./status";
export { Station } from "./station";
import { checkServices, stageNative } from "./status";
import { checkModels } from "./models";
import { CLASSIC_SWITCH_IDS } from "./types";

/** The minute of each hour the models' catalog is made afresh (`scheduled`). */
const MODELS_MINUTE = 7;
/** The minute of each hour Classic mode adoption telemetry is reported (`scheduled`). */
const CLASSIC_ADOPTION_MINUTE = 17;

/**
 * How long a call nobody traced (no recorded traceparent), a socket's opening and a scheduled task take before they are
 * slow: a trace of its own then (`observe`, `runCron`), so the slow ones are found without tracing every call.
 */
const SLOW_HTTP_MS = 1_500;
const SLOW_WS_MS = 1_000;
const SLOW_CRON_MS = 10_000;

/** The sockets the cloud keeps (a device's events, a station's presence): their openings are watched (`observe`). */
const SOCKETS = new Set(["/v1/events", "/v1/stations/connect"]);
/** A socket's refusal's WARN line's fields, by the note of its span each is (api.ts). */
const WHY_REFUSED = { reason: "stillfail.ws.reason", skewSec: "stillfail.ws.skew_sec", station: "stillfail.station", version: "stillfail.version" } as const;

// The admin's console has a host of its own, ADMIN_ORIGIN: its /v1/ calls come here too — the calls its client core
// makes to sign in and stay signed in (the core talks to the page's origin), and the console's API; nothing else. A
// sign-in starts on PUBLIC_ORIGIN all the same: the login's cookie belongs to the host that starts it, and Google
// calls back to PUBLIC_ORIGIN, which then sends the browser on to the console's /auth/callback. Its core keeps its events
// socket there too (the console's lists read again when told: `admin`, `relays`), and a review account signs in with
// its password there as anywhere.
const CONSOLE_CALLS = new Set(["/v1/auth/methods", "/v1/auth/token", "/v1/auth/refresh", "/v1/auth/logout", "/v1/auth/password", "/v1/me", "/v1/events"]);

const notFound = () => new Response("Not found", { status: 404 });

// The test channel is for the accounts the admin let in (Directory `beta`): the web app on BETA_ORIGIN
// (app.youdid.wtf), with the API on its paths as on PUBLIC_ORIGIN, and the beta apps (fail.still.android.beta,
// fail.still.desktop.beta), whose core says `x-stillfail-channel: beta` on every call. Signing in works for anyone
// (on the test channel's host it starts on PUBLIC_ORIGIN, as from the console, and comes back to its /auth/callback);
// any other call carrying an account's token answers 403 not_beta for an account not let in (api.ts notBetaReply).

/**
 * Whether a call of the test channel comes from an account not let in: one with a valid token, not beta, as its
 * account's object says with whether the token's session is live (asked once: api.ts liveOf). A device's events socket
 * is its account's object's to refuse (api.ts).
 */
async function notBeta(request: Request, env: Env): Promise<boolean> {
  onTestChannel.add(request);
  const token = bearerToken(request);
  const claims = token ? await verifyToken(env, token, "access") : null;
  // No token, or not a valid one: the call answers as it would anywhere (401 for an account's call).
  if (!claims || new URL(request.url).pathname === "/v1/events") return false;
  return (await liveOf(request, env, claims)) === "not_beta";
}

/** The same request on PUBLIC_ORIGIN: where a browser's sign-in goes, so its cookie is on the host Google calls back. */
const toPublic = (env: Env, url: URL) => new Response(null, { status: 302, headers: { location: `${env.PUBLIC_ORIGIN}${url.pathname}${url.search}`, "cache-control": "no-store" } });

/** A request that came to the shorter host of one of this cloud's origins (SHORT_ORIGINS), as made on that origin. */
function onLongOrigin(request: Request, env: Env): Request {
  const url = new URL(request.url);
  const long = Object.entries(env.SHORT_ORIGINS ?? {}).find(([, short]) => short === url.origin)?.[0];
  return long ? new Request(`${long}${url.pathname}${url.search}`, request) : request;
}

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
  ctx.waitUntil(runCron("checkServices", undefined, () => checkServices(env, [])));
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
        return serveRelease(request, env.RELEASES, `staged/ci-natives/${receipt[1]}`, "application/octet-stream");
      }
    }
    return notFound();
  }
  // Installing a station: the installer, and the releases it gets; the apps' builds, for their updaters. The installer
  // gets the test channel's release with ?channel=beta (or STILLFAIL_CHANNEL=beta where it runs), and by default when
  // fetched from the test channel's host; either way the station joins PUBLIC_ORIGIN.
  if ((onPublic || onBeta) && (request.method === "GET" || request.method === "HEAD")) {
    const channel = url.searchParams.get("channel") === "beta" || (onBeta && url.searchParams.get("channel") !== "stable") ? "beta" : "stable";
    if (request.method === "GET") {
      if (path === "/install.sh") return new Response(installScript(env.PUBLIC_ORIGIN, channel, requestLang(request)), { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" } });
      // The two a person types (api.ts pairCommands): these ask for a code even where a station is already.
      const typed = /^\/(i|ps)(?:\/([\w-]+))?$/.exec(path);
      if (typed) {
        const lang = isLang(typed[2]) ? typed[2] : requestLang(request);
        const text = typed[1] === "i" ? installScript(env.PUBLIC_ORIGIN, channel, lang, true) : windowsInstallScript(env.PUBLIC_ORIGIN, channel, lang, true);
        return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      }
      if (path === "/install-tui.sh") return new Response(tuiInstallScript(env.PUBLIC_ORIGIN, channel, requestLang(request)), { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" } });
      if (path === "/install.ps1") return new Response(windowsInstallScript(env.PUBLIC_ORIGIN, channel, requestLang(request)), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    // The beta Android apps built from #1194 (4608) until #1263 ask their feed's beta twice (their feed android/beta,
    // to which a beta's core adds /beta): theirs is the beta feed, for them to update to a build that asks it right.
    const asked = /^\/releases\/(.+)$/.exec(path)?.[1];
    const release = asked === "android/beta/beta/latest.json" ? "android/beta/latest.json" : asked;
    const type = release ? releaseType(release) : null;
    if (release && type) {
      const isTuiFeed = TUI_FEED.test(release);
      let feedRequest = request;
      if (isTuiFeed && (request.headers.has("range") || request.method === "HEAD")) {
        const headers = new Headers(request.headers);
        headers.delete("range");
        feedRequest = new Request(request.url, { method: "GET", headers });
      }
      const loadRelease = async () => {
        let answer = await serveRelease(feedRequest, env.RELEASES, release, type);
        // (a cloud whose bucket holds its own apps' alone: the station's from still.fail's, install.ts sharedRelease)
        if (answer.status === 404 && env.RELEASES_UPSTREAM && sharedRelease(release)) {
          await answer.body?.cancel().catch(() => {});
          answer = await upstreamRelease(feedRequest, env.RELEASES_UPSTREAM, release);
        }
        return answer;
      };
      const etagNow = () => releaseEtag(env.RELEASES, env.RELEASES_UPSTREAM && sharedRelease(release) ? env.RELEASES_UPSTREAM : null, release);
      const answer = await cachedRelease(feedRequest, ctx, release, loadRelease, etagNow);
      if (!isTuiFeed) return answer;
      const verified = await verifyTuiFeedResponse(answer, env.STILLFAIL_RELEASE_KEYS);
      if (request.method === "HEAD") {
        await verified.body?.cancel().catch(() => {});
        return new Response(null, { status: verified.status, headers: verified.headers });
      }
      return verified;
    }
    // The apps' latest builds at links that stay (the site's download buttons; under /releases/, which cloud's routes send here).
    const app = /^\/releases\/latest\/(mac|android|win|mac-beta|android-beta|win-beta|android-mbui|mac-mbui|win-mbui|linux-mbui|linux-arm64-mbui|win-arm64|win-arm64-beta|win-arm64-mbui)$/.exec(path)?.[1];
    if (app) {
      const latest = await latestDownload(env.RELEASES, app);
      if (latest.kind === "unavailable") return unavailable(`latest/${app}`, latest.error);
      if (latest.kind === "missing" || !releaseType(latest.file)) return notFound();
      return new Response(null, { status: 302, headers: { location: `/releases/${latest.file}`, "cache-control": "no-store" } });
    }
  }
  if (path === "/v1/telemetry/traces" && request.method === "OPTIONS") {
    const reqOrigin = request.headers.get("origin");
    if (reqOrigin && guestOrigins(env).includes(reqOrigin)) {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": reqOrigin,
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, x-stillfail-channel",
          "access-control-max-age": "86400",
          vary: "Origin",
        },
      });
    }
  }
  if (path.startsWith("/v1/")) {
    const adminAuthPath =
      path === "/v1/auth/methods" ||
      path === "/v1/auth/google/start" ||
      path === "/v1/auth/afk/start" ||
      path === "/v1/auth/apple/start";
    const adminTokenPath = path.startsWith("/v1/admin/relays/") || path.startsWith("/v1/admin/accounts/") || isMoveCall(path) || adminAuthPath;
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
  if (url.origin !== env.PUBLIC_ORIGIN && request.method === "GET" && (path === "/v1/auth/google/start" || path === "/v1/auth/afk/start" || path === "/v1/auth/apple/start" || path === "/v1/auth/sso/callback" || /^\/v1\/auth\/sso\/org_[0-9A-HJKMNP-TV-Z]{26}\/login$/.test(path) || /^\/v1\/auth\/device\/[A-Za-z0-9_-]{43}$/.test(path))) return toPublic(env, url);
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
  if (path === "/v1/auth/password" && request.method === "POST") return passwordSignIn(env, request);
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
  const admin = /^\/v1\/admin\/accounts\/([A-Za-z0-9_-]{1,128})$/.exec(path);
  const deleteWorkspace = /^\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,64})\/delete$/.exec(path);
  const listWorkspaces = path === "/v1/admin/workspaces/list";
  if ((admin || deleteWorkspace || listWorkspaces) && request.method === "POST") {
    const supplied = bearerToken(request);
    if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 43 || !supplied || (await digest(supplied)) !== (await digest(env.ADMIN_TOKEN))) {
      console.warn("admin denied", path);
      return denied();
    }
    if (listWorkspaces) return notFound();
    if (deleteWorkspace) return notFound();
    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
    if (typeof body.blocked !== "boolean") return reply({ error: "invalid_request" }, 400);
    return blockAccount(env, admin![1]!, body.blocked as boolean);
  }
  // The cloud's list of relays with ADMIN_TOKEN, for scripts (api.ts relayAdmin; the console's own are adminApi's).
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

/**
 * Android App Links: the app, signed with this certificate, opens https://<its host>/o/… itself, on every host: its
 * manifest says which hosts it opens. Both still.fail and monoid clouds authorize all four release/beta packages so
 * links work seamlessly across brands during and after switching to monoid.
 */
const assetLinks = () => {
  const packages = cloudProduct().id === "stillfail" || cloudProduct().id === "monoid"
    ? ["fail.still.android", "fail.still.android.beta", "build.monoid.android", "build.monoid.android.beta"]
    : [`${cloudProduct().reverse}.android`, `${cloudProduct().reverse}.android.beta`];
  return packages.map((package_name) => ({
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name,
      sha256_cert_fingerprints: ["A0:1A:48:B5:E1:A6:D2:AB:FB:EA:34:57:B6:C7:1D:12:57:BC:42:97:93:BD:8B:3E:BE:F6:BE:8E:E1:55:B5:6A"],
    },
  }));
};


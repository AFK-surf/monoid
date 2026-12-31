import { stationCaps } from "./station-caps";
// The account-facing API: workspaces, members, invitations, stations and
// grants, each device's event socket and push registration; plus what
// stations do with their own key (enroll, hold their presence socket, send
// traces and notices). `api` returns null for paths it does not own. The
// admin's console has its own, `adminApi`, which only the console's host
// routes to (index.ts).
import { revokeAppleToken, unsealAppleToken } from "./apple";
import { bearerToken, clock, denied, digest, isSupportToken, limited, minuteLeft, readJson, readJsonSized, readText, reply, validSecret, verifyToken, nowSeconds, type Claims } from "./auth";
import { checkApiKeyRate, recordApiKeyFailure } from "./login";
import { betaOrigin, header, onceMore, publicOrigins, shownVersion, signedMessages } from "./compat";
import { guestOf, guests } from "./guests";
import { productOf } from "../../client/i18n/brand.ts";
import type { Live } from "./account";
import { DirectoryError, EVENTS_PROTOCOLS, ROLES, sockets, type AddedMail, type Directory, type Role } from "./directory";
import { PROVISION_KEY_PREFIX } from "./directory/stations";
import { openPairing, pairingMachine, validSlot } from "./pairing";
import { cleanEmoji, cleanName, fail } from "./directory/types";
import type { Env } from "./env";
import { isLang, requestLang, tr, type Lang } from "./i18n.ts";
import { mailConfigured, sendAdded } from "./mail";
import { IDENTITY_TOKEN_TYPE, grantKeys, lookupIdentityAudience, signCredential, signIdentityToken, signRelayToken, validKeyHex, verifyAnySignature, verifyKeySignature } from "./grants";
import { serveChangelog } from "./changelog";
import { serveModels } from "./models";
import { lockRequestPush, pushKey, registration, stationNotify } from "./push";
import { relays } from "./relays";
import { unavailable, Unavailable } from "./releases";
import { receiveIncidents, receiveReleased, serveStatus } from "./status";
import { ICON_URL_CHARS, keptIcon, serveIcon } from "./icons";
import { servePicture } from "./pictures";
function isAdmin(env: { ADMIN_EMAIL?: string }, email: string, sub?: string): boolean {
  return Boolean(env.ADMIN_EMAIL && !(sub?.startsWith("apple_") || sub?.startsWith("pw-")) && email.toLowerCase() === env.ADMIN_EMAIL.toLowerCase());
}

/** Directory errors travel over RPC as their code; this gives each its status. */
const STATUS: Record<string, number> = {
  workspace_not_found: 404, member_not_found: 404, request_not_found: 404, user_not_found: 404, station_not_found: 404, install_not_found: 404, invitation_not_found: 404, enrollment_not_found: 404, pairing_not_found: 404, pairing_busy: 503,
  forbidden: 403, invitation_for_other_email: 403, handover_disabled: 403, sso_required: 403,
  already_member: 409, invalid_name: 400, invalid_emoji: 400, invalid_icon: 400, invalid_role: 400, invalid_email: 400, invalid_relay: 400, invalid_relays: 400, invalid_way: 400, last_relay: 409,
  last_owner: 409, sole_owner: 409, locked_workspace: 409, not_before_owner: 409, rig_enrollment: 409, station_enrollment: 409, station_in_others: 409, last_station: 409, not_alone: 409, stations_changed: 409,
  too_many_workspaces: 429, too_many_invitations: 429, too_many_members: 429, too_many_stations: 429, too_many_rigs: 429,
  invite_code_required: 403, invite_code_invalid: 404, invite_code_used: 409, invite_code_expired: 410, owner_invitation_needs_email: 400,
  referral_invalid: 404, referral_self: 409, referral_already_claimed: 409, referral_cycle: 409, referral_ineligible: 403,
  invalid_note: 400, invalid_expiry: 400, invalid_limits: 400, invalid_days: 400, invalid_scopes: 400, too_many_keys: 409, key_not_found: 404,
  feedback_not_found: 404, unauthorized: 401, invalid_cursor: 400,
  invalid_signature: 401, wrong_relay_kind: 403, too_many_mesh_relays: 409, mesh_registry_capacity: 409, mesh_generation_exhausted: 409, mesh_relay_not_registered: 403, stale_mesh_address: 409, invalid_node: 400, mesh_relay_not_found: 404,
  invalid_target: 400, invalid_move_to: 400, too_many_relays: 429, relay_not_found: 404, invalid_token: 403, wrong_relay: 403, unknown_relay: 400, invalid_secret: 403, not_from_relay: 403, relay_move_forbidden: 403, relay_not_movable: 409, relay_now_required: 409, relay_taken: 409, relay_elsewhere: 409, relay_move_conflict: 409, invalid_request: 400,
  hub_not_configured: 404, hub_kick_cooldown: 503, credential_cooldown: 503, l4es_in_use: 409, l4es_not_connected: 409, l4es_not_enabled: 403, l4es_unreachable: 409, l4es_not_configured: 503, l4es_misconfigured: 503, l4es_platform_not_configured: 503, l4es_expired: 409, cloud_station_expired: 403, cloud_station_system_not_allowed: 403, cloud_station_size_not_allowed: 403, too_many_cloud_stations: 429, platform_force_delete_forbidden: 409, station_failed: 409, station_starting: 409, garden_not_started: 409, garden_not_connected: 409, garden_expired: 409, garden_upgrade_required: 409, garden_access_missing: 409, managed_not_found: 404, hub_not_enabled: 403, invalid_hub_url: 400, invalid_hub_mode: 400, invalid_transport_mode: 400, transport_mode_requires_org: 400, transport_mode_requires_hub: 409, rotation_in_progress: 409,
  invalid_lock_entries: 400, invalid_moved_return: 400, lock_exists: 409, lock_conflict: 409, lock_fork: 409, lock_does_not_follow: 409, lock_refused: 409, lock_role_required: 409, lock_member_required: 409, lock_station_required: 409, invalid_device: 400, invalid_kind: 400,
  active_subscription: 409, account_deleting: 409, already_subscribed: 409, checkout_in_progress: 409, billing_env_changed: 409, no_billing_customer: 404, billing_customer_conflict: 409, billing_not_configured: 503, invalid_return_url: 400, invalid_plan: 400, invalid_billing_env: 400,
  storage_not_available: 403, replica_not_configured: 503, replica_put_limit: 429, replica_storage_limit: 429, key_conflict: 409, fence_busy: 503,
};

/** A provisioning key as directory/stations.ts makes it: `sfpk_` and 32 bytes, base64url. */
const PROVISION_KEY = new RegExp(`^${PROVISION_KEY_PREFIX}[A-Za-z0-9_-]{43}$`);

/** still.fail's station image (.github/workflows/station-docker.yml). */
const DOCKER_IMAGE = "ghcr.io/afk-surf/stillfail-station";

/**
 * An enrollment with what to run for it. A machine without still.fail installs it and joins at once; one with it joins.
 * On the test channel the installer is the test channel's, which gets its release (index.ts): from its host, or, with
 * no such host, ?channel=beta. The installer speaks the language of whoever asked (`lang`: ?lang=, its own default,
 * Chinese, said by none), as curl and PowerShell send no Accept-Language of their own. The station joins PUBLIC_ORIGIN
 * either way, by the command its product's installer puts on the PATH (monoid's `monoid`, install.sh and install.ps1).
 */
export function withCommands<T extends { token: string }>(env: Env, made: T, ofBeta: boolean, lang: Lang): T & { install: string; installWindows: string; installDocker: string; command: string } {
  const beta = betaOrigin(env);
  const asked = new URLSearchParams([...(ofBeta && !beta ? [["channel", "beta"]] : []), ...(lang !== "zh" ? [["lang", lang]] : [])]).toString();
  const installer = (file: string) => `${ofBeta && beta ? beta : env.PUBLIC_ORIGIN}/${file}${asked ? `?${asked}` : ""}`;
  // Quoted when it asks: zsh (macOS's shell) takes an unquoted ? for a file name to match, and stops; PowerShell takes
  // an unquoted & for its call operator.
  const quoted = (file: string) => (asked ? `'${installer(file)}'` : installer(file));
  const installDocker = dockerCommand(env, ofBeta, lang, made.token);
  return { ...made, install: `curl -fsSL ${quoted("install.sh")} | sh -s -- ${made.token}`, installWindows: `& ([scriptblock]::Create((irm ${quoted("install.ps1")}))) ${made.token}`, installDocker, command: `${productOf(env.PUBLIC_ORIGIN).id} station enroll ${env.PUBLIC_ORIGIN} ${made.token}` };
}

/**
 * still.fail's station container (station/docker): its entrypoint runs the installer of the cloud it is told, on the
 * channel and in the language it is told, with the same arguments after the image. The volume is named for the product
 * (monoid's `monoid`), so both products' containers on one machine keep their own homes; inside, the image's home and its
 * STILLFAIL_* stay as they are.
 */
function dockerCommand(env: Env, ofBeta: boolean, lang: Lang, given: string, host?: string): string {
  const told = [`-e STILLFAIL_ORIGIN=${env.PUBLIC_ORIGIN}`, ...(ofBeta ? ["-e STILLFAIL_CHANNEL=beta"] : []), ...(lang !== "zh" ? [`-e STILLFAIL_LANG=${lang}`] : [])];
  return ["docker run -d --restart unless-stopped", ...(host ? [`-h ${host}`] : []), `-v ${productOf(env.PUBLIC_ORIGIN).id}:/home/stillfail`, ...told, DOCKER_IMAGE, given].join(" ");
}

/**
 * What to run for a station added by a code (`{code}`, where the app puts it), nothing more asked for on the machine. As
 * short as can be typed safely: the site's host where the cloud has one in front (SHORT_ORIGINS),
 * https said (without it curl and PowerShell begin over http), the language in the path (a `?` would need quotes).
 */
export function pairCommands(env: Env, ofBeta: boolean, lang: Lang) {
  const beta = betaOrigin(env);
  const origin = ofBeta && beta ? beta : env.PUBLIC_ORIGIN;
  const at = (file: string) => {
    const url = `${env.SHORT_ORIGINS?.[origin] ?? origin}/${file}${lang === "zh" ? "" : `/${lang}`}`;
    return ofBeta && !beta ? `'${url}?channel=beta'` : url;
  };
  return {
    install: `curl ${at("i")} | sh -s {code}`,
    installWindows: `$c='{code}'; irm ${at("ps")} | iex`,
    // (a container's own name is a hash: the station would be called that)
    installDocker: dockerCommand(env, ofBeta, lang, "{code}", "docker"),
  };
}

/** The language an enrollment's commands are in: the body's `lang` (as an app says its own, mailAdded's), else the request's. */
export function enrollLang(input: { lang?: unknown } | null | undefined, request: Request): Lang {
  const said = input?.lang;
  return isLang(said) ? said : requestLang(request);
}

/**
 * Those `addMembers` added told so by mail (mail.ts `sendAdded`), in the language of the app that added them (the
 * receiver's is not known): the emails that could not be sent, which the app says and the Directory keeps waiting so
 * adding them again tries again. Nothing is sent by a cloud with no mail (a local one): none is said unsent then.
 */
export async function mailAdded(env: Env, lang: Lang, workspace: string, mail: AddedMail): Promise<string[]> {
  if (!mailConfigured(env) || mail.to.length === 0) return [];
  const sent = await Promise.allSettled(mail.to.map((m) => sendAdded(env, lang, m.email, m.joined, mail.inviter, mail.workspace)));
  const failed = mail.to.filter((_, i) => sent[i]!.status === "rejected").map((m) => m.email);
  for (const s of sent) if (s.status === "rejected") console.warn(`an added member's mail not sent: ${(s.reason as { code?: string })?.code ?? s.reason}`);
  const ok = mail.to.filter((_, i) => sent[i]!.status === "fulfilled").map((m) => m.email);
  try {
    // Never blindly retry failed-mail write-backs via onceMore: mailFailed keys on (workspace, email), so a
    // retried failure after a dropped reply could erase a newer successful send's daily rate-limit slot.
    if (failed.length === 0) await onceMore(() => env.DIRECTORY.getByName("primary").mailFailed(workspace, failed, ok));
    else await env.DIRECTORY.getByName("primary").mailFailed(workspace, failed, ok);
  } catch (error) {
    console.warn(`mailAdded: failed to record mail outcome for ${workspace}:`, error);
    // Do not promise resend in `unmailed` when the retry record was not confirmed stored.
    return [];
  }
  return failed;
}

/**
 * Wraps `env` for `lockRequestPush` so post-delivery Directory cleanup (`dropPush` / `pushApps`) cannot erase the
 * actual delivered push count (`sent` / `notified`).
 */
function lockPushEnv(env: Env): Env {
  const cleanupDir = {
    getByName(id: string) {
      return {
        dropPush: async (gone: Parameters<Directory["dropPush"]>[0]) => {
          try {
            await env.DIRECTORY.getByName(id).dropPush(gone);
          } catch (error) {
            console.warn(`lock request push dropPush: ${error}`);
          }
        },
        pushApps: async (updates: Parameters<Directory["pushApps"]>[0]) => {
          try {
            await env.DIRECTORY.getByName(id).pushApps(updates);
          } catch (error) {
            console.warn(`lock request push pushApps: ${error}`);
          }
        },
      };
    },
  };
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === "DIRECTORY") return cleanupDir;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Whether an error from a Directory call is an application refusal rather than a lost Durable Object/connection. */
const isDirectoryRefusal = (error: unknown): boolean =>
  error instanceof Unavailable || error instanceof DirectoryError || (error instanceof Error && errorStatus(error.message) !== undefined);

/** One idempotent call to the Directory, asked once more on a fresh stub when the object moved or restarted. */
export const readDirectory = <T>(env: Env, call: (dir: DurableObjectStub<Directory>) => Promise<T> | T): Promise<T> =>
  onceMore(async () => call(env.DIRECTORY.getByName("primary")), isDirectoryRefusal);

const readDirectoryUnion = <T>(env: Env, call: (dir: DurableObjectStub<Directory>) => unknown): Promise<T> =>
  onceMore(async () => (await call(env.DIRECTORY.getByName("primary"))) as T, isDirectoryRefusal);

function errorStatus(code: string): number | undefined {
  return Object.hasOwn(STATUS, code) ? STATUS[code] : undefined;
}

export async function directory<T>(run: () => Promise<T> | T, status = 200): Promise<Response> {
  try {
    const value = await run();
    if (value instanceof Response) return value;
    return reply(value ?? { ok: true }, status);
  } catch (error) {
    if (error instanceof Unavailable) return unavailable(error.file, error.cause);
    const code = error instanceof Error ? error.message : "";
    const mapped = errorStatus(code);
    if (mapped !== undefined) {
      const headers: HeadersInit = code === "credential_cooldown" ? { "retry-after": "1" } : {};
      return reply({ error: code }, mapped, headers);
    }
    throw error;
  }
}

/** Requests of the test channel (index.ts): its account's object says whether it is let in, as it says its session is live. */
export const onTestChannel = new WeakSet<Request>();
/** What a request's account's object said of its token, asked once a request (index.ts asks first on the test channel). */
const said = new WeakMap<Request, Promise<Live>>();
/**
 * The locks' routes (the workspace's lock, the person's own, the devices that came): each device reads a lock again
 * after every change to it, so they are counted on a minute of their own (account.ts `charge`, 360), not to use up the
 * account system's requests, nor the next change to a lock.
 */
const LOCK_ROUTE = /^\/v1\/(me\/personal-lock|workspaces\/[^/]+\/(lock(\/.*)?|devices))$/;
/**
 * A member's credential: a device asks one for each endpoint of each workspace's stations, so it is counted on a minute
 * of its own (account.ts `charge`, 360), not to use up the account system's requests, as `LOCK_ROUTE`.
 */
const CREDENTIAL_ROUTE = /^\/v1\/workspaces\/[^/]+\/credential$/;
export function liveOf(request: Request, env: Env, claims: Claims): Promise<Live> {
  let live = said.get(request);
  if (!live) {
    const pathname = new URL(request.url).pathname;
    const quota = request.method === "POST" && CREDENTIAL_ROUTE.test(pathname) ? "credential" : LOCK_ROUTE.test(pathname);
    const requestId = crypto.randomUUID();
    said.set(request, (live = onceMore<Live>(() => env.ACCOUNTS.getByName(claims.sub).live(claims, onTestChannel.has(request), quota, requestId))));
  }
  return live;
}

/**
 * The test channel is for the accounts the admin let in (Directory `beta`); any call carrying the token of an account
 * not let in answers 403 not_beta, which the page takes for "go to the stable one" and an app for "this account cannot
 * use the test build" (index.ts).
 */
export const notBetaReply = (env: Env, request: Request) => reply({ error: "not_beta", message: tr(requestLang(request), "cloud.beta.notLetIn"), stable: env.PUBLIC_ORIGIN }, 403);

/**
 * The account a token signs in, or the answer to give: signed out (401), or over its requests a minute (429, tried
 * again later; it was answered as signed out before, and the apps said 登录已失效 to someone signed in).
 */
export async function account(token: string | null, env: Env, request: Request): Promise<Claims | Response> {
  const claims = token ? await verifyToken(env, token, "access") : null;
  if (!claims) return denied();
  const live = await liveOf(request, env, claims);
  return live === true ? claims : live === "limited" ? limited(minuteLeft()) : live === "not_beta" ? notBetaReply(env, request) : denied();
}

const isUpgrade = (request: Request) => request.headers.get("upgrade")?.toLowerCase() === "websocket";

/** Why an events socket whose token verified was refused otherwise than for the test channel (403), by its status. */
const EVENTS_REFUSED: Record<number, string> = { 401: "session_denied", 429: "rate_limited" };

/** An events socket on the Directory (`DIRECTORY_SOCKETS=primary`): its session checked here, as any call's. */
async function primaryEvents(request: Request, env: Env, claims: Claims, protocol: string): Promise<Response> {
  const live = await liveOf(request, env, claims);
  if (live !== true) return live === "limited" ? limited(minuteLeft()) : live === "not_beta" ? notBetaReply(env, request) : denied();
  return onceMore(() => env.DIRECTORY.getByName("primary").fetch(new Request("https://directory/events", { headers: { upgrade: "websocket", "x-stillfail-sub": claims.sub, "x-stillfail-sid": claims.sid, "x-stillfail-protocol": protocol } })));
}

/**
 * The access token of an events socket, and the subprotocol the answer
 * selects. Browsers cannot set headers on a WebSocket, so it comes as a second
 * subprotocol, `stillfail-token.<token>`, next to `stillfail-events` (the one
 * the answer selects). A header, unlike a query string, stays out of URLs and so
 * out of request logs.
 */
export function socketToken(request: Request): { token: string; protocol: string } | null {
  const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
  const protocol = EVENTS_PROTOCOLS.find((p) => offered.includes(p));
  if (!protocol) return null;
  const match = offered.map((p) => /^stillfail-token\.([A-Za-z0-9._-]{1,4096})$/.exec(p)).find(Boolean);
  return match?.[1] ? { token: match[1], protocol } : null;
}

export async function body(request: Request, maximum?: number): Promise<Record<string, unknown>> {
  return (await bodySized(request, maximum)).data;
}

/** `body` with the bytes it came as, as received. */
async function bodySized(request: Request, maximum?: number): Promise<{ data: Record<string, unknown>; bytes: number }> {
  // Bodiless calls (GET, DELETE, a bare accept or decline) carry no JSON.
  if (request.method === "GET" || request.method === "DELETE" || !request.headers.get("content-type")) return { data: {}, bytes: 0 };
  return readJsonSized(request, maximum);
}

async function jsonBody(request: Request, maximum?: number): Promise<Record<string, unknown> | Response> {
  try {
    return await body(request, maximum);
  } catch (error) {
    return error instanceof Error && error.message === "body_too_large"
      ? reply({ error: "body_too_large" }, 413)
      : reply({ error: "invalid_request" }, 400);
  }
}

/** How large a change to a workspace or a station, or an account's own picture, may be: it can carry a picture put up
 * (icons.ts). */
const MARK_BODY = ICON_URL_CHARS + 8192;
/** Maximum JSON body size for lock chain writes (POST /v1/me/personal-lock and POST /v1/workspaces/:id/lock). */
const LOCK_BODY = 256 * 1024;
/** A person's own lock written whole in one write, its `MAX_ENTRIES` of entries at most (a `reconcile` of a long branch
 * never in parts: personal-lock.ts `tryReconcile`), within what the Account DO keeps under one key. */
const PERSONAL_LOCK_BODY = 2 * 1024 * 1024;
const LOCK_WRITE_ROUTE = /^\/v1\/(me\/personal-lock|workspaces\/[^/]+\/lock)$/;

async function readWebhookBody(request: Request, maxBytes: number): Promise<Uint8Array | Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return reply({ error: "body_too_large" }, 413);
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return reply({ error: "body_too_large" }, 413);
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function api(request: Request, env: Env, url: URL, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  if (path === "/.well-known/stillfail-grant-keys" && method === "GET") return reply(grantKeys(env), 200, { "cache-control": "public, max-age=300" });
  if (path === "/v1/relays/mesh/events" && method === "POST") {
    const input = await jsonBody(request, 4096);
    if (input instanceof Response) return input;
    return env.DIRECTORY.getByName("primary").fetch(new Request("https://directory/mesh-relays/events", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }));
  }
  if (path === "/v1/relays/mesh" && method === "GET") {
    return directory(async () => ({ relays: await readDirectory(env, (d) => d.meshRelays()) }));
  }
  if ((path === "/v1/relays/mesh/enroll" || path === "/v1/relays/mesh/address") && method === "POST") {
    const input = await jsonBody(request, 20_480);
    if (input instanceof Response) return input;
    return directory(() => env.DIRECTORY.getByName("primary").meshRelayRegister(input.body, input.signature, path.endsWith("/enroll")));
  }
  if (path === "/v1/relays/enroll" && method === "POST") {
    const input = await readJson(request).catch(() => null);
    if (!input) return reply({ error: "invalid_request" }, 400);
    return directory(() => env.DIRECTORY.getByName("primary").relayEnrolled(input.token, input.url));
  }

  // ── stations, authenticated by their own key ────────────────────────────
  // Enrolling moves the station to the token's workspace, out of any other; joining adds that
  // workspace to those it is in. The same body and proof (the token says where, the signature that the key is held);
  // a route of its own, so that a cloud from before it refuses rather than moves the station. Both answer with `home`.
  if ((path === "/v1/stations/enroll" || path === "/v1/stations/join") && method === "POST") {
    const input = await readJson(request).catch(() => null);
    if (!input || typeof input.token !== "string" || !validKeyHex(input.station) || typeof input.signature !== "string") return reply({ error: "invalid_request" }, 400);
    const messages = signedMessages("station-enroll-v1", publicOrigins(env), `${input.token}:${input.station}`);
    if (!(await verifyAnySignature(input.station, input.signature, messages))) return reply({ error: "invalid_signature" }, 401);
    const version = typeof input.version === "string" ? input.version.slice(0, 40) : null;
    return directory(async () => ({
      // `locks`: a station that pins a lock in each workspace it joins (one from before would take a locked one's
      // members on this cloud's word).
      // `rig`: it enrolls as a rig, which a rig's token alone makes (directory.ts `enroll`).
      ...(await env.DIRECTORY.getByName("primary").enroll(input.token as string, input.station as string, version, path === "/v1/stations/join", input.locks === true, input.rig === true, stationCaps(input.caps))),
      station: input.station,
      ...relays(await env.DIRECTORY.getByName("primary").relaysNow(), true),
      grant_keys: grantKeys(env),
    }));
  }
  // A machine being added by a code (pairing.ts): asked with no account, as it has none yet.
  if (path.startsWith("/v1/pair/")) return (await pairingMachine(request, env, path)) ?? reply({ error: "not_found" }, 404);
  // The station's presence: a WebSocket it keeps open. Signed at connect in
  // headers: x-stillfail-station (its key), x-stillfail-ts (unix seconds,
  // within 5 minutes), x-stillfail-signature over
  // "stillfail-station-connect-v1:<origin>:<station>:<ts>", and
  // x-stillfail-version. (The origin is any of the cloud's.)
  if (path === "/v1/stations/connect" && method === "GET") {
    if (!isUpgrade(request)) return reply({ error: "websocket_required" }, 426);
    const station = header(request, "station");
    const signature = header(request, "signature") ?? "";
    const tsRaw = header(request, "ts");
    const ts = tsRaw === null || tsRaw.trim() === "" ? Number.NaN : Number(tsRaw);
    const version = header(request, "version");
    if (!validKeyHex(station)) return reply({ error: "invalid_request" }, 400);
    if (!Number.isSafeInteger(ts)) return reply({ error: "invalid_request" }, 400);
    const skew = ts - clock.now() / 1000;
    if (Math.abs(skew) > 300) return reply({ error: "invalid_request" }, 400);
    if (!(await verifyAnySignature(station, signature, signedMessages("station-connect-v1", publicOrigins(env), `${station}:${ts}`)))) return reply({ error: "invalid_signature" }, 401);
    const headers = new Headers({ upgrade: "websocket", "x-stillfail-station": station });
    if (guestOf(env, env.PUBLIC_ORIGIN)) headers.set("x-stillfail-origin", env.PUBLIC_ORIGIN);
    if (version) headers.set("x-stillfail-version", version.slice(0, 40));
    headers.set("x-stillfail-caps", stationCaps(header(request, "caps")));
    return onceMore(() =>
      sockets.where(env) === "primary"
        ? env.DIRECTORY.getByName("primary").fetch(new Request("https://directory/stations/connect", { headers }))
        : env.STATIONS.getByName(station).fetch(new Request("https://station/connect", { headers })),
    );
  }

  // Spans from a signed-in client, or from a station signing them with its key (tracing.ts).
  // (their own budget by sender, tracing.ts: not the account's, which the account system's requests need)
  if (path === "/v1/changelog" && method === "GET") return serveChangelog(request, env, ctx);
  // What models can do and cost, for stations (models.ts): models.dev's, as still.fail reads it. No secret.
  if (path === "/v1/models" && method === "GET") return serveModels(request);
  // What still.fail/status shows (status.ts).
  if (path === "/v1/status" && method === "GET") return serveStatus(env);
  if (path === "/v1/status/incidents" && method === "POST") return receiveIncidents(request, env);
  // A release is out (status.ts): every device and station is told.
  if (path === "/v1/releases/out" && method === "POST") return receiveReleased(request, env);

  // Notices of a station's chats, signed with its key like its spans, pushed to the people they are for (push.ts).
  if (path === "/v1/stations/notify" && method === "POST") return stationNotify(request, env, ctx);
  // Post-quantum ML-DSA-87 `monoid-hub+jwt` for an enrolled station, signed with the Directory's dynamic seed.
  if (path === "/v1/push/key" && method === "GET") return pushKey(env);
  // A desktop or web app in front or not (account.ts `presence`): straight to its account's object, never the
  // Directory, on a minute's budget of its own (an app says it each minute while in front), so pushes to the person's
  // phones wait while they are here (push.ts `quieted`).
  if (path === "/v1/presence" && method === "POST") {
    const token = bearerToken(request);
    const claims = token ? await verifyToken(env, token, "access") : null;
    if (!claims) return denied();
    let input: Record<string, unknown>;
    try {
      input = await readJson(request);
    } catch {
      return reply({ error: "invalid_request" }, 400);
    }
    const status = await onceMore(() => env.ACCOUNTS.getByName(claims.sub).presence(claims, input));
    if (status === 204) return new Response(null, { status });
    return status === 401 ? denied() : status === 429 ? limited(minuteLeft()) : reply({ error: "invalid_request" }, 400);
  }
  // This device's push subscription or token, registered with the signed-in account's session, or taken off it.
  if (path === "/v1/push" && (method === "POST" || method === "DELETE")) {
    const claims = await account(bearerToken(request), env, request);
    if (claims instanceof Response) return claims;
    return registration(request, env, claims.sub, claims.sid);
  }

  if (path === "/v1/events" && method === "GET") {
    if (!isUpgrade(request)) return reply({ error: "websocket_required" }, 426);
    const socket = socketToken(request);
    if (!socket) return denied();
    const claims = await verifyToken(env, socket.token, "access");
    if (!claims) return denied();
    const eventHeaders = { upgrade: "websocket", "x-stillfail-sub": claims.sub, "x-stillfail-sid": claims.sid, "x-stillfail-protocol": socket.protocol, "x-stillfail-request-id": crypto.randomUUID(), ...(onTestChannel.has(request) ? { "x-stillfail-channel": "beta" } : {}) };
    const answer = sockets.where(env) === "primary"
      ? await primaryEvents(request, env, claims, socket.protocol)
      : await onceMore(() => env.ACCOUNTS.getByName(claims.sub).fetch(new Request("https://account/events", { headers: eventHeaders })));
    if (answer.status === 403) {
      await answer.body?.cancel().catch(() => {});
      return notBetaReply(env, request);
    }
    return answer;
  }

  // ── the pictures put up as icons: to anyone with the address (icons.ts) ──
  if (path.startsWith("/v1/icons/") && method === "GET") return (await serveIcon(env, path.slice("/v1/icons/".length))) ?? reply({ error: "not_found" }, 404);

  // ── Slack's pictures, for the app in a browser, which may not read them from Slack (pictures.ts) ──
  if (path === "/v1/pictures" && method === "GET") return servePicture(request);

  // ── a console's provisioning key (directory/stations.ts): a station's enrollment at a time, and nothing else ──
  // Only `Authorization: Bearer sfpk_…` here, and such a key nowhere else (any other route takes it for no account's
  // token: 401). No account's token is taken here. A key not working (unknown, revoked, expired, its maker no longer
  // managing the workspace) is 401 `unauthorized`: the console asks someone to connect again.
  if (path === "/v1/provision/verify" || path === "/v1/provision/enrollments") {
    const unauthorized = () => reply({ error: "unauthorized" }, 401);
    const supplied = bearerToken(request);
    if (!supplied || !PROVISION_KEY.test(supplied)) return unauthorized();
    const rate = await checkApiKeyRate(env, request, "sfpk");
    if (!rate.ok) return limited(rate.retryAfter);
    const dir = env.DIRECTORY.getByName("primary");
    const hash = await digest(supplied);
    if (path === "/v1/provision/verify" && method === "GET") {
      return directory(async () => {
        const found = await readDirectory(env, (d) => d.verifyProvisionKey(hash));
        if (!found) {
          await recordApiKeyFailure(env, request, "sfpk");
          fail(401, "unauthorized");
        }
        return found;
      });
    }
    if (path === "/v1/provision/enrollments" && method === "POST") {
      const input = await readJson(request, 4096).catch(() => null);
      if (!input) return reply({ error: "invalid_request" }, 400);
      let failedAuth = false;
      const response = await directory(async () => {
        const made = await dir.createProvisionedEnrollment(hash, input.name);
        if (!made) {
          failedAuth = true;
          fail(401, "unauthorized");
        }
        // As an owner's 添加 station has it: on the test channel's host the installer is the test channel's.
        const beta = betaOrigin(env);
        return { workspace: made!.workspace, ...withCommands(env, { token: made!.token, expires_at: made!.expires_at }, (beta !== null && url.origin === beta) || header(request, "channel") === "beta", enrollLang(input, request)) };
      });
      if (failedAuth) await recordApiKeyFailure(env, request, "sfpk");
      return response;
    }
    return reply({ error: "not_found" }, 404);
  }

  // ── accounts ────────────────────────────────────────────────────────────
  const isAccountRoute = path === "/v1/auth/identity-token" || path === "/v1/me" || path === "/v1/me/personal-lock" || path === "/v1/me/classic" || path === "/v1/me/experimental" || path === "/v1/me/picture" || path.startsWith("/v1/workspaces") || path.startsWith("/v1/invitations/");
  if (!isAccountRoute) return null;
  const presentedToken = bearerToken(request);
  if (path === "/v1/auth/identity-token" && isSupportToken(presentedToken)) return denied();
  const claims = await account(presentedToken, env, request);
  if (claims instanceof Response) return claims;
  let input: Record<string, unknown>;
  let received = 0;
  try {
    const maxBody =
      (method === "PATCH" && path.startsWith("/v1/workspaces/")) || path === "/v1/me/picture"
        ? MARK_BODY
        : method === "POST" && path === "/v1/me/personal-lock"
          ? PERSONAL_LOCK_BODY
          : method === "POST" && LOCK_WRITE_ROUTE.test(path)
          // (a workspace's lock with room for the owner's own log a `replaceMoved` carries and the JSON around both, its
          // entries held to LOCK_BODY all the same, in UTF-8 bytes: directory/locks.ts `#replaceMoved`; any other write
          // to LOCK_BODY of the bytes it came as, below)
          ? LOCK_BODY + PERSONAL_LOCK_BODY + 8192
          : undefined;
    const got = await bodySized(request, maxBody);
    input = got.data;
    received = got.bytes;
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  const dir = env.DIRECTORY.getByName("primary");
  const sub = claims.sub;
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const role = (): Role => (ROLES.includes(input.role as Role) ? (input.role as Role) : "member");

  if (path === "/v1/auth/identity-token" && method === "POST") {
    const audience = lookupIdentityAudience(input.audience);
    const nonce = input.nonce;
    if (!audience || !validSecret(nonce)) return reply({ error: "invalid_request" }, 400);
    const profile = await readDirectory(env, (d) => d.identityProfile(sub));
    if (profile?.blocked) return reply({ error: "account_blocked" }, 403);
    const signed = await signIdentityToken(env, {
      audience,
      sub,
      name: profile?.name || claims.name || "",
      nonce,
    });
    return reply({
      identity_token: signed.identity_token,
      token_type: IDENTITY_TOKEN_TYPE,
      audience: signed.audience,
      expires_at: signed.expires_at,
    });
  }
  if (path === "/v1/me" && method === "GET") {
    // (`operator`: whether `/v1/admin/me` would answer this same request (on the console's host, index.ts), so that a device reads the operator's lists only
    // where it is one: every device of everyone asked it at every open of its events socket, the locks' end to end,
    // 2026-11-15). `console`: asked on the console's host, which serves no workspace's calls (index.ts CONSOLE_CALLS).
    // An operator is noted, to be told when the console's lists change (directory.ts `noteOperator`).
    return directory(async () => {
      const [me, invitations, classic, experimental] = await Promise.all([
        readDirectory(env, (d) => d.me(sub)),
        readDirectory(env, (d) => d.invitationsFor(claims.email)),
        onceMore(() => env.ACCOUNTS.getByName(sub).classicState()),
        onceMore(() => env.ACCOUNTS.getByName(sub).experimentalState()),
      ]);
      const { classic_rev: dirClassicRev, ...meView } = me;
      if (classic.rev > (dirClassicRev ?? 0)) {
        await onceMore(() => dir.userClassicChanged(sub, classic.classic, classic.rev, false)).catch(() => undefined);
      }
      return {
        ...meView,
        invitations,
        operator: false,
        ...(classic.rev > 0 ? { user_classic: classic } : {}),
        ...(experimental.rev > 0 ? { user_experimental: experimental } : {}),
      };
    });
  }
  // Post-quantum ML-DSA-87 `monoid-hub+jwt` bound to the client's ML-DSA-87 public key (`pk_sha256`).
  if (path === "/v1/me/personal-lock") {
    if (method === "GET") {
      const root = url.searchParams.get("root") ?? undefined;
      const state = await onceMore(() => env.ACCOUNTS.getByName(sub).personalLockState(root));
      return reply({ ...state, serves: ["person-retire"] });
    }
    if (method === "POST") {
      const lock = env.ACCOUNTS.getByName(sub);
      const replace = typeof input.replace === "string" ? input.replace : undefined;
      const root = typeof input.root === "string" ? input.root : undefined;
      const said = await lock.appendPersonalLock(sub, input.entries, { replace, root, reconcile: input.reconcile === true });
      if ("refused" in said) {
        return said.current
          ? reply({ error: said.refused, head: said.current.head, entries: said.current.entries }, said.status)
          : reply({ error: said.refused }, said.status);
      }
      // Both locks always enforce linear CAS. Only foreground personal writes set cas: true to heal a
      // missed station wakeup on an idempotent retry. Routine mirrors wake stations only on change.
      if (said.head !== null && (said.changed || input.cas === true)) {
        await dir.personalLockChanged(sub, said.head, said.changed);
      }
      return reply({ head: said.head, entries: said.entries });
    }
  }
  // Account-level Classic mode switches, synced across all devices of this account.
  if (path === "/v1/me/classic") {
    if (method === "GET") {
      return reply(await onceMore(() => env.ACCOUNTS.getByName(sub).classicState()));
    }
    if (method === "PATCH") {
      const res = await env.ACCOUNTS.getByName(sub).patchClassic(input.classic, input.ops);
      if (!res.ok) return reply({ error: res.error }, 400);
      const notifyPrimary = res.changed && sockets.where(env) === "primary";
      if (res.changed || res.rev > 0) {
        await onceMore(() => dir.userClassicChanged(sub, res.classic, res.rev, notifyPrimary)).catch(() => undefined);
      }
      return reply({ classic: res.classic, rev: res.rev });
    }
  }
  // Account-level Experimental switches, synced across devices on the Account DO alone (no Directory columns or telemetry).
  if (path === "/v1/me/experimental") {
    if (method === "GET") {
      return reply(await onceMore(() => env.ACCOUNTS.getByName(sub).experimentalState()));
    }
    if (method === "PATCH") {
      const res = await env.ACCOUNTS.getByName(sub).patchExperimental(input.experimental, input.ops);
      if (!res.ok) return reply({ error: res.error }, 400);
      return reply({ experimental: res.experimental, rev: res.rev });
    }
  }
  // The picture the account puts up for itself, sent as a data URL and kept in the bucket as icons are (icons.ts), or
  // taken away (its sign-in's shown again).
  if (path === "/v1/me/picture") {
    if (method === "PUT") return directory(async () => dir.setOwnPicture(sub, typeof input.picture === "string" && input.picture.startsWith("data:") ? await keptIcon(env, input.picture) : input.picture));
    if (method === "DELETE") return directory(() => dir.setOwnPicture(sub, null));
  }
  // The account's referral code, its link, and what its referrals came to; claiming someone's (directory/referrals.ts).
  if (path === "/v1/me" && method === "DELETE") {
    return directory(async () => {
      const accountInstanceId = await env.ACCOUNTS.getByName(sub).instanceIdForSession(claims.sid);
      if (!accountInstanceId) return denied();
      const deleteToken = crypto.randomUUID();
      const begun = await dir.beginDeleteAccount(sub, deleteToken, accountInstanceId);
      if (begun.alreadyDeleted) {
        await env.ACCOUNTS.getByName(sub).erase(accountInstanceId);
        return { deleted: true };
      }
      let appleTokens: string[];
      try {
        ({ appleTokens } = await dir.deleteAccount(sub, deleteToken));
      } catch (error) {
        await dir.releaseDeleteAccount(sub, deleteToken, begun.wasDeleting).catch(() => {});
        throw error;
      }
      await env.ACCOUNTS.getByName(sub).erase(accountInstanceId);
      for (const sealed of appleTokens) {
        const token = await unsealAppleToken(env, sealed);
        if (!token) continue;
        try {
          await revokeAppleToken(env, token);
        } catch (error) {
          console.error("deleteAccount: failed to revoke Apple token", error);
        }
      }
      return { deleted: true };
    });
  }
  const byId = /^\/v1\/invitations\/([0-9A-HJKMNP-TV-Z]{26})\/(accept|decline)$/.exec(path);
  if (byId && method === "POST") {
    if (byId[2] === "accept") return directory(async () => await (dir.acceptById(sub, claims.email, byId[1]!) as unknown as Promise<unknown>));
    return directory(() => dir.declineById(claims.email, byId[1]!));
  }
  if (path === "/v1/workspaces" && method === "POST") return directory(() => dir.createWorkspace(sub, text("name"), isAdmin(env, claims.email, sub), input.invite_code));
  if (path === "/v1/invitations/preview" && method === "POST") return directory(() => dir.previewInvitation(text("token"), claims.email));
  if (path === "/v1/invitations/accept" && method === "POST") return directory(async () => await (dir.acceptInvitation(sub, claims.email, text("token")) as unknown as Promise<unknown>));

  let parts: string[];
  try {
    parts = path.split("/").slice(3).map(decodeURIComponent); // after /v1/workspaces/
  } catch {
    return reply({ error: "not_found" }, 404);
  }
  const [ws, kind, target, action] = parts;
  if (!ws || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(ws)) return reply({ error: "not_found" }, 404);
  // A picture sent as the icon, kept in the bucket once the caller and other fields pass checks (icons.ts).
  const icon = async (station?: string) => {
    if (typeof input.icon !== "string" || !input.icon.startsWith("data:")) return input.icon;
    await dir.manages(sub, ws, station);
    if (input.name !== undefined && cleanName(input.name) === null) fail(400, "invalid_name");
    if (input.emoji !== undefined && input.emoji !== null && input.emoji !== "" && cleanEmoji(input.emoji) === null) fail(400, "invalid_emoji");
    return keptIcon(env, input.icon);
  };
  if (!kind) {
    if (method === "GET") return directory(() => readDirectory(env, (d) => d.workspace(sub, ws)));
    if (method === "PATCH") return directory(async () => dir.updateWorkspace(sub, ws, { name: input.name, emoji: input.emoji, icon: await icon() }));
    if (method === "DELETE") return directory(async () => {
      await dir.deleteWorkspace(sub, ws);
    });
  }
  // The workspace's L4ES compute (l4es.ts): its binding, connected by OAuth and disconnected, and its serverless stations.
  if (kind === "invitations" && !target && method === "POST") {
    const email = text("email").trim().toLowerCase() || null;
    const origin = (onTestChannel.has(request) || header(request, "channel") === "beta" ? betaOrigin(env) : null) ?? env.PUBLIC_ORIGIN;
    return directory(async () => {
      const made = await dir.invite(sub, ws, role(), email, input.stations);
      return { ...made, url: `${origin}/invite#${made.token}` };
    });
  }
  // The bug reports from the workspace's chats the team replied on, with the replies, for its members' apps to show in
  // those chats; a member's answer on one: { text }.
  if (kind === "relays" && !target && method === "PUT") return directory(() => dir.setRelays(sub, ws, input.relays));
  if (kind === "ways" && !target && method === "PUT") return directory(() => dir.setWay(sub, ws, input.way, input.on));
  if (kind === "invitations" && target && method === "DELETE") return directory(() => dir.revokeInvitation(sub, ws, target));
  if (kind === "members" && !target && method === "POST") {
    return directory(async () => {
      const { mail, ...made } = await dir.addMembers(sub, ws, role(), input.emails, true, input.stations);
      return { ...made, unmailed: await mailAdded(env, isLang(input.lang) ? input.lang : requestLang(request), ws, mail) };
    });
  }
  if (kind === "added" && target && method === "DELETE") return directory(() => dir.removeAdded(sub, ws, target));
  if (kind === "members" && target && method === "PATCH") return directory(() => dir.setRole(sub, ws, target, role()));
  if (kind === "members" && target && method === "DELETE") return directory(() => dir.removeMember(sub, ws, target));
  if (kind === "enrollments" && !target && method === "POST") {
    return directory(async () => {
      const made = await dir.createEnrollment(sub, ws, text("name"), input.alone === true, typeof input.computer === "string" ? input.computer : null);
      // Asked on the test channel (its host, or a beta app's x-stillfail-channel), the installer is the test channel's.
      const beta = betaOrigin(env);
      return withCommands(env, made, (beta !== null && url.origin === beta) || header(request, "channel") === "beta", enrollLang(input, request));
    });
  }
  // A station (or a rig: `rig`) added by a code (pairing.ts): its slot opened for whoever may enroll one, with the
  // commands that take the code, `{code}` where the app puts it (the cloud is told its first two characters alone); what
  // was told of it, the app's word to the machine, and its end.
  if (kind === "pairings" && !target && method === "POST") {
    return directory(async () => {
      const rig = input.rig === true;
      await dir.mayEnroll(sub, ws, rig);
      const { id, slot, expires_at } = await openPairing(env, sub, ws, rig);
      const beta = betaOrigin(env);
      return { id, slot, expires_at, ...pairCommands(env, (beta !== null && url.origin === beta) || header(request, "channel") === "beta", enrollLang(input, request)) };
    });
  }
  if (kind === "pairings" && target && action && parts.length === 4) {
    if (!validSlot(target)) return reply({ error: "not_found" }, 404);
    const pairing = env.PAIRINGS.getByName(target);
    if (method === "GET") return directory(() => pairing.read(sub, action));
    if (method === "POST") return directory(() => pairing.say(sub, action, input.conn, input.data));
    if (method === "DELETE") return directory(() => pairing.end(sub, action));
  }
  // Where the installer that came with that code is: asked after the pairing's end too, as it goes on once the machine joined.
  if (kind === "pairings" && target && action && parts[4] === "install" && parts.length === 5 && method === "GET") {
    if (!validSlot(target)) return reply({ error: "not_found" }, 404);
    return directory(() => env.PAIRINGS.getByName(target).install(sub, action));
  }
  // The workspace's provisioning keys (directory/stations.ts), its owners' and admins': listed, one made ({ name,
  // days? }, the key in this answer alone), one revoked.
  if (kind === "provision-keys" && !target && method === "GET") return directory(async () => ({ keys: await readDirectory(env, (d) => d.provisionKeys(sub, ws)) }));
  if (kind === "provision-keys" && !target && method === "POST") return directory(() => dir.createProvisionKey(sub, ws, input.name, input.days));
  // Its owners and admins turn off what the admin let on making it: platform operators making its keys without being its owners.
  if (kind === "provision-keys" && target && !action && method === "DELETE") return directory(async () => {
    const { id, name, prefix } = await dir.revokeProvisionKey(sub, ws, target);
    return { id, name, prefix, ok: true };
  });
  // A rig's enrollment (a station that only runs tasks): the same commands, to which the app adds that it is one with its person's own lock
  // to pin (`rig:<hash>`, `--rig <hash>`), as it adds a workspace lock's hash: the cloud never says whose lock that is.
  if (kind === "rigs" && target === "enrollments" && !action && method === "POST") {
    return directory(async () => {
      const made = await dir.createRigEnrollment(sub, ws, text("name"));
      const beta = betaOrigin(env);
      return { ...withCommands(env, made, (beta !== null && url.origin === beta) || header(request, "channel") === "beta", enrollLang(input, request)), rig: true };
    });
  }
  // A mstill.fail's credential for this device: what its stations take, offline, for the next 30 days (grants.ts).
  if (kind === "credential" && !target && method === "POST") {
    if (!validKeyHex(input.device)) return reply({ error: "invalid_device" }, 400);
    // A newer client names its base key and proves the endpoint is its own: kept for the
    // owner to check when the lock is turned on. An older one names only the endpoint.
    const base = validKeyHex(input.base) && typeof input.proof === "string" && (await verifyKeySignature(input.base, input.proof, `stillfail-lock-endpoint/1\0${ws}\0${input.device}`)) ? input.base : undefined;
    if (input.base !== undefined && base === undefined) return reply({ error: "invalid_proof" }, 400);
    return directory(async () => {
      // (one call of the Directory, not two: every ask of every device waits its turn there)
      const said = { base, kind: input.kind === "app" || input.kind === "web" ? input.kind : undefined, label: typeof input.label === "string" ? input.label.slice(0, 120) : undefined };
      const result = await readDirectory(env, (d) => d.credentialDevice(sub, ws, input.device as string, said));
      const { role, issued_at, account, ...told } = result;
      const { email, name } = account ?? { email: claims.email, name: claims.name ?? "" };
      const signed = await signCredential(env, { sub, email, name, ws, role, device: input.device as string, sid: claims.sid }, "EdDSA", undefined, issued_at);
      const relay = await signRelayToken(env, input.device as string, { acc: sub });
      return { ...signed, ...told, relay_token: relay.token, relay_token_expires_at: relay.expires_at };
    });
  }
  // The workspace lock, coordinated via linear CAS on Directory (directory.ts, lock.ts).
  if (kind === "lock" && !target) {
    const afterRaw = url.searchParams.get("after");
    const after = afterRaw !== null && /^-?[0-9]+$/.test(afterRaw) ? Number(afterRaw) : -1;
    if (method === "GET") return directory(() => readDirectory(env, (d) => d.lock(sub, ws, Number.isSafeInteger(after) ? after : -1)));
    if (method === "POST") {
      // (any other write held to LOCK_BODY of the bytes it came as, as before `replaceMoved` made room)
      if (input.replaceMoved === undefined && received > LOCK_BODY) return reply({ error: "invalid_request" }, 400);
      return directory(async () => {
        const said = await dir.appendLock(sub, ws, input.entries, input.replaceMoved);
        if ("refused" in said) {
          return reply({ error: said.refused, head: said.head, entries: said.entries }, said.status);
        }
        return said;
      });
    }
    if (method === "DELETE") {
      const genesis = url.searchParams.has("genesis") ? (url.searchParams.get("genesis") ?? "") : undefined;
      const head = url.searchParams.has("head") ? (url.searchParams.get("head") ?? "") : undefined;
      let resets: unknown = undefined;
      if (request.headers.get("content-type")) {
        const delBody = await readJson(request, 65_536).catch(() => null);
        if (delBody === null) return reply({ error: "invalid_request" }, 400);
        resets = delBody.resets;
      }
      return directory(async () => {
        const said = await dir.clearLock(sub, ws, genesis, head, resets);
        if ("refused" in said) {
          return reply({ error: said.refused, head: said.head, entries: said.entries }, said.status);
        }
        return said;
      });
    }
  }
  if (kind === "lock" && target === "requests") {
    if (!action && method === "GET") return directory(() => readDirectory(env, (d) => d.lockRequests(sub, ws)));
    // (its owners and admins pushed to as it is asked, the newcomer told when one of them says they are there: whom to
    // push to is asked of a call of its own, never in an answer a Worker from before would send on; `notified`: how many
    // of their devices it reached, 0 within the wait, with nobody to tell or the Directory from before)
    if (!action && method === "POST") return directory(async () => {
      const made = await dir.requestLock(sub, ws, input);
      let notified = 0;
      let cooled = false;
      try {
        const said = await dir.lockRequestNotify(sub, ws, made.base);
        cooled = said.cooled === true;
        if (said.notify) notified = await lockRequestPush(lockPushEnv(env), said.notify.devices, ws, said.notify.title, "cloud.notice.approveAsk", said.notify.name, said.notify.tag);
      } catch (error) {
        console.warn(`lock request push: ${error}`);
      }
      return { ...made, notified, ...(cooled ? { cooled: true } : {}) };
    });
    if (action && parts[4] === "ready" && parts.length === 5 && method === "POST") return directory(async () => {
      // (`noted`: its page told, whatever was pushed; none where the workspace is not in safe mode)
      const { notify, cooled, off } = await dir.readyLockRequest(sub, ws, action);
      let sent = 0;
      if (notify) {
        try {
          sent = await lockRequestPush(lockPushEnv(env), notify.devices, ws, notify.title, "cloud.notice.approveReady", notify.name, notify.tag);
        } catch (error) {
          console.warn(`lock ready push: ${error}`);
        }
      }
      return { sent, noted: off !== true, ...(cooled ? { cooled: true } : {}) };
    });
    if (action && parts.length === 4 && method === "DELETE") return directory(() => dir.dropLockRequest(sub, ws, action));
  }
  if (kind === "devices" && !target && method === "GET") return directory(() => readDirectory(env, (d) => d.devices(sub, ws)));
  if (kind === "stations" && target && validKeyHex(target)) {
    // (what it is, a whole station or one that only runs tasks: asked alone)
    if (!action && method === "PATCH" && input.mode !== undefined) return directory(() => dir.setStationMode(sub, ws, target, input.mode));
    if (!action && method === "PATCH") return directory(async () => dir.updateStation(sub, ws, target, { name: input.name, emoji: input.emoji, icon: await icon(target) }));
    if (!action && method === "DELETE") return directory(() => dir.removeStation(sub, ws, target));
  }
  return reply({ error: "not_found" }, 404);
}

/** What any path nobody serves answers; the console's paths answer it to everyone but the admin. */
const notFound = () => new Response("Not found", { status: 404 });

const inviteUrl = (env: Env, code: string) => `${env.PUBLIC_ORIGIN}/?invite=${code}`;

/**
 * A code's sign-up link, and where this cloud answers as another product too (GUESTS), each product's (`links`): the
 * code is good on all of them, and whoever it is for signs up in the app they know.
 */
function inviteLinks(env: Env, code: string): { url: string; links?: { product: string; url: string }[] } {
  const url = inviteUrl(env, code);
  const others = guests(env);
  if (others.length === 0) return { url };
  return { url, links: [{ product: productOf(env.PUBLIC_ORIGIN).name, url }, ...others.map((g) => ({ product: productOf(g.origin).name, url: `${g.origin}/?invite=${code}` }))] };
}

/**
 * Runs an operator's change and notes it in the console's 操作记录 once it answered well (Directory recordAudit):
 * `target` named as it is before the change (`user:<sub>`, `workspace:<id>` and `feedback:<id>` as their email, name
 * and FB-<n>: what a deleted one was called stays).
 */
export async function blockAccount(env: Env, sub: string, on: boolean): Promise<Response> {
  const dir = env.DIRECTORY.getByName("primary");
  const answer = await env.ACCOUNTS.getByName(sub).administer(on);
  if (answer.ok) {
    await dir.setBlocked(sub, on);
    return answer;
  }
  if (answer.status === 404 && (await dir.identityProfile(sub))) {
    await answer.body?.cancel().catch(() => {});
    await dir.setBlocked(sub, on);
    return reply({ blocked: on });
  }
  return answer;
}

/**
 * The console's bug reports (feedback.ts), those the changelog fixes marked first, in the same Directory call (the
 * Directory marks nothing when they are as last time). `slim`: the console's list, each without its logs (`has_logs`
 * says whether it has any); the feedback monitor's has them whole. The fixes are held by this isolate a while
 * (admin-isolate.ts): admin reads may lag by up to CHANGELOG_CACHE_SECONDS unless invalidated by /v1/releases/out.
 */
export async function relayAdmin(env: Env, by: string, path: string, method: string, input: Record<string, unknown>): Promise<Response | null> {
  if (method !== "POST" || !path.startsWith("/v1/admin/relays/")) return null;
  const dir = env.DIRECTORY.getByName("primary");
  const call = path.slice("/v1/admin/relays/".length);
  const said = (v: unknown) => (typeof v === "string" ? v : "");
  if (call === "list") return directory(async () => {
    const [relays, mesh] = await Promise.all([dir.relayList(), dir.meshRelays()]);
    return { ...relays, mesh };
  });
  if (call === "put") {
    const moveToDetail = input.move_to === undefined ? "" : ` move_to=${input.move_to === null ? "null" : Array.isArray(input.move_to) ? input.move_to.join(",") : said(input.move_to)}`;
    return directory(() => dir.relayPut(by, input));
  }
  if (call === "remove") return directory(async () => (await dir.relayRemove(input.url), { removed: true }));
  if (call === "mesh-remove") return directory(async () => (await dir.meshRelayRemove(input.node), { removed: true }));
  if (call === "mesh-token") {
    return directory(async () => {
      if (input.url !== undefined || input.target !== undefined) throw new Error("invalid_request");
      const made = await dir.relayToken(by, { name: input.name });
      const listed = relays(await dir.relaysNow());
      return { name: made.name, expires_at: made.expires_at,
        invitation: { origin: env.PUBLIC_ORIGIN, token: made.token, relays: listed.relay_urls },
        command: "mesh-relay --global DATA_DIRECTORY INVITATION_JSON_FILE" };
    });
  }
  if (call === "token") {
    return directory(async () => {
      const made = await dir.relayToken(by, input);
      return { ...made, command: `sh relay-enroll.sh ${env.PUBLIC_ORIGIN} ${made.token}${made.url ? "" : " <https://this relay's URL>"}` };
    });
  }
  // A token not used yet taken back: { id } (relayList's).
  if (call === "token/revoke") return directory(() => dir.relayTokenRevoke(input.id));
  return null;
}


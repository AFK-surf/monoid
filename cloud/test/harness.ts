import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Miniflare, convertV4MiniflareOptions, Response as MFResponse, Log, LogLevel } from "miniflare";
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { encodeBase64Url, decodeBase64UrlStrict } from "../../shared/pq-sig.ts";
import { digest, randomSecret, type Tokens } from "../src/auth.ts";
import type { MailMessage } from "../src/mail.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after } from "node:test";
import { brotliCompressSync } from "node:zlib";
import { NOW_MS, workerScripts } from "./bundles.ts";

const rulesWasmBytes = readFileSync(new URL("../../pion/rules/js/rules.wasm", import.meta.url));

// workerd keeps a WebSocket's TCP connection open some ten seconds after a close the Worker began (Cloudflare does
// not), and the ws client miniflare hands sockets through says "close" only once it ends: a test waiting on a close
// code waited those ten seconds (events.test.ts, 30 of the cloud tests' 35). The client ends it itself once both
// close frames have passed: ws then ends its side, and once that is written (not after a guess at how long that
// takes, which under load dropped its close frame), the connection goes.
const WS = createRequire(createRequire(import.meta.url).resolve("miniflare"))("ws");
const wsClose = WS.prototype.close;
WS.prototype.close = function (this: any, ...args: unknown[]) {
  wsClose.apply(this, args);
  const socket = this._socket;
  if (!this._closeFrameReceived || !socket) return;
  if (socket.writableFinished) socket.destroy();
  else socket.once("finish", () => socket.destroy());
};

export { NOW_MS };

/** Where the test service account of `telemetry` gets its token. */
const TELEMETRY_TOKEN_URI = "https://oauth.example/telemetry-token";

/** What a stand-in answers an outbound request with (`push`): its own headers besides the JSON body's type. */
export type PushAnswer = { status: number; body?: string; headers?: Record<string, string> };

/** A request the Worker made to somewhere outside (a push service, say), as a stand-in sees it. */
export interface OutboundRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** The OpenID provider the harness's `oidc` puts in Google's place. */
export const OIDC_ISSUER = "https://sso.example.test";
/** The stand-in L4ES's client for this cloud (an id L4ES made up, its secret). */
export const L4ES_CLIENT = { id: "cl_3f9a7c1e2b", secret: "s3cret:with/odd+chars" };

/** The Cloudflare Access team the harness's `access` puts in front of the console. */
const ACCESS_TEAM = "https://team.cloudflareaccess.example";

// The mock providers keep their signing keys for the life of this test file. Each harness still exports
// its own JWKs and owns its codes, session secret and Worker state.
let providerKeys: ReturnType<typeof generateKeyPair> | undefined;
let appleKeys: ReturnType<typeof generateKeyPair> | undefined;
let appleTeamKeys: ReturnType<typeof generateKeyPair> | undefined;
let grantKeys: ReturnType<typeof generateKeyPair> | undefined;
let telemetryPem: Promise<string> | undefined;
const afkKeyPairs = new Map<string, { publicKey: Uint8Array; secretKey: Uint8Array }>();
function afkKeyPair(kid: string): { publicKey: Uint8Array; secretKey: Uint8Array } {
  let kp = afkKeyPairs.get(kid);
  if (!kp) {
    const seed = new Uint8Array(createHash("sha256").update(`afk-test:${kid}`).digest());
    kp = ml_dsa87.keygen(seed);
    afkKeyPairs.set(kid, kp);
  }
  return kp;
}
function signAfkIdToken(header: Record<string, unknown>, payload: Record<string, unknown>, secretKey: Uint8Array): string {
  const enc = new TextEncoder();
  const hB64 = encodeBase64Url(enc.encode(JSON.stringify(header)));
  const pB64 = encodeBase64Url(enc.encode(JSON.stringify(payload)));
  const sig = ml_dsa87.sign(enc.encode(`${hB64}.${pB64}`), secretKey);
  return `${hB64}.${pB64}.${encodeBase64Url(sig)}`;
}

const DEFAULT_ORIGIN = "https://relay.example";
const DEFAULT_ADMIN_ORIGIN = "https://admin.relay.example";
const DEFAULT_PREVIEW_ORIGIN = "https://preview.relay.example";
const DEFAULT_BETA_ORIGIN = "https://app.beta-domain.example";
const DEFAULT_OLD_ORIGIN = "https://old.relay.example";
const DEFAULT_OLD_ADMIN_ORIGIN = "https://admin.old.relay.example";
const DEFAULT_OLD_PREVIEW_ORIGIN = "https://preview.old.relay.example";

// Every dynamic API binding key that harness(options) may set; reset clears keys absent from the next harness.
const RESETTABLE_API_BINDINGS = [
  "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "AFK_OIDC_ISSUER", "AFK_OIDC_CLIENT_ID", "AFK_OIDC_CLIENT_SECRET", "AFK_OIDC_NAME", "AFK_OIDC_PRIMARY",
  "APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY",
  "OIDC_ISSUER", "OIDC_NAME", "OIDC_ROLE_CLAIM",
  "AUTH_SIGNING_KEY", "ALLOW_MOVED_FOR_TESTS", "TEST_SSO_ENABLED", "ADMIN_TOKEN", "FEEDBACK_TOKEN", "STRIPE_CONFIG", "AFK_CAN_DELETE_TOKEN", "ADMIN_EMAIL",
  "ACCESS_TEAM_DOMAIN", "ACCESS_AUD",
  "L4ES_ORIGIN", "L4ES_CLIENT_ID", "L4ES_CLIENT_SECRET", "L4ES_PLATFORM_JSON", "REPLICA_R2_JSON",
  "GARDEN_ORIGIN", "RELEASES_UPSTREAM", "STILLFAIL_RELEASE_KEYS", "CHANGELOG_CACHE_SECONDS",
  "GRANT_SIGNING_JWK", "RELAY_URL", "STATUS_PAGES", "STATUS_REPO_ID",
  "CI_NATIVE_R2_ACCOUNT_ID", "CI_NATIVE_R2_SIGNER",
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT",
  "FCM_SERVICE_ACCOUNT", "FCM_SERVICE_ACCOUNT_MORE", "APNS_KEY", "APNS_KEY_MORE",
  "GUESTS", "FORWARD_SECRET", "FORWARD_TO", "MOVING", "REVIEW_ACCOUNTS", "LOGIN_LIMIT_TIMES",
  "TEST_MAIL", "GCP_TELEMETRY",
] as const;

type WarmSlot = {
  mf: Miniflare;
  busy: boolean;
  gen: number;
  outbound: ((request: any) => Promise<any>) | null;
  assets: ((request: Request) => Promise<Response> | Response) | null;
};
const DISPOSE_WARM_SLOT_KEY = Symbol.for("stillfail.cloud.disposeWarmSlot");
let warmSlot: WarmSlot | null = null;
export async function disposeWarmSlot(): Promise<void> {
  const slot = warmSlot;
  warmSlot = null;
  if (slot) await slot.mf.dispose();
}
(globalThis as Record<symbol, unknown>)[DISPOSE_WARM_SLOT_KEY] = disposeWarmSlot;
if (process.env.NODE_TEST_CONTEXT || process.env.STILLFAIL_CLOUD_POOL_WORKER) {
  after(disposeWarmSlot);
}

function wrapMiniflareForGen(mf: Miniflare, gen: string, release: () => void): Miniflare {
  const doPrefix = `${gen}:`;
  const r2Prefix = `${gen}/`;
  const stripR2 = (key: string) => (key.startsWith(r2Prefix) ? key.slice(r2Prefix.length) : key);
  const wrapR2Obj = (obj: any) =>
    new Proxy(obj, {
      get(target, prop, receiver) {
        if (prop === "key") return stripR2(target.key);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(mf, {
    get(target, prop, receiver) {
      if (prop === "dispose") return async () => { release(); };
      if (prop === "getDurableObjectNamespace") {
        return async (binding: string, scriptName?: string) => {
          const ns: any = await target.getDurableObjectNamespace(binding, scriptName);
          return new Proxy(ns, {
            get(t, p, r) {
              if (p === "idFromName") return (name: string) => t.idFromName(doPrefix + name);
              if (p === "getByName") return (name: string, ...args: unknown[]) => t.getByName(doPrefix + name, ...args);
              const v = Reflect.get(t, p, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      }
      if (prop === "getR2Bucket") {
        return async (binding: string, scriptName?: string) => {
          const bucket: any = await target.getR2Bucket(binding, scriptName);
          return new Proxy(bucket, {
            get(t, p, r) {
              if (p === "get") {
                return async (key: string, opts?: unknown) => {
                  const obj = await t.get(r2Prefix + key, opts);
                  return obj ? wrapR2Obj(obj) : null;
                };
              }
              if (p === "head") {
                return async (key: string) => {
                  const obj = await t.head(r2Prefix + key);
                  return obj ? wrapR2Obj(obj) : null;
                };
              }
              if (p === "put") {
                return async (key: string, val: unknown, opts?: unknown) => {
                  const obj = await t.put(r2Prefix + key, val, opts);
                  return obj ? wrapR2Obj(obj) : null;
                };
              }
              if (p === "delete") {
                return (keys: string | string[]) => t.delete(Array.isArray(keys) ? keys.map((k) => r2Prefix + k) : r2Prefix + keys);
              }
              if (p === "list") {
                return async (opts?: { prefix?: string; [k: string]: unknown }) => {
                  const listed = await t.list({ ...opts, prefix: r2Prefix + (opts?.prefix ?? "") });
                  return {
                    ...listed,
                    objects: listed.objects.map(wrapR2Obj),
                    delimitedPrefixes: listed.delimitedPrefixes.map(stripR2),
                  };
                };
              }
              const v = Reflect.get(t, p, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function harness(
  options: {
    openCore?: boolean;
    ssoEnabled?: boolean;
    relay?: string;
    origin?: string;
    persist?: string;
    port?: number;
    signingKey?: string;
    noGoogle?: boolean;
    /** Sign in with Apple (apple.ts): its keys and endpoints mocked deterministically; `appleRevokeFail` makes /auth/revoke return 500. */
    apple?: boolean;
    afk?: boolean;
    /** AFK_OIDC_NAME: what the AFK sign-in is called (afk.ts). */
    afkName?: string;
    /** AFK_OIDC_PRIMARY: redirect directly to AFK sign-in without showing the chooser (afk.ts). */
    afkPrimary?: boolean;
    afkDiscovery?: () => number | "wrong-issuer" | "wrong-alg";
    /** Optional override returning the JWKS keys array for the mock AFK issuer. */
    afkJwks?: (defaultKeys: Record<string, unknown>[]) => Record<string, unknown>[];
    appleRevokeFail?: boolean;
    /** L4ES_VOLUME_WAIT_MS: how long a serverless station's delete waits for L4ES to end its sandbox (env.ts). */
    l4esVolumeWaitMs?: number;
    /** LOGIN_LIMIT_TIMES: the sign-ins an address may start, times this (env.ts). */
    loginLimitTimes?: number;
    /** REVIEW_ACCOUNTS: who signs in with a password (password.ts). */
    reviewAccounts?: string;
    relayUrl?: string;
    /** The cloud's list of relays beside its own (comma-separated) and what they (its own too) are called, put there by
     * its operator as the harness starts (src/relay-registry.ts, the console's 中继 page). */
    relayUrls?: string;
    relayNames?: Record<string, string>;
    /** STATUS_PAGES: the pages the cron checks for still.fail/status; answered by `push` (they are outside). */
    statusPages?: Record<string, string>;
    /** STATUS_REPO_ID: the id of the repository whose issues labelled `incident` it shows; answered by `push`. */
    statusRepoId?: string;
    ciNativeSigner?: { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiresAt: number };
    /** ALLOW_MOVED_FOR_TESTS=1: the cloud takes a workspace lock's new `moved` (refused `handover_disabled` otherwise). */
    allowMoved?: boolean;
    /** The console's admin (alice unless said otherwise). */
    adminEmail?: string;
    /** The console's host. */
    adminOrigin?: string;
    previewOrigin?: string;
    /** The test channel's host (BETA_ORIGIN): the web app and the API, for accounts let in. */
    betaOrigin?: string;
    /** The hosts' old names (before the rename to still.fail), bound to the same Workers: PUBLIC_ORIGIN_ALIASES and so on. */
    oldOrigin?: string;
    oldAdminOrigin?: string;
    oldPreviewOrigin?: string;
    /** The static sites' files (`/web/…`, `/admin/…`, `/preview/…`): a few stand-ins unless given. */
    assets?: (request: Request) => Promise<Response> | Response;
    /** Google Cloud's Telemetry API (traces and logs): a stand-in answering its requests, made as a test service
     * account whose token is "test-telemetry-token", or "real" to reach it (with GCP_TELEMETRY, the account's JSON,
     * from the environment). */
    telemetry?: ((request: Request) => Promise<Response> | Response) | "real";
    /** Optional stand-in for the telemetry service account's OAuth token endpoint (defaults to "test-telemetry-token"). */
    telemetryToken?: (request: Request) => Promise<Response> | Response;
    /** Push notifications: the VAPID key (base64url point and scalar), the FCM service account's JSON. */
    vapid?: { publicKey: string; privateKey: string };
    fcm?: string;
    /** FCM_SERVICE_ACCOUNT_MORE: the other product's projects' accounts. */
    fcmMore?: string;
    apns?: string;
    /** APNS_KEY_MORE: the other product's apps' keys. */
    apnsMore?: string;
    /** "real": the machine's time instead of NOW_MS (dev.ts, which real stations sign in to). */
    clock?: "real";
    /** The grant key (its private JWK, kid "test-grant"): one made now unless given (dev.ts's RESUME keeps it). */
    grantJwk?: JsonWebKey & { kid?: string };
    /** Signing in with an email: the codes sent are kept in `mails` (and handed to this, if it is one: false, or an
     * error code, and the binding throws as Cloudflare's would). */
    mail?: true | ((message: MailMessage) => boolean | string | Promise<boolean | string>);
    /** An OpenID provider in Google's place (OIDC_ISSUER; its client a public one, without a secret),
     * its discovery, keys and token endpoint answered here; `codes` hold what it gave, as Google's do (their `sub` its). */
    oidc?: true;
    /** Status or failure mode for OIDC discovery (`/.well-known/openid-configuration`). */
    oidcDiscovery?: () => number | "wrong-issuer";
    /** Distinct origin for `authorization_endpoint` in OIDC discovery (defaults to `OIDC_ISSUER`). */
    oidcAuthorizeOrigin?: string;
    /** OIDC_ROLE_CLAIM: the provider's claim of someone's role (given by a code's `claims`). */
    oidcRoleClaim?: string;
    /** Cloudflare Access in front of the console's host (ACCESS_TEAM_DOMAIN, ACCESS_AUD): `accessToken` makes its tokens.
     * Passing `{ team?: boolean; aud?: boolean }` simulates single-sided misconfiguration. */
    access?: true | { team?: boolean; aud?: boolean };
    /** CHANGELOG_CACHE_SECONDS: in-memory cache TTL on ServiceStatus for changelog and release feeds (0 by default in tests). */
    changelogCacheSeconds?: number;
    /** Another cloud's releases its own bucket lacks some of (RELEASES_UPSTREAM, https://upstream.test/releases): its answer to each file asked there. */
    upstream?: (file: string, request: OutboundRequest) => { status: number; body?: string | Uint8Array<ArrayBuffer>; headers?: Record<string, string> };
    /** Additional comma-separated base64 Ed25519 release public keys (STILLFAIL_RELEASE_KEYS). */
    releaseKeys?: string;
    /** The other product's origins answered as that product (GUESTS, guests.ts), and the secret forwarded requests carry. */
    guests?: unknown[];
    forwardSecret?: string;
    /** A stand-in L4ES service at `origin` (L4ES_ORIGIN, https://l4es.afk.surf by default). */
    /** Its client there (L4ES_CLIENT_ID, L4ES_CLIENT_SECRET): `L4ES_CLIENT` unless said, none with `client: null`. */
    l4es?: { origin?: string; client?: { id: string; secret: string } | null; respond: (request: OutboundRequest) => Promise<{ status: number; body?: string; headers?: Record<string, string> }> | { status: number; body?: string; headers?: Record<string, string> } };
    /** Platform-managed L4ES pool JSON (`L4ES_PLATFORM_JSON`). */
    l4esPlatform?: string;
    /** Encrypted replica broker R2 config JSON (`REPLICA_R2_JSON`). */
    replicaR2?: string;
    /** A stand-in Monoid Garden service at `origin` (GARDEN_ORIGIN, https://monoid.garden by default). */
    garden?: { origin?: string; respond: (request: OutboundRequest) => Promise<{ status: number; body?: string; headers?: Record<string, string> }> | { status: number; body?: string; headers?: Record<string, string> } };
    hubIdentity?: (request: OutboundRequest) => { status: number; body?: string; headers?: Record<string, string> };
    /** Moved into another cloud (FORWARD_TO): where its requests go, answered by `push` as every other outbound one. */
    forwardTo?: string;
    /** MOVING: accounts moving between clouds (move.ts). */
    moving?: true;
    /** Push services, FCM and its token endpoint: a stand-in answering every other outbound request. */
    push?: (request: OutboundRequest) => Promise<PushAnswer> | PushAnswer;
    /** Optional direct Stripe mock at `https://stripe.example.test`. */
    stripe?: boolean | { defaultEnv?: "live" | "test" | "off"; envs?: ("live" | "test")[]; secretKeys?: Partial<Record<"live" | "test", string>> };
    /** Optional shared token for `POST /v1/internal/afk/can-delete`. */
    afkCanDeleteToken?: string;
  } = {},
) {
  const origin = options.origin ?? "https://relay.example";
  const adminOrigin = options.adminOrigin ?? "https://admin.relay.example";
  const previewOrigin = options.previewOrigin ?? "https://preview.relay.example";
  const betaOrigin = options.betaOrigin ?? "https://app.beta-domain.example";
  const shortOrigin = "https://short.example";
  const oldOrigin = options.oldOrigin ?? "https://old.relay.example";
  /** The organization console's host (ORG_ORIGIN): its /v1/ calls come to the API as on Cloudflare (wrangler.jsonc). */
  const orgOrigin = "https://org.relay.example";
  const oldAdminOrigin = options.oldAdminOrigin ?? "https://admin.old.relay.example";
  const oldPreviewOrigin = options.oldPreviewOrigin ?? "https://preview.old.relay.example";
  /** still.fail cloud's time, in seconds: what a station signs with, say. */
  const now = () => Math.floor((options.clock === "real" ? Date.now() : NOW_MS) / 1000);
  const signingKey = options.signingKey ?? randomSecret(),
    adminToken = randomSecret(),
    feedbackToken = randomSecret();
  const { publicKey, privateKey } = await (providerKeys ??= generateKeyPair("RS256"));
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: "test-google",
    alg: "RS256",
    use: "sig",
  };
  /** What the provider gave for each code: `claims` more of its ID token's (the OpenID provider's). */
  const codes = new Map<string, { nonce: string; challenge: string; sub: string; invalid?: string; claims?: Record<string, unknown>; kid?: string; header?: Record<string, unknown> }>();
  let afkActiveKid = "afk-1";
  let afkPublishedKids = [afkActiveKid];
  let afkKeysFetched = 0;
  let afkClockOffsetSec = 0;
  let afkJwksStatus = 200;
  let afkJwksGate: Promise<void> | null = null;
  let afkOnJwksFetch: ((count: number) => void) | null = null;
  let afkOnTokenFetch: (() => void) | null = null;
  const afkNow = () => now() + afkClockOffsetSec;
  const mails: MailMessage[] = [];
  // Sign in with Apple stand-in: Apple's RS256 signing key, the team's ES256 client_secret key, one-time codes and revoked refresh tokens.
  const apple = options.apple ? await (appleKeys ??= generateKeyPair("RS256")) : null;
  const applePublicJwk = apple ? { ...(await exportJWK(apple.publicKey)), kid: "test-apple", alg: "RS256", use: "sig" } : null;
  const appleTeamKey = options.apple ? await (appleTeamKeys ??= generateKeyPair("ES256", { extractable: true })) : null;
  const appleTeamPem = appleTeamKey ? await exportPKCS8(appleTeamKey.privateKey) : null;
  const appleCodes = new Map<string, { nonce: string; sub: string; email?: string; refreshToken?: string | null; emailVerified?: boolean | string; invalid?: string }>();
  const appleRevoked: { token: string; tokenTypeHint: string | null; clientId: string | null }[] = [];
  const appleToken = (claims: Record<string, unknown>, aud = "test-apple-services") =>
    new SignJWT({ email_verified: "true", is_private_email: "false", ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "test-apple" })
      .setIssuedAt(now())
      .setExpirationTime(now() + 300)
      .setIssuer("https://appleid.apple.com")
      .setAudience(aud)
      .sign(apple!.privateKey);
  const telemetryAccount = options.telemetry === "real"
    ? process.env.GCP_TELEMETRY!
    : options.telemetry
      ? JSON.stringify({ type: "service_account", project_id: "stillfail-test", client_email: `telemetry-${ulid()}@stillfail-test.iam.gserviceaccount.com`, private_key: await (telemetryPem ??= generateKeyPair("RS256", { extractable: true }).then(({ privateKey }) => exportPKCS8(privateKey))), token_uri: TELEMETRY_TOKEN_URI })
      : null;
  const grantPair = options.grantJwk ? null : await (grantKeys ??= generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true }));
  const grantJwk = options.grantJwk ? { ...options.grantJwk, kid: "test-grant" } : { ...(await exportJWK(grantPair!.privateKey)), kid: "test-grant" };
  const { d: _d, ...grantPublicFields } = grantJwk as JsonWebKey & { kid: string };
  const grantPublicJwk = options.grantJwk ? { ...grantPublicFields, kid: "test-grant" } : { ...(await exportJWK(grantPair!.publicKey)), kid: "test-grant" };
  const stripeMock = options.stripe ? createStripeMock(options.stripe === true ? {} : options.stripe, now) : null;
  const scripts = await workerScripts(options.clock === "real" ? null : NOW_MS);
  // still.fail cloud's Workers as Cloudflare runs them: the static sites on their hosts, and routes (which take
  // precedence) sending the API's and the relay's paths to theirs (cloud/wrangler*.jsonc); on each host's new name
  // and its old one.
  const hosts = [origin, oldOrigin].map((o) => new URL(o).host), adminHosts = [adminOrigin, oldAdminOrigin].map((o) => new URL(o).host), betaHost = new URL(betaOrigin).host, orgHost = new URL(orgOrigin).host, shortHost = new URL(shortOrigin).host;
  const common = { modules: true, compatibilityDate: "2026-09-08", compatibilityFlags: ["nodejs_compat"] };
  const apiBindings: Record<string, unknown> = {
        ...(options.openCore ? { TEST_OPEN_CORE: "1" } : {}),
        ...(options.ssoEnabled ? { TEST_SSO_ENABLED: "1" } : {}),
        PUBLIC_ORIGIN: origin,
        PUBLIC_ORIGIN_ALIASES: oldOrigin,
        ADMIN_ORIGIN: adminOrigin,
        ORG_ORIGIN: orgOrigin,
        ADMIN_ORIGIN_ALIASES: oldAdminOrigin,
        BETA_ORIGIN: betaOrigin,
        SHORT_ORIGINS: { [origin]: shortOrigin },
        GOOGLE_CLIENT_ID: options.noGoogle ? "" : "test-google-client",
        GOOGLE_CLIENT_SECRET: options.oidc ? "" : randomSecret(),
        ...(options.afk ? { AFK_OIDC_ISSUER: " https://afk.example.test/\n", AFK_OIDC_CLIENT_ID: " afk-client\n", AFK_OIDC_CLIENT_SECRET: "afk-secret\n", ...(options.afkName !== undefined ? { AFK_OIDC_NAME: options.afkName } : {}) } : {}),
        ...(options.afkPrimary ? { AFK_OIDC_PRIMARY: "1" } : {}),
        ...(options.apple ? { APPLE_CLIENT_ID: "test-apple-services", APPLE_TEAM_ID: "TEAMID1234", APPLE_KEY_ID: "KEYID12345", APPLE_PRIVATE_KEY: appleTeamPem! } : {}),
        ...(options.oidc ? { OIDC_ISSUER: OIDC_ISSUER, OIDC_NAME: "Example SSO", ...(options.oidcRoleClaim ? { OIDC_ROLE_CLAIM: options.oidcRoleClaim } : {}) } : {}),
        AUTH_SIGNING_KEY: signingKey,
        ...(options.allowMoved ? { ALLOW_MOVED_FOR_TESTS: "1" } : {}),
        ADMIN_TOKEN: adminToken,
        FEEDBACK_TOKEN: feedbackToken,
        ...(stripeMock ? { STRIPE_CONFIG: JSON.stringify(stripeMock.config) } : {}),
        ...(options.afkCanDeleteToken !== undefined ? { AFK_CAN_DELETE_TOKEN: options.afkCanDeleteToken } : {}),
        ADMIN_EMAIL: options.adminEmail ?? "alice@example.test",
        ...(options.access === true
          ? { ACCESS_TEAM_DOMAIN: ACCESS_TEAM, ACCESS_AUD: "test-access-aud" }
          : options.access
            ? {
                ...(options.access.team ? { ACCESS_TEAM_DOMAIN: ACCESS_TEAM } : {}),
                ...(options.access.aud ? { ACCESS_AUD: "test-access-aud" } : {}),
              }
            : {}),
        ...(options.l4es?.origin !== undefined ? { L4ES_ORIGIN: options.l4es.origin } : {}),
        ...(options.l4es && options.l4es.client !== null ? { L4ES_CLIENT_ID: (options.l4es.client ?? L4ES_CLIENT).id, L4ES_CLIENT_SECRET: (options.l4es.client ?? L4ES_CLIENT).secret } : {}),
        ...(options.l4esPlatform !== undefined ? { L4ES_PLATFORM_JSON: options.l4esPlatform } : {}),
        ...(options.replicaR2 !== undefined ? { REPLICA_R2_JSON: options.replicaR2 } : {}),
        ...(options.garden?.origin !== undefined ? { GARDEN_ORIGIN: options.garden.origin } : {}),
        ...(options.upstream ? { RELEASES_UPSTREAM: "https://upstream.test/releases" } : {}),
        ...(options.releaseKeys ? { STILLFAIL_RELEASE_KEYS: options.releaseKeys } : {}),
        CHANGELOG_CACHE_SECONDS: String(options.changelogCacheSeconds ?? 0),
        GRANT_SIGNING_JWK: JSON.stringify(grantJwk),
        ...(options.relayUrl ? { RELAY_URL: options.relayUrl } : {}),
        ...(options.statusPages ? { STATUS_PAGES: options.statusPages } : {}),
        ...(options.statusRepoId ? { STATUS_REPO_ID: options.statusRepoId } : {}),
        ...(options.ciNativeSigner ? {
          CI_NATIVE_R2_ACCOUNT_ID: "a".repeat(32),
          CI_NATIVE_R2_SIGNER: JSON.stringify(options.ciNativeSigner),
        } : {}),
        ...(options.vapid ? { VAPID_PUBLIC_KEY: options.vapid.publicKey, VAPID_PRIVATE_KEY: options.vapid.privateKey, VAPID_SUBJECT: "mailto:ops@example.test" } : {}),
        ...(options.fcm ? { FCM_SERVICE_ACCOUNT: options.fcm } : {}),
        ...(options.fcmMore ? { FCM_SERVICE_ACCOUNT_MORE: options.fcmMore } : {}),
        ...(options.apns ? { APNS_KEY: options.apns } : {}),
        ...(options.apnsMore ? { APNS_KEY_MORE: options.apnsMore } : {}),
        ...(options.guests ? { GUESTS: JSON.stringify(options.guests) } : {}),
        ...(options.forwardSecret ? { FORWARD_SECRET: options.forwardSecret } : {}),
        ...(options.forwardTo ? { FORWARD_TO: options.forwardTo } : {}),
        ...(options.moving ? { MOVING: "1" } : {}),
        ...(options.reviewAccounts ? { REVIEW_ACCOUNTS: options.reviewAccounts } : {}),
        ...(options.loginLimitTimes ? { LOGIN_LIMIT_TIMES: String(options.loginLimitTimes) } : {}),
        ...(options.l4esVolumeWaitMs !== undefined ? { L4ES_VOLUME_WAIT_MS: String(options.l4esVolumeWaitMs) } : {}),
        ...(options.mail ? { TEST_MAIL: "1" } : {}),
        ...(telemetryAccount ? { GCP_TELEMETRY: telemetryAccount } : {}),
  };
  const outboundService = async (request: any) => {
        const url = new URL(request.url);
        if (options.access && url.href === `${ACCESS_TEAM}/cdn-cgi/access/certs`) {
          return MFResponse.json({ keys: [{ ...publicJwk, kid: "test-access" }] });
        }
        if (stripeMock && url.origin === STRIPE_MOCK_ORIGIN) {
          return stripeMock.handle(request as unknown as Request) as any;
        }
        if (options.hubIdentity && url.pathname === "/.well-known/monoid-hub-identity") {
          const answer = options.hubIdentity({ url: url.href, method: request.method, headers: Object.fromEntries(request.headers), body: new Uint8Array(await request.arrayBuffer()) });
          return new MFResponse(answer.body ?? null, { status: answer.status, headers: { "content-type": "application/json", ...answer.headers } });
        }
        if (options.l4es && (options.l4es.origin ?? "https://l4es.afk.surf") === url.origin) {
          const answer = await options.l4es.respond({ url: url.href, method: request.method, headers: Object.fromEntries(request.headers), body: new Uint8Array(await request.arrayBuffer()) });
          return new MFResponse(answer.body ?? null, { status: answer.status, headers: answer.headers ?? {} });
        }
        if (options.garden && (options.garden.origin ?? "https://monoid.garden") === url.origin) {
          const answer = await options.garden.respond({ url: url.href, method: request.method, headers: Object.fromEntries(request.headers), body: new Uint8Array(await request.arrayBuffer()) });
          return new MFResponse(answer.body ?? null, { status: answer.status, headers: answer.headers ?? {} });
        }
        if (options.upstream && url.href.startsWith("https://upstream.test/releases/")) {
          const answer = options.upstream(url.pathname.slice("/releases/".length), { url: url.href, method: request.method, headers: Object.fromEntries(request.headers), body: new Uint8Array() });
          return new MFResponse(answer.body ?? null, { status: answer.status, headers: answer.headers ?? {} });
        }
        if (options.afk && url.origin === "https://afk.example.test") {
          if (url.pathname === "/.well-known/openid-configuration") {
            const status = options.afkDiscovery?.() ?? 200;
            const issuer = status === "wrong-issuer" ? "https://other.example.test" : url.origin;
            const algs = status === "wrong-alg" ? ["RS256"] : ["ML-DSA-87"];
            return MFResponse.json({
              issuer,
              authorization_endpoint: url.origin + "/authorize",
              token_endpoint: url.origin + "/token",
              jwks_uri: url.origin + "/keys",
              id_token_signing_alg_values_supported: algs,
            }, { status: typeof status === "number" ? status : 200 });
          }
          if (url.pathname === "/keys") {
            afkKeysFetched++;
            afkOnJwksFetch?.(afkKeysFetched);
            if (afkJwksGate) await afkJwksGate;
            if (afkJwksStatus !== 200) return new MFResponse(null, { status: afkJwksStatus });
            const defaults: Record<string, unknown>[] = afkPublishedKids.map((kid) => ({
              kty: "AKP",
              alg: "ML-DSA-87",
              use: "sig",
              kid,
              pub: encodeBase64Url(afkKeyPair(kid).publicKey),
            }));
            return MFResponse.json({ keys: options.afkJwks ? options.afkJwks(defaults) : defaults });
          }
          if (url.pathname === "/token") {
            const body = new URLSearchParams(await request.text());
            const code = codes.get(body.get("code") ?? "");
            codes.delete(body.get("code") ?? "");
            if (!code || body.get("client_secret") !== "afk-secret" || body.get("client_id") !== "afk-client" || await digest(body.get("code_verifier") ?? "") !== code.challenge ||
                ![origin, ...(options.guests ?? []).map(g => (g as { origin: string }).origin)].some(o => body.get("redirect_uri") === o + "/v1/auth/afk/callback")) return new MFResponse(null, { status: 401 });
            afkOnTokenFetch?.();
            const claims: Record<string, unknown> = { iss: url.origin, aud: "afk-client", iat: afkNow(), exp: afkNow() + 300, sub: code.sub, email: code.sub + "@example.test", email_verified: true, nonce: code.nonce, ...code.claims };
            if (code.invalid === "algorithm" || code.invalid === "rs256") {
              const alg = code.invalid === "algorithm" ? "HS256" : "RS256";
              const key = code.invalid === "algorithm" ? new Uint8Array(32) : privateKey;
              const token = await new SignJWT(claims).setProtectedHeader({ kid: code.kid ?? "test-google", alg, typ: "JWT", ...code.header }).sign(key);
              return MFResponse.json({ id_token: token });
            }
            const kid = code.kid ?? (code.invalid === "unknown-kid" ? "afk-unknown" : afkActiveKid);
            const kp = afkKeyPair(kid);
            const header: Record<string, unknown> = {
              alg: code.invalid === "none" ? "none" : "ML-DSA-87",
              typ: code.invalid === "typ" ? "service+jwt" : "JWT",
              kid,
              ...(code.invalid === "crit" ? { crit: ["exp"] } : {}),
              ...(code.invalid === "jwk" ? { jwk: { kty: "AKP", alg: "ML-DSA-87", pub: encodeBase64Url(kp.publicKey) } } : {}),
              ...code.header,
            };
            let idToken = signAfkIdToken(header, claims, kp.secretKey);
            if (code.invalid === "tamper-sig") {
              const [h, p, s] = idToken.split(".") as [string, string, string];
              const sig = decodeBase64UrlStrict(s)!;
              sig[0] = (sig[0]! ^ 0xff) & 0xff;
              idToken = `${h}.${p}.${encodeBase64Url(sig)}`;
            } else if (code.invalid === "short-sig") {
              const [h, p, s] = idToken.split(".") as [string, string, string];
              const sig = decodeBase64UrlStrict(s)!;
              idToken = `${h}.${p}.${encodeBase64Url(sig.subarray(0, sig.length - 1))}`;
            } else if (code.invalid === "tamper-payload") {
              const [h, , s] = idToken.split(".") as [string, string, string];
              const forged = encodeBase64Url(new TextEncoder().encode(JSON.stringify({ ...claims, email: "evil@example.test" })));
              idToken = `${h}.${forged}.${s}`;
            }
            return MFResponse.json({ id_token: idToken });
          }
        }
        if (options.oidc && url.href === `${OIDC_ISSUER}/.well-known/openid-configuration`) {
          const status = options.oidcDiscovery?.() ?? 200;
          const issuer = status === "wrong-issuer" ? "https://other.example.test" : OIDC_ISSUER;
          const authOrigin = options.oidcAuthorizeOrigin ?? OIDC_ISSUER;
          return MFResponse.json(
            { issuer, authorization_endpoint: `${authOrigin}/authorize`, token_endpoint: `${OIDC_ISSUER}/token`, jwks_uri: `${OIDC_ISSUER}/keys` },
            { status: typeof status === "number" ? status : 200 },
          );
        }
        if (options.oidc && url.href === `${OIDC_ISSUER}/keys`) return MFResponse.json({ keys: [publicJwk] });
        if (options.oidc && url.href === `${OIDC_ISSUER}/token`) {
          const body = new URLSearchParams(await request.text());
          const code = codes.get(body.get("code") ?? "");
          codes.delete(body.get("code") ?? "");
          // (a public client: it sends no secret)
          if (!code || body.has("client_secret") || (await digest(body.get("code_verifier") ?? "")) !== code.challenge || body.get("redirect_uri") !== origin + "/v1/auth/google/callback") return new MFResponse(null, { status: 401 });
          const idToken = await new SignJWT({ nonce: code.nonce, sub: code.sub, email: `${code.sub.replace(/\W/g, "")}@sso.example.test`, email_verified: true, name: `SSO ${code.sub}`, ...code.claims })
            .setProtectedHeader({ alg: "RS256", kid: "test-google" })
            .setIssuedAt(now())
            .setExpirationTime(now() + 300)
            .setIssuer(OIDC_ISSUER)
            .setAudience("test-google-client")
            .sign(privateKey);
          return MFResponse.json({ id_token: idToken });
        }
        if (url.href === "https://www.googleapis.com/oauth2/v3/certs") {
          return MFResponse.json({ keys: [publicJwk] }, { headers: { "cache-control": "max-age=3600" } });
        }
        if (options.apple && url.href === "https://appleid.apple.com/auth/keys") {
          return MFResponse.json({ keys: [applePublicJwk] }, { headers: { "cache-control": "max-age=3600" } });
        }
        if (options.apple && url.href === "https://appleid.apple.com/auth/token") {
          const body = new URLSearchParams(await request.text());
          const code = appleCodes.get(body.get("code") ?? "");
          appleCodes.delete(body.get("code") ?? "");
          const secret = await jwtVerify(body.get("client_secret") ?? "", appleTeamKey!.publicKey, {
            issuer: "TEAMID1234",
            subject: "test-apple-services",
            audience: "https://appleid.apple.com",
            currentDate: new Date(now() * 1000),
          }).catch(() => null);
          if (!code || !secret || secret.protectedHeader.kid !== "KEYID12345" || body.get("client_id") !== "test-apple-services" || body.get("redirect_uri") !== origin + "/v1/auth/apple/callback") {
            return new MFResponse(null, { status: 400 });
          }
          const idToken = await appleToken(
            {
              sub: code.sub,
              nonce: code.invalid === "nonce" ? "incorrect" : code.nonce,
              email_verified: code.invalid === "email" ? "false" : (code.emailVerified ?? "true"),
              ...(code.invalid === "noEmail" ? {} : { email: code.email ?? "apple-user@privaterelay.appleid.com" }),
            },
            code.invalid === "aud" ? "wrong" : "test-apple-services",
          );
          const refresh = code.refreshToken === undefined ? `rt-${ulid()}` : code.refreshToken;
          return MFResponse.json({ id_token: idToken, access_token: "apple-access", ...(refresh ? { refresh_token: refresh } : {}), token_type: "Bearer" });
        }
        if (options.apple && url.href === "https://appleid.apple.com/auth/revoke") {
          const body = new URLSearchParams(await request.text());
          const secret = await jwtVerify(body.get("client_secret") ?? "", appleTeamKey!.publicKey, {
            issuer: "TEAMID1234",
            subject: "test-apple-services",
            audience: "https://appleid.apple.com",
            currentDate: new Date(now() * 1000),
          }).catch(() => null);
          if (!secret || secret.protectedHeader.kid !== "KEYID12345" || body.get("client_id") !== "test-apple-services") {
            return new MFResponse(null, { status: 400 });
          }
          if (options.appleRevokeFail) return new MFResponse(null, { status: 500 });
          appleRevoked.push({ token: body.get("token") ?? "", tokenTypeHint: body.get("token_type_hint"), clientId: body.get("client_id") });
          return new MFResponse(null, { status: 200 });
        }
        if (options.telemetry === "real" && (url.origin === "https://telemetry.googleapis.com" || (url.href === "https://oauth2.googleapis.com/token" && new URLSearchParams(await request.clone().text()).get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer"))) {
          const answer = await globalThis.fetch(url, { method: request.method, headers: Object.fromEntries(request.headers), body: await request.arrayBuffer() });
          return new MFResponse(await answer.arrayBuffer(), { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
        }
        if (typeof options.telemetry === "function" && url.href === TELEMETRY_TOKEN_URI) {
          return options.telemetryToken
            ? options.telemetryToken(request as unknown as Request)
            : MFResponse.json({ access_token: "test-telemetry-token", expires_in: 3600, token_type: "Bearer" });
        }
        if (typeof options.telemetry === "function" && url.origin === "https://telemetry.googleapis.com") {
          return options.telemetry(request as unknown as Request) as any;
        }
        if (url.href === "https://oauth2.googleapis.com/token") {
          const body = new URLSearchParams(await request.text());
          const code = codes.get(body.get("code") ?? "");
          codes.delete(body.get("code") ?? "");
          if (!code || (await digest(body.get("code_verifier") ?? "")) !== code.challenge || ![origin, oldOrigin].some((o) => body.get("redirect_uri") === o + "/v1/auth/google/callback")) return new MFResponse(null, { status: 401 });
          const idToken = await new SignJWT({
            nonce: code.invalid === "nonce" ? "incorrect" : code.nonce,
            sub: code.sub,
            email: code.sub === "google-test-user" ? "test@example.test" : `${code.sub}@example.test`,
            email_verified: code.invalid !== "email",
            name: `Name of ${code.sub}`,
            picture: "https://example.test/p.png",
            ...code.claims,
          })
            .setProtectedHeader({ alg: "RS256", kid: "test-google" })
            .setIssuedAt(now())
            .setExpirationTime(now() + 300)
            .setIssuer("https://accounts.google.com")
            .setAudience(code.invalid === "aud" ? "wrong" : "test-google-client")
            .sign(privateKey);
          return MFResponse.json({ id_token: idToken });
        }
        if (url.href === "https://mail.test/send" && options.mail) {
          const message = JSON.parse(await request.text()) as MailMessage;
          const sent = options.mail === true ? true : await options.mail(message);
          if (sent !== true) return new MFResponse(sent || "E_INTERNAL_SERVER_ERROR", { status: 500 });
          mails.push(message);
          return new MFResponse(null, { status: 200 });
        }
        if (options.relay && url.origin === options.relay) {
          // Workerd networking to the real local relay uses a separate service
          // binding in the native harness; JS fetch does not proxy WebSockets.
          throw new Error("native relay requires network binding");
        }
        if (options.push) {
          const answer = await options.push({ url: url.href, method: request.method, headers: Object.fromEntries(request.headers), body: new Uint8Array(await request.arrayBuffer()) });
          return new MFResponse(answer.body ?? null, { status: answer.status, headers: { ...(answer.body ? { "content-type": "application/json" } : {}), ...answer.headers } });
        }
        throw new Error("unexpected outbound request: " + url.origin + url.pathname);
      };
  const makeMiniflare = (assetsFn: (request: Request) => Promise<Response> | Response, outboundFn: (request: any) => Promise<any>) =>
    new Miniflare(
      convertV4MiniflareOptions({
        host: "127.0.0.1",
        ...(options.port ? { port: options.port } : {}),
        log: new Log(LogLevel.ERROR),
        ...(options.persist ? { resourcePersistencePath: options.persist } : {}),
        workers: [{
          ...common,
          name: "static",
          script: scripts.static,
          bindings: { PUBLIC_ORIGIN: origin, ADMIN_ORIGIN: adminOrigin, PREVIEW_ORIGIN: previewOrigin, PUBLIC_ORIGIN_ALIASES: oldOrigin, ADMIN_ORIGIN_ALIASES: oldAdminOrigin, PREVIEW_ORIGIN_ALIASES: oldPreviewOrigin, BETA_ORIGIN: betaOrigin },
          serviceBindings: { ASSETS: assetsFn as any },
        }, {
          ...common,
          name: "relay",
          script: scripts.relay,
          routes: hosts.flatMap((host) => [`${host}/relay*`, `${host}/ping*`, `${host}/generate_204*`, `${host}/v1/admin/relay/*`]),
          bindings: { PUBLIC_ORIGIN: origin, PUBLIC_ORIGIN_ALIASES: oldOrigin, ADMIN_TOKEN: adminToken },
          serviceBindings: options.relay ? { TEST_RELAY: { external: { address: new URL(options.relay).host, http: {} } } } : {},
          durableObjects: { RELAY: { className: "Relay", useSQLite: true }, RELAY_BUDGET: { className: "RelayBudget", useSQLite: true } },
        }, {
          ...common,
          name: "api",
          modules: [
            { type: "ESModule", path: "api.js", contents: scripts.api },
            { type: "CompiledWasm", path: "rules.wasm", contents: rulesWasmBytes },
          ],
          routes: [...[...hosts, betaHost].flatMap((host) => [`${host}/v1/*`, `${host}/healthz*`, `${host}/install.sh*`, `${host}/install-tui.sh*`, `${host}/install.ps1*`, `${host}/i`, `${host}/i/*`, `${host}/ps`, `${host}/ps/*`, `${host}/releases/*`, `${host}/.well-known/*`, `${host}/__test/*`]), ...[...adminHosts, orgHost].map((host) => `${host}/v1/*`), ...[...hosts, shortHost].flatMap((host) => [`${host}/privacy*`, `${host}/en/privacy*`]), `${shortHost}/i`, `${shortHost}/i/*`, `${shortHost}/ps`, `${shortHost}/ps/*`],
          bindings: apiBindings as any,
          r2Buckets: ["RELEASES"],
          durableObjects: {
            ...Object.fromEntries(["Account", "LoginAttempt", "LoginLimiter", "Directory", "ServiceStatus", "Station", "Pairing"].map((className, i) => [["ACCOUNTS", "LOGINS", "LOGIN_LIMITS", "DIRECTORY", "SERVICE_STATUS", "STATIONS", "PAIRINGS"][i], { className, useSQLite: true }])),
            ...(options.openCore
              ? { DIRECTORY: { className: "OpenDirectory", useSQLite: true } }
              : {}),
            RELAY: { className: "Relay", scriptName: "relay", useSQLite: true },
            RELAY_BUDGET: { className: "RelayBudget", scriptName: "relay", useSQLite: true },
          },
          outboundService: outboundFn,
        }],
      }),
    );

  const reusable = Boolean(
    (process.env.NODE_TEST_CONTEXT || process.env.STILLFAIL_CLOUD_POOL_WORKER) &&
    !options.openCore &&
    !warmSlot?.busy &&
    !options.persist &&
    !options.port &&
    options.clock !== "real" &&
    !options.relay &&
    origin === DEFAULT_ORIGIN &&
    adminOrigin === DEFAULT_ADMIN_ORIGIN &&
    previewOrigin === DEFAULT_PREVIEW_ORIGIN &&
    betaOrigin === DEFAULT_BETA_ORIGIN &&
    oldOrigin === DEFAULT_OLD_ORIGIN &&
    oldAdminOrigin === DEFAULT_OLD_ADMIN_ORIGIN &&
    oldPreviewOrigin === DEFAULT_OLD_PREVIEW_ORIGIN &&
    !options.afkDiscovery &&
    !options.oidcDiscovery &&
    !options.oidcAuthorizeOrigin &&
    options.telemetry !== "real" &&
    !options.fcm &&
    !options.fcmMore &&
    !options.apnsMore &&
    !options.statusRepoId,
  );

  // Cap generations per warm workerd so accumulated SQLite DOs stay bounded in RAM across multi-file shards.
  const MAX_WARM_GENS = 36;
  let mf: Miniflare;
  let closeHarness: () => Promise<void>;
  if (reusable) {
    if (warmSlot && warmSlot.gen >= MAX_WARM_GENS) {
      const stale = warmSlot;
      warmSlot = null;
      await stale.mf.dispose();
    }
    if (!warmSlot) {
      const slot: WarmSlot = {
        mf: null as unknown as Miniflare,
        busy: true,
        gen: 0,
        outbound: outboundService,
        assets: options.assets ?? standInAssets,
      };
      slot.mf = makeMiniflare(
        (req) => (slot.assets ?? standInAssets)(req),
        (req) => {
          if (!slot.outbound) throw new Error("outbound request after harness closed");
          return slot.outbound(req);
        },
      );
      try {
        await slot.mf.ready;
      } catch (error) {
        await slot.mf.dispose();
        throw error;
      }
      warmSlot = slot;
    } else {
      warmSlot.busy = true;
    }
    const slot = warmSlot;
    const gen = `g${++slot.gen}`;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      slot.outbound = null;
      slot.assets = null;
      slot.busy = false;
    };
    const clear = RESETTABLE_API_BINDINGS.filter((k) => !(k in apiBindings));
    try {
      const resetApi = await slot.mf.dispatchFetch(origin + "/__test/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gen, env: apiBindings, clear }),
      });
      if (!resetApi.ok) throw new Error(`harness reset api: ${resetApi.status}`);
      await resetApi.body?.cancel();
      const relayWorker = (await slot.mf.getWorker("relay")) as unknown as { fetch(url: string, init?: RequestInit): Promise<Response> };
      const resetRelay = await relayWorker.fetch(origin + "/__test/relay-reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gen, adminToken }),
      });
      if (!resetRelay.ok) throw new Error(`harness reset relay: ${resetRelay.status}`);
      await resetRelay.body?.cancel();
      slot.outbound = outboundService;
      slot.assets = options.assets ?? standInAssets;
    } catch (error) {
      release();
      throw error;
    }
    mf = wrapMiniflareForGen(slot.mf, gen, release);
    closeHarness = async () => {
      try {
        const w = await slot.mf.dispatchFetch(origin + "/__test/waited");
        await w.body?.cancel();
      } catch {
        // ignore if already disposing
      } finally {
        release();
      }
    };
  } else {
    mf = makeMiniflare(options.assets ?? standInAssets, outboundService);
    try {
      await mf.ready;
    } catch (error) {
      await mf.dispose();
      throw error;
    }
    closeHarness = () => mf.dispose();
  }
  const fetch = (path: string, init?: RequestInit) => mf.dispatchFetch(origin + path, init as any);
  /** Dynamically toggles MOVING on the API Worker for move/export tests after live setup. */
  const setMoving = async (moving: boolean) => {
    const res = await fetch("/__test/moving", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ moving }) });
    if (!res.ok) throw new Error(`setMoving: ${res.status}`);
  };
  /** Returns and clears structured console.log/console.warn lines captured inside the API Worker isolate. */
  const takeLogs = async () =>
    ((await (await fetch("/__test/logs")).json()) as { logs: { level: "log" | "warn"; text: string }[] }).logs;
  /** The next calls of the releases bucket fail, as many of each method as said, as R2's do for a moment; answers the calls since last set. */
  const failBucket = async (fails: { get?: number; put?: number; list?: number } = {}) => ((await (await fetch("/__test/bucket", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fails) })).json()) as { calls: string[] }).calls;
  /** A request to the console's host. */
  const fetchAdmin = (path: string, init?: RequestInit) => mf.dispatchFetch(adminOrigin + path, init as any);
  const fetchPreview = (path: string, init?: RequestInit) => mf.dispatchFetch(previewOrigin + path, init as any);
  /** A request to the organization console's host. */
  const fetchOrg = (path: string, init?: RequestInit) => mf.dispatchFetch(orgOrigin + path, init as any);
  /** A request to the test channel's host. */
  const fetchBeta = (path: string, init?: RequestInit) => mf.dispatchFetch(betaOrigin + path, init as any);
  /** A request to a host's old name (before the rename): "main", "admin" or "preview". */
  const fetchOld = (on: "main" | "admin" | "preview", path: string, init?: RequestInit) => mf.dispatchFetch({ main: oldOrigin, admin: oldAdminOrigin, preview: oldPreviewOrigin }[on] + path, init as any);
  /** A request straight to one of the Workers ("api", "relay", "static"), whatever the routes say. */
  const fetchWorker = async (name: string, url: string, init?: RequestInit) => ((await mf.getWorker(name)) as unknown as { fetch(url: string, init?: RequestInit): Promise<Response> }).fetch(url, init);
  /** One of the API's Durable Objects, by its binding and name, with the test hooks test/worker.ts gives it. */
  // deno-lint-ignore no-explicit-any
  const object = async (binding: "DIRECTORY" | "ACCOUNTS" | "STATIONS" | "PAIRINGS" | "LOGINS", name: string): Promise<any> => {
    const namespace: any = await mf.getDurableObjectNamespace(binding, "api");
    return namespace.get(namespace.idFromName(name));
  };
  /**
   * Once what still.fail cloud tells devices' and stations' objects after a change has got there (the Directory's
   * deliveries go out as the change answers): the barrier a test waits at instead of waiting a while.
   */
  const settled = async () => (await object("DIRECTORY", "primary")).settled();
  const waited = async () => {
    const response = await fetch("/__test/waited");
    if (!response.ok) throw new Error(`waitUntil barrier: ${response.status}`);
    await response.body?.cancel();
  };
  /**
   * Once everything still.fail cloud sends on a socket for what was done or said before now has arrived: where a test
   * reads a socket. The runtime answers "ping" itself, in the socket's order. By the first pong, what the socket said
   * before has reached its object; `settled` then waits for that to be answered and for what the Directory tells; the
   * second pong comes after everything those sent.
   */
  const heard = async (ws: { send(data: string): void; addEventListener(type: "message", on: (event: { data: unknown }) => void): void; removeEventListener(type: "message", on: (event: { data: unknown }) => void): void }) => {
    const pong = () =>
      new Promise<void>((resolve) => {
        const on = (event: { data: unknown }) => {
          if (event.data !== "pong") return;
          ws.removeEventListener("message", on);
          resolve();
        };
        ws.addEventListener("message", on);
        ws.send("ping");
      });
    await pong();
    await settled();
    await pong();
  };
  async function begin(sub = "google-test-user", invalid?: string, callback = "http://127.0.0.1:32145/oauth/callback") {
    const verifier = randomSecret(),
      state = randomSecret();
    const start = new URLSearchParams({
      state,
      redirect_uri: callback,
      code_challenge: await digest(verifier),
      code_challenge_method: "S256",
    });
    let response = await fetch("/v1/auth/google/start?" + start, { redirect: "manual" });
    // With signing in by email or Apple offered, the page that asks how comes first: Google, as a browser chooses it.
    if (response.status === 200 && (options.mail || options.apple || options.afk)) {
      const id = /action="\/v1\/auth\/login\/([A-Za-z0-9_-]{43})"/.exec(await response.text())?.[1];
      const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
      response = await fetch(`/v1/auth/login/${id}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie }, body: new URLSearchParams({ csrf: cookie.split("=")[1] ?? "", via: "google" }).toString() });
    }
    if (response.status !== 302) throw new Error("login start: " + response.status);
    const google = new URL(response.headers.get("location")!);
    const googleCode = ulid();
    codes.set(googleCode, {
      nonce: google.searchParams.get("nonce")!,
      challenge: google.searchParams.get("code_challenge")!,
      sub,
      invalid,
    });
    return {
      verifier,
      state,
      callback,
      google,
      googleCode,
      cookie: response.headers.get("set-cookie")!.split(";")[0],
    };
  }
  async function complete(flow: Awaited<ReturnType<typeof begin>>, hd?: string) {
    const callback = await fetch(
      "/v1/auth/google/callback?" +
        new URLSearchParams({
          state: flow.google.searchParams.get("state")!,
          code: flow.googleCode,
          ...(hd ? { hd } : {}),
        }),
      { headers: { cookie: flow.cookie }, redirect: "manual" },
    );
    if (callback.status !== 302) throw new Error("callback: " + callback.status);
    const redirect = new URL(callback.headers.get("location")!);
    return { response: callback, redirect, code: redirect.searchParams.get("code")! };
  }
  async function exchange(flow: Awaited<ReturnType<typeof begin>>, code: string, verifier = flow.verifier) {
    return fetch("/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: flow.callback }),
    });
  }
  async function login(sub?: string) {
    const flow = await begin(sub);
    const result = await complete(flow);
    const response = await exchange(flow, result.code);
    if (response.status !== 200) throw new Error("exchange: " + response.status);
    return (await response.json()) as Tokens;
  }
  /** Calls the API as a logged-in account (on the console's host with `on: "admin"`, the test channel's with "beta"). */
  /** A token Cloudflare Access would add for `email` (Cf-Access-Jwt-Assertion); `aud` another application's, `expired`. */
  const accessToken = (email: string, made: { aud?: string; expired?: boolean; issuer?: string } = {}) =>
    new SignJWT({ email, type: "app" })
      .setProtectedHeader({ alg: "RS256", kid: "test-access" })
      .setIssuedAt(now() - 600)
      .setExpirationTime(made.expired ? now() - 60 : now() + 300)
      .setIssuer(made.issuer ?? ACCESS_TEAM)
      .setAudience(made.aud ?? "test-access-aud")
      .sign(privateKey);
  const as = (tokens: Tokens, on: "main" | "admin" | "beta" = "main") => (method: string, path: string, value?: unknown) =>
    ({ main: fetch, admin: fetchAdmin, beta: fetchBeta })[on](path, {
      method,
      headers: { authorization: `Bearer ${tokens.access_token}`, ...(value === undefined ? {} : { "content-type": "application/json" }) },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  // The relays' list, as its operator puts it (ADMIN_TOKEN).
  try {
    const listed = (options.relayUrls ?? "").split(",").map((u) => u.trim()).filter(Boolean);
    for (const url of [...Object.keys(options.relayNames ?? {}).filter((u) => !listed.includes(u)), ...listed]) {
      if (!listed.includes(url) && url !== (options.relayUrl ?? origin)) continue;
      const put = await fetch("/v1/admin/relays/put", { method: "POST", headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" }, body: JSON.stringify({ url, name: options.relayNames?.[url] ?? "" }) });
      if (put.status !== 200) throw new Error(`relay ${url} not put: ${put.status}`);
    }
  } catch (error) {
    await closeHarness();
    throw error;
  }
  return {
    mf,
    now,
    accessToken,
    origin,
    adminOrigin,
    betaOrigin,
    oldOrigin,
    oldAdminOrigin,
    as,
    grantJwk,
    grantPublicJwk,
    adminToken,
    feedbackToken,
    signingKey,
    codes,
    afk: {
      rotate(kid: string, keepOld = false) {
        afkActiveKid = kid;
        afkPublishedKids = keepOld ? [...new Set([...afkPublishedKids, kid])] : [kid];
      },
      setJwksStatus(status: number) {
        afkJwksStatus = status;
      },
      setJwksGate(gate: Promise<void> | null, onFetch?: (count: number) => void) {
        afkJwksGate = gate;
        afkOnJwksFetch = onFetch ?? null;
      },
      setOnTokenFetch(onFetch: (() => void) | null) {
        afkOnTokenFetch = onFetch;
      },
      now: afkNow,
      async advance(seconds: number) {
        afkClockOffsetSec += seconds;
        const res = await fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });
        if (!res.ok) throw new Error(`advance failed: ${res.status}`);
        await res.body?.cancel();
      },
      keysFetched: () => afkKeysFetched,
      rsaPublicJwk: () => publicJwk,
    },
    signInProof: async (sub: string) => (await object("DIRECTORY", "primary")).signInProof(sub),
    appleCodes,
    appleRevoked,
    stripe: stripeMock,
    mails,
    fetch,
    setMoving,
    takeLogs,
    failBucket,
    fetchAdmin,
    fetchPreview,
    fetchBeta,
    fetchOrg,
    fetchOld,
    fetchWorker,
    object,
    async blockAccount(sub: string, on: boolean): Promise<{ blocked: boolean }> {
      const answer = await fetch("/__test/block-account", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sub, blocked: on }),
      });
      if (!answer.ok) throw new Error(`blockAccount(${sub}, ${on}) failed: ${answer.status}`);
      return (await answer.json()) as { blocked: boolean };
    },
    settled,
    waited,
    heard,
    begin,
    complete,
    exchange,
    login,
    close: closeHarness,
  };
}

/** The static sites' files, by site (`/web/…`, `/admin/…`, `/preview/…`: see test/static-worker.ts). */
export const STAND_IN_FILES: Record<string, string> = {
  "/web/index.html": "<title>still.fail</title>",
  "/web/web.html": "<title>still.fail · web</title>",
  "/web/build.json": JSON.stringify({ version: "0.1.123", build: 123, revision: "0".repeat(40), appVersion: "123" }),
  "/web/assets/app.js": "// the web app",
  "/web/sw.js": "// the notifications' worker",
  "/web/mbui/app.js": "// the app, as app-web built it",
  "/web/mbui/host.js": "// the app's web host",
  "/web/mbui/host_webgpu.js": "// the app's webgpu host",
  "/admin/index.html": "<title>still.fail 管理后台</title>",
  "/admin/assets/console.js": "// the console",
  "/preview/_stillfail/frame.html": "<title>still.fail preview</title>",
  "/preview/_stillfail/sw.js": "// the preview's service worker",
  "/preview/404.html": "这是 still.fail 的预览地址",
};

/** Model cloud/pack-web.ts with a Brotli copy of app.js and host_webgpu.js, and a missing copy of host.js. */
const STAND_IN_PACKED: Record<string, string> = {
  "/web/mbui/app.js.br": "/web/mbui/app.js",
  "/web/mbui/host_webgpu.js.br": "/web/mbui/host_webgpu.js",
};

function standInAssets(request: Request): Response {
  const path = new URL(request.url).pathname;
  const packed = STAND_IN_PACKED[path];
  if (packed) return new MFResponse(brotliCompressSync(STAND_IN_FILES[packed]!)) as unknown as Response;
  const body = STAND_IN_FILES[path];
  const headers = path.endsWith(".html") ? { "content-type": "text/html; charset=utf-8" } : path.endsWith(".json") ? { "content-type": "application/json" } : {};
  return body === undefined ? new MFResponse("Not found", { status: 404 }) as unknown as Response : new MFResponse(body, { headers }) as unknown as Response;
}

const STRIPE_MOCK_ORIGIN = "https://stripe.example.test";

type StripeMockSub = {
  id: string;
  customer: string;
  status: string;
  price_id: string;
  current_period_end: number | null;
  cancel_at: number | null;
  cancel_at_period_end: boolean;
  ended_at: number | null;
  metadata: Record<string, string>;
};

type StripeMockSession = {
  id: string;
  url: string;
  customer: string;
  subscription: string | null;
  client_reference_id: string | null;
  price_id: string;
  success_url: string;
  cancel_url: string;
  status: "open" | "complete" | "expired";
  expires_at: number;
};

type StripeEnvStore = {
  secret_key: string;
  webhook_secret: string;
  prices: { pro_monthly: string; pro_yearly: string; team_monthly: string; team_yearly: string };
  customers: Map<string, { id: string; email: string; name: string; metadata: Record<string, string> }>;
  sessions: Map<string, StripeMockSession>;
  subscriptions: Map<string, StripeMockSub>;
  nextSeq: number;
};

function createStripeMock(opts: { defaultEnv?: "live" | "test" | "off"; envs?: ("live" | "test")[]; secretKeys?: Partial<Record<"live" | "test", string>> }, now: () => number) {
  const enabledEnvs = opts.envs ?? ["live", "test"];
  const defaultEnv = opts.defaultEnv ?? (enabledEnvs.includes("live") ? "live" : "test");
  const stores = new Map<"live" | "test", StripeEnvStore>();
  const configEnvs: Record<string, unknown> = {};
  const requests: { env: "live" | "test"; method: string; path: string; stripeVersion: string | null; idempotencyKey: string | null }[] = [];
  let failAll = false;
  let interceptor: ((env: "live" | "test", method: string, path: string, request: Request) => Promise<Response | null> | Response | null) | null = null;

  for (const env of enabledEnvs) {
    const store: StripeEnvStore = {
      secret_key: opts.secretKeys?.[env] ?? (env === "live" ? "sk_live_testkey123" : "sk_test_testkey123"),
      webhook_secret: env === "live" ? "whsec_live_secret123" : "whsec_test_secret123",
      prices: {
        pro_monthly: `price_${env}_pro_month`,
        pro_yearly: `price_${env}_pro_year`,
        team_monthly: `price_${env}_team_month`,
        team_yearly: `price_${env}_team_year`,
      },
      customers: new Map(),
      sessions: new Map(),
      subscriptions: new Map(),
      nextSeq: 1,
    };
    stores.set(env, store);
    configEnvs[env] = {
      secret_key: store.secret_key,
      webhook_secret: store.webhook_secret,
      prices: store.prices,
      api_url: STRIPE_MOCK_ORIGIN,
    };
  }

  const subToJson = (sub: StripeMockSub) => ({
    id: sub.id,
    object: "subscription",
    customer: sub.customer,
    status: sub.status,
    cancel_at: sub.cancel_at,
    cancel_at_period_end: sub.cancel_at_period_end,
    ended_at: sub.ended_at,
    metadata: sub.metadata,
    items: {
      data: [
        {
          price: { id: sub.price_id },
          current_period_end: sub.current_period_end,
        },
      ],
    },
  });

  const signWebhook = async (
    env: "live" | "test",
    payload: string | Uint8Array,
    timestampSec = now(),
    extraV1: string[] = [],
  ) => {
    const store = stores.get(env);
    if (!store) throw new Error(`stripe mock env not enabled: ${env}`);
    const enc = new TextEncoder();
    const prefix = enc.encode(`${timestampSec}.`);
    const bodyBytes = typeof payload === "string" ? enc.encode(payload) : payload;
    const message = new Uint8Array(prefix.byteLength + bodyBytes.byteLength);
    message.set(prefix, 0);
    message.set(bodyBytes, prefix.byteLength);
    const key = await crypto.subtle.importKey("raw", enc.encode(store.webhook_secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
    const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
    return [`t=${timestampSec}`, ...extraV1.map((s) => `v1=${s}`), `v1=${hex}`].join(",");
  };

  const handle = async (request: Request): Promise<Response> => {
    const auth = request.headers.get("authorization") ?? "";
    const match = [...stores.entries()].find(([, s]) => auth === `Bearer ${s.secret_key}`);
    if (!match) return MFResponse.json({ error: { message: "unauthorized" } }, { status: 401 }) as unknown as Response;
    const [env, store] = match;
    const url = new URL(request.url);
    requests.push({
      env,
      method: request.method,
      path: url.pathname,
      stripeVersion: request.headers.get("stripe-version"),
      idempotencyKey: request.headers.get("idempotency-key"),
    });
    if (failAll) return MFResponse.json({ error: { message: "stripe_down" } }, { status: 500 }) as unknown as Response;
    if (interceptor) {
      const custom = await interceptor(env, request.method, url.pathname, request);
      if (custom) return custom;
    }

    if (request.method === "POST" && url.pathname === "/v1/customers") {
      const form = new URLSearchParams(await request.text());
      const id = `cus_${env}_${store.nextSeq++}`;
      const customer = { id, email: form.get("email") ?? "", name: form.get("name") ?? "", metadata: { monoid_sub: form.get("metadata[monoid_sub]") ?? "" } };
      store.customers.set(id, customer);
      return MFResponse.json(customer) as unknown as Response;
    }
    if (request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const form = new URLSearchParams(await request.text());
      const id = `cs_${env}_${store.nextSeq++}`;
      const customer = form.get("customer") ?? "";
      const price_id = form.get("line_items[0][price]") ?? "";
      const session: StripeMockSession = {
        id,
        url: `https://checkout.stripe.example/pay/${id}`,
        customer,
        subscription: null,
        client_reference_id: form.get("client_reference_id"),
        price_id,
        success_url: form.get("success_url") ?? "",
        cancel_url: form.get("cancel_url") ?? "",
        status: "open",
        expires_at: now() + 86400,
      };
      store.sessions.set(id, session);
      return MFResponse.json({
        id: session.id,
        url: session.url,
        customer: session.customer,
        subscription: session.subscription,
        client_reference_id: session.client_reference_id,
        status: session.status,
        expires_at: session.expires_at,
      }) as unknown as Response;
    }
    const csExpireMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname);
    if (request.method === "POST" && csExpireMatch) {
      const session = store.sessions.get(decodeURIComponent(csExpireMatch[1]!));
      if (!session) return MFResponse.json({ error: { message: "not_found" } }, { status: 404 }) as unknown as Response;
      if (session.status !== "open") {
        return MFResponse.json({ error: { message: `cannot expire session in status ${session.status}` } }, { status: 400 }) as unknown as Response;
      }
      session.status = "expired";
      if (session.subscription) {
        const sub = store.subscriptions.get(session.subscription);
        if (sub && sub.status === "incomplete") sub.status = "incomplete_expired";
      }
      return MFResponse.json(session) as unknown as Response;
    }
    const csMatch = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && csMatch) {
      const session = store.sessions.get(decodeURIComponent(csMatch[1]!));
      if (!session) return MFResponse.json({ error: { message: "not_found" } }, { status: 404 }) as unknown as Response;
      return MFResponse.json(session) as unknown as Response;
    }
    if (request.method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
      const form = new URLSearchParams(await request.text());
      const id = `bps_${env}_${store.nextSeq++}`;
      return MFResponse.json({ id, url: `https://billing.stripe.example/portal/${id}?return=${encodeURIComponent(form.get("return_url") ?? "")}` }) as unknown as Response;
    }
    if (request.method === "GET" && url.pathname === "/v1/subscriptions") {
      const customer = url.searchParams.get("customer") ?? "";
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? "20") || 20));
      const startingAfter = url.searchParams.get("starting_after");
      const all = [...store.subscriptions.values()].filter((s) => s.customer === customer);
      let startIdx = 0;
      if (startingAfter) {
        const idx = all.findIndex((s) => s.id === startingAfter);
        if (idx >= 0) startIdx = idx + 1;
      }
      const slice = all.slice(startIdx, startIdx + limit);
      const has_more = startIdx + limit < all.length;
      return MFResponse.json({ object: "list", data: slice.map(subToJson), has_more }) as unknown as Response;
    }
    const subMatch = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && subMatch) {
      const sub = store.subscriptions.get(decodeURIComponent(subMatch[1]!));
      if (!sub) return MFResponse.json({ error: { message: "not_found" } }, { status: 404 }) as unknown as Response;
      return MFResponse.json(subToJson(sub)) as unknown as Response;
    }
    if (request.method === "DELETE" && subMatch) {
      const sub = store.subscriptions.get(decodeURIComponent(subMatch[1]!));
      if (!sub) return MFResponse.json({ error: { code: "resource_missing", message: "not_found" } }, { status: 404 }) as unknown as Response;
      sub.status = "canceled";
      sub.cancel_at_period_end = false;
      sub.ended_at = sub.ended_at ?? now();
      return MFResponse.json(subToJson(sub)) as unknown as Response;
    }
    return MFResponse.json({ error: { message: "not_found" } }, { status: 404 }) as unknown as Response;
  };

  return {
    config: { default_env: defaultEnv, envs: configEnvs },
    stores,
    requests,
    handle,
    signWebhook,
    completeCheckout(env: "live" | "test", sessionId: string, subOverrides: Partial<StripeMockSub> = {}) {
      const store = stores.get(env)!;
      const session = store.sessions.get(sessionId)!;
      const id = subOverrides.id ?? `sub_${env}_${store.nextSeq++}`;
      const sub: StripeMockSub = {
        id,
        customer: session.customer,
        status: subOverrides.status ?? "active",
        price_id: subOverrides.price_id ?? session.price_id,
        current_period_end: subOverrides.current_period_end ?? now() + 30 * 86400,
        cancel_at: subOverrides.cancel_at ?? null,
        cancel_at_period_end: subOverrides.cancel_at_period_end ?? false,
        ended_at: subOverrides.ended_at ?? null,
        metadata: subOverrides.metadata ?? (session.client_reference_id ? { monoid_sub: session.client_reference_id } : {}),
      };
      store.subscriptions.set(id, sub);
      session.subscription = id;
      session.status = "complete";
      return sub;
    },
    setSubscription(env: "live" | "test", sub: StripeMockSub) {
      stores.get(env)!.subscriptions.set(sub.id, sub);
    },
    setFail(next: boolean) {
      failAll = next;
    },
    setInterceptor(next: typeof interceptor) {
      interceptor = next;
    },
    jsonResponse(body: unknown, status = 200) {
      return MFResponse.json(body, { status }) as unknown as Response;
    },
  };
}

import { afkAuthorizeUrl, afkConfigured, afkIdentity, afkPrimary, afkProvider } from "./afk";
import { CLIENT_LINK_ICON, DEVICE_ICON, INFO_ICON, devicePage, escape, identityPage } from "./page";
import { cloudProduct, legalPrefix, requestLang, setCloud, tr, type Lang } from "./i18n.ts";
import { asOrigin } from "./guests.ts";
import { asProductOf } from "./here.ts";
import { appleAccount, appleAuthorizeUrl, appleConfigured, appleIdentity, appleName, sealAppleToken } from "./apple";
import { mailConfigured, sendCode } from "./mail";
import { API_KEY_RATE } from "./limits";
import { passwordAccounts, passwordIdentity } from "./password";
import {
  buildOrgOidcAuthorizationUrl,
  canonicalOrgSsoCallbackUri,
  exchangeOrgOidcCode,
  newOrgOidcPkce,
  orgSsoLoginRateKey,
  orgSsoRateKey,
  type OrgOidcAuthMethod,
  type OrgOidcConfig,
} from "./org-oidc";
import { cloudEnterprise, type OrgSsoFinalizeResult, type OrgSsoLoginConfig } from "./enterprise";
export { devicePage } from "./page";

/** An Android app's package (its intent's scheme and package): letters, digits and underscores, dotted. */
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** The page an app's browser sign-in ends on (the browser come back to the app): signed in, close it; with `app` (an
 * Android app's package) a link that brings that app back, should it not have come forward by itself. */
export function signedInPage(lang: Lang, app: string | null): Response {
  const back = app && PACKAGE.test(app) ? `<p class="links"><a class="button" href="intent://back#Intent;scheme=${app};package=${app};end">${tr(lang, "cloud.login.done.back")}</a></p>` : "";
  return devicePage(lang, tr(lang, "cloud.login.done.title"), `<p>${tr(lang, "cloud.login.done.body")}</p>${back}`);
}
import { DurableObject } from "cloudflare:workers";
import { ulid } from "ulid";
import type { Confirmed } from "./account";
import type { Env } from "./env";
import { CODE_TTL_SEC, HANDOVER_TTL_SEC, LOGIN_TTL_SEC, ORG_ID, REFRESH_RETRY_SEC, digest, googleIdentity, mailDomain, provider, providerConfigured, limited, nowSeconds, randomSecret, readText, reply, sealValue, unseal, unsealValue, validRedirect, validSecret, type EmailProof, type Identity } from "./auth";
import { IDENTITY_TOKEN_TYPE, lookupIdentityClient, signIdentityToken, validIdentityRedirect, type IdentityClient } from "./grants";

type Attempt = {
  redirect: string;
  state: string;
  challenge: string;
  name: string;
  browserHash: string;
  nonce: string;
  googleVerifier: string;
  expires: number;
  /** The origin it started on: this cloud's, or a guest's (guests.ts), whose links, cookie, Google client and name it
   * goes by. Unset: this cloud's (one from before). */
  origin?: string;
  /** waiting: a device's, its page not used yet; choosing: the page asks Google, Apple or an email; code: a code was
   * sent to `email` (plain email login, or linking a first-time Apple sign-in to an existing account); started: gone to
   * Google or Apple; posted: Apple's form_post stored, waiting for the same-site GET with the login cookie. */
  phase: "waiting" | "choosing" | "code" | "started" | "posted" | "callback" | "complete" | "used" | "cancelled";
  device?: boolean;
  /** A device's, to be approved by another app of the person's with its own session (`approveDevice`), never on a page. */
  handover?: boolean;
  /** The session that approved it, or gave up its approval: no other may approve it, give it up or learn what became
   * of it. Kept once set. */
  approvedBy?: string;
  /** How many times its session was asked for (Account.create's `Handover.issue`), written before each. */
  issue?: number;
  /** Allowlisted third-party identity client (e.g. monoid-link) and its caller-supplied nonce. Kept separate from OIDC `nonce`. */
  identityClient?: string;
  identityNonce?: string;
  /** The caller can ask AFK to show the account chooser. */
  afkPrompt?: "select_account";
  /** The selected identity provider. Google is the default. */
  provider?: "apple" | "afk";
  /** What Apple posted back, kept for the callback's GET: its code (none when cancelled) and the one-time name. */
  posted?: { code?: string; name: string };
  /** A verified Apple sign-in whose email matches an existing account: waits for email OTP before linking. */
  pendingApple?: {
    appleSub: string;
    targetSub: string;
    targetEmail: string;
    targetName: string;
    targetPicture: string;
    email: string;
    name: string;
    refreshToken: string | null;
  };
  nextPoll?: number;
  receipt?: string;
  identity?: Identity;
  proof?: EmailProof;
  codeHash?: string;
  sessionId?: string;
  /** Signed in with a password (password.ts: an account set up for it, App Store review's): its session one of many
   * people's, the oldest let go when they are too many (Account.create's `shared`). */
  shared?: boolean;
  /** Signing in with an email: where the code went, the code's hash (with the attempt's id), until when it holds and how
   * many wrong ones were typed. */
  email?: string;
  mailCode?: string;
  mailExpires?: number;
  tries?: number;
  /** When the last code was sent (seconds): another waits RESEND_SEC after it. */
  mailSent?: number;
  /** The language the sign-in began in (its page's ?lang=, else its browser's), which every page and mail after it
   * keeps: a form posted back names none, and a browser's own may not be the one the app asked for. Unset: one from
   * before, each page in its request's. */
  lang?: Lang;
  /** Custom OIDC authorization_endpoint origin present in the last rendered page's CSP `form-action`. */
  oidcOrigin?: string;
  /** AFK authorization_endpoint origin present in the last rendered page's CSP `form-action`. */
  afkOrigin?: string;
  /** Enterprise org SSO step-up attempt (reuses LoginAttempt without altering Account Session/Claims). */
  orgSso?: {
    org: string;
    gen: number;
    sub: string;
    sid: string;
    issuer: string;
    redirect: string;
    verifier: string;
    nonce: string;
    purpose?: "verify" | "test";
  };
  /** One-step enterprise org SSO login state before callback completes. */
  orgSsoLogin?: {
    state: string;
    org: string;
    orgName: string;
    label: string;
    issuer: string;
    gen: number;
    domains: string[];
    email?: string;
    verifier: string;
    nonce: string;
  };
  /** Verified IdP identity awaiting one-time email OTP binding for first-time company SSO login. */
  pendingOrgSso?: {
    org: string;
    orgName: string;
    label: string;
    issuer: string;
    gen: number;
    oidcSub: string;
    oidcEmail?: string;
    domains: string[];
    hintEmail?: string;
    targetSub?: string;
    targetEmail?: string;
    targetName?: string;
    targetPicture?: string;
  };
  /** Carried from callback/OTP completion to `exchange()`/`pollDevice()` for atomic post-create proof/link finalization. */
  orgSsoGrant?: {
    org: string;
    gen: number;
    issuer: string;
    oidcSub: string;
    oidcEmail?: string;
    linkFirstTime: boolean;
  };
};

/** Company SSO icon mark (18x18 building glyph), matching Apple/Google button mark geometry. */
const ORG_SSO_MARK =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 21v-4h6v4"/><path d="M8 7h.01M12 7h.01M16 7h.01M8 11h.01M12 11h.01M16 11h.01"/></svg>';

function toOrgOidcConfig(env: Env, cfg: { issuer: string; clientId: string; clientSecret: string; authMethod: OrgOidcAuthMethod; scopes?: string }): OrgOidcConfig {
  return {
    issuer: cfg.issuer,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    authMethod: cfg.authMethod,
    ...(cfg.scopes?.trim() ? { scopes: cfg.scopes.trim() } : {}),
    ...(env.ORG_SSO_ALLOW_LOOPBACK === "1" ? { allowInsecureLoopback: true } : {}),
  };
}

function orgSsoRefusalMessage(lang: Lang, code: string): string {
  if (code === "domain_not_allowed") return tr(lang, "cloud.login.orgSso.domainNotAllowed");
  if (code === "not_org_member" || code === "member_suspended" || code === "account_blocked") return tr(lang, "cloud.login.orgSso.notMember");
  if (code === "sso_identity_taken") return tr(lang, "cloud.login.orgSso.linkTaken");
  if (code === "sso_identity_mismatch") return tr(lang, "cloud.login.orgSso.linkMismatch");
  return tr(lang, "cloud.login.orgSso.refused");
}

function clearOrgSsoState(attempt: Attempt): void {
  delete attempt.orgSsoLogin;
  delete attempt.pendingOrgSso;
  delete attempt.orgSsoGrant;
}

function emailDomainOf(email: string): string | undefined {
  const at = email.indexOf("@");
  if (at <= 0 || email.indexOf("@", at + 1) !== -1) return undefined;
  return mailDomain(email.slice(at + 1));
}

/** Google's "G", in its own colours, before 使用 Google 账号继续 (as Google's sign-in buttons have it). */
const GOOGLE_MARK =
  '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

/** Apple's logo mark, in current text colour, before 使用 Apple 账号继续. */
const APPLE_MARK =
  '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M17.05 20.28c-.98.95-2.05.88-3.08.4-1.09-.5-2.08-.48-3.24 0-1.44.62-2.2.44-3.06-.4C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z"/></svg>';

const AFK_MARK =
  '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><path fill="currentColor" d="M9 1 1 16h4l4-8 4 8h4z"/></svg>';

/** Wrong codes a code takes before the sign-in ends. */
const CODE_TRIES = 5;
/** Seconds after a code is sent before another may be (the page counts them down): one email takes five an hour
 * (LoginLimiter.consumeMail), which a few quick clicks of 重新发送 would otherwise use up. */
const RESEND_SEC = 60;
const EMAIL = /^[^\s@]{1,64}@[^\s@.][^\s@]{0,189}$/;

/** Six digits, each as likely. */
function newMailCode(): string {
  for (;;) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0]!;
    // 4 294 000 000 is a multiple of a million: the rest would make the low codes likelier.
    if (n < 4_294_000_000) return String(n % 1_000_000).padStart(6, "0");
  }
}

function cookieName(origin: string, id: string) {
  return `${origin.startsWith("https:") ? "__Host-" : ""}zork_login_${id}`;
}
function cookie(origin: string, id: string, value: string, age: number) {
  return `${cookieName(origin, id)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${origin.startsWith("https:") ? "; Secure" : ""}`;
}
function cookieOf(request: Request, origin: string, id: string): string {
  return (
    (request.headers.get("cookie") ?? "")
      .split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith(cookieName(origin, id) + "="))
      ?.split("=")[1] ?? ""
  );
}
/** What a page's form-action lists for a login's return (auth.ts validRedirect): an app's scheme, else the origin. */
export function returnSource(redirect: string): string | undefined {
  try {
    const url = new URL(redirect);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : url.protocol;
  } catch {
    return undefined;
  }
}

function redirect(location: string, cookies: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "set-cookie": cookies,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}
/** A link to one of the legal pages on the current product's site (terms, privacy; en/ the English), opened beside the sign-in. */
function legalLink(lang: Lang, page: "terms" | "privacy"): string {
  const site = cloudProduct().id === "monoid" ? "https://monoid.build" : "https://still.fail";
  return `<a href="${site}/${legalPrefix(lang)}${page}" target="_blank" rel="noopener">${tr(lang, `cloud.login.choose.${page}`)}</a>`;
}

/** Where a sign-in that ended can be begun again: the web page it came from (an https callback the cloud lets a
 * sign-in return to), never an app's scheme or a loopback listener, whose sign-in starts again in the app. */
function againFrom(env: Env, redirect: string | undefined): string | undefined {
  if (!redirect || !validRedirect(env, redirect)) return undefined;
  const source = returnSource(redirect);
  return source?.startsWith("https://") ? source : undefined;
}

/** The page of a sign-in that ended (`title` says why): where it began, a button that begins it again. */
function endedPage(lang: Lang, title: string, again?: string, cookies?: string, client?: IdentityClient | null): Response {
  if (client) {
    const heading = tr(lang, title);
    const body = tr(lang, "cloud.login.identity.endedBody", { client: `<strong>${escape(client.displayName)}</strong>` });
    const button = again ? `<div class="action"><a class="button primary" href="${escape(again)}/login">${tr(lang, "cloud.login.ended.again")}</a></div>` : "";
    return identityPage(
      lang,
      heading,
      `<div class="state-icon info">${INFO_ICON}</div><h1>${escape(heading)}</h1><p class="subtitle">${body}</p>${button}`,
      { idpLabel: tr(lang, "cloud.login.identity.idp"), cookies },
    );
  }
  const button = again ? `<p class="links"><a class="button" href="${escape(again)}/login">${tr(lang, "cloud.login.ended.again")}</a></p>` : "";
  return devicePage(lang, tr(lang, title), `<p>${tr(lang, "cloud.login.ended.body")}</p>${button}`, cookies);
}

/** One login attempt, single-use callback and PKCE code, removed on its alarm. */
export class LoginAttempt extends DurableObject<Env> {
  /** The cloud as it is on the attempt's origin (guests.ts `asOrigin`), for what is being answered (`#as`). */
  #env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // (its pages' and mails' words name its product)
    setCloud(env.PUBLIC_ORIGIN);
    this.#env = env;
  }

  /** Whether enterprise one-step org SSO login is enabled in this Durable Object (overridden by enterprise overlays because `cloudContext` ALS does not cross DO RPC boundaries). */
  protected orgSsoEnabled(): boolean {
    return cloudEnterprise().ssoEnabled === true;
  }

  /** `run` as answered on `origin` (this cloud's when unset): its links, cookie and Google client, its product's words. */
  #as<T>(origin: string | undefined, run: () => Promise<T>): Promise<T> {
    this.#env = asOrigin(this.env, origin ?? this.#env.PUBLIC_ORIGIN);
    return asProductOf(this.#env.PUBLIC_ORIGIN, run);
  }

  /** The origin the attempt kept started on. */
  #kept(): string | undefined {
    return this.ctx.storage.kv.get<Attempt>("attempt")?.origin;
  }

  private async google(id: string, attempt: Attempt, browser: string): Promise<Response> {
    const url = new URL((await provider(this.#env)).authorization);
    for (const [key, value] of Object.entries({
      client_id: this.#env.GOOGLE_CLIENT_ID,
      redirect_uri: `${this.#env.PUBLIC_ORIGIN}/v1/auth/google/callback`,
      response_type: "code",
      scope: "openid email profile",
      state: id,
      prompt: "select_account",
      nonce: attempt.nonce,
      code_challenge_method: "S256",
      code_challenge: await digest(attempt.googleVerifier),
    }))
      url.searchParams.set(key, value);
    return redirect(url.toString(), cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC));
  }
  private async afk(id: string, attempt: Attempt, browser: string): Promise<Response> {
    const origin = this.#env.PUBLIC_ORIGIN;
    const url = await afkAuthorizeUrl(this.#env, id, attempt.googleVerifier, attempt.nonce, origin, attempt.afkPrompt);
    return redirect(url, cookie(origin, id, browser, LOGIN_TTL_SEC));
  }
  private afkUnavailable(lang: Lang): string {
    return tr(lang, "cloud.login.afk.unavailable", { name: this.#env.AFK_OIDC_NAME || "AFK" });
  }
  private providerUnavailable(lang: Lang): string {
    const issuer = this.#env.OIDC_ISSUER?.trim();
    const parsed = issuer ? URL.parse(issuer) : null;
    const name = !issuer || parsed?.origin === "https://accounts.google.com"
      ? "Google"
      : this.#env.OIDC_NAME?.trim() || parsed?.host || "OIDC";
    return tr(lang, "cloud.login.afk.unavailable", { name });
  }
  private hasOtherLoginMethods(): boolean {
    return providerConfigured(this.#env) || appleConfigured(this.#env) || mailConfigured(this.env) || passwordAccounts(this.#env).length > 0;
  }
  private apple(id: string, attempt: Attempt, browser: string): Response {
    return redirect(appleAuthorizeUrl(this.#env, id, attempt.nonce, this.#env.PUBLIC_ORIGIN), cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC));
  }

  private identityClientOf(attempt: Attempt): IdentityClient | null {
    return attempt.identityClient ? lookupIdentityClient(attempt.identityClient) : null;
  }

  private mailClientName(attempt: Attempt): string {
    const client = this.identityClientOf(attempt);
    if (!client) return attempt.device ? attempt.name : "";
    if (!attempt.device || !attempt.name) return client.displayName;
    return attempt.name.toLowerCase().includes(client.displayName.toLowerCase())
      ? attempt.name
      : `${client.displayName} (${attempt.name})`;
  }

  private identityScopeFoot(lang: Lang, client: IdentityClient, includeAutoCreate: boolean): string {
    const key = includeAutoCreate ? "cloud.login.identity.noticeCreate" : "cloud.login.identity.notice";
    return tr(lang, key, { client: `<strong>${escape(client.displayName)}</strong>` });
  }

  private identityLegalOut(lang: Lang): string {
    return tr(lang, "cloud.login.choose.agree", { terms: legalLink(lang, "terms"), privacy: legalLink(lang, "privacy") });
  }

  private identityAppHead(title: string, deviceName?: string): string {
    const device = deviceName ? `<div class="device-row">${DEVICE_ICON}<span>${deviceName}</span></div>` : "";
    return `<div class="app-head"><span class="app-badge">${CLIENT_LINK_ICON}</span><h1>${escape(title)}</h1></div>${device}`;
  }

  private async issueIdentityResponse(attempt: Attempt): Promise<Response> {
    const client = this.identityClientOf(attempt);
    if (!client || !attempt.identityNonce || !validSecret(attempt.identityNonce) || !attempt.identity) {
      return reply({ error: "invalid_grant" }, 401);
    }
    const sub = attempt.identity.sub;
    const [accountStatus, dirProfile] = await Promise.all([
      this.env.ACCOUNTS.getByName(sub).identityStatus(),
      this.env.DIRECTORY.getByName("primary").identityProfile(sub),
    ]);
    const staleAccount = Boolean(
      accountStatus?.instanceId && dirProfile?.instanceId && accountStatus.instanceId !== dirProfile.instanceId,
    );
    const effectiveAccount = staleAccount ? null : accountStatus;
    if (effectiveAccount?.blocked || dirProfile?.blocked) return reply({ error: "account_blocked" }, 403);
    const name = dirProfile?.name || effectiveAccount?.name || attempt.identity.name || "";
    const signed = await signIdentityToken(this.env, {
      audience: client.audience,
      sub,
      name,
      nonce: attempt.identityNonce,
    });
    return reply({
      identity_token: signed.identity_token,
      token_type: IDENTITY_TOKEN_TYPE,
      audience: signed.audience,
      expires_at: signed.expires_at,
      subject: sub,
      name,
    });
  }

  async startDevice(id: string, challenge: string, name: string, origin?: string, identity?: { clientId: string; nonce: string }, handover = false): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(origin, async () => {
      if (this.ctx.storage.kv.get("attempt")) return reply({ error: "login_exists" }, 409);
      const client = identity ? lookupIdentityClient(identity.clientId) : null;
      if (identity && (!client || !validSecret(identity.nonce))) return reply({ error: "invalid_login" }, 400);
      if (!validSecret(id) || !validSecret(challenge) || !name.trim() || name.length > 80 || (handover && identity)) return reply({ error: "invalid_login" }, 400);
      const attempt: Attempt = {
        redirect: "",
        state: id,
        challenge,
        name,
        browserHash: "",
        nonce: randomSecret(),
        googleVerifier: randomSecret(),
        expires: nowSeconds() + LOGIN_TTL_SEC,
        phase: "waiting",
        device: true,
        ...(handover ? { handover } : {}),
        origin: this.#env.PUBLIC_ORIGIN,
        ...(client && identity ? { identityClient: client.id, identityNonce: identity.nonce } : {}),
      };
      this.ctx.storage.kv.put("attempt", attempt);
      await this.ctx.storage.setAlarm(attempt.expires * 1000);
      return reply({
        verification_uri: `${this.#env.PUBLIC_ORIGIN}/v1/auth/device/${id}`,
        expires_at: attempt.expires,
        interval: 3,
        // (said back: a cloud from before this answers without it, and the app signs in the usual way)
        ...(handover ? { handover } : {}),
      });
    }));
  }
  /**
   * What approving a device's sign-in and giving that up ask first, in this order: whose session asks (401), the
   * attempt (410: there is none to approve, whatever the reason), then whose approval it is (403). So whoever is not
   * signed in learns nothing of an attempt, and another session nothing of what became of it.
   */
  private async approver(challenge: string, token: string, sub: string): Promise<Response | { attempt: Attempt; by: Confirmed }> {
    const by = await this.env.ACCOUNTS.getByName(sub).confirmRefresh(token);
    if (!by) return reply({ error: "invalid_session" }, 401);
    // (an account set up for a password is several people's: none of them signs another in)
    if (by.identity.sub.startsWith("pw-")) return reply({ error: "account_not_allowed" }, 403);
    const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
    if (!attempt?.handover || attempt.expires <= nowSeconds() || attempt.challenge !== challenge) return reply({ error: "login_gone" }, 410);
    if (attempt.approvedBy !== undefined && attempt.approvedBy !== by.sid) return reply({ error: "not_approver" }, 403);
    return { attempt, by };
  }
  /** Another app of the person's, signed in with `token`, lets this device in as its own account. Asked again it says
   * the same, for no longer. */
  async approveDevice(challenge: string, token: string, sub: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(this.#kept(), async () => {
      const asked = await this.approver(challenge, token, sub);
      if (asked instanceof Response) return asked;
      const { attempt, by } = asked;
      if (attempt.phase === "used") return reply({ error: "already_used" }, 409);
      if (attempt.phase !== "waiting" && attempt.phase !== "complete") return reply({ error: "login_cancelled" }, 409);
      if (attempt.phase === "waiting") {
        if (by.full) return reply({ error: "too_many_sessions" }, 409);
        attempt.identity = by.identity;
        attempt.sessionId = ulid();
        attempt.approvedBy = by.sid;
        attempt.phase = "complete";
        attempt.expires = nowSeconds() + HANDOVER_TTL_SEC;
        this.ctx.storage.kv.put("attempt", attempt);
        await this.ctx.storage.setAlarm(attempt.expires * 1000); // timer: a deadline, when the approved sign-in is let go of
      }
      return reply({ approved: true, expires_at: attempt.expires });
    }));
  }
  /** The approval given up before the device took it: nobody signs in with it any more. One not approved yet is ended
   * too, as the approval may be on its way. */
  async revokeApproval(challenge: string, token: string, sub: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(this.#kept(), async () => {
      const asked = await this.approver(challenge, token, sub);
      if (asked instanceof Response) return asked;
      const { attempt, by } = asked;
      if (attempt.phase === "used") return reply({ error: "already_used" }, 409);
      if (attempt.phase !== "cancelled") {
        // (a session made whose answer never went out, or still being made: let go of, and not made later)
        if (attempt.issue && attempt.identity && attempt.sessionId) await this.env.ACCOUNTS.getByName(attempt.identity.sub).discard(attempt.sessionId);
        attempt.phase = "cancelled";
        attempt.approvedBy = by.sid;
        this.ctx.storage.kv.put("attempt", attempt);
      }
      return reply({ revoked: true });
    }));
  }
  /** Fail-open probe so an older Directory during rolling deploys cannot break the sign-in page. */
  private async safeHasOrgSsoLogin(): Promise<boolean> {
    if (!this.orgSsoEnabled()) return false;
    try {
      return await this.env.DIRECTORY.getByName("primary").hasOrgSsoLogin();
    } catch {
      return false;
    }
  }

  async authorizeDevice(id: string, request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(new URL(request.url).origin, async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      const lang = request.method === "GET" ? requestLang(request) : (attempt?.lang ?? requestLang(request));
      if (!attempt?.device || attempt.handover || attempt.expires <= nowSeconds() || attempt.phase !== "waiting") return endedPage(lang, "cloud.login.ended.title", undefined, undefined, attempt ? this.identityClientOf(attempt) : null);
      if (request.method === "GET") {
        const browser = randomSecret();
        attempt.browserHash = await digest(browser);
        attempt.lang = lang;
        this.ctx.storage.kv.put("attempt", attempt);
        const hasOrgSso = !attempt.identityClient && await this.safeHasOrgSsoLogin();
        if (afkPrimary(this.#env)) {
          const page = await this.renderDevicePage(lang, id, attempt, browser);
          if (attempt.afkOrigin || (!this.hasOtherLoginMethods() && !hasOrgSso)) return page;
          return this.choosePage(lang, id, attempt, browser, "", this.afkUnavailable(lang), { afkFailed: true });
        }
        if (afkConfigured(this.#env) || mailConfigured(this.env) || appleConfigured(this.#env) || hasOrgSso) return this.choosePage(lang, id, attempt, browser);
        return this.renderDevicePage(lang, id, attempt, browser);
      }
      const browser = cookieOf(request, this.#env.PUBLIC_ORIGIN, id);
      try {
        if (request.headers.get("origin") !== this.#env.PUBLIC_ORIGIN || request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return reply({ error: "invalid_login_state" }, 400);
        const csrf = new URLSearchParams(await readText(request, 1024)).get("csrf");
        if (!validSecret(browser) || csrf !== browser || (await digest(browser)) !== attempt.browserHash) return reply({ error: "invalid_login_state" }, 400);
      } catch {
        return reply({ error: "invalid_login_state" }, 400);
      }
      if (afkPrimary(this.#env)) {
        let response: Response;
        try {
          response = await this.afk(id, attempt, browser);
        } catch {
          const hasOrgSso = !attempt.identityClient && await this.safeHasOrgSsoLogin();
          if (this.hasOtherLoginMethods() || hasOrgSso) {
            return this.choosePage(lang, id, attempt, browser, "", this.afkUnavailable(lang), { afkFailed: true, status: 503 });
          }
          return this.renderDevicePage(lang, id, attempt, browser, { afkFailed: true }, 503);
        }
        const authOrigin = new URL(response.headers.get("location")!).origin;
        if (attempt.afkOrigin !== authOrigin) {
          return this.renderDevicePage(lang, id, attempt, browser);
        }
        attempt.provider = "afk";
        attempt.phase = "started";
        this.ctx.storage.kv.put("attempt", attempt);
        return response;
      }
      let response: Response;
      try {
        response = await this.google(id, attempt, browser);
      } catch {
        return this.renderDevicePage(lang, id, attempt, browser, { oidcFailed: true }, 503);
      }
      const authOrigin = new URL(response.headers.get("location")!).origin;
      if (this.#env.OIDC_ISSUER && authOrigin !== "https://accounts.google.com" && attempt.oidcOrigin !== authOrigin) {
        return this.renderDevicePage(lang, id, attempt, browser);
      }
      attempt.phase = "started";
      this.ctx.storage.kv.put("attempt", attempt);
      return response;
    }));
  }
  async cancelDevice(verifier: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(this.#kept(), async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      if (!attempt?.device || attempt.expires <= nowSeconds() || !validSecret(verifier) || (await digest(verifier)) !== attempt.challenge) return reply({ error: "invalid_grant" }, 401);
      if (attempt.receipt && attempt.identity && !attempt.identityClient) {
        const tokens = (await unseal(this.env, attempt.receipt)) as { refresh_token: string };
        const result = await this.env.ACCOUNTS.getByName(attempt.identity.sub).logout(tokens.refresh_token, false);
        if (!result.ok) return result;
      } else if (attempt.phase !== "cancelled" && attempt.handover && attempt.issue && attempt.identity && attempt.sessionId) {
        // (a session made whose answer was never written down: nobody has its credential, and nobody asks for it now)
        await this.env.ACCOUNTS.getByName(attempt.identity.sub).discard(attempt.sessionId);
      }
      attempt.phase = "cancelled";
      delete attempt.receipt;
      this.ctx.storage.kv.put("attempt", attempt);
      return reply({ cancelled: true });
    }));
  }
  async pollDevice(verifier: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(this.#kept(), async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      if (!attempt?.device || attempt.expires <= nowSeconds() || !validSecret(verifier) || (await digest(verifier)) !== attempt.challenge) return reply({ error: "invalid_grant" }, 401);
      if (attempt.phase === "cancelled") return reply({ error: "login_cancelled" }, 403);
      if (attempt.phase === "used") return attempt.receipt ? reply(await unsealValue<unknown>(this.env, attempt.receipt)) : reply({ error: "invalid_grant" }, 401);
      if (attempt.phase !== "complete") {
        if ((attempt.nextPoll ?? 0) > nowSeconds()) return limited(3);
        attempt.nextPoll = nowSeconds() + 3;
        this.ctx.storage.kv.put("attempt", attempt);
        return reply({ pending: true }, 202);
      }
      if (!attempt.identity || !attempt.sessionId) return reply({ error: "invalid_grant" }, 401);
      if (attempt.handover) {
        attempt.issue = (attempt.issue ?? 0) + 1;
        this.ctx.storage.kv.put("attempt", attempt);
        await this.ctx.storage.sync();
      }
      const handover = attempt.handover && attempt.approvedBy !== undefined ? { approvedBy: attempt.approvedBy, issue: attempt.issue ?? 0 } : undefined;
      const result = attempt.identityClient
        ? await this.issueIdentityResponse(attempt)
        : await this.env.ACCOUNTS.getByName(attempt.identity.sub).create(attempt.identity, attempt.sessionId, attempt.name, attempt.shared, attempt.proof, handover, attempt.orgSsoGrant?.org);
      if (result.ok) {
        if (!attempt.identityClient && attempt.orgSsoGrant) {
          const g = attempt.orgSsoGrant;
          let finalized: OrgSsoFinalizeResult;
          try {
            finalized = await this.env.DIRECTORY.getByName("primary").finalizeOrgSsoLogin({
              org: g.org,
              gen: g.gen,
              issuer: g.issuer,
              oidcSub: g.oidcSub,
              ...(g.oidcEmail !== undefined ? { oidcEmail: g.oidcEmail } : {}),
              sub: attempt.identity.sub,
              sid: attempt.sessionId,
              linkFirstTime: g.linkFirstTime,
            });
          } catch {
            finalized = { ok: false, code: "sso_login_failed" };
          }
          if (!finalized.ok) {
            await this.env.ACCOUNTS.getByName(attempt.identity.sub).discard(attempt.sessionId);
            attempt.phase = "cancelled";
            delete attempt.receipt;
            this.ctx.storage.kv.put("attempt", attempt);
            return reply({ error: finalized.code || "sso_login_failed" }, 401);
          }
        }
        const body = await result.json();
        const now = nowSeconds();
        attempt.receipt = await sealValue(this.env, body, now + (handover ? HANDOVER_TTL_SEC : REFRESH_RETRY_SEC));
        attempt.phase = "used";
        attempt.expires = now + (handover ? HANDOVER_TTL_SEC : CODE_TTL_SEC);
        this.ctx.storage.kv.put("attempt", attempt);
        await this.ctx.storage.setAlarm(attempt.expires * 1000);
        return reply(body);
      }
      return result;
    }));
  }
  async start(
    id: string,
    params: { redirect: string; state: string; challenge: string; name: string },
    request: Request,
    provider?: "apple" | "afk",
    identity?: { clientId: string; nonce: string },
    orgSsoOpts?: { config: OrgSsoLoginConfig | null; invalid?: boolean },
  ): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(new URL(request.url).origin, async () => {
      if (this.ctx.storage.kv.get("attempt")) return reply({ error: "login_exists" }, 409);
      const client = identity ? lookupIdentityClient(identity.clientId) : null;
      const validTarget = identity
        ? Boolean(client && validSecret(identity.nonce) && validIdentityRedirect(client, params.redirect))
        : validRedirect(this.#env, params.redirect);
      if (!validSecret(id) || !validTarget || !validSecret(params.state) || !validSecret(params.challenge) || params.name.length > 80) return reply({ error: "invalid_login" }, 400);
      const browser = randomSecret();
      const reqUrl = new URL(request.url);
      const forceChoose = reqUrl.searchParams.get("choose") === "1";
      const ssoEnabled = !client && this.orgSsoEnabled();
      const directOrgSso = !provider && ssoEnabled ? (orgSsoOpts?.config ?? null) : null;
      const invalidOrgSso = Boolean(!provider && !directOrgSso && orgSsoOpts?.invalid && ssoEnabled);
      const directAfk = !directOrgSso && !invalidOrgSso && (provider === "afk" || (!provider && !forceChoose && afkPrimary(this.#env)));
      const effectiveProvider = directAfk ? "afk" : provider;
      const hasOrgSso = Boolean(directOrgSso || (!client && await this.safeHasOrgSsoLogin()));
      const choosing = !effectiveProvider && !directOrgSso && (afkConfigured(this.#env) || mailConfigured(this.env) || appleConfigured(this.#env) || hasOrgSso || invalidOrgSso);
      const attempt: Attempt = {
        ...params,
        browserHash: await digest(browser),
        nonce: randomSecret(),
        googleVerifier: randomSecret(),
        expires: nowSeconds() + LOGIN_TTL_SEC,
        phase: choosing ? "choosing" : "started",
        origin: this.#env.PUBLIC_ORIGIN,
        lang: requestLang(request),
        ...(effectiveProvider ? { provider: effectiveProvider } : {}),
        ...(client && identity ? { identityClient: client.id, identityNonce: identity.nonce } : {}),
      };
      if (effectiveProvider !== "apple" && reqUrl.searchParams.get("prompt") === "select_account") {
        attempt.afkPrompt = "select_account";
      }
      // Save a direct AFK or Org SSO attempt only once the browser has a redirect or a form it can use.
      let response: Response | undefined;
      if (directOrgSso) {
        const pkce = newOrgOidcPkce();
        attempt.orgSsoLogin = {
          state: id,
          org: directOrgSso.org,
          orgName: directOrgSso.orgName,
          label: directOrgSso.label,
          issuer: directOrgSso.issuer,
          gen: directOrgSso.gen,
          domains: directOrgSso.domains,
          verifier: pkce.codeVerifier,
          nonce: pkce.nonce,
        };
        try {
          const authUrl = await buildOrgOidcAuthorizationUrl(toOrgOidcConfig(this.env, directOrgSso), {
            redirectUri: canonicalOrgSsoCallbackUri(this.env),
            state: id,
            nonce: pkce.nonce,
            codeVerifier: pkce.codeVerifier,
          });
          attempt.phase = "started";
          response = redirect(authUrl, cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC));
        } catch {
          clearOrgSsoState(attempt);
          attempt.phase = "choosing";
          response = await this.choosePage(attempt.lang!, id, attempt, browser, "", tr(attempt.lang!, "cloud.login.orgSso.unavailable"));
        }
      } else if (invalidOrgSso) {
        response = await this.choosePage(attempt.lang!, id, attempt, browser, "", tr(attempt.lang!, "cloud.login.orgSso.unavailable"));
      } else if (effectiveProvider === "afk") {
        try {
          response = await this.afk(id, attempt, browser);
        } catch {
          const message = this.afkUnavailable(attempt.lang!);
          attempt.phase = "choosing";
          delete attempt.provider;
          try {
            response = await this.choosePage(attempt.lang!, id, attempt, browser, "", message, { afkFailed: true });
          } catch {
            return reply({ error: "afk_login_unavailable", message }, 503);
          }
        }
      }
      if (!effectiveProvider && !choosing && !directOrgSso) {
        try {
          response = await this.google(id, attempt, browser);
        } catch {
          return reply({ error: "oidc_login_unavailable", message: this.providerUnavailable(attempt.lang!) }, 503);
        }
      }
      if (!response && effectiveProvider !== "apple") {
        response = await this.choosePage(attempt.lang!, id, attempt, browser);
      }
      this.ctx.storage.kv.put("attempt", attempt);
      await this.ctx.storage.setAlarm(attempt.expires * 1000);
      if (response) return response;
      return this.apple(id, attempt, browser);
    }));
  }

  /**
   * Apple's form_post callback arrives cross-site without the SameSite=Lax login cookie.
   * Store the one-time authorization code and name, then 303 to the same-site GET callback which carries the cookie.
   */
  async applePosted(id: string, form: { code: string | null; error: boolean; user: string | null }, origin?: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(this.#kept() ?? origin, async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      if (!attempt || attempt.provider !== "apple" || attempt.expires <= nowSeconds() || attempt.phase !== "started") return reply({ error: "invalid_login_state" }, 400);
      let user: unknown;
      try {
        user = JSON.parse(form.user ?? "null");
      } catch {
        // Ignore malformed optional user JSON.
      }
      attempt.posted = { ...(form.code && form.code.length <= 4096 && !form.error ? { code: form.code } : {}), name: appleName(user) };
      attempt.phase = "posted";
      this.ctx.storage.kv.put("attempt", attempt);
      return new Response(null, {
        status: 303,
        headers: { location: `${this.#env.PUBLIC_ORIGIN}/v1/auth/apple/callback?state=${id}`, "cache-control": "no-store", "referrer-policy": "no-referrer" },
      });
    }));
  }

  /**
   * Same-site GET callback after Apple's form_post 303: verifies the browser cookie, exchanges the code with Apple,
   * then either signs into the linked account, prompts for email OTP when the email matches an existing account
   * (Comma-style account linking), or creates a new `apple_` account.
   */
  async appleCallback(id: string, request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(new URL(request.url).origin, async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      const value = cookieOf(request, this.#env.PUBLIC_ORIGIN, id);
      if (!attempt || attempt.provider !== "apple" || attempt.expires <= nowSeconds() || attempt.phase !== "posted" || !validSecret(value) || (await digest(value)) !== attempt.browserHash) {
        return reply({ error: "invalid_login_state" }, 400);
      }
      // Consume before any external I/O; a repeated callback cannot replay Apple.
      attempt.phase = "callback";
      this.ctx.storage.kv.put("attempt", attempt);
      const url = new URL(request.url);
      const lang = attempt.lang ?? requestLang(request);
      let finish = this.finish(attempt);
      let done = false;
      const code = attempt.posted?.code;
      if (!code || code.length > 4096) {
        finish.searchParams.set("error", "login_cancelled");
      } else {
        try {
          const verified = await appleIdentity(this.#env, code, attempt.nonce, attempt.posted?.name ?? "", url.origin);
          const sealedRefresh = verified.refreshToken ? await sealAppleToken(this.env, verified.refreshToken) : null;
          const dir = this.env.DIRECTORY.getByName("primary");
          const match = await dir.appleAccount(verified.appleSub, verified.email);
          if (match.status === "linked") {
            await dir.linkApple(verified.appleSub, match.account.sub, verified.email, sealedRefresh);
            const email = match.account.sub.startsWith("apple_") ? verified.email : match.account.email;
            finish = await this.complete(id, attempt, {
              sub: match.account.sub,
              email,
              name: verified.name || match.account.name,
              picture: match.account.picture,
            });
            done = true;
          } else if (match.status === "conflict" && mailConfigured(this.env)) {
            // Require email OTP before linking a new Apple identity to an existing account with the same email.
            if (!(await this.env.LOGIN_LIMITS.getByName(await digest(`${this.env.AUTH_SIGNING_KEY}:email:${match.account.email.toLowerCase()}`)).consumeMail())) {
              attempt.phase = "choosing";
              delete attempt.provider;
              delete attempt.posted;
              this.ctx.storage.kv.put("attempt", attempt);
              return this.choosePage(lang, id, attempt, value, "", tr(lang, "cloud.login.email.limited"));
            }
            const otp = newMailCode();
            try {
              await sendCode(this.env, lang, match.account.email, otp, this.mailClientName(attempt), "apple_link");
            } catch (error) {
              console.error("login: no apple link code sent", (error as { code?: string }).code ?? String(error));
              attempt.phase = "choosing";
              delete attempt.provider;
              delete attempt.posted;
              this.ctx.storage.kv.put("attempt", attempt);
              return this.choosePage(lang, id, attempt, value, "", tr(lang, "cloud.login.email.failed"));
            }
            attempt.phase = "code";
            attempt.email = match.account.email;
            attempt.mailCode = await digest(`${id}:${otp}`);
            attempt.mailExpires = nowSeconds() + LOGIN_TTL_SEC;
            attempt.mailSent = nowSeconds();
            attempt.tries = 0;
            attempt.expires = Math.max(attempt.expires, attempt.mailExpires);
            attempt.pendingApple = {
              appleSub: verified.appleSub,
              targetSub: match.account.sub,
              targetEmail: match.account.email,
              targetName: match.account.name,
              targetPicture: match.account.picture,
              email: verified.email,
              name: verified.name,
              refreshToken: sealedRefresh,
            };
            delete attempt.posted;
            this.ctx.storage.kv.put("attempt", attempt);
            await this.ctx.storage.setAlarm(attempt.expires * 1000);
            return this.codePage(lang, id, attempt, value);
          } else {
            // New email (including privaterelay.appleid.com) or mail not configured (never silent-merge without OTP).
            const sub = appleAccount(verified.appleSub);
            if (attempt.identityClient) {
              await dir.ensureIdentityUser({ sub, email: verified.email, name: verified.name, picture: "" }, { matchEmail: false });
            }
            await dir.linkApple(verified.appleSub, sub, verified.email, sealedRefresh);
            finish = await this.complete(id, attempt, { sub, email: verified.email, name: verified.name, picture: "" });
            done = true;
          }
        } catch {
          finish.searchParams.set("error", "apple_login_failed");
        }
      }
      if (attempt.device) {
        if (!done) {
          attempt.phase = "cancelled";
          this.ctx.storage.kv.put("attempt", attempt);
        }
        finish.searchParams.delete("state");
      }
      return redirect(finish.toString(), cookie(this.#env.PUBLIC_ORIGIN, id, "", 0));
    }));
  }

  async callback(id: string, request: Request, provider?: "afk"): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(new URL(request.url).origin, async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      const value = cookieOf(request, this.#env.PUBLIC_ORIGIN, id);
      if (!attempt || attempt.orgSso || attempt.orgSsoLogin || attempt.pendingOrgSso || attempt.orgSsoGrant || attempt.provider !== provider || (attempt.origin && attempt.origin !== new URL(request.url).origin) || attempt.expires <= nowSeconds() || attempt.phase !== "started" || !validSecret(value) || (await digest(value)) !== attempt.browserHash) return reply({ error: "invalid_login_state" }, 400);
      // Consume before any external I/O; a repeated callback cannot replay Google.
      attempt.phase = "callback";
      this.ctx.storage.kv.put("attempt", attempt);
      const url = new URL(request.url);
      let finish = this.finish(attempt);
      let done = false;
      const code = url.searchParams.get("code");
      if (url.searchParams.has("error") || !code || code.length > 4096) {
        finish.searchParams.set("error", "login_cancelled");
      } else {
        try {
          if (provider === "afk") {
            const identity = await afkIdentity(this.#env, code, attempt.googleVerifier, attempt.nonce, url.origin);
            const fallback = `afk-${(await digest(`${identity.issuer}\0${identity.externalSub}`)).slice(0, 32)}`;
            const dir = this.env.DIRECTORY.getByName("primary");
            const account = await dir.federatedAccount(identity.issuer, identity.externalSub, identity.email, fallback);
            const resolved: Identity = {
              sub: account.sub,
              email: identity.email,
              name: (account.status === "linked" && account.name) || identity.name,
              picture: (account.status === "linked" && account.picture) || identity.picture,
            };
            if (attempt.identityClient && account.status === "new") {
              await dir.ensureIdentityUser(resolved, { matchEmail: false });
            }
            finish = await this.complete(id, attempt, resolved);
          } else {
            const { role, proof, ...identity } = await googleIdentity(this.#env, code, attempt.googleVerifier, attempt.nonce, url.origin);
            // Whom the operator's own OpenID provider lets in joins the workspaces open to it (selfhost/setup.ts), with
            // the role it gives them there (OIDC_ROLE_CLAIM).
            const oidc = identity.sub.startsWith("oi-");
            const dir = this.env.DIRECTORY.getByName("primary");
            if (attempt.identityClient) {
              const ensured = await dir.ensureIdentityUser(identity, { matchEmail: true });
              finish = await this.complete(
                id,
                attempt,
                { ...identity, sub: ensured.sub, name: ensured.name || identity.name, picture: ensured.picture || identity.picture },
                oidc ? undefined : proof,
              );
            } else {
              if (oidc) await dir.joinBySignIn(identity.email, role ?? null);
              // An account that signed up with this email (a code sent to it) is this one too.
              const account = await dir.accountFor(identity.sub, identity.email);
              finish = await this.complete(id, attempt, { ...identity, sub: account?.sub ?? identity.sub }, oidc ? undefined : proof);
            }
          }
          done = true;
        } catch {
          finish.searchParams.set("error", provider === "afk" ? "afk_login_failed" : "google_login_failed");
        }
      }
      if (attempt.device) {
        if (!done) {
          attempt.phase = "cancelled";
          this.ctx.storage.kv.put("attempt", attempt);
        }
        finish.searchParams.delete("state");
      }
      return redirect(finish.toString(), cookie(this.#env.PUBLIC_ORIGIN, id, "", 0));
    }));
  }

  /** Where the browser goes once the sign-in is done: the client's callback with its state, or the device's page. */
  private finish(attempt: Attempt): URL {
    const finish = new URL(attempt.device ? `${this.#env.PUBLIC_ORIGIN}/v1/auth/device/complete` : attempt.redirect);
    if (attempt.device && attempt.identityClient) finish.searchParams.set("client", attempt.identityClient);
    finish.searchParams.set("state", attempt.state);
    return finish;
  }

  /** The attempt has proved it is `identity` (Google said so, or the email's code was right): its code is made, and where the browser goes with it. */
  private async complete(id: string, attempt: Attempt, identity: Identity, proof?: EmailProof): Promise<URL> {
    const finish = this.finish(attempt);
    attempt.identity = identity;
    attempt.proof = proof;
    const secret = randomSecret();
    if (!attempt.device) attempt.codeHash = await digest(secret);
    attempt.phase = "complete";
    attempt.expires = nowSeconds() + CODE_TTL_SEC;
    attempt.sessionId = ulid();
    // Code is a locator and an independent random capability; no credentials
    // or Google tokens are returned through the browser's URL/history.
    if (!attempt.device) finish.searchParams.set("code", `${id}.${secret}`);
    this.ctx.storage.kv.put("attempt", attempt);
    await this.ctx.storage.setAlarm(attempt.expires * 1000);
    return finish;
  }

  /** What the button that signs in through Google or the operator's OIDC provider says. */
  private continueWith(lang: Lang): string {
    const issuer = this.#env.OIDC_ISSUER;
    if (!issuer || new URL(issuer).origin === "https://accounts.google.com") return `${GOOGLE_MARK}${tr(lang, "cloud.login.device.continue")}`;
    return tr(lang, "cloud.login.oidc.continue", { name: escape(this.#env.OIDC_NAME || new URL(issuer).host) });
  }

  /** What the button that signs in through AFK says. */
  private continueWithAfk(lang: Lang): string {
    return `${AFK_MARK}${tr(lang, "cloud.login.afk.continue", { name: escape(this.#env.AFK_OIDC_NAME || "AFK") })}`;
  }

  /** Where a page's form may send the browser on to besides Google (page.ts): AFK, another OIDC provider and/or Apple.
   * Callers can disable unused discovery fetches via `includeAfk` / `includeOidc` or skip a known-failing fetch via
   * `afkFailed` / `oidcFailed`. */
  private async resolveSources(options: { oidcFailed?: boolean; afkFailed?: boolean; includeAfk?: boolean; includeOidc?: boolean } = {}): Promise<{ returnTo: string | undefined; oidcOrigin?: string; oidcUnavailable: boolean; afkOrigin?: string; afkUnavailable: boolean }> {
    const sources: string[] = [];
    const includeAfk = options.includeAfk ?? true;
    const includeOidc = options.includeOidc ?? true;
    let afkOrigin: string | undefined;
    let afkUnavailable = false;
    if (includeAfk && afkConfigured(this.#env)) {
      if (options.afkFailed) {
        afkUnavailable = true;
      } else {
        try {
          afkOrigin = (await afkProvider(this.#env)).authorization.origin;
          sources.push(afkOrigin);
        } catch {
          afkUnavailable = true;
          // Keep the other sign-in methods available during an AFK discovery outage.
        }
      }
    }
    let oidcOrigin: string | undefined;
    let oidcUnavailable = false;
    if (includeOidc && this.#env.OIDC_ISSUER && providerConfigured(this.#env)) {
      if (options.oidcFailed) {
        oidcUnavailable = true;
      } else {
        try {
          oidcOrigin = new URL((await provider(this.#env)).authorization).origin;
          sources.push(oidcOrigin);
        } catch {
          oidcUnavailable = true;
        }
      }
    }
    if (appleConfigured(this.#env)) sources.push("https://appleid.apple.com");
    return { returnTo: sources.length ? sources.join(" ") : undefined, oidcOrigin, oidcUnavailable, afkOrigin, afkUnavailable };
  }

  private trackOidcOrigin(attempt: Attempt, oidcOrigin: string | undefined): void {
    const changed = attempt.oidcOrigin !== oidcOrigin;
    if (oidcOrigin) attempt.oidcOrigin = oidcOrigin;
    else delete attempt.oidcOrigin;
    if (changed && this.ctx.storage.kv.get("attempt")) this.ctx.storage.kv.put("attempt", attempt);
  }

  private trackAfkOrigin(attempt: Attempt, afkOrigin: string | undefined): void {
    const changed = attempt.afkOrigin !== afkOrigin;
    if (afkOrigin) attempt.afkOrigin = afkOrigin;
    else delete attempt.afkOrigin;
    if (changed && this.ctx.storage.kv.get("attempt")) this.ctx.storage.kv.put("attempt", attempt);
  }

  /** Renders the single-provider device authorization page (AFK when `afkPrimary`, else Google/OIDC); during a
   * discovery outage renders a same-origin GET reload link instead of a POST form so recovery refreshes the page's
   * `form-action` CSP before advancing state. */
  private async renderDevicePage(lang: Lang, id: string, attempt: Attempt, browser: string, options: { oidcFailed?: boolean; afkFailed?: boolean } = {}, status = 200): Promise<Response> {
    const afkMode = afkPrimary(this.#env);
    const sources = await this.resolveSources({
      ...options,
      includeAfk: afkMode,
      includeOidc: !afkMode,
    });
    if (afkMode) this.trackAfkOrigin(attempt, sources.afkOrigin);
    else this.trackOidcOrigin(attempt, sources.oidcOrigin);
    const unavailable = afkMode ? sources.afkUnavailable : sources.oidcUnavailable;
    const unavailableMessage = afkMode ? this.afkUnavailable(lang) : this.providerUnavailable(lang);
    const continueLabel = afkMode ? this.continueWithAfk(lang) : this.continueWith(lang);
    const reloadHref = `/v1/auth/device/${id}`;
    const client = this.identityClientOf(attempt);
    if (client) {
      const title = tr(lang, "cloud.login.identity.deviceTitle", { client: client.displayName });
      const deviceLabel = tr(lang, "cloud.login.identity.deviceLabel", { name: `<strong>${escape(attempt.name)}</strong>` });
      const actionBlock = unavailable
        ? `<div class="stack"><a class="button oauth" href="${reloadHref}">${continueLabel}</a></div><p class="error standalone" role="alert">${escape(unavailableMessage)}</p>`
        : `<form class="stack" method="post"><input type="hidden" name="csrf" value="${browser}"><button class="oauth">${continueLabel}</button></form>`;
      return identityPage(lang, title, `${this.identityAppHead(title, deviceLabel)}${actionBlock}`, {
        idpLabel: tr(lang, "cloud.login.identity.idp"),
        scopeFoot: this.identityScopeFoot(lang, client, true),
        legalOut: this.identityLegalOut(lang),
        cookies: cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
        returnTo: sources.returnTo,
        status,
      });
    }
    const btnClass = afkMode ? "" : ' class="secondary"';
    const linkClass = afkMode ? "button" : "button secondary";
    const actionBlock = unavailable
      ? `<div class="actions"><a class="${linkClass}" href="${reloadHref}">${continueLabel}</a></div><p class="error" role="alert">${escape(unavailableMessage)}</p>`
      : `<form method="post"><input type="hidden" name="csrf" value="${browser}"><button${btnClass}>${continueLabel}</button></form>`;
    return devicePage(
      lang,
      tr(lang, "cloud.login.device.title"),
      `<p>${tr(lang, "cloud.login.device.signingIn", { name: `<strong>${escape(attempt.name)}</strong>` })}</p><p>${tr(lang, "cloud.login.device.reach")}</p>${actionBlock}`,
      cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
      sources.returnTo,
      status,
    );
  }

  /** The page that asks how to sign in: through Google/OIDC, Apple, or a code sent to an email (`email` typed, `error` with it). */
  private async choosePage(lang: Lang, id: string, attempt: Attempt, browser: string, email = "", error?: string, options: { oidcFailed?: boolean; afkFailed?: boolean; status?: number } = {}): Promise<Response> {
    const csrf = `<input type="hidden" name="csrf" value="${browser}">`;
    const action = `/v1/auth/login/${id}`;
    const sources = await this.resolveSources(options);
    this.trackOidcOrigin(attempt, sources.oidcOrigin);
    this.trackAfkOrigin(attempt, sources.afkOrigin);
    const oidcNotice = sources.oidcUnavailable ? this.providerUnavailable(lang) : undefined;
    const client = this.identityClientOf(attempt);
    const hasProvider = providerConfigured(this.#env);
    const hasApple = appleConfigured(this.#env);
    const hasMail = mailConfigured(this.env);
    const hasOrgSso = !client && await this.safeHasOrgSsoLogin();
    // Only where the operator set up an account for one (REVIEW_ACCOUNTS): anyone else's password is refused.
    const hasPassword = passwordAccounts(this.#env).length > 0;
    const hasPostOauth = afkConfigured(this.#env) || (hasProvider && !sources.oidcUnavailable) || hasApple || hasOrgSso;
    if (client) {
      const title = tr(lang, attempt.device ? "cloud.login.identity.deviceTitle" : "cloud.login.identity.title", { client: client.displayName });
      const deviceLabel = attempt.device ? tr(lang, "cloud.login.identity.deviceLabel", { name: `<strong>${escape(attempt.name)}</strong>` }) : undefined;
      const oauthButtons = [
        ...(afkConfigured(this.#env) ? [`<button class="oauth" name="via" value="afk">${this.continueWithAfk(lang)}</button>`] : []),
        ...(hasProvider
          ? [sources.oidcUnavailable ? `<a class="button oauth" href="${action}">${this.continueWith(lang)}</a>` : `<button class="oauth" name="via" value="google">${this.continueWith(lang)}</button>`]
          : []),
        ...(hasApple ? [`<button class="oauth" name="via" value="apple">${APPLE_MARK}${tr(lang, "cloud.login.apple.continue")}</button>`] : []),
      ];
      const oauthBlock = oauthButtons.length
        ? (hasPostOauth ? `<form class="stack" method="post" action="${action}">${csrf}${oauthButtons.join("")}</form>` : `<div class="stack">${oauthButtons.join("")}</div>`) +
          (oidcNotice ? `<p class="error standalone" role="alert">${escape(oidcNotice)}</p>` : "")
        : "";
      const mailBlock = hasMail
        ? `<form class="mail-form${oauthButtons.length ? "" : " solo"}" method="post" action="${action}">${csrf}<div class="field"><label class="label" for="email">${tr(lang, "cloud.login.identity.emailLabel")}</label><input id="email" type="email" name="email" value="${escape(email)}" placeholder="name@example.com" autocomplete="email" required maxlength="254"></div><button class="primary" name="via" value="email">${tr(lang, "cloud.login.email.send")}</button>${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}${hasPassword ? `<div class="links"><button class="link" name="via" value="password-page" formnovalidate>${tr(lang, "cloud.login.password.open")}</button></div>` : ""}</form>`
        : (error ? `<p class="error standalone" role="alert">${escape(error)}</p>` : "") +
          (hasPassword ? `<div class="links"><button form="password" class="link">${tr(lang, "cloud.login.password.open")}</button></div><form id="password" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="password-page"></form>` : "");
      return identityPage(
        lang,
        title,
        this.identityAppHead(title, deviceLabel) +
          oauthBlock +
          (oauthButtons.length && hasMail ? `<div class="divider">${tr(lang, "cloud.login.identity.or")}</div>` : "") +
          mailBlock,
        {
          idpLabel: tr(lang, "cloud.login.identity.idp"),
          scopeFoot: this.identityScopeFoot(lang, client, true),
          legalOut: this.identityLegalOut(lang),
          cookies: cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
          returnTo: sources.returnTo,
          status: options.status,
        },
      );
    }
    const lead = attempt.device
      ? `<p>${tr(lang, "cloud.login.device.signingIn", { name: `<strong>${escape(attempt.name)}</strong>` })}</p><p>${tr(lang, "cloud.login.device.reach")}</p>`
      : "";
    const buttons = [
      ...(afkConfigured(this.#env) ? [`<button name="via" value="afk">${this.continueWithAfk(lang)}</button>`] : []),
      ...(hasProvider
        ? [sources.oidcUnavailable ? `<a class="button secondary" href="${action}">${this.continueWith(lang)}</a>` : `<button class="secondary" name="via" value="google">${this.continueWith(lang)}</button>`]
        : []),
      ...(hasApple ? [`<button class="secondary" name="via" value="apple">${APPLE_MARK}${tr(lang, "cloud.login.apple.continue")}</button>`] : []),
      ...(hasOrgSso ? [`<button class="secondary" name="via" value="org-sso-page">${ORG_SSO_MARK}${escape(tr(lang, "cloud.login.orgSso.open"))}</button>`] : []),
    ];
    const buttonsBlock = buttons.length
      ? (hasPostOauth ? `<form class="wide" method="post" action="${action}">${csrf}${buttons.join("")}</form>` : `<div class="actions">${buttons.join("")}</div>`) +
        (oidcNotice ? `<p class="error" role="alert">${escape(oidcNotice)}</p>` : "")
      : "";
    return devicePage(
      lang,
      tr(lang, attempt.device ? "cloud.login.device.title" : "cloud.login.choose.title"),
      lead +
        buttonsBlock +
        (buttons.length && hasMail ? `<p class="or">${tr(lang, "cloud.login.choose.or")}</p>` : "") +
        // With a password, for the accounts set up for it (password.ts): a page of its own behind a quiet link, as the web's
        // sign-in page folds it away, and only where there are any. Inside the email form when mail is on so any email
        // already typed carries over.
        (hasMail
          ? `<form class="wide" method="post" action="${action}">${csrf}<input type="email" name="email" value="${escape(email)}" placeholder="${tr(lang, "cloud.login.email.placeholder")}" autocomplete="email" required maxlength="254"><button name="via" value="email">${tr(lang, "cloud.login.email.send")}</button>${error ? `<p class="error">${escape(error)}</p>` : ""}${hasPassword ? `<p class="links"><button class="link" name="via" value="password-page" formnovalidate>${tr(lang, "cloud.login.password.open")}</button></p>` : ""}</form>`
          : (error ? `<p class="error">${escape(error)}</p>` : "") +
            (hasPassword ? `<p class="links"><button form="password" class="link">${tr(lang, "cloud.login.password.open")}</button></p><form id="password" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="password-page"></form>` : "")) +
        `<p class="legal">${tr(lang, "cloud.login.choose.agree", { terms: legalLink(lang, "terms"), privacy: legalLink(lang, "privacy") })}</p>`,
      cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
      sources.returnTo,
      options.status,
    );
  }

  /** The page that asks for an email and its password (an account set up for one, password.ts), `email` typed and
   * whether the last was wrong with it; 换一种方式 back to the page that asks how. */
  private passwordPage(lang: Lang, id: string, attempt: Attempt, browser: string, email = "", wrong = false): Response {
    const csrf = `<input type="hidden" name="csrf" value="${browser}">`;
    const action = `/v1/auth/login/${id}`;
    const client = this.identityClientOf(attempt);
    const returnTo = attempt.device ? undefined : returnSource(attempt.redirect);
    if (client) {
      const title = tr(lang, "cloud.login.password.open");
      return identityPage(
        lang,
        title,
        `<h1>${escape(title)}</h1>` +
          `<form class="mail-form solo" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="password">` +
          `<div class="field"><label class="label" for="email">${tr(lang, "cloud.login.identity.emailLabel")}</label><input id="email" type="email" name="email" value="${escape(email)}" placeholder="name@example.com" autocomplete="username" required maxlength="254"${email ? "" : " autofocus"}></div>` +
          `<div class="field"><label class="label" for="password">${tr(lang, "cloud.login.password.field")}</label><input id="password" type="password" name="password" placeholder="${tr(lang, "cloud.login.password.field")}" autocomplete="current-password" required maxlength="256"${email ? " autofocus" : ""}></div>` +
          `<button class="primary">${tr(lang, "cloud.login.password.submit")}</button>${wrong ? `<p class="error" role="alert">${tr(lang, "cloud.login.password.wrong")}</p>` : ""}</form>` +
          `<div class="links"><button form="back" class="link">${tr(lang, "cloud.login.password.other")}</button></div><form id="back" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="back"></form>`,
        {
          idpLabel: tr(lang, "cloud.login.identity.idp"),
          scopeFoot: this.identityScopeFoot(lang, client, false),
          cookies: cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
          returnTo,
        },
      );
    }
    return devicePage(
      lang,
      tr(lang, "cloud.login.password.title"),
      `<form class="wide" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="password"><input type="email" name="email" value="${escape(email)}" placeholder="${tr(lang, "cloud.login.email.placeholder")}" autocomplete="username" required maxlength="254"${email ? "" : " autofocus"}><input type="password" name="password" placeholder="${tr(lang, "cloud.login.password.field")}" autocomplete="current-password" required maxlength="256"${email ? " autofocus" : ""}><button>${tr(lang, "cloud.login.password.submit")}</button></form>` +
        (wrong ? `<p class="error">${tr(lang, "cloud.login.password.wrong")}</p>` : "") +
        `<p class="links"><button form="back" class="link">${tr(lang, "cloud.login.password.other")}</button></p><form id="back" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="back"></form>`,
      cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
      // A right password sends the browser back where the attempt returns, as the code's page's right code does.
      returnTo,
    );
  }

  /** Company SSO work email discovery page (`via=org-sso-page` / `via=org-sso`). */
  private orgSsoEmailPage(lang: Lang, id: string, browser: string, email = "", error?: string): Response {
    const csrf = `<input type="hidden" name="csrf" value="${browser}">`;
    const action = `/v1/auth/login/${id}`;
    return devicePage(
      lang,
      tr(lang, "cloud.login.orgSso.title"),
      `<p>${tr(lang, "cloud.login.orgSso.subtitle")}</p>` +
        `<form class="wide" method="post" action="${action}">${csrf}<input type="email" name="email" value="${escape(email)}" placeholder="${escape(tr(lang, "cloud.login.orgSso.placeholder"))}" autocomplete="email" required maxlength="254" autofocus><button name="via" value="org-sso">${escape(tr(lang, "cloud.login.orgSso.submit"))}</button>${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}</form>` +
        `<p class="links"><button form="back" class="link">${escape(tr(lang, "cloud.login.orgSso.other"))}</button></p><form id="back" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="back"></form>`,
      cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
    );
  }

  /** Anti-phishing confirmation page before a top-level GET jump to the company IdP (zero `form-action` CSP risk). */
  private orgSsoContinuePage(lang: Lang, id: string, attempt: Attempt, browser: string): Response {
    const sso = attempt.orgSsoLogin!;
    const csrf = `<input type="hidden" name="csrf" value="${browser}">`;
    const action = `/v1/auth/login/${id}`;
    const labelEsc = escape(sso.label);
    const meta = sso.email
      ? tr(lang, "cloud.login.orgSso.continueMeta", { org: escape(sso.orgName), email: escape(sso.email) })
      : escape(sso.orgName);
    return devicePage(
      lang,
      tr(lang, "cloud.login.orgSso.continueTitle", { label: sso.label }),
      `<p>${meta}</p>` +
        `<div class="actions"><a class="button" href="/v1/auth/login/${id}/sso">${ORG_SSO_MARK}${tr(lang, "cloud.login.orgSso.continueBtn", { label: labelEsc })}</a></div>` +
        `<p class="links"><button form="back" class="link">${escape(tr(lang, "cloud.login.orgSso.other"))}</button></p><form id="back" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="back"></form>`,
      cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
    );
  }

  /** First-time company SSO binding page asking for the user's company email to send a 6-digit OTP. */
  private orgSsoLinkEmailPage(lang: Lang, id: string, attempt: Attempt, browser: string, email = "", error?: string): Response {
    const pending = attempt.pendingOrgSso!;
    const csrf = `<input type="hidden" name="csrf" value="${browser}">`;
    const action = `/v1/auth/login/${id}`;
    const domains = pending.domains.join(", ");
    const domain = email ? emailDomainOf(email.toLowerCase()) : undefined;
    const prefill = domain && pending.domains.includes(domain) ? email : "";
    return devicePage(
      lang,
      tr(lang, "cloud.login.orgSso.linkTitle", { label: pending.label }),
      `<p>${tr(lang, "cloud.login.orgSso.linkSubtitle", { org: escape(pending.orgName), domains: escape(domains) })}</p>` +
        `<form class="wide" method="post" action="${action}">${csrf}<input type="email" name="email" value="${escape(prefill)}" placeholder="${escape(tr(lang, "cloud.login.orgSso.linkPlaceholder"))}" autocomplete="email" required maxlength="254" autofocus><button name="via" value="org-sso-link-send">${escape(tr(lang, "cloud.login.orgSso.linkSubmit"))}</button>${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}</form>` +
        `<p class="links"><button form="back" class="link">${escape(tr(lang, "cloud.login.orgSso.other"))}</button></p><form id="back" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="back"></form>`,
      cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
    );
  }

  /** The page that asks for the code sent to the attempt's email (plain email login, Apple or Org SSO linking): `error`
   * a wrong or expired code's, `notice` what was just done (a new code sent, or why none was). 重新发送 counts down the
   * seconds until another may be sent (RESEND_SEC; CSS alone, the page runs no script), dimmed until then. */
  private codePage(lang: Lang, id: string, attempt: Attempt, browser: string, error?: string, notice?: string): Response {
    const csrf = `<input type="hidden" name="csrf" value="${browser}">`;
    const action = `/v1/auth/login/${id}`;
    const linkingApple = Boolean(attempt.pendingApple);
    const linkingSso = Boolean(attempt.pendingOrgSso);
    const linking = linkingApple || linkingSso;
    const titleKey = linkingApple ? "cloud.login.appleLink.title" : linkingSso ? "cloud.login.orgSsoLink.title" : "cloud.login.code.title";
    const sentKey = linkingApple ? "cloud.login.appleLink.sent" : linkingSso ? "cloud.login.orgSsoLink.sent" : "cloud.login.code.sent";
    const submitKey = linkingApple ? "cloud.login.appleLink.submit" : linkingSso ? "cloud.login.orgSsoLink.submit" : "cloud.login.code.submit";
    const client = this.identityClientOf(attempt);
    const wait = Math.max(0, Math.min(RESEND_SEC, (attempt.mailSent ?? 0) + RESEND_SEC - nowSeconds()));
    const returnTo = attempt.device ? undefined : returnSource(attempt.redirect);
    if (client) {
      const title = tr(lang, linkingApple ? "cloud.login.appleLink.title" : "cloud.login.code.title");
      const sent = tr(lang, linkingApple ? "cloud.login.appleLink.sent" : "cloud.login.identity.codeSent", { email: `<strong>${escape(attempt.email ?? "")}</strong>` });
      return identityPage(
        lang,
        title,
        `<h1>${escape(title)}</h1><p class="subtitle">${sent}</p>` +
          `<form class="mail-form solo" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="code"><input class="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" placeholder="${tr(lang, "cloud.login.code.placeholder")}" aria-label="${tr(lang, "cloud.login.code.placeholder")}" required autofocus><button class="primary">${tr(lang, linkingApple ? "cloud.login.appleLink.submit" : "cloud.login.code.submit")}</button>${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}</form>` +
          (notice ? `<p class="notice" role="status">${notice}</p>` : "") +
          `<div class="links"><button form="resend" class="link${wait ? ' wait" style="--w:' + wait : ""}">${tr(lang, "cloud.login.code.resend")}</button><button form="back" class="link">${tr(lang, linkingApple ? "cloud.login.password.other" : "cloud.login.code.other")}</button></div>` +
          `<form id="resend" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="resend"></form><form id="back" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="back"></form>`,
        {
          idpLabel: tr(lang, "cloud.login.identity.idp"),
          scopeFoot: this.identityScopeFoot(lang, client, false),
          cookies: cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
          returnTo,
        },
      );
    }
    return devicePage(
      lang,
      tr(lang, titleKey),
      `<p>${tr(lang, sentKey, { email: `<strong>${escape(attempt.email ?? "")}</strong>` })}</p>` +
        `<form class="wide" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="code"><input class="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" placeholder="${tr(lang, "cloud.login.code.placeholder")}" aria-label="${tr(lang, "cloud.login.code.placeholder")}" required autofocus><button>${tr(lang, submitKey)}</button></form>` +
        (error ? `<p class="error">${escape(error)}</p>` : "") +
        (notice ? `<p class="notice" role="status">${notice}</p>` : "") +
        `<p class="links"><button form="resend" class="link${wait ? ' wait" style="--w:' + wait : ""}">${tr(lang, "cloud.login.code.resend")}</button><button form="back" class="link">${tr(lang, linking ? "cloud.login.password.other" : "cloud.login.code.other")}</button></p>` +
        `<form id="resend" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="resend"></form><form id="back" method="post" action="${action}">${csrf}<input type="hidden" name="via" value="back"></form>`,
      cookie(this.#env.PUBLIC_ORIGIN, id, browser, LOGIN_TTL_SEC),
      // The right code sends the browser back where the attempt returns (choose's redirect): a device's ends here.
      returnTo,
    );
  }

  /** The account a code sent to `email` signs in to: the one with that email (a Google one too), else a new one of its own. */
  private async emailIdentity(email: string, ensureIdentity = false): Promise<Identity> {
    const own = `em-${(await digest(email)).slice(0, 32)}`;
    const dir = this.env.DIRECTORY.getByName("primary");
    if (ensureIdentity) {
      const ensured = await dir.ensureIdentityUser({ sub: own, email, name: "", picture: "" }, { matchEmail: true });
      return { sub: ensured.sub, email, name: ensured.name, picture: ensured.picture };
    }
    const account = await dir.accountFor(own, email);
    return { sub: account?.sub ?? own, email, name: account?.name ?? "", picture: account?.picture ?? "" };
  }

  /**
   * POST /v1/auth/login/:id, from the page that asks how to sign in (choosePage, codePage), in the browser that started
   * the attempt (its cookie and the form's csrf): `via` google (on to Google), email (a code to `email`), password-page (the
   * page that asks for a password), password (an account set up for one, password.ts), resend, back (another email) or code (the `code` typed).
   */
  async choose(id: string, request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(new URL(request.url).origin, async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      const lang = attempt?.lang ?? requestLang(request);
      const ssoAllowed = !attempt?.identityClient && this.orgSsoEnabled();
      const pendingCallback = Boolean(attempt && attempt.expires > nowSeconds() && attempt.phase === "started" && !attempt.orgSsoLogin);
      const ended = (title = "cloud.login.ended.title") => endedPage(lang, title, attempt && !attempt.device ? againFrom(this.#env, attempt.redirect) : undefined, pendingCallback ? undefined : cookie(this.#env.PUBLIC_ORIGIN, id, "", 0), attempt ? this.identityClientOf(attempt) : null);
      const orgSsoStarted = Boolean(ssoAllowed && attempt?.orgSsoLogin && attempt.phase === "started");
      if (!attempt || attempt.expires <= nowSeconds() || !(attempt.phase === "choosing" || attempt.phase === "code" || orgSsoStarted || (attempt.phase === "waiting" && attempt.device)) || !(afkConfigured(this.#env) || mailConfigured(this.env) || appleConfigured(this.#env) || ssoAllowed)) return ended();
      const browser = cookieOf(request, this.#env.PUBLIC_ORIGIN, id);
      if (request.method === "GET") {
        if (!validSecret(browser) || (await digest(browser)) !== attempt.browserHash) return reply({ error: "invalid_login_state" }, 400);
        if (attempt.phase === "code") return this.codePage(lang, id, attempt, browser);
        if (ssoAllowed && attempt.orgSsoLogin) return this.orgSsoContinuePage(lang, id, attempt, browser);
        if (ssoAllowed && attempt.pendingOrgSso) return this.orgSsoLinkEmailPage(lang, id, attempt, browser, attempt.pendingOrgSso.hintEmail ?? "");
        return this.choosePage(lang, id, attempt, browser);
      }
      let form: URLSearchParams;
      try {
        if (request.headers.get("origin") !== this.#env.PUBLIC_ORIGIN || request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return reply({ error: "invalid_login_state" }, 400);
        form = new URLSearchParams(await readText(request, 2048));
        if (!validSecret(browser) || form.get("csrf") !== browser || (await digest(browser)) !== attempt.browserHash) return reply({ error: "invalid_login_state" }, 400);
      } catch {
        return reply({ error: "invalid_login_state" }, 400);
      }
      const save = async () => {
        this.ctx.storage.kv.put("attempt", attempt);
        await this.ctx.storage.setAlarm(attempt.expires * 1000);
      };
      const send = async (email: string, again = false): Promise<Response> => {
        const linkingApple = Boolean(attempt.pendingApple);
        const linkingSso = Boolean(attempt.pendingOrgSso);
        const orgSsoTarget = attempt.pendingOrgSso;
        const onFail = (message: string) =>
          linkingApple || (linkingSso && again)
            ? this.codePage(lang, id, attempt, browser, message)
            : linkingSso
              ? this.orgSsoLinkEmailPage(lang, id, attempt, browser, email, message)
              : this.choosePage(lang, id, attempt, browser, email, message);
        // Per address (or org-scoped NAT bucket for org SSO link), and per email: nobody fills someone's inbox.
        const rateOk = linkingSso && orgSsoTarget
          ? await consumeOrgSsoLoginRate(this.env, orgSsoTarget.org, request)
          : await consumeLoginRate(this.env, request);
        if (!rateOk || !(await this.env.LOGIN_LIMITS.getByName(await digest(`${this.env.AUTH_SIGNING_KEY}:email:${email.toLowerCase()}`)).consumeMail()))
          return onFail(tr(lang, "cloud.login.email.limited"));
        const code = newMailCode();
        try {
          // A device's sign-in or third-party identity flow names the target in the mail so the user can tell what it authorizes.
          await sendCode(
            this.env,
            lang,
            email,
            code,
            this.mailClientName(attempt),
            linkingApple ? "apple_link" : linkingSso ? "org_sso_link" : "login",
            linkingSso ? orgSsoTarget?.orgName : undefined,
          );
        } catch (error) {
          console.error("login: no code sent", (error as { code?: string }).code ?? String(error));
          return onFail(tr(lang, "cloud.login.email.failed"));
        }
        attempt.phase = "code";
        attempt.email = email;
        attempt.mailCode = await digest(`${id}:${code}`);
        attempt.mailExpires = nowSeconds() + LOGIN_TTL_SEC;
        attempt.mailSent = nowSeconds();
        attempt.tries = 0;
        attempt.expires = Math.max(attempt.expires, attempt.mailExpires);
        await save();
        return this.codePage(lang, id, attempt, browser, undefined, again ? tr(lang, "cloud.login.code.resent", { email: `<strong>${escape(email)}</strong>` }) : undefined);
      };
      const via = form.get("via");
      const canSwitchFromStarted = new Set(["back", "google", "afk", "apple", "email", "password-page", "password", "org-sso-page"]);
      if (orgSsoStarted && !canSwitchFromStarted.has(via ?? "")) {
        return this.orgSsoContinuePage(lang, id, attempt, browser);
      }
      if (via === "org-sso-page") {
        if (!ssoAllowed) return this.choosePage(lang, id, attempt, browser);
        clearOrgSsoState(attempt);
        delete attempt.provider;
        delete attempt.posted;
        delete attempt.pendingApple;
        delete attempt.email;
        delete attempt.mailCode;
        delete attempt.mailExpires;
        delete attempt.mailSent;
        delete attempt.tries;
        attempt.phase = "choosing";
        await save();
        return this.orgSsoEmailPage(lang, id, browser);
      }
      if (via === "org-sso") {
        if (!ssoAllowed) return this.choosePage(lang, id, attempt, browser);
        const email = (form.get("email") ?? "").trim().toLowerCase();
        const domain = EMAIL.test(email) ? emailDomainOf(email) : undefined;
        if (!domain) return this.orgSsoEmailPage(lang, id, browser, email, tr(lang, "cloud.login.email.invalid"));
        if (!(await consumeOrgSsoIpRate(this.env, request))) {
          return this.orgSsoEmailPage(lang, id, browser, email, tr(lang, "cloud.login.email.limited"));
        }
        const cfg = await this.env.DIRECTORY.getByName("primary").lookupOrgSsoForLogin({ email });
        if (!cfg) {
          // Fake or unknown company email still charges the normal global IP bucket.
          if (!(await consumeLoginRate(this.env, request))) return this.orgSsoEmailPage(lang, id, browser, email, tr(lang, "cloud.login.email.limited"));
          return this.orgSsoEmailPage(lang, id, browser, email, tr(lang, "cloud.login.orgSso.notFound"));
        }
        if (!(await consumeOrgSsoLoginRate(this.env, cfg.org, request))) {
          return this.orgSsoEmailPage(lang, id, browser, email, tr(lang, "cloud.login.email.limited"));
        }
        const pkce = newOrgOidcPkce();
        clearOrgSsoState(attempt);
        delete attempt.provider;
        delete attempt.posted;
        delete attempt.pendingApple;
        delete attempt.email;
        delete attempt.mailCode;
        delete attempt.mailExpires;
        delete attempt.mailSent;
        delete attempt.tries;
        attempt.phase = "choosing";
        attempt.orgSsoLogin = {
          state: id,
          org: cfg.org,
          orgName: cfg.orgName,
          label: cfg.label,
          issuer: cfg.issuer,
          gen: cfg.gen,
          domains: cfg.domains,
          email,
          verifier: pkce.codeVerifier,
          nonce: pkce.nonce,
        };
        await save();
        // NEVER 302 from POST to a third-party IdP origin (Chromium form-action CSP); render a top-level GET link.
        return this.orgSsoContinuePage(lang, id, attempt, browser);
      }
      if (via === "org-sso-link-send") {
        if (!ssoAllowed || !attempt.pendingOrgSso || attempt.phase !== "choosing" || !mailConfigured(this.env)) return this.choosePage(lang, id, attempt, browser);
        const pending = attempt.pendingOrgSso;
        const email = (form.get("email") ?? "").trim().toLowerCase();
        const domain = EMAIL.test(email) ? emailDomainOf(email) : undefined;
        if (!domain || !pending.domains.includes(domain)) {
          return this.orgSsoLinkEmailPage(lang, id, attempt, browser, email, tr(lang, "cloud.login.orgSso.linkDomainInvalid", { domains: pending.domains.join(", ") }));
        }
        if (!(await consumeOrgSsoIpRate(this.env, request))) {
          return this.orgSsoLinkEmailPage(lang, id, attempt, browser, email, tr(lang, "cloud.login.email.limited"));
        }
        const candidate = await this.env.DIRECTORY.getByName("primary").checkOrgSsoLinkCandidate({
          org: pending.org,
          gen: pending.gen,
          issuer: pending.issuer,
          oidcSub: pending.oidcSub,
          email,
        });
        if (!candidate.ok) {
          return this.orgSsoLinkEmailPage(lang, id, attempt, browser, email, orgSsoRefusalMessage(lang, candidate.code));
        }
        const nextTarget = candidate.existing
          ? {
              targetSub: candidate.targetSub,
              targetEmail: candidate.targetEmail,
              targetName: candidate.targetName,
              targetPicture: candidate.targetPicture,
            }
          : {
              targetSub: `em-${(await digest(candidate.targetEmail)).slice(0, 32)}`,
              targetEmail: candidate.targetEmail,
              targetName: "",
              targetPicture: "",
            };
        Object.assign(pending, nextTarget);
        const sent = await send(nextTarget.targetEmail);
        if ((attempt.phase as Attempt["phase"]) !== "code") {
          delete pending.targetSub;
          delete pending.targetEmail;
          delete pending.targetName;
          delete pending.targetPicture;
        }
        return sent;
      }
      if (via === "google" && providerConfigured(this.#env)) {
        let response: Response;
        try {
          response = await this.google(id, attempt, browser);
        } catch {
          return this.choosePage(lang, id, attempt, browser, "", undefined, { oidcFailed: true });
        }
        const authOrigin = new URL(response.headers.get("location")!).origin;
        if (this.#env.OIDC_ISSUER && authOrigin !== "https://accounts.google.com" && attempt.oidcOrigin !== authOrigin) {
          return this.choosePage(lang, id, attempt, browser);
        }
        delete attempt.provider;
        delete attempt.posted;
        delete attempt.pendingApple;
        clearOrgSsoState(attempt);
        attempt.phase = "started";
        this.ctx.storage.kv.put("attempt", attempt);
        return response;
      }
      if (via === "afk" && afkConfigured(this.#env)) {
        let response: Response;
        try {
          response = await this.afk(id, attempt, browser);
        } catch {
          return this.choosePage(lang, id, attempt, browser, "", this.afkUnavailable(lang), { afkFailed: true });
        }
        const authOrigin = new URL(response.headers.get("location")!).origin;
        if (attempt.afkOrigin !== authOrigin) {
          return this.choosePage(lang, id, attempt, browser);
        }
        delete attempt.posted;
        delete attempt.pendingApple;
        clearOrgSsoState(attempt);
        attempt.provider = "afk";
        attempt.phase = "started";
        this.ctx.storage.kv.put("attempt", attempt);
        return response;
      }
      if (via === "apple" && appleConfigured(this.#env)) {
        delete attempt.posted;
        delete attempt.pendingApple;
        clearOrgSsoState(attempt);
        attempt.provider = "apple";
        attempt.phase = "started";
        this.ctx.storage.kv.put("attempt", attempt);
        return this.apple(id, attempt, browser);
      }
      if (via === "back" || ((attempt.pendingApple || attempt.pendingOrgSso) && (via === "email" || via === "password" || via === "password-page"))) {
        attempt.phase = "choosing";
        delete attempt.provider;
        delete attempt.posted;
        delete attempt.pendingApple;
        clearOrgSsoState(attempt);
        delete attempt.email;
        delete attempt.mailCode;
        delete attempt.mailExpires;
        delete attempt.tries;
        await save();
        if (via === "back") return this.choosePage(lang, id, attempt, browser, "");
      }
      if (via === "email" && mailConfigured(this.env)) {
        const email = (form.get("email") ?? "").trim().toLowerCase();
        if (!EMAIL.test(email) || !email.split("@")[1]!.includes(".")) return this.choosePage(lang, id, attempt, browser, email, tr(lang, "cloud.login.email.invalid"));
        clearOrgSsoState(attempt);
        return send(email);
      }
      if (via === "password-page" && passwordAccounts(this.#env).length > 0) return this.passwordPage(lang, id, attempt, browser, (form.get("email") ?? "").trim().slice(0, 254));
      if (via === "password" && passwordAccounts(this.#env).length > 0) {
        const email = (form.get("email") ?? "").trim().toLowerCase();
        const password = form.get("password") ?? "";
        if (!(await consumeLoginRate(this.env, request))) return this.choosePage(lang, id, attempt, browser, "", tr(lang, "cloud.login.email.limited"));
        const account = password.length <= 256 ? passwordAccounts(this.#env).find((a) => a.email.trim().toLowerCase() === email) : undefined;
        // Digests compared, as password.ts does: the time it takes says nothing of how much of it was right.
        if (!account || (await digest(password)) !== (await digest(account.password))) return this.passwordPage(lang, id, attempt, browser, email, true);
        clearOrgSsoState(attempt);
        attempt.shared = true;
        const finish = await this.complete(id, attempt, await passwordIdentity(account));
        if (attempt.device) finish.searchParams.delete("state");
        return redirect(finish.toString(), cookie(this.#env.PUBLIC_ORIGIN, id, "", 0));
      }
      if (via === "resend" && mailConfigured(this.env) && attempt.phase === "code" && attempt.email) {
        // Sent a moment ago: none sent again (the page counted it down; a click before it ran out says how long is left).
        const left = (attempt.mailSent ?? 0) + RESEND_SEC - nowSeconds();
        if (left > 0) return this.codePage(lang, id, attempt, browser, undefined, tr(lang, "cloud.login.code.wait", { n: left }));
        return send(attempt.email, true);
      }
      if (via === "code" && mailConfigured(this.env) && attempt.phase === "code" && attempt.email && attempt.mailCode) {
        const code = (form.get("code") ?? "").replace(/\s/g, "");
        if ((attempt.mailExpires ?? 0) <= nowSeconds()) return this.codePage(lang, id, attempt, browser, tr(lang, "cloud.login.code.expired"));
        if (!/^\d{6}$/.test(code) || (await digest(`${id}:${code}`)) !== attempt.mailCode) {
          attempt.tries = (attempt.tries ?? 0) + 1;
          if (attempt.tries >= CODE_TRIES) {
            attempt.phase = "cancelled";
            await save();
            return ended("cloud.login.code.tooMany");
          }
          await save();
          return this.codePage(lang, id, attempt, browser, tr(lang, "cloud.login.code.wrong", { n: CODE_TRIES - attempt.tries }));
        }
        let identity: Identity;
        if (attempt.pendingApple) {
          const pending = attempt.pendingApple;
          if (attempt.email.toLowerCase() !== pending.targetEmail.toLowerCase()) {
            delete attempt.pendingApple;
            attempt.phase = "cancelled";
            await save();
            return ended();
          }
          await this.env.DIRECTORY.getByName("primary").linkApple(pending.appleSub, pending.targetSub, pending.email, pending.refreshToken);
          delete attempt.pendingApple;
          identity = {
            sub: pending.targetSub,
            email: pending.targetEmail,
            name: pending.targetName || pending.name,
            picture: pending.targetPicture,
          };
        } else if (attempt.pendingOrgSso) {
          const pending = attempt.pendingOrgSso;
          if (!ssoAllowed || !pending.targetSub || !pending.targetEmail || attempt.email.toLowerCase() !== pending.targetEmail.toLowerCase()) {
            clearOrgSsoState(attempt);
            attempt.phase = "cancelled";
            await save();
            return ended();
          }
          // Re-verify candidate after OTP so accounts created/suspended/linked while awaiting the code cannot collide.
          const recheck = await this.env.DIRECTORY.getByName("primary").checkOrgSsoLinkCandidate({
            org: pending.org,
            gen: pending.gen,
            issuer: pending.issuer,
            oidcSub: pending.oidcSub,
            email: attempt.email,
          });
          if (!recheck.ok) {
            clearOrgSsoState(attempt);
            attempt.phase = "choosing";
            delete attempt.email;
            delete attempt.mailCode;
            delete attempt.mailExpires;
            delete attempt.mailSent;
            delete attempt.tries;
            await save();
            return this.choosePage(lang, id, attempt, browser, "", orgSsoRefusalMessage(lang, recheck.code));
          }
          identity = recheck.existing
            ? {
                sub: recheck.targetSub,
                email: recheck.targetEmail,
                name: recheck.targetName,
                picture: recheck.targetPicture,
              }
            : {
                sub: `em-${(await digest(recheck.targetEmail)).slice(0, 32)}`,
                email: recheck.targetEmail,
                name: "",
                picture: "",
              };
          clearOrgSsoState(attempt);
          attempt.orgSsoGrant = {
            org: pending.org,
            gen: pending.gen,
            issuer: pending.issuer,
            oidcSub: pending.oidcSub,
            ...(pending.oidcEmail !== undefined ? { oidcEmail: pending.oidcEmail } : {}),
            linkFirstTime: true,
          };
        } else {
          identity = await this.emailIdentity(attempt.email, Boolean(attempt.identityClient));
        }
        const finish = await this.complete(id, attempt, identity, "code");
        if (attempt.device) finish.searchParams.delete("state");
        return redirect(finish.toString(), cookie(this.#env.PUBLIC_ORIGIN, id, "", 0));
      }
      return attempt.phase === "code" ? this.codePage(lang, id, attempt, browser) : this.choosePage(lang, id, attempt, browser);
    }));
  }

  /** Starts a single-use enterprise org SSO step-up attempt bound to `(org, gen, sub, sid, redirect)`. */
  async beginOrgSso(
    id: string,
    input: { org: string; gen: number; sub: string; sid: string; issuer: string; redirect: string; verifier: string; nonce: string; purpose?: "verify" | "test" },
    origin?: string,
  ): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(origin, async () => {
      if (this.ctx.storage.kv.get("attempt")) return reply({ error: "login_exists" }, 409);
      if (
        !validSecret(id) ||
        !input.org ||
        !Number.isInteger(input.gen) || input.gen < 1 ||
        !input.sub ||
        !input.sid ||
        !input.issuer ||
        !input.verifier ||
        !input.nonce ||
        !validRedirect(this.#env, input.redirect)
      ) {
        return reply({ error: "invalid_login" }, 400);
      }
      const expires = nowSeconds() + LOGIN_TTL_SEC;
      const attempt: Attempt = {
        redirect: input.redirect,
        state: id,
        challenge: "",
        name: "",
        browserHash: "",
        nonce: input.nonce,
        googleVerifier: input.verifier,
        expires,
        phase: "started",
        origin: this.#env.PUBLIC_ORIGIN,
        orgSso: {
          org: input.org,
          gen: input.gen,
          sub: input.sub,
          sid: input.sid,
          issuer: input.issuer,
          redirect: input.redirect,
          verifier: input.verifier,
          nonce: input.nonce,
          ...(input.purpose ? { purpose: input.purpose } : {}),
        },
      };
      this.ctx.storage.kv.put("attempt", attempt);
      await this.ctx.storage.setAlarm(expires * 1000); // timer: a deadline, when the SSO step-up attempt expires and is deleted
      return reply({ ok: true, state: id, expires_at: expires });
    }));
  }

  /** Top-level GET redirect to the company IdP (`GET /v1/auth/login/:id/sso`). Supports back-button retry until callback consumes the attempt. */
  async orgSsoGo(id: string, request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(new URL(request.url).origin, async () => {
      if (!this.orgSsoEnabled()) return new Response("Not found", { status: 404 });
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      const value = cookieOf(request, this.#env.PUBLIC_ORIGIN, id);
      const lang = attempt?.lang ?? requestLang(request);
      if (!attempt || attempt.expires <= nowSeconds()) {
        if (validSecret(value)) {
          return endedPage(lang, "cloud.login.ended.title", attempt && !attempt.device ? againFrom(this.#env, attempt.redirect) : undefined, cookie(this.#env.PUBLIC_ORIGIN, id, "", 0), attempt ? this.identityClientOf(attempt) : null);
        }
        return reply({ error: "invalid_login_state" }, 400);
      }
      if (
        attempt.identityClient ||
        !attempt.orgSsoLogin ||
        (attempt.origin && attempt.origin !== new URL(request.url).origin) ||
        !validSecret(value) ||
        (await digest(value)) !== attempt.browserHash
      ) {
        return reply({ error: "invalid_login_state" }, 400);
      }
      if (attempt.phase !== "choosing" && attempt.phase !== "started") {
        return endedPage(lang, "cloud.login.ended.title", !attempt.device ? againFrom(this.#env, attempt.redirect) : undefined, cookie(this.#env.PUBLIC_ORIGIN, id, "", 0), this.identityClientOf(attempt));
      }
      const saved = attempt.orgSsoLogin;
      const cfg = await this.env.DIRECTORY.getByName("primary").lookupOrgSsoForLogin({ org: saved.org });
      if (!cfg || cfg.gen !== saved.gen || cfg.issuer !== saved.issuer) {
        clearOrgSsoState(attempt);
        attempt.phase = "choosing";
        this.ctx.storage.kv.put("attempt", attempt);
        return this.choosePage(lang, id, attempt, value, "", tr(lang, "cloud.login.orgSso.unavailable"));
      }
      try {
        const authUrl = await buildOrgOidcAuthorizationUrl(toOrgOidcConfig(this.env, cfg), {
          redirectUri: canonicalOrgSsoCallbackUri(this.env),
          state: id,
          nonce: saved.nonce,
          codeVerifier: saved.verifier,
        });
        attempt.phase = "started";
        this.ctx.storage.kv.put("attempt", attempt);
        return redirect(authUrl, cookie(this.#env.PUBLIC_ORIGIN, id, value, LOGIN_TTL_SEC));
      } catch {
        clearOrgSsoState(attempt);
        attempt.phase = "choosing";
        this.ctx.storage.kv.put("attempt", attempt);
        return this.choosePage(lang, id, attempt, value, "", tr(lang, "cloud.login.orgSso.unavailable"));
      }
    }));
  }

  /** Same-site GET callback for one-step company SSO (`GET /v1/auth/sso/login/callback` or delegated from `/v1/auth/sso/callback`). */
  async orgSsoLoginCallback(id: string, request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(new URL(request.url).origin, async () => {
      if (!this.orgSsoEnabled()) return new Response("Not found", { status: 404 });
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      const value = cookieOf(request, this.#env.PUBLIC_ORIGIN, id);
      const lang = attempt?.lang ?? requestLang(request);
      if (!attempt || attempt.expires <= nowSeconds()) {
        if (validSecret(value)) {
          return endedPage(lang, "cloud.login.ended.title", attempt && !attempt.device ? againFrom(this.#env, attempt.redirect) : undefined, cookie(this.#env.PUBLIC_ORIGIN, id, "", 0), attempt ? this.identityClientOf(attempt) : null);
        }
        return reply({ error: "invalid_login_state" }, 400);
      }
      if (
        attempt.identityClient ||
        !attempt.orgSsoLogin ||
        (attempt.origin && attempt.origin !== new URL(request.url).origin) ||
        !validSecret(value) ||
        (await digest(value)) !== attempt.browserHash
      ) {
        return reply({ error: "invalid_login_state" }, 400);
      }
      if (attempt.phase !== "started") {
        return endedPage(lang, "cloud.login.ended.title", !attempt.device ? againFrom(this.#env, attempt.redirect) : undefined, cookie(this.#env.PUBLIC_ORIGIN, id, "", 0), this.identityClientOf(attempt));
      }
      // Consume before any external I/O so callbacks cannot replay.
      const saved = attempt.orgSsoLogin;
      attempt.phase = "callback";
      this.ctx.storage.kv.put("attempt", attempt);
      const url = new URL(request.url);
      const fallbackToChoose = async (message: string): Promise<Response> => {
        clearOrgSsoState(attempt);
        attempt.phase = "choosing";
        this.ctx.storage.kv.put("attempt", attempt);
        return this.choosePage(lang, id, attempt, value, "", message);
      };
      const code = url.searchParams.get("code");
      const iss = url.searchParams.get("iss");
      if (url.searchParams.has("error") || !code || code.length > 4096) {
        return fallbackToChoose(tr(lang, "cloud.login.orgSso.refused"));
      }
      try {
        const dir = this.env.DIRECTORY.getByName("primary");
        const cfg = await dir.lookupOrgSsoForLogin({ org: saved.org });
        if (!cfg || cfg.gen !== saved.gen || cfg.issuer !== saved.issuer) {
          return fallbackToChoose(tr(lang, "cloud.login.orgSso.unavailable"));
        }
        const claims = await exchangeOrgOidcCode(toOrgOidcConfig(this.env, cfg), {
          code,
          state: id,
          expectedState: id,
          iss,
          redirectUri: canonicalOrgSsoCallbackUri(this.env),
          nonce: saved.nonce,
          codeVerifier: saved.verifier,
        });
        const resolved = await dir.resolveOrgSsoLogin({
          org: cfg.org,
          gen: cfg.gen,
          issuer: cfg.issuer,
          oidcSub: claims.sub,
          ...(claims.email !== undefined ? { oidcEmail: claims.email } : {}),
        });
        if (resolved.status === "linked") {
          clearOrgSsoState(attempt);
          attempt.orgSsoGrant = {
            org: cfg.org,
            gen: cfg.gen,
            issuer: cfg.issuer,
            oidcSub: claims.sub,
            ...(claims.email !== undefined ? { oidcEmail: claims.email } : {}),
            linkFirstTime: false,
          };
          // Never pass EmailProof on bound one-step logins so domain auto-join never fires.
          const finish = await this.complete(id, attempt, resolved.identity);
          if (attempt.device) finish.searchParams.delete("state");
          return redirect(finish.toString(), cookie(this.#env.PUBLIC_ORIGIN, id, "", 0));
        }
        if (resolved.status === "not_linked") {
          if (!mailConfigured(this.env)) {
            return fallbackToChoose(tr(lang, "cloud.login.orgSso.noMail"));
          }
          const resolvedHint = (resolved.hintEmail ?? "").trim().toLowerCase();
          const savedHint = (saved.email ?? "").trim().toLowerCase();
          const savedDom = savedHint && EMAIL.test(savedHint) ? emailDomainOf(savedHint) : undefined;
          const hintEmail = resolvedHint || (savedDom && resolved.domains.includes(savedDom) ? savedHint : undefined);
          clearOrgSsoState(attempt);
          attempt.pendingOrgSso = {
            org: cfg.org,
            orgName: resolved.orgName,
            label: resolved.label,
            issuer: cfg.issuer,
            gen: cfg.gen,
            oidcSub: claims.sub,
            ...(claims.email !== undefined ? { oidcEmail: claims.email } : {}),
            domains: resolved.domains,
            ...(hintEmail ? { hintEmail } : {}),
          };
          attempt.phase = "choosing";
          this.ctx.storage.kv.put("attempt", attempt);
          // PRG 303 to /v1/auth/login/:id so refreshing the binding page stays on a valid login URL.
          return new Response(null, {
            status: 303,
            headers: {
              location: `/v1/auth/login/${id}`,
              "set-cookie": cookie(this.#env.PUBLIC_ORIGIN, id, value, LOGIN_TTL_SEC),
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
            },
          });
        }
        return fallbackToChoose(orgSsoRefusalMessage(lang, resolved.code));
      } catch {
        return fallbackToChoose(tr(lang, "cloud.login.orgSso.unavailable"));
      }
    }));
  }

  /** Non-consuming read for `GET /v1/auth/sso/callback` so step-up finish and one-step login callback stay single-use. */
  async peekOrgSso(state: string): Promise<
    | { kind: "step_up"; org: string; redirect: string; issuer: string }
    | { kind: "login"; origin: string }
    | null
  > {
    return this.ctx.blockConcurrencyWhile(async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      if (!attempt || attempt.phase !== "started" || attempt.expires <= nowSeconds()) return null;
      if (attempt.orgSso && attempt.state === state) {
        return { kind: "step_up" as const, org: attempt.orgSso.org, redirect: attempt.orgSso.redirect, issuer: attempt.orgSso.issuer };
      }
      if (attempt.orgSsoLogin && attempt.orgSsoLogin.state === state && !attempt.identityClient) {
        return { kind: "login" as const, origin: attempt.origin ?? this.#env.PUBLIC_ORIGIN };
      }
      return null;
    });
  }

  /** Atomically consumes an org SSO step-up attempt only when `(state, org, sub, sid)` (and optional `redirect`) all match.
   * Distinguishes `expired` (stop retrying) from `mismatch` (leaves the record intact for the owning session). */
  async takeOrgSso(input: { state: string; org: string; sub: string; sid: string; redirect?: string }): Promise<
    | { ok: true; record: NonNullable<Attempt["orgSso"]> }
    | { ok: false; reason: "expired" | "mismatch" }
  > {
    return this.ctx.blockConcurrencyWhile(async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      if (!attempt?.orgSso || attempt.state !== input.state || attempt.phase !== "started" || attempt.expires <= nowSeconds()) {
        return { ok: false as const, reason: "expired" as const };
      }
      const sso = attempt.orgSso;
      if (sso.org !== input.org || sso.sub !== input.sub || sso.sid !== input.sid) {
        return { ok: false as const, reason: "mismatch" as const };
      }
      if (input.redirect !== undefined && sso.redirect !== input.redirect) {
        return { ok: false as const, reason: "mismatch" as const };
      }
      attempt.phase = "used";
      this.ctx.storage.kv.put("attempt", attempt);
      return { ok: true as const, record: { ...sso } };
    });
  }

  async exchange(secret: string, verifier: string, redirectUri: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(() => this.#as(this.#kept(), async () => {
      const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
      if (
        !attempt ||
        attempt.orgSso ||
        attempt.device ||
        attempt.phase !== "complete" ||
        attempt.expires <= nowSeconds() ||
        !attempt.identity ||
        !attempt.sessionId ||
        !validSecret(secret) ||
        !validSecret(verifier) ||
        (await digest(secret)) !== attempt.codeHash ||
        (await digest(verifier)) !== attempt.challenge ||
        redirectUri !== attempt.redirect
      )
        return reply({ error: "invalid_grant" }, 401);
      attempt.phase = "used";
      this.ctx.storage.kv.put("attempt", attempt);
      if (attempt.identityClient) return this.issueIdentityResponse(attempt);
      const result = await this.env.ACCOUNTS.getByName(attempt.identity.sub).create(attempt.identity, attempt.sessionId, attempt.name, attempt.shared, attempt.proof, undefined, attempt.orgSsoGrant?.org);
      if (result.ok && attempt.orgSsoGrant) {
        const g = attempt.orgSsoGrant;
        let finalized: OrgSsoFinalizeResult;
        try {
          finalized = await this.env.DIRECTORY.getByName("primary").finalizeOrgSsoLogin({
            org: g.org,
            gen: g.gen,
            issuer: g.issuer,
            oidcSub: g.oidcSub,
            ...(g.oidcEmail !== undefined ? { oidcEmail: g.oidcEmail } : {}),
            sub: attempt.identity.sub,
            sid: attempt.sessionId,
            linkFirstTime: g.linkFirstTime,
          });
        } catch {
          finalized = { ok: false, code: "sso_login_failed" };
        }
        if (!finalized.ok) {
          await this.env.ACCOUNTS.getByName(attempt.identity.sub).discard(attempt.sessionId);
          return reply({ error: finalized.code || "sso_login_failed" }, 401);
        }
      }
      return result;
    }));
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

/** Only login creation reaches this object, keyed by a salted address hash. */
export class LoginLimiter extends DurableObject<Env> {
  async consume(): Promise<boolean> {
    const now = nowSeconds();
    const minute = Math.floor(now / 60);
    const day = Math.floor(now / 86400);
    const old = this.ctx.storage.kv.get<{
      minute: number;
      short: number;
      day: number;
      daily: number;
    }>("limits");
    const next = {
      minute,
      day,
      short: old?.minute === minute ? old.short : 0,
      daily: old?.day === day ? old.daily : 0,
    };
    const times = Math.max(1, Math.floor(Number(this.env.LOGIN_LIMIT_TIMES ?? 1)) || 1);
    if (next.short >= 10 * times || next.daily >= 100 * times) return false;
    next.short++;
    next.daily++;
    this.ctx.storage.kv.put("limits", next);
    await this.ctx.storage.setAlarm((day + 1) * 86400 * 1000);
    return true;
  }
  async #consumeScaledBucket(key: string, shortMax: number, dailyMax: number): Promise<boolean> {
    const now = nowSeconds();
    const minute = Math.floor(now / 60);
    const day = Math.floor(now / 86400);
    const old = this.ctx.storage.kv.get<{
      minute: number;
      short: number;
      day: number;
      daily: number;
    }>(key);
    const next = {
      minute,
      day,
      short: old?.minute === minute ? old.short : 0,
      daily: old?.day === day ? old.daily : 0,
    };
    const times = Math.max(1, Math.floor(Number(this.env.LOGIN_LIMIT_TIMES ?? 1)) || 1);
    if (next.short >= shortMax * times || next.daily >= dailyMax * times) return false;
    next.short++;
    next.daily++;
    this.ctx.storage.kv.put(key, next);
    await this.ctx.storage.setAlarm((day + 1) * 86400 * 1000); // timer: daily cleanup deadline for org SSO login rate-limit bucket
    return true;
  }
  /** One-step company SSO login bucket per `(org, ip)`: 60/min, 1000/day, scaled by `LOGIN_LIMIT_TIMES`. */
  async consumeOrgSsoLogin(): Promise<boolean> {
    return this.#consumeScaledBucket("sso_login_limits", 60, 1000);
  }
  /** Pre-lookup IP discovery/probe bucket (`:sso-ip:`): 600/min, 10000/day, scaled by `LOGIN_LIMIT_TIMES`. */
  async consumeOrgSsoIp(): Promise<boolean> {
    return this.#consumeScaledBucket("sso_ip_limits", 600, 10000);
  }
  /** One code sent to an email, this object keyed by its salted hash: 5 an hour, 10 a day. */
  async consumeMail(): Promise<boolean> {
    const now = nowSeconds();
    const hour = Math.floor(now / 3600);
    const day = Math.floor(now / 86400);
    const old = this.ctx.storage.kv.get<{ hour: number; hourly: number; day: number; daily: number }>("mail");
    const next = { hour, day, hourly: old?.hour === hour ? old.hourly : 0, daily: old?.day === day ? old.daily : 0 };
    if (next.hourly >= 5 || next.daily >= 10) return false;
    next.hourly++;
    next.daily++;
    this.ctx.storage.kv.put("mail", next);
    await this.ctx.storage.setAlarm((day + 1) * 86400 * 1000);
    return true;
  }
  /**
   * Checks auth-failure and burst quotas for API keys (`sfa_` / `sfpk_`) in one RPC before hitting the singleton
   * Directory DO, reusing LOGIN_LIMITS with zero new bindings.
   */
  async checkAndConsumeApi(
    windowSec: number,
    maxReq: number,
    failWindowSec: number,
    maxFail: number,
  ): Promise<{ ok: boolean; retryAfter: number }> {
    const now = nowSeconds();
    const failWin = Math.floor(now / failWindowSec);
    const failOld = this.ctx.storage.kv.get<{ window: number; count: number }>("api_fail");
    const failCount = failOld?.window === failWin ? failOld.count : 0;
    if (failCount >= maxFail) {
      return { ok: false, retryAfter: Math.max(1, (failWin + 1) * failWindowSec - now) };
    }
    const reqWin = Math.floor(now / windowSec);
    const reqOld = this.ctx.storage.kv.get<{ window: number; count: number }>("api_req");
    const reqCount = reqOld?.window === reqWin ? reqOld.count : 0;
    if (reqCount >= maxReq) {
      return { ok: false, retryAfter: Math.max(1, (reqWin + 1) * windowSec - now) };
    }
    this.ctx.storage.kv.put("api_req", { window: reqWin, count: reqCount + 1 });
    const expireMs = Math.max((reqWin + 2) * windowSec, (failWin + 2) * failWindowSec) * 1000;
    await this.ctx.storage.setAlarm(expireMs);
    return { ok: true, retryAfter: 0 };
  }
  /** Records a failed API-key authentication (`sfa_` / `sfpk_` 401) in the same per-address limiter bucket. */
  async recordApiFailure(failWindowSec: number): Promise<void> {
    const now = nowSeconds();
    const failWin = Math.floor(now / failWindowSec);
    const failOld = this.ctx.storage.kv.get<{ window: number; count: number }>("api_fail");
    const failCount = failOld?.window === failWin ? failOld.count : 0;
    this.ctx.storage.kv.put("api_fail", { window: failWin, count: failCount + 1 });
    await this.ctx.storage.setAlarm((failWin + 2) * failWindowSec * 1000);
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

async function apiKeyLimiter(env: Env, request: Request, kind: "sfa" | "sfpk" | "sfsc") {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return env.LOGIN_LIMITS.getByName(await digest(`${env.AUTH_SIGNING_KEY}:apikey:${kind}:${ip}`));
}

export async function checkApiKeyRate(env: Env, request: Request, kind: "sfa" | "sfpk" | "sfsc"): Promise<{ ok: boolean; retryAfter: number }> {
  return (await apiKeyLimiter(env, request, kind)).checkAndConsumeApi(
    API_KEY_RATE.windowSec,
    API_KEY_RATE.maxReq,
    API_KEY_RATE.failWindowSec,
    API_KEY_RATE.maxFail,
  );
}

export async function recordApiKeyFailure(env: Env, request: Request, kind: "sfa" | "sfpk" | "sfsc"): Promise<void> {
  await (await apiKeyLimiter(env, request, kind)).recordApiFailure(API_KEY_RATE.failWindowSec);
}

export async function googleStart(env: Env, request: Request, provider?: "apple" | "afk"): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const challenge = url.searchParams.get("code_challenge") ?? "";
  const callback = url.searchParams.get("redirect_uri") ?? "";
  const rawClientId = url.searchParams.get("client_id");
  const rawNonce = url.searchParams.get("nonce");
  const rawOrg = url.searchParams.get("org");
  let identity: { clientId: string; nonce: string } | undefined;
  if (rawClientId !== null || rawNonce !== null) {
    if (cloudEnterprise().ssoEnabled === true && rawOrg !== null) return reply({ error: "invalid_login" }, 400);
    const client = lookupIdentityClient(rawClientId);
    if (!client || !validSecret(rawNonce) || !validIdentityRedirect(client, callback)) return reply({ error: "invalid_login" }, 400);
    identity = { clientId: client.id, nonce: rawNonce };
  } else if (!validRedirect(env, callback)) {
    return reply({ error: "invalid_login" }, 400);
  }
  if (!validSecret(state) || !validSecret(challenge) || url.searchParams.get("code_challenge_method") !== "S256") return reply({ error: "invalid_login" }, 400);
  let orgSsoCfg: OrgSsoLoginConfig | null = null;
  let orgSsoInvalid = false;
  if (rawOrg !== null && !provider && !identity && cloudEnterprise().ssoEnabled === true) {
    if (!(await consumeOrgSsoIpRate(env, request))) return limited();
    if (ORG_ID.test(rawOrg)) {
      orgSsoCfg = await env.DIRECTORY.getByName("primary").lookupOrgSsoForLogin({ org: rawOrg });
    }
    if (!orgSsoCfg) orgSsoInvalid = true;
  }
  const allowed = orgSsoCfg
    ? await consumeOrgSsoLoginRate(env, orgSsoCfg.org, request)
    : await consumeLoginRate(env, request);
  if (!allowed) return limited();
  const id = randomSecret();
  const name = (url.searchParams.get("name") ?? cloudProduct().name).slice(0, 80);
  return env.LOGINS.getByName(id).start(
    id,
    { redirect: callback, state, challenge, name },
    request,
    provider,
    identity,
    orgSsoCfg || orgSsoInvalid ? { config: orgSsoCfg, invalid: orgSsoInvalid } : undefined,
  );
}

export async function consumeLoginRate(env: Env, request: Request): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return env.LOGIN_LIMITS.getByName(await digest(`${env.AUTH_SIGNING_KEY}:${ip}`)).consume();
}

/** Pre-lookup IP discovery/probe bucket (600/min, 10000/day scaled by `LOGIN_LIMIT_TIMES`) charged before hitting `DIRECTORY`. */
export async function consumeOrgSsoIpRate(env: Env, request: Request): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return env.LOGIN_LIMITS.getByName(await digest(`${env.AUTH_SIGNING_KEY}:sso-ip:${ip}`)).consumeOrgSsoIp();
}

/** Per-`(org, ip)` bucket for corporate NATs signing into a verified SSO org without bypassing the 10/min global cap. */
export async function consumeOrgSsoLoginRate(env: Env, org: string, request: Request): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return env.LOGIN_LIMITS.getByName(await digest(orgSsoLoginRateKey(env.AUTH_SIGNING_KEY, org, ip))).consumeOrgSsoLogin();
}

/** Per-`(org, sub)` rate bucket so employees behind a shared corporate NAT do not exhaust each other's SSO quota. */
export async function consumeOrgSsoRate(env: Env, org: string, sub: string): Promise<boolean> {
  return env.LOGIN_LIMITS.getByName(await digest(orgSsoRateKey(env.AUTH_SIGNING_KEY, org, sub))).consume();
}

// Signing a pool station's subscriptions in from its machine's console, with no credential leaving the machine: the
// machine's agent drives the station's own sign-ins (accounts/index.ts `newLogin`, `startLogin`, `dropLogin`;
// accounts/login.ts `submitCode`) on the local status socket (api/status.ts `/v1/pool/logins*`, or a `login` in
// `PUT /v1/pool/config`), and reads back only what a person needs to finish one in their browser (`PoolLoginSnapshot`):
// the provider's own sign-in link, the device code, the state, and why it failed in a few fixed words
// (`POOL_LOGIN_WORDS`). Tokens, cookies, a PKCE verifier and whatever the command printed stay in the station (its log
// alone): a pasted authorization code comes in, is typed into the command and is never kept or said.
//
// - Only a pool station (`role` "pool") signs in this way, and only a subscription it may lend (`POOL_LOGIN_RUNTIMES`):
//   never a copy of another station's (`share.borrowed`), a key, a machine's own login or another runtime.
// - One at a time: another id while one is under way is refused (`pool_login_busy`), one past its deadline ended first.
//   The same id again is the same sign-in (its snapshot, nothing started again), one that ended within
//   POOL_LOGIN_KEPT_MS too (`recent`, kept across a restart in `<data>/share/pool-logins.json`, public fields alone); a
//   code is applied once by its sequence (`code_seq`), one at or below `code_seq_applied` never typed in again.
// - A profile signed in again is followed by its sign-in's run (`startedAt`): one a person started over it here ends the
//   pool's as replaced, never read, typed into or cancelled for the console.
// - What ended is said for POOL_LOGIN_KEPT_MS, as of when it ended (the accounts' changes tell it at once), then
//   forgotten as it is next read (no timer); a new account's sign-in that made no profile has its home removed.
// - The station leaving the pool's role ends the sign-in under way (`configured`).
// Pion: host_sessions `pool_logins.pion`, host_upkeep `share_pool_login.pion`: the same rules and words.

import { readFile, rename } from "node:fs/promises";
import { isIP } from "node:net";
import { LoginCommitting, type LoginJob, type LoginState } from "../accounts/login.ts";
import type { PoolBrowserLike } from "../browser/pool-browser.ts";
import type { PoolBrowserEnd } from "../browser/pool-browser-wire.ts";
import type { Viewer } from "../mesh/credential.ts";
import { clearAllLoginEgressOverrides, clearLoginEgressOverride, isPoolEgressStrict, markLoginEgressOverrideDone, setLoginEgressOverride } from "../ops/agent-env.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { LANGS, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { hold as holdUpdates } from "../updates/holds.ts";

type Json = any;

export const POOL_LOGIN_RUNTIMES = ["claude", "codex", "agy", "vibe", "copilot"] as const;
export type PoolLoginRuntime = (typeof POOL_LOGIN_RUNTIMES)[number];
export const isPoolLoginRuntime = (v: unknown): v is PoolLoginRuntime => typeof v === "string" && (POOL_LOGIN_RUNTIMES as readonly string[]).includes(v);

/// What the status socket says of a pool sign-in (DESIGN-CONTRACT §3.1), nothing else.
export type PoolLoginSnapshot = {
  id: string;
  runtime: PoolLoginRuntime;
  /// null while a new account's profile is not made yet; the profile signed in again from the start.
  profile_id: string | null;
  state: LoginState;
  url: string | null;
  user_code: string | null;
  error: string | null;
  started_at: number;
  expires_at: number;
  code_seq_applied: number;
  browser_available: boolean;
  browser_open: boolean;
};

/// How many concurrent pool sign-ins a single pool station allows (matches ACCOUNT_BROWSERS_MOST).
export const POOL_LOGIN_SLOTS = 4;
/// The most login directives a single `PUT /v1/pool/config` may carry (4 active runs + pending cancels).
export const POOL_LOGIN_DIRECTIVES_MOST = 8;
/// The most login snapshots `GET /v1/pool/state`'s `logins` array reports.
export const POOL_LOGIN_STATE_MOST = 16;
/// How long an ended sign-in is still said, and how many ended ones are kept for an id asked again.
export const POOL_LOGIN_KEPT_MS = 10 * 60_000;
export const POOL_LOGIN_RECENT_MOST = 1024;
export const POOL_LOGIN_CODE_MOST = 2048;
/// The file of the ended ones, beside pool.json.
export const POOL_LOGINS_FILE = "pool-logins.json";
/// What every answer that would say an end is, while that end is not written (`share/pool-logins.json`): asked again.
export const POOL_LOGIN_UNWRITTEN = "could not persist pool login state; retry";
const ID = /^[0-9A-Za-z_.:-]{1,128}$/;
const PROFILE_ID = /^[0-9A-Za-z_.:@+-]{1,256}$/;
const URL_MOST = 4096;
const USER_CODE = /^[A-Z0-9]{3,16}(?:-[A-Z0-9]{3,16}){0,3}$/;
const IP_LITERAL_CHARS = /^[0-9A-Fa-f:.]{2,45}$/;
const EGRESS_TIMEZONE = /^[A-Za-z0-9_+./-]{1,64}$/;
const EGRESS_LANG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/// Strict IPv4 or IPv6 literal check (no brackets, zone IDs, CIDR, whitespace, or shell metacharacters).
export function isPoolIpLiteral(v: unknown): v is string {
  return typeof v === "string" && IP_LITERAL_CHARS.test(v) && isIP(v) !== 0;
}

/// Validates an IANA timezone identifier for isolated browser sessions (no control chars or whitespace).
export function isPoolTimezone(v: unknown): v is string {
  return typeof v === "string" && EGRESS_TIMEZONE.test(v);
}

/// Validates a BCP-47 language tag (e.g. `en-US`, `vi-VN`, max 32 chars) for isolated browser sessions.
export function isPoolLang(v: unknown): v is string {
  return typeof v === "string" && v.length <= 32 && EGRESS_LANG.test(v);
}

const POOL_PROXY_URL_MOST = 2048;

function isPrivateOrLoopbackIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (kind === 6) {
    const clean = ip.split("%")[0]!.toLowerCase();
    let v6: string;
    try {
      v6 = new URL(`http://[${clean}]/`).hostname.slice(1, -1).toLowerCase();
    } catch {
      return false;
    }
    return v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
  }
  return false;
}

/// Validates an explicit upstream HTTP CONNECT proxy URL:
/// only `http://`, loopback or private IPv4/IPv6 literal host (127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12,
/// 192.168.0.0/16, 100.64.0.0/10, ::1, fc00::/7, fe80::/10), explicit valid port 1..65535, no path/query/hash.
export function isPoolProxyUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > POOL_PROXY_URL_MOST || /[\s\r\n\0]/.test(v)) return false;
  if (!v.startsWith("http://")) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" || (u.pathname !== "" && u.pathname !== "/") || u.search !== "" || u.hash !== "") return false;
  // Require explicit :port in the raw authority (new URL omits port 80 from u.port).
  const rest = v.slice("http://".length);
  const slash = rest.indexOf("/");
  const authority = slash >= 0 ? rest.slice(0, slash) : rest;
  const at = authority.lastIndexOf("@");
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  let portStr = "";
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 2 || hostPort[close + 1] !== ":") return false;
    portStr = hostPort.slice(close + 2);
  } else {
    const colon = hostPort.lastIndexOf(":");
    if (colon <= 0 || hostPort.indexOf(":") !== colon) return false;
    portStr = hostPort.slice(colon + 1);
  }
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return isPrivateOrLoopbackIp(host);
}

/// Redacts credentials from a proxy URL for safe logging (prints only `host:port` or `[redacted]`).
export function redactPoolProxyUrl(v: string): string {
  try {
    const u = new URL(v);
    if (!u.hostname) return "[redacted]";
    const port = u.port || (u.protocol === "http:" ? "80" : u.protocol === "https:" ? "443" : "");
    return port ? `${u.hostname}:${port}` : u.hostname;
  } catch {
    return "[redacted]";
  }
}

export const POOL_NOT_POOL = "machine is not a pool host";
export const POOL_LOGIN_BUSY = "pool_login_busy";
/// Every reason a snapshot ever says (`error`): never what a command printed.
export const POOL_LOGIN_WORDS = {
  timedOut: "sign-in timed out",
  invalidCode: "invalid verification code",
  saveFailed: "could not save profile",
  accountOnHold: "account is on hold",
  accessDenied: "access denied by provider",
  cliMissing: "runtime CLI is not installed on this station",
  failed: "sign-in failed",
  replaced: "sign-in was replaced on this station",
  gone: "sign-in is no longer on this station",
  notStarted: "sign-in could not start",
  notPool: POOL_NOT_POOL,
} as const;
const POOL_LOGIN_WORD_SET: ReadonlySet<string> = new Set(Object.values(POOL_LOGIN_WORDS));

/// A snapshot's `error`, normalized to `POOL_LOGIN_WORDS` alone (never arbitrary persisted or refusal text).
export function poolLoginWord(v: unknown, fallback: string = POOL_LOGIN_WORDS.failed): string | null {
  if (typeof v !== "string" || v === "") return null;
  return POOL_LOGIN_WORD_SET.has(v) ? v : fallback;
}

/// What a parameter of a sign-in page may be: anything of PARAM_VALUE (`any`), one of some values, a callback of the
/// runtime's sign-in (`redirect`: POOL_LOGIN_CALLBACKS or this machine's loopback), or a device code (`user_code`).
type ParamRule = "any" | "redirect" | "user_code" | readonly string[];
const BOOL = ["true", "false"] as const;
const OAUTH: Record<string, ParamRule> = { client_id: "any", response_type: ["code"], redirect_uri: "redirect", scope: "any", state: "any", code_challenge: "any", code_challenge_method: ["S256"] };
const CLAUDE_PAGE: Record<string, ParamRule> = { ...OAUTH, code: ["true"], organization: "any", login_hint: "any", login_method: "any", email: "any" };
const DEVICE_PAGE: Record<string, ParamRule> = { user_code: "user_code" };
/// Where each runtime's sign-in sends a person (its host and path exactly: what the station's sign-ins print), and the
/// parameters each page's link may carry, every one public.
export const POOL_LOGIN_PAGES: Record<PoolLoginRuntime, Record<string, Record<string, ParamRule>>> = {
  claude: { "claude.com/cai/oauth/authorize": CLAUDE_PAGE, "claude.ai/oauth/authorize": CLAUDE_PAGE, "platform.claude.com/oauth/authorize": CLAUDE_PAGE, "console.anthropic.com/oauth/authorize": CLAUDE_PAGE },
  codex: {
    "auth.openai.com/codex/device": DEVICE_PAGE,
    "auth.openai.com/oauth/authorize": { ...OAUTH, id_token_add_organizations: BOOL, codex_cli_simplified_flow: BOOL, originator: "any", audience: "any", organization: "any", prompt: "any", login_hint: "any" },
  },
  agy: Object.fromEntries(["accounts.google.com/o/oauth2/auth", "accounts.google.com/o/oauth2/v2/auth"].map((page) => [page, { ...OAUTH, access_type: ["offline", "online"], prompt: "any", include_granted_scopes: BOOL, login_hint: "any", email: "any", hd: "any" }])),
  vibe: {
    "auth.mistral.ai/oauth2/device/verify": DEVICE_PAGE,
    "auth.mistral.ai/oauth2/auth": { ...OAUTH, audience: "any", nonce: "any", prompt: "any", login_hint: "any" },
  },
  copilot: { "github.com/login/device": DEVICE_PAGE },
};
/// The callbacks a runtime's sign-in names besides this machine's loopback (`http://localhost`, `127.0.0.1`, `[::1]`).
export const POOL_LOGIN_CALLBACKS: Record<PoolLoginRuntime, readonly string[]> = {
  claude: ["https://platform.claude.com/oauth/code/callback", "https://console.anthropic.com/oauth/code/callback", "https://claude.ai/oauth/code/callback", "https://claude.com/oauth/code/callback"],
  codex: [],
  agy: ["https://antigravity.google/oauth-callback", "https://sdk.cloud.google.com/authcode.html", "https://codeassist.google.com/authcode"],
  vibe: [],
  copilot: [],
};
const LOOPBACK = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~\/-]*)?$/;

/// What a parameter's value may hold: unreserved characters, percent escapes, and the sub-delimiters a browser reads in
/// a query as they are (no `'`, which it would escape; no `&`, `#`, `\` or space).
const PARAM_VALUE = /^(?:[A-Za-z0-9\-._~!$()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;
/// Claude Code compact OAuth query segment: 1+ base64url scope bitmask chars + 43-char PKCE code_challenge.
const COMPACT_CLAUDE_QUERY = /^[A-Za-z0-9_-]{44,128}$/;

/// A request refused: its status and what is said (`login`: the sign-in it is about, where there is one).
export class PoolLoginRefused extends Error {
  readonly status: number;
  readonly login: PoolLoginSnapshot | null;
  constructor(status: number, message: string, login: PoolLoginSnapshot | null = null) {
    super(message);
    this.status = status;
    this.login = login;
  }
  body(): Json {
    return this.login === null ? { error: this.message } : { error: this.message, login: this.login };
  }
}

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const terminal = (s: LoginState) => s === "done" || s === "failed" || s === "cancelled";
const waitingForCode = (s: LoginState | undefined) => s === "needs_code" || s === "needs_project";

/// A link said only where it is `runtime`'s own sign-in page (POOL_LOGIN_PAGES), read as a browser reads it: `https://`,
/// then the page's host and path exactly (so no user, port, `\`, escape or dot segment), then that page's own public
/// parameters alone, each once (named as unescaped), each value as its rule says (`code=true`, `S256`, a callback of its
/// runtime's, a device code), never a fragment; said as the browser's own reading of it, which is the link itself.
export function saidUrl(u: unknown, runtime: PoolLoginRuntime): string | null {
  if (typeof u !== "string" || u.length > URL_MOST || !u.startsWith("https://")) return null;
  const rest = u.slice(8);
  const q = rest.indexOf("?");
  const page = q < 0 ? rest : rest.slice(0, q);
  // (own keys alone: `toString` or `__proto__` is no page and no parameter)
  const pages = Object.hasOwn(POOL_LOGIN_PAGES, runtime) ? POOL_LOGIN_PAGES[runtime] : undefined;
  const rules = pages !== undefined && Object.hasOwn(pages, page) ? pages[page] : undefined;
  if (rules === undefined) return null;
  if (q >= 0) {
    const query = rest.slice(q + 1);
    const seen = new Set<string>();
    const parts = query === "" ? [] : query.split("&");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const eq = part.indexOf("=");
      if (i === 0 && eq < 0 && runtime === "claude" && page === "claude.ai/oauth/authorize" && COMPACT_CLAUDE_QUERY.test(part)) continue;
      const name = paramName(eq < 0 ? part : part.slice(0, eq));
      const rule = name === null || !Object.hasOwn(rules, name) ? undefined : rules[name];
      if (name === null || rule === undefined || seen.has(name)) return null;
      seen.add(name);
      const raw = eq < 0 ? "" : part.slice(eq + 1);
      if (!PARAM_VALUE.test(raw)) return null;
      let value: string;
      try {
        value = decodeURIComponent(raw);
      } catch {
        return null;
      }
      if (rule === "redirect" ? !(LOOPBACK.test(value) || POOL_LOGIN_CALLBACKS[runtime].includes(value)) : rule === "user_code" ? saidUserCode(value) === null : rule !== "any" && !rule.includes(value)) return null;
    }
  }
  try {
    const url = new URL(u);
    return url.href === u ? url.href : null;
  } catch {
    return null;
  }
}

/// A parameter's name as unescaped (null: one with an escape that is not one, or not of `[a-z0-9_]`).
function paramName(raw: string): string | null {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "%") {
      const hex = raw.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 2;
    } else out += raw[i];
  }
  return /^[a-z0-9_]+$/.test(out) ? out : null;
}

/// A device code said only where it is one (groups of 3 to 16 capitals or digits, up to four, joined by `-`).
export function saidUserCode(c: unknown): string | null {
  return typeof c === "string" && USER_CODE.test(c) ? c : null;
}

/// The words the accounts end a sign-in with at its deadline.
const POOL_LOGIN_TIMED_OUT = ["station.login.timedOut", "station.login.verifyTimedOut", "station.login.copilotExpired"];

/// Standalone token match for provider account-on-hold callback errors (bounded by string boundary or non-`[a-z0-9_]`).
const ACCOUNT_ON_HOLD = /(?:^|[^a-z0-9_])(?:account_on_hold|account (?:is )?on hold)(?:$|[^a-z0-9_])/;

/// Classifies a structured OAuth loopback callback error into a fixed `POOL_LOGIN_WORDS` entry, or null for any other error.
export function callbackErrorWord(refused: string | null | undefined): string | null {
  if (typeof refused !== "string" || refused === "") return null;
  const lower = refused.toLowerCase();
  if (ACCOUNT_ON_HOLD.test(lower)) return POOL_LOGIN_WORDS.accountOnHold;
  const sep = lower.indexOf(": ");
  const code = (sep >= 0 ? lower.slice(0, sep) : lower).trim();
  if (code === "access_denied") return POOL_LOGIN_WORDS.accessDenied;
  return null;
}

/// What the accounts said of a failed sign-in, as one of POOL_LOGIN_WORDS: a structured OAuth callback refusal, a
/// missing runtime CLI, its deadline, else that it failed (what it said kept in the station's log alone).
function failedWords(raw: string | null, callbackRefused?: string | null, cliMissing?: boolean): string {
  const cb = callbackErrorWord(callbackRefused);
  if (cb !== null) return cb;
  if (cliMissing === true) return POOL_LOGIN_WORDS.cliMissing;
  if (raw !== null && LANGS.some((l) => POOL_LOGIN_TIMED_OUT.some((k) => raw === tr(l, k)))) return POOL_LOGIN_WORDS.timedOut;
  return POOL_LOGIN_WORDS.failed;
}

const seqOf = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new PoolLoginRefused(400, `${what} must be a non-negative integer`);
  return v;
};
const codeOf = (v: unknown): string => {
  if (typeof v !== "string" || v.length < 1 || v.length > POOL_LOGIN_CODE_MOST) throw new PoolLoginRefused(400, `code must be a string of 1 to ${POOL_LOGIN_CODE_MOST} characters`);
  return v;
};
const only = (o: Record<string, unknown>, keys: string[], what: string) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new PoolLoginRefused(400, `${what}: unknown field ${k}`);
};

/// A sign-in asked for: a new account of `runtime` (`enterprise`: a company's Google account, the Antigravity CLI's
/// alone), or profile `profile_id` signed in again (its `runtime` checked against the profile's where both are given);
/// with a code to apply at once, by its sequence or not, and optional egress proxy URL or IP/DNS for `pool-netns`.
export type PoolLoginStart = { id: string; runtime?: PoolLoginRuntime; profile_id?: string; enterprise?: boolean; code?: string; code_seq?: number; egress_source_ip?: string; egress_dns?: string; egress_proxy_url?: string; egress_timezone?: string; egress_lang?: string; egress_expected_ip?: string };
/// A `login` of `PUT /v1/pool/config` (DESIGN-CONTRACT §3.2): what the console wants of its sign-in, put again as it
/// stands; `code_seq` alone (0 before any code, or once the console let a code go) asks no code to be typed in.
export type PoolLoginDirective = PoolLoginStart & { action: "run" | "cancel" };

function startOf(o: Record<string, unknown>, what: string, needSeq: boolean): PoolLoginStart {
  if (typeof o.id !== "string" || !ID.test(o.id)) throw new PoolLoginRefused(400, `${what}: id must be an id of at most 128 characters`);
  const out: PoolLoginStart = { id: o.id };
  const hasRuntime = o.runtime !== undefined && o.runtime !== null;
  const hasProfile = o.profile_id !== undefined && o.profile_id !== null;
  if (!hasRuntime && !hasProfile) throw new PoolLoginRefused(400, `${what}: give runtime (a new account) or profile_id (one signed in again)`);
  if (hasRuntime) {
    if (!isPoolLoginRuntime(o.runtime)) throw new PoolLoginRefused(400, `${what}: runtime must be one of ${POOL_LOGIN_RUNTIMES.join(", ")}`);
    out.runtime = o.runtime;
  }
  if (hasProfile) {
    if (typeof o.profile_id !== "string" || !PROFILE_ID.test(o.profile_id)) throw new PoolLoginRefused(400, `${what}: profile_id must be a profile id`);
    out.profile_id = o.profile_id;
  }
  if (o.enterprise !== undefined && o.enterprise !== null) {
    if (typeof o.enterprise !== "boolean") throw new PoolLoginRefused(400, `${what}: enterprise must be a boolean`);
    if (o.enterprise && out.runtime !== "agy") throw new PoolLoginRefused(400, `${what}: enterprise is only for an agy account`);
    if (o.enterprise) out.enterprise = true;
  }
  if (o.code_seq !== undefined && o.code_seq !== null) out.code_seq = seqOf(o.code_seq, `${what}: code_seq`);
  if (o.code !== undefined && o.code !== null) {
    out.code = codeOf(o.code);
    if (needSeq && (out.code_seq === undefined || out.code_seq < 1)) throw new PoolLoginRefused(400, `${what}: a code goes with its code_seq of 1 or more`);
  }
  if (o.egress_source_ip !== undefined && o.egress_source_ip !== null) {
    if (!isPoolIpLiteral(o.egress_source_ip)) throw new PoolLoginRefused(400, `${what}: egress_source_ip must be a valid IPv4 or IPv6 literal`);
    out.egress_source_ip = o.egress_source_ip;
  }
  if (o.egress_dns !== undefined && o.egress_dns !== null) {
    if (!isPoolIpLiteral(o.egress_dns)) throw new PoolLoginRefused(400, `${what}: egress_dns must be a valid IPv4 or IPv6 literal`);
    if (out.egress_source_ip === undefined) throw new PoolLoginRefused(400, `${what}: egress_dns requires egress_source_ip`);
    if (isIP(out.egress_source_ip) !== isIP(o.egress_dns)) throw new PoolLoginRefused(400, `${what}: egress_source_ip and egress_dns must use the same IP family`);
    out.egress_dns = o.egress_dns;
  }
  if (o.egress_proxy_url !== undefined && o.egress_proxy_url !== null) {
    if (!isPoolProxyUrl(o.egress_proxy_url)) throw new PoolLoginRefused(400, `${what}: egress_proxy_url must be a valid http:// private or loopback IP literal URL with port`);
    out.egress_proxy_url = o.egress_proxy_url;
  }
  if (o.egress_timezone !== undefined && o.egress_timezone !== null) {
    if (!isPoolTimezone(o.egress_timezone)) throw new PoolLoginRefused(400, `${what}: egress_timezone must be a valid IANA timezone identifier`);
    out.egress_timezone = o.egress_timezone;
  }
  if (o.egress_lang !== undefined && o.egress_lang !== null) {
    if (!isPoolLang(o.egress_lang)) throw new PoolLoginRefused(400, `${what}: egress_lang must be a valid BCP-47 language tag`);
    out.egress_lang = o.egress_lang;
  }
  if (o.egress_expected_ip !== undefined && o.egress_expected_ip !== null) {
    if (!isPoolIpLiteral(o.egress_expected_ip)) throw new PoolLoginRefused(400, `${what}: egress_expected_ip must be a valid IPv4 or IPv6 literal`);
    out.egress_expected_ip = o.egress_expected_ip;
  }
  return out;
}

/// `POST /v1/pool/logins`'s body, or why not.
export function parsePoolLoginStart(body: unknown): PoolLoginStart {
  if (!isObject(body)) throw new PoolLoginRefused(400, "a pool login is a JSON object");
  only(body, ["id", "runtime", "profile_id", "enterprise", "code", "code_seq", "egress_source_ip", "egress_dns", "egress_proxy_url", "egress_timezone", "egress_lang", "egress_expected_ip"], "pool login");
  return startOf(body, "pool login", false);
}

/// `POST /v1/pool/logins/:id/code`'s body, or why not.
export function parsePoolLoginCode(body: unknown): { code: string; seq?: number } {
  if (!isObject(body)) throw new PoolLoginRefused(400, "a pool login's code is a JSON object");
  only(body, ["code", "seq"], "pool login code");
  const code = codeOf(body.code);
  return body.seq === undefined || body.seq === null ? { code } : { code, seq: seqOf(body.seq, "seq") };
}

/// A config's `login`, or why not (share/pool.ts `parsePoolConfig` words it as a PoolConfigError).
export function parsePoolLoginDirective(v: unknown): PoolLoginDirective {
  if (!isObject(v)) throw new PoolLoginRefused(400, "login must be an object");
  only(v, ["id", "action", "runtime", "profile_id", "enterprise", "code", "code_seq", "egress_source_ip", "egress_dns", "egress_proxy_url", "egress_timezone", "egress_lang", "egress_expected_ip"], "login");
  if (v.action === "cancel") {
    if (typeof v.id !== "string" || !ID.test(v.id)) throw new PoolLoginRefused(400, "login: id must be an id of at most 128 characters");
    return { id: v.id, action: "cancel" };
  }
  if (v.action !== "run") throw new PoolLoginRefused(400, "login: action must be run or cancel");
  return { ...startOf(v, "login", true), action: "run" };
}

/// What the pool's sign-ins are made of: whether this station is a pool now, its clock, its profiles as config.json
/// has them, the accounts' sign-ins (accounts/index.ts, by the id each runs under: a new account's `login-…`, a
/// profile's own id) and how they tell their changes, and where the ended ones are kept (none: not kept).
export type PoolLoginDeps = {
  isPool(): boolean;
  now(): number;
  profile(id: string): Json | undefined;
  newLogin(input: Record<string, unknown>, opts?: { egressProxyUrl?: string }): Promise<{ id: string; job: LoginJob }>;
  startLogin(profile: string, opts?: { egressProxyUrl?: string }): Promise<LoginJob>;
  /// Each false where the sign-in is writing what it signed in with, or its profile is being made: it ends as that does.
  dropLogin(key: string): Promise<boolean>;
  cancel(key: string): boolean;
  job(key: string): LoginJob | null;
  pending(key: string): { created: string | null; error: string | null } | null;
  submitCode(key: string, code: string): Promise<LoginJob>;
  browserAvailable?(): boolean;
  browser?(key: string): PoolBrowserLike | null;
  openBrowser?(key: string, run: number | undefined, egress?: { proxyUrl?: string; sourceIp?: string; dnsServer?: string; strict?: boolean; timezone?: string; lang?: string; expectedIp?: string }): Promise<PoolBrowserLike>;
  /// Whether `egress_strict` is enabled (defaults to `isPoolEgressStrict()`).
  egressStrict?: () => boolean;
  changes?: (listener: () => void) => () => void;
  file?: string;
  /// How `file` is read (tests hold a read back; none: from disk).
  read?: (file: string) => Promise<string>;
  /// How `file` is written (tests hold a write; none: `writePrivateSoon`).
  write?: (file: string, text: string) => Promise<void>;
  /// How often this station has left the pool's role (share/index.ts `poolLeftGen`): a sign-in started across a change
  /// of it is ended, a config's `login` of an earlier one never started.
  leftGen?: () => number;
};

/// The sign-in under way or last ended: the console's id for it, the accounts' (`key`) and its run (`startedAt`), a new
/// account's or not (`fresh`), the codes applied, why the last one was not taken (`codeError`), and what was said once
/// it ended (`ended`, at `endedAt`).
type Entry = {
  id: string;
  runtime: PoolLoginRuntime;
  key: string;
  run: number | undefined;
  profile: string | null;
  fresh: boolean;
  startedAt: number;
  expiresAt: number;
  applied: number;
  codeError: string | null;
  ended: PoolLoginSnapshot | null;
  endedAt: number | null;
  /// Whether it is one of the kept (started, or read back): a refusal said in its place is not, and its id may start.
  kept: boolean;
  /// Optional transparent egress IP/DNS or explicit proxy URL and browser environment carried on the login directive.
  egressSourceIp?: string;
  egressDns?: string;
  egressProxyUrl?: string;
  egressTimezone?: string;
  egressLang?: string;
  egressExpectedIp?: string;
};
/// One that ended, kept POOL_LOGIN_KEPT_MS for its id asked again: its public fields alone (no link, no code).
type Recent = Omit<PoolLoginSnapshot, "url" | "user_code" | "browser_available" | "browser_open"> & { ended_at: number };

/// What the accounts refused of a sign-in, said as a refusal of the pool's (its status where it has one, what it said
/// kept in the log).
async function started<T>(asked: Promise<T>): Promise<T> {
  try {
    return await asked;
  } catch (e) {
    // (a sign-in of the profile writing what it signed in with keeps its place: busy, never replaced)
    if (e instanceof LoginCommitting) throw new PoolLoginRefused(409, POOL_LOGIN_BUSY);
    const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 500;
    log.warn("share", "a pool sign-in did not start", { error: (e as Error).message });
    throw new PoolLoginRefused(status, POOL_LOGIN_WORDS.notStarted);
  }
}

/// pool-logins.json as read (anything of another shape dropped).
export function readRecent(raw: unknown, now: number): Recent[] {
  if (!isObject(raw) || !Array.isArray(raw.recent)) return [];
  const out: Recent[] = [];
  for (const r of raw.recent) {
    if (!isObject(r) || typeof r.id !== "string" || !ID.test(r.id) || !isPoolLoginRuntime(r.runtime) || !terminal(r.state)) continue;
    if (typeof r.ended_at !== "number" || now - r.ended_at > POOL_LOGIN_KEPT_MS) continue;
    const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? v : 0);
    const error = poolLoginWord(r.error, POOL_LOGIN_WORDS.failed);
    out.push({ id: r.id, runtime: r.runtime, profile_id: typeof r.profile_id === "string" ? r.profile_id : null, state: r.state, error, started_at: num(r.started_at), expires_at: num(r.expires_at), ended_at: r.ended_at, code_seq_applied: num(r.code_seq_applied) });
  }
  return out;
}

/// The account a pool sign-in is made under (accounts/index.ts `save`'s `by`): the machine's agent, on its socket.
export const POOL_LOGIN_VIEWER: Viewer = { sub: "monoid-machine", email: "monoid-machine@localhost", name: "Monoid Machine", role: "owner", workspace: "", device: "status.sock" };

export class PoolLogins {
  #entries = new Map<string, Entry>();
  #recent: Recent[] = [];
  #orderSeq = 0;
  #orderOf = new Map<string, { at: number; seq: number }>();
  #loaded: Promise<void>;
  /// Whether the ended ones were read (or there were none): until they are, nothing is started, said ended or written.
  #loadOk = false;
  #writes: Promise<void> = Promise.resolve();
  /// The ended ones not written yet (a write that failed): written again with the next request.
  #dirty = false;
  /// The writes made, and the last one known written.
  #writesMade = 0;
  #written = 0;
  /// Each ended one's write (`#write`'s number), until it is let go: said as ended once that write is made.
  #keptBy = new Map<string, number>();
  #seenLeft: number;
  #turn: Promise<unknown> = Promise.resolve();
  #letGo: (() => void) | null = null;
  #off: () => void;
  private readonly deps: PoolLoginDeps;
  constructor(deps: PoolLoginDeps) {
    this.deps = deps;
    this.#seenLeft = deps.leftGen?.() ?? 0;
    this.#loaded = this.#load();
    // (what ended is said as of when it ended, read or not)
    this.#off = deps.changes?.(() => void this.said()) ?? (() => {});
  }

  /// The ended ones read back, the newest said again as the one last ended (the console hears it after a restart too):
  /// none there is none; one not JSON is set aside (`.corrupt`) as none; one that cannot be read is read again later,
  /// never written over.
  async #load(): Promise<void> {
    const file = this.deps.file;
    if (file === undefined) return void (this.#loadOk = true);
    let raw: unknown;
    try {
      const text = await (this.deps.read ?? ((f: string) => readFile(f, "utf8")))(file);
      try {
        raw = JSON.parse(text);
      } catch {
        log.warn("share", "the pool's ended sign-ins were not JSON; set aside", { file });
        await rename(file, `${file}.corrupt`);
        raw = null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return void log.warn("share", "the pool's ended sign-ins could not be read", { error: (err as Error).message });
      raw = null;
    }
    // (once read, never a read that came back later over what was written since)
    if (this.#loadOk) return;
    this.#mergeRecent(readRecent(raw, this.deps.now()));
    this.#loadOk = true;
  }

  /// The ended ones read, read again where they could not be, or why not (503).
  async #ready(): Promise<void> {
    await this.#loaded;
    if (this.#loadOk) return;
    this.#loaded = this.#load();
    await this.#loaded;
    if (!this.#loadOk) throw new PoolLoginRefused(503, POOL_LOGIN_UNWRITTEN);
  }

  /// One request at a time: two ids asked at once never both start. Its answer (`said`, of what `f` gave) is made once
  /// what ended is written, so it says that end.
  #serial<T, R = T>(f: () => Promise<T>, said?: (t: T) => R): Promise<R> {
    const run = this.#turn.then(() => this.#loaded).then(async () => {
      let t: T;
      try {
        t = await f();
      } finally {
        // (what ended is written before it is answered: a station taken over meanwhile never forgets it)
        this.said();
        await this.#kept();
      }
      return said === undefined ? (t as unknown as R) : said(t);
    });
    this.#turn = run.catch(() => {});
    return run;
  }

  #noteOrder(id: string, at: number): void {
    this.#orderOf.set(id, { at, seq: ++this.#orderSeq });
  }

  #pruneOrder(now: number): void {
    const live = new Set<string>();
    for (const [id, e] of this.#entries) {
      if (e.endedAt === null || now - e.endedAt <= POOL_LOGIN_KEPT_MS) live.add(id);
    }
    for (const r of this.#recent) {
      if (now - r.ended_at <= POOL_LOGIN_KEPT_MS) live.add(r.id);
    }
    for (const id of this.#orderOf.keys()) {
      if (!live.has(id)) this.#orderOf.delete(id);
    }
  }

  /// Id `id` asked again: true where it ended within POOL_LOGIN_KEPT_MS, promoting it in display order.
  #again(id: string): boolean {
    const now = this.deps.now();
    const e = this.#entries.get(id);
    if (e !== undefined && e.kept && e.ended !== null && e.endedAt !== null && now - e.endedAt <= POOL_LOGIN_KEPT_MS) {
      this.#noteOrder(id, Math.max(now, e.endedAt));
      return true;
    }
    const r = this.#recent.find((x) => x.id === id && now - x.ended_at <= POOL_LOGIN_KEPT_MS);
    if (r !== undefined) {
      this.#noteOrder(id, Math.max(now, r.ended_at));
      return true;
    }
    return false;
  }

  /// Refreshes all tracked entries, expiring ended ones past POOL_LOGIN_KEPT_MS and syncing the update hold.
  #refreshAll(): void {
    const now = this.deps.now();
    for (const [id, e] of [...this.#entries.entries()]) {
      this.#snapshot(e);
      if (e.endedAt !== null && now - e.endedAt > POOL_LOGIN_KEPT_MS) {
        this.#entries.delete(id);
      }
    }
    this.#pruneOrder(now);
    this.#syncHold();
  }

  #maskUnwritten(id: string, s: PoolLoginSnapshot): PoolLoginSnapshot {
    // (an end not written yet is not said as one: the console hears it once a station started again would too)
    if (terminal(s.state) && (this.#keptBy.get(id) ?? 0) > this.#written) return { ...s, state: "verifying", error: null };
    return s;
  }

  /// All active and recently ended sign-ins (`GET /v1/pool/state`'s `logins`), sorted deterministically:
  /// active first (`started_at` asc), then recently ended (`order.at` desc, `order.seq` desc, `id` asc), capped at POOL_LOGIN_STATE_MOST.
  saidAll(): PoolLoginSnapshot[] {
    this.#refreshAll();
    const now = this.deps.now();
    const active: { startedAt: number; id: string; snap: PoolLoginSnapshot }[] = [];
    const ended: { ordAt: number; ordSeq: number; id: string; snap: PoolLoginSnapshot }[] = [];
    const seenEnded = new Set<string>();
    for (const e of this.#entries.values()) {
      const s = this.#snapshot(e);
      if (e.ended === null) {
        active.push({ startedAt: s.started_at, id: e.id, snap: s });
      } else {
        seenEnded.add(e.id);
        const ord = this.#orderOf.get(e.id) ?? { at: e.endedAt ?? 0, seq: 0 };
        ended.push({ ordAt: ord.at, ordSeq: ord.seq, id: e.id, snap: this.#maskUnwritten(e.id, s) });
      }
    }
    for (const r of this.#recent) {
      if (now - r.ended_at > POOL_LOGIN_KEPT_MS || seenEnded.has(r.id) || this.#entries.has(r.id)) continue;
      seenEnded.add(r.id);
      const { ended_at: endedAt, ...rest } = r;
      const snap: PoolLoginSnapshot = { ...rest, url: null, user_code: null, ...this.#browserFields() };
      const ord = this.#orderOf.get(r.id) ?? { at: endedAt, seq: 0 };
      ended.push({ ordAt: ord.at, ordSeq: ord.seq, id: r.id, snap: this.#maskUnwritten(r.id, snap) });
    }
    active.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    ended.sort((a, b) => b.ordAt - a.ordAt || b.ordSeq - a.ordSeq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return [...active.map((x) => x.snap), ...ended.map((x) => x.snap)].slice(0, POOL_LOGIN_STATE_MOST);
  }

  /// The primary sign-in said now, null for none (`GET /v1/pool/state`'s `login`): earliest active, else most
  /// recently ended within POOL_LOGIN_KEPT_MS.
  said(): PoolLoginSnapshot | null {
    return this.saidAll()[0] ?? null;
  }

  /// The ended ones written, or why not (503): every answer that says an end waits for it.
  async #kept(): Promise<void> {
    await this.#ready();
    if (this.#dirty) this.#write();
    await this.#writes;
    if (this.#dirty) throw new PoolLoginRefused(503, POOL_LOGIN_UNWRITTEN);
  }

  /// `GET /v1/pool/logins/:id`: the one under way or ended within POOL_LOGIN_KEPT_MS.
  /// One request at a time like the others, so no two read the ended ones again at once.
  async get(id: string): Promise<PoolLoginSnapshot> {
    this.#pool();
    // (an end the accounts' sign-in reached since it was last read is noticed, then written, then said: `#serial`)
    return this.#serial(async () => this.#pool(), () => this.#found(id));
  }

  #found(id: string): PoolLoginSnapshot {
    this.#refreshAll();
    const e = this.#entries.get(id);
    if (e !== undefined) return this.#maskUnwritten(e.id, this.#snapshot(e));
    const r = this.#recentOf(id);
    if (r !== null) return this.#maskUnwritten(r.id, r);
    throw new PoolLoginRefused(404, `no pool login ${id}`);
  }

  #recentOf(id: string): PoolLoginSnapshot | null {
    const now = this.deps.now();
    const r = this.#recent.find((x) => x.id === id && now - x.ended_at <= POOL_LOGIN_KEPT_MS);
    if (r === undefined) return null;
    const { ended_at: _ended, ...rest } = r;
    return { ...rest, url: null, user_code: null, ...this.#browserFields() };
  }

  /// `POST /v1/pool/logins`.
  start(asked: PoolLoginStart, reqGen?: number): Promise<PoolLoginSnapshot> {
    // (the role as the request came: left at any wait after it, nothing is started)
    const gen = reqGen ?? this.deps.leftGen?.() ?? 0;
    return this.#serial(async () => {
      this.#pool();
      // (nothing started while an end is not written, or the ended ones not read: 503 first)
      await this.#kept();
      if (this.#leftMeanwhile(gen)) throw new PoolLoginRefused(409, POOL_NOT_POOL);
      await this.#begin(asked, gen);
      if (asked.code !== undefined) await this.#code(asked.id, asked.code, asked.code_seq, true);
    }, () => this.#found(asked.id));
  }

  /// `POST /v1/pool/logins/:id/code`.
  code(id: string, code: string, seq?: number, reqGen?: number): Promise<PoolLoginSnapshot> {
    const gen = reqGen ?? this.deps.leftGen?.() ?? 0;
    return this.#serial(async () => {
      this.#pool();
      await this.#kept();
      if (this.#leftMeanwhile(gen)) throw new PoolLoginRefused(409, POOL_NOT_POOL);
      this.#found(id);
      await this.#code(id, code, seq, true);
    }, () => this.#found(id));
  }

  /// `DELETE /v1/pool/logins/:id`: ended and its home removed; one not known, or ended already, is answered the same.
  cancel(id: string): Promise<PoolLoginSnapshot | null> {
    return this.#serial(async () => {
      this.#pool();
      const s = await this.#cancel(id);
      if (s === null) this.#again(id);
      return s;
    }, (s) => (s !== null ? s : this.#recentOf(id)));
  }

  /// A config put (`PUT /v1/pool/config`, once taken): the station out of the pool's role ends all active sign-ins;
  /// then its directives (cancels first to free slots, then runs in order), which are never refused as a request is:
  /// what cannot start is recorded as a non-persisted failed snapshot for that id alone, never affecting other active logins.
  configured(directives: PoolLoginDirective | PoolLoginDirective[] | undefined, gen?: number, pool?: boolean): Promise<void> {
    const list: PoolLoginDirective[] = directives === undefined ? [] : Array.isArray(directives) ? directives : [directives];
    if (!this.isPool() || this.leftGen() !== this.#seenLeft) this.#closeBrowser("not_pool");
    return this.#serial(async () => {
      const left = this.deps.leftGen?.() ?? 0;
      if (left !== this.#seenLeft) {
        this.#seenLeft = left;
        await this.#cancelAll();
      }
      if (gen !== undefined && gen !== left) return;
      if (pool === false || !this.deps.isPool()) {
        await this.#cancelAll();
        for (const d of list) {
          if (d.action === "run" && !this.#again(d.id) && !this.#hasKnown(d.id)) this.#refused(d, POOL_NOT_POOL);
        }
        return;
      }
      if (list.length === 0) return;
      // First pass: process all cancels to free slots before starting new runs.
      for (const d of list) {
        if (d.action !== "cancel") continue;
        if ((await this.#cancel(d.id)) === null) this.#again(d.id);
      }
      const runs = list.filter((d) => d.action === "run");
      if (runs.length === 0) return;
      await this.#kept();
      // (a role left while that was written: the put's logins are not started)
      if (this.#leftMeanwhile(gen ?? left)) {
        for (const d of runs) {
          if (!this.#again(d.id) && !this.#hasKnown(d.id)) this.#refused(d, POOL_NOT_POOL);
        }
        return;
      }
      for (const d of runs) {
        try {
          await this.#begin(d, gen ?? left);
        } catch (err) {
          // (an end it could not write first: the put is answered 503, nothing said of its login)
          if (!(err instanceof PoolLoginRefused) || err.status === 503) throw err;
          if (err.message !== POOL_LOGIN_BUSY) this.#refused(d, err.message);
          continue;
        }
        if (d.code !== undefined && d.code_seq !== undefined) await this.#code(d.id, d.code, d.code_seq, false);
      }
    });
  }

  #hasKnown(id: string): boolean {
    this.#refreshAll();
    return this.#entries.has(id) || this.#recentOf(id) !== null;
  }

  async #cancelAll(): Promise<void> {
    for (const e of [...this.#entries.values()]) {
      if (e.ended === null) await this.#cancel(e.id);
    }
  }

  /// Every sign-in ended, the station closing.
  async close(): Promise<void> {
    this.#off();
    this.#closeBrowser("cancelled");
    for (const e of [...this.#entries.values()]) {
      if (e.ended === null) await this.#cancel(e.id).catch(() => {});
    }
    await this.#writes;
    this.#releaseHold();
  }

  /// What a handover carries to the next process: any active pool sign-ins are cancelled and flushed first so the next
  /// process answers their ended snapshots instead of `login: null`.
  async carry(): Promise<Recent[]> {
    await this.#loaded;
    for (const e of [...this.#entries.values()]) {
      if (e.ended === null) await this.#cancel(e.id).catch(() => {});
    }
    await this.#writes;
    const now = this.deps.now();
    return this.#recent.filter((r) => now - r.ended_at <= POOL_LOGIN_KEPT_MS).map((r) => ({ ...r }));
  }

  /// Ended sign-ins carried over from the process before during a handover.
  takeUp(raw: unknown): void {
    this.#mergeRecent(readRecent({ recent: raw }, this.deps.now()));
  }

  #mergeRecent(items: Recent[]): void {
    const now = this.deps.now();
    const byId = new Map<string, Recent>();
    for (const r of [...this.#recent, ...items]) {
      if (now - r.ended_at > POOL_LOGIN_KEPT_MS) continue;
      const had = byId.get(r.id);
      if (had === undefined || r.ended_at >= had.ended_at) byId.set(r.id, r);
    }
    this.#recent = [...byId.values()];
    const seeded = [...this.#recent].sort((a, b) => a.ended_at - b.ended_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const r of seeded) {
      const had = this.#orderOf.get(r.id);
      if (had === undefined || r.ended_at > had.at) this.#noteOrder(r.id, r.ended_at);
    }
    this.#pruneOrder(now);
  }

  #syncHold(): void {
    const active = [...this.#entries.values()].some((e) => e.ended === null);
    if (active) this.#letGo ??= holdUpdates();
    else this.#releaseHold();
  }

  #releaseHold(): void {
    if (this.#letGo === null) return;
    const release = this.#letGo;
    this.#letGo = null;
    release();
  }

  #browserFields(e?: Entry): Pick<PoolLoginSnapshot, "browser_available" | "browser_open"> {
    return {
      browser_available: this.deps.browserAvailable?.() ?? false,
      browser_open: e !== undefined && this.isPool() && Boolean(this.deps.browser?.(e.key)?.open),
    };
  }

  roleLost(): void {
    this.#closeBrowser("not_pool");
    clearAllLoginEgressOverrides();
  }

  #closeBrowser(reason: PoolBrowserEnd): void {
    for (const e of this.#entries.values()) {
      if (e.key !== "") this.deps.browser?.(e.key)?.close(reason);
    }
  }

  #browserEntry(id: string, gen: number, waiting: boolean): Entry {
    if (this.#leftMeanwhile(gen)) throw new PoolLoginRefused(409, POOL_NOT_POOL);
    const e = this.#entries.get(id);
    const job = e !== undefined && e.ended === null ? this.#job(e) : null;
    if (e === undefined || !job || job === "replaced" || job.pool !== true ||
        (waiting ? job.state !== "needs_code" && job.state !== "needs_approval" : terminal(job.state))) {
      throw new PoolLoginRefused(409, "the pool login is not waiting for browser sign-in");
    }
    return e;
  }

  async openBrowser(id: string, gen = this.leftGen()): Promise<PoolBrowserLike> {
    return this.#serial(async () => {
      const e = this.#browserEntry(id, gen, true);
      if (!this.deps.browserAvailable?.() || !this.deps.openBrowser) throw new PoolLoginRefused(409, "the station browser is unavailable");
      try {
        const strict = this.deps.egressStrict?.() ?? isPoolEgressStrict();
        if (strict && e.egressProxyUrl === undefined && e.egressSourceIp === undefined) {
          throw new PoolLoginRefused(409, "egress_strict requires egress_proxy_url or egress_source_ip for pool browser launch");
        }
        const egress =
          e.egressProxyUrl !== undefined || e.egressSourceIp !== undefined || e.egressTimezone !== undefined || e.egressLang !== undefined || e.egressExpectedIp !== undefined || strict
            ? {
                ...(e.egressProxyUrl !== undefined ? { proxyUrl: e.egressProxyUrl } : {}),
                ...(e.egressSourceIp !== undefined ? { sourceIp: e.egressSourceIp } : {}),
                ...(e.egressDns !== undefined ? { dnsServer: e.egressDns } : {}),
                ...(e.egressTimezone !== undefined ? { timezone: e.egressTimezone } : {}),
                ...(e.egressLang !== undefined ? { lang: e.egressLang } : {}),
                ...(e.egressExpectedIp !== undefined ? { expectedIp: e.egressExpectedIp } : {}),
                ...(strict ? { strict: true } : {}),
              }
            : undefined;
        const browser = await this.deps.openBrowser(e.key, e.run, egress);
        try {
          if (this.#browserEntry(id, gen, true) !== e || !browser.open) throw new PoolLoginRefused(409, "the sign-in browser closed");
        } catch (err) {
          browser.close(this.#leftMeanwhile(gen) ? "not_pool" : "error");
          throw err;
        }
        return browser;
      } catch (err) {
        if (err instanceof PoolLoginRefused) throw err;
        this.#browserEntry(id, gen, true);
        throw new PoolLoginRefused(409, "could not open the sign-in browser");
      }
    });
  }

  browserForStream(id: string, gen: number): PoolBrowserLike {
    const e = this.#browserEntry(id, gen, false);
    const browser = this.deps.browser?.(e.key);
    if (!browser?.open) throw new PoolLoginRefused(409, "open the pool login browser first");
    return browser;
  }

  /// Whether this station is a pool now: off one every request is refused (409).
  isPool(): boolean {
    return this.deps.isPool();
  }

  /// How often this station has left the pool's role, captured on arrival before reading the request body.
  leftGen(): number {
    return this.deps.leftGen?.() ?? 0;
  }

  #pool() {
    if (!this.deps.isPool()) throw new PoolLoginRefused(409, POOL_NOT_POOL);
  }

  /// `asked` started, unless it is already tracked or ended within POOL_LOGIN_KEPT_MS (whatever its state):
  /// expired active sign-ins are ended first (committing ones keep their slot); same `profile_id` or >= POOL_LOGIN_SLOTS
  /// active sign-ins refuses with `pool_login_busy`.
  /// `gen`: how often the station had left the pool's role as the request came (`leftGen`).
  async #begin(asked: PoolLoginStart, gen: number): Promise<void> {
    this.#refreshAll();
    const had = this.#entries.get(asked.id);
    if (had !== undefined && (had.ended === null || had.kept)) {
      if (had.ended !== null) this.#again(asked.id);
      return;
    }
    if (this.#again(asked.id)) return;
    const nowMs = this.deps.now();
    let cancelledAny = false;
    for (const e of [...this.#entries.values()]) {
      if (e.ended !== null) continue;
      const snap = this.#snapshot(e);
      if (e.ended !== null) continue;
      if (snap.expires_at <= nowMs) {
        await this.#cancel(e.id);
        if (e.ended !== null) cancelledAny = true;
      }
    }
    if (cancelledAny) {
      await this.#kept();
      if (this.#leftMeanwhile(gen)) throw new PoolLoginRefused(409, POOL_NOT_POOL);
    }
    const active = [...this.#entries.values()].filter((e) => e.ended === null);
    if (asked.profile_id !== undefined) {
      const sameProfile = active.find((e) => e.profile === asked.profile_id);
      if (sameProfile !== undefined) throw new PoolLoginRefused(409, POOL_LOGIN_BUSY, this.#snapshot(sameProfile));
    }
    if (active.length >= POOL_LOGIN_SLOTS) {
      active.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      throw new PoolLoginRefused(409, POOL_LOGIN_BUSY, this.#snapshot(active[0]!));
    }
    // (every id that ended within POOL_LOGIN_KEPT_MS stays answerable: past as many, none is started)
    const window = this.#recent.filter((r) => this.deps.now() - r.ended_at <= POOL_LOGIN_KEPT_MS).length;
    if (window >= POOL_LOGIN_RECENT_MOST) throw new PoolLoginRefused(429, "too many pool sign-ins within ten minutes; ask again later");
    const strict = this.deps.egressStrict?.() ?? isPoolEgressStrict();
    if (strict && asked.egress_proxy_url === undefined && asked.egress_source_ip === undefined) {
      throw new PoolLoginRefused(409, "egress_strict requires egress_proxy_url or egress_source_ip for pool sign-in");
    }
    const loginOpts = asked.egress_proxy_url !== undefined ? { egressProxyUrl: asked.egress_proxy_url } : undefined;
    let entry: Entry;
    if (asked.profile_id !== undefined) {
      const p = this.deps.profile(asked.profile_id);
      if (!isObject(p)) throw new PoolLoginRefused(404, `unknown profile ${asked.profile_id}`);
      if (isObject(p.share) && p.share.borrowed === true) throw new PoolLoginRefused(409, "a profile borrowed from another station is signed in where it is kept");
      if (!isObject(p.access) || p.access.kind !== "subscription") throw new PoolLoginRefused(409, "only a subscription is signed in for the pool");
      if (p.machine === true) throw new PoolLoginRefused(409, "the machine's own login is signed in on the machine");
      if (!isPoolLoginRuntime(p.runtime)) throw new PoolLoginRefused(409, `only ${POOL_LOGIN_RUNTIMES.join(", ")} subscriptions are signed in for the pool`);
      if (asked.runtime !== undefined && asked.runtime !== p.runtime) throw new PoolLoginRefused(409, `profile ${asked.profile_id} is not a ${asked.runtime} subscription`);
      if (asked.egress_proxy_url !== undefined) {
        setLoginEgressOverride(asked.profile_id, asked.egress_proxy_url);
      }
      let job: LoginJob;
      try {
        job = await started(this.deps.startLogin(asked.profile_id, loginOpts));
      } catch (err) {
        if (asked.egress_proxy_url !== undefined) clearLoginEgressOverride(asked.profile_id);
        throw err;
      }
      // (another start took the profile meanwhile: its run is not this one's to follow)
      if (job.state === "cancelled" || this.deps.job(asked.profile_id)?.run !== job.run) {
        if (asked.egress_proxy_url !== undefined) clearLoginEgressOverride(asked.profile_id);
        throw new PoolLoginRefused(409, POOL_LOGIN_WORDS.replaced);
      }
      entry = { id: asked.id, runtime: p.runtime, key: asked.profile_id, run: job.run, profile: asked.profile_id, fresh: false, startedAt: job.startedAt, expiresAt: job.expiresAt, applied: 0, codeError: null, ended: null, endedAt: null, kept: true, ...(asked.egress_source_ip !== undefined ? { egressSourceIp: asked.egress_source_ip } : {}), ...(asked.egress_dns !== undefined ? { egressDns: asked.egress_dns } : {}), ...(asked.egress_proxy_url !== undefined ? { egressProxyUrl: asked.egress_proxy_url } : {}), ...(asked.egress_timezone !== undefined ? { egressTimezone: asked.egress_timezone } : {}), ...(asked.egress_lang !== undefined ? { egressLang: asked.egress_lang } : {}), ...(asked.egress_expected_ip !== undefined ? { egressExpectedIp: asked.egress_expected_ip } : {}) };
      if (this.#leftMeanwhile(gen)) {
        // (one the accounts are already finishing is followed on until it ends)
        if (this.deps.job(asked.profile_id)?.run === job.run && !this.deps.cancel(asked.profile_id)) {
          this.#entries.set(asked.id, entry);
          this.#syncHold();
        } else if (asked.egress_proxy_url !== undefined) {
          clearLoginEgressOverride(asked.profile_id);
        }
        throw new PoolLoginRefused(409, POOL_NOT_POOL);
      }
      this.#entries.set(asked.id, entry);
    } else {
      const runtime = asked.runtime!;
      const { id: key, job } = await started(this.deps.newLogin(asked.enterprise === true ? { access: "agy-enterprise" } : { runtime }, loginOpts));
      entry = { id: asked.id, runtime, key, run: job.run, profile: null, fresh: true, startedAt: job.startedAt, expiresAt: job.expiresAt, applied: 0, codeError: null, ended: null, endedAt: null, kept: true, ...(asked.egress_source_ip !== undefined ? { egressSourceIp: asked.egress_source_ip } : {}), ...(asked.egress_dns !== undefined ? { egressDns: asked.egress_dns } : {}), ...(asked.egress_proxy_url !== undefined ? { egressProxyUrl: asked.egress_proxy_url } : {}), ...(asked.egress_timezone !== undefined ? { egressTimezone: asked.egress_timezone } : {}), ...(asked.egress_lang !== undefined ? { egressLang: asked.egress_lang } : {}), ...(asked.egress_expected_ip !== undefined ? { egressExpectedIp: asked.egress_expected_ip } : {}) };
      if (this.#leftMeanwhile(gen)) {
        if (!(await this.deps.dropLogin(key))) {
          this.#entries.set(asked.id, entry);
          this.#syncHold();
        }
        throw new PoolLoginRefused(409, POOL_NOT_POOL);
      }
      this.#entries.set(asked.id, entry);
    }
    this.#syncHold();
    this.#snapshot(entry);
  }

  /// Whether the station left the pool's role (or is none now) since `gen` was read: what started meanwhile is ended.
  #leftMeanwhile(gen: number): boolean {
    return !this.deps.isPool() || (this.deps.leftGen?.() ?? 0) !== gen;
  }

  /// The accounts' sign-in `e` runs as, unless another run took its place (a person signing the profile in again here).
  #job(e: Entry): LoginJob | null | "replaced" {
    const job = this.deps.job(e.key);
    return job !== null && job.run !== e.run ? "replaced" : job;
  }

  /// A code typed in once: one at or below the sequence applied never again; without one, the next. One the sign-in is
  /// not waiting for is refused (`asked`) or kept until it is (a config's). One the sign-in would not take counts as
  /// applied, said as an invalid code, the sign-in waiting for the next.
  async #code(id: string, code: string, seq: number | undefined, asked: boolean): Promise<void> {
    const e = this.#entries.get(id);
    if (e === undefined) {
      const r = this.#recentOf(id);
      // (one ended: a code it took asked again answered as it stands, a newer one refused)
      if (!asked || (r !== null && seq !== undefined && seq <= r.code_seq_applied)) return;
      if (r !== null) throw new PoolLoginRefused(409, "the pool login is not waiting for a code", r);
      throw new PoolLoginRefused(404, `no pool login ${id}`);
    }
    if (seq !== undefined && seq <= e.applied) return;
    const job = e.ended === null ? this.#job(e) : null;
    if (job === "replaced" || !waitingForCode(job?.state)) {
      if (asked) throw new PoolLoginRefused(409, "the pool login is not waiting for a code", this.#snapshot(e));
      return;
    }
    e.applied = seq ?? e.applied + 1;
    try {
      await this.deps.submitCode(e.key, code);
      e.codeError = null;
    } catch (err) {
      log.warn("share", "a pool sign-in's code was not taken", { login: e.id, error: (err as Error).message });
      e.codeError = POOL_LOGIN_WORDS.invalidCode;
      if (asked) throw new PoolLoginRefused(400, e.codeError, this.#snapshot(e));
    }
  }

  async #cancel(id: string): Promise<PoolLoginSnapshot | null> {
    const e = this.#entries.get(id);
    if (e === undefined) return null;
    const before = this.#snapshot(e);
    if (e.ended === null) {
      // (one writing its sign-in or making its profile is followed on until it ends that way)
      const dropped = e.fresh ? await this.deps.dropLogin(e.key) : this.deps.cancel(e.key);
      if (!dropped) return this.#snapshot(e);
      this.#end(e, true, { ...before, state: "cancelled", url: null, user_code: null, error: null });
    } else {
      if (e.fresh && e.ended.profile_id === null && e.key !== "") await this.deps.dropLogin(e.key);
      this.#again(id);
    }
    return e.ended;
  }

  /// What a config's sign-in that could not start says: failed, why, stored under its id without affecting other active logins.
  #refused(login: PoolLoginDirective, why: string) {
    const existing = this.#entries.get(login.id);
    if (existing !== undefined && existing.ended === null) return;
    const now = this.deps.now();
    const p = login.profile_id === undefined ? undefined : this.deps.profile(login.profile_id);
    // (a profile of no runtime lent here said as Claude's: the field is never empty, the failure says why)
    const runtime: PoolLoginRuntime = login.runtime ?? (isPoolLoginRuntime(p?.runtime) ? p.runtime : "claude");
    const entry: Entry = { id: login.id, runtime, key: "", run: undefined, profile: login.profile_id ?? null, fresh: false, startedAt: now, expiresAt: now, applied: 0, codeError: null, ended: null, endedAt: null, kept: false };
    this.#entries.set(login.id, entry);
    const word = poolLoginWord(why, POOL_LOGIN_WORDS.notStarted) ?? POOL_LOGIN_WORDS.notStarted;
    if (word !== why) log.warn("share", "a pool config sign-in was refused", { id: login.id, error: why });
    // (said, never kept with the sign-ins that ended: a refusal takes no room of theirs)
    this.#end(entry, false, { id: login.id, runtime, profile_id: login.profile_id ?? null, state: "failed", url: null, user_code: null, error: word, started_at: now, expires_at: now, code_seq_applied: 0, ...this.#browserFields() });
  }

  /// `e` ended as `s`: said as it is from now, and kept for its id asked again (written beside pool.json).
  #end(e: Entry, keep: boolean, s: PoolLoginSnapshot) {
    e.ended = { ...s, browser_open: false };
    this.#syncHold();
    const pid = s.profile_id ?? e.profile;
    if (e.egressProxyUrl !== undefined && pid !== null) {
      if (s.state === "done") markLoginEgressOverrideDone(pid, this.deps.now());
      else clearLoginEgressOverride(pid);
    }
    this.deps.browser?.(e.key)?.close(s.state === "done" ? "done" : s.state === "cancelled" ? "cancelled" : s.error === POOL_LOGIN_WORDS.replaced ? "replaced" : "error");
    e.endedAt = this.deps.now();
    this.#noteOrder(e.id, e.endedAt);
    if (!keep) return;
    const { url: _u, user_code: _c, browser_available: _available, browser_open: _open, ...rest } = s;
    // (only those past their ten minutes let go: within them every one stays, a new id refused instead: `#begin`)
    this.#recent = [...this.#recent.filter((r) => r.id !== s.id && e.endedAt! - r.ended_at <= POOL_LOGIN_KEPT_MS), { ...rest, ended_at: e.endedAt }];
    for (const id of this.#keptBy.keys()) if (!this.#recent.some((r) => r.id === id)) this.#keptBy.delete(id);
    const n = this.#write();
    if (n !== null) this.#keptBy.set(s.id, n);
  }

  /// The ended ones written beside pool.json, one write after another, each of them all as they stand; one that fails
  /// logged and written again with the next request (`#dirty`).
  /// Its number: once `#written` reaches it, every end up to it is on disk (none where nothing is kept: written already).
  #write(): number | null {
    const file = this.deps.file;
    if (file === undefined) return null;
    const n = ++this.#writesMade;
    // (never over a file that could not be read: written once it is)
    if (!this.#loadOk) {
      this.#dirty = true;
      return n;
    }
    this.#dirty = false;
    const write = this.deps.write ?? writePrivateSoon;
    this.#writes = this.#writes.then(() => write(file, `${JSON.stringify({ recent: this.#recent })}\n`)).then(
      () => void (this.#written = Math.max(this.#written, n)),
      (err) => {
        this.#dirty = true;
        log.warn("share", "the pool's ended sign-ins were not kept", { error: (err as Error).message });
      },
    );
    return n;
  }

  /// What sign-in `e` says now, kept as it was once it ended: a new account's is `verifying` until its profile is made,
  /// failed where it could not be (its home removed); one another run took the place of is replaced.
  #snapshot(e: Entry): PoolLoginSnapshot {
    if (e.ended !== null) return { ...e.ended, code_seq_applied: e.applied, ...this.#browserFields() };
    const job = this.#job(e);
    let state: LoginState;
    let profile = e.profile;
    let error: string | null = null;
    if (job === "replaced") {
      state = "failed";
      error = POOL_LOGIN_WORDS.replaced;
    } else if (job === null) {
      state = "failed";
      error = POOL_LOGIN_WORDS.gone;
    } else {
      state = job.state;
      if (job.state === "failed") {
        log.warn("share", "a pool sign-in failed", { login: e.id, error: job.error });
        error = failedWords(job.error, job.callbackError, job.cliMissing);
      } else if (waitingForCode(job.state)) error = e.codeError;
      if (e.fresh && job.state === "done") {
        const made = this.deps.pending(e.key);
        if (made?.error) {
          log.warn("share", "a pool sign-in's profile was not saved", { login: e.id, error: made.error });
          state = "failed";
          error = POOL_LOGIN_WORDS.saveFailed;
          // (its home, which no profile has, removed with the sign-in)
          void this.deps.dropLogin(e.key).catch(() => {});
        } else if (made?.created) profile = made.created;
        else if (made === null) {
          state = "failed";
          error = POOL_LOGIN_WORDS.gone;
        } else state = "verifying";
      }
    }
    // (a link and a device code only while the person has something to do with them)
    const asks = state === "needs_code" || state === "needs_project" || state === "needs_approval";
    const live = job !== "replaced" && job !== null ? job : null;
    const s: PoolLoginSnapshot = {
      id: e.id,
      runtime: e.runtime,
      profile_id: profile,
      state,
      url: asks ? saidUrl(live?.url, e.runtime) : null,
      user_code: asks ? saidUserCode(live?.userCode) : null,
      error,
      started_at: live?.startedAt ?? e.startedAt,
      expires_at: live?.expiresAt ?? e.expiresAt,
      code_seq_applied: e.applied,
      ...this.#browserFields(terminal(state) ? undefined : e),
    };
    if (terminal(state)) this.#end(e, true, s);
    return s;
  }
}

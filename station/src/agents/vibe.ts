// Mistral Vibe driver (`vibe-acp`, PyPI `mistral-vibe`): one `vibe-acp` per session, spoken to in ACP (acp.ts)
// with one ACP session in it.
//
// Behaviour pinned against mistral-vibe 3.2.4, beside what ACP says:
// - `vibe-acp` keeps its settings, OIDC sign-ins (`oidc_tokens.json`, `auth_mechanism.json`) and logs in `VIBE_HOME`
//   (never the person's `~/.vibe`): `<profile.home>/vibe/home`, beside the transcripts the station keeps
//   (`<profile.home>/vibe/sessions`);
// - `VIBE_ENABLE_TELEMETRY=false`, `VIBE_ENABLE_UPDATE_CHECKS=false`, `VIBE_ENABLE_AUTO_APPROVE=true` disable telemetry
//   and background update checks and enable auto-approve; after `session/new` or `session/resume`, `session/set_mode`
//   switches the session mode to `auto-approve` if not already there;
// - its credential is either a Mistral account OIDC sign-in in `VIBE_HOME` (subscription profile, `MISTRAL_API_KEY`
//   removed so OIDC is used) or `MISTRAL_API_KEY` (Mistral API provider or env profile);
// - `session/new` does not take `systemPrompt`: the station's instructions go once with the first prompt as
//   `<stillfail-context>` (as Hermes/fx do), its hash kept beside the transcript (`<id>.instructions`), and are sent
//   again on resume only when changed;
// - a session the station keeps is taken up with `session/resume`, which does not replay its history;
// - its model and thinking level are config options known by category (`model`, `thought_level`; id `model`, `thinking`),
//   set with `session/set_config_option` (kiro.ts `kiroOption`);
// - a turn's usage is in its prompt's answer (`result.usage`, `cachedReadTokens` / `cacheReadTokens`), and the context
//   it reached is in `usage_update`s.
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { ProfileLoginOver } from "../accounts/console.ts";
import { loadMesh } from "../mesh/native.ts";
import { keepLocal, profileFetch } from "../ops/agent-env.ts";
import { applyGitIdentityEnv } from "../ops/git-identity.ts";
import { log } from "../ops/log.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { wall } from "../ops/fibers.ts";
import { platform } from "../platform/index.ts";
import { peerHttpBase } from "../tools/http.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { AcpDriver, AcpSession, KeptTranscript, rpc, type AcpStart } from "./acp.ts";
import { readBoundedRegularFile } from "./agy.ts";
import { fxContext, hashIn, instructionsHash } from "./fx.ts";
import { kiroChoices, kiroLevels, kiroOption } from "./kiro.ts";
import type { Events } from "./own-process.ts";
import { accessKind, expandRoute, profileEnv, profileModel } from "./profiles.ts";
import {
  cleanEnv,
  externalCredentialLease,
  hotReloadableCredentialLease,
  uuid,
  type CredentialLease,
  type OpenOptions,
  type Profile,
} from "./runtime.ts";

type Json = any;

/// What Vibe keeps of a profile: its own home (`VIBE_HOME`: settings, OIDC sign-ins, sessions) and the transcripts
/// the station keeps.
export const vibeDir = (home: string) => join(home, "vibe");
/// (absolute: kept private to the profile)
export const vibeHome = (home: string) => resolve(vibeDir(home), "home");
export const SESSIONS = "sessions";
export const vibeSessions = (home: string) => join(vibeDir(home), SESSIONS);
/// Where the hash of the instructions a session was last given is kept, beside its transcript.
export const vibeInstructionsFile = (home: string, id: string) => join(vibeSessions(home), `${id}.instructions`);
/// Vibe's file-backed OIDC credential store and persisted auth mechanism under `VIBE_HOME`.
export const VIBE_OIDC_ENTRY = "cli-oidc:v1:tokens";
export const vibeTokensFile = (home: string) => join(vibeHome(home), "oidc_tokens.json");
export const vibeAuthMechanismFile = (home: string) => join(vibeHome(home), "auth_mechanism.json");
const vibeRefreshLockFile = (home: string) => join(vibeHome(home), ".oidc_tokens.json.refresh.lock");
const vibeSlotLockFile = (home: string) => join(vibeHome(home), ".oidc_tokens.json.lock");

/// Default Mistral Vibe OIDC token thresholds (15 min `id_token` TTL fallback when JWT `iat`/`exp` is absent).
/// Actual thresholds are computed dynamically from `id_token` JWT `exp - iat` by `vibeThresholds()`.
export const VIBE_DEFAULT_TTL_MS = 15 * 60_000;
const VIBE_MIN_TTL_MS = 2 * 60_000;
const VIBE_MAX_TTL_MS = 60 * 60_000;
export const VIBE_RENEW_THRESHOLD_MS = 12 * 60_000;
export const VIBE_LIVE_RENEW_LEAD_MS = 3 * 60_000;
export const VIBE_LIVE_RENEW_RETRY_MS = 30_000;
const VIBE_OIDC_HTTP_TIMEOUT_MS = 30_000;

export type VibeThresholds = {
  ttlMs: number;
  lendMs: number;
  minMs: number;
  liveLeadMs: number;
  keepMs: number;
};

function jwtClaims(token: unknown): { iat: number | null; exp: number | null } {
  if (typeof token !== "string") return { iat: null, exp: null };
  const parts = token.split(".");
  if (parts.length < 2) return { iat: null, exp: null };
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    const iat = typeof payload?.iat === "number" && Number.isFinite(payload.iat) && payload.iat > 0 ? payload.iat : null;
    const exp = typeof payload?.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0 ? payload.exp : null;
    return { iat, exp };
  } catch {
    return { iat: null, exp: null };
  }
}

/// Derives host/borrower thresholds proportionally from `id_token` JWT `exp - iat` (clamped to [2m, 60m],
/// defaulting to 15m when absent) with safe floors above Vibe's 30 s expiry leeway.
/// Matches Pion `host_upkeep::vibe_thresholds` identically.
export function vibeThresholds(tokens: Json | null): VibeThresholds {
  const { iat, exp } = jwtClaims(tokens?.id_token);
  const rawTtlMs = iat !== null && exp !== null && exp > iat ? Math.floor((exp - iat) * 1000) : VIBE_DEFAULT_TTL_MS;
  const ttlMs = Math.max(VIBE_MIN_TTL_MS, Math.min(VIBE_MAX_TTL_MS, rawTtlMs));
  return {
    ttlMs,
    lendMs: Math.max(90_000, Math.floor((ttlMs * 4) / 5)),
    minMs: Math.max(75_000, Math.floor((ttlMs * 2) / 3)),
    liveLeadMs: Math.max(45_000, Math.min(3 * 60_000, Math.floor(ttlMs / 5))),
    keepMs: Math.max(45_000, Math.min(2 * 60_000, Math.floor((ttlMs * 2) / 15))),
  };
}

/// Known `OidcTokens` fields (mistral-vibe 3.2.4, `extra="forbid"`) allowed to leave a host when lending.
/// `refresh_token` is never included and is always set to `null`.
export const VIBE_LENT_KEYS = [
  "version",
  "issuer",
  "client_id",
  "audience",
  "subject",
  "access_token",
  "id_token",
  "expires_at",
  "nonce",
  "id_token_expires_at",
  "tenant",
  "session_id",
] as const;

/// Extracts the inner `OidcTokens` object from `VIBE_HOME/oidc_tokens.json` text, or null if absent/malformed.
export function vibeTokensIn(text: string): Json | null {
  try {
    const outer = JSON.parse(text);
    const raw = outer?.entries?.[VIBE_OIDC_ENTRY];
    if (typeof raw !== "string" || raw === "") return null;
    const inner = JSON.parse(raw);
    return inner && typeof inner === "object" && !Array.isArray(inner) ? inner : null;
  } catch {
    return null;
  }
}

/// Single definition of a Mistral Vibe OIDC token bundle's usable lease expiry in epoch milliseconds:
/// `min(expires_at, id_token_expires_at)` ignoring whichever is absent (0 if neither is valid).
export function vibeLeaseUntil(tokens: Json | null): number {
  if (!tokens || typeof tokens !== "object") return 0;
  const toMs = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v * 1000) : 0);
  const accessMs = toMs(tokens.expires_at);
  const idMs = toMs(tokens.id_token_expires_at);
  if (accessMs > 0 && idMs > 0) return Math.min(accessMs, idMs);
  return accessMs > 0 ? accessMs : idMs;
}

/// Effective lease expiry in epoch milliseconds from `oidc_tokens.json` text (0 if unreadable).
export function vibeExpiryIn(text: string): number {
  return vibeLeaseUntil(vibeTokensIn(text));
}

export async function vibeExpiry(home: string): Promise<number> {
  return readFile(vibeTokensFile(home), "utf8").then(vibeExpiryIn, () => 0);
}

/// Allowlisted `OidcTokens` object for lending, always with `refresh_token: null`.
export function vibeLentTokens(src: Json): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (src && typeof src === "object" && !Array.isArray(src)) {
    for (const k of VIBE_LENT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
    }
  }
  out.refresh_token = null;
  return out;
}

/// Formats a lent `OidcTokens` payload (allowlisted fields only, `refresh_token: null`) into `oidc_tokens.json` format.
export function vibeLentFile(got: Json): string {
  const inner = vibeLentTokens(got?.tokens);
  return `${JSON.stringify({ version: 1, entries: { [VIBE_OIDC_ENTRY]: JSON.stringify(inner) } }, null, 2)}\n`;
}

/// Persisted `auth_mechanism.json` so `vibe-acp` on a borrower uses the lent OIDC tokens.
export function vibeAuthMechanismJson(): string {
  return `${JSON.stringify({ version: 1, mechanism: "oidc", source: "explicit", ignore_shell_api_key: true }, null, 2)}\n`;
}

function jwtExpSec(token: unknown): number | null {
  return jwtClaims(token).exp;
}

function isAllowedOidcUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1");
  } catch {
    return false;
  }
}

const vibeLocks = new Map<string, Promise<void>>();
let vibeNativeLock: ((path: string) => Promise<{ release(): void }>) | null | undefined;

async function withVibeFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = vibeLocks.get(path) ?? Promise.resolve();
  let releaseLocal!: () => void;
  const mine = new Promise<void>((r) => (releaseLocal = r));
  const tail = prev.then(() => mine);
  vibeLocks.set(path, tail);
  await prev;
  if (vibeNativeLock === undefined) {
    try {
      const mesh = loadMesh();
      vibeNativeLock = (p: string) => mesh.fileLock(p);
    } catch {
      vibeNativeLock = null;
    }
  }
  let guard: { release(): void } | null = null;
  try {
    if (!vibeNativeLock) {
      throw new Error("the Mistral Vibe sign-in refresh lock is unavailable");
    }
    try {
      guard = await vibeNativeLock(path);
    } catch {
      throw new Error("the Mistral Vibe sign-in refresh lock is busy");
    }
    return await fn();
  } finally {
    try {
      guard?.release();
    } catch {}
    releaseLocal();
    if (vibeLocks.get(path) === tail) vibeLocks.delete(path);
  }
}

/// Renews a host profile's Mistral Vibe OIDC tokens in place using standard OAuth2 refresh_token grant,
/// holding Vibe's cross-process refresh lock (`.oidc_tokens.json.refresh.lock`) and slot lock (`.oidc_tokens.json.lock`)
/// so concurrent `vibe-acp` processes on the host never race on rotating refresh tokens.
export async function vibeRenew(
  home: string,
  opts?: { fetch?: typeof profileFetch; now?: () => number; minValidMs?: number },
): Promise<void> {
  const nowFn = opts?.now ?? (() => wall.now());
  const fetchFn = opts?.fetch ?? profileFetch;
  const file = vibeTokensFile(home);
  await mkdir(vibeHome(home), { recursive: true, mode: 0o700 });
  await withVibeFileLock(vibeRefreshLockFile(home), async () => {
    const rawText = await readFile(file, "utf8").catch(() => "");
    const tokens = vibeTokensIn(rawText);
    if (!tokens) throw new Error("the Mistral Vibe sign-in has nothing to renew it with");
    const minValidMs = opts?.minValidMs ?? vibeThresholds(tokens).lendMs;
    const currentExpMs = vibeLeaseUntil(tokens);
    if (currentExpMs - nowFn() >= minValidMs) return;
    const refreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token : "";
    if (!refreshToken) throw new Error("no refresh token");
    const issuer = typeof tokens.issuer === "string" ? tokens.issuer.replace(/\/+$/, "") : "";
    const clientId = typeof tokens.client_id === "string" ? tokens.client_id : "";
    if (!issuer || !clientId || !isAllowedOidcUrl(issuer)) {
      throw new Error("the Mistral Vibe sign-in is missing a valid OIDC issuer or client_id");
    }
    const discUrl = `${issuer}/.well-known/openid-configuration`;
    const discRes = await fetchFn(discUrl, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(VIBE_OIDC_HTTP_TIMEOUT_MS) });
    if (!discRes.ok) throw new Error(`OIDC discovery failed (${discRes.status})`);
    const disc = (await discRes.json()) as Json;
    const tokenEndpoint = typeof disc?.token_endpoint === "string" ? disc.token_endpoint : "";
    if (!tokenEndpoint || !isAllowedOidcUrl(tokenEndpoint)) {
      throw new Error("OIDC discovery returned no valid token_endpoint");
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    });
    const tokRes = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      signal: AbortSignal.timeout(VIBE_OIDC_HTTP_TIMEOUT_MS),
    });
    const tokText = await tokRes.text();
    let tokJson: Json = null;
    try {
      tokJson = JSON.parse(tokText);
    } catch {}
    if (!tokRes.ok) {
      const errCode = typeof tokJson?.error === "string" ? tokJson.error : "";
      const refusedStatus = tokRes.status === 400 || tokRes.status === 401 || tokRes.status === 403;
      if (errCode === "invalid_grant" || refusedStatus) {
        // Check if a peer `vibe-acp` rotated the bundle while we waited/called.
        const latestText = await readFile(file, "utf8").catch(() => "");
        if (vibeExpiryIn(latestText) - nowFn() >= minValidMs) return;
        throw new Error(`the Mistral Vibe sign-in's renewal was refused: ${errCode || tokRes.status}`);
      }
      throw new Error(`OIDC refresh failed (${tokRes.status}${tokJson?.error ? `: ${tokJson.error}` : ""})`);
    }
    const accessToken = typeof tokJson?.access_token === "string" ? tokJson.access_token : "";
    const expiresIn = typeof tokJson?.expires_in === "number" && Number.isFinite(tokJson.expires_in) && tokJson.expires_in > 0 ? tokJson.expires_in : 0;
    if (!accessToken || expiresIn <= 0) throw new Error("OIDC refresh returned no access_token or expires_in");
    await withVibeFileLock(vibeSlotLockFile(home), async () => {
      const latestText = await readFile(file, "utf8").catch(() => "");
      const latest = vibeTokensIn(latestText);
      if (latest && tokens.session_id && latest.session_id && latest.session_id !== tokens.session_id) {
        // Concurrent re-login won; never overwrite it.
        return;
      }
      const base = latest ?? tokens;
      const nowSec = nowFn() / 1000;
      const nextIdToken = typeof tokJson.id_token === "string" && tokJson.id_token !== "" ? tokJson.id_token : base.id_token;
      const nextRefresh = typeof tokJson.refresh_token === "string" && tokJson.refresh_token !== "" ? tokJson.refresh_token : base.refresh_token;
      const updated = {
        ...base,
        access_token: accessToken,
        refresh_token: nextRefresh,
        id_token: nextIdToken,
        expires_at: nowSec + expiresIn,
        id_token_expires_at: jwtExpSec(nextIdToken) ?? base.id_token_expires_at ?? null,
      };
      const out = `${JSON.stringify({ version: 1, entries: { [VIBE_OIDC_ENTRY]: JSON.stringify(updated) } }, null, 2)}\n`;
      await writePrivateSoon(file, out);
    });
  });
}

/// The oldest Mistral Vibe the station runs: the first with `browser-auth-delegated` OIDC, `session/resume`, and
/// `model`/`thinking` config options.
export const VIBE_MIN_VERSION = "3.2.4";

/// Inherited variables that would run a session as another account, home or setting than its profile's: Vibe's own
/// (`VIBE_*`) and `MISTRAL_API_KEY`.
const SCRUBBED_KEYS = ["MISTRAL_API_KEY"];
export function vibeScrubbed(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.toUpperCase().startsWith("VIBE_") && !SCRUBBED_KEYS.includes(k.toUpperCase())));
}

/// The session ids Vibe gives: a path segment of the transcript's.
const SESSION_ID = /^[a-zA-Z0-9_-]+$/;
const STEER = "vibe:";
const BRIDGE_FILE = "vibe-bridge.py";
const BRIDGE = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? `../../assets/agents/${BRIDGE_FILE}` : `./${BRIDGE_FILE}`, import.meta.url));

const absoluteLauncherPath = (path: string, windows: boolean) => windows
  ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(path)
  : posix.isAbsolute(path);

/// uv stores its Windows console script uncompressed as __main__.py in the launcher, even when copied to PATH.
/// On Unix, uv uses a Python shebang or quotes the interpreter in an exec line if the path needs it.
export function vibeLauncherPython(launcher: string, file: string, windows: boolean): string | null {
  if (!launcher.includes("from vibe.acp.entrypoint import main")) return null;
  const path = windows ? win32 : posix;
  const header = windows ? /^MZ[\s\S]*?__main__\.py#!([^\r\n\0]+)\r?\n/.exec(launcher) : /^#!([^\r\n]+)\r?\n/.exec(launcher);
  let python = header?.[1];
  if (python === "/bin/sh" && !windows) {
    const quoted = /^#!\/bin\/sh\n'''exec' '([^'\r\n]+)' "\$0" "\$@"\n' '''\n/.exec(launcher);
    python = quoted?.[1];
  }
  if (python === undefined || !(windows ? /^python\.exe$/i : /^python(?:3(?:\.\d+)?)?$/).test(path.basename(python))) return null;
  if (absoluteLauncherPath(python, windows)) return python;
  return windows && !/^[\\/]|^[a-z]:/i.test(python) ? path.join(path.dirname(file), python) : null;
}

async function vibePython(command: string, env: Record<string, string>): Promise<string | null> {
  const windows = platform.os === "windows";
  let launcher: string;
  if (/[\\/]/.test(command)) {
    if (!absoluteLauncherPath(command, windows)) return null;
    const resolved = await realpath(command).catch(() => null);
    if (resolved === null) return null;
    const entry = await stat(resolved).catch(() => null);
    if (!entry?.isFile() || (!windows && (entry.mode & 0o111) === 0)) return null;
    launcher = resolved;
  } else {
    // A relative PATH entry could resolve differently in the runner's workspace.
    const pathKey = Object.keys(env).find((key) => windows ? key.toUpperCase() === "PATH" : key === "PATH");
    if (pathKey === undefined) return null;
    const dirs = env[pathKey]!.split(delimiter);
    const relative = dirs.findIndex((dir) => !absoluteLauncherPath(dir, windows));
    const search = relative < 0 ? env : { ...env, [pathKey]: dirs.slice(0, relative).join(delimiter) };
    if (relative === 0) return null;
    const found = await platform.findCommandSoon(command, search);
    if (found === null) return null;
    launcher = found.real;
  }
  // uv's Windows launchers are about 50 KiB. Bound the read even for a custom executable on PATH.
  const script = await readBoundedRegularFile(launcher, windows ? 1 << 20 : 4096);
  if (script === null) return null;
  const python = vibeLauncherPython(script, launcher, windows);
  if (python === null || basename(dirname(python)).toLowerCase() !== (windows ? "scripts" : "bin")) return null;
  const [interpreter, configuration] = await Promise.all([
    stat(python).catch(() => null),
    stat(join(dirname(python), "..", "pyvenv.cfg")).catch(() => null),
  ]);
  if (!interpreter?.isFile() || (!windows && (interpreter.mode & 0o111) === 0) || !configuration?.isFile()) return null;
  // Python finds pyvenv.cfg from this path. Resolving Python's own symlink would use the system environment.
  return python;
}

/// Whether Vibe `version` (its `agentInfo.version`) is one the station runs.
export function vibeVersionOk(version: unknown): boolean {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(typeof version === "string" ? version : "");
  if (m === null) return false;
  const [a, b, c] = VIBE_MIN_VERSION.split(".").map(Number) as [number, number, number];
  const [x, y, z] = [+m[1]!, +m[2]!, +m[3]!];
  return x !== a ? x > a : y !== b ? y > b : z >= c;
}

/// A profile's Vibe environment: the station's, less what would run it otherwise (`vibeScrubbed`), the profile's own,
/// then Vibe's home and switches.
export function vibeEnv(options: Pick<OpenOptions, "profile" | "route" | "mcpUrl" | "gitIdentity">): Record<string, string> {
  const env = keepLocal({ ...vibeScrubbed(cleanEnv([])), ...expandRoute(profileEnv(options.profile, "vibe"), options.route) });
  if (accessKind(options.profile) === "subscription") {
    // (a Mistral account subscription signs in via OIDC in VIBE_HOME: no key may override it)
    for (const name of [...SCRUBBED_KEYS, "VIBE_AUTH_MECHANISM"]) delete env[name];
  }
  env.VIBE_HOME = vibeHome(options.profile.home);
  env.VIBE_TOKEN_STORE = "file";
  env.VIBE_ENABLE_TELEMETRY = "false";
  env.VIBE_ENABLE_UPDATE_CHECKS = "false";
  env.VIBE_ENABLE_AUTO_APPROVE = "true";
  env.STILLFAIL_PEER_HTTP = peerHttpBase(options.mcpUrl);
  applyGitIdentityEnv(env, options.gitIdentity);
  return env;
}

/// What the station sets on `vibe-acp` when probing version or signing in apart from a session. Sign-in is always the
/// device flow: Vibe's `auto` picks its loopback browser flow on macOS or a Linux with a display, whose redirect to
/// the station's own `127.0.0.1` no person's browser reaches, and which shows no code.
export function vibeProbeEnv(): Record<string, string> {
  return {
    VIBE_TOKEN_STORE: "file",
    VIBE_ENABLE_TELEMETRY: "false",
    VIBE_ENABLE_UPDATE_CHECKS: "false",
    VIBE_ENABLE_AUTO_APPROVE: "true",
    VIBE_CLI_OIDC_FLOW: "device",
  };
}

/// Auth failure phrases shared with `pion/station/packages/parse_acp/src/acp.pion` (`classify("vibe", ...)`).
export const VIBE_AUTH_PHRASES = [
  "sign in to mistral to continue",
  "your mistral sign-in has expired",
  "missing api key for",
  "invalid mistral oidc",
  "sign-in could not be checked",
  "unauthenticated",
] as const;

export function isVibeAuthFailure(message: string): boolean {
  const low = message.toLowerCase();
  return VIBE_AUTH_PHRASES.some((phrase) => low.includes(phrase));
}

/// The models a session offers, current first, each one's effort levels where it says them (`_meta.thinking_levels` or
/// `thought_level`'s choices), as the account's check keeps them (`modelEfforts`).
export type VibeCatalog = { models: string[]; efforts: Record<string, string[]> };

/// What its config options say of the model it runs on: its models and each model's thinking levels (from
/// `option._meta.thinking_levels` when present, plus the current model's `thought_level` option).
export function vibeOptionCatalog(configOptions: Json): VibeCatalog | null {
  const picker = kiroOption(configOptions, "model");
  if (picker === null) return null;
  const models = new Set<string>();
  const efforts: Record<string, string[]> = {};
  if (typeof picker.currentValue === "string" && picker.currentValue !== "") models.add(picker.currentValue);
  const rawOptions = Array.isArray(picker.options) ? picker.options : [];
  for (const choice of kiroChoices(picker)) models.add(choice.value);
  for (const item of rawOptions) {
    if (item === null || typeof item !== "object") continue;
    const value = typeof item.value === "string" && item.value !== "" ? item.value : null;
    const levels = item._meta?.thinking_levels;
    if (value !== null && Array.isArray(levels)) {
      efforts[value] = kiroLevels(levels.filter((x: unknown): x is string => typeof x === "string"));
    }
  }
  if (typeof picker.currentValue === "string" && picker.currentValue !== "" && efforts[picker.currentValue] === undefined) {
    const thought = kiroOption(configOptions, "thought_level");
    efforts[picker.currentValue] = thought === null ? [] : kiroLevels(kiroChoices(thought).map((o) => o.value));
  }
  return { models: [...models], efforts };
}

/// A turn's token usage from its prompt's answer (`result.usage`), if it said any. Vibe's ACP `Usage` uses
/// `cachedReadTokens` (and may also accept `cacheReadTokens` / `cachedWriteTokens` / `cacheWriteTokens`).
export function vibeTurnUsage(answer: Json): { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number } | null {
  const u = answer?.result?.usage;
  if (u === null || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const read = n(u.cachedReadTokens ?? u.cacheReadTokens);
  const written = n(u.cachedWriteTokens ?? u.cacheWriteTokens);
  const usage = { inputTokens: Math.max(0, n(u.inputTokens) - read - written), cacheReadTokens: read, cacheWriteTokens: written, outputTokens: n(u.outputTokens) };
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens > 0 ? usage : null;
}

const VIBE_WALK_MOST = 8;
const VIBE_WALK_MS = 30_000;

export type VibeDriverOptions = {
  /// The station's data directory: runners live in <data>/run/runners.
  data: string;
  /// The CLI, by name on the agent's PATH or a path.
  command?: string;
  /// Borrowed Mistral subscriptions: refreshes lent `oidc_tokens.json` before starting a process and while alive.
  lent?: {
    borrowed(profile: Profile): boolean;
    write(profile: Profile, rejected?: boolean): Promise<number>;
    reachable?(): boolean;
  };
  /// Clock/timer overrides for deterministic live-renewal tests.
  now?: () => number;
  after?: (ms: number, fn: () => void) => () => void;
};

/// How a session is started, and what it was given of the station's instructions.
type VibeStart = AcpStart & { instructions: { hash: string; due: boolean }; signInUntil?: number | null };

export class VibeDriver extends AcpDriver<VibeSession> {
  protected readonly keepsTranscript = true;
  private readonly command: string;
  private readonly lent: VibeDriverOptions["lent"];
  private readonly nowFn: () => number;
  private readonly afterFn: (ms: number, fn: () => void) => () => void;

  constructor(options: VibeDriverOptions) {
    super(options.data);
    this.command = options.command ?? "vibe-acp";
    this.lent = options.lent;
    this.nowFn = options.now ?? (() => wall.now());
    this.afterFn = options.after ?? wall.after;
  }

  /// A borrowed Mistral sign-in with little left (`vibeThresholds().minMs`) is lent again before a process opens on it.
  private async renewLent(profile: Profile): Promise<void> {
    const rawText = await readFile(vibeTokensFile(profile.home), "utf8").catch(() => "");
    const tokens = vibeTokensIn(rawText);
    const until = vibeLeaseUntil(tokens);
    const { minMs, keepMs } = vibeThresholds(tokens);
    if (until - this.nowFn() >= minMs) return;
    if (this.lent!.reachable?.() === false && until - this.nowFn() >= keepMs) {
      log.info("agents::vibe", "its borrowed sign-in runs out soon and no host can be asked yet; it goes on with the one it has", { profile: profile.id });
      void this.lent!.write(profile).catch(() => {});
      return;
    }
    try {
      await this.lent!.write(profile);
    } catch (error) {
      if (until - this.nowFn() < keepMs) throw error;
      log.warn("agents::vibe", "its borrowed sign-in runs out soon and no new one was lent; it goes on with the one it has", { profile: profile.id, error: (error as Error).message });
    }
  }

  runtime(): "vibe" {
    return "vibe";
  }

  /// A session opened only to read what the profile's Vibe offers: no tools of the station's, nothing of it kept.
  private async probing(profile: Profile): Promise<VibeSession> {
    await mkdir(profile.home, { recursive: true });
    return this.begin({ key: `models-${profile.id}-${uuid()}`, profile, cwd: profile.home, instructions: "", mcpToken: "", mcpUrl: "", route: "model-discovery" }, () => {}, true);
  }

  /// The models a profile's Vibe offers: `session/new`'s.
  async models(profile: Profile): Promise<string[]> {
    return (await this.catalog(profile)).models;
  }

  /// The models a profile's Vibe offers and their thinking levels, read in one probe session with no prompt.
  async catalog(profile: Profile): Promise<VibeCatalog> {
    const session = await this.probing(profile);
    try {
      return await session.catalog();
    } finally {
      await session.dispose();
    }
  }

  protected session(options: OpenOptions, events: Events, start?: AcpStart) {
    const vs = start as VibeStart | undefined;
    return new VibeSession(this, events, options, vs?.instructions ?? null, vs?.signInUntil ?? null, this.lent, this.nowFn, this.afterFn);
  }

  protected async starting(options: OpenOptions, probe: boolean): Promise<VibeStart> {
    if (options.resume !== undefined && !SESSION_ID.test(options.resume)) throw new Error("invalid vibe session id");
    const home = options.profile.home;
    await mkdir(vibeSessions(home), { recursive: true });
    await mkdir(vibeHome(home), { recursive: true });
    const borrowed = this.lent?.borrowed(options.profile) === true;
    if (borrowed) await this.renewLent(options.profile);
    const signInUntil = borrowed ? await vibeExpiry(home) : null;
    const env = vibeEnv(options);
    const start: VibeStart = { command: this.command, args: [], env, resumeMethod: "session/resume", instructions: { hash: "", due: false }, signInUntil };
    if (probe) return start;
    const python = (await stat(BRIDGE).catch(() => null))?.isFile() ? await vibePython(this.command, env) : null;
    if (python === null) {
      log.warn("agents::vibe", "Vibe steering bridge is unavailable. New messages will wait for the next turn.");
    } else {
      start.command = python;
      start.args = ["-I", BRIDGE];
    }
    const hash = instructionsHash(options.instructions);
    if (options.resume !== undefined) {
      const kept = await readFile(join(vibeSessions(home), `${options.resume}.jsonl`)).then(() => true, () => false);
      if (!kept) throw new Error(`no vibe session ${options.resume}`);
      const given = await readFile(vibeInstructionsFile(home, options.resume), "utf8").then(hashIn, () => null);
      start.instructions = { hash, due: options.instructions !== "" && given !== hash };
      return start;
    }
    // Vibe's `session/new` does not take `systemPrompt`: send instructions once with the first prompt.
    start.instructions = { hash, due: options.instructions !== "" };
    return start;
  }

  /// Too old a Vibe (one without delegated OIDC, resume, or config options) is refused, with what to do.
  protected async initialized(_session: VibeSession, answer: Json) {
    if (!vibeVersionOk(answer.result?.agentInfo?.version)) throw new Error(tr(stationLang(), "station.vibe.tooOld", { version: VIBE_MIN_VERSION }));
  }

  protected async ready(session: VibeSession, options: OpenOptions, probe: boolean) {
    if (probe) return;
    await session.ensureAutoApprove();
    const model = options.model ?? profileModel(options.profile);
    const target = model ?? session.currentModelId ?? undefined;
    if (target === undefined) return;
    await session.set(target, options.effort);
    if (model !== undefined) session.model = model;
  }
}

export class VibeSession extends AcpSession {
  /// What it offers (its `model` option's choices) and the model it runs now.
  availableModels: string[] = [];
  currentModelId: string | null = null;
  currentModeId: string | null = null;
  /// Its config options as last said (an answer's `configOptions`, a `config_option_update`).
  configOptions: Json[] | null = null;
  /// The context its last call had and the model's window, as `usage_update` says them.
  private context = { used: 0, size: 0 };
  /// Its model and effort being set between turns (`retune`): a prompt waits for it.
  #tuning: Promise<void> | null = null;
  /// The station's instructions, and whether they go with its next prompt (`VibeStart.instructions`).
  #instructions: string;
  #given: { hash: string; due: boolean } | null;
  readonly #home: string;
  readonly #profile: Profile;
  readonly #lent: VibeDriverOptions["lent"];
  readonly #now: () => number;
  readonly #after: (ms: number, fn: () => void) => () => void;
  readonly profileId: string;
  private signInUntil: number | null;
  private signInOpenedAt: number | null;
  #liveLeadMs: number = VIBE_LIVE_RENEW_LEAD_MS;
  #liveRenewStop: (() => void) | null = null;
  #liveRenewDisposed = false;
  #loginOver = false;
  readonly #steers = new Map<string, { accepted: boolean; read: boolean }>();

  constructor(
    driver: VibeDriver,
    events: Events,
    options: OpenOptions,
    given: { hash: string; due: boolean } | null,
    signInUntil: number | null = null,
    lent?: VibeDriverOptions["lent"],
    now: () => number = () => wall.now(),
    after: (ms: number, fn: () => void) => () => void = wall.after,
  ) {
    super(driver, events, new KeptTranscript("vibe", vibeSessions(options.profile.home)));
    this.model = options.model ?? profileModel(options.profile) ?? null;
    this.#instructions = options.instructions;
    this.#given = given;
    this.#home = options.profile.home;
    this.#profile = options.profile;
    this.#lent = lent;
    this.#now = now;
    this.#after = after;
    this.profileId = options.profile.id;
    this.signInUntil = signInUntil;
    this.signInOpenedAt = signInUntil !== null ? now() : null;
  }

  /// Schedules in-process re-borrowing and atomic `oidc_tokens.json` rewrite ONLY while a turn is running.
  #armLiveRenew() {
    this.#stopLiveRenew();
    if (this.#liveRenewDisposed || this.#loginOver || !this.busy() || this.signInUntil === null || !this.#lent?.borrowed(this.#profile)) return;
    const delay = Math.max(1000, this.signInUntil - this.#liveLeadMs - this.#now());
    // timer: borrowed Mistral Vibe id_token expiry during active turn; re-borrows and rewrites oidc_tokens.json in place
    this.#liveRenewStop = this.#after(delay, () => {
      this.#liveRenewStop = null;
      void this.#refreshLentInPlace(true);
    });
  }

  #armLiveRetry() {
    this.#stopLiveRenew();
    if (this.#liveRenewDisposed || this.#loginOver || !this.busy()) return;
    // timer: retry borrowed Mistral Vibe live renewal after transient failure or non-advancing expiry
    this.#liveRenewStop = this.#after(VIBE_LIVE_RENEW_RETRY_MS, () => {
      this.#liveRenewStop = null;
      void this.#refreshLentInPlace(true);
    });
  }

  #stopLiveRenew() {
    this.#liveRenewStop?.();
    this.#liveRenewStop = null;
  }

  async #refreshLentInPlace(reschedule: boolean, throwIfExpired = false) {
    if (this.#liveRenewDisposed || this.#loginOver || !this.#lent) return;
    const prevUntil = this.signInUntil ?? 0;
    const now = this.#now();
    try {
      const lentUntil = await this.#lent.write(this.#profile);
      const raw = await readFile(vibeTokensFile(this.#home), "utf8").catch(() => "");
      const tokens = vibeTokensIn(raw);
      const diskUntil = vibeLeaseUntil(tokens);
      const nextUntil = diskUntil > 0 ? diskUntil : lentUntil;
      const nextLead = tokens ? vibeThresholds(tokens).liveLeadMs : this.#liveLeadMs;
      const floor = Math.max(prevUntil, now);
      if (nextUntil > floor + nextLead) {
        this.signInUntil = nextUntil;
        this.#liveLeadMs = nextLead;
        if (reschedule) this.#armLiveRenew();
        return;
      }
      log.warn("agents::vibe", "borrowed Mistral Vibe renewal did not advance expiry; backing off", { profile: this.profileId, prevUntil, nextUntil });
      if (reschedule) this.#armLiveRetry();
    } catch (error) {
      if (error instanceof ProfileLoginOver || (error instanceof Error && error.message.includes("the host's login has expired:"))) {
        this.#loginOver = true;
        this.#stopLiveRenew();
        log.warn("agents::vibe", "borrowed Mistral Vibe host login is over; stopping live renewal", { profile: this.profileId });
        if (throwIfExpired && (this.signInUntil ?? 0) <= this.#now()) throw error;
        return;
      }
      log.warn("agents::vibe", "borrowed Mistral Vibe live renewal failed; will retry", { profile: this.profileId, error: (error as Error).message });
      if (throwIfExpired && (this.signInUntil ?? 0) <= this.#now()) throw error;
      if (reschedule) this.#armLiveRetry();
    }
  }

  #disarmLiveRenew() {
    this.#liveRenewDisposed = true;
    this.#stopLiveRenew();
  }

  override async dispose(): Promise<void> {
    this.#disarmLiveRenew();
    this.#endSteers();
    await super.dispose();
  }

  override detach(): void {
    this.#disarmLiveRenew();
    this.#endSteers();
    super.detach();
  }

  override snapshot() {
    const snapshot = super.snapshot();
    this.#endSteers();
    return snapshot;
  }

  credentialLease(): CredentialLease {
    if (this.signInUntil !== null) {
      return hotReloadableCredentialLease(this.profileId, this.signInUntil, this.signInOpenedAt);
    }
    return externalCredentialLease(this.profileId);
  }

  named(id: string) {
    if (!SESSION_ID.test(id)) throw new Error("invalid vibe session id");
    super.named(id);
  }

  /// The note of the instructions it has: a cache, written whole and private; one not written is none, the
  /// instructions then going again.
  #noteGiven(hash: string) {
    const id = this.id();
    const path = vibeInstructionsFile(this.#home, id);
    const part = `${path}.${uuid()}.part`;
    void writeFile(part, `${hash}\n`, { mode: 0o600 })
      .then(() => rename(part, path))
      .catch((e) => {
        log.warn("agents::vibe", "the instructions given were not noted", { session: id, error: (e as Error).message });
        return rm(part, { force: true });
      });
  }

  opened(result: Json, resumed = false) {
    super.opened(result, resumed);
    if (typeof result?.modes?.currentModeId === "string") this.currentModeId = result.modes.currentModeId;
    this.absorb(result?.configOptions);
    if (this.model === null) this.model = this.currentModelId;
  }

  /// Switches the session mode to `auto-approve` if not already active.
  async ensureAutoApprove() {
    if (this.currentModeId === "auto-approve") return;
    try {
      const answer = await this.request(`mode:${uuid()}`, "session/set_mode", { sessionId: this.sessionId, modeId: "auto-approve" });
      if (answer?.result != null) this.currentModeId = "auto-approve";
    } catch (e) {
      log.warn("agents::vibe", "auto-approve mode was not set", { session: this.sessionId, error: (e as Error).message });
    }
  }

  /// Its config options said anew: its models, the one it runs on.
  private absorb(configOptions: Json) {
    if (!Array.isArray(configOptions)) return;
    this.configOptions = configOptions;
    const catalog = vibeOptionCatalog(configOptions);
    if (catalog === null) return;
    this.availableModels = catalog.models;
    const current = kiroOption(configOptions, "model")?.currentValue;
    if (typeof current === "string" && current !== "") this.currentModelId = current;
  }

  /// Its config options are read in any answer, beside what the protocol's own reading makes of the line.
  protected heard(line: string) {
    try {
      const message = JSON.parse(line);
      if (message?.method === undefined) this.absorb(message?.result?.configOptions);
    } catch {}
    super.heard(line);
  }

  protected override took(event: Json): boolean {
    if (event?.type === "vibeSteerReply") {
      this.waiting.answer(event.answer?.id, event.answer);
      return true;
    }
    if (event?.type === "vibeSteered") {
      this.#steered(event.params);
      return true;
    }
    return super.took(event);
  }

  #steered(params: Json) {
    if (this.turn.closed || !this.turn.busy || this.stopAsked() || params?.sessionId !== this.sessionId) return;
    const pending = this.#steers.get(params.deliveryId);
    if (pending === undefined) return;
    pending.read = true;
    this.#readSteers();
  }

  /// The actor clears its steer batches in order. A later Read cannot clear an earlier, unread batch.
  #readSteers() {
    for (const [id, steer] of this.#steers) {
      if (!steer.accepted || !steer.read) return;
      this.#steers.delete(id);
      this.events({ type: "steerRead" });
    }
  }

  #endSteers() {
    for (const id of this.#steers.keys()) this.waiting.fail(id, new Error("Vibe turn no longer accepts steering"));
    this.#steers.clear();
  }

  protected override cancel() {
    this.#endSteers();
    super.cancel();
  }

  override async steer(text: string): Promise<boolean> {
    if (this.turn.closed || !this.turn.busy || this.stopAsked()) return false;
    const [isolation, script] = this.proc.info.args;
    if (isolation !== "-I" || script === undefined || basename(script) !== BRIDGE_FILE) return false;
    const id = `${STEER}${uuid()}`;
    const owner = this.turn.owner;
    const pending = { accepted: false, read: false };
    this.#steers.set(id, pending);
    const answer = this.waiting.wait(id, (reply) => {
      if (reply?.error === undefined && reply?.result?.accepted === true &&
          !this.turn.closed && this.turn.busy && !this.stopAsked() && this.turn.owner === owner) {
        pending.accepted = true;
        this.transcript?.keep(this.sessionId, { type: "user", text, steered: true });
        this.#readSteers();
      }
      return null;
    });
    try {
      this.proc.write(rpc(id, "_monoid/steer", { sessionId: this.sessionId, text, deliveryId: id }));
    } catch {
      this.waiting.fail(id, new Error("Vibe steering failed"));
    }
    try {
      await answer;
      return pending.accepted;
    } catch {
      return false;
    } finally {
      if (!pending.accepted && this.#steers.delete(id)) this.#readSteers();
    }
  }

  /// Its models and their thinking levels (VibeDriver `catalog`), no prompt given.
  async catalog(): Promise<VibeCatalog> {
    const said = vibeOptionCatalog(this.configOptions);
    if (said === null) return { models: [], efforts: {} };
    const efforts = { ...said.efforts };
    const picker = kiroOption(this.configOptions, "model");
    if (said.models.length <= VIBE_WALK_MOST && picker !== null) {
      for (const model of said.models) {
        if (efforts[model] !== undefined) continue;
        try {
          const answer = await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId: this.sessionId, configId: picker.id, value: model }, VIBE_WALK_MS);
          const now = vibeOptionCatalog(answer?.result?.configOptions);
          if (now?.efforts[model] !== undefined) efforts[model] = now.efforts[model]!;
        } catch {}
      }
    }
    return { models: said.models, efforts };
  }

  /// Sets `model`, then `effort` where the model offers it.
  async set(model: string, effort: string | undefined) {
    const sessionId = this.sessionId;
    const picker = kiroOption(this.configOptions, "model");
    if (picker === null) return;
    if (picker.currentValue !== model) {
      const answer = await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: picker.id, value: model });
      this.absorb(answer?.result?.configOptions);
      this.currentModelId = model;
    }
    const thought = kiroOption(this.configOptions, "thought_level");
    if (thought === null || effort === undefined) return;
    const choices = kiroChoices(thought);
    if (thought.currentValue === effort || !choices.some((o) => o.value === effort)) return;
    const answer = await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: thought.id, value: effort });
    this.absorb(answer?.result?.configOptions);
  }

  protected kept() {
    return {
      availableModels: this.availableModels,
      currentModelId: this.currentModelId,
      currentModeId: this.currentModeId,
      configOptions: this.configOptions,
      context: this.context,
      signInUntil: this.signInUntil,
      signInOpenedAt: this.signInOpenedAt,
      vibePendingReads: [...this.#steers].flatMap(([id, steer]) => steer.accepted ? [{ id, read: steer.read }] : []),
    };
  }

  protected taken(snapshot: Json) {
    this.availableModels = Array.isArray(snapshot.availableModels) ? snapshot.availableModels.filter((x: unknown): x is string => typeof x === "string") : [];
    this.currentModelId = typeof snapshot.currentModelId === "string" ? snapshot.currentModelId : null;
    this.currentModeId = typeof snapshot.currentModeId === "string" ? snapshot.currentModeId : null;
    this.configOptions = Array.isArray(snapshot.configOptions) ? snapshot.configOptions : null;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    this.context = { used: n(snapshot.context?.used), size: n(snapshot.context?.size) };
    this.signInUntil = typeof snapshot.signInUntil === "number" && Number.isFinite(snapshot.signInUntil) ? snapshot.signInUntil : null;
    this.signInOpenedAt = typeof snapshot.signInOpenedAt === "number" && Number.isFinite(snapshot.signInOpenedAt) ? snapshot.signInOpenedAt : null;
    if (!this.busy()) return;
    // The actor also keeps its pending batches. A Read after handover still belongs to its original batch.
    if (!this.stopAsked() && Array.isArray(snapshot.vibePendingReads)) {
      for (const pending of snapshot.vibePendingReads) {
        if (typeof pending?.id === "string" && pending.id.startsWith(STEER)) {
          this.#steers.set(pending.id, { accepted: true, read: pending.read === true });
        }
      }
    }
    this.#armLiveRenew();
  }

  protected updated(update: Json, _owner: string | null) {
    if (update?.sessionUpdate !== "usage_update") return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    if (n(update.used) > 0) this.context.used = n(update.used);
    if (n(update.size) > 0) this.context.size = n(update.size);
  }

  protected ending(id: string, answer: Json) {
    this.#endSteers();
    this.#stopLiveRenew();
    const usage = vibeTurnUsage(answer);
    if (usage === null) return;
    this.transcript?.keep(this.sessionId, { type: "usage", run: id.slice(id.indexOf(":") + 1), model: this.model, usage, calls: 1, context: this.context.used, window: this.context.size });
  }

  /// The station's instructions go once with the next prompt where not yet sent for this hash.
  protected promptText(text: string) {
    const given = this.#given;
    if (given === null || !given.due) return text;
    given.due = false;
    this.#said = true;
    return fxContext(this.#instructions, text);
  }
  /// The instructions went with the prompt just written: noted now, never before.
  #said = false;

  /// A prompt is given once its model and effort are set (`retune`).
  /// For a borrowed Mistral subscription, refreshes `oidc_tokens.json` in place before starting the turn
  /// when remaining lease is below `minMs`, and arms in-process live renewal only while this turn runs.
  async prompt(text: string) {
    if (this.#tuning !== null) await this.#tuning;
    if (this.#lent?.borrowed(this.#profile)) {
      this.#loginOver = false;
      const raw = await readFile(vibeTokensFile(this.#home), "utf8").catch(() => "");
      const tokens = vibeTokensIn(raw);
      const { minMs, liveLeadMs } = vibeThresholds(tokens);
      this.#liveLeadMs = liveLeadMs;
      const diskUntil = vibeLeaseUntil(tokens);
      if (diskUntil > 0) this.signInUntil = diskUntil;
      if ((this.signInUntil ?? 0) - this.#now() < minMs) {
        await this.#refreshLentInPlace(false, true);
      }
    }
    try {
      await super.prompt(text);
    } catch (error) {
      this.#stopLiveRenew();
      if (this.#said && this.#given !== null) this.#given.due = true;
      this.#said = false;
      throw error;
    }
    if (this.busy()) this.#armLiveRenew();
    if (this.#said && this.#given !== null) {
      this.#said = false;
      this.#noteGiven(this.#given.hash);
    }
  }

  /// Between turns, another model and effort are set in the running process, read from its next turn on.
  retune(options: OpenOptions) {
    if (this.turn.closed || this.turn.busy || this.sessionId === "") return false;
    const model = options.model ?? profileModel(options.profile) ?? this.currentModelId ?? undefined;
    if (model === undefined) return false;
    if (this.availableModels.length > 0 && !this.availableModels.includes(model)) return false;
    const next: Promise<void> = (this.#tuning ?? Promise.resolve())
      .then(() => this.set(model, options.effort))
      .catch((e) => log.warn("agents::vibe", "its model or effort was not set", { session: this.sessionId, model, error: (e as Error).message }));
    this.#tuning = next;
    void next.then(() => {
      if (this.#tuning === next) this.#tuning = null;
    });
    this.model = model;
    return true;
  }
}

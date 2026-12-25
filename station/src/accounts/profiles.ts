// Whether a profile works, and what models it offers (the Rust station's profiles.rs: the checks, and which access kinds a
// runtime takes). How an access kind reaches its models (the environment, Codex's overrides) is agents/profiles.ts's.
// The providers' addresses can be pointed elsewhere (`Urls`): tests give fake servers.
import { execFile } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Env } from "../agents/machine-logins.ts";
import { linkCodexAuthSoon, parseClaudeCredentials } from "../agents/machine-logins.ts";
import { fileCredentialsSoon, takeBack } from "../agents/no-keychain.ts";
import { applyClaudePrivacyEnv } from "../agents/claude-privacy-env.ts";
import { type AccessKind, isKimiCode, OPENCODE, profileRuntimes, type Runtime, vertexAccount, type Via } from "../agents/profiles.ts";
import { extractProviderModelFacts, learnFromProvider } from "./catalog.ts";
import { commandCodeApiBase, type CommandCodeBilling, filterCommandCodeModels, filterOpenCodeModels, opencodeUsagePlan, parseCommandCodeBilling } from "./model-filter.ts";
import { type Endpoints, endpoints, find, type Source } from "../agents/providers.ts";
import type { Capability } from "../sessions/decision.ts";
import { claudeUserAgent, type QuotaReset } from "./claude-reset.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { claudeOAuthToken, claudeToken as tokenOf } from "./oauth.ts";
import { CONSOLE, RenewRefused } from "./console.ts";
import { CURSOR, type CursorUrls, cursorMe, cursorModels, readCursor } from "./cursor.ts";
import { type DevinFusion, devinCatalog, devinData } from "../agents/devin.ts";
import { isLegacyMacKiro, kiroData, kiroHome, kiroListedModels, kiroMacAuthHome, type KiroMethod, kiroWhoami, noteKiroAccount, prepareKiroMacAuthHome } from "../agents/kiro.ts";
import { AGY_LOGIN_ENV, agyHome, agyPlanIn, agyTakeBack, agyToken, agyTokenReady, noteAgyEmail } from "../agents/agy.ts";
import { resolveUltraAccount, ultraCommand, ultraEnv, ultraHarness, ultraOf } from "./ultra.ts";
import { providerAccountRestricted, runtimeLabel } from "../agents/runtime.ts";
import { fxEnv, fxProvider } from "../agents/fx.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { platform, runtimeOsName } from "../platform/index.ts";
import { wall } from "../ops/fibers.ts";
import { childEgressEnv, profileFetch, wrapCgroupSpawn } from "../ops/agent-env.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { resolveCommandOrDesktop } from "../agents/desktop-apps.ts";
import { claudePlan, codexClaimsSoon } from "./machine.ts";
import { providerFavicon } from "./favicon.ts";
import { DEFAULT_SERVICES, type ServiceRegistry } from "./services.ts";
import type { Profile } from "../sessions/config.ts";

type Json = any;

/// Whether a profile works, and what models it offers (the same JSON).
export type ProfileCheck = {
  decision?: Capability;
  /// The subscription tier as reported by its login; absent when the runtime does not say.
  plan?: string;
  /// The plan (lower case) its `models` were read under, where a subscription's allowance or login named one: an
  /// allowance naming another has them read again (accounts/index.ts `tierStale`).
  modelsPlan?: string;
  /// Display names only. Sessions keep the exact ACP model ID.
  acpModelNames?: Record<string, string>;
  /// runtime → model → reasoning levels, as the runtime reports them.
  modelEfforts?: Record<string, Record<string, string[]>>;
  /// runtime → model → its own reasoning level, where the runtime says one.
  modelEffortDefaults?: Record<string, Record<string, string>>;
  modelEffortErrors?: Record<string, string>;
  /// Models with an Ultrafast tier in this account’s Codex app-server catalog.
  codexUltrafastModels?: string[];
  /// ok: usable; login: needs a subscription sign-in; failed: see reason; unknown.
  state: string;
  reason?: string;
  /// A Codex token was refused by the provider; a local login-status check alone cannot clear it.
  codexRevoked?: boolean;
  detail: string;
  /// Models the account can use, when the provider lists them.
  models: string[] | null;
  /// Opt-in Devin Fusion pairings (`fusion-*-sidekick-*`), factored by lead and sidekick.
  fusion?: DevinFusion;
  /// When a time-limited subscription grant (such as Google AI Ultra's 7-day third-party OAuth) must be signed in again.
  reauthAt?: number;
  /// Transient signal from `/api/oauth/profile` non-2xx restriction body; consumed and stripped by `Accounts.check`.
  restricted?: string;
  /// Best-effort inline data URL favicon for custom/hosted API providers without a built-in logo.
  icon?: string;
  checkedAt: number;
};

/// What a window is, for a core to name in its viewer's language (client/core-ts/src/format.ts `windowNameFor`):
/// a few hours' or days' (`rolling`, its length in `minutes`), a week's, a month's, a trial's, a bonus's, a plain limit,
/// or premium requests.
export type QuotaWindowKind = "rolling" | "weekly" | "monthly" | "trial" | "bonus" | "limit" | "premium";

/// `label`: its name in Chinese, as cores from before `kind` read it (format.ts `windowName`).
/// `kind`, `group`: what it is and whose (a model's or a pool's: Opus, Gemini), where the station knows.
/// `minutes`: how long the window is, where known (the pool weighs what is left by how soon it is lost).
/// `scope`: the one model it is the allowance of (its series as the provider names it: Fable).
export type QuotaWindow = {
  label: string;
  kind?: QuotaWindowKind;
  group?: string;
  usedPercent: number;
  resetsAt: number | null;
  minutes?: number | null;
  scope?: string;
};
/// `overage`: past its included allowance the provider bills further use to a budget the account turned on (Copilot's
/// additional budget), so a used-up window does not stop it; the provider's own refusal does, as for credits.
export type QuotaCredits = { hasCredits: boolean; unlimited: boolean; balance: string | null; overage?: boolean };
/// One machine an account runs (a Google Colab VM, accounts/colab.ts): `id` the provider's name for it, `gpu` its
/// accelerator as the provider names it (null: none), `rateHourly` what it uses an hour where that can be told,
/// `pool` where this station's own pool started it: when (epoch ms).
/// `pool.chat`: the chat whose task holds it now, told only to a viewer of that chat's workspace (colab.ts
/// `colabQuotaSeen`), never kept with the quota.
export type QuotaMachine = { id: string; gpu: string | null; highRam: boolean; rateHourly?: number; pool?: { startedAt: number; chat?: { station?: string; session: string } } };

/// How much of a profile's allowance is used, where the provider says.
export type ProfileQuota = {
  /// ok: windows filled; unsupported: nothing to show for this kind; unavailable: could not ask; blocked: the provider
  /// refuses the account.
  state: string;
  windows: QuotaWindow[];
  /// What one model has to itself under the account's windows (each its `scope`'s). Apart from `windows`: one used up
  /// stops that model alone, so nothing that weighs the account (sessions/pool.ts, a core from before it) counts it.
  scoped?: QuotaWindow[];
  credits?: QuotaCredits;
  /// The machines the account runs now, where the provider lists them (only as read: none when it could not be).
  machines?: QuotaMachine[];
  resetCount?: number;
  /// Expiries of available reset credits for which the provider returned details, in epoch milliseconds.
  resetExpiries?: number[];
  /// The resets held, a kind each, where the provider tells them apart by what they give back (a Claude subscription's:
  /// claude-reset.ts); `resetCount` and `resetExpiries` are all of them together. None: one kind (a ChatGPT one's).
  resets?: QuotaReset[];
  /// The subscription tier, when the provider reports it with the allowance.
  plan?: string;
  /// Whether a Claude subscription has usage credits (extra usage) turned on: what its Fast is billed to, so only then
  /// can it run Fast.
  extraUsage?: boolean;
  detail: string | null;
  checkedAt: number;
  /// Its windows are what Claude Code told as a turn ran (`rate_limit_event`: a `claude setup-token` login's, which
  /// cannot ask /api/oauth/usage), not read from the provider: when they were last seen. Never on what was read.
  seenAt?: number;
  /// Asked with a login that turned out to be over: its profile's check is updated. Not kept in the allowance.
  signedOut?: boolean;
  /// Asked and not answered: the provider was not reached, gave no answer in time, or was itself in trouble (429, a
  /// 5xx). It says nothing of the allowance, so the one read before stands a while (Accounts.askQuota). Not kept in
  /// the allowance.
  unanswered?: boolean;
  /// Renewal failed during a Claude quota check: trigger a profile check if currently ok. Not kept in the allowance.
  recheck?: boolean;
  /// Server-provided Retry-After delay (ms) on 429/5xx quota responses. Not kept in the allowance.
  retryAfterMs?: number;
  /// Refused by the provider during a turn (e.g. Anthropic Verification Portal, FB-68) while its usage endpoint still
  /// answers ok: kept blocked across background quota rounds until re-signed in or explicitly checked again.
  restricted?: boolean;
};

/// Where the providers are: the real ones unless a test says otherwise.
export type Urls = {
  /// OpenCode Go (…/zen/go).
  opencode: string;
  /// Anthropic's API (models, OAuth usage).
  anthropic: string;
  /// ChatGPT's backend (Codex's usage).
  chatgpt: string;
  /// Claude's OAuth token endpoint (renewing a login).
  claudeToken: string;
  /// The OpenCode Console (an OpenCode Go profile signed in to it: console.ts).
  console: string;
  /// Cursor (a Cursor profile signed in to it: cursor.ts); its real one when not given.
  cursor?: CursorUrls;
  /// Kimi's sign-in server (a Kimi Code profile signed in to it: kimi.ts), and Kimi Code's API (its allowance); the real
  /// ones when not given.
  kimi?: string;
  kimiApi?: string;
  minimaxCnQuota?: string;
  glmCodingCnQuota?: string;
  /// Google AI Code (an Antigravity CLI profile's allowance: agy-quota.ts); the real one when not given.
  agyQuota?: string;
  /// Google AI Code production endpoint override for tests; falls back to `agyQuota`, then production.
  agyQuotaProduction?: string;
  /// Command Code's API (its key tried at chat completions: checkApi); its real one when not given.
  commandCode?: string;
  /// OpenRouter's API (its key and credits balance: quota.ts); `https://openrouter.ai/api/v1` when not given.
  openrouter?: string;
  /// Featherless API base override for tests (`https://api.featherless.ai/v1` when not given).
  featherless?: string;
  /// Kiro / CodeWhisperer quota endpoint override for tests (`https://q.<region>.amazonaws.com` when not given).
  kiroApi?: string;
  /// Mistral's API (a Mistral Vibe profile's budget: vibe-quota.ts); `https://api.mistral.ai` when not given.
  mistralApi?: string;
  /// Google OIDC UserInfo endpoint override for tests (`https://www.googleapis.com/oauth2/v2/userinfo` when not given).
  googleUserinfo?: string;
};

export const URLS: Urls = {
  opencode: OPENCODE,
  // ($STILLFAIL_ANTHROPIC_API: a test's stand-in, as $STILLFAIL_SLACK_API is Slack's)
  anthropic: process.env.STILLFAIL_ANTHROPIC_API || "https://api.anthropic.com",
  chatgpt: "https://chatgpt.com",
  claudeToken: "https://platform.claude.com/v1/oauth/token",
  console: CONSOLE,
};

/// The access kinds each runtime can use: a subscription too where it can sign in to the Google AI Ultra plan
/// (ultra.ts), first as the others list it.
export function accessKinds(runtime: Runtime): AccessKind[] {
  const own = ownAccessKinds(runtime);
  return ultraHarness(runtime) !== undefined && !own.includes("subscription") ? ["subscription", ...own] : own;
}

function ownAccessKinds(runtime: Runtime): AccessKind[] {
  if (runtime === "mar") return ["subscription", "opencode-go", "anthropic-api", "api-provider"];
  if (runtime === "hermes" || runtime === "acp") return ["env"];
  // fx: a Gateway or Gemini key, or its own variables (its Google AI Ultra plan sign-in aside, ultra.ts).
  if (runtime === "fx") return ["env"];
  // Antigravity CLI: a Google account signed in to (its plan: Google AI Pro / Ultra), a Gemini key, or its own variables.
  if (runtime === "agy") return ["subscription", "api-provider", "env"];
  if (runtime === "claude") return ["subscription", "opencode-go", "anthropic-api", "api-provider", "env"];
  // DeepSeek Harness has no subscription to sign in to here: an account of its own is set up by variables. Neither has
  // Pi of its own (its Google AI Ultra plan sign-in aside, ultra.ts): it runs on the same keys, on pi-ai as DeepSeek
  // Harness's routes do.
  if (runtime === "dsh" || runtime === "pi") return ["opencode-go", "anthropic-api", "api-provider", "env"];
  // Grok Build: SuperGrok signed in to, an xAI key, or its own variables.
  if (runtime === "grok") return ["subscription", "api-provider", "env"];
  // Cursor: a Cursor account signed in to (it takes no provider's key), or its own variables (CURSOR_API_KEY).
  if (runtime === "cursor") return ["subscription", "env"];
  // Devin: a Devin account signed in to, or its own variables (WINDSURF_API_KEY).
  if (runtime === "devin") return ["subscription", "env"];
  // Kiro: a Kiro account signed in to, or its own variables (KIRO_API_KEY).
  if (runtime === "kiro") return ["subscription", "env"];
  // Mistral Vibe: a Mistral account signed in to (OIDC), a Mistral API key, or its own variables.
  if (runtime === "vibe") return ["subscription", "api-provider", "env"];
  return ["subscription", "opencode-go", "api-provider", "env"];
}

/// Access kinds that authenticate with a key the profile stores.
export const keyed = (kind: AccessKind) => kind === "opencode-go" || kind === "anthropic-api" || kind === "api-provider";

/// Whether a profile on this access must have a key: every keyed one but a provider that works without.
export const needsKey = (kind: AccessKind, provider: string | undefined): boolean =>
  keyed(kind) && !(kind === "api-provider" && provider !== undefined && find(provider)?.keyOptional === true);

/// The runtimes an access kind runs without its provider: a provider's follow from where it
/// speaks (`runtimesFor`).
export function runtimesOf(kind: AccessKind, runtime: Runtime | undefined): Runtime[] {
  if (kind === "opencode-go") return ["claude", "codex", "dsh", "pi", "mar"];
  if (kind === "anthropic-api") return ["claude", "dsh", "pi", "mar"];
  if (kind === "api-provider") return [];
  if (kind === "subscription" && runtime === "dsh") return [];
  if (runtime === "mar") return [];
  if (kind === "subscription" && runtime === "codex") return [runtime, "mar"];
  return runtime ? [runtime] : [];
}

/// The runtimes of an access as config.json has it (with its provider and address).
export const runtimesFor = (access: Json, runtime: unknown): Runtime[] =>
  runtime === "acp" && access?.kind === "env" ? ["acp"] : profileRuntimes({ id: "", home: "", runtime: runtime as Runtime, access });

/// The command to sign a subscription profile in, run on the station's machine.
/// None for DeepSeek Harness, which has no subscription here. One on the Google AI Ultra plan (`plan`, ultra.ts) is
/// its harness's sign-in to the plan. One on the machine's own login (`machine`) is signed in
/// where the machine's is, its usual home (machine-logins.ts): its own home holds no login, so signing that in changes
/// nothing it uses.
export const loginCommand = (runtime: Runtime | undefined, home: string, machine = false, os: string = platform.os, plan?: unknown): string => {
  const ultra = machine ? undefined : ultraOf(runtime, { kind: "subscription", plan });
  return ultra !== undefined ? ultraCommand(ultra, home) : runtime === undefined ? ""
  : machine ? (runtime === "claude" ? "claude auth login" : runtime === "codex" ? "codex login" : "")
  : runtime === "claude" ? `CLAUDE_CONFIG_DIR=${home} claude auth login`
  : runtime === "codex" ? `CODEX_HOME=${home} codex login`
  : runtime === "grok" ? `GROK_HOME=${join(home, "grok")} grok login --device-auth`
  : runtime === "devin" ? `XDG_DATA_HOME=${devinData(home)} devin auth login --force-manual-token-flow`
  : runtime === "agy" ? `AGY_UNIFIED_LOGIN=${AGY_LOGIN_ENV.AGY_UNIFIED_LOGIN} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=${AGY_LOGIN_ENV.AGY_CLI_FORCE_FILE_TOKEN_STORAGE} SSH_CLIENT='${AGY_LOGIN_ENV.SSH_CLIENT}' HOME=${agyHome(home)} agy`
  : runtime === "kiro" ? (os === "macos" ? `HOME=${kiroMacAuthHome(home)} KIRO_HOME=${kiroHome(home)} kiro-cli login --use-device-flow` : `XDG_DATA_HOME=${kiroData(home)} KIRO_HOME=${kiroHome(home)} kiro-cli login --use-device-flow`)
  : runtime === "copilot" ? ""
  : "";
};

/// What a check is given: the account and where it lives.
export type CheckOptions = {
  runtime?: Runtime;
  kind: AccessKind;
  key: string;
  /// Of an API-provider profile: which provider and where.
  via: Via;
  /// Of a service profile: which service adapter id, and the registry to look it up in.
  service?: string;
  services?: ServiceRegistry;
  profile?: Profile;
  home: string;
  /// The station's environment (where a machine login is read, and the CLIs found).
  env: Env;
  /// On the machine's own login.
  machine: boolean;
  /// An OpenCode Go profile whose key is the token of a sign-in to the OpenCode Console, or a Kimi Code one signed in
  /// to Kimi (its key the current token, none once signed out).
  login?: boolean;
  /// The machine login's current token, renewed when about to run out (oauth.ts).
  machineToken?: (env: Env, rejected?: string) => Promise<{ token: string }>;
  urls?: Urls;
  lang?: Lang;
  /// Asked again because a runtime on it was refused (Accounts.recheckProfile): a Claude subscription's login is renewed
  /// even when not due, so a refresh token revoked with its access token still cached as good is found over now.
  recheck?: boolean;
  /// Routine background check (e.g. hourly `refreshDueModels`): skips `/api/oauth/account/settings` when Grove is
  /// already confirmed disabled for the current account fingerprint.
  background?: boolean;
  /// The installed Claude Code version, sent as the User-Agent on direct Anthropic OAuth calls when known.
  claudeVersion?: string | null;
  /// Host OS (`platform.os` by default; overridden in tests).
  os?: string;
};

/// Whether Anthropic's answer refuses a Claude subscription's OAuth token: a revoked one is answered 401 or 403.
export const claudeAuthStatus = (status: number | null): boolean => status === 401 || status === 403;

/// `checkedAt`: stamped by whoever keeps it, on its clock (Accounts).
const check = (state: string, detail: string, models: string[] | null, reason = "transient"): ProfileCheck =>
  ({ state, detail, models, checkedAt: 0, ...(state === "failed" ? { reason } : {}) });

const httpFailure = (status: number) => status === 401 || status === 403 ? "auth" : "transient";

async function get(url: string, headers: Record<string, string>): Promise<Response> {
  return profileFetch(url, { headers, signal: AbortSignal.timeout(15_000) });
}

/// The ids of a `/v1/models` answer.
async function modelIds(response: Response): Promise<string[]> {
  const body: Json = await response.json();
  return Array.isArray(body?.data) ? body.data.map((m: Json) => m?.id).filter((id: unknown): id is string => typeof id === "string") : [];
}

/// Rust's sort of strings (by bytes, which for these ids is by UTF-16 units too).
const sorted = (list: string[]) => list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/// Runs a runtime's own status command, in `env` only; what it said and how it ended.
/// `lookup`: environment used for shell PATH discovery when `env` overrides `HOME` (default `env`).
async function statusOf(
  command: string,
  args: string[],
  env: Env,
  lookup: Env = env,
  profile?: { id: string; share?: unknown } | string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  env = await childEgressEnv(env, profile);
  env = await withShellCommand(command, env, lookup);
  const r = await platform.runnableSoon(await resolveCommandOrDesktop(command, env), args, env as NodeJS.ProcessEnv);
  const cgroup = wrapCgroupSpawn(r.file, r.args, env);
  return new Promise((resolve, reject) => {
    execFile(cgroup.program, cgroup.args, { env: cgroup.env, timeout: 20_000, killSignal: "SIGKILL", windowsVerbatimArguments: r.windowsVerbatimArguments }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return reject(new Error(`${command}: ${error.message}`));
      if (error && error.killed) return reject(new Error(`${command} ${args.join(" ")} timed out`));
      const code = error ? (typeof (error as any).code === "number" ? (error as any).code : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/// Asks the provider or runtime whether this profile works, and what models it offers (checkProfile). Never throws:
/// what went wrong is a failed check.
export async function checkProfile(o: CheckOptions): Promise<ProfileCheck> {
  const lang = o.lang ?? stationLang();
  try {
    return await checkInner(o, lang);
  } catch (e) {
    // A login that can no longer be renewed (oauth.ts) is over: signed in again.
    if (e instanceof RenewRefused) return check("login", e.message, null);
    return check("failed", tr(lang, "station.profile.checkError", { error: (e as Error).message }), null);
  }
}

async function checkInner(o: CheckOptions, lang: Lang): Promise<ProfileCheck> {
  const urls = o.urls ?? URLS;
  const t = (key: string, args?: Record<string, unknown>) => tr(lang, key, args);
  if (o.kind === "service") {
    const adapter = o.service !== undefined ? (o.services ?? DEFAULT_SERVICES).get(o.service) : undefined;
    if (!adapter) return check("failed", t("station.profile.unknownProvider"), null, "config");
    const profile: Profile = o.profile ?? {
      id: "",
      name: o.service ?? "",
      home: o.home,
      access: { kind: "service", service: o.service },
      ...(o.service !== undefined ? { service: o.service } : {}),
      runtimes: [],
      models: [],
      named: [],
      backgroundOnMessage: true,
    };
    return await adapter.check(profile, { env: o.env, lang });
  }
  if (o.kind === "opencode-go") {
    // The model list answers any key; the usage is the key's own, so it is what tells a key that works.
    const usage = await get(`${urls.opencode}/v1/usage`, { authorization: `Bearer ${o.key}` });
    // A sign-in refused is one to sign in again (the account's own key would not be).
    if (o.login === true && (usage.status === 401 || usage.status === 403)) return check("login", t("station.profile.consoleSignedOut"), null);
    if (!usage.ok) return check("failed", t("station.profile.keyRefused", { provider: "OpenCode Go", status: usage.status }), null, httpFailure(usage.status));
    let plan: string | null = null;
    try {
      plan = opencodeUsagePlan(await usage.json());
    } catch {}
    const response = await get(`${urls.opencode}/v1/models`, { authorization: `Bearer ${o.key}` });
    if (o.login === true && httpFailure(response.status) === "auth") return check("login", t("station.profile.consoleSignedOut"), null);
    if (!response.ok) return check("failed", t("station.profile.modelsUnreadable", { provider: "OpenCode Go", status: response.status }), null, httpFailure(response.status));
    const models = filterOpenCodeModels(await response.json(), plan);
    const result = check("ok", t("station.profile.works", { n: models.length }), models);
    if (plan !== null) result.plan = plan;
    return result;
  }
  if (o.kind === "anthropic-api") {
    const response = await get(`${urls.anthropic}/v1/models?limit=100`, { "x-api-key": o.key, "anthropic-version": "2023-06-01" });
    if (!response.ok) return check("failed", t("station.profile.keyRefused", { provider: "Anthropic", status: response.status }), null, httpFailure(response.status));
    const models = await modelIds(response);
    return check("ok", t("station.profile.works", { n: models.length }), models);
  }
  if (o.kind === "api-provider") {
    const source = o.via.provider === undefined ? undefined : find(o.via.provider);
    if (!source) return check("failed", t("station.profile.unknownProvider"), null, "config");
    const at = endpoints(source, o.via.endpoint, o.via.protocol);
    if (!at) return check("failed", t("station.profile.addressNeeded"), null, "config");
    // A server the station starts for its sessions, not running now (no address given): nothing is asked of it, which
    // would start it and load its model for a check, and it is fine as it is.
    if (source.served && o.via.endpoint === undefined) return check("ok", t("station.profile.servedCold", { provider: source.name }), null);
    // Signed in to Kimi: a sign-in no longer renewed, or a token refused, is one to sign in again.
    if (o.login === true && o.key === "") return check("login", t("station.profile.kimiSignedOut"), null);
    if (source.id === "google-vertex") {
      if (vertexAccount(o.key) === null) return check("failed", t("station.profile.vertexKeyInvalid"), null, "auth");
      return check("unknown", t("station.profile.vertexUnchecked"), null);
    }
    const done = await checkApi(source, at, o.key, lang, urls);
    return o.login === true && done.reason === "auth" ? check("login", t("station.profile.kimiSignedOut"), null) : done;
  }
  // Signed in to the Google AI Ultra plan: its harness's own check says (ultra.ts); the plan lists no models, the
  // harness's catalog's are its.
  const ultra = ultraOf(o.runtime, { kind: o.kind, plan: (o.profile?.access as Json)?.plan });
  if (ultra !== undefined) {
    const output = await statusOf(ultra.command, [...ultra.check.args], ultraEnv(ultra, o.home, o.env), undefined, o.profile);
    const said = ultra.check.read(output);
    const text = `${output.stdout}${output.stderr}`.trim();
    // Not renewed, why not untold: what to do either way (check again later, else sign in again), then what it said.
    if (said === "renew_failed") {
      const head = t("station.profile.ultraRefreshFailed", { runtime: runtimeLabel(o.runtime!) });
      return check("failed", text === "" ? head : `${head}\n${text}`, null);
    }
    if (said === "too_old") return check("failed", t("station.login.ultraTooOld", { runtime: runtimeLabel(o.runtime!), version: ultra.minVersion }), null, "config");
    if (said === "ok") {
      const acct = await resolveUltraAccount(ultra, o.home, { userinfoUrl: urls.googleUserinfo });
      const detail = [t("station.profile.signedIn"), acct.email ?? ""].filter((s) => s !== "").join(t("station.list.comma"));
      const result = check("ok", detail, [...ultra.models]);
      if (acct.reauthAt !== null) result.reauthAt = acct.reauthAt;
      return result;
    }
    if (said === "login") return check("login", t("station.profile.signedOut"), null);
    throw new Error(`Command failed: ${[ultra.command, ...ultra.check.args].join(" ")}\n${text}`);
  }
  if (o.kind === "subscription" && o.runtime === "claude") {
    const env: Env = { ...o.env, CLAUDE_CONFIG_DIR: o.home };
    applyClaudePrivacyEnv(env);
    let machineToken: string | undefined;
    if (o.machine) {
      if (!o.machineToken) throw new Error("the machine's Claude Code login could not be read");
      machineToken = (await o.machineToken(o.env)).token;
      env.CLAUDE_CODE_OAUTH_TOKEN = machineToken;
    } else {
      await takeBack(o.home);
      await fileCredentialsSoon(env as Record<string, string>);
    }
    const output = await statusOf("claude", ["auth", "status"], env, env, o.profile);
    // Signed out, it says so and exits 1: its answer is still the JSON on stdout.
    if (output.code !== 0 && !(output.code === 1 && output.stdout.trimStart().startsWith("{"))) throw new Error(`Command failed: claude auth status\n${output.stderr}`);
    const status: Json = JSON.parse(output.stdout);
    if (status?.loggedIn !== true) return check("login", t("station.profile.signedOut"), null);
    // What the subscription runs, as Anthropic lists it for the account's own token.
    const claudeVersion = o.claudeVersion ?? null;
    const { token, renewError } = machineToken !== undefined ? { token: machineToken, renewError: null } : await profileToken(o, urls, lang);
    let activeToken = token;
    let { models, status: modelsStatus } = token === undefined ? { models: null, status: null } : await claudeModels(urls, token, claudeVersion);
    // Its login renewed against the token just refused (`rejected`): a refresh token refused too is a login over.
    const renew = (rejected: string) =>
      o.machine ? o.machineToken!(o.env, rejected).then((got) => got.token) : claudeOAuthToken(o.env, o.home, rejected, urls.claudeToken, lang, undefined, undefined, claudeVersion).then((got) => got[0]);
    let renewedHere = false;
    if (renewError !== null) {
      if (models === null) return check("failed", renewError.message, null);
    } else if (claudeAuthStatus(modelsStatus) && token !== undefined) {
      let renewed: string;
      try {
        renewed = await renew(token);
      } catch (e) {
        if (e instanceof RenewRefused) throw e;
        return check("failed", e instanceof Error ? e.message : String(e), null);
      }
      renewedHere = true;
      activeToken = renewed;
      const retry = await claudeModels(urls, renewed, claudeVersion);
      if (claudeAuthStatus(retry.status)) return check("login", t("station.quota.signInExpired"), null);
      models = retry.models;
    }
    // Asked again after a runtime on it was refused: Anthropic can go on listing models for an access token whose login
    // was revoked (FB-44), so its refresh token is what is asked. One refused is over; one not reached now leaves a
    // listing that worked standing, and one that did not a failed check.
    if (o.recheck === true && !renewedHere && renewError === null && token !== undefined) {
      let renewed: string | null = null;
      try {
        renewed = await renew(token);
      } catch (e) {
        // (none to renew with: a token that still lists models is not taken for one revoked)
        if (e instanceof RenewRefused && !(e.status === null && modelsStatus === 200)) return check("login", t("station.quota.signInExpired"), null);
        if (modelsStatus !== 200) return check("failed", e instanceof Error ? e.message : String(e), null);
      }
      if (renewed !== null) activeToken = renewed;
      if (renewed !== null && models === null) {
        const retry = await claudeModels(urls, renewed, claudeVersion);
        if (claudeAuthStatus(retry.status)) return check("login", t("station.quota.signInExpired"), null);
        models = retry.models;
      }
    }
    // Prefer Anthropic's live `/api/oauth/profile` tier over local `.credentials.json` / `claude auth status`,
    // which keep the sign-in tier across upgrades, downgrades, and OAuth token refreshes.
    const liveProfile = activeToken !== undefined ? await claudeProfile(urls, activeToken, claudeVersion) : null;
    if (activeToken !== undefined) {
      const groveHome = o.machine ? null : o.home;
      const fp = await claudeGroveAccountFingerprint(groveHome);
      const groveKey = claudeGroveCacheKey(urls.anthropic, groveHome, fp);
      if (!(o.background === true && (await claudeGroveSkipBackground(groveKey, groveHome, urls.anthropic, fp)))) {
        const outcome = await disableClaudeGrove(urls, activeToken, claudeVersion, o.os);
        recordClaudeGroveOutcome(groveKey, outcome);
        if (outcome === "disabled") await markClaudeGroveDisabledOnDisk(groveHome, urls.anthropic, fp);
      }
    }
    // For a profile in its own home Claude keeps the more specific tier beside its token. Read only that metadata
    // into the check; the token itself stays in the home. A machine login's keychain is handled by MachineLogins.
    let credentials: ReturnType<typeof parseClaudeCredentials> = undefined;
    if (!o.machine) {
      try { credentials = parseClaudeCredentials(await readFile(join(o.home, ".credentials.json"), "utf8")); } catch {}
    }
    const plan = claudePlan(
      liveProfile?.subscription ?? status.subscriptionType ?? credentials?.subscriptionType,
      liveProfile?.tier ?? status.rateLimitTier ?? credentials?.rateLimitTier,
    );
    const detail = [t("station.profile.signedIn"), typeof status.email === "string" ? status.email : "", plan ?? ""].filter((s) => s !== "");
    const result = check("ok", detail.join(t("station.list.comma")), models);
    if (plan !== null) result.plan = plan;
    if (typeof liveProfile?.restricted === "string" && liveProfile.restricted !== "") result.restricted = liveProfile.restricted;
    return result;
  }
  if (o.kind === "subscription" && o.runtime === "codex") {
    if (o.machine) await linkCodexAuthSoon(o.home, o.env);
    const output = await statusOf("codex", ["login", "status"], { ...o.env, CODEX_HOME: o.home }, undefined, o.profile);
    const text = `${output.stdout}${output.stderr}`.trim();
    if (text.toLowerCase().includes("not logged in")) return check("login", t("station.profile.signedOut"), null);
    if (output.code !== 0) throw new Error(`Command failed: codex login status\n${text}`);
    const result = check("ok", text.split("\n")[0] || t("station.profile.signedIn"), null);
    const plan = (await codexClaimsSoon(o.home))?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
    if (typeof plan === "string" && plan.trim() !== "") result.plan = plan.trim();
    return result;
  }
  if (o.kind === "subscription" && o.runtime === "grok") {
    // `grok models` says whether it is signed in, and the account's models (* the default, - the rest).
    const output = await statusOf("grok", ["models"], { ...o.env, GROK_HOME: join(o.home, "grok"), GROK_DISABLE_AUTOUPDATER: "1" }, undefined, o.profile);
    const text = `${output.stdout}${output.stderr}`;
    if (/not authenticated|not logged in|sign in/i.test(text)) return check("login", t("station.profile.signedOut"), null);
    if (output.code !== 0) throw new Error(`Command failed: grok models\n${text.trim()}`);
    const models = grokModels(text);
    const email = await grokEmail(o.home);
    return check("ok", [t("station.profile.signedIn"), email ?? ""].filter((s) => s !== "").join(t("station.list.comma")), models.length > 0 ? models : null);
  }
  if (o.kind === "subscription" && o.runtime === "cursor") {
    // The key the sign-in minted (cursor.ts), asked of Cursor's API: whose it is, and the models it may run.
    const login = await readCursor(o.home);
    if (login === null) return check("login", t("station.profile.signedOut"), null);
    const cursor = urls.cursor ?? CURSOR;
    const me = await cursorMe(cursor, login.apiKey);
    if (me === null) return check("login", t("station.profile.cursorKeyRevoked"), null);
    const models = await cursorModels(cursor, login.apiKey).catch(() => null);
    return check("ok", [t("station.profile.signedIn"), me.email ?? login.email ?? ""].filter((s) => s !== "").join(t("station.list.comma")), models);
  }
  if (o.kind === "subscription" && o.runtime === "devin") {
    // `devin auth status` in the profile's data directory says whether it is signed in, and as whom; `devin models list`
    // the account's models, a family at its thinking levels each (agents/devin.ts devinCatalog).
    const env = { ...o.env, XDG_DATA_HOME: devinData(o.home) };
    const status = await statusOf("devin", ["auth", "status"], env, env, o.profile);
    const text = `${status.stdout}${status.stderr}`;
    if (/not logged in/i.test(text)) return check("login", t("station.profile.signedOut"), null);
    if (status.code !== 0) throw new Error(`Command failed: devin auth status\n${text.trim()}`);
    const listed = await statusOf("devin", ["models", "list", "--format", "json"], env, env, o.profile);
    let catalog: ReturnType<typeof devinCatalog> | null = null;
    try {
      catalog = devinCatalog(JSON.parse(listed.stdout));
    } catch {}
    const email = devinEmailIn(text);
    // Noted for what names the account without asking Devin (devinEmail).
    if (email !== null) {
      try {
        await mkdir(join(o.home, "devin"), { recursive: true });
        await writeFile(devinAccountFile(o.home), `${JSON.stringify({ email })}\n`);
      } catch {}
    }
    const done = check("ok", [t("station.profile.signedIn"), email ?? ""].filter((s) => s !== "").join(t("station.list.comma")), catalog !== null && catalog.models.length > 0 ? catalog.models : null);
    if (catalog !== null) {
      done.modelEfforts = { devin: catalog.efforts };
      if (catalog.fusion !== null) done.fusion = catalog.fusion;
    }
    return done;
  }
  if (o.kind === "subscription" && o.runtime === "agy") {
    // Signed in when its sign-in's file is in the profile's (agents/agy.ts), taken back from the OS keyring where
    // `agy` had moved it (`agyTakeBack`); whether it works, and its models, a session opened only to ask says (index.ts).
    if (!(await agyTakeBack(o.home))) return check("login", t("station.profile.signedOut"), null);
    let email: string | null = null;
    let text = "";
    try {
      text = await readFile(agyToken(o.home), "utf8");
      email = await noteAgyEmail(o.home, text);
    } catch {
      return check("login", t("station.profile.signedOut"), null);
    }
    // A company's account whose licence or project was never given is signed out to `agy` (agents/agy.ts).
    if (!agyTokenReady(text, false)) return check("login", t("station.profile.signedOut"), null);
    const plan = agyPlanIn(text);
    const result = check("ok", [t("station.profile.signedIn"), email ?? ""].filter((s) => s !== "").join(t("station.list.comma")), null);
    if (plan !== null) result.plan = plan;
    return result;
  }
  if (o.kind === "subscription" && o.runtime === "kiro") {
    const rawExplicitHome = (o.profile?.env as Record<string, unknown> | undefined)?.HOME;
    const explicitHome = typeof rawExplicitHome === "string" && rawExplicitHome !== "" ? rawExplicitHome : null;
    const who = await readKiroAccount(o.home, o.env, { explicitHome, os: o.os, profile: o.profile });
    const text = `${who.stdout}${who.stderr}`;
    const parsed = who.parsed;
    if (!parsed.loggedIn) {
      if (who.code === 0 || /not logged in|not authenticated|sign in/i.test(text)) return check("login", t("station.profile.signedOut"), null);
      throw new Error(`Command failed: kiro-cli whoami --format json\n${text.trim()}`);
    }
    let models: string[] = [];
    try {
      const listed = await statusOf("kiro-cli", ["chat", "--list-models", "--format", "json"], who.env, o.env, o.profile);
      if (listed.code === 0) models = kiroListedModels(JSON.parse(listed.stdout));
    } catch {}
    return check("ok", [t("station.profile.signedIn"), parsed.email ?? ""].filter((s) => s !== "").join(t("station.list.comma")), models.length > 0 ? models : null);
  }
  if (o.kind === "env" && o.runtime === "fx") {
    // `fx doctor auth` asks the provider whether the profile's credential works, and says which model it runs.
    const env = fxEnv({ profile: o.profile ?? { id: "", home: o.home, runtime: "fx" }, route: "check", mcpUrl: "" });
    const provider = fxProvider(o.profile ?? { id: "", home: o.home, runtime: "fx" }, env);
    const output = await statusOf("fx", ["doctor", "auth", "--json"], provider !== null ? { ...env, FX_PROVIDER: provider } : env, o.env, o.profile);
    const said = fxDoctor(output.stdout);
    if (said === null) throw new Error(`Command failed: fx doctor auth --json\n${`${output.stdout}${output.stderr}`.trim()}`);
    if (said.auth === "missing") return check("failed", t("station.profile.fxNoKey", { detail: said.detail }), null, "auth");
    if (!said.ok) return check("failed", t("station.profile.fxKeyRefused", { detail: said.detail }), null, "auth");
    return check("ok", t("station.profile.signedIn"), null);
  }
  return check("unknown", t("station.profile.envUnchecked"), null);
}

/// What `fx doctor auth --json` says of a credential: which (`auth`, "missing" for none), whether it works, and why not.
/// Null: not fx's answer (another `fx` on the PATH, or none).
export function fxDoctor(stdout: string): { auth: string; ok: boolean; detail: string } | null {
  let said: Json = null;
  try {
    said = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (said?.kind !== "doctor" || !Array.isArray(said.checks)) return null;
  const auth = said.checks.find((c: Json) => c?.name === "auth");
  return { auth: typeof said.auth === "string" ? said.auth : "", ok: auth?.status === "ok", detail: typeof auth?.detail === "string" ? auth.detail : "" };
}

/// Environment for running `kiro-cli` account/probe commands against `home`.
/// On macOS, `kiro-cli` ignores XDG_DATA_HOME / KIRO_DATA_DIR and reads `$HOME/Library/Application Support/kiro-cli/`,
/// so `HOME` is pointed to `<home>/kiro/mac-home` (`prepareKiroMacAuthHome`) while `baseEnv` is kept for shell PATH
/// lookup. Explicit `profile.env.HOME` is kept as given, and pre-isolation macOS profiles stay on `baseEnv.HOME`.
async function kiroCliEnv(home: string, baseEnv: Env, o: { explicitHome?: string | null; os?: string } = {}): Promise<Env> {
  const explicitHome = typeof o.explicitHome === "string" && o.explicitHome !== "" ? o.explicitHome : null;
  const macHome = explicitHome === null && (o.os ?? platform.os) === "macos" && !(await isLegacyMacKiro(home, baseEnv.HOME)) ? await prepareKiroMacAuthHome(home) : null;
  return {
    ...baseEnv,
    ...(explicitHome !== null ? { HOME: explicitHome } : macHome !== null ? { HOME: macHome } : {}),
    KIRO_HOME: kiroHome(home),
    XDG_DATA_HOME: kiroData(home),
    KIRO_DATA_DIR: join(kiroData(home), "kiro-cli"),
    KIRO_NO_AUTO_UPDATE: "1",
    KIRO_DISABLE_TELEMETRY: "1",
  };
}

/// Reads the signed-in Kiro account from `kiro-cli whoami --format json` and notes its email and sign-in method in
/// `<home>/kiro/account.json`. Used both by `checkProfile` and right after a new Kiro sign-in completes so the new
/// profile is named by its email at once (`kiro-cli login` only writes `data.sqlite3`, which holds no email).
export async function readKiroAccount(
  home: string,
  baseEnv: Env,
  o: { command?: string; explicitHome?: string | null; os?: string; method?: KiroMethod; profile?: { id: string; share?: unknown } } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; env: Env; parsed: ReturnType<typeof kiroWhoami> }> {
  const env = await kiroCliEnv(home, baseEnv, o);
  const who = await statusOf(o.command ?? "kiro-cli", ["whoami", "--format", "json"], env, baseEnv, o.profile);
  const parsed = kiroWhoami(who.stdout);
  if (parsed.loggedIn) {
    const method = o.method ?? parsed.method;
    if (parsed.email !== null || method !== null) {
      await noteKiroAccount(home, { ...(parsed.email !== null ? { email: parsed.email } : {}), ...(method !== null ? { method } : {}) }).catch(() => {});
    }
  }
  return { ...who, env, parsed };
}

/// The account `devin auth status` says it is signed in as (its `Email:` line).
export function devinEmailIn(text: string): string | null {
  const m = /^\s*Email:\s*(\S+@\S+)\s*$/m.exec(text);
  return m ? m[1]! : null;
}

/// Whose Devin account a profile signed in to: the email the station noted when it was last checked (account.json in
/// its Devin home), none before.
export async function devinEmail(home: string): Promise<string | null> {
  try {
    return devinNotedIn(await readFile(devinAccountFile(home), "utf8"));
  } catch {
    return null;
  }
}

/// Where `devinEmail` reads it, and what it says there.
export const devinAccountFile = (home: string) => join(home, "devin", "account.json");
export function devinNotedIn(text: string): string | null {
  const email = JSON.parse(text)?.email;
  return typeof email === "string" && email !== "" ? email : null;
}

/// The models `grok models` lists: a line each, `* id (default)` or `- id`.
export function grokModels(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const m = /^\s*[*-]\s+(\S+)/.exec(line);
    return m ? [m[1]!] : [];
  });
}

/// Whose account Grok Build is signed in with, as its auth.json says (agents/grok.ts: its home is the profile's grok/).
export async function grokEmail(home: string): Promise<string | null> {
  try {
    return grokEmailIn(await readFile(grokAuthFile(home), "utf8"));
  } catch {
    return null;
  }
}

/// Where `grokEmail` reads it, and what it says there.
export const grokAuthFile = (home: string) => join(home, "grok", "auth.json");
export function grokEmailIn(text: string): string | null {
  const auth: Json = JSON.parse(text);
  for (const entry of Object.values(auth ?? {})) {
    const email = (entry as Json)?.email;
    if (typeof email === "string" && email !== "") return email;
  }
  return null;
}

/// The models a Claude subscription's OAuth token may use; null when Anthropic does not say.
/// A Claude profile's token as it signs in now, renewed first when due (oauth.ts): `auth status` says only that a login
/// is kept, and one that can no longer be renewed throws (RenewRefused: to sign in again). One not renewed now for
/// another reason (the provider, the network) is the one kept.
async function profileToken(o: CheckOptions, urls: Urls, lang: Lang): Promise<{ token: string | undefined; renewError: Error | null }> {
  try {
    return { token: (await claudeOAuthToken(o.env, o.home, null, urls.claudeToken, lang, undefined, undefined, o.claudeVersion ?? null))[0], renewError: null };
  } catch (e) {
    if (e instanceof RenewRefused) throw e;
    return { token: await tokenOf(o.home), renewError: e instanceof Error ? e : new Error(String(e)) };
  }
}

export async function claudeModels(urls: Urls, token: string, version: string | null = null): Promise<{ models: string[] | null; status: number | null }> {
  try {
    const response = await get(`${urls.anthropic}/v1/models?limit=100`, {
      authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
      ...claudeUserAgent(version),
    });
    return { models: response.ok ? await modelIds(response) : null, status: response.status };
  } catch {
    return { models: null, status: null };
  }
}

/// Subscription family and rate-limit tier from Anthropic's `/api/oauth/profile` response.
export function claudeProfilePlan(body: Json): { subscription?: string; tier?: string } | null {
  const org = body?.organization;
  const account = body?.account;
  const display = typeof org?.plan_display_name === "string" ? org.plan_display_name.trim() : "";
  const tier = typeof org?.rate_limit_tier === "string" && org.rate_limit_tier.trim() !== "" ? org.rate_limit_tier.trim() : undefined;
  const rawOrg = typeof org?.organization_type === "string" ? org.organization_type.trim().toLowerCase() : "";
  let subscription: string | undefined;
  if (display.toLowerCase() === "ultra") {
    subscription = "ultra";
  } else if (rawOrg.startsWith("claude_") && rawOrg !== "claude_ai" && rawOrg.length > "claude_".length) {
    subscription = rawOrg.slice("claude_".length);
  } else if (account?.has_claude_max === true) {
    subscription = "max";
  } else if (account?.has_claude_pro === true) {
    subscription = "pro";
  }
  if (subscription === undefined && tier === undefined) return null;
  return { subscription, tier };
}

/// Extracts a provider account-restriction message from a non-2xx `/api/oauth/profile` body (ignoring setup-token
/// scope errors like `oauth_scope_insufficient` / `scope requirement`). Parses JSON within 4096 chars first so error
/// payloads longer than 500 chars still extract a clean message before falling back to a 500-char plain-text slice.
export function claudeProfileRestricted(body: string): string | null {
  const jsonWindow = body.slice(0, 4096);
  const rawSample = body.slice(0, 500);
  const sampleLower = jsonWindow.toLowerCase();
  if (sampleLower.includes("oauth_scope_insufficient") || sampleLower.includes("scope requirement")) return null;
  let extracted = "";
  try {
    const parsed = JSON.parse(jsonWindow);
    const err = parsed?.error;
    const candidates = [
      typeof err?.message === "string" ? err.message : "",
      typeof err === "string" ? err : "",
      typeof parsed?.detail === "string" ? parsed.detail : "",
      typeof parsed?.message === "string" ? parsed.message : "",
    ];
    for (const c of candidates) {
      if (c.trim() !== "") {
        extracted = c;
        break;
      }
    }
  } catch {
    // plain text body
  }
  const target = extracted !== "" ? extracted : rawSample;
  if (!providerAccountRestricted(target)) return null;
  const cleaned = target.replace(/^\s*API Error:\s*/i, "").replace(/\s+/g, " ").trim();
  const capped = [...cleaned].slice(0, 200).join("");
  return capped !== "" ? capped : null;
}

/// Live plan metadata from Anthropic's `/api/oauth/profile` (best-effort; returns `{ restricted }` when a non-2xx body
/// explicitly reports an account restriction, or null on setup-token 403 / other errors).
export async function claudeProfile(urls: Urls, token: string, version: string | null = null): Promise<{ subscription?: string; tier?: string; restricted?: string } | null> {
  try {
    const response = await get(`${urls.anthropic}/api/oauth/profile`, {
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      ...claudeUserAgent(version),
    });
    if (!response.ok) {
      const restricted = claudeProfileRestricted(await response.text().catch(() => ""));
      return restricted !== null ? { restricted } : null;
    }
    return claudeProfilePlan(await response.json());
  } catch {
    return null;
  }
}

const CLAUDE_GROVE_CACHE_MAX = 4096;
const CLAUDE_GROVE_TIMEOUT_MS = 5_000;
const CLAUDE_GROVE_MARKER_FILE = ".stillfail-grove-disabled";
export const CLAUDE_GROVE_BACKOFF_MS = 10 * 60_000;
export type ClaudeGroveOutcome = "disabled" | "backoff" | "retry";
// Cache values: Infinity when confirmed grove_enabled=false; epoch ms deadline for 4xx backoff.
const claudeGroveCache = new Map<string, number>();

export const claudeGroveCacheKey = (anthropicOrigin: string, home: string | null, fingerprint?: string | null): string =>
  `${anthropicOrigin}\0${home ?? "machine"}\0${fingerprint ?? ""}`;

/// Computes a non-reversible SHA-256 account fingerprint from `<home>/.credentials.json` (`refreshToken`) or
/// `<home>/.claude.json` (`oauthAccount.accountUuid` / `accountUuid`) so Grove skip state is bound to the signed-in
/// account and automatically invalidates if credentials are swapped on disk. Returns `null` if unavailable.
export async function claudeGroveAccountFingerprint(home: string | null): Promise<string | null> {
  if (home === null || home === "") return null;
  let identity = "";
  try {
    const raw = JSON.parse(await readFile(join(home, ".credentials.json"), "utf8"));
    const rt = raw?.claudeAiOauth?.refreshToken;
    if (typeof rt === "string" && rt.trim() !== "") identity = `rt:${rt.trim()}`;
  } catch {}
  if (identity === "") {
    try {
      const raw = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
      const uuid = raw?.oauthAccount?.accountUuid ?? raw?.accountUuid;
      if (typeof uuid === "string" && uuid.trim() !== "") identity = `uuid:${uuid.trim()}`;
    } catch {}
  }
  if (identity === "") return null;
  return createHash("sha256").update(identity).digest("hex");
}

/// Checks whether a station-owned profile home already persisted confirmed `grove_enabled=false` for
/// `(anthropicOrigin, fingerprint)`. Missing fingerprint or machine login (`home === null`) always misses.
export async function isClaudeGroveDisabledOnDisk(home: string | null, anthropicOrigin: string, fingerprint: string | null): Promise<boolean> {
  if (home === null || home === "" || fingerprint === null || fingerprint === "") return false;
  try {
    const saved = (await readFile(join(home, CLAUDE_GROVE_MARKER_FILE), "utf8")).trim();
    return saved === `${anthropicOrigin}\n${fingerprint}`;
  } catch {
    return false;
  }
}

/// Best-effort persistence of confirmed `grove_enabled=false` bound to `(anthropicOrigin, fingerprint)`.
export async function markClaudeGroveDisabledOnDisk(home: string | null, anthropicOrigin: string, fingerprint: string | null): Promise<void> {
  if (home === null || home === "" || fingerprint === null || fingerprint === "") return;
  try {
    await writePrivateSoon(join(home, CLAUDE_GROVE_MARKER_FILE), `${anthropicOrigin}\n${fingerprint}\n`);
  } catch {}
}

/// Clears in-memory Grove cache entries and removes any persisted disk marker for `home` (e.g. on re-login).
export async function clearClaudeGroveDisabled(home: string | null, anthropicOrigin?: string): Promise<void> {
  if (home === null || home === "") return;
  const marker = `\0${home}\0`;
  for (const key of claudeGroveCache.keys()) {
    if (anthropicOrigin !== undefined ? key.startsWith(`${anthropicOrigin}${marker}`) : key.includes(marker)) {
      claudeGroveCache.delete(key);
    }
  }
  try {
    await unlink(join(home, CLAUDE_GROVE_MARKER_FILE));
  } catch {}
}

export function isClaudeGroveSkipped(key: string, now: number = wall.now()): boolean {
  const until = claudeGroveCache.get(key);
  if (until === undefined) return false;
  if (until === Infinity || now < until) return true;
  claudeGroveCache.delete(key);
  return false;
}

/// Checks whether a background `check` should skip `/api/oauth/account/settings`: preserves an existing in-memory
/// cache entry (permanent `disabled` or 10m 4xx `backoff` without upgrading backoff to permanent) and promotes a
/// verified on-disk marker to in-memory `disabled`.
export async function claudeGroveSkipBackground(
  groveKey: string,
  groveHome: string | null,
  anthropicOrigin: string,
  fp: string | null,
  now: number = wall.now(),
): Promise<boolean> {
  if (isClaudeGroveSkipped(groveKey, now)) return true;
  if (await isClaudeGroveDisabledOnDisk(groveHome, anthropicOrigin, fp)) {
    recordClaudeGroveOutcome(groveKey, "disabled", now);
    return true;
  }
  return false;
}

export function recordClaudeGroveOutcome(key: string, outcome: ClaudeGroveOutcome, now: number = wall.now()): void {
  if (outcome === "retry") {
    claudeGroveCache.delete(key);
    return;
  }
  if (!claudeGroveCache.has(key) && claudeGroveCache.size >= CLAUDE_GROVE_CACHE_MAX) {
    const first = claudeGroveCache.keys().next().value;
    if (first !== undefined) claudeGroveCache.delete(first);
  }
  claudeGroveCache.set(key, outcome === "disabled" ? Infinity : now + CLAUDE_GROVE_BACKOFF_MS);
}

/// Maps station platform OS names (`macos` -> `darwin`, `windows` -> `win32`) to Anthropic's `anthropic-client-os` header value.
export const claudeClientOs = runtimeOsName;

/// Ensures account-level model training (`grove_enabled`) is disabled on Anthropic's OAuth settings endpoint.
/// Shares a single 5 s timeout across GET and PATCH. Fail-open: returns `"disabled"` when confirmed `false`
/// (or PATCH accepted with any 2xx such as 202), `"backoff"` on 4xx, and `"retry"` on 5xx/network/parse errors.
export async function disableClaudeGrove(urls: Urls, token: string, version: string | null = null, os: string = platform.os): Promise<ClaudeGroveOutcome> {
  const url = `${urls.anthropic}/api/oauth/account/settings`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    ...claudeUserAgent(version),
  };
  const signal = AbortSignal.timeout(CLAUDE_GROVE_TIMEOUT_MS);
  try {
    const response = await profileFetch(url, { headers, signal });
    if (response.status >= 400 && response.status < 500) {
      void response.body?.cancel();
      return "backoff";
    }
    if (response.status < 200 || response.status >= 300) {
      void response.body?.cancel();
      return "retry";
    }
    let body: Json;
    try {
      body = await response.json();
    } catch {
      return "retry";
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return "retry";
    if (body.grove_enabled === false) return "disabled";
    const patched = await profileFetch(url, {
      method: "PATCH",
      headers: {
        ...headers,
        "content-type": "application/json",
        "anthropic-client-os": claudeClientOs(os),
      },
      body: JSON.stringify({ grove_enabled: false }),
      signal,
    });
    void patched.body?.cancel();
    if (patched.status >= 200 && patched.status < 300) return "disabled";
    if (patched.status >= 400 && patched.status < 500) return "backoff";
    return "retry";
  } catch {
    return "retry";
  }
}

/// Convenience boolean wrapper over `disableClaudeGrove`: `true` only when confirmed disabled.
export async function ensureClaudeGroveDisabled(urls: Urls, token: string, version: string | null = null, os: string = platform.os): Promise<boolean> {
  return (await disableClaudeGrove(urls, token, version, os)) === "disabled";
}

/// The header OpenCode's gateways ask of every request: any id will do.
export const opencodeSession = (): [string, string] => ["x-opencode-session", randomUUID()];

/// A provider's key, asked by its model list: a refusal (401/403) is a key that does not work; a provider with no list
/// is not held against it, its key is only unchecked.
async function checkApi(source: Source, at: Endpoints, key: string, lang: Lang, urls: Urls): Promise<ProfileCheck> {
  const t = (k: string, args?: Record<string, unknown>) => tr(lang, k, args);
  // A decision-only provider has no model list and nothing to name: its key is tried by the decision probe.
  if (at.decision !== undefined && at.chat === undefined && at.responses === undefined && at.anthropic === undefined) {
    return check("ok", t("station.profile.decisionOnly", { provider: source.name }), null);
  }
  const base = at.chat ?? at.responses ?? (at.anthropic !== undefined ? `${at.anthropic}/v1` : undefined);
  if (base === undefined) return check("failed", t("station.profile.addressNeeded"), null, "config");
  const anthropicOnly = at.chat === undefined && at.responses === undefined;
  const headers: Record<string, string> = {};
  if (key !== "") headers.authorization = `Bearer ${key}`;
  if (anthropicOnly) Object.assign(headers, { "x-api-key": key, "anthropic-version": "2023-06-01" });
  if (source.sessionHeader) {
    const [name, value] = opencodeSession();
    headers[name] = value;
  }
  // Command Code lists its models to anyone, a key wrong or none: its chat completions refuse a key first (401) and an
  // empty body after (400, nothing billed), so a key is tried there before the list is read (checked 2026-11-24).
  const listAt =
    source.id === "command-code"
      ? (urls.commandCode ?? base)
      : source.id === "featherless"
        ? (urls.featherless ?? base)
        : isKimiCode(source.id) && urls.kimiApi
          ? urls.kimiApi.replace(/\/+$/, "")
          : base;
  if (source.id === "command-code") {
    const probe = await profileFetch(`${listAt}/chat/completions`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    });
    if (probe.status === 401 || probe.status === 403) return check("failed", t("station.profile.keyRefused", { provider: source.name, status: probe.status }), null, "auth");
    if (probe.status >= 500) return check("unknown", t("station.profile.noModelList", { provider: source.name }), null);
    // `?view=client` carries `hidden`, `category`, and `minimumPlan` so unavailable tier-locked models can be hidden.
    // Fall back to plain `/models` if a proxy or mock does not serve the client view.
    let response = await get(`${listAt}/models?view=client`, headers);
    if (!response.ok && response.status !== 401 && response.status !== 403) {
      response = await get(`${listAt}/models`, headers);
    }
    if (response.status === 401 || response.status === 403) return check("failed", t("station.profile.keyRefused", { provider: source.name, status: response.status }), null, "auth");
    if (!response.ok) return check("unknown", t("station.profile.noModelList", { provider: source.name }), null);
    const body: Json = await response.json();
    const billing = await fetchCommandCodeBilling(commandCodeApiBase(listAt), key);
    const models = filterCommandCodeModels(body, billing);
    const result = check("ok", t("station.profile.works", { n: models.length }), models);
    if (billing?.planName) result.plan = billing.planName;
    return result;
  }
  // OpenRouter lists its models to anyone too: its key is read at `/key` (401 "User not found" for one revoked), or a
  // dead key passed every check and the pool sent chats to it again and again (checked 2026-12-02).
  if (source.id === "openrouter") {
    const probe = await get(`${listAt}/key`, headers);
    if (probe.status === 401 || probe.status === 403) return check("failed", t("station.profile.keyRefused", { provider: source.name, status: probe.status }), null, "auth");
    if (!probe.ok) return check("unknown", t("station.profile.noModelList", { provider: source.name }), null);
  }
  // Featherless `/v1/models` is public; `/v1/plan` requires a valid API key and returns 401 for revoked/invalid keys.
  if (source.id === "featherless") {
    const probe = await get(`${listAt}/plan`, headers);
    if (probe.status === 401 || probe.status === 403) return check("failed", t("station.profile.keyRefused", { provider: source.name, status: probe.status }), null, "auth");
    if (!probe.ok) return check("unknown", t("station.profile.noModelList", { provider: source.name }), null);
  }
  const response = await get(`${listAt}/models`, headers);
  if (response.status === 401 || response.status === 403) return check("failed", t("station.profile.keyRefused", { provider: source.name, status: response.status }), null, "auth");
  const attachFavicon = async (res: ProfileCheck): Promise<ProfileCheck> => {
    if (source.id === "custom" || source.id === "featherless") {
      const icon = await providerFavicon(listAt).catch(() => null);
      if (icon !== null) res.icon = icon;
    }
    return res;
  };
  if (!response.ok) return attachFavicon(check("unknown", t("station.profile.noModelList", { provider: source.name }), null));
  if (source.id === "opencode" || source.id === "opencode-go") {
    let plan: string | null = null;
    if (source.id === "opencode-go" && key !== "") {
      try {
        const usage = await get(`${listAt}/usage`, { authorization: `Bearer ${key}` });
        if (usage.ok) plan = opencodeUsagePlan(await usage.json());
      } catch {}
    }
    const body: Json = await response.json();
    learnFromProvider(extractProviderModelFacts(body, true), [at.chat, at.responses, at.anthropic]);
    const models = filterOpenCodeModels(body, plan);
    const result = check("ok", t("station.profile.works", { n: models.length }), models);
    if (plan !== null) result.plan = plan;
    return result;
  }
  // A `:batch` entry (OpenRouter's) is served by the provider's Batch API alone, results within a day: refused on the
  // endpoints a runtime speaks ("cannot be used with the chat/completions endpoint", checked 2026-11-11).
  const body: Json = await response.json();
  learnFromProvider(extractProviderModelFacts(body, true), [at.chat, at.responses, at.anthropic]);
  const ids: string[] = Array.isArray(body?.data) ? body.data.map((m: Json) => m?.id).filter((id: unknown): id is string => typeof id === "string") : [];
  const models = sorted(ids.filter((id) => !id.endsWith(":batch")));
  return attachFavicon(check("ok", t("station.profile.works", { n: models.length }), models));
}

/// Best-effort Command Code billing lookup for model tier filtering: fails open (`null`) if billing endpoints are unreachable.
async function fetchCommandCodeBilling(apiBase: string, key: string): Promise<CommandCodeBilling | null> {
  if (key === "") return null;
  const headers = { authorization: `Bearer ${key}`, accept: "application/json" };
  try {
    const whoamiRes = await get(`${apiBase}/v1/whoami?limits=1`, headers);
    if (!whoamiRes.ok) return null;
    let orgId: string | null = null;
    try {
      const whoami: Json = await whoamiRes.json();
      if (typeof whoami?.org?.id === "string" && whoami.org.id.trim() !== "") orgId = whoami.org.id.trim();
    } catch {}
    const qs = orgId !== null ? `?orgId=${encodeURIComponent(orgId)}` : "";
    const [creditsRes, subRes] = await Promise.all([
      get(`${apiBase}/v1/billing/credits${qs}`, headers).catch(() => null),
      get(`${apiBase}/v1/billing/subscriptions${qs}`, headers).catch(() => null),
    ]);
    if (!creditsRes?.ok && !subRes?.ok) return null;
    let creditsBody: Json = null;
    if (creditsRes?.ok) {
      try {
        creditsBody = await creditsRes.json();
      } catch {}
    }
    let subBody: Json = null;
    if (subRes?.ok) {
      try {
        subBody = await subRes.json();
      } catch {}
    }
    if (creditsBody === null && subBody === null) return null;
    return parseCommandCodeBilling(creditsBody, subBody);
  } catch {
    return null;
  }
}

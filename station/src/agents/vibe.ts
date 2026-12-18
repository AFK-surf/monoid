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
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { keepLocal } from "../ops/agent-env.ts";
import { applyGitIdentityEnv } from "../ops/git-identity.ts";
import { log } from "../ops/log.ts";
import { peerHttpBase } from "../tools/http.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { AcpDriver, AcpSession, KeptTranscript, type AcpStart } from "./acp.ts";
import { fxContext, hashIn, instructionsHash } from "./fx.ts";
import { kiroChoices, kiroLevels, kiroOption } from "./kiro.ts";
import type { Events } from "./own-process.ts";
import { accessKind, expandRoute, profileEnv, profileModel } from "./profiles.ts";
import { cleanEnv, uuid, type OpenOptions, type Profile } from "./runtime.ts";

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

/// What the station sets on `vibe-acp` when probing version or signing in apart from a session.
export function vibeProbeEnv(): Record<string, string> {
  return { VIBE_TOKEN_STORE: "file", VIBE_ENABLE_TELEMETRY: "false", VIBE_ENABLE_UPDATE_CHECKS: "false", VIBE_ENABLE_AUTO_APPROVE: "true" };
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
};

/// How a session is started, and what it was given of the station's instructions.
type VibeStart = AcpStart & { instructions: { hash: string; due: boolean } };

export class VibeDriver extends AcpDriver<VibeSession> {
  protected readonly keepsTranscript = true;
  private readonly command: string;

  constructor(options: VibeDriverOptions) {
    super(options.data);
    this.command = options.command ?? "vibe-acp";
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
    return new VibeSession(this, events, options, (start as VibeStart | undefined)?.instructions ?? null);
  }

  protected async starting(options: OpenOptions, probe: boolean): Promise<VibeStart> {
    if (options.resume !== undefined && !SESSION_ID.test(options.resume)) throw new Error("invalid vibe session id");
    const home = options.profile.home;
    await mkdir(vibeSessions(home), { recursive: true });
    await mkdir(vibeHome(home), { recursive: true });
    const env = vibeEnv(options);
    const start: VibeStart = { command: this.command, args: [], env, resumeMethod: "session/resume", instructions: { hash: "", due: false } };
    if (probe) return start;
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

  constructor(driver: VibeDriver, events: Events, options: OpenOptions, given: { hash: string; due: boolean } | null) {
    super(driver, events, new KeptTranscript("vibe", vibeSessions(options.profile.home)));
    this.model = options.model ?? profileModel(options.profile) ?? null;
    this.#instructions = options.instructions;
    this.#given = given;
    this.#home = options.profile.home;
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
    return { availableModels: this.availableModels, currentModelId: this.currentModelId, currentModeId: this.currentModeId, configOptions: this.configOptions, context: this.context };
  }

  protected taken(snapshot: Json) {
    this.availableModels = Array.isArray(snapshot.availableModels) ? snapshot.availableModels.filter((x: unknown): x is string => typeof x === "string") : [];
    this.currentModelId = typeof snapshot.currentModelId === "string" ? snapshot.currentModelId : null;
    this.currentModeId = typeof snapshot.currentModeId === "string" ? snapshot.currentModeId : null;
    this.configOptions = Array.isArray(snapshot.configOptions) ? snapshot.configOptions : null;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    this.context = { used: n(snapshot.context?.used), size: n(snapshot.context?.size) };
  }

  protected updated(update: Json, _owner: string | null) {
    if (update?.sessionUpdate !== "usage_update") return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    if (n(update.used) > 0) this.context.used = n(update.used);
    if (n(update.size) > 0) this.context.size = n(update.size);
  }

  protected ending(id: string, answer: Json) {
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
  async prompt(text: string) {
    if (this.#tuning !== null) await this.#tuning;
    try {
      await super.prompt(text);
    } catch (error) {
      if (this.#said && this.#given !== null) this.#given.due = true;
      this.#said = false;
      throw error;
    }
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

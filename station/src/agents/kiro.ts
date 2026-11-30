// Kiro CLI driver: one `kiro-cli acp --trust-all-tools` per session, spoken to in ACP (acp.ts) with one ACP session in
// it.
//
// Behaviour pinned against `kiro-cli` 2.25.0 and 3.7.1, beside what ACP says:
// - `--trust-all-tools` runs without interactive tool approvals and selects the v2 ACP harness consistently across
//   versions (supporting HTTP MCP, `session/load`, `session/set_model`, and `KIRO_HOME/steering/*.md`);
// - the station's instructions go in a session-private `KIRO_HOME` (`steering/stillfail.md`, `inclusion: always`),
//   with the workspace's skills linked at `<sessionKiroHome>/skills`, without writing into the person's project;
// - profile sign-ins live under `<profile.home>/kiro/data` (`XDG_DATA_HOME` / `KIRO_DATA_DIR`), and `kiro-cli` keeps
//   its own conversation store in SQLite while the station keeps the JSONL transcript (`KeptTranscript`) for history
//   and usage;
// - switching model between turns uses `session/set_model` (and `thought_level` via `session/set_config_option` if
//   advertised by `configOptions`).
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { keepLocal } from "../ops/agent-env.ts";
import { link } from "../ops/links.ts";
import { log } from "../ops/log.ts";
import { peerHttpBase } from "../tools/http.ts";
import { AcpDriver, AcpSession, KeptTranscript, acpOutcome, type AcpStart } from "./acp.ts";
import type { Events } from "./own-process.ts";
import { accessKind, expandRoute, profileEnv, profileModel } from "./profiles.ts";
import { cleanEnv, failureOf, uuid, type FailureReason, type OpenOptions, type Profile } from "./runtime.ts";

type Json = any;

/// Inherited variables that would let a session use another Kiro account, home, data store or model than its profile's.
const SCRUBBED = ["KIRO_HOME", "KIRO_DATA_DIR", "KIRO_API_KEY", "KIRO_MODEL", "KIRO_NO_AUTO_UPDATE", "KIRO_DISABLE_AUTO_UPDATE", "XDG_DATA_HOME"];

/// What Kiro keeps of a profile, in its home: the sign-in database (`data/`, its `XDG_DATA_HOME`), the kept transcripts
/// (`sessions/`, shared across profiles by `agent-home.ts`), per-session steering folders (`station/`), and noted
/// account metadata (`account.json`).
export const kiroHome = (home: string) => join(home, "kiro");
export const kiroData = (home: string) => join(kiroHome(home), "data");
export const kiroAccountFile = (home: string) => join(kiroHome(home), "account.json");
export const SESSIONS = "sessions";

/// The session ids Kiro gives: a path segment of the transcript's.
const SESSION_ID = /^[a-zA-Z0-9_-]+$/;

/// What failed a turn, from what Kiro said of it.
export const classifyFailure = (text: string): FailureReason => failureOf(text);

/// How a prompt's answer ends the turn.
export const outcomeOf = (answer: Json) => acpOutcome(answer, classifyFailure);

/// How a Kiro account is signed in to, of those `kiro-cli login` offers (its menu's order: Builder ID, Google, GitHub;
/// "Your Organization", IAM Identity Center, is not offered here). The same email signed in two ways is two accounts.
export type KiroMethod = "google" | "github" | "builder-id";

/// The sign-in method of an account type `kiro-cli whoami` says (`SocialGoogle` and `BuilderId` seen on 2.25.0 and
/// 3.7.1; GitHub's is taken to be `SocialGithub` or `SocialGitHub`, not seen); null for any other.
export function kiroMethodOf(accountType: unknown): KiroMethod | null {
  if (typeof accountType !== "string") return null;
  const type = accountType.toLowerCase();
  if (type.includes("google")) return "google";
  if (type.includes("github")) return "github";
  if (type.includes("builder")) return "builder-id";
  return null;
}

/// Parses `kiro-cli whoami --format json`: `{ account: null }` when signed out, `{ accountType, email, ... }` when
/// signed in. `method`: how it is signed in (`kiroMethodOf`).
export function kiroWhoami(stdout: string): { loggedIn: boolean; email: string | null; method: KiroMethod | null } {
  const out = { loggedIn: false, email: null, method: null };
  const start = stdout.indexOf("{");
  if (start < 0) return out;
  let parsed: Json;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  const rawEmail = typeof parsed.email === "string" ? parsed.email : typeof parsed.account?.email === "string" ? parsed.account.email : "";
  const email = rawEmail.trim() !== "" ? rawEmail.trim() : null;
  if (parsed.account === null && typeof parsed.accountType !== "string" && email === null) return out;
  const loggedIn = typeof parsed.accountType === "string" || email !== null || (parsed.account !== null && typeof parsed.account === "object");
  return { loggedIn, email, method: kiroMethodOf(parsed.accountType ?? parsed.account?.accountType) };
}

/// What a profile's `account.json` notes of its Kiro account: whose it is, and how it is signed in (absent in one
/// written before the method was noted, and for a kind of account not offered here).
export function kiroNotedIn(text: string): { email: string | null; method: KiroMethod | null } {
  let noted: Json = null;
  try {
    noted = JSON.parse(text);
  } catch {}
  const email = typeof noted?.email === "string" && noted.email !== "" ? noted.email : null;
  const method = noted?.method === "google" || noted?.method === "github" || noted?.method === "builder-id" ? noted.method : null;
  return { email, method };
}

/// Notes a profile's Kiro account in its home: what is given replaces what was noted, the rest stays.
export async function noteKiroAccount(home: string, account: { email?: string; method?: KiroMethod }): Promise<void> {
  const before = kiroNotedIn(await readFile(kiroAccountFile(home), "utf8").catch(() => ""));
  const email = account.email ?? before.email;
  const method = account.method ?? before.method;
  await mkdir(kiroHome(home), { recursive: true });
  await writeFile(kiroAccountFile(home), `${JSON.stringify({ ...(email !== null ? { email } : {}), ...(method !== null ? { method } : {}) })}\n`);
}

/// How a profile signs in again: as its account was noted, AWS Builder ID where it was not (what `kiro-cli login`
/// chose by itself before the method could be chosen).
export async function kiroMethodNoted(home: string): Promise<KiroMethod> {
  return kiroNotedIn(await readFile(kiroAccountFile(home), "utf8").catch(() => "")).method ?? "builder-id";
}

/// Parses `kiro-cli chat --list-models --format json` (`{ models: [{ model_id, ... }], default_model }`).
export function kiroListedModels(listed: Json): string[] {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() !== "") out.add(value.trim());
  };
  for (const m of Array.isArray(listed?.models) ? listed.models : []) {
    add(m?.model_id ?? m?.modelId ?? m?.id);
  }
  add(listed?.default_model ?? listed?.defaultModel);
  return [...out];
}

/// The models ACP `session/new` or `session/load` reports (`result.models`), current first.
export function kiroCatalog(catalog: Json): string[] {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() !== "") out.add(value.trim());
  };
  add(catalog?.currentModelId);
  for (const m of Array.isArray(catalog?.availableModels) ? catalog.availableModels : []) {
    add(m?.modelId);
  }
  return [...out];
}

/// A turn's token usage from ACP `session/prompt` answer, if reported.
export function turnUsage(answer: Json): { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number } | null {
  const u = answer?.result?.usage;
  if (u === null || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    inputTokens: n(u.inputTokens),
    cacheReadTokens: n(u.cachedReadTokens),
    cacheWriteTokens: n(u.cachedWriteTokens),
    outputTokens: n(u.outputTokens),
  };
}

/// Session-private `KIRO_HOME` folder carrying `steering/stillfail.md` (`inclusion: always`) and linked workspace
/// skills (`skills/`), keeping the station's instructions out of the user's project directory.
export async function kiroSteeringFolder(home: string, key: string, instructions: string, skills?: string): Promise<string> {
  const dir = join(kiroHome(home), "station", createHash("sha256").update(key).digest("hex").slice(0, 16));
  const steering = join(dir, "steering");
  await mkdir(steering, { recursive: true });
  const ruleFile = join(steering, "stillfail.md");
  if (instructions.trim() !== "") {
    await writeFile(ruleFile, `---\ninclusion: always\n---\n${instructions}\n`);
  } else {
    await rm(ruleFile, { force: true });
  }
  if (skills !== undefined && (await access(skills).then(() => true, () => false))) {
    const dest = join(dir, "skills");
    await rm(dest, { recursive: true, force: true });
    try {
      await link(skills, dest, { junction: true, copy: true });
    } catch (e) {
      log.warn("agents::kiro", "the workspace's skills not linked for Kiro", { path: dest, error: (e as Error).message });
    }
  }
  return dir;
}

export type KiroDriverOptions = {
  /// The station's data directory: runners live in <data>/run/runners.
  data: string;
  /// The CLI, by name on the agent's PATH or a path.
  command?: string;
  /// Puts back a Kiro sign-in left set aside by a station that ended mid-sign-in, unless one is under way.
  restoreSignIn?: (home: string) => Promise<void>;
};

export function kiroArgs(): string[] {
  return ["acp", "--trust-all-tools"];
}

export function kiroEnv(options: OpenOptions, steeringHome: string): Record<string, string> {
  const env: Record<string, string> = keepLocal({ ...cleanEnv(SCRUBBED), ...expandRoute(profileEnv(options.profile, "kiro"), options.route) });
  env.KIRO_HOME = steeringHome;
  env.XDG_DATA_HOME ??= kiroData(options.profile.home);
  env.KIRO_DATA_DIR ??= join(env.XDG_DATA_HOME, "kiro-cli");
  env.KIRO_NO_AUTO_UPDATE = "1";
  env.KIRO_DISABLE_TELEMETRY = "1";
  env.STILLFAIL_PEER_HTTP = peerHttpBase(options.mcpUrl);
  return env;
}

export class KiroDriver extends AcpDriver<KiroSession> {
  protected readonly keepsTranscript = true;
  private readonly command: string;
  private readonly restoreSignIn?: (home: string) => Promise<void>;

  constructor(options: KiroDriverOptions) {
    super(options.data);
    this.command = options.command ?? "kiro-cli";
    this.restoreSignIn = options.restoreSignIn;
  }

  runtime(): "kiro" {
    return "kiro";
  }

  /// The models a profile's Kiro CLI offers: a probe session opened only to read `session/new` models.
  async models(profile: Profile): Promise<string[]> {
    await mkdir(profile.home, { recursive: true });
    const session = await this.begin(
      { key: `models-${profile.id}-${uuid()}`, profile, cwd: profile.home, instructions: "", mcpToken: "", mcpUrl: "", route: "model-discovery" },
      () => {},
      true,
    );
    try {
      return session.availableModels;
    } finally {
      await session.dispose();
    }
  }

  protected session(options: OpenOptions, events: Events) {
    return new KiroSession(this, events, options);
  }

  protected async starting(options: OpenOptions, probe: boolean): Promise<AcpStart> {
    if (options.resume !== undefined && !SESSION_ID.test(options.resume)) throw new Error("invalid Kiro session id");
    const home = options.profile.home;
    const sessions = join(kiroHome(home), SESSIONS);
    await mkdir(sessions, { recursive: true });
    await mkdir(kiroData(home), { recursive: true });
    if (accessKind(options.profile) === "subscription") await this.restoreSignIn?.(home);
    // Not one the station kept.
    if (options.resume !== undefined && !(await access(join(sessions, `${options.resume}.jsonl`)).then(() => true, () => false))) {
      throw new Error(`no Kiro session ${options.resume}`);
    }
    const steeringHome = probe ? kiroHome(home) : await kiroSteeringFolder(home, options.key, options.instructions, options.skills);
    return { command: this.command, args: kiroArgs(), env: kiroEnv(options, steeringHome) };
  }

  protected async ready(session: KiroSession, options: OpenOptions, probe: boolean) {
    if (probe) return;
    const model = options.model ?? profileModel(options.profile);
    if (model !== undefined && model !== session.currentModelId) {
      await session.request(`model:${uuid()}`, "session/set_model", { sessionId: session.id(), modelId: model });
      session.currentModelId = model;
      session.model = model;
    }
    if (options.effort !== undefined && session.thoughtLevels.includes(options.effort)) {
      await session.request(`config:${uuid()}`, "session/set_config_option", { sessionId: session.id(), configId: "thought_level", value: options.effort });
    }
  }
}

export class KiroSession extends AcpSession {
  /// What `session/new` or `session/load` said it offers.
  availableModels: string[] = [];
  /// The ACP `modelId` currently active in the process.
  currentModelId: string | null = null;
  /// Supported `thought_level` values if `configOptions` advertises them.
  thoughtLevels: string[] = [];
  /// The context its last call had and the model's window, as `usage_update` says them.
  private context = { used: 0, size: 0 };

  constructor(driver: KiroDriver, events: Events, options: OpenOptions) {
    super(driver, events, new KeptTranscript("kiro", join(kiroHome(options.profile.home), SESSIONS)));
    this.model = options.model ?? profileModel(options.profile) ?? null;
  }

  named(id: string) {
    if (!SESSION_ID.test(id)) throw new Error("invalid Kiro session id");
    super.named(id);
  }

  opened(result: Json, resumed = false) {
    super.opened(result, resumed);
    this.availableModels = kiroCatalog(result?.models);
    const current = result?.models?.currentModelId;
    if (typeof current === "string" && current.trim() !== "") {
      this.currentModelId = current.trim();
      if (this.model === null) this.model = this.currentModelId;
    }
    const thought = (Array.isArray(result?.configOptions) ? result.configOptions : []).find((o: Json) => o?.id === "thought_level");
    if (Array.isArray(thought?.options)) {
      this.thoughtLevels = thought.options.map((o: Json) => o?.value).filter((v: unknown): v is string => typeof v === "string" && v !== "");
    }
  }

  protected kept() {
    return {
      availableModels: this.availableModels,
      currentModelId: this.currentModelId,
      thoughtLevels: this.thoughtLevels,
      context: this.context,
    };
  }

  protected taken(snapshot: Json) {
    this.availableModels = Array.isArray(snapshot.availableModels) ? snapshot.availableModels.filter((v: unknown): v is string => typeof v === "string") : [];
    this.currentModelId = typeof snapshot.currentModelId === "string" ? snapshot.currentModelId : null;
    this.thoughtLevels = Array.isArray(snapshot.thoughtLevels) ? snapshot.thoughtLevels.filter((v: unknown): v is string => typeof v === "string") : [];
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
    const usage = turnUsage(answer);
    if (usage !== null) {
      this.transcript?.keep(this.sessionId, {
        type: "usage",
        run: id.slice(id.indexOf(":") + 1),
        model: this.model,
        usage,
        calls: 1,
        context: this.context.used,
        window: this.context.size,
      });
    }
  }

  /// Between turns, another model (and optional `thought_level`) is set in the running process, read from its next turn on.
  retune(options: OpenOptions) {
    if (this.turn.closed || this.turn.busy || this.sessionId === "") return false;
    const model = options.model ?? profileModel(options.profile);
    if (model === undefined) return false;
    if (this.availableModels.length > 0 && !this.availableModels.includes(model)) return false;
    if (model !== this.currentModelId) {
      this.send("session/set_model", { sessionId: this.sessionId, modelId: model });
      this.currentModelId = model;
    }
    if (options.effort !== undefined && this.thoughtLevels.includes(options.effort)) {
      this.send("session/set_config_option", { sessionId: this.sessionId, configId: "thought_level", value: options.effort });
    }
    this.model = model;
    return true;
  }
}

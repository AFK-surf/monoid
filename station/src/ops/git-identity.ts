// Per-member Git commit identity and isolated GitHub CLI credentials on a shared station:
// each workspace member (identified by email) can bind their Git author name/email and sign in to `gh`
// inside their own `<data>/gh-users/<hash>` directory (`GH_CONFIG_DIR`), instead of sharing the station's
// machine-wide ~/.gitconfig and ~/.config/gh.
//
// Injection is strictly per-process (via `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` and
// `GH_CONFIG_DIR`, or Codex's `shell_environment_policy.set.*` for shared app-server processes), so concurrent
// sessions of different members never overwrite each other's config or credentials.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { startCommand } from "../ops/processes.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { startEnv } from "./agent-env.ts";
import { wall } from "./fibers.ts";
import { log } from "./log.ts";

const IDENTITIES_FILE = "git-identities.json";
const GH_USERS_DIR = "gh-users";
const DEFAULT_HOST = "github.com";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;
const MAX_FIELD = 256;
const PROBE_TIMEOUT_MS = 15_000;

export type MemberGitIdentity = {
  /// Member's still.fail email (normalized lowercase).
  email: string;
  /// Git `user.name` used for commits in this member's sessions.
  gitName: string;
  /// Git `user.email` used for commits in this member's sessions.
  gitEmail: string;
  /// GitHub login (e.g. `octocat`), populated from `gh api user` or configured explicitly.
  githubLogin?: string;
  /// GitHub host (defaults to `github.com`).
  githubHost?: string;
  updatedAt: number;
};

export type SessionGitIdentity = {
  /// Normalized member email.
  member: string;
  gitName?: string;
  gitEmail?: string;
  /// Absolute path to this member's isolated `GH_CONFIG_DIR` when signed in on this station.
  ghConfigDir?: string;
  /// GitHub host associated with this member's `gh` login (defaults to `github.com`).
  githubHost: string;
  githubLogin?: string;
  /// Stable digest of the effective identity/credential state; changes trigger session env refresh.
  fingerprint: string;
};

export type MemberGitStatus = {
  email: string;
  gitName: string | null;
  gitEmail: string | null;
  githubLogin: string | null;
  githubHost: string;
  ghConfigDir: string;
  ghSignedIn: boolean;
  updatedAt: number | null;
};

export type GitIdentityInput = {
  email: string;
  gitName?: string | null;
  gitEmail?: string | null;
  githubLogin?: string | null;
  githubHost?: string | null;
};

export type GhProbeResult = {
  githubLogin: string;
  githubHost: string;
  gitName: string;
  gitEmail: string;
};

export type GhCommandRunner = (args: string[], env: Record<string, string>) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/// Normalizes a member's email; returns null for non-email identifiers (e.g. `"local"` or `"slack:..."`).
export function normalizeMemberEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "" || trimmed.length > MAX_FIELD || !EMAIL_RE.test(trimmed)) return null;
  return trimmed;
}

/// Validates and normalizes a GitHub hostname; defaults to `"github.com"` when omitted.
export function normalizeGithubHost(raw: string | null | undefined): string {
  if (raw === undefined || raw === null || raw.trim() === "") return DEFAULT_HOST;
  const host = raw.trim().toLowerCase();
  if (!HOST_RE.test(host)) throw new Error(`invalid GitHub host: ${raw}`);
  return host;
}

function checkLine(label: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${label} cannot be empty`);
  if (trimmed.length > MAX_FIELD || /[\0\r\n]/.test(trimmed)) throw new Error(`${label} must be a single line of at most ${MAX_FIELD} characters`);
  return trimmed;
}

/// Resolves a session's `createdBy` to a member email, using optional Slack-identity reverse lookup.
export function resolveMemberEmail(
  createdBy: string | null | undefined,
  lookupSlackViewer?: (slackUser: string) => string | null,
): string | null {
  const direct = normalizeMemberEmail(createdBy);
  if (direct !== null) return direct;
  if (typeof createdBy !== "string" || !lookupSlackViewer) return null;
  const trimmed = createdBy.trim();
  if (trimmed === "") return null;
  // Slack sessions store `slack:<connectId>:<userId>` while `identities.slack_user` stores either `<userId>` or the full key.
  const exact = normalizeMemberEmail(lookupSlackViewer(trimmed));
  if (exact !== null) return exact;
  if (trimmed.startsWith("slack:")) {
    const parts = trimmed.split(":");
    const userId = parts.at(-1);
    if (userId) return normalizeMemberEmail(lookupSlackViewer(userId));
  }
  return null;
}

/// Deterministic, filesystem-safe `GH_CONFIG_DIR` for a workspace member on this station.
export function memberGhDir(dataDir: string, email: string): string {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) throw new Error(`invalid member email: ${email}`);
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return join(dataDir, GH_USERS_DIR, hash);
}

/// Ensures the member's `GH_CONFIG_DIR` exists with owner-only permissions (0700).
export async function ensureMemberGhDir(dataDir: string, email: string): Promise<string> {
  const dir = memberGhDir(dataDir, email);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/// Fast check (no subprocess) of whether the member has a `gh` hosts.yml file on this station,
/// returning its mtime/size stamp (or null if absent/empty).
async function memberGhHostsStamp(dataDir: string, email: string): Promise<string | null> {
  try {
    const file = join(memberGhDir(dataDir, email), "hosts.yml");
    const st = await stat(file);
    if (!st.isFile() || st.size === 0) return null;
    // Empty YAML (`{}\n`) means logged out.
    const content = (await readFile(file, "utf8")).trim();
    if (content === "" || content === "{}") return null;
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return null;
  }
}

/// Whether the member has a non-empty `gh` login saved in their isolated `GH_CONFIG_DIR`.
export async function hasMemberGhLogin(dataDir: string, email: string): Promise<boolean> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) return false;
  return (await memberGhHostsStamp(dataDir, normalized)) !== null;
}

/// Path of the station's member Git identity store.
export function gitIdentitiesFile(dataDir: string): string {
  return join(dataDir, IDENTITIES_FILE);
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${wall.now()}.tmp`;
  await writeFile(tmp, content, { mode: 0o600 });
  await rename(tmp, file);
}

/// Reads all stored member Git identities on this station.
export async function readGitIdentities(dataDir: string): Promise<Record<string, MemberGitIdentity>> {
  const file = gitIdentitiesFile(dataDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    log.warn("git_identity", "could not read git-identities.json", { error: (error as Error).message });
    return {};
  }
  try {
    const raw = JSON.parse(text);
    const source = isRecord(raw) && isRecord(raw.members) ? raw.members : isRecord(raw) ? raw : {};
    const out: Record<string, MemberGitIdentity> = {};
    for (const [key, value] of Object.entries(source)) {
      if (!isRecord(value)) continue;
      const email = normalizeMemberEmail(typeof value.email === "string" ? value.email : key);
      if (email === null) continue;
      const gitName = typeof value.gitName === "string" ? value.gitName.trim() : "";
      const gitEmail = typeof value.gitEmail === "string" ? value.gitEmail.trim() : "";
      if (gitName === "" && gitEmail === "" && typeof value.githubLogin !== "string") continue;
      let githubHost: string | undefined;
      if (typeof value.githubHost === "string" && value.githubHost.trim() !== "") {
        try {
          githubHost = normalizeGithubHost(value.githubHost);
        } catch {}
      }
      out[email] = {
        email,
        gitName,
        gitEmail,
        ...(typeof value.githubLogin === "string" && value.githubLogin.trim() !== "" ? { githubLogin: value.githubLogin.trim() } : {}),
        ...(githubHost && githubHost !== DEFAULT_HOST ? { githubHost } : {}),
        updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      };
    }
    return out;
  } catch (error) {
    log.warn("git_identity", "could not read git-identities.json", { error: (error as Error).message });
    return {};
  }
}

async function saveGitIdentities(dataDir: string, members: Record<string, MemberGitIdentity>): Promise<void> {
  const sorted = Object.fromEntries(Object.entries(members).sort(([a], [b]) => a.localeCompare(b)));
  await writeAtomic(gitIdentitiesFile(dataDir), `${JSON.stringify({ version: 1, members: sorted }, null, 2)}\n`);
}

/// Reads a single member's stored Git identity, or null if none is configured.
export async function getGitIdentity(dataDir: string, email: string): Promise<MemberGitIdentity | null> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) return null;
  return (await readGitIdentities(dataDir))[normalized] ?? null;
}

/// Lists all members who have either a stored Git identity or an isolated `gh` login on this station.
export async function listGitIdentities(dataDir: string): Promise<MemberGitStatus[]> {
  const stored = await readGitIdentities(dataDir);
  const sorted = Object.values(stored).sort((a, b) => a.email.localeCompare(b.email));
  return Promise.all(sorted.map((entry) => memberGitStatus(dataDir, entry.email, entry)));
}

/// Status summary for a single member on this station (never exposes tokens).
export async function memberGitStatus(dataDir: string, email: string, existing?: MemberGitIdentity | null): Promise<MemberGitStatus> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) throw new Error(`invalid member email: ${email}`);
  const entry = existing !== undefined ? existing : await getGitIdentity(dataDir, normalized);
  return {
    email: normalized,
    gitName: entry?.gitName ? entry.gitName : null,
    gitEmail: entry?.gitEmail ? entry.gitEmail : null,
    githubLogin: entry?.githubLogin ?? null,
    githubHost: entry?.githubHost ?? DEFAULT_HOST,
    ghConfigDir: memberGhDir(dataDir, normalized),
    ghSignedIn: await hasMemberGhLogin(dataDir, normalized),
    updatedAt: entry?.updatedAt ?? null,
  };
}

/// Creates or updates a member's Git identity on this station.
export async function setGitIdentity(dataDir: string, input: GitIdentityInput, now = wall.now()): Promise<MemberGitIdentity> {
  const email = normalizeMemberEmail(input.email);
  if (email === null) throw new Error(`invalid member email: ${input.email}`);
  const all = await readGitIdentities(dataDir);
  const prev = all[email];
  const gitName = input.gitName === undefined ? (prev?.gitName ?? "") : input.gitName === null ? "" : checkLine("gitName", input.gitName);
  const gitEmail = input.gitEmail === undefined ? (prev?.gitEmail ?? "") : input.gitEmail === null ? "" : checkLine("gitEmail", input.gitEmail);
  if (gitEmail !== "" && !EMAIL_RE.test(gitEmail)) throw new Error(`invalid gitEmail: ${gitEmail}`);
  const githubLogin =
    input.githubLogin === undefined
      ? prev?.githubLogin
      : input.githubLogin === null || input.githubLogin.trim() === ""
        ? undefined
        : checkLine("githubLogin", input.githubLogin);
  const githubHost =
    input.githubHost === undefined
      ? prev?.githubHost
      : input.githubHost === null || input.githubHost.trim() === ""
        ? undefined
        : normalizeGithubHost(input.githubHost);
  if (gitName === "" && gitEmail === "" && githubLogin === undefined) {
    throw new Error("provide at least gitName, gitEmail, or githubLogin");
  }
  const next: MemberGitIdentity = {
    email,
    gitName,
    gitEmail,
    ...(githubLogin !== undefined ? { githubLogin } : {}),
    ...(githubHost !== undefined && githubHost !== DEFAULT_HOST ? { githubHost } : {}),
    updatedAt: now,
  };
  all[email] = next;
  await saveGitIdentities(dataDir, all);
  return next;
}

/// Removes a member's Git identity binding, optionally also deleting their isolated `GH_CONFIG_DIR`.
export async function deleteGitIdentity(dataDir: string, email: string, options: { logout?: boolean } = {}): Promise<boolean> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) throw new Error(`invalid member email: ${email}`);
  const all = await readGitIdentities(dataDir);
  let changed = false;
  if (normalized in all) {
    delete all[normalized];
    await saveGitIdentities(dataDir, all);
    changed = true;
  }
  if (options.logout) {
    const dir = memberGhDir(dataDir, normalized);
    const exists = await stat(dir).then(() => true, () => false);
    if (exists) {
      await rm(dir, { recursive: true, force: true });
      changed = true;
    }
  }
  return changed;
}

/// Resolves the effective per-session Git identity and `GH_CONFIG_DIR` for a member email on this station.
/// Returns null when the member has neither a saved identity nor an isolated `gh` login (preserving
/// existing single-user machine behavior).
export async function resolveSessionGitIdentity(dataDir: string, memberEmail: string | null | undefined): Promise<SessionGitIdentity | null> {
  const member = normalizeMemberEmail(memberEmail);
  if (member === null) return null;
  const [entry, ghStamp] = await Promise.all([getGitIdentity(dataDir, member), memberGhHostsStamp(dataDir, member)]);
  if (entry === null && ghStamp === null) return null;
  const githubHost = entry?.githubHost ?? DEFAULT_HOST;
  const ghConfigDir = ghStamp !== null ? memberGhDir(dataDir, member) : undefined;
  const gitName = entry?.gitName ? entry.gitName : undefined;
  const gitEmail = entry?.gitEmail ? entry.gitEmail : undefined;
  const githubLogin = entry?.githubLogin;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([member, gitName ?? "", gitEmail ?? "", ghConfigDir ?? "", ghStamp ?? "", githubHost, githubLogin ?? ""]))
    .digest("hex")
    .slice(0, 16);
  return {
    member,
    ...(gitName !== undefined ? { gitName } : {}),
    ...(gitEmail !== undefined ? { gitEmail } : {}),
    ...(ghConfigDir !== undefined ? { ghConfigDir } : {}),
    githubHost,
    ...(githubLogin !== undefined ? { githubLogin } : {}),
    fingerprint,
  };
}

/// Appends `[key, value]` entries to `env` via `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*`,
/// preserving any existing `GIT_CONFIG_*` entries already present.
export function appendGitConfig(env: Record<string, string>, entries: ReadonlyArray<readonly [string, string]>): void {
  if (entries.length === 0) return;
  const raw = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  let n = Number.isFinite(raw) && raw > 0 ? raw : 0;
  for (const [key, value] of entries) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  env.GIT_CONFIG_COUNT = String(n);
}

/// Builds the Git config pairs to inject for a resolved member identity.
function gitConfigEntries(identity: SessionGitIdentity): [string, string][] {
  const entries: [string, string][] = [];
  if (identity.gitName) entries.push(["user.name", identity.gitName]);
  if (identity.gitEmail) entries.push(["user.email", identity.gitEmail]);
  if (identity.ghConfigDir) {
    const host = identity.githubHost || DEFAULT_HOST;
    // Clear any system/global helper for this host (e.g. osxkeychain or another user's helper), then use `gh`
    // which reads this process's `GH_CONFIG_DIR`.
    entries.push([`credential.https://${host}.helper`, ""]);
    entries.push([`credential.https://${host}.helper`, "!gh auth git-credential"]);
    if (host === DEFAULT_HOST) {
      entries.push(["credential.https://gist.github.com.helper", ""]);
      entries.push(["credential.https://gist.github.com.helper", "!gh auth git-credential"]);
    }
  }
  return entries;
}

const AUTHOR_ENV_VARS = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;
const GH_TOKEN_ENV_VARS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;
const GH_ENTERPRISE_TOKEN_ENV_VARS = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

/// Applies a resolved member Git identity onto a child process environment map in place (and returns it).
/// Does not touch `~/.gitconfig` or `~/.config/gh`.
export function applyGitIdentityEnv<T extends Record<string, string | undefined>>(env: T, identity: SessionGitIdentity | null | undefined): T {
  if (!identity) return env;
  const target = env as Record<string, string | undefined>;
  target.STILLFAIL_GIT_MEMBER = identity.member;
  target.STILLFAIL_GITHUB_HOST = identity.githubHost;
  if (identity.gitName || identity.gitEmail) {
    for (const k of AUTHOR_ENV_VARS) delete target[k];
  }
  if (identity.ghConfigDir) {
    for (const k of GH_TOKEN_ENV_VARS) delete target[k];
    if (identity.githubHost !== DEFAULT_HOST) {
      for (const k of GH_ENTERPRISE_TOKEN_ENV_VARS) delete target[k];
    }
    target.GH_CONFIG_DIR = identity.ghConfigDir;
  }
  const entries = gitConfigEntries(identity);
  if (entries.length > 0) {
    const raw = Number.parseInt(target.GIT_CONFIG_COUNT ?? "", 10);
    let n = Number.isFinite(raw) && raw > 0 ? raw : 0;
    for (const [key, value] of entries) {
      target[`GIT_CONFIG_KEY_${n}`] = key;
      target[`GIT_CONFIG_VALUE_${n}`] = value;
      n++;
    }
    target.GIT_CONFIG_COUNT = String(n);
  }
  return env;
}

/// Computes Codex `thread/start` & `thread/resume` `shell_environment_policy.set.*` config entries for a
/// shared `codex app-server`, isolating each thread's member Git identity and `GH_CONFIG_DIR`.
export function codexGitIdentityConfig(
  identity: SessionGitIdentity | null | undefined,
  baseEnv: Record<string, string | undefined> = {},
): Record<string, string> {
  if (!identity) return {};
  const set: Record<string, string> = {
    STILLFAIL_GIT_MEMBER: identity.member,
    STILLFAIL_GITHUB_HOST: identity.githubHost,
  };
  // If the shared app-server inherited global author/committer vars, override them directly for this thread
  // (never set them to empty string, which makes git abort).
  if (identity.gitName) {
    if (baseEnv.GIT_AUTHOR_NAME !== undefined) set.GIT_AUTHOR_NAME = identity.gitName;
    if (baseEnv.GIT_COMMITTER_NAME !== undefined) set.GIT_COMMITTER_NAME = identity.gitName;
  }
  if (identity.gitEmail) {
    if (baseEnv.GIT_AUTHOR_EMAIL !== undefined) set.GIT_AUTHOR_EMAIL = identity.gitEmail;
    if (baseEnv.GIT_COMMITTER_EMAIL !== undefined) set.GIT_COMMITTER_EMAIL = identity.gitEmail;
  }
  if (identity.ghConfigDir) {
    set.GH_CONFIG_DIR = identity.ghConfigDir;
    // Empty GH_TOKEN is ignored by `gh`, letting GH_CONFIG_DIR take effect even if the shared host had GH_TOKEN set.
    for (const k of GH_TOKEN_ENV_VARS) {
      if (baseEnv[k] !== undefined) set[k] = "";
    }
    if (identity.githubHost !== DEFAULT_HOST) {
      for (const k of GH_ENTERPRISE_TOKEN_ENV_VARS) {
        if (baseEnv[k] !== undefined) set[k] = "";
      }
    }
  }
  const entries = gitConfigEntries(identity);
  if (entries.length > 0) {
    const raw = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "", 10);
    let n = Number.isFinite(raw) && raw > 0 ? raw : 0;
    for (const [key, value] of entries) {
      set[`GIT_CONFIG_KEY_${n}`] = key;
      set[`GIT_CONFIG_VALUE_${n}`] = value;
      n++;
    }
    set.GIT_CONFIG_COUNT = String(n);
  }
  return Object.fromEntries(Object.entries(set).map(([k, v]) => [`shell_environment_policy.set.${k}`, v]));
}

/// Default runner for `gh` commands in `probeMemberGh`.
async function defaultGhRunner(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const resolved = await withShellCommand("gh", env);
  return new Promise((resolve, reject) => {
    const child = startCommand("gh", args, { env: resolved, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const stop = wall.after(PROBE_TIMEOUT_MS, () => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("gh command timed out"));
    });
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      stop();
      reject(err);
    });
    child.on("close", (code) => {
      stop();
      resolve({ code, stdout, stderr });
    });
  });
}

/// Extracts `--hostname` / `-h` from a `gh` command's words, defaulting to `"github.com"`.
export function githubHostFromCommand(words: string[]): string {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if ((w === "-h" || w === "--hostname") && i + 1 < words.length) {
      try {
        return normalizeGithubHost(words[i + 1]);
      } catch {
        return DEFAULT_HOST;
      }
    }
    const eq = /^--hostname=(.+)$/.exec(w);
    if (eq?.[1]) {
      try {
        return normalizeGithubHost(eq[1]);
      } catch {
        return DEFAULT_HOST;
      }
    }
  }
  return DEFAULT_HOST;
}

/// Queries `gh api user` inside the member's isolated `GH_CONFIG_DIR` to discover login, display name, and commit email.
export async function probeMemberGh(
  dataDir: string,
  email: string,
  host = DEFAULT_HOST,
  baseEnv?: Record<string, string>,
  runner: GhCommandRunner = defaultGhRunner,
): Promise<GhProbeResult> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) throw new Error(`invalid member email: ${email}`);
  const ghHost = normalizeGithubHost(host);
  const ghDir = memberGhDir(dataDir, normalized);
  if (!(await hasMemberGhLogin(dataDir, normalized))) {
    throw new Error(`no GitHub CLI login found for ${normalized} on this station`);
  }
  const env: Record<string, string> = { ...(baseEnv ?? startEnv()) };
  for (const k of [...GH_TOKEN_ENV_VARS, ...GH_ENTERPRISE_TOKEN_ENV_VARS]) delete env[k];
  env.GH_CONFIG_DIR = ghDir;
  env.GH_PROMPT_DISABLED = "1";
  const res = await runner(["api", "user", "--hostname", ghHost], env);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    throw new Error(`gh api user failed for ${normalized}: ${detail}`);
  }
  let user: Record<string, unknown>;
  try {
    const parsed = JSON.parse(res.stdout);
    if (!isRecord(parsed)) throw new Error("unexpected JSON");
    user = parsed;
  } catch (error) {
    throw new Error(`could not parse gh api user output: ${(error as Error).message}`);
  }
  const login = typeof user.login === "string" ? user.login.trim() : "";
  if (login === "") throw new Error("gh api user returned no login");
  const name = typeof user.name === "string" && user.name.trim() !== "" ? user.name.trim() : login;
  const apiEmail = typeof user.email === "string" && EMAIL_RE.test(user.email.trim()) ? user.email.trim() : "";
  const id = typeof user.id === "number" && Number.isFinite(user.id) ? Math.trunc(user.id) : null;
  const noreplyDomain = ghHost === DEFAULT_HOST ? "users.noreply.github.com" : `users.noreply.${ghHost}`;
  const gitEmail = apiEmail || (id !== null ? `${id}+${login}@${noreplyDomain}` : `${login}@${noreplyDomain}`);
  return { githubLogin: login, githubHost: ghHost, gitName: name, gitEmail };
}

/// Probes the member's isolated `gh` login and saves/merges their Git identity.
/// When `overwrite` is false (default), an already-configured `gitName`/`gitEmail` is preserved while
/// `githubLogin`/`githubHost` are updated.
export async function syncMemberGitIdentity(
  dataDir: string,
  email: string,
  options: { host?: string; overwrite?: boolean; baseEnv?: Record<string, string>; runner?: GhCommandRunner; now?: number } = {},
): Promise<MemberGitIdentity> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) throw new Error(`invalid member email: ${email}`);
  const probed = await probeMemberGh(dataDir, normalized, options.host ?? DEFAULT_HOST, options.baseEnv, options.runner);
  const existing = await getGitIdentity(dataDir, normalized);
  const overwrite = options.overwrite === true;
  return await setGitIdentity(
    dataDir,
    {
      email: normalized,
      gitName: !overwrite && existing?.gitName ? existing.gitName : probed.gitName,
      gitEmail: !overwrite && existing?.gitEmail ? existing.gitEmail : probed.gitEmail,
      githubLogin: probed.githubLogin,
      githubHost: probed.githubHost,
    },
    options.now,
  );
}

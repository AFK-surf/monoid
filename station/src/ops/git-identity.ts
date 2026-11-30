// Per-member Git commit identity on a shared station: each workspace member (identified by email) can set
// their Git commit `user.name` and `user.email`, stored in `<data>/git-identities.json` and injected strictly
// per-process via `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` (or Codex's
// `shell_environment_policy.set.*` for shared app-server processes), without modifying `~/.gitconfig`.
//
// Authentication stays station-wide (a dedicated bot/machine GitHub account signed in once on the station),
// because agents on a station share one OS user.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { wall } from "./fibers.ts";
import { log } from "./log.ts";

const IDENTITIES_FILE = "git-identities.json";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FIELD = 256;

export type MemberGitIdentity = {
  /// Member's still.fail email (normalized lowercase).
  email: string;
  /// Git `user.name` used for commits in this member's sessions.
  gitName: string;
  /// Git `user.email` used for commits in this member's sessions.
  gitEmail: string;
  updatedAt: number;
};

export type SessionGitIdentity = {
  /// Normalized member email.
  member: string;
  gitName?: string;
  gitEmail?: string;
  /// Stable digest of the effective commit identity; changes trigger session env refresh.
  fingerprint: string;
};

export type MemberGitStatus = {
  email: string;
  gitName: string | null;
  gitEmail: string | null;
  updatedAt: number | null;
};

export type GitIdentityInput = {
  email: string;
  gitName?: string | null;
  gitEmail?: string | null;
};

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/// Normalizes a member's email; returns null for non-email identifiers (e.g. `"local"` or `"slack:..."`).
export function normalizeMemberEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "" || trimmed.length > MAX_FIELD || !EMAIL_RE.test(trimmed)) return null;
  return trimmed;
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
      if (gitName === "" && gitEmail === "") continue;
      out[email] = {
        email,
        gitName,
        gitEmail,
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

/// Lists all members who have a stored Git commit identity on this station.
export async function listGitIdentities(dataDir: string): Promise<MemberGitStatus[]> {
  const stored = await readGitIdentities(dataDir);
  return Object.values(stored)
    .sort((a, b) => a.email.localeCompare(b.email))
    .map((entry) => toStatus(entry.email, entry));
}

function toStatus(email: string, entry: MemberGitIdentity | null): MemberGitStatus {
  return {
    email,
    gitName: entry?.gitName ? entry.gitName : null,
    gitEmail: entry?.gitEmail ? entry.gitEmail : null,
    updatedAt: entry?.updatedAt ?? null,
  };
}

/// Status summary for a single member on this station.
export async function memberGitStatus(dataDir: string, email: string, existing?: MemberGitIdentity | null): Promise<MemberGitStatus> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) throw new Error(`invalid member email: ${email}`);
  const entry = existing !== undefined ? existing : await getGitIdentity(dataDir, normalized);
  return toStatus(normalized, entry);
}

/// Creates or updates a member's Git commit identity on this station.
export async function setGitIdentity(dataDir: string, input: GitIdentityInput, now = wall.now()): Promise<MemberGitIdentity> {
  const email = normalizeMemberEmail(input.email);
  if (email === null) throw new Error(`invalid member email: ${input.email}`);
  const all = await readGitIdentities(dataDir);
  const prev = all[email];
  const gitName = input.gitName === undefined ? (prev?.gitName ?? "") : input.gitName === null ? "" : checkLine("gitName", input.gitName);
  const gitEmail = input.gitEmail === undefined ? (prev?.gitEmail ?? "") : input.gitEmail === null ? "" : checkLine("gitEmail", input.gitEmail);
  if (gitEmail !== "" && !EMAIL_RE.test(gitEmail)) throw new Error(`invalid gitEmail: ${gitEmail}`);
  if (gitName === "" && gitEmail === "") {
    throw new Error("provide at least gitName or gitEmail");
  }
  const next: MemberGitIdentity = {
    email,
    gitName,
    gitEmail,
    updatedAt: now,
  };
  all[email] = next;
  await saveGitIdentities(dataDir, all);
  return next;
}

/// Removes a member's Git commit identity binding.
export async function deleteGitIdentity(dataDir: string, email: string): Promise<boolean> {
  const normalized = normalizeMemberEmail(email);
  if (normalized === null) throw new Error(`invalid member email: ${email}`);
  const all = await readGitIdentities(dataDir);
  if (!(normalized in all)) return false;
  delete all[normalized];
  await saveGitIdentities(dataDir, all);
  return true;
}

/// Resolves the effective per-session Git commit identity for a member email on this station.
/// Returns null when the member has no saved identity (preserving station default git config).
export async function resolveSessionGitIdentity(dataDir: string, memberEmail: string | null | undefined): Promise<SessionGitIdentity | null> {
  const member = normalizeMemberEmail(memberEmail);
  if (member === null) return null;
  const entry = await getGitIdentity(dataDir, member);
  if (entry === null) return null;
  const gitName = entry.gitName ? entry.gitName : undefined;
  const gitEmail = entry.gitEmail ? entry.gitEmail : undefined;
  if (gitName === undefined && gitEmail === undefined) return null;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([member, gitName ?? "", gitEmail ?? ""]))
    .digest("hex")
    .slice(0, 16);
  return {
    member,
    ...(gitName !== undefined ? { gitName } : {}),
    ...(gitEmail !== undefined ? { gitEmail } : {}),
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

/// Builds the Git config pairs to inject for a resolved member commit identity.
function gitConfigEntries(identity: SessionGitIdentity): [string, string][] {
  const entries: [string, string][] = [];
  if (identity.gitName) entries.push(["user.name", identity.gitName]);
  if (identity.gitEmail) entries.push(["user.email", identity.gitEmail]);
  return entries;
}

const AUTHOR_ENV_VARS = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;

/// Applies a resolved member Git commit identity onto a child process environment map in place (and returns it).
/// Does not touch `~/.gitconfig`.
export function applyGitIdentityEnv<T extends Record<string, string | undefined>>(env: T, identity: SessionGitIdentity | null | undefined): T {
  if (!identity) return env;
  const entries = gitConfigEntries(identity);
  if (entries.length === 0) return env;
  const target = env as Record<string, string | undefined>;
  target.STILLFAIL_GIT_MEMBER = identity.member;
  for (const k of AUTHOR_ENV_VARS) delete target[k];
  const raw = Number.parseInt(target.GIT_CONFIG_COUNT ?? "", 10);
  let n = Number.isFinite(raw) && raw > 0 ? raw : 0;
  for (const [key, value] of entries) {
    target[`GIT_CONFIG_KEY_${n}`] = key;
    target[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  target.GIT_CONFIG_COUNT = String(n);
  return env;
}

/// Computes Codex `thread/start` & `thread/resume` `shell_environment_policy.set.*` config entries for a
/// shared `codex app-server`, isolating each thread's member Git commit identity.
export function codexGitIdentityConfig(
  identity: SessionGitIdentity | null | undefined,
  baseEnv: Record<string, string | undefined> = {},
): Record<string, string> {
  if (!identity) return {};
  const entries = gitConfigEntries(identity);
  if (entries.length === 0) return {};
  const set: Record<string, string> = {
    STILLFAIL_GIT_MEMBER: identity.member,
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
  const raw = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "", 10);
  let n = Number.isFinite(raw) && raw > 0 ? raw : 0;
  for (const [key, value] of entries) {
    set[`GIT_CONFIG_KEY_${n}`] = key;
    set[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  set.GIT_CONFIG_COUNT = String(n);
  return Object.fromEntries(Object.entries(set).map(([k, v]) => [`shell_environment_policy.set.${k}`, v]));
}

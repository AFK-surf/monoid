import { RIGS_PER_WORKSPACE, STATIONS_PER_WORKSPACE } from "../../../client/limits.ts";
import type { EnvBase } from "../env";
import type { MemberGiven, MemberWant } from "../membership";
import type { Lang } from "../i18n.ts";
import { isIconUrl } from "../icons";
import type { Shows } from "../noticeText";
import { parseRelays } from "../relays";
import { CLIENT_FEATURE_KEYS, ORG_MANAGED_FEATURES, type AccountEvent, type ClientFeatureKey, type ClientFeatureRule, type OrgAuditEvent, type RigView, type Role, type ViewTold, type WorkspaceUiConfig, type WorkspaceUiPolicy, type WorkspaceView } from "../types";

export type { Role };

export const ROLES: readonly Role[] = ["owner", "admin", "member"];
export const MANAGERS: readonly Role[] = ["owner", "admin"];

export const INVITATION_TTL_SEC = 7 * 24 * 60 * 60;
/** How often one email is told by mail that it was added to one workspace, at most (`#toMail`). */
export const ADDED_MAIL_EVERY_SEC = 24 * 60 * 60;
/** Who `addMembers` tells by mail, by whom and to which workspace (api.ts sends them, mail.ts `sendAdded`). */
export type AddedMail = { to: { email: string; joined: boolean }[]; inviter: string; workspace: string };
export const ENROLLMENT_TTL_SEC = 60 * 60;
/** How long a device's request to be confirmed into the lock waits before it is dropped (one long gone, a browser profile thrown away). */
export const LOCK_REQUEST_TTL_SEC = 7 * 24 * 60 * 60;
export const LIMITS = { openInvitations: 50, pushPerUser: 32 };
/**
 * What an account may create, and how many people, full stations and rigs each workspace it created may hold (its
 * creator among the people). A code or the admin's say makes an account standard (#standard); one let into the test
 * channel (`users.beta`) is on the test channel's, above it (those who try it give the most); the admin's own go up
 * to the old bounds. Each plan holds at least the one before it in every bound (test/plans.test.ts). A lower cap never
 * removes what a workspace already holds: it only refuses what would be added. These numbers are written here alone:
 * clients show what the cloud says.
 */
export const PLANS = {
  free: { workspaces: 2, members: 2, stations: 3, rigs: 3 },
  standard: { workspaces: 5, members: 5, stations: 10, rigs: 10 },
  beta: { workspaces: 10, members: 20, stations: 60, rigs: 60 },
  admin: { workspaces: 32, members: 200, stations: STATIONS_PER_WORKSPACE, rigs: RIGS_PER_WORKSPACE },
} as const;
export type Plan = keyof typeof PLANS;
/** What an account may create and each workspace it created may hold. */
export type AccountCaps = { plan: Plan; workspaces: number; members: number; stations: number; rigs: number };
/** What a workspace may hold: its own limits (`custom`), or its creator's. */
export type WorkspaceCaps = { plan: Plan | "custom"; members: number; stations: number; rigs: number };

/** The events socket's subprotocols (api.ts socketToken). */
export const EVENTS_PROTOCOLS = ["stillfail-events"] as const;
/** How long a revocation is kept and told: a day more than a credential lasts (grants.ts). */
export const REVOCATION_DAYS = 31;

/** How often a station sends "ping" on its presence socket (the runtime answers "pong" without waking this object). */
export const PING_SEC = 30;
/** A station socket unanswered this long is taken for dead. */
export const SILENT_MS = 3 * PING_SEC * 1000;
/** Close codes a station acts on. */
export const CLOSE = { replaced: 4000, removed: 4004, silent: 4008 } as const;

export const LIST: AccountEvent = { type: "workspaces" };
/** The picture an account is shown with, of its row in users: the one it put up for itself (setOwnPicture), else its sign-in's. */
export const SHOWN_PICTURE = "COALESCE(own_picture, picture)";
export type Attachment = { station: string; caps?: string; at: number; gen?: number; dropped?: boolean; member?: MemberGiven; memberWant?: MemberWant } | { sub: string; sid?: string };

/**
 * Where devices' events sockets and stations' presence sockets open, and who says whether a station is enrolled: their
 * own objects (account.ts, station.ts), or, with DIRECTORY_SOCKETS "primary" (env.ts), this one, as before them: the
 * way back while nothing else depends on those objects. Told either way (an account's object keeps whether it is let
 * into the test channel in both). A test sets `where` to move them.
 */
export const sockets = { where: (env: Pick<EnvBase, "DIRECTORY_SOCKETS">): "objects" | "primary" => (env.DIRECTORY_SOCKETS === "primary" ? "primary" : "objects") };

/**
 * What an account's or a station's object is told (#deliver): frames to send on its sockets (events, revocations, what
 * goes to all); `beta`, its account's test channel now; `state`, the station's state changed: `frame`, its state frame
 * as it is as this is sent, null in no workspace now (it lets its socket go). It answers whether it holds a socket
 * (`live`).
 */
export type ScopedFrame = { frame: string; sids: string[] };
export type Delivery = { frames?: string[]; scopedFrames?: ScopedFrame[]; beta?: boolean; state?: true; capsChanged?: true; clearScheduleDueThrough?: number; frame?: string | null; audit?: OrgAuditEvent[]; liveOnly?: boolean };
/** Who an outbox delivers to: an account's object, a station's, or an org's audit log (org-audit.ts, `audit` alone). */
export type OutboxKind = "account" | "station" | "org_audit";
/** The longest wait before a delivery that failed is tried again (from 2 s, doubling). */
export const OUTBOX_MAX_DELAY = 600;

export class DirectoryError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
export const fail = (status: number, code: string): never => {
  throw new DirectoryError(status, code);
};

export type Row = Record<string, SqlStorageValue>;

/** This registration followed the numbered request to stop notifications in this run of the app. */
export type PushOrder = { run: string; off: number };

/** A device to push to, as registered (POST /v1/push). */
export type PushDevice =
  | { kind: "web"; endpoint: string; p256dh: string; auth: string }
  | { kind: "fcm"; token: string; app?: string }
  | { kind: "apns"; token: string; sandbox: boolean; app?: string };
/** Existing registration sharing the same mobile `(token, kind, sandbox)` at target selection time (`pushApps`). */
export type PushAppTarget = { id: string; app?: string };
/**
 * A device registered, with the language its notifications are said in (Chinese for one registered before languages) and
 * the product whose origin it registered on (`Product.id`; none for one registered before that was kept).
 */
export type PushRegistration = PushDevice & { id: string; lang: Lang; shows: Shows | null; sub?: string; sid?: string; product?: string; sameToken?: PushAppTarget[]; sso_required?: true };

export type PersonLockAsk = { sub: string; root?: string; genesis?: string; after: number; named: string | null };

/** What each of the directory's calls serves, grouped by domain; "other" for one not listed. */
export const FAMILIES: Record<string, string> = {
  accountFor: "signin", federatedAccount: "signin", appleAccount: "signin", linkApple: "signin", upsertUser: "signin", joinBySignIn: "signin", openToSignIn: "admin",
  me: "me", invitationsFor: "me", setOwnPicture: "me", userInstanceId: "me", checkDeleteAccount: "me", beginDeleteAccount: "me", renewDeleteAccount: "me", releaseDeleteAccount: "me", deleteAccount: "me", revokeSessions: "me", userClassicChanged: "me",
  afkDeleteTargets: "me", afkCanDelete: "me",
  isBeta: "beta",
  seen: "sockets", closed: "sockets", stationConnected: "sockets", stationState: "sockets", stationScheduleEpoch: "sockets", stationLeft: "sockets", stationSaid: "sockets", stationPersonLockAsks: "sockets", rigRevokeAuthorize: "sockets",
  fetch: "sockets", webSocketMessage: "sockets", webSocketClose: "sockets", webSocketError: "sockets",
  enroll: "stations", isStation: "stations", verifyProvisionKey: "stations", createProvisionedEnrollment: "stations", pushTargets: "stations",
  registerActivity: "push", advanceActivities: "push", dropActivity: "push",
  registerPush: "push", pushLanguage: "push", unregisterPush: "push", dropPush: "push", pushApps: "push",
  tellAll: "broadcast", tellStations: "broadcast", modelsMade: "broadcast", alarm: "broadcast",
};
for (const name of ["workspace", "createWorkspace", "updateWorkspace", "deleteWorkspace", "invite", "previewInvitation", "acceptInvitation", "acceptById", "declineById", "revokeInvitation",
  "setRole", "removeMember", "addMembers", "mailFailed", "removeAdded", "setRelays", "setWay", "manages", "createEnrollment", "createRigEnrollment", "updateStation", "setStationMode", "removeStation", "memberRole", "recordDevice", "credentialDevice", "devices",
  "lock", "appendLock", "clearLock", "requestLock", "lockRequests", "dropLockRequest", "readyLockRequest", "lockRequestNotify", "provisionKeys", "createProvisionKey", "revokeProvisionKey"]) FAMILIES[name] = "workspaces";
/** The tables that are this object's own, not moved into another cloud. */
export const MOVE_SKIPPED = new Set(["outbox", "live", "hits", "told", "push_id_seq"]);
/** Explicit ordered public open-source Directory columns exported and imported by `move.ts`.
 * Excludes derived columns (`users.email_lower`, `workspaces.latest_seen`) recomputed after import. */
export const MOVE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  users: ["sub", "email", "name", "picture", "created_at", "last_seen", "admitted", "beta", "deleting_at", "deleting_token", "deleting_lease_at", "instance_id", "blocked", "own_picture", "classic", "classic_rev"],
  workspaces: ["id", "name", "created_by", "created_at", "relays", "ways_off", "ways_at", "ways_station", "sign_in_joins", "emoji", "icon", "max_members", "max_stations", "ui_config"],
  members: ["workspace", "sub", "role", "added_at"],
  invitations: ["id", "workspace", "token_hash", "role", "email", "created_by", "expires_at"],
  stations: ["id", "last_seen", "version"],
  station_caps: ["station", "caps", "updated_at"],
  station_members: ["workspace", "station", "name", "emoji", "icon", "enrolled_at", "enrolled_by", "rig", "alone"],
  stations_taken_out: ["workspace", "station"],
  enrollments: ["token_hash", "workspace", "name", "created_by", "expires_at", "rig", "alone"],
  revocations: ["workspace", "kind", "id", "at"],
  added: ["workspace", "email", "role", "added_by", "added_at"],
  added_mails: ["workspace", "email", "at"],
  added_mail_retries: ["workspace", "email"],
  pending: ["email", "beta", "may_create", "added_by", "added_at"],
  invite_codes: ["code", "note", "created_by", "created_at", "expires_at", "revoked_at", "used_by", "used_at", "workspace", "beta"],
  push: ["id", "sub", "sid", "kind", "endpoint", "p256dh", "auth", "token", "created", "lang", "shows", "sandbox", "app", "product"],
  activity_push: ["sub", "sid", "workspace", "expires", "token", "snapshot"],
  migrations: ["name", "at"],
  lock_entries: ["workspace", "seq", "hash", "entry"],
  devices: ["workspace", "sub", "device", "base", "kind", "label", "first_seen", "last_seen"],
  lock_turned_off: ["workspace", "genesis", "seq", "entry"],
  lock_moved_returns: ["workspace", "old_genesis", "new_genesis", "body", "log", "at"],
  lock_requests: ["workspace", "base", "sub", "request", "created_at"],
  federated_identities: ["issuer", "external_sub", "user_sub", "email", "created_at", "updated_at"],
  apple_identities: ["apple_sub", "user_sub", "email", "refresh_token", "created_at", "updated_at"],
  provision_keys: ["id", "workspace", "name", "prefix", "key_hash", "created_by", "created_at", "expires_at", "last_used_at", "revoked_at"],
  relays: ["url", "name", "target", "secret_hash", "added_at", "added_by", "quarantined_at", "move_to"],
  relay_tokens: ["token_hash", "name", "url", "target", "made_by", "expires_at"],
  mesh_relays: ["node", "name", "generation", "revision", "address", "revoked", "added_at", "added_by"],
};
/** Explicit allowlist of public open-source Directory tables exported and imported by `move.ts`. */
export const MOVE_TABLES = new Set(Object.keys(MOVE_COLUMNS));
/** Historical columns explicitly known to be safely droppable on import. */
export const MOVE_DROPPED_COLUMNS: Readonly<Record<string, ReadonlySet<string>>> = {
  users: new Set(["first_station_at", "email_lower"]),
  workspaces: new Set(["lock_strict", "latest_seen"]),
};
for (const name of ["moveExport", "moveImport", "moveAccounts"]) FAMILIES[name] = "admin";
for (const name of ["relayList", "relayPut", "relayRemove", "relayToken", "relayTokenRevoke"]) FAMILIES[name] = "admin";
FAMILIES.relaysNow = "broadcast";
FAMILIES.relayQuarantineState = "broadcast";
FAMILIES.relaySetQuarantined = "broadcast";
/** What it runs for itself rather than being called for. */
export const UNCOUNTED = new Set(["constructor", "handOff", "migrateStationMembers", "migrateFreePlan", "migrateStationCapFloor", "send", "settled", "sweep"]);

export function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim().replace(/\s+/g, " ");
  return clean && clean.length <= 80 ? clean : null;
}

/** Emails as addMembers takes them: lowercased, each once, at least one; fails when one is no email. */
export function emailsOf(value: unknown): string[] {
  const given = Array.isArray(value) ? value : [];
  const wanted = [...new Set(given.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0 || wanted.some((e) => !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(e))) fail(400, "invalid_email");
  return wanted;
}

/** The largest member and full station limits a workspace of its own may have. */
export const LIMITS_MAX = { members: 1000, stations: STATIONS_PER_WORKSPACE } as const;

/** A workspace's own member and full station limits (its rigs keep RIGS_PER_WORKSPACE). */
export function limitsOf(input: { members?: unknown; stations?: unknown }): { members: number; stations: number } {
  const whole = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : fail(400, "invalid_limits"));
  const members = whole(input.members, LIMITS_MAX.members);
  const stations = whole(input.stations, LIMITS_MAX.stations);
  return { members, stations };
}

/**
 * A station's icon: one of still.fail's by its name (`glyph:rocket`, design/station-icons; a name a client does not know
 * falls back to the emoji), which may be given a colour (`glyph:rocket:blue`; the clients know which), or a picture put
 * up: kept in the bucket, by its address on one of `origins` (icons.ts keptIcon; any size up to ICON_FILE_BYTES, a GIF moving),
 * else (no bucket, or one put up before) a small data URL the clients made (96px, a few KB); else null.
 */
export function cleanIcon(value: unknown, origins: string[]): string | null {
  if (typeof value !== "string") return null;
  if (/^glyph:[a-z0-9-]{1,40}(:[a-z]{1,16})?$/.test(value)) return value;
  if (origins.some((origin) => isIconUrl(origin, value))) return value;
  return value.length <= ICON_BYTES && /^data:image\/(png|webp|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

/** A picture an account puts up for itself: one kept here, by its address on one of `origins` (this cloud's and its
 * guests': the clients fetch a person's by its address); else null. */
export function cleanPicture(value: unknown, origins: string[]): string | null {
  return typeof value === "string" && origins.some((origin) => isIconUrl(origin, value)) ? value : null;
}

/** What a workspace's view says alike to every member (directory.ts `#alike`), as kept to be told against.
 * `station_memberships` is deliberately excluded so it is never stored in `told`, diffed into pushed frames, or returned by mutations. */
export type AlikeView = Omit<WorkspaceView, "role" | "rev" | "rigs" | "lock_requests" | "station_memberships" | "multi_workspace_warnings" | "ui_config"> & { rigs: RigView[]; /** Kept to be told against alone: never in a view or event (each reader is told `resolveUiConfig`'s). */ ui_policy?: WorkspaceUiPolicy };

/** Updated alike snapshot and told revision returned by `changed()` so callers can reuse them in `view()`. */
export type ChangedView = { now: AlikeView; rev: number };

/** A view's lists, each by the key of its entries (what a device patches by). */
const KEYED = { members: "sub", stations: "id", rigs: "id", invitations: "id", added: "email" } as const;

/** What changed from `before` to `now`, told so (AccountEvent `workspace`): a manager's with the invitations and
 * added, anyone else's without, as their views are (`station_memberships` is never pushed). */
export function viewTold(before: AlikeView, now: AlikeView, manager: boolean, ui?: { prev: WorkspaceUiConfig | null; next: WorkspaceUiConfig | null }): ViewTold {
  const told: Required<ViewTold> = { set: {}, unset: [], put: {}, gone: {} };
  // (`ui_config` as the one told reads it: their role's, else what the caller worked out for them; the policy never)
  const prev = ui ? ui.prev : uiConfigForRole(policyOfView(before), manager, Boolean(before.org));
  const next = ui ? ui.next : uiConfigForRole(policyOfView(now), manager, Boolean(now.org));
  if (prev && !next) told.unset.push("ui_config");
  else if (next && JSON.stringify(prev) !== JSON.stringify(next)) told.set.ui_config = next;
  const was = before as unknown as Record<string, unknown>;
  const is = now as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) {
    if (key === "station_memberships" || key === "multi_workspace_warnings" || (!manager && (key === "l4es" || key === "l4es_allowed" || key === "cloud_station" || key === "platform_hub_opt_in" || key === "provision_keys" || key === "operator_provision")) || key in KEYED) continue;
    if (key === "ui_config" || key === "ui_policy") continue;
    if (!(key in is)) told.unset.push(key);
    else if (JSON.stringify(was[key]) !== JSON.stringify(is[key])) told.set[key] = is[key];
  }
  for (const [list, key] of Object.entries(KEYED)) {
    if (!manager && (list === "invitations" || list === "added")) continue;
    const entries = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
    const held = new Map(entries(was[list]).map((e) => [e[key], JSON.stringify(e)]));
    const put = entries(is[list]).filter((e) => held.get(e[key]) !== JSON.stringify(e));
    const keys = new Set(entries(is[list]).map((e) => e[key]));
    const gone = [...held.keys()].filter((k) => !keys.has(k));
    if (put.length > 0) told.put[list] = put;
    if (gone.length > 0) told.gone[list] = gone;
  }
  return Object.fromEntries(Object.entries(told).filter(([, v]) => (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0))) as ViewTold;
}

/** The switches the operator's console turns in a workspace's `ui_config` (`validateUiConfigPatch`). */
export const UI_CONFIG_KEYS = ["chats_mine_only"] as const;
/** The most departments and accounts one feature's audience names. */
export const AUDIENCE_TEAMS_MAX = 200;
export const AUDIENCE_USERS_MAX = 500;

export type FeatureRule = ClientFeatureRule;
/** Make the standalone defaults explicit before the workspace starts inheriting the org defaults. */
export function preserveUiPolicyForOrg(current: WorkspaceUiPolicy | null): WorkspaceUiPolicy | null {
  const features = { ...current?.features };
  for (const key of ORG_MANAGED_FEATURES) features[key] ??= "all";
  return orgPolicyOf({ chats_mine_only: current?.chats_mine_only === true, features });
}

const ORG_MANAGED: ReadonlySet<ClientFeatureKey> = new Set(ORG_MANAGED_FEATURES);

/** What a feature is with nothing kept for it: an org's workspace shows what runs and manages it to its
 * owners and admins (`ORG_MANAGED_FEATURES`), who could not set it up otherwise; anything else is shown to everyone. */
export function defaultFeatureRule(key: ClientFeatureKey, org: boolean): "all" | "managers" {
  return org && ORG_MANAGED.has(key) ? "managers" : "all";
}
/** A plain object: not null, not an array. */
export const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sortedSet = (xs: string[]) => [...new Set(xs)].sort();

/** A rule as kept: an audience naming no one `off` (or `managers` with them), its lists each once and sorted; null
 * for none (the feature's default). What is not a rule is refused 400 (`strict`) or, as read from a kept row, passed
 * over (undefined). */
export function ruleOf(value: unknown, strict: boolean): FeatureRule | null | undefined {
  const bad = (): undefined => (strict ? fail(400, "invalid_request") : undefined);
  if (value === null) return null;
  if (value === "all" || value === "off" || value === "managers") return value;
  if (!isPlain(value)) return bad();
  const out: { teams?: string[]; users?: string[]; managers?: boolean } = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === "managers") {
      if (typeof v !== "boolean") return bad();
      out.managers = v;
    } else if (key === "teams" || key === "users") {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0 || x.length > 200)) return bad();
      const list = sortedSet(v as string[]);
      if (list.length > (key === "teams" ? AUDIENCE_TEAMS_MAX : AUDIENCE_USERS_MAX)) return bad();
      out[key] = list;
    } else return bad();
  }
  const teams = out.teams ?? [];
  const users = out.users ?? [];
  if (teams.length === 0 && users.length === 0) return out.managers ? "managers" : "off";
  return { ...(teams.length > 0 ? { teams } : {}), ...(users.length > 0 ? { users } : {}), ...(out.managers ? { managers: true } : {}) };
}

/** A workspace's kept `ui_config` (its column's JSON text, NULL for none) as its policy, null with nothing turned off:
 * one kept by a cloud that knew more switches or features keeps only those this one knows. */
export function parseUiPolicy(raw: unknown): WorkspaceUiPolicy | null {
  if (typeof raw !== "string" || raw === "") return null;
  let kept: unknown;
  try {
    kept = JSON.parse(raw);
  } catch {
    return null;
  }
  return isPlain(kept) ? cleanPolicy(kept, false) : null;
}

/** `parseUiPolicy`, as the operator's console reads a workspace's switches. */
export const parseUiConfig = parseUiPolicy;

function cleanPolicy(kept: Record<string, unknown>, strict: boolean): WorkspaceUiPolicy | null {
  const out: WorkspaceUiPolicy = {};
  if (typeof kept.chats_mine_only === "boolean") out.chats_mine_only = kept.chats_mine_only;
  if (isPlain(kept.features)) {
    const features: NonNullable<WorkspaceUiPolicy["features"]> = {};
    for (const key of CLIENT_FEATURE_KEYS) {
      if (!(key in kept.features)) continue;
      const rule = ruleOf(kept.features[key], strict);
      if (rule) features[key] = rule;
    }
    if (Object.keys(features).length > 0) out.features = features;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Who reads a workspace's policy: whether they are its owner or admin, their account, the paths of the org's
 * departments they are in, each department's path by id (`org_teams.path`), and whether the workspace is an org's
 * (whose defaults differ: `defaultFeatureRule`, `chats_mine_only`). */
export interface UiReader { manager: boolean; sub: string; teamPaths: readonly string[]; teamPathById: ReadonlyMap<string, string>; org?: boolean }

/** A reader of their role alone: no account, in no department. */
export const roleReader = (manager: boolean, org = false): UiReader => ({ manager, sub: "", teamPaths: [], teamPathById: new Map(), org });

/** Whether a policy names departments, whose people a reader's own must be read to tell. */
export function namesTeams(policy: WorkspaceUiPolicy | null | undefined): boolean {
  return Object.values(policy?.features ?? {}).some((r) => typeof r === "object" && (r.teams?.length ?? 0) > 0);
}

/** Whether a policy names departments or accounts: what it comes to differs by more than a role. */
export function namesAudience(policy: WorkspaceUiPolicy | null | undefined): boolean {
  return Object.values(policy?.features ?? {}).some((r) => typeof r === "object");
}

/** What a policy turns off for one reader (`WorkspaceUiConfig`), null with nothing: `chats_mine_only` holds members
 * alone; a feature's audience lets in its owners and admins (`managers`), the accounts it names, and the people of each
 * department it names and of every department under it (org-iam.ts `UNDER`: a path under another begins with it).
 * What the policy keeps nothing for is the workspace's default: an org's hides some from its members with no policy at all. */
export function resolveUiConfig(policy: WorkspaceUiPolicy | null | undefined, ctx: UiReader): WorkspaceUiConfig | null {
  const org = ctx.org === true;
  if (!policy && !org) return null;
  const out: WorkspaceUiConfig = {};
  if (!ctx.manager && (policy?.chats_mine_only ?? org)) out.chats_mine_only = true;
  const hidden: ClientFeatureKey[] = [];
  for (const key of CLIENT_FEATURE_KEYS) {
    const rule = policy?.features?.[key] ?? defaultFeatureRule(key, org);
    let shown: boolean;
    if (rule === "all") shown = true;
    else if (rule === "off") shown = false;
    else if (rule === "managers") shown = ctx.manager;
    else {
      shown = (rule.managers === true && ctx.manager)
        || (rule.users?.includes(ctx.sub) ?? false)
        || (rule.teams ?? []).some((tid) => {
          const rp = ctx.teamPathById.get(tid);
          return rp !== undefined && rp !== "" && ctx.teamPaths.some((p) => p === rp || p.startsWith(rp));
        });
    }
    if (!shown) hidden.push(key);
  }
  if (hidden.length > 0) out.hidden = hidden;
  return Object.keys(out).length > 0 ? out : null;
}

/** A workspace's policy as it holds someone of a role alone (no department, no account named). */
export function uiConfigForRole(config: WorkspaceUiPolicy | null | undefined, manager: boolean, org = false): WorkspaceUiConfig | null {
  return resolveUiConfig(config, roleReader(manager, org));
}

/** A workspace's `ui_config` as its views and lists carry it to one of a role: only with something turned off (clients
 * from before it know none). */
export function uiConfigOf(raw: unknown, manager = false, org = false): { ui_config?: WorkspaceUiConfig } {
  const on = uiConfigForRole(parseUiPolicy(raw), manager, org);
  return on ? { ui_config: on } : {};
}

/** A view's kept policy: `ui_policy`, or the `ui_config` a view was kept with before policies (its switches alone). */
export function policyOfView(view: AlikeView | null | undefined): WorkspaceUiPolicy | null {
  if (!view) return null;
  const kept = view as AlikeView & { ui_config?: WorkspaceUiPolicy };
  return kept.ui_policy ?? kept.ui_config ?? null;
}

/** The operator's change to a workspace's switches merged into what it has: a plain object of known switches only,
 * each `true` (on), `false` (off) or `null` (the workspace's default: off, an org's on), kept only where it differs from
 * that default; anything else refused. What the org's console keeps (`features`) stays. Null when nothing is left. */
export function validateUiConfigPatch(input: unknown, current: WorkspaceUiPolicy | null, org = false): WorkspaceUiPolicy | null {
  if (!isPlain(input)) fail(400, "invalid_request");
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) fail(400, "invalid_request");
  const next: WorkspaceUiPolicy = { ...(current ?? {}) };
  for (const [key, value] of entries) {
    if (!(UI_CONFIG_KEYS as readonly string[]).includes(key)) fail(400, "invalid_request");
    mineOnlyInto(next, value, org);
  }
  return Object.keys(next).length > 0 ? next : null;
}

/** `chats_mine_only` set to `value` (`null` its default, `fallback`) in `next`, kept only where it differs from the default. */
export function mineOnlyInto(next: WorkspaceUiPolicy, value: unknown, fallback: boolean): void {
  if (value !== true && value !== false && value !== null) fail(400, "invalid_request");
  if (value === null || value === fallback) delete next.chats_mine_only;
  else next.chats_mine_only = value as boolean;
}

/** A workspace's policy as an org's keeps it once taken into one: what now matches the org's defaults (its members to
 * their own chats, a feature as `defaultFeatureRule` has it) kept as nothing; null when nothing else is left. */
export function orgPolicyOf(policy: WorkspaceUiPolicy | null): WorkspaceUiPolicy | null {
  if (!policy) return null;
  const { chats_mine_only, features } = policy;
  const kept = Object.entries(features ?? {}).filter(([key, rule]) => rule !== defaultFeatureRule(key as ClientFeatureKey, true));
  const next: WorkspaceUiPolicy = { ...(chats_mine_only === false ? { chats_mine_only } : {}), ...(kept.length > 0 ? { features: Object.fromEntries(kept) } : {}) };
  return Object.keys(next).length > 0 ? next : null;
}

/** A policy (an org's workspace's) with departments or accounts taken out of every audience naming them (they are
 * gone): an audience left naming no one becomes `off` or `managers`, kept as nothing where it is the feature's
 * default. Undefined for a policy that named none of them; null for one left with nothing apart from the defaults. */
export function policyWithout(policy: WorkspaceUiPolicy | null, list: "teams" | "users", ids: ReadonlySet<string>): WorkspaceUiPolicy | null | undefined {
  if (!policy?.features) return undefined;
  let touched = false;
  const features: NonNullable<WorkspaceUiPolicy["features"]> = {};
  for (const [key, rule] of Object.entries(policy.features) as [ClientFeatureKey, FeatureRule][]) {
    if (typeof rule === "object" && rule[list]?.some((x) => ids.has(x))) {
      touched = true;
      const left = ruleOf({ ...rule, [list]: rule[list]!.filter((x) => !ids.has(x)) }, false) ?? "off";
      if (left !== defaultFeatureRule(key, true)) features[key] = left;
    } else features[key] = rule;
  }
  if (!touched) return undefined;
  const { features: _, ...rest } = policy;
  const next: WorkspaceUiPolicy = { ...rest, ...(Object.keys(features).length > 0 ? { features } : {}) };
  return Object.keys(next).length > 0 ? next : null;
}

/** `policyWithout` a department deleted. */
export const policyWithoutTeam = (policy: WorkspaceUiPolicy | null, team: string) => policyWithout(policy, "teams", new Set([team]));
/** `policyWithout` accounts gone from the workspace (guests let go) or from the org (offboarded, or their account deleted). */
export const policyWithoutUsers = (policy: WorkspaceUiPolicy | null, subs: ReadonlySet<string>) => policyWithout(policy, "users", subs);
/** `policyWithoutUsers` of one account. */
export const policyWithoutUser = (policy: WorkspaceUiPolicy | null, sub: string) => policyWithoutUsers(policy, new Set([sub]));

/** A workspace's emoji and icon as its views carry them: each only when set (clients from before them know neither). */
export function marks(emoji: unknown, icon: unknown): { emoji?: string; icon?: string } {
  return { ...(emoji ? { emoji: emoji as string } : {}), ...(icon ? { icon: icon as string } : {}) };
}

/** The ways a workspace turned off as its views carry them: only when some are (clients from before them know none). */
export function offOf(kept: unknown): { ways_off?: string[] } {
  const off = parseRelays(kept);
  return off.length > 0 ? { ways_off: off } : {};
}

/** How long a picture's data URL kept in the workspace may be: it goes to every member with the workspace. */
const ICON_BYTES = 48_000;

/** One emoji, as a person sees one (a flag, a family, a skin tone are one): the first, else null. */
export function cleanEmoji(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const first = [...new Intl.Segmenter().segment(value.trim())][0]?.segment;
  return first && first.length <= 32 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(first) ? first : null;
}

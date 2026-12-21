import { ulid } from "ulid";
import { b64url, digest, nowSeconds, pastedSecret } from "../auth";
import type { OrgAccessReview, OrgAccessRuleView, OrgAuditEvent, OrgBindingView, OrgControlRole, OrgGrantView, OrgIsolation, OrgList, OrgMemberView, OrgPerm, OrgPolicyMode, OrgPoolView, OrgProvisionKeyView, OrgProvisionTarget, OrgRoleView, OrgStationMode, OrgStationView, OrgStatus, OrgSummary, OrgTeamView, OrgView, OrgWorkspaceView, Role } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { BUILTIN_ROLES, MAX_TEAM_DEPTH, ORG_PERMS, PERM_SCOPES, UNDER, WORKSPACE_ROLES, accessOf, can, controlHolders, controlOf, controlRole, customRole, iamTargets, legacyRole, lineage, maxExpiry, pathEnd, permissionsOf, roleOf, workspacesNaming, workspacesOfSub, type Control, type RoleDef, type ScopeType } from "./org-iam";
import { DirectoryError, ENROLLMENT_TTL_SEC, LIST, cleanName, emailsOf, fail, namesTeams, parseTransportMode, parseUiPolicy, preserveUiPolicyForOrg, orgPolicyOf, policyWithoutTeam, policyWithoutUsers, validateOrgUiPatch, type OrgCaps, type Row } from "./types";

// ── enterprise orgs (RFD v4.1) ───────────────────────────────────────────
// An org is a tenant above workspaces: its people (org_members, and emails invited before they signed in, org_invited),
// one team tree (org-iam.ts), its own control-plane roles beside the built-in ones (org_roles, org-iam.ts
// BUILTIN_ROLES), one table of role bindings (org_role_bindings) saying who holds which role over the org, a team's
// subtree or a workspace, its workspaces, its compute pools and the workspaces each serves one way, the stations it
// holds, and a pool of seats, workspaces, stations and rigs its workspaces share. A control-plane role lets nobody into
// a workspace: `ws_admin` and `ws_member` bindings do, projected into `members` as `source = 'iam'` in the transaction
// that changes what they read (`#project`). Whoever else is in an org's workspace is a guest there (`source = 'guest'`),
// where the org's policy lets guests in.
// Nobody gives (or takes) what they do not hold, nor for longer than they hold it (`#mayBind`): a control-plane role's
// binding by one holding `bindings.manage` and each of its permissions over its scope, a workspace's by one holding
// `workspaces.manage` over it. One letting themselves (any account of their email) into a workspace, or raising
// themselves in it, whoever the binding names or however (a team of theirs, a team they join or move), holds
// `workspaces.manage` over it (`#guardSelf`): as they could bind themselves there, a team's path is no way around it.
// A timed binding of their own with a reason is an intervention, told to the workspace's admins at once; its
// credentials end with it (`credentialLimit`) and the binding is taken out as it ends (`sweepExpiredBindings`, by the
// Directory's alarm). A team's people and its place in the tree change only by one who may give and take every
// control-plane binding that team inherits (`#guardInherit`); who is let into workspaces by them follows the people
// (HR moves a colleague with `people.manage` alone). Moving a team moves what belongs to it: both parents' managers of
// its workspaces and pools agree. Creating a workspace (its maker's admin) and adopting one (its owner's) bind no
// differently than they ever did. Org workspaces trust the cloud: they take no lock, and no owner is kept in them (the
// org governs them). Every change is one transaction with its audit event, written to the outbox and delivered to the
// org's own log (org-audit.ts); its control plane's people are told the lists that changed (AccountEvent `org`).

/** An org provisioning key's beginning, which `/v1/provision/*` takes beside a workspace's (`sfpk_`). */
export const ORG_PROVISION_KEY_PREFIX = "sfopk_";
/** The largest pool an operator gives an org. */
const ORG_MAX = { seats: 100_000, workspaces: 10_000, stations: 10_000, rigs: 10_000 } as const;
const ORG_PROVISION_KEYS_MAX = 200;
const PROVISION_USED_EVERY_S = 300;
/** Who stands for an org in rows that name a person (a station's `enrolled_by`, a pool's binding): no account is. */
export const orgActor = (org: string) => `org:${org}`;
export type OrgCaller = string | { kind: "support"; org: string; sub: string; email: string; gen: number };
const rowBy = (caller: OrgCaller, org: string) => typeof caller === "string" ? caller : orgActor(org);
const auditBy = (caller: OrgCaller) => typeof caller === "string" ? caller : "operator";

function platformAccessUntil(row: Row, now: number): number | undefined {
  const until = row.platform_access_until;
  return typeof until === "number" && until > now ? until : undefined;
}

function requirePlatformAccess(row: Row, now: number): number {
  orgWritable(row);
  return platformAccessUntil(row, now) ?? fail(403, "platform_access_disabled");
}

/** The most a rule's reason says. */
const REASON_MAX = 500;
const POLICY_MODES: readonly OrgPolicyMode[] = ["deny", "by_workspace", "allow"];

/** The org a workspace belongs to, its row, with the workspace's own overrides (`ws_guests`, `ws_xshare`); null for none. */
export function orgOfWorkspace(db: DirectoryDb, workspace: string): Row | null {
  return db.one(`SELECT o.*, w.allow_guests_override AS ws_guests, w.allow_external_xshare_override AS ws_xshare
    FROM workspaces w JOIN orgs o ON o.id = w.org WHERE w.id = ?`, workspace) ?? null;
}

/** An org's pool as caps.ts reads it. */
export function orgCapsOf(org: Row | null): OrgCaps | null {
  return org ? { max_seats: org.max_seats as number, max_stations: org.max_stations as number, max_rigs: org.max_rigs as number } : null;
}

/** Refuses what changes an org's workspaces while the org is suspended. */
export function orgWritable(org: Row | null): void {
  if (org && org.status !== "active") fail(403, "org_suspended");
}

/** Whether a policy (`guests_policy`, `xshare_policy`) lets a workspace of its override (null: none) do it. */
export const allows = (policy: unknown, override: unknown) => policy === "allow" || (policy === "by_workspace" && override === 1);

/**
 * What letting people into an org's workspace other than by its rules asks of the org: that it is active, that it lets
 * guests in there, that they are guests (its own people come in by its rules alone: `org_iam_managed_member`), as
 * members alone, and that its pool keeps a seat for each new one. Nothing for a workspace of no org. `subs` are
 * accounts, `emails` addresses; either may be empty.
 */
export function orgAdmits(db: DirectoryDb, workspace: string, emails: string[], subs: string[] = [], role: Role = "member"): void {
  const org = orgOfWorkspace(db, workspace);
  if (!org) return;
  orgWritable(org);
  if (!allows(org.guests_policy, org.ws_guests)) fail(403, "org_guests_disabled");
  if (role !== "member") fail(400, "invalid_role");
  db.lowerEmails();
  const addresses = emails.map((e) => e.toLowerCase());
  for (const sub of subs) {
    const user = db.one("SELECT email_lower FROM users WHERE sub = ?", sub);
    if (!user || typeof user.email_lower !== "string") fail(403, "org_guests_disabled");
    addresses.push(user!.email_lower as string);
  }
  if (addresses.length > 0 && db.one(`SELECT 1 AS x FROM (SELECT u.email_lower AS e FROM org_members om JOIN users u ON u.sub = om.sub WHERE om.org = ?
      UNION SELECT email FROM org_invited WHERE org = ?) WHERE e IN (SELECT value FROM json_each(?))`, org.id, org.id, JSON.stringify(addresses))) fail(403, "org_iam_managed_member");
  if (orgSeats(db, org.id as string, addresses) > (org.max_seats as number)) fail(429, "org_seats_full");
}

/** Refuses a workspace's own enrollments (its members' stations and rigs, its provisioning keys) where its org keeps
 * stations its own (`allow_byod_station`). */
export function orgByod(db: DirectoryDb, workspace: string): void {
  const org = orgOfWorkspace(db, workspace);
  if (!org) return;
  orgWritable(org);
  if (org.allow_byod_station !== 1) fail(403, "org_managed_stations_only");
}

/** The people an org's pool holds, each once by email: its active members, emails invited, and the members and added
 * emails of each of its workspaces; with `plus` too. */
export function orgSeats(db: DirectoryDb, org: string, plus: string[] = []): number {
  db.lowerEmails();
  return db.one(`SELECT COUNT(*) AS n FROM (
      SELECT u.email_lower AS e FROM org_members om JOIN users u ON u.sub = om.sub WHERE om.org = ? AND om.status = 'active'
      UNION SELECT email FROM org_invited WHERE org = ?
      UNION SELECT u.email_lower FROM members m JOIN workspaces w ON w.id = m.workspace JOIN users u ON u.sub = m.sub WHERE w.org = ?
      UNION SELECT a.email FROM added a JOIN workspaces w ON w.id = a.workspace WHERE w.org = ?
      UNION SELECT lower(value) FROM json_each(?))`, org, org, org, org, JSON.stringify(plus))!.n as number;
}

/** An org's stations: those it holds and the whole stations of its workspaces, each once; without `except`. */
function orgStationCount(db: DirectoryDb, org: string): number {
  return db.one(`SELECT COUNT(*) AS n FROM (SELECT station AS id FROM org_stations WHERE org = ?
    UNION SELECT m.station FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.rig IS NULL)`, org, org)!.n as number;
}

function orgRigCount(db: DirectoryDb, org: string): number {
  return db.one("SELECT COUNT(*) AS n FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.rig = 1 AND m.access IS NOT 'oneway'", org)!.n as number;
}

/** Whether an org's pool has no room for one more station (`station` not counted already) or rig, for a workspace of it. */
export function orgPoolFull(db: DirectoryDb, workspace: string, kind: "stations" | "rigs", station: string | null = null): boolean {
  const org = orgOfWorkspace(db, workspace);
  if (!org) return false;
  if (kind === "rigs") return orgRigCount(db, org.id as string) >= (org.max_rigs as number);
  // (a station the pool counts already takes no more room in it)
  if (station !== null && db.one(`SELECT 1 AS x FROM org_stations WHERE org = ? AND station = ?
    UNION ALL SELECT 1 FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.station = ? AND m.rig IS NULL LIMIT 1`, org.id, station, org.id, station)) return false;
  return orgStationCount(db, org.id as string) >= (org.max_stations as number);
}

type OrgLimits = Partial<Record<"max_seats" | "max_workspaces" | "max_stations" | "max_rigs", number>>;
/** What a projection changed in a workspace: who came in, who went, whose role changed. */
type Moved = { ws: string; added: string[]; removed: string[]; changed: string[]; shared: boolean };
const flag = (v: unknown) => v === 1;
const asFlag = (v: unknown): 0 | 1 => (typeof v === "boolean" ? (v ? 1 : 0) : fail(400, "invalid_request"));
const whole = (v: unknown, max: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : fail(400, "invalid_limits"));
const policyOf = (v: unknown): OrgPolicyMode => (POLICY_MODES.includes(v as OrgPolicyMode) ? (v as OrgPolicyMode) : fail(400, "invalid_policy"));
const principalType = (v: unknown): "user" | "team" => (v === "user" || v === "team" ? v : fail(400, "invalid_request"));
const idOf = (v: unknown): string => (typeof v === "string" && v.length > 0 && v.length <= 200 ? v : fail(400, "invalid_request"));
function guardrailsOf(input: Record<string, unknown>): Record<string, string | number> {
  const set: Record<string, string | number> = {};
  if (input.allow_byod_station !== undefined) set.allow_byod_station = asFlag(input.allow_byod_station);
  for (const key of ["guests_policy", "xshare_policy"]) if (input[key] !== undefined) set[key] = policyOf(input[key]);
  return set;
}

const nullableFlag = (v: unknown): 0 | 1 | null => (v === null ? null : asFlag(v));
/** Text of at most `REASON_MAX` code points (an emoji one, not two halves), refused with `code` past it: never cut. */
const bounded = (v: string, code: string): string => {
  const t = v.trim();
  return Array.from(t).length > REASON_MAX ? fail(400, code) : t;
};
const reasonOf = (v: unknown): string => (typeof v === "string" ? bounded(v, "reason_too_long") : v === undefined ? "" : fail(400, "invalid_request"));
const json = (values: Iterable<string>) => JSON.stringify([...values]);
/** An invitation's inviter of each team (`initial_team_inviters_json`), its `added_by` for each team it names none of. */
const invitersOf = (raw: unknown, teams: string[], addedBy: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  const kept = typeof raw === "string" ? (JSON.parse(raw) as unknown) : null;
  if (kept && typeof kept === "object" && !Array.isArray(kept)) for (const [t, by] of Object.entries(kept)) if (typeof by === "string") out[t] = by;
  if (addedBy !== undefined) for (const t of teams) out[t] ??= addedBy;
  return out;
};

/** Where a binding holds: the org, a team's subtree or a workspace; `path` the team's whose managers manage it (null:
 * the org's alone). */
type Scope = { type: ScopeType; id: string; path: string | null; label: string };

function grantLabel(role: RoleDef, scope: Scope): string {
  const name = role.name || role.id;
  return scope.type === "team" && scope.label ? `${name} (${scope.label})` : name;
}

/** What a control-plane binding gives, as read for `#mayBind`. */
/** How one is let into a workspace: its role, until when that role holds (null: for good), by which bindings. */
/** How one is let into a workspace: until when as its admin and until when at all (undefined: not; null: for good),
 * each by which bindings. */
type Rule = { role: "admin" | "member"; expires_at: number | null; reason: string };
type Stay = { adminExp: number | null | undefined; anyExp: number | null | undefined; adminRules: Rule[]; allRules: Rule[] };
/** Whether any of `ends` (null: for good) outlasts `cap`, the end of what lets one give them (null: for good; undefined:
 * nothing does). */
const beyond = (ends: (number | null)[], cap: number | null | undefined): boolean =>
  cap === undefined ? ends.length > 0 : cap !== null && ends.some((e) => e === null || e > cap);

/** The latest a set of bindings holds until: undefined for none, null for good. */
const latest = (rules: Rule[]): number | null | undefined => (rules.length === 0 ? undefined : rules.some((r) => r.expires_at === null) ? null : Math.max(...rules.map((r) => r.expires_at!)));
/** Whether `a` holds longer than `b` (undefined: not at all, before any end; null: for good, after every end). */
const longer = (a: number | null | undefined, b: number | null | undefined) => a !== undefined && (b === undefined || (b !== null && (a === null || a > b)));
/** The rules that, after a change, let an account in at all or as admin longer than `was` did (each level to its own end). */
const selfGiving = (was: Stay | undefined, afterAll: Rule[]): Rule[] => {
  const admin = afterAll.filter((r) => r.role === "admin");
  return [...(longer(latest(admin), was?.adminExp) ? admin : []), ...(longer(latest(afterAll), was?.anyExp) ? afterAll : [])];
};
/** A workspace one let themselves into, until when and why (`reason` empty: no intervention, nobody told). */
type Intervention = { ws: string; expires: number | null; reason: string };
type Held = Row & { role_id: string; scope_type: ScopeType; scope_id: string; principal_type: "user" | "team"; expires_at: number | null };
const permsOf = (v: unknown): OrgPerm[] => {
  if (!Array.isArray(v) || v.length === 0 || v.length > ORG_PERMS.length) fail(400, "invalid_permissions");
  const out = [...new Set(v as unknown[])];
  if (out.some((p) => typeof p !== "string" || !Object.hasOwn(PERM_SCOPES, p))) fail(400, "invalid_permissions");
  return ORG_PERMS.filter((p) => out.includes(p));
};

export class DirectoryOrgs {
  #db: DirectoryDb;
  #host: DirectoryHost;
  /** Each org's control-plane readers as its writes began, until `#told` says what changed (to those it left too). */
  #heldBefore = new Map<string, Set<string>>();

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  // ── who may, and what is told ───────────────────────────────────────

  #org(id: string): Row {
    return this.#db.one("SELECT * FROM orgs WHERE id = ?", id) ?? fail(404, "org_not_found");
  }

  /** The caller's control in an org: 404 for one not its active member. */
  #ctl(sub: OrgCaller, org: string): Control {
    if (typeof sub !== "string") {
      if (sub.org !== org) fail(403, "forbidden");
      this.#support(org, sub.gen);
      // Each call checks the window. Bindings given to the customer can outlive it.
      return { sub: orgActor(org), org, owner: false, any: true, support: true, roles: ["admin"],
        grants: [{ id: "operator", role: "org_admin", scope: "org", scopeId: org, path: null,
          perms: BUILTIN_ROLES.org_admin!.permissions, expires: null }] };
    }
    this.#org(org);
    return controlOf(this.#db, org, sub, nowSeconds()) ?? fail(404, "org_not_found");
  }

  /** One who reads the org's directory: any control-plane role. */
  #reader(sub: OrgCaller, org: string): Control {
    const c = this.#ctl(sub, org);
    if (!c.any) fail(403, "forbidden");
    return c;
  }

  /** One who changes the org, which is active. */
  #writer(sub: OrgCaller, org: string): Control {
    const c = this.#ctl(sub, org);
    if (!c.any) fail(403, "forbidden");
    orgWritable(this.#org(org));
    // (who reads its control plane before the change: one the change leaves with no role is told so too, `#told`)
    const held = this.#heldBefore.get(org) ?? new Set<string>();
    for (const h of controlHolders(this.#db, org, nowSeconds())) held.add(h);
    this.#heldBefore.set(org, held);
    return c;
  }

  /** Refuses one not holding `perm` over what belongs to the team of `path` (null: the org's alone). */
  #need(c: Control, perm: OrgPerm, path: unknown): void {
    if (!can(c, perm, typeof path === "string" ? path : null)) fail(403, "forbidden");
  }

  #team(org: string, id: unknown): Row {
    return this.#db.one("SELECT * FROM org_teams WHERE org = ? AND id = ?", org, idOf(id)) ?? fail(404, "team_not_found");
  }

  #workspace(org: string, ws: string): Row {
    return this.#db.one("SELECT w.*, t.path AS team_path FROM workspaces w LEFT JOIN org_teams t ON t.org = w.org AND t.id = w.team_id WHERE w.id = ? AND w.org = ?", ws, org) ?? fail(404, "workspace_not_found");
  }

  #pool(org: string, id: unknown): Row {
    return this.#db.one("SELECT p.*, t.path AS team_path FROM org_pools p LEFT JOIN org_teams t ON t.org = p.org AND t.id = p.team_id WHERE p.org = ? AND p.id = ?", org, idOf(id)) ?? fail(404, "pool_not_found");
  }

  /** The accounts of the caller's email: whoever lets any of them in lets themselves in. */
  #mine(sub: OrgCaller): Set<string> {
    if (typeof sub !== "string") return new Set([...this.#mine(sub.sub), ...this.#db.byEmail(sub.email)]);
    return new Set([sub, ...this.#db.byEmail(this.#db.one("SELECT email FROM users WHERE sub = ?", sub)?.email as string | null ?? null)]);
  }

  /** A binding's scope as given (`scope_type`, `scope_id`), or a refusal; a team's or workspace's not of the org, 404. */
  #scope(org: string, type: unknown, id: unknown): Scope {
    if (type === "org") {
      if (id !== undefined && id !== null && id !== org) fail(400, "invalid_scope");
      return { type, id: org, path: null, label: this.#org(org).name as string };
    }
    if (type === "team") {
      const t = this.#team(org, id);
      return { type, id: t.id as string, path: t.path as string, label: t.name as string };
    }
    if (type === "workspace") {
      const w = this.#workspace(org, idOf(id));
      return { type, id: w.id as string, path: (w.team_path as string | null) ?? null, label: w.name as string };
    }
    return fail(400, "invalid_scope");
  }

  /** A kept binding's scope; one whose team or workspace is gone is the org's to clean up. */
  #scopeOfKept(org: string, b: { scope_type: unknown; scope_id: unknown }): Scope {
    try {
      return this.#scope(org, b.scope_type, b.scope_id);
    } catch (error) {
      if (error instanceof DirectoryError && error.status === 404) return { type: b.scope_type as ScopeType, id: b.scope_id as string, path: null, label: b.scope_id as string };
      throw error;
    }
  }

  /** A kept binding's role: one of the org's gone (none should be: `role_in_use`) gives nothing and asks `bindings.manage`. */
  #roleOfKept(org: string, b: { role_id: unknown; scope_type: unknown }): RoleDef {
    const id = b.role_id as string;
    return roleOf(this.#db, org, id) ?? { id, name: id, description: "", kind: "control", scopes: [b.scope_type as ScopeType], permissions: [], builtin: false };
  }

  /**
   * Refuses a binding of `role` over `scope` that `c` may not give (`expires`: its end, null for good) or take back
   * (`expires` undefined) (RFD v4.1 §4.2): an owner's by an owner alone, to a person, for good; a control-plane role's
   * by one holding `bindings.manage` and each of its permissions over the scope, each of which holds there; a
   * workspace role's by one holding `workspaces.manage` over the workspace (`bindings.manage` opens no workspace). What
   * is given ends no later than what the giver holds it by (§4.1): a one-hour admin gives nobody anything for good.
   */
  #mayBind(c: Control, role: RoleDef, scope: Scope, principal: "user" | "team", expires: number | null | undefined): void {
    if (role.id === "owner") {
      if (principal !== "user" || scope.type !== "org" || (expires !== undefined && expires !== null)) fail(400, "invalid_role");
      if (!c.owner) fail(403, "forbidden");
      return;
    }
    if (!role.scopes.includes(scope.type)) fail(400, "invalid_scope");
    if (role.kind === "control" && role.permissions.some((p) => !PERM_SCOPES[p].includes(scope.type as "org" | "team"))) fail(400, "invalid_scope");
    const required: OrgPerm[] = role.kind === "workspace" ? ["workspaces.manage"] : ["bindings.manage", ...role.permissions];
    for (const p of required) if (!can(c, p, scope.path)) fail(403, "forbidden");
    if (expires === undefined) return;
    let cap: number | null = null;
    for (const p of required) {
      const until = maxExpiry(c, p, scope.path) ?? null;
      if (until !== null) cap = cap === null ? until : Math.min(cap, until);
    }
    if (cap !== null && (expires === null || expires > cap)) fail(400, "invalid_expires");
  }

  /**
   * Refuses a change to the people of `teams` (ids: a team and those above it) that `c` could not make by giving
   * (`gain`) or taking back each control-plane binding those teams hold (RFD v4.1 §4.3): HR never puts anyone, itself
   * neither, into the team holding SRE's role, nor takes the org's admins out of theirs. A workspace's bindings on those
   * teams follow the people, but where they would let the caller in (`#guardSelf`).
   */
  #guardInherit(c: Control, teams: string[], gain: boolean): void {
    if (teams.length === 0) return;
    const held = this.#db.rows(`SELECT b.role_id, b.scope_type, b.scope_id, b.principal_type, b.expires_at FROM org_role_bindings b
      WHERE b.org = ? AND b.scope_type IN ('org', 'team') AND b.principal_type = 'team' AND b.principal_id IN (SELECT value FROM json_each(?))
      AND (b.expires_at IS NULL OR b.expires_at > ?)`, c.org, json(teams), nowSeconds()) as Held[];
    for (const b of held) this.#mayBind(c, this.#roleOfKept(c.org, b), this.#scopeOfKept(c.org, b), "team", gain ? b.expires_at : undefined);
  }

  /** Whether `c` may put people (`self`: its own email) into the team of `path`: as `setTeamMember` would. */
  #mayInherit(c: Control, path: string, self: boolean): boolean {
    if (!can(c, "people.manage", path)) return false;
    const line = lineage(this.#db, c.org, path).map((a) => a.id);
    try {
      this.#guardInherit(c, line, true);
    } catch (error) {
      if (error instanceof DirectoryError) return false;
      throw error;
    }
    if (!self) return true;
    const now = nowSeconds();
    return workspacesNaming(this.#db, c.org, line, [], now).every((ws) => {
      const path = this.#workspace(c.org, ws).team_path as string | null;
      if (!can(c, "workspaces.manage", path)) return false;
      const ends = this.#db.rows(`SELECT expires_at FROM org_role_bindings WHERE org = ? AND scope_type = 'workspace' AND scope_id = ? AND role_id IN ('ws_admin', 'ws_member')
        AND principal_type = 'team' AND principal_id IN (SELECT value FROM json_each(?)) AND (expires_at IS NULL OR expires_at > ?)`, c.org, ws, json(line), now)
        .map((r) => (r.expires_at as number | null) ?? null);
      return !beyond(ends, maxExpiry(c, "workspaces.manage", path));
    });
  }

  /**
   * How each of `mine` (the caller's accounts) is let into each of `workspaces` at `now`: its role there, and until when
   * the bindings giving that role hold it (null: for good; an admin's by `ws_admin` bindings alone), with why the
   * latest of them was given. Before a change, for `#guardSelf`. A few reads for each of `mine`, whatever the org's size.
   */
  #targets(org: string, workspaces: Iterable<string>, mine: Set<string>, now: number): Map<string, Map<string, Stay>> {
    return new Map([...new Set(workspaces)].map((ws) => [ws, this.#stays(org, ws, mine, now)]));
  }

  #stays(org: string, ws: string, mine: Set<string>, now: number): Map<string, Stay> {
    const out = new Map<string, Stay>();
    for (const m of mine) {
      const allRules = accessOf(this.#db, org, ws, m, now);
      if (allRules.length === 0) continue;
      const adminRules = allRules.filter((r) => r.role === "admin");
      out.set(m, { adminExp: latest(adminRules), anyExp: latest(allRules), adminRules, allRules });
    }
    return out;
  }

  /**
   * Inside the transaction of a change, after it: refuses it (403 `forbidden`, what it changed undone with it) where it
   * kept any account of the caller's (`mine`) in a workspace, or as its admin there, longer than it was kept before
   * (into it newly, raised in it, a timed binding made lasting by a second one, a team's or its own again, or a lasting
   * member's binding under a passing admin's: each level of `none < member < admin` held to its own end), but where the
   * caller holds `workspaces.manage` over it (RFD v4.1 §4.2): whether it bound itself, a team it is of, or put itself
   * into a team. Each workspace it let itself into longer, with the latest-ending timed rule of it that says why
   * (an intervention, told to its admins by `#notifyIntervention`), or none.
   */
  #guardSelf(c: Control, mine: Set<string>, before: Map<string, Map<string, Stay>>, now: number): Intervention[] {
    const out: Intervention[] = [];
    for (const [ws, was] of before) {
      const giving: Rule[] = [];
      for (const [m, a] of this.#stays(c.org, ws, mine, now)) giving.push(...selfGiving(was.get(m), a.allRules));
      if (giving.length === 0) continue;
      if (this.#selfRefusal(c, this.#workspace(c.org, ws).team_path as string | null, giving)) fail(403, c.support ? "platform_admin_self_grant_forbidden" : "forbidden");
      const stepped = giving.filter((r) => r.expires_at !== null && r.reason !== "").sort((x, y) => y.expires_at! - x.expires_at!)[0];
      out.push({ ws, expires: stepped?.expires_at ?? null, reason: stepped?.reason ?? "" });
    }
    return out;
  }

  /**
   * Whether what lets one of the caller's accounts into a workspace (of team path `wsPath`) longer than before
   * (`giving`, `selfGiving`) stands refused: by one not managing the workspace. `#guardSelf` and what the console is
   * told before it asks (`#selfBlocked`) both.
   */
  #selfRefusal(c: Control, wsPath: string | null, giving: Rule[]): boolean {
    if (c.support) return true;
    if (giving.length === 0) return false;
    if (!can(c, "workspaces.manage", wsPath)) return true;
    // (one managing it for a while lets itself in no longer than that, by a team's rule as by its own: `#mayBind`)
    return beyond(giving.map((r) => r.expires_at), maxExpiry(c, "workspaces.manage", wsPath));
  }

  /** The admins of a workspace the caller stepped into by an intervention (but the caller's own accounts) told so, at
   * once; nobody where it said no reason (`step.reason` empty: a binding of its own like anyone's). */
  #notifyIntervention(org: string, by: string, mine: Set<string>, step: Intervention): void {
    if (!step.reason) return;
    const admins = this.#db.rows("SELECT sub FROM members WHERE workspace = ? AND role IN ('owner', 'admin')", step.ws).map((r) => r.sub as string).filter((a) => !mine.has(a));
    this.#host.tell(admins, { type: "org_intervention", org, workspace: step.ws, by, reason: step.reason, expires_at: step.expires });
  }

  /** An event for the org's log, written to the outbox in the caller's transaction (org-audit.ts). */
  #audit(org: string, caller: OrgCaller, action: string, target: { kind: string; id: string; label: string }, detail: Record<string, unknown> = {}): OrgAuditEvent {
    const actor = caller === orgActor(org) ? "operator" : auditBy(caller);
    const email = actor === "operator" ? "" : (this.#db.one("SELECT email FROM users WHERE sub = ?", actor)?.email as string | undefined) ?? "";
    const event: OrgAuditEvent = {
      id: ulid(), created_at: nowSeconds(), actor_sub: actor, actor_email: email.toLowerCase(), action,
      target_kind: target.kind, target_id: target.id, target_label: target.label.slice(0, 200), detail: JSON.stringify(detail),
    };
    this.#host.deliver("org_audit", org, { audit: [event] }, { always: true });
    return event;
  }

  /** Tells the org's control plane which of its lists changed, and the operator's console. */
  #told(org: string, ...lists: OrgList[]): void {
    const readers = controlHolders(this.#db, org, nowSeconds());
    if (readers.length > 0) this.#host.tell(readers, { type: "org", id: org, lists: [...new Set([...lists, "audit" as const])] });
    // (one who read it before the change and holds no role now: told, so its console lets the organization go at once)
    const before = this.#heldBefore.get(org);
    this.#heldBefore.delete(org);
    const active = new Set(readers);
    const left = before ? [...before].filter((s) => !active.has(s)) : [];
    if (left.length > 0) this.#host.tell(left, { type: "org", id: org, lists: [...new Set([...lists, "overview" as const, "bindings" as const, "audit" as const])] });
    this.#host.adminChanged("orgs");
  }

  /** The org's stations, and the whole stations of its workspaces, told their state again (its policy, its name). */
  #pushPolicy(org: string): void {
    for (const row of this.#db.rows(`SELECT station FROM org_stations WHERE org = ?
      UNION SELECT m.station FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.rig IS NULL`, org, org)) this.#host.sendState(row.station as string, true);
  }

  /** An org keeps an active owner: refused (inside the transaction that would leave none, which it undoes) otherwise. */
  #keepAnOwner(org: string): void {
    if (controlHolders(this.#db, org, nowSeconds(), "owner").length === 0) fail(409, "last_org_owner");
  }

  // ── the projection ──────────────────────────────────────────────────

  /**
   * A workspace's members made what its rules say at `now` (iamTargets), in the caller's transaction: those they let
   * in and are not are added, as `iam`; one in already otherwise (a guest, one from before the org) is taken over; the
   * `iam` ones they no longer let in go, their credentials revoked and their rigs there gone; a role lowered is
   * revoked too. During adoption an owner who stays a manager keeps the current connection.
   */
  #project(org: string, ws: string, now = nowSeconds(), revokeAt = now, opts?: { skipOwnerToAdminRevoke?: boolean }): Moved {
    const want = iamTargets(this.#db, org, ws, now);
    const have = new Map(this.#db.rows("SELECT sub, role, source FROM members WHERE workspace = ?", ws).map((r) => [r.sub as string, { role: r.role as Role, source: r.source as string }]));
    const moved: Moved = { ws, added: [], removed: [], changed: [], shared: false };
    for (const [sub, role] of want) {
      const was = have.get(sub);
      if (!was) {
        this.#db.run("INSERT INTO members (workspace, sub, role, added_at, source) VALUES (?, ?, ?, ?, 'iam')", ws, sub, role, now);
        moved.added.push(sub);
        continue;
      }
      if (was.role === role && was.source === "iam") continue;
      this.#db.run("UPDATE members SET role = ?, source = 'iam' WHERE workspace = ? AND sub = ?", role, ws, sub);
      // (told even where its role stays: a guest taken over reads as the rules' from now on)
      moved.changed.push(sub);
      if (was.role === role) continue;
      // Only adoption maps a standalone owner to the equivalent workspace manager role.
      if (opts?.skipOwnerToAdminRevoke && was.role === "owner" && role === "admin") continue;
      // (lower than it was: the credentials it holds say more than it is now)
      if (was.role === "owner" || role === "member") this.#host.revoke(ws, "sub", sub, { at: revokeAt });
    }
    for (const [sub, was] of have) {
      if (was.source !== "iam" || want.has(sub)) continue;
      this.#db.run("DELETE FROM members WHERE workspace = ? AND sub = ?", ws, sub);
      this.#host.revoke(ws, "sub", sub, { at: revokeAt });
      if (this.#host.rigsGone(ws, sub)) moved.shared = true;
      moved.removed.push(sub);
    }
    return moved;
  }

  #projectAll(org: string, workspaces: Iterable<string>, now = nowSeconds(), revokeAt = now): Moved[] {
    return [...new Set(workspaces)].map((ws) => this.#project(org, ws, now, revokeAt));
  }

  /** What projections changed told, once their transaction is over: each workspace's people and stations. */
  #announce(moved: Moved[]): void {
    for (const m of moved) {
      const touched = [...m.added, ...m.removed, ...m.changed];
      if (touched.length === 0) continue;
      this.#host.changed(m.ws, true, touched, null, "all", m.shared);
      if (m.added.length > 0) this.#host.wakePersonLocks(this.#db.stationsIn(m.ws), m.added);
    }
  }

  /** The policies of `rows` (workspaces' `id` and `ui_config`, as read) no longer naming accounts gone, in the caller's
   * transaction: one write for each that named any of them; the workspaces written. */
  #unnameUsers(rows: Row[], subs: ReadonlySet<string>): string[] {
    const out: string[] = [];
    for (const r of rows) {
      const next = policyWithoutUsers(parseUiPolicy(r.ui_config), subs);
      if (next === undefined) continue;
      this.#db.run("UPDATE workspaces SET ui_config = ? WHERE id = ?", next ? JSON.stringify(next) : null, r.id);
      out.push(r.id as string);
    }
    return out;
  }

  /** One gone from an org's workspace (members.ts `removeMember`, in its transaction): its policy no longer naming
   * them, so one let in again starts from what everyone there has; whether it named them. */
  orgUserGoneTx(ws: string, sub: string): boolean {
    return this.#unnameUsers(this.#db.rows("SELECT id, ui_config FROM workspaces WHERE id = ? AND ui_config IS NOT NULL", ws), new Set([sub])).length > 0;
  }

  /** An org's console told its workspaces changed (what their policies name). */
  orgWorkspacesTold(org: string): void {
    this.#told(org, "workspaces");
  }

  /**
   * People of the org moved between its departments (`subs`; null: anyone, a department moved with its subtree): what
   * the policies of its workspaces naming departments (`features.*.teams`) turn off for them may differ now, so those
   * of them in such a workspace read its view and their list again. Two reads whatever the org's size; `skip`, workspaces
   * whose members were told already.
   */
  #uiTeamsMoved(org: string, subs: string[] | null, skip: string[] = []): void {
    if (subs !== null && subs.length === 0) return;
    const named = this.#db.rows("SELECT id, ui_config FROM workspaces WHERE org = ? AND ui_config IS NOT NULL", org)
      .filter((r) => !skip.includes(r.id as string) && namesTeams(parseUiPolicy(r.ui_config))).map((r) => r.id as string);
    if (named.length === 0) return;
    const byWs = new Map<string, string[]>();
    for (const r of this.#db.rows(`SELECT workspace, sub FROM members WHERE workspace IN (SELECT value FROM json_each(?))${subs === null ? "" : " AND sub IN (SELECT value FROM json_each(?))"}`,
      JSON.stringify(named), ...(subs === null ? [] : [JSON.stringify(subs)]))) {
      let list = byWs.get(r.workspace as string);
      if (!list) byWs.set(r.workspace as string, (list = []));
      list.push(r.sub as string);
    }
    for (const [ws, told] of byWs) this.#host.tell(told, LIST, { type: "workspace", id: ws });
  }

  // ── the operator's console ──────────────────────────────────────────
  // Platform settings stay in admin_audit. Migration also records the changes inside the org,
  // identifying the operator there by role only. The platform log keeps the account.

  #view(row: Row, c?: Control): OrgView {
    const id = row.id as string;
    const until = platformAccessUntil(row, nowSeconds());
    return {
      ...(until === undefined ? {} : { platform_access_until: until }),
      id, name: row.name as string, status: row.status as OrgStatus,
      max: { seats: row.max_seats as number, workspaces: row.max_workspaces as number, stations: row.max_stations as number, rigs: row.max_rigs as number },
      used: {
        seats: orgSeats(this.#db, id),
        workspaces: this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number,
        stations: orgStationCount(this.#db, id),
        rigs: orgRigCount(this.#db, id),
      },
      allow_member_create_ws: flag(row.allow_member_create_ws), allow_byod_station: flag(row.allow_byod_station),
      guests_policy: row.guests_policy as OrgPolicyMode, xshare_policy: row.xshare_policy as OrgPolicyMode,
      created_by: row.created_by as string, created_at: row.created_at as number,
      ...(c ? { roles: c.roles, my_permissions: permissionsOf(c) } : {}),
    };
  }

  /** An org made by the operator: its name, its pool, its first owner (an account now, or by email at its first sign-in). */
  adminCreateOrg(by: string, input: Record<string, unknown>): OrgView {
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const days = input.platform_access_days ?? 0;
    if (days !== 0 && days !== 7 && days !== 30) return fail(400, "invalid_request");
    const [owner] = emailsOf([input.owner_email]);
    const policies = guardrailsOf(input);
    const max = this.#limits(input, true) as Required<OrgLimits>;
    const id = `org_${ulid()}`;
    const now = nowSeconds();
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run(`INSERT INTO orgs (id, name, status, max_seats, max_workspaces, max_stations, max_rigs, created_by, created_at) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        id, name, max.max_seats, max.max_workspaces, max.max_stations, max.max_rigs, by, now);
      for (const [column, value] of Object.entries(policies)) this.#db.run(`UPDATE orgs SET ${column} = ? WHERE id = ?`, value, id);
      if (days) {
        const until = now + days * 86400;
        this.#db.run("UPDATE orgs SET platform_access_until = ? WHERE id = ?", until, id);
        this.#audit(id, "operator", "org.platform_access.enable", { kind: "org", id, label: name }, { until, days, initial: true });
      }
      const accounts = this.#db.byEmail(owner!);
      if (accounts.length === 0) {
        this.#db.run("INSERT INTO org_invited (org, email, initial_role_id, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)", id, owner, by, now);
      }
      for (const account of accounts) {
        this.#db.run("INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, ?, 'active', ?, ?)", id, account, by, now);
        this.#db.run("INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, created_at) VALUES (?, ?, 'user', ?, 'owner', 'org', ?, ?, ?)", `b_${ulid()}`, id, account, id, by, now);
      }
    });
    this.#told(id, "overview", "members", "grants", "bindings");
    return this.#view(this.#org(id));
  }

  adminListOrgs(): OrgView[] {
    return this.#db.rows("SELECT * FROM orgs ORDER BY created_at DESC, id DESC").map((r) => this.#view(r));
  }

  adminGetOrg(id: string): OrgView & { owners: { sub: string | null; email: string }[] } {
    const row = this.#org(id);
    const owners = [
      ...this.#db.rows(`SELECT g.principal_id AS sub, COALESCE(u.email, '') AS email FROM org_role_bindings g LEFT JOIN users u ON u.sub = g.principal_id
        WHERE g.org = ? AND g.role_id = 'owner' AND g.principal_type = 'user' ORDER BY g.created_at, g.id`, id).map((r) => ({ sub: r.sub as string, email: r.email as string })),
      ...this.#db.rows("SELECT email FROM org_invited WHERE org = ? AND initial_role_id = 'owner' ORDER BY added_at", id).map((r) => ({ sub: null, email: r.email as string })),
    ];
    return { ...this.#view(row), owners };
  }

  /** The operator renames an org, changes its pool, suspends it or lets it be again. */
  adminUpdateOrg(id: string, input: Record<string, unknown>): OrgView {
    if ("platform_access_days" in input || "platform_access_until" in input) fail(400, "invalid_request");
    const prev = this.#org(id);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const status = input.status === undefined ? undefined : input.status === "active" || input.status === "suspended" ? input.status : fail(400, "invalid_status");
    const policies = guardrailsOf(input);
    const max = { ...this.#limits(input, false), ...policies };
    let moved: Moved[] = [];
    if (name === undefined && status === undefined && Object.keys(max).length === 0) fail(400, "invalid_request");
    const suspending = status === "suspended" && prev.status !== "suspended";
    this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      if (name !== undefined) this.#db.run("UPDATE orgs SET name = ? WHERE id = ?", name, id);
      if (status !== undefined) this.#db.run("UPDATE orgs SET status = ? WHERE id = ?", status, id);
      for (const [column, value] of Object.entries(max)) this.#db.run(`UPDATE orgs SET ${column} = ? WHERE id = ?`, value, id);
      if (policies.guests_policy !== undefined) moved = this.#dropGuests(id, null);
      if (suspending) {
        this.#db.run("UPDATE orgs SET platform_access_gen = platform_access_gen + 1 WHERE id = ?", id);
        this.#db.run("DELETE FROM org_support_codes WHERE org = ?", id);
        const wsMembers = this.#db.rows(
          "SELECT m.workspace, m.sub FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ?",
          id,
        );
        for (const r of wsMembers) {
          this.#host.enqueueHubKickTx(r.workspace as string, r.sub as string, now);
        }
      }
    });
    // (its workspaces' members list it by name; suspended, their credentials are refused as asked again)
    this.#announce(moved);
    if (name !== undefined || status !== undefined || Object.keys(policies).length) for (const w of this.#db.rows("SELECT id FROM workspaces WHERE org = ?", id)) this.#host.changed(w.id as string, true, [], null, "none");
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces");
    return this.#view(this.#org(id));
  }

  /** An org's pool as given: all four (`all`), or those given. */
  #limits(input: Record<string, unknown>, all: boolean): OrgLimits {
    const out: OrgLimits = {};
    for (const [key, max] of [["max_seats", ORG_MAX.seats], ["max_workspaces", ORG_MAX.workspaces], ["max_stations", ORG_MAX.stations], ["max_rigs", ORG_MAX.rigs]] as const) {
      if (input[key] === undefined && !all) continue;
      out[key] = whole(input[key], max);
    }
    return out;
  }

  // ── an org as its people see it ─────────────────────────────────────

  enablePlatformAccess(caller: OrgCaller, id: string, input: Record<string, unknown>) {
    if (typeof caller !== "string") return fail(403, "forbidden");
    this.#need(this.#writer(caller, id), "org.settings.write", null);
    const duration = input.duration_sec;
    if (duration !== 86400 && duration !== 604800 && duration !== 2592000) return fail(400, "invalid_request");
    const until = nowSeconds() + duration;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE orgs SET platform_access_until = ? WHERE id = ?", until, id);
      this.#audit(id, caller, "org.platform_access.enable", { kind: "org", id, label: this.#org(id).name as string },
        { until, duration_sec: duration });
    });
    this.#told(id, "overview");
    return { ok: true, platform_access_until: until };
  }

  revokePlatformAccess(caller: OrgCaller, id: string, input: Record<string, unknown>) {
    if (typeof caller !== "string") return fail(403, "forbidden");
    this.#need(this.#ctl(caller, id), "org.settings.write", null);
    if (input.revoke_keys !== undefined && typeof input.revoke_keys !== "boolean") fail(400, "invalid_request");
    const revoke_keys = input.revoke_keys === true;
    const revoked_keys = this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE orgs SET platform_access_until = NULL, platform_access_gen = platform_access_gen + 1 WHERE id = ?", id);
      this.#db.run("DELETE FROM org_support_codes WHERE org = ?", id);
      const now = nowSeconds();
      const key_ids = revoke_keys ? this.#db.rows(`UPDATE org_provision_keys SET revoked_at = ?
        WHERE org = ? AND created_by = 'operator' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
        RETURNING id`, now, id, now).map((k) => k.id as string).sort() : [];
      this.#audit(id, caller, "org.platform_access.revoke", { kind: "org", id, label: this.#org(id).name as string },
        { revoke_keys, revoked_keys: key_ids.length, key_ids });
      return key_ids.length;
    });
    this.#told(id, "overview", "stations");
    return { ok: true, revoked_keys };
  }

  #support(id: string, gen: number, now = nowSeconds()) {
    const row = this.#db.one("SELECT name, status, platform_access_until, platform_access_gen FROM orgs WHERE id = ?", id);
    if (!row || row.status !== "active" || Number(row.platform_access_gen ?? 0) !== gen) return fail(401, "platform_access_ended");
    return { name: row.name as string, platform_access_until: platformAccessUntil(row, now) ?? fail(401, "platform_access_ended") };
  }

  supportMe(id: string, gen: number) {
    return { platform_access_until: this.#support(id, gen).platform_access_until };
  }

  supportOrgSummary(id: string, gen: number): OrgSummary {
    return { id, name: this.#support(id, gen).name, status: "active", roles: ["admin"] };
  }

  async createOrgSupportSession(sub: string, email: string, id: string, by: string) {
    requirePlatformAccess(this.#org(id), nowSeconds());
    const code = "sfsc_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await digest(code);
    const expires_at = this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      const row = this.#org(id);
      const until = requirePlatformAccess(row, now);
      const gen = Number(row.platform_access_gen ?? 0);
      const expires = Math.min(now + 60, until);
      this.#db.run("DELETE FROM org_support_codes WHERE expires_at <= ?", now);
      this.#db.run(`INSERT INTO org_support_codes (code_hash, org, operator_sub, operator_email, expires_at, created_at, audit_by, gen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, hash, id, sub, email, expires, now, by, gen);
      return expires;
    });
    return { code, org: id, expires_at };
  }

  exchangeOrgSupportCode(hash: string) {
    // Commit consumption even when the code expired or the org was suspended.
    const result = this.#db.ctx.storage.transactionSync(() => {
      const code = this.#db.one("SELECT * FROM org_support_codes WHERE code_hash = ?", hash);
      this.#db.run("DELETE FROM org_support_codes WHERE code_hash = ?", hash);
      const now = nowSeconds();
      if (!code || (code.expires_at as number) <= now) return "invalid_support_code";
      const org = code.org as string;
      const row = this.#db.one("SELECT name, status, platform_access_until, platform_access_gen FROM orgs WHERE id = ?", org);
      const until = row?.status === "active" ? platformAccessUntil(row, now) : undefined;
      const gen = Number(code.gen ?? 0);
      if (!row || until === undefined || Number(row.platform_access_gen ?? 0) !== gen) return "platform_access_ended";
      const expires_at = Math.min(now + 1800, until);
      this.#audit(org, "operator", "org.platform_access.enter", { kind: "org", id: org, label: row.name as string }, { expires_at });
      return { org, gen, operator_sub: code.operator_sub as string, operator_email: code.operator_email as string,
        audit_by: (code.audit_by ?? code.operator_email) as string, expires_at, platform_access_until: until };
    });
    if (typeof result === "string") return fail(401, result);
    this.#told(result.org, "audit");
    return result;
  }

  orgProvisionTargets(sub: string): OrgProvisionTarget[] {
    const now = nowSeconds();
    const targets: OrgProvisionTarget[] = [];
    for (const row of this.#db.rows(`SELECT o.id, o.name FROM orgs o JOIN org_members m ON m.org = o.id
      WHERE m.sub = ? AND m.status = 'active' AND o.status = 'active' ORDER BY o.name, o.id`, sub)) {
      const org = row.id as string;
      const c = controlOf(this.#db, org, sub, now);
      if (!c?.any) continue;
      const base = { org, org_name: row.name as string };
      if (can(c, "infra.manage", null) || can(c, "workspaces.manage", null)) {
        targets.push({ ...base, mode: "agent", workspace: null, workspace_name: null, pool: null, pool_name: null });
      }
      for (const [table, perm] of [["workspaces", "workspaces.manage"], ["org_pools", "infra.manage"]] as const) {
        if (!c.grants.some((g) => g.perms.includes(perm))) continue;
        for (const r of this.#db.rows(`SELECT x.id, x.name, t.path FROM ${table} x
          LEFT JOIN org_teams t ON t.org = x.org AND t.id = x.team_id WHERE x.org = ? ORDER BY x.name, x.id`, org)) {
          if (!can(c, perm, r.path as string | null)) continue;
          const id = r.id as string, name = r.name as string;
          targets.push(table === "workspaces"
            ? { ...base, mode: "agent", workspace: id, workspace_name: name, pool: null, pool_name: null }
            : { ...base, mode: "compute", workspace: null, workspace_name: null, pool: id, pool_name: name });
        }
      }
    }
    return targets;
  }

  /** The orgs an account is an active member of, with its control roles in each (as consoles from before read them). */
  orgsOf(sub: string): OrgSummary[] {
    const now = nowSeconds();
    return this.#db.rows(`SELECT o.id, o.name, o.status FROM org_members om JOIN orgs o ON o.id = om.org
      WHERE om.sub = ? AND om.status = 'active' ORDER BY o.created_at`, sub)
      .map((r) => ({ id: r.id as string, name: r.name as string, status: r.status as OrgStatus, roles: controlOf(this.#db, r.id as string, sub, now)?.roles ?? [] }));
  }

  /** An org: its whole view to its control plane; its name and what it lets a member do, to a member. Each with what the
   * caller may do in it (`my_permissions`). */
  org(sub: OrgCaller, id: string): OrgView | (OrgSummary & { allow_member_create_ws: boolean; my_permissions: OrgView["my_permissions"] }) {
    const c = this.#ctl(sub, id);
    const row = this.#org(id);
    if (c.any) return this.#view(row, c);
    return { id, name: row.name as string, status: row.status as OrgStatus, roles: [], allow_member_create_ws: flag(row.allow_member_create_ws), my_permissions: permissionsOf(c) };
  }

  /** Who holds `audit.read` over the org reads its audit log (on its own object). */
  orgRead(sub: OrgCaller, id: string): void {
    if (!can(this.#ctl(sub, id), "audit.read", null)) fail(403, "forbidden");
  }

  /** An org's name and policy, changed by who holds `org.settings.write`. Guests a policy no longer lets in go at once. */
  updateOrg(sub: OrgCaller, id: string, input: Record<string, unknown>): OrgView {
    const c = this.#writer(sub, id);
    this.#need(c, "org.settings.write", null);
    const row = this.#org(id);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const set = guardrailsOf(input);
    if (input.allow_member_create_ws !== undefined) set.allow_member_create_ws = asFlag(input.allow_member_create_ws);
    if (name === undefined && Object.keys(set).length === 0) fail(400, "invalid_request");
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE orgs SET name = ? WHERE id = ?", name, id);
      for (const [column, value] of Object.entries(set)) this.#db.run(`UPDATE orgs SET ${column} = ? WHERE id = ?`, value as string | number, id);
      if (set.guests_policy !== undefined) moved = this.#dropGuests(id, null);
      this.#audit(id, sub, "org.update", { kind: "org", id, label: name ?? (row.name as string) }, { ...(name !== undefined ? { name } : {}), ...set });
    });
    this.#announce(moved);
    // (its workspaces' views say its name and what its guardrails let them do: told to their people at once)
    const guardrails = set.guests_policy !== undefined || set.xshare_policy !== undefined || set.allow_byod_station !== undefined;
    if (name !== undefined || guardrails) for (const w of this.#db.rows("SELECT id FROM workspaces WHERE org = ?", id)) this.#host.changed(w.id as string, true, [], null, "none");
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces");
    return this.#view(this.#org(id), c);
  }

  /** The guests of the org's workspaces (or the one `only`) its policy no longer lets in taken out, in the caller's
   * transaction, and their policies no longer naming them: each workspace's read and written once. (An override not set
   * lets none in where the org says `by_workspace`: `IS 1`, as `= 1` of a NULL would leave its guests in.) */
  #dropGuests(org: string, only: string | null): Moved[] {
    const byWs = new Map<string, string[]>();
    for (const r of this.#db.rows(`SELECT m.workspace, m.sub FROM members m JOIN workspaces w ON w.id = m.workspace JOIN orgs o ON o.id = w.org
      WHERE w.org = ? AND m.source = 'guest'${only ? " AND w.id = ?" : ""}
      AND NOT (o.guests_policy = 'allow' OR (o.guests_policy = 'by_workspace' AND w.allow_guests_override IS 1))`, ...(only ? [org, only] : [org]))) {
      let list = byWs.get(r.workspace as string);
      if (!list) byWs.set(r.workspace as string, (list = []));
      list.push(r.sub as string);
    }
    if (byWs.size === 0) return [];
    const policies = new Map(this.#db.rows("SELECT id, ui_config FROM workspaces WHERE id IN (SELECT value FROM json_each(?)) AND ui_config IS NOT NULL", JSON.stringify([...byWs.keys()]))
      .map((r) => [r.id as string, r]));
    const out: Moved[] = [];
    for (const [ws, subs] of byWs) {
      this.#db.run("DELETE FROM members WHERE workspace = ? AND sub IN (SELECT value FROM json_each(?))", ws, JSON.stringify(subs));
      let shared = false;
      for (const sub of subs) {
        this.#host.revoke(ws, "sub", sub);
        if (this.#host.rigsGone(ws, sub)) shared = true;
      }
      const policy = policies.get(ws);
      if (policy) this.#unnameUsers([policy], new Set(subs));
      out.push({ ws, added: [], removed: subs, changed: [], shared });
    }
    return out;
  }

  // ── its teams ───────────────────────────────────────────────────────

  orgTeams(sub: OrgCaller, id: string): OrgTeamView[] {
    const c = this.#reader(sub, id);
    const { join, move } = this.#selfBlocked(c, id, sub);
    return this.#teams(id).map((t) => ({ ...t, self_blocked_subs: [...(join.get(t.id) ?? [])].sort(), self_move_blocked: [...(move.get(t.id) ?? [])].sort() }));
  }

  /**
   * Writing nothing, what `#guardSelf` would refuse the caller, checked by `#selfRefusal` as each change
   * would leave its accounts: `join`, for each team, which of them put into it (as joining it or an invitation of
   * their email would: every account of the email but a suspended one, one not in the org too); `move`, for each team
   * holding an active one in its subtree, which parents it may not be moved under (its people of it leaving the line
   * above it for the new one's). Built from one read of the rules on teams, of the teams and of the caller's accounts.
   */
  #selfBlocked(c: Control, org: string, sub: OrgCaller): { join: Map<string, Set<string>>; move: Map<string, Set<string>> } {
    const join = new Map<string, Set<string>>();
    const move = new Map<string, Set<string>>();
    // (one managing every workspace of the org for good is refused none: nothing read)
    if (can(c, "workspaces.manage", null) && maxExpiry(c, "workspaces.manage", null) === null) return { join, move };
    const now = nowSeconds();
    const mine = [...this.#mine(sub)];
    const status = new Map(this.#db.rows("SELECT sub, status FROM org_members WHERE org = ? AND sub IN (SELECT value FROM json_each(?))", org, JSON.stringify(mine))
      .map((r) => [r.sub as string, r.status as string]));
    const eligible = mine.filter((m) => status.get(m) !== "suspended");
    const active = mine.filter((m) => status.get(m) === "active");
    if (eligible.length === 0) return { join, move };
    type Held = Rule & { ws: string };
    const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
      let list = map.get(key);
      if (!list) map.set(key, (list = []));
      list.push(value);
    };
    // (every rule in force over a workspace on a team, and on one of the caller's accounts: one read each)
    const byTeam = new Map<string, Held[]>();
    const byUser = new Map<string, Held[]>();
    for (const r of this.#db.rows(`SELECT principal_type AS kind, principal_id AS who, scope_id AS ws, CASE role_id WHEN 'ws_admin' THEN 'admin' ELSE 'member' END AS role, expires_at, reason
        FROM org_role_bindings WHERE org = ? AND scope_type = 'workspace' AND role_id IN ('ws_admin', 'ws_member') AND (expires_at IS NULL OR expires_at > ?)
        AND (principal_type = 'team' OR principal_id IN (SELECT value FROM json_each(?)))`, org, now, JSON.stringify(mine))) {
      const rule = { ws: r.ws as string, role: r.role as "admin" | "member", expires_at: (r.expires_at as number | null) ?? null, reason: (r.reason as string | null) ?? "" };
      push(r.kind === "team" ? byTeam : byUser, r.who as string, rule);
    }
    if (byTeam.size === 0) return { join, move };
    const wsPath = new Map(this.#db.rows("SELECT w.id, t.path FROM workspaces w LEFT JOIN org_teams t ON t.org = w.org AND t.id = w.team_id WHERE w.org = ?", org)
      .map((r) => [r.id as string, (r.path as string | null) ?? null]));
    const teams = this.#db.rows("SELECT id, parent_id, path FROM org_teams WHERE org = ?", org).map((r) => ({ id: r.id as string, parent: (r.parent_id as string | null) ?? null, path: r.path as string }));
    const pathOf = new Map(teams.map((t) => [t.id, t.path]));
    const teamsOf = new Map<string, string[]>();
    for (const r of this.#db.rows("SELECT sub, team_id FROM org_team_members WHERE org = ? AND sub IN (SELECT value FROM json_each(?))", org, JSON.stringify(mine))) push(teamsOf, r.sub as string, r.team_id as string);
    // (a team's line, itself last: the ids its path is made of)
    const line = (path: string) => path.split("/").filter(Boolean);
    /** The rules over `ws` letting in `m` as one of `held` (teams with their lines) and by its own (`accessOf`). */
    const rulesOf = (m: string, held: Iterable<string>, ws: string): Rule[] => [
      ...(byUser.get(m) ?? []).filter((r) => r.ws === ws),
      ...[...held].flatMap((t) => (byTeam.get(t) ?? []).filter((r) => r.ws === ws)),
    ];
    const heldNow = new Map(mine.map((m) => [m, new Set((teamsOf.get(m) ?? []).flatMap((t) => line(pathOf.get(t) ?? "")))]));
    /** How `m` is let into `ws` now: none but as an active member of the org. */
    const stayOf = (m: string, ws: string): Stay | undefined => {
      if (status.get(m) !== "active") return undefined;
      const allRules = rulesOf(m, heldNow.get(m)!, ws);
      if (allRules.length === 0) return undefined;
      const adminRules = allRules.filter((r) => r.role === "admin");
      return { adminExp: latest(adminRules), anyExp: latest(allRules), adminRules, allRules };
    };
    /** Whether `m`, of the teams `then` after a change (with their lines), would be refused by `#guardSelf`. */
    const refused = (m: string, then: Set<string>) => {
      const spaces = new Set<string>();
      for (const t of then) if (!heldNow.get(m)!.has(t)) for (const r of byTeam.get(t) ?? []) spaces.add(r.ws);
      for (const ws of spaces) {
        if (this.#selfRefusal(c, wsPath.get(ws) ?? null, selfGiving(stayOf(m, ws), rulesOf(m, then, ws)))) return true;
      }
      return false;
    };
    for (const t of teams) {
      const ids = line(t.path);
      if (!ids.some((x) => byTeam.has(x))) continue;
      for (const m of eligible) {
        if (!refused(m, new Set([...heldNow.get(m)!, ...ids]))) continue;
        let set = join.get(t.id);
        if (!set) join.set(t.id, (set = new Set()));
        set.add(m);
      }
    }
    // Moves: a team holding one of the caller's active accounts in its subtree, under each other parent; its teams
    // there under `dest`'s line after it, the rest as they are (the old parent's rules gone where nothing else holds them).
    for (const s of teams) {
      const inside = active.filter((m) => (teamsOf.get(m) ?? []).some((t) => (pathOf.get(t) ?? "").startsWith(s.path)));
      if (inside.length === 0) continue;
      const tail = s.path.length - s.id.length - 1;
      for (const dest of teams) {
        if (dest.path.startsWith(s.path) || dest.id === s.parent) continue;
        const blocked = inside.some((m) => {
          const then = new Set<string>();
          for (const t of teamsOf.get(m) ?? []) {
            const p = pathOf.get(t) ?? "";
            for (const x of p.startsWith(s.path) ? [...line(dest.path), ...line(p.slice(tail))] : line(p)) then.add(x);
          }
          return refused(m, then);
        });
        if (!blocked) continue;
        let set = move.get(s.id);
        if (!set) move.set(s.id, (set = new Set()));
        set.add(dest.id);
      }
    }
    return { join, move };
  }

  #teamView(org: string, team: string): OrgTeamView {
    return this.#teams(org).find((t) => t.id === team)!;
  }

  /** The org's teams, root first along each branch (by path), in three reads whatever their number. */
  #teams(org: string): OrgTeamView[] {
    const counts = new Map(this.#db.rows("SELECT team_id, COUNT(*) AS n FROM org_team_members WHERE org = ? GROUP BY team_id", org).map((r) => [r.team_id as string, r.n as number]));
    const now = nowSeconds();
    // (what deleting each takes, as `deleteTeam` counts it, to whoever reads: the count alone, never which they are)
    const bound = new Map(this.#db.rows(`SELECT x.team, COUNT(DISTINCT x.id) AS n FROM (
        SELECT principal_id AS team, id FROM org_role_bindings WHERE org = ? AND principal_type = 'team' AND (expires_at IS NULL OR expires_at > ?)
        UNION ALL SELECT scope_id AS team, id FROM org_role_bindings WHERE org = ? AND scope_type = 'team' AND (expires_at IS NULL OR expires_at > ?)
      ) x GROUP BY x.team`, org, now, org, now).map((r) => [r.team as string, r.n as number]));
    return this.#db.rows("SELECT id, parent_id, path, depth, name, manager_sub, created_at FROM org_teams WHERE org = ? ORDER BY path", org)
      .map((r) => ({ id: r.id as string, parent_id: (r.parent_id as string | null) ?? null, path: r.path as string, depth: r.depth as number, name: r.name as string, manager_sub: (r.manager_sub as string | null) ?? null, created_at: r.created_at as number, members: counts.get(r.id as string) ?? 0, bindings: bound.get(r.id as string) ?? 0 }));
  }

  #managerOf(org: string, value: unknown): string | null {
    if (value === undefined || value === null) return null;
    return this.#db.one("SELECT sub FROM org_members WHERE org = ? AND sub = ?", org, idOf(value))?.sub as string ?? fail(404, "member_not_found");
  }

  /** A team made under `parent_id` (none: a root), by who holds `people.manage` over its parent (a root: the org). */
  createTeam(sub: OrgCaller, id: string, input: Record<string, unknown>): OrgTeamView {
    const c = this.#writer(sub, id);
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const parent = input.parent_id === undefined || input.parent_id === null ? null : this.#team(id, input.parent_id);
    this.#need(c, "people.manage", parent?.path ?? null);
    const depth = parent ? (parent.depth as number) + 1 : 0;
    if (depth > MAX_TEAM_DEPTH) fail(400, "team_depth_exceeded");
    const manager = this.#managerOf(id, input.manager_sub);
    const team = `t_${ulid()}`;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO org_teams (org, id, parent_id, path, depth, name, manager_sub, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, team, parent?.id ?? null, `${(parent?.path as string | undefined) ?? "/"}${team}/`, depth, name, manager, nowSeconds());
      this.#audit(id, sub, "org.team.create", { kind: "team", id: team, label: name }, { parent_id: parent?.id ?? null });
    });
    this.#told(id, "teams");
    return this.#teamView(id, team);
  }

  /**
   * A team renamed or its manager named (by who holds `people.manage` over it), or moved under another (`parent_id`,
   * null a root): by who holds it over both its parent and the new one, may give all the new parent brings it and take
   * all the old one gave (`#guardInherit`), and, where workspaces or pools belong to the team or one under it, holds
   * `workspaces.manage` or `infra.manage` over both parents too (what is moved changes hands); never under itself
   * (`team_cycle`) nor deeper than MAX_TEAM_DEPTH with all under it (`team_depth_exceeded`).
   */
  async updateTeam(sub: OrgCaller, id: string, team: string, input: Record<string, unknown>): Promise<OrgTeamView> {
    const c = this.#writer(sub, id);
    const t = this.#team(id, team);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const manager = input.manager_sub === undefined ? undefined : this.#managerOf(id, input.manager_sub);
    const moving = input.parent_id !== undefined && (input.parent_id ?? null) !== ((t.parent_id as string | null) ?? null);
    if (name === undefined && manager === undefined && !moving) fail(400, "invalid_request");
    this.#need(c, "people.manage", t.path);
    let gained: string[] = [];
    let lost: string[] = [];
    let move: { path: string; delta: number; parent: string | null } | null = null;
    if (moving) {
      const parent = input.parent_id === null ? null : this.#team(id, input.parent_id);
      const old = t.parent_id === null ? null : this.#team(id, t.parent_id);
      this.#need(c, "people.manage", old?.path ?? null);
      this.#need(c, "people.manage", parent?.path ?? null);
      if (parent && (parent.path as string).startsWith(t.path as string)) fail(409, "team_cycle");
      const depth = parent ? (parent.depth as number) + 1 : 0;
      const deepest = this.#db.one(`SELECT MAX(depth) AS d FROM org_teams WHERE org = ? AND path >= ? AND path < ?`, id, t.path, pathEnd(t.path as string))!.d as number;
      if (deepest - (t.depth as number) + depth > MAX_TEAM_DEPTH) fail(400, "team_depth_exceeded");
      // (its workspaces and pools go with it: out of the old parent's managers' hands, into the new one's)
      const holds = this.#db.one(`SELECT EXISTS (SELECT 1 FROM workspaces w JOIN org_teams s ON s.org = w.org AND s.id = w.team_id WHERE w.org = ? AND s.path >= ? AND s.path < ?) AS ws,
        EXISTS (SELECT 1 FROM org_pools p JOIN org_teams s ON s.org = p.org AND s.id = p.team_id WHERE p.org = ? AND s.path >= ? AND s.path < ?) AS pools`,
        id, t.path, pathEnd(t.path as string), id, t.path, pathEnd(t.path as string))!;
      for (const [perm, held] of [["workspaces.manage", holds.ws], ["infra.manage", holds.pools]] as const) {
        if (held !== 1) continue;
        this.#need(c, perm, old?.path ?? null);
        this.#need(c, perm, parent?.path ?? null);
      }
      const before = new Set(lineage(this.#db, id, t.path as string).map((a) => a.id).filter((a) => a !== team));
      const after = new Set(parent ? lineage(this.#db, id, parent.path as string).map((a) => a.id) : []);
      gained = [...after].filter((a) => !before.has(a));
      lost = [...before].filter((a) => !after.has(a));
      // (what it leaves is taken from its people as much as what it gains is given them: both only by one who may)
      this.#guardInherit(c, gained, true);
      this.#guardInherit(c, lost, false);
      move = { path: `${(parent?.path as string | undefined) ?? "/"}${team}/`, delta: depth - (t.depth as number), parent: parent?.id as string ?? null };
    }
    let moved: Moved[] = [];
    let entered: Intervention[] = [];
    const mine = this.#mine(sub);
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE org_teams SET name = ? WHERE org = ? AND id = ?", name, id, team);
      if (manager !== undefined) this.#db.run("UPDATE org_teams SET manager_sub = ? WHERE org = ? AND id = ?", manager, id, team);
      if (move) {
        const old = t.path as string;
        const now = nowSeconds();
        const touched = workspacesNaming(this.#db, id, [...gained, ...lost]);
        const before = this.#targets(id, touched, mine, now);
        this.#db.run("UPDATE org_teams SET parent_id = ? WHERE org = ? AND id = ?", move.parent, id, team);
        this.#db.run(`UPDATE org_teams SET path = ? || substr(path, ?), depth = depth + ? WHERE org = ? AND path >= ? AND path < ?`,
          move.path, old.length + 1, move.delta, id, old, pathEnd(old));
        entered = this.#guardSelf(c, mine, before, now);
        moved = this.#projectAll(id, touched, now);
        // (its people may have been owners by a team it is no longer under)
        if (lost.length > 0) this.#keepAnOwner(id);
      }
      this.#audit(id, sub, move ? "org.team.move" : "org.team.update", { kind: "team", id: team, label: name ?? (t.name as string) },
        { ...(name !== undefined ? { name } : {}), ...(manager !== undefined ? { manager_sub: manager } : {}), ...(move ? { parent_id: move.parent, was: t.parent_id } : {}), ...(entered.length > 0 ? { self_included: entered.map((e) => e.ws) } : {}) });
    });
    this.#announce(moved);
    if (move) this.#uiTeamsMoved(id, null);
    for (const step of entered) this.#notifyIntervention(id, auditBy(sub), mine, step);
    this.#told(id, "teams", ...(moved.length > 0 ? (["access", "workspaces"] as const) : []));
    await this.#host.delivered();
    return this.#teamView(id, team);
  }

  /**
   * A team with none under it deleted, by who holds `people.manage` over its parent: its people leave what it and every
   * team above it let them into, and the bindings naming it (as principal or as scope) go, as taking each of them back
   * would, only by one who may (`#guardInherit`, `#mayBind`). Its workspaces and pools become the org's, by one who
   * manages them over the org.
   */
  async deleteTeam(sub: OrgCaller, id: string, team: string): Promise<void> {
    const c = this.#writer(sub, id);
    const t = this.#team(id, team);
    this.#need(c, "people.manage", t.parent_id === null ? null : this.#team(id, t.parent_id).path);
    if (this.#db.one("SELECT 1 AS x FROM org_teams WHERE org = ? AND parent_id = ?", id, team)) fail(409, "team_has_children");
    const line = lineage(this.#db, id, t.path as string).map((a) => a.id);
    this.#guardInherit(c, line, false);
    for (const b of this.#db.rows("SELECT role_id, scope_type, scope_id, principal_type FROM org_role_bindings WHERE org = ? AND scope_type = 'team' AND scope_id = ?", id, team) as Held[]) {
      this.#mayBind(c, this.#roleOfKept(id, b), this.#scopeOfKept(id, b), b.principal_type, undefined);
    }
    const holds = this.#db.one("SELECT EXISTS (SELECT 1 FROM workspaces WHERE org = ? AND team_id = ?) AS ws, EXISTS (SELECT 1 FROM org_pools WHERE org = ? AND team_id = ?) AS pools", id, team, id, team)!;
    if (holds.ws === 1) this.#need(c, "workspaces.manage", null);
    if (holds.pools === 1) this.#need(c, "infra.manage", null);
    let moved: Moved[] = [];
    const people = this.#db.rows("SELECT sub FROM org_team_members WHERE org = ? AND team_id = ?", id, team).map((r) => r.sub as string);
    const unnamed: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const touched = workspacesNaming(this.#db, id, line);
      // (no workspace's policy names it after: an audience naming no one else is off, or its managers' alone)
      for (const r of this.#db.rows("SELECT id, ui_config FROM workspaces WHERE org = ? AND ui_config IS NOT NULL", id)) {
        const policy = parseUiPolicy(r.ui_config);
        const next = policyWithoutTeam(policy, team);
        if (next === undefined) continue;
        this.#db.run("UPDATE workspaces SET ui_config = ? WHERE id = ?", next ? JSON.stringify(next) : null, r.id);
        unnamed.push(r.id as string);
      }
      // (what it took with it, counted before it goes: the audit says what deleting it did)
      const impact = {
        removed_members: this.#db.one("SELECT COUNT(*) AS n FROM org_team_members WHERE org = ? AND team_id = ?", id, team)!.n as number,
        removed_bindings: this.#db.one("SELECT COUNT(DISTINCT id) AS n FROM org_role_bindings WHERE org = ? AND ((principal_type = 'team' AND principal_id = ?) OR (scope_type = 'team' AND scope_id = ?))", id, team, team)!.n as number,
        unassigned_workspaces: this.#db.rows("SELECT id FROM workspaces WHERE org = ? AND team_id = ? ORDER BY id", id, team).map((r) => r.id as string),
        unassigned_pools: this.#db.rows("SELECT id FROM org_pools WHERE org = ? AND team_id = ? ORDER BY id", id, team).map((r) => r.id as string),
      };
      this.#db.run("DELETE FROM org_team_members WHERE org = ? AND team_id = ?", id, team);
      this.#db.run("DELETE FROM org_role_bindings WHERE org = ? AND ((principal_type = 'team' AND principal_id = ?) OR (scope_type = 'team' AND scope_id = ?))", id, team, team);
      this.#db.run("UPDATE workspaces SET team_id = NULL WHERE org = ? AND team_id = ?", id, team);
      this.#db.run("UPDATE org_pools SET team_id = NULL WHERE org = ? AND team_id = ?", id, team);
      this.#db.run("DELETE FROM org_teams WHERE org = ? AND id = ?", id, team);
      // (its owners may have been owners by it alone)
      this.#keepAnOwner(id);
      moved = this.#projectAll(id, touched);
      this.#audit(id, sub, "org.team.delete", { kind: "team", id: team, label: t.name as string }, { ...impact, ...(unnamed.length > 0 ? { ui_config_workspaces: unnamed } : {}) });
    });
    this.#announce(moved);
    // (its people are told to read the workspaces its policies named it in again: the view as told is worked out from
    // their departments as they are now, the deleted one's people seeing no change of what was turned off for them)
    for (const ws of unnamed) this.#host.changed(ws, true, [], null, "none");
    if (unnamed.length > 0 && people.length > 0) {
      const inWs = new Map<string, string[]>();
      for (const r of this.#db.rows("SELECT workspace, sub FROM members WHERE workspace IN (SELECT value FROM json_each(?)) AND sub IN (SELECT value FROM json_each(?))", JSON.stringify(unnamed), JSON.stringify(people))) {
        let list = inWs.get(r.workspace as string);
        if (!list) inWs.set(r.workspace as string, (list = []));
        list.push(r.sub as string);
      }
      for (const [ws, told] of inWs) this.#host.tell(told, LIST, { type: "workspace", id: ws });
    }
    this.#uiTeamsMoved(id, people, unnamed);
    this.#told(id, "teams", "grants", "bindings", "workspaces", "pools", "access", "members");
    await this.#host.delivered();
  }

  /** One of the org's people into a team (`on`) or out of it, by who holds `people.manage` over the team and may give or
   * take every control-plane binding it inherits; into workspaces its bindings open, the caller themselves only where
   * it manages them (`#guardSelf`). */
  async setTeamMember(sub: OrgCaller, id: string, team: string, target: string, on: boolean): Promise<OrgTeamView> {
    const c = this.#writer(sub, id);
    if (on && c.support && this.#mine(sub).has(target)) fail(403, "platform_admin_self_grant_forbidden");
    const t = this.#team(id, team);
    this.#db.one("SELECT 1 AS x FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    this.#need(c, "people.manage", t.path);
    const line = lineage(this.#db, id, t.path as string).map((a) => a.id);
    this.#guardInherit(c, line, on);
    let moved: Moved[] = [];
    let entered: Intervention[] = [];
    const mine = this.#mine(sub);
    this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      const touched = workspacesNaming(this.#db, id, line);
      const before = on ? this.#targets(id, touched, mine, now) : null;
      if (on) this.#db.run("INSERT INTO org_team_members (org, team_id, sub, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", id, team, target, now);
      else this.#db.run("DELETE FROM org_team_members WHERE org = ? AND team_id = ? AND sub = ?", id, team, target);
      if (before) entered = this.#guardSelf(c, mine, before, now);
      if (!on) this.#keepAnOwner(id);
      moved = this.#projectAll(id, touched, now);
      this.#audit(id, sub, on ? "org.team.member_add" : "org.team.member_remove", { kind: "team", id: team, label: t.name as string }, { sub: target, ...(entered.length > 0 ? { self_included: entered.map((e) => e.ws) } : {}) });
    });
    this.#announce(moved);
    this.#uiTeamsMoved(id, [target]);
    for (const step of entered) this.#notifyIntervention(id, auditBy(sub), mine, step);
    this.#told(id, "teams", "members", "access");
    await this.#host.delivered();
    return this.#teamView(id, team);
  }

  // ── its people ──────────────────────────────────────────────────────

  /** An org's people, each with their teams and the workspaces of the org they are in; emails invited too. */
  orgMembers(sub: OrgCaller, id: string): OrgMemberView[] {
    this.#reader(sub, id);
    const teams = new Map<string, string[]>();
    for (const r of this.#db.rows("SELECT sub, team_id FROM org_team_members WHERE org = ? ORDER BY team_id", id)) {
      teams.set(r.sub as string, [...(teams.get(r.sub as string) ?? []), r.team_id as string]);
    }
    const inWorkspaces = new Map<string, { id: string; role: Role }[]>();
    for (const r of this.#db.rows("SELECT m.sub, w.id, m.role FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.source = 'iam' ORDER BY w.created_at, w.id", id)) {
      inWorkspaces.set(r.sub as string, [...(inWorkspaces.get(r.sub as string) ?? []), { id: r.id as string, role: r.role as Role }]);
    }
    // (what offboarding each takes, to whoever reads: the count alone, never which workspaces or roles)
    const bound = new Map(this.#db.rows("SELECT principal_id, COUNT(*) AS n FROM org_role_bindings WHERE org = ? AND principal_type = 'user' AND (expires_at IS NULL OR expires_at > ?) GROUP BY principal_id", id, nowSeconds())
      .map((r) => [r.principal_id as string, r.n as number]));
    const members = this.#db.rows(`SELECT om.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name, om.status, om.added_by, om.added_at
      FROM org_members om LEFT JOIN users u ON u.sub = om.sub WHERE om.org = ? ORDER BY om.added_at, om.sub`, id)
      .map((r): OrgMemberView => ({ sub: r.sub as string, email: r.email as string, name: r.name as string, status: r.status as OrgStatus, added_by: r.added_by as string, added_at: r.added_at as number, teams: teams.get(r.sub as string) ?? [], workspaces: inWorkspaces.get(r.sub as string) ?? [], direct_bindings: bound.get(r.sub as string) ?? 0 }));
    const pending = this.#db.rows("SELECT email, initial_teams_json, initial_role_id, added_by, added_at FROM org_invited WHERE org = ? ORDER BY added_at, email", id)
      .map((r): OrgMemberView => ({ sub: null, email: r.email as string, name: "", status: "pending", added_by: r.added_by as string, added_at: r.added_at as number, teams: JSON.parse(r.initial_teams_json as string) as string[], ...(r.initial_role_id === "owner" ? { control_role: "owner" as const, initial_role_id: "owner" as const } : {}), workspaces: [], direct_bindings: 0 }));
    return [...members, ...pending];
  }

  /**
   * People added to the org by email, into `teams` at once if given: an account's membership now, else an invitation
   * its first sign-in takes up. Who holds `people.manage` over the org adds anyone; over a team's subtree into its
   * teams alone, as `setTeamMember` does. The pool keeps a seat for each new one.
   */
  async addOrgMembers(sub: OrgCaller, id: string, input: Record<string, unknown>, operator = false): Promise<{ joined: string[]; invited: string[]; already: string[]; suspended: string[] }> {
    const c = operator ? null : this.#writer(sub, id);
    const row = this.#org(id);
    const rowActor = operator ? orgActor(id) : rowBy(sub, id);
    if (operator) requirePlatformAccess(row, nowSeconds());
    const emails = emailsOf(input.emails);
    if (typeof sub !== "string") {
      const mine = this.#mine(sub);
      if (emails.some((e) => e === sub.email.toLowerCase() || this.#db.byEmail(e).some((a) => mine.has(a)))) fail(403, "platform_admin_self_grant_forbidden");
    }
    const teams = (Array.isArray(input.teams) ? input.teams : input.teams === undefined ? [] : fail(400, "invalid_request")).map((t) => this.#team(id, t));
    if (c && teams.length === 0) this.#need(c, "people.manage", null);
    const line = new Set<string>();
    for (const t of teams) {
      if (c) this.#need(c, "people.manage", t.path);
      for (const a of lineage(this.#db, id, t.path as string)) line.add(a.id);
    }
    if (c) this.#guardInherit(c, [...line], true);
    if (orgSeats(this.#db, id, emails) > (row.max_seats as number)) fail(429, "org_seats_full");
    const teamIds = [...new Set(teams.map((t) => t.id as string))];
    const joined: string[] = [];
    const invited: string[] = [];
    const already: string[] = [];
    const suspended: string[] = [];
    const subs: string[] = [];
    let moved: Moved[] = [];
    let entered: Intervention[] = [];
    const mine = this.#mine(sub);
    this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      const touched = workspacesNaming(this.#db, id, line);
      const before = this.#targets(id, touched, mine, now);
      for (const email of emails) {
        const accounts = this.#db.byEmail(email);
        if (accounts.length === 0) {
          const kept = this.#db.one("SELECT initial_teams_json, initial_team_inviters_json, added_by FROM org_invited WHERE org = ? AND email = ?", id, email);
          const was = kept ? (JSON.parse(kept.initial_teams_json as string) as string[]) : [];
          const all = [...new Set([...was, ...teamIds])];
          // (each team keeps who invited into it, checked for their own at the first sign-in: one inviting again, who may
          // now, stands for it)
          const inviters = invitersOf(kept?.initial_team_inviters_json, was, kept?.added_by as string | undefined);
          for (const t of teamIds) inviters[t] = rowActor;
          this.#db.run(`INSERT INTO org_invited (org, email, initial_teams_json, initial_team_inviters_json, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (org, email) DO UPDATE SET initial_teams_json = excluded.initial_teams_json, initial_team_inviters_json = excluded.initial_team_inviters_json`,
            id, email, JSON.stringify(all), JSON.stringify(inviters), rowActor, now);
          invited.push(email);
          continue;
        }
        let fresh = false;
        let active = false;
        for (const account of accounts) {
          const member = this.#db.one("SELECT status FROM org_members WHERE org = ? AND sub = ?", id, account);
          // (a suspended member is put in no team by being added again: one restores them first, `setOrgMemberStatus`)
          if (member?.status === "suspended") continue;
          if (!member) {
            this.#db.run("INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, ?, 'active', ?, ?)", id, account, rowActor, now);
            fresh = true;
          }
          active = true;
          for (const team of teamIds) this.#db.run("INSERT INTO org_team_members (org, team_id, sub, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", id, team, account, now);
          subs.push(account);
        }
        (!active ? suspended : fresh ? joined : already).push(email);
      }
      if (c) entered = this.#guardSelf(c, mine, before, now);
      moved = this.#projectAll(id, touched, now);
      this.#audit(id, operator ? "operator" : sub, operator ? "org.member.import" : "org.member.add", { kind: "org", id, label: row.name as string }, { emails, teams: teamIds, ...(entered.length > 0 ? { self_included: entered.map((e) => e.ws) } : {}) });
    });
    this.#announce(moved);
    if (teamIds.length > 0) this.#uiTeamsMoved(id, subs);
    for (const step of entered) this.#notifyIntervention(id, auditBy(sub), mine, step);
    if (subs.length > 0) this.#host.tell(subs, { type: "org", id, lists: ["overview"] });
    this.#told(id, "overview", "members", "teams", "access");
    await this.#host.delivered();
    return { joined, invited, already, suspended };
  }

  /**
   * Refuses suspending, letting back or offboarding `target` (RFD v4.1 §4.5) to one not holding `people.manage` over
   * the org, or who could not take back (or, letting back: give) each control-plane binding holding for them, their
   * own or their teams': HR suspends no admin it could not have made. An owner, by an owner alone. Who is let into
   * workspaces follows the people, as `setTeamMember` has it.
   */
  #mayHandle(c: Control, target: string, giving: boolean): void {
    this.#need(c, "people.manage", null);
    const held = this.#db.rows(`SELECT b.role_id, b.scope_type, b.scope_id, b.principal_type, b.expires_at FROM org_role_bindings b
      WHERE b.org = ? AND b.scope_type IN ('org', 'team') AND (b.expires_at IS NULL OR b.expires_at > ?) AND ((b.principal_type = 'user' AND b.principal_id = ?)
        OR (b.principal_type = 'team' AND EXISTS (SELECT 1 FROM org_teams g JOIN org_teams t ON t.org = g.org AND t.path >= g.path AND t.path < substr(g.path, 1, length(g.path) - 1) || '0'
          JOIN org_team_members tm ON tm.org = g.org AND tm.team_id = t.id AND tm.sub = ? WHERE g.org = b.org AND g.id = b.principal_id)))`, c.org, nowSeconds(), target, target) as Held[];
    if (held.some((b) => b.role_id === "owner") && !c.owner) fail(403, "forbidden");
    for (const b of held) this.#mayBind(c, this.#roleOfKept(c.org, b), this.#scopeOfKept(c.org, b), b.principal_type, giving ? b.expires_at : undefined);
  }

  // The authorized write's result, including when the caller just suspended themselves.
  // Read only that member and their IAM workspaces, in the same order as orgMembers.
  #memberView(id: string, target: string): OrgMemberView {
    const row = this.#db.one(`SELECT om.status, om.added_by, om.added_at, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name,
        (SELECT COUNT(*) FROM org_role_bindings WHERE org = ? AND principal_type = 'user' AND principal_id = ?
          AND (expires_at IS NULL OR expires_at > ?)) AS direct_bindings
      FROM org_members om LEFT JOIN users u ON u.sub = om.sub WHERE om.org = ? AND om.sub = ?`, id, target, nowSeconds(), id, target)!;
    const teams = this.#db.rows("SELECT team_id FROM org_team_members WHERE org = ? AND sub = ? ORDER BY team_id", id, target)
      .map(r => r.team_id as string);
    const workspaces = this.#db.rows(`SELECT w.id, m.role FROM members m JOIN workspaces w ON w.id = m.workspace
      WHERE m.sub = ? AND w.org = ? AND m.source = 'iam' ORDER BY w.created_at, w.id`, target, id)
      .map(r => ({ id: r.id as string, role: r.role as Role }));
    return {
      sub: target, email: row.email as string, name: row.name as string, status: row.status as OrgStatus,
      added_by: row.added_by as string, added_at: row.added_at as number, teams, workspaces, direct_bindings: row.direct_bindings as number,
    };
  }

  /** An org member's membership suspended (out of every workspace of the org at once) or active again (`#mayHandle`). */
  async updateOrgMember(sub: OrgCaller, id: string, target: string, input: Record<string, unknown>): Promise<OrgMemberView> {
    const c = this.#writer(sub, id);
    const row = this.#org(id);
    const current = this.#db.one("SELECT status FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    const status = input.status === "active" || input.status === "suspended" ? (input.status as OrgStatus) : fail(400, "invalid_status");
    const mine = this.#mine(sub);
    if (status === "active" && c.support && mine.has(target)) fail(403, "platform_admin_self_grant_forbidden");
    this.#mayHandle(c, target, status === "active");
    let moved: Moved[] = [];
    let entered: Intervention[] = [];
    const member = this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      const touched = workspacesOfSub(this.#db, id, target);
      const before = status === "active" ? this.#targets(id, touched, mine, now) : null;
      this.#db.run("UPDATE org_members SET status = ? WHERE org = ? AND sub = ?", status, id, target);
      if (status === "suspended") this.#keepAnOwner(id);
      if (status === "active" && current.status === "suspended" && orgSeats(this.#db, id) > (row.max_seats as number)) fail(429, "org_seats_full");
      if (before) entered = this.#guardSelf(c, mine, before, now);
      moved = this.#projectAll(id, touched, now);
      // (suspended, out of the org's workspaces it is in otherwise too: a guest from before it joined, say)
      if (status === "suspended") moved.push(...this.#dropOthers(id, target));
      this.#audit(id, sub, "org.member.update", { kind: "member", id: target, label: this.#label(target) }, { status, was: current.status, ...(entered.length > 0 ? { self_included: entered.map((e) => e.ws) } : {}) });
      return this.#memberView(id, target);
    });
    this.#announce(moved);
    for (const step of entered) this.#notifyIntervention(id, auditBy(sub), mine, step);
    this.#host.tell([target], LIST, { type: "org", id, lists: ["overview"] });
    this.#told(id, "members", "access");
    await this.#host.delivered();
    return member;
  }

  /** One person out of the org's workspaces it is in other than by its rules, in the caller's transaction. */
  #dropOthers(org: string, target: string): Moved[] {
    return this.#db.rows("SELECT m.workspace FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.sub = ? AND m.source != 'iam'", org, target).map((r) => {
      const ws = r.workspace as string;
      this.#db.run("DELETE FROM members WHERE workspace = ? AND sub = ?", ws, target);
      this.#host.revoke(ws, "sub", target);
      return { ws, added: [], removed: [target], changed: [], shared: this.#host.rigsGone(ws, target) };
    });
  }

  #label(sub: string): string {
    return ((this.#db.one("SELECT email FROM users WHERE sub = ?", sub)?.email as string | undefined) ?? sub).toLowerCase();
  }

  /** An invited email taken back, with what waits for it in the org's workspaces. */
  removeOrgInvited(sub: OrgCaller, id: string, raw: string): void {
    const c = this.#writer(sub, id);
    this.#need(c, "people.manage", null);
    const email = emailsOf([raw])[0]!;
    const pending = this.#db.one("SELECT initial_role_id FROM org_invited WHERE org = ? AND email = ?", id, email) ?? fail(404, "member_not_found");
    if (pending.initial_role_id !== null && !c.owner) fail(403, "forbidden");
    const touched = this.#db.rows(`SELECT id FROM workspaces WHERE org = ? AND id IN (SELECT workspace FROM added WHERE email = ? UNION SELECT workspace FROM invitations WHERE email = ?)`, id, email, email);
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_invited WHERE org = ? AND email = ?", id, email);
      for (const table of ["added", "invitations", "added_mail_retries"]) this.#db.run(`DELETE FROM ${table} WHERE email = ? AND workspace IN (SELECT id FROM workspaces WHERE org = ?)`, email, id);
      this.#audit(id, sub, "org.member.pending_remove", { kind: "member", id: email, label: email });
    });
    for (const ws of touched) this.#host.changed(ws.id as string, false, [], null, "none");
    this.#told(id, "members", "overview");
  }

  /**
   * One person out of the org at once, in one transaction (JML's leaver), by one who may (`#mayHandle`): out of its
   * teams, the bindings naming them gone, out of every workspace of the org (by a binding or not), what waits for their
   * email there gone, their credentials there revoked and their rigs there gone; their org membership removed, or
   * suspended. Their account and every workspace of no org or of another org are left as they are.
   */
  async offboardMember(sub: OrgCaller, id: string, target: string, mode: unknown = "remove"): Promise<{ sub: string; mode: "remove" | "suspend"; workspaces: string[] }> {
    const c = this.#writer(sub, id);
    const how = mode === undefined || mode === "remove" ? "remove" : mode === "suspend" ? "suspend" : fail(400, "invalid_mode");
    this.#db.one("SELECT 1 AS x FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    this.#mayHandle(c, target, false);
    const email = this.#label(target);
    const touched = new Set(workspacesOfSub(this.#db, id, target));
    let moved: Moved[] = [];
    let unnamed: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_team_members WHERE org = ? AND sub = ?", id, target);
      this.#db.run("DELETE FROM org_role_bindings WHERE org = ? AND principal_type = 'user' AND principal_id = ?", id, target);
      this.#db.run("DELETE FROM org_invited WHERE org = ? AND email = ?", id, email);
      if (how === "remove") this.#db.run("DELETE FROM org_members WHERE org = ? AND sub = ?", id, target);
      else this.#db.run("UPDATE org_members SET status = 'suspended' WHERE org = ? AND sub = ?", id, target);
      this.#keepAnOwner(id);
      moved = [...this.#projectAll(id, touched), ...this.#dropOthers(id, target)];
      // (one let go for good is named by no policy of the org's workspaces, those they never joined too: taken back,
      // they start from what everyone has; one suspended stays named, as they are back as they were)
      if (how === "remove") unnamed = this.#unnameUsers(this.#db.rows("SELECT id, ui_config FROM workspaces WHERE org = ? AND ui_config IS NOT NULL", id), new Set([target]));
      for (const table of ["invitations", "added", "added_mail_retries"]) this.#db.run(`DELETE FROM ${table} WHERE email = ? AND workspace IN (SELECT id FROM workspaces WHERE org = ?)`, email, id);
      for (const table of ["devices", "lock_requests"]) this.#db.run(`DELETE FROM ${table} WHERE sub = ? AND workspace IN (SELECT id FROM workspaces WHERE org = ?)`, target, id);
      this.#audit(id, sub, "org.member.offboard", { kind: "member", id: target, label: email }, { mode: how, workspaces: moved.filter((m) => m.removed.length).map((m) => m.ws), ...(unnamed.length > 0 ? { ui_config_workspaces: unnamed } : {}) });
    });
    this.#host.resetDevicesSeen({ sub: target });
    this.#announce(moved);
    const announced = new Set(moved.filter((m) => m.added.length + m.removed.length + m.changed.length > 0).map((m) => m.ws));
    for (const ws of unnamed) if (!announced.has(ws)) this.#host.changed(ws, true, [], null, "none");
    this.#host.tell([target], LIST, { type: "org", id, lists: ["overview"] });
    this.#told(id, "overview", "members", "teams", "grants", "bindings", "workspaces", "access");
    await this.#host.delivered();
    return { sub: target, mode: how, workspaces: moved.filter((m) => m.removed.length > 0).map((m) => m.ws) };
  }

  /** An account signing in with an email invited to orgs: their member from now on, in the teams and role it was given
   * (workspaces.ts upsertUser). */
  joinOrgInvited(sub: string, email: string): void {
    const rows = this.#db.rows("SELECT org, initial_teams_json, initial_team_inviters_json, initial_role_id, added_by FROM org_invited WHERE email = ? AND org IN (SELECT id FROM orgs WHERE status = 'active')", email.toLowerCase());
    if (rows.length === 0) return;
    const moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      for (const r of rows) {
        const org = r.org as string;
        this.#db.run("INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, ?, 'active', ?, ?) ON CONFLICT (org, sub) DO NOTHING", org, sub, r.added_by, now);
        // (into the teams its inviter may still put people in, as `setTeamMember` would let them now: the rest skipped)
        const given = this.#db.rows("SELECT id, path FROM org_teams WHERE org = ? AND id IN (SELECT value FROM json_each(?))", org, r.initial_teams_json);
        // (each team by who invited into it, as they may now)
        const inviters = invitersOf(r.initial_team_inviters_json, JSON.parse(r.initial_teams_json as string) as string[], r.added_by as string);
        const by = new Map<string, { c: Control | null; self: boolean }>();
        const teams = given.filter((t) => {
          const who = inviters[t.id as string] ?? (r.added_by as string);
          // Platform imports grant the team on behalf of this org, independent of a personal role.
          if (who === orgActor(org)) return true;
          let x = by.get(who);
          if (!x) by.set(who, x = { c: controlOf(this.#db, org, who, now), self: this.#mine(who).has(sub) });
          return x.c !== null && this.#mayInherit(x.c, t.path as string, x.self);
        });
        const skipped = given.filter((t) => !teams.includes(t)).map((t) => t.id as string);
        for (const t of teams) this.#db.run("INSERT INTO org_team_members (org, team_id, sub, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", org, t.id, sub, now);
        // (an owner's role the operator gave, its first owner's: none of the org's people gives one by email)
        if (r.initial_role_id === "owner") {
          this.#db.run(`INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, created_at) VALUES (?, ?, 'user', ?, 'owner', 'org', ?, ?, ?)
            ON CONFLICT DO NOTHING`, `b_${ulid()}`, org, sub, org, r.added_by, now);
        }
        this.#db.run("DELETE FROM org_invited WHERE org = ? AND email = ?", org, email.toLowerCase());
        const line = teams.flatMap((t) => lineage(this.#db, org, t.path as string).map((a) => a.id));
        moved.push(...this.#projectAll(org, workspacesNaming(this.#db, org, line)));
        this.#audit(org, sub, "org.member.activate", { kind: "member", id: sub, label: email.toLowerCase() }, { teams: teams.map((t) => t.id), ...(skipped.length ? { skipped_teams: skipped } : {}), ...(r.initial_role_id ? { control_role: r.initial_role_id, initial_role_id: r.initial_role_id } : {}) });
      }
    });
    this.#announce(moved);
    for (const r of rows) this.#uiTeamsMoved(r.org as string, [sub]);
    for (const r of rows) this.#told(r.org as string, "members", "overview", "teams", "grants", "bindings", "access");
  }

  /** An account is not deleted while it is the last active owner of an org: an org keeps one to govern it. */
  orgAccountGoing(sub: string): void {
    for (const r of this.#db.rows("SELECT org FROM org_members WHERE sub = ? AND status = 'active'", sub)) {
      const owners = controlHolders(this.#db, r.org as string, nowSeconds(), "owner");
      if (owners.length === 1 && owners[0] === sub) fail(409, "last_org_owner");
    }
  }

  /** An account deleted (members.ts `deleteAccount`, inside its transaction): out of every org, its teams and the
   * bindings naming it gone, written to each org's log; no policy of any org's workspace naming it, those it was a
   * guest in alone too. The orgs to tell (those it left, those whose policies named it) and the workspaces whose
   * policies named it (their people told by the caller once it is over). */
  orgAccountGoneTx(sub: string, email: string | null): { orgs: string[]; unnamed: string[] } {
    const lower = email?.toLowerCase() ?? null;
    const orgs = this.#db.rows("SELECT org FROM org_members WHERE sub = ? UNION SELECT org FROM org_invited WHERE email = ?", sub, lower).map((r) => r.org as string);
    for (const org of orgs) this.#audit(org, sub, "org.member.account_deleted", { kind: "member", id: sub, label: lower ?? sub });
    // (one read: only a policy holding its id as a JSON string can name it)
    const named = this.#db.rows("SELECT id, org, ui_config FROM workspaces WHERE org IS NOT NULL AND ui_config IS NOT NULL AND instr(ui_config, ?) > 0", JSON.stringify(sub));
    const unnamed = this.#unnameUsers(named, new Set([sub]));
    const wrote = new Set(unnamed);
    const policyOrgs = named.filter((r) => wrote.has(r.id as string)).map((r) => r.org as string);
    this.#db.run("DELETE FROM org_team_members WHERE sub = ?", sub);
    this.#db.run("DELETE FROM org_role_bindings WHERE principal_type = 'user' AND principal_id = ?", sub);
    this.#db.run("DELETE FROM org_members WHERE sub = ?", sub);
    this.#db.run("UPDATE org_teams SET manager_sub = NULL WHERE manager_sub = ?", sub);
    if (lower) this.#db.run("DELETE FROM org_invited WHERE email = ?", lower);
    return { orgs: [...new Set([...orgs, ...policyOrgs])], unnamed };
  }

  /** The orgs an account left told, their control plane reading their people (and what their workspaces' policies
   * name) again. */
  orgsTold(orgs: string[]): void {
    for (const org of orgs) this.#told(org, "overview", "members", "teams", "grants", "bindings", "access", "workspaces");
  }

  // ── its roles ───────────────────────────────────────────────────────

  #roleView(r: RoleDef, row: Row | null = null): OrgRoleView {
    return {
      id: r.id, name: r.name, description: r.description, kind: r.kind, builtin: r.builtin, scope_kinds: [...r.scopes], permissions: [...r.permissions],
      created_by: (row?.created_by as string | undefined) ?? null, created_at: (row?.created_at as number | undefined) ?? null,
    };
  }

  /** The org's roles: the built-in ones, then its own (oldest first). */
  orgRoles(sub: OrgCaller, id: string): OrgRoleView[] {
    this.#reader(sub, id);
    const own = this.#db.rows("SELECT * FROM org_roles WHERE org = ? ORDER BY created_at, id", id);
    return [...Object.values(BUILTIN_ROLES).map((r) => this.#roleView(r)), ...own.flatMap((row) => { const r = customRole(row); return r ? [this.#roleView(r, row)] : []; })];
  }

  /** A role's scopes as given: what each of its permissions holds over, all of them if none is given. */
  #scopeKinds(v: unknown, perms: OrgPerm[]): ("org" | "team")[] {
    const kinds = v === undefined ? (["org", "team"] as const).filter((k) => perms.every((p) => PERM_SCOPES[p].includes(k)))
      : Array.isArray(v) && v.length > 0 && v.every((k) => k === "org" || k === "team") ? [...new Set(v as ("org" | "team")[])] : fail(400, "invalid_scope");
    if (kinds.length === 0 || kinds.some((k) => perms.some((p) => !PERM_SCOPES[p].includes(k)))) fail(400, "invalid_scope");
    return (["org", "team"] as const).filter((k) => kinds.includes(k));
  }

  /** A control-plane role of the org's own (RFD v4.1 §2), by who holds `roles.manage` and each of its permissions over
   * the org: nobody makes a role of more than they hold. */
  createRole(sub: OrgCaller, id: string, input: Record<string, unknown>): OrgRoleView {
    const c = this.#writer(sub, id);
    this.#need(c, "roles.manage", null);
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const description = input.description === undefined ? "" : typeof input.description === "string" ? bounded(input.description, "description_too_long") : fail(400, "invalid_request");
    const permissions = permsOf(input.permissions);
    const scopes = this.#scopeKinds(input.scope_kinds, permissions);
    for (const p of permissions) this.#need(c, p, null);
    if (this.#db.one("SELECT 1 AS x FROM org_roles WHERE org = ? AND name = ?", id, name)) fail(409, "name_taken");
    const role = `r_${ulid()}`;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO org_roles (org, id, name, description, scope_kinds_json, permissions_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, role, name, description, JSON.stringify(scopes), JSON.stringify(permissions), rowBy(sub, id), nowSeconds());
      this.#audit(id, sub, "org.role.create", { kind: "role", id: role, label: name }, { permissions, scope_kinds: scopes });
    });
    this.#told(id, "roles");
    return this.orgRoles(sub, id).find((r) => r.id === role)!;
  }

  /**
   * One of the org's roles renamed, described or given other permissions or scopes (RFD v4.1 §4.4), by who holds
   * `roles.manage`: each permission added or taken away held by them over the org, and each binding of it one they
   * could give (anything added) or take back as it is after, over its scope. A built-in role is code (`builtin_role`).
   */
  updateRole(sub: OrgCaller, id: string, roleId: string, input: Record<string, unknown>): OrgRoleView {
    const c = this.#writer(sub, id);
    if (Object.hasOwn(BUILTIN_ROLES, roleId)) fail(400, "builtin_role");
    this.#need(c, "roles.manage", null);
    const row = this.#db.one("SELECT * FROM org_roles WHERE org = ? AND id = ?", id, roleId) ?? fail(404, "role_not_found");
    const was = customRole(row) ?? fail(409, "role_unreadable");
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const description = input.description === undefined ? undefined : typeof input.description === "string" ? bounded(input.description, "description_too_long") : fail(400, "invalid_request");
    const permissions = input.permissions === undefined ? [...was.permissions] : permsOf(input.permissions);
    const scopes = input.scope_kinds === undefined && input.permissions === undefined ? [...was.scopes] as ("org" | "team")[] : this.#scopeKinds(input.scope_kinds ?? was.scopes, permissions);
    if (name === undefined && description === undefined && input.permissions === undefined && input.scope_kinds === undefined) fail(400, "invalid_request");
    const added = permissions.filter((p) => !was.permissions.includes(p));
    const removed = was.permissions.filter((p) => !permissions.includes(p));
    const rescoped = scopes.length !== was.scopes.length || scopes.some((k) => !was.scopes.includes(k));
    if (added.length > 0 || removed.length > 0 || rescoped) {
      for (const p of [...added, ...removed]) this.#need(c, p, null);
      const after: RoleDef = { ...was, permissions, scopes };
      for (const b of this.#db.rows("SELECT role_id, scope_type, scope_id, principal_type, expires_at FROM org_role_bindings WHERE org = ? AND role_id = ?", id, roleId) as Held[]) {
        if (!scopes.includes(b.scope_type as "org" | "team")) fail(409, "role_in_use");
        this.#mayBind(c, after, this.#scopeOfKept(id, b), b.principal_type, added.length > 0 ? b.expires_at : undefined);
      }
    }
    if (name !== undefined && this.#db.one("SELECT 1 AS x FROM org_roles WHERE org = ? AND name = ? AND id != ?", id, name, roleId)) fail(409, "name_taken");
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE org_roles SET name = ?, description = ?, permissions_json = ?, scope_kinds_json = ? WHERE org = ? AND id = ?",
        name ?? was.name, description ?? was.description, JSON.stringify(permissions), JSON.stringify(scopes), id, roleId);
      this.#audit(id, sub, "org.role.update", { kind: "role", id: roleId, label: name ?? was.name },
        { ...(name !== undefined ? { name } : {}), ...(added.length ? { added } : {}), ...(removed.length ? { removed } : {}), ...(rescoped ? { scope_kinds: scopes } : {}) });
    });
    this.#told(id, "roles", "bindings", "grants", "overview");
    return this.orgRoles(sub, id).find((r) => r.id === roleId)!;
  }

  /** One of the org's roles deleted by who holds `roles.manage`, while nobody is bound to it (`role_in_use`). */
  deleteRole(sub: OrgCaller, id: string, roleId: string): void {
    const c = this.#writer(sub, id);
    if (Object.hasOwn(BUILTIN_ROLES, roleId)) fail(400, "builtin_role");
    this.#need(c, "roles.manage", null);
    const row = this.#db.one("SELECT name FROM org_roles WHERE org = ? AND id = ?", id, roleId) ?? fail(404, "role_not_found");
    this.#db.ctx.storage.transactionSync(() => {
      if (this.#db.one("SELECT 1 AS x FROM org_role_bindings WHERE org = ? AND role_id = ? LIMIT 1", id, roleId)) fail(409, "role_in_use");
      this.#db.run("DELETE FROM org_roles WHERE org = ? AND id = ?", id, roleId);
      this.#audit(id, sub, "org.role.delete", { kind: "role", id: roleId, label: row.name as string });
    });
    this.#told(id, "roles");
  }

  // ── its bindings ────────────────────────────────────────────────────

  #bindingView(r: Row): OrgBindingView {
    return {
      id: r.id as string, principal_type: r.principal_type as "user" | "team", principal_id: r.principal_id as string, role_id: r.role_id as string,
      scope_type: r.scope_type as ScopeType, scope_id: r.scope_id as string, granted_by: r.granted_by as string, reason: (r.reason as string | null) ?? "",
      created_at: r.created_at as number, expires_at: (r.expires_at as number | null) ?? null,
    };
  }

  /** The org's bindings, in one read: every control-plane one to its control plane; a workspace's to who reads the audit
   * log or manages that workspace. */
  orgBindings(sub: OrgCaller, id: string): OrgBindingView[] {
    const c = this.#reader(sub, id);
    const auditor = can(c, "audit.read", null);
    return this.#db.rows(`SELECT b.*, wt.path AS ws_path FROM org_role_bindings b
      LEFT JOIN workspaces w ON b.scope_type = 'workspace' AND w.id = b.scope_id LEFT JOIN org_teams wt ON wt.org = w.org AND wt.id = w.team_id
      WHERE b.org = ? AND (b.expires_at IS NULL OR b.expires_at > ?) ORDER BY b.created_at, b.id`, id, nowSeconds())
      .filter((b) => b.scope_type !== "workspace" || auditor || can(c, "workspaces.manage", (b.ws_path as string | null) ?? null))
      .map((b) => this.#bindingView(b));
  }

  /** A binding's principal as given: one of the org's people (404 for none) or one of its teams. */
  #principal(org: string, type: "user" | "team", v: unknown): string {
    return type === "team" ? (this.#team(org, v).id as string)
      : (this.#db.one("SELECT sub FROM org_members WHERE org = ? AND sub = ?", org, idOf(v))?.sub as string | undefined) ?? fail(404, "member_not_found");
  }

  /**
   * A role given to a person of the org or a team (its people and those under it) over the org, a team's subtree or a
   * workspace, until `expires_at` if given, by one who may (`#mayBind`). The same binding given again is the one kept,
   * its end and reason as given now. One letting themselves into a workspace or raising themselves there (any account
   * of their email, by a team or not) manages it (`#guardSelf`); a timed binding of their own that says why is an
   * intervention, the workspace's admins told at once.
   */
  async addBinding(sub: OrgCaller, id: string, input: Record<string, unknown>): Promise<OrgBindingView> {
    const c = this.#writer(sub, id);
    const type = principalType(input.principal_type);
    if (c.support) {
      const mine = this.#mine(sub);
      const target = idOf(input.principal_id);
      const self = type === "user" ? mine.has(target) : this.#db.one(`SELECT 1 AS found FROM org_team_members m
        JOIN org_teams t ON t.org = m.org AND t.id = m.team_id
        WHERE m.org = ? AND m.sub IN (SELECT value FROM json_each(?)) AND instr(t.path, ?) = 1 LIMIT 1`,
        id, JSON.stringify([...mine]), this.#team(id, target).path);
      if (self) fail(403, "platform_admin_self_grant_forbidden");
    }
    const principal = this.#principal(id, type, input.principal_id);
    // (a suspended member is given nothing: what they hold waits for them to be let back, `updateOrgMember`)
    if (type === "user" && this.#db.one("SELECT status FROM org_members WHERE org = ? AND sub = ?", id, principal)!.status !== "active") fail(400, "invalid_status");
    const role = (typeof input.role_id === "string" ? roleOf(this.#db, id, input.role_id) : null) ?? fail(400, "invalid_role");
    const scope = this.#scope(id, input.scope_type ?? (role.kind === "workspace" ? "workspace" : "org"), input.scope_id);
    const now = nowSeconds();
    const expires = input.expires_at === undefined || input.expires_at === null ? null
      : typeof input.expires_at === "number" && Number.isInteger(input.expires_at) && input.expires_at > now ? input.expires_at : fail(400, "invalid_expires");
    const reason = reasonOf(input.reason);
    this.#mayBind(c, role, scope, type, expires);
    const mine = this.#mine(sub);
    const self = type === "user" && mine.has(principal);
    // (a timed binding of one's own that says why: an intervention, its admins told)
    const intervene = role.kind === "workspace" && self && expires !== null && reason !== "";
    let binding = "";
    let moved: Moved[] = [];
    let entered: Intervention[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const before = role.kind === "workspace" ? this.#targets(id, [scope.id], mine, now) : null;
      this.#db.run(`INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (org, principal_type, principal_id, role_id, scope_type, scope_id) DO UPDATE SET granted_by = excluded.granted_by, reason = excluded.reason, expires_at = excluded.expires_at`,
        `b_${ulid()}`, id, type, principal, role.id, scope.type, scope.id, rowBy(sub, id), reason, now, expires);
      binding = this.#db.one("SELECT id FROM org_role_bindings WHERE org = ? AND principal_type = ? AND principal_id = ? AND role_id = ? AND scope_type = ? AND scope_id = ?", id, type, principal, role.id, scope.type, scope.id)!.id as string;
      const detail = { binding, principal_type: type, principal_id: principal, role_id: role.id, scope_type: scope.type, scope_id: scope.id, expires_at: expires, ...(reason ? { reason } : {}) };
      if (before) {
        entered = this.#guardSelf(c, mine, before, now);
        moved = [this.#project(id, scope.id, now)];
        this.#audit(id, sub, intervene ? "access.intervene" : "access.grant", { kind: "workspace", id: scope.id, label: scope.label },
          { ...detail, rule: binding, role: WORKSPACE_ROLES[role.id], ...(entered.length > 0 && !intervene ? { self_included: true } : {}) });
      } else {
        this.#audit(id, sub, "org.grant.add", { kind: "grant", id: binding, label: grantLabel(role, scope) }, detail);
      }
    });
    this.#announce(moved);
    if (expires !== null) await this.#host.scheduleExpiry(expires);
    if (role.kind === "workspace") {
      if (intervene) this.#notifyIntervention(id, auditBy(sub), mine, { ws: scope.id, expires, reason });
      else for (const step of entered) this.#notifyIntervention(id, auditBy(sub), mine, step);
      this.#told(id, "access", "bindings", "workspaces", "members");
      await this.#host.delivered();
    } else {
      this.#told(id, "grants", "bindings", "overview");
    }
    return this.#bindingView(this.#db.one("SELECT * FROM org_role_bindings WHERE id = ?", binding)!);
  }

  /** A binding taken back, by one who could give it (`#mayBind`); an org keeps an active owner. `only` holds it to a
   * workspace's (a rule of `/access`) or to the control plane's (a grant of `/grants`). */
  async removeBinding(sub: OrgCaller, id: string, binding: string, only: { workspace: string } | "control" | null = null): Promise<void> {
    const c = this.#writer(sub, id);
    // (who may not change the org learns nothing of what is in it: its workspace looked up after)
    if (only !== null && only !== "control") this.#workspace(id, only.workspace);
    const b = this.#db.one("SELECT * FROM org_role_bindings WHERE org = ? AND id = ?", id, binding) as Held | null;
    const kind = only === null ? null : only === "control" ? "grant" : "access";
    if (!b || (only === "control" && b.scope_type === "workspace") || (typeof only === "object" && only !== null && (b.scope_type !== "workspace" || b.scope_id !== only.workspace))) {
      fail(404, kind === "grant" ? "grant_not_found" : kind === "access" ? "access_not_found" : "binding_not_found");
    }
    const scope = this.#scopeOfKept(id, b!);
    const role = this.#roleOfKept(id, b!);
    this.#mayBind(c, role, scope, b!.principal_type, undefined);
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_role_bindings WHERE id = ?", binding);
      const detail = { binding, principal_type: b!.principal_type, principal_id: b!.principal_id, role_id: b!.role_id, scope_type: b!.scope_type, scope_id: b!.scope_id };
      if (b!.scope_type === "workspace") {
        moved = [this.#project(id, b!.scope_id)];
        this.#audit(id, sub, "access.revoke", { kind: "workspace", id: b!.scope_id, label: scope.label }, { ...detail, rule: binding, role: WORKSPACE_ROLES[b!.role_id] });
      } else {
        this.#keepAnOwner(id);
        this.#audit(id, sub, "org.grant.remove", { kind: "grant", id: binding, label: grantLabel(role, scope) }, detail);
      }
    });
    this.#announce(moved);
    if (b!.scope_type === "workspace") {
      this.#told(id, "access", "bindings", "workspaces", "members");
      await this.#host.delivered();
    } else {
      this.#told(id, "grants", "bindings", "overview");
    }
  }

  // ── its control plane as consoles from before RFD v4 read it ─────────
  // (`/grants`: the control-plane bindings, each role read as an owner, an admin of any kind or an auditor; given as one
  // of those three, over the org or (an admin) a team's subtree, as `org_admin` or `team_admin`)

  #grantView(r: Row, role: OrgControlRole): OrgGrantView {
    return {
      id: r.id as string, principal_type: r.principal_type as "user" | "team", principal_id: r.principal_id as string,
      role, scope_type: r.scope_type as "org" | "team", scope_id: r.scope_id as string,
      granted_by: r.granted_by as string, created_at: r.created_at as number,
    };
  }

  orgGrants(sub: OrgCaller, id: string): OrgGrantView[] {
    this.#reader(sub, id);
    const own = new Map(this.#db.rows("SELECT * FROM org_roles WHERE org = ?", id).map((r) => [r.id as string, customRole(r)]));
    return this.#db.rows("SELECT * FROM org_role_bindings WHERE org = ? AND scope_type IN ('org', 'team') AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, id", id, nowSeconds()).flatMap((r) => {
      const role = Object.hasOwn(BUILTIN_ROLES, r.role_id as string) ? BUILTIN_ROLES[r.role_id as string]! : own.get(r.role_id as string) ?? null;
      const legacy = legacyRole(role);
      return legacy ? [this.#grantView(r, legacy)] : [];
    });
  }

  async addGrant(sub: OrgCaller, id: string, input: Record<string, unknown>): Promise<OrgGrantView> {
    const role = controlRole(input.role);
    const scopeType = input.scope_type === undefined ? (role === "admin" && input.scope_id !== undefined ? "team" : "org") : input.scope_type === "org" || input.scope_type === "team" ? input.scope_type : fail(400, "invalid_request");
    if (scopeType === "team" && role !== "admin") fail(400, "invalid_role");
    const roleId = role === "admin" ? (scopeType === "team" ? "team_admin" : "org_admin") : role;
    const made = await this.addBinding(sub, id, { principal_type: input.principal_type, principal_id: input.principal_id, role_id: roleId, scope_type: scopeType, scope_id: scopeType === "org" ? id : input.scope_id });
    return this.#grantView(made as unknown as Row, role);
  }

  removeGrant(sub: OrgCaller, id: string, grant: string): Promise<void> {
    return this.removeBinding(sub, id, grant, "control");
  }

  // ── its workspaces ──────────────────────────────────────────────────

  orgWorkspaces(sub: OrgCaller, id: string): OrgWorkspaceView[] {
    this.#reader(sub, id);
    return this.#workspaceViews(id);
  }

  #workspaceView(org: string, ws: string): OrgWorkspaceView {
    return this.#workspaceViews(org, ws)[0]!;
  }

  /** The org's workspaces as its control plane sees them (or the one `only`), in six reads whatever their number. */
  #workspaceViews(org: string, only: string | null = null): OrgWorkspaceView[] {
    const pick = only === null ? "" : " AND w.id = ?";
    const args = only === null ? [org] : [org, only];
    const people = new Map<string, { members: number; guests: number }>();
    for (const r of this.#db.rows(`SELECT m.workspace, SUM(m.source = 'iam') AS members, SUM(m.source != 'iam') AS guests FROM members m JOIN workspaces w ON w.id = m.workspace
      WHERE w.org = ?${pick} GROUP BY m.workspace`, ...args)) people.set(r.workspace as string, { members: r.members as number, guests: r.guests as number });
    const stations = new Map<string, { stations: number; rigs: number }>();
    for (const r of this.#db.rows(`SELECT m.workspace, COALESCE(SUM(m.rig IS NULL), 0) AS stations, COALESCE(SUM(m.rig = 1 AND m.access IS NOT 'oneway'), 0) AS rigs
      FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ?${pick} GROUP BY m.workspace`, ...args)) {
      stations.set(r.workspace as string, { stations: r.stations as number, rigs: r.rigs as number });
    }
    const unclaimed = new Map<string, OrgWorkspaceView["unclaimed_stations"]>();
    for (const row of this.#wholeStations(org, org, only)) {
      if (row.org !== null || row.claimable !== 1) continue;
      const ws = row.workspace as string;
      let list = unclaimed.get(ws);
      if (!list) { list = []; unclaimed.set(ws, list); }
      list.push({ id: row.station as string, name: row.name as string, last_seen: row.last_seen as number | null, version: row.version as string | null });
    }
    const agentSet = new Map<string, Set<string>>();
    for (const r of this.#db.rows(`SELECT s.workspace_id, s.station FROM org_stations s JOIN workspaces w ON w.id = s.workspace_id WHERE s.org = ? AND s.mode = 'agent'${pick} ORDER BY s.enrolled_at, s.station`, ...args)) {
      const w = r.workspace_id as string;
      const st = r.station as string;
      let set = agentSet.get(w);
      if (!set) { set = new Set(); agentSet.set(w, set); }
      set.add(st);
    }
    const pools = new Map<string, { id: string; allow_vault_inject: boolean }[]>();
    for (const r of this.#db.rows(`SELECT pw.workspace, pw.pool_id, pw.allow_vault_inject FROM org_pool_workspaces pw JOIN workspaces w ON w.id = pw.workspace WHERE pw.org = ?${pick} ORDER BY pw.created_at, pw.pool_id`, ...args)) {
      pools.set(r.workspace as string, [...(pools.get(r.workspace as string) ?? []), { id: r.pool_id as string, allow_vault_inject: r.allow_vault_inject === 1 }]);
    }
    const nullable = (v: unknown) => (v === null || v === undefined ? null : v === 1);
    return this.#db.rows(`SELECT w.id, w.name, w.created_at, w.team_id, w.max_members, w.max_stations, w.hub_enabled, w.transport_mode, w.allow_guests_override, w.allow_external_xshare_override, w.agent_station, w.ui_config
      FROM workspaces w WHERE w.org = ?${pick} ORDER BY w.created_at, w.id`, ...args).map((w) => {
      const ws = w.id as string;
      const chosen = (w.agent_station as string | null) ?? null;
      const agents = [...(agentSet.get(ws) ?? [])];
      const primary = chosen && agentSet.get(ws)?.has(chosen) ? chosen : agents[0] ?? null;
      return {
        id: ws, name: w.name as string, created_at: w.created_at as number, team_id: (w.team_id as string | null) ?? null,
        members: people.get(ws)?.members ?? 0, guests: people.get(ws)?.guests ?? 0,
        stations: stations.get(ws)?.stations ?? 0, rigs: stations.get(ws)?.rigs ?? 0,
        max_members: (w.max_members as number | null) ?? null, max_stations: (w.max_stations as number | null) ?? null,
        hub_enabled: w.hub_enabled === 1,
        transport_mode: w.transport_mode === "hub_only" ? "hub_only" : "hybrid",
        allow_guests_override: nullable(w.allow_guests_override), allow_external_xshare_override: nullable(w.allow_external_xshare_override),
        agent_station: primary, agent_stations: agents, unclaimed_stations: unclaimed.get(ws) ?? [], pools: pools.get(ws) ?? [],
        // (one kept before the org's defaults said what matches them read without it)
        ui_config: orgPolicyOf(parseUiPolicy(w.ui_config)),
      };
    });
  }

  /** A workspace's sub-limits within its org's pool (null: none of its own). */
  #subLimits(input: Record<string, unknown>): { max_members?: number | null; max_stations?: number | null } {
    const out: { max_members?: number | null; max_stations?: number | null } = {};
    for (const [key, max] of [["max_members", ORG_MAX.seats], ["max_stations", ORG_MAX.stations]] as const) {
      if (input[key] === undefined) continue;
      out[key] = input[key] === null ? null : whole(input[key], max);
    }
    return out;
  }

  /**
   * A workspace made in the org (`team_id` the team whose managers manage it): by who holds `workspaces.manage` over
   * that team (none: the org), or by any member where the org lets them, who is let into it as its admin by a binding of
   * its own, for good (as ever: no break-glass of theirs). Nobody else is in it until its bindings say so.
   */
  async createOrgWorkspace(sub: OrgCaller, id: string, input: Record<string, unknown>): Promise<OrgWorkspaceView> {
    const c = this.#ctl(sub, id);
    const row = this.#org(id);
    orgWritable(row);
    const team = input.team_id === undefined || input.team_id === null ? null : this.#team(id, input.team_id);
    const manager = can(c, "workspaces.manage", (team?.path as string | undefined) ?? null);
    if (!manager && (!flag(row.allow_member_create_ws) || team !== null)) fail(403, "forbidden");
    if (!manager && (input.hub_enabled !== undefined || input.transport_mode !== undefined)) fail(403, "forbidden");
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const limits = this.#subLimits(input);
    const hub = input.hub_enabled === undefined ? undefined : asFlag(input.hub_enabled);
    const transportMode = input.transport_mode === undefined ? undefined : parseTransportMode(input.transport_mode);
    if (transportMode === "hub_only" && !this.#host.hubUrlFor(hub === 1 ? 1 : null)) fail(409, "transport_mode_requires_hub");
    if ((this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number) >= (row.max_workspaces as number)) fail(429, "org_workspaces_full");
    const ws = ulid();
    const now = nowSeconds();
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO workspaces (id, name, created_by, created_at, org, team_id, max_members, max_stations, hub_enabled, transport_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ws, name, rowBy(sub, id), now, id, team?.id ?? null, limits.max_members ?? null, limits.max_stations ?? null, hub === 1 ? 1 : null, transportMode ?? null);
      if (!manager && typeof sub === "string") {
        this.#db.run("INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at) VALUES (?, ?, 'user', ?, 'ws_admin', 'workspace', ?, ?, 'created', ?)", `b_${ulid()}`, id, sub, ws, sub, now);
        moved = [this.#project(id, ws, now)];
      }
      this.#audit(id, sub, "org.workspace.create", { kind: "workspace", id: ws, label: name }, { team_id: team?.id ?? null, ...limits, ...(hub !== undefined ? { hub_enabled: hub === 1 } : {}), ...(transportMode !== undefined ? { transport_mode: transportMode ?? "hybrid" } : {}) });
    });
    this.#announce(moved);
    this.#host.adminChanged("workspaces");
    this.#told(id, "overview", "workspaces", "access", "bindings");
    await this.#host.delivered();
    return this.#workspaceView(id, ws);
  }

  /** A workspace of the org renamed, moved to another team (by who manages both), its sub-limits, Hub or overrides
   * changed, by who holds `workspaces.manage` over it. */
  updateOrgWorkspace(sub: OrgCaller, id: string, ws: string, input: Record<string, unknown>): OrgWorkspaceView {
    const c = this.#writer(sub, id);
    const w = this.#workspace(id, ws);
    this.#need(c, "workspaces.manage", w.team_path);
    const row = this.#org(id);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const limits = this.#subLimits(input);
    const hub = input.hub_enabled === undefined ? undefined : asFlag(input.hub_enabled);
    const transportMode = input.transport_mode === undefined ? undefined : parseTransportMode(input.transport_mode);
    const team = input.team_id === undefined ? undefined : input.team_id === null ? null : this.#team(id, input.team_id);
    if (team !== undefined) this.#need(c, "workspaces.manage", team?.path ?? null);
    const guests = input.allow_guests_override === undefined ? undefined : nullableFlag(input.allow_guests_override);
    const xshare = input.allow_external_xshare_override === undefined ? undefined : nullableFlag(input.allow_external_xshare_override);
    if (guests === 1 && row.guests_policy !== "by_workspace") fail(409, "org_policy_locked");
    if (xshare === 1 && row.xshare_policy !== "by_workspace") fail(409, "org_policy_locked");
    // (what of its members' app is turned off: each department and account its audiences name the org's, or in it)
    const ui = input.ui_config === undefined ? undefined : validateOrgUiPatch(input.ui_config, orgPolicyOf(parseUiPolicy(w.ui_config)));
    if (ui) {
      if (ui.teams.length > 0) {
        const known = new Set(this.#db.rows("SELECT id FROM org_teams WHERE org = ? AND id IN (SELECT value FROM json_each(?))", id, JSON.stringify(ui.teams)).map((r) => r.id as string));
        if (ui.teams.some((t) => !known.has(t))) fail(404, "team_not_found");
      }
      if (ui.users.length > 0) {
        const known = new Set(this.#db.rows(`SELECT sub FROM org_members WHERE org = ? AND sub IN (SELECT value FROM json_each(?))
          UNION SELECT sub FROM members WHERE workspace = ? AND sub IN (SELECT value FROM json_each(?))`, id, JSON.stringify(ui.users), ws, JSON.stringify(ui.users)).map((r) => r.sub as string));
        if (ui.users.some((u) => !known.has(u))) fail(404, "member_not_found");
      }
    }
    if (name === undefined && hub === undefined && transportMode === undefined && team === undefined && guests === undefined && xshare === undefined && ui === undefined && Object.keys(limits).length === 0) fail(400, "invalid_request");
    const prevHub = w.hub_enabled === 1 ? 1 : null;
    const prevMode: "hub_only" | null = w.transport_mode === "hub_only" ? "hub_only" : null;
    const effectiveHub = hub !== undefined ? (hub === 1 ? 1 : null) : w.hub_enabled;
    const effectiveMode = transportMode !== undefined ? transportMode : ((w.transport_mode as string | null) ?? null);
    if (effectiveMode === "hub_only" && !this.#host.hubUrlFor(effectiveHub)) fail(409, "transport_mode_requires_hub");
    const hubOrModeChanged = (hub !== undefined && (hub === 1 ? 1 : null) !== prevHub) || (transportMode !== undefined && transportMode !== prevMode);
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE workspaces SET name = ? WHERE id = ?", name, ws);
      for (const [column, value] of Object.entries(limits)) this.#db.run(`UPDATE workspaces SET ${column} = ? WHERE id = ?`, value, ws);
      if (hub !== undefined) this.#db.run("UPDATE workspaces SET hub_enabled = ? WHERE id = ?", hub === 1 ? 1 : null, ws);
      if (transportMode !== undefined) this.#db.run("UPDATE workspaces SET transport_mode = ? WHERE id = ?", transportMode, ws);
      if (team !== undefined) this.#db.run("UPDATE workspaces SET team_id = ? WHERE id = ?", team?.id ?? null, ws);
      if (guests !== undefined) this.#db.run("UPDATE workspaces SET allow_guests_override = ? WHERE id = ?", guests, ws);
      if (xshare !== undefined) this.#db.run("UPDATE workspaces SET allow_external_xshare_override = ? WHERE id = ?", xshare, ws);
      if (ui) this.#db.run("UPDATE workspaces SET ui_config = ? WHERE id = ?", ui.next ? JSON.stringify(ui.next) : null, ws);
      if (guests !== undefined) moved = this.#dropGuests(id, ws);
      this.#audit(id, sub, "org.workspace.update", { kind: "workspace", id: ws, label: name ?? (w.name as string) },
        { ...(name !== undefined ? { name } : {}), ...limits, ...(hub !== undefined ? { hub_enabled: hub === 1 } : {}), ...(transportMode !== undefined ? { transport_mode: transportMode ?? "hybrid" } : {}), ...(team !== undefined ? { team_id: team?.id ?? null } : {}),
          ...(guests !== undefined ? { allow_guests_override: guests } : {}), ...(xshare !== undefined ? { allow_external_xshare_override: xshare } : {}), ...(ui ? { ui_config: ui.next } : {}) });
    });
    this.#announce(moved);
    if (hubOrModeChanged) this.#host.hubChanged(ws);
    this.#host.changed(ws, true, name !== undefined ? this.#db.invitees(ws) : [], null, "all", name !== undefined && this.#db.peerWorkspaces(ws).length > 0);
    if (name !== undefined) this.#host.notifyStationPeers(ws);
    this.#told(id, "workspaces", "overview");
    return this.#workspaceView(id, ws);
  }

  /** A workspace of the org deleted, by who holds `workspaces.manage` over it (its serverless stations first:
   * directory/l4es.ts `managedGuard`). */
  async deleteOrgWorkspace(sub: OrgCaller, id: string, ws: string): Promise<void> {
    const c = this.#writer(sub, id);
    this.#need(c, "workspaces.manage", this.#workspace(id, ws).team_path);
    this.#host.removeWorkspace(ws, false, auditBy(sub));
    await this.#host.delivered();
  }

  /** What of the org named a workspace going (workspaces.ts `remove`, inside its transaction): its bindings with it, so
   * none is left naming nothing. */
  orgWorkspaceDeletedTx(id: string, ws: string, name: string, actor: string): void {
    this.#db.run("DELETE FROM org_role_bindings WHERE org = ? AND scope_type = 'workspace' AND scope_id = ?", id, ws);
    this.#db.run("DELETE FROM org_pool_workspaces WHERE org = ? AND workspace = ?", id, ws);
    this.#db.run("DELETE FROM org_enrollments WHERE org = ? AND workspace_id = ?", id, ws);
    this.#db.run("UPDATE org_provision_keys SET revoked_at = ? WHERE org = ? AND workspace_id = ? AND revoked_at IS NULL", nowSeconds(), id, ws);
    this.#db.run("UPDATE org_stations SET workspace_id = NULL WHERE org = ? AND workspace_id = ?", id, ws);
    this.#audit(id, actor, "org.workspace.delete", { kind: "workspace", id: ws, label: name });
  }

  orgWorkspaceRemoved(id: string): void {
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces", "stations", "members", "access", "bindings", "pools");
  }

  /** The same whole, single-workspace stations for preview, inventory and claim. Before adoption the
   * workspace has no org yet. Never take a station away from another workspace, even a personal rig there. */
  #wholeStations(targetOrg: string, wsOrg: string | null, only: string | null): Row[] {
    return this.#db.rows(`SELECT m.workspace, m.station, m.name, m.enrolled_at, m.enrolled_by, s.last_seen, s.version,
        o.org, o.mode, o.workspace_id,
        (m.enrolled_by = ?
          OR EXISTS (SELECT 1 FROM org_members om WHERE om.org = ? AND om.sub = m.enrolled_by AND om.status = 'active')
          OR (m.enrolled_by LIKE 'pk:%' AND EXISTS (SELECT 1 FROM provision_keys pk WHERE pk.id = substr(m.enrolled_by, 4) AND pk.workspace = m.workspace))
          OR EXISTS (SELECT 1 FROM managed_stations ms WHERE ms.workspace = m.workspace AND ms.station = m.station)
        ) AS claimable
      FROM station_members m JOIN workspaces w ON w.id = m.workspace
      LEFT JOIN stations s ON s.id = m.station LEFT JOIN org_stations o ON o.station = m.station
      WHERE w.org IS ?${only === null ? "" : " AND w.id = ?"} AND m.rig IS NULL AND m.access IS NOT 'oneway'
        AND NOT EXISTS (SELECT 1 FROM station_members x WHERE x.station = m.station AND x.workspace != m.workspace)
      ORDER BY m.enrolled_at, m.station`, orgActor(targetOrg), targetOrg, wsOrg, ...(only === null ? [] : [only]));
  }

  #claim(org: string, ws: string, sub: OrgCaller, row: Row): void {
    this.#db.run(`INSERT INTO org_stations (station, org, name, mode, workspace_id, enrolled_at, enrolled_by)
      VALUES (?, ?, ?, 'agent', ?, ?, ?)`, row.station, org, row.name, ws, row.enrolled_at, typeof sub === "string" ? row.enrolled_by : orgActor(org));
    this.#audit(org, sub, "org.station.claim", { kind: "station", id: row.station as string, label: row.name as string }, { workspace: ws });
  }

  async claimOrgStations(sub: OrgCaller, id: string, input: Record<string, unknown>, operator = false) {
    const c = operator ? null : this.#writer(sub, id);
    if (operator) requirePlatformAccess(this.#org(id), nowSeconds());
    const ws = idOf(input.workspace);
    const w = this.#workspace(id, ws);
    if (c) this.#need(c, "workspaces.manage", w.team_path);
    if (!Array.isArray(input.stations) || !input.stations.length) return fail(400, "invalid_request");
    const stations = new Set(input.stations.map(idOf));
    const claimed: string[] = [];
    const already: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const candidates = new Map(this.#wholeStations(id, id, ws).map((r) => [r.station, r]));
      for (const station of stations) {
        const row = candidates.get(station) ?? fail(404, "station_not_found");
        if (row.org !== null) {
          if (row.org !== id || row.workspace_id !== ws || row.mode !== "agent") fail(409, "station_already_managed");
          already.push(station);
          continue;
        }
        if (row.claimable !== 1) fail(409, "station_owner_not_in_org");
        this.#claim(id, ws, operator ? "operator" : sub, row);
        claimed.push(station);
      }
    });
    if (claimed.length) {
      for (const station of claimed) this.#host.sendState(station, true);
      this.#host.changed(ws, true, [], null, "none");
      this.#told(id, "overview", "workspaces", "stations");
      await this.#host.delivered();
    }
    return { workspace: ws, claimed, already };
  }

  /**
   * A workspace of no org brought into this one (under `team_id`, if given): by who holds `workspaces.manage` over that
   * team and owns the workspace, or by the platform operator. Its people of the org are let in by bindings of their own, for good (owners and admins
   * as admins, its owner among them: as ever, no break-glass of theirs), the others stay
   * as guests where the org lets guests in (`workspace_has_external_members` where it lets none). One in safe mode is
   * unlocked first (the org's workspaces trust the cloud, a lock's do not); one of another org stays there. `dry_run`
   * lists guests, stations and dependencies on BYOD without changing the workspace.
   */
  async adoptWorkspace(sub: OrgCaller, id: string, input: Record<string, unknown>, operator = false): Promise<{
    workspace: string;
    workspace_name: string;
    adopted: boolean;
    guests: { sub: string | null; email: string; role: Role }[];
    unclaimed_stations?: { id: string; name: string }[];
    shared_stations?: { id: string; name: string }[];
    byod_required?: { provision_keys: number; rigs: number; unclaimable_stations: number; managed_stations: number } | null;
  }> {
    const c = operator ? null : this.#writer(sub, id);
    const row = this.#org(id);
    const rowActor = operator ? orgActor(id) : rowBy(sub, id);
    if (operator) requirePlatformAccess(row, nowSeconds());
    const ws = typeof input.workspace === "string" ? input.workspace : fail(400, "invalid_request");
    const team = input.team_id === undefined || input.team_id === null ? null : this.#team(id, input.team_id);
    if (c) {
      this.#need(c, "workspaces.manage", team?.path ?? null);
      if (typeof sub !== "string") return fail(403, "forbidden");
      const caller = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws, sub) ?? fail(404, "workspace_not_found");
      if (caller.role !== "owner") fail(403, "workspace_owner_required");
    }
    for (const key of ["preserve_ui_config", "claim_stations", "dry_run", "allow_without_byod"]) {
      if (input[key] !== undefined && typeof input[key] !== "boolean") fail(400, "invalid_request");
    }
    const w = this.#db.one("SELECT id, name, org, ui_config FROM workspaces WHERE id = ?", ws) ?? fail(404, "workspace_not_found");
    if (w.org === id) fail(409, "already_in_org");
    if (w.org !== null) fail(409, "workspace_in_other_org");
    if (this.#host.locked(ws)) fail(409, "locked_workspace_must_unlock_first");
    const now = nowSeconds();
    this.#db.lowerEmails();
    const people = new Set(this.#db.rows("SELECT sub FROM org_members WHERE org = ? AND status = 'active'", id).map((r) => r.sub as string));
    const members = this.#db.rows("SELECT m.sub, COALESCE(u.email_lower, '') AS email, m.role FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ? ORDER BY m.added_at", ws)
      .map((r) => ({ sub: r.sub as string, email: r.email as string, role: r.role as Role }));
    const guests: { sub: string | null; email: string; role: Role }[] = members.filter((m) => !people.has(m.sub));
    const known = new Set(this.#db.rows(`SELECT u.email_lower AS e FROM org_members om JOIN users u ON u.sub = om.sub WHERE om.org = ? UNION SELECT email FROM org_invited WHERE org = ?`, id, id).map((r) => r.e as string));
    for (const g of guests) known.add(g.email);
    for (const person of this.#db.rows(`SELECT email, role FROM added WHERE workspace = ? UNION SELECT email, role FROM invitations WHERE workspace = ? AND email IS NOT NULL AND expires_at > ?`, ws, ws, now)) {
      const email = (person.email as string).toLowerCase();
      if (known.has(email)) continue;
      known.add(email);
      guests.push({ sub: null, email, role: person.role as Role });
    }
    if (this.#db.one("SELECT 1 FROM station_members m JOIN org_stations o ON o.station = m.station WHERE m.workspace = ? AND o.org != ?", ws, id)) fail(409, "station_in_other_org");
    const sharedStations = this.#db.rows(`SELECT m1.station AS id, m1.name FROM station_members m1
      WHERE m1.workspace = ? AND m1.rig IS NULL AND m1.access IS NOT 'oneway'
        AND EXISTS (SELECT 1 FROM station_members m2 WHERE m2.station = m1.station AND m2.workspace != m1.workspace)
      ORDER BY m1.enrolled_at, m1.station`, ws) as { id: string; name: string }[];
    if (!input.dry_run && sharedStations.length > 0) fail(409, "agent_station_single_workspace");
    const stations = this.#db.one(`SELECT COUNT(*) AS n FROM (SELECT station FROM org_stations WHERE org = ?
      UNION SELECT m.station FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE (w.org = ? OR w.id = ?) AND m.rig IS NULL)`, id, id, ws)!.n as number;
    if (stations > (row.max_stations as number)) fail(429, "too_many_stations");
    const rigs = this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig = 1 AND access IS NOT 'oneway'", ws)!.n as number;
    if (orgRigCount(this.#db, id) + rigs > (row.max_rigs as number)) fail(429, "too_many_rigs");
    if ((this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number) >= (row.max_workspaces as number)) fail(429, "org_workspaces_full");
    const seats = this.#db.rows("SELECT u.email_lower AS e FROM members m JOIN users u ON u.sub = m.sub WHERE m.workspace = ? UNION SELECT email FROM added WHERE workspace = ?", ws, ws).map((r) => r.e as string);
    if (orgSeats(this.#db, id, seats) > (row.max_seats as number)) fail(429, "org_seats_full");
    const allWhole = this.#wholeStations(id, null, ws);
    const candidates = allWhole.filter((r) => r.org === null && r.claimable === 1);
    let byodRequired = null;
    if (row.allow_byod_station !== 1) {
      // Count working workspace keys and every managed station, even one still waiting for enrollment.
      const provision_keys = this.#db.activeProvisionKeyCount(ws, now);
      const managed_stations = this.#db.one("SELECT COUNT(*) AS n FROM managed_stations WHERE workspace = ?", ws)!.n as number;
      const unclaimable_stations = allWhole.filter((r) => r.org === null && r.claimable !== 1).length;
      if (provision_keys + rigs + unclaimable_stations + managed_stations > 0) {
        byodRequired = { provision_keys, rigs, unclaimable_stations, managed_stations };
      }
    }
    if (input.dry_run === true) return {
      workspace: ws, workspace_name: w.name as string, adopted: false, guests,
      unclaimed_stations: candidates.map((r) => ({ id: r.station as string, name: r.name as string })),
      shared_stations: sharedStations, byod_required: byodRequired,
    };
    if (guests.length > 0 && row.guests_policy === "deny") fail(409, "workspace_has_external_members");
    if (byodRequired && input.allow_without_byod !== true) fail(409, "org_byod_required");
    let moved: Moved[] = [];
    const lowered: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE workspaces SET org = ?, team_id = ?, allow_guests_override = ? WHERE id = ? AND org IS NULL", id, team?.id ?? null, guests.length > 0 && row.guests_policy === "by_workspace" ? 1 : null, ws);
      if (input.claim_stations) for (const station of candidates) this.#claim(id, ws, operator ? "operator" : sub, station);
      if (input.preserve_ui_config || w.ui_config !== null) {
        const current = parseUiPolicy(w.ui_config);
        const policy = input.preserve_ui_config ? preserveUiPolicyForOrg(current) : orgPolicyOf(current);
        this.#db.run("UPDATE workspaces SET ui_config = ? WHERE id = ?", policy ? JSON.stringify(policy) : null, ws);
      }
      for (const m of members) {
        if (people.has(m.sub)) {
          this.#db.run("INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at) VALUES (?, ?, 'user', ?, ?, 'workspace', ?, ?, 'adopted', ?)",
            `b_${ulid()}`, id, m.sub, m.role === "owner" || m.role === "admin" ? "ws_admin" : "ws_member", ws, rowActor, now);
          continue;
        }
        this.#db.run("UPDATE members SET source = 'guest', role = 'member' WHERE workspace = ? AND sub = ?", ws, m.sub);
        if (m.role !== "member") {
          this.#host.revoke(ws, "sub", m.sub, { at: now });
          lowered.push(m.sub);
        }
      }
      // (what waits for an email comes in as a guest, a member)
      this.#db.run("UPDATE added SET role = 'member' WHERE workspace = ?", ws);
      this.#db.run("UPDATE invitations SET role = 'member' WHERE workspace = ?", ws);
      moved = [this.#project(id, ws, now, now, { skipOwnerToAdminRevoke: true })];
      this.#audit(id, operator ? "operator" : sub, "org.workspace.adopt", { kind: "workspace", id: ws, label: w.name as string }, { team_id: team?.id ?? null, guests: guests.map((g) => g.email) });
    });
    this.#announce(moved);
    // (its members see it in the org, and its stations hear their workspace is the org's)
    this.#host.changed(ws, true, lowered, null, "all");
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces", "stations", "members", "access", "bindings");
    await this.#host.delivered();
    return { workspace: ws, workspace_name: w.name as string, adopted: true, guests };
  }

  // ── who is let into its workspaces (`/access`, as consoles from before RFD v4 read it) ──

  #ruleView(r: Row): OrgAccessRuleView {
    return {
      id: r.id as string, workspace: r.scope_id as string, principal_type: r.principal_type as "user" | "team", principal_id: r.principal_id as string,
      role: WORKSPACE_ROLES[r.role_id as string] ?? "member", granted_by: r.granted_by as string, reason: r.reason as string, created_at: r.created_at as number, expires_at: (r.expires_at as number | null) ?? null,
    };
  }

  /** Refuses one reading who a workspace lets in but by holding `audit.read` over the org or `workspaces.manage` over it. */
  #reviews(c: Control, path: unknown): void {
    if (!can(c, "audit.read", null)) this.#need(c, "workspaces.manage", path);
  }

  /** A workspace's bindings, to those who manage it and those who read the audit log. */
  accessRules(sub: OrgCaller, id: string, ws: string): OrgAccessRuleView[] {
    const c = this.#reader(sub, id);
    this.#reviews(c, this.#workspace(id, ws).team_path);
    return this.#db.rows("SELECT * FROM org_role_bindings WHERE org = ? AND scope_type = 'workspace' AND scope_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, id", id, ws, nowSeconds()).map((r) => this.#ruleView(r));
  }

  /** A workspace's binding as a rule (`role` admin or member): `addBinding`'s `ws_admin` or `ws_member`. */
  async addAccess(sub: OrgCaller, id: string, ws: string, input: Record<string, unknown>): Promise<OrgAccessRuleView> {
    const role = input.role === "admin" ? "ws_admin" : input.role === "member" ? "ws_member" : fail(400, "invalid_role");
    const made = await this.addBinding(sub, id, { ...input, role_id: role, scope_type: "workspace", scope_id: ws });
    return this.#ruleView(made as unknown as Row);
  }

  /** A workspace's binding taken back as a rule. */
  removeAccess(sub: OrgCaller, id: string, ws: string, rule: string): Promise<void> {
    return this.removeBinding(sub, id, rule, { workspace: ws });
  }

  /**
   * The bindings that ended by `now` (seconds) taken out (the Directory's alarm): their workspaces' members made what the
   * rest say, written to each org's log as `access.expired`; a control-plane one's end as `binding.expired`, its holders
   * told. When the next one ends (null: none does).
   */
  sweepExpiredBindings(now: number): number | null {
    const ended = this.#db.rows("SELECT * FROM org_role_bindings WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at", now) as Held[];
    if (ended.length > 0) {
      let moved: Moved[] = [];
      this.#db.ctx.storage.transactionSync(() => {
        for (const r of ended) {
          this.#db.run("DELETE FROM org_role_bindings WHERE id = ?", r.id);
          if (r.scope_type === "workspace") {
            this.#audit(r.org as string, "system", "access.expired", { kind: "workspace", id: r.scope_id as string, label: r.scope_id as string },
              { rule: r.id, binding: r.id, principal_type: r.principal_type, principal_id: r.principal_id, role: WORKSPACE_ROLES[r.role_id as string], role_id: r.role_id, expires_at: r.expires_at });
          } else {
            const org = r.org as string;
            const label = grantLabel(this.#roleOfKept(org, r), this.#scopeOfKept(org, r));
            this.#audit(org, "system", "binding.expired", { kind: "grant", id: r.id as string, label },
              { binding: r.id, principal_type: r.principal_type, principal_id: r.principal_id, role_id: r.role_id, scope_type: r.scope_type, scope_id: r.scope_id, expires_at: r.expires_at });
          }
        }
        const byOrg = new Map<string, Set<string>>();
        for (const r of ended) if (r.scope_type === "workspace") byOrg.set(r.org as string, (byOrg.get(r.org as string) ?? new Set()).add(r.scope_id as string));
        moved = [...byOrg].flatMap(([org, wss]) => this.#projectAll(org, wss, now, Math.max(0, now - 1)));
      });
      this.#announce(moved);
      const orgs = new Map<string, Set<OrgList>>();
      for (const r of ended) {
        const lists = orgs.get(r.org as string) ?? new Set<OrgList>(["bindings"]);
        for (const l of (r.scope_type === "workspace" ? ["access", "workspaces", "members"] : ["grants", "overview"]) as OrgList[]) lists.add(l);
        orgs.set(r.org as string, lists);
      }
      for (const [org, lists] of orgs) this.#told(org, ...lists);
      // (a control-plane role's people no longer read the lists it gave them: told it went, as the console reads again)
      for (const org of new Set(ended.filter((r) => r.scope_type !== "workspace").map((r) => r.org as string))) {
        const control = ended.filter((r) => r.org === org && r.scope_type !== "workspace");
        const teams = control.filter((r) => r.principal_type === "team").map((r) => r.principal_id as string);
        const subs = new Set(control.filter((r) => r.principal_type === "user").map((r) => r.principal_id as string));
        // (a team's: the active people of its subtree, in one read)
        if (teams.length > 0) {
          for (const r of this.#db.rows(`SELECT DISTINCT tm.sub FROM org_teams g JOIN org_teams t ON t.org = g.org AND ${UNDER("t", "g")}
            JOIN org_team_members tm ON tm.org = g.org AND tm.team_id = t.id JOIN org_members om ON om.org = g.org AND om.sub = tm.sub AND om.status = 'active'
            WHERE g.org = ? AND g.id IN (SELECT value FROM json_each(?))`, org, json(teams))) subs.add(r.sub as string);
        }
        if (subs.size > 0) this.#host.tell([...subs], { type: "org", id: org, lists: ["overview"] });
      }
    }
    return (this.#db.one("SELECT MIN(expires_at) AS at FROM org_role_bindings WHERE expires_at IS NOT NULL")?.at as number | null) ?? null;
  }

  /**
   * What a member's credential for a workspace of an org says (directory.ts `credentialDevice`, hub.ts
   * `tokenMaterialForUser`): undefined for one there by no rule (a guest). Otherwise the role its rules in force give
   * now, and when the credential ends: where a rule giving that role is for good, never sooner than usual; where every
   * rule giving it ends, as the last of them does (so a lasting member's admin for an hour holds an admin's credential
   * for that hour alone). Where the members kept say otherwise (a rule ended before the alarm took it out), they are
   * made what the rules say first; where none lets them in now, they go and no credential is given.
   */
  credentialLimit(sub: string, ws: string, at?: number): { role: Role; expiresAt?: number } | undefined {
    const row = this.#db.one("SELECT w.org, m.role FROM workspaces w JOIN members m ON m.workspace = w.id AND m.sub = ? AND m.source = 'iam' WHERE w.id = ? AND w.org IS NOT NULL", sub, ws);
    if (!row) return undefined;
    const org = row.org as string;
    const now = at ?? nowSeconds();
    const rules = accessOf(this.#db, org, ws, sub, now);
    const role: Role = rules.some((r) => r.role === "admin") ? "admin" : "member";
    if (rules.length === 0 || role !== row.role) {
      let moved: Moved[] = [];
      this.#db.ctx.storage.transactionSync(() => {
        moved = [this.#project(org, ws, now, Math.max(0, now - 1))];
      });
      this.#announce(moved);
      if (rules.length === 0) fail(403, "forbidden");
    }
    const giving = rules.filter((r) => role === "member" || r.role === "admin");
    return giving.some((r) => r.expires_at === null) ? { role } : { role, expiresAt: Math.max(...giving.map((r) => r.expires_at!)) };
  }

  /**
   * Who is let in where, as it is now (`GET /v1/orgs/:org/access`): a workspace's members by its bindings, each with
   * the bindings letting them in, the teams between each binding's and theirs, and when the last ends; its guests
   * apart. A pool: the workspaces it serves and its stations. In a few reads whatever their number. To who reads the
   * audit log, or manages the workspace (the pool).
   */
  accessReview(sub: OrgCaller, id: string, query: { workspace?: string | null; pool?: string | null }): OrgAccessReview | { pool: string; workspaces: OrgPoolView["workspaces"]; stations: string[] } {
    const c = this.#reader(sub, id);
    if (query.pool) {
      const p = this.#pool(id, query.pool);
      if (!can(c, "audit.read", null)) this.#need(c, "infra.manage", p.team_path);
      const view = this.#poolViews(id, p.id as string)[0]!;
      return { pool: view.id, workspaces: view.workspaces, stations: view.stations };
    }
    const ws = query.workspace ?? fail(400, "invalid_request");
    const w = this.#workspace(id, ws);
    this.#reviews(c, w.team_path);
    const now = nowSeconds();
    const rules = this.#db.rows(`SELECT *, CASE role_id WHEN 'ws_admin' THEN 'admin' ELSE 'member' END AS role FROM org_role_bindings
      WHERE org = ? AND scope_type = 'workspace' AND scope_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, id`, id, ws, now);
    const teams = new Map(this.#db.rows("SELECT id, path, name, depth FROM org_teams WHERE org = ?", id).map((t) => [t.id as string, t]));
    const memberships = this.#db.rows(`SELECT tm.sub, tm.team_id FROM org_team_members tm JOIN org_members om ON om.org = tm.org AND om.sub = tm.sub AND om.status = 'active' WHERE tm.org = ?`, id);
    const active = new Set(this.#db.rows("SELECT sub FROM org_members WHERE org = ? AND status = 'active'", id).map((r) => r.sub as string));
    const found = new Map<string, OrgAccessReview["members"][number]["sources"]>();
    const put = (s: string, source: OrgAccessReview["members"][number]["sources"][number]) => found.set(s, [...(found.get(s) ?? []), source]);
    for (const r of rules) {
      const base = { rule: r.id as string, principal_type: r.principal_type as "user" | "team", role: r.role as "admin" | "member", expires_at: (r.expires_at as number | null) ?? null };
      if (r.principal_type === "user") {
        if (active.has(r.principal_id as string)) put(r.principal_id as string, { ...base, teams: [] });
        continue;
      }
      const g = teams.get(r.principal_id as string);
      if (!g) continue;
      const from = g.path as string;
      for (const m of memberships) {
        const t = teams.get(m.team_id as string);
        if (!t || !(t.path as string).startsWith(from)) continue;
        const chain = [...teams.values()].filter((a) => (t.path as string).startsWith(a.path as string) && (a.path as string).startsWith(from))
          .sort((a, b) => (a.depth as number) - (b.depth as number)).map((a) => ({ id: a.id as string, name: a.name as string }));
        put(m.sub as string, { ...base, teams: chain });
      }
    }
    const people = new Map(this.#db.rows("SELECT sub, email, name FROM users WHERE sub IN (SELECT value FROM json_each(?))", json(found.keys())).map((u) => [u.sub as string, u]));
    const members = [...found].map(([s, sources]) => ({
      sub: s, email: (people.get(s)?.email as string | undefined) ?? "", name: (people.get(s)?.name as string | undefined) ?? "",
      role: sources.some((x) => x.role === "admin") ? ("admin" as const) : ("member" as const),
      expires_at: sources.some((x) => x.expires_at === null) ? null : Math.max(...sources.map((x) => x.expires_at!)),
      sources,
    })).sort((a, b) => a.email.localeCompare(b.email) || a.sub.localeCompare(b.sub));
    const guests = this.#db.rows("SELECT m.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ? AND m.source != 'iam' ORDER BY m.added_at, m.sub", ws)
      .map((g) => ({ sub: g.sub as string, email: g.email as string, name: g.name as string }));
    return { workspace: ws, members, guests };
  }

  // ── its compute pools ───────────────────────────────────────────────

  orgPools(sub: OrgCaller, id: string): OrgPoolView[] {
    this.#reader(sub, id);
    return this.#poolViews(id);
  }

  /** The org's pools (or the one `only`), in three reads whatever their number. */
  #poolViews(org: string, only: string | null = null): OrgPoolView[] {
    const pick = only === null ? "" : " AND pool_id = ?";
    const args = only === null ? [org] : [org, only];
    const stations = new Map<string, string[]>();
    for (const r of this.#db.rows(`SELECT pool_id, station FROM org_stations WHERE org = ? AND mode = 'compute'${pick} ORDER BY enrolled_at, station`, ...args)) {
      stations.set(r.pool_id as string, [...(stations.get(r.pool_id as string) ?? []), r.station as string]);
    }
    const bound = new Map<string, OrgPoolView["workspaces"]>();
    for (const r of this.#db.rows(`SELECT pool_id, workspace, allow_vault_inject, granted_by, created_at FROM org_pool_workspaces WHERE org = ?${pick} ORDER BY created_at, workspace`, ...args)) {
      bound.set(r.pool_id as string, [...(bound.get(r.pool_id as string) ?? []), { workspace: r.workspace as string, allow_vault_inject: r.allow_vault_inject === 1, granted_by: r.granted_by as string, created_at: r.created_at as number }]);
    }
    return this.#db.rows(`SELECT id, name, description, team_id, isolation_mode, created_at FROM org_pools WHERE org = ?${only === null ? "" : " AND id = ?"} ORDER BY created_at, id`, ...args)
      .map((p) => ({ id: p.id as string, name: p.name as string, description: p.description as string, team_id: (p.team_id as string | null) ?? null, isolation_mode: p.isolation_mode as OrgIsolation, created_at: p.created_at as number, stations: stations.get(p.id as string) ?? [], workspaces: bound.get(p.id as string) ?? [] }));
  }

  #isolation(v: unknown): OrgIsolation {
    return v === "sandboxed" || v === "shared_os" ? v : fail(400, "invalid_request");
  }

  /** A compute pool made (under `team_id`, whose managers manage it), by who holds `infra.manage` over that team (none:
   * the org). */
  createPool(sub: OrgCaller, id: string, input: Record<string, unknown>): OrgPoolView {
    const c = this.#writer(sub, id);
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const team = input.team_id === undefined || input.team_id === null ? null : this.#team(id, input.team_id);
    this.#need(c, "infra.manage", team?.path ?? null);
    const isolation = input.isolation_mode === undefined ? "shared_os" : this.#isolation(input.isolation_mode);
    const description = input.description === undefined ? "" : typeof input.description === "string" ? bounded(input.description, "description_too_long") : fail(400, "invalid_request");
    if (this.#db.one("SELECT 1 AS x FROM org_pools WHERE org = ? AND name = ?", id, name)) fail(409, "name_taken");
    const pool = `p_${ulid()}`;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO org_pools (org, id, name, description, team_id, isolation_mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, pool, name, description, team?.id ?? null, isolation, nowSeconds());
      this.#audit(id, sub, "org.pool.create", { kind: "pool", id: pool, label: name }, { team_id: team?.id ?? null, isolation_mode: isolation });
    });
    this.#told(id, "pools");
    return this.#poolViews(id, pool)[0]!;
  }

  /** A pool renamed, moved to another team or told how it isolates (a pool injecting a vault's secrets stays sandboxed),
   * by who holds `infra.manage` over it (and over the team it moves to). */
  async updatePool(sub: OrgCaller, id: string, pool: string, input: Record<string, unknown>): Promise<OrgPoolView> {
    const c = this.#writer(sub, id);
    const p = this.#pool(id, pool);
    this.#need(c, "infra.manage", p.team_path);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const description = input.description === undefined ? undefined : typeof input.description === "string" ? bounded(input.description, "description_too_long") : fail(400, "invalid_request");
    const team = input.team_id === undefined ? undefined : input.team_id === null ? null : this.#team(id, input.team_id);
    if (team !== undefined) this.#need(c, "infra.manage", team?.path ?? null);
    const isolation = input.isolation_mode === undefined ? undefined : this.#isolation(input.isolation_mode);
    if (name === undefined && description === undefined && team === undefined && isolation === undefined) fail(400, "invalid_request");
    if (isolation === "shared_os" && this.#db.one("SELECT 1 AS x FROM org_pool_workspaces WHERE org = ? AND pool_id = ? AND allow_vault_inject = 1", id, pool)) fail(409, "shared_pool_no_vault");
    if (name !== undefined && this.#db.one("SELECT 1 AS x FROM org_pools WHERE org = ? AND name = ? AND id != ?", id, name, pool)) fail(409, "name_taken");
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE org_pools SET name = ? WHERE org = ? AND id = ?", name, id, pool);
      if (description !== undefined) this.#db.run("UPDATE org_pools SET description = ? WHERE org = ? AND id = ?", description, id, pool);
      if (team !== undefined) this.#db.run("UPDATE org_pools SET team_id = ? WHERE org = ? AND id = ?", team?.id ?? null, id, pool);
      if (isolation !== undefined) this.#db.run("UPDATE org_pools SET isolation_mode = ? WHERE org = ? AND id = ?", isolation, id, pool);
      this.#audit(id, sub, "org.pool.update", { kind: "pool", id: pool, label: name ?? (p.name as string) }, { ...(name !== undefined ? { name } : {}), ...(team !== undefined ? { team_id: team?.id ?? null } : {}), ...(isolation !== undefined ? { isolation_mode: isolation } : {}) });
    });
    if (isolation !== undefined || name !== undefined) await this.#pushOneway(this.#onewayOf(id, { pool }));
    this.#told(id, "pools");
    return this.#poolViews(id, pool)[0]!;
  }

  /** A pool with no station in it deleted, its workspaces no longer served by it, by who holds `infra.manage` over it. */
  async deletePool(sub: OrgCaller, id: string, pool: string): Promise<void> {
    const c = this.#writer(sub, id);
    const p = this.#pool(id, pool);
    this.#need(c, "infra.manage", p.team_path);
    if (this.#db.one("SELECT 1 AS x FROM org_stations WHERE org = ? AND pool_id = ?", id, pool)) fail(409, "pool_has_stations");
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_pool_workspaces WHERE org = ? AND pool_id = ?", id, pool);
      this.#db.run("DELETE FROM org_enrollments WHERE org = ? AND pool_id = ?", id, pool);
      this.#db.run("DELETE FROM org_provision_keys WHERE org = ? AND pool_id = ?", id, pool);
      this.#db.run("DELETE FROM org_pools WHERE org = ? AND id = ?", id, pool);
      this.#audit(id, sub, "org.pool.delete", { kind: "pool", id: pool, label: p.name as string });
    });
    this.#told(id, "pools", "workspaces", "stations");
  }

  /**
   * A pool serving a workspace one way (or how, `allow_vault_inject`), or no longer (`on` false): by who holds
   * `infra.manage` over the pool and `workspaces.manage` over the workspace, so no one hangs a pool of theirs into a
   * workspace not theirs, nor a workspace's into a pool not theirs. A pool sharing one OS among its workspaces injects no
   * vault's secrets (`shared_pool_no_vault`). Its pool's managers are trusted by the workspace from then on with what it
   * sends the pool (RFD v4.1 §1.1): they put nodes into it.
   */
  async bindPool(sub: OrgCaller, id: string, pool: string, ws: string, input: Record<string, unknown> | null): Promise<OrgPoolView> {
    const c = this.#writer(sub, id);
    const p = this.#pool(id, pool);
    const w = this.#workspace(id, ws);
    this.#need(c, "infra.manage", p.team_path);
    this.#need(c, "workspaces.manage", w.team_path);
    const vault = input === null ? 0 : input.allow_vault_inject === undefined ? 0 : asFlag(input.allow_vault_inject);
    if (vault === 1 && p.isolation_mode !== "sandboxed") fail(409, "shared_pool_no_vault");
    if (input === null && !this.#db.one("SELECT 1 AS x FROM org_pool_workspaces WHERE org = ? AND pool_id = ? AND workspace = ?", id, pool, ws)) fail(404, "binding_not_found");
    let touched!: { stations: Set<string>; workspaces: Set<string> };
    this.#db.ctx.storage.transactionSync(() => {
      if (input === null) this.#db.run("DELETE FROM org_pool_workspaces WHERE org = ? AND pool_id = ? AND workspace = ?", id, pool, ws);
      else this.#db.run(`INSERT INTO org_pool_workspaces (org, pool_id, workspace, allow_vault_inject, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (org, pool_id, workspace) DO UPDATE SET allow_vault_inject = excluded.allow_vault_inject, granted_by = excluded.granted_by`, id, pool, ws, vault, rowBy(sub, id), nowSeconds());
      touched = this.#syncOneway(id, { workspace: ws });
      // (the vault's say changed for a binding kept: its stations told so)
      for (const s of this.#db.rows("SELECT station FROM org_stations WHERE org = ? AND pool_id = ?", id, pool)) touched.stations.add(s.station as string);
      touched.workspaces.add(ws);
      this.#audit(id, sub, input === null ? "org.pool.unbind" : "org.pool.bind", { kind: "pool", id: pool, label: p.name as string }, { workspace: ws, ...(input === null ? {} : { allow_vault_inject: vault === 1 }) });
    });
    await this.#pushOneway(touched);
    this.#told(id, "pools", "workspaces", "access");
    return this.#poolViews(id, pool)[0]!;
  }

  /** The stations and workspaces a pool's one-way bindings touch (to be told them again). */
  #onewayOf(org: string, of: { pool: string }): { stations: Set<string>; workspaces: Set<string> } {
    return {
      stations: new Set(this.#db.rows("SELECT station FROM org_stations WHERE org = ? AND pool_id = ?", org, of.pool).map((r) => r.station as string)),
      workspaces: new Set(this.#db.rows("SELECT workspace FROM org_pool_workspaces WHERE org = ? AND pool_id = ?", org, of.pool).map((r) => r.workspace as string)),
    };
  }

  /**
   * The one-way bindings (`station_members` rig, `access = 'oneway'`, enrolled by the org) made what the pools say for
   * a workspace or a station: each compute node of a pool serving each workspace the pool serves. In the caller's
   * transaction; what changed.
   */
  #syncOneway(org: string, of: { workspace?: string; station?: string }): { stations: Set<string>; workspaces: Set<string> } {
    const where = of.workspace !== undefined ? ["pw.workspace = ?", "m.workspace = ?", of.workspace] : ["os.station = ?", "m.station = ?", of.station!];
    const want = this.#db.rows(`SELECT os.station, pw.workspace, os.name FROM org_pool_workspaces pw
      JOIN org_stations os ON os.org = pw.org AND os.pool_id = pw.pool_id AND os.mode = 'compute' WHERE pw.org = ? AND ${where[0]}`, org, where[2]!);
    const have = this.#db.rows(`SELECT m.station, m.workspace FROM station_members m JOIN workspaces w ON w.id = m.workspace
      WHERE w.org = ? AND m.access = 'oneway' AND ${where[1]}`, org, where[2]!);
    const key = (r: Row) => `${r.station as string} ${r.workspace as string}`;
    const wanted = new Set(want.map(key));
    const had = new Set(have.map(key));
    const out = { stations: new Set<string>(), workspaces: new Set<string>() };
    for (const r of want) {
      if (had.has(key(r))) continue;
      this.#db.run(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, ?, ?, ?, 1, 'oneway')
        ON CONFLICT (workspace, station) DO UPDATE SET rig = 1, access = 'oneway', enrolled_by = excluded.enrolled_by`, r.workspace, r.station, r.name, nowSeconds(), orgActor(org));
      out.stations.add(r.station as string);
      out.workspaces.add(r.workspace as string);
    }
    for (const r of have) {
      if (wanted.has(key(r))) continue;
      this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", r.workspace, r.station);
      out.stations.add(r.station as string);
      out.workspaces.add(r.workspace as string);
    }
    return out;
  }

  /** What one-way bindings changed told: each compute node its state, each workspace's stations and members theirs. */
  async #pushOneway(touched: { stations: Set<string>; workspaces: Set<string> }): Promise<void> {
    for (const station of touched.stations) this.#host.sendState(station, true);
    await this.#host.delivered();
    for (const ws of touched.workspaces) this.#host.changed(ws, true, [], null, "all");
  }

  // ── its stations ────────────────────────────────────────────────────

  orgStations(sub: OrgCaller, id: string): OrgStationView[] {
    this.#reader(sub, id);
    return this.#stationViews(id);
  }

  /** The org's stations (or the one `only`), in one read whatever their number. */
  #stationViews(org: string, only: string | null = null): OrgStationView[] {
    return this.#db.rows(`SELECT o.station, o.name, o.mode, o.workspace_id, o.pool_id, o.enrolled_at, o.enrolled_by, s.last_seen, s.version, c.caps
      FROM org_stations o LEFT JOIN stations s ON s.id = o.station LEFT JOIN station_caps c ON c.station = o.station
      WHERE o.org = ?${only === null ? "" : " AND o.station = ?"} ORDER BY o.enrolled_at, o.station`, ...(only === null ? [org] : [org, only]))
      .map((r) => ({
        id: r.station as string, name: r.name as string, mode: r.mode as OrgStationMode, workspace_id: (r.workspace_id as string | null) ?? null, pool_id: (r.pool_id as string | null) ?? null,
        org_capable: r.caps === "org-oneway", enrolled_at: r.enrolled_at as number, enrolled_by: r.enrolled_by as string,
        last_seen: (r.last_seen as number | null) ?? null, version: (r.version as string | null) ?? null,
      }));
  }

  /**
   * Refuses one who may not put a station where `at` says, nor take it from there (RFD v4.1 §1.1, P0-3): into or out of
   * a pool, who holds `infra.manage` over it; an agent station into or out of a workspace, who holds
   * `workspaces.manage` over it (its agents run as the workspace's, so its infrastructure's people never place one); an
   * agent station of none (the org's inventory), who holds either over the org.
   */
  #mayPlace(c: Control, at: { workspace: string | null; pool: string | null }): void {
    if (at.pool !== null) this.#need(c, "infra.manage", this.#pool(c.org, at.pool).team_path);
    else if (at.workspace !== null) this.#need(c, "workspaces.manage", this.#workspace(c.org, at.workspace).team_path);
    else if (!can(c, "infra.manage", null) && !can(c, "workspaces.manage", null)) fail(403, "forbidden");
  }

  /** Refuses one who may not change a station of the org where it serves (`#mayPlace`). */
  #managesStation(c: Control, s: Row): void {
    this.#mayPlace(c, s.mode === "compute" ? { workspace: null, pool: s.pool_id as string } : { workspace: (s.workspace_id as string | null) ?? null, pool: null });
  }

  /** The agent station the workspace shows as its primary: its explicit `agent_station` when still serving it, else the
   * oldest by `(enrolled_at, station)` — shared by `orgWorkspaces` and `updateOrgStation` CAS. */
  #primaryAgent(id: string, ws: string): string | null {
    const chosen = (this.#db.one("SELECT agent_station FROM workspaces WHERE id = ? AND org = ?", ws, id)?.agent_station as string | null | undefined) ?? null;
    if (chosen && this.#db.one("SELECT 1 AS x FROM org_stations WHERE org = ? AND workspace_id = ? AND mode = 'agent' AND station = ?", id, ws, chosen)) return chosen;
    return (this.#db.one("SELECT station FROM org_stations WHERE org = ? AND workspace_id = ? AND mode = 'agent' ORDER BY enrolled_at, station LIMIT 1", id, ws)?.station as string | undefined) ?? null;
  }

  /**
   * A station of the org renamed, an agent station given the one workspace it serves (`workspace`: null, none) in place
   * of the one before, a compute node moved to another pool: by one who manages where it serves now and where it would.
   */
  async updateOrgStation(sub: OrgCaller, id: string, station: string, input: Record<string, unknown>): Promise<OrgStationView> {
    const c = this.#writer(sub, id);
    const s = this.#db.one("SELECT * FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found");
    this.#managesStation(c, s);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    if (input.workspace !== undefined && s.mode !== "agent") fail(409, "compute_station_pool_managed");
    if (input.pool !== undefined && s.mode !== "compute") fail(400, "invalid_request");
    const ws = input.workspace === undefined ? undefined : input.workspace === null ? null : idOf(input.workspace);
    if (ws !== undefined) this.#mayPlace(c, { workspace: ws, pool: null });
    const pool = input.pool === undefined ? undefined : this.#pool(id, input.pool);
    if (pool) this.#mayPlace(c, { workspace: null, pool: pool.id as string });
    if (name === undefined && ws === undefined && pool === undefined) fail(400, "invalid_request");
    // `replace`: the agent station the caller saw serving `workspace` (null: none), swapped out in this one transaction,
    // or nothing changed (409 `station_changed`) when another manager got there first.
    const replace = input.replace === undefined ? undefined : input.replace === null ? null : idOf(input.replace);
    if (replace !== undefined && (ws === undefined || ws === null)) fail(400, "invalid_request");
    if (replace !== undefined && replace !== null && replace !== station) {
      const old = this.#db.one("SELECT * FROM org_stations WHERE station = ? AND org = ?", replace, id) ?? fail(409, "station_changed");
      if (old.mode !== "agent" || old.workspace_id !== ws) fail(409, "station_changed");
      this.#managesStation(c, old);
    }
    const swapped = replace !== undefined && replace !== null && replace !== station ? replace : null;
    const before = (s.workspace_id as string | null) ?? null;
    let touched = { stations: new Set<string>(), workspaces: new Set<string>() };
    const label = name ?? (s.name as string);
    this.#db.ctx.storage.transactionSync(() => {
      const primary = replace === undefined ? null : this.#primaryAgent(id, ws!);
      let promotePrimary = false;
      if (replace !== undefined) {
        // (a CAS pick/swap expects the candidate station to still be idle — or already serving this workspace — so two
        // workspaces racing for the same free station never steal it from the winner)
        const fresh = this.#db.one("SELECT workspace_id FROM org_stations WHERE station = ? AND org = ?", station, id);
        const nowAt = (fresh?.workspace_id as string | null | undefined) ?? null;
        if (nowAt !== null && nowAt !== ws) fail(409, "station_changed");
        if (replace === null) {
          if (primary !== null) fail(409, "station_changed");
        } else if (!this.#db.one("SELECT 1 AS x FROM org_stations WHERE station = ? AND org = ? AND mode = 'agent' AND workspace_id = ?", replace, id, ws!)) {
          fail(409, "station_changed");
        }
        promotePrimary = primary === replace;
      }
      // (the one swapped out leaves first, so a workspace at its cap can still swap)
      if (ws && ws !== before && ((this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL", ws)!.n as number) - (swapped !== null ? 1 : 0) >= this.#host.stationCap(ws))) fail(429, "too_many_stations");
      if (swapped !== null) {
        this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", ws!, swapped);
        this.#db.run("UPDATE org_stations SET workspace_id = NULL WHERE station = ?", swapped);
        this.#db.run("UPDATE workspaces SET agent_station = NULL WHERE id = ? AND agent_station = ?", ws!, swapped);
        touched.stations.add(swapped);
        touched.workspaces.add(ws!);
      }
      if (name !== undefined) {
        this.#db.run("UPDATE org_stations SET name = ? WHERE station = ?", name, station);
        this.#db.run("UPDATE station_members SET name = ? WHERE station = ?", name, station);
      }
      if (ws !== undefined && ws !== before) {
        if (before !== null) {
          this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", before, station);
        }
        this.#releasePrimary(id, station, null);
        if (ws !== null) this.#db.run(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, ?, ?, ?, NULL, NULL)
          ON CONFLICT (workspace, station) DO UPDATE SET rig = NULL, access = NULL, enrolled_by = excluded.enrolled_by`, ws, station, label, nowSeconds(), orgActor(id));
        this.#db.run("UPDATE org_stations SET workspace_id = ? WHERE station = ?", ws, station);
        for (const w of [before, ws]) if (w !== null) touched.workspaces.add(w);
        touched.stations.add(station);
      }
      if (promotePrimary && ws) {
        this.#db.run("UPDATE workspaces SET agent_station = ? WHERE id = ?", station, ws);
      } else if (replace !== undefined && primary !== null && ws) {
        // An older station from inventory must not take over an implicit primary on a secondary swap.
        this.#db.run("UPDATE workspaces SET agent_station = COALESCE(agent_station, ?) WHERE id = ?", primary, ws);
      }
      if (pool !== undefined && pool.id !== s.pool_id) {
        this.#db.run("UPDATE org_stations SET pool_id = ? WHERE station = ?", pool.id, station);
        touched = this.#syncOneway(id, { station });
        touched.stations.add(station);
      }
      if (name !== undefined) for (const w of this.#db.memberships(station)) touched.workspaces.add(w);
      this.#audit(id, sub, "org.station.update", { kind: "station", id: station, label }, { ...(name !== undefined ? { name } : {}), ...(ws !== undefined ? { workspace: ws, was: before } : {}), ...(replace !== undefined ? { replaced: replace } : {}), ...(pool ? { pool: pool.id, was: s.pool_id } : {}) });
    });
    if (name !== undefined) touched.stations.add(station);
    await this.#pushOneway(touched);
    this.#told(id, "stations", "workspaces", "pools");
    return this.#stationViews(id, station)[0]!;
  }

  /** A station out of the org: where it served it serves no more, the org's hold of it let go. */
  async removeOrgStation(sub: OrgCaller, id: string, station: string): Promise<void> {
    const c = this.#writer(sub, id);
    const s = this.#db.one("SELECT * FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found");
    this.#managesStation(c, s);
    const touched = this.#db.rows("SELECT m.workspace FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE m.station = ? AND w.org = ?", station, id).map((r) => r.workspace as string);
    this.#db.ctx.storage.transactionSync(() => {
      for (const ws of touched) this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", ws, station);
      this.#db.run("UPDATE workspaces SET agent_station = NULL WHERE org = ? AND agent_station = ?", id, station);
      this.#db.run("DELETE FROM org_stations WHERE station = ?", station);
      if (this.#db.memberships(station).length === 0) this.#db.run("DELETE FROM stations WHERE id = ?", station);
      this.#audit(id, sub, "org.station.remove", { kind: "station", id: station, label: s.name as string }, { workspaces: touched });
    });
    if (this.#db.memberships(station).length === 0) this.#host.disconnect(station);
    else this.#host.sendState(station, true);
    await this.#host.delivered();
    for (const ws of touched) this.#host.changed(ws, true, [], null, "all");
    this.#told(id, "stations", "workspaces", "pools", "overview");
  }

  /** Where an enrollment or a key puts a station, as given: an agent station into a workspace or none, a node into a pool. */
  #target(id: string, input: Record<string, unknown>): { mode: OrgStationMode; workspace: string | null; pool: string | null } {
    const mode = input.mode === undefined ? "agent" : input.mode === "agent" || input.mode === "compute" ? input.mode : fail(400, "invalid_mode");
    if (mode === "compute") {
      if (input.workspace !== undefined && input.workspace !== null) fail(400, "invalid_request");
      return { mode, workspace: null, pool: this.#pool(id, input.pool).id as string };
    }
    if (input.pool !== undefined && input.pool !== null) fail(400, "invalid_request");
    const ws = input.workspace === undefined || input.workspace === null ? null : idOf(input.workspace);
    if (ws !== null) this.#workspace(id, ws);
    return { mode, workspace: ws, pool: null };
  }

  /**
   * An enrollment of a station into the org (one hour, one use): an agent station into one of its workspaces, or (no
   * `workspace`) into the org's inventory to be given one later; a compute node (`mode: 'compute'`) into a pool.
   */
  async createOrgEnrollment(sub: OrgCaller, id: string, input: Record<string, unknown>, by: string | null = null): Promise<{ token: string; expires_at: number; mode: OrgStationMode; workspace: string | null; pool: string | null }> {
    // (who may not enroll here learns nothing of what is there: refused before a pool or workspace is looked up)
    const c = by === null ? this.#writer(sub, id) : null;
    const target = this.#target(id, input);
    if (c) this.#mayPlace(c, target);
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    if (target.workspace !== null && (this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL", target.workspace)!.n as number) >= this.#host.stationCap(target.workspace)) fail(429, "too_many_stations");
    const row = this.#org(id);
    if (orgStationCount(this.#db, id) >= (row.max_stations as number)) fail(429, "too_many_stations");
    const token = pastedSecret();
    const expires = nowSeconds() + ENROLLMENT_TTL_SEC;
    const hash = await digest(token);
    this.#db.ctx.storage.transactionSync(() => {
      orgWritable(this.#org(id));
      if (typeof sub !== "string") this.#mayPlace(this.#writer(sub, id), target);
      this.#target(id, { ...target, mode: target.mode });
      this.#db.run("DELETE FROM org_enrollments WHERE expires_at <= ?", nowSeconds());
      this.#db.run("INSERT INTO org_enrollments (token_hash, org, mode, workspace_id, pool_id, name, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", hash, id, target.mode, target.workspace, target.pool, name, by ?? rowBy(sub, id), expires);
      this.#audit(id, by ?? sub, "org.station.enrollment", { kind: "org", id, label: name }, { ...target, ...(by ? { provision_key: by } : {}) });
    });
    return { token, expires_at: expires, ...target };
  }

  /**
   * An org's enrollment redeemed (stations.ts `enroll`). Never to join (`join`): an agent station serves one workspace
   * (`agent_station_single_workspace`), a node its pool's (`compute_station_pool_managed`). Into a workspace: its details,
   * the token kept until the binding commits in stations.ts (`orgEnrolled`). Otherwise committed here: the station the
   * org's, an agent station serving nothing yet, a node serving its pool's workspaces one way.
   */
  redeemOrgEnrollment(hash: string, station: string, version: string | null, join = false): { into: "workspace"; by: string; org: string; workspace: string; name: string } | { into: "inventory"; org: string; name: string } | null {
    const row = this.#db.one("SELECT * FROM org_enrollments WHERE token_hash = ? AND expires_at > ?", hash, nowSeconds());
    if (!row) return null;
    const org = row.org as string;
    orgWritable(this.#org(org));
    if (join) fail(409, row.mode === "compute" ? "compute_station_pool_managed" : "agent_station_single_workspace");
    const st = this.#db.one("SELECT org FROM org_stations WHERE station = ?", station);
    if (st && st.org !== org) fail(403, "org_station_boundary");
    if (row.workspace_id !== null) {
      this.#workspace(org, row.workspace_id as string);
      return { into: "workspace", by: row.created_by as string, org, workspace: row.workspace_id as string, name: row.name as string };
    }
    const was = this.#db.memberships(station);
    if (!st && was.length > 0) fail(409, "station_outside_org");
    let touched = { stations: new Set<string>(), workspaces: new Set<string>() };
    this.#db.ctx.storage.transactionSync(() => {
      if (!st && orgStationCount(this.#db, org) >= (this.#org(org).max_stations as number)) fail(429, "too_many_stations");
      this.#db.run("DELETE FROM org_enrollments WHERE token_hash = ?", hash);
      this.#db.run("INSERT OR IGNORE INTO enrolled_stations (station, at) VALUES (?, ?)", station, nowSeconds());
      this.#db.run(`INSERT INTO stations (id, last_seen, version) VALUES (?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version`, station, nowSeconds(), version);
      // (enrolled again, it serves what this enrollment says alone)
      if (st) this.#releasePrimary(org, station, null);
      this.#db.run("DELETE FROM station_members WHERE station = ?", station);
      this.#db.run(`INSERT INTO org_stations (station, org, name, mode, workspace_id, pool_id, enrolled_at, enrolled_by) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
        ON CONFLICT (station) DO UPDATE SET name = excluded.name, mode = excluded.mode, workspace_id = NULL, pool_id = excluded.pool_id, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by`,
        station, org, row.name, row.mode, row.pool_id, nowSeconds(), row.created_by);
      if (row.mode === "compute") touched = this.#syncOneway(org, { station });
      for (const w of was) touched.workspaces.add(w);
      this.#audit(org, row.created_by as string, "org.station.enroll", { kind: "station", id: station, label: row.name as string }, { mode: row.mode, pool: row.pool_id, workspace: null });
    });
    for (const ws of touched.workspaces) this.#host.changed(ws, true, [], null, "all");
    this.#told(org, "stations", "pools", "overview", ...(was.length ? ["workspaces" as const] : []));
    return { into: "inventory", org, name: row.name as string };
  }

  // Re-enrollment replaces the placement too. Keep the explicit choice only when the station stays in place.
  #releasePrimary(org: string, station: string, next: string | null): void {
    this.#db.run("UPDATE workspaces SET agent_station = NULL WHERE org = ? AND agent_station = ? AND id IS NOT ?", org, station, next);
  }

  /** A station enrolled by an org's token into a workspace of it (stations.ts `enroll`): the org's agent station serving
   * that workspace alone from now on. Inside its transaction. */
  orgEnrolled(org: string, station: string, name: string, by: string, workspace: string): void {
    const keep = this.#db.one("SELECT 1 FROM org_stations WHERE station = ? AND org = ? AND workspace_id = ?", station, org, workspace) ? workspace : null;
    this.#releasePrimary(org, station, keep);
    this.#db.run(`INSERT INTO org_stations (station, org, name, mode, workspace_id, pool_id, enrolled_at, enrolled_by) VALUES (?, ?, ?, 'agent', ?, NULL, ?, ?)
      ON CONFLICT (station) DO UPDATE SET name = excluded.name, mode = 'agent', workspace_id = excluded.workspace_id, pool_id = NULL, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by`,
      station, org, name, workspace, nowSeconds(), by);
    this.#db.run("DELETE FROM station_members WHERE station = ? AND workspace != ?", station, workspace);
    this.#audit(org, by, "org.station.enroll", { kind: "station", id: station, label: name }, { mode: "agent", workspace });
  }

  // ── its provisioning keys ───────────────────────────────────────────

  orgProvisionKeys(sub: OrgCaller, id: string): OrgProvisionKeyView[] {
    this.#reader(sub, id);
    return this.#db.rows("SELECT id, org, name, prefix, mode, workspace_id, pool_id, created_by, created_at, expires_at, last_used_at, revoked_at FROM org_provision_keys WHERE org = ? ORDER BY created_at DESC, id DESC", id) as unknown as OrgProvisionKeyView[];
  }

  /** A key enrolling stations where it says (as `createOrgEnrollment` would put them), by one who may put them there. */
  async createOrgProvisionKey(sub: OrgCaller, id: string, input: Record<string, unknown>): Promise<OrgProvisionKeyView & { key: string }> {
    const c = this.#writer(sub, id);
    const target = this.#target(id, input);
    this.#mayPlace(c, target);
    const clean = cleanName(input.name) ?? fail(400, "invalid_name");
    const now = nowSeconds();
    let expires: number | null = null;
    const days = input.days;
    if (days !== undefined && days !== null) {
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650) fail(400, "invalid_days");
      expires = now + (days as number) * 86_400;
    }
    const active = () => this.#db.one("SELECT COUNT(*) AS n FROM org_provision_keys WHERE org = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)", id, nowSeconds())!.n as number;
    if (active() >= ORG_PROVISION_KEYS_MAX) fail(409, "too_many_keys");
    const keyId = `opk_${ulid()}`;
    const key = `${ORG_PROVISION_KEY_PREFIX}${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const prefix = key.slice(0, 14);
    const hash = await digest(key);
    this.#db.ctx.storage.transactionSync(() => {
      this.#mayPlace(this.#writer(sub, id), target);
      if (active() >= ORG_PROVISION_KEYS_MAX) fail(409, "too_many_keys");
      this.#db.run("INSERT INTO org_provision_keys (id, org, name, prefix, token_hash, mode, workspace_id, pool_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        keyId, id, clean, prefix, hash, target.mode, target.workspace, target.pool, auditBy(sub), now, expires);
      this.#audit(id, sub, "org.provision_key.create", { kind: "provision_key", id: keyId, label: clean }, { prefix, expires_at: expires, ...target });
    });
    this.#told(id, "stations");
    return { id: keyId, org: id, name: clean, prefix, mode: target.mode, workspace_id: target.workspace, pool_id: target.pool, created_by: auditBy(sub), created_at: now, expires_at: expires, last_used_at: null, revoked_at: null, key };
  }

  revokeOrgProvisionKey(sub: OrgCaller, id: string, keyId: string): { id: string; name: string; prefix: string; revoked: boolean } {
    const c = this.#writer(sub, id);
    const row = this.#db.one("SELECT * FROM org_provision_keys WHERE id = ? AND org = ?", keyId, id) ?? fail(404, "key_not_found");
    this.#mayPlace(c, { workspace: (row.workspace_id as string | null) ?? null, pool: (row.pool_id as string | null) ?? null });
    if (row.revoked_at !== null) return { id: keyId, name: row.name as string, prefix: row.prefix as string, revoked: false };
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE org_provision_keys SET revoked_at = ? WHERE id = ?", nowSeconds(), keyId);
      this.#audit(id, sub, "org.provision_key.revoke", { kind: "provision_key", id: keyId, label: row.name as string }, { prefix: row.prefix });
    });
    this.#told(id, "stations");
    return { id: keyId, name: row.name as string, prefix: row.prefix as string, revoked: true };
  }

  /** The working org key of this hash (neither revoked nor expired, its org active, where it points still there). */
  #orgKey(hash: string): Row | null {
    const now = nowSeconds();
    const row = this.#db.one(`SELECT k.*, o.name AS org_name, w.name AS workspace_name, p.name AS pool_name
      FROM org_provision_keys k JOIN orgs o ON o.id = k.org
      LEFT JOIN workspaces w ON w.id = k.workspace_id AND w.org = k.org
      LEFT JOIN org_pools p ON p.id = k.pool_id AND p.org = k.org
      WHERE k.token_hash = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?) AND o.status = 'active'
      AND (k.workspace_id IS NULL OR w.id IS NOT NULL)
      AND (k.pool_id IS NULL OR p.id IS NOT NULL)`, hash, now);
    if (!row) return null;
    const last = row.last_used_at as number | null;
    if (last === null || now - last >= PROVISION_USED_EVERY_S) this.#db.run("UPDATE org_provision_keys SET last_used_at = ? WHERE id = ?", now, row.id);
    return row;
  }

  verifyOrgProvisionKey(hash: string): { key_id: string; name: string; prefix: string; org: string; org_name: string; workspace_name: string | null; pool_name: string | null; mode: OrgStationMode; workspace: string | null; pool: string | null; expires_at: number | null } | null {
    const row = this.#orgKey(hash);
    return row ? { key_id: row.id as string, name: row.name as string, prefix: row.prefix as string, org: row.org as string, org_name: row.org_name as string,
      workspace_name: row.workspace_name as string | null, pool_name: row.pool_name as string | null,
      mode: row.mode as OrgStationMode, workspace: (row.workspace_id as string | null) ?? null, pool: (row.pool_id as string | null) ?? null, expires_at: (row.expires_at as number | null) ?? null } : null;
  }

  /** One station's enrollment by an org key (null: no working key), where the key says; its name as given. */
  async createOrgProvisionedEnrollment(hash: string, input: Record<string, unknown>): Promise<{ org: string; token: string; expires_at: number; mode: OrgStationMode; workspace: string | null; pool: string | null } | null> {
    const row = this.#orgKey(hash);
    if (!row) return null;
    const by = `opk:${row.id as string}`;
    const made = await this.createOrgEnrollment(by, row.org as string, { name: input.name, mode: row.mode, workspace: row.workspace_id, pool: row.pool_id }, by);
    return { org: row.org as string, ...made };
  }
}


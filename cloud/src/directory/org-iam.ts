import type { OrgControlRole, OrgPerm, OrgPermissions, Role } from "../types";
import type { DirectoryDb } from "./db";
import { fail } from "./types";

// ── an org's IAM, as read (RFD v4.1 §1–§4) ──────────────────────────────
// One team tree (org_teams, a forest by `parent_id`, each row's `path` its ids from its root, "/<root>/<…>/<id>/"):
// a team's subtree is read as a range of paths (`UNDER`), never by LIKE, its depth held to MAX_TEAM_DEPTH. One table
// of role bindings (org_role_bindings) says who holds what: a role (a built-in one of BUILTIN_ROLES, or one of the
// org's own in org_roles, control-plane alone) given to a person or a team (its people and those of every team under
// it), over the org, a team's subtree or (`ws_admin`, `ws_member` alone) one workspace. A control-plane role never
// lets anyone into a workspace: only the two workspace roles do, projected into `members` (`source = 'iam'`, orgs.ts
// `#project`) as they change. A suspended member holds nothing. Each read here is one statement whatever the org's
// size, its lists passed as JSON (json_each): a statement takes 100 values at most.

/** The deepest a team is (its root at 0). */
export const MAX_TEAM_DEPTH = 10;

/** The control plane's permissions, each with the scopes it holds over (a team's subtree, or the whole org). */
export const PERM_SCOPES: Readonly<Record<OrgPerm, readonly ("org" | "team")[]>> = {
  "org.settings.write": ["org"],
  "audit.read": ["org"],
  "roles.manage": ["org"],
  "bindings.manage": ["org", "team"],
  "people.manage": ["org", "team"],
  "workspaces.manage": ["org", "team"],
  "infra.manage": ["org", "team"],
};
export const ORG_PERMS = Object.keys(PERM_SCOPES) as OrgPerm[];

/** The scopes a binding is over. */
export type ScopeType = "org" | "team" | "workspace";

/** A role as bindings read it: a built-in one, or one an org made (control-plane alone). */
export interface RoleDef {
  id: string;
  name: string;
  description: string;
  kind: "control" | "workspace";
  scopes: readonly ScopeType[];
  permissions: readonly OrgPerm[];
  builtin: boolean;
}

/** The two roles that let people into a workspace, and the role they hold there. */
export const WORKSPACE_ROLES: Readonly<Record<string, "admin" | "member">> = { ws_admin: "admin", ws_member: "member" };

const builtin = (id: string, name: string, kind: RoleDef["kind"], scopes: ScopeType[], permissions: OrgPerm[], description: string): RoleDef =>
  ({ id, name, description, kind, scopes, permissions, builtin: true });

/** The built-in roles: code, never rows, so changing one changes it in every org at once. */
export const BUILTIN_ROLES: Readonly<Record<string, RoleDef>> = {
  owner: builtin("owner", "Owner", "control", ["org"], ORG_PERMS, "Everything in the org, and its owners alone give or take an owner's role"),
  org_admin: builtin("org_admin", "Org admin", "control", ["org"], ["audit.read", "roles.manage", "bindings.manage", "people.manage", "workspaces.manage", "infra.manage"], "Runs the org, but its guardrails and its owners"),
  people_admin: builtin("people_admin", "People admin", "control", ["org", "team"], ["people.manage"], "Teams, joiners and leavers"),
  infra_admin: builtin("infra_admin", "Infrastructure admin", "control", ["org", "team"], ["infra.manage"], "Compute pools and their nodes"),
  team_admin: builtin("team_admin", "Team admin", "control", ["team"], ["bindings.manage", "people.manage", "workspaces.manage", "infra.manage"], "A team's subtree: its people, workspaces, pools and who helps run it"),
  auditor: builtin("auditor", "Auditor", "control", ["org"], ["audit.read"], "Reads the audit log and who has access where"),
  ws_admin: builtin("ws_admin", "Workspace admin", "workspace", ["workspace"], [], "Into one workspace as its admin"),
  ws_member: builtin("ws_member", "Workspace member", "workspace", ["workspace"], [], "Into one workspace as a member"),
};

/** A custom role's row read as a role (null where it says what this code does not take). */
export function customRole(row: Record<string, unknown>): RoleDef | null {
  try {
    const permissions = (JSON.parse(row.permissions_json as string) as string[]).filter((p): p is OrgPerm => p in PERM_SCOPES);
    const scopes = (JSON.parse(row.scope_kinds_json as string) as string[]).filter((s): s is "org" | "team" => s === "org" || s === "team");
    return { id: row.id as string, name: row.name as string, description: (row.description as string | null) ?? "", kind: "control", scopes, permissions, builtin: false };
  } catch {
    return null;
  }
}

/** A role of an org by id: a built-in one, or one of its own; null for none. */
export function roleOf(db: DirectoryDb, org: string, id: string): RoleDef | null {
  if (Object.hasOwn(BUILTIN_ROLES, id)) return BUILTIN_ROLES[id]!;
  const row = db.one("SELECT * FROM org_roles WHERE org = ? AND id = ?", org, id);
  return row ? customRole(row) : null;
}

/** SQL: team `t` is `g` or under it (its path in the range `g.path` opens: the last '/' made '0', the next byte). */
export const UNDER = (t: string, g: string) => `${t}.path >= ${g}.path AND ${t}.path < substr(${g}.path, 1, length(${g}.path) - 1) || '0'`;

/** SQL: whether account `sub` (an expression) is of team `team` (an expression) or of one under it, in org `org`. */
const IN_TEAM = (org: string, team: string, sub: string) => `EXISTS (SELECT 1 FROM org_teams g JOIN org_teams t ON t.org = g.org AND ${UNDER("t", "g")}
  JOIN org_team_members tm ON tm.org = g.org AND tm.team_id = t.id AND tm.sub = ${sub} WHERE g.org = ${org} AND g.id = ${team})`;

/** SQL: a binding `r` (principal_type, principal_id) holds for account `sub` (an expression). */
const HOLDS = (r: string, sub: string) => `((${r}.principal_type = 'user' AND ${r}.principal_id = ${sub}) OR (${r}.principal_type = 'team' AND ${IN_TEAM(`${r}.org`, `${r}.principal_id`, sub)}))`;

/** SQL: a binding `a` in force at the time bound once (`?`). */
const IN_FORCE = (a: string) => `(${a}.expires_at IS NULL OR ${a}.expires_at > ?)`;

/** SQL: a binding `b` letting people into a workspace (its role 'admin' or 'member'). */
const WS_BINDING = (b: string) => `${b}.scope_type = 'workspace' AND ${b}.role_id IN ('ws_admin', 'ws_member')`;
const WS_ROLE = (b: string) => `CASE ${b}.role_id WHEN 'ws_admin' THEN 'admin' ELSE 'member' END`;

/** One control-plane binding holding for an account: its permissions over a scope (null: the whole org), until when. */
export interface Grant {
  id: string;
  role: string;
  perms: readonly OrgPerm[];
  scope: "org" | "team";
  scopeId: string;
  /** The team's path (null: the org). */
  path: string | null;
  expires: number | null;
}

/** What an account may do in an org's control plane: the bindings in force for it (its own, its teams'), while it is an
 * active member. */
export interface Control {
  support?: boolean;
  sub: string;
  org: string;
  /** An org owner. */
  owner: boolean;
  /** Any binding at all: it reads the org's directory (its teams, people, workspaces). */
  any: boolean;
  grants: Grant[];
  /** The roles before RFD v4 it holds, as consoles from before read them (`OrgSummary.roles`). */
  roles: OrgControlRole[];
}

/** A grant covers what belongs to the team of `path` (null: to no team, the org's alone). */
const covers = (g: Grant, path: string | null) => g.scope === "org" || (path !== null && g.path !== null && path.startsWith(g.path));

/** Whether `c` holds `perm` over what belongs to the team of `path` (null: the org itself, or what belongs to no team). */
export function can(c: Control, perm: OrgPerm, path: string | null): boolean {
  return c.grants.some((g) => g.perms.includes(perm) && covers(g, path));
}

/**
 * The latest `c` holds `perm` over `path` until: null for good, undefined where it does not hold it. A binding it gives
 * ends no later than the least of these over every permission the binding asks of it (RFD v4.1 §4.1).
 */
export function maxExpiry(c: Control, perm: OrgPerm, path: string | null): number | null | undefined {
  let out: number | undefined;
  for (const g of c.grants) {
    if (!g.perms.includes(perm) || !covers(g, path)) continue;
    if (g.expires === null) return null;
    out = out === undefined ? g.expires : Math.max(out, g.expires);
  }
  return out;
}

/** The permissions a role's binding gives over a scope of `scope`: what the role has that holds there. */
const permsAt = (role: RoleDef | null, scope: "org" | "team"): OrgPerm[] => (role ? role.permissions.filter((p) => PERM_SCOPES[p].includes(scope)) : []);

/** The role names before RFD v4 a role is read as by consoles from before: owner, an admin of any kind, an auditor. */
export function legacyRole(role: RoleDef | null): OrgControlRole | null {
  if (!role || role.kind !== "control") return null;
  if (role.id === "owner") return "owner";
  if (role.permissions.some((p) => p !== "audit.read")) return "admin";
  return role.permissions.includes("audit.read") ? "auditor" : null;
}

/** An account's control in an org at `now`; null where it is no active member of it. One read. */
export function controlOf(db: DirectoryDb, org: string, sub: string, now: number): Control | null {
  const rows = db.rows(`SELECT b.id, b.role_id, b.scope_type, b.scope_id, s.path, b.expires_at, r.id AS custom_id, r.name, r.description, r.permissions_json, r.scope_kinds_json
    FROM org_members om
    LEFT JOIN org_role_bindings b ON b.org = om.org AND b.scope_type IN ('org', 'team') AND ${IN_FORCE("b")} AND ${HOLDS("b", "om.sub")}
    LEFT JOIN org_teams s ON b.scope_type = 'team' AND s.org = b.org AND s.id = b.scope_id
    LEFT JOIN org_roles r ON r.org = b.org AND r.id = b.role_id
    WHERE om.org = ? AND om.sub = ? AND om.status = 'active'`, now, org, sub);
  if (rows.length === 0) return null;
  const grants: Grant[] = [];
  const roles = new Set<OrgControlRole>();
  for (const r of rows) {
    if (r.id === null || r.id === undefined) continue;
    const id = r.role_id as string;
    const role = Object.hasOwn(BUILTIN_ROLES, id) ? BUILTIN_ROLES[id]! : r.custom_id ? customRole({ ...r, id }) : null;
    if (!role || role.kind !== "control") continue;
    const scope = r.scope_type as "org" | "team";
    // (a team gone: its bindings with it, but one read in between holds nothing)
    if (scope === "team" && typeof r.path !== "string") continue;
    grants.push({ id: r.id as string, role: id, perms: permsAt(role, scope), scope, scopeId: r.scope_id as string, path: scope === "team" ? (r.path as string) : null, expires: (r.expires_at as number | null) ?? null });
    const legacy = legacyRole(role);
    if (legacy) roles.add(legacy);
  }
  return {
    sub, org, owner: grants.some((g) => g.role === "owner"), any: grants.length > 0, grants,
    roles: (["owner", "admin", "auditor"] as const).filter((r) => roles.has(r)),
  };
}

/** What `c` may do, as `GET /v1/orgs/:id` says it (`my_permissions`): over the org, and over each team a binding names. */
export function permissionsOf(c: Control): OrgPermissions {
  const org = new Set<OrgPerm>();
  const teams: Record<string, Set<OrgPerm>> = {};
  for (const g of c.grants) {
    const into = g.scope === "org" ? org : (teams[g.scopeId] ??= new Set());
    for (const p of g.perms) into.add(p);
  }
  const ordered = (s: Set<OrgPerm>) => ORG_PERMS.filter((p) => s.has(p));
  // (when each ends where it ends at all, as `maxExpiry` reads it there: what a console offers to give stays within it)
  const ends = (s: Set<OrgPerm>, path: string | null): Partial<Record<OrgPerm, number>> => {
    const out: Partial<Record<OrgPerm, number>> = {};
    for (const p of ordered(s)) {
      const until = maxExpiry(c, p, path);
      if (typeof until === "number") out[p] = until;
    }
    return out;
  };
  const paths = new Map(c.grants.filter((g) => g.scope === "team").map((g) => [g.scopeId, g.path]));
  const expiries = {
    org: ends(org, null),
    teams: Object.fromEntries(Object.entries(teams).map(([t, s]) => [t, ends(s, paths.get(t) ?? null)]).filter(([, e]) => Object.keys(e as object).length > 0)),
  };
  return {
    owner: c.owner, org: ordered(org), teams: Object.fromEntries(Object.entries(teams).map(([t, s]) => [t, ordered(s)])),
    ...(Object.keys(expiries.org).length > 0 || Object.keys(expiries.teams).length > 0 ? { expiries } : {}),
  };
}

/** The org's active members any control-plane binding in force holds for (or one of `role`, owners say). */
export function controlHolders(db: DirectoryDb, org: string, now: number, role: string | null = null): string[] {
  return db.rows(`SELECT om.sub FROM org_members om WHERE om.org = ? AND om.status = 'active' AND EXISTS (
      SELECT 1 FROM org_role_bindings c WHERE c.org = om.org AND c.scope_type IN ('org', 'team')${role ? " AND c.role_id = ?" : ""} AND ${IN_FORCE("c")} AND ${HOLDS("c", "om.sub")})`,
    ...(role ? [org, role, now] : [org, now])).map((r) => r.sub as string);
}

/** A team's row and those above it (`path` prefixes of its own), root first; the team itself last. */
export function lineage(db: DirectoryDb, org: string, path: string): { id: string; path: string; name: string }[] {
  return db.rows("SELECT id, path, name FROM org_teams WHERE org = ? AND substr(?, 1, length(path)) = path ORDER BY depth", org, path)
    .map((r) => ({ id: r.id as string, path: r.path as string, name: r.name as string }));
}

/**
 * Who a workspace's bindings let in at `now` (seconds), each with its role: 'admin' where any binding in force says so.
 * Its org's active members alone.
 */
export function iamTargets(db: DirectoryDb, org: string, workspace: string, now: number): Map<string, Role> {
  const rows = db.rows(`SELECT x.sub, MAX(x.role_id = 'ws_admin') AS admin FROM (
      SELECT a.principal_id AS sub, a.role_id FROM org_role_bindings a
        WHERE a.org = ? AND a.scope_id = ? AND ${WS_BINDING("a")} AND a.principal_type = 'user' AND ${IN_FORCE("a")}
      UNION ALL
      SELECT tm.sub, a.role_id FROM org_role_bindings a JOIN org_teams g ON g.org = a.org AND g.id = a.principal_id
        JOIN org_teams t ON t.org = a.org AND ${UNDER("t", "g")} JOIN org_team_members tm ON tm.org = a.org AND tm.team_id = t.id
        WHERE a.org = ? AND a.scope_id = ? AND ${WS_BINDING("a")} AND a.principal_type = 'team' AND ${IN_FORCE("a")}
    ) x JOIN org_members om ON om.org = ? AND om.sub = x.sub AND om.status = 'active' GROUP BY x.sub`,
    org, workspace, now, org, workspace, now, org);
  return new Map(rows.map((r) => [r.sub as string, r.admin === 1 ? "admin" : "member"]));
}

/** The bindings in force at `now` that let `sub` into a workspace (none for one not an active member): the role each
 * gives, when each ends and why it was given. */
export function accessOf(db: DirectoryDb, org: string, workspace: string, sub: string, now: number): { role: "admin" | "member"; expires_at: number | null; reason: string }[] {
  return db.rows(`SELECT ${WS_ROLE("a")} AS role, a.expires_at, a.reason FROM org_role_bindings a WHERE a.org = ? AND a.scope_id = ? AND ${WS_BINDING("a")} AND ${IN_FORCE("a")} AND ${HOLDS("a", "?")}
      AND EXISTS (SELECT 1 FROM org_members om WHERE om.org = a.org AND om.sub = ? AND om.status = 'active')`, org, workspace, now, sub, sub, sub)
    .map((r) => ({ role: r.role as "admin" | "member", expires_at: (r.expires_at as number | null) ?? null, reason: (r.reason as string | null) ?? "" }));
}

/** The workspaces whose bindings name any of `teams` (ids) or `subs` as their principal (given `at`, those in force then). */
export function workspacesNaming(db: DirectoryDb, org: string, teams: Iterable<string>, subs: Iterable<string> = [], at?: number): string[] {
  return db.rows(`SELECT DISTINCT b.scope_id AS workspace FROM org_role_bindings b WHERE b.org = ? AND ${WS_BINDING("b")} AND (
      (b.principal_type = 'team' AND b.principal_id IN (SELECT value FROM json_each(?))) OR (b.principal_type = 'user' AND b.principal_id IN (SELECT value FROM json_each(?))))
      AND (? IS NULL OR b.expires_at IS NULL OR b.expires_at > ?)`,
    org, JSON.stringify([...teams]), JSON.stringify([...subs]), at ?? null, at ?? null).map((r) => r.workspace as string);
}

/** The workspaces an account's bindings may let it into: bindings on it, or on any team it is of or under. */
export function workspacesOfSub(db: DirectoryDb, org: string, sub: string): string[] {
  return db.rows(`SELECT DISTINCT a.scope_id AS workspace FROM org_role_bindings a WHERE a.org = ? AND ${WS_BINDING("a")} AND ${HOLDS("a", "?")}
    UNION SELECT m.workspace FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.sub = ? AND m.source = 'iam'`, org, sub, sub, org, sub)
    .map((r) => r.workspace as string);
}

/** The path a team's subtree spans to: what a path in it is less than. */
export const pathEnd = (path: string) => path.slice(0, -1) + "0";

/** A role before RFD v4 as given (`/grants`), or a refusal. */
export function controlRole(value: unknown): OrgControlRole {
  return value === "owner" || value === "admin" || value === "auditor" ? value : fail(400, "invalid_role");
}

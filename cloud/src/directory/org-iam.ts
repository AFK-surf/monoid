import type { OrgControlRole, Role } from "../types";
import type { DirectoryDb } from "./db";
import { fail } from "./types";

// ── an org's IAM, as read (RFD v3.1 §3) ─────────────────────────────────
// One team tree (org_teams, a forest by `parent_id`, each row's `path` its ids from its root, "/<root>/<…>/<id>/"):
// a team's subtree is read as a range of paths (`UNDER`), never by LIKE, its depth held to MAX_TEAM_DEPTH. A rule on a
// team (a control-plane grant, a workspace's access) holds for the people of that team and of every team under it.
// The control plane (org_control_grants) never lets anyone into a workspace: only access rules do, projected into
// `members` (`source = 'iam'`, orgs.ts `#project`) as they change. A suspended member holds nothing of either.
// Each read here is one statement whatever the org's size, its lists passed as JSON (json_each): a statement takes
// 100 values at most.

/** The deepest a team is (its root at 0). */
export const MAX_TEAM_DEPTH = 10;

/** SQL: team `t` is `g` or under it (its path in the range `g.path` opens: the last '/' made '0', the next byte). */
export const UNDER = (t: string, g: string) => `${t}.path >= ${g}.path AND ${t}.path < substr(${g}.path, 1, length(${g}.path) - 1) || '0'`;

/** SQL: whether account `sub` (an expression) is of team `team` (an expression) or of one under it, in org `org`. */
const IN_TEAM = (org: string, team: string, sub: string) => `EXISTS (SELECT 1 FROM org_teams g JOIN org_teams t ON t.org = g.org AND ${UNDER("t", "g")}
  JOIN org_team_members tm ON tm.org = g.org AND tm.team_id = t.id AND tm.sub = ${sub} WHERE g.org = ${org} AND g.id = ${team})`;

/** SQL: a grant or rule `r` (principal_type, principal_id) holds for account `sub` (an expression). */
const HOLDS = (r: string, sub: string) => `((${r}.principal_type = 'user' AND ${r}.principal_id = ${sub}) OR (${r}.principal_type = 'team' AND ${IN_TEAM(`${r}.org`, `${r}.principal_id`, sub)}))`;

/** SQL: a rule `a` in force at the time bound once (`?`). */
const IN_FORCE = (a: string) => `(${a}.expires_at IS NULL OR ${a}.expires_at > ?)`;

/** What an account may do in an org's control plane: its grants (its own, its teams'), while it is an active member. */
export interface Control {
  sub: string;
  org: string;
  /** An org owner. */
  owner: boolean;
  /** An org-wide admin (an owner is one too). */
  admin: boolean;
  /** Reads the whole org: an owner, an org-wide admin or an auditor. */
  reader: boolean;
  /** The paths of the teams it is an admin of (each with its subtree). */
  scopes: string[];
  /** Any grant at all: it reads the org's directory (its teams, people, workspaces). */
  any: boolean;
  roles: OrgControlRole[];
}

/** An account's control in an org; null where it is no active member of it. */
export function controlOf(db: DirectoryDb, org: string, sub: string): Control | null {
  if (!db.one("SELECT 1 AS x FROM org_members WHERE org = ? AND sub = ? AND status = 'active'", org, sub)) return null;
  const grants = db.rows(`SELECT c.role, c.scope_type, s.path FROM org_control_grants c
    LEFT JOIN org_teams s ON c.scope_type = 'team' AND s.org = c.org AND s.id = c.scope_id
    WHERE c.org = ? AND ${HOLDS("c", "?")}`, org, sub, sub);
  const owner = grants.some((g) => g.role === "owner");
  const admin = owner || grants.some((g) => g.role === "admin" && g.scope_type === "org");
  return {
    sub, org, owner, admin,
    reader: admin || grants.some((g) => g.role === "auditor"),
    scopes: grants.filter((g) => g.role === "admin" && g.scope_type === "team" && typeof g.path === "string").map((g) => g.path as string),
    any: grants.length > 0,
    roles: (["owner", "admin", "auditor"] as const).filter((r) => grants.some((g) => g.role === r)),
  };
}

/** Whether `c` manages the team of path `path` (or, null, what belongs to no team: org-wide admins alone). */
export function managesPath(c: Control, path: string | null): boolean {
  return c.admin || (path !== null && c.scopes.some((p) => path.startsWith(p)));
}

/** The org's active members a control grant of `role` holds for: its owners (role 'owner'), or any grant. */
export function controlHolders(db: DirectoryDb, org: string, role: OrgControlRole | null = null): string[] {
  return db.rows(`SELECT om.sub FROM org_members om WHERE om.org = ? AND om.status = 'active' AND EXISTS (
      SELECT 1 FROM org_control_grants c WHERE c.org = om.org${role ? " AND c.role = ?" : ""} AND ${HOLDS("c", "om.sub")})`,
    ...(role ? [org, role] : [org])).map((r) => r.sub as string);
}

/** A team's row and those above it (`path` prefixes of its own), root first; the team itself last. */
export function lineage(db: DirectoryDb, org: string, path: string): { id: string; path: string; name: string }[] {
  return db.rows("SELECT id, path, name FROM org_teams WHERE org = ? AND substr(?, 1, length(path)) = path ORDER BY depth", org, path)
    .map((r) => ({ id: r.id as string, path: r.path as string, name: r.name as string }));
}

/**
 * Who a workspace's access rules let in at `now` (seconds), each with its role: 'admin' where any rule in force says so.
 * Its org's active members alone.
 */
export function iamTargets(db: DirectoryDb, org: string, workspace: string, now: number): Map<string, Role> {
  const rows = db.rows(`SELECT x.sub, MAX(x.role = 'admin') AS admin FROM (
      SELECT a.principal_id AS sub, a.role FROM org_workspace_access a
        WHERE a.org = ? AND a.workspace = ? AND a.principal_type = 'user' AND ${IN_FORCE("a")}
      UNION ALL
      SELECT tm.sub, a.role FROM org_workspace_access a JOIN org_teams g ON g.org = a.org AND g.id = a.principal_id
        JOIN org_teams t ON t.org = a.org AND ${UNDER("t", "g")} JOIN org_team_members tm ON tm.org = a.org AND tm.team_id = t.id
        WHERE a.org = ? AND a.workspace = ? AND a.principal_type = 'team' AND ${IN_FORCE("a")}
    ) x JOIN org_members om ON om.org = ? AND om.sub = x.sub AND om.status = 'active' GROUP BY x.sub`,
    org, workspace, now, org, workspace, now, org);
  return new Map(rows.map((r) => [r.sub as string, r.admin === 1 ? "admin" : "member"]));
}

/** The rules in force at `now` that let `sub` into a workspace (none for one not an active member): the role each gives,
 * and when each ends. */
export function accessOf(db: DirectoryDb, org: string, workspace: string, sub: string, now: number): { role: "admin" | "member"; expires_at: number | null }[] {
  return db.rows(`SELECT a.role, a.expires_at FROM org_workspace_access a WHERE a.org = ? AND a.workspace = ? AND ${IN_FORCE("a")} AND ${HOLDS("a", "?")}
      AND EXISTS (SELECT 1 FROM org_members om WHERE om.org = a.org AND om.sub = ? AND om.status = 'active')`, org, workspace, now, sub, sub, sub)
    .map((r) => ({ role: r.role as "admin" | "member", expires_at: (r.expires_at as number | null) ?? null }));
}

/** The workspaces whose rules name any of `teams` (ids) or `subs` as their principal. */
export function workspacesNaming(db: DirectoryDb, org: string, teams: Iterable<string>, subs: Iterable<string> = []): string[] {
  return db.rows(`SELECT DISTINCT workspace FROM org_workspace_access WHERE org = ? AND (
      (principal_type = 'team' AND principal_id IN (SELECT value FROM json_each(?))) OR (principal_type = 'user' AND principal_id IN (SELECT value FROM json_each(?))))`,
    org, JSON.stringify([...teams]), JSON.stringify([...subs])).map((r) => r.workspace as string);
}

/** The workspaces an account's rules may let it into: rules on it, or on any team it is of or under. */
export function workspacesOfSub(db: DirectoryDb, org: string, sub: string): string[] {
  return db.rows(`SELECT DISTINCT a.workspace FROM org_workspace_access a WHERE a.org = ? AND ${HOLDS("a", "?")}
    UNION SELECT m.workspace FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.sub = ? AND m.source = 'iam'`, org, sub, sub, org, sub)
    .map((r) => r.workspace as string);
}

/** The path a team's subtree spans to: what a path in it is less than. */
export const pathEnd = (path: string) => path.slice(0, -1) + "0";

/** A role of the control plane as given, or a refusal. */
export function controlRole(value: unknown): OrgControlRole {
  return value === "owner" || value === "admin" || value === "auditor" ? value : fail(400, "invalid_role");
}

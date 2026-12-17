import { ulid } from "ulid";
import { b64url, digest, nowSeconds, pastedSecret } from "../auth";
import type { OrgAccessReview, OrgAccessRuleView, OrgAuditEvent, OrgControlRole, OrgGrantView, OrgIsolation, OrgList, OrgMemberView, OrgPolicyMode, OrgPoolView, OrgProvisionKeyView, OrgStationMode, OrgStationView, OrgStatus, OrgSummary, OrgTeamView, OrgView, OrgWorkspaceView, Role } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { MAX_TEAM_DEPTH, accessOf, controlHolders, controlOf, controlRole, iamTargets, lineage, managesPath, pathEnd, workspacesNaming, workspacesOfSub, type Control } from "./org-iam";
import { DirectoryError, ENROLLMENT_TTL_SEC, LIST, cleanName, emailsOf, fail, type OrgCaps, type Row } from "./types";

// ── enterprise orgs (RFD v3.1) ───────────────────────────────────────────
// An org is a tenant above workspaces: its people (org_members, and emails invited before they signed in, org_invited),
// one team tree (org-iam.ts), its control plane (org_control_grants: owners, admins of the org or of a team's subtree,
// auditors), its workspaces and the rules letting people into them (org_workspace_access), its compute pools and the
// workspaces each serves one way, the stations it holds, and a pool of seats, workspaces, stations and rigs its
// workspaces share. A control role lets nobody into a workspace: its rules do, projected into `members` as
// `source = 'iam'` in the transaction that changes what they read (`#project`). An owner or admin steps into one only by
// a rule on themselves that ends within two hours, saying why (`addAccess`), its credentials ending with it
// (`credentialLimit`) and the rule taken out as it ends (`sweepExpiredAccess`, by the Directory's alarm). Whoever else
// is in an org's workspace is a guest there (`source = 'guest'`), where the org's policy lets guests in.
// Nobody gives what they could not have given themselves: a team's people, its place in the tree and a rule naming it
// are changed only by one who manages everything that team inherits (`#guardInherit`).
// Org workspaces trust the cloud: they take no lock, and no owner is kept in them (the org governs them). Every change
// is one transaction with its audit event, written to the outbox and delivered to the org's own log (org-audit.ts); its
// control plane's people are told the lists that changed (AccountEvent `org`).

/** An org provisioning key's beginning, which `/v1/provision/*` takes beside a workspace's (`sfpk_`). */
export const ORG_PROVISION_KEY_PREFIX = "sfopk_";
/** The largest pool an operator gives an org. */
const ORG_MAX = { seats: 100_000, workspaces: 10_000, stations: 10_000, rigs: 10_000 } as const;
const ORG_PROVISION_KEYS_MAX = 20;
const PROVISION_USED_EVERY_S = 300;
/** The longest an owner or admin lets themselves into a workspace for (RFD v3.1 §3.2). */
export const INTERVENTION_MAX_S = 2 * 60 * 60;
/** Who stands for an org in rows that name a person (a station's `enrolled_by`, a pool's binding): no account is. */
export const orgActor = (org: string) => `org:${org}`;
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
const allows = (policy: unknown, override: unknown) => policy === "allow" || (policy === "by_workspace" && override === 1);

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
const nullableFlag = (v: unknown): 0 | 1 | null => (v === null ? null : asFlag(v));
const reasonOf = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, REASON_MAX) : v === undefined ? "" : fail(400, "invalid_request"));
const json = (values: Iterable<string>) => JSON.stringify([...values]);

export class DirectoryOrgs {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  // ── who may, and what is told ───────────────────────────────────────

  #org(id: string): Row {
    return this.#db.one("SELECT * FROM orgs WHERE id = ?", id) ?? fail(404, "org_not_found");
  }

  /** The caller's control in an org: 404 for one not its active member. */
  #ctl(sub: string, org: string): Control {
    this.#org(org);
    return controlOf(this.#db, org, sub) ?? fail(404, "org_not_found");
  }

  /** One who reads the org's directory: any control role. */
  #reader(sub: string, org: string): Control {
    const c = this.#ctl(sub, org);
    if (!c.any) fail(403, "forbidden");
    return c;
  }

  /** One who changes the org, which is active. */
  #writer(sub: string, org: string): Control {
    const c = this.#ctl(sub, org);
    if (!c.any) fail(403, "forbidden");
    orgWritable(this.#org(org));
    return c;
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

  /** Refuses one who does not manage what belongs to the team of `path` (null: to no team). */
  #manages(c: Control, path: unknown): void {
    if (!managesPath(c, typeof path === "string" ? path : null)) fail(403, "forbidden");
  }

  /** Whether `c` may give (or take) a control grant: an owner any; an org-wide admin an admin's; a team admin a team
   * admin's within what it manages. */
  #mayGrant(c: Control, g: { role?: unknown; scope_type?: unknown; scope_path?: unknown }): boolean {
    if (c.owner) return true;
    if (g.role !== "admin") return false;
    if (g.scope_type === "org") return c.admin;
    return managesPath(c, typeof g.scope_path === "string" ? g.scope_path : null);
  }

  /**
   * Refuses what would give the people of `teams` (ids) what `c` could not give: every control grant and every
   * workspace those teams hold must be within what `c` manages. A team's people are changed, it is moved under another,
   * only so (RFD v3.1 §3.3).
   */
  #guardInherit(c: Control, teams: string[]): void {
    if (c.owner || teams.length === 0) return;
    const grants = this.#db.rows(`SELECT g.role, g.scope_type, s.path AS scope_path FROM org_control_grants g
      LEFT JOIN org_teams s ON g.scope_type = 'team' AND s.org = g.org AND s.id = g.scope_id
      WHERE g.org = ? AND g.principal_type = 'team' AND g.principal_id IN (SELECT value FROM json_each(?))`, c.org, json(teams));
    for (const g of grants) if (!this.#mayGrant(c, g)) fail(403, "forbidden");
    const held = this.#db.rows(`SELECT DISTINCT t.path FROM org_workspace_access a JOIN workspaces w ON w.id = a.workspace
      LEFT JOIN org_teams t ON t.org = w.org AND t.id = w.team_id
      WHERE a.org = ? AND a.principal_type = 'team' AND a.principal_id IN (SELECT value FROM json_each(?))`, c.org, json(teams));
    for (const w of held) this.#manages(c, w.path);
  }

  /** Whether `c` may put people into the team of `path`: it manages it and all it inherits (`#guardInherit`). */
  #mayInherit(c: Control, path: string): boolean {
    if (!managesPath(c, path)) return false;
    try {
      this.#guardInherit(c, lineage(this.#db, c.org, path).map((a) => a.id));
      return true;
    } catch (error) {
      if (error instanceof DirectoryError) return false;
      throw error;
    }
  }

  /** An event for the org's log, written to the outbox in the caller's transaction (org-audit.ts). */
  #audit(org: string, actor: string, action: string, target: { kind: string; id: string; label: string }, detail: Record<string, unknown> = {}): OrgAuditEvent {
    const email = (this.#db.one("SELECT email FROM users WHERE sub = ?", actor)?.email as string | undefined) ?? "";
    const event: OrgAuditEvent = {
      id: ulid(), created_at: nowSeconds(), actor_sub: actor, actor_email: email.toLowerCase(), action,
      target_kind: target.kind, target_id: target.id, target_label: target.label.slice(0, 200), detail: JSON.stringify(detail),
    };
    this.#host.deliver("org_audit", org, { audit: [event] }, { always: true });
    return event;
  }

  /** Tells the org's control plane which of its lists changed, and the operator's console. */
  #told(org: string, ...lists: OrgList[]): void {
    const readers = controlHolders(this.#db, org);
    if (readers.length > 0) this.#host.tell(readers, { type: "org", id: org, lists: [...new Set([...lists, "audit" as const])] });
    this.#host.adminChanged("orgs");
  }

  /** The org's stations, and the whole stations of its workspaces, told their state again (its policy, its name). */
  #pushPolicy(org: string): void {
    for (const row of this.#db.rows(`SELECT station FROM org_stations WHERE org = ?
      UNION SELECT m.station FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.rig IS NULL`, org, org)) this.#host.sendState(row.station as string, true);
  }

  /** An org keeps an active owner: refused (inside the transaction that would leave none, which it undoes) otherwise. */
  #keepAnOwner(org: string): void {
    if (controlHolders(this.#db, org, "owner").length === 0) fail(409, "last_org_owner");
  }

  // ── the projection ──────────────────────────────────────────────────

  /**
   * A workspace's members made what its rules say at `now` (iamTargets), in the caller's transaction: those they let
   * in and are not are added, as `iam`; one in already otherwise (a guest, one from before the org) is taken over; the
   * `iam` ones they no longer let in go, their credentials revoked and their rigs there gone; a role lowered is
   * revoked too, its credentials naming the old one.
   */
  #project(org: string, ws: string, now = nowSeconds()): Moved {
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
      if (was.role === role) continue;
      moved.changed.push(sub);
      // (lower than it was: the credentials it holds say more than it is now)
      if (was.role === "owner" || role === "member") this.#host.revoke(ws, "sub", sub);
    }
    for (const [sub, was] of have) {
      if (was.source !== "iam" || want.has(sub)) continue;
      this.#db.run("DELETE FROM members WHERE workspace = ? AND sub = ?", ws, sub);
      this.#host.revoke(ws, "sub", sub);
      if (this.#host.rigsGone(ws, sub)) moved.shared = true;
      moved.removed.push(sub);
    }
    return moved;
  }

  #projectAll(org: string, workspaces: Iterable<string>, now = nowSeconds()): Moved[] {
    return [...new Set(workspaces)].map((ws) => this.#project(org, ws, now));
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

  // ── the operator's console ──────────────────────────────────────────
  // (what the operator does is kept in the platform's own `admin_audit` (org-api.ts `audited`), never in the org's log:
  // its people would read of acts none of them can do, by an operator's account they were never told of)

  #view(row: Row, roles?: OrgControlRole[]): OrgView {
    const id = row.id as string;
    return {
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
      ...(roles ? { roles } : {}),
    };
  }

  /** An org made by the operator: its name, its pool, its first owner (an account now, or by email at its first sign-in). */
  adminCreateOrg(by: string, input: Record<string, unknown>): OrgView {
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const [owner] = emailsOf([input.owner_email]);
    const max = this.#limits(input, true) as Required<OrgLimits>;
    const id = `org_${ulid()}`;
    const now = nowSeconds();
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run(`INSERT INTO orgs (id, name, status, max_seats, max_workspaces, max_stations, max_rigs, created_by, created_at) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        id, name, max.max_seats, max.max_workspaces, max.max_stations, max.max_rigs, by, now);
      const accounts = this.#db.byEmail(owner!);
      if (accounts.length === 0) {
        this.#db.run("INSERT INTO org_invited (org, email, control_role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)", id, owner, by, now);
      }
      for (const account of accounts) {
        this.#db.run("INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, ?, 'active', ?, ?)", id, account, by, now);
        this.#db.run("INSERT INTO org_control_grants (id, org, principal_type, principal_id, role, scope_type, scope_id, granted_by, created_at) VALUES (?, ?, 'user', ?, 'owner', 'org', ?, ?, ?)", `g_${ulid()}`, id, account, id, by, now);
      }
    });
    this.#told(id, "overview", "members", "grants");
    return this.#view(this.#org(id));
  }

  adminListOrgs(): OrgView[] {
    return this.#db.rows("SELECT * FROM orgs ORDER BY created_at DESC, id DESC").map((r) => this.#view(r));
  }

  adminGetOrg(id: string): OrgView & { owners: { sub: string | null; email: string }[] } {
    const row = this.#org(id);
    const owners = [
      ...this.#db.rows(`SELECT g.principal_id AS sub, COALESCE(u.email, '') AS email FROM org_control_grants g LEFT JOIN users u ON u.sub = g.principal_id
        WHERE g.org = ? AND g.role = 'owner' AND g.principal_type = 'user' ORDER BY g.created_at, g.id`, id).map((r) => ({ sub: r.sub as string, email: r.email as string })),
      ...this.#db.rows("SELECT email FROM org_invited WHERE org = ? AND control_role = 'owner' ORDER BY added_at", id).map((r) => ({ sub: null, email: r.email as string })),
    ];
    return { ...this.#view(row), owners };
  }

  /** The operator renames an org, changes its pool, suspends it or lets it be again. */
  adminUpdateOrg(id: string, input: Record<string, unknown>): OrgView {
    this.#org(id);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const status = input.status === undefined ? undefined : input.status === "active" || input.status === "suspended" ? input.status : fail(400, "invalid_status");
    const max = this.#limits(input, false);
    if (name === undefined && status === undefined && Object.keys(max).length === 0) fail(400, "invalid_request");
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE orgs SET name = ? WHERE id = ?", name, id);
      if (status !== undefined) this.#db.run("UPDATE orgs SET status = ? WHERE id = ?", status, id);
      for (const [column, value] of Object.entries(max)) this.#db.run(`UPDATE orgs SET ${column} = ? WHERE id = ?`, value, id);
    });
    // (its workspaces' members list it by name; suspended, their credentials are refused as asked again)
    if (name !== undefined || status !== undefined) for (const w of this.#db.rows("SELECT id FROM workspaces WHERE org = ?", id)) this.#host.changed(w.id as string, true, [], null, "none");
    this.#pushPolicy(id);
    this.#told(id, "overview");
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

  /** The orgs an account is an active member of, with its control roles in each. */
  orgsOf(sub: string): OrgSummary[] {
    return this.#db.rows(`SELECT o.id, o.name, o.status FROM org_members om JOIN orgs o ON o.id = om.org
      WHERE om.sub = ? AND om.status = 'active' ORDER BY o.created_at`, sub)
      .map((r) => ({ id: r.id as string, name: r.name as string, status: r.status as OrgStatus, roles: controlOf(this.#db, r.id as string, sub)?.roles ?? [] }));
  }

  /** An org: its whole view to its control plane; its name and what it lets a member do, to a member. */
  org(sub: string, id: string): OrgView | (OrgSummary & { allow_member_create_ws: boolean }) {
    const c = this.#ctl(sub, id);
    const row = this.#org(id);
    if (c.any) return this.#view(row, c.roles);
    return { id, name: row.name as string, status: row.status as OrgStatus, roles: [], allow_member_create_ws: flag(row.allow_member_create_ws) };
  }

  /** Its owners, org-wide admins and auditors read its audit log (on its own object). */
  orgRead(sub: string, id: string): void {
    if (!this.#ctl(sub, id).reader) fail(403, "forbidden");
  }

  /** An org's name and policy, its owners' to change. Guests a policy no longer lets in go at once. */
  updateOrg(sub: string, id: string, input: Record<string, unknown>): OrgView {
    const c = this.#writer(sub, id);
    if (!c.owner) fail(403, "forbidden");
    const row = this.#org(id);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const set: Record<string, unknown> = {};
    for (const key of ["allow_member_create_ws", "allow_byod_station"]) if (input[key] !== undefined) set[key] = asFlag(input[key]);
    for (const key of ["guests_policy", "xshare_policy"]) if (input[key] !== undefined) set[key] = policyOf(input[key]);
    if (name === undefined && Object.keys(set).length === 0) fail(400, "invalid_request");
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE orgs SET name = ? WHERE id = ?", name, id);
      for (const [column, value] of Object.entries(set)) this.#db.run(`UPDATE orgs SET ${column} = ? WHERE id = ?`, value as string | number, id);
      if (set.guests_policy !== undefined) moved = this.#dropGuests(id, null);
      this.#audit(id, sub, "org.update", { kind: "org", id, label: name ?? (row.name as string) }, { ...(name !== undefined ? { name } : {}), ...set });
    });
    this.#announce(moved);
    if (name !== undefined) for (const w of this.#db.rows("SELECT id FROM workspaces WHERE org = ?", id)) this.#host.changed(w.id as string, true, [], null, "none");
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces");
    return this.#view(this.#org(id), c.roles);
  }

  /** The guests of the org's workspaces (or the one `only`) its policy no longer lets in taken out, in the caller's transaction. */
  #dropGuests(org: string, only: string | null): Moved[] {
    const out: Moved[] = [];
    const rows = this.#db.rows(`SELECT m.workspace, m.sub FROM members m JOIN workspaces w ON w.id = m.workspace JOIN orgs o ON o.id = w.org
      WHERE w.org = ? AND m.source = 'guest'${only ? " AND w.id = ?" : ""}
      AND NOT (o.guests_policy = 'allow' OR (o.guests_policy = 'by_workspace' AND w.allow_guests_override = 1))`, ...(only ? [org, only] : [org]));
    for (const r of rows) {
      const ws = r.workspace as string;
      const sub = r.sub as string;
      this.#db.run("DELETE FROM members WHERE workspace = ? AND sub = ?", ws, sub);
      this.#host.revoke(ws, "sub", sub);
      const shared = this.#host.rigsGone(ws, sub);
      out.push({ ws, added: [], removed: [sub], changed: [], shared });
    }
    return out;
  }

  // ── its teams ───────────────────────────────────────────────────────

  orgTeams(sub: string, id: string): OrgTeamView[] {
    this.#reader(sub, id);
    return this.#teams(id);
  }

  #teamView(org: string, team: string): OrgTeamView {
    return this.#teams(org).find((t) => t.id === team)!;
  }

  /** The org's teams, root first along each branch (by path), in two reads whatever their number. */
  #teams(org: string): OrgTeamView[] {
    const counts = new Map(this.#db.rows("SELECT team_id, COUNT(*) AS n FROM org_team_members WHERE org = ? GROUP BY team_id", org).map((r) => [r.team_id as string, r.n as number]));
    return this.#db.rows("SELECT id, parent_id, path, depth, name, manager_sub, created_at FROM org_teams WHERE org = ? ORDER BY path", org)
      .map((r) => ({ id: r.id as string, parent_id: (r.parent_id as string | null) ?? null, path: r.path as string, depth: r.depth as number, name: r.name as string, manager_sub: (r.manager_sub as string | null) ?? null, created_at: r.created_at as number, members: counts.get(r.id as string) ?? 0 }));
  }

  #managerOf(org: string, value: unknown): string | null {
    if (value === undefined || value === null) return null;
    return this.#db.one("SELECT sub FROM org_members WHERE org = ? AND sub = ?", org, idOf(value))?.sub as string ?? fail(404, "member_not_found");
  }

  /** A team made under `parent_id` (none: a root), by one who manages its parent (a root, an org-wide admin). */
  createTeam(sub: string, id: string, input: Record<string, unknown>): OrgTeamView {
    const c = this.#writer(sub, id);
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const parent = input.parent_id === undefined || input.parent_id === null ? null : this.#team(id, input.parent_id);
    this.#manages(c, parent?.path ?? null);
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
   * A team renamed or its manager named (by one who manages it), or moved under another (`parent_id`, null a root): by
   * one who manages both its parent and the new one, and all the new parent brings it (`#guardInherit`), never under
   * itself (`team_cycle`) nor deeper than MAX_TEAM_DEPTH with all under it (`team_depth_exceeded`).
   */
  async updateTeam(sub: string, id: string, team: string, input: Record<string, unknown>): Promise<OrgTeamView> {
    const c = this.#writer(sub, id);
    const t = this.#team(id, team);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const manager = input.manager_sub === undefined ? undefined : this.#managerOf(id, input.manager_sub);
    const moving = input.parent_id !== undefined && (input.parent_id ?? null) !== ((t.parent_id as string | null) ?? null);
    if (name === undefined && manager === undefined && !moving) fail(400, "invalid_request");
    this.#manages(c, t.path);
    let gained: string[] = [];
    let lost: string[] = [];
    let move: { path: string; delta: number; parent: string | null } | null = null;
    if (moving) {
      const parent = input.parent_id === null ? null : this.#team(id, input.parent_id);
      const old = t.parent_id === null ? null : this.#team(id, t.parent_id);
      this.#manages(c, old?.path ?? null);
      this.#manages(c, parent?.path ?? null);
      if (parent && (parent.path as string).startsWith(t.path as string)) fail(409, "team_cycle");
      const depth = parent ? (parent.depth as number) + 1 : 0;
      const deepest = this.#db.one(`SELECT MAX(depth) AS d FROM org_teams WHERE org = ? AND path >= ? AND path < ?`, id, t.path, pathEnd(t.path as string))!.d as number;
      if (deepest - (t.depth as number) + depth > MAX_TEAM_DEPTH) fail(400, "team_depth_exceeded");
      const before = new Set(lineage(this.#db, id, t.path as string).map((a) => a.id).filter((a) => a !== team));
      const after = new Set(parent ? lineage(this.#db, id, parent.path as string).map((a) => a.id) : []);
      gained = [...after].filter((a) => !before.has(a));
      lost = [...before].filter((a) => !after.has(a));
      // (what it leaves is taken from its people as much as what it gains is given them: both only by one who manages it all)
      this.#guardInherit(c, [...gained, ...lost]);
      move = { path: `${(parent?.path as string | undefined) ?? "/"}${team}/`, delta: depth - (t.depth as number), parent: parent?.id as string ?? null };
    }
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE org_teams SET name = ? WHERE org = ? AND id = ?", name, id, team);
      if (manager !== undefined) this.#db.run("UPDATE org_teams SET manager_sub = ? WHERE org = ? AND id = ?", manager, id, team);
      if (move) {
        const old = t.path as string;
        this.#db.run("UPDATE org_teams SET parent_id = ? WHERE org = ? AND id = ?", move.parent, id, team);
        this.#db.run(`UPDATE org_teams SET path = ? || substr(path, ?), depth = depth + ? WHERE org = ? AND path >= ? AND path < ?`,
          move.path, old.length + 1, move.delta, id, old, pathEnd(old));
        moved = this.#projectAll(id, workspacesNaming(this.#db, id, [...gained, ...lost]));
        // (its people may have been owners by a team it is no longer under)
        if (lost.length > 0) this.#keepAnOwner(id);
      }
      this.#audit(id, sub, move ? "org.team.move" : "org.team.update", { kind: "team", id: team, label: name ?? (t.name as string) },
        { ...(name !== undefined ? { name } : {}), ...(manager !== undefined ? { manager_sub: manager } : {}), ...(move ? { parent_id: move.parent, was: t.parent_id } : {}) });
    });
    this.#announce(moved);
    this.#told(id, "teams", ...(moved.length > 0 ? (["access", "workspaces"] as const) : []));
    await this.#host.delivered();
    return this.#teamView(id, team);
  }

  /** A team with none under it deleted, by one who manages its parent: its people, the grants and rules naming it, go. */
  async deleteTeam(sub: string, id: string, team: string): Promise<void> {
    const c = this.#writer(sub, id);
    const t = this.#team(id, team);
    this.#manages(c, t.parent_id === null ? null : this.#team(id, t.parent_id).path);
    if (this.#db.one("SELECT 1 AS x FROM org_teams WHERE org = ? AND parent_id = ?", id, team)) fail(409, "team_has_children");
    // (its people leave what it and every team above it let them into, and the grants it holds go: as taking each of
    // them out of it would, only by one who manages all of that)
    const line = lineage(this.#db, id, t.path as string).map((a) => a.id);
    this.#guardInherit(c, line);
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const touched = workspacesNaming(this.#db, id, line);
      this.#db.run("DELETE FROM org_team_members WHERE org = ? AND team_id = ?", id, team);
      this.#db.run("DELETE FROM org_control_grants WHERE org = ? AND ((principal_type = 'team' AND principal_id = ?) OR (scope_type = 'team' AND scope_id = ?))", id, team, team);
      this.#db.run("DELETE FROM org_workspace_access WHERE org = ? AND principal_type = 'team' AND principal_id = ?", id, team);
      this.#db.run("UPDATE workspaces SET team_id = NULL WHERE org = ? AND team_id = ?", id, team);
      this.#db.run("UPDATE org_pools SET team_id = NULL WHERE org = ? AND team_id = ?", id, team);
      this.#db.run("DELETE FROM org_teams WHERE org = ? AND id = ?", id, team);
      // (its owners may have been owners by it alone)
      this.#keepAnOwner(id);
      moved = this.#projectAll(id, touched);
      this.#audit(id, sub, "org.team.delete", { kind: "team", id: team, label: t.name as string });
    });
    this.#announce(moved);
    this.#told(id, "teams", "grants", "workspaces", "pools", "access", "members");
    await this.#host.delivered();
  }

  /** One of the org's people into a team (`on`) or out of it, by one who manages the team and all it inherits. */
  async setTeamMember(sub: string, id: string, team: string, target: string, on: boolean): Promise<OrgTeamView> {
    const c = this.#writer(sub, id);
    const t = this.#team(id, team);
    this.#db.one("SELECT 1 AS x FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    this.#manages(c, t.path);
    const line = lineage(this.#db, id, t.path as string).map((a) => a.id);
    this.#guardInherit(c, line);
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      if (on) this.#db.run("INSERT INTO org_team_members (org, team_id, sub, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", id, team, target, nowSeconds());
      else this.#db.run("DELETE FROM org_team_members WHERE org = ? AND team_id = ? AND sub = ?", id, team, target);
      if (!on) this.#keepAnOwner(id);
      moved = this.#projectAll(id, workspacesNaming(this.#db, id, line));
      this.#audit(id, sub, on ? "org.team.member_add" : "org.team.member_remove", { kind: "team", id: team, label: t.name as string }, { sub: target });
    });
    this.#announce(moved);
    this.#told(id, "teams", "members", "access");
    await this.#host.delivered();
    return this.#teamView(id, team);
  }

  // ── its people ──────────────────────────────────────────────────────

  /** An org's people, each with their teams and the workspaces of the org they are in; emails invited too. */
  orgMembers(sub: string, id: string): OrgMemberView[] {
    this.#reader(sub, id);
    const teams = new Map<string, string[]>();
    for (const r of this.#db.rows("SELECT sub, team_id FROM org_team_members WHERE org = ? ORDER BY team_id", id)) {
      teams.set(r.sub as string, [...(teams.get(r.sub as string) ?? []), r.team_id as string]);
    }
    const inWorkspaces = new Map<string, { id: string; role: Role }[]>();
    for (const r of this.#db.rows("SELECT m.sub, w.id, m.role FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.source = 'iam' ORDER BY w.created_at, w.id", id)) {
      inWorkspaces.set(r.sub as string, [...(inWorkspaces.get(r.sub as string) ?? []), { id: r.id as string, role: r.role as Role }]);
    }
    const members = this.#db.rows(`SELECT om.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name, om.status, om.added_by, om.added_at
      FROM org_members om LEFT JOIN users u ON u.sub = om.sub WHERE om.org = ? ORDER BY om.added_at, om.sub`, id)
      .map((r): OrgMemberView => ({ sub: r.sub as string, email: r.email as string, name: r.name as string, status: r.status as OrgStatus, added_by: r.added_by as string, added_at: r.added_at as number, teams: teams.get(r.sub as string) ?? [], workspaces: inWorkspaces.get(r.sub as string) ?? [] }));
    const pending = this.#db.rows("SELECT email, initial_teams_json, control_role, added_by, added_at FROM org_invited WHERE org = ? ORDER BY added_at, email", id)
      .map((r): OrgMemberView => ({ sub: null, email: r.email as string, name: "", status: "pending", added_by: r.added_by as string, added_at: r.added_at as number, teams: JSON.parse(r.initial_teams_json as string) as string[], ...(r.control_role ? { control_role: r.control_role as OrgControlRole } : {}), workspaces: [] }));
    return [...members, ...pending];
  }

  /**
   * People added to the org by email, into `teams` at once if given: an account's membership now, else an invitation
   * its first sign-in takes up. An org-wide admin adds anyone; a team admin into the teams it manages alone, as
   * `setTeamMember` does. The pool keeps a seat for each new one.
   */
  async addOrgMembers(sub: string, id: string, input: Record<string, unknown>): Promise<{ joined: string[]; invited: string[]; already: string[] }> {
    const c = this.#writer(sub, id);
    const row = this.#org(id);
    const emails = emailsOf(input.emails);
    const teams = (Array.isArray(input.teams) ? input.teams : input.teams === undefined ? [] : fail(400, "invalid_request")).map((t) => this.#team(id, t));
    if (teams.length === 0 && !c.admin) fail(403, "forbidden");
    const line = new Set<string>();
    for (const t of teams) {
      this.#manages(c, t.path);
      for (const a of lineage(this.#db, id, t.path as string)) line.add(a.id);
    }
    this.#guardInherit(c, [...line]);
    if (orgSeats(this.#db, id, emails) > (row.max_seats as number)) fail(429, "org_seats_full");
    const teamIds = [...new Set(teams.map((t) => t.id as string))];
    const joined: string[] = [];
    const invited: string[] = [];
    const already: string[] = [];
    const subs: string[] = [];
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      for (const email of emails) {
        const accounts = this.#db.byEmail(email);
        if (accounts.length === 0) {
          const kept = this.#db.one("SELECT initial_teams_json FROM org_invited WHERE org = ? AND email = ?", id, email);
          const all = [...new Set([...(kept ? (JSON.parse(kept.initial_teams_json as string) as string[]) : []), ...teamIds])];
          this.#db.run(`INSERT INTO org_invited (org, email, initial_teams_json, added_by, added_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (org, email) DO UPDATE SET initial_teams_json = excluded.initial_teams_json`, id, email, JSON.stringify(all), sub, now);
          invited.push(email);
          continue;
        }
        let fresh = false;
        for (const account of accounts) {
          if (!this.#db.one("SELECT 1 AS x FROM org_members WHERE org = ? AND sub = ?", id, account)) {
            this.#db.run("INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, ?, 'active', ?, ?)", id, account, sub, now);
            fresh = true;
          }
          for (const team of teamIds) this.#db.run("INSERT INTO org_team_members (org, team_id, sub, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", id, team, account, now);
          subs.push(account);
        }
        (fresh ? joined : already).push(email);
      }
      moved = this.#projectAll(id, workspacesNaming(this.#db, id, line));
      this.#audit(id, sub, "org.member.add", { kind: "org", id, label: row.name as string }, { emails, teams: teamIds });
    });
    this.#announce(moved);
    if (subs.length > 0) this.#host.tell(subs, { type: "org", id, lists: ["overview"] });
    this.#told(id, "overview", "members", "teams", "access");
    await this.#host.delivered();
    return { joined, invited, already };
  }

  /** An org member's membership suspended (out of every workspace of the org at once) or active again. */
  async updateOrgMember(sub: string, id: string, target: string, input: Record<string, unknown>): Promise<OrgMemberView> {
    const c = this.#writer(sub, id);
    if (!c.admin) fail(403, "forbidden");
    const row = this.#org(id);
    const current = this.#db.one("SELECT status FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    const status = input.status === "active" || input.status === "suspended" ? (input.status as OrgStatus) : fail(400, "invalid_status");
    if (!c.owner && controlHolders(this.#db, id, "owner").includes(target)) fail(403, "forbidden");
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE org_members SET status = ? WHERE org = ? AND sub = ?", status, id, target);
      if (status === "suspended") this.#keepAnOwner(id);
      if (status === "active" && current.status === "suspended" && orgSeats(this.#db, id) > (row.max_seats as number)) fail(429, "org_seats_full");
      moved = this.#projectAll(id, workspacesOfSub(this.#db, id, target));
      // (suspended, out of the org's workspaces it is in otherwise too: a guest from before it joined, say)
      if (status === "suspended") moved.push(...this.#dropOthers(id, target));
      this.#audit(id, sub, "org.member.update", { kind: "member", id: target, label: this.#label(target) }, { status, was: current.status });
    });
    this.#announce(moved);
    this.#host.tell([target], LIST, { type: "org", id, lists: ["overview"] });
    this.#told(id, "members", "access");
    await this.#host.delivered();
    return this.orgMembers(sub, id).find((m) => m.sub === target)!;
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
  removeOrgInvited(sub: string, id: string, raw: string): void {
    const c = this.#writer(sub, id);
    if (!c.admin) fail(403, "forbidden");
    const email = emailsOf([raw])[0]!;
    const pending = this.#db.one("SELECT control_role FROM org_invited WHERE org = ? AND email = ?", id, email) ?? fail(404, "member_not_found");
    if (pending.control_role !== null && !c.owner) fail(403, "forbidden");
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
   * One person out of the org at once, in one transaction (JML's leaver): out of its teams, its grants and the rules
   * naming them gone, out of every workspace of the org (by a rule or not), what waits for their email there gone,
   * their credentials there revoked and their rigs there gone; their org membership removed, or suspended. Their account
   * and every workspace of no org or of another org are left as they are.
   */
  async offboardMember(sub: string, id: string, target: string, mode: unknown = "remove"): Promise<{ sub: string; mode: "remove" | "suspend"; workspaces: string[] }> {
    const c = this.#writer(sub, id);
    if (!c.admin) fail(403, "forbidden");
    const how = mode === undefined || mode === "remove" ? "remove" : mode === "suspend" ? "suspend" : fail(400, "invalid_mode");
    this.#db.one("SELECT 1 AS x FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    if (!c.owner && controlHolders(this.#db, id, "owner").includes(target)) fail(403, "forbidden");
    const email = this.#label(target);
    const touched = new Set(workspacesOfSub(this.#db, id, target));
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_team_members WHERE org = ? AND sub = ?", id, target);
      this.#db.run("DELETE FROM org_control_grants WHERE org = ? AND principal_type = 'user' AND principal_id = ?", id, target);
      this.#db.run("DELETE FROM org_workspace_access WHERE org = ? AND principal_type = 'user' AND principal_id = ?", id, target);
      this.#db.run("DELETE FROM org_invited WHERE org = ? AND email = ?", id, email);
      if (how === "remove") this.#db.run("DELETE FROM org_members WHERE org = ? AND sub = ?", id, target);
      else this.#db.run("UPDATE org_members SET status = 'suspended' WHERE org = ? AND sub = ?", id, target);
      this.#keepAnOwner(id);
      moved = [...this.#projectAll(id, touched), ...this.#dropOthers(id, target)];
      for (const table of ["invitations", "added", "added_mail_retries"]) this.#db.run(`DELETE FROM ${table} WHERE email = ? AND workspace IN (SELECT id FROM workspaces WHERE org = ?)`, email, id);
      for (const table of ["devices", "lock_requests"]) this.#db.run(`DELETE FROM ${table} WHERE sub = ? AND workspace IN (SELECT id FROM workspaces WHERE org = ?)`, target, id);
      this.#audit(id, sub, "org.member.offboard", { kind: "member", id: target, label: email }, { mode: how, workspaces: moved.filter((m) => m.removed.length).map((m) => m.ws) });
    });
    this.#host.resetDevicesSeen({ sub: target });
    this.#announce(moved);
    this.#host.tell([target], LIST, { type: "org", id, lists: ["overview"] });
    this.#told(id, "overview", "members", "teams", "grants", "workspaces", "access");
    await this.#host.delivered();
    return { sub: target, mode: how, workspaces: moved.filter((m) => m.removed.length > 0).map((m) => m.ws) };
  }

  /** An account signing in with an email invited to orgs: their member from now on, in the teams and role it was given
   * (workspaces.ts upsertUser). */
  joinOrgInvited(sub: string, email: string): void {
    const rows = this.#db.rows("SELECT org, initial_teams_json, control_role, added_by FROM org_invited WHERE email = ? AND org IN (SELECT id FROM orgs WHERE status = 'active')", email.toLowerCase());
    if (rows.length === 0) return;
    const moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      for (const r of rows) {
        const org = r.org as string;
        this.#db.run("INSERT INTO org_members (org, sub, status, added_by, added_at) VALUES (?, ?, 'active', ?, ?) ON CONFLICT (org, sub) DO NOTHING", org, sub, r.added_by, now);
        // (into the teams its inviter may still put people in, as `setTeamMember` would let them now: the rest skipped)
        const given = this.#db.rows("SELECT id, path FROM org_teams WHERE org = ? AND id IN (SELECT value FROM json_each(?))", org, r.initial_teams_json);
        const inviter = controlOf(this.#db, org, r.added_by as string);
        const teams = given.filter((t) => inviter !== null && this.#mayInherit(inviter, t.path as string));
        const skipped = given.filter((t) => !teams.includes(t)).map((t) => t.id as string);
        for (const t of teams) this.#db.run("INSERT INTO org_team_members (org, team_id, sub, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", org, t.id, sub, now);
        if (r.control_role) this.#db.run("INSERT INTO org_control_grants (id, org, principal_type, principal_id, role, scope_type, scope_id, granted_by, created_at) VALUES (?, ?, 'user', ?, ?, 'org', ?, ?, ?)", `g_${ulid()}`, org, sub, r.control_role, org, r.added_by, now);
        this.#db.run("DELETE FROM org_invited WHERE org = ? AND email = ?", org, email.toLowerCase());
        const line = teams.flatMap((t) => lineage(this.#db, org, t.path as string).map((a) => a.id));
        moved.push(...this.#projectAll(org, workspacesNaming(this.#db, org, line)));
        this.#audit(org, sub, "org.member.activate", { kind: "member", id: sub, label: email.toLowerCase() }, { teams: teams.map((t) => t.id), ...(skipped.length ? { skipped_teams: skipped } : {}), ...(r.control_role ? { control_role: r.control_role } : {}) });
      }
    });
    this.#announce(moved);
    for (const r of rows) this.#told(r.org as string, "members", "overview", "teams", "grants", "access");
  }

  /** An account is not deleted while it is the last active owner of an org: an org keeps one to govern it. */
  orgAccountGoing(sub: string): void {
    for (const r of this.#db.rows("SELECT org FROM org_members WHERE sub = ? AND status = 'active'", sub)) {
      const owners = controlHolders(this.#db, r.org as string, "owner");
      if (owners.length === 1 && owners[0] === sub) fail(409, "last_org_owner");
    }
  }

  /** An account deleted (members.ts `deleteAccount`, inside its transaction): out of every org, its teams, grants and
   * rules naming it gone, written to each org's log. */
  orgAccountGoneTx(sub: string, email: string | null): string[] {
    const lower = email?.toLowerCase() ?? null;
    const orgs = this.#db.rows("SELECT org FROM org_members WHERE sub = ? UNION SELECT org FROM org_invited WHERE email = ?", sub, lower).map((r) => r.org as string);
    for (const org of orgs) this.#audit(org, sub, "org.member.account_deleted", { kind: "member", id: sub, label: lower ?? sub });
    this.#db.run("DELETE FROM org_team_members WHERE sub = ?", sub);
    this.#db.run("DELETE FROM org_control_grants WHERE principal_type = 'user' AND principal_id = ?", sub);
    this.#db.run("DELETE FROM org_workspace_access WHERE principal_type = 'user' AND principal_id = ?", sub);
    this.#db.run("DELETE FROM org_members WHERE sub = ?", sub);
    this.#db.run("UPDATE org_teams SET manager_sub = NULL WHERE manager_sub = ?", sub);
    if (lower) this.#db.run("DELETE FROM org_invited WHERE email = ?", lower);
    return orgs;
  }

  /** The orgs an account left told, their control plane reading their people again. */
  orgsTold(orgs: string[]): void {
    for (const org of orgs) this.#told(org, "overview", "members", "teams", "grants", "access");
  }

  // ── its control plane ───────────────────────────────────────────────

  orgGrants(sub: string, id: string): OrgGrantView[] {
    this.#reader(sub, id);
    return this.#db.rows("SELECT id, principal_type, principal_id, role, scope_type, scope_id, granted_by, created_at FROM org_control_grants WHERE org = ? ORDER BY created_at, id", id) as unknown as OrgGrantView[];
  }

  /**
   * A control role given to a person of the org or a team (its people and those under it): an owner's or an auditor's
   * over the org, an admin's over the org or a team's subtree. An owner gives any; an org-wide admin an admin's; a team
   * admin an admin's within what it manages (`#mayGrant`).
   */
  addGrant(sub: string, id: string, input: Record<string, unknown>): OrgGrantView {
    const c = this.#writer(sub, id);
    const type = principalType(input.principal_type);
    const principal = type === "team" ? (this.#team(id, input.principal_id).id as string)
      : (this.#db.one("SELECT sub FROM org_members WHERE org = ? AND sub = ?", id, idOf(input.principal_id))?.sub as string | undefined) ?? fail(404, "member_not_found");
    const role = controlRole(input.role);
    const scopeType = input.scope_type === undefined ? (role === "admin" && input.scope_id !== undefined ? "team" : "org") : input.scope_type === "org" || input.scope_type === "team" ? input.scope_type : fail(400, "invalid_request");
    if (scopeType === "team" && role !== "admin") fail(400, "invalid_role");
    const scope = scopeType === "org" ? { id, path: null } : (() => { const t = this.#team(id, input.scope_id); return { id: t.id as string, path: t.path as string }; })();
    if (!this.#mayGrant(c, { role, scope_type: scopeType, scope_path: scope.path })) fail(403, "forbidden");
    const kept = this.#db.one("SELECT id FROM org_control_grants WHERE org = ? AND principal_type = ? AND principal_id = ? AND role = ? AND scope_type = ? AND scope_id = ?", id, type, principal, role, scopeType, scope.id);
    const grant = (kept?.id as string | undefined) ?? `g_${ulid()}`;
    if (!kept) {
      this.#db.ctx.storage.transactionSync(() => {
        this.#db.run("INSERT INTO org_control_grants (id, org, principal_type, principal_id, role, scope_type, scope_id, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", grant, id, type, principal, role, scopeType, scope.id, sub, nowSeconds());
        this.#audit(id, sub, "org.grant.add", { kind: "grant", id: grant, label: `${role}:${scopeType}` }, { principal_type: type, principal_id: principal, role, scope_type: scopeType, scope_id: scope.id });
      });
      this.#told(id, "grants", "overview");
    }
    return this.#db.one("SELECT id, principal_type, principal_id, role, scope_type, scope_id, granted_by, created_at FROM org_control_grants WHERE id = ?", grant) as unknown as OrgGrantView;
  }

  /** A control role taken back, by one who could give it; an org keeps an active owner. */
  removeGrant(sub: string, id: string, grant: string): void {
    const c = this.#writer(sub, id);
    const g = this.#db.one(`SELECT g.*, s.path AS scope_path FROM org_control_grants g LEFT JOIN org_teams s ON g.scope_type = 'team' AND s.org = g.org AND s.id = g.scope_id
      WHERE g.org = ? AND g.id = ?`, id, grant) ?? fail(404, "grant_not_found");
    if (!this.#mayGrant(c, g)) fail(403, "forbidden");
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_control_grants WHERE id = ?", grant);
      this.#keepAnOwner(id);
      this.#audit(id, sub, "org.grant.remove", { kind: "grant", id: grant, label: `${g.role}:${g.scope_type}` }, { principal_type: g.principal_type, principal_id: g.principal_id });
    });
    this.#told(id, "grants", "overview");
  }

  // ── its workspaces ──────────────────────────────────────────────────

  orgWorkspaces(sub: string, id: string): OrgWorkspaceView[] {
    this.#reader(sub, id);
    return this.#workspaceViews(id);
  }

  #workspaceView(org: string, ws: string): OrgWorkspaceView {
    return this.#workspaceViews(org, ws)[0]!;
  }

  /** The org's workspaces as its control plane sees them (or the one `only`), in five reads whatever their number. */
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
    const agents = new Map<string, string>();
    for (const r of this.#db.rows(`SELECT s.workspace_id, s.station FROM org_stations s JOIN workspaces w ON w.id = s.workspace_id WHERE s.org = ? AND s.mode = 'agent'${pick} ORDER BY s.enrolled_at, s.station`, ...args)) {
      if (!agents.has(r.workspace_id as string)) agents.set(r.workspace_id as string, r.station as string);
    }
    const pools = new Map<string, { id: string; allow_vault_inject: boolean }[]>();
    for (const r of this.#db.rows(`SELECT pw.workspace, pw.pool_id, pw.allow_vault_inject FROM org_pool_workspaces pw JOIN workspaces w ON w.id = pw.workspace WHERE pw.org = ?${pick} ORDER BY pw.created_at, pw.pool_id`, ...args)) {
      pools.set(r.workspace as string, [...(pools.get(r.workspace as string) ?? []), { id: r.pool_id as string, allow_vault_inject: r.allow_vault_inject === 1 }]);
    }
    const nullable = (v: unknown) => (v === null || v === undefined ? null : v === 1);
    return this.#db.rows(`SELECT w.id, w.name, w.created_at, w.team_id, w.max_members, w.max_stations, w.hub_enabled, w.allow_guests_override, w.allow_external_xshare_override
      FROM workspaces w WHERE w.org = ?${pick} ORDER BY w.created_at, w.id`, ...args).map((w) => {
      const ws = w.id as string;
      return {
        id: ws, name: w.name as string, created_at: w.created_at as number, team_id: (w.team_id as string | null) ?? null,
        members: people.get(ws)?.members ?? 0, guests: people.get(ws)?.guests ?? 0,
        stations: stations.get(ws)?.stations ?? 0, rigs: stations.get(ws)?.rigs ?? 0,
        max_members: (w.max_members as number | null) ?? null, max_stations: (w.max_stations as number | null) ?? null,
        hub_enabled: w.hub_enabled === 1,
        allow_guests_override: nullable(w.allow_guests_override), allow_external_xshare_override: nullable(w.allow_external_xshare_override),
        agent_station: agents.get(ws) ?? null, pools: pools.get(ws) ?? [],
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
   * A workspace made in the org (`team_id` the team whose admins manage it): by one who manages that team (none: an
   * org-wide admin), or by any member where the org lets them, who is let into it as its admin by a rule of its own.
   * Nobody else is in it until its rules say so.
   */
  async createOrgWorkspace(sub: string, id: string, input: Record<string, unknown>): Promise<OrgWorkspaceView> {
    this.#org(id);
    const c = controlOf(this.#db, id, sub) ?? fail(404, "org_not_found");
    const row = this.#org(id);
    orgWritable(row);
    const team = input.team_id === undefined || input.team_id === null ? null : this.#team(id, input.team_id);
    const manager = managesPath(c, (team?.path as string | undefined) ?? null);
    if (!manager && (!flag(row.allow_member_create_ws) || team !== null)) fail(403, "forbidden");
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const limits = this.#subLimits(input);
    if ((this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number) >= (row.max_workspaces as number)) fail(429, "org_workspaces_full");
    const ws = ulid();
    const now = nowSeconds();
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO workspaces (id, name, created_by, created_at, org, team_id, max_members, max_stations) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ws, name, sub, now, id, team?.id ?? null, limits.max_members ?? null, limits.max_stations ?? null);
      if (!manager) {
        this.#db.run("INSERT INTO org_workspace_access (id, org, workspace, principal_type, principal_id, role, granted_by, reason, created_at) VALUES (?, ?, ?, 'user', ?, 'admin', ?, 'created', ?)", `a_${ulid()}`, id, ws, sub, sub, now);
        moved = [this.#project(id, ws, now)];
      }
      this.#audit(id, sub, "org.workspace.create", { kind: "workspace", id: ws, label: name }, { team_id: team?.id ?? null, ...limits });
    });
    this.#announce(moved);
    this.#host.adminChanged("workspaces");
    this.#told(id, "overview", "workspaces", "access");
    await this.#host.delivered();
    return this.#workspaceView(id, ws);
  }

  /** A workspace of the org renamed, moved to another team, its sub-limits, Hub or overrides changed, by one who manages it. */
  updateOrgWorkspace(sub: string, id: string, ws: string, input: Record<string, unknown>): OrgWorkspaceView {
    const c = this.#writer(sub, id);
    const w = this.#workspace(id, ws);
    this.#manages(c, w.team_path);
    const row = this.#org(id);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const limits = this.#subLimits(input);
    const hub = input.hub_enabled === undefined ? undefined : asFlag(input.hub_enabled);
    const team = input.team_id === undefined ? undefined : input.team_id === null ? null : this.#team(id, input.team_id);
    if (team !== undefined) this.#manages(c, team?.path ?? null);
    const guests = input.allow_guests_override === undefined ? undefined : nullableFlag(input.allow_guests_override);
    const xshare = input.allow_external_xshare_override === undefined ? undefined : nullableFlag(input.allow_external_xshare_override);
    if (guests === 1 && row.guests_policy !== "by_workspace") fail(409, "org_policy_locked");
    if (xshare === 1 && row.xshare_policy !== "by_workspace") fail(409, "org_policy_locked");
    if (name === undefined && hub === undefined && team === undefined && guests === undefined && xshare === undefined && Object.keys(limits).length === 0) fail(400, "invalid_request");
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE workspaces SET name = ? WHERE id = ?", name, ws);
      for (const [column, value] of Object.entries(limits)) this.#db.run(`UPDATE workspaces SET ${column} = ? WHERE id = ?`, value, ws);
      if (hub !== undefined) this.#db.run("UPDATE workspaces SET hub_enabled = ? WHERE id = ?", hub === 1 ? 1 : null, ws);
      if (team !== undefined) this.#db.run("UPDATE workspaces SET team_id = ? WHERE id = ?", team?.id ?? null, ws);
      if (guests !== undefined) this.#db.run("UPDATE workspaces SET allow_guests_override = ? WHERE id = ?", guests, ws);
      if (xshare !== undefined) this.#db.run("UPDATE workspaces SET allow_external_xshare_override = ? WHERE id = ?", xshare, ws);
      if (guests !== undefined) moved = this.#dropGuests(id, ws);
      this.#audit(id, sub, "org.workspace.update", { kind: "workspace", id: ws, label: name ?? (w.name as string) },
        { ...(name !== undefined ? { name } : {}), ...limits, ...(hub !== undefined ? { hub_enabled: hub === 1 } : {}), ...(team !== undefined ? { team_id: team?.id ?? null } : {}),
          ...(guests !== undefined ? { allow_guests_override: guests } : {}), ...(xshare !== undefined ? { allow_external_xshare_override: xshare } : {}) });
    });
    this.#announce(moved);
    if (hub !== undefined) this.#host.hubChanged(ws);
    this.#host.changed(ws, true, name !== undefined ? this.#db.invitees(ws) : [], null, "all", name !== undefined && this.#db.peerWorkspaces(ws).length > 0);
    if (name !== undefined) this.#host.notifyStationPeers(ws);
    this.#told(id, "workspaces", "overview");
    return this.#workspaceView(id, ws);
  }

  /** A workspace of the org deleted, by one who manages it (its serverless stations first: directory/l4es.ts `managedGuard`). */
  async deleteOrgWorkspace(sub: string, id: string, ws: string): Promise<void> {
    const c = this.#writer(sub, id);
    this.#manages(c, this.#workspace(id, ws).team_path);
    this.#host.removeWorkspace(ws, false, sub);
    await this.#host.delivered();
  }

  /** What of the org named a workspace going (workspaces.ts `remove`, inside its transaction). */
  orgWorkspaceDeletedTx(id: string, ws: string, name: string, actor: string): void {
    this.#db.run("DELETE FROM org_workspace_access WHERE org = ? AND workspace = ?", id, ws);
    this.#db.run("DELETE FROM org_pool_workspaces WHERE org = ? AND workspace = ?", id, ws);
    this.#db.run("DELETE FROM org_enrollments WHERE org = ? AND workspace_id = ?", id, ws);
    this.#db.run("UPDATE org_provision_keys SET revoked_at = ? WHERE org = ? AND workspace_id = ? AND revoked_at IS NULL", nowSeconds(), id, ws);
    this.#db.run("UPDATE org_stations SET workspace_id = NULL WHERE org = ? AND workspace_id = ?", id, ws);
    this.#audit(id, actor, "org.workspace.delete", { kind: "workspace", id: ws, label: name });
  }

  orgWorkspaceRemoved(id: string): void {
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces", "stations", "members", "access", "pools");
  }

  /**
   * A workspace of no org brought into this one (under `team_id`, if given): by one who manages that team and owns the
   * workspace. Its people of the org are let in by rules of their own (owners and admins as admins), the others stay
   * as guests where the org lets guests in (`workspace_has_external_members` where it lets none). One in safe mode is
   * unlocked first (the org's workspaces trust the cloud, a lock's do not); one of another org stays there. `dry_run`
   * says what it would bring (its guests, whatever the policy) and changes nothing.
   */
  async adoptWorkspace(sub: string, id: string, input: Record<string, unknown>): Promise<{ workspace: string; adopted: boolean; guests: { sub: string | null; email: string; role: Role }[] }> {
    const c = this.#writer(sub, id);
    const row = this.#org(id);
    const ws = typeof input.workspace === "string" ? input.workspace : fail(400, "invalid_request");
    const team = input.team_id === undefined || input.team_id === null ? null : this.#team(id, input.team_id);
    this.#manages(c, team?.path ?? null);
    const caller = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws, sub) ?? fail(404, "workspace_not_found");
    if (caller.role !== "owner") fail(403, "workspace_owner_required");
    const w = this.#db.one("SELECT id, name, org FROM workspaces WHERE id = ?", ws) ?? fail(404, "workspace_not_found");
    if (w.org === id) fail(409, "already_in_org");
    if (w.org !== null) fail(409, "workspace_in_other_org");
    if (this.#host.locked(ws)) fail(409, "locked_workspace_must_unlock_first");
    this.#db.lowerEmails();
    const people = new Set(this.#db.rows("SELECT sub FROM org_members WHERE org = ? AND status = 'active'", id).map((r) => r.sub as string));
    const members = this.#db.rows("SELECT m.sub, COALESCE(u.email_lower, '') AS email, m.role FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ? ORDER BY m.added_at", ws)
      .map((r) => ({ sub: r.sub as string, email: r.email as string, role: r.role as Role }));
    const guests: { sub: string | null; email: string; role: Role }[] = members.filter((m) => !people.has(m.sub));
    const known = new Set(this.#db.rows(`SELECT u.email_lower AS e FROM org_members om JOIN users u ON u.sub = om.sub WHERE om.org = ? UNION SELECT email FROM org_invited WHERE org = ?`, id, id).map((r) => r.e as string));
    for (const g of guests) known.add(g.email);
    for (const person of this.#db.rows(`SELECT email, role FROM added WHERE workspace = ? UNION SELECT email, role FROM invitations WHERE workspace = ? AND email IS NOT NULL AND expires_at > ?`, ws, ws, nowSeconds())) {
      const email = (person.email as string).toLowerCase();
      if (known.has(email)) continue;
      known.add(email);
      guests.push({ sub: null, email, role: person.role as Role });
    }
    if (this.#db.one("SELECT 1 FROM station_members m JOIN org_stations o ON o.station = m.station WHERE m.workspace = ? AND o.org != ?", ws, id)) fail(409, "station_in_other_org");
    // (a station of it serving another workspace too would run agents for both: it serves one alone first)
    if (this.#db.one("SELECT 1 AS x FROM station_members m1 JOIN station_members m2 ON m2.station = m1.station AND m2.workspace != m1.workspace WHERE m1.workspace = ? LIMIT 1", ws)) fail(409, "agent_station_single_workspace");
    const stations = this.#db.one(`SELECT COUNT(*) AS n FROM (SELECT station FROM org_stations WHERE org = ?
      UNION SELECT m.station FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE (w.org = ? OR w.id = ?) AND m.rig IS NULL)`, id, id, ws)!.n as number;
    if (stations > (row.max_stations as number)) fail(429, "too_many_stations");
    const rigs = this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig = 1 AND access IS NOT 'oneway'", ws)!.n as number;
    if (orgRigCount(this.#db, id) + rigs > (row.max_rigs as number)) fail(429, "too_many_rigs");
    if ((this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number) >= (row.max_workspaces as number)) fail(429, "org_workspaces_full");
    const seats = this.#db.rows("SELECT u.email_lower AS e FROM members m JOIN users u ON u.sub = m.sub WHERE m.workspace = ? UNION SELECT email FROM added WHERE workspace = ?", ws, ws).map((r) => r.e as string);
    if (orgSeats(this.#db, id, seats) > (row.max_seats as number)) fail(429, "org_seats_full");
    if (input.dry_run === true) return { workspace: ws, adopted: false, guests };
    if (guests.length > 0 && row.guests_policy === "deny") fail(409, "workspace_has_external_members");
    const now = nowSeconds();
    let moved: Moved[] = [];
    const lowered: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE workspaces SET org = ?, team_id = ?, allow_guests_override = ? WHERE id = ? AND org IS NULL", id, team?.id ?? null, guests.length > 0 && row.guests_policy === "by_workspace" ? 1 : null, ws);
      for (const m of members) {
        if (people.has(m.sub)) {
          this.#db.run("INSERT INTO org_workspace_access (id, org, workspace, principal_type, principal_id, role, granted_by, reason, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?, 'adopted', ?)",
            `a_${ulid()}`, id, ws, m.sub, m.role === "owner" || m.role === "admin" ? "admin" : "member", sub, now);
          continue;
        }
        this.#db.run("UPDATE members SET source = 'guest', role = 'member' WHERE workspace = ? AND sub = ?", ws, m.sub);
        if (m.role !== "member") {
          this.#host.revoke(ws, "sub", m.sub);
          lowered.push(m.sub);
        }
      }
      // (what waits for an email comes in as a guest, a member)
      this.#db.run("UPDATE added SET role = 'member' WHERE workspace = ?", ws);
      this.#db.run("UPDATE invitations SET role = 'member' WHERE workspace = ?", ws);
      moved = [this.#project(id, ws, now)];
      this.#audit(id, sub, "org.workspace.adopt", { kind: "workspace", id: ws, label: w.name as string }, { team_id: team?.id ?? null, guests: guests.map((g) => g.email) });
    });
    this.#announce(moved);
    // (its members see it in the org, and its stations hear their workspace is the org's)
    this.#host.changed(ws, true, lowered, null, "all");
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces", "stations", "members", "access");
    await this.#host.delivered();
    return { workspace: ws, adopted: true, guests };
  }

  // ── who is let into its workspaces ──────────────────────────────────

  #ruleView(r: Row): OrgAccessRuleView {
    return {
      id: r.id as string, workspace: r.workspace as string, principal_type: r.principal_type as "user" | "team", principal_id: r.principal_id as string,
      role: r.role as "admin" | "member", granted_by: r.granted_by as string, reason: r.reason as string, created_at: r.created_at as number, expires_at: (r.expires_at as number | null) ?? null,
    };
  }

  /** A workspace's rules, to those who manage it and the org's readers. */
  accessRules(sub: string, id: string, ws: string): OrgAccessRuleView[] {
    const c = this.#reader(sub, id);
    const w = this.#workspace(id, ws);
    if (!c.reader) this.#manages(c, w.team_path);
    return this.#db.rows("SELECT * FROM org_workspace_access WHERE org = ? AND workspace = ? ORDER BY created_at, id", id, ws).map((r) => this.#ruleView(r));
  }

  /**
   * A rule letting a person of the org or a team (its people and those under it) into a workspace as its admins or
   * members, until `expires_at` if given: by one who manages the workspace. One letting themselves in (an owner or
   * admin stepping in) does it for two hours at most and says why, the workspace's admins told at once.
   */
  async addAccess(sub: string, id: string, ws: string, input: Record<string, unknown>): Promise<OrgAccessRuleView> {
    const c = this.#writer(sub, id);
    const w = this.#workspace(id, ws);
    this.#manages(c, w.team_path);
    const type = principalType(input.principal_type);
    const principal = type === "team" ? (this.#team(id, input.principal_id).id as string)
      : (this.#db.one("SELECT sub FROM org_members WHERE org = ? AND sub = ?", id, idOf(input.principal_id))?.sub as string | undefined) ?? fail(404, "member_not_found");
    const role = input.role === "admin" || input.role === "member" ? input.role : fail(400, "invalid_role");
    const now = nowSeconds();
    const expires = input.expires_at === undefined || input.expires_at === null ? null
      : typeof input.expires_at === "number" && Number.isInteger(input.expires_at) && input.expires_at > now ? input.expires_at : fail(400, "invalid_expires");
    const reason = reasonOf(input.reason);
    // (oneself: any account of the caller's email; a team: one it would let the caller in by, or raise them by)
    const mine = new Set([sub, ...this.#db.byEmail(this.#db.one("SELECT email FROM users WHERE sub = ?", sub)?.email as string | null ?? null)]);
    const self = type === "user" && mine.has(principal);
    if (self && (expires === null || expires - now > INTERVENTION_MAX_S)) fail(400, "invalid_expires");
    if (self && !reason) fail(400, "reason_required");
    const rule = `a_${ulid()}`;
    let moved: Moved[] = [];
    let included = false;
    this.#db.ctx.storage.transactionSync(() => {
      const before = type === "team" ? iamTargets(this.#db, id, ws, now) : null;
      this.#db.run("INSERT INTO org_workspace_access (id, org, workspace, principal_type, principal_id, role, granted_by, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        rule, id, ws, type, principal, role, sub, reason, now, expires);
      if (before) {
        const after = iamTargets(this.#db, id, ws, now);
        included = [...mine].some((m) => after.has(m) && (!before.has(m) || (before.get(m) === "member" && after.get(m) === "admin")));
      }
      moved = [this.#project(id, ws, now)];
      this.#audit(id, sub, self ? "access.intervene" : "access.grant", { kind: "workspace", id: ws, label: w.name as string },
        { rule, principal_type: type, principal_id: principal, role, expires_at: expires, ...(reason ? { reason } : {}), ...(included ? { self_included: true } : {}) });
    });
    this.#announce(moved);
    if (expires !== null) await this.#host.orgExpiry(expires);
    if (self || included) {
      const admins = this.#db.rows("SELECT sub FROM members WHERE workspace = ? AND role IN ('owner', 'admin')", ws).map((r) => r.sub as string).filter((a) => !mine.has(a));
      this.#host.tell(admins, { type: "org_intervention", org: id, workspace: ws, by: sub, reason, expires_at: expires });
    }
    this.#told(id, "access", "workspaces", "members");
    await this.#host.delivered();
    return this.#ruleView(this.#db.one("SELECT * FROM org_workspace_access WHERE id = ?", rule)!);
  }

  /** A rule taken back, by one who manages its workspace. */
  async removeAccess(sub: string, id: string, ws: string, rule: string): Promise<void> {
    const c = this.#writer(sub, id);
    const w = this.#workspace(id, ws);
    this.#manages(c, w.team_path);
    const r = this.#db.one("SELECT * FROM org_workspace_access WHERE org = ? AND workspace = ? AND id = ?", id, ws, rule) ?? fail(404, "access_not_found");
    let moved: Moved[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_workspace_access WHERE id = ?", rule);
      moved = [this.#project(id, ws)];
      this.#audit(id, sub, "access.revoke", { kind: "workspace", id: ws, label: w.name as string }, { rule, principal_type: r.principal_type, principal_id: r.principal_id, role: r.role });
    });
    this.#announce(moved);
    this.#told(id, "access", "workspaces", "members");
    await this.#host.delivered();
  }

  /**
   * The rules that ended by `now` (seconds) taken out (the Directory's alarm): their workspaces' members made what the
   * rest say, written to each org's log as `access.expired`. When the next one ends (null: none does).
   */
  sweepExpiredAccess(now: number): number | null {
    const ended = this.#db.rows("SELECT * FROM org_workspace_access WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at", now);
    if (ended.length > 0) {
      let moved: Moved[] = [];
      this.#db.ctx.storage.transactionSync(() => {
        for (const r of ended) {
          this.#db.run("DELETE FROM org_workspace_access WHERE id = ?", r.id);
          this.#audit(r.org as string, "system", "access.expired", { kind: "workspace", id: r.workspace as string, label: r.workspace as string },
            { rule: r.id, principal_type: r.principal_type, principal_id: r.principal_id, role: r.role, expires_at: r.expires_at });
        }
        const byOrg = new Map<string, Set<string>>();
        for (const r of ended) byOrg.set(r.org as string, (byOrg.get(r.org as string) ?? new Set()).add(r.workspace as string));
        moved = [...byOrg].flatMap(([org, wss]) => this.#projectAll(org, wss, now));
      });
      this.#announce(moved);
      for (const org of new Set(ended.map((r) => r.org as string))) this.#told(org, "access", "workspaces", "members");
    }
    return (this.#db.one("SELECT MIN(expires_at) AS at FROM org_workspace_access WHERE expires_at IS NOT NULL")?.at as number | null) ?? null;
  }

  /**
   * What a member's credential for a workspace of an org says (directory.ts `credentialDevice`, hub.ts
   * `tokenMaterialForUser`): undefined for one there by no rule (a guest). Otherwise the role its rules in force give
   * now, and when the credential ends: where a rule giving that role is for good, never sooner than usual; where every
   * rule giving it ends, as the last of them does (so a lasting member's admin for an hour holds an admin's credential
   * for that hour alone). Where the members kept say otherwise (a rule ended before the alarm took it out), they are
   * made what the rules say first; where none lets them in now, they go and no credential is given.
   */
  credentialLimit(sub: string, ws: string): { role: Role; expiresAt?: number } | undefined {
    const row = this.#db.one("SELECT w.org, m.role FROM workspaces w JOIN members m ON m.workspace = w.id AND m.sub = ? AND m.source = 'iam' WHERE w.id = ? AND w.org IS NOT NULL", sub, ws);
    if (!row) return undefined;
    const org = row.org as string;
    const now = nowSeconds();
    const rules = accessOf(this.#db, org, ws, sub, now);
    const role: Role = rules.some((r) => r.role === "admin") ? "admin" : "member";
    if (rules.length === 0 || role !== row.role) {
      let moved: Moved[] = [];
      this.#db.ctx.storage.transactionSync(() => {
        moved = [this.#project(org, ws, now)];
      });
      this.#announce(moved);
      if (rules.length === 0) fail(403, "forbidden");
    }
    const giving = rules.filter((r) => role === "member" || r.role === "admin");
    return giving.some((r) => r.expires_at === null) ? { role } : { role, expiresAt: Math.max(...giving.map((r) => r.expires_at!)) };
  }

  /**
   * Who is let in where, as it is now (`GET /v1/orgs/:org/access`): a workspace's members by its rules, each with the
   * rules letting them in, the teams between each rule's and theirs, and when the last ends; its guests apart. A pool:
   * the workspaces it serves and its stations. In a few reads whatever their number.
   */
  accessReview(sub: string, id: string, query: { workspace?: string | null; pool?: string | null }): OrgAccessReview | { pool: string; workspaces: OrgPoolView["workspaces"]; stations: string[] } {
    const c = this.#reader(sub, id);
    if (query.pool) {
      const p = this.#pool(id, query.pool);
      if (!c.reader) this.#manages(c, p.team_path);
      const view = this.#poolViews(id, p.id as string)[0]!;
      return { pool: view.id, workspaces: view.workspaces, stations: view.stations };
    }
    const ws = query.workspace ?? fail(400, "invalid_request");
    const w = this.#workspace(id, ws);
    if (!c.reader) this.#manages(c, w.team_path);
    const now = nowSeconds();
    const rules = this.#db.rows("SELECT * FROM org_workspace_access WHERE org = ? AND workspace = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, id", id, ws, now);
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

  orgPools(sub: string, id: string): OrgPoolView[] {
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

  /** A compute pool made (under `team_id`, whose admins manage it), by one who manages that team (none: an org-wide admin). */
  createPool(sub: string, id: string, input: Record<string, unknown>): OrgPoolView {
    const c = this.#writer(sub, id);
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const team = input.team_id === undefined || input.team_id === null ? null : this.#team(id, input.team_id);
    this.#manages(c, team?.path ?? null);
    const isolation = input.isolation_mode === undefined ? "shared_os" : this.#isolation(input.isolation_mode);
    const description = typeof input.description === "string" ? input.description.trim().slice(0, REASON_MAX) : "";
    if (this.#db.one("SELECT 1 AS x FROM org_pools WHERE org = ? AND name = ?", id, name)) fail(409, "name_taken");
    const pool = `p_${ulid()}`;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO org_pools (org, id, name, description, team_id, isolation_mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, pool, name, description, team?.id ?? null, isolation, nowSeconds());
      this.#audit(id, sub, "org.pool.create", { kind: "pool", id: pool, label: name }, { team_id: team?.id ?? null, isolation_mode: isolation });
    });
    this.#told(id, "pools");
    return this.#poolViews(id, pool)[0]!;
  }

  /** A pool renamed, moved to another team or told how it isolates (a pool injecting a vault's secrets stays sandboxed). */
  async updatePool(sub: string, id: string, pool: string, input: Record<string, unknown>): Promise<OrgPoolView> {
    const c = this.#writer(sub, id);
    const p = this.#pool(id, pool);
    this.#manages(c, p.team_path);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const description = input.description === undefined ? undefined : typeof input.description === "string" ? input.description.trim().slice(0, REASON_MAX) : fail(400, "invalid_request");
    const team = input.team_id === undefined ? undefined : input.team_id === null ? null : this.#team(id, input.team_id);
    if (team !== undefined) this.#manages(c, team?.path ?? null);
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

  /** A pool with no station in it deleted, its workspaces no longer served by it. */
  async deletePool(sub: string, id: string, pool: string): Promise<void> {
    const c = this.#writer(sub, id);
    const p = this.#pool(id, pool);
    this.#manages(c, p.team_path);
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
   * A pool serving a workspace one way (or how, `allow_vault_inject`), or no longer (`on` false): by one who manages
   * both, so no one hangs a pool of theirs into a workspace not theirs, nor a workspace's into a pool not theirs. A pool
   * sharing one OS among its workspaces injects no vault's secrets (`shared_pool_no_vault`).
   */
  async bindPool(sub: string, id: string, pool: string, ws: string, input: Record<string, unknown> | null): Promise<OrgPoolView> {
    const c = this.#writer(sub, id);
    const p = this.#pool(id, pool);
    const w = this.#workspace(id, ws);
    this.#manages(c, p.team_path);
    this.#manages(c, w.team_path);
    const vault = input === null ? 0 : input.allow_vault_inject === undefined ? 0 : asFlag(input.allow_vault_inject);
    if (vault === 1 && p.isolation_mode !== "sandboxed") fail(409, "shared_pool_no_vault");
    if (input === null && !this.#db.one("SELECT 1 AS x FROM org_pool_workspaces WHERE org = ? AND pool_id = ? AND workspace = ?", id, pool, ws)) fail(404, "binding_not_found");
    let touched!: { stations: Set<string>; workspaces: Set<string> };
    this.#db.ctx.storage.transactionSync(() => {
      if (input === null) this.#db.run("DELETE FROM org_pool_workspaces WHERE org = ? AND pool_id = ? AND workspace = ?", id, pool, ws);
      else this.#db.run(`INSERT INTO org_pool_workspaces (org, pool_id, workspace, allow_vault_inject, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (org, pool_id, workspace) DO UPDATE SET allow_vault_inject = excluded.allow_vault_inject, granted_by = excluded.granted_by`, id, pool, ws, vault, sub, nowSeconds());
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

  orgStations(sub: string, id: string): OrgStationView[] {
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

  /** Refuses one who does not manage a station of the org where it serves (an agent station's workspace, a node's pool;
   * an agent station serving none, org-wide admins'). */
  #managesStation(c: Control, s: Row): void {
    if (s.mode === "compute") this.#manages(c, this.#pool(c.org, s.pool_id).team_path);
    else this.#manages(c, s.workspace_id === null ? null : this.#workspace(c.org, s.workspace_id as string).team_path);
  }

  /**
   * A station of the org renamed, an agent station given the one workspace it serves (`workspace`: null, none) in place
   * of the one before, a compute node moved to another pool: by one who manages where it serves now and where it would.
   */
  async updateOrgStation(sub: string, id: string, station: string, input: Record<string, unknown>): Promise<OrgStationView> {
    const c = this.#writer(sub, id);
    const s = this.#db.one("SELECT * FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found");
    this.#managesStation(c, s);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    if (input.workspace !== undefined && s.mode !== "agent") fail(409, "compute_station_pool_managed");
    if (input.pool !== undefined && s.mode !== "compute") fail(409, "agent_station_single_workspace");
    const ws = input.workspace === undefined ? undefined : input.workspace === null ? null : idOf(input.workspace);
    if (ws) this.#manages(c, this.#workspace(id, ws).team_path);
    if (ws === null) this.#manages(c, null);
    const pool = input.pool === undefined ? undefined : this.#pool(id, input.pool);
    if (pool) this.#manages(c, pool.team_path);
    if (name === undefined && ws === undefined && pool === undefined) fail(400, "invalid_request");
    const before = (s.workspace_id as string | null) ?? null;
    if (ws && ws !== before && ((this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL", ws)!.n as number) >= this.#host.stationCap(ws))) fail(429, "too_many_stations");
    let touched = { stations: new Set<string>(), workspaces: new Set<string>() };
    const label = name ?? (s.name as string);
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) {
        this.#db.run("UPDATE org_stations SET name = ? WHERE station = ?", name, station);
        this.#db.run("UPDATE station_members SET name = ? WHERE station = ?", name, station);
      }
      if (ws !== undefined && ws !== before) {
        if (before !== null) this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", before, station);
        if (ws !== null) this.#db.run(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access) VALUES (?, ?, ?, ?, ?, NULL, NULL)
          ON CONFLICT (workspace, station) DO UPDATE SET rig = NULL, access = NULL, enrolled_by = excluded.enrolled_by`, ws, station, label, nowSeconds(), orgActor(id));
        this.#db.run("UPDATE org_stations SET workspace_id = ? WHERE station = ?", ws, station);
        for (const w of [before, ws]) if (w !== null) touched.workspaces.add(w);
        touched.stations.add(station);
      }
      if (pool !== undefined && pool.id !== s.pool_id) {
        this.#db.run("UPDATE org_stations SET pool_id = ? WHERE station = ?", pool.id, station);
        touched = this.#syncOneway(id, { station });
        touched.stations.add(station);
      }
      if (name !== undefined) for (const w of this.#db.memberships(station)) touched.workspaces.add(w);
      this.#audit(id, sub, "org.station.update", { kind: "station", id: station, label }, { ...(name !== undefined ? { name } : {}), ...(ws !== undefined ? { workspace: ws, was: before } : {}), ...(pool ? { pool: pool.id, was: s.pool_id } : {}) });
    });
    if (name !== undefined) touched.stations.add(station);
    await this.#pushOneway(touched);
    this.#told(id, "stations", "workspaces", "pools");
    return this.#stationViews(id, station)[0]!;
  }

  /** A station out of the org: where it served it serves no more, the org's hold of it let go. */
  async removeOrgStation(sub: string, id: string, station: string): Promise<void> {
    const c = this.#writer(sub, id);
    const s = this.#db.one("SELECT * FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found");
    this.#managesStation(c, s);
    const touched = this.#db.rows("SELECT m.workspace FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE m.station = ? AND w.org = ?", station, id).map((r) => r.workspace as string);
    this.#db.ctx.storage.transactionSync(() => {
      for (const ws of touched) this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", ws, station);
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

  /** Refuses one who may not put a station where `target` says (`createOrgEnrollment`, `createOrgProvisionKey`). */
  #mayPlace(c: Control, target: { workspace: string | null; pool: string | null }): void {
    if (target.pool !== null) this.#manages(c, this.#pool(c.org, target.pool).team_path);
    else this.#manages(c, target.workspace === null ? null : this.#workspace(c.org, target.workspace).team_path);
  }

  /**
   * An enrollment of a station into the org (one hour, one use): an agent station into one of its workspaces, or (no
   * `workspace`) into the org's inventory to be given one later; a compute node (`mode: 'compute'`) into a pool.
   */
  async createOrgEnrollment(sub: string, id: string, input: Record<string, unknown>, by: string | null = null): Promise<{ token: string; expires_at: number; mode: OrgStationMode; workspace: string | null; pool: string | null }> {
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
      this.#target(id, { ...target, mode: target.mode });
      this.#db.run("DELETE FROM org_enrollments WHERE expires_at <= ?", nowSeconds());
      this.#db.run("INSERT INTO org_enrollments (token_hash, org, mode, workspace_id, pool_id, name, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", hash, id, target.mode, target.workspace, target.pool, name, by ?? sub, expires);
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
    if (!st && this.#db.memberships(station).length > 0) fail(409, "station_outside_org");
    let touched = { stations: new Set<string>(), workspaces: new Set<string>() };
    this.#db.ctx.storage.transactionSync(() => {
      if (!st && orgStationCount(this.#db, org) >= (this.#org(org).max_stations as number)) fail(429, "too_many_stations");
      const was = this.#db.memberships(station);
      this.#db.run("DELETE FROM org_enrollments WHERE token_hash = ?", hash);
      this.#db.run("INSERT OR IGNORE INTO enrolled_stations (station, at) VALUES (?, ?)", station, nowSeconds());
      this.#db.run(`INSERT INTO stations (id, last_seen, version) VALUES (?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version`, station, nowSeconds(), version);
      // (enrolled again, it serves what this enrollment says alone)
      this.#db.run("DELETE FROM station_members WHERE station = ?", station);
      this.#db.run(`INSERT INTO org_stations (station, org, name, mode, workspace_id, pool_id, enrolled_at, enrolled_by) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
        ON CONFLICT (station) DO UPDATE SET name = excluded.name, mode = excluded.mode, workspace_id = NULL, pool_id = excluded.pool_id, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by`,
        station, org, row.name, row.mode, row.pool_id, nowSeconds(), row.created_by);
      if (row.mode === "compute") touched = this.#syncOneway(org, { station });
      for (const w of was) touched.workspaces.add(w);
      this.#audit(org, row.created_by as string, "org.station.enroll", { kind: "station", id: station, label: row.name as string }, { mode: row.mode, pool: row.pool_id, workspace: null });
    });
    for (const ws of touched.workspaces) this.#host.changed(ws, true, [], null, "all");
    this.#told(org, "stations", "pools", "overview");
    return { into: "inventory", org, name: row.name as string };
  }

  /** A station enrolled by an org's token into a workspace of it (stations.ts `enroll`): the org's agent station serving
   * that workspace alone from now on. Inside its transaction. */
  orgEnrolled(org: string, station: string, name: string, by: string, workspace: string): void {
    this.#db.run(`INSERT INTO org_stations (station, org, name, mode, workspace_id, pool_id, enrolled_at, enrolled_by) VALUES (?, ?, ?, 'agent', ?, NULL, ?, ?)
      ON CONFLICT (station) DO UPDATE SET name = excluded.name, mode = 'agent', workspace_id = excluded.workspace_id, pool_id = NULL, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by`,
      station, org, name, workspace, nowSeconds(), by);
    this.#db.run("DELETE FROM station_members WHERE station = ? AND workspace != ?", station, workspace);
    this.#audit(org, by, "org.station.enroll", { kind: "station", id: station, label: name }, { mode: "agent", workspace });
  }

  // ── its provisioning keys ───────────────────────────────────────────

  orgProvisionKeys(sub: string, id: string): OrgProvisionKeyView[] {
    this.#reader(sub, id);
    return this.#db.rows("SELECT id, org, name, prefix, mode, workspace_id, pool_id, created_by, created_at, expires_at, last_used_at, revoked_at FROM org_provision_keys WHERE org = ? ORDER BY created_at DESC, id DESC", id) as unknown as OrgProvisionKeyView[];
  }

  /** A key enrolling stations where it says (as `createOrgEnrollment` would put them), by one who may put them there. */
  async createOrgProvisionKey(sub: string, id: string, input: Record<string, unknown>): Promise<OrgProvisionKeyView & { key: string }> {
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
        keyId, id, clean, prefix, hash, target.mode, target.workspace, target.pool, sub, now, expires);
      this.#audit(id, sub, "org.provision_key.create", { kind: "provision_key", id: keyId, label: clean }, { prefix, expires_at: expires, ...target });
    });
    this.#told(id, "stations");
    return { id: keyId, org: id, name: clean, prefix, mode: target.mode, workspace_id: target.workspace, pool_id: target.pool, created_by: sub, created_at: now, expires_at: expires, last_used_at: null, revoked_at: null, key };
  }

  revokeOrgProvisionKey(sub: string, id: string, keyId: string): { id: string; name: string; prefix: string; revoked: boolean } {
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
    const row = this.#db.one(`SELECT k.*, o.name AS org_name FROM org_provision_keys k JOIN orgs o ON o.id = k.org
      WHERE k.token_hash = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?) AND o.status = 'active'
      AND (k.workspace_id IS NULL OR EXISTS (SELECT 1 FROM workspaces w WHERE w.id = k.workspace_id AND w.org = k.org))
      AND (k.pool_id IS NULL OR EXISTS (SELECT 1 FROM org_pools p WHERE p.org = k.org AND p.id = k.pool_id))`, hash, now);
    if (!row) return null;
    const last = row.last_used_at as number | null;
    if (last === null || now - last >= PROVISION_USED_EVERY_S) this.#db.run("UPDATE org_provision_keys SET last_used_at = ? WHERE id = ?", now, row.id);
    return row;
  }

  verifyOrgProvisionKey(hash: string): { key_id: string; name: string; prefix: string; org: string; org_name: string; mode: OrgStationMode; workspace: string | null; pool: string | null; expires_at: number | null } | null {
    const row = this.#orgKey(hash);
    return row ? { key_id: row.id as string, name: row.name as string, prefix: row.prefix as string, org: row.org as string, org_name: row.org_name as string,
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


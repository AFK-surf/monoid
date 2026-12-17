import { ulid } from "ulid";
import { b64url, digest, nowSeconds, pastedSecret } from "../auth";
import type { MultiWorkspaceWarning, OrgAuditEvent, OrgBindingView, OrgList, OrgMemberView, OrgProvisionKeyView, OrgRole, OrgStationCap, OrgStationView, OrgStatus, OrgSummary, OrgView, OrgWorkspaceView, Role } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { ENROLLMENT_TTL_SEC, LIST, ROLES, cleanName, emailsOf, fail, type AddedMail, type OrgCaps, type Row } from "./types";

// ── enterprise orgs ─────────────────────────────────────────────────────
// An org is a tenant above workspaces: its people (org_members, and emails added before they signed in, org_added)
// with an org role, a pool its workspaces share (seats counted once per person across them, workspaces, stations,
// rigs), its policy, and the stations it holds (org_stations.org). Managing an org is not being in its workspaces: an org
// owner or admin reads no workspace's chats, and enters one only by break-glass, written to the org's audit log.
// Org workspaces trust the cloud: they take no lock (safe mode stays the personal workspaces'), and their last owner
// may go, the org governing them. Every change here is one transaction with its audit event, written to the outbox and
// delivered to the org's own log (org-audit.ts); its readers are told the lists that changed (AccountEvent `org`).

export const ORG_ROLES: readonly OrgRole[] = ["owner", "admin", "auditor", "member"];
const ORG_MANAGERS: readonly OrgRole[] = ["owner", "admin"];
const ORG_READERS: readonly OrgRole[] = ["owner", "admin", "auditor"];
/** What a one-way binding may grant (station_members `caps`). */
export const ORG_STATION_CAPS: readonly OrgStationCap[] = ["tasks", "devices", "forward"];
export function parseCaps(raw: unknown): OrgStationCap[] {
  if (typeof raw !== "string") return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? ORG_STATION_CAPS.filter((cap) => value.includes(cap)) : [];
  } catch {
    return [];
  }
}
/** An org provisioning key's beginning, which `/v1/provision/*` takes beside a workspace's (`sfpk_`). */
export const ORG_PROVISION_KEY_PREFIX = "sfopk_";
/** The largest pool an operator gives an org. */
const ORG_MAX = { seats: 100_000, workspaces: 10_000, stations: 10_000, rigs: 10_000 } as const;
const ORG_PROVISION_KEYS_MAX = 20;
const PROVISION_USED_EVERY_S = 300;
/** Who stands for an org in rows that name a person (an org station's `enrolled_by`, a binding's): no account is. */
export const orgActor = (org: string) => `org:${org}`;
/** The most a break-glass reason says. */
const REASON_MAX = 500;

/** The org a workspace belongs to, its row; null for a workspace of none. */
export function orgOfWorkspace(db: DirectoryDb, workspace: string): Row | null {
  return db.one("SELECT o.* FROM workspaces w JOIN orgs o ON o.id = w.org WHERE w.id = ?", workspace) ?? null;
}

/** An org's pool as caps.ts reads it. */
export function orgCapsOf(org: Row | null): OrgCaps | null {
  return org ? { max_seats: org.max_seats as number, max_stations: org.max_stations as number, max_rigs: org.max_rigs as number } : null;
}

/** Refuses what changes an org's workspaces while the org is suspended. */
export function orgWritable(org: Row | null): void {
  if (org && org.status !== "active") fail(403, "org_suspended");
}

/** The addresses of active members and those still waiting for their first sign-in. */
function orgPeople(db: DirectoryDb, org: string): Set<string> {
  db.lowerEmails();
  return new Set(db.rows(`SELECT u.email_lower AS e FROM org_members om JOIN users u ON u.sub = om.sub WHERE om.org = ? AND om.status = 'active'
    UNION SELECT email FROM org_added WHERE org = ?`, org, org).map((r) => r.e as string));
}

/**
 * What adding people to an org's workspace asks of the org: that it is active, that they are its people where it lets
 * in no guests (`allow_guests`), and that its pool keeps a seat for each new one (`seats`). Nothing for a workspace of
 * no org. `subs` are accounts, `emails` addresses; either may be empty.
 */
export function orgAdmits(db: DirectoryDb, workspace: string, emails: string[], subs: string[] = []): void {
  const org = orgOfWorkspace(db, workspace);
  if (!org) return;
  orgWritable(org);
  const addresses = emails.map((e) => e.toLowerCase());
  if (org.allow_guests !== 1 && addresses.length) {
    const known = orgPeople(db, org.id as string);
    if (!addresses.every((email) => known.has(email))) fail(403, "org_guests_disabled");
  }
  for (const sub of subs) {
    const user = db.one("SELECT u.email, m.status FROM users u LEFT JOIN org_members m ON m.sub = u.sub AND m.org = ? WHERE u.sub = ?", org.id, sub);
    if (!user || typeof user.email !== "string" || user.status === "suspended" || (org.allow_guests !== 1 && user.status !== "active")) fail(403, "org_guests_disabled");
    addresses.push((user!.email as string).toLowerCase());
  }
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

/** The people an org's pool holds, each once by email: its active members, emails added to it, and the members and
 * added emails of each of its workspaces; with `plus` too. */
export function orgSeats(db: DirectoryDb, org: string, plus: string[] = []): number {
  db.lowerEmails();
  return db.one(`SELECT COUNT(*) AS n FROM (
      SELECT u.email_lower AS e FROM org_members om JOIN users u ON u.sub = om.sub WHERE om.org = ? AND om.status = 'active'
      UNION SELECT email FROM org_added WHERE org = ?
      UNION SELECT u.email_lower FROM members m JOIN workspaces w ON w.id = m.workspace JOIN users u ON u.sub = m.sub WHERE w.org = ?
      UNION SELECT a.email FROM added a JOIN workspaces w ON w.id = a.workspace WHERE w.org = ?
      UNION SELECT lower(value) FROM json_each(?))`, org, org, org, org, JSON.stringify(plus))!.n as number;
}

/** An org's stations: those it holds and the whole stations of its workspaces, each once; without `except`. */
function orgStationCount(db: DirectoryDb, org: string, except: string | null = null): number {
  return db.one(`SELECT COUNT(*) AS n FROM (SELECT station AS id FROM org_stations WHERE org = ?
    UNION SELECT m.station FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.rig IS NULL) WHERE id IS NOT ?`, org, org, except)!.n as number;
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

/**
 * The warning a machine serving two or more workspaces under one OS user carries (no process or filesystem isolation
 * between them: org_stations.isolated not 1), its workspaces home first; null where it serves one, or is isolated.
 * A workspace manager sees ids only within the same organization.
 */
export function multiWorkspaceWarning(db: DirectoryDb, station: string, org: string): MultiWorkspaceWarning | null {
  if (db.one("SELECT isolated FROM org_stations WHERE station = ?", station)?.isolated === 1) return null;
  return warningOf(db.rows(`SELECT m.workspace, w.name, w.org, m.rig, m.access FROM station_members m JOIN workspaces w ON w.id = m.workspace
    WHERE m.station = ? ORDER BY (m.rig IS NOT NULL), m.enrolled_at, m.rowid`, station), org);
}

/** The warning of a station not isolated, from its bindings (every workspace's, in `multiWorkspaceWarning`'s order). */
function warningOf(rows: Row[], org: string): MultiWorkspaceWarning | null {
  if (rows.length < 2) return null;
  return {
    shared_count: rows.length,
    workspaces: rows.map((r) => ({
      ...(r.org === org ? { id: r.workspace as string } : {}),
      name: r.name as string,
      access: r.access === "oneway" ? "oneway" : r.rig === 1 ? "rig" : "full",
    })) as MultiWorkspaceWarning["workspaces"],
    isolated: false,
  };
}

type OrgLimits = Partial<Record<"max_seats" | "max_workspaces" | "max_stations" | "max_rigs", number>>;
const flag = (v: unknown) => v === 1;
const asFlag = (v: unknown, _name: string): 0 | 1 => (typeof v === "boolean" ? (v ? 1 : 0) : fail(400, "invalid_request"));
const whole = (v: unknown, max: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : fail(400, "invalid_limits"));

export class DirectoryOrgs {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  // ── what is read and told ───────────────────────────────────────────

  #org(id: string): Row {
    return this.#db.one("SELECT * FROM orgs WHERE id = ?", id) ?? fail(404, "org_not_found");
  }

  /** The caller's role in an org (active only), failing 404 for one not in it, 403 for a role not `allowed`. */
  #role(sub: string, org: string, allowed: readonly OrgRole[] = ORG_ROLES): OrgRole {
    this.#org(org);
    const row = this.#db.one("SELECT role, status FROM org_members WHERE org = ? AND sub = ?", org, sub);
    if (!row || row.status !== "active") fail(404, "org_not_found");
    const role = row!.role as OrgRole;
    if (!allowed.includes(role)) fail(403, "forbidden");
    return role;
  }

  /** A manager's write: the caller's role among `allowed`, the org active. */
  #write(sub: string, org: string, allowed: readonly OrgRole[] = ORG_MANAGERS): { role: OrgRole; row: Row } {
    const role = this.#role(sub, org, allowed);
    const row = this.#org(org);
    orgWritable(row);
    return { role, row };
  }

  /** One of the org's workspaces, its row. */
  #workspace(org: string, workspace: string): Row {
    return this.#db.one("SELECT * FROM workspaces WHERE id = ? AND org = ?", workspace, org) ?? fail(404, "workspace_not_found");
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

  #pushPolicy(org: string): void {
    for (const row of this.#db.rows(`SELECT station FROM org_stations WHERE org = ?
      UNION SELECT p.station FROM org_stations o JOIN station_members m ON m.station = o.station
      JOIN station_members p ON p.workspace = m.workspace AND p.rig IS NULL AND p.access IS NOT 'oneway'
      WHERE o.org = ? AND m.access = 'oneway'`, org, org)) this.#host.sendState(row.station as string, true);
  }

  /** Tells the org's readers which of its lists changed, and the operator's console. */
  #told(org: string, ...lists: OrgList[]): void {
    const readers = this.#db.rows(`SELECT sub FROM org_members WHERE org = ? AND status = 'active' AND role IN (${ORG_READERS.map(() => "?").join(", ")})`, org, ...ORG_READERS).map((r) => r.sub as string);
    if (readers.length > 0) this.#host.tell(readers, { type: "org", id: org, lists: [...new Set([...lists, "audit" as const])] });
    this.#host.adminChanged("orgs");
  }

  #view(row: Row, role?: OrgRole): OrgView {
    const id = row.id as string;
    // (the org's stations `multiWorkspaceWarning` warns of: not isolated, serving two workspaces or more)
    const warnings = this.#db.one(`SELECT COUNT(*) AS n FROM org_stations o WHERE o.org = ? AND o.isolated IS NOT 1
      AND (SELECT COUNT(*) FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE m.station = o.station) >= 2`, id)!.n as number;
    return {
      id, name: row.name as string, status: row.status as OrgStatus,
      max: { seats: row.max_seats as number, workspaces: row.max_workspaces as number, stations: row.max_stations as number, rigs: row.max_rigs as number },
      used: {
        seats: orgSeats(this.#db, id),
        workspaces: this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number,
        stations: orgStationCount(this.#db, id),
        rigs: orgRigCount(this.#db, id),
      },
      allow_member_create_ws: flag(row.allow_member_create_ws), allow_guests: flag(row.allow_guests),
      allow_external_xshare: flag(row.allow_external_xshare), allow_byod_station: flag(row.allow_byod_station), hub_default: flag(row.hub_default),
      created_by: row.created_by as string, created_at: row.created_at as number,
      ...(role ? { role } : {}),
      ...(warnings > 0 ? { multi_workspace_warnings: warnings } : {}),
    };
  }

  // ── the operator's console ──────────────────────────────────────────
  // (what the operator does is kept in the platform's own `admin_audit` (org-api.ts `audited`), never in the org's log:
  // its people would read of acts none of them can do, by an operator's account they were never told of)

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
      this.#put(id, owner!, "owner", by);
    });
    this.#told(id, "overview", "members");
    return this.#view(this.#org(id));
  }

  adminListOrgs(): OrgView[] {
    return this.#db.rows("SELECT * FROM orgs ORDER BY created_at DESC, id DESC").map((r) => this.#view(r));
  }

  adminGetOrg(id: string): OrgView & { owners: { sub: string | null; email: string }[] } {
    const row = this.#org(id);
    const owners = [
      ...this.#db.rows("SELECT om.sub, COALESCE(u.email, '') AS email FROM org_members om LEFT JOIN users u ON u.sub = om.sub WHERE om.org = ? AND om.role = 'owner' ORDER BY om.added_at", id).map((r) => ({ sub: r.sub as string, email: r.email as string })),
      ...this.#db.rows("SELECT email FROM org_added WHERE org = ? AND role = 'owner' ORDER BY added_at", id).map((r) => ({ sub: null, email: r.email as string })),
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

  /** The orgs an account is an active member of. */
  orgsOf(sub: string): OrgSummary[] {
    return this.#db.rows(`SELECT o.id, o.name, o.status, om.role FROM org_members om JOIN orgs o ON o.id = om.org
      WHERE om.sub = ? AND om.status = 'active' ORDER BY o.created_at`, sub) as unknown as OrgSummary[];
  }

  /** An org: its whole view to its owners, admins and auditors; its name and what it lets a member do to a member. */
  org(sub: string, id: string): OrgView | (OrgSummary & { allow_member_create_ws: boolean }) {
    const role = this.#role(sub, id);
    const row = this.#org(id);
    if (ORG_READERS.includes(role)) return this.#view(row, role);
    return { id, name: row.name as string, status: row.status as OrgStatus, role, allow_member_create_ws: flag(row.allow_member_create_ws) };
  }

  /** Readers may read; a check for what is read elsewhere (the org's audit log, on its own object). */
  orgRead(sub: string, id: string): void {
    this.#role(sub, id, ORG_READERS);
  }

  /** An org's name and policy, its owners' to change. */
  updateOrg(sub: string, id: string, input: Record<string, unknown>): OrgView {
    const { row } = this.#write(sub, id, ["owner"]);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const policy: Record<string, 0 | 1> = {};
    for (const key of ["allow_member_create_ws", "allow_guests", "allow_external_xshare", "allow_byod_station", "hub_default"]) {
      if (input[key] !== undefined) policy[key] = asFlag(input[key], key);
    }
    if (name === undefined && Object.keys(policy).length === 0) fail(400, "invalid_request");
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE orgs SET name = ? WHERE id = ?", name, id);
      for (const [column, value] of Object.entries(policy)) this.#db.run(`UPDATE orgs SET ${column} = ? WHERE id = ?`, value, id);
      this.#audit(id, sub, "org.update", { kind: "org", id, label: name ?? (row.name as string) }, { ...(name !== undefined ? { name } : {}), ...Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, v === 1])) });
    });
    if (name !== undefined) for (const w of this.#db.rows("SELECT id FROM workspaces WHERE org = ?", id)) this.#host.changed(w.id as string, true, [], null, "none");
    this.#pushPolicy(id);
    this.#told(id, "overview");
    return this.#view(this.#org(id), "owner");
  }

  // ── its workspaces ──────────────────────────────────────────────────

  orgWorkspaces(sub: string, id: string): OrgWorkspaceView[] {
    this.#role(sub, id, ORG_READERS);
    return this.#workspaceViews(id);
  }

  #workspaceView(org: string, ws: string): OrgWorkspaceView {
    return this.#workspaceViews(org, ws)[0]!;
  }

  /** The org's workspaces as its readers see them (or the one `only`), in four reads whatever their number. */
  #workspaceViews(org: string, only: string | null = null): OrgWorkspaceView[] {
    const pick = only === null ? "" : " AND w.id = ?";
    const args = only === null ? [org] : [org, only];
    const members = new Map<string, number>();
    for (const r of this.#db.rows(`SELECT m.workspace, COUNT(*) AS n FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ?${pick} GROUP BY m.workspace`, ...args)) members.set(r.workspace as string, r.n as number);
    const stations = new Map<string, { stations: number; rigs: number }>();
    for (const r of this.#db.rows(`SELECT m.workspace, COALESCE(SUM(CASE WHEN m.rig IS NULL THEN 1 ELSE 0 END), 0) AS stations,
        COALESCE(SUM(CASE WHEN m.rig = 1 AND m.access IS NOT 'oneway' THEN 1 ELSE 0 END), 0) AS rigs
      FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ?${pick} GROUP BY m.workspace`, ...args)) {
      stations.set(r.workspace as string, { stations: r.stations as number, rigs: r.rigs as number });
    }
    const owners = new Map<string, OrgWorkspaceView["owners"]>();
    for (const r of this.#db.rows(`SELECT m.workspace, m.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name FROM members m JOIN workspaces w ON w.id = m.workspace
      LEFT JOIN users u ON u.sub = m.sub WHERE w.org = ?${pick} AND m.role = 'owner' ORDER BY m.workspace, m.added_at, m.sub`, ...args)) {
      const list = owners.get(r.workspace as string) ?? [];
      list.push({ sub: r.sub as string, email: r.email as string, name: r.name as string });
      owners.set(r.workspace as string, list);
    }
    return this.#db.rows(`SELECT w.id, w.name, w.created_at, w.max_members, w.max_stations, w.hub_enabled FROM workspaces w WHERE w.org = ?${pick} ORDER BY w.created_at, w.id`, ...args).map((w) => {
      const ws = w.id as string;
      return {
        id: ws, name: w.name as string, created_at: w.created_at as number,
        members: members.get(ws) ?? 0,
        stations: stations.get(ws)?.stations ?? 0,
        rigs: stations.get(ws)?.rigs ?? 0,
        max_members: (w.max_members as number | null) ?? null, max_stations: (w.max_stations as number | null) ?? null,
        hub_enabled: w.hub_enabled === 1,
        owners: owners.get(ws) ?? [],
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
   * A workspace made in the org: by its owners and admins, or by a member where the org lets them. Who made it is its
   * owner (an org manager may name `owners` by email instead, people of the org); Hub is on where the org says so.
   */
  createOrgWorkspace(sub: string, id: string, input: Record<string, unknown>): OrgWorkspaceView {
    const role = this.#role(sub, id);
    const row = this.#org(id);
    orgWritable(row);
    if (!ORG_MANAGERS.includes(role) && !(role === "member" && flag(row.allow_member_create_ws))) fail(403, "forbidden");
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const limits = this.#subLimits(input);
    const owners = input.owners === undefined ? null : ORG_MANAGERS.includes(role) ? emailsOf(input.owners) : fail(403, "forbidden");
    if ((this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number) >= (row.max_workspaces as number)) fail(429, "org_workspaces_full");
    const ws = ulid();
    const now = nowSeconds();
    let joinedSubs: string[] = [];
    let joined: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO workspaces (id, name, created_by, created_at, org, max_members, max_stations, hub_enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ws, name, sub, now, id, limits.max_members ?? null, limits.max_stations ?? null, flag(row.hub_default) ? 1 : null);
      if (owners === null) this.#db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", ws, sub, now);
      else ({ joined, joinedSubs } = this.#host.addEmailsTx(sub, ws, "owner", owners));
      this.#audit(id, sub, "org.workspace.create", { kind: "workspace", id: ws, label: name }, { ...limits, ...(owners ? { owners } : {}) });
    });
    if (flag(row.hub_default)) this.#host.hubChanged(ws);
    if (owners === null) this.#host.tell([sub], LIST);
    else this.#host.notifyEmailsAdded(ws, "owner", joined, joinedSubs);
    this.#host.adminChanged("workspaces");
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces");
    return this.#workspaceView(id, ws);
  }

  /** A workspace of the org renamed, its sub-limits or Hub changed. */
  updateOrgWorkspace(sub: string, id: string, ws: string, input: Record<string, unknown>): OrgWorkspaceView {
    this.#write(sub, id);
    this.#workspace(id, ws);
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const limits = this.#subLimits(input);
    const hub = input.hub_enabled === undefined ? undefined : asFlag(input.hub_enabled, "hub");
    if (name === undefined && hub === undefined && Object.keys(limits).length === 0) fail(400, "invalid_request");
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE workspaces SET name = ? WHERE id = ?", name, ws);
      for (const [column, value] of Object.entries(limits)) this.#db.run(`UPDATE workspaces SET ${column} = ? WHERE id = ?`, value, ws);
      if (hub !== undefined) this.#db.run("UPDATE workspaces SET hub_enabled = ? WHERE id = ?", hub === 1 ? 1 : null, ws);
      this.#audit(id, sub, "org.workspace.update", { kind: "workspace", id: ws, label: name ?? (this.#workspace(id, ws).name as string) }, { ...(name !== undefined ? { name } : {}), ...limits, ...(hub !== undefined ? { hub_enabled: hub === 1 } : {}) });
    });
    if (hub !== undefined) this.#host.hubChanged(ws);
    this.#host.changed(ws, true, name !== undefined ? this.#db.invitees(ws) : [], null, "all", name !== undefined && this.#db.peerWorkspaces(ws).length > 0);
    if (name !== undefined) this.#host.notifyStationPeers(ws);
    this.#told(id, "workspaces");
    return this.#workspaceView(id, ws);
  }

  /** A workspace of the org deleted as its owner would (its serverless stations first: directory/l4es.ts `managedGuard`). */
  async deleteOrgWorkspace(sub: string, id: string, ws: string): Promise<void> {
    this.#write(sub, id);
    this.#workspace(id, ws);
    this.#host.removeWorkspace(ws, false, sub);
    await this.#host.delivered();
  }

  orgWorkspaceDeletedTx(id: string, ws: string, name: string, actor: string): void {
    this.#audit(id, actor, "org.workspace.delete", { kind: "workspace", id: ws, label: name });
  }

  orgWorkspaceRemoved(id: string): void {
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces", "stations", "members");
  }

  /**
   * A workspace of no org brought into this one: by one who manages the org and owns the workspace. A workspace in
   * safe mode is unlocked by its owner first (the org's workspaces trust the cloud, a lock's do not); one of another org
   * stays there. `dry_run` says what it would bring (its people not of the org, its stations shared with workspaces
   * outside it) and changes nothing.
   */
  adoptWorkspace(sub: string, id: string, input: Record<string, unknown>): { workspace: string; adopted: boolean; guests: { sub: string | null; email: string; role: Role }[]; shared_stations: { id: string; multi_workspace_warning: MultiWorkspaceWarning }[] } {
    const { row } = this.#write(sub, id);
    const ws = typeof input.workspace === "string" ? input.workspace : fail(400, "invalid_request");
    const caller = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws, sub) ?? fail(404, "workspace_not_found");
    if (caller.role !== "owner") fail(403, "workspace_owner_required");
    const w = this.#db.one("SELECT id, name, org FROM workspaces WHERE id = ?", ws) ?? fail(404, "workspace_not_found");
    if (w.org === id) fail(409, "already_in_org");
    if (w.org !== null) fail(409, "workspace_in_other_org");
    if (this.#host.locked(ws)) fail(409, "locked_workspace_must_unlock_first");
    this.#db.lowerEmails();
    const people = new Set(this.#db.rows("SELECT om.sub FROM org_members om WHERE om.org = ? AND om.status = 'active'", id).map((r) => r.sub as string));
    const addedPeople = new Set(this.#db.rows("SELECT email FROM org_added WHERE org = ?", id).map((r) => r.email as string));
    const guests: { sub: string | null; email: string; role: Role }[] = this.#db.rows("SELECT m.sub, COALESCE(u.email_lower, '') AS email, m.role FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ? ORDER BY m.added_at", ws)
      .filter((r) => !people.has(r.sub as string) && !addedPeople.has(r.email as string))
      .map((r) => ({ sub: r.sub as string, email: r.email as string, role: r.role as Role }));
    const pending = this.#db.rows(`SELECT email, role FROM added WHERE workspace = ?
      UNION SELECT email, role FROM invitations WHERE workspace = ? AND email IS NOT NULL AND expires_at > ?`, ws, ws, nowSeconds());
    const known = orgPeople(this.#db, id);
    for (const guest of guests) known.add(guest.email);
    for (const person of pending) {
      const email = (person.email as string).toLowerCase();
      if (known.has(email)) continue;
      known.add(email);
      guests.push({ sub: null, email, role: person.role as Role });
    }
    if (this.#db.one("SELECT 1 FROM station_members m JOIN org_stations o ON o.station = m.station WHERE m.workspace = ? AND o.org != ?", ws, id)) fail(409, "station_in_other_org");
    const stations = this.#db.one(`SELECT COUNT(*) AS n FROM (SELECT station FROM org_stations WHERE org = ?
      UNION SELECT m.station FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE (w.org = ? OR w.id = ?) AND m.rig IS NULL)`, id, id, ws)!.n as number;
    if (stations > (row.max_stations as number)) fail(429, "too_many_stations");
    const rigs = this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig = 1 AND access IS NOT 'oneway'", ws)!.n as number;
    if (orgRigCount(this.#db, id) + rigs > (row.max_rigs as number)) fail(429, "too_many_rigs");
    const shared_stations = this.#db.stationsIn(ws).flatMap((station) => {
      const warning = multiWorkspaceWarning(this.#db, station, id);
      return warning ? [{ id: station, multi_workspace_warning: warning }] : [];
    });
    if ((this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE org = ?", id)!.n as number) >= (row.max_workspaces as number)) fail(429, "org_workspaces_full");
    const seats = this.#db.rows("SELECT u.email_lower AS e FROM members m JOIN users u ON u.sub = m.sub WHERE m.workspace = ? UNION SELECT email FROM added WHERE workspace = ?", ws, ws).map((r) => r.e as string);
    if (orgSeats(this.#db, id, seats) > (row.max_seats as number)) fail(429, "org_seats_full");
    if (input.dry_run === true) return { workspace: ws, adopted: false, guests, shared_stations };
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE workspaces SET org = ? WHERE id = ? AND org IS NULL", id, ws);
      this.#audit(id, sub, "org.workspace.adopt", { kind: "workspace", id: ws, label: w.name as string }, { guests: guests.map((g) => g.email), shared_stations: shared_stations.map((s) => s.id) });
    });
    // (its members see it in the org, and its stations hear their workspace is the org's)
    this.#host.changed(ws, true, [], null, "all");
    this.#pushPolicy(id);
    this.#told(id, "overview", "workspaces", "stations", "members");
    return { workspace: ws, adopted: true, guests, shared_stations };
  }

  /**
   * Break-glass: an org owner or admin enters a workspace of the org as an admin, saying why. Written to the org's
   * audit log as such, and its owners told at once.
   */
  async joinWorkspaceSelf(sub: string, id: string, ws: string, reason: unknown): Promise<{ workspace: string; role: Role }> {
    this.#write(sub, id);
    const w = this.#workspace(id, ws);
    const why = typeof reason === "string" ? reason.trim().slice(0, REASON_MAX) : "";
    if (!why) fail(400, "reason_required");
    const existing = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws, sub)?.role as Role | undefined;
    const role: Role = existing === "owner" || existing === "admin" ? existing : "admin";
    const owners = this.#db.rows("SELECT sub FROM members WHERE workspace = ? AND role = 'owner'", ws).map((r) => r.sub as string);
    this.#db.ctx.storage.transactionSync(() => {
      if (!existing) this.#db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, ?, ?)", ws, sub, role, nowSeconds());
      else if (existing !== role) {
        this.#db.run("UPDATE members SET role = ? WHERE workspace = ? AND sub = ?", role, ws, sub);
        // (the credentials it holds name its old role)
        this.#host.revoke(ws, "sub", sub);
      }
      this.#audit(id, sub, "org.workspace.break_glass", { kind: "workspace", id: ws, label: w.name as string }, { reason: why, role, was: existing ?? null });
    });
    this.#host.changed(ws, true, [sub]);
    // (its owners told who came in and why, whatever their own role in the org)
    this.#host.tell(owners.filter((o) => o !== sub), { type: "break_glass", org: id, workspace: ws, by: sub, reason: why });
    if (!existing) this.#host.wakePersonLocks(this.#db.stationsIn(ws), [sub]);
    this.#told(id, "workspaces", "members");
    await this.#host.delivered();
    return { workspace: ws, role };
  }

  // The caller must use join-self to enter a workspace or gain a higher role, including through a shared email.
  #checkSelf(sub: string, ws: string, email: string, role: Role): void {
    const accounts = this.#db.byEmail(email);
    if (!accounts.includes(sub)) return;
    for (const account of accounts) {
      const current = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws, account);
      if (!current || ROLES.indexOf(role) < ROLES.indexOf(current.role as Role)) fail(403, "break_glass_required");
    }
  }

  /** The members of a workspace of the org added or their roles changed, by an org manager (`members`: {email, role}). */
  putWorkspaceMembers(sub: string, id: string, ws: string, input: Record<string, unknown>): { joined: string[]; added: string[]; changed: string[]; mail: AddedMail } {
    this.#write(sub, id);
    this.#workspace(id, ws);
    const given = Array.isArray(input.members) ? input.members : fail(400, "invalid_request");
    const wanted = given.map((m) => {
      const entry = (m ?? {}) as Record<string, unknown>;
      const [email] = emailsOf([entry.email]);
      const role = ROLES.includes(entry.role as Role) ? (entry.role as Role) : fail(400, "invalid_role");
      return { email: email!, role };
    });
    if (wanted.length === 0 || wanted.length > 200) fail(400, "invalid_request");
    const joined: string[] = [];
    const added: string[] = [];
    const changed: string[] = [];
    let ownerChanged = false;
    const joinedSubs: { role: Role; subs: string[]; emails: string[] }[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.lowerEmails();
      for (const { email, role } of wanted) {
        this.#checkSelf(sub, ws, email, role);
        const current = this.#db.rows("SELECT m.sub, m.role FROM members m JOIN users u ON u.sub = m.sub WHERE m.workspace = ? AND u.email_lower = ?", ws, email);
        if (current.length > 0) {
          for (const c of current.filter((c) => c.role !== role)) {
            if (role === "owner" || c.role === "owner") ownerChanged = true;
            this.#db.run("UPDATE members SET role = ? WHERE workspace = ? AND sub = ?", role, ws, c.sub);
            this.#host.revoke(ws, "sub", c.sub as string);
            changed.push(email);
          }
          continue;
        }
        const made = this.#host.addEmailsTx(sub, ws, role, [email]);
        joined.push(...made.joined);
        added.push(...made.added);
        joinedSubs.push({ role, subs: made.joinedSubs, emails: made.joined });
      }
      this.#audit(id, sub, "org.workspace.members_put", { kind: "workspace", id: ws, label: this.#workspace(id, ws).name as string }, { members: wanted });
    });
    if (ownerChanged) this.#host.notifyStationPeers(ws);
    for (const j of joinedSubs) if (j.subs.length > 0) this.#host.notifyEmailsAdded(ws, j.role, j.emails, j.subs);
    this.#host.changed(ws, true, changed.flatMap((e) => this.#db.byEmail(e)), null, "all", this.#db.peerWorkspaces(ws).length > 0);
    this.#told(id, "members", "workspaces");
    return { joined, added, changed: [...new Set(changed)], mail: this.#host.toMail(sub, ws, joined, added, [], true) };
  }

  /** A member of a workspace of the org taken out by an org manager (its last owner too: the org governs it). */
  async removeWorkspaceMember(sub: string, id: string, ws: string, target: string): Promise<void> {
    this.#write(sub, id);
    const w = this.#workspace(id, ws);
    const row = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", ws, target) ?? fail(404, "member_not_found");
    let removedShared = false;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM members WHERE workspace = ? AND sub = ?", ws, target);
      removedShared = this.#host.rigsGone(ws, target);
      this.#host.revoke(ws, "sub", target);
      this.#audit(id, sub, "org.workspace.member_remove", { kind: "workspace", id: ws, label: w.name as string }, { sub: target, role: row.role });
    });
    const email = this.#db.one("SELECT email FROM users WHERE sub = ?", target)?.email as string | undefined;
    if (email) this.#host.forgetMailRetry(ws, email);
    this.#host.changed(ws, true, [target], null, "all", removedShared || (row.role === "owner" && this.#db.peerWorkspaces(ws).length > 0));
    if (row.role === "owner") this.#host.notifyStationPeers(ws);
    this.#told(id, "members", "workspaces");
    await this.#host.delivered();
  }

  // ── its people ──────────────────────────────────────────────────────

  /** An org's people, each with the workspaces of the org they are in and their roles there; emails added too. */
  orgMembers(sub: string, id: string): OrgMemberView[] {
    this.#role(sub, id, ORG_READERS);
    const inWorkspaces = new Map<string, { id: string; name: string; role: Role }[]>();
    for (const r of this.#db.rows("SELECT m.sub, w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? ORDER BY w.created_at, w.id", id)) {
      const list = inWorkspaces.get(r.sub as string) ?? [];
      list.push({ id: r.id as string, name: r.name as string, role: r.role as Role });
      inWorkspaces.set(r.sub as string, list);
    }
    const addedIn = new Map<string, { id: string; name: string; role: Role }[]>();
    for (const r of this.#db.rows("SELECT a.email, w.id, w.name, a.role FROM added a JOIN workspaces w ON w.id = a.workspace WHERE w.org = ? ORDER BY w.created_at, w.id", id)) {
      const list = addedIn.get(r.email as string) ?? [];
      list.push({ id: r.id as string, name: r.name as string, role: r.role as Role });
      addedIn.set(r.email as string, list);
    }
    const members = this.#db.rows(`SELECT om.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name, om.role, om.status, om.added_by, om.added_at
      FROM org_members om LEFT JOIN users u ON u.sub = om.sub WHERE om.org = ? ORDER BY om.added_at, om.sub`, id)
      .map((r) => ({ sub: r.sub as string, email: r.email as string, name: r.name as string, role: r.role as OrgRole, status: r.status as OrgStatus, added_by: r.added_by as string, added_at: r.added_at as number, workspaces: inWorkspaces.get(r.sub as string) ?? [] }));
    const pending = this.#db.rows("SELECT email, role, added_by, added_at FROM org_added WHERE org = ? ORDER BY added_at, email", id)
      .map((r) => ({ sub: null, email: r.email as string, name: "", role: r.role as OrgRole, status: "pending" as const, added_by: r.added_by as string, added_at: r.added_at as number, workspaces: addedIn.get(r.email as string) ?? [] }));
    return [...members, ...pending];
  }

  /** One email into the org with `role`: an account's membership now, else added for its first sign-in. Inside a transaction. */
  #put(org: string, email: string, role: OrgRole, by: string): "joined" | "added" | "already" {
    const accounts = this.#db.byEmail(email);
    if (accounts.length === 0) {
      this.#db.run("INSERT INTO org_added (org, email, role, added_by, added_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (org, email) DO UPDATE SET role = excluded.role, added_by = excluded.added_by", org, email, role, by, nowSeconds());
      return "added";
    }
    let joined = false;
    for (const account of accounts) {
      const existing = this.#db.one("SELECT 1 AS x FROM org_members WHERE org = ? AND sub = ?", org, account);
      if (existing) continue;
      this.#db.run("INSERT INTO org_members (org, sub, role, status, added_by, added_at) VALUES (?, ?, ?, 'active', ?, ?)", org, account, role, by, nowSeconds());
      joined = true;
    }
    return joined ? "joined" : "already";
  }

  /**
   * People added to the org by email with one org role, and to workspaces of it at once if given (`workspaces`:
   * {id, role}). Its owners alone add owners. The pool keeps a seat for each new one.
   */
  addOrgMembers(sub: string, id: string, input: Record<string, unknown>): { joined: string[]; added: string[]; already: string[] } {
    const { role: mine, row } = this.#write(sub, id);
    const emails = emailsOf(input.emails);
    const role = ORG_ROLES.includes(input.role as OrgRole) ? (input.role as OrgRole) : input.role === undefined ? "member" : fail(400, "invalid_role");
    if (role === "owner" && mine !== "owner") fail(403, "forbidden");
    const assign = (Array.isArray(input.workspaces) ? input.workspaces : []).map((w) => {
      const entry = (w ?? {}) as Record<string, unknown>;
      const ws = typeof entry.id === "string" ? entry.id : fail(400, "invalid_request");
      this.#workspace(id, ws);
      return { ws, role: ROLES.includes(entry.role as Role) ? (entry.role as Role) : ("member" as Role) };
    });
    if (orgSeats(this.#db, id, emails) > (row.max_seats as number)) fail(429, "org_seats_full");
    const joined: string[] = [];
    const added: string[] = [];
    const already: string[] = [];
    const told: { ws: string; role: Role; joined: string[]; subs: string[] }[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      for (const email of emails) {
        if (mine !== "owner" && this.#db.one("SELECT 1 FROM org_added WHERE org = ? AND email = ? AND role = 'owner'", id, email)) fail(403, "forbidden");
        ({ joined, added, already })[this.#put(id, email, role, sub)].push(email);
      }
      for (const { ws, role: wsRole } of assign) {
        for (const email of emails) this.#checkSelf(sub, ws, email, wsRole);
        const made = this.#host.addEmailsTx(sub, ws, wsRole, emails);
        told.push({ ws, role: wsRole, joined: made.joined, subs: made.joinedSubs });
      }
      this.#audit(id, sub, "org.member.add", { kind: "org", id, label: row.name as string }, { emails, role, workspaces: assign });
    });
    for (const t of told) this.#host.notifyEmailsAdded(t.ws, t.role, t.joined, t.subs);
    this.#host.tell(emails.flatMap((e) => this.#db.byEmail(e)), { type: "org", id, lists: ["overview"] });
    this.#told(id, "overview", "members");
    return { joined, added, already };
  }

  /** An org member's role changed, or their membership suspended or active again; an org keeps an active owner. */
  async updateOrgMember(sub: string, id: string, target: string, input: Record<string, unknown>): Promise<OrgMemberView> {
    const { role: mine, row } = this.#write(sub, id);
    const current = this.#db.one("SELECT role, status FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    const role = input.role === undefined ? undefined : ORG_ROLES.includes(input.role as OrgRole) ? (input.role as OrgRole) : fail(400, "invalid_role");
    const status = input.status === undefined ? undefined : input.status === "active" || input.status === "suspended" ? (input.status as OrgStatus) : fail(400, "invalid_status");
    if (role === undefined && status === undefined) fail(400, "invalid_request");
    if ((current.role === "owner" || role === "owner") && mine !== "owner") fail(403, "forbidden");
    const losesOwner = current.role === "owner" && current.status === "active" && ((role !== undefined && role !== "owner") || status === "suspended");
    if (losesOwner) this.#keepAnOwner(id);
    const revoked: string[] = [];
    const shared = new Set<string>();
    this.#db.ctx.storage.transactionSync(() => {
      if (role !== undefined) this.#db.run("UPDATE org_members SET role = ? WHERE org = ? AND sub = ?", role, id, target);
      if (status !== undefined) this.#db.run("UPDATE org_members SET status = ? WHERE org = ? AND sub = ?", status, id, target);
      if (status === "suspended" && current.status !== "suspended") {
        // (suspended, their credentials there are revoked and their rigs there gone, as offboarding does)
        for (const m of this.#db.rows("SELECT m.workspace FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.sub = ?", id, target)) {
          const ws = m.workspace as string;
          this.#host.revoke(ws, "sub", target);
          if (this.#host.rigsGone(ws, target)) shared.add(ws);
          revoked.push(ws);
        }
      }
      if (status === "active" && current.status === "suspended" && orgSeats(this.#db, id) > (row.max_seats as number)) fail(429, "org_seats_full");
      this.#audit(id, sub, "org.member.update", { kind: "member", id: target, label: (this.#db.one("SELECT email FROM users WHERE sub = ?", target)?.email as string | undefined) ?? target }, { ...(role !== undefined ? { role, was: current.role } : {}), ...(status !== undefined ? { status } : {}) });
    });
    for (const ws of revoked) this.#host.changed(ws, true, [target], null, "all", shared.has(ws));
    this.#host.tell([target], { type: "org", id, lists: ["overview"] });
    this.#told(id, "members", ...(revoked.length > 0 ? ["stations" as const] : []));
    await this.#host.delivered();
    return this.#memberView(id, target);
  }

  #memberView(id: string, target: string): OrgMemberView {
    const member = this.#db.one(`SELECT om.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name, om.role, om.status, om.added_by, om.added_at
      FROM org_members om LEFT JOIN users u ON u.sub = om.sub WHERE om.org = ? AND om.sub = ?`, id, target)!;
    const workspaces = this.#db.rows("SELECT w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.sub = ? ORDER BY w.created_at, w.id", id, target);
    return { ...member, workspaces } as unknown as OrgMemberView;
  }

  removeOrgAdded(sub: string, id: string, raw: string): void {
    const { role } = this.#write(sub, id);
    const email = emailsOf([raw])[0]!;
    const pending = this.#db.one("SELECT role FROM org_added WHERE org = ? AND email = ?", id, email) ?? fail(404, "member_not_found");
    if (pending.role === "owner" && role !== "owner") fail(403, "forbidden");
    const touched = this.#db.rows(`SELECT id FROM workspaces WHERE org = ? AND id IN (
      SELECT workspace FROM added WHERE email = ? UNION SELECT workspace FROM invitations WHERE email = ?)`, id, email, email);
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM org_added WHERE org = ? AND email = ?", id, email);
      for (const table of ["added", "invitations", "added_mail_retries"]) {
        this.#db.run(`DELETE FROM ${table} WHERE email = ? AND workspace IN (SELECT id FROM workspaces WHERE org = ?)`, email, id);
      }
      this.#audit(id, sub, "org.member.pending_remove", { kind: "member", id: email, label: email }, { role: pending.role });
    });
    for (const ws of touched) this.#host.changed(ws.id as string, false, [], null, "none");
    this.#told(id, "members", "workspaces", "overview");
  }

  #keepAnOwner(org: string): void {
    const owners = this.#db.one("SELECT COUNT(*) AS n FROM org_members WHERE org = ? AND role = 'owner' AND status = 'active'", org)!.n as number;
    if (owners <= 1) fail(409, "last_org_owner");
  }

  /**
   * One person out of the org at once, in one transaction: their org membership removed (or suspended), and from every
   * workspace of the org their membership, invitations to them and their email added; their credentials there revoked
   * and their rigs there gone. Their account, and every workspace of no org or of another org, are left as they are.
   */
  async offboardMember(sub: string, id: string, target: string, mode: unknown = "remove"): Promise<{ sub: string; mode: "remove" | "suspend"; workspaces: string[] }> {
    const { role: mine } = this.#write(sub, id);
    const how = mode === undefined || mode === "remove" ? "remove" : mode === "suspend" ? "suspend" : fail(400, "invalid_mode");
    const current = this.#db.one("SELECT role, status FROM org_members WHERE org = ? AND sub = ?", id, target) ?? fail(404, "member_not_found");
    if (current.role === "owner" && mine !== "owner") fail(403, "forbidden");
    if (current.role === "owner" && current.status === "active") this.#keepAnOwner(id);
    const email = ((this.#db.one("SELECT email FROM users WHERE sub = ?", target)?.email as string | undefined) ?? "").toLowerCase();
    const memberships = this.#db.rows("SELECT m.workspace, m.role FROM members m JOIN workspaces w ON w.id = m.workspace WHERE w.org = ? AND m.sub = ?", id, target)
      .map((r) => ({ ws: r.workspace as string, role: r.role as Role }));
    const touched = new Set(memberships.map((m) => m.ws));
    if (email) {
      for (const r of this.#db.rows(`SELECT a.workspace FROM added a JOIN workspaces w ON w.id = a.workspace WHERE w.org = ? AND a.email = ?
        UNION SELECT i.workspace FROM invitations i JOIN workspaces w ON w.id = i.workspace WHERE w.org = ? AND i.email = ?`, id, email, id, email)) touched.add(r.workspace as string);
    }
    const shared = new Set<string>();
    this.#db.ctx.storage.transactionSync(() => {
      if (how === "remove") this.#db.run("DELETE FROM org_members WHERE org = ? AND sub = ?", id, target);
      else this.#db.run("UPDATE org_members SET status = 'suspended' WHERE org = ? AND sub = ?", id, target);
      if (email) this.#db.run("DELETE FROM org_added WHERE org = ? AND email = ?", id, email);
      for (const ws of touched) {
        this.#db.run("DELETE FROM members WHERE workspace = ? AND sub = ?", ws, target);
        if (email) {
          this.#db.run("DELETE FROM invitations WHERE workspace = ? AND email = ?", ws, email);
          this.#db.run("DELETE FROM added WHERE workspace = ? AND email = ?", ws, email);
          this.#db.run("DELETE FROM added_mail_retries WHERE workspace = ? AND email = ?", ws, email);
        }
        this.#db.run("DELETE FROM lock_requests WHERE workspace = ? AND sub = ?", ws, target);
        this.#db.run("DELETE FROM devices WHERE workspace = ? AND sub = ?", ws, target);
        this.#host.revoke(ws, "sub", target);
        if (this.#host.rigsGone(ws, target)) shared.add(ws);
      }
      this.#audit(id, sub, "org.member.offboard", { kind: "member", id: target, label: email || target }, { mode: how, role: current.role, workspaces: [...touched] });
    });
    this.#host.resetDevicesSeen({ sub: target });
    for (const ws of touched) {
      const owner = memberships.some((m) => m.ws === ws && m.role === "owner");
      this.#host.changed(ws, true, [target], null, "all", shared.has(ws) || (owner && this.#db.peerWorkspaces(ws).length > 0));
      if (owner) this.#host.notifyStationPeers(ws);
    }
    this.#host.tell([target], LIST, { type: "org", id, lists: ["overview"] });
    this.#told(id, "overview", "members", "workspaces", "stations");
    await this.#host.delivered();
    return { sub: target, mode: how, workspaces: [...touched] };
  }

  /** An account signing in with an email added to orgs: their member from now on (workspaces.ts upsertUser). */
  joinOrgAdded(sub: string, email: string): void {
    const rows = this.#db.rows("SELECT org, role, added_by FROM org_added WHERE email = ? AND org IN (SELECT id FROM orgs WHERE status = 'active')", email.toLowerCase());
    if (rows.length === 0) return;
    this.#db.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        this.#db.run("INSERT INTO org_members (org, sub, role, status, added_by, added_at) VALUES (?, ?, ?, 'active', ?, ?) ON CONFLICT (org, sub) DO NOTHING", r.org, sub, r.role, r.added_by, nowSeconds());
        this.#audit(r.org as string, sub, "org.member.activate", { kind: "member", id: sub, label: email.toLowerCase() }, { role: r.role });
        this.#db.run("DELETE FROM org_added WHERE org = ? AND email = ?", r.org, email.toLowerCase());
      }
    });
    for (const r of rows) this.#told(r.org as string, "members", "overview");
  }

  /** An account is not deleted while it is the last active owner of an org: an org keeps one to govern it. */
  orgAccountGoing(sub: string): void {
    for (const r of this.#db.rows("SELECT org FROM org_members WHERE sub = ? AND role = 'owner' AND status = 'active'", sub)) this.#keepAnOwner(r.org as string);
  }

  /** An account deleted (members.ts `deleteAccount`, inside its transaction): out of every org, written to each org's log. */
  orgAccountGoneTx(sub: string, email: string | null): string[] {
    const lower = email?.toLowerCase() ?? null;
    const orgs = this.#db.rows("SELECT org FROM org_members WHERE sub = ? UNION SELECT org FROM org_added WHERE email = ?", sub, lower).map((r) => r.org as string);
    for (const org of orgs) this.#audit(org, sub, "org.member.account_deleted", { kind: "member", id: sub, label: lower ?? sub });
    this.#db.run("DELETE FROM org_members WHERE sub = ?", sub);
    if (lower) this.#db.run("DELETE FROM org_added WHERE email = ?", lower);
    return orgs;
  }

  /** The orgs an account left told, their readers reading their people again. */
  orgsTold(orgs: string[]): void {
    for (const org of orgs) this.#told(org, "overview", "members", "stations", "workspaces");
  }

  // ── its stations ────────────────────────────────────────────────────

  #stationView(org: string, station: string): OrgStationView {
    return this.#stationViews(org, station)[0]!;
  }

  /**
   * The org's stations (or the one `only`) as its readers see them, in three reads whatever their number: each with
   * its bindings in the org's workspaces and the warning of every workspace it serves (`multiWorkspaceWarning`).
   */
  #stationViews(org: string, only: string | null = null): OrgStationView[] {
    const pick = only === null ? "" : " AND o.station = ?";
    const args = only === null ? [org] : [org, only];
    const served = new Map<string, Row[]>();
    for (const r of this.#db.rows(`SELECT m.station, m.workspace, w.name, w.org, m.name AS station_name, m.rig, m.access, m.caps
      FROM org_stations o JOIN station_members m ON m.station = o.station JOIN workspaces w ON w.id = m.workspace
      WHERE o.org = ?${pick} ORDER BY m.station, (m.rig IS NOT NULL), m.enrolled_at, m.rowid`, ...args)) {
      const list = served.get(r.station as string) ?? [];
      list.push(r);
      served.set(r.station as string, list);
    }
    const capable = new Set(this.#db.rows(`SELECT c.station FROM org_stations o JOIN station_caps c ON c.station = o.station
      WHERE o.org = ?${pick} AND c.caps = 'org-oneway'`, ...args).map((r) => r.station as string));
    return this.#db.rows(`SELECT s.id, o.name AS org_name, o.enrolled_at AS org_enrolled_at, o.enrolled_by AS org_enrolled_by, s.last_seen, s.version, o.isolated
      FROM org_stations o JOIN stations s ON s.id = o.station WHERE o.org = ?${pick} ORDER BY o.enrolled_at, o.station`, ...args)
      .map((s) => this.#stationOf(s, org, served.get(s.id as string) ?? [], capable.has(s.id as string)));
  }

  #stationOf(s: Row, id: string, served: Row[], capable: boolean): OrgStationView {
    const station = s.id as string;
    const bindings = served.filter((b) => b.org === id);
    const warning = s.isolated === 1 ? null : warningOf(served, id);
    return {
      id: station,
      org_capable: capable,
      name: (s.org_name as string | null) ?? (bindings[0]?.station_name as string | undefined) ?? "",
      org_enrolled_at: (s.org_enrolled_at as number | null) ?? null, org_enrolled_by: (s.org_enrolled_by as string | null) ?? null,
      last_seen: (s.last_seen as number | null) ?? null, version: (s.version as string | null) ?? null, isolated: s.isolated === 1,
      bindings: bindings.map((b) => ({
        workspace: b.workspace as string, workspace_name: b.name as string,
        ...(b.access === "oneway" ? { access: "oneway" as const, caps: parseCaps(b.caps) } : { access: "full" as const }),
      })),
      ...(warning ? { multi_workspace_warning: warning } : {}),
    };
  }

  /** The org's stations (those it holds), and the stations of its workspaces it may claim yet. */
  orgStations(sub: string, id: string): { stations: OrgStationView[]; unclaimed: { id: string; name: string; workspaces: { id: string; name: string }[] }[] } {
    this.#role(sub, id, ORG_READERS);
    const stations = this.#stationViews(id);
    const unclaimed = new Map<string, { id: string; name: string; workspaces: { id: string; name: string }[] }>();
    for (const r of this.#db.rows(`SELECT m.station, m.name AS station_name, w.id, w.name FROM station_members m JOIN workspaces w ON w.id = m.workspace
      LEFT JOIN org_stations s ON s.station = m.station WHERE w.org = ? AND m.rig IS NULL AND s.org IS NULL ORDER BY m.enrolled_at, m.rowid`, id)) {
      const entry = unclaimed.get(r.station as string) ?? { id: r.station as string, name: r.station_name as string, workspaces: [] };
      entry.workspaces.push({ id: r.id as string, name: r.name as string });
      unclaimed.set(r.station as string, entry);
    }
    return { stations, unclaimed: [...unclaimed.values()] };
  }

  /**
   * A station of the org's workspaces taken into the org's own: from then on it joins none outside the org
   * (`org_station_boundary`), and its bindings are the org's managers' to set. One also in a workspace of no org, or
   * of another, is not taken (it would bring that workspace under the org's say).
   */
  claimStation(sub: string, id: string, station: string): OrgStationView {
    this.#write(sub, id);
    const s = this.#db.one("SELECT o.org FROM stations s LEFT JOIN org_stations o ON o.station = s.id WHERE s.id = ?", station) ?? fail(404, "station_not_found");
    if (s.org === id) return this.#stationView(id, station);
    if (s.org !== null) fail(409, "station_in_other_org");
    const orgs = this.#db.rows("SELECT DISTINCT w.org FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE m.station = ?", station).map((r) => r.org as string | null);
    if (!orgs.includes(id)) fail(404, "station_not_found");
    if (this.#db.one("SELECT 1 FROM station_members WHERE station = ? AND rig IS NOT NULL", station)) fail(409, "station_outside_org");
    if (orgs.some((o) => o !== id)) fail(409, "station_outside_org");
    const name = this.#db.one("SELECT name FROM station_members WHERE station = ? ORDER BY (rig IS NOT NULL), enrolled_at, rowid LIMIT 1", station)?.name as string | undefined;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("INSERT INTO org_stations (org, name, enrolled_at, enrolled_by, station) VALUES (?, ?, ?, ?, ?)", id, name ?? null, nowSeconds(), sub, station);
      this.#audit(id, sub, "org.station.claim", { kind: "station", id: station, label: name ?? station });
    });
    this.#host.sendState(station, true);
    this.#told(id, "stations", "overview");
    return this.#stationView(id, station);
  }

  /** A station of the org renamed in its inventory, or said to be isolated (each workspace in a sandbox of its own) or not. */
  updateOrgStation(sub: string, id: string, station: string, input: Record<string, unknown>): OrgStationView {
    this.#write(sub, id);
    this.#db.one("SELECT 1 AS x FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found");
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const isolated = input.isolated === undefined ? undefined : asFlag(input.isolated, "isolated");
    if (name === undefined && isolated === undefined) fail(400, "invalid_request");
    this.#db.ctx.storage.transactionSync(() => {
      if (name !== undefined) this.#db.run("UPDATE org_stations SET name = ? WHERE station = ?", name, station);
      if (isolated !== undefined) this.#db.run("UPDATE org_stations SET isolated = ? WHERE station = ?", isolated, station);
      this.#audit(id, sub, "org.station.update", { kind: "station", id: station, label: name ?? station }, { ...(name !== undefined ? { name } : {}), ...(isolated !== undefined ? { isolated: isolated === 1 } : {}) });
    });
    if (isolated !== undefined) {
      for (const ws of this.#db.memberships(station)) this.#host.changed(ws, false, [], null, "none", true);
    }
    this.#told(id, "stations", "overview");
    return this.#stationView(id, station);
  }

  /**
   * Which workspaces of the org a station of it serves, and how: whole (`full`), or one way (`oneway`, only what `caps`
   * grant: listed to that workspace's stations as a rig of the org's, which asks nothing of them). Its bindings in the
   * org's workspaces become those given; those outside the org are none of the org's (a claimed station has none).
   * The answer warns where the machine now serves two workspaces or more under one OS user.
   */
  async setStationBindings(sub: string, id: string, station: string, input: Record<string, unknown>): Promise<OrgStationView> {
    this.#write(sub, id);
    this.#db.one("SELECT 1 AS x FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found");
    const given = Array.isArray(input.bindings) ? input.bindings : fail(400, "invalid_request");
    const wanted = new Map<string, OrgBindingView>();
    for (const raw of given) {
      const b = (raw ?? {}) as Record<string, unknown>;
      const ws = typeof b.workspace === "string" ? b.workspace : fail(400, "invalid_request");
      const w = this.#workspace(id, ws);
      if (b.access !== "full" && b.access !== "oneway") fail(400, "invalid_access");
      if (b.access === "full" && b.caps !== undefined) fail(400, "invalid_caps");
      const caps = b.access === "oneway" ? this.#caps(b.caps) : undefined;
      if (wanted.has(ws)) fail(400, "invalid_request");
      wanted.set(ws, { workspace: ws, workspace_name: w.name as string, access: b.access as "full" | "oneway", ...(caps ? { caps } : {}) });
    }
    return this.#bind(sub, id, station, wanted, "org.station.bindings_set");
  }

  /** One binding of a station of the org taken away at once. */
  async removeStationBinding(sub: string, id: string, station: string, ws: string): Promise<OrgStationView> {
    this.#write(sub, id);
    this.#db.one("SELECT 1 AS x FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found");
    const wanted = new Map(this.#stationView(id, station).bindings.map((b) => [b.workspace, b]));
    if (!wanted.delete(ws)) fail(404, "binding_not_found");
    return this.#bind(sub, id, station, wanted, "org.station.binding_remove");
  }

  #caps(value: unknown): OrgStationCap[] {
    if (!Array.isArray(value) || value.length === 0 || value.some((c) => !ORG_STATION_CAPS.includes(c as OrgStationCap))) fail(400, "invalid_caps");
    return ORG_STATION_CAPS.filter((c) => (value as unknown[]).includes(c));
  }

  async #bind(sub: string, id: string, station: string, wanted: Map<string, OrgBindingView>, action: string): Promise<OrgStationView> {
    const before = new Map(this.#stationView(id, station).bindings.map((b) => [b.workspace, b]));
    const named = this.#db.one("SELECT name AS org_name FROM org_stations WHERE station = ?", station)?.org_name ?? this.#db.one("SELECT name FROM station_members WHERE station = ? LIMIT 1", station)?.name;
    const name = typeof named === "string" && named ? named : "Station";
    const by = orgActor(id);
    const affected = new Set<string>();
    const wasMemberships = this.#db.memberships(station);
    this.#db.ctx.storage.transactionSync(() => {
      for (const [ws] of before) {
        if (wanted.has(ws)) continue;
        this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", ws, station);
        affected.add(ws);
      }
      for (const [ws, b] of wanted) {
        const was = before.get(ws);
        if (was && was.access === b.access && JSON.stringify(was.caps ?? null) === JSON.stringify(b.caps ?? null)) continue;
        const kindChanged = !was || was.access !== b.access;
        if (kindChanged) {
          if (b.access === "full" && ((this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL", ws)!.n as number) >= this.#host.stationCap(ws) || orgPoolFull(this.#db, ws, "stations", station))) fail(429, "too_many_stations");
        }
        const rig = b.access === "oneway" ? 1 : null;
        const caps = b.caps ? JSON.stringify(b.caps) : null;
        this.#db.run(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig, access, caps) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (workspace, station) DO UPDATE SET rig = excluded.rig, access = excluded.access, caps = excluded.caps, enrolled_by = excluded.enrolled_by`,
          ws, station, name, nowSeconds(), by, rig, b.access, caps);
        affected.add(ws);
      }
      this.#audit(id, sub, action, { kind: "station", id: station, label: name }, { bindings: [...wanted.values()].map(({ workspace, access, caps }) => ({ workspace, access, ...(caps ? { caps } : {}) })) });
    });
    if (affected.size > 0) {
      if (this.#db.memberships(station).length === 0 && !this.#db.stationHasOrgOneway(station)) this.#host.disconnect(station);
      else this.#host.sendState(station, true);
      await this.#host.delivered();
      const shared = wasMemberships.length > 1 || this.#db.memberships(station).length > 1;
      for (const ws of affected) this.#host.changed(ws, true, [], null, "all", shared);
      for (const other of this.#db.memberships(station)) if (!affected.has(other)) this.#host.changed(other, false, [], null, "none", true);
    }
    this.#told(id, "stations", "workspaces", "overview");
    return this.#stationView(id, station);
  }

  /** A station out of the org: its bindings in the org's workspaces gone, the org's hold of it let go. */
  async removeOrgStation(sub: string, id: string, station: string): Promise<void> {
    this.#write(sub, id);
    const label = (this.#db.one("SELECT name AS org_name FROM org_stations WHERE station = ? AND org = ?", station, id) ?? fail(404, "station_not_found")).org_name as string | null;
    const touched = this.#db.rows("SELECT m.workspace FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE m.station = ? AND w.org = ?", station, id).map((r) => r.workspace as string);
    const wasMemberships = this.#db.memberships(station);
    this.#db.ctx.storage.transactionSync(() => {
      for (const ws of touched) this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", ws, station);
      if (this.#db.memberships(station).length === 0) this.#db.run("DELETE FROM stations WHERE id = ?", station);
      this.#db.run("DELETE FROM org_stations WHERE station = ?", station);
      this.#audit(id, sub, "org.station.remove", { kind: "station", id: station, label: label ?? station }, { workspaces: touched });
    });
    if (this.#db.memberships(station).length === 0) this.#host.disconnect(station);
    else this.#host.sendState(station, true);
    await this.#host.delivered();
    for (const ws of touched) this.#host.changed(ws, true, [], null, "all", wasMemberships.length > 1);
    for (const other of this.#db.memberships(station)) this.#host.changed(other, false, [], null, "none", true);
    this.#told(id, "stations", "workspaces", "overview");
  }

  /**
   * An enrollment of a station into the org (one hour, one use): into one of its workspaces as a whole station, or
   * (no `workspace`) into the org's inventory alone, to be bound later. The station enrolled is the org's.
   */
  async createOrgEnrollment(sub: string, id: string, input: Record<string, unknown>, by: string | null = null): Promise<{ token: string; expires_at: number; workspace: string | null }> {
    if (by === null) this.#write(sub, id);
    const name = cleanName(input.name) ?? fail(400, "invalid_name");
    const ws = input.workspace === undefined || input.workspace === null ? null : typeof input.workspace === "string" ? input.workspace : fail(400, "invalid_request");
    if (ws !== null) {
      this.#workspace(id, ws);
      if ((this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL", ws)!.n as number) >= this.#host.stationCap(ws)) fail(429, "too_many_stations");
    }
    const row = this.#org(id);
    if (orgStationCount(this.#db, id) >= (row.max_stations as number)) fail(429, "too_many_stations");
    const token = pastedSecret();
    const expires = nowSeconds() + ENROLLMENT_TTL_SEC;
    const hash = await digest(token);
    this.#db.ctx.storage.transactionSync(() => {
      orgWritable(this.#org(id));
      if (ws !== null) this.#workspace(id, ws);
      this.#db.run("DELETE FROM org_enrollments WHERE expires_at <= ?", nowSeconds());
      this.#db.run("INSERT INTO org_enrollments (token_hash, org, workspace, name, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)", hash, id, ws, name, by ?? sub, expires);
      this.#audit(id, by ?? sub, "org.station.enrollment", { kind: "org", id, label: name }, { workspace: ws, ...(by ? { provision_key: by } : {}) });
    });
    return { token, expires_at: expires, workspace: ws };
  }

  /**
   * Inventory enrollment commits here. For a workspace, return the details without consuming the token.
   * The binding and the inventory change commit together in stations.ts.
   */
  redeemOrgEnrollment(hash: string, station: string, version: string | null): { into: "workspace"; by: string; org: string; workspace: string; name: string } | { into: "inventory"; org: string; name: string } | null {
    const row = this.#db.one("SELECT org, workspace, name, created_by, expires_at FROM org_enrollments WHERE token_hash = ? AND expires_at > ?", hash, nowSeconds());
    if (!row) return null;
    const org = row.org as string;
    orgWritable(this.#org(org));
    const st = this.#db.one("SELECT org FROM org_stations WHERE station = ?", station);
    if (st && st.org !== org) fail(403, "org_station_boundary");
    if (row.workspace !== null) {
      this.#workspace(org, row.workspace as string);
      return { into: "workspace", by: row.created_by as string, org, workspace: row.workspace as string, name: row.name as string };
    }
    if (this.#db.memberships(station).length > 0 && !st?.org) fail(409, "station_outside_org");
    this.#db.ctx.storage.transactionSync(() => {
      if (!st && orgStationCount(this.#db, org) >= (this.#org(org).max_stations as number)) fail(429, "too_many_stations");
      this.#db.run("DELETE FROM org_enrollments WHERE token_hash = ?", hash);
      this.#db.run("INSERT OR IGNORE INTO enrolled_stations (station, at) VALUES (?, ?)", station, nowSeconds());
      this.#db.run(`INSERT INTO stations (id, last_seen, version) VALUES (?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version`, station, nowSeconds(), version);
      this.#db.run(`INSERT INTO org_stations (station, org, name, enrolled_at, enrolled_by) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (station) DO UPDATE SET name = excluded.name, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by`,
        station, org, row.name, nowSeconds(), row.created_by);
      this.#audit(org, row.created_by as string, "org.station.enroll", { kind: "station", id: station, label: row.name as string }, { workspace: null });
    });
    this.#told(org, "stations", "overview");
    return { into: "inventory", org, name: row.name as string };
  }

  /** A station enrolled by an org's token into a workspace of it (stations.ts `enroll`): the org's from now on. */
  orgEnrolled(org: string, station: string, name: string, by: string): void {
    this.#db.run("INSERT INTO org_stations (org, name, enrolled_at, enrolled_by, station) VALUES (?, ?, ?, ?, ?) ON CONFLICT (station) DO UPDATE SET name = COALESCE(org_stations.name, excluded.name)", org, name, nowSeconds(), by, station);
    this.#audit(org, by, "org.station.enroll", { kind: "station", id: station, label: name });
  }

  // ── its provisioning keys ───────────────────────────────────────────

  orgProvisionKeys(sub: string, id: string): OrgProvisionKeyView[] {
    this.#role(sub, id, ORG_READERS);
    return this.#db.rows("SELECT id, org, name, prefix, created_by, created_at, expires_at, last_used_at, revoked_at FROM org_provision_keys WHERE org = ? ORDER BY created_at DESC, id DESC", id) as unknown as OrgProvisionKeyView[];
  }

  async createOrgProvisionKey(sub: string, id: string, name: unknown, days?: unknown): Promise<OrgProvisionKeyView & { key: string }> {
    this.#write(sub, id);
    const clean = cleanName(name) ?? fail(400, "invalid_name");
    const now = nowSeconds();
    let expires: number | null = null;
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
      this.#write(sub, id);
      if (active() >= ORG_PROVISION_KEYS_MAX) fail(409, "too_many_keys");
      this.#db.run("INSERT INTO org_provision_keys (id, org, name, prefix, token_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", keyId, id, clean, prefix, hash, sub, now, expires);
      this.#audit(id, sub, "org.provision_key.create", { kind: "provision_key", id: keyId, label: clean }, { prefix, expires_at: expires });
    });
    this.#told(id, "stations");
    return { id: keyId, org: id, name: clean, prefix, created_by: sub, created_at: now, expires_at: expires, last_used_at: null, revoked_at: null, key };
  }

  revokeOrgProvisionKey(sub: string, id: string, keyId: string): { id: string; name: string; prefix: string; revoked: boolean } {
    this.#write(sub, id);
    const row = this.#db.one("SELECT id, name, prefix, revoked_at FROM org_provision_keys WHERE id = ? AND org = ?", keyId, id) ?? fail(404, "key_not_found");
    if (row.revoked_at !== null) return { id: keyId, name: row.name as string, prefix: row.prefix as string, revoked: false };
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("UPDATE org_provision_keys SET revoked_at = ? WHERE id = ?", nowSeconds(), keyId);
      this.#audit(id, sub, "org.provision_key.revoke", { kind: "provision_key", id: keyId, label: row.name as string }, { prefix: row.prefix });
    });
    this.#told(id, "stations");
    return { id: keyId, name: row.name as string, prefix: row.prefix as string, revoked: true };
  }

  /** The working org key of this hash (neither revoked nor expired, its org active). */
  #orgKey(hash: string): Row | null {
    const now = nowSeconds();
    const row = this.#db.one(`SELECT k.*, o.name AS org_name FROM org_provision_keys k JOIN orgs o ON o.id = k.org
      WHERE k.token_hash = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?) AND o.status = 'active'`, hash, now);
    if (!row) return null;
    const last = row.last_used_at as number | null;
    if (last === null || now - last >= PROVISION_USED_EVERY_S) this.#db.run("UPDATE org_provision_keys SET last_used_at = ? WHERE id = ?", now, row.id);
    return row;
  }

  verifyOrgProvisionKey(hash: string): { key_id: string; name: string; prefix: string; org: string; org_name: string; expires_at: number | null } | null {
    const row = this.#orgKey(hash);
    return row ? { key_id: row.id as string, name: row.name as string, prefix: row.prefix as string, org: row.org as string, org_name: row.org_name as string, expires_at: (row.expires_at as number | null) ?? null } : null;
  }

  /** One station's enrollment by an org key (null: no working key): into the inventory, or a workspace of the org. */
  async createOrgProvisionedEnrollment(hash: string, input: Record<string, unknown>): Promise<{ org: string; token: string; expires_at: number; workspace: string | null } | null> {
    const row = this.#orgKey(hash);
    if (!row) return null;
    const made = await this.createOrgEnrollment(`opk:${row.id as string}`, row.org as string, input, `opk:${row.id as string}`);
    return { org: row.org as string, ...made };
  }
}

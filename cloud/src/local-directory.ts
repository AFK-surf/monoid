import type { DirectoryEnterprise } from "./enterprise";
import type { DirectoryDb, DirectoryHost } from "./directory/db";
import { DirectoryOrgs, allows, orgActor, orgAdmits, orgByod, orgCapsOf, orgOfWorkspace, orgPoolFull, orgWritable } from "./directory/orgs";
import { migrateOrgs } from "./directory/schema";
import { DirectoryError, fail, type Row } from "./directory/types";
import type { RigView, WorkspaceOrgRef } from "./types";

/** The columns an org's workspace reads its org by (`orgRefOf`), with `o` its org and `w` itself. */
const ORG_COLUMNS = "o.id AS org, o.name AS org_name, o.guests_policy AS org_guests, o.xshare_policy AS org_xshare, o.allow_byod_station AS org_byod, w.allow_guests_override AS ws_guests, w.allow_external_xshare_override AS ws_xshare";

/** An org's workspace's org as its views carry it (`WorkspaceOrgRef`), from `ORG_COLUMNS`; null for one of no org. */
function orgRefOf(w: Row): WorkspaceOrgRef | null {
  if (!w.org) return null;
  return { id: w.org as string, name: w.org_name as string, allow_guests: allows(w.org_guests, w.ws_guests), allow_byod_station: w.org_byod === 1, allow_external_xshare: allows(w.org_xshare, w.ws_xshare) };
}

export function createLocalDirectoryEnterprise(db: DirectoryDb, host: DirectoryHost): DirectoryEnterprise & { orgs: DirectoryOrgs } {
  const orgs = new DirectoryOrgs(db, host);
  return {
    orgs,
    hasOrgSchema: true,
    initSchema: migrateOrgs,
    earliestExpiry: () => db.one("SELECT MIN(expires_at) AS at FROM org_role_bindings WHERE expires_at IS NOT NULL")?.at as number | null,
    sweepExpiredBindings: (now) => orgs.sweepExpiredBindings(now),
    sendOutbox: (env, kind, key, body) => env.ORG_AUDIT.getByName(key).deliver(key, body),
    mergeOutboxBodies: (kind, bodies) => kind === "org_audit" ? { audit: bodies.flatMap((b) => b.audit ?? []) } : null,
    onStationCapsChanged(station) {
      for (const r of db.rows(`SELECT m.workspace FROM station_members m JOIN workspaces w ON w.id = m.workspace
        JOIN org_stations os ON os.station = m.station AND os.org = w.org
        WHERE m.station = ? AND m.access = 'oneway'`, station)) host.changed(r.workspace as string, false, [], null, "none");
      for (const r of db.rows(`SELECT DISTINCT p.station FROM station_members m JOIN station_members p ON p.workspace = m.workspace
        WHERE m.station = ? AND m.access = 'oneway' AND p.rig IS NULL AND p.access IS NOT 'oneway'`, station)) host.sendState(r.station as string, true);
    },
    stationFrameData(station) {
      // An org's station is told its org (`mode`: an agent station serving one workspace, or a compute node of a pool),
      // and whether it may share outside it: an agent station as its org (or, where its org says so, its workspace)
      // lets it, a compute node never.
      const owner = db.one(`SELECT o.id, o.name, o.status, o.xshare_policy, s.mode, w.allow_external_xshare_override AS ws_xshare
        FROM org_stations s JOIN orgs o ON o.id = s.org LEFT JOIN workspaces w ON w.id = s.workspace_id WHERE s.station = ?`, station);
      const xshare = owner?.mode === "agent" && (owner.xshare_policy === "allow" || (owner.xshare_policy === "by_workspace" && owner.ws_xshare === 1));
      const org = owner && { id: owner.id, name: owner.name, managed: true, mode: owner.mode, allow_external_xshare: xshare,
        workspaces: db.rows("SELECT id FROM workspaces WHERE org = ? ORDER BY id", owner.id).map((r) => r.id) };
      const capable = owner && db.stationHasOrgOneway(station);
      const oneWay = owner?.status === "active" && capable;
      // (a node's vault: only its sandboxed pool's binding letting it take the workspace's secrets, `vault_allow`)
      const found = db.rows(`SELECT m.access, (p.isolation_mode = 'sandboxed' AND pw.allow_vault_inject = 1) AS vault, m.workspace, w.name AS workspace_name, w.emoji AS workspace_emoji, w.icon AS workspace_icon, m.name, w.relays, w.ways_off, w.hub_enabled, m.rig, m.enrolled_by FROM station_members m JOIN workspaces w ON w.id = m.workspace
        LEFT JOIN org_stations os ON os.station = m.station AND m.access = 'oneway' LEFT JOIN org_pools p ON p.org = os.org AND p.id = os.pool_id
        LEFT JOIN org_pool_workspaces pw ON pw.org = os.org AND pw.pool_id = os.pool_id AND pw.workspace = m.workspace
        WHERE m.station = ? AND (m.access IS NOT 'oneway' OR w.org = ?)
        ORDER BY (m.rig IS NOT NULL OR m.access IS 'oneway'), m.enrolled_at, m.rowid`, station, oneWay ? owner.id : null);
      return { found, capable, org };
    },
    /**
     * The compute nodes of the org's pools serving a workspace one way (directory/orgs.ts `#syncOneway`), each as a rig of
     * the org's: the pool it is of, how that pool isolates its workspaces, and whether this workspace lets it take its
     * vault's secrets (a sandboxed pool's alone). Only a node that says it runs one way (`org-oneway`), of an active org.
     */
    orgOnewayRigViews(workspace: string): RigView[] {
      return db.rows(`SELECT m.station, m.name, m.enrolled_at, s.last_seen, s.version, o.id, o.name AS org_name, p.id AS pool_id, p.name AS pool_name, p.isolation_mode, pw.allow_vault_inject
        FROM station_members m JOIN stations s ON s.id = m.station JOIN org_stations os ON os.station = m.station AND os.mode = 'compute'
        JOIN orgs o ON o.id = os.org AND o.status = 'active' JOIN station_caps c ON c.station = m.station AND c.caps = 'org-oneway'
        JOIN workspaces w ON w.id = m.workspace AND w.org = o.id
        JOIN org_pools p ON p.org = os.org AND p.id = os.pool_id
        JOIN org_pool_workspaces pw ON pw.org = os.org AND pw.pool_id = os.pool_id AND pw.workspace = m.workspace
        WHERE m.workspace = ? AND m.access = 'oneway' ORDER BY m.enrolled_at, m.rowid`, workspace).map((r) => ({
        id: r.station as string, name: r.name as string, owner: "org:" + (r.id as string), owner_email: "", owner_name: r.org_name as string,
        enrolled_at: r.enrolled_at as number, last_seen: (r.last_seen as number | null) ?? null, version: (r.version as string | null) ?? null, managed: "org" as const,
        pool_id: r.pool_id as string, pool_name: r.pool_name as string, isolation_mode: r.isolation_mode as RigView["isolation_mode"] & string,
        vault_allow: r.isolation_mode === "sandboxed" && r.allow_vault_inject === 1,
      }));
    },

    /** The departments of an org each member of a workspace is in (their paths), and every department's path by id. */
    memberTeams(workspace: string, org: string): { paths: Map<string, string[]>; byId: Map<string, string> } {
      const paths = new Map<string, string[]>();
      for (const r of db.rows(`SELECT tm.sub, t.path FROM members m JOIN org_team_members tm ON tm.org = ? AND tm.sub = m.sub
        JOIN org_teams t ON t.org = tm.org AND t.id = tm.team_id WHERE m.workspace = ?`, org, workspace)) {
        paths.set(r.sub as string, [...(paths.get(r.sub as string) ?? []), r.path as string]);
      }
      const byId = new Map(db.rows("SELECT id, path FROM org_teams WHERE org = ?", org).map((r) => [r.id as string, r.path as string]));
      return { paths, byId };
    },

    /** One account as a reader of the policies of the workspaces of `orgs`: the departments it is in, and every
     * department's path by id, in one read whatever their number. */
    readerTeams(sub: string, orgs: string[]): { paths: string[]; byId: Map<string, string> } {
      const paths: string[] = [];
      const byId = new Map<string, string>();
      if (orgs.length === 0) return { paths, byId };
      for (const r of db.rows(`SELECT t.id, t.path, EXISTS (SELECT 1 FROM org_team_members tm WHERE tm.org = t.org AND tm.team_id = t.id AND tm.sub = ?) AS mine
        FROM org_teams t WHERE t.org IN (SELECT value FROM json_each(?))`, sub, JSON.stringify([...new Set(orgs)]))) {
        byId.set(r.id as string, r.path as string);
        if (r.mine === 1) paths.push(r.path as string);
      }
      return { paths, byId };
    },

    workspaceOrgId: (id) => (db.one("SELECT org FROM workspaces WHERE id = ?", id)?.org as string | null) ?? null,
    workspaceOrgRef(id) {
      const row = db.one(`SELECT ${ORG_COLUMNS} FROM workspaces w JOIN orgs o ON o.id = w.org WHERE w.id = ?`, id);
      return row ? orgRefOf(row) : null;
    },
    workspaceOrgRefs(ids) {
      const refs = new Map<string, WorkspaceOrgRef>();
      if (ids.length) for (const row of db.rows(`SELECT w.id, ${ORG_COLUMNS} FROM workspaces w JOIN orgs o ON o.id = w.org
        WHERE w.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))) refs.set(row.id as string, orgRefOf(row)!);
      return refs;
    },
    workspaceCaps: (id) => orgCapsOf(orgOfWorkspace(db, id)),
    checkWorkspaceWritable: (id) => orgWritable(orgOfWorkspace(db, id)),
    checkWorkspaceNotOrgManaged(id) {
      if (orgOfWorkspace(db, id)) fail(403, "org_managed_workspace");
    },
    checkWorkspaceNoLock(id) {
      if (orgOfWorkspace(db, id)) fail(409, "org_managed_no_lock");
    },
    checkCredentialAllowed(sub, workspace) {
      const org = orgOfWorkspace(db, workspace);
      orgWritable(org);
      if (org && db.one("SELECT 1 FROM org_members WHERE org = ? AND sub = ? AND status = 'suspended'", org.id, sub)) fail(403, "forbidden");
      return org ? orgs.credentialLimit(sub, workspace) : undefined;
    },
    checkAdmits: (...args) => orgAdmits(db, ...args),
    checkMemberRoleChange(workspace, sub, role) {
      const { orgId } = this.checkMemberRemoval(workspace, sub);
      if (orgId && role !== "member") fail(403, "org_guests_disabled");
    },
    checkMemberRemoval(workspace, sub) {
      const org = orgOfWorkspace(db, workspace);
      orgWritable(org);
      if (org && db.one("SELECT source FROM members WHERE workspace = ? AND sub = ?", workspace, sub)?.source === "iam") fail(403, "org_iam_managed_member");
      return { orgId: (org?.id as string | undefined) ?? null };
    },
    skipKeepAnOwner: (id) => !!orgOfWorkspace(db, id),
    onUserSignIn: (sub, email) => orgs.joinOrgInvited(sub, email),
    onUserGoneTx: (ws, sub) => orgs.orgUserGoneTx(ws, sub),
    onAccountDeleting: (sub) => orgs.orgAccountGoing(sub),
    onAccountDeletedTx: (sub, email) => orgs.orgAccountGoneTx(sub, email),
    onWorkspaceDeletedTx: (...args) => orgs.orgWorkspaceDeletedTx(...args),
    onWorkspaceRemoved: (id) => orgs.orgWorkspaceRemoved(id),
    notifyOrgs: (ids) => orgs.orgsTold(ids),
    notifyOrgWorkspaces: (id) => orgs.orgWorkspacesTold(id),
    checkByod: (id) => orgByod(db, id),
    poolFull: (...args) => orgPoolFull(db, ...args),
    managedStation: (station) => !!db.one("SELECT 1 FROM org_stations WHERE station = ?", station),
    checkStationJoin(station) {
      const held = db.one("SELECT mode FROM org_stations WHERE station = ?", station);
      if (held) fail(409, held.mode === "compute" ? "compute_station_pool_managed" : "agent_station_single_workspace");
    },
    redeemOrgEnrollment(...args) {
      const redeemed = orgs.redeemOrgEnrollment(...args);
      return redeemed?.into === "workspace" ? { ...redeemed, actor: orgActor(redeemed.org) } : redeemed;
    },
    checkStationEnrollBoundary(station, workspace, redeemedOrg) {
      const stationOrg = db.one("SELECT org FROM org_stations WHERE station = ?", station)?.org ?? null;
      if (stationOrg !== null && stationOrg !== (orgOfWorkspace(db, workspace)?.id ?? null)) fail(403, "org_station_boundary");
      if (stationOrg !== null && redeemedOrg !== stationOrg) fail(403, "org_managed_stations_only");
    },
    onStationEnrolledTx(hash, redeemed, station, workspace) {
      db.run("DELETE FROM org_enrollments WHERE token_hash = ?", hash);
      orgs.orgEnrolled(redeemed.org, station, redeemed.name, redeemed.by, workspace);
    },
    checkStationUpdate(workspace, station) {
      this.checkWorkspaceWritable(workspace);
      if (db.one("SELECT access FROM station_members WHERE station = ? AND workspace = ?", station, workspace)?.access === "oneway") fail(403, "org_managed_stations_only");
    },
    checkStationNotManaged(workspace, station) {
      this.checkWorkspaceWritable(workspace);
      if (this.managedStation(station)) fail(403, "org_managed_stations_only");
    },
    deleteUnattachedStation(station) {
      db.run("DELETE FROM stations WHERE id = ? AND NOT EXISTS (SELECT 1 FROM org_stations WHERE station = stations.id)", station);
      if (!this.managedStation(station) || !db.stationHasOrgOneway(station)) return false;
      host.sendState(station, true);
      return true;
    },
    isWorkspaceHubActive(workspace) {
      return !!db.one(`SELECT 1 FROM workspaces w WHERE w.id = ? AND (w.org IS NULL OR EXISTS
        (SELECT 1 FROM orgs WHERE id = w.org AND status = 'active'))`, workspace);
    },
    hubStationWorkspaceFilter(rows) {
      if (!rows.length) return rows;
      const active = new Set(db.rows(`SELECT w.id FROM workspaces w WHERE w.id IN (SELECT value FROM json_each(?))
        AND (w.org IS NULL OR EXISTS (SELECT 1 FROM orgs WHERE id = w.org AND status = 'active'))`,
        JSON.stringify(rows.map((row) => row.workspace))).map((row) => row.id));
      return rows.filter((row) => active.has(row.workspace));
    },
    hubUserWorkspaceFilter(sub, rows, iat, requested) {
      // (an org's workspace one is in by its rules: as its credential would, the role they give now, until they end; one
      // they let in no longer left out, or refused where asked for by name)
      let expiresAt: number | undefined;
      const enabled = rows.filter((w) => {
        if (w.org === null || w.source !== "iam") return true;
        let limit: { role: string; expiresAt?: number } | undefined;
        try {
          limit = orgs.credentialLimit(sub, w.id as string, iat);
        } catch (error) {
          if (requested || !(error instanceof DirectoryError)) throw error;
          return false;
        }
        if (limit) {
          w.role = limit.role;
          if (limit.expiresAt !== undefined) expiresAt = Math.min(expiresAt ?? Infinity, limit.expiresAt);
        }
        return true;
      });
      return { enabled, expiresAt };
    },
    adminTargetName(kind, id) {
      return kind === "org" ? (db.one("SELECT name FROM orgs WHERE id = ?", id)?.name as string | undefined) ?? id : null;
    },
    adminWorkspacesEnrich(ids) {
      if (!ids.length) return new Map();
      return new Map(db.rows(`SELECT w.id, w.org, o.name AS org_name, o.max_seats AS pool_seats, o.max_stations AS pool_stations, o.max_rigs AS pool_rigs
        FROM workspaces w LEFT JOIN orgs o ON o.id = w.org WHERE w.id IN (SELECT value FROM json_each(?)) AND w.org IS NOT NULL`,
        JSON.stringify(ids)).map((row) => [row.id as string, row]));
    },
  };
}

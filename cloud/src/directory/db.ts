import { CAP_ORG_ONEWAY, CAP_ORG_ONEWAY_CTRL, hasCap } from "../station-caps";
import { nowSeconds } from "../auth";
import type { Env } from "../env";
import { meshAddress, type MeshRelay } from "../mesh-relay-registry";
import { ownRelay, type Relays } from "../relays";
import type { AccountEvent, InviteCodeView, LockHead, RigView, Role, StationEvent, StationMembershipItem, StationMembershipsEntry, StationView, WorkspaceOwnerView, WorkspaceView } from "../types";
import { ROLES, fail, type AccountCaps, type AddedMail, type ChangedView, type Delivery, type OutboxKind, type Row, type WorkspaceCaps } from "./types";

export function stationScope(workspace: string | readonly string[] | null) {
  if (workspace === null) return { sql: "", args: [] };
  if (typeof workspace === "string") return { sql: " AND m.workspace = ?", args: [workspace] };
  return { sql: " AND m.workspace IN (SELECT value FROM json_each(?))", args: [JSON.stringify(workspace)] };
}

/** The read of DirectoryDb `stationViews`. */
export function stationViewsQuery(workspace: string | readonly string[] | null): [string, SqlStorageValue[]] {
  const scope = stationScope(workspace);
  return [`SELECT m.workspace, m.station AS id, m.name, m.emoji, m.icon, m.enrolled_at, m.enrolled_by, s.last_seen, s.version,
      m.rowid <> (SELECT o.rowid FROM station_members o INDEXED BY station_members_whole_by_station
        WHERE o.station = m.station AND o.rig IS NULL ORDER BY o.enrolled_at, o.rowid LIMIT 1) AS joined, 0 AS managed
    FROM station_members m LEFT JOIN stations s ON s.id = m.station
    WHERE m.rig IS NULL${scope.sql} ORDER BY m.enrolled_at, m.rowid`, scope.args];
}

export const rowsRead = { n: 0, queries: 0 };

/**
 * DirectoryDb's storage and SQL calls alone: what a module needing nothing more of it takes, so that any db giving these
 * (another Directory's too) passes.
 */
export type DirectorySql = Pick<DirectoryDb, "ctx" | "rows" | "one" | "run">;

/** Other workspaces that share at least one station (full or rig) with `workspace`. */
export function queryPeerWorkspaces(rows: DirectorySql["rows"], workspace: string): string[] {
  return rows(
    `SELECT DISTINCT m2.workspace FROM station_members m1
     JOIN station_members m2 ON m2.station = m1.station
     WHERE m1.workspace = ? AND m2.workspace != ?`,
    workspace,
    workspace,
  ).map((r) => r.workspace as string);
}

/** The mesh relays not revoked, by node: one whose address is no JSON, or no address `meshAddress` takes, passed over
 * with a warning. */
export function readMeshRelays(rows: DirectorySql["rows"], env: { PUBLIC_ORIGIN?: string }): MeshRelay[] {
  const insecure = env.PUBLIC_ORIGIN?.startsWith("http:") ?? false;
  const relays: MeshRelay[] = [];
  for (const row of rows("SELECT node, name, generation, revision, address FROM mesh_relays WHERE revoked = 0 ORDER BY node")) {
    const node = row.node as string;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.address as string);
    } catch (error) {
      console.warn(`directory: skipping mesh relay ${String(node)} with invalid address JSON: ${String(error)}`);
      continue;
    }
    const address = meshAddress(parsed, node, insecure);
    if (!address) {
      console.warn(`directory: skipping mesh relay ${String(node)} with invalid address`);
      continue;
    }
    relays.push({
      node,
      name: row.name as string,
      generation: row.generation as number,
      revision: row.revision as number,
      address,
    });
  }
  return relays;
}

/** The relays as a cloud has them: its own, its list in the order its relays were put on it, and `mesh`.
 * `quarantined_at` is kept for rows an upgraded or other cloud wrote: this one quarantines none of its own. */
export function readRelays(rows: DirectorySql["rows"], env: Parameters<typeof ownRelay>[0], mesh: MeshRelay[]): Relays {
  const listed = rows("SELECT url, name, target, quarantined_at FROM relays ORDER BY added_at, rowid").map((r) => ({
    url: r.url as string,
    name: r.name as string,
    target: (r.target as string | null) ?? null,
    ...(r.quarantined_at !== null ? { quarantined: true } : {}),
  }));
  return { own: ownRelay(env), listed, mesh };
}

/**
 * For every station (full or rig) in `workspace` that is shared with at least one other workspace, every workspace it
 * belongs to (home first) with its name and owners.
 */
export function queryStationMemberships(rows: DirectorySql["rows"], workspace: string): StationMembershipsEntry[] {
  const found = rows(
    `SELECT m2.station, m2.workspace, w.name AS workspace_name
     FROM station_members m1
     JOIN station_members m2 ON m2.station = m1.station
     JOIN workspaces w ON w.id = m2.workspace
     WHERE m1.workspace = ?
       AND EXISTS (
         SELECT 1 FROM station_members m3
         WHERE m3.station = m1.station AND m3.workspace != m1.workspace
       )
     ORDER BY m1.enrolled_at, m1.rowid, (m2.rig IS NOT NULL), m2.enrolled_at, m2.rowid`,
    workspace,
  );
  if (found.length === 0) return [];
  const ownerRows = rows(
    `SELECT mem.workspace, COALESCE(u.name, '') AS name, COALESCE(u.email, '') AS email
     FROM members mem
     LEFT JOIN users u ON u.sub = mem.sub
     WHERE mem.role = 'owner'
       AND mem.workspace IN (
         SELECT DISTINCT m2.workspace
         FROM station_members m1
         JOIN station_members m2 ON m2.station = m1.station
         WHERE m1.workspace = ?
           AND EXISTS (
             SELECT 1 FROM station_members m3
             WHERE m3.station = m1.station AND m3.workspace != m1.workspace
           )
       )
     ORDER BY mem.added_at, mem.sub`,
    workspace,
  );
  const ownersByWs = new Map<string, WorkspaceOwnerView[]>();
  for (const r of ownerRows) {
    const ws = r.workspace as string;
    const list = ownersByWs.get(ws) ?? [];
    list.push({ name: r.name as string, email: r.email as string });
    ownersByWs.set(ws, list);
  }
  const byStation = new Map<string, StationMembershipItem[]>();
  for (const r of found) {
    const station = r.station as string;
    const list = byStation.get(station) ?? [];
    const ws = r.workspace as string;
    list.push({
      workspace_name: r.workspace_name as string,
      home: list.length === 0,
      ...(ws === workspace ? { here: true as const } : {}),
      owners: ownersByWs.get(ws) ?? [],
    });
    byStation.set(station, list);
  }
  return [...byStation.entries()].map(([id, workspaces]) => ({ id, workspaces }));
}

/** Shared SQLite access and read-only queries used across directory domain modules. */
export class DirectoryDb {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  rows(query: string, ...args: SqlStorageValue[]): Row[] {
    const rows = this.ctx.storage.sql.exec(query, ...args).toArray() as Row[];
    rowsRead.n += rows.length;
    rowsRead.queries++;
    return rows;
  }

  one(query: string, ...args: SqlStorageValue[]): Row | undefined {
    return this.rows(query, ...args)[0];
  }

  run(query: string, ...args: SqlStorageValue[]): void {
    this.ctx.storage.sql.exec(query, ...args);
  }

  /** The caller's role in a workspace; fails unless it has one of `allowed`. */
  role(sub: string, workspace: string, allowed: readonly Role[] = ROLES): Role {
    const row = this.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
    if (!row) fail(404, "workspace_not_found");
    const role = row!.role as Role;
    if (!allowed.includes(role)) fail(403, "forbidden");
    return role;
  }

  members(workspace: string): string[] {
    return this.rows("SELECT sub FROM members WHERE workspace = ?", workspace).map((r) => r.sub as string);
  }

  /** The stations in a workspace, its rigs among them (each holds a presence socket and is told its state). */
  stationsIn(workspace: string): string[] {
    return this.rows("SELECT station FROM station_members WHERE workspace = ?", workspace).map((r) => r.station as string);
  }

  /** Only the full stations in a workspace (excluding tasks-only rigs, whose state frames carry no `rigs` list). */
  fullStationsIn(workspace: string): string[] {
    return this.rows("SELECT station FROM station_members WHERE workspace = ? AND rig IS NULL", workspace).map((r) => r.station as string);
  }

  /** Whether `workspace` is one person's: nobody else in it, added or holding an open invitation. */
  onePersons(workspace: string): boolean {
    const n = (sql: string, ...args: (string | number)[]) => this.one(sql, workspace, ...args)!.n as number;
    return n("SELECT COUNT(*) AS n FROM members WHERE workspace = ?") === 1
      && n("SELECT COUNT(*) AS n FROM added WHERE workspace = ?") === 0
      && n("SELECT COUNT(*) AS n FROM invitations WHERE workspace = ? AND expires_at > ?", nowSeconds()) === 0;
  }

  /** The workspaces a station is in, its home first: the earliest full workspace, or earliest rig workspace if rig-only. */
  memberships(station: string): string[] {
    return this.rows("SELECT workspace FROM station_members WHERE station = ? ORDER BY (rig IS NOT NULL), enrolled_at, rowid", station).map((r) => r.workspace as string);
  }

  /** Other workspaces that share at least one station (full or rig) with `workspace`. */
  peerWorkspaces(workspace: string): string[] {
    return queryPeerWorkspaces(this.rows.bind(this), workspace);
  }

  /** `queryStationMemberships` of this Directory. */
  stationMemberships(workspace: string): StationMembershipsEntry[] {
    return queryStationMemberships(this.rows.bind(this), workspace);
  }

  /** Each account's email lowered as JavaScript lowers it (`email_lower`), where it is not yet. */
  lowerEmails(): void {
    for (const r of this.rows("SELECT sub, email FROM users INDEXED BY users_email_lower_null WHERE email_lower IS NULL")) {
      this.run("UPDATE users SET email_lower = ? WHERE sub = ?", String(r.email).toLowerCase(), r.sub);
    }
  }

  /** Accounts signed in with this email (invitations are addressed by email). */
  byEmail(email: string | null): string[] {
    const clean = email?.trim().toLowerCase();
    if (!clean) return [];
    this.lowerEmails();
    return this.rows("SELECT sub FROM users WHERE email_lower = ?", clean).map((r) => r.sub as string);
  }

  /** Accounts with an open invitation to this workspace; they see its name. */
  invitees(workspace: string): string[] {
    this.lowerEmails();
    return this.rows("SELECT u.sub FROM invitations i JOIN users u ON u.email_lower = i.email WHERE i.workspace = ? AND i.expires_at > ?", workspace, nowSeconds()).map((r) => r.sub as string);
  }

  /** The stations of a workspace (or of every workspace, without one), as its views list them. */
  stationViews(workspace: string | readonly string[] | null): (StationView & { workspace: string })[] {
    if (Array.isArray(workspace) && workspace.length === 0) return [];
    const [sql, args] = stationViewsQuery(workspace);
    return this.rows(sql, ...args)
      .map(({ joined, managed: _m, ...row }) => ({ ...row, ...(joined ? { joined: true } : {}) })) as unknown as (StationView & { workspace: string })[];
  }

  activeProvisionKeyCount(workspace: string, now: number): number {
    return this.one("SELECT COUNT(*) AS n FROM provision_keys WHERE workspace = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)", workspace, now)!.n as number;
  }

  nextSocketGeneration(): number {
    const gen = (this.ctx.storage.kv.get<number>("opened") ?? 0) + 1;
    this.ctx.storage.kv.put("opened", gen);
    return gen;
  }

  invalidateStationSchedules(station: string): number {
    const gen = this.nextSocketGeneration();
    this.ctx.storage.kv.put(`schedule-cleared-gen:${station}`, gen);
    return gen;
  }

  stationScheduleEpoch(station: string, gen: number): number | null {
    const cleared = this.ctx.storage.kv.get<number>(`schedule-cleared-gen:${station}`) ?? 0;
    return gen > cleared && this.memberships(station).length ? cleared : null;
  }

  stationHasCap(station: string, cap: string): boolean {
    return hasCap(this.one("SELECT caps FROM station_caps WHERE station = ?", station)?.caps as string | null | undefined, cap);
  }

  stationHasOrgOneway(station: string): boolean {
    return this.stationHasCap(station, CAP_ORG_ONEWAY);
  }

  stationHasOrgOnewayCtrl(station: string): boolean {
    return this.stationHasCap(station, CAP_ORG_ONEWAY_CTRL);
  }

  recordStationCaps(station: string, caps: string): boolean {
    const prevCaps = this.one("SELECT caps FROM station_caps WHERE station = ?", station)?.caps as string | null | undefined;
    const onewayChanged = hasCap(prevCaps, CAP_ORG_ONEWAY) !== hasCap(caps, CAP_ORG_ONEWAY) ||
      hasCap(prevCaps, CAP_ORG_ONEWAY_CTRL) !== hasCap(caps, CAP_ORG_ONEWAY_CTRL);
    this.run("INSERT OR REPLACE INTO station_caps (station, caps, updated_at) VALUES (?, ?, ?)", station, caps, nowSeconds());
    return onewayChanged;
  }

  /** A workspace's rigs as its stations are told them (`rigs`); nothing said with none. */
  rigsTold(workspace: string): { rigs?: Pick<RigView, "id" | "name" | "owner" | "owner_email" | "owner_name" | "version">[] } {
    const rigs = this.rigViews(workspace).map(({ id, name, owner, owner_email, owner_name, version }) => ({ id, name, owner, owner_email, owner_name, version }));
    return rigs.length ? { rigs } : {};
  }

  /** The rigs of a workspace (or of every workspace, without one), each with its person (who added it). */
  rigViews(workspace: string | readonly string[] | null): RigView[] {
    if (Array.isArray(workspace) && workspace.length === 0) return [];
    const scope = stationScope(workspace);
    const rows = this.rows(`SELECT m.workspace, m.station AS id, m.name, m.enrolled_at, m.enrolled_by AS owner, COALESCE(u.email, '') AS owner_email, COALESCE(u.name, '') AS owner_name, s.last_seen, s.version
      FROM station_members m LEFT JOIN stations s ON s.id = m.station LEFT JOIN users u ON u.sub = m.enrolled_by
      WHERE m.rig = 1${scope.sql} ORDER BY m.enrolled_at, m.rowid`, ...scope.args);
    return (typeof workspace !== "string" ? rows : rows.map(({ workspace: _, ...rig }) => rig)) as unknown as RigView[];
  }

  /** `readMeshRelays` of this Directory. */
  meshRelays(): MeshRelay[] {
    return readMeshRelays(this.rows.bind(this), this.env);
  }

  /** `readRelays` of this Directory. */
  relays(mesh: MeshRelay[] = this.meshRelays()): Relays {
    return readRelays(this.rows.bind(this), this.env, mesh);
  }
}

/** Cross-domain callbacks wired by `Directory` so domain modules stay acyclic. */
export interface DirectoryHost {
  tell(subs: Iterable<string>, ...events: AccountEvent[]): void;
  tellEphemeral(subs: Iterable<string>, ...events: AccountEvent[]): void;
  tellAll(event: AccountEvent, station: StationEvent | null, how?: { ephemeral?: boolean }): void;
  tellStations(event: StationEvent): void;
  sendPrimaryAccount(sub: string, event: AccountEvent): void;
  deliver(kind: OutboxKind, key: string, body: Delivery, how?: { urgent?: boolean; always?: boolean }): void;
  delivered(): Promise<void>;
  deliveredFor(targets: Iterable<string>): Promise<void>;
  send(kind: OutboxKind, key: string, body: Delivery): Promise<{ live: boolean }>;
  opened(kind: "account" | "station", key: string): number;
  presence(station: string): WebSocket[];
  sendState(station: string, urgent?: boolean, capsChanged?: boolean): void;
  disconnect(station: string): void;
  frame(station: string): string | null;
  said(station: string, message: string, send: (frame: string) => void): Promise<void>;
  authorizePersonLockAsks(station: string, raw: string): import("./types").PersonLockAsk[];
  wakePersonLocks(stations: Iterable<string>, subs: Iterable<string>): void;
  betaTold(sub: string): void;
  setBeta(sub: string, on: boolean): { sub: string; beta: boolean };
  setMayCreate(sub: string, on: boolean): { sub: string; may_create: boolean };
  inviteCodes(usedBy?: string | null, codes?: readonly string[] | null): InviteCodeView[];
  changed(workspace: string, list: boolean, also?: Iterable<string>, only?: "lock" | "requests" | null, stations?: "all" | "full" | "none", membershipsChanged?: boolean): ChangedView | null;
  notifyStationPeers(workspace: string, skip?: Iterable<string>): void;
  view(sub: string, id: string, kept?: ChangedView | null, includeMemberships?: boolean): WorkspaceView;
  removeWorkspace(id: string): void;
  standard(sub: string): boolean;
  accountCaps(sub: string, admin: boolean): AccountCaps;
  memberCap(workspace: string): number;
  stationCap(workspace: string): number;
  rigCap(workspace: string): number;
  workspaceCaps(workspace: string): WorkspaceCaps;
  seats(workspace: string, invited?: boolean): number;
  addEmails(by: string, workspace: string, role: Role, wanted: string[]): { joined: string[]; added: string[]; already: string[]; view: ChangedView | null };
  addEmailsTx(by: string, workspace: string, role: Role, wanted: string[]): { joined: string[]; joinedSubs: string[]; added: string[]; already: string[] };
  notifyEmailsAdded(workspace: string, role: Role, joined: string[], joinedSubs: string[]): ChangedView | null;
  toMail(by: string, workspace: string, joined: string[], added: string[], already: string[], reportsSent: boolean): AddedMail;
  forgetMailRetry(workspace: string, email: string): void;
  enrollment(sub: string, workspace: string, name: unknown, rig?: boolean, alone?: boolean, skipStationCap?: boolean): Promise<{ token: string; expires_at: number }>;
  left(station: string, home: string): void;
  rigsGone(workspace: string, sub: string): boolean;
  isStation(station: string): boolean;
  rigRevokeAuthorize(sender: string, workspace: string, rig: string, sub: string): boolean;
  revoke(workspace: string, kind: "sub" | "sid", id: string, opts?: { kick?: boolean; at?: number }): void;
  scheduleAlarm(atMs: number): Promise<void>;
  meshRelays(): MeshRelay[];
  lockHead(workspace: string): LockHead | null;
  locked(workspace: string): boolean;
  moved(workspace: string): boolean;
  lockAllowsStation(workspace: string, station: string): boolean;
  lockMembers(workspace: string): Map<string, Role> | null;
  lockStations(workspace: string): Set<string> | null;
  lockRequestCount(workspace: string, sub: string, role: Role): number;
  lockTurnedOff(workspace: string, genesis: string, after: number): unknown[];
  lockAfter(workspace: string, after: number): unknown[];
  movedReturn(workspace: string, genesis: string): { from: string; body: unknown; log?: unknown[] } | null;
  appendLockInternal(workspace: string, raw: unknown): Promise<LockHead | null>;
  stationSeesSub(station: string, sub: string, workspace?: string): boolean;
  resetDevicesSeen(of?: { workspace: string } | { sub: string }): void;
  resetRelays(): void;
  resetLocks(): void;
  flushDevices(force?: boolean): void;
  scheduleExpiry(at: number): Promise<void>;
}

// A workspace's connected compute provider (L4ES, the only one) and the stations Monoid runs there for it.
//
// The binding (`workspace_l4es`) is what an owner or admin granted Monoid by OAuth 2.0 on L4ES (src/l4es.ts): the
// L4ES workspace and an access token scoped to it (`wake sandboxes images`), kept sealed (src/sealed.ts). A managed
// station is one record (`managed_stations`: the workspace's station, its provider, the provider's id for it), which
// creating, deleting and waking it all read: made before the provider is asked (its enrollment minted with it), the
// provider's sandbox id noted once the provider answers, its station once the machine enrolls with that enrollment;
// `failed` when a create went wrong after the provider was asked and what it may have made could not be deleted, or
// when what it made ended before the machine enrolled (`starting`, `managedUnstarted`), kept for its managers to
// delete again.
import { isAdmin } from "../admin";
import { clock, digest, nowSeconds } from "../auth";
import type { Env } from "../env";
import type { ManagedStationView, WorkspaceL4es } from "../types";
import { isCloudStationsExpired } from "./caps";
import type { DirectoryDb, DirectoryHost } from "./db";
import { DirectoryError, ENROLLMENT_TTL_SEC, MANAGERS, fail, type Row } from "./types";

/** What starts a sealed token as kept here (its version: a token written before sealing has none, `sealLegacy`). */
export const SEALED = "sealed1:";

export const L4ES_SUMMARY_COLUMNS = "l4es_url AS url, l4es_org_id AS org_id, l4es_org_name AS org_name, token_prefix, updated_at";

/** How long an authorization begun at L4ES may take to come back (RFC 6749 §10.12's state, RFC 7636's verifier). */
export const L4ES_GRANT_TTL_SEC = 10 * 60;
/** Grace period before cron reconciles an in-flight cancelled platform create, covering the upstream create window. */
export const PLATFORM_CLEANUP_GRACE_SEC = 90;
/** Backoff before cron retries a failed platform cleanup deletion so failing rows cannot starve newer ones. */
const PLATFORM_CLEANUP_BACKOFF_SEC = 60;

/** The sizes a managed station is made in: L4ES's default, or its operator's `large` preset (`SBX_SANDBOX_SIZES`). */
export const MANAGED_SIZES = ["standard", "large"] as const;
export type ManagedSize = (typeof MANAGED_SIZES)[number];

/** The systems a managed station runs: Monoid's own Linux image, or L4ES's macOS one (src/l4es.ts). */
export const MANAGED_SYSTEMS = ["linux", "macos"] as const;
export type ManagedSystem = (typeof MANAGED_SYSTEMS)[number];

/** Which L4ES pool hosts a managed station: workspace OAuth binding or platform-managed pool. */
export const MANAGED_POOLS = ["platform", "workspace"] as const;
export type ManagedPool = (typeof MANAGED_POOLS)[number];

/** Whether a managed station sleeps when idle (`auto`) or stays running 24x7 (`always_on`). */
export const MANAGED_SLEEP_MODES = ["auto", "always_on"] as const;
export type ManagedSleepMode = (typeof MANAGED_SLEEP_MODES)[number];

export const needsPlatformCleanup = (row: Row) =>
  row.pool === "platform" && row.station === null && row.external_id === null && (!row.failed || row.failed_code === null);

/** What a caller of the provider needs of a binding: where it is, its workspace, the token. */
export type L4esAccess = { url: string; org_id: number; token: string };

/** Parses `L4ES_PLATFORM_JSON` strictly; returns null when unset or invalid (fail-closed dark launch). */
export function parsePlatformL4es(env: Pick<Env, "L4ES_PLATFORM_JSON">): L4esAccess | null {
  const raw = env.L4ES_PLATFORM_JSON?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const data = parsed as { url?: unknown; org_id?: unknown; token?: unknown };
  const rawUrl = data.url;
  if (typeof rawUrl !== "string" || !rawUrl || /\s/.test(rawUrl) || rawUrl.includes("?") || rawUrl.includes("#") || rawUrl.includes(";") || !/^https:\/\/[^/]+\/*$/.test(rawUrl) || /:\/*$/.test(rawUrl)) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash || !/^\/+$/.test(url.pathname)) return null;
  if (url.port !== "") {
    const port = Number(url.port);
    if (!/^\d+$/.test(url.port) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const cleanUrl = rawUrl.replace(/\/+$/, "");
  const orgId = data.org_id;
  if (typeof orgId !== "number" || !Number.isSafeInteger(orgId) || orgId <= 0) return null;
  const token = data.token;
  if (typeof token !== "string" || token.length === 0 || /\s/.test(token)) return null;
  return { url: cleanUrl, org_id: orgId, token };
}

/** Refreshes sibling personal workspaces sharing the same creator's account-level cloud station quota. */
export function notifyCloudQuotaSiblings(db: DirectoryDb, host: DirectoryHost, workspace: string, createdBy: string | null): void {
  if (!createdBy) return;
  for (const r of db.rows("SELECT id FROM workspaces WHERE created_by = ? AND cloud_stations IS NULL AND id != ?", createdBy, workspace)) {
    host.changed(r.id as string, false, [], null, "none");
  }
}

/** Counts platform cloud stations consuming the quota (including `failed = 1` rows). */
export function platformCloudStationUsed(db: DirectoryDb, workspace: string, createdBy: string | null, explicitWorkspaceLimit: boolean): number {
  if (explicitWorkspaceLimit) {
    return db.one("SELECT COUNT(*) AS n FROM managed_stations WHERE workspace = ? AND pool = 'platform'", workspace)!.n as number;
  }
  if (!createdBy) return 0;
  return db.one(
    `SELECT COUNT(*) AS n FROM managed_stations m
     JOIN workspaces w ON w.id = m.workspace
     WHERE m.pool = 'platform' AND w.created_by = ? AND w.cloud_stations IS NULL`,
    createdBy,
  )!.n as number;
}

/**
 * Single source of truth for whether a platform-managed cloud station may connect to or be woken by Monoid Hub:
 * requires a sole full workspace membership (no mixed-member, multi-workspace, rig, or one-way stations),
 * an explicit workspace-level `cloud_stations > 0` grant (never personal Pro/Team account quota),
 * explicit `platform_hub_opt_in = 1`, Hub enabled for the workspace (`hubEnabledForWorkspace`),
 * unexpired `cloud_stations_expires_at`, and not queued for expiry/cancellation cleanup.
 */
export function canPlatformStationUseHub(
  db: DirectoryDb,
  workspace: string,
  station: string,
  now = nowSeconds(),
  hubEnabledForWorkspace?: (workspace: string, hubEnabled: unknown) => boolean,
): boolean {
  const managed = db.one(
    "SELECT id FROM managed_stations WHERE workspace = ? AND station = ? AND pool = 'platform' LIMIT 1",
    workspace,
    station,
  );
  if (!managed) return false;
  if (db.one("SELECT 1 AS x FROM platform_l4es_cleanup WHERE id = ? LIMIT 1", managed.id as string)) return false;
  const memberships = db.rows(
    `SELECT workspace, rig${db.enterprise.hasOrgSchema ? ", access" : ""} FROM station_members WHERE station = ?`,
    station,
  );
  if (memberships.length !== 1) return false;
  const only = memberships[0]!;
  if (only.workspace !== workspace || only.rig !== null || only.access === "oneway") return false;
  const ws = db.one(
    "SELECT cloud_stations, hub_enabled, platform_hub_opt_in, cloud_stations_expires_at FROM workspaces WHERE id = ?",
    workspace,
  );
  if (!ws || typeof ws.cloud_stations !== "number" || ws.cloud_stations <= 0 || ws.platform_hub_opt_in !== 1) return false;
  if (hubEnabledForWorkspace ? !hubEnabledForWorkspace(workspace, ws.hub_enabled) : ws.hub_enabled !== 1) return false;
  return !isCloudStationsExpired(ws, now);
}

/** Why a managed station never joined (types.ts `ManagedStationView.failed_code`). */
export type Unstarted = NonNullable<ManagedStationView["failed_code"]>;

/** A managed station still starting, as the worker settles it: `l4es` is populated for workspace pool, null for platform pool (resolved by API Worker). */
export type StartingStation = { workspace: string; managed: string; made: boolean; late: boolean; pool: ManagedPool; l4es: L4esAccess | null };

/** Seals and unseals the binding's token (src/sealed.ts, under the Directory's env). */
export type L4esSealer = { seal(token: string): Promise<string>; unseal(sealed: string): Promise<string | null> };

export function workspaceL4es(row: Row | null | undefined): WorkspaceL4es | null {
  return row ? {
    url: row.url as string,
    org_id: row.org_id as number,
    org_name: row.org_name as string,
    token_prefix: row.token_prefix as string,
    updated_at: row.updated_at as number,
  } : null;
}

export function readWorkspaceL4es(db: DirectoryDb, workspace: string): WorkspaceL4es | null {
  return workspaceL4es(db.one(`SELECT ${L4ES_SUMMARY_COLUMNS} FROM workspace_l4es WHERE workspace = ?`, workspace));
}

/**
 * Whether a workspace may use L4ES compute: explicitly allowlisted, an org workspace, an admin-provisioned enterprise
 * workspace (`max_members` + `max_stations`), created by a platform admin, already bound to L4ES, or already holding
 * a managed station (existing bindings/stations stay accessible after allowlist removal). Non-BYOD orgs remain
 * blocked by `checkByod`.
 */
export function isWorkspaceL4esAllowed(db: DirectoryDb, workspace: string): boolean {
  const hasOrg = db.enterprise.hasOrgSchema;
  const row = db.one(
    `SELECT w.l4es_enabled, ${hasOrg ? "w.org" : "NULL AS org"}, w.max_members, w.max_stations, u.sub, u.email,
       EXISTS (SELECT 1 FROM workspace_l4es WHERE workspace = w.id) AS has_l4es,
       EXISTS (SELECT 1 FROM managed_stations WHERE workspace = w.id AND COALESCE(pool, 'workspace') != 'platform') AS has_managed
     FROM workspaces w
     LEFT JOIN users u ON u.sub = w.created_by
     WHERE w.id = ?`,
    workspace,
  );
  if (!row) return false;
  return (
    row.l4es_enabled === 1 ||
    (hasOrg && row.org !== null) ||
    (row.max_members !== null && row.max_stations !== null) ||
    (row.sub !== null && isAdmin(db.env, row.email as string, row.sub as string)) ||
    Boolean(row.has_l4es) ||
    Boolean(row.has_managed)
  );
}

/**
 * Disconnecting, deleting a workspace or an account is refused `l4es_in_use` while the workspace has serverless
 * stations: each is deleted first, at L4ES, or from Monoid alone where L4ES cannot be reached for it (its own delete's
 * `force`). Only the operator's delete passes `force` here, dropping the records and their enrollments with it.
 */
export function managedGuard(db: DirectoryDb, workspace: string, force: boolean, excludePlatform = false): void {
  if (!excludePlatform && db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ? AND pool = 'platform' LIMIT 1", workspace)) {
    fail(409, "l4es_in_use");
  }
  const where = excludePlatform ? "workspace = ? AND COALESCE(pool, 'workspace') != 'platform'" : "workspace = ?";
  if (!db.one(`SELECT 1 AS x FROM managed_stations WHERE ${where}`, workspace)) return;
  if (!force) fail(409, "l4es_in_use");
  for (const r of db.rows(`SELECT enrollment FROM managed_stations WHERE ${where} AND enrollment IS NOT NULL`, workspace)) db.run("DELETE FROM enrollments WHERE token_hash = ?", r.enrollment);
  db.run(`DELETE FROM managed_stations WHERE ${where}`, workspace);
}

/** The workspace's managed stations, as every member's view lists them (the provider's ids and tokens never). */
export function managedViews(db: DirectoryDb, workspace: string): ManagedStationView[] {
  return db.rows("SELECT id, provider, name, size, system, pool, sleep_mode, station, failed, failed_code, failed_why, created_at FROM managed_stations WHERE workspace = ? ORDER BY created_at, id", workspace)
    .map((r) => {
      const isPlatform = r.pool === "platform";
      const sleepMode: ManagedSleepMode = r.sleep_mode === "always_on" ? "always_on" : "auto";
      return {
        id: r.id as string,
        provider: r.provider as "l4es",
        name: r.name as string,
        size: r.size as ManagedSize,
        ...(r.system === "macos" ? { system: "macos" as const } : {}),
        ...(isPlatform ? { pool: "platform" as const } : {}),
        ...(isPlatform || sleepMode === "always_on" ? { sleep_mode: sleepMode } : {}),
        ...(r.station ? { station: r.station as string } : {}),
        ...(r.failed ? { failed: true as const, ...(r.failed_code ? { failed_code: r.failed_code as Unstarted } : {}), ...(r.failed_why ? { failed_why: r.failed_why as string } : {}) } : {}),
        created_at: r.created_at as number,
      };
    });
}

const WAKE_COOLDOWN_MS = 3_000;
const HEX_STATION = /^[0-9a-f]{64}$/;

/** The provider and its stations, each change told to the workspace's members as a change of its view. */
export class DirectoryCompute {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #removeStation: (sub: string, workspace: string, station: string) => Promise<void>;
  #sealer: L4esSealer;
  #wakeAt = new Map<string, number>();

  constructor(db: DirectoryDb, host: DirectoryHost, removeStation: (sub: string, workspace: string, station: string) => Promise<void>, sealer: L4esSealer) {
    this.#db = db;
    this.#host = host;
    this.#removeStation = removeStation;
    this.#sealer = sealer;
  }

  l4es(sub: string, workspace: string) {
    this.#db.role(sub, workspace, MANAGERS);
    return { l4es: readWorkspaceL4es(this.#db, workspace) };
  }

  /** An authorization begun by a manager (`state` and PKCE `verifier` kept until it comes back, once). */
  beginGrant(sub: string, workspace: string, url: string, state: string, verifier: string): void {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkByod(workspace);
    if (!isWorkspaceL4esAllowed(this.#db, workspace)) fail(403, "l4es_not_enabled");
    this.#db.run("DELETE FROM l4es_grants WHERE expires_at <= ?", nowSeconds());
    this.#db.run("INSERT INTO l4es_grants (state, workspace, sub, url, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      state, workspace, sub, url, verifier, nowSeconds() + L4ES_GRANT_TTL_SEC);
  }

  /** The workspace an authorization `state` names, for L4ES's way back to say where it goes; null when unknown or too old. */
  grantWorkspace(state: string): string | null {
    const row = this.#db.one("SELECT workspace FROM l4es_grants WHERE state = ? AND expires_at > ?", state, nowSeconds());
    return row ? (row.workspace as string) : null;
  }

  /**
   * The authorization `state` names, taken (used once) by the one who began it, for that workspace, asking with their
   * own credentials (RFC 9700 §4.7: a code finishes only in the session that began it): anyone else is refused and
   * leaves it as it was. Fails `l4es_expired` when unknown or too old.
   */
  takeGrant(sub: string, workspace: string, state: string): { url: string; verifier: string } {
    const row = this.#db.one("SELECT workspace, sub, url, verifier FROM l4es_grants WHERE state = ? AND expires_at > ?", state, nowSeconds());
    if (!row) fail(409, "l4es_expired");
    if (row!.sub !== sub || row!.workspace !== workspace) fail(403, "forbidden");
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkByod(workspace);
    if (!isWorkspaceL4esAllowed(this.#db, workspace)) fail(403, "l4es_not_enabled");
    this.#db.run("DELETE FROM l4es_grants WHERE state = ? OR expires_at <= ?", state, nowSeconds());
    return { url: row!.url as string, verifier: row!.verifier as string };
  }

  /**
   * The token L4ES granted, kept as the workspace's binding (one who began the authorization manages it still). The
   * stations made in one L4ES workspace live there: connecting another while any is kept is refused.
   *
   * When `options?.structured` is true (new Worker opt-in), confirmed pre-commit failures return
   * `{ saved: false, error, status, internal? }` instead of throwing so the caller knows it may safely revoke the
   * unstored token without revoking a committed binding on post-commit notification or RPC reply failures; unexpected
   * pre-commit errors (such as seal or SQLite aborts) are logged server-side and returned with a generic
   * `"internal_error"` / 500 without exposing raw error text. Legacy 3-argument callers keep the original throwing
   * behavior and `{ l4es }` shape.
   */
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
  ): Promise<{ l4es: WorkspaceL4es }>;
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
    options: { structured: true },
  ): Promise<{ saved: true; l4es: WorkspaceL4es } | { saved: false; error: string; status: number; internal?: true }>;
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
    options?: { structured?: boolean },
  ): Promise<{ l4es: WorkspaceL4es } | { saved: true; l4es: WorkspaceL4es } | { saved: false; error: string; status: number; internal?: true }>;
  async connect(
    sub: string,
    workspace: string,
    granted: { url: string; org_id: number; org_name: string; token: string },
    options?: { structured?: boolean },
  ): Promise<{ l4es: WorkspaceL4es } | { saved: true; l4es: WorkspaceL4es } | { saved: false; error: string; status: number; internal?: true }> {
    const structured = options?.structured === true;
    let summary: WorkspaceL4es;
    try {
      this.#db.role(sub, workspace, MANAGERS);
      this.#db.enterprise.checkByod(workspace);
      if (!isWorkspaceL4esAllowed(this.#db, workspace)) fail(403, "l4es_not_enabled");
      const sealed = await this.#sealer.seal(granted.token);
      // (asked again after the await)
      this.#db.role(sub, workspace, MANAGERS);
      this.#db.enterprise.checkByod(workspace);
      if (!isWorkspaceL4esAllowed(this.#db, workspace)) fail(403, "l4es_not_enabled");
      const was = this.#db.one("SELECT l4es_url, l4es_org_id FROM workspace_l4es WHERE workspace = ?", workspace);
      const elsewhere = !was || was.l4es_url !== granted.url || was.l4es_org_id !== granted.org_id;
      if (elsewhere && this.#db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ? AND COALESCE(pool, 'workspace') != 'platform'", workspace)) fail(409, "l4es_in_use");
      const { token, ...organization } = granted;
      summary = { ...organization, token_prefix: token.slice(0, Math.min(12, token.length - 1)), updated_at: nowSeconds() };
      this.#db.run(`INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace) DO UPDATE SET l4es_url = excluded.l4es_url, l4es_org_id = excluded.l4es_org_id,
        l4es_org_name = excluded.l4es_org_name, token_prefix = excluded.token_prefix, token = excluded.token,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        workspace, summary.url, summary.org_id, summary.org_name, summary.token_prefix, sealed, summary.updated_at, sub);
    } catch (error) {
      if (structured) {
        if (error instanceof DirectoryError) {
          return { saved: false, error: error.code, status: error.status };
        }
        console.error("l4es.connect: pre-commit failure", error);
        return { saved: false, error: "internal_error", status: 500, internal: true };
      }
      throw error;
    }
    this.#host.changed(workspace, false, [], null, "none");
    return structured ? { saved: true, l4es: summary } : { l4es: summary };
  }

  /** The binding dropped, its token retired (l4es_retired's trigger) for the worker to give back to L4ES. */
  disconnect(sub: string, workspace: string): { l4es: null } {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    managedGuard(this.#db, workspace, false, true);
    this.#db.run("DELETE FROM workspace_l4es WHERE workspace = ?", workspace);
    this.#host.changed(workspace, false, [], null, "none");
    return { l4es: null };
  }

  /**
   * A managed station begun: either on the platform L4ES pool (no OAuth binding, no Hub, no BYO station cap) or on the
   * workspace's bound L4ES account (Hub enabled for wakes, consumes BYO station cap).
   */
  async createManaged(
    sub: string,
    workspace: string,
    size: ManagedSize | undefined,
    system: ManagedSystem = "linux",
    options?: { pool?: ManagedPool; sleep_mode?: ManagedSleepMode },
  ): Promise<{ managed: ManagedStationView; token: string; pool: ManagedPool; l4es: L4esAccess | null }> {
    this.#db.role(sub, workspace, MANAGERS);
    const sleepMode: ManagedSleepMode = options?.sleep_mode ?? "auto";
    const resolvedPool: ManagedPool = options?.pool ?? (
      this.#db.one("SELECT 1 AS x FROM workspace_l4es WHERE workspace = ?", workspace)
        ? "workspace"
        : parsePlatformL4es(this.#db.env) !== null && this.#host.workspaceCaps(workspace).cloud_stations > 0
          ? "platform"
          : "workspace"
    );
    if (resolvedPool === "platform") return this.#createPlatformManaged(sub, workspace, size, system, sleepMode);
    return this.#createWorkspaceManaged(sub, workspace, size ?? "standard", system, sleepMode);
  }

  #checkPlatformCreate(sub: string, workspace: string, requestedSize: ManagedSize | undefined, system: ManagedSystem): { size: ManagedSize } {
    this.#db.role(sub, workspace, MANAGERS);
    const w = this.#db.one("SELECT created_by, cloud_stations, cloud_station_size FROM workspaces WHERE id = ?", workspace) ?? fail(404, "workspace_not_found");
    if (typeof w.cloud_stations === "number" && w.cloud_stations > 0) this.#db.enterprise.checkWorkspaceWritable(workspace);
    else this.#db.enterprise.checkByod(workspace);
    if (!parsePlatformL4es(this.#db.env)) fail(503, "l4es_platform_not_configured");
    if (system !== "linux") fail(403, "cloud_station_system_not_allowed");
    const caps = this.#host.workspaceCaps(workspace);
    const explicit = typeof w.cloud_stations === "number";
    const used = platformCloudStationUsed(this.#db, workspace, (w.created_by as string | null) ?? null, explicit);
    if (used >= caps.cloud_stations) fail(429, "too_many_cloud_stations");
    const resolvedSize: ManagedSize = requestedSize ?? (caps.cloud_station_size ?? "standard");
    if (resolvedSize === "large" && caps.cloud_station_size !== "large") fail(403, "cloud_station_size_not_allowed");
    return { size: resolvedSize };
  }

  async #createPlatformManaged(
    sub: string,
    workspace: string,
    requestedSize: ManagedSize | undefined,
    system: ManagedSystem,
    sleepMode: ManagedSleepMode,
  ): Promise<{ managed: ManagedStationView; token: string; pool: "platform"; l4es: null }> {
    const initial = this.#checkPlatformCreate(sub, workspace, requestedSize, system);
    const id = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => b.toString(16).padStart(2, "0")).join("");
    const name = `Serverless ${id.slice(0, 4)}`;
    const { token } = await this.#host.enrollment(sub, workspace, name, false, false, true);
    const hash = await digest(token);
    let created_at!: number;
    let finalSize: ManagedSize = initial.size;
    try {
      // Re-verify role, writability, platform config, size, and quota synchronously after awaits to prevent TOCTOU over-allocation.
      finalSize = this.#checkPlatformCreate(sub, workspace, requestedSize, system).size;
      created_at = nowSeconds();
      this.#db.run(
        "INSERT INTO managed_stations (id, workspace, provider, name, size, system, pool, sleep_mode, enrollment, created_by, created_at) VALUES (?, ?, 'l4es', ?, ?, NULL, 'platform', ?, ?, ?, ?)",
        id, workspace, name, finalSize, sleepMode, hash, sub, created_at,
      );
    } catch (error) {
      this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", hash);
      throw error;
    }
    this.#host.changed(workspace, false, [], null, "none");
    const w = this.#db.one("SELECT created_by, cloud_stations FROM workspaces WHERE id = ?", workspace);
    if (w && w.cloud_stations === null) notifyCloudQuotaSiblings(this.#db, this.#host, workspace, (w.created_by as string | null) ?? null);
    return {
      managed: { id, provider: "l4es", name, size: finalSize, pool: "platform", sleep_mode: sleepMode, created_at },
      token,
      pool: "platform",
      l4es: null,
    };
  }

  async #createWorkspaceManaged(
    sub: string,
    workspace: string,
    size: ManagedSize,
    system: ManagedSystem,
    sleepMode: ManagedSleepMode,
  ): Promise<{ managed: ManagedStationView; token: string; pool: "workspace"; l4es: L4esAccess }> {
    this.#db.enterprise.checkByod(workspace);
    if (!isWorkspaceL4esAllowed(this.#db, workspace)) fail(403, "l4es_not_enabled");
    let { access: l4es, sealed } = await this.#usableSealed(workspace);
    if (!this.#host.hubUrlFor(1)) fail(404, "hub_not_configured");
    const id = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => b.toString(16).padStart(2, "0")).join("");
    const name = `Serverless ${id.slice(0, 4)}`;
    const { token } = await this.#host.enrollment(sub, workspace, name);
    const hash = await digest(token);
    const macos = system === "macos";
    let created_at!: number;
    try {
      // Refresh if the binding rotated during the awaits, then re-check every precondition synchronously before inserting.
      for (;;) {
        const cur = this.#db.one("SELECT l4es_url, l4es_org_id, token FROM workspace_l4es WHERE workspace = ?", workspace);
        if (!cur) return fail(409, "l4es_not_connected");
        if (cur.l4es_url === l4es.url && cur.l4es_org_id === l4es.org_id && cur.token === sealed) break;
        ({ access: l4es, sealed } = await this.#usableSealed(workspace));
      }
      // (asked again after the awaits: what was checked may have changed while they ran)
      this.#db.role(sub, workspace, MANAGERS);
      this.#db.enterprise.checkByod(workspace);
      if (!isWorkspaceL4esAllowed(this.#db, workspace)) fail(403, "l4es_not_enabled");
      if (!this.#host.hubUrlFor(1)) fail(404, "hub_not_configured");
      created_at = nowSeconds();
      this.#db.run(
        "INSERT INTO managed_stations (id, workspace, provider, name, size, system, sleep_mode, enrollment, created_by, created_at) VALUES (?, ?, 'l4es', ?, ?, ?, ?, ?, ?, ?)",
        id, workspace, name, size, macos ? "macos" : null, sleepMode === "always_on" ? "always_on" : null, hash, sub, created_at,
      );
    } catch (error) {
      this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", hash);
      throw error;
    }
    if (!this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled) this.#host.enableHub(workspace);
    this.#host.changed(workspace, false, [], null, "none");
    return {
      managed: { id, provider: "l4es", name, size, ...(macos ? { system: "macos" as const } : {}), ...(sleepMode === "always_on" ? { sleep_mode: "always_on" as const } : {}), created_at },
      token,
      pool: "workspace",
      l4es,
    };
  }

  /** The provider made it: its sandbox id noted. Returns false if cancelled or deleted meanwhile. */
  managedMade(workspace: string, id: string, externalId: number): boolean {
    let saved = false;
    let removedPlatform = false;
    let hadHub = false;
    const wsHub = this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled ?? null;
    this.#db.ctx.storage.transactionSync(() => {
      const now = nowSeconds();
      const row = this.#db.one("SELECT enrollment, pool, station FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
      const cleanupRow = this.#db.one("SELECT reason FROM platform_l4es_cleanup WHERE id = ?", id);
      const cancelling = Boolean(cleanupRow);
      const userCancelling = cancelling && cleanupRow!.reason !== "expired";
      const expired = row?.pool === "platform" && Boolean(this.#db.one(
        "SELECT 1 AS x FROM workspaces WHERE id = ? AND cloud_stations_expires_at IS NOT NULL AND cloud_stations_expires_at <= ?",
        workspace,
        now,
      ));
      if (!row || cancelling || expired) {
        if (row && row.station === null) {
          hadHub = Boolean(this.#host.hubUrlForWorkspace(workspace, wsHub));
          if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
          if (userCancelling) {
            this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ? AND station IS NULL", workspace, id);
            removedPlatform = row.pool === "platform";
          } else {
            // Expired unenrolled station keeps its local placeholder row until platformCleanupDone confirms L4ES deletion.
            this.#db.run("UPDATE managed_stations SET enrollment = NULL WHERE workspace = ? AND id = ? AND station IS NULL", workspace, id);
          }
        }
        if (cancelling) {
          this.#db.run("UPDATE platform_l4es_cleanup SET at = ?, claimed_at = COALESCE(claimed_at, ?) WHERE id = ?", now, now, id);
        } else if (expired) {
          this.#db.run(
            `INSERT INTO platform_l4es_cleanup (id, at, reason, claimed_at) VALUES (?, ?, 'expired', ?)
             ON CONFLICT(id) DO UPDATE SET at = excluded.at, claimed_at = COALESCE(platform_l4es_cleanup.claimed_at, excluded.claimed_at)`,
            id,
            now,
            now,
          );
        }
        return;
      }
      this.#db.run("UPDATE managed_stations SET external_id = ? WHERE workspace = ? AND id = ?", String(externalId), workspace, id);
      saved = true;
    });
    if (!saved && hadHub && !this.#host.hubUrlForWorkspace(workspace, wsHub)) this.#host.hubChanged(workspace);
    if (!saved && removedPlatform) {
      this.#host.changed(workspace, false, [], null, "none");
      const w = this.#db.one("SELECT created_by, cloud_stations FROM workspaces WHERE id = ?", workspace);
      if (w && w.cloud_stations === null) notifyCloudQuotaSiblings(this.#db, this.#host, workspace, (w.created_by as string | null) ?? null);
    }
    return saved;
  }

  /**
   * The create went wrong: its enrollment goes. Nothing left at the provider (never asked, or what it may have made
   * deleted), the record goes too, as if never begun; else it stays `failed`, for its managers to delete again.
   * Joined or already failed meanwhile, nothing changes.
   */
  managedFailed(workspace: string, id: string, leftAtProvider: boolean): void {
    const row = this.#db.one("SELECT enrollment, pool FROM managed_stations WHERE workspace = ? AND id = ? AND station IS NULL AND failed IS NULL", workspace, id);
    if (!leftAtProvider) {
      const wsHub = row ? (this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled ?? null) : null;
      const hadHub = Boolean(row) && Boolean(this.#host.hubUrlForWorkspace(workspace, wsHub));
      this.#db.ctx.storage.transactionSync(() => {
        if (row) {
          if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
          this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ? AND station IS NULL", workspace, id);
        }
        this.#db.run("DELETE FROM platform_l4es_cleanup WHERE id = ?", id);
      });
      if (!row) return;
      if (hadHub && !this.#host.hubUrlForWorkspace(workspace, wsHub)) this.#host.hubChanged(workspace);
      this.#host.changed(workspace, false, [], null, "none");
      if (row.pool === "platform") {
        const w = this.#db.one("SELECT created_by, cloud_stations FROM workspaces WHERE id = ?", workspace);
        if (w && w.cloud_stations === null) notifyCloudQuotaSiblings(this.#db, this.#host, workspace, (w.created_by as string | null) ?? null);
      }
      return;
    }
    const cleanupRow = this.#db.one("SELECT reason FROM platform_l4es_cleanup WHERE id = ?", id);
    const cancelling = Boolean(cleanupRow);
    const userCancelling = cancelling && cleanupRow!.reason !== "expired";
    const expired = row?.pool === "platform" && Boolean(this.#db.one(
      "SELECT 1 AS x FROM workspaces WHERE id = ? AND cloud_stations_expires_at IS NOT NULL AND cloud_stations_expires_at <= ?",
      workspace,
      nowSeconds(),
    ));
    if (cancelling || expired) {
      const wsHub = row ? (this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled ?? null) : null;
      const hadHub = Boolean(row) && Boolean(this.#host.hubUrlForWorkspace(workspace, wsHub));
      this.#db.ctx.storage.transactionSync(() => {
        if (row) {
          if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
          if (userCancelling) {
            this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ? AND station IS NULL", workspace, id);
          } else {
            // Expired unenrolled station keeps its local placeholder row until platformCleanupDone confirms L4ES deletion.
            this.#db.run("UPDATE managed_stations SET enrollment = NULL WHERE workspace = ? AND id = ? AND station IS NULL", workspace, id);
          }
        }
        // Keep the existing grace window (uncertain 5xx/timeout may land upstream shortly after).
        this.#db.run(
          "INSERT OR IGNORE INTO platform_l4es_cleanup (id, at, reason) VALUES (?, ?, ?)",
          id,
          nowSeconds() + PLATFORM_CLEANUP_GRACE_SEC,
          userCancelling ? null : "expired",
        );
      });
      if (!row) return;
      if (hadHub && !this.#host.hubUrlForWorkspace(workspace, wsHub)) this.#host.hubChanged(workspace);
      this.#host.changed(workspace, false, [], null, "none");
      if (row.pool === "platform") {
        const w = this.#db.one("SELECT created_by, cloud_stations FROM workspaces WHERE id = ?", workspace);
        if (w && w.cloud_stations === null) notifyCloudQuotaSiblings(this.#db, this.#host, workspace, (w.created_by as string | null) ?? null);
      }
      return;
    }
    if (!row) return;
    this.#db.ctx.storage.transactionSync(() => {
      if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
      this.#db.run("UPDATE managed_stations SET failed = 1, enrollment = NULL WHERE workspace = ? AND id = ?", workspace, id);
    });
    this.#host.changed(workspace, false, [], null, "none");
  }

  /**
   * At most `limit` managed stations still starting (made at the provider, or begun so long ago that no answer is coming
   * any more; not joined, not failed), the one read longest ago first, each noted as read now: what the worker asks the
   * provider of each (l4es.ts `settleStarting`). `late`: its enrollment has run out, so it can never join.
   */
  async starting(limit: number): Promise<StartingStation[]> {
    const now = nowSeconds();
    const rows = this.#db.rows(`SELECT id, workspace, pool, external_id, created_at FROM managed_stations
      WHERE station IS NULL AND failed IS NULL AND provider = 'l4es' AND (external_id IS NOT NULL OR created_at <= ?)
      ORDER BY read_at, created_at LIMIT ?`, now - ENROLLMENT_TTL_SEC, limit);
    for (const r of rows) this.#db.run("UPDATE managed_stations SET read_at = ? WHERE id = ?", now, r.id);
    const out: StartingStation[] = [];
    for (const r of rows) {
      const pool: ManagedPool = r.pool === "platform" ? "platform" : "workspace";
      const access = pool === "platform" ? null : await this.#access(r.workspace as string);
      out.push({
        workspace: r.workspace as string,
        managed: r.id as string,
        made: r.external_id !== null,
        late: (r.created_at as number) <= now - ENROLLMENT_TTL_SEC,
        pool,
        l4es: access?.token ? { ...access, token: access.token } : null,
      });
    }
    return out;
  }

  /** Its sandbox ended, or its enrollment ran out, before it joined: `failed`, with which and L4ES's line of it; whether it is now. Joined meanwhile, it is not. */
  managedUnstarted(workspace: string, id: string, code: Unstarted, why: string | null): boolean {
    const row = this.#db.one("SELECT enrollment FROM managed_stations WHERE workspace = ? AND id = ? AND station IS NULL AND failed IS NULL", workspace, id);
    if (!row) return false;
    if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
    this.#db.run("UPDATE managed_stations SET failed = 1, failed_code = ?, failed_why = ?, enrollment = NULL WHERE workspace = ? AND id = ?", code, why, workspace, id);
    this.#host.changed(workspace, false, [], null, "none");
    return true;
  }

  #markPlatformCancelling(workspace: string, id: string, row: Row): void {
    if (!needsPlatformCleanup(row)) return;
    this.#db.ctx.storage.transactionSync(() => {
      if (row.enrollment) {
        this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
        this.#db.run("UPDATE managed_stations SET enrollment = NULL WHERE workspace = ? AND id = ?", workspace, id);
      }
      this.#db.run("INSERT OR IGNORE INTO platform_l4es_cleanup (id, at) VALUES (?, ?)", id, nowSeconds() + PLATFORM_CLEANUP_GRACE_SEC);
    });
  }

  /** What deleting a managed station asks of its provider: its pool and, for workspace pool, the binding's token. */
  async deleting(sub: string, workspace: string, id: string): Promise<{ pool: ManagedPool; l4es: L4esAccess | null }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const row = this.#db.one("SELECT pool, station, external_id, failed, failed_code, enrollment FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    if (!row) fail(404, "managed_not_found");
    if (row!.pool === "platform") {
      if (!parsePlatformL4es(this.#db.env)) fail(503, "l4es_platform_not_configured");
      this.#markPlatformCancelling(workspace, id, row!);
      return { pool: "platform", l4es: null };
    }
    const l4es = await this.#usable(workspace);
    // (asked again after the await: role, writability, or the station record may have changed while unsealing)
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const again = this.#db.one("SELECT pool, station, external_id, failed, failed_code, enrollment FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    if (!again) fail(404, "managed_not_found");
    if (again!.pool === "platform") {
      if (!parsePlatformL4es(this.#db.env)) fail(503, "l4es_platform_not_configured");
      this.#markPlatformCancelling(workspace, id, again!);
      return { pool: "platform", l4es: null };
    }
    return { pool: "workspace", l4es };
  }

  /** Its sandbox and volume gone at the provider: the station leaves the workspace, its enrollment and record go. */
  async deleted(sub: string, workspace: string, id: string, force = false): Promise<{ ok: true }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    const row = this.#db.one("SELECT enrollment, station, external_id, pool, failed, failed_code FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    if (!row) return { ok: true };
    if (force && row.pool === "platform") fail(409, "platform_force_delete_forbidden");
    const stillMember = row.station !== null
      && Boolean(this.#db.one("SELECT 1 AS x FROM station_members WHERE workspace = ? AND station = ?", workspace, row.station));
    const hadHub = Boolean(this.#host.hubUrlForWorkspace(workspace, this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled ?? null));
    const inFlightPlatform = needsPlatformCleanup(row);
    this.#db.ctx.storage.transactionSync(() => {
      if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
      this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
      if (inFlightPlatform) this.#db.run("INSERT OR IGNORE INTO platform_l4es_cleanup (id, at) VALUES (?, ?)", id, nowSeconds() + PLATFORM_CLEANUP_GRACE_SEC);
    });
    if (stillMember) await this.#removeStation(sub, workspace, row.station as string);
    else this.#host.changed(workspace, false, [], null, "none");
    if (hadHub && !this.#host.hubUrlForWorkspace(workspace, this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled ?? null)) {
      this.#host.hubChanged(workspace);
    }
    if (row.pool === "platform") {
      const w = this.#db.one("SELECT created_by, cloud_stations FROM workspaces WHERE id = ?", workspace);
      if (w && w.cloud_stations === null) notifyCloudQuotaSiblings(this.#db, this.#host, workspace, (w.created_by as string | null) ?? null);
    }
    return { ok: true };
  }

  /** Earliest timed platform cloud station expiration (seconds) for alarm arming, or `now` if expired rows await queueing/notification. */
  earliestCloudExpiry(now = nowSeconds()): number | null {
    const overdueStation = this.#db.one(
      `SELECT 1 AS x FROM managed_stations m
       JOIN workspaces w ON w.id = m.workspace
       LEFT JOIN platform_l4es_cleanup c ON c.id = m.id
       WHERE m.pool = 'platform' AND w.cloud_stations_expires_at IS NOT NULL AND w.cloud_stations_expires_at <= ? AND c.id IS NULL
       LIMIT 1`,
      now,
    );
    if (overdueStation) return now;
    const overdueWorkspace = this.#db.one(
      "SELECT 1 AS x FROM workspaces WHERE cloud_stations_expires_at IS NOT NULL AND cloud_stations_expires_at <= ? AND cloud_stations_expired_notified_at IS NULL LIMIT 1",
      now,
    );
    if (overdueWorkspace) return now;
    const next = this.#db.one(
      "SELECT MIN(cloud_stations_expires_at) AS at FROM workspaces WHERE cloud_stations_expires_at IS NOT NULL AND cloud_stations_expires_at > ?",
      now,
    );
    return typeof next?.at === "number" ? next.at : null;
  }

  /**
   * Queues expired platform cloud stations into `platform_l4es_cleanup` without deleting local rows until L4ES confirms
   * sandbox and volume deletion (preserving the 90s grace window for in-flight creates), revokes unenrolled tokens,
   * notifies newly expired workspaces (including zero-station ones) once, and pushes updated state/Hub frames so stations
   * disconnect from Hub immediately. Returns the next future expiration timestamp (seconds) for alarm re-arming, or null.
   */
  sweepExpiredCloudStations(now = nowSeconds()): number | null {
    const dueStations = this.#db.rows(
      `SELECT m.id, m.workspace, m.station, m.enrollment, m.pool, m.external_id, m.failed, m.failed_code, w.platform_hub_opt_in
       FROM managed_stations m
       JOIN workspaces w ON w.id = m.workspace
       LEFT JOIN platform_l4es_cleanup c ON c.id = m.id
       WHERE m.pool = 'platform' AND w.cloud_stations_expires_at IS NOT NULL AND w.cloud_stations_expires_at <= ? AND c.id IS NULL`,
      now,
    );
    const dueWorkspaces = this.#db.rows(
      "SELECT id, platform_hub_opt_in FROM workspaces WHERE cloud_stations_expires_at IS NOT NULL AND cloud_stations_expires_at <= ? AND cloud_stations_expired_notified_at IS NULL",
      now,
    );
    if (dueStations.length > 0 || dueWorkspaces.length > 0) {
      const affectedWorkspaces = new Map<string, boolean>();
      const affectedStations = new Set<string>();
      this.#db.ctx.storage.transactionSync(() => {
        for (const r of dueStations) {
          const cleanupAt = needsPlatformCleanup(r) ? now + PLATFORM_CLEANUP_GRACE_SEC : now;
          this.#db.run("INSERT OR IGNORE INTO platform_l4es_cleanup (id, at, reason) VALUES (?, ?, 'expired')", r.id, cleanupAt);
          if (r.enrollment) {
            this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", r.enrollment);
            this.#db.run("UPDATE managed_stations SET enrollment = NULL WHERE id = ?", r.id);
          }
          const ws = r.workspace as string;
          affectedWorkspaces.set(ws, (affectedWorkspaces.get(ws) ?? false) || r.platform_hub_opt_in === 1);
          if (typeof r.station === "string" && r.station) affectedStations.add(r.station);
        }
        for (const w of dueWorkspaces) {
          const ws = w.id as string;
          this.#db.run("UPDATE workspaces SET cloud_stations_expired_notified_at = ? WHERE id = ?", now, ws);
          affectedWorkspaces.set(ws, (affectedWorkspaces.get(ws) ?? false) || w.platform_hub_opt_in === 1);
        }
      });
      for (const st of affectedStations) this.#host.sendState(st, true);
      for (const [ws, hadPlatformHub] of affectedWorkspaces) {
        if (hadPlatformHub) this.#host.hubChanged(ws);
        this.#host.changed(ws, true, [], null, "none");
      }
    }
    const next = this.#db.one(
      "SELECT MIN(cloud_stations_expires_at) AS at FROM workspaces WHERE cloud_stations_expires_at IS NOT NULL AND cloud_stations_expires_at > ?",
      now,
    );
    return typeof next?.at === "number" ? next.at : null;
  }

  /** Platform station creates cancelled mid-flight or timed grants expired that are due for sandbox + volume deletion at L4ES. */
  platformCleanupDue(limit: number): string[] {
    const now = nowSeconds();
    this.sweepExpiredCloudStations(now);
    const ids: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      for (const r of this.#db.rows("SELECT id FROM platform_l4es_cleanup WHERE at <= ? ORDER BY at LIMIT ?", now, limit)) {
        const id = r.id as string;
        this.#db.run("UPDATE platform_l4es_cleanup SET claimed_at = COALESCE(claimed_at, ?) WHERE id = ?", now, id);
        ids.push(id);
      }
    });
    return ids;
  }

  /** Backs off a failed platform cleanup entry so newer queued entries are not starved. */
  platformCleanupRetry(id: string): void {
    this.#db.run("UPDATE platform_l4es_cleanup SET at = ? WHERE id = ?", nowSeconds() + PLATFORM_CLEANUP_BACKOFF_SEC, id);
  }

  /** Marks a cancelled or expired platform station's sandbox and volume cleanup confirmed complete, unconditionally clearing local rows. */
  platformCleanupDone(id: string): void {
    let residueWorkspace: string | null = null;
    let enrolledStation: string | null = null;
    let prevHome: string | undefined;
    let shared = false;
    this.#db.ctx.storage.transactionSync(() => {
      const done = this.#db.one("DELETE FROM platform_l4es_cleanup WHERE id = ? RETURNING id, reason", id);
      if (!done) return;
      const row = this.#db.one(
        "SELECT workspace, enrollment, station FROM managed_stations WHERE id = ? AND pool = 'platform'",
        id,
      );
      if (row) {
        if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
        this.#db.run("DELETE FROM managed_stations WHERE id = ? AND pool = 'platform'", id);
        residueWorkspace = row.workspace as string;
        if (typeof row.station === "string" && row.station) {
          enrolledStation = row.station;
          const memberships = this.#db.memberships(enrolledStation);
          prevHome = memberships[0];
          shared = memberships.length > 1;
          this.#db.run("DELETE FROM station_members WHERE station = ? AND workspace = ?", enrolledStation, residueWorkspace);
          this.#db.run("INSERT OR IGNORE INTO stations_taken_out (workspace, station) VALUES (?, ?)", residueWorkspace, enrolledStation);
        }
      }
    });
    if (enrolledStation && prevHome) this.#host.left(enrolledStation, prevHome);
    if (residueWorkspace) {
      this.#host.changed(residueWorkspace, enrolledStation !== null, [], null, enrolledStation !== null ? "all" : "none", shared);
      const w = this.#db.one("SELECT created_by, cloud_stations FROM workspaces WHERE id = ?", residueWorkspace);
      if (w && w.cloud_stations === null) notifyCloudQuotaSiblings(this.#db, this.#host, residueWorkspace, (w.created_by as string | null) ?? null);
    }
  }

  /**
   * Tokens no binding holds, oldest first, unsealed for the worker to revoke at L4ES (l4es.ts `revokeRetired`), each
   * with its key here. One that no longer unseals (AUTH_SIGNING_KEY replaced) can never be revoked from here: it goes.
   */
  async retired(limit: number): Promise<{ key: string; token: string; url: string }[]> {
    const out: { key: string; token: string; url: string }[] = [];
    for (const r of this.#db.rows("SELECT token, url FROM l4es_retired ORDER BY at LIMIT ?", limit)) {
      const token = await this.#sealer.unseal(r.token as string);
      if (token) out.push({ key: r.token as string, token, url: r.url as string });
      else {
        console.warn("l4es: a retired token no longer unseals; dropped unrevoked");
        this.#db.run("DELETE FROM l4es_retired WHERE token = ?", r.token);
      }
    }
    return out;
  }

  /** Tokens L4ES took back, by their keys here. */
  revoked(keys: string[]): void {
    for (const key of keys) this.#db.run("DELETE FROM l4es_retired WHERE token = ?", key);
  }

  /** A station enrolled with a managed station's enrollment (stations.ts `enroll`, in its transaction): it is that one. */
  enrolled(enrollment: string, station: string): void {
    this.#db.run("UPDATE managed_stations SET station = ?, enrollment = NULL WHERE enrollment = ?", station, enrollment);
  }

  /** A wake read the sandbox by name. A late create reply or deletion takes precedence over that read. */
  recoverSandbox(workspace: string, id: string, station: string, externalId: number): number | null {
    this.#db.run(`UPDATE managed_stations SET external_id = ?
      WHERE workspace = ? AND id = ? AND station = ? AND provider = 'l4es' AND external_id IS NULL`,
      String(externalId), workspace, id, station);
    const row = this.#db.one(`SELECT external_id FROM managed_stations
      WHERE workspace = ? AND id = ? AND station = ? AND provider = 'l4es'`, workspace, id, station);
    return row?.external_id ? Number(row.external_id) : null;
  }

  #checkWakeCooldown(id: string): { retry_after_ms: number } | null {
    const nowMs = clock.now();
    const last = this.#wakeAt.get(id);
    if (last !== undefined && nowMs - last < WAKE_COOLDOWN_MS) {
      return { retry_after_ms: WAKE_COOLDOWN_MS - (nowMs - last) };
    }
    if (this.#wakeAt.size >= 1024) {
      for (const [key, at] of this.#wakeAt) {
        if (nowMs - at >= WAKE_COOLDOWN_MS) this.#wakeAt.delete(key);
      }
      if (this.#wakeAt.size >= 1024) this.#wakeAt.delete(this.#wakeAt.keys().next().value!);
    }
    this.#wakeAt.set(id, nowMs);
    return null;
  }

  /** What waking `station` asks of its provider via Hub: workspace pool, or explicitly opted-in single-workspace platform pool (never returns platform credentials). */
  async wakeTarget(workspace: string, station: string): Promise<
    | { error: "l4es_not_bound" | "station_not_managed" | "l4es_unreachable" }
    | { retry_after_ms: number }
    | (L4esAccess & { pool: "workspace"; sandbox_id: number | null; managed: string })
    | { pool: "platform"; sandbox_id: number | null; managed: string }
  > {
    const row = this.#db.one("SELECT id, external_id, pool FROM managed_stations WHERE workspace = ? AND station = ? AND provider = 'l4es'", workspace, station);
    if (row?.pool === "platform") {
      if (
        !canPlatformStationUseHub(this.#db, workspace, station, nowSeconds(), (ws, hubEn) => Boolean(this.#host.hubUrlForWorkspace(ws, hubEn)))
      ) {
        return { error: "station_not_managed" };
      }
      const cooldown = this.#checkWakeCooldown(row.id as string);
      if (cooldown) return cooldown;
      return { pool: "platform", sandbox_id: row.external_id ? Number(row.external_id) : null, managed: row.id as string };
    }
    const access = await this.#access(workspace);
    if (!access) return { error: "l4es_not_bound" };
    if (!row) return { error: "station_not_managed" };
    if (!access.token) return { error: "l4es_unreachable" };
    return { ...access, pool: "workspace", token: access.token, sandbox_id: row.external_id ? Number(row.external_id) : null, managed: row.id as string };
  }

  #findManaged(workspace: string, target: string): Row | undefined {
    const col = HEX_STATION.test(target) ? "station" : "id";
    return this.#db.one(`SELECT id, station, external_id, pool, failed FROM managed_stations WHERE workspace = ? AND ${col} = ? AND provider = 'l4es'`, workspace, target);
  }

  /** Resolves a direct member wake target (`POST /v1/workspaces/:ws/serverless-stations/:target/wake`) with a 3s per-station cooldown. */
  async wakeManagedTarget(sub: string, workspace: string, target: string): Promise<
    | { retry_after_ms: number }
    | { pool: ManagedPool; l4es: L4esAccess | null; sandbox_id: number | null; managed: string; station: string | null }
  > {
    this.#db.role(sub, workspace);
    let row = this.#findManaged(workspace, target);
    if (!row) fail(404, "managed_not_found");
    if (row!.failed) fail(409, "station_failed");
    if (row!.station === null) fail(409, "station_starting");
    let pool: ManagedPool = row!.pool === "platform" ? "platform" : "workspace";
    let l4es: L4esAccess | null = null;
    if (pool === "platform") {
      if (!parsePlatformL4es(this.#db.env)) fail(503, "l4es_platform_not_configured");
      const ws = this.#db.one("SELECT cloud_stations_expires_at FROM workspaces WHERE id = ?", workspace);
      if ((ws && isCloudStationsExpired(ws)) || this.#db.one("SELECT 1 AS x FROM platform_l4es_cleanup WHERE id = ? LIMIT 1", row!.id as string)) {
        fail(403, "cloud_station_expired");
      }
    } else {
      l4es = await this.#usable(workspace);
      this.#db.role(sub, workspace);
      row = this.#findManaged(workspace, target);
      if (!row) fail(404, "managed_not_found");
      if (row!.failed) fail(409, "station_failed");
      if (row!.station === null) fail(409, "station_starting");
      pool = row!.pool === "platform" ? "platform" : "workspace";
      if (pool === "platform") {
        if (!parsePlatformL4es(this.#db.env)) fail(503, "l4es_platform_not_configured");
        const ws = this.#db.one("SELECT cloud_stations_expires_at FROM workspaces WHERE id = ?", workspace);
        if ((ws && isCloudStationsExpired(ws)) || this.#db.one("SELECT 1 AS x FROM platform_l4es_cleanup WHERE id = ? LIMIT 1", row!.id as string)) {
          fail(403, "cloud_station_expired");
        }
        l4es = null;
      }
    }
    const id = row!.id as string;
    const cooldown = this.#checkWakeCooldown(id);
    if (cooldown) return cooldown;
    return {
      pool,
      l4es,
      sandbox_id: row!.external_id ? Number(row!.external_id) : null,
      managed: id,
      station: (row!.station as string | null) ?? null,
    };
  }

  /** Updates a managed station's sleep mode and pushes a live `state` frame when enrolled. */
  async updateSleepMode(sub: string, workspace: string, target: string, sleepMode: unknown): Promise<{ managed: ManagedStationView }> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    if (sleepMode !== "auto" && sleepMode !== "always_on") fail(400, "invalid_request");
    const row = this.#findManaged(workspace, target) ?? fail(404, "managed_not_found");
    const id = row.id as string;
    this.#db.run("UPDATE managed_stations SET sleep_mode = ? WHERE workspace = ? AND id = ?", sleepMode as ManagedSleepMode, workspace, id);
    const updated = managedViews(this.#db, workspace).find((m) => m.id === id) ?? fail(404, "managed_not_found");
    if (row.station !== null) {
      this.#host.sendState(row.station as string, true);
      await this.#host.delivered();
    }
    this.#host.changed(workspace, false, [], null, "none");
    return { managed: updated };
  }

  /** Bindings kept before tokens were sealed (pasted wake tokens), sealed in place: run once as the Directory starts. */
  async sealLegacy(): Promise<void> {
    for (const r of this.#db.rows(`SELECT workspace, token FROM workspace_l4es WHERE token NOT LIKE '${SEALED}%'`)) {
      this.#db.run("UPDATE workspace_l4es SET token = ? WHERE workspace = ? AND token = ?", await this.#sealer.seal(r.token as string), r.workspace, r.token);
    }
  }

  /** The binding with its token, or a refusal: none (`l4es_not_connected`), or one that no longer unseals (`l4es_unreachable`). */
  async #usable(workspace: string): Promise<L4esAccess> {
    return (await this.#usableSealed(workspace)).access;
  }

  async #usableSealed(workspace: string): Promise<{ access: L4esAccess; sealed: string }> {
    const row = this.#db.one("SELECT l4es_url, l4es_org_id, token FROM workspace_l4es WHERE workspace = ?", workspace);
    if (!row) fail(409, "l4es_not_connected");
    const sealed = row!.token as string;
    const token = await this.#sealer.unseal(sealed);
    if (!token) fail(409, "l4es_unreachable");
    return { access: { url: row!.l4es_url as string, org_id: row!.l4es_org_id as number, token: token! }, sealed };
  }

  async #access(workspace: string): Promise<(Omit<L4esAccess, "token"> & { token: string | null }) | null> {
    const row = this.#db.one("SELECT l4es_url, l4es_org_id, token FROM workspace_l4es WHERE workspace = ?", workspace);
    return row ? { url: row.l4es_url as string, org_id: row.l4es_org_id as number, token: await this.#sealer.unseal(row.token as string) } : null;
  }
}

// A workspace's connected compute provider (L4ES, the only one) and the stations still.fail runs there for it.
//
// The binding (`workspace_l4es`) is what an owner or admin granted still.fail by OAuth 2.0 on L4ES (src/l4es.ts): the
// L4ES workspace and an access token scoped to it (`wake sandboxes`). A managed station is one record
// (`managed_stations`: the workspace's station, its provider, the provider's id for it), which creating, deleting and
// waking it all read: made before the provider is asked (its enrollment minted with it), the provider's sandbox id
// noted once the provider answers, its station once the machine enrolls with that enrollment.
import { digest, nowSeconds } from "../auth";
import type { ManagedStationView, WorkspaceL4es } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { MANAGERS, fail, type Row } from "./types";

export const L4ES_SUMMARY_COLUMNS = "l4es_url AS url, l4es_org_id AS org_id, l4es_org_name AS org_name, token_prefix, updated_at";

/** How long an authorization begun at L4ES may take to come back (RFC 6749 §10.12's state, RFC 7636's verifier). */
export const L4ES_GRANT_TTL_SEC = 10 * 60;

/** The sizes a managed station is made in: L4ES's default, or its operator's `large` preset (`SBX_SANDBOX_SIZES`). */
export const MANAGED_SIZES = ["standard", "large"] as const;
export type ManagedSize = (typeof MANAGED_SIZES)[number];

/** What a caller of the provider needs of a binding: where it is, its workspace, the token. */
export type L4esAccess = { url: string; org_id: number; token: string };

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

/** The workspace's managed stations, as every member's view lists them (the provider's ids and tokens never). */
export function managedViews(db: DirectoryDb, workspace: string): ManagedStationView[] {
  return db.rows("SELECT id, provider, name, size, station, created_at FROM managed_stations WHERE workspace = ? ORDER BY created_at, id", workspace)
    .map((r) => ({ id: r.id as string, provider: r.provider as "l4es", name: r.name as string, size: r.size as ManagedSize, ...(r.station ? { station: r.station as string } : {}), created_at: r.created_at as number }));
}

/** The provider and its stations, each change told to the workspace's members as a change of its view. */
export class DirectoryCompute {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #removeStation: (sub: string, workspace: string, station: string) => Promise<void>;

  constructor(db: DirectoryDb, host: DirectoryHost, removeStation: (sub: string, workspace: string, station: string) => Promise<void>) {
    this.#db = db;
    this.#host = host;
    this.#removeStation = removeStation;
  }

  l4es(sub: string, workspace: string) {
    this.#db.role(sub, workspace, MANAGERS);
    return { l4es: readWorkspaceL4es(this.#db, workspace) };
  }

  /** An authorization begun by a manager (`state` and PKCE `verifier` kept until it comes back, once). */
  beginGrant(sub: string, workspace: string, url: string, state: string, verifier: string): void {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.run("DELETE FROM l4es_grants WHERE expires_at <= ?", nowSeconds());
    this.#db.run("INSERT INTO l4es_grants (state, workspace, sub, url, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      state, workspace, sub, url, verifier, nowSeconds() + L4ES_GRANT_TTL_SEC);
  }

  /** The authorization `state` names, taken (used once, whatever comes of it); null when unknown or too old. */
  takeGrant(state: string): { workspace: string; sub: string; url: string; verifier: string } | null {
    const row = this.#db.one("SELECT workspace, sub, url, verifier, expires_at FROM l4es_grants WHERE state = ?", state);
    this.#db.run("DELETE FROM l4es_grants WHERE state = ? OR expires_at <= ?", state, nowSeconds());
    if (!row || (row.expires_at as number) <= nowSeconds()) return null;
    return { workspace: row.workspace as string, sub: row.sub as string, url: row.url as string, verifier: row.verifier as string };
  }

  /**
   * The token L4ES granted, kept as the workspace's binding (one who began the authorization manages it still). The
   * stations made in one L4ES workspace live there: connecting another while any is kept is refused.
   */
  connect(sub: string, workspace: string, granted: { url: string; org_id: number; org_name: string; token: string }): { l4es: WorkspaceL4es } {
    this.#db.role(sub, workspace, MANAGERS);
    const was = this.#db.one("SELECT l4es_url, l4es_org_id FROM workspace_l4es WHERE workspace = ?", workspace);
    const elsewhere = !was || was.l4es_url !== granted.url || was.l4es_org_id !== granted.org_id;
    if (elsewhere && this.#db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ?", workspace)) fail(409, "l4es_in_use");
    const { token, ...organization } = granted;
    const summary = { ...organization, token_prefix: token.slice(0, Math.min(12, token.length - 1)), updated_at: nowSeconds() };
    this.#db.run(`INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace) DO UPDATE SET l4es_url = excluded.l4es_url, l4es_org_id = excluded.l4es_org_id,
      l4es_org_name = excluded.l4es_org_name, token_prefix = excluded.token_prefix, token = excluded.token,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      workspace, summary.url, summary.org_id, summary.org_name, summary.token_prefix, token, summary.updated_at, sub);
    this.#host.changed(workspace, false, [], null, "none");
    return { l4es: summary };
  }

  /** The binding dropped, its token retired (l4es_retired's trigger) for the worker to give back to L4ES. */
  disconnect(sub: string, workspace: string): { l4es: null } {
    this.#db.role(sub, workspace, MANAGERS);
    if (this.#db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ?", workspace)) fail(409, "l4es_in_use");
    this.#db.run("DELETE FROM workspace_l4es WHERE workspace = ?", workspace);
    this.#host.changed(workspace, false, [], null, "none");
    return { l4es: null };
  }

  /**
   * A managed station begun: Hub turned on for the workspace (what wakes it), a station enrollment minted (counted
   * against the station limit as any), and its record made. The caller asks the provider next and says how it went.
   */
  async createManaged(sub: string, workspace: string, size: ManagedSize): Promise<{ managed: ManagedStationView; token: string; l4es: L4esAccess }> {
    this.#db.role(sub, workspace, MANAGERS);
    if (!this.#access(workspace)) fail(409, "l4es_not_connected");
    if (!this.#host.hubUrlFor(1)) fail(404, "hub_not_configured");
    const id = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => b.toString(16).padStart(2, "0")).join("");
    const name = `Serverless ${id.slice(0, 4)}`;
    const { token } = await this.#host.enrollment(sub, workspace, name);
    const hash = await digest(token);
    // (asked again after the awaits: what was checked may have changed while they ran)
    this.#db.role(sub, workspace, MANAGERS);
    const l4es = this.#access(workspace) ?? fail(409, "l4es_not_connected");
    const created_at = nowSeconds();
    this.#db.run("INSERT INTO managed_stations (id, workspace, provider, name, size, enrollment, created_by, created_at) VALUES (?, ?, 'l4es', ?, ?, ?, ?, ?)",
      id, workspace, name, size, hash, sub, created_at);
    if (!this.#db.one("SELECT hub_enabled FROM workspaces WHERE id = ?", workspace)?.hub_enabled) this.#host.enableHub(workspace);
    this.#host.changed(workspace, false, [], null, "none");
    return { managed: { id, provider: "l4es", name, size, created_at }, token, l4es };
  }

  /** The provider made it: its sandbox id noted. Gone meanwhile (deleted while asked), nothing is noted. */
  managedMade(workspace: string, id: string, externalId: number): void {
    this.#db.run("UPDATE managed_stations SET external_id = ? WHERE workspace = ? AND id = ?", String(externalId), workspace, id);
  }

  /** The provider refused or failed: the record and its enrollment go, as if never begun. */
  managedFailed(workspace: string, id: string): void {
    const row = this.#db.one("SELECT enrollment FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    if (!row) return;
    if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
    this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    this.#host.changed(workspace, false, [], null, "none");
  }

  /** What deleting a managed station asks of its provider: its names there and the binding's token. */
  deleting(sub: string, workspace: string, id: string): { l4es: L4esAccess } {
    this.#db.role(sub, workspace, MANAGERS);
    if (!this.#db.one("SELECT 1 AS x FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id)) fail(404, "managed_not_found");
    return { l4es: this.#access(workspace) ?? fail(409, "l4es_not_connected") };
  }

  /** Its sandbox and volume gone at the provider: the station leaves the workspace, its enrollment and record go. */
  async deleted(sub: string, workspace: string, id: string): Promise<{ ok: true }> {
    this.#db.role(sub, workspace, MANAGERS);
    const row = this.#db.one("SELECT enrollment, station FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    if (!row) return { ok: true };
    if (row.enrollment) this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", row.enrollment);
    this.#db.run("DELETE FROM managed_stations WHERE workspace = ? AND id = ?", workspace, id);
    if (row.station) await this.#removeStation(sub, workspace, row.station as string);
    else this.#host.changed(workspace, false, [], null, "none");
    return { ok: true };
  }

  /** Tokens no binding holds, oldest first, for the worker to revoke at L4ES (l4es.ts `revokeRetired`). */
  retired(limit: number): { token: string; url: string }[] {
    return this.#db.rows("SELECT token, url FROM l4es_retired ORDER BY at LIMIT ?", limit).map((r) => ({ token: r.token as string, url: r.url as string }));
  }

  /** Tokens L4ES took back. */
  revoked(tokens: string[]): void {
    for (const token of tokens) this.#db.run("DELETE FROM l4es_retired WHERE token = ?", token);
  }

  /** A station enrolled with a managed station's enrollment (stations.ts `enroll`, in its transaction): it is that one. */
  enrolled(enrollment: string, station: string): void {
    this.#db.run("UPDATE managed_stations SET station = ?, enrollment = NULL WHERE enrollment = ?", station, enrollment);
  }

  /** What waking `station` asks of its provider: the binding and its sandbox there (hub.ts `wakeTarget`). */
  wakeTarget(workspace: string, station: string): { error: "l4es_not_bound" | "station_not_managed" } | (L4esAccess & { sandbox_id: number }) {
    const access = this.#access(workspace);
    if (!access) return { error: "l4es_not_bound" };
    const row = this.#db.one("SELECT external_id FROM managed_stations WHERE workspace = ? AND station = ? AND provider = 'l4es'", workspace, station);
    if (!row?.external_id) return { error: "station_not_managed" };
    return { ...access, sandbox_id: Number(row.external_id) };
  }

  #access(workspace: string): L4esAccess | null {
    const row = this.#db.one("SELECT l4es_url, l4es_org_id, token FROM workspace_l4es WHERE workspace = ?", workspace);
    return row ? { url: row.l4es_url as string, org_id: row.l4es_org_id as number, token: row.token as string } : null;
  }
}

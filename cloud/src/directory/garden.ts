// A workspace's connected Monoid Garden binding (`workspace_garden`) and in-flight device authorization
// (`garden_grants`). Tokens and device codes are sealed at rest (src/sealed.ts, "sealed1:" prefix); an in-memory
// decrypted mirror keeps `DirectorySockets.frame()` synchronous with zero per-frame decryption overhead.
import { nowSeconds } from "../auth";
import type { WorkspaceGarden } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { SEALED } from "./l4es";
import { MANAGERS, fail, type Row } from "./types";

export const GARDEN_SUMMARY_COLUMNS = "origin, tenant_slug, handle, updated_at";

/** Decrypted binding delivered to full stations in their presence `state` frame. */
export type StationGarden = { origin: string; tenant_slug: string; handle: string; token: string };

/** Seals and unseals Garden tokens and device codes under distinct purposes (src/sealed.ts). */
export type GardenSealer = {
  sealToken(token: string): Promise<string>;
  unsealToken(sealed: string): Promise<string | null>;
  sealGrant(code: string): Promise<string>;
  unsealGrant(sealed: string): Promise<string | null>;
};

export function workspaceGarden(row: Row | null | undefined): WorkspaceGarden | null {
  return row && typeof row.origin === "string" && row.origin
    ? {
        origin: row.origin as string,
        tenant_slug: row.tenant_slug as string,
        handle: row.handle as string,
        updated_at: row.updated_at as number,
      }
    : null;
}

export function readWorkspaceGarden(db: DirectoryDb, workspace: string): WorkspaceGarden | null {
  return workspaceGarden(db.one(`SELECT ${GARDEN_SUMMARY_COLUMNS} FROM workspace_garden WHERE workspace = ?`, workspace));
}

export class DirectoryGarden {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #sealer: GardenSealer;
  readonly #mirror = new Map<string, StationGarden>();

  constructor(db: DirectoryDb, host: DirectoryHost, sealer: GardenSealer) {
    this.#db = db;
    this.#host = host;
    this.#sealer = sealer;
  }

  /** Hydrates the in-memory decrypted mirror at DO startup inside `blockConcurrencyWhile`. */
  async hydrate(): Promise<void> {
    this.#mirror.clear();
    const rows = this.#db.rows("SELECT workspace, origin, tenant_slug, handle, token FROM workspace_garden");
    for (const r of rows) {
      const sealed = r.token as string;
      const token = sealed.startsWith(SEALED) ? await this.#sealer.unsealToken(sealed) : null;
      if (!token) continue;
      this.#mirror.set(r.workspace as string, {
        origin: r.origin as string,
        tenant_slug: r.tenant_slug as string,
        handle: r.handle as string,
        token,
      });
    }
  }

  /** Synchronous read for `DirectorySockets.frame(station)`. */
  stationGarden(workspace: string): StationGarden | null {
    return this.#mirror.get(workspace) ?? null;
  }

  /** Clears the in-memory entry when a workspace is deleted. */
  removed(workspace: string): void {
    this.#mirror.delete(workspace);
  }

  /** Verifies manager access and returns the workspace name for Garden device client naming. */
  workspaceName(sub: string, workspace: string): { name: string } {
    this.#db.role(sub, workspace, MANAGERS);
    const row = this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace);
    if (!row) fail(404, "workspace_not_found");
    return { name: row!.name as string };
  }

  /** Stores a pending device authorization grant (sealed `device_code`), replacing any prior grant for the workspace. */
  async beginGrant(
    sub: string,
    workspace: string,
    input: { origin: string; device_code: string; user_code: string; expires_at: number },
  ): Promise<void> {
    this.#db.role(sub, workspace, MANAGERS);
    const sealed = await this.#sealer.sealGrant(input.device_code);
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.run("DELETE FROM garden_grants WHERE expires_at <= ?", nowSeconds());
    this.#db.run(
      `INSERT INTO garden_grants (workspace, sub, origin, device_code, user_code, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace) DO UPDATE SET sub = excluded.sub, origin = excluded.origin,
       device_code = excluded.device_code, user_code = excluded.user_code, expires_at = excluded.expires_at`,
      workspace,
      sub,
      input.origin,
      sealed,
      input.user_code,
      input.expires_at,
    );
  }

  /** Reads and validates an in-flight grant for `finish`, returning the unsealed `device_code`. */
  async readGrant(sub: string, workspace: string): Promise<{ origin: string; device_code: string }> {
    this.#db.role(sub, workspace, MANAGERS);
    const row = this.#db.one("SELECT sub, origin, device_code, expires_at FROM garden_grants WHERE workspace = ?", workspace);
    if (!row) fail(409, "garden_not_started");
    if ((row!.expires_at as number) <= nowSeconds()) {
      this.#db.run("DELETE FROM garden_grants WHERE workspace = ?", workspace);
      fail(409, "garden_expired");
    }
    if (row!.sub !== sub) fail(403, "forbidden");
    const device_code = await this.#sealer.unsealGrant(row!.device_code as string);
    if (!device_code) {
      this.#db.run("DELETE FROM garden_grants WHERE workspace = ?", workspace);
      fail(409, "garden_expired");
    }
    return { origin: row!.origin as string, device_code: device_code! };
  }

  /** Removes a pending grant (on terminal upstream error such as `expired_token` or `access_denied`). */
  deleteGrant(workspace: string): void {
    this.#db.run("DELETE FROM garden_grants WHERE workspace = ?", workspace);
  }

  /** Persists a new Garden binding, updates the decrypted mirror, notifies members and full stations, and returns any replaced token for best-effort revocation. */
  async connect(
    sub: string,
    workspace: string,
    granted: {
      origin: string;
      tenant_id: string;
      tenant_slug: string;
      principal_id: string;
      handle: string;
      token_id: string;
      token: string;
    },
  ): Promise<{ garden: WorkspaceGarden; revoke: { origin: string; token_id: string; token: string } | null }> {
    this.#db.role(sub, workspace, MANAGERS);
    const sealed = await this.#sealer.sealToken(granted.token);
    this.#db.role(sub, workspace, MANAGERS);
    const updated_at = nowSeconds();
    const oldRow = this.#db.one("SELECT origin, token_id, token FROM workspace_garden WHERE workspace = ?", workspace);
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run(
        `INSERT INTO workspace_garden (workspace, origin, tenant_id, tenant_slug, principal_id, handle, token_id, token, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace) DO UPDATE SET origin = excluded.origin, tenant_id = excluded.tenant_id,
         tenant_slug = excluded.tenant_slug, principal_id = excluded.principal_id, handle = excluded.handle,
         token_id = excluded.token_id, token = excluded.token, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        workspace,
        granted.origin,
        granted.tenant_id,
        granted.tenant_slug,
        granted.principal_id,
        granted.handle,
        granted.token_id,
        sealed,
        updated_at,
        sub,
      );
      this.#db.run("DELETE FROM garden_grants WHERE workspace = ?", workspace);
    });
    this.#mirror.set(workspace, {
      origin: granted.origin,
      tenant_slug: granted.tenant_slug,
      handle: granted.handle,
      token: granted.token,
    });
    this.#host.changed(workspace, true, [], null, "full");
    let revoke: { origin: string; token_id: string; token: string } | null = null;
    if (oldRow && (oldRow.token_id as string) !== granted.token_id) {
      const oldToken = await this.#sealer.unsealToken(oldRow.token as string);
      if (oldToken) {
        revoke = { origin: oldRow.origin as string, token_id: oldRow.token_id as string, token: oldToken };
      }
    }
    return {
      garden: {
        origin: granted.origin,
        tenant_slug: granted.tenant_slug,
        handle: granted.handle,
        updated_at,
      },
      revoke,
    };
  }

  /** Removes the workspace's Garden binding and pending grant, notifies members and full stations, and returns old credentials for best-effort revocation. */
  async disconnect(
    sub: string,
    workspace: string,
  ): Promise<{ garden: null; revoke: { origin: string; token_id: string; token: string } | null }> {
    this.#db.role(sub, workspace, MANAGERS);
    const row = this.#db.one("SELECT origin, token_id, token FROM workspace_garden WHERE workspace = ?", workspace);
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM workspace_garden WHERE workspace = ?", workspace);
      this.#db.run("DELETE FROM garden_grants WHERE workspace = ?", workspace);
    });
    this.#mirror.delete(workspace);
    if (row) this.#host.changed(workspace, true, [], null, "full");
    const token = row ? await this.#sealer.unsealToken(row.token as string) : null;
    return {
      garden: null,
      revoke: row && token ? { origin: row.origin as string, token_id: row.token_id as string, token } : null,
    };
  }
}

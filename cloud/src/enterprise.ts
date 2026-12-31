import { AsyncLocalStorage } from "node:async_hooks";
import type { EmailProof, Identity } from "./auth";
import type { DirectoryDb } from "./directory/db";
import type { Delivery, OrgCaps, OutboxKind, Row } from "./directory/types";
import type { RigView, Role, WorkspaceOrgRef } from "./types";
import type { Env } from "./env";
import type { AdminRouteScope } from "./admin";
import type { OrgOidcAuthMethod } from "./org-oidc";

type Enrollment = { into: "workspace"; by: string; org: string; workspace: string; name: string; actor: string };
type Teams<T> = { paths: T; byId: Map<string, string> };

export type SsoRequirement = { org: string; label: string };

export type OrgSsoLoginConfig = {
  org: string;
  orgName: string;
  label: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  authMethod: OrgOidcAuthMethod;
  scopes?: string;
  gen: number;
  domains: string[];
};

export type OrgSsoLoginResolution =
  | {
      status: "linked";
      org: string;
      orgName: string;
      label: string;
      identity: Identity;
    }
  | {
      status: "not_linked";
      org: string;
      orgName: string;
      label: string;
      domains: string[];
      /** Prefilled only when IdP returned a valid email whose normalized domain is in `domains`. */
      hintEmail?: string;
    }
  | {
      status: "refused";
      code:
        | "org_sso_unavailable"
        | "domain_not_allowed"
        | "not_org_member"
        | "member_suspended"
        | "account_blocked"
        | "sso_identity_mismatch";
    };

export type OrgSsoLinkCandidate =
  | {
      ok: true;
      existing: true;
      targetSub: string;
      targetEmail: string;
      targetName: string;
      targetPicture: string;
    }
  | {
      ok: true;
      existing: false;
      targetEmail: string;
    }
  | {
      ok: false;
      code:
        | "org_sso_unavailable"
        | "domain_not_allowed"
        | "not_org_member"
        | "member_suspended"
        | "account_blocked"
        | "sso_identity_taken"
        | "sso_identity_mismatch";
    };

export type OrgSsoFinalizeInput = {
  org: string;
  gen: number;
  issuer: string;
  oidcSub: string;
  oidcEmail?: string;
  sub: string;
  sid: string;
  linkFirstTime: boolean;
};

export type OrgSsoFinalizeResult =
  | { ok: true }
  | { ok: false; code: string };

export type CredentialDeviceContext = {
  device: string;
  base?: string;
  kind?: "app" | "web";
  label?: string;
  ip?: string;
};

export interface DirectoryEnterprise {
  readonly hasOrgSchema: boolean;
  initSchema(db: DirectoryDb): void;
  earliestExpiry(db: DirectoryDb): number | null;
  sweepExpiredBindings(now: number): number | null;
  sendOutbox(env: Env, kind: OutboxKind, key: string, body: Delivery): Promise<{ live: boolean }>;
  mergeOutboxBodies?(kind: OutboxKind, bodies: Delivery[]): Delivery | null;

  workspaceOrgId(workspace: string): string | null;
  workspaceOrgRef(workspace: string): WorkspaceOrgRef | null;
  workspaceOrgRefs(workspaces: readonly string[]): Map<string, WorkspaceOrgRef>;
  workspaceCaps(workspace: string): OrgCaps | null;
  checkWorkspaceWritable(workspace: string): void;
  checkWorkspaceNotOrgManaged(workspace: string): void;
  checkWorkspaceNoLock(workspace: string): void;
  checkCredentialAllowed(sub: string, workspace: string, ctx?: CredentialDeviceContext, sid?: string): { role: Role; expiresAt?: number; noDownload?: boolean } | undefined;
  checkWorkspaceSso?(sub: string, sid: string | undefined, workspace: string): SsoRequirement | null;
  workspaceSsoBlocks?(sub: string, sid: string | undefined, workspaces: readonly string[]): Map<string, SsoRequirement>;
  verifiedSidsForWorkspace?(sub: string, workspace: string): string[] | null;
  /**
   * Called inside `Directory.revokeSessions`'s SQLite transaction to clear SSO proofs for revoked sessions.
   * Contracts:
   * - Missing/empty `sid` on callers of `checkWorkspaceSso` / `workspaceSsoBlocks` / `verifiedSidsForWorkspace` is treated as unverified.
   * - `onSessionsRevokedTx` must never throw.
   * - Must not schedule Durable Object alarms inside the SQLite transaction.
   */
  onSessionsRevokedTx?(sub: string, sids: string[] | null): void;
  hasOrgSsoLogin?(): boolean;
  lookupOrgSsoForLogin?(query: { org: string } | { email: string }): OrgSsoLoginConfig | null | Promise<OrgSsoLoginConfig | null>;
  resolveOrgSsoLogin?(input: { org: string; gen: number; issuer: string; oidcSub: string; oidcEmail?: string }): OrgSsoLoginResolution;
  checkOrgSsoLinkCandidate?(input: { org: string; gen: number; issuer: string; oidcSub: string; email: string }): OrgSsoLinkCandidate;
  finalizeOrgSsoLogin?(input: OrgSsoFinalizeInput): OrgSsoFinalizeResult | Promise<OrgSsoFinalizeResult>;
  checkAdmits(workspace: string, emails: string[], subs: string[], role?: Role): void;
  checkMemberRoleChange(workspace: string, sub: string, role: Role): void;
  checkMemberRemoval(workspace: string, sub: string): { orgId: string | null };
  skipKeepAnOwner(workspace: string): boolean;
  memberTeams(workspace: string, org: string): Teams<Map<string, string[]>>;
  readerTeams(sub: string, orgs: string[]): Teams<string[]>;
  onUserSignIn(sub: string, email: string, proof?: EmailProof, onlyOrg?: string): void;
  onUserGoneTx(workspace: string, sub: string): boolean;
  onAccountDeleting(sub: string): void;
  onAccountDeletedTx(sub: string, email: string | null): { orgs: string[]; unnamed: string[] };
  onWorkspaceDeletedTx(org: string, workspace: string, name: string, actor: string): void;
  onWorkspaceRemoved(org: string): void;
  notifyOrgs(orgs: string[]): void;
  notifyOrgWorkspaces(org: string): void;

  checkByod(workspace: string): void;
  poolFull(workspace: string, kind: "stations" | "rigs", station?: string | null): boolean;
  managedStation(station: string): boolean;
  onStationCapsChanged(station: string): void;
  orgOnewayRigViews(workspace: string): RigView[];
  orgOnewayRigCounts?(workspaces: readonly string[]): Map<string, number>;
  checkStationJoin(station: string): void;
  redeemOrgEnrollment(hash: string, station: string, version: string | null, join: boolean): Enrollment | { into: "inventory"; org: string; name: string } | null;
  checkStationEnrollBoundary(station: string, workspace: string, redeemedOrg: string | null): void;
  onStationEnrolledTx(hash: string, redeemed: Enrollment, station: string, workspace: string): void;
  checkStationUpdate(workspace: string, station: string): void;
  checkStationNotManaged(workspace: string, station: string): void;
  /** True if the station stays connected to its inventory. */
  deleteUnattachedStation(station: string, db: DirectoryDb): boolean;
  stationFrameData(station: string, db: DirectoryDb): {
    found: Row[];
    capable?: boolean;
    org?: Record<string, unknown>;
    controlledWorkspaces?: Array<{
      workspace: string;
      workspace_name: string;
      peers: Array<{ id: string; name: string; version: string | null }>;
    }>;
    inboundControllers?: Array<{
      id: string;
      name: string;
      workspace: string;
      workspace_name: string;
    }>;
  };

  isWorkspaceHubActive(workspace: string): boolean;
  hubUserWorkspaceFilter(sub: string, rows: Row[], iat: number, requested: boolean, sid?: string): { enabled: Row[]; expiresAt?: number };
  hubStationWorkspaceFilter(rows: Row[]): Row[];
  adminTargetName(kind: string, id: string): string | null;
  adminWorkspacesEnrich(ids: readonly string[]): Map<string, Row>;
}

export const NO_ENTERPRISE: DirectoryEnterprise = {
  hasOrgSchema: false,
  initSchema() {},
  earliestExpiry: () => null,
  sweepExpiredBindings: () => null,
  sendOutbox: async () => ({ live: false }),
  workspaceOrgId: () => null,
  workspaceOrgRef: () => null,
  workspaceOrgRefs: () => new Map(),
  workspaceCaps: () => null,
  checkWorkspaceWritable() {},
  checkWorkspaceNotOrgManaged() {},
  checkWorkspaceNoLock() {},
  checkCredentialAllowed: () => undefined,
  checkAdmits() {},
  checkMemberRoleChange() {},
  checkMemberRemoval: () => ({ orgId: null }),
  skipKeepAnOwner: () => false,
  memberTeams: () => ({ paths: new Map(), byId: new Map() }),
  readerTeams: () => ({ paths: [], byId: new Map() }),
  onUserSignIn() {},
  onUserGoneTx: () => false,
  onAccountDeleting() {},
  onAccountDeletedTx: () => ({ orgs: [], unnamed: [] }),
  onWorkspaceDeletedTx() {},
  onWorkspaceRemoved() {},
  notifyOrgs() {},
  notifyOrgWorkspaces() {},
  checkByod() {},
  poolFull: () => false,
  managedStation: () => false,
  onStationCapsChanged() {},
  orgOnewayRigViews: () => [],
  checkStationJoin() {},
  redeemOrgEnrollment: () => null,
  checkStationEnrollBoundary() {},
  onStationEnrolledTx() {},
  checkStationUpdate() {},
  checkStationNotManaged() {},
  deleteUnattachedStation(station, db) {
    db.run("DELETE FROM stations WHERE id = ?", station);
    return false;
  },
  stationFrameData(station, db) {
    return { found: db.rows(`SELECT m.workspace, w.name AS workspace_name, w.emoji AS workspace_emoji, w.icon AS workspace_icon,
      m.name, w.relays, w.ways_off, w.hub_enabled, m.rig, m.enrolled_by FROM station_members m JOIN workspaces w ON w.id = m.workspace
      WHERE m.station = ? ORDER BY m.rig IS NOT NULL, m.enrolled_at, m.rowid`, station) };
  },
  isWorkspaceHubActive: () => true,
  hubUserWorkspaceFilter: (_, enabled) => ({ enabled }),
  hubStationWorkspaceFilter: (rows) => rows,
  adminTargetName: () => null,
  adminWorkspacesEnrich: () => new Map(),
};

type Route = (request: Request, env: Env, url: URL) => Promise<Response | null>;
export interface CloudEnterprise {
  /** Enables the non-hot `/v1/workspaces/:ws/**` preflight `checkWorkspaceSso` RPC (keep false when no SSO overlay is active). */
  readonly ssoEnabled?: boolean;
  extraErrorStatus?: Readonly<Record<string, number>>;
  isOrgProvisionKey?(key: string): boolean;
  handleOrgProvisionKey?(request: Request, env: Env, url: URL, hash: string): Promise<Response>;
  isRestrictedToken?(token: string | null): boolean;
  handleSupportExchange?: Route;
  handleRestrictedToken?: Route;
  handleOrgApi?: Route;
  handleAdminOrgApi?(env: Env, path: string, method: string, input: Record<string, unknown>, actor: string, by: string, email: string): Promise<Response | null>;
  adminRouteScope?(method: string, path: string): AdminRouteScope | null;
  adminAuditInfo?(path: string): string | null;
  allowsOrgOrigin?(env: Env, url: URL, method: string, consoleCall: boolean): boolean | undefined;
}

export const NO_CLOUD_ENTERPRISE: CloudEnterprise = { ssoEnabled: false };

// Keep nested RPC error handling, route authorization and tracing on the same Worker configuration.
export const cloudContext = new AsyncLocalStorage<CloudEnterprise>();
export const cloudEnterprise = () => cloudContext.getStore() ?? NO_CLOUD_ENTERPRISE;

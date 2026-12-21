import type { CloudEnterprise } from "./enterprise";
import { account, audited, body, directory, enrollLang, readDirectory, withCommands } from "./api";
import { bearerToken, digest, isSupportToken, limited, nowSeconds, readJson, reply, signSupportToken, verifySupportToken } from "./auth";
import { checkApiKeyRate, recordApiKeyFailure } from "./login";
import { betaOrigin, header, orgOrigin } from "./compat";
import { fail } from "./directory/types";
import { orgApi, orgAdminApi, ORG_PROVISION_KEY } from "./org-api";
import { adminRouteScope, adminRouteTemplate } from "./org-admin-routes";
import { CoreDirectory, countDirectoryCalls } from "./directory";
import type { DirectoryDb, DirectoryHost } from "./directory/db";
import type { OrgCaller } from "./directory/orgs";
import { createLocalDirectoryEnterprise } from "./local-directory";
export { createLocalDirectoryEnterprise } from "./local-directory";

export class Directory extends CoreDirectory {
  declare protected readonly enterprise: ReturnType<typeof createLocalDirectoryEnterprise>;

  protected override createEnterprise(db: DirectoryDb, host: DirectoryHost) {
    return createLocalDirectoryEnterprise(db, host);
  }

  // ── enterprise orgs (directory/orgs.ts) ───────────────────────────────

  adminCreateOrg(by: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.adminCreateOrg(by, input);
  }

  adminListOrgs() {
    return this.enterprise.orgs.adminListOrgs();
  }

  adminGetOrg(id: string) {
    return this.enterprise.orgs.adminGetOrg(id);
  }

  adminUpdateOrg(id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.adminUpdateOrg(id, input);
  }

  enablePlatformAccess(caller: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.enablePlatformAccess(caller, id, input);
  }

  revokePlatformAccess(caller: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.revokePlatformAccess(caller, id, input);
  }

  createOrgSupportSession(sub: string, email: string, id: string, auditBy = email) {
    return this.enterprise.orgs.createOrgSupportSession(sub, email, id, auditBy);
  }

  exchangeOrgSupportCode(hash: string) {
    return this.enterprise.orgs.exchangeOrgSupportCode(hash);
  }

  supportMe(org: string, gen: number) {
    return this.enterprise.orgs.supportMe(org, gen);
  }

  supportOrgSummary(org: string, gen: number) {
    return this.enterprise.orgs.supportOrgSummary(org, gen);
  }

  orgProvisionTargets(sub: string) {
    return this.enterprise.orgs.orgProvisionTargets(sub);
  }

  orgsOf(sub: string) {
    return this.enterprise.orgs.orgsOf(sub);
  }

  org(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.org(sub, id);
  }

  orgRead(sub: OrgCaller, id: string): void {
    this.enterprise.orgs.orgRead(sub, id);
  }

  updateOrg(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.updateOrg(sub, id, input);
  }

  orgTeams(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgTeams(sub, id);
  }

  createTeam(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.createTeam(sub, id, input);
  }

  updateTeam(sub: OrgCaller, id: string, team: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.updateTeam(sub, id, team, input);
  }

  deleteTeam(sub: OrgCaller, id: string, team: string) {
    return this.enterprise.orgs.deleteTeam(sub, id, team);
  }

  setTeamMember(sub: OrgCaller, id: string, team: string, target: string, on: boolean) {
    return this.enterprise.orgs.setTeamMember(sub, id, team, target, on);
  }

  orgGrants(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgGrants(sub, id);
  }

  addGrant(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.addGrant(sub, id, input);
  }

  removeGrant(sub: OrgCaller, id: string, grant: string) {
    return this.enterprise.orgs.removeGrant(sub, id, grant);
  }

  orgRoles(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgRoles(sub, id);
  }

  createRole(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.createRole(sub, id, input);
  }

  updateRole(sub: OrgCaller, id: string, role: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.updateRole(sub, id, role, input);
  }

  deleteRole(sub: OrgCaller, id: string, role: string): void {
    this.enterprise.orgs.deleteRole(sub, id, role);
  }

  orgBindings(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgBindings(sub, id);
  }

  addBinding(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.addBinding(sub, id, input);
  }

  removeBinding(sub: OrgCaller, id: string, binding: string) {
    return this.enterprise.orgs.removeBinding(sub, id, binding);
  }

  orgWorkspaces(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgWorkspaces(sub, id);
  }

  createOrgWorkspace(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.createOrgWorkspace(sub, id, input);
  }

  updateOrgWorkspace(sub: OrgCaller, id: string, ws: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.updateOrgWorkspace(sub, id, ws, input);
  }

  deleteOrgWorkspace(sub: OrgCaller, id: string, ws: string) {
    return this.enterprise.orgs.deleteOrgWorkspace(sub, id, ws);
  }

  adminImportOrgMembers(sub: string, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.addOrgMembers(sub, id, input, true);
  }

  adminAdoptWorkspace(sub: string, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.adoptWorkspace(sub, id, input, true);
  }

  adminClaimOrgStations(sub: string, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.claimOrgStations(sub, id, input, true);
  }

  claimOrgStations(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.claimOrgStations(sub, id, input);
  }

  adoptWorkspace(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.adoptWorkspace(sub, id, input);
  }

  accessRules(sub: OrgCaller, id: string, ws: string) {
    return this.enterprise.orgs.accessRules(sub, id, ws);
  }

  addAccess(sub: OrgCaller, id: string, ws: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.addAccess(sub, id, ws, input);
  }

  removeAccess(sub: OrgCaller, id: string, ws: string, rule: string) {
    return this.enterprise.orgs.removeAccess(sub, id, ws, rule);
  }

  accessReview(sub: OrgCaller, id: string, query: { workspace?: string | null; pool?: string | null }) {
    return this.enterprise.orgs.accessReview(sub, id, query);
  }

  removeOrgInvited(sub: OrgCaller, id: string, email: string) {
    this.enterprise.orgs.removeOrgInvited(sub, id, email);
  }

  orgMembers(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgMembers(sub, id);
  }

  addOrgMembers(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.addOrgMembers(sub, id, input);
  }

  updateOrgMember(sub: OrgCaller, id: string, target: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.updateOrgMember(sub, id, target, input);
  }

  offboardMember(sub: OrgCaller, id: string, target: string, mode: unknown) {
    return this.enterprise.orgs.offboardMember(sub, id, target, mode);
  }

  orgPools(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgPools(sub, id);
  }

  createPool(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.createPool(sub, id, input);
  }

  updatePool(sub: OrgCaller, id: string, pool: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.updatePool(sub, id, pool, input);
  }

  deletePool(sub: OrgCaller, id: string, pool: string) {
    return this.enterprise.orgs.deletePool(sub, id, pool);
  }

  bindPool(sub: OrgCaller, id: string, pool: string, ws: string, input: Record<string, unknown> | null) {
    return this.enterprise.orgs.bindPool(sub, id, pool, ws, input);
  }

  orgStations(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgStations(sub, id);
  }

  updateOrgStation(sub: OrgCaller, id: string, station: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.updateOrgStation(sub, id, station, input);
  }

  removeOrgStation(sub: OrgCaller, id: string, station: string) {
    return this.enterprise.orgs.removeOrgStation(sub, id, station);
  }

  createOrgEnrollment(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.createOrgEnrollment(sub, id, input);
  }

  orgProvisionKeys(sub: OrgCaller, id: string) {
    return this.enterprise.orgs.orgProvisionKeys(sub, id);
  }

  createOrgProvisionKey(sub: OrgCaller, id: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.createOrgProvisionKey(sub, id, input);
  }

  revokeOrgProvisionKey(sub: OrgCaller, id: string, keyId: string) {
    return this.enterprise.orgs.revokeOrgProvisionKey(sub, id, keyId);
  }

  verifyOrgProvisionKey(hash: string) {
    return this.enterprise.orgs.verifyOrgProvisionKey(hash);
  }

  createOrgProvisionedEnrollment(hash: string, input: Record<string, unknown>) {
    return this.enterprise.orgs.createOrgProvisionedEnrollment(hash, input);
  }
}
countDirectoryCalls(Directory.prototype);

export const LOCAL_CLOUD_ENTERPRISE: CloudEnterprise = {
  extraErrorStatus: {
    platform_access_disabled: 403, platform_access_ended: 401, platform_admin_self_grant_forbidden: 403,
    invalid_support_code: 401, org_origin_not_configured: 503,
    org_managed_workspace: 403, org_iam_managed_member: 403, team_not_found: 404, pool_not_found: 404, grant_not_found: 404, access_not_found: 404,
    team_depth_exceeded: 400, team_cycle: 409, team_has_children: 409, shared_pool_no_vault: 409, pool_has_stations: 409, name_taken: 409,
    agent_station_single_workspace: 409, compute_station_pool_managed: 409, workspace_has_external_members: 409, org_byod_required: 409, org_policy_locked: 409,
    invalid_policy: 400, invalid_expires: 400, org_not_found: 404, org_suspended: 403, org_guests_disabled: 403, org_managed_stations_only: 403, org_station_boundary: 403, org_managed_no_lock: 409,
    locked_workspace_must_unlock_first: 409, workspace_in_other_org: 409, already_in_org: 409, workspace_owner_required: 403, last_org_owner: 409,
    org_seats_full: 429, org_workspaces_full: 429, reason_required: 400, invalid_status: 400, invalid_mode: 400,
    binding_not_found: 404, station_in_other_org: 409, station_outside_org: 409, station_changed: 409,
    station_already_managed: 409, station_owner_not_in_org: 409, reason_too_long: 400, description_too_long: 400,
    invalid_scope: 400, invalid_permissions: 400, builtin_role: 400, role_not_found: 404, role_in_use: 409, role_unreadable: 409,
  },
  isOrgProvisionKey: (key) => ORG_PROVISION_KEY.test(key),
  async handleOrgProvisionKey(request, env, url, hash) {
    const path = url.pathname;
    const method = request.method;
    const dir = env.DIRECTORY.getByName("primary");
    const unauthorized = () => reply({ error: "unauthorized" }, 401);
    if (path === "/v1/provision/verify" && method === "GET") {
      const found = await readDirectory(env, (d) => d.verifyOrgProvisionKey(hash));
      if (!found) {
        await recordApiKeyFailure(env, request, "sfpk");
        return unauthorized();
      }
      return reply(found);
    }
    if (path === "/v1/provision/enrollments" && method === "POST") {
      const input = await readJson(request, 4096).catch(() => null);
      if (!input) return reply({ error: "invalid_request" }, 400);
      let failedAuth = false;
      const response = await directory(async () => {
        const made = await dir.createOrgProvisionedEnrollment(hash, input);
        if (!made) {
          failedAuth = true;
          fail(401, "unauthorized");
        }
        const beta = betaOrigin(env);
        return { org: made!.org, mode: made!.mode, workspace: made!.workspace, pool: made!.pool, ...withCommands(env, { token: made!.token, expires_at: made!.expires_at }, (beta !== null && url.origin === beta) || header(request, "channel") === "beta", enrollLang(input, request)) };
      });
      if (failedAuth) await recordApiKeyFailure(env, request, "sfpk");
      return response;
    }
    return reply({ error: "not_found" }, 404);
  },
  isRestrictedToken: isSupportToken,
  async handleSupportExchange(request, env, url) {
    if (url.pathname !== "/v1/orgs/support/exchange" || request.method !== "POST") return null;
    const rate = await checkApiKeyRate(env, request, "sfsc");
    if (!rate.ok) return limited(rate.retryAfter);
    const input = await body(request).catch(() => null);
    const code = input?.code;
    if (typeof code !== "string" || !/^sfsc_[A-Za-z0-9_-]{43}$/.test(code)) {
      await recordApiKeyFailure(env, request, "sfsc");
      return reply({ error: "invalid_request" }, 400);
    }
    const response = await directory(async () => {
      const result = await env.DIRECTORY.getByName("primary").exchangeOrgSupportCode(await digest(code));
      const { org, expires_at, platform_access_until } = result;
      const access_token = await signSupportToken(env, { org, type: "org_support", iat: nowSeconds(), exp: expires_at,
        gen: result.gen, sub: result.operator_sub, email: result.operator_email, audit_by: result.audit_by });
      return reply({ access_token, org, expires_at, platform_access_until }, 200, { "cache-control": "no-store" });
    });
    if (!response.ok) await recordApiKeyFailure(env, request, "sfsc");
    return response;
  },
  async handleRestrictedToken(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    if (path !== "/v1/orgs" && !path.startsWith("/v1/orgs/") && !(path === "/v1/me" && method === "GET")) return null;
    const token = bearerToken(request);
    if (!isSupportToken(token)) return null;
    const support = await verifySupportToken(env, token);
    if (!support) return reply({ error: "platform_access_ended" }, 401);
    const { org, sub, email } = support;
    if (path === "/v1/me") return directory(async () => ({
      user: { sub: "operator", email: "", name: "" }, workspaces: [], invitations: [], operator: false,
      support: { org, expires_at: support.exp, ...await readDirectory(env, (d) => d.supportMe(org, support.gen)) },
    }));
    if (path === "/v1/orgs" && method === "GET") return directory(async () => ({
      orgs: [await readDirectory(env, (d) => d.supportOrgSummary(org, support.gen))],
    }));
    if (!/^\/v1\/orgs\/org_[0-9A-HJKMNP-TV-Z]{26}(?:\/|$)/.test(path)) return reply({ error: "invalid_token" }, 401);
    const [, , , target, kind] = path.split("/");
    if (target !== org) return reply({ error: "forbidden" }, 403);
    const run = () => orgApi(request, env, url, { kind: "support", org, sub, email, gen: support.gen });
    return method === "GET" ? run() : audited(env, support.audit_by ?? email, "org.support." + (kind || "org"), "org:" + org, method + " " + path, run);
  },
  async handleOrgApi(request, env, url) {
    const path = url.pathname;
    const method = request.method;
    if (path !== "/v1/orgs" && !path.startsWith("/v1/orgs/")) return null;
    const token = bearerToken(request);
    const claims = await account(token, env, request);
    if (claims instanceof Response) return claims;
    if (path === "/v1/orgs/provision-targets" && method === "GET") {
      return directory(async () => ({ targets: await readDirectory(env, (d) => d.orgProvisionTargets(claims.sub)) }));
    }
    return orgApi(request, env, url, claims.sub);
  },
  handleAdminOrgApi: orgAdminApi,
  adminRouteScope,
  adminAuditInfo: adminRouteTemplate,
  allowsOrgOrigin(env, url, method, consoleCall) {
    if (url.origin !== orgOrigin(env)) return undefined;
    const path = url.pathname;
    if (path === "/v1/me" && method !== "GET") return false;
    return consoleCall || path === "/v1/auth/google/start" || path === "/v1/auth/afk/start" || path === "/v1/auth/apple/start" || path === "/v1/orgs" || path.startsWith("/v1/orgs/");
  },
};

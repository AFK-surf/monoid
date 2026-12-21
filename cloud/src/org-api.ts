// The enterprise org API (`/v1/orgs/*`): an org as its owners, admins, auditors and members use it, signed in with
// their account's session as every other account call (api.ts `account`). What it does is the Directory's
// (directory/orgs.ts); its audit log is read from the org's own object (org-audit.ts), after the Directory says the
// caller may read it. The operator's console makes and changes orgs (`orgAdminApi`, under `/v1/admin/orgs`).
import { audited, body, directory, enrollLang, readDirectory, withCommands } from "./api";
import { reply, type Claims } from "./auth";
import { betaOrigin, header } from "./compat";
import { ORG_PROVISION_KEY_PREFIX } from "./directory/orgs";
import { RE_ORG_ITEM, RE_ORG_MIGRATION, RE_ORG_PROVISION_KEYS, RE_ORG_PROVISION_REVOKE } from "./admin";
import type { Env } from "./env";
import { isLang, requestLang } from "./i18n.ts";
import type { OrgAuditQuery } from "./org-audit";
import { revokeRetired } from "./l4es";

/** An org provisioning key as directory/orgs.ts makes it: `sfopk_` and 32 bytes, base64url. */
export const ORG_PROVISION_KEY = new RegExp(`^${ORG_PROVISION_KEY_PREFIX}[A-Za-z0-9_-]{43}$`);

const ORG_ID = /^org_[0-9A-HJKMNP-TV-Z]{26}$/;
const WS_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const STATION_ID = /^[0-9a-f]{64}$/;

/** What an audit read asks, from its query string. */
function auditQuery(url: URL): OrgAuditQuery {
  const p = url.searchParams;
  const num = (k: string) => (p.has(k) && /^\d{1,12}$/.test(p.get(k)!) ? Number(p.get(k)) : null);
  return {
    cursor: p.get("cursor"),
    limit: num("limit") ?? undefined,
    action: p.get("action"),
    actor: p.get("actor"),
    target: p.get("target"),
    from: num("from"),
    to: num("to"),
  };
}

export async function orgApi(request: Request, env: Env, url: URL, claims: Claims): Promise<Response> {
  const method = request.method;
  const sub = claims.sub;
  const dir = env.DIRECTORY.getByName("primary");
  if (url.pathname === "/v1/orgs" && method === "GET") return directory(async () => ({ orgs: await readDirectory(env, (d) => d.orgsOf(sub)) }));
  if (url.pathname === "/v1/orgs/provision-targets" && method === "GET") return directory(async () => ({ targets: await readDirectory(env, (d) => d.orgProvisionTargets(sub)) }));
  let parts: string[];
  try {
    parts = url.pathname.split("/").slice(3).map(decodeURIComponent); // after /v1/orgs/
  } catch {
    return reply({ error: "not_found" }, 404);
  }
  const [org, kind, target, action, more] = parts;
  // (a person put into or out of a team says it all in its path: a tab from before sent an empty body as JSON)
  const bodiless = kind === "teams" && !!target && action === "members" && !!more && (method === "PUT" || method === "DELETE");
  let input: Record<string, unknown>;
  try {
    input = bodiless ? {} : await body(request, 64 * 1024);
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  // (the deepest: /teams/:team/members/:sub, /workspaces/:ws/access/:rule, /pools/:pool/workspaces/:ws)
  const maxParts = (kind === "teams" && action === "members") || (kind === "workspaces" && action === "access") || (kind === "pools" && action === "workspaces") ? 5
    : kind === "members" ? 4 : 3;
  if (parts.length > maxParts || parts.some((part) => !part)) return reply({ error: "not_found" }, 404);
  if (!org || !ORG_ID.test(org)) return reply({ error: "not_found" }, 404);
  if (kind === "operator-provision" && target === "revoke" && method === "POST") return directory(() => dir.revokeOrgOperatorProvision(sub, org, input));

  if (!kind) {
    if (method === "GET") return directory(() => readDirectory(env, (d) => d.org(sub, org) as unknown as Promise<Record<string, unknown>>));
    if (method === "PATCH") return directory(() => dir.updateOrg(sub, org, input));
  }

  if (kind === "teams") {
    if (!target && method === "GET") return directory(async () => ({ teams: await readDirectory(env, (d) => d.orgTeams(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.createTeam(sub, org, input));
    if (target && !action && method === "PATCH") return directory(() => dir.updateTeam(sub, org, target, input));
    if (target && !action && method === "DELETE") return directory(() => dir.deleteTeam(sub, org, target));
    if (target && action === "members" && more && (method === "PUT" || method === "DELETE")) return directory(() => dir.setTeamMember(sub, org, target, more, method === "PUT"));
  }

  // Its roles (the built-in ones and its own) and who is bound to which, over what (RFD v4.1).
  if (kind === "roles") {
    if (!target && method === "GET") return directory(async () => ({ roles: await readDirectory(env, (d) => d.orgRoles(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.createRole(sub, org, input));
    if (target && !action && method === "PATCH") return directory(() => dir.updateRole(sub, org, target, input));
    if (target && !action && method === "DELETE") return directory(() => dir.deleteRole(sub, org, target));
  }

  if (kind === "bindings") {
    if (!target && method === "GET") return directory(async () => ({ bindings: await readDirectory(env, (d) => d.orgBindings(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.addBinding(sub, org, input));
    if (target && !action && method === "DELETE") return directory(() => dir.removeBinding(sub, org, target));
  }

  // (as consoles from before RFD v4 ask: the control-plane bindings as grants, a workspace's as its access rules)
  if (kind === "grants") {
    if (!target && method === "GET") return directory(async () => ({ grants: await readDirectory(env, (d) => d.orgGrants(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.addGrant(sub, org, input));
    if (target && !action && method === "DELETE") return directory(() => dir.removeGrant(sub, org, target));
  }

  if (kind === "workspaces") {
    if (!target && method === "GET") return directory(async () => ({ workspaces: await readDirectory(env, (d) => d.orgWorkspaces(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.createOrgWorkspace(sub, org, input));
    if (target === "adopt" && !action && method === "POST") return directory(() => dir.adoptWorkspace(sub, org, input));
    if (target && WS_ID.test(target)) {
      if (!action && method === "PATCH") return directory(() => dir.updateOrgWorkspace(sub, org, target, input));
      if (!action && method === "DELETE") return directory(async () => {
        await dir.deleteOrgWorkspace(sub, org, target);
        await revokeRetired(env);
      });
      if (action === "access" && !more && method === "GET") return directory(async () => ({ rules: await readDirectory(env, (d) => d.accessRules(sub, org, target)) }));
      if (action === "access" && !more && method === "POST") return directory(() => dir.addAccess(sub, org, target, input));
      if (action === "access" && more && method === "DELETE") return directory(() => dir.removeAccess(sub, org, target, more));
    }
  }

  // Who is let in where, as it is now: a workspace's members by its rules and how, or what a pool serves.
  if (kind === "access" && !target && method === "GET") {
    return directory(() => readDirectory(env, (d) => d.accessReview(sub, org, { workspace: url.searchParams.get("workspace"), pool: url.searchParams.get("pool") }) as unknown as Promise<Record<string, unknown>>));
  }

  if (kind === "invited" && target && !action && method === "DELETE") return directory(() => dir.removeOrgInvited(sub, org, target));

  if (kind === "members") {
    if (!target && method === "GET") return directory(async () => ({ members: await readDirectory(env, (d) => d.orgMembers(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.addOrgMembers(sub, org, input));
    if (target && !action && method === "PATCH") return directory(() => dir.updateOrgMember(sub, org, target, input));
    if (target && action === "offboard" && method === "POST") return directory(() => dir.offboardMember(sub, org, target, input.mode));
  }

  if (kind === "pools") {
    if (!target && method === "GET") return directory(async () => ({ pools: await readDirectory(env, (d) => d.orgPools(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.createPool(sub, org, input));
    if (target && !action && method === "PATCH") return directory(() => dir.updatePool(sub, org, target, input));
    if (target && !action && method === "DELETE") return directory(() => dir.deletePool(sub, org, target));
    if (target && action === "workspaces" && more && WS_ID.test(more) && method === "PUT") return directory(() => dir.bindPool(sub, org, target, more, input));
    if (target && action === "workspaces" && more && WS_ID.test(more) && method === "DELETE") return directory(() => dir.bindPool(sub, org, target, more, null));
  }

  if (kind === "stations") {
    if (target === "claim" && method === "POST") return directory(() => dir.claimOrgStations(sub, org, input));
    if (!target && method === "GET") return directory(async () => ({ stations: await readDirectory(env, (d) => d.orgStations(sub, org)) }));
    if (target === "enrollments" && !action && method === "POST") {
      return directory(async () => {
        const { token, expires_at, ...where } = await dir.createOrgEnrollment(sub, org, input);
        const beta = betaOrigin(env);
        return { ...where, ...withCommands(env, { token, expires_at }, (beta !== null && url.origin === beta) || header(request, "channel") === "beta", enrollLang(input, request)) };
      });
    }
    if (target && STATION_ID.test(target)) {
      if (!action && method === "PATCH") return directory(() => dir.updateOrgStation(sub, org, target, input));
      if (!action && method === "DELETE") return directory(() => dir.removeOrgStation(sub, org, target));
    }
  }

  if (kind === "provision-keys") {
    if (!target && method === "GET") return directory(async () => ({ keys: await readDirectory(env, (d) => d.orgProvisionKeys(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.createOrgProvisionKey(sub, org, input));
    if (target && !action && method === "DELETE") return directory(async () => {
      const { id, name, prefix } = await dir.revokeOrgProvisionKey(sub, org, target);
      return { id, name, prefix, ok: true };
    });
  }

  // The org's audit log, from its own object once the Directory says the caller reads it (owners, admins, auditors).
  if (kind === "audit" && method === "GET") {
    if (!target) {
      return directory(async () => {
        await readDirectory(env, (d) => d.orgRead(sub, org));
        return env.ORG_AUDIT.getByName(org).list(auditQuery(url));
      });
    }
    if (target === "export" && !action) {
      const format = url.searchParams.get("format") === "csv" ? "csv" : "jsonl";
      return directory(async () => {
        await readDirectory(env, (d) => d.orgRead(sub, org));
        const { body: text, truncated, next_cursor } = await env.ORG_AUDIT.getByName(org).exportEvents(auditQuery(url), format);
        return new Response(text, {
          headers: {
            "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
            "content-disposition": `attachment; filename="${org}-audit.${format}"`,
            "cache-control": "no-store",
            // (the newest AUDIT_EXPORT_MOST events of more: `cursor` = `x-next-cursor` exports the next batch)
            ...(truncated ? { "x-truncated": "true" } : {}),
            ...(truncated && next_cursor ? { "x-next-cursor": next_cursor } : {}),
          },
        });
      });
    }
  }
  return reply({ error: "not_found" }, 404);
}

const guardrails = ["allow_byod_station", "guests_policy", "xshare_policy"];

function auditFields(input: Record<string, unknown>, keys: string[]): string {
  return keys.filter((k) => input[k] !== undefined).map((k) => `${k}=${String(input[k])}`).join(" ");
}

/** The operator's console's org routes (api.ts handleAdmin); null for a path not of them. */
export async function orgAdminApi(env: Env, path: string, method: string, input: Record<string, unknown>, actor: string, by: string, allowOperatorProvision: boolean, logIfDenied: (response: Response) => Response): Promise<Response | null> {
  const dir = env.DIRECTORY.getByName("primary");
  const keys = RE_ORG_PROVISION_KEYS.exec(path);
  if (keys && method === "GET") return logIfDenied(await directory(() => readDirectory(env, (d) => d.adminOrgProvisionKeys(actor, keys[1]!, allowOperatorProvision))));
  if (keys && method === "POST") return logIfDenied(await directory(() => dir.adminCreateOrgProvisionKey(actor, keys[1]!, input, by, allowOperatorProvision)));
  const revoke = RE_ORG_PROVISION_REVOKE.exec(path);
  if (revoke && method === "POST") {
    return logIfDenied(await directory(async () => {
      const { id, name, prefix } = await dir.adminRevokeOrgProvisionKey(actor, revoke[1]!, revoke[2]!, by, allowOperatorProvision);
      return { id, name, prefix, ok: true };
    }));
  }
  if (path === "/v1/admin/orgs" && method === "GET") return directory(async () => ({ orgs: await dir.adminListOrgs() }));
  if (path === "/v1/admin/orgs" && method === "POST") {
    const owner = typeof input.owner_email === "string" ? input.owner_email.trim().toLowerCase() : "";
    const detail = [owner, auditFields(input, guardrails), input.operator_provision === true ? "operator_provision=on" : ""].filter(Boolean).join(" ");
    return audited(env, by, "org.create", typeof input.name === "string" ? input.name.trim() : "", detail, () => directory(() => dir.adminCreateOrg(actor, input)));
  }
  const migration = RE_ORG_MIGRATION.exec(path);
  if (migration && method === "POST") {
    const id = migration[1]!;
    const target = `org:${id}`;
    const ws = typeof input.workspace === "string" ? input.workspace : "";
    switch (migration[2]) {
      case "members/import":
        return audited(env, by, "org.member.import", target, "", () => directory(() => dir.adminImportOrgMembers(actor, id, input)));
      case "adopt":
        return audited(env, by, "org.workspace.adopt", target, input.dry_run === true ? `dry_run ${ws}` : ws, () => directory(() => dir.adminAdoptWorkspace(actor, id, input)));
      case "stations/claim":
        return audited(env, by, "org.station.claim", target, ws, () => directory(() => dir.adminClaimOrgStations(actor, id, input)));
    }
  }
  const item = RE_ORG_ITEM.exec(path);
  if (!item) return null;
  const org = item[1]!;
  if (method === "GET") return directory(() => dir.adminGetOrg(org));
  // (`POST` is what operator consoles from before saved an org with: web/src/admin/api.ts `saveOrg` says `PATCH` now)
  if (method === "PATCH" || method === "POST") {
    const detail = auditFields(input, ["name", "status", "max_seats", "max_workspaces", "max_stations", "max_rigs", ...guardrails]);
    return audited(env, by, "org.update", `org:${org}`, detail, () => directory(() => dir.adminUpdateOrg(org, input)));
  }
  return null;
}

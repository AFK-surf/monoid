// The enterprise org API (`/v1/orgs/*`): an org as its owners, admins, auditors and members use it, signed in with
// their account's session as every other account call (api.ts `account`). What it does is the Directory's
// (directory/orgs.ts); its audit log is read from the org's own object (org-audit.ts), after the Directory says the
// caller may read it. The operator's console makes and changes orgs (`orgAdminApi`, under `/v1/admin/orgs`).
import { audited, body, directory, enrollLang, mailAdded, readDirectory, withCommands } from "./api";
import { reply, type Claims } from "./auth";
import { betaOrigin, header } from "./compat";
import { ORG_PROVISION_KEY_PREFIX } from "./directory/orgs";
import { RE_ORG_ITEM } from "./admin";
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
  let input: Record<string, unknown>;
  try {
    input = await body(request, 64 * 1024);
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  if (url.pathname === "/v1/orgs" && method === "GET") return directory(async () => ({ orgs: await readDirectory(env, (d) => d.orgsOf(sub)) }));
  let parts: string[];
  try {
    parts = url.pathname.split("/").slice(3).map(decodeURIComponent); // after /v1/orgs/
  } catch {
    return reply({ error: "not_found" }, 404);
  }
  const [org, kind, target, action, more] = parts;
  const maxParts = kind === "workspaces" && action === "members" || kind === "stations" && action === "bindings" ? 5
    : kind === "workspaces" || kind === "stations" || kind === "members" ? 4 : 3;
  if (parts.length > maxParts || parts.some((part) => !part)) return reply({ error: "not_found" }, 404);
  if (!org || !ORG_ID.test(org)) return reply({ error: "not_found" }, 404);

  if (!kind) {
    if (method === "GET") return directory(() => readDirectory(env, (d) => d.org(sub, org) as unknown as Promise<Record<string, unknown>>));
    if (method === "PATCH") return directory(() => dir.updateOrg(sub, org, input));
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
      if (action === "join-self" && !more && method === "POST") return directory(() => dir.joinWorkspaceSelf(sub, org, target, input.reason));
      if (action === "members" && !more && method === "PUT") {
        return directory(async () => {
          const { mail, ...made } = await dir.putWorkspaceMembers(sub, org, target, input);
          return { ...made, unmailed: await mailAdded(env, isLang(input.lang) ? input.lang : requestLang(request), target, mail) };
        });
      }
      if (action === "members" && more && method === "DELETE") return directory(() => dir.removeWorkspaceMember(sub, org, target, more));
    }
  }

  if (kind === "added" && target && method === "DELETE") return directory(async () => {
    await dir.removeOrgAdded(sub, org, target);
  });

  if (kind === "members") {
    if (!target && method === "GET") return directory(async () => ({ members: await readDirectory(env, (d) => d.orgMembers(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.addOrgMembers(sub, org, input));
    if (target && !action && method === "PATCH") return directory(() => dir.updateOrgMember(sub, org, target, input));
    if (target && action === "offboard" && method === "POST") return directory(() => dir.offboardMember(sub, org, target, input.mode));
  }

  if (kind === "stations") {
    if (!target && method === "GET") return directory(() => readDirectory(env, (d) => d.orgStations(sub, org)));
    if (target === "enrollments" && !action && method === "POST") {
      return directory(async () => {
        const made = await dir.createOrgEnrollment(sub, org, input);
        const beta = betaOrigin(env);
        return { workspace: made.workspace, ...withCommands(env, { token: made.token, expires_at: made.expires_at }, (beta !== null && url.origin === beta) || header(request, "channel") === "beta", enrollLang(input, request)) };
      });
    }
    if (target && STATION_ID.test(target)) {
      if (!action && method === "PATCH") return directory(() => dir.updateOrgStation(sub, org, target, input));
      if (!action && method === "DELETE") return directory(() => dir.removeOrgStation(sub, org, target));
      if (action === "claim" && !more && method === "POST") return directory(() => dir.claimStation(sub, org, target));
      if (action === "bindings" && !more && method === "PUT") return directory(() => dir.setStationBindings(sub, org, target, input));
      if (action === "bindings" && more && WS_ID.test(more) && method === "DELETE") return directory(() => dir.removeStationBinding(sub, org, target, more));
    }
  }

  if (kind === "provision-keys") {
    if (!target && method === "GET") return directory(async () => ({ keys: await readDirectory(env, (d) => d.orgProvisionKeys(sub, org)) }));
    if (!target && method === "POST") return directory(() => dir.createOrgProvisionKey(sub, org, input.name, input.days));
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
        const { body: text, truncated } = await env.ORG_AUDIT.getByName(org).exportEvents(auditQuery(url), format);
        return new Response(text, {
          headers: {
            "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
            "content-disposition": `attachment; filename="${org}-audit.${format}"`,
            "cache-control": "no-store",
            // (the newest AUDIT_EXPORT_MOST events of more: a narrower range or filter has the rest)
            ...(truncated ? { "x-truncated": "true" } : {}),
          },
        });
      });
    }
  }
  return reply({ error: "not_found" }, 404);
}

/** The operator's console's org routes (api.ts handleAdmin); null for a path not of them. */
export async function orgAdminApi(env: Env, path: string, method: string, input: Record<string, unknown>, actor: string, by: string): Promise<Response | null> {
  const dir = env.DIRECTORY.getByName("primary");
  if (path === "/v1/admin/orgs" && method === "GET") return directory(async () => ({ orgs: await dir.adminListOrgs() }));
  if (path === "/v1/admin/orgs" && method === "POST") {
    return audited(env, by, "org.create", typeof input.name === "string" ? input.name.trim() : "", typeof input.owner_email === "string" ? input.owner_email.trim().toLowerCase() : "", () => directory(() => dir.adminCreateOrg(actor, input)));
  }
  const item = RE_ORG_ITEM.exec(path);
  if (!item) return null;
  const org = item[1]!;
  if (method === "GET") return directory(() => dir.adminGetOrg(org));
  // (`POST` is what operator consoles from before saved an org with: web/src/admin/api.ts `saveOrg` says `PATCH` now)
  if (method === "PATCH" || method === "POST") {
    const detail = ["name", "status", "max_seats", "max_workspaces", "max_stations", "max_rigs"].filter((k) => input[k] !== undefined).map((k) => `${k}=${String(input[k])}`).join(" ");
    return audited(env, by, "org.update", `org:${org}`, detail, () => directory(() => dir.adminUpdateOrg(org, input)));
  }
  return null;
}

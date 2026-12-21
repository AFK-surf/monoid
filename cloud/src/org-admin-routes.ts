import type { AdminRouteScope } from "./admin";

/** One enterprise org's item in the console (`org_<ulid>`). */
export const RE_ORG_ITEM = /^\/v1\/admin\/orgs\/(org_[0-9A-HJKMNP-TV-Z]{26})$/;
export const RE_ORG_SUPPORT_SESSION = /^\/v1\/admin\/orgs\/(org_[0-9A-HJKMNP-TV-Z]{26})\/support-session$/;
export const RE_ORG_MIGRATION = /^\/v1\/admin\/orgs\/(org_[0-9A-HJKMNP-TV-Z]{26})\/(members\/import|adopt|stations\/claim)$/;

export function adminRouteScope(method: string, path: string): AdminRouteScope | null {
  // Enterprise orgs (org-api.ts orgAdminApi): read with `read`, made and changed with `workspaces:admin`.
  if (method === "POST" && (RE_ORG_MIGRATION.test(path) || RE_ORG_SUPPORT_SESSION.test(path))) return { required: "workspaces:admin", allow: ["workspaces:admin"] };
  if (path === "/v1/admin/orgs" || RE_ORG_ITEM.test(path)) {
    if (method === "GET") return { required: "read", allow: ["read"] };
    if (method === "POST" || method === "PATCH") return { required: "workspaces:admin", allow: ["workspaces:admin"] };
    return null;
  }
  return null;
}

export function adminRouteTemplate(path: string): string | null {
  if (path === "/v1/admin/orgs") return path;
  if (RE_ORG_SUPPORT_SESSION.test(path)) return "/v1/admin/orgs/:id/support-session";
  const migration = RE_ORG_MIGRATION.exec(path);
  if (migration) return `/v1/admin/orgs/:id/${migration[2]}`;
  if (RE_ORG_ITEM.test(path)) return "/v1/admin/orgs/:id";
  return null;
}

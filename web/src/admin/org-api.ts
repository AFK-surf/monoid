import type { AdminWorkspace } from "../../../cloud/src/types.ts";
import { t } from "../../ui/src/words.ts";
import { ApiError, errorWords } from "./error.ts";
import { BYOD_RESOURCES, type ByodCounts, type PreviewStation } from "./org-migration.ts";

export const ORG_ERROR_WORDS = errorWords([
  "web-pages.admin.orgs.error.org_byod_required",
  "web-pages.admin.orgs.error.already_in_org",
  "web-pages.admin.orgs.error.workspace_in_other_org",
  "web-pages.admin.orgs.error.locked_workspace_must_unlock_first",
  "web-pages.admin.orgs.error.workspace_has_external_members",
  "web-pages.admin.orgs.error.station_in_other_org",
  "web-pages.admin.orgs.error.agent_station_single_workspace",
  "web-pages.admin.orgs.error.station_already_managed",
  "web-pages.admin.orgs.error.station_owner_not_in_org",
  "web-pages.admin.orgs.error.platform_access_disabled",
  "web-pages.admin.orgs.error.org_origin_not_configured",
  "web-pages.admin.orgs.error.invalid_policy",
  "core-misc.cloud.org_not_found",
  "core-misc.cloud.invalid_status",
  "core-misc.cloud.org_suspended",
  "core-misc.cloud.org_seats_full",
  "core-misc.cloud.org_workspaces_full",
]);

export const ORG_RUNTIME = {
  extraErrorWords: ORG_ERROR_WORDS,
  listsForWrite(at: string): string[] | null {
    if (at.startsWith("/v1/admin/orgs/") && at.endsWith("/members/import")) return ["orgs", "users"];
    if (at.startsWith("/v1/admin/orgs/") && at.endsWith("/adopt")) return ["orgs", "workspaces", "users"];
    if (at.startsWith("/v1/admin/orgs/") && at.endsWith("/stations/claim")) return ["orgs", "workspaces"];
    if (at === "/v1/admin/orgs" || at.startsWith("/v1/admin/orgs/")) return ["orgs"];
    return null;
  },
};

type AdoptInput = { workspace: string; preserve_ui_config?: boolean; claim_stations?: boolean };
type AdoptionPreview = {
  workspace: string;
  adopted: false;
  guests: Guest[];
  unclaimed_stations: PreviewStation[];
  // Older clouds omit both fields.
  byod_required?: ByodCounts | null;
  shared_stations?: PreviewStation[];
};
const text = (v: unknown) => typeof v === "string" && v !== "";
const stationList = (rows: unknown) => Array.isArray(rows) && rows.every((s) => s && text(s.id) && typeof s.name === "string");
type Guest = { sub: string | null; email: string; role: string };

// Pass the transport in so the API can expose these methods without a runtime import cycle.
export function orgAdminApi(call: typeof import("./api.ts").call, write: typeof import("./api.ts").write) {
  const at = encodeURIComponent;
  const texts = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  return {
    saveOrg: (sub: string, id: string | undefined, input: Record<string, string | number | boolean>) =>
      id ? write(sub, "PATCH", `/v1/admin/orgs/${at(id)}`, input, (a) => text(a.id)) : write(sub, "POST", "/v1/admin/orgs", input, (a) => text(a.id)),
    startOrgSupportSession: (sub: string, orgId: string) =>
      write<{ code: string; org: string; expires_at: number; url: string }>(sub, "POST", `/v1/admin/orgs/${at(orgId)}/support-session`, {},
        (a) => text(a.code) && text(a.org) && typeof a.expires_at === "number" && text(a.url)),
    importOrgMembers: (sub: string, orgId: string, emails: string[]) =>
      write<{ joined: string[]; invited: string[]; already: string[]; suspended: string[] }>(sub, "POST", `/v1/admin/orgs/${at(orgId)}/members/import`, { emails },
        (a) => texts(a.joined) && texts(a.invited) && texts(a.already) && texts(a.suspended)),
    async previewAdoptWorkspace(sub: string, orgId: string, input: { workspace: string }) {
      const a = await call<AdoptionPreview>(sub, "POST", `/v1/admin/orgs/${at(orgId)}/adopt`, { workspace: input.workspace, dry_run: true });
      const counts = a.byod_required;
      if (a.workspace !== input.workspace || a.adopted !== false || !Array.isArray(a.guests) ||
        !a.guests.every((g) => g && typeof g.email === "string" && (g.sub === null || text(g.sub)) && text(g.role)) ||
        !stationList(a.unclaimed_stations) || (a.shared_stations !== undefined && !stationList(a.shared_stations)) ||
        (counts != null && !BYOD_RESOURCES.every((key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0))) {
        throw new ApiError("invalid_response", t("core-logic.choose.error.place_unread"), 200);
      }
      return a;
    },
    adoptWorkspace: (sub: string, orgId: string, input: AdoptInput) =>
      write<{ workspace: string; adopted: boolean; guests: Guest[] }>(sub, "POST", `/v1/admin/orgs/${at(orgId)}/adopt`, input,
        (a) => text(a.workspace) && a.adopted === true),
    claimOrgStations: (sub: string, orgId: string, input: { workspace: string; stations: string[] }) =>
      write<{ workspace: string; claimed: string[]; already: string[] }>(sub, "POST", `/v1/admin/orgs/${at(orgId)}/stations/claim`, input,
        (a) => text(a.workspace) && texts(a.claimed) && texts(a.already)),
    async searchWorkspaces(sub: string, q: string) {
      const path = "/v1/admin/workspaces";
      const query = q.trim();
      const url = path + "?filter=all&sort=active&limit=50" + (query ? "&q=" + at(query) : "");
      type Page = { workspaces: AdminWorkspace[]; has_more?: boolean; next_cursor?: string | null };
      let cursor = "";
      // The cloud pages all workspaces. Skip up to three pages of already assigned ones.
      for (let i = 0; i < 4; i++) {
        let page: Page;
        let filter = "";
        try {
          page = await call<Page>(sub, "GET", url + (cursor ? "&cursor=" + at(cursor) : ""));
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 404)) throw e;
          page = await call<Page>(sub, "GET", path);
          filter = query.toLowerCase();
        }
        if (!Array.isArray(page.workspaces)) throw new ApiError("invalid_response", t("core-logic.choose.error.place_unread"), 200);
        const matches = page.workspaces.filter((w) => !w.org &&
          (!filter || w.name.toLowerCase().includes(filter) || w.id.toLowerCase().includes(filter)));
        if (matches.length) return matches.slice(0, 20).map((w) => ({
          id: w.id, name: w.name, membersCount: w.members.length, stationsCount: w.stations.length,
        }));
        if (!page.has_more || !page.next_cursor || page.next_cursor === cursor) break;
        cursor = page.next_cursor;
      }
      return [];
    },
  };
}

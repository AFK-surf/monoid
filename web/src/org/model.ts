import type {
  OrgSummary,
  OrgList,
  OrgView,
  OrgMemberView,
  OrgStationView,
  OrgBindingView,
  OrgStationCap,
  OrgWorkspaceView,
  OrgAuditEvent,
} from "../../../cloud/src/types.ts";
export type Station = OrgStationView;
export const caps: OrgStationCap[] = ["tasks", "devices", "forward"];
export function bindingKey(bindings: OrgBindingView[]) {
  return JSON.stringify(
    bindings
      .map(({ workspace, access, caps: allowed }) => ({
        workspace,
        access,
        caps: access === "oneway" ? caps.filter((c) => allowed?.includes(c)) : undefined,
      }))
      .sort((a, b) => a.workspace.localeCompare(b.workspace)),
  );
}
export function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}
export function undoRisk(station: Station) {
  return shared({ ...station, isolated: false }, station.bindings.length);
}
export type Audit = { events: OrgAuditEvent[]; next_cursor: string | null };
export type Data = {
  overview: OrgView;
  workspaces: OrgWorkspaceView[];
  members: OrgMemberView[];
  stations: {
    stations: Station[];
    unclaimed: { id: string; name: string; workspaces: { id: string; name: string }[] }[];
  };
  audit: Audit;
};
export const sections = ["overview", "workspaces", "members", "stations", "audit"] as const;
export const visible: Record<OrgList, OrgList[]> = {
  overview: ["overview", "stations", "audit"],
  members: ["members", "workspaces"],
  workspaces: ["overview", "workspaces", "members"],
  stations: ["stations", "workspaces"],
  audit: ["overview", "audit"],
};
export function route(path: string, orgs: OrgSummary[]) {
  const [, id, section] = path.split("/");
  const readable = orgs.filter((o) => o.role !== "member");
  return {
    org: readable.find((o) => o.id === id) ?? readable[0],
    section: sections.find((s) => s === section) ?? "overview",
  };
}
export function rights(org: OrgSummary) {
  const edit = org.status === "active" && (org.role === "admin" || org.role === "owner");
  return { edit, owner: edit && org.role === "owner" };
}
export function invalidated(
  section: OrgList,
  id: string,
  event: { type: string; id?: string; org?: string; lists?: string[] },
) {
  return event.type === "org" && (event.id ?? event.org) === id
    ? visible[section].filter((k) => event.lists?.includes(k))
    : [];
}
export function externalCount(station: Station) {
  const warning = station.multi_workspace_warning;
  return warning ? warning.shared_count - warning.workspaces.filter((w) => w.id).length : 0;
}
export function shared(station: Station, count: number) {
  return !station.isolated && count + externalCount(station) >= 2;
}
export type ConsoleProps<T extends keyof Data = never> = Pick<Data, T> & {
  edit: boolean;
  owner: boolean;
  org: OrgSummary;
  sub: string;
  call: <T = unknown>(path: string, method?: string, body?: unknown) => Promise<T>;
  go: (section: OrgList) => void;
  refresh: () => void;
};

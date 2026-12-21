import type { OrgPolicyMode } from "./org-quotas.ts";

/** Workspace IDs are stored as uppercase Crockford ULIDs. */
export function pastedWorkspaceId(text: string): string | null {
  const id = text.trim();
  return /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(id) ? id.toUpperCase() : null;
}

export function parseEmails(text: string): string[] {
  return importableGuestEmails(text.split(/[\s,，;；]+/).map((email) => ({ email }))); // non-ui: email separators
}

export function shortStationId(id: string): string {
  return id.length > 16 ? id.slice(0, 8) + "…" + id.slice(-4) : id;
}

export function importableGuestEmails(guests: readonly { email: string }[]): string[] {
  return [...new Set(guests.map(({ email }) => email.trim().toLowerCase()).filter(Boolean))];
}

export const BYOD_RESOURCES = ["provision_keys", "rigs", "unclaimable_stations", "managed_stations"] as const;
export type ByodCounts = Record<typeof BYOD_RESOURCES[number], number>;
export type PreviewStation = { id: string; name: string };

export function canConfirmAdopt(org: { status: "active" | "suspended"; guests_policy?: OrgPolicyMode } | null,
  preview: { guests: readonly unknown[]; byod_required?: ByodCounts | null; shared_stations?: readonly PreviewStation[] } | null) {
  const blockedBySuspended = org?.status !== "active";
  const blockedByGuestPolicy = (org?.guests_policy ?? "deny") === "deny" && !!preview?.guests.length;
  // The preview reflects the current policy even when the organization list is stale.
  const blockedByByod = !!preview?.byod_required;
  const blockedBySharedStations = !!preview?.shared_stations?.length;
  return {
    ok: !!preview && !blockedBySuspended && !blockedByGuestPolicy && !blockedByByod && !blockedBySharedStations,
    blockedByGuestPolicy, blockedBySuspended, blockedByByod, blockedBySharedStations,
  };
}

export function buildAdoptPayload(workspaceId: string, opts: { preserveUiConfig: boolean; claimStations: boolean; hasUnclaimedStations: boolean }) {
  return {
    workspace: workspaceId.trim(), preserve_ui_config: opts.preserveUiConfig,
    ...(opts.hasUnclaimedStations && opts.claimStations ? { claim_stations: true } : {}),
  };
}

export function unclaimedStationsOf<T extends { id: string; name: string; managed?: "org" }>(stations: readonly T[]): T[] {
  return stations.filter((s) => s.managed !== "org");
}

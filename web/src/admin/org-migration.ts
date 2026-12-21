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

export function canConfirmAdopt(org: { status: "active" | "suspended"; guests_policy?: OrgPolicyMode } | null,
  preview: { guests: readonly unknown[] } | null) {
  const blockedBySuspended = org?.status !== "active";
  const blockedByGuestPolicy = (org?.guests_policy ?? "deny") === "deny" && !!preview?.guests.length;
  return { ok: !!preview && !blockedBySuspended && !blockedByGuestPolicy, blockedByGuestPolicy, blockedBySuspended };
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

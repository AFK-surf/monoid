import { RIGS_PER_WORKSPACE } from "../../../client/limits.ts";
import { nowSeconds } from "../auth";
import type { ManagedSize } from "./l4es";
import { PLANS, type AccountCaps, type OrgCaps, type PaidPlan, type WorkspaceCaps } from "./types";

// ── what accounts and workspaces may hold, computed once ────────────────
// Pure: the Directory's one-account reads (workspaces.ts accountCaps, workspaceCaps) and the console's whole lists
// (admin.ts) give these the same facts, so what is listed is what refuses.

/** Whether a workspace's timed platform cloud station grant has expired at `now`. */
export function isCloudStationsExpired(own: Readonly<Record<string, unknown>>, now = nowSeconds()): boolean {
  return typeof own.cloud_stations_expires_at === "number" && own.cloud_stations_expires_at <= now;
}

/** Whether an account is on the standard plan by what is kept of it: a code, the admin's say, three referrals, or
 * being in a workspace from before codes (no admission on record). */
export function standardOf(admitted: unknown, member: boolean): boolean {
  return admitted === "code" || admitted === "granted" || admitted === "referral" || (admitted === null && member);
}

/** The free plan raised by `steps` referrals, never beyond the standard plan. */
export function freeCaps(steps: number): AccountCaps {
  const free = PLANS.free, top = PLANS.standard;
  return {
    plan: "free",
    workspaces: Math.min(top.workspaces, free.workspaces + steps),
    members: Math.min(top.members, free.members + steps),
    stations: Math.min(top.stations, free.stations + steps * 3),
    rigs: Math.min(top.rigs, free.rigs + steps * 3),
    cloud_stations: 0,
    cloud_station_size: null,
    storage_gib: 0,
    replica_monthly_puts: 0,
  };
}

/** What an account may create, and each workspace it created may hold: the admin's, the test channel's (`beta`, its
 * account let in: above team, pro and standard), an active paid subscription (`team` > `pro`), the standard plan's, or the free one's raised by referrals. */
export function capsOf(admin: boolean, beta: boolean, standard: boolean, steps: number, paidPlan: PaidPlan | null = null): AccountCaps {
  if (admin) return { plan: "admin", ...PLANS.admin };
  if (beta) return { plan: "beta", ...PLANS.beta };
  if (paidPlan === "team") return { plan: "team", ...PLANS.team };
  if (paidPlan === "pro") return { plan: "pro", ...PLANS.pro };
  if (standard) return { plan: "standard", ...PLANS.standard };
  return freeCaps(steps);
}

/** What a workspace may hold: an org's (its pool, lowered by the workspace's own sub-limits where set), its own limits
 * (one the admin made for a company, rigs the shared cap), else its creator's (none left: the free plan's).
 * Explicit `own.cloud_stations`, `own.storage_gib`, and `own.replica_monthly_puts` override both personal and org/enterprise workspaces;
 * an expired `cloud_stations_expires_at` zeros out platform cloud station quota as a single source of truth. */
export function workspaceCapsOf(own: Readonly<Record<string, unknown>>, creator: AccountCaps | null, org: OrgCaps | null = null, now = nowSeconds()): WorkspaceCaps {
  const expired = isCloudStationsExpired(own, now);
  const explicitCloud = expired
    ? { cloud_stations: 0, cloud_station_size: null as ManagedSize | null }
    : typeof own.cloud_stations === "number"
      ? {
          cloud_stations: own.cloud_stations,
          cloud_station_size: (own.cloud_station_size === "large" ? "large" : own.cloud_stations > 0 ? "standard" : null) as ManagedSize | null,
        }
      : null;
  const explicitStorage = typeof own.storage_gib === "number" ? { storage_gib: own.storage_gib } : null;
  const explicitPuts = typeof own.replica_monthly_puts === "number" ? { replica_monthly_puts: own.replica_monthly_puts } : null;
  if (org) {
    const sub = (v: unknown, pool: number) => (typeof v === "number" ? Math.min(v, pool) : pool);
    return {
      plan: "enterprise",
      members: sub(own.max_members, org.max_seats),
      stations: sub(own.max_stations, org.max_stations),
      rigs: Math.min(RIGS_PER_WORKSPACE, org.max_rigs),
      ...(explicitCloud ?? { cloud_stations: 0, cloud_station_size: null }),
      ...(explicitStorage ?? { storage_gib: 0 }),
      ...(explicitPuts ?? { replica_monthly_puts: 0 }),
    };
  }
  if (own.max_members != null && own.max_stations != null) {
    return {
      plan: "enterprise",
      members: own.max_members as number,
      stations: own.max_stations as number,
      rigs: RIGS_PER_WORKSPACE,
      ...(explicitCloud ?? { cloud_stations: 0, cloud_station_size: null }),
      ...(explicitStorage ?? { storage_gib: 0 }),
      ...(explicitPuts ?? { replica_monthly_puts: 0 }),
    };
  }
  const { workspaces: _, ...caps } = creator ?? freeCaps(0);
  return { ...caps, ...(explicitCloud ?? {}), ...(explicitStorage ?? {}), ...(explicitPuts ?? {}) };
}

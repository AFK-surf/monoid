// An account pool across workspaces: a pool station (a Monoid Machine of the pool's own workspace) lends short-lived
// sign-ins of its subscription profiles to named stations of customer workspaces, one way, over the mesh's `outside`
// channel (share/index.ts `handleOutside`, mesh/peer.ts `Outside`). The pool machine never joins a customer workspace,
// and nothing of it goes through the cloud: its desired state is put by the machine's own agent on the local status
// socket (api/status.ts `PUT /v1/pool/config`), which never carries a credential either way.
//
// - A pool station keeps each lease: a profile of its own, the share it is lent as (`share_id`, minted here when the
//   console names none), and the `(workspace, station)` targets that may borrow it (`externalAllow`). Only a
//   subscription that `shareRefusal` lets go is lent; a key is never copied out. A target taken off a lease is owed a
//   `share.changed { gone: true }` until it heard it (`owed`), and is refused (`NOT_FOR_IT`) from that moment.
// - A consumer station keeps the pool stations it takes such leases from (`poolHosts`): put by its machine's agent
//   (`source: "local"`) or by a manager of its workspace (`source: "member"`, `PUT /pool/hosts`). A notice of a host it
//   does not keep, or of another workspace than the one the host is kept for, is refused.
// - Every request a consumer asks names its workspace (`as`); every notice a pool station tells names the pool's
//   workspace (`from`) and `pool: true`. Requests outside `OUTSIDE_SHARE_METHODS` never cross.

type Json = any;

/// Notices a pool station tells a consumer (each with `from` and `pool: true`).
export const POOL_HOST_TELLS = new Set(["share.changed", "share.slots", "share.copilotInvalidate"]);
/// What a consumer asks of a pool station (each with `as`): never `share.take`, `share.borrow`, `share.put`,
/// `share.autoChats`, nor anything of a skill.
export const POOL_CONSUMER_ASKS = new Set([
  "share.version", "share.get", "share.lend", "share.status", "share.slotClaim", "share.slotRelease", "share.slotRenew", "share.copilotLease", "share.quotaReset",
]);
/// Every `share.*` method a station of another workspace may send over `outside` (mesh/peer.ts), the rest staying
/// xshare's (xshare/index.ts).
export const OUTSIDE_SHARE_METHODS = new Set([...POOL_HOST_TELLS, ...POOL_CONSUMER_ASKS]);

export type PoolRole = "pool" | "consumer" | "none";
export type PoolTarget = { workspace: string; station: string };
export type PoolLease = { lease_id?: string; profile_id: string; share_id: string | null; targets: PoolTarget[] };
export type PoolHostEntry = { station: string; workspace: string; name?: string; consumer_workspace?: string };
/// The desired state the machine's agent puts (DESIGN-CONTRACT §2.2).
export type PoolConfig = { revision: number; role: PoolRole; leases: PoolLease[]; trusted_hosts: PoolHostEntry[] };

/// A pool station a consumer takes leases from: `source` `local` (the machine's agent, status socket) or `member` (a
/// manager of the workspace, admin API); `consumerWorkspace`, the workspace of this station's it lends to (none: the
/// home one).
export type PoolHost = { station: string; workspace: string; name: string; source: "local" | "member"; consumerWorkspace?: string };

/// What the pool keeps (<data>/share/pool.json, 0600): the config as last put, the leases with their share ids,
/// the hosts trusted, which version each target was told (`told`, by share and `<workspace>/<station>`) and the targets
/// still owed a `gone` (`owed`, by share).
export type PoolKept = {
  revision: number;
  role: PoolRole;
  leases: { lease_id?: string; profile_id: string; share_id: string; targets: PoolTarget[] }[];
  hosts: PoolHost[];
  told: Record<string, Record<string, number>>;
  owed: Record<string, string[]>;
};

export const emptyPool = (): PoolKept => ({ revision: 0, role: "none", leases: [], hosts: [], told: {}, owed: {} });

export class PoolConfigError extends Error {}
/// The account pool's config could not be written (`PUT /v1/pool/config` 500): not taken but for what it takes away.
export class PoolNotKept extends Error {
  constructor() {
    super("the pool config could not be kept; what it takes away stands, the rest is not taken");
  }
}

// Ids as the console makes and checks them (monoid-machine `PoolWorkspaceId`, its `pl_…` leases), taken a little wider
// (any of these characters, 256 at most): a ULID, a UUID or a slug is never refused, a `/` or a space always (a
// target is kept as `<workspace>/<station>`).
const STATION = /^[0-9a-f]{64}$/;
const WORKSPACE = /^[0-9A-Za-z_.:-]{1,256}$/;
const SHARE_ID = /^sh-[0-9a-z]{10,40}$/;
const PROFILE_ID = /^[0-9A-Za-z_.:@+-]{1,256}$/;
const LEASE_ID = PROFILE_ID;
const NAME_MOST = 120;
const LEASES_MOST = 512;
const TARGETS_MOST = 256;
const HOSTS_MOST = 64;

export const isShareId = (v: unknown): v is string => typeof v === "string" && SHARE_ID.test(v);
export const isStationId = (v: unknown): v is string => typeof v === "string" && STATION.test(v);
export const isWorkspaceId = (v: unknown): v is string => typeof v === "string" && WORKSPACE.test(v);
export const targetKey = (t: PoolTarget) => `${t.workspace}/${t.station}`;

/// The refusals of a `gone` that say the target keeps nothing of the pool's (it trusts no such pool, has no such copy,
/// or takes no pool at all): no longer owed. Any other (a station starting, one stopping) is told again.
export const POOL_GONE_SETTLED = /takes no account pool's word|only the station that has it says so|has a share of that id of its own|not a chat request|not answered across workspaces|shares no chat with this one|unknown share request/;

/// The most of a list `GET /v1/pool/state` says (monoid-machine `AccountPoolPresence` takes 512 of each, one more refusing
/// the whole report): those `rank` puts first (lent, then lendable), each kept in its order.
export const POOL_STATE_MOST = 512;
export function poolCapped<T>(xs: T[], rank: (x: T) => number): T[] {
  if (xs.length <= POOL_STATE_MOST) return xs;
  return xs.map((x, i) => ({ x, i, r: rank(x) })).sort((a, b) => a.r - b.r || a.i - b.i).slice(0, POOL_STATE_MOST).sort((a, b) => a.i - b.i).map((e) => e.x);
}

/// What `GET /v1/pool/state` says of a string field, within what the console takes of it (monoid-machine
/// `AccountPoolPresence`: one longer refuses the whole report): `v` cut to `most` characters, "" for none.
export const clipped = (v: unknown, most: number): string => (typeof v === "string" ? v.slice(0, most) : "");

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

function only(o: Record<string, unknown>, keys: string[], what: string) {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new PoolConfigError(`${what}: unknown field ${k}`);
}

function nameOf(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length > NAME_MOST) throw new PoolConfigError(`${what}: name must be a string of at most ${NAME_MOST} characters`);
  return v;
}

/// The desired state as put (§2.2), or PoolConfigError why not: every field known and of its shape (no field the
/// contract does not name, so nothing like a credential is ever taken in), leases only for a pool and trusted hosts
/// only for a consumer, a profile's leases one with all their targets.
export function parsePoolConfig(body: unknown): PoolConfig {
  if (!isObject(body)) throw new PoolConfigError("the pool config is a JSON object");
  only(body, ["revision", "role", "leases", "trusted_hosts"], "pool config");
  const revision = body.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw new PoolConfigError("revision must be a non-negative integer");
  const role = body.role;
  if (role !== "pool" && role !== "consumer" && role !== "none") throw new PoolConfigError("role must be pool, consumer or none");
  const leasesIn = body.leases ?? [];
  const hostsIn = body.trusted_hosts ?? [];
  if (!Array.isArray(leasesIn) || leasesIn.length > LEASES_MOST) throw new PoolConfigError(`leases must be an array of at most ${LEASES_MOST}`);
  if (!Array.isArray(hostsIn) || hostsIn.length > HOSTS_MOST) throw new PoolConfigError(`trusted_hosts must be an array of at most ${HOSTS_MOST}`);
  if (role !== "pool" && leasesIn.length > 0) throw new PoolConfigError("leases are only for a pool station");
  if (role !== "consumer" && hostsIn.length > 0) throw new PoolConfigError("trusted_hosts are only for a consumer station");
  const byProfile = new Map<string, PoolLease>();
  for (const l of leasesIn) {
    if (!isObject(l)) throw new PoolConfigError("a lease is an object");
    only(l, ["lease_id", "profile_id", "share_id", "targets"], "lease");
    if (typeof l.profile_id !== "string" || !PROFILE_ID.test(l.profile_id)) throw new PoolConfigError("lease: profile_id must be a profile id");
    if (l.share_id !== undefined && l.share_id !== null && !isShareId(l.share_id)) throw new PoolConfigError("lease: share_id must be null or sh-…");
    if (l.lease_id !== undefined && (typeof l.lease_id !== "string" || !LEASE_ID.test(l.lease_id))) throw new PoolConfigError("lease: lease_id must be an id");
    if (!Array.isArray(l.targets) || l.targets.length > TARGETS_MOST) throw new PoolConfigError(`lease: targets must be an array of at most ${TARGETS_MOST}`);
    const lease = byProfile.get(l.profile_id) ?? { profile_id: l.profile_id, share_id: null, targets: [] };
    if (l.lease_id !== undefined && lease.lease_id === undefined) lease.lease_id = l.lease_id;
    if (isShareId(l.share_id)) {
      if (lease.share_id !== null && lease.share_id !== l.share_id) throw new PoolConfigError("lease: one profile is lent as one share");
      lease.share_id = l.share_id;
    }
    for (const t of l.targets) {
      if (!isObject(t)) throw new PoolConfigError("a target is an object");
      only(t, ["workspace", "station"], "target");
      if (!isWorkspaceId(t.workspace)) throw new PoolConfigError("target: workspace must be a workspace id");
      if (!isStationId(t.station)) throw new PoolConfigError("target: station must be a 64-hex station id");
      if (!lease.targets.some((x) => x.workspace === t.workspace && x.station === t.station)) lease.targets.push({ workspace: t.workspace, station: t.station });
    }
    byProfile.set(l.profile_id, lease);
  }
  const shareIds = new Set<string>();
  for (const lease of byProfile.values()) {
    if (lease.share_id === null) continue;
    if (shareIds.has(lease.share_id)) throw new PoolConfigError("lease: two profiles cannot be lent as one share");
    shareIds.add(lease.share_id);
  }
  const hosts: PoolHostEntry[] = [];
  for (const h of hostsIn) {
    if (!isObject(h)) throw new PoolConfigError("a trusted host is an object");
    only(h, ["station", "workspace", "name", "consumer_workspace"], "trusted host");
    if (!isStationId(h.station)) throw new PoolConfigError("trusted host: station must be a 64-hex station id");
    if (!isWorkspaceId(h.workspace)) throw new PoolConfigError("trusted host: workspace must be a workspace id");
    if (h.consumer_workspace !== undefined && h.consumer_workspace !== null && !isWorkspaceId(h.consumer_workspace)) throw new PoolConfigError("trusted host: consumer_workspace must be a workspace id");
    const name = nameOf(h.name, "trusted host");
    const entry: PoolHostEntry = { station: h.station, workspace: h.workspace, ...(name !== undefined ? { name } : {}), ...(typeof h.consumer_workspace === "string" ? { consumer_workspace: h.consumer_workspace } : {}) };
    const at = hosts.findIndex((x) => x.station === entry.station && x.workspace === entry.workspace && x.consumer_workspace === entry.consumer_workspace);
    if (at >= 0) hosts[at] = entry;
    else hosts.push(entry);
  }
  return { revision, role, leases: [...byProfile.values()], trusted_hosts: hosts };
}

/// pool.json as read back (anything of another shape dropped, never a reason to fail).
export function readPoolKept(raw: unknown): PoolKept {
  const out = emptyPool();
  if (!isObject(raw)) return out;
  if (typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0) out.revision = raw.revision;
  if (raw.role === "pool" || raw.role === "consumer") out.role = raw.role;
  if (Array.isArray(raw.leases)) {
    for (const l of raw.leases) {
      if (!isObject(l) || typeof l.profile_id !== "string" || !isShareId(l.share_id) || !Array.isArray(l.targets)) continue;
      const targets = l.targets.filter((t: unknown): t is PoolTarget => isObject(t) && isWorkspaceId(t.workspace) && isStationId(t.station)).map((t: PoolTarget) => ({ workspace: t.workspace, station: t.station }));
      out.leases.push({ ...(typeof l.lease_id === "string" ? { lease_id: l.lease_id } : {}), profile_id: l.profile_id, share_id: l.share_id, targets });
    }
  }
  if (Array.isArray(raw.hosts)) {
    for (const h of raw.hosts) {
      if (!isObject(h) || !isStationId(h.station) || !isWorkspaceId(h.workspace) || (h.source !== "local" && h.source !== "member")) continue;
      out.hosts.push({ station: h.station, workspace: h.workspace, name: typeof h.name === "string" ? h.name : "", source: h.source, ...(isWorkspaceId(h.consumerWorkspace) ? { consumerWorkspace: h.consumerWorkspace } : {}) });
    }
  }
  if (isObject(raw.told)) {
    for (const [id, by] of Object.entries(raw.told)) {
      if (!isShareId(id) || !isObject(by)) continue;
      const kept: Record<string, number> = {};
      for (const [k, v] of Object.entries(by)) if (typeof v === "number" && Number.isSafeInteger(v)) kept[k] = v;
      out.told[id] = kept;
    }
  }
  if (isObject(raw.owed)) {
    for (const [id, to] of Object.entries(raw.owed)) {
      if (!isShareId(id) || !Array.isArray(to)) continue;
      const kept = to.filter((k: unknown): k is string => typeof k === "string" && k.includes("/"));
      if (kept.length > 0) out.owed[id] = [...new Set(kept)];
    }
  }
  return out;
}

/// The `(workspace, station)` a `<workspace>/<station>` key names.
export function targetOf(key: string): PoolTarget | null {
  const at = key.lastIndexOf("/");
  if (at <= 0) return null;
  const t = { workspace: key.slice(0, at), station: key.slice(at + 1) };
  return isWorkspaceId(t.workspace) && isStationId(t.station) ? t : null;
}

/// What the local status socket reports of an account (§2.3 `health`), from what the accounts last found of it.
export type PoolHealth = "ok" | "needs_signin" | "restricted" | "quota_exhausted" | "error" | "unknown";
export function poolHealth(check: Json, quota: Json): PoolHealth {
  if (isObject(quota) && quota.state === "blocked") return "restricted";
  const state = isObject(check) ? check.state : undefined;
  if (state === "login") return "needs_signin";
  if (state === "failed") return "error";
  if (state !== "ok") return "unknown";
  const windows = isObject(quota) && Array.isArray(quota.windows) ? quota.windows : [];
  if (windows.some((w: Json) => typeof w?.usedPercent === "number" && w.usedPercent >= 100)) return "quota_exhausted";
  return "ok";
}

/// The most used of an allowance's windows, and when it resets (§2.3 `quota_summary`; null: nothing known).
export function quotaSummary(quota: Json): { used_pct: number; reset_at: string | null } | null {
  const windows = isObject(quota) && Array.isArray(quota.windows) ? quota.windows.filter((w: Json) => typeof w?.usedPercent === "number" && Number.isFinite(w.usedPercent)) : [];
  if (windows.length === 0) return null;
  const most = windows.reduce((a: Json, b: Json) => (b.usedPercent > a.usedPercent ? b : a));
  const at = typeof most.resetsAt === "number" && Number.isFinite(most.resetsAt) ? new Date(most.resetsAt).toISOString() : null;
  return { used_pct: Math.max(0, Math.min(100, Math.round(most.usedPercent))), reset_at: at };
}

/// What stations of other workspaces reach and are answered (mesh/peer.ts `Outside`, jobs/remote.ts `setOutside`):
/// chats shared across workspaces (xshare/index.ts) and the account pool (`OUTSIDE_SHARE_METHODS`, share/index.ts),
/// each by its own word; the pool's part none while the station starts.
export type OutsideParts = {
  xshare: { reaches(target: string, workspace: string): boolean; outside(peer: string, request: unknown, workspace?: string): Promise<Json> };
  pool: () => { reachesOutside(target: string, workspace: string): boolean; handleOutside(peer: string, request: Json, workspace?: string): Promise<Json> } | null;
};
export function composeOutside({ xshare, pool }: OutsideParts) {
  return {
    reaches: (target: string, workspace: string) => xshare.reaches(target, workspace) || pool()?.reachesOutside(target, workspace) === true,
    handle: (peer: string, request: unknown, workspace?: string): Promise<Json> => {
      const method = isObject(request) ? request.method : undefined;
      if (typeof method !== "string" || !OUTSIDE_SHARE_METHODS.has(method)) return xshare.outside(peer, request, workspace);
      const p = pool();
      return p === null ? Promise.reject(new Error("station is starting")) : p.handleOutside(peer, request, workspace);
    },
  };
}

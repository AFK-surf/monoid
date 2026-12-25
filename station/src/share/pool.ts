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
// - A lease may name a whole workspace (`{ workspace, station: "*", scope }`): every whole station of it (`all`), or
//   each that takes automatically assigned chats (`whitelist`, as it says in each ask: `accept_auto_chats`). Such a
//   station shows the cloud's word that it is one of that workspace (`proof`, its membership token, mesh/credential.ts
//   `verifyMembership`) with each ask, and is kept as heard (`heard`), a target of every lease naming its workspace
//   from then on, so what changes is told it and a workspace taken off is owed its `gone` as a named one is. A consumer asks each pool it trusts what it
//   may borrow (`share.list`) as its trust, its whitelist or its workspaces change, taking what is listed and dropping
//   the rest of that pool's for that workspace.
// - The pool hosts a workspace trusts are kept level among its stations (`share.poolHosts`): one newest record of the
//   machines' consoles' (`console`, a status socket's `workspace_trusted_hosts`) and one of its managers' (`member`),
//   never of another workspace. A machine's own `trusted_hosts` stay its own (`local`), never told; a machine its
//   console paused (`role` none and no `workspace_trusted_hosts` said) borrows from no console's record (`paused`).

import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { isPoolIpLiteral, isPoolProxyUrl, isPoolTimezone, parsePoolLoginDirective, POOL_LOGIN_DIRECTIVES_MOST, type PoolLoginDirective, PoolLoginRefused, redactPoolProxyUrl } from "./pool-login.ts";
export { isPoolIpLiteral, isPoolProxyUrl, redactPoolProxyUrl };

type Json = any;

/// Notices a pool station tells a consumer (each with `from` and `pool: true`).
export const POOL_HOST_TELLS = new Set(["share.changed", "share.slots", "share.copilotInvalidate"]);
/// What a consumer asks of a pool station (each with `as`): never `share.take`, `share.borrow`, `share.put`,
/// `share.autoChats`, nor anything of a skill.
export const POOL_CONSUMER_ASKS = new Set([
  "share.list", "share.version", "share.get", "share.lend", "share.status", "share.slotClaim", "share.slotRelease", "share.slotRenew", "share.copilotLease", "share.quotaReset",
]);
/// Every `share.*` method a station of another workspace may send over `outside` (mesh/peer.ts), the rest staying
/// xshare's (xshare/index.ts).
export const OUTSIDE_SHARE_METHODS = new Set([...POOL_HOST_TELLS, ...POOL_CONSUMER_ASKS, "share.poolTake"]);

export type PoolRole = "pool" | "consumer" | "none";
export type ProfileMode = "standard" | "console_only";
/// `station` "*": every whole station of `workspace` (`scope` `all`) or each on its whitelist (`whitelist`).
export type PoolScope = "whitelist" | "all";
export type PoolTarget = { workspace: string; station: string; scope?: PoolScope };
export const ZONE = "*";
export const isZone = (t: PoolTarget) => t.station === ZONE;
export type PoolLease = { lease_id?: string; profile_id: string; share_id: string | null; targets: PoolTarget[] };
export type PoolHostEntry = { station: string; workspace: string; name?: string; consumer_workspace?: string };
export const POOL_PROFILE_OPS_MOST = 64;
export const POOL_PROFILE_OPS_KEPT = 256;
export const POOL_PROFILE_NAME_MOST = 200;
export const POOL_APPLIED_OPS_STATE_MOST = 64;
export const POOL_ACCOUNT_EGRESS_MOST = 512;
export const POOL_ACCOUNT_EGRESS_HOSTS_MOST = 32;
export const POOL_MOVE_OPS_MOST = 16;
export const POOL_MOVE_ACCEPTS_MOST = 16;
export const POOL_MOVE_RESULTS_KEPT = 64;
export const POOL_MOVE_RESULTS_STATE_MOST = 32;
export type PoolProfileOp = { id: string; profile_id: string; name?: string; enabled?: boolean };
export type PoolAccountEgress = { source_ip?: string; dns_server?: string; hosts?: string[]; proxy_url?: string; cgroup_path?: string; timezone?: string };
export type PoolMoveAccept = { id: string; from_station: string; from_workspace: string; source_profile_id: string; runtime?: string; egress?: PoolAccountEgress };
export type PoolMoveOp = { id: string; profile_id: string; to_station: string; to_workspace: string };
export type PoolMoveResult = { id: string; state: "done"; target_profile_id: string } | { id: string; state: "failed"; error: string };

const EGRESS_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
export const isPoolEgressHost = (v: unknown): v is string =>
  typeof v === "string" && v.length >= 1 && v.length <= 253 && EGRESS_HOST.test(v) && !v.includes("..");

/// Strict Linux cgroup v2 directory path (`^/sys/fs/cgroup/[A-Za-z0-9_.@/-]{1,200}$`, allowing systemd `user@<uid>.service`, no `..`).
const EGRESS_CGROUP_PATH = /^\/sys\/fs\/cgroup\/[A-Za-z0-9_.@/-]{1,200}$/;
export const isPoolCgroupPath = (v: unknown): v is string =>
  typeof v === "string" && EGRESS_CGROUP_PATH.test(v) && !v.includes("..");

/// The desired state the machine's agent puts (DESIGN-CONTRACT §2.2): `trusted_hosts` this station's own alone,
/// `workspace_trusted_hosts` (none: not said) those its whole workspace trusts as console
/// `workspace_trusted_hosts_owner`'s, kept level among its stations; `login` / `logins`, the console's sign-ins on
/// this pool station as it wants them now (pool-login.ts), never kept with the rest; `profile_ops`, idempotent
/// account rename / enable / disable ops for pool profiles; `account_egress` / `egress_strict`, optional per-account
/// outbound `bind(source_ip)` mapping and fail-closed strictness.
export type PoolConfig = { revision: number; role: PoolRole; profile_mode?: ProfileMode; leases: PoolLease[]; trusted_hosts: PoolHostEntry[]; workspace_trusted_hosts?: PoolHostEntry[]; workspace_trusted_hosts_owner?: string; login?: PoolLoginDirective; logins?: PoolLoginDirective[]; profile_ops?: PoolProfileOp[]; account_egress?: Record<string, PoolAccountEgress>; egress_strict?: boolean; move_accepts?: PoolMoveAccept[]; move_ops?: PoolMoveOp[] };

/// A pool station a consumer takes leases from: `source` `local` (the machine's agent, status socket) or `member` (a
/// manager of the workspace, admin API); `consumerWorkspace`, the workspace of this station's it lends to (none: the
/// home one).
export type PoolHost = { station: string; workspace: string; name: string; source: "local" | "member"; consumerWorkspace?: string };

/// One newest record of the pool hosts a workspace trusts, by whom (a console's, by its owner, put on a station's
/// status socket; `member`: by a manager of it): written `at` (ms) by `station`, the later (then the greater station)
/// standing, signed by that station's key (`sig`, hex: `hostRecordMessage`), so a station passing it on cannot change
/// it nor make one of another's. Only a whole station of the workspace its lock lets in writes one (a rig asks nothing
/// of a station), as the workspace's owners and admins put it there.
export type PoolHostRecord = { at: number; station: string; hosts: { station: string; workspace: string; name: string }[]; sig: string };
export type PoolHostRecords = { consoles?: Record<string, PoolHostRecord>; member?: PoolHostRecord };
/// The most consoles' records a workspace keeps (those written longest ago let go), the console's owner said by
/// `workspace_trusted_hosts_owner` ("default" where none is said), at most POOL_OWNER_MOST characters.
export const POOL_CONSOLES_MOST = 16;
export const POOL_OWNER_MOST = 64;
export const POOL_DEFAULT_OWNER = "default";
/// How far ahead of this station's clock a record's `at` may be (one further would stand over every later one).
export const POOL_RECORD_AHEAD_MS = 5 * 60_000;

/// A station of another workspace heard with the cloud's word that it is one of it (`heard`): whether it last said it
/// takes automatically assigned chats (`auto`), which a `whitelist` lease lends by, and when that word ends (`exp`,
/// seconds): past it the station is lent nothing until it shows a word again (its leaving the workspace ends it).
export type PoolKnown = { auto: boolean; exp: number };

/// What the pool keeps (<data>/share/pool.json, 0600): the config as last put, the leases with their share ids,
/// the hosts trusted (`hosts`, as `local`, `paused` and `records` make them: `hostsOf`), this machine's own
/// (`local`, its console's `trusted_hosts`), whether its console paused it (`paused`), which version each target was told (`told`, by share and
/// `<workspace>/<station>`), the targets still owed a `gone` (`owed`, by share), every station of another workspace
/// that showed the cloud's word that it is one of it (`heard`, by workspace and station: each lease naming that whole
/// workspace lends to it, one made later too, as it would never ask again by itself) and each workspace's records of
/// its pool hosts (`records`).
export type PoolKept = {
  revision: number;
  role: PoolRole;
  profile_mode: ProfileMode;
  leases: { lease_id?: string; profile_id: string; share_id: string; targets: PoolTarget[] }[];
  hosts: PoolHost[];
  told: Record<string, Record<string, number>>;
  owed: Record<string, string[]>;
  heard: Record<string, Record<string, PoolKnown>>;
  records: Record<string, PoolHostRecords>;
  local: PoolHost[];
  paused: boolean;
  /// The consoles' records this machine's own console keeps, by workspace (owners): never taken from another station.
  owned: Record<string, string[]>;
  /// A config to or from a pool not written (`poolMeet`): nothing borrowed until one is, a start between them too.
  borrowBlocked?: boolean;
  /// A pool.json from before records: its managers' hosts, kept until this station is known to make them a record.
  legacyHosts?: PoolHost[];
  /// Recent `profile_ops` ids already applied on this pool station (capped at POOL_PROFILE_OPS_KEPT).
  applied_profile_ops: string[];
  /// Optional per-profile outbound `source_ip` (and optional `dns_server`) binding for pool accounts.
  account_egress?: Record<string, PoolAccountEgress>;
  /// When true on a pool station, fail closed if a profile has no valid `source_ip` binding.
  egress_strict?: boolean;
  /// Armed incoming pool account move authorizations (`share.poolTake`).
  move_accepts?: PoolMoveAccept[];
  /// Desired outgoing pool account moves (`share.poolTake`).
  move_ops?: PoolMoveOp[];
  /// Completed or failed target-side move receipts (capped at POOL_MOVE_RESULTS_KEPT).
  move_accept_results?: PoolMoveResult[];
  /// Completed or failed source-side move receipts (capped at POOL_MOVE_RESULTS_KEPT).
  move_results?: PoolMoveResult[];
};

/// The most stations of other workspaces a pool keeps as heard (`heard`), the oldest let go past it.
export const POOL_HEARD_MOST = 4096;

export const emptyPool = (): PoolKept => ({ revision: 0, role: "none", profile_mode: "standard", leases: [], hosts: [], told: {}, owed: {}, heard: {}, records: {}, local: [], paused: false, owned: {}, applied_profile_ops: [] });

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
const PROFILE_OP_ID = /^[0-9A-Za-z_.:-]{1,128}$/;
const LEASE_ID = PROFILE_ID;
const NAME_MOST = 120;
const LEASES_MOST = 512;
const TARGETS_MOST = 256;
const HOSTS_MOST = 64;
export const POOL_HOSTS_MOST = HOSTS_MOST;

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

/// The most stations an account's `active_targets` names (monoid-machine takes 256), those a lease names first, then
/// those of whole workspaces by workspace and station; `workspace_counts` says how many of each whole workspace were
/// told, at most POOL_COUNTS_MOST of them; and the state as a whole is kept within POOL_STATE_BUDGET bytes (the console
/// refuses one of 512 KiB).
export const POOL_TARGETS_MOST = 256;
export const POOL_COUNTS_MOST = 64;
export const POOL_STATE_BUDGET = 460 * 1024;
/// A station a lease lends to as `active_targets` says it: `via_workspace` where a whole workspace's target of the lease
/// lends to it now (named by the lease too or not).
export type SaidTarget = { workspace: string; station: string; told_version: number | null; via_workspace?: true };

/// An account's `active_targets`: those its lease names (in its order), then those of whole workspaces alone, the told
/// first, then by workspace and station; POOL_TARGETS_MOST at most.
export function targetsSaid(named: SaidTarget[], zone: SaidTarget[]): SaidTarget[] {
  return [...named, ...bySaid(zone)].slice(0, POOL_TARGETS_MOST);
}

/// Stations told first, then by workspace and station.
function bySaid(ts: SaidTarget[]): SaidTarget[] {
  return [...ts].sort((a, b) => (a.told_version === null) !== (b.told_version === null) ? (a.told_version === null ? 1 : -1) : a.workspace < b.workspace ? -1 : a.workspace > b.workspace ? 1 : a.station < b.station ? -1 : a.station > b.station ? 1 : 0);
}

/// An account's `named_told` (none where none of them was told): which stations its lease names were told, in the
/// lease's order, whatever `active_targets` names: the first 16 hex of the SHA-256 of those stations (each
/// `<workspace>\0<station>`, one a line) to say which list it is of, then a bit a station (`1 << (i & 7)` of byte
/// `i >> 3`), in hex (Pion `pool_named_told`).
export function namedTold(named: SaidTarget[]): string | undefined {
  if (named.length === 0 || !named.some((t) => t.told_version !== null)) return undefined;
  const digest = createHash("sha256").update(named.map((t) => `${t.workspace}\0${t.station}`).join("\n"), "utf8").digest("hex").slice(0, 16);
  const bits = new Uint8Array(Math.ceil(named.length / 8));
  named.forEach((t, i) => {
    if (t.told_version !== null) bits[i >> 3]! |= 1 << (i & 7);
  });
  return `${digest}:${Buffer.from(bits).toString("hex")}`;
}

/// An account's `workspace_counts` (none where none was told): for each whole workspace its lease names, how many
/// stations a target of it lends to now (`via_workspace`, named by the lease too or not, each once) were told.
export function workspaceCounts(all: SaidTarget[]): { workspace: string; told: number }[] | undefined {
  const told = new Map<string, Set<string>>();
  for (const t of all) if (t.via_workspace === true && t.told_version !== null) (told.get(t.workspace) ?? told.set(t.workspace, new Set()).get(t.workspace)!).add(t.station);
  if (told.size === 0) return undefined;
  return [...told].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, POOL_COUNTS_MOST).map(([workspace, st]) => ({ workspace, told: st.size }));
}

/// The pool's state kept within POOL_STATE_BUDGET bytes of JSON (UTF-8), whatever it says (Pion
/// `pool_state_budgeted`). Within it, it is left as it is. Over it, each account's `active_targets` names only the
/// stations told by a whole workspace's target (`via_workspace`; those its lease names are all said in `named_told`),
/// then, each step only while still over: fewer of them, one an account at the least; no `plan`, `workspace_name`, `station_name`, `check_text`; `label` and
/// `email` cut to 48 characters, then none; no `quota_summary`; a pool's `borrowed_leases` none; within it now, as many
/// of those stations again as fit (sought by halves). Else, against what nothing above brings within it: none of them,
/// fewer `borrowed_leases`, fewer `workspace_counts` an account, no `named_told`, fewer accounts.
/// `said`: each account's stations, named and of whole workspaces alone.
export function poolStateWithin(out: { role?: string; workspace_name?: string; station_name?: string; accounts: Json[]; borrowed_leases?: Json[]; pending_revocations?: Json[]; logins?: Json[]; applied_profile_ops?: string[] }, said: Map<Json, { named: SaidTarget[]; zone: SaidTarget[] }>): void {
  const over = () => Buffer.byteLength(JSON.stringify(out)) > POOL_STATE_BUDGET;
  if (!over()) return;
  const told = new Map<Json, SaidTarget[]>();
  for (const [account, z] of said) {
    const seen = new Set<string>();
    told.set(account, bySaid([...z.named, ...z.zone].filter((t) => t.via_workspace === true && t.told_version !== null && !seen.has(targetKey(t)) && seen.add(targetKey(t)) !== undefined)).slice(0, POOL_TARGETS_MOST));
  }
  for (const a of out.accounts) if (!told.has(a)) a.active_targets = [];
  const most = Math.max(0, ...[...told.values()].map((ts) => ts.length));
  let zone = most;
  const say = (n: number) => {
    zone = n;
    for (const [account, ts] of told) account.active_targets = ts.slice(0, n);
  };
  say(most);
  while (zone > 1 && over()) say(Math.max(1, Math.floor(zone / 2)));
  const each = (f: (a: Json) => void) => {
    if (over()) for (const a of out.accounts) f(a);
  };
  each((a) => delete a.plan);
  if (over()) delete out.workspace_name;
  if (over()) delete out.station_name;
  each((a) => (a.check_text = null));
  each((a) => {
    a.label = clipped(a.label, 48);
    if (typeof a.email === "string") a.email = clipped(a.email, 48);
  });
  each((a) => {
    a.label = "";
    a.email = null;
  });
  each((a) => (a.quota_summary = null));
  if (over() && out.role === "pool" && Array.isArray(out.borrowed_leases)) out.borrowed_leases = [];
  if (!over()) {
    // (as many of those stations again as the room made fits: the least over, the most within)
    let fits = zone;
    let more = most + 1;
    while (more - fits > 1) {
      const n = Math.floor((fits + more) / 2);
      say(n);
      if (over()) more = n;
      else fits = n;
    }
    say(fits);
    return;
  }
  say(0);
  while (over() && Array.isArray(out.borrowed_leases) && out.borrowed_leases.length > 0) out.borrowed_leases = out.borrowed_leases.slice(0, Math.floor(out.borrowed_leases.length / 2));
  while (over() && Array.isArray(out.pending_revocations) && out.pending_revocations.length > 0) {
    const half = Math.floor(out.pending_revocations.length / 2);
    if (half === 0) delete out.pending_revocations;
    else out.pending_revocations = out.pending_revocations.slice(0, half);
  }
  let counts = POOL_COUNTS_MOST;
  while (over() && counts > 0) {
    counts = Math.floor(counts / 2);
    for (const a of out.accounts) if (Array.isArray(a.workspace_counts)) a.workspace_counts = a.workspace_counts.slice(0, counts);
  }
  each((a) => delete a.named_told);
  while (over() && out.accounts.length > 0) out.accounts = out.accounts.slice(0, Math.floor(out.accounts.length / 2));
  while (over() && Array.isArray(out.applied_profile_ops) && out.applied_profile_ops.length > 0) {
    out.applied_profile_ops = out.applied_profile_ops.slice(Math.ceil(out.applied_profile_ops.length / 2));
  }
  while (over() && Array.isArray(out.logins) && out.logins.length > 0) {
    out.logins = out.logins.slice(0, Math.floor(out.logins.length / 2));
  }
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
  only(body, ["revision", "role", "profile_mode", "leases", "trusted_hosts", "workspace_trusted_hosts", "workspace_trusted_hosts_owner", "login", "logins", "profile_ops", "account_egress", "egress_strict", "move_accepts", "move_ops"], "pool config");
  const hasLogin = body.login !== undefined && body.login !== null;
  const hasLogins = body.logins !== undefined && body.logins !== null;
  if (hasLogin && hasLogins) throw new PoolConfigError("give login or logins, not both");
  let login: PoolLoginDirective | undefined;
  let logins: PoolLoginDirective[] | undefined;
  if (hasLogin) {
    try {
      login = parsePoolLoginDirective(body.login);
    } catch (e) {
      throw new PoolConfigError(e instanceof PoolLoginRefused ? e.message : "login is not of its shape");
    }
  }
  if (hasLogins) {
    if (!Array.isArray(body.logins) || body.logins.length > POOL_LOGIN_DIRECTIVES_MOST) {
      throw new PoolConfigError(`logins must be an array of at most ${POOL_LOGIN_DIRECTIVES_MOST}`);
    }
    const parsed: PoolLoginDirective[] = [];
    const seenIds = new Set<string>();
    for (const item of body.logins) {
      let d: PoolLoginDirective;
      try {
        d = parsePoolLoginDirective(item);
      } catch (e) {
        throw new PoolConfigError(e instanceof PoolLoginRefused ? e.message : "logins: item is not of its shape");
      }
      if (seenIds.has(d.id)) throw new PoolConfigError(`logins: duplicate id ${d.id}`);
      seenIds.add(d.id);
      parsed.push(d);
    }
    logins = parsed;
  }
  const owner = body.workspace_trusted_hosts_owner;
  if (owner !== undefined && (typeof owner !== "string" || owner.length < 1 || owner.length > POOL_OWNER_MOST)) throw new PoolConfigError(`workspace_trusted_hosts_owner must be a string of 1 to ${POOL_OWNER_MOST} characters`);
  const revision = body.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw new PoolConfigError("revision must be a non-negative integer");
  const role = body.role;
  if (role !== "pool" && role !== "consumer" && role !== "none") throw new PoolConfigError("role must be pool, consumer or none");
  let profileMode: ProfileMode | undefined;
  if (body.profile_mode !== undefined && body.profile_mode !== null) {
    if (body.profile_mode !== "standard" && body.profile_mode !== "console_only") {
      throw new PoolConfigError("profile_mode must be standard or console_only");
    }
    profileMode = body.profile_mode;
  }
  if (role === "pool" && profileMode === "console_only") {
    throw new PoolConfigError("profile_mode console_only is not allowed for a pool station");
  }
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
      only(t, ["workspace", "station", "scope"], "target");
      if (!isWorkspaceId(t.workspace)) throw new PoolConfigError("target: workspace must be a workspace id");
      if (t.station === ZONE) {
        if (t.scope !== "whitelist" && t.scope !== "all") throw new PoolConfigError("target: a whole workspace's scope must be whitelist or all");
      } else {
        if (!isStationId(t.station)) throw new PoolConfigError("target: station must be a 64-hex station id or *");
        if (t.scope !== undefined) throw new PoolConfigError("target: scope is only for a whole workspace (station *)");
      }
      const had = lease.targets.find((x) => x.workspace === t.workspace && x.station === t.station);
      if (had !== undefined) {
        if (had.scope !== t.scope) throw new PoolConfigError("target: a whole workspace is lent one way");
        continue;
      }
      lease.targets.push({ workspace: t.workspace, station: t.station, ...(t.station === ZONE ? { scope: t.scope as PoolScope } : {}) });
    }
    byProfile.set(l.profile_id, lease);
  }
  const shareIds = new Set<string>();
  for (const lease of byProfile.values()) {
    if (lease.share_id === null) continue;
    if (shareIds.has(lease.share_id)) throw new PoolConfigError("lease: two profiles cannot be lent as one share");
    shareIds.add(lease.share_id);
  }
  const hosts = parseHosts(hostsIn, "trusted host");
  let zone: PoolHostEntry[] | undefined;
  if (body.workspace_trusted_hosts !== undefined) {
    const zoneIn = body.workspace_trusted_hosts;
    if (!Array.isArray(zoneIn) || zoneIn.length > HOSTS_MOST) throw new PoolConfigError(`workspace_trusted_hosts must be an array of at most ${HOSTS_MOST}`);
    if (role !== "consumer" && zoneIn.length > 0) throw new PoolConfigError("workspace_trusted_hosts are only for a consumer station");
    zone = parseHosts(zoneIn, "workspace trusted host");
    const all = new Set([...hosts, ...zone].map((h) => `${h.consumer_workspace ?? ""}/${h.workspace}/${h.station}`));
    if (all.size > HOSTS_MOST) throw new PoolConfigError(`trusted_hosts and workspace_trusted_hosts name at most ${HOSTS_MOST} together`);
  }
  let profileOps: PoolProfileOp[] | undefined;
  if (body.profile_ops !== undefined && body.profile_ops !== null) {
    if (!Array.isArray(body.profile_ops) || body.profile_ops.length > POOL_PROFILE_OPS_MOST) {
      throw new PoolConfigError(`profile_ops must be an array of at most ${POOL_PROFILE_OPS_MOST}`);
    }
    if (role !== "pool" && body.profile_ops.length > 0) {
      throw new PoolConfigError("profile_ops are only for a pool station");
    }
    const ops: PoolProfileOp[] = [];
    const seenOpIds = new Set<string>();
    for (const rawOp of body.profile_ops) {
      if (!isObject(rawOp)) throw new PoolConfigError("a profile_op is an object");
      only(rawOp, ["id", "profile_id", "name", "enabled"], "profile_op");
      if (typeof rawOp.id !== "string" || !PROFILE_OP_ID.test(rawOp.id)) throw new PoolConfigError("profile_op: id must be an id of at most 128 characters");
      if (seenOpIds.has(rawOp.id)) throw new PoolConfigError(`profile_op: duplicate id ${rawOp.id}`);
      seenOpIds.add(rawOp.id);
      if (typeof rawOp.profile_id !== "string" || !PROFILE_ID.test(rawOp.profile_id)) throw new PoolConfigError("profile_op: profile_id must be a profile id");
      const hasName = rawOp.name !== undefined;
      const hasEnabled = rawOp.enabled !== undefined;
      if (!hasName && !hasEnabled) throw new PoolConfigError("profile_op: give name or enabled");
      let name: string | undefined;
      if (hasName) {
        if (typeof rawOp.name !== "string") throw new PoolConfigError(`profile_op: name must be a string of 1 to ${POOL_PROFILE_NAME_MOST} characters`);
        const trimmed = rawOp.name.trim();
        if (trimmed.length < 1 || trimmed.length > POOL_PROFILE_NAME_MOST) {
          throw new PoolConfigError(`profile_op: name must be a string of 1 to ${POOL_PROFILE_NAME_MOST} characters`);
        }
        name = trimmed;
      }
      let enabled: boolean | undefined;
      if (hasEnabled) {
        if (typeof rawOp.enabled !== "boolean") throw new PoolConfigError("profile_op: enabled must be a boolean");
        enabled = rawOp.enabled;
      }
      ops.push({ id: rawOp.id, profile_id: rawOp.profile_id, ...(name !== undefined ? { name } : {}), ...(enabled !== undefined ? { enabled } : {}) });
    }
    profileOps = ops;
  }
  let egressStrict: boolean | undefined;
  if (body.egress_strict !== undefined && body.egress_strict !== null) {
    if (typeof body.egress_strict !== "boolean") throw new PoolConfigError("egress_strict must be a boolean");
    egressStrict = body.egress_strict;
  }
  let accountEgress: Record<string, PoolAccountEgress> | undefined;
  if (body.account_egress !== undefined && body.account_egress !== null) {
    if (!isObject(body.account_egress)) throw new PoolConfigError("account_egress must be a JSON object");
    const entries = Object.entries(body.account_egress);
    if (entries.length > POOL_ACCOUNT_EGRESS_MOST) throw new PoolConfigError(`account_egress must have at most ${POOL_ACCOUNT_EGRESS_MOST} entries`);
    const parsed: Record<string, PoolAccountEgress> = {};
    for (const [pid, raw] of entries) {
      if (!PROFILE_ID.test(pid)) throw new PoolConfigError("account_egress: key must be a profile id");
      parsed[pid] = parseAccountEgressEntry(raw, "account_egress");
    }
    if (entries.length > 0) accountEgress = parsed;
  }
  const moveAccepts = parseMoveAccepts(body.move_accepts, role);
  const moveOps = parseMoveOps(body.move_ops, role);
  return { revision, role, ...(profileMode !== undefined ? { profile_mode: profileMode } : {}), leases: [...byProfile.values()], trusted_hosts: hosts, ...(zone !== undefined ? { workspace_trusted_hosts: zone } : {}), ...(typeof owner === "string" ? { workspace_trusted_hosts_owner: owner } : {}), ...(login !== undefined ? { login } : {}), ...(logins !== undefined ? { logins } : {}), ...(profileOps !== undefined ? { profile_ops: profileOps } : {}), ...(accountEgress !== undefined ? { account_egress: accountEgress } : {}), ...(egressStrict !== undefined ? { egress_strict: egressStrict } : {}), ...(moveAccepts !== undefined ? { move_accepts: moveAccepts } : {}), ...(moveOps !== undefined ? { move_ops: moveOps } : {}) };
}

const MOVE_RUNTIME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function parseAccountEgressEntry(raw: unknown, what: string): PoolAccountEgress {
  if (!isObject(raw)) throw new PoolConfigError(`${what}: entry must be an object`);
  only(raw, ["source_ip", "dns_server", "hosts", "proxy_url", "cgroup_path", "timezone"], what);
  let sourceIp: string | undefined;
  if (raw.source_ip !== undefined && raw.source_ip !== null) {
    if (!isPoolIpLiteral(raw.source_ip)) throw new PoolConfigError(`${what}: source_ip must be a valid IPv4 or IPv6 literal`);
    sourceIp = raw.source_ip;
  }
  let proxyUrl: string | undefined;
  if (raw.proxy_url !== undefined && raw.proxy_url !== null) {
    if (!isPoolProxyUrl(raw.proxy_url)) throw new PoolConfigError(`${what}: proxy_url must be a valid http:// private or loopback IP literal URL with port`);
    proxyUrl = raw.proxy_url;
  }
  let cgroupPath: string | undefined;
  if (raw.cgroup_path !== undefined && raw.cgroup_path !== null) {
    if (!isPoolCgroupPath(raw.cgroup_path)) throw new PoolConfigError(`${what}: cgroup_path must be a valid /sys/fs/cgroup/ path`);
    cgroupPath = raw.cgroup_path;
  }
  if (sourceIp === undefined && proxyUrl === undefined) {
    throw new PoolConfigError(`${what}: source_ip or proxy_url is required`);
  }
  let dnsServer: string | undefined;
  if (raw.dns_server !== undefined && raw.dns_server !== null) {
    if (!isPoolIpLiteral(raw.dns_server)) throw new PoolConfigError(`${what}: dns_server must be a valid IPv4 or IPv6 literal`);
    if (sourceIp === undefined) throw new PoolConfigError(`${what}: dns_server requires source_ip`);
    if (sourceIp.includes(":") !== raw.dns_server.includes(":")) throw new PoolConfigError(`${what}: source_ip and dns_server must use the same IP family`);
    dnsServer = raw.dns_server;
  }
  let hosts: string[] | undefined;
  if (raw.hosts !== undefined && raw.hosts !== null) {
    if (!Array.isArray(raw.hosts)) throw new PoolConfigError(`${what}: hosts must be an array of hostnames`);
    if (raw.hosts.length > POOL_ACCOUNT_EGRESS_HOSTS_MOST) {
      throw new PoolConfigError(`${what}: hosts must have at most ${POOL_ACCOUNT_EGRESS_HOSTS_MOST} entries`);
    }
    const keptHosts: string[] = [];
    const seenHosts = new Set<string>();
    for (const h of raw.hosts) {
      if (!isPoolEgressHost(h)) throw new PoolConfigError(`${what}: hosts entries must be lowercase DNS hostnames`);
      if (!seenHosts.has(h)) {
        seenHosts.add(h);
        keptHosts.push(h);
      }
    }
    if (keptHosts.length > 0) hosts = keptHosts;
  }
  let timezone: string | undefined;
  if (raw.timezone !== undefined && raw.timezone !== null) {
    if (!isPoolTimezone(raw.timezone)) throw new PoolConfigError(`${what}: timezone must be a valid IANA timezone identifier`);
    timezone = raw.timezone;
  }
  return {
    ...(sourceIp !== undefined ? { source_ip: sourceIp } : {}),
    ...(proxyUrl !== undefined ? { proxy_url: proxyUrl } : {}),
    ...(cgroupPath !== undefined ? { cgroup_path: cgroupPath } : {}),
    ...(dnsServer !== undefined ? { dns_server: dnsServer } : {}),
    ...(hosts !== undefined ? { hosts } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
  };
}

function parseMoveAccepts(raw: unknown, role: PoolRole): PoolMoveAccept[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > POOL_MOVE_ACCEPTS_MOST) {
    throw new PoolConfigError(`move_accepts must be an array of at most ${POOL_MOVE_ACCEPTS_MOST}`);
  }
  if (role !== "pool" && raw.length > 0) throw new PoolConfigError("move_accepts are only for a pool station");
  const out: PoolMoveAccept[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObject(item)) throw new PoolConfigError("a move_accept is an object");
    only(item, ["id", "from_station", "from_workspace", "source_profile_id", "runtime", "egress"], "move_accept");
    if (typeof item.id !== "string" || !PROFILE_OP_ID.test(item.id)) throw new PoolConfigError("move_accept: id must be an id of at most 128 characters");
    if (seen.has(item.id)) throw new PoolConfigError(`move_accept: duplicate id ${item.id}`);
    seen.add(item.id);
    if (!isStationId(item.from_station)) throw new PoolConfigError("move_accept: from_station must be a 64-hex station id");
    if (!isWorkspaceId(item.from_workspace)) throw new PoolConfigError("move_accept: from_workspace must be a workspace id");
    if (typeof item.source_profile_id !== "string" || !PROFILE_ID.test(item.source_profile_id)) throw new PoolConfigError("move_accept: source_profile_id must be a profile id");
    let runtime: string | undefined;
    if (item.runtime !== undefined && item.runtime !== null) {
      if (typeof item.runtime !== "string" || !MOVE_RUNTIME.test(item.runtime)) throw new PoolConfigError("move_accept: runtime must be a supported runtime id");
      runtime = item.runtime;
    }
    const egress = item.egress !== undefined && item.egress !== null ? parseAccountEgressEntry(item.egress, "move_accept.egress") : undefined;
    out.push({ id: item.id, from_station: item.from_station, from_workspace: item.from_workspace, source_profile_id: item.source_profile_id, ...(runtime !== undefined ? { runtime } : {}), ...(egress !== undefined ? { egress } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function parseMoveOps(raw: unknown, role: PoolRole): PoolMoveOp[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > POOL_MOVE_OPS_MOST) {
    throw new PoolConfigError(`move_ops must be an array of at most ${POOL_MOVE_OPS_MOST}`);
  }
  if (role !== "pool" && raw.length > 0) throw new PoolConfigError("move_ops are only for a pool station");
  const out: PoolMoveOp[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObject(item)) throw new PoolConfigError("a move_op is an object");
    only(item, ["id", "profile_id", "to_station", "to_workspace"], "move_op");
    if (typeof item.id !== "string" || !PROFILE_OP_ID.test(item.id)) throw new PoolConfigError("move_op: id must be an id of at most 128 characters");
    if (seen.has(item.id)) throw new PoolConfigError(`move_op: duplicate id ${item.id}`);
    seen.add(item.id);
    if (typeof item.profile_id !== "string" || !PROFILE_ID.test(item.profile_id)) throw new PoolConfigError("move_op: profile_id must be a profile id");
    if (!isStationId(item.to_station)) throw new PoolConfigError("move_op: to_station must be a 64-hex station id");
    if (!isWorkspaceId(item.to_workspace)) throw new PoolConfigError("move_op: to_workspace must be a workspace id");
    out.push({ id: item.id, profile_id: item.profile_id, to_station: item.to_station, to_workspace: item.to_workspace });
  }
  return out.length > 0 ? out : undefined;
}

function readMoveResults(raw: unknown): PoolMoveResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: PoolMoveResult[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== "string" || !PROFILE_OP_ID.test(item.id) || seen.has(item.id)) continue;
    if (item.state === "done" && typeof item.target_profile_id === "string" && PROFILE_ID.test(item.target_profile_id)) {
      seen.add(item.id);
      kept.push({ id: item.id, state: "done", target_profile_id: item.target_profile_id });
    } else if (item.state === "failed" && typeof item.error === "string") {
      seen.add(item.id);
      kept.push({ id: item.id, state: "failed", error: item.error.slice(0, 300) });
    }
  }
  return kept.length > 0 ? kept.slice(-POOL_MOVE_RESULTS_KEPT) : undefined;
}

function parseHosts(hostsIn: unknown[], what: string): PoolHostEntry[] {
  const hosts: PoolHostEntry[] = [];
  for (const h of hostsIn) {
    if (!isObject(h)) throw new PoolConfigError(`a ${what} is an object`);
    only(h, ["station", "workspace", "name", "consumer_workspace"], what);
    if (!isStationId(h.station)) throw new PoolConfigError(`${what}: station must be a 64-hex station id`);
    if (!isWorkspaceId(h.workspace)) throw new PoolConfigError(`${what}: workspace must be a workspace id`);
    if (h.consumer_workspace !== undefined && h.consumer_workspace !== null && !isWorkspaceId(h.consumer_workspace)) throw new PoolConfigError(`${what}: consumer_workspace must be a workspace id`);
    const name = nameOf(h.name, what);
    const entry: PoolHostEntry = { station: h.station, workspace: h.workspace, ...(name !== undefined ? { name } : {}), ...(typeof h.consumer_workspace === "string" ? { consumer_workspace: h.consumer_workspace } : {}) };
    const at = hosts.findIndex((x) => x.station === entry.station && x.workspace === entry.workspace && x.consumer_workspace === entry.consumer_workspace);
    if (at >= 0) hosts[at] = entry;
    else hosts.push(entry);
  }
  return hosts;
}

/// pool.json as read back (anything of another shape dropped, never a reason to fail).
export function readPoolKept(raw: unknown): PoolKept {
  const out = emptyPool();
  if (!isObject(raw)) return out;
  if (typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0) out.revision = raw.revision;
  if (raw.role === "pool" || raw.role === "consumer") out.role = raw.role;
  if (raw.profile_mode === "console_only" && out.role !== "pool") out.profile_mode = "console_only";
  if (Array.isArray(raw.leases)) {
    for (const l of raw.leases) {
      if (!isObject(l) || typeof l.profile_id !== "string" || !isShareId(l.share_id) || !Array.isArray(l.targets)) continue;
      const targets = l.targets.filter((t: unknown): t is PoolTarget => isObject(t) && isWorkspaceId(t.workspace) && (isStationId(t.station) || (t.station === ZONE && (t.scope === "whitelist" || t.scope === "all"))))
        .map((t: PoolTarget) => ({ workspace: t.workspace, station: t.station, ...(t.station === ZONE ? { scope: t.scope } : {}) }));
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
  if (isObject(raw.heard)) {
    for (const [ws, by] of Object.entries(raw.heard)) {
      if (!isWorkspaceId(ws) || !isObject(by)) continue;
      const kept: Record<string, PoolKnown> = {};
      for (const [station, v] of Object.entries(by)) if (isStationId(station) && isObject(v)) kept[station] = { auto: v.auto === true, exp: Number.isSafeInteger(v.exp) ? v.exp : 0 };
      if (Object.keys(kept).length > 0) out.heard[ws] = kept;
    }
  }
  if (Array.isArray(raw.local)) {
    for (const h of raw.local) {
      if (!isObject(h) || !isStationId(h.station) || !isWorkspaceId(h.workspace)) continue;
      out.local.push({ station: h.station, workspace: h.workspace, name: typeof h.name === "string" ? h.name : "", source: "local", ...(isWorkspaceId(h.consumerWorkspace) ? { consumerWorkspace: h.consumerWorkspace } : {}) });
    }
  }
  if (raw.paused === true) out.paused = true;
  if (raw.borrowBlocked === true) out.borrowBlocked = true;
  if (Array.isArray(raw.legacyHosts)) {
    const legacy: PoolHost[] = [];
    for (const h of raw.legacyHosts) {
      if (!isObject(h) || !isStationId(h.station) || !isWorkspaceId(h.workspace)) continue;
      legacy.push({ station: h.station, workspace: h.workspace, name: typeof h.name === "string" ? h.name : "", source: "member", ...(isWorkspaceId(h.consumerWorkspace) ? { consumerWorkspace: h.consumerWorkspace } : {}) });
    }
    if (legacy.length > 0) out.legacyHosts = legacy;
  }
  if (isObject(raw.records)) {
    for (const [ws, by] of Object.entries(raw.records)) {
      if (!isWorkspaceId(ws) || !isObject(by)) continue;
      const kept = readHostRecords(by);
      if (kept.consoles !== undefined || kept.member !== undefined) out.records[ws] = kept;
    }
  }
  if (isObject(raw.owned)) {
    for (const [ws, owners] of Object.entries(raw.owned)) {
      if (!isWorkspaceId(ws) || !Array.isArray(owners)) continue;
      const kept = owners.filter((o: unknown): o is string => typeof o === "string" && o.length >= 1 && o.length <= POOL_OWNER_MOST);
      if (kept.length > 0) out.owned[ws] = [...new Set(kept)];
    }
  }
  if (Array.isArray(raw.applied_profile_ops)) {
    const seen = new Set<string>();
    const kept: string[] = [];
    for (const id of raw.applied_profile_ops) {
      if (typeof id === "string" && PROFILE_OP_ID.test(id) && !seen.has(id)) {
        seen.add(id);
        kept.push(id);
      }
    }
    out.applied_profile_ops = kept.slice(-POOL_PROFILE_OPS_KEPT);
  }
  if (raw.egress_strict === true) out.egress_strict = true;
  if (isObject(raw.account_egress)) {
    const parsed: Record<string, PoolAccountEgress> = {};
    let count = 0;
    for (const [pid, v] of Object.entries(raw.account_egress)) {
      if (count >= POOL_ACCOUNT_EGRESS_MOST) break;
      if (!PROFILE_ID.test(pid) || !isObject(v)) continue;
      const sourceIp = isPoolIpLiteral(v.source_ip) ? v.source_ip : undefined;
      const proxyUrl = isPoolProxyUrl(v.proxy_url) ? v.proxy_url : undefined;
      if (sourceIp === undefined && proxyUrl === undefined) continue;
      const dns = isPoolIpLiteral(v.dns_server) ? v.dns_server : undefined;
      let hosts: string[] | undefined;
      if (Array.isArray(v.hosts)) {
        const keptHosts: string[] = [];
        const seenHosts = new Set<string>();
        for (const h of v.hosts) {
          if (keptHosts.length >= POOL_ACCOUNT_EGRESS_HOSTS_MOST) break;
          if (isPoolEgressHost(h) && !seenHosts.has(h)) {
            seenHosts.add(h);
            keptHosts.push(h);
          }
        }
        if (keptHosts.length > 0) hosts = keptHosts;
      }
      const timezone = isPoolTimezone(v.timezone) ? v.timezone : undefined;
      parsed[pid] = {
        ...(sourceIp !== undefined ? { source_ip: sourceIp } : {}),
        ...(proxyUrl !== undefined ? { proxy_url: proxyUrl } : {}),
        ...(dns !== undefined ? { dns_server: dns } : {}),
        ...(hosts !== undefined ? { hosts } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
      };
      count++;
    }
    if (count > 0) out.account_egress = parsed;
  }
  try {
    const accepts = parseMoveAccepts(raw.move_accepts, out.role);
    if (accepts !== undefined) out.move_accepts = accepts;
  } catch {}
  try {
    const ops = parseMoveOps(raw.move_ops, out.role);
    if (ops !== undefined) out.move_ops = ops;
  } catch {}
  const acceptResults = readMoveResults(raw.move_accept_results);
  if (acceptResults !== undefined) out.move_accept_results = acceptResults;
  const moveResults = readMoveResults(raw.move_results);
  if (moveResults !== undefined) out.move_results = moveResults;
  return out;
}

/// A workspace's records of its pool hosts as read (kept or told by another station): its consoles' by owner (a record of
/// before owners, `console`, the default owner's), at most POOL_CONSOLES_MOST, and its managers'.
export function readHostRecords(by: Record<string, unknown>): PoolHostRecords {
  const kept: PoolHostRecords = {};
  const consoles: Record<string, PoolHostRecord> = {};
  const legacy = readHostRecord(by.console);
  if (legacy !== null) consoles[POOL_DEFAULT_OWNER] = legacy;
  if (isObject(by.consoles)) {
    for (const [owner, raw] of Object.entries(by.consoles)) {
      const r = readHostRecord(raw);
      if (r !== null && owner.length >= 1 && owner.length <= POOL_OWNER_MOST) consoles[owner] = r;
    }
  }
  const owners = Object.keys(consoles).sort((a, b) => consoles[b]!.at - consoles[a]!.at).slice(0, POOL_CONSOLES_MOST);
  if (owners.length > 0) kept.consoles = Object.fromEntries(owners.sort().map((o) => [o, consoles[o]!]));
  const member = readHostRecord(by.member);
  if (member !== null) kept.member = member;
  return kept;
}

/// What a record of a workspace's pool hosts is signed over (Pion `pool_record_message`): a tag no other thing a
/// station's key signs starts with, then the workspace, the kind (`console` or `member`), the owner (a console's, "" for
/// the managers'), when and by whom, and each host, every free text in hex.
export function hostRecordMessage(workspace: string, kind: "console" | "member", owner: string, r: { at: number; station: string; hosts: PoolHostRecord["hosts"] }): string {
  const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
  return ["stillfail-pool-hosts-v1", workspace, kind, hex(owner), String(r.at), r.station, ...r.hosts.map((h) => `${h.station} ${h.workspace} ${hex(h.name)}`)].join("\n");
}

/// Whether record `r` of workspace `workspace` is signed by the station that wrote it (`r.station`, its key).
export function hostRecordSigned(workspace: string, kind: "console" | "member", owner: string, r: PoolHostRecord): boolean {
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(r.station, "hex").toString("base64url") }, format: "jwk" });
    return edVerify(null, Buffer.from(hostRecordMessage(workspace, kind, owner, r)), key, Buffer.from(r.sig, "hex"));
  } catch {
    return false;
  }
}

/// A record of a workspace's pool hosts as read (kept or told by another station; null: not one).
export function readHostRecord(raw: unknown): PoolHostRecord | null {
  if (!isObject(raw) || typeof raw.at !== "number" || !Number.isSafeInteger(raw.at) || raw.at < 0 || !isStationId(raw.station) || !Array.isArray(raw.hosts) || raw.hosts.length > HOSTS_MOST) return null;
  if (typeof raw.sig !== "string" || !/^[0-9a-f]{128}$/.test(raw.sig)) return null;
  const hosts: PoolHostRecord["hosts"] = [];
  for (const h of raw.hosts) {
    if (!isObject(h) || !isStationId(h.station) || !isWorkspaceId(h.workspace)) return null;
    const name = typeof h.name === "string" ? h.name.slice(0, NAME_MOST) : "";
    if (!hosts.some((x) => x.station === h.station && x.workspace === h.workspace)) hosts.push({ station: h.station, workspace: h.workspace, name });
  }
  return { at: raw.at, station: raw.station, hosts, sig: raw.sig };
}

/// Whether record `a` stands over `b`: written later, then by the greater station.
export function hostRecordNewer(a: PoolHostRecord, b: PoolHostRecord | undefined): boolean {
  return b === undefined || a.at > b.at || (a.at === b.at && a.station > b.station);
}

/// The pool hosts each workspace of this station's trusts (`home`: its home, which a host of this machine's own naming
/// none is for), none while it is a pool: this machine's own (`local`), its workspace's consoles' record unless its console paused it, and its
/// managers' record, one of a station once, in that order.
export function hostsOf(pool: Pick<PoolKept, "role" | "records" | "local" | "paused" | "borrowBlocked"> & { profile_mode?: ProfileMode }, home: string | null): PoolHost[] {
  // (a pool borrows nothing, nor one whose change to or from a pool was not written: none trusted, its workspace's
  // records kept and told on as ever)
  if (pool.role === "pool" || pool.borrowBlocked === true) return [];
  const out: PoolHost[] = [];
  const add = (h: { station: string; workspace: string; name: string }, source: PoolHost["source"], ws: string) => {
    if (!out.some((x) => x.station === h.station && x.workspace === h.workspace && x.consumerWorkspace === ws)) out.push({ station: h.station, workspace: h.workspace, name: h.name, source, consumerWorkspace: ws });
  };
  for (const h of pool.local) {
    const ws = h.consumerWorkspace ?? home;
    if (ws !== null) add(h, "local", ws);
  }
  if (pool.profile_mode === "console_only") return out;
  for (const ws of Object.keys(pool.records).sort()) {
    if (!pool.paused) for (const r of Object.values(pool.records[ws]!.consoles ?? {})) for (const h of r.hosts) add(h, "local", ws);
    for (const h of pool.records[ws]!.member?.hosts ?? []) add(h, "member", ws);
  }
  return out;
}

/// The managers' hosts of `pool` not made a record yet: those kept aside (`legacyHosts`) and those its hosts name as
/// theirs, once each, but those of a workspace (`consumerWorkspace`, else `home`) whose managers' record is kept (one
/// emptied too); one whose workspace is not known yet kept.
export function legacyHostsOf(pool: Pick<PoolKept, "hosts" | "records" | "legacyHosts">, home: string | null): PoolHost[] {
  const out: PoolHost[] = [];
  for (const h of [...(pool.legacyHosts ?? []), ...pool.hosts]) {
    if (h.source !== "member") continue;
    const ws = h.consumerWorkspace ?? home;
    if (ws !== null && pool.records[ws]?.member !== undefined) continue;
    if (!out.some((x) => x.station === h.station && x.workspace === h.workspace && x.consumerWorkspace === h.consumerWorkspace)) out.push(h);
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

// The lock a workspace's vault goes by where the workspace is not in security mode: its members' own locks (the
// person logs this station keeps, mesh/person-chains.ts), each a person's devices, as one `LockState` with no chain of
// its own (`genesis` ""), whoever is known to be a member here named in it (mesh/seen-devices.ts). A vault is always
// encrypted and kept by its person's own devices (the user's word: 「一律走个人加密密钥库」), security mode on or not:
// with it on, the workspace's lock in force is the vault's (Cloud `vaultLock`), never this.
//
// Who is let in by it is only a person's own devices, each proving its key for this workspace (cloud/lock.ts `admit`);
// nobody signs a member or a role into it. Where a person keeps more than one log here (begun anew, or one brought by
// someone holding their credential), only a chain that cryptographically supersedes the earlier root(s) via a signature
// from an active personal-lock key on the old root (`unsupersededPersonChains`) resolves the pair; every other
// multi-root situation fails closed as an explicit conflict (omitted from the lock and `chains`, and reported in
// `conflicts` on `GET /vault/boxes`) rather than guessing from vaults, box certificates, or timestamps.
import { type Device, type LockState, type Member, personFold } from "../../../shared/lock.ts";
import type { BoxCert, Vault } from "../vault/crypto.ts";

const HEX64 = /^[0-9a-f]{64}$/;
/// Maximum distinct personal-lock roots evaluated per member before failing closed as `incomplete`
/// (1:1 with `pion/station-main/packages/station_cloud/src/vault_lock.pion`).
const PERSON_CHAIN_CANDIDATES_MAX = 32;

/// Verified supersession declarations on a folded personal-lock chain.
/// Maps each target genesis hash to the set of personal-lock keys (`sig.key`) that self-signed a `genesis` or `device`
/// entry naming that target in `supersedes`.
function personSupersedes(chain: readonly unknown[], selfGenesis: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const raw of chain) {
    const e = raw as { kind?: unknown; body?: unknown; sig?: { key?: unknown } } | undefined;
    const sigKey = e?.sig?.key;
    if (typeof sigKey !== "string" || sigKey === "") continue;
    let dev: { key?: unknown; supersedes?: unknown } | undefined;
    if (e?.kind === "genesis") {
      const body = e.body as { device?: unknown } | undefined;
      dev = body?.device as { key?: unknown; supersedes?: unknown } | undefined;
    } else if (e?.kind === "device") {
      dev = e.body as { key?: unknown; supersedes?: unknown } | undefined;
    }
    if (dev === undefined || dev.key !== sigKey || !Array.isArray(dev.supersedes)) continue;
    for (const target of dev.supersedes) {
      if (typeof target !== "string" || !HEX64.test(target) || target === selfGenesis) continue;
      let signers = out.get(target);
      if (signers === undefined) out.set(target, (signers = new Set()));
      signers.add(sigKey);
    }
  }
  return out;
}

type PersonChainMeta = {
  genesis: string;
  deviceKeys: readonly string[];
  supersedes: ReadonlyMap<string, ReadonlySet<string>>;
};

/// Drops candidate personal-lock chains strictly superseded by another candidate.
/// Chain X directly supersedes chain Y when Y has at least one active device and at least one currently-active device
/// key of Y signed `supersedes` naming Y's genesis on X. Transitive reachability is computed, and mutual cycles stay
/// unless another chain strictly supersedes them.
function unsupersededPersonChains<T extends PersonChainMeta>(chains: readonly T[]): T[] {
  const n = chains.length;
  if (n <= 1) return [...chains];
  const reach: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  for (let i = 0; i < n; i++) {
    const xi = chains[i]!;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const yj = chains[j]!;
      if (xi.genesis === yj.genesis || yj.deviceKeys.length === 0) continue;
      const attested = xi.supersedes.get(yj.genesis);
      if (attested !== undefined && yj.deviceKeys.some((k) => attested.has(k))) reach[i]![j] = true;
    }
  }
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      if (!reach[i]![k]) continue;
      for (let j = 0; j < n; j++) {
        if (reach[k]![j]) reach[i]![j] = true;
      }
    }
  }
  return chains.filter((_, j) => {
    for (let i = 0; i < n; i++) {
      if (i !== j && reach[i]![j] && !reach[j]![i]) return false;
    }
    return true;
  });
}

/// What the vault keeps of a workspace that this lock is made of: its vaults (whose owners and members it names) and
/// its box certificates; `version` moves on as either is written (vault/store.ts).
export type VaultsHeld = { version(): number; vaults(ws: string): Vault[]; boxes(ws: string): BoxCert[]; certOk(lock: LockState, cert: BoxCert): boolean };

/// What the lock is made of besides the vault: the person logs kept and the members known.
export type PersonalSources = {
  chains: { version(): number; every(): [string, unknown[]][]; heardIn?(ws: string): [string, unknown[]][] };
  members: { version(): number; members(ws: string): ReadonlyMap<string, string>; roles?(ws: string): ReadonlyMap<string, string> };
};

type Made = { key: string; state: LockState };
const made = new WeakMap<object, Map<string, Made>>();

/// Workspace `ws`'s vault lock made of its members' own locks, the same object while nothing it is made of changed
/// (GET /vault/requests reads whether it changed while it waited by that). `owner`: what the cache is kept by.
export function personalVaultLock(owner: object, ws: string, from: PersonalSources, held?: VaultsHeld): LockState {
  let of = made.get(owner);
  if (of === undefined) made.set(owner, (of = new Map()));
  const key = `${from.chains.version()}/${from.members.version()}/${held?.version() ?? "-"}`;
  const had = of.get(ws);
  if (had !== undefined && had.key === key) return had.state;
  const state = makeLock(ws, from, held);
  of.set(ws, { key, state });
  return state;
}

/// A person's devices as their log folds them, those of an app only (a web page keeps no vault).
type FoldedDevice = { key: string; id: string; label: string; sign_key?: string; sign_keys: string[] };
type Folded = {
  genesis: string;
  head: string;
  chain: unknown[];
  devices: FoldedDevice[];
  deviceKeys: string[];
  supersedes: Map<string, Set<string>>;
};

function fold(genesis: string, chain: unknown[], sub: string): Folded | null {
  try {
    const p = personFold(chain, sub) as unknown as { head: string; devices: { key: string; id: string; label: string; sign_key?: string; sign_keys?: string[] }[] };
    const devices = p.devices.map((d) => ({
      key: d.key, id: d.id, label: d.label,
      ...(typeof d.sign_key === "string" ? { sign_key: d.sign_key } : {}),
      sign_keys: Array.isArray(d.sign_keys) ? d.sign_keys : [],
    }));
    const deviceKeys = devices.map((d) => d.key);
    return {
      genesis, head: p.head, chain, devices,
      deviceKeys,
      supersedes: personSupersedes(chain, genesis),
    };
  } catch {
    return null;
  }
}

const subOf = (chain: unknown[]): string | null => {
  const ws = (chain[0] as { ws?: unknown } | undefined)?.ws;
  return typeof ws === "string" && ws.startsWith("person:") ? ws.slice("person:".length) : null;
};

function bare(ws: string, members: Map<string, Member>, devices: Map<string, Device>, signKeys: Map<string, string[]>, persons: Map<string, string>): LockState {
  return {
    ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null, members, devices, signKeys,
    passkeys: new Map(), signed: new Set([...devices.values()].map((d) => d.sub)), stations: new Map(), gateways: new Set(), persons, disabled: false,
  };
}

/// Picks one personal-lock chain for `sub` using pure directed supersession (`unsupersededPersonChains`):
/// - 1 unsuperseded root -> unambiguous winner.
/// - >= 2 unsuperseded roots -> explicit conflict (fail closed: `selected: null` + sorted candidate chains).
function chosen(logs: Folded[]): { selected: Folded | null; conflicting: Folded[] } {
  const pool = unsupersededPersonChains(logs);
  if (pool.length === 1) return { selected: pool[0]!, conflicting: [] };
  if (pool.length > 1) {
    return {
      selected: null,
      conflicting: [...pool].sort((a, b) => (a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0)),
    };
  }
  return { selected: null, conflicting: [] };
}

function selectLogs(
  ws: string,
  from: PersonalSources,
  held?: VaultsHeld,
  knownSubs?: ReadonlySet<string>,
): { vaults: Vault[] | null; picked: Map<string, Folded>; conflicts: Map<string, Folded[]>; superseded: Map<string, Folded[]>; incomplete: Set<string> } {
  // Scope personal logs to active members of `ws` (seen members, known roles, plus owners/members of non-deleted
  // vaults in `ws` that still include at least one active member — excluding orphaned historical vaults of departed
  // members, 1:1 with Pion `build_personal_lock_sources`) or logs explicitly heard in `ws`: never let another
  // workspace's personal chain leak into `ws` or overwrite a shared device's owner.
  const baseSubs = new Set<string>(knownSubs);
  if (knownSubs === undefined) {
    for (const sub of from.members.members(ws).keys()) baseSubs.add(sub);
    for (const sub of from.members.roles?.(ws).keys() ?? []) baseSubs.add(sub);
  }
  const allowedSubs = new Set<string>(baseSubs);
  const rawVaults = held === undefined ? null : held.vaults(ws);
  const vaults: Vault[] | null = rawVaults === null ? null : [];
  for (const v of rawVaults ?? []) {
    if (v.deleted) continue;
    if (!baseSubs.has(v.owner) && !v.members.some((m) => baseSubs.has(m))) continue;
    vaults!.push(v);
    allowedSubs.add(v.owner);
    for (const m of v.members) allowedSubs.add(m);
  }
  const heard = from.chains.heardIn === undefined ? null : new Set(from.chains.heardIn(ws).map(([g]) => g));
  const logs = new Map<string, Map<string, Folded>>();
  const overflowedSubs = new Set<string>();
  for (const [genesis, chain] of from.chains.every()) {
    const sub = subOf(chain);
    if (sub === null) continue;
    if (!allowedSubs.has(sub) && !(heard !== null && heard.has(genesis))) continue;
    const f = fold(genesis, chain, sub);
    if (f === null) continue;
    let byRoot = logs.get(sub);
    if (byRoot === undefined) {
      byRoot = new Map();
      logs.set(sub, byRoot);
    }
    const existing = byRoot.get(genesis);
    if (existing !== undefined) {
      if (f.chain.length > existing.chain.length) byRoot.set(genesis, f);
    } else if (byRoot.size < PERSON_CHAIN_CANDIDATES_MAX) {
      byRoot.set(genesis, f);
    } else {
      // Truncating candidates at the cap must never collapse the prefix into a false singleton: fail closed.
      overflowedSubs.add(sub);
    }
  }
  const picked = new Map<string, Folded>();
  const conflicts = new Map<string, Folded[]>();
  const superseded = new Map<string, Folded[]>();
  const incomplete = new Set<string>();
  for (const [sub, byRoot] of logs) {
    if (overflowedSubs.has(sub)) {
      incomplete.add(sub);
      conflicts.set(sub, [...byRoot.values()].sort((a, b) => a.genesis.localeCompare(b.genesis)));
      continue;
    }
    const { selected, conflicting } = chosen([...byRoot.values()]);
    if (selected !== null) {
      picked.set(sub, selected);
      if (byRoot.size > 1) {
        superseded.set(
          sub,
          [...byRoot.values()]
            .filter((f) => f.genesis !== selected.genesis)
            .sort((a, b) => a.genesis.localeCompare(b.genesis)),
        );
      }
    } else if (conflicting.length > 1) {
      conflicts.set(sub, conflicting);
    }
  }
  return { vaults, picked, conflicts, superseded, incomplete };
}

/// The personal chain selected for each member in `personalVaultLock` (for GET /vault/boxes outside security mode).
export function personalVaultChains(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[]> {
  const { picked } = selectLogs(ws, from, held);
  const out: Record<string, unknown[]> = {};
  for (const [sub, f] of picked) out[sub] = f.chain;
  return out;
}

/// Conflicting unsuperseded personal-lock candidate chains per member on this station (for GET /vault/boxes
/// `conflicts` outside security mode), keyed by sorted `sub` with each member's chains sorted by `genesis`.
export function personalVaultConflicts(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[][]> {
  const { conflicts } = selectLogs(ws, from, held);
  const out: Record<string, unknown[][]> = {};
  for (const sub of [...conflicts.keys()].sort()) {
    out[sub] = conflicts.get(sub)!.map((f) => f.chain);
  }
  return out;
}

/// Superseded witness chains for selected members on this station (for GET /vault/boxes `superseded` outside security
/// mode), so readers that hold an older root `A` and missed intermediate root `B` can still verify `A -> B -> C`.
export function personalVaultSuperseded(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[][]> {
  const { superseded } = selectLogs(ws, from, held);
  const out: Record<string, unknown[][]> = {};
  for (const sub of [...superseded.keys()].sort()) {
    out[sub] = superseded.get(sub)!.map((f) => f.chain);
  }
  return out;
}

/// Sorted list of members whose candidate set could not be evaluated in full on this station (e.g., more than
/// `PERSON_CHAIN_CANDIDATES_MAX` distinct roots), exported as `incomplete` on GET /vault/boxes outside security mode
/// so clients always fail closed rather than inferring a winner from a truncated prefix.
export function personalVaultIncomplete(ws: string, from: PersonalSources, held?: VaultsHeld): string[] {
  const { incomplete } = selectLogs(ws, from, held);
  return [...incomplete].sort();
}

function makeLock(ws: string, from: PersonalSources, held?: VaultsHeld): LockState {
  const emails = from.members.members(ws);
  const roles = from.members.roles?.(ws);
  const knownSubs = new Set<string>(emails.keys());
  for (const sub of roles?.keys() ?? []) knownSubs.add(sub);
  const { vaults, picked } = selectLogs(ws, from, held, knownSubs);
  const members = new Map<string, Member>();
  const name = (sub: string) => {
    const role = roles?.get(sub);
    if (!members.has(sub)) members.set(sub, { sub, email: emails.get(sub) ?? "", role: (role === "owner" || role === "admin" || role === "member" || role === "viewer" ? role : "member") });
  };
  for (const sub of emails.keys()) name(sub);
  for (const v of vaults ?? []) {
    if (v.deleted) continue;
    name(v.owner);
    for (const m of v.members) name(m);
  }
  const devices = new Map<string, Device>();
  const signKeys = new Map<string, string[]>();
  const persons = new Map<string, string>();
  for (const sub of [...picked.keys()].sort()) {
    const f = picked.get(sub)!;
    name(sub);
    persons.set(sub, f.genesis);
    for (const d of f.devices) {
      const had = devices.get(d.id);
      if (had !== undefined && had.sub !== sub) continue;
      const sameSub = had?.sub === sub;
      const prev = sameSub ? (signKeys.get(d.id) ?? []) : [];
      const signKey = d.sign_key ?? (sameSub ? had?.sign_key : undefined);
      devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
      signKeys.set(d.id, prev.length === 0 ? d.sign_keys : [...new Set([...prev, ...d.sign_keys])]);
    }
  }
  return bare(ws, members, devices, signKeys, persons);
}

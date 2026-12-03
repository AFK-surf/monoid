// The lock a workspace's vault goes by where the workspace is not in security mode: its members' own locks (the
// person logs this station keeps, mesh/person-chains.ts), each a person's devices, as one `LockState` with no chain of
// its own (`genesis` ""), whoever is known to be a member here named in it (mesh/seen-devices.ts). A vault is always
// encrypted and kept by its person's own devices (the user's word: 「一律走个人加密密钥库」), security mode on or not:
// with it on, the workspace's lock in force is the vault's (Cloud `vaultLock`), never this.
//
// Who is let in by it is only a person's own devices, each proving its key for this workspace (cloud/lock.ts `admit`);
// nobody signs a member or a role into it. Where a person keeps more than one log here (begun anew, or one brought by
// someone holding their credential), only a chain that cryptographically supersedes the earlier root(s) via a signature
// from an active personal-lock key on the old root or via a verified per-workspace 24-word recovery succession edge
// (`recovery_pubs[t]` + `recovery_succeeds[t]`) resolves the pair (`unsupersededPersonChains`); every other
// multi-root situation fails closed as an explicit conflict (omitted from the lock and `chains`, and reported in
// `conflicts` on `GET /vault/boxes`) rather than guessing from vaults, box certificates, or timestamps.
import { type Device, type ExtraDevice, type LockState, type Member, type PersonSucceed, personFold, recoveryWsTag } from "../../../shared/lock.ts";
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
  genesisKey: string;
  genesisHasSupersedes: boolean;
  genesisAt: number;
  nonRemovalAt: number;
  chain: unknown[];
  devices: FoldedDevice[];
  deviceKeys: string[];
  supersedes: Map<string, Set<string>>;
  recoveryPubs: Record<string, string>;
  recoverySucceeds: Record<string, PersonSucceed[]>;
};

function fold(genesis: string, chain: unknown[], sub: string): Folded | null {
  try {
    const p = personFold(chain, sub) as unknown as {
      head: string;
      devices: { key: string; id: string; label: string; sign_key?: string; sign_keys?: string[] }[];
      recovery_pubs?: Record<string, string>;
      recovery_succeeds?: Record<string, PersonSucceed[]>;
    };
    const first = chain[0] as { at?: unknown; sig?: { key?: unknown }; body?: { device?: { supersedes?: unknown } } } | undefined;
    const genesisKey = typeof first?.sig?.key === "string" ? first.sig.key : "";
    const genesisSup = first?.body?.device?.supersedes;
    const genesisHasSupersedes = Array.isArray(genesisSup) && genesisSup.some((t) => typeof t === "string" && HEX64.test(t) && t !== genesis);
    const genesisAt = typeof first?.at === "number" ? first.at : 0;
    let nonRemovalAt = genesisAt;
    for (const raw of chain) {
      const e = raw as { kind?: unknown; at?: unknown } | undefined;
      if (e?.kind !== "device.remove" && typeof e?.at === "number" && e.at > nonRemovalAt) nonRemovalAt = e.at;
    }
    const devices = p.devices.map((d) => ({
      key: d.key, id: d.id, label: d.label,
      ...(typeof d.sign_key === "string" ? { sign_key: d.sign_key } : {}),
      sign_keys: Array.isArray(d.sign_keys) ? d.sign_keys : [],
    }));
    const deviceKeys = devices.map((d) => d.key);
    return {
      genesis, head: p.head, genesisKey, genesisHasSupersedes, genesisAt, nonRemovalAt, chain, devices,
      deviceKeys,
      supersedes: personSupersedes(chain, genesis),
      recoveryPubs: p.recovery_pubs ?? {},
      recoverySucceeds: p.recovery_succeeds ?? {},
    };
  } catch {
    return null;
  }
}

const subOf = (chain: unknown[]): string | null => {
  const ws = (chain[0] as { ws?: unknown } | undefined)?.ws;
  return typeof ws === "string" && ws.startsWith("person:") ? ws.slice("person:".length) : null;
};

/// The lock of one person's log alone, as `makeLock` names their devices: what a box certificate is checked by
/// (used only by the temporary `OLDEST_CORE` legacy same-key restart compatibility shim).
function lockOfOne(ws: string, sub: string, f: Folded): LockState {
  const devices = new Map<string, Device>();
  const signKeys = new Map<string, string[]>();
  for (const d of f.devices) {
    const had = devices.get(d.id);
    const prev = signKeys.get(d.id) ?? [];
    const signKey = d.sign_key ?? had?.sign_key;
    devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
    signKeys.set(d.id, prev.length === 0 ? d.sign_keys : [...new Set([...prev, ...d.sign_keys])]);
  }
  return bare(ws, new Map([[sub, { sub, email: "", role: "member" }]]), devices, signKeys, new Map([[sub, f.genesis]]));
}

function bare(
  ws: string,
  members: Map<string, Member>,
  devices: Map<string, Device>,
  signKeys: Map<string, string[]>,
  persons: Map<string, string>,
  extraDevices?: ExtraDevice[],
): LockState {
  const signed = new Set([...devices.values()].map((d) => d.sub));
  if (extraDevices !== undefined) {
    for (const row of extraDevices) signed.add(row.device.sub);
  }
  return {
    ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null, members, devices, signKeys,
    ...(extraDevices !== undefined && extraDevices.length > 0 ? { extraDevices } : {}),
    passkeys: new Map(), signed, stations: new Map(), gateways: new Set(), persons, disabled: false,
  };
}

type RecoveryGraph = {
  byGen: Map<string, Folded>;
  outEdges: Map<string, { to: string; at: number }[]>;
  inEdges: Map<string, string[]>;
};

/// Build the verified per-workspace 24-word recovery succession graph for `(sub, ws)`.
/// Directed edge `x -> y` holds iff `y.recoverySucceeds[t]` names `x.genesis` and both `x` and `y` carry the exact
/// same immutable `ed25519:` key in `recoveryPubs[t]`.
function buildRecoveryGraph(ws: string, sub: string, logs: readonly Folded[]): RecoveryGraph {
  const t = recoveryWsTag(sub, ws);
  const byGen = new Map<string, Folded>();
  for (const l of logs) byGen.set(l.genesis, l);
  const outEdges = new Map<string, { to: string; at: number }[]>();
  const inEdges = new Map<string, string[]>();
  for (const y of logs) {
    const yPub = y.recoveryPubs[t];
    if (typeof yPub !== "string" || !yPub.startsWith("ed25519:")) continue;
    const sucs = y.recoverySucceeds[t];
    if (!Array.isArray(sucs)) continue;
    for (const s of sucs) {
      if (s.root === y.genesis) continue;
      const x = byGen.get(s.root);
      if (x === undefined || x.recoveryPubs[t] !== yPub) continue;
      const list = outEdges.get(x.genesis) ?? [];
      const existing = list.find((e) => e.to === y.genesis);
      if (existing !== undefined) {
        if (s.at > existing.at) existing.at = s.at;
      } else {
        list.push({ to: y.genesis, at: s.at });
        outEdges.set(x.genesis, list);
        const rev = inEdges.get(y.genesis) ?? [];
        rev.push(x.genesis);
        inEdges.set(y.genesis, rev);
      }
    }
  }
  return { byGen, outEdges, inEdges };
}

/// Compute the undirected connected component of `base` in `graph` along with the deterministically chosen maximal
/// terminal root (optionally restricted to `allowed` geneses when collapsing unsuperseded terminals).
function successionResultFromGraph(
  graph: RecoveryGraph,
  base: Folded,
  allowed?: ReadonlySet<string>,
): { winner: Folded; component: Folded[] } {
  const { byGen, outEdges, inEdges } = graph;
  if (outEdges.size === 0) return { winner: base, component: [base] };
  const comp = new Set<string>([base.genesis]);
  const queue: string[] = [base.genesis];
  for (let i = 0; i < queue.length; i++) {
    const u = queue[i]!;
    for (const e of outEdges.get(u) ?? []) {
      if (!comp.has(e.to)) {
        comp.add(e.to);
        queue.push(e.to);
      }
    }
    for (const prev of inEdges.get(u) ?? []) {
      if (!comp.has(prev)) {
        comp.add(prev);
        queue.push(prev);
      }
    }
  }
  const depth = new Map<string, number>();
  const maxAt = new Map<string, number>();
  for (const g of comp) {
    depth.set(g, 0);
    maxAt.set(g, 0);
  }
  for (let round = 0; round < comp.size; round++) {
    let changed = false;
    for (const u of comp) {
      const du = depth.get(u) ?? 0;
      for (const e of outEdges.get(u) ?? []) {
        if (!comp.has(e.to)) continue;
        const candDepth = Math.min(du + 1, comp.size);
        if (candDepth > (depth.get(e.to) ?? 0)) {
          depth.set(e.to, candDepth);
          changed = true;
        }
        if (e.at > (maxAt.get(e.to) ?? 0)) {
          maxAt.set(e.to, e.at);
        }
      }
    }
    if (!changed) break;
  }
  const poolComp = allowed === undefined ? [...comp] : [...comp].filter((g) => allowed.has(g));
  const terms = poolComp.filter((g) => !(outEdges.get(g) ?? []).some((e) => comp.has(e.to)));
  const candidates = (terms.length > 0 ? terms : poolComp).map((g) => byGen.get(g)!);
  candidates.sort((a, b) => {
    const dd = (depth.get(b.genesis) ?? 0) - (depth.get(a.genesis) ?? 0);
    if (dd !== 0) return dd;
    const da = (maxAt.get(b.genesis) ?? 0) - (maxAt.get(a.genesis) ?? 0);
    if (da !== 0) return da;
    if (b.genesisAt !== a.genesisAt) return b.genesisAt - a.genesisAt;
    return a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0;
  });
  const winner = candidates[0] ?? base;
  const component = [...comp].map((g) => byGen.get(g)!).sort((a, b) => {
    const dd = (depth.get(b.genesis) ?? 0) - (depth.get(a.genesis) ?? 0);
    if (dd !== 0) return dd;
    if (b.genesisAt !== a.genesisAt) return b.genesisAt - a.genesisAt;
    return a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0;
  });
  return { winner, component };
}

function successionResult(ws: string, sub: string, logs: readonly Folded[], base: Folded): { winner: Folded; component: Folded[] } {
  return successionResultFromGraph(buildRecoveryGraph(ws, sub, logs), base);
}

/// Unified supersession filter composing directed signed `supersedes` edges and verified per-workspace 24-word
/// `recovery_succeeds` edges. Any concurrent unsuperseded terminals belonging to the SAME undirected
/// `recovery_succeeds` connected component (proven by the same immutable `recovery_pubs[t]`) converge
/// deterministically to one winner; distinct/unattested roots (including Eve's roots) remain separate so callers
/// fail closed as an explicit conflict.
function unsupersededWithRecovery(ws: string, sub: string, logs: readonly Folded[]): Folded[] {
  const n = logs.length;
  if (n <= 1) return [...logs];
  const graph = buildRecoveryGraph(ws, sub, logs);
  const reach: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  for (let i = 0; i < n; i++) {
    const xi = logs[i]!;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const yj = logs[j]!;
      if (xi.genesis === yj.genesis) continue;
      // 1. Signed personal-lock `supersedes` edge (`xi` supersedes `yj` via active key of `yj`).
      const attested = yj.deviceKeys.length > 0 ? xi.supersedes.get(yj.genesis) : undefined;
      if (attested !== undefined && yj.deviceKeys.some((k) => attested.has(k))) {
        reach[i]![j] = true;
        continue;
      }
      // 2. Verified 24-word `recovery_succeeds` edge (`yj -> xi` under matching immutable `recovery_pubs[t]`).
      if ((graph.outEdges.get(yj.genesis) ?? []).some((e) => e.to === xi.genesis)) {
        reach[i]![j] = true;
      }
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
  const initialPool = logs.filter((_, j) => {
    for (let i = 0; i < n; i++) {
      if (i !== j && reach[i]![j] && !reach[j]![i]) return false;
    }
    return true;
  });
  if (initialPool.length <= 1 || graph.outEdges.size === 0) return initialPool;
  // Collapse multiple unsuperseded terminals in the SAME undirected `recovery_succeeds` connected component
  // (e.g., concurrent dual-station 24-word recovery `A -> B1` and `A -> B2`) to their deterministic winner.
  const poolSet = new Set(initialPool.map((f) => f.genesis));
  const visited = new Set<string>();
  const collapsed: Folded[] = [];
  for (const f of initialPool) {
    if (visited.has(f.genesis)) continue;
    const { winner, component } = successionResultFromGraph(graph, f, poolSet);
    for (const c of component) visited.add(c.genesis);
    collapsed.push(winner);
  }
  return collapsed;
}

/// Temporary `OLDEST_CORE` compatibility shim (remove 7 days after client PR #9881 ships and `OLDEST_CORE` is raised):
/// Pre-upgrade clients perform `restart()` by signing a new genesis with the SAME personal key and NO `supersedes`.
/// Permit legacy selection ONLY when every unsuperseded root in `pool` was begun by the exact same personal key (still
/// active on every root in `pool`), no root in `pool` supersedes another in `pool` (keeps mutual cycles fail-closed),
/// and at most one root carries any `supersedes` declaration (so two upgraded clients or any distinct-key/Eve root still
/// fail closed as an explicit conflict).
function isLegacySameKeyRestart(pool: readonly Folded[]): boolean {
  if (pool.length < 2) return false;
  const key = pool[0]!.genesisKey;
  if (key === "") return false;
  const poolGenesises = new Set(pool.map((f) => f.genesis));
  let withSupersedes = 0;
  for (const f of pool) {
    if (f.genesisKey !== key || !f.deviceKeys.includes(key)) return false;
    for (const target of f.supersedes.keys()) {
      if (poolGenesises.has(target)) return false;
    }
    if (f.genesisHasSupersedes || f.supersedes.size > 0) withSupersedes++;
  }
  return withSupersedes <= 1;
}

/// Legacy deterministic selection for the temporary `OLDEST_CORE` same-key restart shim:
/// own vault signer -> newest valid box cert -> newest `(nonRemovalAt, genesisAt, genesis)`.
/// Candidates are ordered newest-first before scanning so shared keys break ties deterministically toward the restart.
function legacyChosen(
  ws: string,
  sub: string,
  pool: readonly Folded[],
  vaults: Vault[] | null,
  boxes: BoxCert[] | null,
  certOk: (lock: LockState, cert: BoxCert) => boolean,
): Folded {
  const ordered = [...pool].sort(
    (a, b) => b.nonRemovalAt - a.nonRemovalAt || b.genesisAt - a.genesisAt || (a.genesis < b.genesis ? 1 : a.genesis > b.genesis ? -1 : 0),
  );
  for (const v of vaults ?? []) {
    if (v.owner !== sub || v.deleted) continue;
    const key = v.sig?.key;
    const by = ordered.find((l) => l.devices.some((d) => d.sign_keys.includes(key) || d.sign_key === key));
    if (by !== undefined) return by;
  }
  const certs = [...(boxes ?? [])].sort((a, b) => b.at - a.at);
  for (const cert of certs) {
    const by = ordered.find((l) => l.devices.some((d) => d.id === cert.device) && certOk(lockOfOne(ws, sub, l), cert));
    if (by !== undefined) return by;
  }
  return ordered[0]!;
}

/// Picks one personal-lock chain for `sub` using unified supersession (`unsupersededWithRecovery`):
/// - 1 unsuperseded survivor -> unambiguous winner (and `cryptoSuperseded` lists the strictly superseded / collapsed roots).
/// - >= 2 unsuperseded survivors matching the temporary `OLDEST_CORE` same-key legacy restart shim -> deterministic
///   legacy selection (only genuinely superseded roots outside `pool` are exported in `cryptoSuperseded`).
/// - Every other multi-root case -> explicit conflict (fail closed: `selected: null` + sorted candidate chains).
function chosen(
  ws: string,
  sub: string,
  logs: Folded[],
  vaults: Vault[] | null,
  boxes: BoxCert[] | null,
  certOk: (lock: LockState, cert: BoxCert) => boolean,
): { selected: Folded | null; conflicting: Folded[]; cryptoSuperseded: Folded[] } {
  const pool = unsupersededWithRecovery(ws, sub, logs);
  const poolGenesises = new Set(pool.map((f) => f.genesis));
  const cryptoSuperseded = logs
    .filter((f) => !poolGenesises.has(f.genesis))
    .sort((a, b) => (a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0));
  if (pool.length === 1) return { selected: pool[0]!, conflicting: [], cryptoSuperseded };
  if (pool.length > 1) {
    if (isLegacySameKeyRestart(pool)) {
      return { selected: legacyChosen(ws, sub, pool, vaults, boxes, certOk), conflicting: [], cryptoSuperseded };
    }
    return {
      selected: null,
      conflicting: [...pool].sort((a, b) => (a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0)),
      cryptoSuperseded: [],
    };
  }
  return { selected: null, conflicting: [], cryptoSuperseded: [] };
}

function selectLogs(
  ws: string,
  from: PersonalSources,
  held?: VaultsHeld,
  knownSubs?: ReadonlySet<string>,
): {
  vaults: Vault[] | null;
  picked: Map<string, Folded>;
  logsBySub: Map<string, Folded[]>;
  conflicts: Map<string, Folded[]>;
  superseded: Map<string, Folded[]>;
  incomplete: Set<string>;
} {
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
  const several = [...logs.values()].some((byRoot) => byRoot.size > 1);
  const allBoxes = held === undefined || !several ? null : held.boxes(ws);
  const certOk = held?.certOk ?? (() => false);
  const picked = new Map<string, Folded>();
  const conflicts = new Map<string, Folded[]>();
  const superseded = new Map<string, Folded[]>();
  const incomplete = new Set<string>();
  for (const [sub, byRoot] of logs) {
    if (overflowedSubs.has(sub)) {
      incomplete.add(sub);
      conflicts.set(sub, [...byRoot.values()].sort((a, b) => (a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0)));
      continue;
    }
    const candidates = [...byRoot.values()];
    const subBoxes = allBoxes === null ? null : allBoxes.filter((c) => candidates.some((l) => l.devices.some((d) => d.id === c.device)));
    const { selected, conflicting, cryptoSuperseded } = chosen(ws, sub, candidates, vaults, subBoxes, certOk);
    if (selected !== null) {
      picked.set(sub, selected);
      if (cryptoSuperseded.length > 0) superseded.set(sub, cryptoSuperseded);
    } else if (conflicting.length > 1) {
      conflicts.set(sub, conflicting);
    }
  }
  const logsBySub = new Map<string, Folded[]>();
  for (const [sub, byRoot] of logs) logsBySub.set(sub, [...byRoot.values()]);
  return { vaults, picked, logsBySub, conflicts, superseded, incomplete };
}

/// The personal chain selected for each member in `personalVaultLock` (for GET /vault/boxes outside security mode).
export function personalVaultChains(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[]> {
  const { picked } = selectLogs(ws, from, held);
  const out: Record<string, unknown[]> = {};
  for (const [sub, f] of picked) out[sub] = f.chain;
  return out;
}

const MAX_CHAIN_PATH_PER_MEMBER = 32;

/// Verified non-chosen chains in each member's connected 24-word recovery succession component for `(sub, ws)`
/// (omitted for members with no succession edges). Allows a teammate who skipped an intermediate replacement
/// (`A -> B -> C`) to verify the full succession path from their cached root `A` to the station's selected root `C`.
export function personalVaultChainPaths(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[][]> {
  const { picked, logsBySub } = selectLogs(ws, from, held);
  const out: Record<string, unknown[][]> = {};
  for (const [sub, winner] of picked) {
    const of = logsBySub.get(sub);
    if (of === undefined || of.length <= 1) continue;
    const { component } = successionResult(ws, sub, of, winner);
    const extras = component.filter((f) => f.genesis !== winner.genesis).slice(0, MAX_CHAIN_PATH_PER_MEMBER).map((f) => f.chain);
    if (extras.length > 0) out[sub] = extras;
  }
  return out;
}

/// All valid kept personal-lock chains of `sub` on this station (for `GET /vault/boxes` `ownChains` outside security
/// mode so a replacement device can cryptographically verify pre-replace vaults on a retired personal root).
export function personalOwnVaultChains(_ws: string, from: PersonalSources, sub: string): unknown[][] {
  const out: unknown[][] = [];
  for (const [genesis, chain] of from.chains.every()) {
    if (subOf(chain) !== sub) continue;
    const f = fold(genesis, chain, sub);
    if (f !== null) out.push(f.chain);
  }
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
  const { vaults, picked, conflicts, incomplete } = selectLogs(ws, from, held, knownSubs);
  const members = new Map<string, Member>();
  const name = (sub: string) => {
    if (sub === "") return;
    const role = roles?.get(sub);
    if (!members.has(sub)) members.set(sub, { sub, email: emails.get(sub) ?? "", role: (role === "owner" || role === "admin" || role === "member" || role === "viewer" ? role : "member") });
  };
  for (const sub of emails.keys()) name(sub);
  for (const v of vaults ?? []) {
    if (v.deleted) continue;
    name(v.owner);
    for (const m of v.members) name(m);
  }
  // Keep heard-only subjects with unresolved conflicts or cap overflow in `members` (with zero devices / persons)
  // so `GET /vault/boxes` exports their `conflicts` and `incomplete` entries consistently with single-root heard subjects.
  for (const sub of [...conflicts.keys()].sort()) name(sub);
  for (const sub of [...incomplete].sort()) name(sub);
  const devices = new Map<string, Device>();
  const signKeys = new Map<string, string[]>();
  const extraDevices: ExtraDevice[] = [];
  const persons = new Map<string, string>();
  for (const sub of [...picked.keys()].sort()) {
    const f = picked.get(sub)!;
    name(sub);
    persons.set(sub, f.genesis);
    for (const d of f.devices) {
      const had = devices.get(d.id);
      if (had === undefined || had.sub === sub) {
        const prev = had === undefined ? [] : (signKeys.get(d.id) ?? []);
        const signKey = d.sign_key ?? had?.sign_key;
        devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
        signKeys.set(d.id, prev.length === 0 ? d.sign_keys : [...new Set([...prev, ...d.sign_keys])]);
      } else {
        const idx = extraDevices.findIndex((e) => e.device.id === d.id && e.device.sub === sub);
        if (idx >= 0) {
          const prev = extraDevices[idx]!;
          const signKey = d.sign_key ?? prev.device.sign_key;
          extraDevices[idx] = {
            device: { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true },
            signKeys: prev.signKeys.length === 0 ? d.sign_keys : [...new Set([...prev.signKeys, ...d.sign_keys])],
          };
        } else {
          extraDevices.push({
            device: { id: d.id, sub, kind: "app", label: d.label, ...(d.sign_key !== undefined ? { sign_key: d.sign_key } : {}), own: true },
            signKeys: d.sign_keys,
          });
        }
      }
    }
  }
  return bare(ws, members, devices, signKeys, persons, extraDevices);
}

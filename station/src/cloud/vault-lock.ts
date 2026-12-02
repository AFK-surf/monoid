// The lock a workspace's vault goes by where the workspace is not in security mode: its members' own locks (the
// person logs this station keeps, mesh/person-chains.ts), each a person's devices, as one `LockState` with no chain of
// its own (`genesis` ""), whoever is known to be a member here named in it (mesh/seen-devices.ts). A vault is always
// encrypted and kept by its person's own devices (the user's word: 「一律走个人加密密钥库」), security mode on or not:
// with it on, the workspace's lock in force is the vault's (Cloud `vaultLock`), never this.
//
// Who is let in by it is only a person's own devices, each proving its key for this workspace (cloud/lock.ts `admit`);
// nobody signs a member or a role into it. Where a person keeps more than one log here (begun anew, or one brought by
// someone holding their credential), the log their vaults are already signed by is theirs, then the one their box
// certificate checks against, then the newest: so a log brought later takes neither their vaults nor the secrets kept
// for them.
import { type Device, type ExtraDevice, type LockState, type Member, personFold } from "../../../shared/lock.ts";
import type { BoxCert, Vault } from "../vault/crypto.ts";

/// What the vault keeps of a workspace that this lock is made of: its vaults (whose owners and members it names, and
/// whose signatures say which of a person's logs is theirs) and its box certificates; `version` moves on as either is
/// written (vault/store.ts); `certOk` the vault's check of a box certificate against a lock (vault/crypto.ts, given:
/// the platform imports none of the parts but their types).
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
type Folded = { genesis: string; head: string; nonRemovalAt: number; genesisAt: number; chain: unknown[]; devices: { id: string; label: string; sign_key?: string; sign_keys: string[] }[] };

function fold(genesis: string, chain: unknown[], sub: string): Folded | null {
  try {
    const p = personFold(chain, sub) as unknown as { head: string; devices: { id: string; label: string; sign_key?: string; sign_keys?: string[] }[] };
    const first = chain[0] as { at?: unknown } | undefined;
    const genesisAt = typeof first?.at === "number" ? first.at : 0;
    // Track the newest non-`device.remove` entry timestamp so a late revocation pushed onto a retired root cannot
    // outrank a newer replacement root in the no-vault/no-box fallback.
    let nonRemovalAt = genesisAt;
    for (const raw of chain) {
      const e = raw as { kind?: unknown; at?: unknown } | undefined;
      if (e?.kind !== "device.remove" && typeof e?.at === "number" && e.at > nonRemovalAt) nonRemovalAt = e.at;
    }
    return {
      genesis, head: p.head, nonRemovalAt, genesisAt, chain,
      devices: p.devices.map((d) => ({ id: d.id, label: d.label, ...(typeof d.sign_key === "string" ? { sign_key: d.sign_key } : {}), sign_keys: Array.isArray(d.sign_keys) ? d.sign_keys : [] })),
    };
  } catch {
    return null;
  }
}

const subOf = (chain: unknown[]): string | null => {
  const ws = (chain[0] as { ws?: unknown } | undefined)?.ws;
  return typeof ws === "string" && ws.startsWith("person:") ? ws.slice("person:".length) : null;
};

/// The lock of one person's log alone, as `makeLock` names their devices: what a box certificate is checked by.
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

/// Which of `sub`'s logs is theirs here: the one an own vault of theirs (including tombstones so deleting a
/// re-anchored vault never reverts `sub` to a retired root) selects — preferring vaults with a `recoveryAnchor.root`
/// matching a kept chain containing `v.sig.key`, then newest `at` / `seq` / `id` — else the one their newest box
/// certificate checks against, else the newest.
function chosen(ws: string, sub: string, logs: Folded[], vaults: Vault[] | null, boxes: BoxCert[] | null, certOk: (lock: LockState, cert: BoxCert) => boolean): Folded {
  if (logs.length === 1) return logs[0]!;
  const hasKey = (l: Folded, key: string | undefined): boolean =>
    typeof key === "string" && l.devices.some((d) => d.sign_keys.includes(key) || d.sign_key === key);
  const anchoredLog = (v: Vault): Folded | undefined => {
    const root = v.recoveryAnchor?.root;
    if (typeof root !== "string" || root === "") return undefined;
    return logs.find((l) => l.genesis === root && hasKey(l, v.sig?.key));
  };
  const ownVaults = (vaults ?? [])
    .filter((v) => v.owner === sub)
    .sort((a, b) => {
      const aa = anchoredLog(a) !== undefined ? 1 : 0;
      const ba = anchoredLog(b) !== undefined ? 1 : 0;
      if (ba !== aa) return ba - aa;
      if (aa === 1) {
        const ae = typeof a.recoveryAnchor?.epoch === "number" ? a.recoveryAnchor.epoch : -1;
        const be = typeof b.recoveryAnchor?.epoch === "number" ? b.recoveryAnchor.epoch : -1;
        if (be !== ae) return be - ae;
      }
      if (b.at !== a.at) return b.at - a.at;
      if (b.seq !== a.seq) return b.seq - a.seq;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  for (const v of ownVaults) {
    const exact = anchoredLog(v);
    if (exact !== undefined) return exact;
    const by = logs.find((l) => hasKey(l, v.sig?.key));
    if (by !== undefined) return by;
  }
  const certs = [...(boxes ?? [])].sort((a, b) => b.at - a.at);
  for (const cert of certs) {
    const by = logs.find((l) => l.devices.some((d) => d.id === cert.device) && certOk(lockOfOne(ws, sub, l), cert));
    if (by !== undefined) return by;
  }
  return [...logs].sort((a, b) => a.nonRemovalAt - b.nonRemovalAt || a.genesisAt - b.genesisAt || (a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0)).at(-1)!;
}

function selectLogs(
  ws: string,
  from: PersonalSources,
  held?: VaultsHeld,
  knownSubs?: ReadonlySet<string>,
  override?: { sub: string; genesis: string },
): { vaults: Vault[] | null; picked: Map<string, Folded>; overrideFound: boolean } {
  // Scope personal logs to members of `ws` (seen members, known roles, active vaults in `ws`) or logs explicitly heard
  // in `ws`: never let another workspace's personal chain leak into `ws` or overwrite a shared device's owner.
  const vaults = held === undefined ? null : held.vaults(ws);
  const allowedSubs = new Set<string>(knownSubs);
  if (knownSubs === undefined) {
    for (const sub of from.members.members(ws).keys()) allowedSubs.add(sub);
    for (const sub of from.members.roles?.(ws).keys() ?? []) allowedSubs.add(sub);
  }
  for (const v of vaults ?? []) {
    if (v.deleted) continue;
    allowedSubs.add(v.owner);
    for (const m of v.members) allowedSubs.add(m);
  }
  const heard = from.chains.heardIn === undefined ? null : new Set(from.chains.heardIn(ws).map(([g]) => g));
  const logs = new Map<string, Folded[]>();
  for (const [genesis, chain] of from.chains.every()) {
    const sub = subOf(chain);
    if (sub === null) continue;
    if (!allowedSubs.has(sub) && !(heard !== null && heard.has(genesis))) continue;
    const f = fold(genesis, chain, sub);
    if (f === null) continue;
    const of = logs.get(sub) ?? [];
    of.push(f);
    logs.set(sub, of);
  }
  // (read only where they say something: a person with more than one log)
  const several = [...logs.values()].some((l) => l.length > 1);
  const boxes = held === undefined || !several ? null : held.boxes(ws);
  const picked = new Map<string, Folded>();
  let overrideFound = override === undefined;
  for (const [sub, of] of logs) {
    if (override !== undefined && sub === override.sub) {
      const exact = of.find((l) => l.genesis === override.genesis);
      if (exact !== undefined) {
        picked.set(sub, exact);
        overrideFound = true;
      }
      continue;
    }
    picked.set(sub, chosen(ws, sub, of, vaults, boxes?.filter((c) => of.some((l) => l.devices.some((d) => d.id === c.device))) ?? null, held?.certOk ?? (() => false)));
  }
  return { vaults, picked, overrideFound };
}

/// Temporary uncached `LockState` pinning `overrideSub` to their exact kept personal-lock chain `overrideGenesis`
/// (returning null if this station does not hold a valid folded chain for `(overrideSub, overrideGenesis)`).
/// Used solely by `PUT /vault/vaults` after verifying a `recoverySig` authorized by `prev.recoverySignPub`.
export function personalVaultLockWithOverride(
  ws: string,
  from: PersonalSources,
  held: VaultsHeld | undefined,
  overrideSub: string,
  overrideGenesis: string,
): LockState | null {
  return makeLock(ws, from, held, { sub: overrideSub, genesis: overrideGenesis });
}

/// The personal chain selected for each member in `personalVaultLock` (for GET /vault/boxes outside security mode).
export function personalVaultChains(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[]> {
  const { picked } = selectLogs(ws, from, held);
  const out: Record<string, unknown[]> = {};
  for (const [sub, f] of picked) out[sub] = f.chain;
  return out;
}

/// All valid kept personal-lock chains of `sub` on this station (for `GET /vault/boxes` `ownChains` outside security
/// mode so a replacement device can cryptographically verify pre-replace vaults anchored to a retired personal root).
export function personalOwnVaultChains(_ws: string, from: PersonalSources, sub: string): unknown[][] {
  const out: unknown[][] = [];
  for (const [genesis, chain] of from.chains.every()) {
    if (subOf(chain) !== sub) continue;
    const f = fold(genesis, chain, sub);
    if (f !== null) out.push(f.chain);
  }
  return out;
}

function makeLock(ws: string, from: PersonalSources, held?: VaultsHeld): LockState;
function makeLock(ws: string, from: PersonalSources, held: VaultsHeld | undefined, override: { sub: string; genesis: string }): LockState | null;
function makeLock(ws: string, from: PersonalSources, held?: VaultsHeld, override?: { sub: string; genesis: string }): LockState | null {
  const emails = from.members.members(ws);
  const roles = from.members.roles?.(ws);
  const knownSubs = new Set<string>(emails.keys());
  for (const sub of roles?.keys() ?? []) knownSubs.add(sub);
  const { vaults, picked, overrideFound } = selectLogs(ws, from, held, knownSubs, override);
  if (!overrideFound) return null;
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
  const extraDevices: ExtraDevice[] = [];
  const persons = new Map<string, string>();
  for (const [sub, f] of picked) {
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

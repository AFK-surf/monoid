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
import { type Device, type LockState, type Member, personFold } from "../../../shared/lock.ts";
import type { BoxCert, Vault } from "../vault/crypto.ts";

/// What the vault keeps of a workspace that this lock is made of: its vaults (whose owners and members it names, and
/// whose signatures say which of a person's logs is theirs) and its box certificates; `version` moves on as either is
/// written (vault/store.ts); `certOk` the vault's check of a box certificate against a lock (vault/crypto.ts, given:
/// the platform imports none of the parts but their types).
export type VaultsHeld = {
  version(): number;
  vaults(ws: string): Vault[];
  boxes(ws: string): BoxCert[];
  /// Recorded authoritative personal-lock genesis per personal vault (`vault_id -> genesis`).
  roots?(ws: string): ReadonlyMap<string, string>;
  /// One-time migration hook persisting a unique pre-upgrade active-signer match into `vault_roots`.
  pinRoot?(ws: string, id: string, genesis: string): void;
  certOk(lock: LockState, cert: BoxCert): boolean;
};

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
/// `devices` holds ONLY active (non-removed) devices at the current head for authorization.
/// `historicalDevices` retains every verified device/sign_key declared in `genesis`/`device` entries so removing
/// the device that signed an existing vault or box cert never lets an independently signed later root declaring
/// that same public `sign_key` hijack the established root.
type FoldedDevice = { id: string; label: string; sign_key?: string; sign_keys: string[] };
type Folded = { genesis: string; head: string; genesisAt: number; nonRemovalAt: number; chain: unknown[]; devices: FoldedDevice[]; historicalDevices: FoldedDevice[] };

function fold(genesis: string, chain: unknown[], sub: string): Folded | null {
  try {
    const p = personFold(chain, sub) as unknown as { head: string; devices: { id: string; label: string; sign_key?: string; sign_keys?: string[] }[] };
    const first = chain[0] as { at?: unknown } | undefined;
    const genesisAt = typeof first?.at === "number" ? first.at : 0;
    let nonRemovalAt = genesisAt;
    const hist = new Map<string, { id: string; label: string; sign_key?: string; sign_keys: Set<string> }>();
    const recordHist = (dev: any) => {
      if (!dev || typeof dev !== "object" || typeof dev.id !== "string") return;
      const cur: { id: string; label: string; sign_key?: string; sign_keys: Set<string> } = hist.get(dev.id) ?? {
        id: dev.id,
        label: typeof dev.label === "string" ? dev.label : "",
        sign_keys: new Set<string>(),
      };
      if (typeof dev.label === "string") cur.label = dev.label;
      if (typeof dev.sign_key === "string") {
        cur.sign_key = dev.sign_key;
        cur.sign_keys.add(dev.sign_key);
      }
      hist.set(dev.id, cur);
    };
    for (const raw of chain) {
      const e = raw as { kind?: unknown; at?: unknown; body?: any } | undefined;
      if (e?.kind !== "device.remove" && typeof e?.at === "number" && e.at > nonRemovalAt) nonRemovalAt = e.at;
      if (e?.kind === "genesis") recordHist(e.body?.device);
      else if (e?.kind === "device") recordHist(e.body);
    }
    return {
      genesis, head: p.head, genesisAt, nonRemovalAt, chain,
      devices: p.devices.map((d) => ({ id: d.id, label: d.label, ...(typeof d.sign_key === "string" ? { sign_key: d.sign_key } : {}), sign_keys: Array.isArray(d.sign_keys) ? d.sign_keys : [] })),
      historicalDevices: [...hist.values()].map((d) => ({ id: d.id, label: d.label, ...(d.sign_key !== undefined ? { sign_key: d.sign_key } : {}), sign_keys: [...d.sign_keys] })),
    };
  } catch {
    return null;
  }
}

const subOf = (chain: unknown[]): string | null => {
  const ws = (chain[0] as { ws?: unknown } | undefined)?.ws;
  return typeof ws === "string" && ws.startsWith("person:") ? ws.slice("person:".length) : null;
};

/// The lock of one person's log alone, from a device list: what a box certificate is checked by during root selection.
function lockOfDevices(ws: string, sub: string, genesis: string, list: readonly FoldedDevice[]): LockState {
  const devices = new Map<string, Device>();
  const signKeys = new Map<string, string[]>();
  for (const d of list) {
    const had = devices.get(d.id);
    const prev = signKeys.get(d.id) ?? [];
    const signKey = d.sign_key ?? had?.sign_key;
    devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
    signKeys.set(d.id, prev.length === 0 ? d.sign_keys : [...new Set([...prev, ...d.sign_keys])]);
  }
  return bare(ws, new Map([[sub, { sub, email: "", role: "member" }]]), devices, signKeys, new Map([[sub, genesis]]));
}

function bare(ws: string, members: Map<string, Member>, devices: Map<string, Device>, signKeys: Map<string, string[]>, persons: Map<string, string>): LockState {
  return {
    ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null, members, devices, signKeys,
    passkeys: new Map(), signed: new Set([...devices.values()].map((d) => d.sub)), stations: new Map(), gateways: new Set(), persons, disabled: false,
  };
}

/// Which of `sub`'s logs is theirs here:
/// 1. Active own vaults of `sub`:
///    a) Recorded authoritative genesis (`vault_roots`) if present in `logs` (retained across vault-signer revocation
///       and restart so an independently signed root declaring the same `sign_key` can never hijack the vault);
///    b) Else active head signer match (`l.devices` in first-seen order — unambiguously preserves pre-upgrade legacy
///       selection when a retired root removed the signer and the current root still holds it active; migrates a
///       unique active match into `vault_roots` via `pinRoot`);
///    c) Else historical verified signer fallback (`l.historicalDevices` in first-seen order).
/// 2. Else newest box certificate (`at` descending): active device match first, then historical device fallback
///    (so removing the box-cert signing device retains the certificate's root across Node & Pion identically).
/// 3. Else (no active vault or box yet) highest `(nonRemovalAt, genesisAt, genesis)` descending so an archived
///    root receiving a late `device.remove` never flips selection back to the retired root.
function chosen(
  ws: string,
  sub: string,
  logs: Folded[],
  vaults: Vault[] | null,
  roots: ReadonlyMap<string, string> | null,
  pinRoot: ((ws: string, id: string, genesis: string) => void) | undefined,
  boxes: BoxCert[] | null,
  certOk: (lock: LockState, cert: BoxCert) => boolean,
): Folded {
  if (logs.length === 1) return logs[0]!;
  const ownVaults = (vaults ?? []).filter((v) => v.owner === sub && !v.deleted);
  // 1a. Recorded authoritative vault-to-genesis association (`vault_roots`).
  if (roots !== null) {
    for (const v of ownVaults) {
      const pinned = roots.get(v.id);
      if (pinned === undefined) continue;
      const by = logs.find((l) => l.genesis === pinned);
      if (by !== undefined) return by;
    }
  }
  // 1b. Pre-upgrade / unrecorded vaults: active head signer match first (migrate unique match to `vault_roots`).
  for (const v of ownVaults) {
    const key = v.sig?.key;
    if (!key) continue;
    const matches = logs.filter((l) => l.devices.some((d) => d.sign_keys.includes(key) || d.sign_key === key));
    if (matches.length > 0) {
      if (matches.length === 1 && v.scope !== "workspace" && v.id) pinRoot?.(ws, v.id, matches[0]!.genesis);
      return matches[0]!;
    }
  }
  // 1c. Historical verified signer fallback when no root holds the vault signer active.
  for (const v of ownVaults) {
    const key = v.sig?.key;
    if (!key) continue;
    const by = logs.find((l) => l.historicalDevices.some((d) => d.sign_keys.includes(key) || d.sign_key === key));
    if (by !== undefined) return by;
  }
  // 2. Box certificates (newest first): active device match, then verified historical device fallback.
  const certs = [...(boxes ?? [])].sort((a, b) => b.at - a.at);
  for (const cert of certs) {
    const active = logs.find((l) => l.devices.some((d) => d.id === cert.device) && certOk(lockOfDevices(ws, sub, l.genesis, l.devices), cert));
    if (active !== undefined) return active;
    const hist = logs.find((l) => l.historicalDevices.some((d) => d.id === cert.device) && certOk(lockOfDevices(ws, sub, l.genesis, l.historicalDevices), cert));
    if (hist !== undefined) return hist;
  }
  return [...logs].sort(
    (a, b) => (b.nonRemovalAt - a.nonRemovalAt) || (b.genesisAt - a.genesisAt) || (a.genesis < b.genesis ? 1 : a.genesis > b.genesis ? -1 : 0),
  )[0]!;
}

function selectLogs(
  ws: string,
  from: PersonalSources,
  held?: VaultsHeld,
  knownSubs?: ReadonlySet<string>,
): { vaults: Vault[] | null; picked: Map<string, Folded> } {
  // Scope personal logs to members of `ws` (seen members, known roles, active vaults in `ws`) or logs explicitly heard
  // in `ws`: never let another workspace's personal chain leak into `ws` or overwrite a shared device's owner.
  const vaults = held === undefined ? null : held.vaults(ws);
  const roots = held?.roots === undefined ? null : held.roots(ws);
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
  for (const [sub, of] of logs) {
    // Also persist unique pre-upgrade vault->root matches even when only 1 log is currently kept,
    // so an attacker importing a second root later cannot race an unmigrated vault.
    if (of.length === 1 && vaults !== null && held?.pinRoot !== undefined) {
      const only = of[0]!;
      for (const v of vaults) {
        if (v.owner !== sub || v.deleted || v.scope === "workspace" || !v.id) continue;
        if (roots?.has(v.id)) continue;
        const key = v.sig?.key;
        if (key && only.devices.some((d) => d.sign_keys.includes(key) || d.sign_key === key)) {
          held.pinRoot(ws, v.id, only.genesis);
        }
      }
    }
    picked.set(
      sub,
      chosen(
        ws,
        sub,
        of,
        vaults,
        roots,
        held?.pinRoot,
        boxes?.filter((c) => of.some((l) => l.historicalDevices.some((d) => d.id === c.device))) ?? null,
        held?.certOk ?? (() => false),
      ),
    );
  }
  return { vaults, picked };
}

/// The personal chain selected for each member in `personalVaultLock` (for GET /vault/boxes outside security mode).
export function personalVaultChains(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[]> {
  const { picked } = selectLogs(ws, from, held);
  const out: Record<string, unknown[]> = {};
  for (const [sub, f] of picked) out[sub] = f.chain;
  return out;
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
  for (const [sub, f] of picked) {
    name(sub);
    persons.set(sub, f.genesis);
    for (const d of f.devices) {
      const had = devices.get(d.id);
      const sameSub = had?.sub === sub;
      const prev = sameSub ? (signKeys.get(d.id) ?? []) : [];
      const signKey = d.sign_key ?? (sameSub ? had?.sign_key : undefined);
      devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
      signKeys.set(d.id, prev.length === 0 ? d.sign_keys : [...new Set([...prev, ...d.sign_keys])]);
    }
  }
  return bare(ws, members, devices, signKeys, persons);
}

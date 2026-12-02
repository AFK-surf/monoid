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
import { createHash } from "node:crypto";
import {
  PERSON_CHAIN_CANDIDATES_MAX,
  personSupersedes,
  personVerifiedSignKeys,
  unsupersededPersonChains,
} from "../../../client/core-ts/src/lock-form.ts";
import { type Device, type LockState, type Member, personFold, signatureOk } from "../../../shared/lock.ts";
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
type FoldedDevice = { key: string; id: string; label: string; sign_key?: string; sign_keys: string[] };
type Folded = {
  genesis: string;
  head: string;
  nonRemovalAt: number;
  genesisAt: number;
  chain: unknown[];
  devices: FoldedDevice[];
  deviceKeys: string[];
  verifiedSignKeys: Set<string>;
  supersedes: Map<string, Set<string>>;
};

function verifySignKeySig(signKey: string, sigHex: string, tag: string, formText: string): boolean {
  if (!signKey.startsWith("ed25519:") || sigHex.length !== 128 || !/^[0-9a-f]+$/i.test(sigHex)) return false;
  try {
    const digest = createHash("sha256").update(formText, "utf8").digest();
    const message = Buffer.concat([Buffer.from(`${tag}\0`, "utf8"), digest]);
    return signatureOk(signKey, Buffer.from(sigHex, "hex"), message);
  } catch {
    return false;
  }
}

function fold(genesis: string, chain: unknown[], sub: string): Folded | null {
  try {
    const p = personFold(chain, sub) as unknown as { head: string; devices: { key: string; id: string; label: string; sign_key?: string; sign_keys?: string[] }[] };
    const first = chain[0] as { at?: unknown } | undefined;
    const genesisAt = typeof first?.at === "number" ? first.at : 0;
    // Track the newest non-`device.remove` entry timestamp so a late revocation pushed onto a retired root cannot
    // outrank a newer replacement root in the no-vault/no-box fallback.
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
      genesis, head: p.head, nonRemovalAt, genesisAt, chain, devices,
      deviceKeys,
      verifiedSignKeys: personVerifiedSignKeys(chain, sub, genesis, new Set(deviceKeys), verifySignKeySig),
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

function bare(ws: string, members: Map<string, Member>, devices: Map<string, Device>, signKeys: Map<string, string[]>, persons: Map<string, string>): LockState {
  return {
    ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null, members, devices, signKeys,
    passkeys: new Map(), signed: new Set([...devices.values()].map((d) => d.sub)), stations: new Map(), gateways: new Set(), persons, disabled: false,
  };
}

const deviceHasKey = (d: FoldedDevice, key: string) => d.sign_keys.includes(key) || d.sign_key === key;
const logHasKey = (l: Folded, key: string) => l.devices.some((d) => deviceHasKey(d, key));

/// Picks one personal-lock chain for `sub`, or `null` (fail closed) on unresolved cryptographic conflicts:
/// 0. Drop chains strictly superseded by another candidate (`unsupersededPersonChains`).
/// 1. Active own vaults of `sub`: match cryptographically verified `sign_key_sig` first; fall back to unverified
///    `sign_key` only when unique, failing closed (`null`) on unverified conflicts.
/// 2. Active shared vaults where `sub` already has a keyed cert in `v.keys`: same `sign_key_sig`-first, fail-closed
///    semantics.
/// 3. Box certificates (when no vaults matched): a unique matching root wins; if multiple roots match boxes, accept
///    only a single `sign_key_sig`-verified root when all matched certs share one `sig.key`, otherwise fail closed.
/// 4. Fallback when neither vaults nor box certificates anchor any candidate: `(nonRemovalAt, genesisAt, genesis)` desc.
function chosen(ws: string, sub: string, logs: Folded[], vaults: Vault[] | null, boxes: BoxCert[] | null, certOk: (lock: LockState, cert: BoxCert) => boolean): Folded | null {
  let pool = unsupersededPersonChains(logs);
  if (pool.length === 0) return null;
  if (pool.length === 1) return pool[0]!;
  const locks = new Map<string, LockState>();
  const lockFor = (l: Folded): LockState => {
    let s = locks.get(l.genesis);
    if (s === undefined) locks.set(l.genesis, (s = lockOfOne(ws, sub, l)));
    return s;
  };
  const activeVaults = (vaults ?? []).filter((v) => !v.deleted);

  // 1a. Active own vaults of `sub`: cryptographic `sign_key_sig` proof first.
  const ownVaults = activeVaults.filter((v) => v.owner === sub && typeof v.sig?.key === "string" && v.sig.key !== "");
  let ownVerifiedMatched = false;
  for (const v of ownVaults) {
    const verified = pool.filter((l) => l.verifiedSignKeys.has(v.sig.key));
    if (verified.length === 1) return verified[0]!;
    if (verified.length > 1) {
      pool = verified;
      ownVerifiedMatched = true;
    }
  }
  if (ownVerifiedMatched) return null;
  // 1b. Legacy own-vault fallback without `sign_key_sig`: unique match wins; unverified conflict fails closed.
  for (const v of ownVaults) {
    const byKey = pool.filter((l) => logHasKey(l, v.sig.key));
    if (byKey.length === 1) return byKey[0]!;
    if (byKey.length > 1) return null;
  }

  // 2. Active shared vaults where `sub` already has a keyed cert in `v.keys`.
  const sharedVaults = activeVaults.filter((v) => v.owner !== sub && v.members.includes(sub) && (v.keys?.length ?? 0) > 0);
  let sharedVerifiedMatched = false;
  for (const v of sharedVaults) {
    const verified = pool.filter((l) => (v.keys ?? []).some((k) => typeof k.cert.sig?.key === "string" && l.verifiedSignKeys.has(k.cert.sig.key) && l.devices.some((d) => d.id === k.cert.device) && certOk(lockFor(l), k.cert)));
    if (verified.length === 1) return verified[0]!;
    if (verified.length > 1) {
      pool = verified;
      sharedVerifiedMatched = true;
    }
  }
  if (sharedVerifiedMatched) return null;
  for (const v of sharedVaults) {
    const byCert = pool.filter((l) => (v.keys ?? []).some((k) => l.devices.some((d) => d.id === k.cert.device) && certOk(lockFor(l), k.cert)));
    if (byCert.length === 1) return byCert[0]!;
    if (byCert.length > 1) return null;
  }

  // 3. Box certificates (no vault anchors matched).
  const allBoxes = boxes ?? [];
  const certMatches: Folded[] = [];
  const matchedSignKeys = new Set<string>();
  for (const l of pool) {
    let hit = false;
    for (const cert of allBoxes) {
      if (l.devices.some((d) => d.id === cert.device) && certOk(lockFor(l), cert)) {
        hit = true;
        if (typeof cert.sig?.key === "string" && cert.sig.key !== "") matchedSignKeys.add(cert.sig.key);
      }
    }
    if (hit) certMatches.push(l);
  }
  if (certMatches.length === 1) return certMatches[0]!;
  if (certMatches.length > 1) {
    if (matchedSignKeys.size === 1) {
      const onlyKey = [...matchedSignKeys][0]!;
      const verified = certMatches.filter((l) => l.verifiedSignKeys.has(onlyKey));
      if (verified.length === 1) return verified[0]!;
    }
    return null;
  }

  // 4. Fallback when neither vaults nor box certificates anchor any candidate.
  return [...pool].sort((a, b) => a.nonRemovalAt - b.nonRemovalAt || a.genesisAt - b.genesisAt || (a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0)).at(-1)!;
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
  const logs = new Map<string, Map<string, Folded>>();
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
    }
  }
  // (read only where they say something: a person with more than one log)
  const several = [...logs.values()].some((l) => l.size > 1);
  const boxes = held === undefined || !several ? null : held.boxes(ws);
  const picked = new Map<string, Folded>();
  for (const [sub, byRoot] of logs) {
    const of = [...byRoot.values()];
    const selected = chosen(ws, sub, of, vaults, boxes?.filter((c) => of.some((l) => l.devices.some((d) => d.id === c.device))) ?? null, held?.certOk ?? (() => false));
    if (selected !== null) picked.set(sub, selected);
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

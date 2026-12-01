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
type Folded = { genesis: string; head: string; at: number; chain: unknown[]; devices: { id: string; label: string; sign_key?: string; sign_keys: string[] }[] };

function fold(genesis: string, chain: unknown[], sub: string): Folded | null {
  try {
    const p = personFold(chain, sub) as unknown as { head: string; devices: { id: string; label: string; sign_key?: string; sign_keys?: string[] }[] };
    const last = chain.at(-1) as { at?: unknown } | undefined;
    return {
      genesis, head: p.head, at: typeof last?.at === "number" ? last.at : 0, chain,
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

function bare(ws: string, members: Map<string, Member>, devices: Map<string, Device>, signKeys: Map<string, string[]>, persons: Map<string, string>): LockState {
  return {
    ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null, members, devices, signKeys,
    passkeys: new Map(), signed: new Set([...devices.values()].map((d) => d.sub)), stations: new Map(), gateways: new Set(), persons, disabled: false,
  };
}

/// Which of `sub`'s logs are theirs here, never by the order they or the vaults are kept in nor by a time a signer
/// wrote: those any own vault of theirs is signed by (a signer may be on several, a device that joined a second lock:
/// issue #9639); of those (or all, where none is), those any of their box certificates checks against (where some do).
/// Several left are told apart by nothing signed: until a signed word says which one the others moved to, only the
/// devices on every one of them are let in (`shared`, `makeLock`), the smallest genesis hash said, and `GET
/// /vault/boxes` gives them all (`personalVaultChains`; the core's `mergeMemberChains` goes by the same rule).
function chosen(ws: string, sub: string, logs: Folded[], vaults: Vault[] | null, boxes: BoxCert[] | null, certOk: (lock: LockState, cert: BoxCert) => boolean): Folded[] {
  const signers = (vaults ?? []).filter((v) => v.owner === sub && !v.deleted).map((v) => v.sig?.key);
  const signed = logs.filter((l) => l.devices.some((d) => signers.some((key) => d.sign_keys.includes(key) || d.sign_key === key)));
  const pool = signed.length > 0 ? signed : logs;
  const certed = pool.filter((l) => (boxes ?? []).some((cert) => l.devices.some((d) => d.id === cert.device) && certOk(lockOfOne(ws, sub, l), cert)));
  return [...(certed.length > 0 ? certed : pool)].sort((a, b) => (a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0));
}

/// The devices let in of a person's logs left (`chosen`): one log's all; of several, those on every one of them with
/// the signing keys every one says for them (the device that joined a second lock), none another log alone names.
function shared(fs: Folded[]): Folded["devices"] {
  if (fs.length === 1) return fs[0]!.devices;
  const keysOf = (d: Folded["devices"][number]) => [...d.sign_keys, ...(d.sign_key !== undefined ? [d.sign_key] : [])];
  return fs[0]!.devices.flatMap((d) => {
    const keys = fs.slice(1).reduce((ks, f) => {
      const o = f.devices.find((x) => x.id === d.id);
      return o === undefined ? [] : ks.filter((k) => keysOf(o).includes(k));
    }, keysOf(d));
    return keys.length === 0 ? [] : [{ id: d.id, label: d.label, ...(d.sign_key !== undefined && keys.includes(d.sign_key) ? { sign_key: d.sign_key } : {}), sign_keys: d.sign_keys.filter((k) => keys.includes(k)) }];
  });
}

function selectLogs(
  ws: string,
  from: PersonalSources,
  held?: VaultsHeld,
  knownSubs?: ReadonlySet<string>,
): { vaults: Vault[] | null; picked: Map<string, Folded[]> } {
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
  const picked = new Map<string, Folded[]>();
  for (const [sub, of] of logs) {
    picked.set(sub, chosen(ws, sub, of, vaults, boxes?.filter((c) => of.some((l) => l.devices.some((d) => d.id === c.device))) ?? null, held?.certOk ?? (() => false)));
  }
  return { vaults, picked };
}

/// The personal chain selected for each member in `personalVaultLock` (for GET /vault/boxes outside security mode);
/// where several are left (`chosen`), all of them, a list of chains, smallest genesis first: the core lets in the
/// devices on every one (`shared`), and a core of before, reading no chain in it, none of that person's.
export function personalVaultChains(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[]> {
  const { picked } = selectLogs(ws, from, held);
  const out: Record<string, unknown[]> = {};
  for (const [sub, fs] of picked) out[sub] = fs.length === 1 ? fs[0]!.chain : fs.map((f) => f.chain);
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
  for (const [sub, fs] of picked) {
    name(sub);
    persons.set(sub, fs[0]!.genesis);
    for (const d of shared(fs)) {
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

// The workspace lock's forms, one for the stations (station/src/cloud/lock.ts), the cloud
// (cloud/src/lock.ts, which takes the stations') and devices (lock.ts): what is hashed and how a short code is read off
// a hash. Pure: each side hashes with its own SHA-256 (node's, or @noble's where there is no node).

/// JSON with object keys sorted, no space: what is hashed. Only integers, strings, booleans, null, arrays, objects;
/// `invalid` makes the error for anything else (the core's own kind there).
export function canonical(v: unknown, invalid: (why: string) => Error = (why) => new Error(why)): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw invalid("lock entries hold integers only");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x, invalid)).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k], invalid)}`).join(",")}}`;
  }
  throw invalid("not a lock value");
}

/// What an entry's hash is of: everything but its signature.
export type Hashed = { v: number; ws: string; seq: number; prev: string | null; at: number; kind: string; body: unknown };
export function entryText(e: Hashed, invalid?: (why: string) => Error): string {
  const { v, ws, seq, prev, at, kind, body } = e;
  return `stillfail-lock/1\n${canonical({ v, ws, seq, prev, at, kind, body }, invalid)}`;
}

/// What a device's short code is the hash of: its base key, tagged.
export const codeText = (base: string) => `stillfail-lock-code/1\0${base}`;

/// A device's short code from the hash of `codeText`: what a person compares, on the new device and where it is
/// confirmed.
export function shortCodeOf(hash: Uint8Array): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  let out = "";
  for (let i = 0; i < 6; i++) out += alphabet[hash[i]! % 32];
  return `${out.slice(0, 3)}-${out.slice(3)}`;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/// Upper bound on distinct candidate personal-lock roots evaluated together for a single person.
export const PERSON_CHAIN_CANDIDATES_MAX = 32;

/// Domain-separation tags for `sign_key_sig`: proves the holder of a device's vault signing key (`sign_key`)
/// explicitly attested this personal-lock genesis/entry, preventing an attacker who copies `sign_key` onto a forged
/// genesis from impersonating the vault signer.
export const TAG_PERSON_SIGN_KEY_GENESIS = "stillfail.person.sign_key.genesis.v1";
export const TAG_PERSON_SIGN_KEY_DEVICE = "stillfail.person.sign_key.device.v1";

export function personSignKeyGenesisForm(p: { sub: string; id: string; key: string; sign_key: string }): string {
  return canonical({ id: p.id, key: p.key, sign_key: p.sign_key, sub: p.sub });
}

export function personSignKeyDeviceForm(p: { sub: string; genesis: string; id: string; key: string; sign_key: string }): string {
  return canonical({ genesis: p.genesis, id: p.id, key: p.key, sign_key: p.sign_key, sub: p.sub });
}

/// Vault signing keys (`sign_key`) cryptographically bound to this folded personal-lock chain via a valid
/// `sign_key_sig` on a self-signed `genesis` or `device` entry for a currently-active device key.
export function personVerifiedSignKeys(
  chain: readonly unknown[],
  sub: string,
  genesis: string,
  activeDeviceKeys: ReadonlySet<string>,
  verifyTagged: (signKey: string, sigHex: string, tag: string, formText: string) => boolean,
): Set<string> {
  const out = new Set<string>();
  for (const raw of chain) {
    const e = raw as { kind?: unknown; body?: unknown; sig?: { key?: unknown } } | undefined;
    const sigKey = e?.sig?.key;
    if (typeof sigKey !== "string" || sigKey === "" || !activeDeviceKeys.has(sigKey)) continue;
    let dev: { key?: unknown; id?: unknown; sign_key?: unknown; sign_key_sig?: unknown } | undefined;
    let tag: string | null = null;
    if (e?.kind === "genesis") {
      const body = e.body as { device?: unknown } | undefined;
      dev = body?.device as { key?: unknown; id?: unknown; sign_key?: unknown; sign_key_sig?: unknown } | undefined;
      tag = TAG_PERSON_SIGN_KEY_GENESIS;
    } else if (e?.kind === "device") {
      dev = e.body as { key?: unknown; id?: unknown; sign_key?: unknown; sign_key_sig?: unknown } | undefined;
      tag = TAG_PERSON_SIGN_KEY_DEVICE;
    }
    if (
      dev === undefined ||
      tag === null ||
      dev.key !== sigKey ||
      typeof dev.id !== "string" ||
      !HEX64.test(dev.id) ||
      typeof dev.sign_key !== "string" ||
      !dev.sign_key.startsWith("ed25519:") ||
      typeof dev.sign_key_sig !== "string" ||
      !HEX128.test(dev.sign_key_sig)
    ) continue;
    const formText =
      tag === TAG_PERSON_SIGN_KEY_GENESIS
        ? personSignKeyGenesisForm({ sub, id: dev.id, key: sigKey, sign_key: dev.sign_key })
        : personSignKeyDeviceForm({ sub, genesis, id: dev.id, key: sigKey, sign_key: dev.sign_key });
    if (verifyTagged(dev.sign_key, dev.sign_key_sig, tag, formText)) out.add(dev.sign_key);
  }
  return out;
}

/// Verified supersession declarations on a folded personal-lock chain.
/// Maps each target genesis hash to the set of personal-lock keys (`sig.key`) that self-signed a `genesis` or `device`
/// entry naming that target in `supersedes`.
export function personSupersedes(chain: readonly unknown[], selfGenesis: string): Map<string, Set<string>> {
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

/// Every personal-lock key (`sig.key`) that signed at least one entry on a folded chain.
export function personSigners(chain: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const raw of chain) {
    const key = (raw as { sig?: { key?: unknown } } | undefined)?.sig?.key;
    if (typeof key === "string" && key !== "") out.add(key);
  }
  return out;
}

export type PersonChainMeta = {
  genesis: string;
  deviceKeys: readonly string[];
  supersedes: ReadonlyMap<string, ReadonlySet<string>>;
};

/// Drops candidate personal-lock chains strictly superseded by another candidate.
/// Chain X directly supersedes chain Y when Y has at least one active device and at least one currently-active device
/// key of Y signed `supersedes` naming Y's genesis on X. (Any active key on Y already holds unilateral authority to
/// remove other devices on Y, so requiring every key only deadlocks lost-device restarts without adding security; if a
/// key is removed on Y it is no longer in `deviceKeys`.) Transitive reachability is computed, and mutual cycles stay
/// unless another chain strictly supersedes them.
export function unsupersededPersonChains<T extends PersonChainMeta>(chains: readonly T[]): T[] {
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

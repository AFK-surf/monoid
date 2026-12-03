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

/// Upper bound on distinct candidate personal-lock roots evaluated together for a single person.
export const PERSON_CHAIN_CANDIDATES_MAX = 32;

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

export type PersonRecoverySucc = { root: string; at: number };

export type PersonChainMeta = {
  genesis: string;
  deviceKeys: readonly string[];
  supersedes: ReadonlyMap<string, ReadonlySet<string>>;
  /// Optional Wave 6C-2 verified per-workspace 24-word recovery public key (`recovery_pubs[wsTag]`).
  recoveryPub?: string | null;
  /// Optional Wave 6C-2 verified per-workspace recovery succession entries (`recovery_succeeds[wsTag]`).
  recoverySucceeds?: readonly PersonRecoverySucc[];
  /// Genesis entry timestamp (seconds), used only as deterministic tie-break within a verified `recoveryPub` component.
  genesisAt?: number;
};

/// Drops candidate personal-lock chains strictly superseded by another candidate.
/// Chain X directly supersedes chain Y when either:
/// 1. Y has at least one active device and at least one currently-active device key of Y signed `supersedes` naming
///    Y's genesis on X, OR
/// 2. Wave 6C-2 24-word recovery succession: X and Y share the same verified per-workspace `recoveryPub` and X carries
///    a verified `recoverySucceeds` edge naming Y (with deterministic tie-break `depth -> maxAt -> genesisAt -> root`
///    within an undirected connected component of verified same-`recoveryPub` recovery edges, matching `successionResult`).
/// Enforces `PERSON_CHAIN_CANDIDATES_MAX` before building the reachability matrix. Transitive reachability is computed,
/// and mutual cycles stay unless another chain strictly supersedes them.
export function unsupersededPersonChains<T extends PersonChainMeta>(
  chains: readonly T[],
  maxCandidates = PERSON_CHAIN_CANDIDATES_MAX,
): T[] {
  const capped = chains.length > maxCandidates ? chains.slice(0, maxCandidates) : chains;
  const n = capped.length;
  if (n <= 1) return [...capped];
  const reach: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  // Verified 6C-2 `recoverySucceeds` edges (`from` = superseded root index, `to` = succeeding root index).
  const recOut: { to: number; at: number }[][] = Array.from({ length: n }, () => []);
  const recIn: number[][] = Array.from({ length: n }, () => []);
  const byGenesis = new Map<string, number>();
  for (let i = 0; i < n; i++) byGenesis.set(capped[i]!.genesis, i);
  for (let i = 0; i < n; i++) {
    const xi = capped[i]!;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const yj = capped[j]!;
      if (xi.genesis === yj.genesis) continue;
      if (yj.deviceKeys.length > 0) {
        const attested = xi.supersedes.get(yj.genesis);
        if (attested !== undefined && yj.deviceKeys.some((k) => attested.has(k))) reach[i]![j] = true;
      }
    }
    if (typeof xi.recoveryPub === "string" && xi.recoveryPub !== "" && Array.isArray(xi.recoverySucceeds)) {
      for (const s of xi.recoverySucceeds) {
        if (s.root === xi.genesis) continue;
        const prevIdx = byGenesis.get(s.root);
        if (prevIdx === undefined || prevIdx === i) continue;
        const prev = capped[prevIdx]!;
        if (prev.recoveryPub !== xi.recoveryPub) continue;
        reach[i]![prevIdx] = true;
        const list = recOut[prevIdx]!;
        const had = list.find((e) => e.to === i);
        if (had !== undefined) {
          if (s.at > had.at) had.at = s.at;
        } else {
          list.push({ to: i, at: s.at });
          recIn[i]!.push(prevIdx);
        }
      }
    }
  }
  // Within each undirected connected component of verified same-`recoveryPub` edges (e.g. concurrent dual-station
  // 24-word recovery `A -> B1` and `A -> B2`), converge to the deterministic winning terminal matching 6C-2.
  const seenRec = new Set<number>();
  for (let start = 0; start < n; start++) {
    if (seenRec.has(start) || (recOut[start]!.length === 0 && recIn[start]!.length === 0)) continue;
    const comp = new Set<number>([start]);
    const queue = [start];
    for (let q = 0; q < queue.length; q++) {
      const u = queue[q]!;
      seenRec.add(u);
      for (const e of recOut[u]!) if (!comp.has(e.to)) { comp.add(e.to); queue.push(e.to); }
      for (const p of recIn[u]!) if (!comp.has(p)) { comp.add(p); queue.push(p); }
    }
    const depth = new Map<number, number>();
    const maxAt = new Map<number, number>();
    for (const u of comp) { depth.set(u, 0); maxAt.set(u, 0); }
    for (let round = 0; round < comp.size; round++) {
      let changed = false;
      for (const u of comp) {
        const du = depth.get(u) ?? 0;
        for (const e of recOut[u]!) {
          if (!comp.has(e.to)) continue;
          const cand = Math.min(du + 1, comp.size);
          if (cand > (depth.get(e.to) ?? 0)) { depth.set(e.to, cand); changed = true; }
          if (e.at > (maxAt.get(e.to) ?? 0)) maxAt.set(e.to, e.at);
        }
      }
      if (!changed) break;
    }
    const terms = [...comp].filter((u) => !recOut[u]!.some((e) => comp.has(e.to)));
    const cands = terms.length > 0 ? terms : [...comp];
    cands.sort((a, b) => {
      const dd = (depth.get(b) ?? 0) - (depth.get(a) ?? 0);
      if (dd !== 0) return dd;
      const da = (maxAt.get(b) ?? 0) - (maxAt.get(a) ?? 0);
      if (da !== 0) return da;
      const ga = capped[a]!.genesisAt ?? 0;
      const gb = capped[b]!.genesisAt ?? 0;
      if (gb !== ga) return gb - ga;
      const ra = capped[a]!.genesis;
      const rb = capped[b]!.genesis;
      return ra < rb ? -1 : ra > rb ? 1 : 0;
    });
    const winner = cands[0]!;
    for (const u of comp) {
      if (u !== winner) reach[winner]![u] = true;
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
  return capped.filter((_, j) => {
    for (let i = 0; i < n; i++) {
      if (i !== j && reach[i]![j] && !reach[j]![i]) return false;
    }
    return true;
  });
}

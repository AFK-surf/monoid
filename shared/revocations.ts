// Whether going from a person's log's chain `kept` to another branch `next` of the same root keeps every revocation
// `kept` made: the one check every keeper (the cloud's `reconcile`, a station taking the cloud's chain, a device
// taking a cloud readback) runs before it changes branch, beside the rules' fork choice (`personChain`). The fork
// choice alone lets a device taken off sign a branch from before its removal that wins at its parent (a removal of the
// device that took it off, or an entry with a smaller tie value) and so come back; a keeper never changes branch for
// one that brings back a device or web page `kept` took off and has not put on again, or holds an entry after the fork
// signed by such a device. Pure (entries and a hash function only), so the cloud, the station and the client core run
// the very same code; the Pion station and core say it 1:1 (`station_cloud` `preserves_revocations`, `sync`
// `personal_preserves_revocations`).

export type RevocationEntry = { kind: string; body?: unknown; sig?: { key?: unknown } | null };

const field = (v: unknown, k: string): unknown => (v !== null && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/// The devices (by `key`, with the `sign_key` each said) and web pages (by `id`) a chain leaves on, and every device
/// key, `sign_key` and web id it took off, as its entries say in order.
function standing(chain: readonly RevocationEntry[]) {
  const devices = new Map<string, string | null>();
  const webs = new Set<string>();
  const removedKeys = new Set<string>();
  const removedSignKeys = new Set<string>();
  const removedWebs = new Set<string>();
  for (const e of chain) {
    if (e.kind === "genesis" || e.kind === "device") {
      const d = e.kind === "genesis" ? field(e.body, "device") : e.body;
      const key = str(field(d, "key"));
      if (key !== null) devices.set(key, str(field(d, "sign_key")));
    } else if (e.kind === "device.remove") {
      const key = str(field(e.body, "key"));
      if (key === null) continue;
      removedKeys.add(key);
      const sk = devices.get(key);
      if (sk !== undefined && sk !== null) removedSignKeys.add(sk);
      devices.delete(key);
    } else if (e.kind === "web") {
      const id = str(field(e.body, "id"));
      if (id !== null) webs.add(id);
    } else if (e.kind === "web.remove") {
      const id = str(field(e.body, "id"));
      if (id === null) continue;
      removedWebs.add(id);
      webs.delete(id);
    }
  }
  return { devices, webs, removedKeys, removedSignKeys, removedWebs };
}

/// True where `next` goes on from `kept` (nothing of it left), or, branching off it, brings back no device or web page
/// `kept` took off and is not on again, and holds no entry after the fork signed by such a device.
export function preservesRevocations(kept: readonly RevocationEntry[], next: readonly RevocationEntry[], hashOf: (e: RevocationEntry) => string): boolean {
  let fork = 0;
  while (fork < kept.length && fork < next.length && hashOf(kept[fork]!) === hashOf(next[fork]!)) fork++;
  if (fork >= kept.length) return true;
  const was = standing(kept);
  const now = standing(next);
  const revokedKeys = new Set([...was.removedKeys].filter((k) => !was.devices.has(k)));
  const liveSignKeys = new Set([...was.devices.values()].filter((k): k is string => k !== null));
  const revokedSignKeys = new Set([...was.removedSignKeys].filter((k) => !liveSignKeys.has(k)));
  const revokedWebs = new Set([...was.removedWebs].filter((id) => !was.webs.has(id)));
  for (const [key, sk] of now.devices) if (revokedKeys.has(key) || (sk !== null && revokedSignKeys.has(sk))) return false;
  for (const id of now.webs) if (revokedWebs.has(id)) return false;
  for (const e of next.slice(fork)) {
    const by = str(field(e.sig, "key"));
    if (by !== null && revokedKeys.has(by)) return false;
  }
  return true;
}

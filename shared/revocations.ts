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

/// The devices (by `key`, with every `sign_key` each said, as `rules/src/lock/person.mbt` keeps them: a device said
/// again with the same `id` keeps those it said before) and web pages (by `id`) a chain leaves on, and every device key,
/// `sign_key` and web id it took off, as its entries say in order.
function standing(chain: readonly RevocationEntry[]) {
  const devices = new Map<string, { id: string | null; signKeys: Set<string> }>();
  const webs = new Set<string>();
  const removedKeys = new Set<string>();
  const removedSignKeys = new Set<string>();
  const removedWebs = new Set<string>();
  const recoveryPins = new Map<string, { pub: string; attestors: Set<string>; solePinner: string | null }>();
  let retiredRecovery: { attestors: Set<string>; solePinner: string | null; devicesCount: number } | null = null;
  for (const e of chain) {
    if (e.kind === "genesis" || e.kind === "device") {
      const d = e.kind === "genesis" ? field(e.body, "device") : e.body;
      const key = str(field(d, "key"));
      if (key === null) continue;
      const id = str(field(d, "id"));
      const had = devices.get(key);
      const signKeys = had !== undefined && had.id === id ? new Set(had.signKeys) : new Set<string>();
      const sk = str(field(d, "sign_key"));
      if (sk !== null) signKeys.add(sk);
      devices.set(key, { id, signKeys });
      if (e.kind === "device") {
        const rp = field(e.body, "recovery_pub");
        const rt = str(field(rp, "t"));
        const rpub = str(field(rp, "pub"));
        const signer = str(field(e.sig, "key"));
        if (rt !== null && rpub !== null && signer !== null) {
          const prev = recoveryPins.get(rt);
          if (prev === undefined || prev.pub !== rpub) {
            recoveryPins.set(rt, { pub: rpub, attestors: new Set([signer]), solePinner: devices.size === 1 ? signer : null });
          } else {
            prev.attestors.add(signer);
          }
        }
      }
    } else if (e.kind === "device.remove") {
      const key = str(field(e.body, "key"));
      if (key === null) continue;
      removedKeys.add(key);
      for (const sk of devices.get(key)?.signKeys ?? []) removedSignKeys.add(sk);
      devices.delete(key);
    } else if (e.kind === "web") {
      const id = str(field(e.body, "id"));
      if (id === null) continue;
      // (as `rules/src/lock/person.mbt` keeps `removed_webs`: put on again, it is no longer said taken off)
      webs.add(id);
      removedWebs.delete(id);
    } else if (e.kind === "web.remove") {
      const id = str(field(e.body, "id"));
      if (id === null) continue;
      removedWebs.add(id);
      webs.delete(id);
    } else if (e.kind === "chain.retire" && str(field(e.body, "by")) === "recovery") {
      const rt = str(field(e.body, "recovery_t"));
      const pin = rt !== null ? recoveryPins.get(rt) : undefined;
      retiredRecovery = {
        attestors: pin !== undefined ? new Set(pin.attestors) : new Set<string>(),
        solePinner: pin?.solePinner ?? null,
        devicesCount: devices.size,
      };
    }
  }
  return { devices, webs, removedKeys, removedSignKeys, removedWebs, retiredRecovery };
}

/// True where `next` goes on from `kept` (nothing of it left), or, branching off it, brings back no device key or
/// `sign_key` `kept` took off and is not on again, still says taken off every web page `kept` says so (a workspace
/// binding the person goes by those, `linear.mbt`), and holds no entry after the fork signed by a device taken off. A
/// device on before the fork can be off on `next` only by a removal of it there, so every change of branch keeps it off;
/// one put on and taken off after the fork, `next` beat at that fork, so no later branch through it wins there either.
export function preservesRevocations<E extends RevocationEntry>(kept: readonly E[], next: readonly E[], hashOf: (e: E) => string): boolean {
  let fork = 0;
  while (fork < kept.length && fork < next.length && hashOf(kept[fork]!) === hashOf(next[fork]!)) fork++;
  if (fork >= kept.length) return true;
  const was = standing(kept);
  const now = standing(next);
  // A recovery-signed retirement is terminal and irreversible: never switch away to a non-recovery branch.
  if (was.retiredRecovery !== null && now.retiredRecovery === null) return false;
  const revokedKeys = new Set([...was.removedKeys].filter((k) => !was.devices.has(k)));
  // Switching to a recovery-signed retirement revokes the entire chain (dominating any post-fork device/web removal),
  // PROVIDED its attesting device(s) have not been revoked on `kept` and no post-fork entry was signed by a revoked device.
  if (now.retiredRecovery !== null) {
    for (const e of next.slice(fork)) {
      const by = str(field(e.sig, "key"));
      if (e.kind !== "chain.retire" && by !== null && revokedKeys.has(by)) return false;
    }
    let surviving = 0;
    for (const ak of now.retiredRecovery.attestors) if (!revokedKeys.has(ak)) surviving++;
    const soleAlive = now.retiredRecovery.solePinner !== null && !revokedKeys.has(now.retiredRecovery.solePinner);
    return now.retiredRecovery.devicesCount === 1 ? surviving >= 1 : (soleAlive || surviving >= 2);
  }
  const liveSignKeys = new Set([...was.devices.values()].flatMap((d) => [...d.signKeys]));
  const revokedSignKeys = new Set([...was.removedSignKeys].filter((k) => !liveSignKeys.has(k)));
  for (const [key, d] of now.devices) {
    if (revokedKeys.has(key)) return false;
    for (const sk of d.signKeys) if (revokedSignKeys.has(sk)) return false;
  }
  for (const id of was.removedWebs) if (!now.removedWebs.has(id)) return false;
  for (const e of next.slice(fork)) {
    const by = str(field(e.sig, "key"));
    if (by !== null && revokedKeys.has(by)) return false;
  }
  return true;
}

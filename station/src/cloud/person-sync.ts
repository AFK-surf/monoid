// Personal-lock sync over the control-plane presence socket (stateless `person_lock` wakeup hints, reconnect catch-up,
// and `person_lock.get` replies). The cloud is untrusted coordination only: this station verifies every entry's
// signature locally (`PersonChains.take` -> `personChain`), extends only from the active head (`fork = false`, no
// rollbacks or fork/aside injection), and accepts a chain only when its genesis hash is already kept here or
// cryptographically pinned by a workspace lock on this station (never accepting an unpinned self-signed genesis from
// the cloud, which could otherwise exhaust `CHAINS_A_PERSON`, hijack an unvaulted member's `vault-lock.ts` selection, or
// wipe TOFU `deviceKeysOf` state).
import { type Entry, type LockState, asEntry, entryHash } from "../../../shared/lock.ts";
import { CHAIN_MOST, subOf } from "../mesh/person-chains.ts";
import { log } from "../ops/log.ts";
import { type Cloud as CloudState, personChainsOf } from "./state.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const SUB_MAX = 200;

/// Who signed the `moved` handover entry of a workspace lock (the root person's `sub`), or null when unknown.
function movedRootSub(st: LockState | null, entries: readonly Entry[]): string | null {
  if (st === null || st.moved === undefined) return null;
  const root = st.moved;
  for (const [sub, gen] of st.persons) {
    if (gen === root) return sub;
  }
  const movedEntry = [...entries].reverse().find((e) => e.kind === "moved");
  const sigKey = (movedEntry?.sig as { key?: unknown } | undefined)?.key;
  if (typeof sigKey !== "string" || sigKey.length === 0) return null;
  for (const d of st.devices.values()) {
    if (d.sign_key === sigKey || (st.signKeys.get(d.id)?.includes(sigKey) ?? false)) return d.sub;
  }
  return null;
}

/// First active workspace whose pinned workspace lock cryptographically binds or needs `genesis` for `sub`.
function boundWorkspaceForGenesis(s: CloudState, genesis: string, sub: string): string | null {
  for (const m of s.memberships()) {
    const w = m.home ? null : m.workspace;
    const locked = s.locked(w)?.state ?? null;
    if (locked?.persons.get(sub) === genesis) return m.workspace;
    const chain = s.chain(w);
    if (chain?.state != null && !chain.state.disabled && chain.state.moved === genesis) {
      const rootSub = movedRootSub(chain.state, s.lockAfter(-1, w));
      if (rootSub === null || rootSub === sub) return m.workspace;
    }
  }
  return null;
}

/// Missing `(sub, genesis)` personal logs cryptographically pinned by active workspace locks on this station.
function missingBoundTargets(s: CloudState, onlySub?: string): { sub: string; genesis: string }[] {
  const chains = personChainsOf(s);
  const out: { sub: string; genesis: string }[] = [];
  const seen = new Set<string>();
  const add = (sub: string, genesis: string) => {
    if (sub.length === 0 || sub.length > SUB_MAX || !HEX64.test(genesis)) return;
    if (onlySub !== undefined && sub !== onlySub) return;
    if (chains.kept(genesis) !== null) return;
    const key = `${sub}\0${genesis}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ sub, genesis });
  };
  for (const m of s.memberships()) {
    const w = m.home ? null : m.workspace;
    const locked = s.locked(w)?.state ?? null;
    if (locked !== null) {
      for (const [sub, genesis] of locked.persons) add(sub, genesis);
    }
    const chain = s.chain(w);
    if (chain?.state != null && !chain.state.disabled && typeof chain.state.moved === "string") {
      const rootSub = movedRootSub(chain.state, s.lockAfter(-1, w));
      if (rootSub !== null) add(rootSub, chain.state.moved);
    }
  }
  return out;
}

/// `person_lock.get` frames to send on reconnect (once per socket open): every kept personal chain plus every missing
/// personal log pinned by an active workspace lock.
export function personLockAsksAll(s: CloudState): unknown[] {
  if (s.memberships().length === 0) return [];
  const chains = personChainsOf(s);
  const frames: unknown[] = [];
  const seen = new Set<string>();
  for (const [genesis, chain] of chains.every()) {
    const sub = subOf(chain);
    if (sub === null || sub.length === 0 || sub.length > SUB_MAX || !HEX64.test(genesis) || chain.length === 0) continue;
    const key = `${sub}\0${genesis}`;
    if (seen.has(key)) continue;
    seen.add(key);
    frames.push({ type: "person_lock.get", sub, root: genesis, genesis, after: chain.length - 1 });
  }
  for (const { sub, genesis } of missingBoundTargets(s)) {
    const key = `${sub}\0${genesis}`;
    if (seen.has(key)) continue;
    seen.add(key);
    frames.push({ type: "person_lock.get", sub, root: genesis, after: -1 });
  }
  return frames;
}

/// `person_lock.get` frames to send for one `sub` after a stateless `{ type: "person_lock", sub }` wakeup hint.
export function personLockAsksForSub(s: CloudState, sub: string): unknown[] {
  if (sub.length === 0 || sub.length > SUB_MAX || s.memberships().length === 0) return [];
  const chains = personChainsOf(s);
  const frames: unknown[] = [];
  const seen = new Set<string>();
  for (const [genesis, chain] of chains.of(sub)) {
    if (!HEX64.test(genesis) || chain.length === 0 || seen.has(genesis)) continue;
    seen.add(genesis);
    frames.push({ type: "person_lock.get", sub, root: genesis, genesis, after: chain.length - 1 });
  }
  for (const { genesis } of missingBoundTargets(s, sub)) {
    if (seen.has(genesis)) continue;
    seen.add(genesis);
    frames.push({ type: "person_lock.get", sub, root: genesis, after: -1 });
  }
  return frames;
}

/// Missing workspace-bound personal logs to ask for after a workspace lock is newly pinned or updated.
export function personLockAsksMissingBound(s: CloudState): unknown[] {
  if (s.memberships().length === 0) return [];
  return missingBoundTargets(s).map(({ sub, genesis }) => ({ type: "person_lock.get", sub, root: genesis, after: -1 }));
}

/// Handle an incoming presence `person_lock` frame: either a stateless wakeup hint (`{ type: "person_lock", sub }`, no
/// `entries` array) or a `person_lock.get` reply (`{ type: "person_lock", sub, head, entries }`). Returns true when a
/// kept personal chain advanced.
export function applyPersonLockFrame(s: CloudState, body: any, send: (frame: unknown) => unknown): boolean {
  const sub = typeof body?.sub === "string" && body.sub.length > 0 && body.sub.length <= SUB_MAX ? (body.sub as string) : null;
  if (sub === null) return false;
  if (!Array.isArray(body.entries)) {
    for (const ask of personLockAsksForSub(s, sub)) send(ask);
    return false;
  }
  const raw = body.entries as unknown[];
  if (raw.length === 0 || raw.length > CHAIN_MOST) return false;
  const entries = raw.map(asEntry);
  if (entries.some((e) => e === null)) {
    log.warn("lock", "the control plane sent a malformed personal lock entry", { sub });
    return false;
  }
  const expectedWs = `person:${sub}`;
  const valid = entries as Entry[];
  if (valid.some((e) => e.ws !== expectedWs)) {
    log.warn("lock", "the control plane sent a personal lock entry for another person", { sub });
    return false;
  }
  const headGenesis = typeof body.head?.genesis === "string" && HEX64.test(body.head.genesis) ? (body.head.genesis as string) : null;
  let genesis: string;
  if (valid[0]!.seq === 0) {
    const firstHash = entryHash(valid[0]!);
    if (!HEX64.test(firstHash) || (headGenesis !== null && headGenesis !== firstHash)) {
      log.warn("lock", "the control plane sent a personal lock with mismatched genesis", { sub });
      return false;
    }
    genesis = firstHash;
  } else {
    if (headGenesis === null) {
      log.warn("lock", "the control plane sent a personal lock delta without a valid genesis", { sub });
      return false;
    }
    genesis = headGenesis;
  }
  const chains = personChainsOf(s);
  const kept = chains.kept(genesis);
  const alreadyKept = kept !== null && subOf(kept) === sub;
  const boundWs = alreadyKept ? null : boundWorkspaceForGenesis(s, genesis, sub);
  if (!alreadyKept && boundWs === null) {
    // Untrusted cloud cannot introduce an unpinned self-signed genesis onto a station.
    return false;
  }
  try {
    const took = chains.take(genesis, sub, valid, boundWs, false, false, false);
    return took.taken > 0;
  } catch (e) {
    log.warn("lock", "the control plane's personal lock entries were refused", { sub, error: (e as Error).message });
    return false;
  }
}

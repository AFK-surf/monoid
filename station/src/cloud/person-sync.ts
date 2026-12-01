// Personal-lock sync over the control-plane presence socket (stateless `person_lock` wakeup hints, reconnect catch-up,
// and `person_lock.get` replies). The cloud is untrusted coordination only: this station verifies every entry's
// signature locally (`PersonChains.takeDurable` -> `personChain`), extends only from the active head (`fork = false`, no
// rollbacks or fork/aside injection), writes durably BEFORE publishing in-memory state/SSE/TOFU updates, and updates
// ONLY personal chains whose genesis is already kept on this station (never importing an unseen genesis from untrusted
// cloud presence or from another workspace's roster).
import { type Entry, LockRefusal, asEntry, entryHash } from "../../../shared/lock.ts";
import { CHAIN_MOST, subOf } from "../mesh/person-chains.ts";
import { log } from "../ops/log.ts";
import { type Cloud as CloudState, personChainsOf } from "./state.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const SUB_MAX = 200;
const BATCH_MAX = 64;

export type PersonLockAsk = { sub: string; root: string; genesis?: string; after: number };

export type PersonSyncOptions = {
  write?: (path: string, data: string) => Promise<void>;
  onPersistError?: () => void;
};

/// Emit `person_lock.get` asks over the presence socket: a single ask uses the flat frame (compatible with Wave 1
/// Cloud), while multiple asks are batched (up to 64 per frame) to avoid reconnect storms on Directory("primary").
export function sendPersonLockAsks(asks: readonly PersonLockAsk[], send: (frame: unknown) => unknown): void {
  if (asks.length === 0) return;
  if (asks.length === 1) {
    send({ type: "person_lock.get", ...asks[0] });
    return;
  }
  for (let i = 0; i < asks.length; i += BATCH_MAX) {
    const chunk = asks.slice(i, i + BATCH_MAX);
    if (chunk.length === 1) send({ type: "person_lock.get", ...chunk[0] });
    else send({ type: "person_lock.get", asks: chunk });
  }
}

/// `person_lock.get` asks to send on reconnect (once per socket open): every kept personal chain (batched; Cloud's
/// `stationSeesSub` filters out subs no longer sharing any active workspace with zero Account DO RPC, while keeping
/// kept roots refreshed for members still active in another unlocked workspace after leaving the workspace where
/// the root was first heard).
export function personLockAsksAll(s: CloudState): PersonLockAsk[] {
  if (s.memberships().length === 0) return [];
  const chains = personChainsOf(s);
  const asks: PersonLockAsk[] = [];
  const seen = new Set<string>();
  for (const [genesis, chain] of chains.every()) {
    const sub = subOf(chain);
    if (sub === null || sub.length === 0 || sub.length > SUB_MAX || !HEX64.test(genesis) || chain.length === 0) continue;
    const key = `${sub}\0${genesis}`;
    if (seen.has(key)) continue;
    seen.add(key);
    asks.push({ sub, root: genesis, genesis, after: chain.length - 1 });
  }
  return asks;
}

/// `person_lock.get` asks to send for one `sub` after a stateless `{ type: "person_lock", sub }` wakeup hint.
export function personLockAsksForSub(s: CloudState, sub: string): PersonLockAsk[] {
  if (sub.length === 0 || sub.length > SUB_MAX || s.memberships().length === 0) return [];
  const chains = personChainsOf(s);
  const asks: PersonLockAsk[] = [];
  const seen = new Set<string>();
  for (const [genesis, chain] of chains.of(sub)) {
    if (!HEX64.test(genesis) || chain.length === 0 || seen.has(genesis)) continue;
    seen.add(genesis);
    asks.push({ sub, root: genesis, genesis, after: chain.length - 1 });
  }
  return asks;
}

/// `person_lock.get` ask for one newly-kept genesis (after an authorized local import while presence is already open).
export function personLockAskForRoot(s: CloudState, genesis: string): PersonLockAsk | null {
  if (!HEX64.test(genesis) || s.memberships().length === 0) return null;
  const chain = personChainsOf(s).kept(genesis);
  if (chain === null || chain.length === 0) return null;
  const sub = subOf(chain);
  if (sub === null || sub.length === 0 || sub.length > SUB_MAX) return null;
  return { sub, root: genesis, genesis, after: chain.length - 1 };
}

/// Handle an incoming presence `person_lock` frame: either a stateless wakeup hint (`{ type: "person_lock", sub }`, no
/// `entries` array) or a `person_lock.get` reply (`{ type: "person_lock", sub, head, entries }`). Persists durably
/// before publishing in-memory state or side effects, and refuses any genesis not already kept on this station.
/// Returns true when a kept personal chain advanced.
export async function applyPersonLockFrame(
  s: CloudState,
  body: any,
  send: (frame: unknown) => unknown,
  options?: PersonSyncOptions,
): Promise<boolean> {
  if (s.provider() !== "stillfail") return false;
  const sub = typeof body?.sub === "string" && body.sub.length > 0 && body.sub.length <= SUB_MAX ? (body.sub as string) : null;
  if (sub === null) return false;
  if (!Array.isArray(body.entries)) {
    sendPersonLockAsks(personLockAsksForSub(s, sub), send);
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
  if (kept === null || subOf(kept) !== sub) {
    // Untrusted cloud presence only updates already-kept personal chains; never imports unseen geneses.
    return false;
  }
  try {
    const res = await chains.takeDurable(genesis, sub, valid, null, options?.write);
    return res.took.taken > 0;
  } catch (e) {
    if (e instanceof LockRefusal) {
      log.warn("lock", "the control plane's personal lock entries were not applied", { sub, error: e.message });
      return false;
    }
    log.warn("lock", "failed to persist personal lock update from control plane", { sub, genesis, error: (e as Error).message });
    options?.onPersistError?.();
    return false;
  }
}

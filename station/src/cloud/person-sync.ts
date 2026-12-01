// Personal-lock sync over the control-plane presence socket (stateless `person_lock` wakeup hints, reconnect catch-up,
// and `person_lock.get` replies). The cloud is untrusted coordination only: this station verifies every entry's
// signature locally (`PersonChains.takeDurable` -> `personChain`), extends only from the active head (`fork = false`, no
// rollbacks or fork/aside injection), writes durably BEFORE publishing in-memory state/SSE/TOFU updates, and accepts a
// chain only when its genesis hash is already kept here or cryptographically pinned by an active workspace lock on this
// station (scoping newly workspace-bound imports strictly to the authorizing workspace(s) so another workspace's vault
// selection, `GET /lock/person`, and TOFU `deviceKeysOf` slots are never affected).
import { type Entry, LockRefusal, type LockState, asEntry, entryHash } from "../../../shared/lock.ts";
import { CHAIN_MOST, subOf } from "../mesh/person-chains.ts";
import { log } from "../ops/log.ts";
import { type Cloud as CloudState, personChainsOf } from "./state.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const SUB_MAX = 200;
const BATCH_MAX = 64;

export type PersonLockAsk = { sub: string; root: string; genesis?: string; after: number };

export type PersonSyncOptions = {
  askedBound?: Set<string>;
  write?: (path: string, data: string) => Promise<void>;
  onPersistError?: (ask: PersonLockAsk) => void;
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

/// All active workspace ids whose pinned workspace lock cryptographically binds or needs `genesis` for `sub`.
function boundWorkspacesForGenesis(s: CloudState, genesis: string, sub: string): string[] {
  const out: string[] = [];
  for (const m of s.memberships()) {
    const w = m.home ? null : m.workspace;
    const locked = s.locked(w)?.state ?? null;
    if (locked?.persons.get(sub) === genesis) {
      out.push(m.workspace);
      continue;
    }
    const chain = s.chain(w);
    if (chain?.state != null && !chain.state.disabled && chain.state.moved === genesis) {
      const rootSub = movedRootSub(chain.state, s.lockAfter(-1, w));
      if (rootSub !== null && rootSub === sub) out.push(m.workspace);
    }
  }
  return out;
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

/// `person_lock.get` asks to send on reconnect (once per socket open): every kept personal chain relevant to an active
/// workspace on this station plus every missing personal log pinned by an active workspace lock.
export function personLockAsksAll(s: CloudState, askedBound?: Set<string>): PersonLockAsk[] {
  const memberships = s.memberships();
  if (memberships.length === 0) return [];
  const activeWs = new Set(memberships.map((m) => m.workspace));
  const chains = personChainsOf(s);
  const asks: PersonLockAsk[] = [];
  const seen = new Set<string>();
  for (const [genesis, chain] of chains.every()) {
    const sub = subOf(chain);
    if (sub === null || sub.length === 0 || sub.length > SUB_MAX || !HEX64.test(genesis) || chain.length === 0) continue;
    const heard = chains.heardWorkspaces(genesis);
    const activeHeard = heard.size === 0 || [...heard].some((w) => w === "" || activeWs.has(w));
    if (!activeHeard && boundWorkspacesForGenesis(s, genesis, sub).length === 0) continue;
    const key = `${sub}\0${genesis}`;
    if (seen.has(key)) continue;
    seen.add(key);
    asks.push({ sub, root: genesis, genesis, after: chain.length - 1 });
  }
  for (const { sub, genesis } of missingBoundTargets(s)) {
    const key = `${sub}\0${genesis}`;
    if (seen.has(key)) continue;
    seen.add(key);
    askedBound?.add(key);
    asks.push({ sub, root: genesis, after: -1 });
  }
  return asks;
}

/// `person_lock.get` asks to send for one `sub` after a stateless `{ type: "person_lock", sub }` wakeup hint.
export function personLockAsksForSub(s: CloudState, sub: string, askedBound?: Set<string>): PersonLockAsk[] {
  if (sub.length === 0 || sub.length > SUB_MAX || s.memberships().length === 0) return [];
  const chains = personChainsOf(s);
  const asks: PersonLockAsk[] = [];
  const seen = new Set<string>();
  for (const [genesis, chain] of chains.of(sub)) {
    if (!HEX64.test(genesis) || chain.length === 0 || seen.has(genesis)) continue;
    seen.add(genesis);
    asks.push({ sub, root: genesis, genesis, after: chain.length - 1 });
  }
  for (const { genesis } of missingBoundTargets(s, sub)) {
    if (seen.has(genesis)) continue;
    seen.add(genesis);
    askedBound?.add(`${sub}\0${genesis}`);
    asks.push({ sub, root: genesis, after: -1 });
  }
  return asks;
}

/// Missing workspace-bound personal logs to ask for after a workspace lock, personal log, or statement body arrives.
/// When `askedBound` is given, deduplicates per-connection asks so repeated frames do not spam Cloud.
export function personLockAsksMissingBound(s: CloudState, askedBound?: Set<string>): PersonLockAsk[] {
  if (s.memberships().length === 0) return [];
  const out: PersonLockAsk[] = [];
  for (const { sub, genesis } of missingBoundTargets(s)) {
    const key = `${sub}\0${genesis}`;
    if (askedBound?.has(key)) continue;
    askedBound?.add(key);
    out.push({ sub, root: genesis, after: -1 });
  }
  return out;
}

/// Handle an incoming presence `person_lock` frame: either a stateless wakeup hint (`{ type: "person_lock", sub }`, no
/// `entries` array) or a `person_lock.get` reply (`{ type: "person_lock", sub, head, entries }`). Persists durably
/// before publishing in-memory state or side effects. Returns true when a kept personal chain advanced.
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
    // A fresh wakeup for `sub` clears prior per-connection missing-bound dedup entries for `sub`.
    if (options?.askedBound !== undefined) {
      const prefix = `${sub}\0`;
      for (const k of [...options.askedBound]) if (k.startsWith(prefix)) options.askedBound.delete(k);
    }
    sendPersonLockAsks(personLockAsksForSub(s, sub, options?.askedBound), send);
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
  const boundWsList = boundWorkspacesForGenesis(s, genesis, sub);
  if (!alreadyKept && boundWsList.length === 0) {
    // Untrusted cloud cannot introduce an unpinned self-signed genesis onto a station.
    return false;
  }
  const shouldScope = !alreadyKept || chains.scopedWorkspaces(genesis) !== null;
  const heardWs = !alreadyKept ? (boundWsList[0] ?? null) : null;
  try {
    const res = await chains.takeDurable(genesis, sub, valid, heardWs, {
      scopeWorkspaces: shouldScope ? boundWsList : null,
      write: options?.write,
    });
    if (res.changed) {
      // Reconcile transitive moved-workspace bindings revealed once this log is persisted.
      sendPersonLockAsks(personLockAsksMissingBound(s, options?.askedBound), send);
    }
    return res.took.taken > 0;
  } catch (e) {
    if (e instanceof LockRefusal) {
      log.warn("lock", "the control plane's personal lock entries were refused", { sub, error: e.message });
      return false;
    }
    log.warn("lock", "failed to persist personal lock update from control plane", { sub, genesis, error: (e as Error).message });
    const durable = chains.kept(genesis);
    const retryAsk: PersonLockAsk =
      durable !== null && durable.length > 0
        ? { sub, root: genesis, genesis, after: durable.length - 1 }
        : { sub, root: genesis, after: -1 };
    options?.onPersistError?.(retryAsk);
    return false;
  }
}

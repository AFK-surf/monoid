// A person's own lock as still.fail cloud coordinates it: one linear chain per account, of the devices that person
// signs with. The cloud serializes writes via strict linear CAS so chains do not fork and a second genesis never
// silently overwrites an active lock, while still never being trusted for safety: every entry must be signed by a
// device on the lock (`personFold`), and devices and stations verify entries locally and pin monotonically.
//
// Legacy compat (`extendPersonalKept`, for older clients/stations sending `keep: true`) is quarantined at the bottom
// so it can be deleted cleanly once `OLDEST_CORE` / `OLDEST_STATION` advance.
import { type Entry, entryHash, personChain, personFold } from "../../shared/lock.ts";
import { type Kept, keep } from "../../shared/log-keep.ts";
import type { LockHead } from "./types.ts";

export type PersonalEntry = { v: 1; ws: string; seq: number; prev: string | null; at: number; kind: string; body: any; sig: any };

/** At most this many entries in a lock: a person's devices, added and removed. */
export const MAX_ENTRIES = 1024;
/** At most this much of one entry. */
const MAX_ENTRY = 4096;

/** Why a personal lock write was refused. `conflict`: true when the caller should inspect the current chain and retry or join. */
export class PersonalLockRefused extends Error {
  readonly status: number;
  readonly code: string;
  readonly conflict: boolean;
  constructor(status: number, code: string, conflict = false) {
    super(code);
    this.status = status;
    this.code = code;
    this.conflict = conflict;
  }
}

export type ExtendPersonalResult = { entries: PersonalEntry[]; changed: boolean; replaced: boolean };

/** The head of a kept personal lock chain, or null when empty. */
export function personalHead(entries: readonly PersonalEntry[]): LockHead | null {
  const first = entries[0];
  const last = entries.at(-1);
  if (first === undefined || last === undefined) return null;
  return { seq: last.seq, hash: entryHash(last as unknown as Entry), genesis: entryHash(first as unknown as Entry) };
}

const isShaped = (e: PersonalEntry): boolean =>
  e !== null && typeof e === "object" && Number.isSafeInteger(e.seq) && e.seq >= 0 && JSON.stringify(e).length <= MAX_ENTRY;

const hashOf = (e: PersonalEntry): string => entryHash(e as unknown as Entry);

/**
 * Strict linear CAS for a person's own lock:
 * - A genesis (`seq === 0`) starts a lock only when none is kept, matches the kept genesis idempotently, or replaces
 *   the kept genesis when `replace` explicitly names the current genesis hash (confirmed "all devices lost" reset).
 *   Otherwise it fails with 409 `lock_exists` (`conflict: true`) so accidental second locks never overwrite an existing one.
 * - Appends (`seq > 0`) must match any overlapping prefix hashes and extend strictly from the kept head (`prev === head`).
 *   Any gap, fork, or mismatch fails with 409 `lock_conflict` (`conflict: true`).
 * - Every resulting chain is verified with `personFold(next, sub)` (signature & rules check); invalid entries fail
 *   with 409 `lock_refused`.
 */
export function extendPersonal(sub: string, kept: PersonalEntry[], raw: unknown, replace?: string): ExtendPersonalResult {
  const adding = Array.isArray(raw) ? (raw as PersonalEntry[]) : [];
  if (adding.length === 0 || adding.length > MAX_ENTRIES || !adding.every(isShaped)) {
    throw new PersonalLockRefused(400, "invalid_lock_entries");
  }
  const baseSeq = adding[0]!.seq;
  for (let i = 1; i < adding.length; i++) {
    if (adding[i]!.seq !== baseSeq + i) throw new PersonalLockRefused(400, "invalid_lock_entries");
  }

  const keptRoot = kept.length > 0 ? hashOf(kept[0]!) : null;
  if (baseSeq === 0) {
    let inRoot: string;
    try {
      inRoot = hashOf(adding[0]!);
    } catch {
      throw new PersonalLockRefused(409, "lock_refused");
    }
    if (keptRoot === null) {
      checkPersonFold(adding, sub);
      return { entries: adding, changed: true, replaced: false };
    }
    if (keptRoot === inRoot) {
      const overlap = Math.min(kept.length, adding.length);
      for (let i = 0; i < overlap; i++) {
        let h: string;
        try {
          h = hashOf(adding[i]!);
        } catch {
          throw new PersonalLockRefused(409, "lock_refused");
        }
        if (hashOf(kept[i]!) !== h) throw new PersonalLockRefused(409, "lock_conflict", true);
      }
      if (adding.length <= kept.length) return { entries: kept, changed: false, replaced: false };
      checkPersonFold(adding, sub);
      return { entries: adding, changed: true, replaced: false };
    }
    if (typeof replace === "string" && replace === keptRoot) {
      checkPersonFold(adding, sub);
      return { entries: adding, changed: true, replaced: true };
    }
    throw new PersonalLockRefused(409, "lock_exists", true);
  }

  if (kept.length === 0 || baseSeq > kept.length) {
    throw new PersonalLockRefused(409, "lock_conflict", true);
  }
  const overlapEnd = Math.min(kept.length, baseSeq + adding.length);
  for (let seq = baseSeq; seq < overlapEnd; seq++) {
    const incoming = adding[seq - baseSeq]!;
    let h: string;
    try {
      h = hashOf(incoming);
    } catch {
      throw new PersonalLockRefused(409, "lock_refused");
    }
    if (hashOf(kept[seq]!) !== h) throw new PersonalLockRefused(409, "lock_conflict", true);
  }
  const fresh = adding.slice(kept.length - baseSeq);
  if (fresh.length === 0) return { entries: kept, changed: false, replaced: false };
  if (fresh[0]!.prev !== hashOf(kept.at(-1)!)) {
    throw new PersonalLockRefused(409, "lock_conflict", true);
  }
  const next = [...kept, ...fresh];
  if (next.length > MAX_ENTRIES) throw new PersonalLockRefused(400, "invalid_lock_entries");
  checkPersonFold(next, sub);
  return { entries: next, changed: true, replaced: false };
}

function checkPersonFold(entries: PersonalEntry[], sub: string): void {
  try {
    personFold(entries, sub);
  } catch {
    throw new PersonalLockRefused(409, "lock_refused");
  }
}

// ── Legacy fork-choice compat (quarantined: delete once OLDEST_CORE / OLDEST_STATION advance) ──

/** A person's lock as kept with legacy off-chain branches (`aside`). */
export type PersonalKept = { entries: PersonalEntry[]; aside: PersonalEntry[] };

/** Round three's statements of a workspace in the clear, refused as personFold refuses them. */
const STATEMENTS = new Set(["ws.member", "ws.member.remove", "ws.station", "ws.station.remove"]);

/**
 * Legacy compat for older clients/stations mirroring with `keep: true`: merges same-genesis forks via rules fork
 * choice (`shared/log-keep.ts`), while still delegating empty chains or different-genesis writes to `extendPersonal`
 * so legacy mirrors can never silently overwrite an existing genesis without explicit `replace`.
 */
export function extendPersonalKept(
  sub: string,
  kept: PersonalKept,
  raw: unknown,
  replace?: string,
): PersonalKept & { changed: boolean; moved: boolean } {
  const adding = Array.isArray(raw) ? (raw as PersonalEntry[]) : [];
  const first = kept.entries[0];
  const root = first === undefined ? null : hashOf(first);
  if (root === null || adding.some((e) => e?.seq === 0 && safeHash(e) !== root)) {
    const res = extendPersonal(sub, kept.entries, raw, replace);
    return { entries: res.entries, aside: res.replaced ? [] : kept.aside, changed: res.changed, moved: res.changed };
  }
  if (adding.length === 0 || adding.length > MAX_ENTRIES || !adding.every(isShaped)) {
    throw new PersonalLockRefused(400, "invalid_lock_entries");
  }
  const ws = `person:${sub}`;
  let took: ReturnType<typeof keep>;
  try {
    took = keep(kept as unknown as Kept, adding as unknown as Entry[], {
      chain: (all) => personChain(all, root),
      pre: (e) => (e.ws !== ws ? "an entry of another lock" : STATEMENTS.has(e.kind) ? `unknown entry kind ${e.kind}` : null),
    });
    if (took.kept.entries.length > MAX_ENTRIES) throw new Error("too long");
    personFold(took.kept.entries, sub);
  } catch {
    throw new PersonalLockRefused(409, "lock_refused");
  }
  return { ...(took.kept as unknown as PersonalKept), changed: took.changed, moved: took.moved };
}

function safeHash(e: PersonalEntry): string | null {
  try {
    return hashOf(e);
  } catch {
    return null;
  }
}

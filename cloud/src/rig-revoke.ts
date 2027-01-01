// Per-rig revocation mailbox verification and wire helpers (Station DO + DirectorySockets).
// Every stored revocation carries an owner signature verified against the owner's Account DO personal lock
// (never trusting an arbitrary self-signed genesis submitted by a station).
//
// Expiry invariant:
//   expires_at = signed.body.at + TIMEOUT_MAX + RIG_REVOKE_SKEW_SEC
// Because every grant's `exp <= grant.at + TIMEOUT_MAX`, any grant issued at or before a revocation's `at`
// is strictly expired once `now >= expires_at` (even under +/- RIG_REVOKE_SKEW_SEC clock skew). Therefore,
// pruning rows with `expires_at <= now` and advancing a syncing rig's `revSeq` past expired `seq` gaps to
// `head_seq` can never miss a revocation for a still-live grant.
import { createHash } from "node:crypto";
import { activePersonKeys, asEntry, entryHash, personChain, personFold, signatureOk, type Entry, type Sig } from "../../shared/lock.ts";
import { preservesRevocations } from "../../shared/revocations.ts";
import { signedBytes, TIMEOUT_MAX, wellFormed, type RevokeBody, type Signed } from "../../shared/rig-form.ts";
import { nowSeconds } from "./auth";
import type { EnvBase } from "./env";
import { isRetiredPersonal, MAX_ENTRIES, MAX_ENTRY, type PersonalEntry } from "./personal-lock";

/** Hard cap on unexpired revocations stored per Rig Station DO. Never silently evicts unexpired rows. */
export const RIG_REVOKE_MAILBOX_MAX = 512;
/** Page size for `rig_revoke.sync` -> `rig_revoke.batch`. */
export const RIG_REVOKE_SYNC_PAGE = 64;
/** Maximum allowed clock skew (seconds) for `signed.body.at` and expiry safety margin. */
export const RIG_REVOKE_SKEW_SEC = 3600;
/** Maximum raw WS frame bytes accepted for `rig_revoke.put` (matches station `SIGNED_MAX`). */
export const RIG_REVOKE_MAX_BYTES = 512 * 1024;
/** Maximum length of `id` / `request` strings in `rig_revoke.put`. */
export const RIG_REVOKE_MAX_ID_LEN = 128;

const HEX32 = /^[0-9a-f]{64}$/;
const HEX_EVEN = /^([0-9a-f]{2})+$/;

export type RigRevokeMailboxEntry = {
  seq: number;
  workspace: string;
  signed: Signed<RevokeBody>;
  chain?: unknown[] | null;
};

export type RigRevokePutStorageResult =
  | { ok: true; seq: number; head_seq: number; stored: boolean }
  | { ok: false; error: "mailbox_full"; retryable: true };

export type RigRevokeSyncResult = {
  after: number;
  head_seq: number;
  entries: RigRevokeMailboxEntry[];
  more: boolean;
};

export type RigRevokePutAck = {
  type: "rig_revoke.put.ack";
  id: string;
  workspace: string;
  rig: string;
  request: string;
  ok: boolean;
  seq?: number;
  expired?: true;
  error?: string;
  retryable?: boolean;
};

const sha256 = (bytes: Uint8Array): Uint8Array => createHash("sha256").update(bytes).digest();

/** Latest unix second at which a revocation signed at `at` still needs to be retained in the mailbox. */
export function rigRevokeExpiresAt(at: number): number {
  return at + TIMEOUT_MAX + RIG_REVOKE_SKEW_SEC;
}

/** Verifies the cryptographic signature on a well-formed `Signed<RevokeBody>`. */
export function revokeSignatureHolds(signed: Signed<RevokeBody>): boolean {
  try {
    return (
      HEX_EVEN.test(signed.sig.sig)
      && signatureOk(signed.sig.key, Buffer.from(signed.sig.sig, "hex"), Buffer.from(signedBytes("revoke", signed.body, sha256)))
    );
  } catch {
    return false;
  }
}

export function rigRevokePushFrame(
  seq: number,
  headSeq: number,
  workspace: string,
  signed: Signed<RevokeBody>,
  chain?: unknown[] | null,
): string {
  return JSON.stringify({
    type: "rig_revoke",
    seq,
    head_seq: headSeq,
    workspace,
    signed,
    ...(Array.isArray(chain) && chain.length > 0 ? { chain } : {}),
  });
}

export function rigRevokeBatchFrame(result: RigRevokeSyncResult): string {
  return JSON.stringify({
    type: "rig_revoke.batch",
    after: result.after,
    head_seq: result.head_seq,
    entries: result.entries,
    more: result.more,
  });
}

function ackFrame(ack: Omit<RigRevokePutAck, "type">): string {
  return JSON.stringify({ type: "rig_revoke.put.ack", ...ack });
}

type AccountLockReader = {
  personalLockState(root?: string, genesis?: string, after?: number): Promise<{ head: { genesis: string } | null; entries: PersonalEntry[] }>;
};

function sanitizePersonalEntry(raw: unknown): Entry | null {
  if (Array.isArray(raw)) return null;
  const parsed = asEntry(raw);
  if (parsed === null || JSON.stringify(raw).length > MAX_ENTRY) return null;
  const s = parsed.sig;
  const sig: Sig =
    s.alg === "webauthn"
      ? { key: s.key, alg: "webauthn", authenticator_data: s.authenticator_data, client_data: s.client_data, sig: s.sig }
      : { key: s.key, alg: s.alg, sig: s.sig };
  return {
    v: 1,
    ws: parsed.ws,
    seq: parsed.seq,
    prev: parsed.prev,
    at: parsed.at,
    kind: parsed.kind,
    ...(Object.hasOwn(parsed, "body") ? { body: parsed.body } : { body: undefined }),
    sig,
  };
}

/**
 * Resolves the authoritative set of active signing keys for `owner` anchored strictly to `owner`'s Account DO
 * personal-lock root(s). An optional `broughtChain` is accepted only when its seq-0 genesis already exists in
 * Account DO (as the active root or an archived unretired root) and it reconciles with the anchored chain without
 * dropping any revocation (`preservesRevocations`) or adding new devices to an archived root. Archived retired
 * roots are rejected before chain selection; on the active root, `personChain` selects the winning fork and rejects
 * if the winning chain is retired.
 */
export async function resolveAnchoredOwnerKeys(
  account: AccountLockReader,
  owner: string,
  broughtChain: unknown,
): Promise<{ ok: true; keys: Set<string>; chainToStore: unknown[] | null } | { ok: false; error: "no_personal_lock" | "invalid_signature" }> {
  if (broughtChain !== undefined && broughtChain !== null && (!Array.isArray(broughtChain) || broughtChain.length === 0)) {
    return { ok: false, error: "invalid_signature" };
  }
  const active = await account.personalLockState();
  if (!Array.isArray(broughtChain)) {
    if (active.entries.length === 0) return { ok: false, error: "no_personal_lock" };
    if (isRetiredPersonal(active.entries)) return { ok: false, error: "invalid_signature" };
    return { ok: true, keys: activePersonKeys(active.entries, owner), chainToStore: null };
  }

  if (broughtChain.length > MAX_ENTRIES) return { ok: false, error: "invalid_signature" };
  const sanitized: Entry[] = [];
  for (const rawEntry of broughtChain) {
    const clean = sanitizePersonalEntry(rawEntry);
    if (clean === null) return { ok: false, error: "invalid_signature" };
    sanitized.push(clean);
  }
  const first = sanitized[0];
  if (!first || first.seq !== 0) return { ok: false, error: "invalid_signature" };

  let inRoot: string;
  try {
    inRoot = entryHash(first);
  } catch {
    return { ok: false, error: "invalid_signature" };
  }

  let anchored: PersonalEntry[] | null = null;
  let isArchived = false;
  if (active.head?.genesis === inRoot && active.entries.length > 0) {
    anchored = active.entries;
  } else {
    const archived = await account.personalLockState(inRoot);
    if (archived.head?.genesis === inRoot && archived.entries.length > 0) {
      anchored = archived.entries;
      isArchived = true;
    }
  }

  if (anchored === null) {
    return { ok: false, error: active.entries.length === 0 ? "no_personal_lock" : "invalid_signature" };
  }
  if (isArchived && isRetiredPersonal(anchored)) {
    return { ok: false, error: "invalid_signature" };
  }

  try {
    // Validate the brought chain on its own first.
    personFold(sanitized, owner);

    // Reconcile against the Account DO's anchored chain so a stale prefix can never resurrect a removed device.
    const anchoredHashes = new Set(anchored.map((e) => entryHash(e as unknown as Entry)));
    const all: Entry[] = [...(anchored as unknown as Entry[])];
    for (const e of sanitized) {
      const h = entryHash(e);
      if (!anchoredHashes.has(h)) all.push(e);
    }
    const chosen = personChain(all, inRoot);
    const win = chosen.at.map((i) => all[i]!);
    if (win.length === 0 || win.length > MAX_ENTRIES || chosen.hashes[0] !== inRoot) {
      return { ok: false, error: "invalid_signature" };
    }
    if (isArchived && win.some((e, idx) => !anchoredHashes.has(chosen.hashes[idx]!) && e.kind !== "device.remove" && e.kind !== "chain.retire")) {
      return { ok: false, error: "invalid_signature" };
    }
    if (!preservesRevocations(anchored, win, (e) => entryHash(e as Entry))) {
      return { ok: false, error: "invalid_signature" };
    }
    personFold(win, owner);
    const keys = activePersonKeys(win, owner);
    if (keys.size === 0) return { ok: false, error: "invalid_signature" };
    return { ok: true, keys, chainToStore: win };
  } catch {
    return { ok: false, error: "invalid_signature" };
  }
}

export type RigRevokePutMessage = {
  type?: unknown;
  id?: unknown;
  workspace?: unknown;
  rig?: unknown;
  signed?: unknown;
  chain?: unknown;
};

/**
 * End-to-end handler for `rig_revoke.put` from an authenticated station presence socket.
 * Shared by `Station` DO and `DirectorySockets` (`DIRECTORY_SOCKETS=primary`).
 */
export async function handleRigRevokePut(opts: {
  env: EnvBase;
  sender: string;
  rawBytesLength: number;
  parsed: RigRevokePutMessage;
  authorize: (sender: string, workspace: string, rig: string, sub: string) => Promise<boolean> | boolean;
  onStored?: (rig: string, pushFrame: string) => void;
  now?: number;
}): Promise<string> {
  const rawId = typeof opts.parsed.id === "string" && opts.parsed.id.length <= RIG_REVOKE_MAX_ID_LEN ? opts.parsed.id : "";
  const ws = typeof opts.parsed.workspace === "string" && opts.parsed.workspace.length > 0 && opts.parsed.workspace.length <= 64 ? opts.parsed.workspace : "";
  const rig = typeof opts.parsed.rig === "string" && HEX32.test(opts.parsed.rig) ? opts.parsed.rig : "";
  const signedRaw = opts.parsed.signed;
  const reqId =
    signedRaw !== null && typeof signedRaw === "object" && typeof (signedRaw as { body?: { request?: unknown } }).body?.request === "string"
      ? ((signedRaw as { body: { request: string } }).body.request).slice(0, RIG_REVOKE_MAX_ID_LEN)
      : "";
  const ackId = rawId || reqId;

  if (opts.rawBytesLength > RIG_REVOKE_MAX_BYTES) {
    return ackFrame({ id: ackId, workspace: ws, rig, request: reqId, ok: false, error: "invalid_payload", retryable: false });
  }
  if (!ws || !rig || !wellFormed("revoke", signedRaw)) {
    return ackFrame({ id: ackId, workspace: ws, rig, request: reqId, ok: false, error: "invalid_payload", retryable: false });
  }
  const signed = signedRaw as Signed<RevokeBody>;
  const b = signed.body;
  if (b.ws !== ws || b.rig !== rig || b.request.length === 0 || b.request.length > RIG_REVOKE_MAX_ID_LEN) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "invalid_payload", retryable: false });
  }
  if (opts.parsed.chain !== undefined && opts.parsed.chain !== null && (!Array.isArray(opts.parsed.chain) || opts.parsed.chain.length === 0)) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "invalid_payload", retryable: false });
  }

  const now = opts.now ?? nowSeconds();
  if (b.at > now + RIG_REVOKE_SKEW_SEC) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "invalid_payload", retryable: false });
  }

  let allowed = false;
  try {
    allowed = await opts.authorize(opts.sender, ws, rig, b.sub);
  } catch {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "internal_error", retryable: true });
  }
  if (!allowed) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "unauthorized", retryable: false });
  }

  let resolved: Awaited<ReturnType<typeof resolveAnchoredOwnerKeys>>;
  try {
    resolved = await resolveAnchoredOwnerKeys(opts.env.ACCOUNTS.getByName(b.sub), b.sub, opts.parsed.chain ?? null);
  } catch {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "internal_error", retryable: true });
  }
  if (!resolved.ok) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: resolved.error, retryable: false });
  }
  if (!resolved.keys.has(signed.sig.key) || !revokeSignatureHolds(signed)) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "invalid_signature", retryable: false });
  }

  const expiresAt = rigRevokeExpiresAt(b.at);
  if (expiresAt <= now) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: true, seq: 0, expired: true });
  }

  const bodyJson = JSON.stringify({
    signed,
    ...(resolved.chainToStore !== null ? { chain: resolved.chainToStore } : {}),
  });
  let putRes: RigRevokePutStorageResult;
  try {
    putRes = await opts.env.STATIONS.getByName(rig).rigRevokePut({
      ws,
      requestId: b.request,
      bodyJson,
      expiresAt,
      now,
    });
  } catch {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: "internal_error", retryable: true });
  }
  if (!putRes.ok) {
    return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: false, error: putRes.error, retryable: putRes.retryable });
  }
  if (putRes.stored && opts.onStored) {
    opts.onStored(rig, rigRevokePushFrame(putRes.seq, putRes.head_seq, ws, signed, resolved.chainToStore));
  }
  return ackFrame({ id: ackId || b.request, workspace: ws, rig, request: b.request, ok: true, seq: putRes.seq });
}

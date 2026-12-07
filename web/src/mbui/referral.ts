// Someone's referral code this browser arrived with (`/?ref=CODE`, the link still.fail cloud gives an account to share:
// cloud/src/api.ts `/v1/me/referral`), claimed as the account that signs in here (`account.claimReferral`, cloud
// directory/referrals.ts `claimReferral`) without a word to the person: the app shows nothing of it.
//
// The code is read off the address as the page loads, before the app or the sign-in page can carry it on or put it
// in a link shared again, and the address keeps everything else (`taken`). It is kept in this browser (`PENDING`) for
// the sign-in it waits for: the accounts the sign-in page hands the core (handover.ts) are the ones that just signed
// in, and the newest of them claims it once the core took them in (`claimAs`). The cloud's answer settles it: claimed,
// or refused for good (a code no one has, one's own, already claimed, a cycle, an account past being referred: a
// 4xx), it goes, never asked again; a failure on the way (no network, a 5xx, `rate_limited`) keeps it with the
// account it was for, claimed again as the next page of the app loads; a code kept past `KEPT_MS` goes unclaimed.

/** Where this browser keeps the code it arrived with until it is claimed. */
export const PENDING = "stillfail.pendingRef";

/** How long an unclaimed code is kept. */
export const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** The id of this page's claim call: past the app's, HANDOVER's and the reports' (core.ts `toApp`), below the views'. */
export const REFERRAL_CLAIM = 2 ** 31 + 2 ** 29;

/** The letters a code is made of (cloud directory/referrals.ts `ALPHABET`), and how many. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LENGTH = 8;

/** A code as the cloud reads it (directory/referrals.ts `normalizeReferral`): spaces and dashes gone, in capitals; or null. */
export function normalizeReferral(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.toUpperCase().replace(/[\s-]+/g, "");
  return code.length === LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

/** A code waiting to be claimed: since when, and the account it was last tried as. */
export type Pending = { code: string; at: number; account?: string };

/** What of a browser's storage this keeps to. */
export interface KeptIn {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The code kept (null where none, or one past `KEPT_MS`, which goes). */
export function pending(storage: KeptIn | null, now: number): Pending | null {
  if (!storage) return null;
  let raw: string | null = null;
  let kept: unknown = null;
  try {
    raw = storage.getItem(PENDING);
    kept = raw ? JSON.parse(raw) : null;
  } catch {
    kept = null;
  }
  const p = kept as Partial<Pending> | null;
  const code = normalizeReferral(p?.code);
  if (code === null || typeof p?.at !== "number" || !(now - p.at < KEPT_MS)) {
    if (raw !== null) forget(storage);
    return null;
  }
  return typeof p.account === "string" && p.account !== "" ? { code, at: p.at, account: p.account } : { code, at: p.at };
}

function keep(storage: KeptIn, p: Pending): void {
  try {
    storage.setItem(PENDING, JSON.stringify(p));
  } catch {
    // Storage refused (a private window): the code is not kept.
  }
}

function forget(storage: KeptIn): void {
  try {
    storage.removeItem(PENDING);
  } catch {
    // Nothing kept to take away.
  }
}

/**
 * The page's address with its `ref` taken off (`search` and `hash` as `location` has them): the address to put in its
 * place (null where it has none) and the code it named, kept in `storage` where it is one (another before it is let
 * go of: the newest link followed is the one that counts). One the cloud would refuse is not kept.
 */
export function taken(
  where: { pathname: string; search: string; hash: string },
  storage: KeptIn | null,
  now: number,
): { replaceUrl: string | null; code: string | null } {
  const params = new URLSearchParams(where.search);
  if (!params.has("ref")) return { replaceUrl: null, code: null };
  const code = normalizeReferral(params.get("ref"));
  params.delete("ref");
  const search = params.toString();
  if (code !== null && storage) keep(storage, { code, at: now });
  return { replaceUrl: `${where.pathname}${search ? `?${search}` : ""}${where.hash}`, code };
}

/** The account to claim the code kept as: the newest just handed to the core, else the one it was last tried as. */
export function claimer(p: Pending, handed: readonly { sub: string }[]): string | null {
  const last = handed.length > 0 ? handed[handed.length - 1]!.sub : "";
  if (last !== "") return last;
  return p.account ?? null;
}

/** The claim call for the code kept, as `account` (the core's `account.claimReferral`), remembered as tried by it. */
export function claimCall(storage: KeptIn, p: Pending, account: string): { id: number; call: string; params: { account: string; code: string } } {
  keep(storage, { code: p.code, at: p.at, account });
  return { id: REFERRAL_CLAIM, call: "account.claimReferral", params: { account, code: p.code } };
}

/** Whether a refusal is the cloud's for good (a 4xx but `rate_limited`, or a referral code of its), not a failure on the way. */
export function refusedForGood(error: unknown): boolean {
  const e = error as { code?: unknown; status?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (code === "rate_limited") return false;
  if (code.startsWith("referral_")) return true;
  return typeof e?.status === "number" && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 408 && e.status !== 429;
}

/**
 * The core's answer to the claim (`data` what the worker said): true where it was that answer. Claimed, or refused for
 * good, the code goes; else it stays for the next page.
 */
export function claimAnswered(storage: KeptIn | null, data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const d = data as { id?: unknown; ok?: unknown; error?: unknown };
  if (d.id !== REFERRAL_CLAIM) return false;
  if (!storage) return true;
  if ("ok" in d || refusedForGood(d.error)) forget(storage);
  return true;
}

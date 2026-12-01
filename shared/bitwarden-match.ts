// Shared Bitwarden Base domain (0) exclusion list, used by both client/core-ts (deciding which logins to offer on a
// sign-in card) and station (deciding whether a tab's origin may receive the login at write time).
// Mirrors `DomainMatchBlacklist` in bitwarden/clients `libs/common/src/platform/misc/utils.ts`.

export const BITWARDEN_DOMAIN_MATCH_BLACKLIST: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["google.com", new Set(["script.google.com"])],
]);

/// Whether Base domain (0) matching between `aHost` and `bHost` on registrable `baseDomain` is excluded by Bitwarden's
/// blacklist (e.g. `script.google.com` vs `google.com`). Identical hosts still match.
export function isBitwardenDomainExcluded(baseDomain: string, aHost: string, bHost: string): boolean {
  const a = aHost.toLowerCase();
  const b = bHost.toLowerCase();
  if (a === b) return false;
  const excluded = BITWARDEN_DOMAIN_MATCH_BLACKLIST.get(baseDomain.toLowerCase());
  return excluded !== undefined && (excluded.has(a) || excluded.has(b));
}

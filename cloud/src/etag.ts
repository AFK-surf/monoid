// RFC 9110 §8.8.3 entity-tag helpers (dependency-free so native Node scripts and Workers share the same module).
// entity-tag = [ "W/" ] DQUOTE *etagc DQUOTE, where etagc = %x21 / %x23-7E / %x80-FF (no whitespace, controls, or quotes).
const OPAQUE_TAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;

/**
 * Weak-normalized quoted entity-tag (`"..."`), stripping an optional RFC 9110 `W/` prefix
 * (such as Cloudflare PoP weakening on compressed responses). Returns null for blank, wildcard,
 * or malformed values.
 */
export function normalizeEtag(tag: string | null): string | null {
  if (tag === null) return null;
  const trimmed = tag.trim();
  const bare = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  return OPAQUE_TAG.test(bare) ? bare : null;
}

/** RFC 9110 weak ETag comparison for GET If-None-Match headers. */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = normalizeEtag(etag);
  if (target === null) return false;
  for (const raw of ifNoneMatch.split(",")) {
    const token = raw.trim();
    if (!token) continue;
    if (token === "*") return true;
    if (normalizeEtag(token) === target) return true;
  }
  return false;
}

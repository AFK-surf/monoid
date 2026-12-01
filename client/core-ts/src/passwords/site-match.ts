// Which of a Bitwarden login's URIs fill a site's sign-in card, by each URI's own match detection, as Bitwarden's
// clients decide it (https://bitwarden.com/help/uri-match-detection/): `null` the account's default, which is the base
// domain; 0 base domain (the registrable domain of the public suffix list, both sides), 1 host (the host and its port,
// exactly), 5 never. The card knows only the site's host, never the page's whole address, so 2 starts with, 3 exact
// and 4 regular expression match nothing here: a login kept that strictly is never offered on a guess.
import { getDomain } from "tldts";

/// A URI's match detection as Bitwarden keeps it (`login.uris[].match`).
export type UriMatch = 0 | 1 | 2 | 3 | 4 | 5 | null;

export type UriRule = { readonly uri: string; readonly match: UriMatch };

/// The host and port of `uri` (lower case, no trailing dot; port "" where none is said), as Bitwarden's clients read
/// one kept without a scheme (`example.com/login`) too; null where it names no host.
export function hostPortOf(uri: string): { host: string; port: string } | null {
  let rest = uri.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (scheme) {
    const s = scheme[1]!.toLowerCase();
    if (s !== "http" && s !== "https") return null;
    rest = rest.slice(scheme[0].length);
  }
  const end = rest.search(/[/?#]/);
  let authority = end < 0 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  let host = authority;
  let port = "";
  const colon = authority.lastIndexOf(":");
  if (colon >= 0 && !authority.startsWith("[")) {
    host = authority.slice(0, colon);
    port = authority.slice(colon + 1);
    if (!/^[0-9]*$/.test(port)) return null;
    if (port === "443" || port === "80") port = "";
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (host === "" || /[\s/\\]/.test(host)) return null;
  return { host, port };
}

/// Whether the URI rule `r` fills a sign-in to `site` (a host as the station names it: no scheme, port or path).
export function ruleFillsSite(r: UriRule, site: string): boolean {
  const target = site.trim().toLowerCase().replace(/\.$/, "");
  if (target === "") return false;
  const hp = hostPortOf(r.uri);
  if (hp === null) return false;
  switch (r.match) {
    case null:
    case 0: {
      // (no registrable domain, an address or `localhost`: its host alone)
      const a = getDomain(hp.host);
      const b = getDomain(target);
      return a !== null && b !== null ? a === b : hp.host === target;
    }
    case 1:
      return hp.port === "" && hp.host === target;
    default:
      return false;
  }
}

/// Whether any of a login's URI rules fills a sign-in to `site`.
export function fillsSite(rules: readonly UriRule[], site: string): boolean {
  return rules.some((r) => ruleFillsSite(r, site));
}

/// A URI's `match` as Bitwarden sends it (a number 0 to 5; anything else the default).
export function uriMatchOf(v: unknown): UriMatch {
  return v === 0 || v === 1 || v === 2 || v === 3 || v === 4 || v === 5 ? v : null;
}

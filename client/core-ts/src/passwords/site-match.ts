// A Bitwarden login's URIs with their match detection (https://bitwarden.com/help/uri-match-detection/), narrowed to
// Base domain (0) and Host (1) on sign-in cards: Starts with (2), Exact (3), Regex (4) and Never (5) are skipped
// because the card only knows the site's host. The single matched URI and its resolved rule (0 or 1) are sent to the
// station's `fill-for`, which enforces the same rule against the tab's origin right before typing
// (station/src/browser/login-match.ts).
import { getDomain } from "tldts";
import { isBitwardenDomainExcluded } from "../../../../shared/bitwarden-match.ts";

/// A URI's match detection as Bitwarden keeps it (`login.uris[].match`): 0 base domain, 1 host, 2 starts with, 3 exact,
/// 4 regular expression, 5 never; null inherits the account/organization default.
export type UriMatch = 0 | 1 | 2 | 3 | 4 | 5 | null;
export type Match = Exclude<UriMatch, null>;

/// Match rules supported on sign-in cards: Base domain (0) and Host (1).
export type CardMatch = 0 | 1;

export type UriRule = { readonly uri: string; readonly match: UriMatch };

/// The single matched URI rule sent to the station, with its effective rule resolved to 0 or 1.
export type SentRule = { readonly uri: string; readonly match: CardMatch };

/// What a URI kept without its own match detection follows unless an org policy or plugin setting sets another:
/// Bitwarden's Base domain default.
export const DEFAULT_MATCH: Match = 0;

const PSL = { allowPrivateDomains: true } as const;

/// A host as compared: lower case, no trailing dot.
const normal = (host: string) => host.trim().toLowerCase().replace(/\.+$/, "");

/// `host`'s registrable domain, private suffixes included (`alice.github.io`); itself where it has none (an address,
/// `localhost`).
const domainOf = (host: string): string => getDomain(host, PSL) ?? host;

/// Parse an http(s) URI (or bare `host[:port][/...]`) into normalized hostname and `host[:port]`.
/// Scheme-less URIs are prefixed with `http://` (matching Bitwarden's `Utils.getHost`) so explicit `:443` is kept.
function parseWebUri(raw: string): { hostname: string; hostPort: string } | null {
  const text = raw.trim();
  if (text === "") return null;
  let u: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      u = new URL(text);
    } else if (/^(?:\[[^\]]+\]|[^/:]+):\d+(?:[/?#]|$)/.test(text)) {
      u = new URL(`http://${text}`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      return null;
    } else {
      u = new URL(`http://${text}`);
    }
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const hostname = normal(u.hostname);
  if (hostname === "") return null;
  const hostPort = u.port !== "" ? `${hostname}:${u.port}` : hostname;
  return { hostname, hostPort };
}

/// The host of `uri` as Bitwarden reads one; null where it names no web host.
export function hostOf(uri: string): string | null {
  return parseWebUri(uri)?.hostname ?? null;
}

/// Whether `r` (already resolved to Base domain 0 or Host 1) matches the card's `site`.
/// - Host (1): login's host (and port, when present) must equal the card's host exactly (never a subdomain).
/// - Base domain (0): same registrable domain with private suffixes (`allowPrivateDomains: true`), honoring
///   Bitwarden's `DomainMatchBlacklist` (e.g. `script.google.com` is excluded even against `script.google.com`).
export function ruleMayFill(r: SentRule, site: string): boolean {
  const target = parseWebUri(site);
  const login = parseWebUri(r.uri);
  if (target === null || login === null) return false;
  if (r.match === 1) return login.hostPort === target.hostPort;
  const dTarget = domainOf(target.hostname);
  const dLogin = domainOf(login.hostname);
  if (dTarget !== dLogin) return false;
  return !isBitwardenDomainExcluded(dTarget, target.hostname, login.hostname);
}

/// Return the first URI rule matching `site` under Base domain (0) or Host (1), or `null` if none matches.
/// URIs whose effective rule (`r.match ?? fallback`) is Starts with (2), Exact (3), Regex (4) or Never (5) are skipped.
export function matchSiteUri(site: string, rules: readonly UriRule[], fallback: Match = DEFAULT_MATCH): SentRule | null {
  for (const r of rules) {
    const uri = r.uri.trim();
    if (uri === "") continue;
    const match: Match = r.match ?? fallback;
    if (match !== 0 && match !== 1) continue;
    const candidate: SentRule = { uri, match };
    if (ruleMayFill(candidate, site)) return candidate;
  }
  return null;
}

/// A URI's `match` as Bitwarden sends it (a number 0 to 5; anything else the default).
export function uriMatchOf(v: unknown): UriMatch {
  return v === 0 || v === 1 || v === 2 || v === 3 || v === 4 || v === 5 ? v : null;
}

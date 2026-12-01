// A Bitwarden login's URIs with their match detection (https://bitwarden.com/help/uri-match-detection/), as a site's
// sign-in card sends them with the login: the station decides on them, on the tab's own address just before typing
// (station/src/browser/login-match.ts). Here they only choose which logins the card lists for a site, the card knowing
// the site's host and not the page's whole address. A URI kept without its own match detection follows the default
// the person sets in the plugin's settings (Bitwarden keeps the account's in each of its clients, never in a sync, so it
// cannot be read here), the base domain unless they set another, as Bitwarden's.
import { getDomain } from "tldts";

/// A URI's match detection as Bitwarden keeps it (`login.uris[].match`): 0 base domain, 1 host, 2 starts with, 3 exact,
/// 4 regular expression, 5 never; null the default.
export type UriMatch = 0 | 1 | 2 | 3 | 4 | 5 | null;
export type Match = Exclude<UriMatch, null>;

export type UriRule = { readonly uri: string; readonly match: UriMatch };

/// A URI rule as the station takes it, the default put in.
export type SentRule = { readonly uri: string; readonly match: Match };

/// What a URI kept without its own match detection follows unless the person sets another: Bitwarden's default.
export const DEFAULT_MATCH: Match = 0;

const PSL = { allowPrivateDomains: true } as const;

/// A host as compared: lower case, no trailing dot.
const normal = (host: string) => host.trim().toLowerCase().replace(/\.+$/, "");

/// `host`'s registrable domain, private suffixes included (`alice.github.io`); itself where it has none (an address,
/// `localhost`).
const domainOf = (host: string): string => getDomain(host, PSL) ?? host;

/// The host of `uri` as Bitwarden reads one (kept without a scheme, as http); null where it names no web host.
export function hostOf(uri: string): string | null {
  const text = uri.trim();
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `http://${text}`);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const h = normal(u.hostname);
  return h === "" ? null : h;
}

/// Whether the rule `r` (its default put in) may fill some page of `site` (a host as the station names a sign-in's:
/// no scheme, port, path or `www.`): the card lists the login; whether it fills the page is the station's.
export function ruleMayFill(r: SentRule, site: string): boolean {
  const wanted = normal(site);
  if (wanted === "") return false;
  switch (r.match) {
    case 4:
      try {
        const re = new RegExp(r.uri, "i");
        return re.test(`https://${wanted}/`) || re.test(`https://www.${wanted}/`);
      } catch {
        return false;
      }
    case 5:
      return false;
    default: {
      const h = hostOf(r.uri);
      if (h === null) return false;
      if (r.match === 0) return domainOf(h) === domainOf(wanted);
      // (host, starts with, exact: on the site, or a host under it of the same registrable domain)
      return (h === wanted || h.endsWith(`.${wanted}`)) && domainOf(h) === domainOf(wanted);
    }
  }
}

/// A login's rules as sent with it, a URI kept without match detection given `fallback`.
export function sentRules(rules: readonly UriRule[], fallback: Match): SentRule[] {
  return rules.map((r) => ({ uri: r.uri, match: r.match ?? fallback }));
}

/// A URI's `match` as Bitwarden sends it (a number 0 to 5; anything else the default).
export function uriMatchOf(v: unknown): UriMatch {
  return v === 0 || v === 1 || v === 2 || v === 3 || v === 4 || v === 5 ? v : null;
}

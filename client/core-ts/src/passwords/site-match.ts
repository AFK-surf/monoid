// Which of a Bitwarden login's URIs fill a site's sign-in card, by each URI's own match detection, as Bitwarden's
// clients decide it (https://bitwarden.com/help/uri-match-detection/): 0 base domain (the registrable domain of the
// public suffix list, its private domains included as Bitwarden's `allowPrivateDomains`, so `alice.github.io` is not
// `mallory.github.io`), 1 host (the host, exactly, on the scheme's own port), 5 never. `null` follows the account's
// default, which this device cannot read (Bitwarden keeps it in each client's own settings): it is taken as host, the
// narrower. The card knows only the site's host, never the page's whole address, so 2 starts with, 3 exact and 4
// regular expression match nothing here. A rule that fills gives the target the station checks the tab's address
// against just before typing (`SiteTarget`).
import { getDomain } from "tldts";

/// A URI's match detection as Bitwarden keeps it (`login.uris[].match`).
export type UriMatch = 0 | 1 | 2 | 3 | 4 | 5 | null;

export type UriRule = { readonly uri: string; readonly match: UriMatch };

/// What a login may be typed into, as the station checks the tab's address just before typing: `domain`, any host of
/// `host`'s registrable domain; `host`, `host` itself on its scheme's own port.
export type SiteTarget = { readonly host: string; readonly match: "domain" | "host" };

const PSL = { allowPrivateDomains: true } as const;

/// `host`'s registrable domain, private suffixes included; null where it has none (an address, `localhost`).
export const baseDomainOf = (host: string): string | null => getDomain(host, PSL);

/// The host and port of `uri` (lower case, no trailing dot; port "" where none is said or it is the scheme's own), as
/// Bitwarden's clients read one kept without a scheme (`example.com/login`, taken as https) too; null where it names
/// no web host.
export function hostPortOf(uri: string): { host: string; port: string } | null {
  let rest = uri.trim();
  let scheme = "https";
  const said = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (said) {
    scheme = said[1]!.toLowerCase();
    if (scheme !== "http" && scheme !== "https") return null;
    rest = rest.slice(said[0].length);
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
    if ((scheme === "https" && port === "443") || (scheme === "http" && port === "80")) port = "";
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (host === "" || /[\s/\\]/.test(host)) return null;
  return { host, port };
}

const noWww = (host: string) => host.replace(/^www\./, "");

/// What the URI rule `r` lets a sign-in to `site` (a host as the station names it: no scheme, port, path or `www.`)
/// be typed into; null where it does not fill it.
export function ruleTarget(r: UriRule, site: string): SiteTarget | null {
  const wanted = noWww(site.trim().toLowerCase().replace(/\.$/, ""));
  if (wanted === "") return null;
  const hp = hostPortOf(r.uri);
  if (hp === null) return null;
  switch (r.match) {
    case 0: {
      // (no registrable domain, an address or `localhost`: its host alone)
      const a = baseDomainOf(hp.host);
      const b = baseDomainOf(wanted);
      if (a === null || b === null) return hp.port === "" && noWww(hp.host) === wanted ? { host: hp.host, match: "host" } : null;
      return a === b ? { host: a, match: "domain" } : null;
    }
    case null:
    case 1:
      return hp.port === "" && noWww(hp.host) === wanted ? { host: hp.host, match: "host" } : null;
    default:
      return null;
  }
}

/// What a login's URI rules let a sign-in to `site` be typed into (its first rule that fills it); null where none does.
export function siteTarget(rules: readonly UriRule[], site: string): SiteTarget | null {
  for (const r of rules) {
    const t = ruleTarget(r, site);
    if (t !== null) return t;
  }
  return null;
}

/// A URI's `match` as Bitwarden sends it (a number 0 to 5; anything else the default).
export function uriMatchOf(v: unknown): UriMatch {
  return v === 0 || v === 1 || v === 2 || v === 3 || v === 4 || v === 5 ? v : null;
}

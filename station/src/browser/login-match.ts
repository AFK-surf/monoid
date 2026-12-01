// Whether a password manager's login may be typed into a page, decided by the station on the page's own address just
// before typing (vault/signin.ts `fill-for`): the login's URIs with their match detection as Bitwarden's clients apply
// them (https://bitwarden.com/help/uri-match-detection/), the person's app giving each rule with the account's default
// already put in for one kept without its own. 0 base domain: the registrable domain of the public suffix list, its
// private domains included (`alice.github.io` is not `mallory.github.io`), an address or `localhost` by its host; 1
// host: the host and port; 2 starts with: the address begins with the URI; 3 exact: it is the URI; 4 regular
// expression: the URI's, case-insensitive, over the whole address; 5 never.
import { normalizeHost, registrableDomain } from "./psl.ts";

export type LoginMatch = 0 | 1 | 2 | 3 | 4 | 5;
export type LoginRule = { uri: string; match: LoginMatch };

/// The most rules a login gives, and the longest URI (a regular expression's too).
const RULES_MOST = 100;
const URI_LONGEST = 2048;

/// `v` as a login's rules (a list of `{uri, match}`); null where it is not one.
export function loginRulesOf(v: unknown): LoginRule[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > RULES_MOST) return null;
  const rules: LoginRule[] = [];
  for (const r of v) {
    if (r === null || typeof r !== "object") return null;
    const { uri, match } = r as { uri?: unknown; match?: unknown };
    if (typeof uri !== "string" || uri.trim() === "" || uri.length > URI_LONGEST) return null;
    if (match !== 0 && match !== 1 && match !== 2 && match !== 3 && match !== 4 && match !== 5) return null;
    rules.push({ uri: uri.trim(), match });
  }
  return rules;
}

/// A URI as Bitwarden reads one for its host: kept without a scheme (`example.com/login`), as http.
function parsed(uri: string): URL | null {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(uri) ? uri : `http://${uri}`);
  } catch {
    return null;
  }
}

const hostOf = (u: URL) => normalizeHost(u.hostname);
const domainOf = (u: URL) => {
  const h = hostOf(u);
  return h === "" ? "" : (registrableDomain(h) ?? h);
};

/// Whether the rule `r` lets its login be typed into the page at `page`.
export function ruleMatches(r: LoginRule, page: URL): boolean {
  switch (r.match) {
    case 0: {
      const u = parsed(r.uri);
      return u !== null && domainOf(u) !== "" && domainOf(u) === domainOf(page);
    }
    case 1: {
      const u = parsed(r.uri);
      return u !== null && hostOf(u) !== "" && hostOf(u) === hostOf(page) && u.port === page.port;
    }
    case 2:
      return page.href.startsWith(r.uri);
    case 3:
      return page.href === r.uri;
    case 4:
      try {
        return new RegExp(r.uri, "i").test(page.href);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/// Whether any of a login's rules lets it be typed into the page at `url`.
export function loginMatches(url: string, rules: readonly LoginRule[]): boolean {
  let page: URL;
  try {
    page = new URL(url);
  } catch {
    return false;
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") return false;
  return rules.some((r) => ruleMatches(r, page));
}

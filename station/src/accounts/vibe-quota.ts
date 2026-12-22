// Mistral Vibe allowance: `GET https://api.mistral.ai/v1/billing/budget`'s `vibe_budget` (the Vibe Code monthly budget),
// with the plan from `GET /v1/billing/subscription`'s `plan_name`.
//
// A Mistral sign-in asks with its OIDC `id_token` and the tenant's organization (and workspace) as vibe's own
// `oidc_headers` do (`vibe/setup/auth/_oidc_runtime.py`); the access token alone, or no organization, is refused 401.
// The `id_token` lives 15 minutes: one about to run out is renewed first by `vibeRenew`, under Vibe's own refresh lock.
// A Mistral API key asks with itself; one without the right to see its organization's usage (403) or a budget the
// provider does not keep (404) has no allowance to show, which is not an error.
import { readFile } from "node:fs/promises";
import { vibeLeaseUntil, vibeRenew, vibeTokensFile, vibeTokensIn } from "../agents/vibe.ts";
import { profileFetch } from "../ops/agent-env.ts";
import { wall } from "../ops/fibers.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import type { Profile } from "../sessions/config.ts";
import type { ProfileQuota, QuotaWindow, QuotaWindowKind, Urls } from "./profiles.ts";
import { at, percent, refused } from "./quota.ts";
import { formatKiroCredit } from "./kiro-quota.ts";

type Json = any;

const TIMEOUT_MS = 15_000;
/// An `id_token` with less than this left is renewed before it is used.
export const VIBE_QUOTA_RENEW_LEAD_MS = 60_000;
const MONTH_MINUTES = 30 * 24 * 60;
const WEEK_MINUTES = 7 * 24 * 60;
const DAY_MINUTES = 24 * 60;

const isObject = (v: unknown): v is Record<string, Json> => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/// Mistral's API origin (a test's stand-in where given).
export const mistralApi = (urls: Urls): string => (urls.mistralApi ?? "https://api.mistral.ai").replace(/\/+$/, "");

/// A budget's amount as people read money: `$300`, `€12.5`, else `12.5 GBP`.
export function vibeMoney(value: number, currency: string): string {
  const n = formatKiroCredit(value);
  if (currency === "USD") return `$${n}`;
  if (currency === "EUR") return `€${n}`;
  return currency === "" ? n : `${n} ${currency}`;
}

/// A billed plan's name as vibe titles it (`vibe/app_server/_account.py` `_CHAT_PLAN_TITLES`), else as billed.
export function vibePlanTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const titles: Record<string, string> = { FREE: "Free", INDIVIDUAL: "Pro", MAX: "Max", EDU: "Student", TEAM: "Team" };
  return titles[raw.trim().toUpperCase()] ?? raw.trim();
}

/// One of `vibe_budget.windows` as a window: `month`, `week`, `day` are known lengths; any other keeps its name.
function vibeWindow(w: Json, fallbackReset: number | null): QuotaWindow | null {
  if (!isObject(w)) return null;
  const amount = num(w.amount);
  const used = num(w.used);
  const pct = num(w.usage_percentage) ?? (amount !== null && amount > 0 && used !== null ? (used / amount) * 100 : null);
  if (pct === null) return null;
  const name = typeof w.name === "string" ? w.name.trim().toLowerCase() : "";
  const known: Record<string, [string, QuotaWindowKind, number]> = {
    // non-ui: wire quota window label (cores read labels)
    month: ["每月", "monthly", MONTH_MINUTES],
    // non-ui: wire quota window label (cores read labels)
    week: ["每周", "weekly", WEEK_MINUTES],
    // non-ui: wire quota window label (cores read labels)
    day: ["1 天", "rolling", DAY_MINUTES],
  };
  const resetsAt = at(w.resets_at) ?? fallbackReset;
  const k = known[name];
  if (k) return { label: k[0], kind: k[1], usedPercent: percent(pct), resetsAt, minutes: k[2] };
  // non-ui: wire quota window label (cores read labels)
  return { label: name === "" ? "每月" : name, usedPercent: percent(pct), resetsAt };
}

/// `GET /v1/billing/budget` as an allowance: its `vibe_budget`'s windows, and what is left of its budget as credits.
/// No `vibe_budget`, or none to spend (`initial_budget` 0): nothing to show.
export function parseVibeBudget(body: Json): ProfileQuota {
  const none: ProfileQuota = { state: "unsupported", windows: [], detail: null, checkedAt: 0 };
  const vb = isObject(body) ? body.vibe_budget : null;
  if (!isObject(vb)) return none;
  const initial = num(vb.initial_budget);
  if (initial === null || initial <= 0) return none;
  const reset = at(vb.reset_at);
  const windows: QuotaWindow[] = [];
  if (Array.isArray(vb.windows)) {
    for (const w of vb.windows) {
      const one = vibeWindow(w, reset);
      if (one) windows.push(one);
    }
  }
  const topPct = num(vb.usage_percentage) ?? 0;
  // non-ui: wire quota window label (cores read labels)
  if (windows.length === 0) windows.push({ label: "每月", kind: "monthly", usedPercent: percent(topPct), resetsAt: reset, minutes: MONTH_MINUTES });
  const currency = typeof vb.currency === "string" ? vb.currency.trim() : "";
  const remaining = Math.max(0, initial - (initial * topPct) / 100);
  const payg = vb.payg_enabled === true;
  const q: ProfileQuota = {
    state: "ok",
    windows,
    detail: null,
    checkedAt: 0,
    credits: { hasCredits: remaining > 0 || payg, unlimited: false, balance: `${vibeMoney(remaining, currency)} / ${vibeMoney(initial, currency)}`, ...(payg ? { overage: true } : {}) },
  };
  return q;
}

const signedOut = (lang: Lang): ProfileQuota => ({ state: "unavailable", windows: [], detail: tr(lang, "station.quota.signInExpired"), checkedAt: 0, signedOut: true });
const noAnswer = (lang: Lang): ProfileQuota => ({ state: "unavailable", windows: [], detail: tr(lang, "station.quota.unreachable"), checkedAt: 0, unanswered: true });

/// Whether `vibeRenew`'s failure says the sign-in itself is over, in its own whole words (as share/index.ts and
/// fb44_revoked.pion read them): its renewal refused, or nothing to renew it with. A connection refused is not one.
export function vibeRenewSaysSignedOut(message: string): boolean {
  return /\brenewal was refused\b|no refresh token|has nothing to renew it with/i.test(message);
}

/// The headers a sign-in's bundle asks with (vibe's `oidc_headers`), or null where it has no `id_token`.
export function vibeOidcHeaders(tokens: Json): Record<string, string> | null {
  const id = typeof tokens?.id_token === "string" ? tokens.id_token : "";
  if (id === "") return null;
  const headers: Record<string, string> = { authorization: `Bearer ${id}`, accept: "application/json" };
  const tenant = isObject(tokens?.tenant) ? tokens.tenant : {};
  if (typeof tenant.organization_id === "string" && tenant.organization_id !== "") headers["x-external-organization-id"] = tenant.organization_id;
  if (typeof tenant.workspace_id === "string" && tenant.workspace_id !== "") headers["x-external-workspace-id"] = tenant.workspace_id;
  return headers;
}

export type VibeQuotaOpts = { fetch?: typeof profileFetch; now?: () => number; renew?: (home: string) => Promise<void> };

/// Whether a Mistral key's profile runs Mistral Vibe, whose Vibe Code budget is the allowance it shows.
export function vibeKeyProfile(profile: Profile): boolean {
  return profile.runtime === "vibe" || (Array.isArray(profile.runtimes) && profile.runtimes.includes("vibe"));
}

/// A Mistral Vibe profile's allowance: a Mistral sign-in's (`subscription`) or a Mistral API key's. Never throws: what
/// went unanswered is `unanswered`. A copy borrowed from another station holds no refresh token and never renews (its
/// host does, and lends again); its allowance comes with its host's check (Accounts.askQuota), and asked here it reads
/// with the lent id_token while that is good, answering nothing (the reading before standing) for what it cannot read.
export async function vibeQuota(profile: Profile, urls: Urls, lang: Lang = stationLang(), opts: VibeQuotaOpts = {}): Promise<ProfileQuota> {
  const fetchFn = opts.fetch ?? profileFetch;
  const now = opts.now ?? (() => wall.now());
  const renew = opts.renew ?? ((home: string) => vibeRenew(home, { fetch: fetchFn, now }));
  const base = mistralApi(urls);
  const access = (profile.access ?? {}) as Json;
  const subscription = access.kind === "subscription";
  const lent = isObject(profile.share) && (profile.share as Json).borrowed === true;
  // (a lent copy's sign-in is its host's to say over: nothing known here)
  const out = (): ProfileQuota => (lent ? noAnswer(lang) : signedOut(lang));
  const none = (): ProfileQuota => ({ state: "unsupported", windows: [], detail: subscription ? null : tr(lang, "station.quota.payAsYouGo"), checkedAt: 0 });
  let headers: Record<string, string>;
  if (subscription) {
    const read = async () => vibeTokensIn(await readFile(vibeTokensFile(profile.home), "utf8").catch(() => ""));
    let tokens = await read();
    if (!tokens) return out();
    const until = vibeLeaseUntil(tokens);
    if (lent) {
      if (until <= now()) return noAnswer(lang);
    } else if (until - now() < VIBE_QUOTA_RENEW_LEAD_MS) {
      try {
        await renew(profile.home);
        tokens = (await read()) ?? tokens;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (vibeRenewSaysSignedOut(msg)) return signedOut(lang);
        if (until <= now()) return noAnswer(lang);
      }
    }
    const oidc = vibeOidcHeaders(tokens);
    if (oidc === null) return out();
    headers = oidc;
  } else {
    const key = String(access.key ?? "").trim();
    if (key === "") return none();
    headers = { authorization: `Bearer ${key}`, accept: "application/json" };
  }
  let response: Response;
  try {
    response = await fetchFn(`${base}/v1/billing/budget`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return noAnswer(lang);
  }
  if (response.status === 403 || response.status === 404) return none();
  if (response.status === 401 && subscription) return out();
  if (!response.ok) return refused("Mistral ", response, lang);
  const q = parseVibeBudget(await response.json().catch(() => null));
  if (q.state !== "ok") return none();
  // (the plan's name, where the provider says it; nothing is lost without it)
  try {
    const sub = await fetchFn(`${base}/v1/billing/subscription`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (sub.ok) {
      const plan = vibePlanTitle(((await sub.json().catch(() => null)) as Json)?.plan_name);
      if (plan !== undefined) q.plan = plan;
    }
  } catch {}
  return q;
}

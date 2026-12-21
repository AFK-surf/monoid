// The operator's calls go to this origin's /v1/admin/*, refreshing once on refusal. A write waits for
// new reads of the lists it changed (store.ts afterWrite).
import { ApiError } from "./error.ts";
export { ApiError } from "./error.ts";
import { lang as current, t } from "../../ui/src/words.ts";
import { NAME } from "../channel.ts";
import { accessToken, AuthError, sessionOfSub } from "./auth.ts";
import { BYOD_RESOURCES, type ByodCounts, type PreviewStation } from "./org-migration.ts";
import { afterWrite } from "./store.ts";
import type { OrgProvisionKeyView, AdminWorkspace, AdminHubConfig, AdminHubMode, AdminKeyScope, AdminKeyView, FeedbackStatus, InviteCodeView } from "../../../cloud/src/types.ts";

export type { AdminHubConfig, AdminHubMode, AdminKeyScope, AdminKeyView, FeedbackStatus, InviteCodeView };

// The cloud's codes said in words, as the core says them (client/core-ts/src/cloud.ts `cloudError`, held to it by
// test/admin-runtime.test.ts).
const WORDS: Record<string, string> = {
  workspace_not_found: "core-misc.cloud.workspace_not_found",
  member_not_found: "core-misc.cloud.member_not_found",
  station_not_found: "core-misc.cloud.station_not_found",
  invitation_not_found: "core-misc.cloud.invitation_not_found",
  invitation_for_other_email: "core-misc.cloud.invitation_for_other_email",
  forbidden: "core-misc.cloud.forbidden",
  invalid_name: "core-misc.cloud.invalid_name",
  invalid_emoji: "core-misc.cloud.invalid_emoji",
  invalid_icon: "core-misc.cloud.invalid_icon",
  l4es_unavailable: "core-misc.cloud.l4es_unavailable",
  l4es_unreachable: "core-misc.cloud.l4es_unreachable",
  l4es_not_configured: "core-misc.cloud.l4es_not_configured",
  l4es_misconfigured: "core-misc.cloud.l4es_misconfigured",
  l4es_refused: "core-misc.cloud.l4es_refused",
  l4es_in_use: "core-misc.cloud.l4es_in_use",
  l4es_not_connected: "core-misc.cloud.l4es_not_connected",
  hub_not_configured: "core-misc.cloud.hub_not_configured",
  station_image_unavailable: "core-misc.cloud.station_image_unavailable",
  l4es_images_full: "core-misc.cloud.l4es_images_full",
  invalid_relay: "core-misc.cloud.invalid_relay",
  invalid_relays: "core-misc.cloud.invalid_relays",
  already_member: "core-misc.cloud.already_member",
  last_owner: "core-misc.cloud.last_owner",
  sole_owner: "core-misc.cloud.sole_owner",
  last_station: "core-misc.cloud.last_station",
  locked_workspace: "core-misc.cloud.locked_workspace",
  station_in_others: "core-misc.cloud.station_in_others",
  too_many_workspaces: "core-misc.cloud.too_many_workspaces",
  too_many_invitations: "core-misc.cloud.too_many_invitations",
  too_many_members: "core-misc.cloud.too_many_members",
  too_many_stations: "core-misc.cloud.too_many_stations",
  too_many_rigs: "core-misc.cloud.too_many_rigs",
  invalid_session: "core-misc.cloud.invalid_session",
  rate_limited: "core-misc.cloud.rate_limited",
  owner_invitation_needs_email: "core-misc.cloud.owner_invitation_needs_email",
  referral_invalid: "core-misc.cloud.referral_invalid",
  referral_self: "core-misc.cloud.referral_self",
  referral_already_claimed: "core-misc.cloud.referral_already_claimed",
  referral_cycle: "core-misc.cloud.referral_cycle",
  referral_ineligible: "core-misc.cloud.referral_ineligible",
  not_beta: "core-misc.cloud.not_beta",
  invalid_limits: "core-misc.cloud.invalid_limits",
  org_byod_required: "web-pages.admin.orgs.error.org_byod_required",
  already_in_org: "web-pages.admin.orgs.error.already_in_org",
  workspace_in_other_org: "web-pages.admin.orgs.error.workspace_in_other_org",
  locked_workspace_must_unlock_first: "web-pages.admin.orgs.error.locked_workspace_must_unlock_first",
  workspace_has_external_members: "web-pages.admin.orgs.error.workspace_has_external_members",
  station_in_other_org: "web-pages.admin.orgs.error.station_in_other_org",
  agent_station_single_workspace: "web-pages.admin.orgs.error.agent_station_single_workspace",
  station_already_managed: "web-pages.admin.orgs.error.station_already_managed",
  station_owner_not_in_org: "web-pages.admin.orgs.error.station_owner_not_in_org",
  invalid_policy: "web-pages.admin.orgs.error.invalid_policy",
  org_not_found: "core-misc.cloud.org_not_found",
  invalid_status: "core-misc.cloud.invalid_status",
  org_suspended: "core-misc.cloud.org_suspended",
  org_seats_full: "core-misc.cloud.org_seats_full",
  org_workspaces_full: "core-misc.cloud.org_workspaces_full",
};

/** The error for a cloud's code, in the person's language where the core has words for it. */
export function cloudError(code: string, status: number): ApiError {
  if (code === "invalid_email") return new ApiError(code, t("core-misc.cloud.invalid_email", { brand: NAME }), status);
  const key = Object.prototype.hasOwnProperty.call(WORDS, code) ? WORDS[code]! : null;
  return new ApiError(code, key ? t(key) : code, status);
}

/** The codes said in words (the test holds them to the core's). */
export const CLOUD_WORDS: Readonly<Record<string, string>> = { ...WORDS, invalid_email: "core-misc.cloud.invalid_email" };

/** Whether a failure may pass by itself (the network, the cloud's 5xx or 429): read again later; never a refusal. */
export function passing(e: { code?: string; status?: number | undefined }): boolean {
  return e.code !== "signed_out" && (e.status === undefined || e.status === 429 || e.status >= 500);
}

/** A token for `sub` (refreshed where `rejected` was refused), a failure of it as a call's. */
async function tokenOf(sub: string, rejected?: string): Promise<string> {
  try {
    return await accessToken(sub, rejected);
  } catch (e) {
    throw e instanceof AuthError ? new ApiError(e.code, e.message, e.status) : e;
  }
}

/**
 * One call as `sub`: its token added (refreshed where needed, and once more where the cloud refused it), its answer a
 * JSON object or its failure: a refusal an ApiError with the cloud's code; what is not the cloud's answer (a page, a
 * body cut off, not JSON) `invalid_response`, never taken for a success. `token`: told the token it was made with.
 */
export async function call<T = unknown>(sub: string, method: string, path: string, body?: unknown, token?: (used: string) => void): Promise<T> {
  // (made as one sign-in: its answer never given to the next sign-in of the account, nor made again as it)
  const session = sessionOfSub(sub);
  const same = () => {
    if (sessionOfSub(sub) !== session) throw new ApiError("signed_out", t("core-logic.accounts.signed_out"), 401);
  };
  let bearer = await tokenOf(sub);
  for (let again = true; ; again = false) {
    token?.(bearer);
    const headers: Record<string, string> = { authorization: `Bearer ${bearer}` };
    if (body !== undefined && body !== null) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await fetch(`${location.origin}${path}`, { method, headers, ...(body !== undefined && body !== null ? { body: JSON.stringify(body) } : {}) });
    } catch (e) {
      throw new ApiError("network", e instanceof Error ? e.message : String(e));
    }
    if (response.status === 401 && again) {
      // (the token expired early or its session rotated elsewhere: refreshed once, the call made again)
      void response.body?.cancel().catch(() => undefined);
      same();
      bearer = await tokenOf(sub, bearer);
      same();
      continue;
    }
    let text: string;
    try {
      text = await response.text();
    } catch (e) {
      throw new ApiError("network", e instanceof Error ? e.message : String(e));
    }
    const html = /^text\/html/i.test(response.headers.get("content-type") ?? "");
    let data: unknown;
    try { data = text && !html ? JSON.parse(text) : undefined; } catch { data = undefined; }
    const object = data !== null && typeof data === "object" && !Array.isArray(data);
    same();
    if (response.status < 200 || response.status >= 300) {
      const code = object && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : `http_${response.status}`;
      const error = cloudError(code, response.status);
      // (seconds alone: none, blank or a date, and it is waited as a backoff says)
      const wait = response.status === 429 ? response.headers.get("retry-after")?.trim() ?? "" : "";
      if (/^\d+$/.test(wait)) error.retryAfterMs = Number(wait) * 1000;
      error.data = data ?? {};
      throw error;
    }
    if (!object) throw new ApiError("invalid_response", `${t("core-logic.choose.error.place_unread")} (HTTP ${response.status})`, response.status);
    return data as T;
  }
}

/** A write as `sub`: answered once the lists it changed are read again. One whose answer did not come whole may have
 * been done: never made again, the lists read again all the same (so the page shows what the cloud has), and said. */
async function write<T>(sub: string, method: string, path: string, body?: unknown, whole: (answer: Record<string, unknown>) => boolean = () => true): Promise<T> {
  // (made as one sign-in: answered, and its lists read again, only while that sign-in is the account's; else signed out)
  const session = sessionOfSub(sub);
  const same = () => {
    if (sessionOfSub(sub) !== session) throw new ApiError("signed_out", t("core-logic.accounts.signed_out"), 401);
  };
  let answer: T;
  try {
    answer = await call<T>(sub, method, path, body);
    // (what the page goes on with of the answer is there: else not taken for done, the lists read again)
    if (!whole(answer as Record<string, unknown>)) throw new ApiError("invalid_response", `${t("core-logic.choose.error.place_unread")} (HTTP 200)`, 200);
  } catch (e) {
    same();
    if (e instanceof ApiError && (e.code === "network" || e.code === "invalid_response")) void afterWrite(sub, method, path).catch(() => undefined);
    throw e;
  }
  same();
  await afterWrite(sub, method, path);
  same();
  return answer;
}

const text = (v: unknown) => typeof v === "string" && v !== "";
const texts = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** A provisioning key just made, its key whole (`sfpk_`). */
const madeKey = (v: unknown) => {
  const k = v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  return k !== null && text(k.id) && text(k.prefix) && typeof k.key === "string" && k.key.startsWith("sfpk_") && k.key.length > "sfpk_".length;
};

const at = (id: string) => encodeURIComponent(id);
const post = <T>(sub: string, path: string, body?: unknown, whole?: (answer: Record<string, unknown>) => boolean) => write<T>(sub, "POST", path, body ?? null, whole);
/** Only the fields given (the core's `pick`). */
function pick<T extends Record<string, unknown>>(from: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(from)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

type Target = { id: string; name: string };
type OrgProvisionKeys = { keys: OrgProvisionKeyView[]; workspaces: Target[]; pools: (Target & { isolation_mode: string })[] };
type ProvisionInput = { name: string; mode: "agent" | "compute"; workspace?: string | null; pool?: string | null; days?: number };
const keysPath = (org: string) => `/v1/admin/orgs/${at(org)}/provision-keys`;
const timestamp = (v: unknown) => v === null || Number.isSafeInteger(v);
function orgKey(value: unknown, org: string): boolean {
  if (!value || typeof value !== "object") return false;
  const k = value as Record<string, unknown>;
  return k.org === org && text(k.id) && text(k.name) && text(k.prefix) && text(k.created_by) &&
    (k.mode === "agent" || k.mode === "compute") && (k.workspace_id === null || text(k.workspace_id)) &&
    (k.pool_id === null || text(k.pool_id)) && Number.isSafeInteger(k.created_at) &&
    timestamp(k.expires_at) && timestamp(k.revoked_at) && timestamp(k.last_used_at);
}

type AdoptInput = { workspace: string; preserve_ui_config?: boolean; claim_stations?: boolean };
type AdoptionPreview = {
  workspace: string;
  adopted: false;
  guests: Guest[];
  unclaimed_stations: PreviewStation[];
  // Older clouds omit both fields.
  byod_required?: ByodCounts | null;
  shared_stations?: PreviewStation[];
};
const stationList = (rows: unknown) => Array.isArray(rows) && rows.every((s) => s && text(s.id) && typeof s.name === "string");
type Guest = { sub: string | null; email: string; role: string };

/** The admin's console's calls (on its own host); every one a 404 for other accounts. */
export const admin = {
  saveOrg(sub: string, id: string | undefined, input: Record<string, string | number | boolean>) {
    if (!id) return post(sub, "/v1/admin/orgs", input, (a) => text(a.id));
    const { operator_provision: _, ...changes } = input;
    return write(sub, "PATCH", `/v1/admin/orgs/${at(id)}`, changes, (a) => text(a.id));
  },
  async orgProvisionKeys(sub: string, org: string) {
    const a = await call<OrgProvisionKeys>(sub, "GET", keysPath(org));
    if (!Array.isArray(a.keys) || !a.keys.every((k) => orgKey(k, org)) || !stationList(a.workspaces) ||
      !stationList(a.pools) || !a.pools.every((p) => text(p.isolation_mode))) {
      throw new ApiError("invalid_response", t("core-logic.choose.error.place_unread"), 200);
    }
    return a;
  },
  createOrgProvisionKey: (sub: string, org: string, input: ProvisionInput) =>
    post<OrgProvisionKeyView & { key: string }>(sub, keysPath(org), pick(input), (a) =>
      orgKey(a, org) && a.created_by === "operator" && typeof a.key === "string" && /^sfopk_.+/.test(a.key) && a.key.startsWith(String(a.prefix))),
  revokeOrgProvisionKey: (sub: string, org: string, id: string) =>
    post<{ id: string; name: string; prefix: string; ok: true }>(sub, `${keysPath(org)}/${at(id)}/revoke`, null,
      (a) => a.ok === true && a.id === id && text(a.name) && text(a.prefix)),
  importOrgMembers: (sub: string, orgId: string, emails: string[]) =>
    post<{ joined: string[]; invited: string[]; already: string[]; suspended: string[] }>(sub, `/v1/admin/orgs/${at(orgId)}/members/import`, { emails },
      (a) => texts(a.joined) && texts(a.invited) && texts(a.already) && texts(a.suspended)),
  async previewAdoptWorkspace(sub: string, orgId: string, input: { workspace: string }) {
    const a = await call<AdoptionPreview>(sub, "POST", `/v1/admin/orgs/${at(orgId)}/adopt`, { workspace: input.workspace, dry_run: true });
    const counts = a.byod_required;
    if (a.workspace !== input.workspace || a.adopted !== false || !Array.isArray(a.guests) ||
      !a.guests.every((g) => g && typeof g.email === "string" && (g.sub === null || text(g.sub)) && text(g.role)) ||
      !stationList(a.unclaimed_stations) || (a.shared_stations !== undefined && !stationList(a.shared_stations)) ||
      (counts != null && !BYOD_RESOURCES.every((key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0))) {
      throw new ApiError("invalid_response", t("core-logic.choose.error.place_unread"), 200);
    }
    return a;
  },
  adoptWorkspace: (sub: string, orgId: string, input: AdoptInput) =>
    post<{ workspace: string; adopted: boolean; guests: Guest[] }>(sub, `/v1/admin/orgs/${at(orgId)}/adopt`, input,
      (a) => text(a.workspace) && a.adopted === true),
  claimOrgStations: (sub: string, orgId: string, input: { workspace: string; stations: string[] }) =>
    post<{ workspace: string; claimed: string[]; already: string[] }>(sub, `/v1/admin/orgs/${at(orgId)}/stations/claim`, input,
      (a) => text(a.workspace) && texts(a.claimed) && texts(a.already)),
  async searchWorkspaces(sub: string, q: string) {
    const path = "/v1/admin/workspaces";
    const query = q.trim();
    const url = path + "?filter=all&sort=active&limit=50" + (query ? "&q=" + at(query) : "");
    type Page = { workspaces: AdminWorkspace[]; has_more?: boolean; next_cursor?: string | null };
    let cursor = "";
    // The cloud pages all workspaces. Skip up to three pages of already assigned ones.
    for (let i = 0; i < 4; i++) {
      let page: Page;
      let filter = "";
      try {
        page = await call<Page>(sub, "GET", url + (cursor ? "&cursor=" + at(cursor) : ""));
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        page = await call<Page>(sub, "GET", path);
        filter = query.toLowerCase();
      }
      if (!Array.isArray(page.workspaces)) throw new ApiError("invalid_response", t("core-logic.choose.error.place_unread"), 200);
      const matches = page.workspaces.filter((w) => !w.org &&
        (!filter || w.name.toLowerCase().includes(filter) || w.id.toLowerCase().includes(filter)));
      if (matches.length) return matches.slice(0, 20).map((w) => ({
        id: w.id, name: w.name, membersCount: w.members.length, stationsCount: w.stations.length,
      }));
      if (!page.has_more || !page.next_cursor || page.next_cursor === cursor) break;
      cursor = page.next_cursor;
    }
    return [];
  },
  me: (sub: string) => call<{ email: string }>(sub, "GET", "/v1/admin/me"),
  /** With `beta`, whoever redeems it is let into the test channel too; each with its sign-up link on the web app. */
  createCode: (sub: string, note: string, days: number, beta = false) =>
    post<InviteCodeView & { url: string; links?: { product: string; url: string }[] }>(sub, "/v1/admin/invite-codes", { note, days, ...(beta ? { beta } : {}) },
      (a) => {
        // (its links, each a product's with its URL, the rest left out; one alone is its URL too)
        if (!text(a.code)) return false;
        const links = Array.isArray(a.links) ? a.links.filter((l): l is { product: string; url: string } => l !== null && typeof l === "object" && text((l as { product?: unknown }).product) && text((l as { url?: unknown }).url)) : [];
        if (Array.isArray(a.links)) a.links = links;
        else delete a.links;
        if (!text(a.url)) {
          if (links.length === 0) return false;
          a.url = links[0]!.url;
        }
        return true;
      }),
  revokeCode: (sub: string, code: string) => post<{ ok: true }>(sub, `/v1/admin/invite-codes/${at(code)}/revoke`),
  /** Lets the account `user` into the test channel, or out of it. */
  setBeta: (sub: string, user: string, on: boolean) => post<{ sub: string; beta: boolean }>(sub, `/v1/admin/users/${at(user)}/beta`, { on }),
  /** Gives the account `user` the right to create workspaces, as an invite code would, or takes it back. */
  setMayCreate: (sub: string, user: string, on: boolean) => post<{ sub: string; may_create: boolean }>(sub, `/v1/admin/users/${at(user)}/may-create`, { on }),
  /** Blocks the account `user` (signed out everywhere, kept out), or lets it back. */
  block: (sub: string, user: string, on: boolean) => post<{ blocked: boolean }>(sub, `/v1/admin/users/${at(user)}/block`, { on }),
  /** Gives an email the test channel or the standard plan (one left out stays as it was). */
  setPending: (sub: string, email: string, rights: { beta?: boolean; may_create?: boolean }) =>
    post<{ email: string; sub: string | null }>(sub, "/v1/admin/pending", pick({ email, beta: rights.beta, may_create: rights.may_create }), (a) => text(a.email) && (a.sub === null || text(a.sub))),
  /** Takes back what an email nobody signed in with yet was given. */
  removePending: (sub: string, email: string) => post<{ ok: true }>(sub, "/v1/admin/pending/remove", { email }),
  deleteWorkspace: (sub: string, workspace: string) => post<{ ok: true }>(sub, `/v1/admin/workspaces/${at(workspace)}/delete`),
  /**
   * A workspace for a company: its owners by email (members when they first sign in), and limits of its own. With
   * `provision_key: true` also its first provisioning key, the key in this answer alone. An answer without that key (a
   * cloud from before, which ignores the field) is not taken for done: the person must not think a key was made. With
   * `operator_provision: true` platform operators may make its provisioning keys without being its owners, until its
   * owners turn that off.
   */
  createWorkspace: (sub: string, input: { name: string; owners: string[]; members: number; stations: number; operator_provision?: boolean; provision_key?: boolean; provision_key_name?: string; provision_key_days?: number }) =>
    post<{ id: string; joined: string[]; added: string[]; provision_key?: { id: string; prefix: string; name: string; key: string; expires_at: number | null } }>(sub, "/v1/admin/workspaces", pick(input), (a) =>
      text(a.id) && texts(a.joined) && texts(a.added) && (input.provision_key !== true || madeKey(a.provision_key))),
  /** Its limits; `reset` back to its creator's plan (no limits of its own). */
  setLimits: (sub: string, workspace: string, limits: { members: number; stations: number } | { reset: true }) =>
    post<{ members: number; stations: number; reset?: true }>(sub, `/v1/admin/workspaces/${at(workspace)}/limits`, pick(limits as Record<string, unknown>)),
  /** Owners put in by the admin, not in it: members made owners, others joined or added till they sign in. */
  addOwners: (sub: string, workspace: string, emails: string[]) =>
    post<{ joined: string[]; added: string[]; already: string[]; unmailed: string[] }>(sub, `/v1/admin/workspaces/${at(workspace)}/owners`, { emails }, (a) => texts(a.joined) && texts(a.added) && texts(a.already) && texts(a.unmailed)),
  /** An email added that has not signed in yet, taken back. */
  removeAdded: (sub: string, workspace: string, email: string) => post<{ ok: true }>(sub, `/v1/admin/workspaces/${at(workspace)}/added/remove`, { email }),
  /** A station's enrollment for any workspace, the admin not in it: its install command in the person's language. */
  enroll: (sub: string, workspace: string, name: string) =>
    post<{ token: string; expires_at: number; install: string; installWindows?: string; installDocker?: string; command: string }>(sub, `/v1/admin/workspaces/${at(workspace)}/enrollments`, { name, lang: current() }, (a) => text(a.command)),
  /** Where a bug report stands. */
  feedbackStatus: (sub: string, id: string, status: FeedbackStatus) => post<{ ok: true }>(sub, `/v1/admin/feedback/${at(id)}/status`, { status }),
  /** The team's reply to the chat a report came from (shown to its people, never to a station or its agents). */
  feedbackReply: (sub: string, id: string, text: string) => post<{ id: string; delivery: "pending" }>(sub, `/v1/admin/feedback/${at(id)}/reply`, { text }),
  /** A token for a relay to put itself on the cloud's list with, and the command its machine runs. */
  relayToken: (sub: string, name: string, url: string, target = "") =>
    post<{ token: string; name: string; url: string | null; expires_at: number; command: string }>(sub, "/v1/admin/relays/token", { name, ...(url ? { url } : {}), ...(target ? { target } : {}) }, (a) => text(a.command)),
  /** A token not used yet taken back, by its id. */
  relayTokenRevoke: (sub: string, id: string) => post<{ revoked: true }>(sub, "/v1/admin/relays/token/revoke", { id }),
  /** A relay on the list named anew (an entry kept a way into the relay it is). */
  relayPut: (sub: string, url: string, name: string, target?: string) =>
    post<{ url: string; name: string; target: string | null }>(sub, "/v1/admin/relays/put", { url, name, ...(target ? { target } : {}) }),
  /** A relay, or a way into one, taken off the cloud's list. */
  relayRemove: (sub: string, url: string) => post<{ removed: true }>(sub, "/v1/admin/relays/remove", { url }),
  /** Creates an Admin API key; the plaintext `key` is returned once here. With `scopes`, by the route a cloud from
   * before scopes does not have (it answers 404 before writing anything). */
  createKey: (sub: string, name: string, days?: number, scopes?: AdminKeyScope[]) =>
    post<AdminKeyView & { key: string; origin: string; host: string }>(sub, scopes !== undefined ? "/v1/admin/keys/scoped" : "/v1/admin/keys", pick({ name, days, scopes }), (a) => text(a.key) && text(a.id)),
  /** Revokes an Admin API key immediately. */
  revokeKey: (sub: string, id: string) => post<{ ok: true }>(sub, `/v1/admin/keys/${at(id)}/revoke`),
  /** Updates Monoid Hub URL and/or rollout mode (`off` | `allowlist` | `all`). */
  hubSet: (sub: string, input: { url?: string; mode?: AdminHubMode }) => post<AdminHubConfig>(sub, "/v1/admin/hub", pick(input)),
  /** Rotates the ML-DSA-87 signing seed (previous public key kept 24 h grace). */
  hubRotateKey: (sub: string) => post<AdminHubConfig>(sub, "/v1/admin/hub/rotate-key"),
  /** Enables or disables Monoid Hub for a workspace on the allowlist. */
  workspaceSetHub: (sub: string, workspace: string, enabled: boolean) =>
    post<{ id: string; hub_enabled: boolean }>(sub, `/v1/admin/workspaces/${at(workspace)}/hub`, { enabled }),
  /** Turns a workspace's app switches on or off for its members, merged into what it has (`false` turns one off). */
  workspaceSetUiConfig: (sub: string, workspace: string, patch: { chats_mine_only?: boolean }) =>
    post<{ id: string; ui_config: { chats_mine_only?: true } | null }>(sub, `/v1/admin/workspaces/${at(workspace)}/ui-config`, patch),
};

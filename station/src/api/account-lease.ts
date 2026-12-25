// Local short-lived subscription credential lease door (<data>/run/account-lease.sock, 0600, POSIX only).
// Lets local or single-socket-mounted workers (such as Monoid Garden's `garden security worker`) borrow the workspace's
// `claude` / `agy` subscription accounts while keeping refresh tokens strictly on their owning station, reusing
// `Accounts.pick`, `share.lend`, and `share.slotClaim`, and NEVER proxying `claude`/`agy` traffic.
//
//   GET  /v1/availability              ready runtimes for the resolved workspace (prevents claim-requeue churn)
//   POST /v1/leases                    acquire a short-lived execution token + non-proxy env + concurrency slot
//   POST /v1/leases/:id/renew          extend lease TTL and/or refresh access token (Claude 401 / agy near-expiry)
//   POST /v1/leases/:id/release        release concurrency slot and feed rate-limit / auth signals back into Accounts
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { Effect, Layer } from "effect";
import { agyExpiryIn, agyLentFile, agyRenew, agyToken, AGY_FILE_TOKENS, AGY_NO_UPDATES } from "../agents/agy.ts";
import { accessKind, billedPerUse, isMachine } from "../agents/profiles.ts";
import type { CloudState } from "../cloud/state.ts";
import { activeGardenBindings, validGardenOrigin } from "../garden/index.ts";
import { withProfileEgress } from "../ops/agent-env.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { platform } from "../platform/index.ts";
import { AgentsSide, ControlPlane, Paths } from "../services.ts";
import { allowedIn, type HubConfig, type Profile, spelling } from "../sessions/config.ts";
import { isSessionCapped, fitsModel, serves, signsIn, usable, windowsOf } from "../sessions/pool.ts";
import type { Accounts as SessionAccounts } from "../sessions/accounts.ts";
import type { Sharing } from "../share/index.ts";

type Json = any;

export const accountLeaseSocket = (data: string) => join(data, "run", "account-lease.sock");

export const LEASE_BODY_MOST = 64 * 1024;
export const LEASE_TTL_DEFAULT_SEC = 90;
export const LEASE_TTL_MIN_SEC = 30;
export const LEASE_TTL_MAX_SEC = 300;
const AGY_LEND_MS = 50 * 60_000;
const AGY_RENEW_MARGIN_MS = 10 * 60_000;
const CLAUDE_RENEW_MARGIN_MS = 5 * 60_000;
const SWEEP_MIN_MS = 1_000;
const DEFAULT_RETRY_AFTER_SEC = 60;

export type LeaseRuntime = "claude" | "agy";

export function normalizeLeaseRuntime(raw: unknown): LeaseRuntime | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "claude" || s === "claude_code") return "claude";
  if (s === "agy") return "agy";
  return null;
}

/// Cooperative misrouting tripwire for honest local callers (such as `monoid-garden`) to prevent accidental red-team
/// use of borrowed `claude`/`agy` subscriptions. Not an adversarial security boundary: `purpose` is caller-declared.
export function isRedTeamPurpose(raw: unknown): boolean {
  return typeof raw === "string" && raw.toLowerCase().includes("red_team");
}

function clampTtlSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return LEASE_TTL_DEFAULT_SEC;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return LEASE_TTL_DEFAULT_SEC;
  return Math.min(LEASE_TTL_MAX_SEC, Math.max(LEASE_TTL_MIN_SEC, Math.trunc(raw)));
}

function nonEmptyStr(raw: unknown, maxLen = 256): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return s.length > 0 && s.length <= maxLen ? s : null;
}

export type WorkspaceResolveResult =
  | { ok: true; workspace: string | null; home: string | null }
  | { ok: false; status: number; error: string };

/// Resolves which Monoid workspace a lease request scopes to:
/// 1. Explicit `workspace` (must be an enrolled non-rig workspace of this station).
/// 2. Matching `(garden_origin, tenant_slug)` against active `workspace_garden` bindings when present.
/// 3. Home workspace fallback when the station has no `workspace_garden` bindings at all.
export function resolveLeaseWorkspace(
  cloud: CloudState | null,
  requested: { workspace?: string | null; garden_origin?: string | null; tenant_slug?: string | null },
): WorkspaceResolveResult {
  const enrolled = new Set<string>();
  let home: string | null = null;
  if (cloud !== null && cloud.removed_at === undefined) {
    if (cloud.workspace && cloud.rig === undefined && (cloud as Json).access !== "oneway") {
      home = cloud.workspace;
      enrolled.add(cloud.workspace);
    }
    for (const j of cloud.joined ?? []) {
      if (j.workspace && j.rig === undefined && (j as Json).access !== "oneway") enrolled.add(j.workspace);
    }
  }
  const reqWs = requested.workspace ?? null;
  if (reqWs !== null && reqWs !== "") {
    if (!enrolled.has(reqWs)) return { ok: false, status: 404, error: "workspace_not_found" };
    return { ok: true, workspace: reqWs, home };
  }
  const reqOrigin = requested.garden_origin ? validGardenOrigin(requested.garden_origin) : null;
  const reqSlug = requested.tenant_slug ?? null;
  if (requested.garden_origin && reqOrigin === null) {
    return { ok: false, status: 400, error: "invalid_garden_origin" };
  }
  const bindings = activeGardenBindings(cloud);
  if (reqOrigin !== null || (reqSlug !== null && reqSlug !== "")) {
    if (bindings.size > 0) {
      for (const [ws, g] of bindings) {
        const originOk = reqOrigin === null || g.origin === reqOrigin;
        const slugOk = reqSlug === null || reqSlug === "" || g.tenant_slug === reqSlug;
        if (originOk && slugOk) return { ok: true, workspace: ws, home };
      }
      return { ok: false, status: 404, error: "garden_workspace_mismatch" };
    }
  }
  return { ok: true, workspace: home, home };
}

export type LeaseCredential =
  | { kind: "claude_oauth"; access_token: string }
  | { kind: "agy_token_file"; token_file_json: string };

export type LeaseDeps = {
  data: string;
  now?: () => number;
  cloud: () => CloudState | null;
  config: () => HubConfig | null;
  sessionAccounts: () => SessionAccounts | null;
  sharing: () => Sharing | null;
  /// Local subscription token fetchers (injected for deterministic unit tests; default to real station accounts/agy).
  localClaudeToken: (profile: Profile, rejected?: string) => Promise<{ token: string; expiresAt: number }>;
  localAgyRenew?: (home: string) => Promise<void>;
  recheckProfile?: (profileId: string) => Promise<void>;
  onLeasesChanged?: () => void;
};

type ActiveLease = {
  id: string;
  profileId: string;
  runtime: LeaseRuntime;
  model: string | null;
  workspace: string | null;
  borrowed: boolean;
  slotKey: string;
  tokenExpiresAtMs: number;
  leaseExpiresAtMs: number;
};

export type LeaseHttpResult = {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
};

/// Default runtime environment variables for borrowed execution tokens (omits proxy variables because the station does
/// not proxy `claude`/`agy` traffic; not a network/proxy containment boundary).
export function leaseEnvFor(runtime: LeaseRuntime): Record<string, string> {
  if (runtime === "claude") {
    return {
      CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH: "1",
      CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
      CLAUDE_CODE_CERT_STORE: "bundled",
    };
  }
  return {
    ...AGY_FILE_TOKENS,
    ...AGY_NO_UPDATES,
  };
}

function isBorrowedSubscription(profile: Profile): boolean {
  const share = profile.share as Json;
  return share?.borrowed === true && accessKind(profile) === "subscription";
}

function isPoolBorrowed(profile: Profile): boolean {
  const share = profile.share as Json;
  return share?.borrowed === true && share?.origin === "pool";
}

function isEligibleSubscription(profile: Profile, runtime: LeaseRuntime, ws: string | null, home: string | null, consoleOnly: boolean): boolean {
  if (profile.enabled === false) return false;
  if (!profile.runtimes.includes(runtime)) return false;
  if (billedPerUse(profile)) return false;
  if (isMachine(profile) || accessKind(profile) !== "subscription") return false;
  if (consoleOnly && !isPoolBorrowed(profile)) return false;
  return allowedIn(profile, ws, home);
}

function retryAfterFrom(accounts: SessionAccounts, profiles: readonly Profile[], model: string | null, now: number): number {
  let soonest = Number.POSITIVE_INFINITY;
  for (const p of profiles) {
    const h = accounts.healthFor(p.id, model);
    for (const w of windowsOf(h.quota)) {
      if (Number(w?.usedPercent) >= 100 && typeof w?.resetsAt === "number" && w.resetsAt > now) {
        soonest = Math.min(soonest, w.resetsAt - now);
      }
    }
  }
  if (!Number.isFinite(soonest)) return DEFAULT_RETRY_AFTER_SEC;
  return Math.max(5, Math.min(3600, Math.ceil(soonest / 1000)));
}

export class AccountLeaseManager {
  readonly #deps: LeaseDeps;
  readonly #leases = new Map<string, ActiveLease>();
  readonly #pendingSlots = new Map<string, string>();
  readonly #agyRenewInFlight = new Map<string, Promise<void>>();
  readonly #time: Fibers | null;
  #sweepCancel: (() => void) | null = null;
  #closed = false;

  constructor(deps: LeaseDeps, time: Fibers | null = null) {
    this.#deps = deps;
    this.#time = time;
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : wall.now();
  }

  /// Active external lease entries `[slotKey, profileId]` for `Hub.activeProfileEntries`.
  /// Includes in-flight acquisitions so concurrent `POST /v1/leases` calls cannot race past `maxSessions`.
  activeEntries(): [string, string][] {
    this.sweep();
    const out: [string, string][] = [];
    for (const l of this.#leases.values()) out.push([l.slotKey, l.profileId]);
    for (const [slotKey, profileId] of this.#pendingSlots) out.push([slotKey, profileId]);
    return out;
  }

  sweep(): void {
    const now = this.#now();
    let changed = false;
    const sharing = this.#deps.sharing();
    for (const [id, lease] of this.#leases) {
      if (lease.leaseExpiresAtMs <= now) {
        this.#leases.delete(id);
        if (lease.borrowed) sharing?.releaseBorrowedSlot(lease.slotKey);
        changed = true;
      }
    }
    if (changed) this.#deps.onLeasesChanged?.();
    this.#scheduleSweep();
  }

  #scheduleSweep(): void {
    this.#sweepCancel?.();
    this.#sweepCancel = null;
    if (this.#closed || this.#time === null || this.#leases.size === 0) return;
    let soonest = Number.POSITIVE_INFINITY;
    for (const l of this.#leases.values()) soonest = Math.min(soonest, l.leaseExpiresAtMs);
    if (!Number.isFinite(soonest)) return;
    const delay = Math.max(SWEEP_MIN_MS, soonest - this.#now());
    // timer: expire abandoned external account leases so local and borrowed concurrency slots reclaim automatically
    this.#sweepCancel = this.#time.after(delay, () => {
      this.#sweepCancel = null;
      this.sweep();
    });
  }

  close(): void {
    this.#closed = true;
    this.#sweepCancel?.();
    this.#sweepCancel = null;
    const sharing = this.#deps.sharing();
    for (const lease of this.#leases.values()) {
      if (lease.borrowed) sharing?.releaseBorrowedSlot(lease.slotKey);
    }
    this.#leases.clear();
  }

  availability(params: {
    runtimes: LeaseRuntime[];
    model?: string | null;
    workspace?: string | null;
    garden_origin?: string | null;
    tenant_slug?: string | null;
  }): LeaseHttpResult {
    this.sweep();
    const cfg = this.#deps.config();
    const sa = this.#deps.sessionAccounts();
    if (!cfg || !sa) return { status: 503, body: { error: "station_starting" } };
    const resolved = resolveLeaseWorkspace(this.#deps.cloud(), params);
    if (!resolved.ok) return { status: resolved.status, body: { error: resolved.error } };

    const now = this.#now();
    const model = params.model ?? null;
    const sharing = this.#deps.sharing();
    const consoleOnly = cfg.profileMode === "console_only" || sharing?.isConsoleOnly?.() === true;
    const runtimesOut: Record<string, unknown> = {};
    for (const rt of params.runtimes) {
      if (cfg.disabledRuntimes.includes(rt)) {
        runtimesOut[rt] = { ready: false, reason: "runtime_disabled" };
        continue;
      }
      const candidates = cfg.profiles.filter((p) => isEligibleSubscription(p, rt, resolved.workspace, resolved.home, consoleOnly));
      if (candidates.length === 0) {
        runtimesOut[rt] = { ready: false, reason: "no_account" };
        continue;
      }
      const serving = model ? candidates.filter((p) => fitsModel(candidates, p, model)) : candidates;
      if (serving.length === 0) {
        runtimesOut[rt] = { ready: false, reason: "model_unavailable" };
        continue;
      }
      const usableList = serving.filter((p) => {
        const h = sa.healthFor(p.id, model);
        return !h.hostUnreachable && usable(h, now);
      });
      if (usableList.length === 0) {
        runtimesOut[rt] = {
          ready: false,
          reason: "all_spent",
          retry_after_sec: retryAfterFrom(sa, serving, model, now),
        };
        continue;
      }
      const uncapped = usableList.filter((p) => sa.underCap(p, "", 0));
      if (uncapped.length === 0) {
        runtimesOut[rt] = { ready: false, reason: "all_capped", retry_after_sec: 15 };
        continue;
      }
      runtimesOut[rt] = { ready: true, usable_profiles: uncapped.length };
    }
    return {
      status: 200,
      body: { workspace: resolved.workspace ?? "", runtimes: runtimesOut },
    };
  }

  async acquire(body: Record<string, unknown>): Promise<LeaseHttpResult> {
    this.sweep();
    const runtime = normalizeLeaseRuntime(body.runtime);
    if (runtime === null) return { status: 400, body: { error: "invalid_runtime" } };
    if (isRedTeamPurpose(body.purpose)) {
      return { status: 403, body: { error: "cvp_red_team_disallowed" } };
    }
    const cfg = this.#deps.config();
    const sa = this.#deps.sessionAccounts();
    if (!cfg || !sa) return { status: 503, body: { error: "station_starting" } };

    const workspace = nonEmptyStr(body.workspace);
    const gardenOrigin = nonEmptyStr(body.garden_origin, 512);
    const tenantSlug = nonEmptyStr(body.tenant_slug);
    const model = nonEmptyStr(body.model);
    const ttlSec = clampTtlSeconds(body.ttl_seconds);

    const resolved = resolveLeaseWorkspace(this.#deps.cloud(), {
      workspace,
      garden_origin: gardenOrigin,
      tenant_slug: tenantSlug,
    });
    if (!resolved.ok) return { status: resolved.status, body: { error: resolved.error } };

    if (cfg.disabledRuntimes.includes(runtime)) {
      return {
        status: 503,
        headers: { "retry-after": String(DEFAULT_RETRY_AFTER_SEC) },
        body: { error: "no_available_account", reason: "runtime_disabled", retry_after_sec: DEFAULT_RETRY_AFTER_SEC },
      };
    }

    const sharing = this.#deps.sharing();
    const consoleOnly = cfg.profileMode === "console_only" || sharing?.isConsoleOnly?.() === true;
    const allCandidates = cfg.profiles.filter((p) => isEligibleSubscription(p, runtime, resolved.workspace, resolved.home, consoleOnly));
    if (allCandidates.length === 0) {
      return {
        status: 503,
        headers: { "retry-after": String(DEFAULT_RETRY_AFTER_SEC) },
        body: { error: "no_available_account", reason: "no_account", retry_after_sec: DEFAULT_RETRY_AFTER_SEC },
      };
    }

    const serving = model ? allCandidates.filter((p) => fitsModel(allCandidates, p, model)) : allCandidates;
    if (serving.length === 0) {
      return {
        status: 503,
        headers: { "retry-after": String(DEFAULT_RETRY_AFTER_SEC) },
        body: { error: "no_available_account", reason: "model_unavailable", retry_after_sec: DEFAULT_RETRY_AFTER_SEC },
      };
    }

    const tried = new Set<string>();
    let sawCapped = false;
    let lastError: string | null = null;

    while (tried.size < serving.length) {
      if (this.#closed) return { status: 503, body: { error: "station_stopping" } };
      const now = this.#now();
      const remaining = serving.filter((p) => !tried.has(p.id));
      const usableRem = remaining.filter((p) => {
        const h = sa.healthFor(p.id, model);
        return !h.hostUnreachable && usable(h, now);
      });
      if (usableRem.length === 0) break;
      const uncappedRem = usableRem.filter((p) => sa.underCap(p, "", 0));
      if (uncappedRem.length === 0) {
        sawCapped = true;
        break;
      }

      let picked: Profile;
      try {
        picked = sa.pick(uncappedRem, model, false, { newChat: runtime });
      } catch (e) {
        lastError = (e as Error).message;
        break;
      }
      tried.add(picked.id);

      const leaseId = `al_${randomBytes(12).toString("hex")}`;
      const slotKey = `lease:${leaseId}`;
      const borrowed = isBorrowedSubscription(picked);
      let slotClaimed = false;
      this.#pendingSlots.set(slotKey, picked.id);

      try {
        if (borrowed && sharing) {
          try {
            const grant = await sharing.claimBorrowedSlot(picked, slotKey, false, resolved.workspace);
            if (this.#closed) {
              if (grant.ok) sharing.releaseBorrowedSlot(slotKey);
              return { status: 503, body: { error: "station_stopping" } };
            }
            if (!grant.ok) {
              sawCapped = true;
              continue;
            }
            slotClaimed = true;
          } catch (e) {
            if (this.#closed) return { status: 503, body: { error: "station_stopping" } };
            lastError = (e as Error).message;
            continue;
          }
        }

        const fetched = await this.#fetchCredential(picked, runtime, undefined);
        if (this.#closed) {
          if (slotClaimed) sharing?.releaseBorrowedSlot(slotKey);
          return { status: 503, body: { error: "station_stopping" } };
        }
        const nowAfter = this.#now();
        const leaseExpiresAtMs = nowAfter + ttlSec * 1000;
        const entry: ActiveLease = {
          id: leaseId,
          profileId: picked.id,
          runtime,
          model,
          workspace: resolved.workspace,
          borrowed: slotClaimed,
          slotKey,
          tokenExpiresAtMs: fetched.expiresAtMs,
          leaseExpiresAtMs,
        };
        this.#leases.set(leaseId, entry);
        this.#pendingSlots.delete(slotKey);
        this.#deps.onLeasesChanged?.();
        this.#scheduleSweep();

        return {
          status: 201,
          body: {
            lease_id: leaseId,
            profile_id: picked.id,
            runtime,
            resolved_model: model ? (spelling(picked, model) ?? model) : (picked.model ?? ""),
            expires_at_ms: fetched.expiresAtMs,
            lease_expires_at_ms: leaseExpiresAtMs,
            credential: fetched.credential,
            env: leaseEnvFor(runtime),
          },
        };
      } catch (e) {
        if (slotClaimed) sharing?.releaseBorrowedSlot(slotKey);
        lastError = (e as Error).message;
      } finally {
        this.#pendingSlots.delete(slotKey);
      }
    }

    const now = this.#now();
    const reason = sawCapped ? "all_capped" : "all_spent";
    const retryAfter = sawCapped ? 15 : retryAfterFrom(sa, serving, model, now);
    return {
      status: 503,
      headers: { "retry-after": String(retryAfter) },
      body: {
        error: "no_available_account",
        reason,
        retry_after_sec: retryAfter,
        ...(lastError ? { detail: lastError } : {}),
      },
    };
  }

  async renew(leaseId: string, body: Record<string, unknown>): Promise<LeaseHttpResult> {
    this.sweep();
    const lease = this.#leases.get(leaseId);
    if (!lease) return { status: 404, body: { error: "lease_not_found" } };

    const cfg = this.#deps.config();
    const sharing = this.#deps.sharing();
    const consoleOnly = cfg?.profileMode === "console_only" || sharing?.isConsoleOnly?.() === true;
    const resolved = resolveLeaseWorkspace(this.#deps.cloud(), { workspace: lease.workspace });
    const home = resolved.ok ? resolved.home : null;
    const profile = cfg?.profiles.find((p) => p.id === lease.profileId) ?? null;
    if (!profile || !isEligibleSubscription(profile, lease.runtime, lease.workspace, home, consoleOnly)) {
      this.#leases.delete(leaseId);
      if (lease.borrowed) sharing?.releaseBorrowedSlot(lease.slotKey);
      this.#deps.onLeasesChanged?.();
      this.#scheduleSweep();
      return { status: 409, body: { error: "lease_revoked" } };
    }

    const now = this.#now();
    const ttlSec = clampTtlSeconds(body.ttl_seconds);
    lease.leaseExpiresAtMs = now + ttlSec * 1000;
    this.#scheduleSweep();

    const rejected = nonEmptyStr(body.rejected_token, 4096) ?? undefined;
    const forceRefresh = body.refresh === true;
    const margin = lease.runtime === "claude" ? CLAUDE_RENEW_MARGIN_MS : AGY_RENEW_MARGIN_MS;
    const needsRotate = rejected !== undefined || forceRefresh || (lease.tokenExpiresAtMs > 0 && lease.tokenExpiresAtMs - now < margin);

    if (!needsRotate) {
      return {
        status: 200,
        body: {
          lease_id: lease.id,
          lease_expires_at_ms: lease.leaseExpiresAtMs,
          expires_at_ms: lease.tokenExpiresAtMs,
          rotated: false,
        },
      };
    }

    try {
      const fetched = await this.#fetchCredential(profile, lease.runtime, rejected);
      if (this.#closed || this.#leases.get(leaseId) !== lease) {
        return { status: 404, body: { error: "lease_not_found" } };
      }
      lease.tokenExpiresAtMs = fetched.expiresAtMs;
      return {
        status: 200,
        body: {
          lease_id: lease.id,
          lease_expires_at_ms: lease.leaseExpiresAtMs,
          expires_at_ms: fetched.expiresAtMs,
          rotated: true,
          credential: fetched.credential,
        },
      };
    } catch (e) {
      return {
        status: 503,
        body: { error: "credential_refresh_failed", detail: (e as Error).message },
      };
    }
  }

  release(leaseId: string, body: Record<string, unknown>): LeaseHttpResult {
    this.sweep();
    const lease = this.#leases.get(leaseId);
    if (!lease) return { status: 200, body: { released: true, cooldown_applied: false } };

    this.#leases.delete(leaseId);
    const sharing = this.#deps.sharing();
    if (lease.borrowed) sharing?.releaseBorrowedSlot(lease.slotKey);
    this.#deps.onLeasesChanged?.();
    this.#scheduleSweep();

    const outcome = typeof body.outcome === "string" ? body.outcome.trim().toLowerCase() : "ok";
    const detail = nonEmptyStr(body.detail, 512) ?? "";
    let cooldownApplied = false;

    const cfg = this.#deps.config();
    const sa = this.#deps.sessionAccounts();
    const profile = cfg?.profiles.find((p) => p.id === lease.profileId) ?? null;

    if (outcome === "rate_limited") {
      if (sa) cooldownApplied = sa.markExternalSpent(lease.profileId, lease.model, detail || "rate limit reached");
      if (profile && isBorrowedSubscription(profile) && sharing) {
        void sharing.status(profile, false, detail || "rate limit reached").catch(() => {});
      }
    } else if (outcome === "auth_failed") {
      if (profile && isBorrowedSubscription(profile) && sharing) {
        void sharing.status(profile, true).catch(() => {});
      } else if (this.#deps.recheckProfile) {
        void this.#deps.recheckProfile(lease.profileId).catch(() => {});
      }
    }

    return { status: 200, body: { released: true, cooldown_applied: cooldownApplied } };
  }

  async #fetchCredential(
    profile: Profile,
    runtime: LeaseRuntime,
    rejected?: string,
  ): Promise<{ credential: LeaseCredential; expiresAtMs: number; rawToken: string }> {
    const borrowed = isBorrowedSubscription(profile);
    const sharing = this.#deps.sharing();

    if (runtime === "claude") {
      const got = borrowed
        ? await (sharing ? sharing.lendClaude(profile, rejected) : Promise.reject(new Error("sharing unavailable")))
        : await this.#deps.localClaudeToken(profile, rejected);
      if (typeof got?.token !== "string" || got.token === "") throw new Error("no claude access token");
      return {
        credential: { kind: "claude_oauth", access_token: got.token },
        expiresAtMs: Number(got.expiresAt ?? 0),
        rawToken: got.token,
      };
    }

    // agy: never return refresh_token; single-flight local agyRenew or borrowed share.lend
    const home = resolve(this.#deps.data, profile.home);
    if (borrowed) {
      if (!sharing) throw new Error("sharing unavailable");
      await sharing.lendAgy(profile, rejected !== undefined);
    } else {
      const curText = await readFile(agyToken(home), "utf8").catch(() => "");
      const curExp = curText ? agyExpiryIn(curText) : 0;
      if (rejected !== undefined || curExp - this.#now() < AGY_LEND_MS) {
        await this.#renewAgySingleFlight(profile.id, home);
      }
    }
    const text = await readFile(agyToken(home), "utf8");
    const parsed = JSON.parse(text) as Json;
    const rawTok = typeof parsed?.token?.access_token === "string" ? parsed.token.access_token : "";
    if (rawTok === "") throw new Error("no agy access token");
    const expiresAtMs = agyExpiryIn(text);
    const { token: tokObj, ...rest } = parsed ?? {};
    const stripped = agyLentFile({
      token: tokObj,
      email: typeof parsed?.id_token_email === "string" ? parsed.id_token_email : null,
      auth_method: typeof parsed?.auth_method === "string" ? parsed.auth_method : null,
      stored: rest,
    });
    return {
      credential: { kind: "agy_token_file", token_file_json: stripped },
      expiresAtMs,
      rawToken: rawTok,
    };
  }

  async #renewAgySingleFlight(profileId: string, home: string): Promise<void> {
    const existing = this.#agyRenewInFlight.get(profileId);
    if (existing) return existing;
    const renewFn = this.#deps.localAgyRenew ?? ((h: string) => agyRenew(h));
    const run = withProfileEgress(profileId, () => renewFn(home)).finally(() => {
      if (this.#agyRenewInFlight.get(profileId) === run) this.#agyRenewInFlight.delete(profileId);
    });
    this.#agyRenewInFlight.set(profileId, run);
    return run;
  }
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const done = (v: { ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      resolve(v);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > LEASE_BODY_MOST) {
        chunks.length = 0;
        req.resume();
        done({ ok: false, status: 413, error: "body_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      chunks.length = 0;
      if (raw === "") { done({ ok: true, data: {} }); return; }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          done({ ok: false, status: 400, error: "invalid_json" });
          return;
        }
        done({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        done({ ok: false, status: 400, error: "invalid_json" });
      }
    });
    req.on("aborted", () => done({ ok: false, status: 400, error: "read_failed" }));
    req.on("close", () => {
      if (!req.complete) done({ ok: false, status: 400, error: "read_failed" });
    });
    req.on("error", () => done({ ok: false, status: 400, error: "read_failed" }));
  });
}

function sendJson(res: ServerResponse, r: LeaseHttpResult): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(r.body);
  try {
    res.writeHead(r.status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
      ...(r.headers ?? {}),
    });
    res.end(payload);
  } catch {}
}

const LEASE_ACTION_RE = /^\/v1\/leases\/([A-Za-z0-9_-]{4,128})\/(renew|release)$/;

export function accountLeaseServer(manager: AccountLeaseManager) {
  const server = createServer((req, res) => {
    void (async () => {
      let u: URL;
      try {
        u = new URL(req.url ?? "/", "http://station");
      } catch {
        sendJson(res, { status: 400, body: { error: "invalid_url" } });
        return;
      }
      const method = req.method ?? "GET";

      if (method === "GET" && u.pathname === "/v1/availability") {
        const rawRts = (u.searchParams.get("runtimes") ?? "claude,agy").split(",").map((s) => s.trim()).filter(Boolean);
        const runtimes: LeaseRuntime[] = [];
        for (const r of rawRts) {
          const norm = normalizeLeaseRuntime(r);
          if (norm === null) { sendJson(res, { status: 400, body: { error: "invalid_runtime" } }); return; }
          if (!runtimes.includes(norm)) runtimes.push(norm);
        }
        if (runtimes.length === 0) { sendJson(res, { status: 400, body: { error: "invalid_runtime" } }); return; }
        sendJson(res, manager.availability({
          runtimes,
          model: nonEmptyStr(u.searchParams.get("model")),
          workspace: nonEmptyStr(u.searchParams.get("workspace")),
          garden_origin: nonEmptyStr(u.searchParams.get("garden_origin"), 512),
          tenant_slug: nonEmptyStr(u.searchParams.get("tenant_slug")),
        }));
        return;
      }

      if (method === "POST" && u.pathname === "/v1/leases") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) { sendJson(res, { status: parsed.status, body: { error: parsed.error } }); return; }
        sendJson(res, await manager.acquire(parsed.data));
        return;
      }

      const match = method === "POST" ? LEASE_ACTION_RE.exec(u.pathname) : null;
      if (match) {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) { sendJson(res, { status: parsed.status, body: { error: parsed.error } }); return; }
        const [, id, action] = match;
        const result = action === "renew" ? await manager.renew(id!, parsed.data) : manager.release(id!, parsed.data);
        sendJson(res, result);
        return;
      }

      sendJson(res, { status: 404, body: { error: "not_found" } });
    })().catch((e) => {
      log.warn("account-lease", "request failed", { error: (e as Error).message });
      if (!res.headersSent) sendJson(res, { status: 500, body: { error: "internal_error" } });
    });
  });

  return {
    server,
    close() {
      manager.close();
      server.close();
    },
  };
}

/// The local account-lease Unix socket (`<data>/run/account-lease.sock`, mode 0600), mirroring `StatusLive`.
export const AccountLeaseLive = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!platform.hasUnixSockets) return;
    const { data } = yield* Paths;
    const plane = yield* ControlPlane;
    const side = yield* AgentsSide;
    const time = yield* Effect.acquireRelease(Effect.sync(() => new Fibers("account-lease")), (t) => Effect.promise(() => t.close()));

    let boundHub: unknown = null;
    const syncHubHook = (mgr: AccountLeaseManager) => {
      const hub = side.current?.hub;
      if (hub && hub !== boundHub) {
        boundHub = hub;
        hub.setExternalActive(() => mgr.activeEntries());
      }
    };

    const manager = new AccountLeaseManager({
      data,
      cloud: () => plane.state.state,
      config: () => {
        syncHubHook(manager);
        return side.current?.hub.config() ?? null;
      },
      sessionAccounts: () => {
        syncHubHook(manager);
        return side.current?.hub.accounts ?? null;
      },
      sharing: () => side.current?.sharing ?? null,
      localClaudeToken: (profile, rejected) => {
        const accounts = side.current?.accounts;
        if (!accounts) return Promise.reject(new Error("station starting"));
        return accounts.claudeToken(profile, rejected);
      },
      recheckProfile: (profileId) => {
        const accounts = side.current?.hub.accounts;
        if (!accounts) return Promise.resolve();
        return accounts.recheck(profileId, true, "account_lease_auth_failed");
      },
    }, time);

    const path = accountLeaseSocket(data);
    const own = `${path}.${process.pid}`;
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const s = accountLeaseServer(manager);
        try {
          await mkdir(join(data, "run"), { recursive: true });
          await rm(own, { force: true });
          await new Promise<void>((resolve, reject) => {
            s.server.once("error", reject);
            s.server.listen(own, () => resolve()); // local-listen: a Unix socket in the data directory, this machine's only
          });
          await chmod(own, 0o600);
          await rename(own, path);
          log.info("account-lease", "account lease door on its socket", { path });
        } catch (e) {
          const error = e as NodeJS.ErrnoException;
          log.warn("account-lease", "the account lease socket is not had", { path, error: error.message, ...(error.code ? { code: error.code } : {}) });
          s.close();
          await rm(own, { force: true }).catch(() => {});
        }
        return s;
      }),
      (s) => Effect.sync(() => {
        side.current?.hub.setExternalActive(null);
        s.close();
      }),
    );
  }),
);

import { isAdmin } from "../admin";
import { nowSeconds } from "../auth";
import { parseStripeConfig } from "../stripe";
import type { BillingEnv } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { LIST, fail, type AccountCaps, type PaidPlan } from "./types";

export type BillingStatus =
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "unpaid"
  | "paused";

/** Subscription statuses that grant paid entitlements (`pro` / `team` in effective env). */
export const ACTIVE_BILLING_STATUSES = ["active", "trialing", "past_due"] as const;
const ACTIVE_SQL = "'active', 'trialing', 'past_due'";
/** Non-terminal subscription statuses that block duplicate checkout, account deletion, and leaving `live`. */
export const NON_TERMINAL_SUB_STATUSES = ["active", "trialing", "past_due", "incomplete", "unpaid", "paused"] as const;
const NON_TERMINAL_SQL = "'active', 'trialing', 'past_due', 'incomplete', 'unpaid', 'paused'";
const TERMINAL_BILLING_STATUSES = new Set(["canceled", "incomplete_expired"]);
const EVENT_RETENTION_SEC = 30 * 24 * 60 * 60;
const CREATING_LEASE_SEC = 60;

export interface BillingSubscriptionView {
  env: BillingEnv;
  subscription_id: string;
  plan: PaidPlan | "unknown";
  interval: "month" | "year" | "unknown";
  status: string;
  current_period_end: number | null;
  cancel_at: number | null;
  cancel_at_period_end: boolean;
  ended_at: number | null;
  updated_at: number;
}

export interface PendingCheckoutView {
  sub: string;
  env: BillingEnv;
  plan: PaidPlan;
  interval: "month" | "year";
  price_id: string;
  session_id: string;
  url: string;
  created_at: number;
  expires_at: number;
  state: "creating" | "open";
  idempotency_key: string;
  attempt_id: string;
}

export type ReserveCheckoutResult =
  | { kind: "reserved"; attemptId: string; leaseId: string; idempotencyKey: string }
  | { kind: "open"; pending: PendingCheckoutView };

export interface BillingDeleteContext {
  sub: string;
  userEnv: BillingEnv | null;
  effectiveEnv: BillingEnv | null;
  customers: Array<{ env: BillingEnv; customerId: string }>;
  pending: Array<{ env: BillingEnv; sessionId: string; plan: PaidPlan; interval: "month" | "year"; expiresAt: number; state: "creating" | "open" }>;
}

export interface StripeSyncInput {
  env: BillingEnv;
  eventId: string | null;
  subscriptionId: string;
  customerId: string;
  metadataSub: string | null;
  plan: PaidPlan | null;
  interval: "month" | "year" | null;
  status: string;
  currentPeriodEnd: number | null;
  cancelAt: number | null;
  cancelAtPeriodEnd: boolean;
  endedAt: number | null;
  expectedVersion?: number;
  requireDeletingToken?: string;
}

export interface StripeSyncResult {
  ok: true;
  duplicate?: true;
  ignored?: true;
  conflict?: true;
  reason?: string;
  sub?: string;
  sync_version?: number;
}

export function isBillingEnv(value: unknown): value is BillingEnv {
  return value === "test" || value === "live";
}

export function isPaidPlan(value: unknown): value is PaidPlan {
  return value === "pro" || value === "team";
}

export function isActiveBillingStatus(status: string): boolean {
  return (ACTIVE_BILLING_STATUSES as readonly string[]).includes(status);
}

export function isNonTerminalBillingStatus(status: string): boolean {
  return (NON_TERMINAL_SUB_STATUSES as readonly string[]).includes(status);
}

/** Configured default Stripe environment (`"live"`, `"test"`, or `null` when `"off"`). Falls back to `"live"` when `STRIPE_CONFIG` is unset/invalid. */
export function defaultBillingEnv(env: Pick<import("../env").Env, "STRIPE_CONFIG">): BillingEnv | null {
  const cfg = parseStripeConfig(env);
  if (!cfg) return "live";
  return cfg.default_env === "off" ? null : cfg.default_env;
}

/** Directory storage and entitlement logic for Stripe billing. */
export class DirectoryBilling {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /** Effective billing environment for `sub` (`users.billing_env ?? default_env`, or `null` when `"off"`). */
  effectiveEnv(sub: string): BillingEnv | null {
    return this.userBillingEnv(sub) ?? defaultBillingEnv(this.#db.env);
  }

  /**
   * Highest active paid plan (`team` > `pro`) held by `sub` in `env` (defaults to the user's effective env).
   * Strict env isolation: a `test` subscription never grants paid caps once the user switches back to `live` or `off`.
   */
  activePaidPlan(sub: string, env?: BillingEnv): PaidPlan | null {
    const target = env ?? this.effectiveEnv(sub);
    if (!target) return null;
    const row = this.#db.one(
      `SELECT plan FROM billing_subscriptions
       WHERE sub = ? AND env = ? AND plan IN ('pro', 'team') AND status IN (${ACTIVE_SQL})
       ORDER BY (CASE WHEN plan = 'team' THEN 0 ELSE 1 END)
       LIMIT 1`,
      sub,
      target,
    );
    return row && isPaidPlan(row.plan) ? row.plan : null;
  }

  /**
   * Whether `sub` holds an active paid entitlement (`pro` or `team`) in `env` (defaults to the user's effective env).
   * Strict env isolation: a `test` subscription never grants paid caps once the user switches back to `live` or `off`.
   */
  hasActiveSubscription(sub: string, env?: BillingEnv): boolean {
    return this.activePaidPlan(sub, env) !== null;
  }

  /**
   * Whether `sub` has a non-terminal billing commitment that must block account deletion, leaving `live`, or duplicate checkout.
   * Covers `active`, `trialing`, `past_due`, `incomplete`, `unpaid`, and `paused`, and includes `plan = 'unknown'`
   * so active/unresolved charges never become orphaned.
   * When `env` is omitted, checks `(bs.env = 'live' OR bs.env = effectiveEnv)`.
   */
  hasBlockingSubscription(sub: string, env?: BillingEnv): boolean {
    if (env) {
      return Boolean(
        this.#db.one(
          `SELECT 1 AS x FROM billing_subscriptions
           WHERE sub = ? AND env = ? AND status IN (${NON_TERMINAL_SQL})
           LIMIT 1`,
          sub,
          env,
        ),
      );
    }
    const target = this.effectiveEnv(sub);
    if (!target) {
      return Boolean(
        this.#db.one(
          `SELECT 1 AS x FROM billing_subscriptions
           WHERE sub = ? AND env = 'live' AND status IN (${NON_TERMINAL_SQL})
           LIMIT 1`,
          sub,
        ),
      );
    }
    return Boolean(
      this.#db.one(
        `SELECT 1 AS x FROM billing_subscriptions
         WHERE sub = ? AND (env = 'live' OR env = ?) AND status IN (${NON_TERMINAL_SQL})
         LIMIT 1`,
        sub,
        target,
      ),
    );
  }

  /** Whether `sub` has any non-terminal subscription in either `live` or `test`, ignoring effective env. */
  hasBlockingSubscriptionAnyEnv(sub: string): boolean {
    return Boolean(
      this.#db.one(
        `SELECT 1 AS x FROM billing_subscriptions
         WHERE sub = ? AND env IN ('live', 'test') AND status IN (${NON_TERMINAL_SQL})
         LIMIT 1`,
        sub,
      ),
    );
  }

  /**
   * Batch-returns highest active paid plan (`team` > `pro`) for subs (of `subs`, or all when null)
   * in their own effective env (`COALESCE(users.billing_env, default_env)`). Single query (no N+1).
   */
  activePaidPlans(subs: readonly string[] | null = null): Map<string, PaidPlan> {
    if (subs !== null && subs.length === 0) return new Map();
    const defEnv = defaultBillingEnv(this.#db.env);
    const rows =
      subs === null
        ? this.#db.rows(
            `SELECT bs.sub, MAX(CASE WHEN bs.plan = 'team' THEN 2 ELSE 1 END) AS tier
             FROM billing_subscriptions bs
             JOIN users u ON u.sub = bs.sub
             WHERE bs.plan IN ('pro', 'team')
               AND bs.status IN (${ACTIVE_SQL})
               AND bs.env = COALESCE(u.billing_env, ?)
             GROUP BY bs.sub`,
            defEnv,
          )
        : this.#db.rows(
            `SELECT bs.sub, MAX(CASE WHEN bs.plan = 'team' THEN 2 ELSE 1 END) AS tier
             FROM billing_subscriptions bs
             JOIN users u ON u.sub = bs.sub
             WHERE bs.plan IN ('pro', 'team')
               AND bs.status IN (${ACTIVE_SQL})
               AND bs.env = COALESCE(u.billing_env, ?)
               AND bs.sub IN (SELECT value FROM json_each(?))
             GROUP BY bs.sub`,
            defEnv,
            JSON.stringify(subs),
          );
    return new Map(rows.map((r) => [r.sub as string, (r.tier as number) === 2 ? "team" : "pro"]));
  }

  /**
   * Batch-returns subs (of `subs`, or all when null) holding an active paid subscription
   * in their own effective env (`COALESCE(users.billing_env, default_env)`). Single query (no N+1).
   */
  activeSubscriptionSubs(subs: readonly string[] | null = null): Set<string> {
    return new Set(this.activePaidPlans(subs).keys());
  }

  /** Explicit operator billing environment override for a user (`test`, `live`, or `null`). */
  userBillingEnv(sub: string): BillingEnv | null {
    const row = this.#db.one("SELECT billing_env FROM users WHERE sub = ?", sub);
    return row && isBillingEnv(row.billing_env) ? row.billing_env : null;
  }

  /** Whether `sub` currently holds any unexpired pending checkout (`state = 'creating'` or `'open'`). */
  hasUnexpiredPendingCheckout(sub: string, env?: BillingEnv): boolean {
    const now = nowSeconds();
    this.#pruneExpiredPendingTx(now);
    if (env) {
      return Boolean(
        this.#db.one(
          `SELECT 1 AS x FROM billing_pending_checkouts
           WHERE sub = ? AND env = ? AND expires_at > ?
           LIMIT 1`,
          sub,
          env,
          now,
        ),
      );
    }
    const target = this.effectiveEnv(sub);
    if (!target) {
      return Boolean(
        this.#db.one(
          `SELECT 1 AS x FROM billing_pending_checkouts
           WHERE sub = ? AND env = 'live' AND expires_at > ?
           LIMIT 1`,
          sub,
          now,
        ),
      );
    }
    return Boolean(
      this.#db.one(
        `SELECT 1 AS x FROM billing_pending_checkouts
         WHERE sub = ? AND (env = 'live' OR env = ?) AND expires_at > ?
         LIMIT 1`,
        sub,
        target,
        now,
      ),
    );
  }

  /** Whether `sub` has any unexpired pending checkout in either `live` or `test`, ignoring effective env. When `readOnly` is true, never mutates storage (no pruning). */
  hasUnexpiredPendingCheckoutAnyEnv(sub: string, readOnly = false): boolean {
    const now = nowSeconds();
    if (!readOnly) this.#pruneExpiredPendingTx(now);
    return Boolean(
      this.#db.one(
        `SELECT 1 AS x FROM billing_pending_checkouts
         WHERE sub = ? AND env IN ('live', 'test') AND expires_at > ?
         LIMIT 1`,
        sub,
        now,
      ),
    );
  }

  #pruneExpiredPendingTx(now: number): void {
    this.#db.run("DELETE FROM billing_pending_checkouts WHERE expires_at <= ?", now);
  }

  #pendingRowView(row: Record<string, unknown>): PendingCheckoutView {
    return {
      sub: row.sub as string,
      env: row.env as BillingEnv,
      plan: row.plan === "team" ? "team" : "pro",
      interval: row.interval === "year" ? "year" : "month",
      price_id: typeof row.price_id === "string" ? row.price_id : "",
      session_id: row.session_id as string,
      url: row.url as string,
      created_at: row.created_at as number,
      expires_at: row.expires_at as number,
      state: row.state === "creating" ? "creating" : "open",
      idempotency_key: typeof row.idempotency_key === "string" ? row.idempotency_key : "",
      attempt_id: typeof row.attempt_id === "string" ? row.attempt_id : "",
    };
  }

  /** Current optimistic concurrency version for `(env, subscriptionId)` (`0` when absent). */
  subscriptionVersion(env: BillingEnv, subscriptionId: string): number {
    const row = this.#db.one(
      "SELECT sync_version FROM billing_subscriptions WHERE env = ? AND subscription_id = ?",
      env,
      subscriptionId,
    );
    return row && typeof row.sync_version === "number" ? row.sync_version : 0;
  }

  /** Operator override for a user's billing environment (`POST /v1/admin/users/:sub/billing-env`). */
  setUserBillingEnv(sub: string, env: unknown): { sub: string; billing_env: BillingEnv | null } {
    if (env !== null && !isBillingEnv(env)) return fail(400, "invalid_billing_env");
    const billingEnv: BillingEnv | null = env === null ? null : (env as BillingEnv);
    const user = this.#db.one("SELECT deleting_at FROM users WHERE sub = ?", sub);
    if (!user) return fail(404, "user_not_found");
    if (user.deleting_at !== null && user.deleting_at !== undefined) return fail(409, "account_deleting");
    const nextEnv = billingEnv ?? defaultBillingEnv(this.#db.env);
    if (nextEnv !== "live" && (this.hasBlockingSubscription(sub, "live") || this.hasUnexpiredPendingCheckout(sub, "live"))) {
      return fail(409, "active_subscription");
    }
    this.#db.run("UPDATE users SET billing_env = ? WHERE sub = ?", billingEnv, sub);
    this.#host.adminChanged("users", "workspaces");
    return { sub, billing_env: billingEnv };
  }

  userInfo(sub: string): { email: string; name: string } | null {
    const row = this.#db.one("SELECT email, name FROM users WHERE sub = ?", sub);
    return row ? { email: String(row.email ?? ""), name: String(row.name ?? "") } : null;
  }

  customer(sub: string, env: BillingEnv): string | null {
    const row = this.#db.one("SELECT customer_id FROM billing_customers WHERE sub = ? AND env = ?", sub, env);
    return typeof row?.customer_id === "string" ? row.customer_id : null;
  }

  /** Stores `(sub, env) -> customer_id` idempotently; returns the bound customer id (never overwrites another owner). */
  setCustomer(sub: string, env: BillingEnv, customerId: string): string {
    const now = nowSeconds();
    return this.#db.ctx.storage.transactionSync(() => {
      if (!this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", sub)) return fail(404, "user_not_found");
      const existing = this.#db.one("SELECT customer_id FROM billing_customers WHERE sub = ? AND env = ?", sub, env);
      if (typeof existing?.customer_id === "string") return existing.customer_id;
      const owner = this.#db.one("SELECT sub FROM billing_customers WHERE env = ? AND customer_id = ?", env, customerId);
      if (owner && owner.sub !== sub) fail(409, "billing_customer_conflict");
      this.#db.run(
        "INSERT INTO billing_customers (sub, env, customer_id, created_at) VALUES (?, ?, ?, ?)",
        sub,
        env,
        customerId,
        now,
      );
      return customerId;
    });
  }

  /** Non-expired pending checkout session for `(sub, env)`, or `null` (prunes expired rows). */
  pendingCheckout(sub: string, env: BillingEnv): PendingCheckoutView | null {
    const now = nowSeconds();
    return this.#db.ctx.storage.transactionSync(() => {
      if (!this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", sub)) return fail(404, "user_not_found");
      this.#pruneExpiredPendingTx(now);
      const row = this.#db.one(
        `SELECT sub, env, plan, interval, price_id, session_id, url, created_at, expires_at, state, idempotency_key, attempt_id
         FROM billing_pending_checkouts
         WHERE sub = ? AND env = ? AND expires_at > ?`,
        sub,
        env,
        now,
      );
      return row ? this.#pendingRowView(row) : null;
    });
  }

  /**
   * Atomically reserves a `'creating'` checkout lease for `(sub, env)`, preventing concurrent duplicate
   * Stripe Checkout sessions and racing account deletions. Returns an existing `'open'` session when present
   * (unless `replaceSessionId` matches it, in which case it is atomically replaced with a new reservation).
   */
  reserveCheckout(
    sub: string,
    env: BillingEnv,
    plan: PaidPlan,
    interval: "month" | "year",
    priceId: string,
    opts?: { replaceSessionId?: string; idempotencyKey?: string; attemptId?: string; expectedAttemptId?: string },
  ): ReserveCheckoutResult {
    const now = nowSeconds();
    return this.#db.ctx.storage.transactionSync((): ReserveCheckoutResult => {
      const user = this.#db.one("SELECT deleting_at FROM users WHERE sub = ?", sub);
      if (!user) return fail(404, "user_not_found");
      if (user.deleting_at !== null && user.deleting_at !== undefined) return fail(409, "account_deleting");
      if (this.effectiveEnv(sub) !== env) return fail(409, "billing_env_changed");
      this.#pruneExpiredPendingTx(now);
      const hasHardBlock = Boolean(
        this.#db.one(
          `SELECT 1 AS x FROM billing_subscriptions
           WHERE sub = ? AND env = ? AND status IN ('active', 'trialing', 'past_due', 'unpaid', 'paused')
           LIMIT 1`,
          sub,
          env,
        ),
      );
      if (hasHardBlock) return fail(409, "already_subscribed");
      const existing = this.#db.one(
        `SELECT sub, env, plan, interval, price_id, session_id, url, created_at, expires_at, state, idempotency_key, attempt_id
         FROM billing_pending_checkouts
         WHERE sub = ? AND env = ? AND expires_at > ?`,
        sub,
        env,
        now,
      );
      if (opts?.expectedAttemptId !== undefined) {
        if (!existing || existing.state !== "open" || existing.attempt_id !== opts.expectedAttemptId) {
          return fail(409, "billing_env_changed");
        }
      }
      if (existing) {
        if (existing.state === "creating") return fail(409, "checkout_in_progress");
        if (!opts?.replaceSessionId || existing.session_id !== opts.replaceSessionId) {
          return { kind: "open", pending: this.#pendingRowView(existing) };
        }
        this.#db.run("DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ? AND session_id = ?", sub, env, opts.replaceSessionId);
      } else if (this.hasBlockingSubscription(sub, env)) {
        return fail(409, "already_subscribed");
      }
      const attemptId = opts?.attemptId ?? crypto.randomUUID();
      const leaseId = crypto.randomUUID();
      const idempotencyKey = opts?.idempotencyKey ?? `checkout:${env}:${sub}:${plan}:${interval}:${attemptId}`;
      this.#db.run(
        `INSERT INTO billing_pending_checkouts
          (sub, env, plan, interval, price_id, session_id, url, created_at, expires_at, state, idempotency_key, attempt_id, lease_id)
         VALUES (?, ?, ?, ?, ?, '', '', ?, ?, 'creating', ?, ?, ?)`,
        sub,
        env,
        plan,
        interval,
        priceId,
        now,
        now + CREATING_LEASE_SEC,
        idempotencyKey,
        attemptId,
        leaseId,
      );
      return { kind: "reserved", attemptId, leaseId, idempotencyKey };
    });
  }

  /** Transitions a matching `'creating'` reservation to `'open'` with the created Stripe Checkout session. */
  finalizePendingCheckout(
    sub: string,
    env: BillingEnv,
    pending: { attemptId: string; leaseId?: string; plan: PaidPlan; interval: "month" | "year"; priceId: string; sessionId: string; url: string; expiresAt: number },
  ): boolean {
    const now = nowSeconds();
    const matchClause = pending.leaseId !== undefined ? "lease_id = ?" : "lease_id = '' AND attempt_id = ?";
    const matchVal = pending.leaseId ?? pending.attemptId;
    return this.#db.ctx.storage.transactionSync(() => {
      if (!this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", sub)) return fail(404, "user_not_found");
      this.#pruneExpiredPendingTx(now);
      const current = this.#db.one(
        `SELECT 1 AS x FROM billing_pending_checkouts
         WHERE sub = ? AND env = ? AND state = 'creating' AND ${matchClause}`,
        sub,
        env,
        matchVal,
      );
      if (!current) return false;
      this.#db.run(
        `UPDATE billing_pending_checkouts
         SET plan = ?, interval = ?, price_id = ?, session_id = ?, url = ?, created_at = ?, expires_at = ?, state = 'open'
         WHERE sub = ? AND env = ? AND state = 'creating' AND ${matchClause}`,
        pending.plan,
        pending.interval,
        pending.priceId,
        pending.sessionId,
        pending.url,
        now,
        pending.expiresAt,
        sub,
        env,
        matchVal,
      );
      return true;
    });
  }

  /** Releases a `'creating'` reservation if Stripe Checkout session creation failed or was aborted (matches `lease_id`). */
  releasePendingCheckout(sub: string, env: BillingEnv, leaseId: string): void {
    this.#db.run(
      "DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ? AND state = 'creating' AND (lease_id = ? OR (lease_id = '' AND attempt_id = ?))",
      sub,
      env,
      leaseId,
      leaseId,
    );
  }

  /** Clears a pending checkout only if it matches `sessionId` (never deletes a newer concurrent session). When `requireDeletingToken` is given, verifies the caller still holds `users.deleting_token` in the same transaction. */
  clearPendingCheckoutBySession(sub: string, env: BillingEnv, sessionId: string, requireDeletingToken?: string): void {
    if (requireDeletingToken !== undefined) {
      this.#db.ctx.storage.transactionSync(() => {
        const user = this.#db.one("SELECT deleting_token FROM users WHERE sub = ?", sub);
        if (!user || user.deleting_token !== requireDeletingToken) fail(409, "account_deleting");
        this.#db.run(
          "DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ? AND session_id = ?",
          sub,
          env,
          sessionId,
        );
      });
      return;
    }
    this.#db.run(
      "DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ? AND session_id = ?",
      sub,
      env,
      sessionId,
    );
  }

  /** Clears a pending checkout for `(sub, env)` (optionally matching `sessionId`). */
  clearPendingCheckout(sub: string, env: BillingEnv, sessionId?: string): void {
    if (sessionId) {
      this.clearPendingCheckoutBySession(sub, env, sessionId);
      return;
    }
    this.#db.run("DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ?", sub, env);
  }

  /** Customers and non-expired pending checkouts relevant to deletion protection (`live` + `test` by default; `live` + effective env when `includeAllEnvs` is false). When `readOnly` is true, never mutates storage (no pruning). */
  deleteContext(sub: string, includeAllEnvs = true, readOnly = false): BillingDeleteContext {
    const userEnv = this.userBillingEnv(sub);
    const eff = userEnv ?? defaultBillingEnv(this.#db.env);
    const envs: BillingEnv[] = includeAllEnvs
      ? ["live", "test"]
      : eff === null || eff === "live"
        ? ["live"]
        : ["live", eff];
    const envJson = JSON.stringify(envs);
    const now = nowSeconds();
    if (!readOnly) this.#pruneExpiredPendingTx(now);
    const customers = this.#db
      .rows(
        `SELECT env, customer_id FROM billing_customers
         WHERE sub = ? AND env IN (SELECT value FROM json_each(?))`,
        sub,
        envJson,
      )
      .map((r) => ({ env: r.env as BillingEnv, customerId: r.customer_id as string }));
    const pending = this.#db
      .rows(
        `SELECT env, session_id, plan, interval, expires_at, state FROM billing_pending_checkouts
         WHERE sub = ? AND expires_at > ? AND env IN (SELECT value FROM json_each(?))`,
        sub,
        now,
        envJson,
      )
      .map((r) => ({
        env: r.env as BillingEnv,
        sessionId: r.session_id as string,
        plan: (r.plan === "team" ? "team" : "pro") as PaidPlan,
        interval: (r.interval === "year" ? "year" : "month") as "month" | "year",
        expiresAt: r.expires_at as number,
        state: (r.state === "creating" ? "creating" : "open") as "creating" | "open",
      }));
    return { sub, userEnv, effectiveEnv: eff, customers, pending };
  }

  /** Resolves all matching `users.sub` rows for an AFK ID deletion check and returns their strictly read-only billing contexts. */
  afkDeleteTargets(externalOrDirectSub: string): BillingDeleteContext[] {
    const rows = this.#db.rows(
      `SELECT sub FROM users WHERE sub = ?
       UNION
       SELECT user_sub AS sub FROM federated_identities WHERE external_sub = ?`,
      externalOrDirectSub,
      externalOrDirectSub,
    );
    return rows.map((r) => this.deleteContext(r.sub as string, false, true));
  }

  /** Subscription, customer presence, and effective caps for `GET /v1/billing/status`. */
  statusData(sub: string, email: string, env: BillingEnv | null): {
    caps: AccountCaps;
    userEnv: BillingEnv | null;
    hasCustomer: boolean;
    activeInEnv: boolean;
    hasAnyNonTerminal: boolean;
    hasAnyNonTerminalSubscription: boolean;
    subscription: BillingSubscriptionView | null;
    pendingCheckout: { attempt_id: string; plan: PaidPlan; interval: "month" | "year"; expires_at: number } | null;
  } {
    const admin = isAdmin(this.#db.env, email, sub);
    const caps = this.#host.accountCaps(sub, admin);
    const userEnv = this.userBillingEnv(sub);
    const target = env ?? userEnv ?? defaultBillingEnv(this.#db.env);
    const hasCustomer = env ? this.customer(sub, env) !== null : false;
    const activeInEnv = env ? this.hasBlockingSubscription(sub, env) : false;
    const hasAnyNonTerminalSubscription = this.hasBlockingSubscriptionAnyEnv(sub);
    const hasAnyNonTerminal = hasAnyNonTerminalSubscription || this.hasUnexpiredPendingCheckoutAnyEnv(sub, true);
    const now = nowSeconds();
    const pendingRow = env
      ? this.#db.one(
          `SELECT attempt_id, plan, interval, expires_at FROM billing_pending_checkouts
           WHERE sub = ? AND env = ? AND state = 'open' AND expires_at > ?
           LIMIT 1`,
          sub,
          env,
          now,
        )
      : null;
    const pendingCheckout = pendingRow
      ? {
          attempt_id: pendingRow.attempt_id as string,
          plan: (pendingRow.plan === "team" ? "team" : "pro") as PaidPlan,
          interval: (pendingRow.interval === "year" ? "year" : "month") as "month" | "year",
          expires_at: pendingRow.expires_at as number,
        }
      : null;
    const row = target
      ? this.#db.one(
          `SELECT env, subscription_id, plan, interval, status, current_period_end, cancel_at, cancel_at_period_end, ended_at, updated_at
           FROM billing_subscriptions
           WHERE sub = ? AND env = ?
           ORDER BY
             (CASE WHEN status IN (${NON_TERMINAL_SQL}) THEN 0 ELSE 1 END),
             (CASE WHEN status IN (${ACTIVE_SQL}) AND plan = 'team' THEN 0 WHEN status IN (${ACTIVE_SQL}) AND plan = 'pro' THEN 1 ELSE 2 END),
             updated_at DESC
           LIMIT 1`,
          sub,
          target,
        )
      : null;
    const subscription: BillingSubscriptionView | null = row
      ? {
          env: row.env as BillingEnv,
          subscription_id: row.subscription_id as string,
          plan: isPaidPlan(row.plan) ? row.plan : "unknown",
          interval: row.interval === "year" ? "year" : row.interval === "month" ? "month" : "unknown",
          status: row.status as string,
          current_period_end: typeof row.current_period_end === "number" ? row.current_period_end : null,
          cancel_at: typeof row.cancel_at === "number" ? row.cancel_at : null,
          cancel_at_period_end: Boolean(row.cancel_at_period_end),
          ended_at: typeof row.ended_at === "number" ? row.ended_at : null,
          updated_at: row.updated_at as number,
        }
      : null;
    return { caps, userEnv, hasCustomer, activeInEnv, hasAnyNonTerminal, hasAnyNonTerminalSubscription, subscription, pendingCheckout };
  }

  /**
   * Atomically records webhook event idempotency (when applied or permanently ignored), resolves owning `sub`
   * (fail-closed), prevents terminal state regressions, stores unknown prices as `plan = 'unknown'`
   * (revoking Pro while preserving real active billing status), prunes events older than 30 days,
   * and notifies the user's connected devices (`LIST`).
   */
  applyStripeSync(input: StripeSyncInput): StripeSyncResult {
    const now = nowSeconds();
    const outcome = this.#db.ctx.storage.transactionSync((): StripeSyncResult => {
      if (input.requireDeletingToken !== undefined) {
        const ownerRow = this.#db.one(
          "SELECT sub FROM billing_customers WHERE env = ? AND customer_id = ?",
          input.env,
          input.customerId,
        );
        const guardSub = typeof ownerRow?.sub === "string" ? ownerRow.sub : input.metadataSub ?? null;
        if (!guardSub) return fail(409, "account_deleting");
        const userRow = this.#db.one("SELECT deleting_token FROM users WHERE sub = ?", guardSub);
        if (!userRow || userRow.deleting_token !== input.requireDeletingToken) {
          return fail(409, "account_deleting");
        }
      }
      this.#pruneExpiredPendingTx(now);
      if (input.eventId !== null) {
        const seen = this.#db.one(
          "SELECT 1 AS x FROM billing_stripe_events WHERE env = ? AND event_id = ?",
          input.env,
          input.eventId,
        );
        if (seen) return { ok: true, duplicate: true };
      }

      const recordEvent = () => {
        if (input.eventId !== null) {
          this.#db.run(
            "INSERT OR IGNORE INTO billing_stripe_events (env, event_id, received_at) VALUES (?, ?, ?)",
            input.env,
            input.eventId,
            now,
          );
          this.#db.run("DELETE FROM billing_stripe_events WHERE received_at < ?", now - EVENT_RETENTION_SEC);
        }
      };

      // Resolve owning user via billing_customers(env, customer_id), or fall back to verified metadata.monoid_sub
      // only when that user exists and neither the user nor the customer is already bound to another party.
      let sub: string | null = null;
      const byCustomer = this.#db.one(
        "SELECT sub FROM billing_customers WHERE env = ? AND customer_id = ?",
        input.env,
        input.customerId,
      );
      if (typeof byCustomer?.sub === "string") {
        sub = byCustomer.sub;
      } else if (input.metadataSub && this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", input.metadataSub)) {
        const userBound = this.#db.one(
          "SELECT customer_id FROM billing_customers WHERE sub = ? AND env = ?",
          input.metadataSub,
          input.env,
        );
        if (!userBound) {
          this.#db.run(
            "INSERT INTO billing_customers (sub, env, customer_id, created_at) VALUES (?, ?, ?, ?)",
            input.metadataSub,
            input.env,
            input.customerId,
            now,
          );
          sub = input.metadataSub;
        }
      }

      if (!sub) {
        // Do not burn event_id so redelivery can succeed after customer mapping is repaired.
        console.warn("stripe: customer_unmapped", { env: input.env, eventId: input.eventId, subscriptionId: input.subscriptionId });
        return { ok: true, ignored: true, reason: "customer_unmapped" };
      }

      const existing = this.#db.one(
        "SELECT sub, plan, interval, status, ended_at, sync_version FROM billing_subscriptions WHERE env = ? AND subscription_id = ?",
        input.env,
        input.subscriptionId,
      );
      if (existing && existing.sub !== sub) {
        // Do not burn event_id so redelivery can succeed after ownership conflict is resolved.
        console.warn("stripe: subscription_owner_mismatch", { env: input.env, eventId: input.eventId, subscriptionId: input.subscriptionId });
        return { ok: true, ignored: true, reason: "subscription_owner_mismatch" };
      }

      const currentVersion = existing && typeof existing.sync_version === "number" ? existing.sync_version : 0;
      if (input.expectedVersion !== undefined && currentVersion !== input.expectedVersion) {
        // Do not overwrite newer state or burn event_id; caller re-reads Stripe and retries.
        return { ok: true, conflict: true, sync_version: currentVersion };
      }

      // Stripe terminal states (canceled, incomplete_expired) are irreversible; ignore stale non-terminal overwrites.
      if (
        existing &&
        TERMINAL_BILLING_STATUSES.has(String(existing.status)) &&
        !TERMINAL_BILLING_STATUSES.has(input.status)
      ) {
        recordEvent();
        return { ok: true, ignored: true, reason: "terminal_state", sync_version: currentVersion };
      }

      const isNonTerminal = isNonTerminalBillingStatus(input.status);
      const isKnownPrice = input.plan !== null && input.interval !== null;
      if (!isKnownPrice && !existing && !isNonTerminal) {
        recordEvent();
        return { ok: true, ignored: true, reason: "unknown_price", sync_version: currentVersion };
      }

      const storedPlan = isKnownPrice ? input.plan! : "unknown";
      const storedInterval = isKnownPrice
        ? input.interval!
        : existing && (existing.interval === "month" || existing.interval === "year")
          ? existing.interval
          : "unknown";
      const endedAt =
        input.endedAt ??
        (isNonTerminal
          ? null
          : existing && typeof existing.ended_at === "number"
            ? existing.ended_at
            : now);
      const nextVersion = currentVersion + 1;

      this.#db.run(
        `INSERT INTO billing_subscriptions
          (env, subscription_id, sub, customer_id, plan, interval, status, current_period_end, cancel_at, cancel_at_period_end, ended_at, updated_at, sync_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (env, subscription_id) DO UPDATE SET
           customer_id = excluded.customer_id,
           plan = excluded.plan,
           interval = excluded.interval,
           status = excluded.status,
           current_period_end = excluded.current_period_end,
           cancel_at = excluded.cancel_at,
           cancel_at_period_end = excluded.cancel_at_period_end,
           ended_at = excluded.ended_at,
           updated_at = excluded.updated_at,
           sync_version = excluded.sync_version`,
        input.env,
        input.subscriptionId,
        sub,
        input.customerId,
        storedPlan,
        storedInterval,
        input.status,
        input.currentPeriodEnd,
        input.cancelAt,
        input.cancelAtPeriodEnd ? 1 : 0,
        endedAt,
        now,
        nextVersion,
      );
      if (isActiveBillingStatus(input.status)) {
        this.#db.run("DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ?", sub, input.env);
      }
      recordEvent();
      return { ok: true, sub, sync_version: nextVersion };
    });

    if (outcome.sub) {
      this.#host.tell([outcome.sub], LIST);
      this.#host.adminChanged("users", "workspaces");
    }
    return outcome;
  }

  /** Removes a user's billing rows inside the `deleteAccount` transaction (only after active check passes). */
  deleteUserBillingTx(sub: string): void {
    this.#db.run("DELETE FROM billing_pending_checkouts WHERE sub = ?", sub);
    this.#db.run("DELETE FROM billing_subscriptions WHERE sub = ?", sub);
    this.#db.run("DELETE FROM billing_customers WHERE sub = ?", sub);
  }

  /**
   * AFK ID pre-delete hook (`POST /v1/internal/afk/can-delete`):
   * blocks deletion for any non-terminal subscription (`active`, `trialing`, `past_due`, `incomplete`, `unpaid`, `paused`)
   * in `live` or the user's effective env (regardless of `plan`, covering both `pro` and `unknown`).
   * Resolves both direct `users.sub` and `federated_identities.external_sub`.
   */
  afkCanDelete(externalOrDirectSub: string): boolean {
    const defEnv = defaultBillingEnv(this.#db.env);
    const now = nowSeconds();
    const row = this.#db.one(
      `SELECT 1 AS x
       FROM billing_subscriptions bs
       JOIN users u ON u.sub = bs.sub
       WHERE bs.status IN (${NON_TERMINAL_SQL})
         AND (bs.env = 'live' OR bs.env = COALESCE(u.billing_env, ?))
         AND u.sub IN (
           SELECT sub FROM users WHERE sub = ?
           UNION
           SELECT user_sub AS sub FROM federated_identities WHERE external_sub = ?
         )
       LIMIT 1`,
      defEnv,
      externalOrDirectSub,
      externalOrDirectSub,
    );
    if (row) return false;
    const pending = this.#db.one(
      `SELECT 1 AS x
       FROM billing_pending_checkouts pc
       JOIN users u ON u.sub = pc.sub
       WHERE pc.expires_at > ?
         AND (pc.env = 'live' OR pc.env = COALESCE(u.billing_env, ?))
         AND u.sub IN (
           SELECT sub FROM users WHERE sub = ?
           UNION
           SELECT user_sub AS sub FROM federated_identities WHERE external_sub = ?
         )
       LIMIT 1`,
      now,
      defEnv,
      externalOrDirectSub,
      externalOrDirectSub,
    );
    return !pending;
  }
}

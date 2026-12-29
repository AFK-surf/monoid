import { isAdmin } from "../admin";
import { nowSeconds } from "../auth";
import { parseStripeConfig } from "../stripe";
import type { BillingEnv } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { LIST, fail, type AccountCaps } from "./types";

export type BillingStatus =
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "unpaid"
  | "paused";

/** Subscription statuses that grant Pro entitlements (when plan='pro' in effective env) and block account deletion. */
export const ACTIVE_BILLING_STATUSES = ["active", "trialing", "past_due"] as const;
const ACTIVE_SQL = "'active', 'trialing', 'past_due'";
const TERMINAL_BILLING_STATUSES = new Set(["canceled", "incomplete_expired"]);
const EVENT_RETENTION_SEC = 30 * 24 * 60 * 60;

export interface BillingSubscriptionView {
  env: BillingEnv;
  subscription_id: string;
  plan: "pro" | "unknown";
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
  interval: "month" | "year";
  session_id: string;
  url: string;
  created_at: number;
  expires_at: number;
}

export interface BillingDeleteContext {
  sub: string;
  userEnv: BillingEnv | null;
  effectiveEnv: BillingEnv;
  customers: Array<{ env: BillingEnv; customerId: string }>;
  pending: Array<{ env: BillingEnv; sessionId: string; interval: "month" | "year"; expiresAt: number }>;
}

export interface StripeSyncInput {
  env: BillingEnv;
  eventId: string | null;
  subscriptionId: string;
  customerId: string;
  metadataSub: string | null;
  plan: "pro" | null;
  interval: "month" | "year" | null;
  status: string;
  currentPeriodEnd: number | null;
  cancelAt: number | null;
  cancelAtPeriodEnd: boolean;
  endedAt: number | null;
}

export interface StripeSyncResult {
  ok: true;
  duplicate?: true;
  ignored?: true;
  reason?: string;
  sub?: string;
}

export function isBillingEnv(value: unknown): value is BillingEnv {
  return value === "test" || value === "live";
}

export function isActiveBillingStatus(status: string): boolean {
  return (ACTIVE_BILLING_STATUSES as readonly string[]).includes(status);
}

/** Configured default Stripe environment, falling back to `"live"` when `STRIPE_CONFIG` is unset. */
export function defaultBillingEnv(env: Pick<import("../env").Env, "STRIPE_CONFIG">): BillingEnv {
  return parseStripeConfig(env)?.default_env ?? "live";
}

/** Directory storage and entitlement logic for Stripe billing. */
export class DirectoryBilling {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /** Effective billing environment for `sub` (`users.billing_env ?? default_env`). */
  effectiveEnv(sub: string): BillingEnv {
    return this.userBillingEnv(sub) ?? defaultBillingEnv(this.#db.env);
  }

  /**
   * Whether `sub` holds an active **Pro** entitlement in `env` (defaults to the user's effective env).
   * Strict env isolation: a `test` subscription never grants Pro once the user switches back to `live`.
   */
  hasActiveSubscription(sub: string, env?: BillingEnv): boolean {
    const target = env ?? this.effectiveEnv(sub);
    return Boolean(
      this.#db.one(
        `SELECT 1 AS x FROM billing_subscriptions
         WHERE sub = ? AND env = ? AND plan = 'pro' AND status IN (${ACTIVE_SQL})
         LIMIT 1`,
        sub,
        target,
      ),
    );
  }

  /**
   * Whether `sub` has an active billing commitment that must block account deletion or duplicate checkout.
   * Includes `plan = 'unknown'` so active charges never become orphaned.
   * When `env` is omitted, checks `(bs.env = 'live' OR bs.env = effectiveEnv)`.
   */
  hasBlockingSubscription(sub: string, env?: BillingEnv): boolean {
    if (env) {
      return Boolean(
        this.#db.one(
          `SELECT 1 AS x FROM billing_subscriptions
           WHERE sub = ? AND env = ? AND status IN (${ACTIVE_SQL})
           LIMIT 1`,
          sub,
          env,
        ),
      );
    }
    const target = this.effectiveEnv(sub);
    return Boolean(
      this.#db.one(
        `SELECT 1 AS x FROM billing_subscriptions
         WHERE sub = ? AND (env = 'live' OR env = ?) AND status IN (${ACTIVE_SQL})
         LIMIT 1`,
        sub,
        target,
      ),
    );
  }

  /**
   * Batch-returns subs (of `subs`, or all when null) holding an active Pro subscription
   * in their own effective env (`COALESCE(users.billing_env, default_env)`). Single query (no N+1).
   */
  activeSubscriptionSubs(subs: readonly string[] | null = null): Set<string> {
    if (subs !== null && subs.length === 0) return new Set();
    const defEnv = defaultBillingEnv(this.#db.env);
    const rows =
      subs === null
        ? this.#db.rows(
            `SELECT DISTINCT bs.sub
             FROM billing_subscriptions bs
             JOIN users u ON u.sub = bs.sub
             WHERE bs.plan = 'pro'
               AND bs.status IN (${ACTIVE_SQL})
               AND bs.env = COALESCE(u.billing_env, ?)`,
            defEnv,
          )
        : this.#db.rows(
            `SELECT DISTINCT bs.sub
             FROM billing_subscriptions bs
             JOIN users u ON u.sub = bs.sub
             WHERE bs.plan = 'pro'
               AND bs.status IN (${ACTIVE_SQL})
               AND bs.env = COALESCE(u.billing_env, ?)
               AND bs.sub IN (SELECT value FROM json_each(?))`,
            defEnv,
            JSON.stringify(subs),
          );
    return new Set(rows.map((r) => r.sub as string));
  }

  /** Explicit operator billing environment override for a user (`test`, `live`, or `null`). */
  userBillingEnv(sub: string): BillingEnv | null {
    const row = this.#db.one("SELECT billing_env FROM users WHERE sub = ?", sub);
    return row && isBillingEnv(row.billing_env) ? row.billing_env : null;
  }

  /** Operator override for a user's billing environment (`POST /v1/admin/users/:sub/billing-env`). */
  setUserBillingEnv(sub: string, env: unknown): { sub: string; billing_env: BillingEnv | null } {
    if (env !== null && !isBillingEnv(env)) return fail(400, "invalid_billing_env");
    const billingEnv: BillingEnv | null = env === null ? null : (env as BillingEnv);
    if (!this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", sub)) return fail(404, "user_not_found");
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

  /** Non-expired pending checkout session for `(sub, env)`, or `null`. */
  pendingCheckout(sub: string, env: BillingEnv): PendingCheckoutView | null {
    const now = nowSeconds();
    const row = this.#db.one(
      `SELECT sub, env, interval, session_id, url, created_at, expires_at
       FROM billing_pending_checkouts
       WHERE sub = ? AND env = ? AND expires_at > ?`,
      sub,
      env,
      now,
    );
    if (!row) return null;
    return {
      sub: row.sub as string,
      env: row.env as BillingEnv,
      interval: row.interval === "year" ? "year" : "month",
      session_id: row.session_id as string,
      url: row.url as string,
      created_at: row.created_at as number,
      expires_at: row.expires_at as number,
    };
  }

  /** Records or replaces the active pending checkout session for `(sub, env)`. */
  setPendingCheckout(
    sub: string,
    env: BillingEnv,
    pending: { interval: "month" | "year"; sessionId: string; url: string; expiresAt: number },
  ): void {
    const now = nowSeconds();
    this.#db.run(
      `INSERT INTO billing_pending_checkouts (sub, env, interval, session_id, url, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (sub, env) DO UPDATE SET
         interval = excluded.interval,
         session_id = excluded.session_id,
         url = excluded.url,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`,
      sub,
      env,
      pending.interval,
      pending.sessionId,
      pending.url,
      now,
      pending.expiresAt,
    );
  }

  /** Clears a pending checkout for `(sub, env)` (optionally matching `sessionId`). */
  clearPendingCheckout(sub: string, env: BillingEnv, sessionId?: string): void {
    if (sessionId) {
      this.#db.run(
        "DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ? AND session_id = ?",
        sub,
        env,
        sessionId,
      );
      return;
    }
    this.#db.run("DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ?", sub, env);
  }

  /** Customers and non-expired pending checkouts relevant to deletion protection (`live` + effective env). */
  deleteContext(sub: string): BillingDeleteContext {
    const userEnv = this.userBillingEnv(sub);
    const eff = userEnv ?? defaultBillingEnv(this.#db.env);
    const envs: BillingEnv[] = eff === "live" ? ["live"] : ["live", eff];
    const envJson = JSON.stringify(envs);
    const now = nowSeconds();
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
        `SELECT env, session_id, interval, expires_at FROM billing_pending_checkouts
         WHERE sub = ? AND expires_at > ? AND env IN (SELECT value FROM json_each(?))`,
        sub,
        now,
        envJson,
      )
      .map((r) => ({
        env: r.env as BillingEnv,
        sessionId: r.session_id as string,
        interval: (r.interval === "year" ? "year" : "month") as "month" | "year",
        expiresAt: r.expires_at as number,
      }));
    return { sub, userEnv, effectiveEnv: eff, customers, pending };
  }

  /** Resolves all matching `users.sub` rows for an AFK ID deletion check and returns their billing contexts. */
  afkDeleteTargets(externalOrDirectSub: string): BillingDeleteContext[] {
    const rows = this.#db.rows(
      `SELECT sub FROM users WHERE sub = ?
       UNION
       SELECT user_sub AS sub FROM federated_identities WHERE external_sub = ?`,
      externalOrDirectSub,
      externalOrDirectSub,
    );
    return rows.map((r) => this.deleteContext(r.sub as string));
  }

  /** Subscription, customer presence, and effective caps for `GET /v1/billing/status`. */
  statusData(sub: string, email: string, env: BillingEnv | null): {
    caps: AccountCaps;
    userEnv: BillingEnv | null;
    hasCustomer: boolean;
    activeInEnv: boolean;
    subscription: BillingSubscriptionView | null;
  } {
    const admin = isAdmin(this.#db.env, email, sub);
    const caps = this.#host.accountCaps(sub, admin);
    const userEnv = this.userBillingEnv(sub);
    const target = env ?? userEnv ?? defaultBillingEnv(this.#db.env);
    const hasCustomer = env ? this.customer(sub, env) !== null : false;
    const activeInEnv = env ? this.hasBlockingSubscription(sub, env) : false;
    const row = this.#db.one(
      `SELECT env, subscription_id, plan, interval, status, current_period_end, cancel_at, cancel_at_period_end, ended_at, updated_at
       FROM billing_subscriptions
       WHERE sub = ? AND env = ?
       ORDER BY (CASE WHEN status IN (${ACTIVE_SQL}) THEN 0 ELSE 1 END), updated_at DESC
       LIMIT 1`,
      sub,
      target,
    );
    const subscription: BillingSubscriptionView | null = row
      ? {
          env: row.env as BillingEnv,
          subscription_id: row.subscription_id as string,
          plan: row.plan === "pro" ? "pro" : "unknown",
          interval: row.interval === "year" ? "year" : row.interval === "month" ? "month" : "unknown",
          status: row.status as string,
          current_period_end: typeof row.current_period_end === "number" ? row.current_period_end : null,
          cancel_at: typeof row.cancel_at === "number" ? row.cancel_at : null,
          cancel_at_period_end: Boolean(row.cancel_at_period_end),
          ended_at: typeof row.ended_at === "number" ? row.ended_at : null,
          updated_at: row.updated_at as number,
        }
      : null;
    return { caps, userEnv, hasCustomer, activeInEnv, subscription };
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
        "SELECT sub, plan, interval, status, ended_at FROM billing_subscriptions WHERE env = ? AND subscription_id = ?",
        input.env,
        input.subscriptionId,
      );
      if (existing && existing.sub !== sub) {
        // Do not burn event_id so redelivery can succeed after ownership conflict is resolved.
        console.warn("stripe: subscription_owner_mismatch", { env: input.env, eventId: input.eventId, subscriptionId: input.subscriptionId });
        return { ok: true, ignored: true, reason: "subscription_owner_mismatch" };
      }

      // Stripe terminal states (canceled, incomplete_expired) are irreversible; ignore stale non-terminal overwrites.
      if (
        existing &&
        TERMINAL_BILLING_STATUSES.has(String(existing.status)) &&
        !TERMINAL_BILLING_STATUSES.has(input.status)
      ) {
        recordEvent();
        return { ok: true, ignored: true, reason: "terminal_state" };
      }

      const isActive = isActiveBillingStatus(input.status);
      const isKnownPrice = input.plan !== null && input.interval !== null;
      if (!isKnownPrice && !existing && !isActive) {
        recordEvent();
        return { ok: true, ignored: true, reason: "unknown_price" };
      }

      const storedPlan = isKnownPrice ? input.plan! : "unknown";
      const storedInterval = isKnownPrice
        ? input.interval!
        : existing && (existing.interval === "month" || existing.interval === "year")
          ? existing.interval
          : "unknown";
      const endedAt =
        input.endedAt ??
        (isActive
          ? null
          : existing && typeof existing.ended_at === "number"
            ? existing.ended_at
            : now);

      this.#db.run(
        `INSERT INTO billing_subscriptions
          (env, subscription_id, sub, customer_id, plan, interval, status, current_period_end, cancel_at, cancel_at_period_end, ended_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (env, subscription_id) DO UPDATE SET
           customer_id = excluded.customer_id,
           plan = excluded.plan,
           interval = excluded.interval,
           status = excluded.status,
           current_period_end = excluded.current_period_end,
           cancel_at = excluded.cancel_at,
           cancel_at_period_end = excluded.cancel_at_period_end,
           ended_at = excluded.ended_at,
           updated_at = excluded.updated_at`,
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
      );
      if (isActive) {
        this.#db.run("DELETE FROM billing_pending_checkouts WHERE sub = ? AND env = ?", sub, input.env);
      }
      recordEvent();
      return { ok: true, sub };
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
   * blocks deletion for any active/trialing/past_due subscription in `live` or the user's effective env
   * (regardless of `plan`, covering both `pro` and `unknown`).
   * Resolves both direct `users.sub` and `federated_identities.external_sub`.
   */
  afkCanDelete(externalOrDirectSub: string): boolean {
    const defEnv = defaultBillingEnv(this.#db.env);
    const row = this.#db.one(
      `SELECT 1 AS x
       FROM billing_subscriptions bs
       JOIN users u ON u.sub = bs.sub
       WHERE bs.status IN (${ACTIVE_SQL})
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
    return !row;
  }
}

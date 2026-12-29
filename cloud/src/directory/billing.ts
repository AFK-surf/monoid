import { isAdmin } from "../admin";
import { nowSeconds } from "../auth";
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

/** Subscription statuses that grant Pro entitlements and block account deletion. */
export const ACTIVE_BILLING_STATUSES = ["active", "trialing", "past_due"] as const;
const ACTIVE_SQL = "'active', 'trialing', 'past_due'";
const EVENT_RETENTION_SEC = 30 * 24 * 60 * 60;

export interface BillingSubscriptionView {
  env: BillingEnv;
  subscription_id: string;
  plan: "pro";
  interval: "month" | "year";
  status: string;
  current_period_end: number | null;
  cancel_at: number | null;
  cancel_at_period_end: boolean;
  ended_at: number | null;
  updated_at: number;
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

/** Directory storage and entitlement logic for Stripe billing. */
export class DirectoryBilling {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /** Whether `sub` has an active subscription (in `env`, or across any env when omitted). */
  hasActiveSubscription(sub: string, env?: BillingEnv): boolean {
    if (env) {
      return Boolean(
        this.#db.one(
          `SELECT 1 AS x FROM billing_subscriptions WHERE sub = ? AND env = ? AND status IN (${ACTIVE_SQL}) LIMIT 1`,
          sub,
          env,
        ),
      );
    }
    return Boolean(
      this.#db.one(
        `SELECT 1 AS x FROM billing_subscriptions WHERE sub = ? AND status IN (${ACTIVE_SQL}) LIMIT 1`,
        sub,
      ),
    );
  }

  /** Batch-returns subs (of `subs`, or all when null) holding an active subscription. Single query (no N+1). */
  activeSubscriptionSubs(subs: readonly string[] | null = null): Set<string> {
    if (subs !== null && subs.length === 0) return new Set();
    const rows =
      subs === null
        ? this.#db.rows(`SELECT DISTINCT sub FROM billing_subscriptions WHERE status IN (${ACTIVE_SQL})`)
        : this.#db.rows(
            `SELECT DISTINCT sub FROM billing_subscriptions WHERE status IN (${ACTIVE_SQL}) AND sub IN (SELECT value FROM json_each(?))`,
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
    const hasCustomer = env ? this.customer(sub, env) !== null : false;
    const activeInEnv = env ? this.hasActiveSubscription(sub, env) : false;
    let row: Record<string, SqlStorageValue> | undefined;
    if (env) {
      row =
        this.#db.one(
          `SELECT env, subscription_id, plan, interval, status, current_period_end, cancel_at, cancel_at_period_end, ended_at, updated_at
           FROM billing_subscriptions
           WHERE sub = ? AND env = ?
           ORDER BY (CASE WHEN status IN (${ACTIVE_SQL}) THEN 0 ELSE 1 END), updated_at DESC
           LIMIT 1`,
          sub,
          env,
        );
    } else {
      row = this.#db.one(
        `SELECT env, subscription_id, plan, interval, status, current_period_end, cancel_at, cancel_at_period_end, ended_at, updated_at
         FROM billing_subscriptions
         WHERE sub = ? AND status IN (${ACTIVE_SQL})
         ORDER BY updated_at DESC
         LIMIT 1`,
        sub,
      );
    }
    const subscription: BillingSubscriptionView | null = row
      ? {
          env: row.env as BillingEnv,
          subscription_id: row.subscription_id as string,
          plan: "pro",
          interval: row.interval === "year" ? "year" : "month",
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
   * Atomically records webhook event idempotency, resolves owning `sub` (fail-closed),
   * upserts authoritative Stripe subscription state, prunes events older than 30 days,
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
        recordEvent();
        return { ok: true, ignored: true, reason: "customer_unmapped" };
      }

      const existing = this.#db.one(
        "SELECT sub, plan, interval, ended_at FROM billing_subscriptions WHERE env = ? AND subscription_id = ?",
        input.env,
        input.subscriptionId,
      );
      if (existing && existing.sub !== sub) {
        recordEvent();
        return { ok: true, ignored: true, reason: "subscription_owner_mismatch" };
      }

      const isActive = isActiveBillingStatus(input.status);
      if (input.plan === null || input.interval === null) {
        // Unknown price: fail-closed (never grant Pro). If an existing subscription ended, still mark its terminal state.
        if (existing && !isActive) {
          const endedAt = input.endedAt ?? (typeof existing.ended_at === "number" ? existing.ended_at : now);
          this.#db.run(
            `UPDATE billing_subscriptions
             SET status = ?, current_period_end = ?, cancel_at = ?, cancel_at_period_end = ?, ended_at = ?, updated_at = ?
             WHERE env = ? AND subscription_id = ?`,
            input.status,
            input.currentPeriodEnd,
            input.cancelAt,
            input.cancelAtPeriodEnd ? 1 : 0,
            endedAt,
            now,
            input.env,
            input.subscriptionId,
          );
          recordEvent();
          return { ok: true, sub };
        }
        recordEvent();
        return { ok: true, ignored: true, reason: "unknown_price" };
      }

      const endedAt = input.endedAt ?? (isActive ? null : now);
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
        input.plan,
        input.interval,
        input.status,
        input.currentPeriodEnd,
        input.cancelAt,
        input.cancelAtPeriodEnd ? 1 : 0,
        endedAt,
        now,
      );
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
    this.#db.run("DELETE FROM billing_subscriptions WHERE sub = ?", sub);
    this.#db.run("DELETE FROM billing_customers WHERE sub = ?", sub);
  }

  /**
   * AFK ID pre-delete hook (`POST /v1/internal/afk/can-delete`):
   * resolves both direct `users.sub` and `federated_identities.external_sub`.
   */
  afkCanDelete(externalOrDirectSub: string): boolean {
    const row = this.#db.one(
      `SELECT 1 AS x FROM billing_subscriptions
       WHERE status IN (${ACTIVE_SQL})
         AND sub IN (
           SELECT sub FROM users WHERE sub = ?
           UNION
           SELECT user_sub AS sub FROM federated_identities WHERE external_sub = ?
         )
       LIMIT 1`,
      externalOrDirectSub,
      externalOrDirectSub,
    );
    return !row;
  }
}

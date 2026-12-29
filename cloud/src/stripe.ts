// Direct Stripe REST adapter (zero third-party SDK).
// Follows the L4ES golden rule: webhooks only verify HMAC and trigger an authoritative GET /v1/subscriptions/:id.
import { betaOrigin, publicOrigins } from "./compat";
import { PLANS, type BillingOffer, type PaidPlan } from "./directory/types";
import type { Env } from "./env";
import { guests } from "./guests";
import type { BillingEnv } from "./types";

const STRIPE_API_VERSION = "2025-03-31.basil";
const DEFAULT_STRIPE_API_URL = "https://api.stripe.com";
const MAX_STRIPE_RESPONSE_BYTES = 1024 * 1024;
export const MAX_STRIPE_WEBHOOK_BYTES = 256 * 1024;
const SIGNATURE_TOLERANCE_SEC = 300;
const encoder = new TextEncoder();

export interface StripePrices {
  pro_monthly: string;
  pro_yearly: string;
  team_monthly: string;
  team_yearly: string;
}

export interface StripeEnvConfig {
  secret_key: string;
  webhook_secret: string;
  prices: StripePrices;
  api_url: string;
  livemode: boolean;
}

export type StripeDefaultEnv = BillingEnv | "off";

export interface StripeConfig {
  default_env: StripeDefaultEnv;
  envs: Partial<Record<BillingEnv, StripeEnvConfig>>;
}

export interface StripeCustomer {
  id: string;
}

export interface StripeCheckoutSession {
  id: string;
  url: string | null;
  customer: string | null;
  subscription: string | null;
  client_reference_id: string | null;
  status: string | null;
  expires_at: number | null;
}

export interface StripePortalSession {
  id: string;
  url: string;
}

export interface StripeSubscription {
  id: string;
  customer: string;
  status: string;
  price_id: string | null;
  current_period_end: number | null;
  cancel_at: number | null;
  cancel_at_period_end: boolean;
  ended_at: number | null;
  metadata_sub: string | null;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function validateApiUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_STRIPE_API_URL;
  if (typeof raw !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash || parsed.search) {
    return null;
  }
  return parsed.href.replace(/\/+$/, "");
}

function parseEnvEntry(envKey: BillingEnv, raw: unknown): StripeEnvConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isNonEmptyString(obj.secret_key) || !isNonEmptyString(obj.webhook_secret)) return null;
  if (!obj.prices || typeof obj.prices !== "object" || Array.isArray(obj.prices)) return null;
  const prices = obj.prices as Record<string, unknown>;
  if (
    !isNonEmptyString(prices.pro_monthly) ||
    !isNonEmptyString(prices.pro_yearly) ||
    !isNonEmptyString(prices.team_monthly) ||
    !isNonEmptyString(prices.team_yearly)
  ) return null;
  const proMonthly = prices.pro_monthly.trim();
  const proYearly = prices.pro_yearly.trim();
  const teamMonthly = prices.team_monthly.trim();
  const teamYearly = prices.team_yearly.trim();
  const allPrices = [proMonthly, proYearly, teamMonthly, teamYearly];
  if (allPrices.some((p) => !p.startsWith("price_")) || new Set(allPrices).size !== 4) return null;
  const apiUrl = validateApiUrl(obj.api_url);
  if (!apiUrl) return null;
  const secretKey = obj.secret_key.trim();
  const validKey =
    envKey === "live"
      ? secretKey.startsWith("sk_live_") || secretKey.startsWith("rk_live_")
      : secretKey.startsWith("sk_test_") || secretKey.startsWith("rk_test_");
  if (!validKey) return null;
  return {
    secret_key: secretKey,
    webhook_secret: obj.webhook_secret.trim(),
    prices: {
      pro_monthly: proMonthly,
      pro_yearly: proYearly,
      team_monthly: teamMonthly,
      team_yearly: teamYearly,
    },
    api_url: apiUrl,
    livemode: envKey === "live",
  };
}

/** Parses and validates `env.STRIPE_CONFIG`. Returns `null` when unset or invalid (billing disabled). */
export function parseStripeConfig(env: Pick<Env, "STRIPE_CONFIG">): StripeConfig | null {
  const raw = env.STRIPE_CONFIG?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn("stripe: invalid STRIPE_CONFIG JSON");
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const defaultEnv = obj.default_env;
  if (defaultEnv !== "live" && defaultEnv !== "test" && defaultEnv !== "off") return null;
  if (!obj.envs || typeof obj.envs !== "object" || Array.isArray(obj.envs)) return null;
  const rawEnvs = obj.envs as Record<string, unknown>;
  const envs: Partial<Record<BillingEnv, StripeEnvConfig>> = {};
  for (const key of ["live", "test"] as const) {
    if (key in rawEnvs && rawEnvs[key] !== undefined && rawEnvs[key] !== null) {
      const entry = parseEnvEntry(key, rawEnvs[key]);
      if (!entry) return null;
      envs[key] = entry;
    }
  }
  if (defaultEnv !== "off" && !envs[defaultEnv]) return null;
  return { default_env: defaultEnv, envs };
}

/** Selects the Stripe environment config for a user or webhook route. */
export function resolveStripeEnv(
  config: StripeConfig,
  userEnv: BillingEnv | null,
  overrideEnv?: BillingEnv | null,
): { env: BillingEnv; cfg: StripeEnvConfig } | null {
  const target: StripeDefaultEnv = overrideEnv ?? userEnv ?? config.default_env;
  if (target === "off") return null;
  const cfg = config.envs[target];
  return cfg ? { env: target, cfg } : null;
}

/** Maps a configured Stripe price ID to `{ plan, interval }`. Unknown prices fail closed (`null`). */
export function priceToPlan(
  envCfg: StripeEnvConfig,
  priceId: string | null | undefined,
): { plan: PaidPlan; interval: "month" | "year" } | null {
  if (!priceId) return null;
  if (priceId === envCfg.prices.pro_monthly) return { plan: "pro", interval: "month" };
  if (priceId === envCfg.prices.pro_yearly) return { plan: "pro", interval: "year" };
  if (priceId === envCfg.prices.team_monthly) return { plan: "team", interval: "month" };
  if (priceId === envCfg.prices.team_yearly) return { plan: "team", interval: "year" };
  return null;
}

/** Returns the configured Stripe price ID for `(plan, interval)`. */
export function priceIdForPlan(envCfg: StripeEnvConfig, plan: PaidPlan, interval: "month" | "year"): string {
  if (plan === "team") return interval === "year" ? envCfg.prices.team_yearly : envCfg.prices.team_monthly;
  return interval === "year" ? envCfg.prices.pro_yearly : envCfg.prices.pro_monthly;
}

/** Offers returned by `GET /v1/billing/status`. */
export function billingOffers(enabled: boolean): BillingOffer[] {
  if (!enabled) return [];
  const proLimits = { ...PLANS.pro };
  const teamLimits = { ...PLANS.team };
  const proCloudStation = { included: 1, vcpus: 2, ram_gib: 4, active_hours_per_month: 100, storage_gib: 50 };
  const teamCloudStation = { included: 3, vcpus: 4, ram_gib: 8, active_hours_per_month: 400, storage_gib: 500 };
  return [
    { plan: "pro", interval: "month", amount_cents: 500, currency: "usd", limits: proLimits, cloud_station: proCloudStation },
    { plan: "pro", interval: "year", amount_cents: 4900, currency: "usd", limits: proLimits, cloud_station: proCloudStation },
    { plan: "team", interval: "month", amount_cents: 2900, currency: "usd", limits: teamLimits, cloud_station: teamCloudStation },
    { plan: "team", interval: "year", amount_cents: 29000, currency: "usd", limits: teamLimits, cloud_station: teamCloudStation },
  ];
}

/** Validates that a checkout/portal return URL is strictly same-origin with allowed app origins. */
export function validateReturnUrl(env: Env, rawUrl: unknown): string | null {
  if (rawUrl === undefined || rawUrl === null || rawUrl === "") {
    return `${env.PUBLIC_ORIGIN}/account`;
  }
  if (typeof rawUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const allowed = new Set<string>([
    ...publicOrigins(env),
    ...(betaOrigin(env) ? [betaOrigin(env)!] : []),
    ...guests(env).map((g) => g.origin),
  ]);
  if (!allowed.has(parsed.origin)) return null;
  return parsed.href;
}

/** Appends query parameters to a return URL without percent-encoding `{CHECKOUT_SESSION_ID}`. */
export function withCheckoutQuery(returnUrl: string, params: string): string {
  const hashIdx = returnUrl.indexOf("#");
  const base = hashIdx === -1 ? returnUrl : returnUrl.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : returnUrl.slice(hashIdx);
  const sep = base.includes("?") ? (base.endsWith("?") || base.endsWith("&") ? "" : "&") : "?";
  return `${base}${sep}${params}${hash}`;
}

export class StripeApiError extends Error {
  readonly status: number;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
  constructor(status: number, message: string, httpStatus: number | null = null, errorCode: string | null = null) {
    super(message);
    this.status = status;
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
  }
}

async function readBoundedText(response: Response, limitBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limitBytes) {
    await response.body?.cancel().catch(() => {});
    throw new StripeApiError(502, "stripe_response_too_large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limitBytes) {
      await reader.cancel().catch(() => {});
      throw new StripeApiError(502, "stripe_response_too_large");
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(combined);
}

async function stripeRequest(
  envCfg: StripeEnvConfig,
  method: "GET" | "POST" | "DELETE",
  path: string,
  form?: URLSearchParams,
  idempotencyKey?: string,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${envCfg.secret_key}`,
    "Stripe-Version": STRIPE_API_VERSION,
  };
  if (form) headers["content-type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const response = await fetch(`${envCfg.api_url}${path}`, {
    method,
    headers,
    body: form ? form.toString() : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new StripeApiError(502, "stripe_redirect_refused");
  }
  const text = await readBoundedText(response, MAX_STRIPE_RESPONSE_BYTES);
  if (!response.ok) {
    let errorCode: string | null = null;
    try {
      const errBody = JSON.parse(text) as { error?: { code?: unknown } };
      if (typeof errBody?.error?.code === "string" && errBody.error.code.trim() !== "") {
        errorCode = errBody.error.code.trim();
      }
    } catch {
      errorCode = null;
    }
    throw new StripeApiError(502, `stripe_http_${response.status}`, response.status, errorCode);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StripeApiError(502, "stripe_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new StripeApiError(502, "stripe_invalid_json");
  }
  return parsed as Record<string, unknown>;
}

function asId(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === "string" && id.trim() !== "") return id.trim();
  }
  return null;
}

function asEpoch(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function parseSubscription(obj: Record<string, unknown>): StripeSubscription {
  const id = asId(obj.id);
  const customer = asId(obj.customer);
  const status = typeof obj.status === "string" ? obj.status : "";
  if (!id || !customer || !status) throw new StripeApiError(502, "stripe_invalid_subscription");
  const items = obj.items as { data?: Array<{ price?: { id?: unknown }; current_period_end?: unknown }> } | undefined;
  const firstItem = Array.isArray(items?.data) ? items.data[0] : undefined;
  const priceId =
    asId(firstItem?.price?.id) ??
    asId((obj.plan as { id?: unknown } | undefined)?.id);
  // Stripe 2025-03-31.basil places current_period_end on subscription items; keep top-level fallback.
  const currentPeriodEnd = asEpoch(obj.current_period_end) ?? asEpoch(firstItem?.current_period_end);
  const metadata = obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
    ? (obj.metadata as Record<string, unknown>)
    : null;
  const metadataSub = typeof metadata?.monoid_sub === "string" && metadata.monoid_sub.trim() !== ""
    ? metadata.monoid_sub.trim()
    : null;
  return {
    id,
    customer,
    status,
    price_id: priceId,
    current_period_end: currentPeriodEnd,
    cancel_at: asEpoch(obj.cancel_at),
    cancel_at_period_end: obj.cancel_at_period_end === true,
    ended_at: asEpoch(obj.ended_at),
    metadata_sub: metadataSub,
  };
}

export async function createCustomer(
  envCfg: StripeEnvConfig,
  params: { sub: string; email: string; name: string; idempotencyKey?: string },
): Promise<StripeCustomer> {
  const form = new URLSearchParams();
  if (params.email) form.set("email", params.email);
  if (params.name) form.set("name", params.name);
  form.set("metadata[monoid_sub]", params.sub);
  const data = await stripeRequest(
    envCfg,
    "POST",
    "/v1/customers",
    form,
    params.idempotencyKey ?? `customer:${params.sub}`,
  );
  const id = asId(data.id);
  if (!id) throw new StripeApiError(502, "stripe_invalid_customer");
  return { id };
}

function parseCheckoutSession(data: Record<string, unknown>): StripeCheckoutSession {
  const id = asId(data.id);
  if (!id) throw new StripeApiError(502, "stripe_invalid_session");
  return {
    id,
    url: typeof data.url === "string" ? data.url : null,
    customer: asId(data.customer),
    subscription: asId(data.subscription),
    client_reference_id: typeof data.client_reference_id === "string" ? data.client_reference_id : null,
    status: typeof data.status === "string" ? data.status : null,
    expires_at: asEpoch(data.expires_at),
  };
}

export async function createCheckoutSession(
  envCfg: StripeEnvConfig,
  params: {
    customerId: string;
    priceId: string;
    sub: string;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey: string;
  },
): Promise<StripeCheckoutSession> {
  const form = new URLSearchParams();
  form.set("mode", "subscription");
  form.set("customer", params.customerId);
  form.set("line_items[0][price]", params.priceId);
  form.set("line_items[0][quantity]", "1");
  form.set("client_reference_id", params.sub);
  form.set("subscription_data[metadata][monoid_sub]", params.sub);
  form.set("allow_promotion_codes", "true");
  form.set("success_url", params.successUrl);
  form.set("cancel_url", params.cancelUrl);
  const data = await stripeRequest(envCfg, "POST", "/v1/checkout/sessions", form, params.idempotencyKey);
  return parseCheckoutSession(data);
}

export async function expireCheckoutSession(
  envCfg: StripeEnvConfig,
  sessionId: string,
): Promise<StripeCheckoutSession> {
  const data = await stripeRequest(envCfg, "POST", `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`);
  return parseCheckoutSession(data);
}

export async function createPortalSession(
  envCfg: StripeEnvConfig,
  params: { customerId: string; returnUrl: string },
): Promise<StripePortalSession> {
  const form = new URLSearchParams();
  form.set("customer", params.customerId);
  form.set("return_url", params.returnUrl);
  const data = await stripeRequest(envCfg, "POST", "/v1/billing_portal/sessions", form);
  const id = asId(data.id);
  const url = typeof data.url === "string" ? data.url : null;
  if (!id || !url) throw new StripeApiError(502, "stripe_invalid_portal_session");
  return { id, url };
}

export async function getSubscription(envCfg: StripeEnvConfig, subscriptionId: string): Promise<StripeSubscription> {
  const data = await stripeRequest(envCfg, "GET", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
  return parseSubscription(data);
}

/** Immediately cancels a Stripe subscription. Returns `null` only if Stripe reports 404 with `error.code === "resource_missing"`. */
export async function cancelStripeSubscription(
  envCfg: StripeEnvConfig,
  subscriptionId: string,
  idempotencyKey: string,
): Promise<StripeSubscription | null> {
  try {
    const data = await stripeRequest(
      envCfg,
      "DELETE",
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      undefined,
      idempotencyKey,
    );
    return parseSubscription(data);
  } catch (error) {
    if (error instanceof StripeApiError && error.httpStatus === 404 && error.errorCode === "resource_missing") return null;
    throw error;
  }
}

export async function getCheckoutSession(envCfg: StripeEnvConfig, sessionId: string): Promise<StripeCheckoutSession> {
  const data = await stripeRequest(envCfg, "GET", `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
  return parseCheckoutSession(data);
}

const SUBSCRIPTION_LIST_MAX_PAGES = 5;

export async function listCustomerSubscriptions(envCfg: StripeEnvConfig, customerId: string): Promise<StripeSubscription[]> {
  const results: StripeSubscription[] = [];
  let startingAfter: string | null = null;
  let hasMore = false;
  for (let page = 0; page < SUBSCRIPTION_LIST_MAX_PAGES; page++) {
    const query = new URLSearchParams({ customer: customerId, status: "all", limit: "20" });
    if (startingAfter) query.set("starting_after", startingAfter);
    const data = await stripeRequest(envCfg, "GET", `/v1/subscriptions?${query.toString()}`);
    if (!Array.isArray(data.data)) throw new StripeApiError(502, "stripe_invalid_subscription_list");
    const items = data.data
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
      .map(parseSubscription);
    results.push(...items);
    hasMore = data.has_more === true;
    if (!hasMore || items.length === 0) break;
    startingAfter = items[items.length - 1]!.id;
  }
  if (hasMore) {
    throw new StripeApiError(502, "stripe_subscription_list_truncated");
  }
  return results;
}

/** Extracts the relevant subscription ID from a supported Stripe webhook event. */
export function extractSubscriptionId(eventType: string, obj: unknown): string | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const record = obj as Record<string, unknown>;
  switch (eventType) {
    case "checkout.session.completed":
      return asId(record.subscription);
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      return asId(record.id);
    case "invoice.paid":
    case "invoice.payment_failed": {
      const direct = asId(record.subscription);
      if (direct) return direct;
      const parent = record.parent as { subscription_details?: { subscription?: unknown } } | undefined;
      return asId(parent?.subscription_details?.subscription);
    }
    default:
      return null;
  }
}

export const HANDLED_STRIPE_EVENTS = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
]);

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Constant-time byte array comparison. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Constant-time comparison of two secret strings via SHA-256 digests. */
export async function constantTimeSecretEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return constantTimeEqual(new Uint8Array(da), new Uint8Array(db));
}

/**
 * Verifies a `Stripe-Signature` header against `rawBody` using WebCrypto HMAC-SHA256,
 * checking `±300s` timestamp tolerance against `nowSec` and comparing all `v1` signatures in constant time.
 */
export async function verifyStripeSignature(
  rawBody: Uint8Array | string,
  sigHeader: string | null,
  webhookSecret: string,
  nowSec: number,
): Promise<boolean> {
  if (!sigHeader || !webhookSecret) return false;
  let timestamp: number | null = null;
  const v1Signatures: Uint8Array[] = [];
  for (const part of sigHeader.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t") {
      if (!/^[0-9]+$/.test(val)) return false;
      const parsed = Number(val);
      if (!Number.isSafeInteger(parsed)) return false;
      timestamp = parsed;
    } else if (key === "v1") {
      const bytes = hexToBytes(val);
      if (bytes) v1Signatures.push(bytes);
    }
  }
  if (timestamp === null || v1Signatures.length === 0) return false;
  if (Math.abs(nowSec - timestamp) > SIGNATURE_TOLERANCE_SEC) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = encoder.encode(`${timestamp}.`);
  const bodyBytes = typeof rawBody === "string" ? encoder.encode(rawBody) : rawBody;
  const message = new Uint8Array(prefix.byteLength + bodyBytes.byteLength);
  message.set(prefix, 0);
  message.set(bodyBytes, prefix.byteLength);
  const signed = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  let matched = false;
  for (const candidate of v1Signatures) {
    if (constantTimeEqual(signed, candidate)) matched = true;
  }
  return matched;
}

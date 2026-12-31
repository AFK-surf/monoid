import assert from "node:assert/strict";
import test from "node:test";
import { PLANS } from "../src/directory/types.ts";
import { parseStripeConfig } from "../src/stripe.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");
const errOf = async (res: { status: number; json(): Promise<unknown> }) => [
  res.status,
  ((await res.json()) as { error?: string }).error,
];

async function createWorkspace(who: As, name: string) {
  const res = await who("POST", "/v1/workspaces", { name });
  if (!res.ok) return errOf(res);
  return ((await res.json()) as { id: string }).id;
}

async function enrollStation(h: Harness, who: As, workspace: string, rig = false) {
  const path = rig ? `/v1/workspaces/${workspace}/rigs/enrollments` : `/v1/workspaces/${workspace}/enrollments`;
  const issued = await who("POST", path, { name: rig ? "rig" : "box" });
  if (!issued.ok) return errOf(issued);
  const token = ((await issued.json()) as { token: string }).token;
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const station = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signature = hex(
    await crypto.subtle.sign(
      "Ed25519",
      pair.privateKey,
      new TextEncoder().encode(`stillfail-station-enroll-v1:${h.origin}:${token}:${station}`),
    ),
  );
  const res = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station, signature, version: "0.5.0", ...(rig ? { rig: true } : {}) }),
  });
  return res.ok ? res.status : errOf(res);
}

async function sendWebhook(
  h: Harness,
  env: "live" | "test" | null,
  event: Record<string, unknown>,
  sigOverride?: string,
  tsOverride?: number,
) {
  const payload = JSON.stringify(event);
  const targetEnv = env ?? "live";
  const sig = sigOverride ?? (await h.stripe!.signWebhook(targetEnv, payload, tsOverride));
  const path = env ? `/v1/billing/webhook/${env}` : "/v1/billing/webhook";
  return h.fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": sig },
    body: payload,
  });
}

test("unconfigured Stripe disables billing and fails closed", async () => {
  const h = await harness();
  try {
    const bob = h.as(await h.login("bob"));
    const status = await bob("GET", "/v1/billing/status");
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      enabled: false,
      test_mode: false,
      plan: "free",
      limits: { ...PLANS.free },
      subscription: null,
      pending_checkout: null,
      can_manage: false,
      has_any_non_terminal: false,
      has_any_non_terminal_subscription: false,
      offers: [],
    });
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })), [
      503,
      "billing_not_configured",
    ]);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/portal", {})), [503, "billing_not_configured"]);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/sync", {})), [503, "billing_not_configured"]);
    assert.deepEqual(
      await errOf(
        await h.fetch("/v1/billing/webhook", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
      ),
      [503, "billing_not_configured"],
    );
    assert.deepEqual(
      await errOf(
        await h.fetch("/v1/internal/afk/can-delete", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer any" },
          body: JSON.stringify({ sub: "bob" }),
        }),
      ),
      [503, "not_configured"],
    );
  } finally {
    await h.close();
  }
});

test("full upgrade lifecycle: free -> checkout -> webhook -> authoritative re-fetch -> pro quotas -> admin lists", async () => {
  const h = await harness({ stripe: true });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);

    const before = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(before.enabled, true);
    assert.equal(before.test_mode, false);
    assert.equal(before.plan, "free");
    assert.equal(before.can_manage, false);
    assert.equal(before.offers.length, 4);
    assert.deepEqual(before.offers, [
      {
        plan: "pro",
        interval: "month",
        amount_cents: 800,
        currency: "usd",
        limits: { ...PLANS.pro },
        cloud_station: { included: 1, vcpus: 2, ram_gib: 4, storage_gib: 50 },
      },
      {
        plan: "pro",
        interval: "year",
        amount_cents: 7900,
        currency: "usd",
        limits: { ...PLANS.pro },
        cloud_station: { included: 1, vcpus: 2, ram_gib: 4, storage_gib: 50 },
      },
      {
        plan: "team",
        interval: "month",
        amount_cents: 2900,
        currency: "usd",
        limits: { ...PLANS.team },
        cloud_station: { included: 3, vcpus: 4, ram_gib: 8, storage_gib: 500 },
      },
      {
        plan: "team",
        interval: "year",
        amount_cents: 29000,
        currency: "usd",
        limits: { ...PLANS.team },
        cloud_station: { included: 3, vcpus: 4, ram_gib: 8, storage_gib: 500 },
      },
    ]);

    const checkoutRes = await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" });
    assert.equal(checkoutRes.status, 200);
    const checkout = (await checkoutRes.json()) as { url: string; session_id: string };
    assert.ok(checkout.url.startsWith("https://checkout.stripe.example/pay/"));
    const storedSession = h.stripe!.stores.get("live")!.sessions.get(checkout.session_id)!;
    assert.ok(storedSession.success_url.includes("session_id={CHECKOUT_SESSION_ID}"), "success_url preserves literal Stripe template");

    const sub = h.stripe!.completeCheckout("live", checkout.session_id);
    const webhookRes = await sendWebhook(h, null, {
      id: "evt_upgrade_1",
      type: "checkout.session.completed",
      data: { object: { id: checkout.session_id, subscription: sub.id, status: "incomplete" } },
    });
    assert.equal(webhookRes.status, 200);
    assert.deepEqual(await webhookRes.json(), { ok: true, sub: bobTokens.subject });

    const after = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(after.plan, "pro");
    assert.deepEqual(after.limits, { ...PLANS.pro });
    assert.equal(after.can_manage, true);
    assert.equal(after.subscription.status, "active");
    assert.equal(after.subscription.interval, "month");
    assert.equal(after.subscription.plan, "pro");

    // Create 5 workspaces without invite codes; 6th refused.
    const wsIds: string[] = [];
    for (let i = 1; i <= PLANS.pro.workspaces; i++) {
      const id = await createWorkspace(bob, `Pro${i}`);
      assert.equal(typeof id, "string", `workspace ${i} created`);
      wsIds.push(id as string);
    }
    assert.deepEqual(await createWorkspace(bob, "Pro6"), [429, "too_many_workspaces"]);

    // Add 4 more people (5 total including owner); 6th refused.
    const ws = wsIds[0]!;
    const addRes = await bob("POST", `/v1/workspaces/${ws}/members`, {
      role: "member",
      emails: ["m1@example.test", "m2@example.test", "m3@example.test", "m4@example.test"],
    });
    assert.equal(addRes.status, 200);
    assert.deepEqual(
      await errOf(await bob("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["m5@example.test"] })),
      [429, "too_many_members"],
    );

    // Enroll up to 10 stations; 11th refused.
    const directory = (await h.object("DIRECTORY", "primary")) as { fillStations(workspace: string, n: number): Promise<void> };
    await directory.fillStations(ws, PLANS.pro.stations - 1);
    assert.equal(await enrollStation(h, bob, ws), 200, "10th station allowed on pro");
    assert.deepEqual(await enrollStation(h, bob, ws), [429, "too_many_stations"]);

    // Admin lists report plan "pro" without N+1.
    const users = ((await (await admin("GET", "/v1/admin/users")).json()) as any).users;
    const bobUser = users.find((u: any) => u.sub === bobTokens.subject);
    assert.equal(bobUser.plan, "pro");
    assert.equal(bobUser.billing_env, null);

    const workspaces = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces;
    const bobWs = workspaces.find((w: any) => w.id === ws);
    assert.equal(bobWs.plan, "pro");
    assert.equal(bobWs.seats, PLANS.pro.members);
    assert.equal(bobWs.station_seats, PLANS.pro.stations);
    assert.equal(bobWs.rig_seats, PLANS.pro.rigs);

    // Default portal return URL points to /account?billing=portal.
    const portalRes = await bob("POST", "/v1/billing/portal", {});
    assert.equal(portalRes.status, 200);
    const portalUrl = ((await portalRes.json()) as any).url as string;
    assert.ok(portalUrl.startsWith("https://billing.stripe.example/portal/"));
    assert.equal(new URL(portalUrl).searchParams.get("return"), `${h.origin}/account?billing=portal`);
    assert.ok(h.stripe!.requests.some((r) => r.stripeVersion === "2025-03-31.basil"));
  } finally {
    await h.close();
  }
});

test("out-of-order webhook uses authoritative API state, deduplicates events, rejects bad/stale signatures, and ignores unknown prices", async () => {
  const h = await harness({ stripe: true });
  try {
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const checkout = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "year" })).json()) as any;
    const sub = h.stripe!.completeCheckout("live", checkout.session_id, { status: "active" });

    // Bad signature
    assert.deepEqual(
      await errOf(await sendWebhook(h, "live", { id: "evt_bad", type: "customer.subscription.updated", data: { object: { id: sub.id } } }, `t=${h.now()},v1=${"00".repeat(32)}`)),
      [400, "invalid_signature"],
    );
    // Stale timestamp (> 300s)
    assert.deepEqual(
      await errOf(await sendWebhook(h, "live", { id: "evt_stale", type: "customer.subscription.updated", data: { object: { id: sub.id } } }, undefined, h.now() - 301)),
      [400, "invalid_signature"],
    );
    // Oversized body (> 256 KiB)
    assert.deepEqual(
      await errOf(
        await h.fetch("/v1/billing/webhook/live", {
          method: "POST",
          headers: { "content-type": "application/json", "stripe-signature": `t=${h.now()},v1=${"00".repeat(32)}` },
          body: "x".repeat(256 * 1024 + 1),
        }),
      ),
      [413, "body_too_large"],
    );

    // Out-of-order webhook claims canceled, but Stripe API still returns active.
    const r1 = await sendWebhook(h, "live", {
      id: "evt_ooo_1",
      type: "customer.subscription.updated",
      data: { object: { id: sub.id, status: "canceled" } },
    });
    assert.equal(r1.status, 200);
    const status = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(status.plan, "pro");
    assert.equal(status.subscription.status, "active");
    assert.equal(status.subscription.interval, "year");

    // Duplicate event_id skipped idempotently.
    const dup = await sendWebhook(h, "live", {
      id: "evt_ooo_1",
      type: "customer.subscription.updated",
      data: { object: { id: sub.id } },
    });
    assert.deepEqual(await dup.json(), { ok: true, duplicate: true });

    // Unknown price revokes Pro (effective plan free) while retaining active billing status to block deletion.
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    const carolCheckout = (await (await carol("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const unknownSub = h.stripe!.completeCheckout("live", carolCheckout.session_id, { price_id: "price_unknown_999" });
    const unkRes = await sendWebhook(h, "live", {
      id: "evt_unknown_price",
      type: "checkout.session.completed",
      data: { object: { id: carolCheckout.session_id, subscription: unknownSub.id } },
    });
    assert.deepEqual(await unkRes.json(), { ok: true, sub: carolTokens.subject });
    const carolStatus = (await (await carol("GET", "/v1/billing/status")).json()) as any;
    assert.equal(carolStatus.plan, "free");
    assert.equal(carolStatus.subscription.plan, "unknown");
    assert.equal(carolStatus.subscription.status, "active");
    // DELETE /v1/me auto-cancels the non-terminal Stripe subscription and deletes the account.
    assert.deepEqual(await (await carol("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(unknownSub.id)!.status, "canceled");
    assert.ok(
      h.stripe!.requests.some(
        (r) =>
          r.method === "DELETE" &&
          r.path === `/v1/subscriptions/${unknownSub.id}` &&
          r.idempotencyKey === `del-cancel:${carolTokens.subject}:${unknownSub.id}`,
      ),
    );
  } finally {
    await h.close();
  }
});

test("past_due keeps pro, canceled falls back smoothly without deleting resources, and sync refreshes immediately", async () => {
  const h = await harness({ stripe: true });
  try {
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const checkout = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const sub = h.stripe!.completeCheckout("live", checkout.session_id);

    // Sync by session_id before webhook arrives.
    const synced = await bob("POST", "/v1/billing/sync", { session_id: checkout.session_id });
    assert.equal(synced.status, 200);
    assert.equal(((await synced.json()) as any).plan, "pro");

    // Carol cannot sync Bob's session_id.
    const carol = h.as(await h.login("carol"));
    assert.deepEqual(await errOf(await carol("POST", "/v1/billing/sync", { session_id: checkout.session_id })), [404, "no_billing_customer"]);
    await carol("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" });
    assert.deepEqual(await errOf(await carol("POST", "/v1/billing/sync", { session_id: checkout.session_id })), [403, "forbidden"]);

    // Create 3 workspaces and 4 members while pro.
    const w1 = (await createWorkspace(bob, "W1")) as string;
    await createWorkspace(bob, "W2");
    await createWorkspace(bob, "W3");
    assert.equal((await bob("POST", `/v1/workspaces/${w1}/members`, { role: "member", emails: ["a@example.test", "b@example.test", "c@example.test"] })).status, 200);

    // invoice.payment_failed -> past_due keeps pro.
    h.stripe!.setSubscription("live", { ...sub, status: "past_due" });
    await sendWebhook(h, "live", {
      id: "evt_past_due",
      type: "invoice.payment_failed",
      data: { object: { parent: { subscription_details: { subscription: sub.id } } } },
    });
    const pastDueStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(pastDueStatus.plan, "pro");
    assert.equal(pastDueStatus.subscription.status, "past_due");

    // Canceled -> smooth fallback to free, existing resources kept, new over-limit refused.
    h.stripe!.setSubscription("live", { ...sub, status: "canceled", ended_at: h.now() });
    const afterCancel = (await (await bob("POST", "/v1/billing/sync", {})).json()) as any;
    assert.equal(afterCancel.plan, "free");
    assert.equal(afterCancel.subscription.status, "canceled");
    assert.equal(afterCancel.subscription.ended_at, h.now());

    const wsView = (await (await bob("GET", `/v1/workspaces/${w1}`)).json()) as any;
    assert.equal(wsView.members.length + wsView.added.length, 4, "existing members preserved");
    assert.deepEqual(
      await errOf(await bob("POST", `/v1/workspaces/${w1}/members`, { role: "member", emails: ["d@example.test"] })),
      [429, "too_many_members"],
    );
    assert.deepEqual(await createWorkspace(bob, "W4"), [403, "invite_code_required"]);
  } finally {
    await h.close();
  }
});

test("DELETE /v1/me and POST /v1/internal/afk/can-delete block deletion during active subscription and allow after cancel", async () => {
  const token = "afk-delete-secret-token-for-tests-123456789";
  const h = await harness({ stripe: true, afkCanDeleteToken: token });
  try {
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const externalSub = "afk_usr_998877";
    const directory = (await h.object("DIRECTORY", "primary")) as {
      federatedAccount(issuer: string, externalSub: string, email: string, fallback: string): Promise<unknown>;
    };
    await directory.federatedAccount("https://afk.example.test", externalSub, "bob@example.test", "fallback_sub");

    const canDelete = (sub: string, authToken = token) =>
      h.fetch("/v1/internal/afk/can-delete", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ sub }),
      });

    // Auth failure
    assert.equal((await canDelete(bobTokens.subject, "wrong")).status, 401);
    assert.equal((await h.fetch("/v1/internal/afk/can-delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sub: bobTokens.subject }) })).status, 401);

    // Allowed before subscribing
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), { allowed: true });
    assert.deepEqual(await (await canDelete(externalSub)).json(), { allowed: true });

    // Subscribe
    const checkout = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const sub = h.stripe!.completeCheckout("live", checkout.session_id);
    await bob("POST", "/v1/billing/sync", { session_id: checkout.session_id });

    // AFK can-delete stays strictly read-only and blocks while subscription is active.
    h.stripe!.requests.length = 0;
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    assert.deepEqual(await (await canDelete(externalSub)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    assert.equal(
      h.stripe!.requests.some((r) => r.method === "DELETE"),
      false,
      "afk/can-delete must never cancel Stripe subscriptions",
    );

    // If Bob is sole owner of a shared workspace, DELETE /v1/me returns 409 sole_owner and NEVER touches Stripe.
    const member2Tokens = await h.login("member2");
    const sharedWs = (await createWorkspace(bob, "Shared")) as string;
    assert.equal((await bob("POST", `/v1/workspaces/${sharedWs}/members`, { role: "member", emails: ["member2@example.test"] })).status, 200);
    h.stripe!.requests.length = 0;
    assert.deepEqual(await errOf(await bob("DELETE", "/v1/me")), [409, "sole_owner"]);
    assert.equal(h.stripe!.requests.length, 0, "sole_owner pre-check must not call Stripe");
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(sub.id)!.status, "active");

    // Remove the other member so Bob is deletable again; set cancel_at_period_end=true and verify DELETE /v1/me cancels immediately.
    assert.equal((await bob("DELETE", `/v1/workspaces/${sharedWs}/members/${member2Tokens.subject}`)).status, 200);
    h.stripe!.setSubscription("live", { ...sub, cancel_at_period_end: true });
    h.stripe!.requests.length = 0;
    assert.deepEqual(await (await bob("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(sub.id)!.status, "canceled");
    assert.ok(
      h.stripe!.requests.some(
        (r) =>
          r.env === "live" &&
          r.method === "DELETE" &&
          r.path === `/v1/subscriptions/${sub.id}` &&
          r.idempotencyKey === `del-cancel:${bobTokens.subject}:${sub.id}`,
      ),
    );
    const dir = (await h.object("DIRECTORY", "primary")) as { billingCustomer(sub: string, env: string): Promise<string | null> };
    assert.equal(await dir.billingCustomer(bobTokens.subject, "live"), null);
  } finally {
    await h.close();
  }
});

test("dual-env isolation and admin billing-env scope enforcement", async () => {
  const h = await harness({ stripe: true });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);

    // Create scoped admin keys: one without `users`, one with `users`.
    const readKey = ((await (await admin("POST", "/v1/admin/keys/scoped", { name: "reader", scopes: ["read"] })).json()) as any).key as string;
    const usersKey = ((await (await admin("POST", "/v1/admin/keys/scoped", { name: "users-mgr", scopes: ["users"] })).json()) as any).key as string;

    const deniedRes = await h.fetchAdmin(`/v1/admin/users/${bobTokens.subject}/billing-env`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${readKey}` },
      body: JSON.stringify({ env: "test" }),
    });
    assert.equal(deniedRes.status, 403);
    assert.equal(((await deniedRes.json()) as any).error, "insufficient_scope");

    const allowedRes = await h.fetchAdmin(`/v1/admin/users/${bobTokens.subject}/billing-env`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${usersKey}` },
      body: JSON.stringify({ env: "test" }),
    });
    assert.equal(allowedRes.status, 200);
    assert.deepEqual(await allowedRes.json(), { sub: bobTokens.subject, billing_env: "test" });

    // Audit log records billing_env change.
    const audit = ((await (await admin("GET", "/v1/admin/audit")).json()) as any).audit as any[];
    assert.ok(audit.some((entry) => entry.action === "user.billing_env" && entry.detail === "test"));

    // Bob now uses test env, completely isolated from live.
    const testStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(testStatus.test_mode, true);

    const testCheckout = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    assert.ok(testCheckout.session_id.startsWith("cs_test_"));
    const testSub = h.stripe!.completeCheckout("test", testCheckout.session_id);
    assert.equal((await sendWebhook(h, "test", { id: "evt_test_1", type: "checkout.session.completed", data: { object: { id: testCheckout.session_id, subscription: testSub.id } } })).status, 200);

    assert.equal(((await (await bob("GET", "/v1/billing/status")).json()) as any).plan, "pro");
    assert.equal(h.stripe!.stores.get("live")!.customers.size, 0);
    assert.equal(h.stripe!.stores.get("test")!.customers.size, 1);

    // Clear override back to default live env: test subscription no longer grants Pro,
    // and DELETE /v1/me auto-cancels the old test subscription across envs.
    assert.equal((await admin("POST", `/v1/admin/users/${bobTokens.subject}/billing-env`, { env: null })).status, 200);
    const liveStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(liveStatus.test_mode, false);
    assert.equal(liveStatus.can_manage, false);
    assert.equal(liveStatus.plan, "free");
    assert.deepEqual(await (await bob("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("test")!.subscriptions.get(testSub.id)!.status, "canceled");

    // Real live subscription blocks switching user to test env (409 active_subscription);
    // DELETE /v1/me auto-cancels it and deletes cleanly.
    const daveTokens = await h.login("dave");
    const dave = h.as(daveTokens);
    const daveCheckout = (await (await dave("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const daveSub = h.stripe!.completeCheckout("live", daveCheckout.session_id);
    await dave("POST", "/v1/billing/sync", { session_id: daveCheckout.session_id });
    assert.deepEqual(
      await errOf(await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: "test" })),
      [409, "active_subscription"],
    );
    assert.equal(((await (await dave("GET", "/v1/billing/status")).json()) as any).plan, "pro");
    assert.deepEqual(await (await dave("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(daveSub.id)!.status, "canceled");
  } finally {
    await h.close();
  }
});

test("rejects open redirects, invalid plans, portal without customer, and duplicate subscriptions", async () => {
  const h = await harness({ stripe: true });
  try {
    const bob = h.as(await h.login("bob"));
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/portal", {})), [404, "no_billing_customer"]);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/checkout", { plan: "enterprise", interval: "month" })), [400, "invalid_plan"]);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "week" })), [400, "invalid_plan"]);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", return_url: "https://evil.example/steal" })), [400, "invalid_return_url"]);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/portal", { return_url: "javascript:alert(1)" })), [400, "invalid_return_url"]);

    const checkout = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    h.stripe!.completeCheckout("live", checkout.session_id);
    await bob("POST", "/v1/billing/sync", { session_id: checkout.session_id });

    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "year" })), [409, "already_subscribed"]);
  } finally {
    await h.close();
  }
});

test("pending checkout reuses same interval, expires old on interval switch, and blocks delete races", async () => {
  const token = "afk-delete-race-token-1234567890";
  const h = await harness({ stripe: true, afkCanDeleteToken: token });
  try {
    const canDelete = (sub: string) =>
      h.fetch("/v1/internal/afk/can-delete", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sub }),
      });

    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const first = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const second = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    assert.equal(second.session_id, first.session_id, "same interval reuses open checkout session");
    assert.equal(h.stripe!.stores.get("live")!.sessions.size, 1);

    // Switching interval expires the old open session and creates a new one.
    const switched = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "year" })).json()) as any;
    assert.notEqual(switched.session_id, first.session_id);
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(first.session_id)!.status, "expired");
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(switched.session_id)!.status, "open");

    // While checkout is still open, afk/can-delete fails closed.
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });

    // If paid in Stripe before webhook arrives, checkout returns 409 and can-delete stays read-only blocking;
    // DELETE /v1/me syncs, auto-cancels the subscription, and deletes cleanly.
    const paidSub = h.stripe!.completeCheckout("live", switched.session_id);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "year" })), [409, "already_subscribed"]);
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(paidSub.id)!.status, "active");
    assert.deepEqual(await (await bob("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(paidSub.id)!.status, "canceled");

    // Separate user: open (unpaid) checkout is expired on DELETE /v1/me and account is deleted cleanly.
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    const carolCheckout = (await (await carol("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    assert.deepEqual(await (await carol("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(carolCheckout.session_id)!.status, "expired");

    // Fail-closed when Stripe is unreachable during delete or can-delete check.
    const daveTokens = await h.login("dave");
    const dave = h.as(daveTokens);
    const daveCheckout = (await (await dave("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    h.stripe!.completeCheckout("live", daveCheckout.session_id);
    h.stripe!.setFail(true);
    assert.deepEqual(await errOf(await dave("DELETE", "/v1/me")), [502, "stripe_error"]);
    assert.deepEqual(await (await canDelete(daveTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    h.stripe!.setFail(false);
  } finally {
    await h.close();
  }
});

test("terminal state anti-regression, unknown price downgrade, multi-v1 signature, raw bytes BOM, and unmapped event retry", async () => {
  const h = await harness({ stripe: true });
  try {
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const checkout = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const sub = h.stripe!.completeCheckout("live", checkout.session_id, { status: "trialing" });

    // Multi-v1 header: one invalid v1 + one valid v1 succeeds, and `trialing` grants pro.
    const payload = JSON.stringify({ id: "evt_multi_v1", type: "checkout.session.completed", data: { object: { id: checkout.session_id, subscription: sub.id } } });
    const multiSig = await h.stripe!.signWebhook("live", payload, h.now(), ["aa".repeat(32)]);
    const multiRes = await sendWebhook(h, "live", JSON.parse(payload), multiSig);
    assert.equal(multiRes.status, 200);
    assert.equal(((await (await bob("GET", "/v1/billing/status")).json()) as any).plan, "pro");

    // Raw bytes signature verification preserves UTF-8 BOM bytes for HMAC (ignoreBOM: false strips BOM only after verification).
    const bomEvent = JSON.stringify({ id: "evt_bom_ok", type: "customer.subscription.updated", data: { object: { id: sub.id } } });
    const bomPayload = new TextEncoder().encode(`\uFEFF${bomEvent}`);
    const bomSig = await h.stripe!.signWebhook("live", bomPayload, h.now());
    const bomRes = await h.fetch("/v1/billing/webhook/live", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": bomSig },
      body: bomPayload,
    });
    assert.equal(bomRes.status, 200);
    assert.deepEqual(await bomRes.json(), { ok: true, sub: bobTokens.subject });

    // Price changing to unknown immediately revokes Pro while keeping active billing status (can-delete blocks).
    h.stripe!.setSubscription("live", { ...sub, status: "active", price_id: "price_unknown_changed" });
    await sendWebhook(h, "live", { id: "evt_price_unk", type: "customer.subscription.updated", data: { object: { id: sub.id } } });
    const downgraded = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(downgraded.plan, "free");
    assert.equal(downgraded.subscription.plan, "unknown");
    assert.equal(downgraded.subscription.status, "active");

    // Terminal state `canceled` cannot be reverted to `active` by a stale sync.
    const dir = (await h.object("DIRECTORY", "primary")) as {
      billingApplyStripeSync(input: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    await dir.billingApplyStripeSync({
      env: "live",
      eventId: "evt_term_cancel",
      subscriptionId: sub.id,
      customerId: sub.customer,
      metadataSub: bobTokens.subject,
      plan: "pro",
      interval: "month",
      status: "canceled",
      currentPeriodEnd: h.now(),
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: h.now(),
    });
    const revert = await dir.billingApplyStripeSync({
      env: "live",
      eventId: "evt_term_stale",
      subscriptionId: sub.id,
      customerId: sub.customer,
      metadataSub: bobTokens.subject,
      plan: "pro",
      interval: "month",
      status: "active",
      currentPeriodEnd: h.now() + 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
    });
    assert.deepEqual(
      { ok: revert.ok, ignored: revert.ignored, reason: revert.reason },
      { ok: true, ignored: true, reason: "terminal_state" },
    );
    const finalStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(finalStatus.plan, "free");
    assert.equal(finalStatus.subscription.status, "canceled");

    // Unmapped customer does not burn event_id: succeeds on redelivery after mapping exists.
    const eveTokens = await h.login("eve");
    const eve = h.as(eveTokens);
    const orphanCus = "cus_live_orphan_999";
    const orphanSub = {
      id: "sub_live_orphan_999",
      customer: orphanCus,
      status: "active",
      price_id: "price_live_pro_month",
      current_period_end: h.now() + 30 * 86400,
      cancel_at: null,
      cancel_at_period_end: false,
      ended_at: null,
      metadata: {},
    };
    h.stripe!.setSubscription("live", orphanSub);
    const firstDelivery = await sendWebhook(h, "live", {
      id: "evt_unmapped_retry",
      type: "customer.subscription.created",
      data: { object: { id: orphanSub.id } },
    });
    assert.deepEqual(await firstDelivery.json(), { ok: true, ignored: true, reason: "customer_unmapped" });
    await (dir as any).billingSetCustomer(eveTokens.subject, "live", orphanCus);
    const retryDelivery = await sendWebhook(h, "live", {
      id: "evt_unmapped_retry",
      type: "customer.subscription.created",
      data: { object: { id: orphanSub.id } },
    });
    assert.deepEqual(await retryDelivery.json(), { ok: true, sub: eveTokens.subject });
    assert.equal(((await (await eve("GET", "/v1/billing/status")).json()) as any).plan, "pro");
  } finally {
    await h.close();
  }
});

test("rig cap 31st rejected, sync checks client_reference_id, referral rejects pro, and subscription list paginates past 20", async () => {
  const h = await harness({ stripe: true });
  try {
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);

    const checkout = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const customerId = h.stripe!.stores.get("live")!.sessions.get(checkout.session_id)!.customer;

    // Seed 24 canceled subscriptions before 1 active subscription so pagination must advance past page 1 (limit=20).
    for (let i = 1; i <= 24; i++) {
      h.stripe!.setSubscription("live", {
        id: `sub_hist_${String(i).padStart(2, "0")}`,
        customer: customerId,
        status: "canceled",
        price_id: "price_live_pro_month",
        current_period_end: h.now() - i * 86400,
        cancel_at: null,
        cancel_at_period_end: false,
        ended_at: h.now() - i * 86400,
        metadata: { monoid_sub: bobTokens.subject },
      });
    }
    h.stripe!.completeCheckout("live", checkout.session_id);
    const synced = (await (await bob("POST", "/v1/billing/sync", {})).json()) as any;
    assert.equal(synced.plan, "pro", "paginated sync finds active subscription past 20 canceled rows");

    // 31st rig rejected with too_many_rigs.
    const ws = (await createWorkspace(bob, "RigsWs")) as string;
    const directory = (await h.object("DIRECTORY", "primary")) as { fillRigs(workspace: string, n: number): Promise<void> };
    await directory.fillRigs(ws, PLANS.pro.rigs - 1);
    assert.equal(await enrollStation(h, bob, ws, true), 200, "30th rig allowed on pro");
    assert.deepEqual(await enrollStation(h, bob, ws, true), [429, "too_many_rigs"]);

    // Pro account cannot claim a free referral code.
    const refCode = ((await (await carol("GET", "/v1/me/referral")).json()) as { code: string }).code;
    assert.deepEqual(await errOf(await bob("POST", "/v1/me/referral/claim", { code: refCode })), [403, "referral_ineligible"]);

    // /v1/billing/sync rejects mismatched client_reference_id even when customer matches.
    const badSessId = "cs_live_wrong_ref";
    h.stripe!.stores.get("live")!.sessions.set(badSessId, {
      id: badSessId,
      url: "https://checkout.stripe.example/pay/bad",
      customer: customerId,
      subscription: null,
      client_reference_id: carolTokens.subject,
      price_id: "price_live_pro_month",
      success_url: `${h.origin}/account?billing=success`,
      cancel_url: `${h.origin}/account?billing=cancel`,
      status: "complete",
      expires_at: h.now() + 86400,
    });
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/sync", { session_id: badSessId })), [403, "forbidden"]);
  } finally {
    await h.close();
  }
});

test("concurrent checkout mutex, creating lease blocks delete, missing STRIPE_CONFIG fail-closed, >100 sub truncation, and optimistic version conflict", async () => {
  const token = "afk-r2-test-token-1234567890";
  const h = await harness({ stripe: true, afkCanDeleteToken: token });
  try {
    const canDelete = (sub: string) =>
      h.fetch("/v1/internal/afk/can-delete", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sub }),
      });

    // 1. Truly concurrent checkout calls create at most 1 Stripe Checkout session.
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const [r1, r2] = await Promise.all([
      bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" }),
      bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.ok(statuses[0] === 200 || statuses[0] === 409, `unexpected first status: ${statuses[0]}`);
    assert.equal(statuses[1] === 200 || statuses[1] === 409, true, `unexpected second status: ${statuses[1]}`);
    assert.ok(statuses.includes(200), "at least one concurrent checkout succeeds");
    assert.equal(h.stripe!.stores.get("live")!.sessions.size, 1, "only one Stripe session created under concurrency");
    if (r1.status === 409) assert.equal(((await r1.json()) as any).error, "checkout_in_progress");
    if (r2.status === 409) assert.equal(((await r2.json()) as any).error, "checkout_in_progress");

    // 2. can-delete stays read-only blocking after payment; DELETE /v1/me auto-cancels and deletes cleanly.
    const firstSessId = [...h.stripe!.stores.get("live")!.sessions.keys()][0]!;
    const bobPaidSub = h.stripe!.completeCheckout("live", firstSessId);
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    assert.deepEqual(await (await bob("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(bobPaidSub.id)!.status, "canceled");

    // 3. Active 'creating' lease blocks concurrent checkout and both deletion paths.
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    const dir = (await h.object("DIRECTORY", "primary")) as any;
    const lease = await dir.billingReserveCheckout(carolTokens.subject, "live", "pro", "month", "price_live_pro_month");
    assert.equal(lease.kind, "reserved");
    assert.deepEqual(await errOf(await carol("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })), [
      409,
      "checkout_in_progress",
    ]);
    assert.deepEqual(await errOf(await carol("DELETE", "/v1/me")), [409, "active_subscription"]);
    assert.deepEqual(await (await canDelete(carolTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    await dir.billingReleasePendingCheckout(carolTokens.subject, "live", lease.leaseId);
    assert.deepEqual(await (await carol("DELETE", "/v1/me")).json(), { deleted: true });

    // 4. Optimistic concurrency version conflict refuses stale overwrite and does not burn event_id.
    const eveTokens = await h.login("eve");
    const eveCus = "cus_live_occ_1";
    const eveSub = "sub_live_occ_1";
    await dir.billingSetCustomer(eveTokens.subject, "live", eveCus);
    const v1 = await dir.billingApplyStripeSync({
      env: "live",
      eventId: "evt_occ_1",
      subscriptionId: eveSub,
      customerId: eveCus,
      metadataSub: eveTokens.subject,
      plan: "pro",
      interval: "month",
      status: "trialing",
      currentPeriodEnd: h.now() + 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
      expectedVersion: 0,
    });
    assert.equal(v1.sync_version, 1);
    const v2 = await dir.billingApplyStripeSync({
      env: "live",
      eventId: "evt_occ_2",
      subscriptionId: eveSub,
      customerId: eveCus,
      metadataSub: eveTokens.subject,
      plan: "pro",
      interval: "year",
      status: "active",
      currentPeriodEnd: h.now() + 365 * 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
      expectedVersion: 1,
    });
    assert.equal(v2.sync_version, 2);
    const stale = await dir.billingApplyStripeSync({
      env: "live",
      eventId: "evt_occ_stale",
      subscriptionId: eveSub,
      customerId: eveCus,
      metadataSub: eveTokens.subject,
      plan: "pro",
      interval: "month",
      status: "past_due",
      currentPeriodEnd: h.now() + 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
      expectedVersion: 1,
    });
    assert.deepEqual(
      { ok: stale.ok, conflict: stale.conflict, sync_version: stale.sync_version },
      { ok: true, conflict: true, sync_version: 2 },
    );
    const eveStatus = (await (await h.as(eveTokens)("GET", "/v1/billing/status")).json()) as any;
    assert.equal(eveStatus.subscription.status, "active");
    assert.equal(eveStatus.subscription.interval, "year");

    // 5. >100 subscriptions triggers truncation error (fail-closed on sync, delete, can-delete).
    const frankTokens = await h.login("frank");
    const frank = h.as(frankTokens);
    const frankCheckout = (await (await frank("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const frankCus = h.stripe!.stores.get("live")!.sessions.get(frankCheckout.session_id)!.customer;
    // Expire checkout session so listCustomerSubscriptions truncation is hit directly.
    h.stripe!.stores.get("live")!.sessions.get(frankCheckout.session_id)!.status = "expired";
    for (let i = 1; i <= 105; i++) {
      h.stripe!.setSubscription("live", {
        id: `sub_trunc_${String(i).padStart(3, "0")}`,
        customer: frankCus,
        status: "canceled",
        price_id: "price_live_pro_month",
        current_period_end: h.now() - i * 86400,
        cancel_at: null,
        cancel_at_period_end: false,
        ended_at: h.now() - i * 86400,
        metadata: { monoid_sub: frankTokens.subject },
      });
    }
    assert.deepEqual(await errOf(await frank("POST", "/v1/billing/sync", {})), [502, "stripe_error"]);
    assert.deepEqual(await errOf(await frank("DELETE", "/v1/me")), [502, "stripe_error"]);
    assert.deepEqual(await (await canDelete(frankTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
  } finally {
    await h.close();
  }

  // 6. Unconfigured STRIPE_CONFIG allows normal user deletion, but fails closed for users with billing_customers.
  const h2 = await harness({ afkCanDeleteToken: token });
  try {
    const canDelete2 = (sub: string) =>
      h2.fetch("/v1/internal/afk/can-delete", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sub }),
      });
    const plainTokens = await h2.login("alice");
    const plain = h2.as(plainTokens);
    assert.deepEqual(await (await canDelete2(plainTokens.subject)).json(), { allowed: true });
    assert.deepEqual(await (await plain("DELETE", "/v1/me")).json(), { deleted: true });

    const billedTokens = await h2.login("bob");
    const billed = h2.as(billedTokens);
    const dir2 = (await h2.object("DIRECTORY", "primary")) as any;
    await dir2.billingSetCustomer(billedTokens.subject, "live", "cus_live_legacy_1");
    assert.deepEqual(await (await canDelete2(billedTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h2.origin}/account`,
    });
    assert.deepEqual(await errOf(await billed("DELETE", "/v1/me")), [502, "stripe_error"]);
  } finally {
    await h2.close();
  }
});

test("R3: open pending checkout blocks deleteAccount/afkCanDelete, deleted user rejects billing writes, and leaving live env checks live state", async () => {
  const h = await harness({ stripe: true });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const dir = (await h.object("DIRECTORY", "primary")) as any;

    // 1. Unexpired 'open' pending checkout blocks deleteAccount & afkCanDelete even directly on DO.
    await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" });
    const delBlocked = await dir.billingCallOutcome("deleteAccount", [bobTokens.subject]);
    assert.deepEqual({ ok: delBlocked.ok, status: delBlocked.status, error: delBlocked.error }, { ok: false, status: 409, error: "active_subscription" });
    assert.equal(await dir.afkCanDelete(bobTokens.subject), false);

    // 2. Open live checkout blocks switching user to test env.
    assert.deepEqual(
      await errOf(await admin("POST", `/v1/admin/users/${bobTokens.subject}/billing-env`, { env: "test" })),
      [409, "active_subscription"],
    );

    // 3. Deleted user cannot reserve checkout or bind a Stripe customer.
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    assert.deepEqual(await (await carol("DELETE", "/v1/me")).json(), { deleted: true });
    const reserveDeleted = await dir.billingCallOutcome("billingReserveCheckout", [carolTokens.subject, "live", "pro", "month", "price_live_pro_month"]);
    assert.deepEqual({ ok: reserveDeleted.ok, status: reserveDeleted.status, error: reserveDeleted.error }, { ok: false, status: 404, error: "user_not_found" });
    const customerDeleted = await dir.billingCallOutcome("billingSetCustomer", [carolTokens.subject, "live", "cus_ghost_1"]);
    assert.deepEqual({ ok: customerDeleted.ok, status: customerDeleted.status, error: customerDeleted.error }, { ok: false, status: 404, error: "user_not_found" });
  } finally {
    await h.close();
  }

  // 4. default_env === "test": active live subscription blocks clearing billing_env to null (falls back to test).
  const hTestDefault = await harness({ stripe: { defaultEnv: "test" } });
  try {
    const admin = hTestDefault.as(await hTestDefault.login("alice"), "admin");
    const daveTokens = await hTestDefault.login("dave");
    const dave = hTestDefault.as(daveTokens);
    assert.equal((await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: "live" })).status, 200);
    const checkout = (await (await dave("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    hTestDefault.stripe!.completeCheckout("live", checkout.session_id);
    // Unsynced payment on live still blocks clearing back to default test env.
    assert.deepEqual(
      await errOf(await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: null })),
      [409, "active_subscription"],
    );
    // Once synced, active live subscription also blocks clearing back to default test env.
    await dave("POST", "/v1/billing/sync", { session_id: checkout.session_id });
    assert.deepEqual(
      await errOf(await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: null })),
      [409, "active_subscription"],
    );
  } finally {
    await hTestDefault.close();
  }
});

test("R5: reserveCheckout rejects stale env, finalizePendingCheckout rejects deleted user, and live customer-only env switch checks Stripe", async () => {
  const h = await harness({ stripe: true });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bobTokens = await h.login("bob");
    const dir = (await h.object("DIRECTORY", "primary")) as any;

    // 1. User switches from live to test; a stale reserveCheckout("live") must fail 409 billing_env_changed without writing a live row.
    assert.equal((await admin("POST", `/v1/admin/users/${bobTokens.subject}/billing-env`, { env: "test" })).status, 200);
    const staleReserve = await dir.billingCallOutcome("billingReserveCheckout", [bobTokens.subject, "live", "pro", "month", "price_live_pro_month"]);
    assert.deepEqual(
      { ok: staleReserve.ok, status: staleReserve.status, error: staleReserve.error },
      { ok: false, status: 409, error: "billing_env_changed" },
    );
    assert.equal(await dir.billingPendingCheckout(bobTokens.subject, "live"), null);

    // 2. Deleted user calling finalizePendingCheckout returns 404 user_not_found.
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    assert.deepEqual(await (await carol("DELETE", "/v1/me")).json(), { deleted: true });
    const finalizeDeleted = await dir.billingCallOutcome("billingFinalizePendingCheckout", [
      carolTokens.subject,
      "live",
      {
        attemptId: "attempt_ghost_1",
        plan: "pro",
        interval: "month",
        priceId: "price_live_pro_month",
        sessionId: "cs_ghost_1",
        url: "https://checkout.stripe.example/pay/cs_ghost_1",
        expiresAt: h.now() + 3600,
      },
    ]);
    assert.deepEqual(
      { ok: finalizeDeleted.ok, status: finalizeDeleted.status, error: finalizeDeleted.error },
      { ok: false, status: 404, error: "user_not_found" },
    );
  } finally {
    await h.close();
  }

  // 3. default_env === "test" with only a live customer (no pending checkout): clearing billing_env to null must re-fetch live subscriptions and fail closed on Stripe outage.
  const hTestDefault = await harness({ stripe: { defaultEnv: "test" } });
  try {
    const admin = hTestDefault.as(await hTestDefault.login("alice"), "admin");
    const daveTokens = await hTestDefault.login("dave");
    const dir = (await hTestDefault.object("DIRECTORY", "primary")) as any;
    assert.equal((await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: "live" })).status, 200);
    await dir.billingSetCustomer(daveTokens.subject, "live", "cus_live_only_1");
    assert.equal(await dir.billingPendingCheckout(daveTokens.subject, "live"), null);

    hTestDefault.stripe!.requests.length = 0;
    hTestDefault.stripe!.setFail(true);
    assert.deepEqual(
      await errOf(await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: null })),
      [502, "stripe_error"],
    );
    assert.ok(
      hTestDefault.stripe!.requests.some((r) => r.env === "live" && r.method === "GET" && r.path === "/v1/subscriptions"),
      `expected live GET /v1/subscriptions check on outage, got ${JSON.stringify(hTestDefault.stripe!.requests)}`,
    );
    assert.equal(await dir.billingUserEnv(daveTokens.subject), "live");

    hTestDefault.stripe!.requests.length = 0;
    hTestDefault.stripe!.setFail(false);
    assert.equal((await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: null })).status, 200);
    assert.ok(
      hTestDefault.stripe!.requests.some((r) => r.env === "live" && r.method === "GET" && r.path === "/v1/subscriptions"),
      `expected live GET /v1/subscriptions check before clearing env, got ${JSON.stringify(hTestDefault.stripe!.requests)}`,
    );
    assert.equal(await dir.billingUserEnv(daveTokens.subject), null);
  } finally {
    await hTestDefault.close();
  }
});

test("final audit: strict Stripe key/price validation, default_env off, expected quote guard, non-terminal statuses, paused/resumed webhooks, /account URLs, and beta referral eligibility", async () => {
  // 1. parseStripeConfig validation matrix.
  const baseLive = {
    secret_key: "sk_live_abc",
    webhook_secret: "whsec_live_1",
    prices: {
      pro_monthly: "price_live_pm",
      pro_yearly: "price_live_py",
      team_monthly: "price_live_tm",
      team_yearly: "price_live_ty",
    },
  };
  const baseTest = {
    secret_key: "sk_test_abc",
    webhook_secret: "whsec_test_1",
    prices: {
      pro_monthly: "price_test_pm",
      pro_yearly: "price_test_py",
      team_monthly: "price_test_tm",
      team_yearly: "price_test_ty",
    },
  };
  const parse = (cfg: unknown) => parseStripeConfig({ STRIPE_CONFIG: JSON.stringify(cfg) });
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, secret_key: "rk_live_abc" } } })?.envs.live?.livemode, true);
  assert.equal(parse({ default_env: "test", envs: { test: { ...baseTest, secret_key: "rk_test_abc" } } })?.envs.test?.livemode, false);
  assert.equal(parse({ default_env: "test", envs: { test: { ...baseTest, secret_key: "rk_live_abc" } } }), null);
  assert.equal(parse({ default_env: "test", envs: { test: { ...baseTest, secret_key: "sk_live_abc" } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, secret_key: "sk_test_abc" } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, secret_key: "rk_test_abc" } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, secret_key: "pk_live_abc" } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, webhook_secret: "   " } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, prices: { ...baseLive.prices, pro_yearly: "price_live_pm" } } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, prices: { ...baseLive.prices, team_monthly: "price_live_pm" } } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, prices: { ...baseLive.prices, pro_monthly: "prod_1" } } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, prices: { pro_monthly: "price_1", pro_yearly: "price_2" } } } }), null);
  assert.equal(parse({ default_env: "off", envs: { test: baseTest } })?.default_env, "off");

  // 2. rk_live_ restricted key reports test_mode: false and default checkout URLs use /account.
  const hRk = await harness({ stripe: { secretKeys: { live: "rk_live_testkey123" } } });
  try {
    const bobTokens = await hRk.login("bob");
    const bob = hRk.as(bobTokens);
    const status = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(status.enabled, true);
    assert.equal(status.test_mode, false);

    // expected_env / expected_amount_cents / expected_currency mismatches fail before any Stripe call.
    hRk.stripe!.requests.length = 0;
    assert.deepEqual(
      await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", expected_env: "test" })),
      [409, "billing_env_changed"],
    );
    assert.deepEqual(
      await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", expected_amount_cents: 9900 })),
      [409, "billing_env_changed"],
    );
    assert.deepEqual(
      await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", expected_currency: "eur" })),
      [409, "billing_env_changed"],
    );
    assert.equal(hRk.stripe!.requests.length, 0);

    // Valid checkout writes /account?billing=success&session_id={CHECKOUT_SESSION_ID} and /account?billing=cancel&attempt_id=...
    const checkout = (await (await bob("POST", "/v1/billing/checkout", {
      plan: "pro",
      interval: "month",
      expected_env: "live",
      expected_amount_cents: 800,
      expected_currency: "usd",
    })).json()) as any;
    assert.equal(typeof checkout.attempt_id, "string");
    assert.ok(checkout.attempt_id.length > 0);
    const storedSess = hRk.stripe!.stores.get("live")!.sessions.get(checkout.session_id)!;
    assert.equal(storedSess.success_url, `${hRk.origin}/account?billing=success&session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(storedSess.cancel_url, `${hRk.origin}/account?billing=cancel&attempt_id=${encodeURIComponent(checkout.attempt_id)}`);
  } finally {
    await hRk.close();
  }

  // 3. default_env: "off" hides billing from regular users while allowing explicit test override.
  const hOff = await harness({ stripe: { defaultEnv: "off", envs: ["test"] } });
  try {
    const admin = hOff.as(await hOff.login("alice"), "admin");
    const bobTokens = await hOff.login("bob");
    const bob = hOff.as(bobTokens);
    const carolTokens = await hOff.login("carol");
    const carol = hOff.as(carolTokens);

    const bobOffStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(bobOffStatus.enabled, false);
    assert.equal(bobOffStatus.test_mode, false);
    assert.deepEqual(bobOffStatus.offers, []);
    assert.equal(bobOffStatus.can_manage, false);
    assert.equal(bobOffStatus.has_any_non_terminal, false);
    assert.equal(bobOffStatus.has_any_non_terminal_subscription, false);
    assert.deepEqual(
      await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })),
      [503, "billing_not_configured"],
    );

    assert.equal((await admin("POST", `/v1/admin/users/${carolTokens.subject}/billing-env`, { env: "test" })).status, 200);
    const carolTestStatus = (await (await carol("GET", "/v1/billing/status")).json()) as any;
    assert.equal(carolTestStatus.enabled, true);
    assert.equal(carolTestStatus.test_mode, true);
    assert.equal(carolTestStatus.has_any_non_terminal, false);
    assert.equal(carolTestStatus.has_any_non_terminal_subscription, false);
    assert.equal(carolTestStatus.offers.length, 4);

    // Even when default_env === "off", DELETE /v1/me auto-cancels an existing test subscription because test env is configured.
    const carolCo = (await (await carol("POST", "/v1/billing/checkout", { plan: "team", interval: "month" })).json()) as any;
    const carolPendingStatus = (await (await carol("GET", "/v1/billing/status")).json()) as any;
    assert.equal(carolPendingStatus.has_any_non_terminal, true);
    assert.equal(carolPendingStatus.has_any_non_terminal_subscription, false);
    const carolSub = hOff.stripe!.completeCheckout("test", carolCo.session_id);
    await carol("POST", "/v1/billing/sync", { session_id: carolCo.session_id });
    const carolActiveStatus = (await (await carol("GET", "/v1/billing/status")).json()) as any;
    assert.equal(carolActiveStatus.plan, "team");
    assert.equal(carolActiveStatus.has_any_non_terminal, true);
    assert.equal(carolActiveStatus.has_any_non_terminal_subscription, true);
    // Even if Bob has a test subscription while default_env === "off", both cross-env flags report true.
    const offDir = (await hOff.object("DIRECTORY", "primary")) as any;
    await offDir.billingSetCustomer(bobTokens.subject, "test", "cus_bob_off_test");
    await offDir.billingApplyStripeSync({
      env: "test",
      eventId: "evt_bob_off_test",
      subscriptionId: "sub_bob_off_test",
      customerId: "cus_bob_off_test",
      metadataSub: bobTokens.subject,
      plan: "pro",
      interval: "month",
      status: "active",
      currentPeriodEnd: hOff.now() + 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
    });
    const bobSubOffStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(bobSubOffStatus.has_any_non_terminal, true);
    assert.equal(bobSubOffStatus.has_any_non_terminal_subscription, true);
    assert.deepEqual(await (await carol("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(hOff.stripe!.stores.get("test")!.subscriptions.get(carolSub.id)!.status, "canceled");
  } finally {
    await hOff.close();
  }

  // 4. Non-terminal statuses (incomplete, unpaid, paused) do not grant Pro, block checkout/delete/can-delete,
  // and customer.subscription.paused / resumed webhooks trigger authoritative re-fetch.
  const token = "afk-r5-final-token-1234567890";
  const hStatus = await harness({ stripe: true, afkCanDeleteToken: token });
  try {
    const canDelete = (sub: string) =>
      hStatus.fetch("/v1/internal/afk/can-delete", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sub }),
      });

    for (const status of ["incomplete", "unpaid", "paused"] as const) {
      const userTokens = await hStatus.login(`u-${status}`);
      const user = hStatus.as(userTokens);
      const co = (await (await user("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
      const sub = hStatus.stripe!.completeCheckout("live", co.session_id, { status });
      const wh = await sendWebhook(hStatus, "live", {
        id: `evt_nt_${status}`,
        type: status === "paused" ? "customer.subscription.paused" : "customer.subscription.updated",
        data: { object: { id: sub.id } },
      });
      assert.equal(wh.status, 200);
      assert.equal(((await wh.json()) as any).ignored, undefined);

      const st = (await (await user("GET", "/v1/billing/status")).json()) as any;
      assert.equal(st.plan, "free", `${status} must not grant Pro`);
      assert.equal(st.subscription?.status, status);
      assert.deepEqual(
        await errOf(await user("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })),
        [409, "already_subscribed"],
      );
      assert.deepEqual(await (await canDelete(userTokens.subject)).json(), {
        allowed: false,
        billing_portal_url: `${hStatus.origin}/account`,
      });

      if (status === "paused") {
        // Resumed webhook restores active Pro entitlement.
        sub.status = "active";
        const whResumed = await sendWebhook(hStatus, "live", {
          id: "evt_resumed_1",
          type: "customer.subscription.resumed",
          data: { object: { id: sub.id } },
        });
        assert.equal(whResumed.status, 200);
        assert.equal(((await (await user("GET", "/v1/billing/status")).json()) as any).plan, "pro");
      }

      // DELETE /v1/me auto-cancels non-terminal statuses (incomplete, unpaid, paused->active) and deletes cleanly.
      assert.deepEqual(await (await user("DELETE", "/v1/me")).json(), { deleted: true });
      assert.equal(hStatus.stripe!.stores.get("live")!.subscriptions.get(sub.id)!.status, "canceled");
    }

    // 5. Beta user referral eligibility is unchanged (still allowed to claim referral before enrolling a station).
    const admin = hStatus.as(await hStatus.login("alice"), "admin");
    const inviterTokens = await hStatus.login("inviter");
    const inviter = hStatus.as(inviterTokens);
    const refCode = ((await (await inviter("GET", "/v1/me/referral")).json()) as { code: string }).code;
    const betaTokens = await hStatus.login("beta-ref");
    const betaUser = hStatus.as(betaTokens);
    assert.equal((await admin("POST", `/v1/admin/users/${betaTokens.subject}/beta`, { on: true })).status, 200);
    const claimRes = await betaUser("POST", "/v1/me/referral/claim", { code: refCode });
    assert.equal(claimRes.status, 200);
    assert.equal(((await claimRes.json()) as any).ok, true);
  } finally {
    await hStatus.close();
  }
});

test("R3 final: incomplete keeps open pending_checkout reusable, and sync { cancel: true } expires session and unblocks deletion", async () => {
  const token = "afk-r3-cancel-token-1234567890";
  const h = await harness({ stripe: true, afkCanDeleteToken: token });
  try {
    const canDelete = (sub: string) =>
      h.fetch("/v1/internal/afk/can-delete", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sub }),
      });

    const userTokens = await h.login("inc-user");
    const user = h.as(userTokens);
    const co = (await (await user("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const store = h.stripe!.stores.get("live")!;
    const sess = store.sessions.get(co.session_id)!;
    // Keep checkout session open while Stripe emits an incomplete subscription.
    const incSub = {
      id: "sub_live_incomplete_open_1",
      customer: sess.customer,
      status: "incomplete",
      price_id: sess.price_id,
      current_period_end: h.now() + 30 * 86400,
      cancel_at: null,
      cancel_at_period_end: false,
      ended_at: null,
      metadata: { monoid_sub: userTokens.subject },
    };
    h.stripe!.setSubscription("live", incSub);
    sess.subscription = incSub.id;

    const wh = await sendWebhook(h, "live", {
      id: "evt_inc_open_1",
      type: "customer.subscription.created",
      data: { object: { id: incSub.id } },
    });
    assert.equal(wh.status, 200);

    // Status keeps pending_checkout (with attempt_id) visible and checkout reuses the exact open session.
    const st1 = (await (await user("GET", "/v1/billing/status")).json()) as any;
    assert.equal(st1.plan, "free");
    assert.equal(st1.subscription?.status, "incomplete");
    assert.equal(typeof st1.pending_checkout?.attempt_id, "string");
    assert.ok(st1.pending_checkout.attempt_id.length > 0);
    const attemptId = st1.pending_checkout.attempt_id as string;
    assert.deepEqual(st1.pending_checkout, { attempt_id: attemptId, plan: "pro", interval: "month", expires_at: sess.expires_at });

    // Stale/missing expected_attempt_id on checkout fails 409 billing_env_changed before calling Stripe.
    h.stripe!.requests.length = 0;
    assert.deepEqual(
      await errOf(await user("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", expected_attempt_id: "stale_attempt_id" })),
      [409, "billing_env_changed"],
    );
    assert.equal(h.stripe!.requests.length, 0);
    assert.equal(store.sessions.get(co.session_id)!.status, "open");

    // Matching expected_attempt_id reuses the exact open session.
    const reused = (await (await user("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", expected_attempt_id: attemptId })).json()) as any;
    assert.equal(reused.session_id, co.session_id);
    assert.equal(reused.url, co.url);

    // Pre-delete hook blocks deletion while incomplete checkout is still open.
    assert.deepEqual(await (await canDelete(userTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });

    // sync { cancel: true } without attempt_id or with stale attempt_id does NOT expire session and returns current pending_checkout.
    h.stripe!.requests.length = 0;
    const cancelMissing = (await (await user("POST", "/v1/billing/sync", { cancel: true })).json()) as any;
    assert.equal(h.stripe!.requests.length, 0);
    assert.equal(store.sessions.get(co.session_id)!.status, "open");
    assert.deepEqual(cancelMissing.pending_checkout, { attempt_id: attemptId, plan: "pro", interval: "month", expires_at: sess.expires_at });

    h.stripe!.requests.length = 0;
    const cancelStale = (await (await user("POST", "/v1/billing/sync", { cancel: true, attempt_id: "stale_attempt_id" })).json()) as any;
    assert.equal(h.stripe!.requests.length, 0);
    assert.equal(store.sessions.get(co.session_id)!.status, "open");
    assert.deepEqual(cancelStale.pending_checkout, { attempt_id: attemptId, plan: "pro", interval: "month", expires_at: sess.expires_at });

    // Explicit cancel with matching attempt_id expires session, clears pending_checkout,
    // syncs incomplete -> incomplete_expired, and unblocks account deletion.
    const canceled = (await (await user("POST", "/v1/billing/sync", { cancel: true, attempt_id: attemptId })).json()) as any;
    assert.equal(store.sessions.get(co.session_id)!.status, "expired");
    assert.equal(canceled.pending_checkout, null);
    assert.equal(canceled.subscription?.status, "incomplete_expired");
    assert.deepEqual(await (await canDelete(userTokens.subject)).json(), { allowed: true });
  } finally {
    await h.close();
  }
});

test("dual paid tiers: team caps/offers, team > pro precedence, plan-switch pending checkout, and missing-env delete fail-closed", async () => {
  const h = await harness({ stripe: true });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);

    // 1. Switching pending checkout from pro -> team (same interval) expires old session and uses team price.
    const proCo = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as {
      session_id: string;
      url: string;
    };
    const stPro = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(stPro.pending_checkout?.plan, "pro");
    assert.equal(stPro.pending_checkout?.interval, "month");

    const teamCo = (await (await bob("POST", "/v1/billing/checkout", { plan: "team", interval: "month" })).json()) as {
      session_id: string;
      url: string;
    };
    assert.notEqual(teamCo.session_id, proCo.session_id, "switching pro -> team must not reuse pro checkout");
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(proCo.session_id)!.status, "expired");
    const teamSess = h.stripe!.stores.get("live")!.sessions.get(teamCo.session_id)!;
    assert.equal(teamSess.price_id, "price_live_team_month");
    assert.equal(teamSess.status, "open");

    const stTeamPending = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(stTeamPending.pending_checkout?.plan, "team");

    // 2. Switching back team -> pro (same interval) expires team session; then switch to team and verify reuse.
    const proAgainCo = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as {
      session_id: string;
      attempt_id: string;
    };
    assert.notEqual(proAgainCo.session_id, teamCo.session_id, "switching team -> pro must not reuse team checkout");
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(teamCo.session_id)!.status, "expired");
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(proAgainCo.session_id)!.price_id, "price_live_pro_month");
    const teamCo2 = (await (await bob("POST", "/v1/billing/checkout", { plan: "team", interval: "month" })).json()) as {
      session_id: string;
      attempt_id: string;
    };
    assert.notEqual(teamCo2.session_id, proAgainCo.session_id);
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(proAgainCo.session_id)!.status, "expired");
    const teamReuse = (await (await bob("POST", "/v1/billing/checkout", { plan: "team", interval: "month" })).json()) as {
      session_id: string;
      attempt_id: string;
    };
    assert.equal(teamReuse.session_id, teamCo2.session_id);
    assert.equal(teamReuse.attempt_id, teamCo2.attempt_id);

    // 3. Complete team checkout and verify team quotas (10 ws, 20 members, 30 stations, 30 rigs) + admin views.
    const teamSub = h.stripe!.completeCheckout("live", teamCo2.session_id);
    const syncRes = await bob("POST", "/v1/billing/sync", { session_id: teamCo2.session_id });
    assert.equal(syncRes.status, 200);
    const teamStatus = (await syncRes.json()) as any;
    assert.equal(teamStatus.plan, "team");
    assert.deepEqual(teamStatus.limits, { ...PLANS.team });
    assert.equal(teamStatus.subscription.plan, "team");

    const wsIds: string[] = [];
    for (let i = 1; i <= PLANS.team.workspaces; i++) {
      const id = await createWorkspace(bob, `Team${i}`);
      assert.equal(typeof id, "string", `team workspace ${i} created`);
      wsIds.push(id as string);
    }
    assert.deepEqual(await createWorkspace(bob, "Team11"), [429, "too_many_workspaces"]);

    const ws = wsIds[0]!;
    const memberEmails = Array.from({ length: PLANS.team.members - 1 }, (_, i) => `t${i + 1}@example.test`);
    assert.equal((await bob("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: memberEmails })).status, 200);
    assert.deepEqual(
      await errOf(await bob("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["t20@example.test"] })),
      [429, "too_many_members"],
    );

    const directory = (await h.object("DIRECTORY", "primary")) as {
      fillStations(workspace: string, n: number): Promise<void>;
      fillRigs(workspace: string, n: number): Promise<void>;
      billingApplyStripeSync(input: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    await directory.fillStations(ws, PLANS.team.stations - 1);
    assert.equal(await enrollStation(h, bob, ws), 200, "30th station allowed on team");
    assert.deepEqual(await enrollStation(h, bob, ws), [429, "too_many_stations"]);
    await directory.fillRigs(ws, PLANS.team.rigs - 1);
    assert.equal(await enrollStation(h, bob, ws, true), 200, "30th rig allowed on team");
    assert.deepEqual(await enrollStation(h, bob, ws, true), [429, "too_many_rigs"]);

    const users = ((await (await admin("GET", "/v1/admin/users")).json()) as any).users;
    assert.equal(users.find((u: any) => u.sub === bobTokens.subject).plan, "team");
    const workspaces = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces;
    const teamWs = workspaces.find((w: any) => w.id === ws);
    assert.equal(teamWs.plan, "team");
    assert.equal(teamWs.seats, PLANS.team.members);
    assert.equal(teamWs.station_seats, PLANS.team.stations);
    assert.equal(teamWs.rig_seats, PLANS.team.rigs);

    // 4. Dual active subscriptions (pro + team) resolve to highest tier `team`.
    await directory.billingApplyStripeSync({
      env: "live",
      eventId: "evt_dual_pro",
      subscriptionId: "sub_live_dual_pro",
      customerId: teamSub.customer,
      metadataSub: bobTokens.subject,
      plan: "pro",
      interval: "month",
      status: "active",
      currentPeriodEnd: h.now() + 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
    });
    const dualStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(dualStatus.plan, "team");
    assert.equal(dualStatus.subscription.plan, "team");

    // 5. Team yearly expected_amount_cents guard accepts 29000 and rejects wrong quote.
    const carol = h.as(await h.login("carol"));
    assert.deepEqual(
      await errOf(await carol("POST", "/v1/billing/checkout", { plan: "team", interval: "year", expected_amount_cents: 4900 })),
      [409, "billing_env_changed"],
    );
    const carolCo = await carol("POST", "/v1/billing/checkout", {
      plan: "team",
      interval: "year",
      expected_env: "live",
      expected_amount_cents: 29000,
      expected_currency: "usd",
    });
    assert.equal(carolCo.status, 200);
    const carolSess = h.stripe!.stores.get("live")!.sessions.get(((await carolCo.json()) as any).session_id)!;
    assert.equal(carolSess.price_id, "price_live_team_year");
  } finally {
    await h.close();
  }

  // 6. Local non-terminal subscription in an env missing from STRIPE_CONFIG fails closed (409 active_subscription).
  const hMissingEnv = await harness({ stripe: { defaultEnv: "live", envs: ["live"] } });
  try {
    const userTokens = await hMissingEnv.login("missing-env-user");
    const user = hMissingEnv.as(userTokens);
    const dir = (await hMissingEnv.object("DIRECTORY", "primary")) as any;
    await dir.billingSetCustomer(userTokens.subject, "test", "cus_test_missing_1");
    await dir.billingApplyStripeSync({
      env: "test",
      eventId: "evt_test_missing_1",
      subscriptionId: "sub_test_missing_1",
      customerId: "cus_test_missing_1",
      metadataSub: userTokens.subject,
      plan: "pro",
      interval: "month",
      status: "active",
      currentPeriodEnd: hMissingEnv.now() + 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
    });
    assert.deepEqual(await errOf(await user("DELETE", "/v1/me")), [409, "active_subscription"]);
  } finally {
    await hMissingEnv.close();
  }
});

test("review P1/P2 fixes: deleting_at lock, two-phase dual-env delete, read-only can-delete, price_id binding, expectedAttemptId expiry, and 404 code check", async () => {
  const token = "afk-review-fixes-token-1234567890";
  const h = await harness({ stripe: true, afkCanDeleteToken: token });
  try {
    const canDelete = (sub: string) =>
      h.fetch("/v1/internal/afk/can-delete", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sub }),
      });
    const admin = h.as(await h.login("alice"), "admin");
    const dir = (await h.object("DIRECTORY", "primary")) as any;

    // P1-1: While DELETE /v1/me is suspended inside Stripe DELETE, deleting_at blocks concurrent writes that would break deletion preconditions or add billing.
    const bobTokens = await h.login("bob-del");
    const bob = h.as(bobTokens);
    const carolTokens = await h.login("carol-del");
    const carol = h.as(carolTokens);
    const daveDelTokens = await h.login("dave-del");
    const bobCo = (await (await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const bobSub = h.stripe!.completeCheckout("live", bobCo.session_id);
    await bob("POST", "/v1/billing/sync", { session_id: bobCo.session_id });

    const soloWs = (await createWorkspace(bob, "BobSolo")) as string;
    const sharedWs = (await createWorkspace(bob, "BobShared")) as string;
    assert.equal((await bob("POST", `/v1/workspaces/${sharedWs}/members`, { role: "owner", emails: ["carol-del@example.test"] })).status, 200);
    // Also create a 2-owner workspace (no 3rd member) to verify demoting the other owner is blocked too.
    const twoOwnerWs = (await createWorkspace(bob, "BobTwoOwners")) as string;
    assert.equal((await bob("POST", `/v1/workspaces/${twoOwnerWs}/members`, { role: "owner", emails: ["carol-del@example.test"] })).status, 200);
    assert.equal((await bob("POST", `/v1/workspaces/${sharedWs}/members`, { role: "member", emails: ["dave-del@example.test"] })).status, 200);
    assert.ok(daveDelTokens.subject);
    const inviteRes = await bob("POST", `/v1/workspaces/${soloWs}/invitations`, { role: "member" });
    assert.equal(inviteRes.status, 200);
    const inviteToken = ((await inviteRes.json()) as { token: string }).token;

    let releaseStripeDelete!: () => void;
    let enteredStripeDelete!: () => void;
    const stripeDeleteEntered = new Promise<void>((r) => { enteredStripeDelete = r; });
    const stripeDeleteGate = new Promise<void>((r) => { releaseStripeDelete = r; });
    h.stripe!.setInterceptor(async (env, method, path) => {
      if (env === "live" && method === "DELETE" && path === `/v1/subscriptions/${bobSub.id}`) {
        enteredStripeDelete();
        await stripeDeleteGate;
      }
      return null;
    });

    const deletePromise = bob("DELETE", "/v1/me");
    let deleteRes: Awaited<typeof deletePromise>;
    try {
      await stripeDeleteEntered;
      assert.ok(await dir.userDeletingAt(bobTokens.subject), "deleting_at must be set while DELETE /v1/me is in flight");

      // Concurrent invite accept, addMembers, removeMember (3-member shared ws), setRole (2-owner ws), createManaged, checkout, and billing-env switch all fail 409 account_deleting.
      assert.deepEqual(await errOf(await carol("POST", "/v1/invitations/accept", { token: inviteToken })), [409, "account_deleting"]);
      assert.deepEqual(
        await errOf(await bob("POST", `/v1/workspaces/${soloWs}/members`, { role: "member", emails: ["carol-del@example.test"] })),
        [409, "account_deleting"],
      );
      assert.deepEqual(
        await errOf(await carol("DELETE", `/v1/workspaces/${sharedWs}/members/${carolTokens.subject}`)),
        [409, "account_deleting"],
      );
      assert.deepEqual(
        await errOf(await carol("PATCH", `/v1/workspaces/${twoOwnerWs}/members/${carolTokens.subject}`, { role: "member" })),
        [409, "account_deleting"],
      );
      const managedBlocked = await dir.billingCallOutcome("createManaged", [bobTokens.subject, soloWs, "standard", "linux"]);
      assert.deepEqual(
        { ok: managedBlocked.ok, status: managedBlocked.status, error: managedBlocked.error },
        { ok: false, status: 409, error: "account_deleting" },
      );
      assert.deepEqual(
        await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })),
        [409, "account_deleting"],
      );
      const envBlocked = await dir.billingCallOutcome("adminSetBillingEnv", [bobTokens.subject, "test"]);
      assert.deepEqual(
        { ok: envBlocked.ok, status: envBlocked.status, error: envBlocked.error },
        { ok: false, status: 409, error: "account_deleting" },
      );
      assert.deepEqual(
        await errOf(await admin("POST", `/v1/admin/users/${bobTokens.subject}/billing-env`, { env: "test" })),
        [409, "active_subscription"],
      );
    } finally {
      releaseStripeDelete();
      h.stripe!.setInterceptor(null);
      deleteRes = await deletePromise;
    }
    assert.equal(deleteRes.status, 200);
    assert.deepEqual(await deleteRes.json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(bobSub.id)!.status, "canceled");

    // P1-2: Dual-env delete Phase A failure on test MUST send zero DELETE calls to live and clear deleting_at.
    const daveTokens = await h.login("dave-2p");
    const dave = h.as(daveTokens);
    const daveCo = (await (await dave("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const daveLiveSub = h.stripe!.completeCheckout("live", daveCo.session_id);
    await dave("POST", "/v1/billing/sync", { session_id: daveCo.session_id });
    await dir.billingSetCustomer(daveTokens.subject, "test", "cus_test_preflight_fail");

    h.stripe!.requests.length = 0;
    h.stripe!.setInterceptor((env, method, path) => {
      if (env === "test" && method === "GET" && path === "/v1/subscriptions") {
        return h.stripe!.jsonResponse({ error: { message: "test_env_outage" } }, 500);
      }
      return null;
    });
    assert.deepEqual(await errOf(await dave("DELETE", "/v1/me")), [502, "stripe_error"]);
    assert.equal(
      h.stripe!.requests.filter((r) => r.method === "DELETE").length,
      0,
      "Phase A failure on test must not send any DELETE to live",
    );
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(daveLiveSub.id)!.status, "active");
    assert.equal(await dir.userDeletingAt(daveTokens.subject), null, "deleting_at must be cleared on pre-write Phase A failure");
    h.stripe!.setInterceptor(null);

    // P1-3: POST /v1/internal/afk/can-delete is strictly read-only (no pruning, no subscription sync/mutation).
    const eveTokens = await h.login("eve-ro");
    const eve = h.as(eveTokens);
    const eveCo = (await (await eve("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const eveSub = h.stripe!.completeCheckout("live", eveCo.session_id);
    await eve("POST", "/v1/billing/sync", { session_id: eveCo.session_id });
    // Put an expired pending checkout row on live and mutate Stripe sub status to canceled without syncing locally.
    await dir.billingSeedPendingRow({
      sub: eveTokens.subject,
      env: "live",
      plan: "pro",
      interval: "month",
      priceId: "price_live_pro_month",
      sessionId: "cs_live_expired_ro",
      url: "https://checkout.stripe.example/pay/cs_live_expired_ro",
      expiresAt: h.now() - 10,
      state: "open",
      attemptId: "att_live_expired_ro",
    });
    eveSub.status = "canceled";
    eveSub.ended_at = h.now();
    const beforeSnap = await dir.billingTableSnapshot(eveTokens.subject);
    assert.equal(beforeSnap.pending.length, 1);
    assert.equal(beforeSnap.subscriptions[0].status, "active");
    const roRes = await canDelete(eveTokens.subject);
    assert.equal(roRes.status, 200);
    // Fails closed because local DB still holds active and can-delete is strictly read-only (never syncs Stripe).
    assert.deepEqual(await roRes.json(), { allowed: false, billing_portal_url: `${h.origin}/account` });
    const afterSnap = await dir.billingTableSnapshot(eveTokens.subject);
    assert.equal(JSON.stringify(afterSnap), JSON.stringify(beforeSnap), "can-delete must not prune pending rows or update subscription rows/sync_version");

    // Once synced locally to canceled, re-seed the expired pending row and verify can-delete allows deletion while NOT pruning it.
    await eve("POST", "/v1/billing/sync", {});
    await dir.billingSeedPendingRow({
      sub: eveTokens.subject,
      env: "live",
      plan: "pro",
      interval: "month",
      priceId: "price_live_pro_month",
      sessionId: "cs_live_expired_ro_2",
      url: "https://checkout.stripe.example/pay/cs_live_expired_ro_2",
      expiresAt: h.now() - 10,
      state: "open",
      attemptId: "att_live_expired_ro_2",
    });
    const beforeSnap2 = await dir.billingTableSnapshot(eveTokens.subject);
    assert.equal(beforeSnap2.pending.length, 1);
    assert.equal(beforeSnap2.subscriptions[0].status, "canceled");
    assert.deepEqual(await (await canDelete(eveTokens.subject)).json(), { allowed: true });
    assert.equal(JSON.stringify(await dir.billingTableSnapshot(eveTokens.subject)), JSON.stringify(beforeSnap2), "can-delete must not prune expired pending rows");

    // P1-4: Stale or legacy empty price_id prevents reusing open pending checkout and forces expire + recreate.
    const frankTokens = await h.login("frank-price");
    const frank = h.as(frankTokens);
    const frankCo1 = (await (await frank("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    await dir.billingSetPendingPriceId(frankTokens.subject, "live", "price_live_old_amount");
    const frankCo2 = (await (await frank("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    assert.notEqual(frankCo2.session_id, frankCo1.session_id);
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(frankCo1.session_id)!.status, "expired");
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(frankCo2.session_id)!.price_id, "price_live_pro_month");
    assert.equal(typeof frankCo2.attempt_id, "string");
    assert.equal(
      h.stripe!.stores.get("live")!.sessions.get(frankCo2.session_id)!.cancel_url,
      `${h.origin}/account?billing=cancel&attempt_id=${encodeURIComponent(frankCo2.attempt_id)}`,
    );
    await dir.billingSetPendingPriceId(frankTokens.subject, "live", "");
    const frankCo3 = (await (await frank("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    assert.notEqual(frankCo3.session_id, frankCo2.session_id);
    assert.equal(h.stripe!.stores.get("live")!.sessions.get(frankCo2.session_id)!.status, "expired");

    // P1-5: expected_attempt_id with expired session clears only that row and returns 409 billing_env_changed without creating a new session.
    const graceTokens = await h.login("grace-exp");
    const grace = h.as(graceTokens);
    const graceCo = (await (await grace("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const sessionsBefore = h.stripe!.stores.get("live")!.sessions.size;
    h.stripe!.stores.get("live")!.sessions.get(graceCo.session_id)!.status = "expired";
    assert.deepEqual(
      await errOf(
        await grace("POST", "/v1/billing/checkout", {
          plan: "pro",
          interval: "month",
          expected_attempt_id: graceCo.attempt_id,
        }),
      ),
      [409, "billing_env_changed"],
    );
    assert.equal(h.stripe!.stores.get("live")!.sessions.size, sessionsBefore, "must not create a replacement session when expected_attempt_id expired");
    assert.equal(await dir.billingPendingCheckout(graceTokens.subject, "live"), null);

    // P1-5b: Unknown Stripe checkout session status fails closed with 502 stripe_error.
    const heidiTokens = await h.login("heidi-unk");
    const heidi = h.as(heidiTokens);
    const heidiCo = (await (await heidi("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    h.stripe!.setInterceptor((env, method, path) => {
      if (env === "live" && method === "GET" && path === `/v1/checkout/sessions/${heidiCo.session_id}`) {
        return h.stripe!.jsonResponse({
          ...h.stripe!.stores.get("live")!.sessions.get(heidiCo.session_id)!,
          status: "awaiting_magic",
        });
      }
      return null;
    });
    assert.deepEqual(await errOf(await heidi("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })), [502, "stripe_error"]);
    h.stripe!.setInterceptor(null);

    // P2: DELETE /v1/subscriptions/:id returning 404 without error.code === "resource_missing" fails closed;
    // with error.code === "resource_missing" succeeds and deletes the account.
    const ivanTokens = await h.login("ivan-404");
    const ivan = h.as(ivanTokens);
    const ivanCo = (await (await ivan("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const ivanSub = h.stripe!.completeCheckout("live", ivanCo.session_id);
    await ivan("POST", "/v1/billing/sync", { session_id: ivanCo.session_id });

    h.stripe!.setInterceptor((env, method, path) => {
      if (env === "live" && method === "DELETE" && path === `/v1/subscriptions/${ivanSub.id}`) {
        return h.stripe!.jsonResponse({ error: { message: "route_not_found" } }, 404);
      }
      return null;
    });
    assert.deepEqual(await errOf(await ivan("DELETE", "/v1/me")), [502, "stripe_error"]);

    h.stripe!.setInterceptor((env, method, path) => {
      if (env === "live" && method === "DELETE" && path === `/v1/subscriptions/${ivanSub.id}`) {
        return h.stripe!.jsonResponse({ error: { code: "resource_missing", message: "No such subscription" } }, 404);
      }
      return null;
    });
    assert.deepEqual(await (await ivan("DELETE", "/v1/me")).json(), { deleted: true });
    h.stripe!.setInterceptor(null);
  } finally {
    await h.close();
  }

  // P1-2b: Active live sub + local active test sub when test env is missing from STRIPE_CONFIG -> 409 active_subscription,
  // zero DELETE calls to live, and deleting_at cleared.
  const hMissingTest = await harness({ stripe: { defaultEnv: "live", envs: ["live"] } });
  try {
    const userTokens = await hMissingTest.login("missing-test-2p");
    const user = hMissingTest.as(userTokens);
    const dir = (await hMissingTest.object("DIRECTORY", "primary")) as any;
    const co = (await (await user("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const liveSub = hMissingTest.stripe!.completeCheckout("live", co.session_id);
    await user("POST", "/v1/billing/sync", { session_id: co.session_id });
    await dir.billingSetCustomer(userTokens.subject, "test", "cus_test_missing_2p");
    await dir.billingApplyStripeSync({
      env: "test",
      eventId: "evt_test_missing_2p",
      subscriptionId: "sub_test_missing_2p",
      customerId: "cus_test_missing_2p",
      metadataSub: userTokens.subject,
      plan: "pro",
      interval: "month",
      status: "active",
      currentPeriodEnd: hMissingTest.now() + 86400,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
    });
    hMissingTest.stripe!.requests.length = 0;
    assert.deepEqual(await errOf(await user("DELETE", "/v1/me")), [409, "active_subscription"]);
    assert.equal(hMissingTest.stripe!.requests.filter((r) => r.method === "DELETE").length, 0);
    assert.equal(hMissingTest.stripe!.stores.get("live")!.subscriptions.get(liveSub.id)!.status, "active");
    assert.equal(await dir.userDeletingAt(userTokens.subject), null);
  } finally {
    await hMissingTest.close();
  }
});

test("R2 review fixes: deleting_token lease, added-email join skip, dual-owner concurrent delete, managed 2-owner leave block, Phase B retry, and alreadyDeleted erase retry", async () => {
  const h = await harness({ stripe: true });
  try {
    const dir = (await h.object("DIRECTORY", "primary")) as any;

    // 1. Concurrent double DELETE /v1/me: R2 gets 409 account_deleting and never releases R1's lock.
    const aTokens = await h.login("r2-a");
    const a = h.as(aTokens);
    const aCo = (await (await a("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const aSub = h.stripe!.completeCheckout("live", aCo.session_id);
    await a("POST", "/v1/billing/sync", { session_id: aCo.session_id });

    // Prepare 2, 3, and 4 on A's workspaces while A is active.
    const aSoloWs = (await createWorkspace(a, "ASolo")) as string;
    const aSharedWs = (await createWorkspace(a, "AShared")) as string;
    const aManagedWs = (await createWorkspace(a, "AManaged")) as string;
    const bTokens = await h.login("r2-b");
    const b = h.as(bTokens);
    const cTokens = await h.login("r2-c");
    assert.ok(cTokens.subject);
    assert.equal((await a("POST", `/v1/workspaces/${aSharedWs}/members`, { role: "owner", emails: ["r2-b@example.test"] })).status, 200);
    assert.equal((await a("POST", `/v1/workspaces/${aSharedWs}/members`, { role: "member", emails: ["r2-c@example.test"] })).status, 200);
    assert.equal((await a("POST", `/v1/workspaces/${aManagedWs}/members`, { role: "owner", emails: ["r2-b@example.test"] })).status, 200);
    await dir.seedManagedStation(aManagedWs, aTokens.subject, "ms_r2_managed_1");

    // Pre-add a brand-new email to A's solo workspace (will sign in for the first time while A is deleting).
    assert.equal((await a("POST", `/v1/workspaces/${aSoloWs}/members`, { role: "member", emails: ["r2-newcomer@example.test"] })).status, 200);

    // Give B an active Stripe subscription too so we prove B is blocked BEFORE touching Stripe.
    const bCo = (await (await b("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const bSub = h.stripe!.completeCheckout("live", bCo.session_id);
    await b("POST", "/v1/billing/sync", { session_id: bCo.session_id });

    let releaseR1!: () => void;
    let enteredR1!: () => void;
    const r1Entered = new Promise<void>((r) => { enteredR1 = r; });
    const r1Gate = new Promise<void>((r) => { releaseR1 = r; });
    h.stripe!.setInterceptor(async (env, method, path) => {
      if (env === "live" && method === "DELETE" && path === `/v1/subscriptions/${aSub.id}`) {
        enteredR1();
        await r1Gate;
      }
      return null;
    });

    const r1Promise = a("DELETE", "/v1/me");
    let r1Res: Awaited<typeof r1Promise>;
    try {
      await r1Entered;
      const r1State = await dir.userDeleteState(aTokens.subject);
      assert.ok(r1State?.deleting_at, "deleting_at must be set");
      assert.ok(r1State?.deleting_token, "deleting_token must be held by R1");

      // (1) R2 concurrent DELETE /v1/me gets 409 account_deleting and leaves R1's token intact.
      assert.deepEqual(await errOf(await a("DELETE", "/v1/me")), [409, "account_deleting"]);
      const afterR2State = await dir.userDeleteState(aTokens.subject);
      assert.equal(afterR2State?.deleting_token, r1State.deleting_token);
      assert.equal(afterR2State?.deleting_at, r1State.deleting_at);

      // (2) Added email signing in while A is deleting does NOT join A's solo workspace.
      const newcomerTokens = await h.login("r2-newcomer");
      const newcomerWs = ((await (await h.as(newcomerTokens)("GET", "/v1/me")).json()) as { workspaces: { id: string }[] }).workspaces;
      assert.equal(newcomerWs.some((w) => w.id === aSoloWs), false, "newcomer must not join a solo workspace whose owner is deleting");

      // (3) B (co-owner of AShared with C) calling DELETE /v1/me fails 409 sole_owner before touching Stripe.
      h.stripe!.requests.length = 0;
      assert.deepEqual(await errOf(await b("DELETE", "/v1/me")), [409, "sole_owner"]);
      assert.equal(
        h.stripe!.requests.filter((r) => r.path.includes(bSub.id)).length,
        0,
        "B must be blocked by sole_owner before any Stripe request for B",
      );
      assert.equal(await dir.userDeletingAt(bTokens.subject), null);

      // (4) B leaving 2-owner workspace that holds managed_stations is blocked with 409 account_deleting.
      assert.deepEqual(
        await errOf(await b("DELETE", `/v1/workspaces/${aManagedWs}/members/${bTokens.subject}`)),
        [409, "account_deleting"],
      );
    } finally {
      releaseR1();
      h.stripe!.setInterceptor(null);
      r1Res = await r1Promise;
    }
    assert.equal(r1Res.status, 200);
    assert.deepEqual(await r1Res.json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(aSub.id)!.status, "canceled");

    // 5. Phase B Stripe DELETE 500 releases deleting_token (allows immediate retry) while keeping deleting_at set.
    const dTokens = await h.login("r2-d");
    const d = h.as(dTokens);
    const dCo = (await (await d("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const dSub = h.stripe!.completeCheckout("live", dCo.session_id);
    await d("POST", "/v1/billing/sync", { session_id: dCo.session_id });

    h.stripe!.setInterceptor((env, method, path) => {
      if (env === "live" && method === "DELETE" && path === `/v1/subscriptions/${dSub.id}`) {
        return h.stripe!.jsonResponse({ error: { message: "temporary_500" } }, 500);
      }
      return null;
    });
    assert.deepEqual(await errOf(await d("DELETE", "/v1/me")), [502, "stripe_error"]);
    const dState = await dir.userDeleteState(dTokens.subject);
    assert.ok(dState?.deleting_at, "deleting_at must stay set after Phase B Stripe write failure");
    assert.equal(dState?.deleting_token, null, "deleting_token must be released so retry works immediately");
    assert.equal(dState?.deleting_lease_at, null, "deleting_lease_at must be cleared");
    h.stripe!.setInterceptor(null);
    assert.deepEqual(await (await d("DELETE", "/v1/me")).json(), { deleted: true });
    assert.equal(h.stripe!.stores.get("live")!.subscriptions.get(dSub.id)!.status, "canceled");

    // 6. alreadyDeleted retry: users row already deleted (Account.erase failed earlier) still erases Account DO and returns { deleted: true }.
    const eTokens = await h.login("r2-e");
    const e = h.as(eTokens);
    await dir.deleteAccount(eTokens.subject);
    // Access token is still live until Account.erase() succeeds.
    assert.equal((await e("DELETE", "/v1/me")).status, 200);
    assert.equal((await e("GET", "/v1/me")).status, 401, "Account DO must be erased on alreadyDeleted retry");

    // P2: Deterministic attempt_id when caller passes idempotency_key.
    const fTokens = await h.login("r2-f");
    const f = h.as(fTokens);
    const fCo = (await (await f("POST", "/v1/billing/checkout", {
      plan: "pro",
      interval: "month",
      idempotency_key: "client-idem-key-12345",
    })).json()) as any;
    assert.equal(typeof fCo.attempt_id, "string");
    assert.equal(fCo.attempt_id.length, 32);
    const fSess = h.stripe!.stores.get("live")!.sessions.get(fCo.session_id)!;
    assert.equal(fSess.cancel_url, `${h.origin}/account?billing=cancel&attempt_id=${encodeURIComponent(fCo.attempt_id)}`);
  } finally {
    await h.close();
  }
});

test("R3 review fixes: fencing token after lease takeover, 3-owner invariant, in-flight createManaged leave block, scoped attempt_id + lease_id, and unknown sub status", async () => {
  const h = await harness({ stripe: true });
  try {
    const dir = (await h.object("DIRECTORY", "primary")) as any;
    const admin = h.as(await h.login("alice"), "admin");

    // 1. Fencing token: R1 stalls >60s in Phase A; R2 takes over, deletes account, and user re-registers with same sub.
    // When R1 resumes, renewDeleteAccount / deleteAccount reject R1 with 409 account_deleting, zero Stripe DELETEs,
    // and the recreated account stays completely untouched!
    const uTokens = await h.login("r3-fence");
    const u = h.as(uTokens);
    const uCo = (await (await u("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const uSub = h.stripe!.completeCheckout("live", uCo.session_id);
    await u("POST", "/v1/billing/sync", { session_id: uCo.session_id });

    let releaseR1Get!: () => void;
    let enteredR1Get!: () => void;
    const r1GetEntered = new Promise<void>((r) => { enteredR1Get = r; });
    const r1GetGate = new Promise<void>((r) => { releaseR1Get = r; });
    let interceptedOnce = false;
    h.stripe!.setInterceptor(async (env, method, path) => {
      if (!interceptedOnce && env === "live" && method === "GET" && path === "/v1/subscriptions") {
        interceptedOnce = true;
        enteredR1Get();
        await r1GetGate;
      }
      return null;
    });

    const r1Promise = u("DELETE", "/v1/me");
    await r1GetEntered;
    const r1State = await dir.userDeleteState(uTokens.subject);
    assert.ok(r1State?.deleting_token);

    // Expire R1's 60s lease and let R2 take over and complete deletion.
    await dir.setUserDeleteLeaseAt(uTokens.subject, h.now() - 120);
    const r2Res = await u("DELETE", "/v1/me");
    assert.equal(r2Res.status, 200);
    assert.deepEqual(await r2Res.json(), { deleted: true });

    // User re-registers with the exact same sub before R1 wakes up.
    const uNewTokens = await h.login("r3-fence");
    assert.equal(uNewTokens.subject, uTokens.subject);
    const uNew = h.as(uNewTokens);
    h.stripe!.requests.length = 0;

    releaseR1Get();
    h.stripe!.setInterceptor(null);
    assert.deepEqual(await errOf(await r1Promise), [409, "account_deleting"]);
    assert.equal(h.stripe!.requests.filter((r) => r.method === "DELETE").length, 0);
    assert.equal((await uNew("GET", "/v1/me")).status, 200, "recreated account must remain untouched");

    // Also verify direct deleteAccount with stale token fails 409 account_deleting without deleting user.
    const staleDel = await dir.billingCallOutcome("deleteAccount", [uNewTokens.subject, r1State.deleting_token]);
    assert.deepEqual(
      { ok: staleDel.ok, status: staleDel.status, error: staleDel.error },
      { ok: false, status: 409, error: "account_deleting" },
    );
    assert.equal((await uNew("GET", "/v1/me")).status, 200);
    // Recreated account must have zero billing state leaked back by stalled R1.
    assert.equal(await dir.billingCustomer(uNewTokens.subject, "live"), null);
    const uNewStatus = (await (await uNew("GET", "/v1/billing/status")).json()) as any;
    assert.equal(uNewStatus.subscription, null);
    assert.equal(uNewStatus.can_manage, false);

    // 2. 3 owners (A/B/C): A and B both start deleting; C leaving OR demoting self fails 409 account_deleting.
    const aTokens = await h.login("r3-o-a");
    const bTokens = await h.login("r3-o-b");
    const cTokens = await h.login("r3-o-c");
    const a = h.as(aTokens);
    const c = h.as(cTokens);
    const aCo3 = (await (await a("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    h.stripe!.completeCheckout("live", aCo3.session_id);
    await a("POST", "/v1/billing/sync", { session_id: aCo3.session_id });
    const ws3 = (await createWorkspace(a, "ThreeOwners")) as string;
    assert.equal((await a("POST", `/v1/workspaces/${ws3}/members`, { role: "owner", emails: ["r3-o-b@example.test", "r3-o-c@example.test"] })).status, 200);
    const begunA = await dir.beginDeleteAccount(aTokens.subject, "tok-a");
    assert.equal(begunA.alreadyDeleted, false);
    const begunB = await dir.beginDeleteAccount(bTokens.subject, "tok-b");
    assert.equal(begunB.alreadyDeleted, false);
    assert.deepEqual(await errOf(await c("DELETE", `/v1/workspaces/${ws3}/members/${cTokens.subject}`)), [409, "account_deleting"]);
    assert.deepEqual(await errOf(await c("PATCH", `/v1/workspaces/${ws3}/members/${cTokens.subject}`, { role: "member" })), [409, "account_deleting"]);
    await dir.releaseDeleteAccount(bTokens.subject, "tok-b", false);
    await dir.releaseDeleteAccount(aTokens.subject, "tok-a", false);

    // 3. 2 owners (A/B) workspace: A is deleting and createManaged is in-flight (#creatingManaged > 0) -> B leaving fails 409 account_deleting.
    const mATokens = await h.login("r3-m-a");
    const mBTokens = await h.login("r3-m-b");
    const mA = h.as(mATokens);
    const wsM = (await createWorkspace(mA, "TwoOwnersManaged")) as string;
    assert.equal((await mA("POST", `/v1/workspaces/${wsM}/members`, { role: "owner", emails: ["r3-m-b@example.test"] })).status, 200);
    await dir.beginDeleteAccount(mATokens.subject, "tok-ma");
    const raceOutcome = await dir.raceRemoveMemberWithCreatingManaged(mATokens.subject, wsM, mBTokens.subject);
    assert.deepEqual(
      { ok: raceOutcome.ok, status: raceOutcome.status, error: raceOutcome.error },
      { ok: false, status: 409, error: "account_deleting" },
    );
    await dir.releaseDeleteAccount(mATokens.subject, "tok-ma", false);

    // 4. Custom idempotency_key: scoped per (env, sub, key), consistent cancel_url on retry, and lease_id prevents stale release.
    const idTokens = await h.login("r3-idem");
    const idUser = h.as(idTokens);
    const idemKey = "shared-idem-key-xyz";
    let failFirstCreate = true;
    h.stripe!.setInterceptor((_env, method, path) => {
      if (failFirstCreate && method === "POST" && path === "/v1/checkout/sessions") {
        failFirstCreate = false;
        return h.stripe!.jsonResponse({ error: { message: "transient_drop" } }, 500);
      }
      return null;
    });
    assert.deepEqual(
      await errOf(await idUser("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", idempotency_key: idemKey })),
      [502, "stripe_error"],
    );
    const liveCo = (await (await idUser("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", idempotency_key: idemKey })).json()) as any;
    const liveSess = h.stripe!.stores.get("live")!.sessions.get(liveCo.session_id)!;
    assert.equal(liveSess.cancel_url, `${h.origin}/account?billing=cancel&attempt_id=${encodeURIComponent(liveCo.attempt_id)}`);

    // Switch same user to test env (after expiring live open session) and confirm same idemKey gives DIFFERENT attempt_id.
    liveSess.status = "expired";
    await idUser("POST", "/v1/billing/sync", { cancel: true, attempt_id: liveCo.attempt_id });
    assert.equal((await admin("POST", `/v1/admin/users/${idTokens.subject}/billing-env`, { env: "test" })).status, 200);
    const testCo = (await (await idUser("POST", "/v1/billing/checkout", { plan: "pro", interval: "month", idempotency_key: idemKey })).json()) as any;
    assert.notEqual(testCo.attempt_id, liveCo.attempt_id, "attempt_id must be scoped by billing env");

    // Stale release with old leaseId must NOT drop a newer creating reservation sharing the same attemptId.
    const testSess = h.stripe!.stores.get("test")!.sessions.get(testCo.session_id)!;
    testSess.status = "expired";
    await idUser("POST", "/v1/billing/sync", { cancel: true, attempt_id: testCo.attempt_id });
    const rsv1 = await dir.billingReserveCheckout(idTokens.subject, "test", "pro", "month", "price_test_pro_month", { attemptId: "shared_att_1" });
    await dir.billingReleasePendingCheckout(idTokens.subject, "test", rsv1.leaseId);
    const rsv2 = await dir.billingReserveCheckout(idTokens.subject, "test", "pro", "month", "price_test_pro_month", { attemptId: "shared_att_1" });
    assert.notEqual(rsv2.leaseId, rsv1.leaseId);
    await dir.billingReleasePendingCheckout(idTokens.subject, "test", rsv1.leaseId);
    assert.ok(await dir.billingPendingCheckout(idTokens.subject, "test"), "stale leaseId must not delete newer reservation");
    await dir.billingReleasePendingCheckout(idTokens.subject, "test", rsv2.leaseId);
    assert.equal(await dir.billingPendingCheckout(idTokens.subject, "test"), null);

    // 5. Phase A rejects unknown Stripe subscription status fail-closed (502 stripe_error, zero DELETE, deleting_at cleared).
    const unkTokens = await h.login("r3-unk-sub");
    const unkUser = h.as(unkTokens);
    const unkCo = (await (await unkUser("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const unkSub = h.stripe!.completeCheckout("live", unkCo.session_id);
    await unkUser("POST", "/v1/billing/sync", { session_id: unkCo.session_id });
    h.stripe!.setInterceptor((env, method, path) => {
      if (env === "live" && method === "GET" && path === "/v1/subscriptions") {
        return h.stripe!.jsonResponse({
          object: "list",
          has_more: false,
          data: [{ id: unkSub.id, object: "subscription", customer: unkSub.customer, status: "mystery_status", items: { data: [] } }],
        });
      }
      return null;
    });
    h.stripe!.requests.length = 0;
    assert.deepEqual(await errOf(await unkUser("DELETE", "/v1/me")), [502, "stripe_error"]);
    assert.equal(h.stripe!.requests.filter((r) => r.method === "DELETE").length, 0);
    assert.equal(await dir.userDeletingAt(unkTokens.subject), null);
    h.stripe!.setInterceptor(null);
    void uSub;
  } finally {
    await h.close();
  }
});

test("R4 review fixes: erase(expectedInstanceId) fencing, batch deleting owners rollback, and write-boundary requireDeletingToken", async () => {
  const h = await harness({ stripe: true });
  try {
    const dir = (await h.object("DIRECTORY", "primary")) as any;
    const admin = h.as(await h.login("alice"), "admin");

    // 1. erase(expectedInstanceId) no-ops when old account instance is gone so a stalled R1 cannot wipe a recreated account.
    const erTokens = await h.login("r4-erase");
    const er1 = h.as(erTokens);
    const er1Sid = (JSON.parse(Buffer.from(erTokens.access_token.split(".")[1]!, "base64url").toString("utf8")) as { sid: string }).sid;
    assert.ok(er1Sid);
    const erAcc = (await h.object("ACCOUNTS", erTokens.subject)) as {
      instanceIdForSession(sid: string): Promise<string | null>;
      erase(expectedInstanceId?: string): Promise<void>;
    };
    const er1InstanceId = await erAcc.instanceIdForSession(er1Sid);
    assert.ok(er1InstanceId);
    // Simulate R1 having committed deleteAccount locally before pausing ahead of ACCOUNTS.erase(er1InstanceId).
    await dir.deleteAccount(erTokens.subject);
    // R2 retries DELETE /v1/me -> hits alreadyDeleted branch -> erases er1InstanceId.
    const er2Res = await er1("DELETE", "/v1/me");
    assert.equal(er2Res.status, 200);
    assert.deepEqual(await er2Res.json(), { deleted: true });
    assert.equal((await er1("GET", "/v1/me")).status, 401);
    // User re-registers with same sub and gets a brand new account instance.
    const erNewTokens = await h.login("r4-erase");
    assert.equal(erNewTokens.subject, erTokens.subject);
    const erNew = h.as(erNewTokens);
    assert.equal((await erNew("GET", "/v1/me")).status, 200);
    // Stalled R1 resumes and calls erase(er1InstanceId): must be a no-op!
    await erAcc.erase(er1InstanceId);
    assert.equal((await erNew("GET", "/v1/me")).status, 200, "stale erase(oldInstanceId) must not wipe recreated account");

    // 7. R4: adminCreateWorkspace adding two deleting owners simultaneously fails 409 account_deleting and rolls back workspace.
    const d1Tokens = await h.login("r4-d1");
    const d2Tokens = await h.login("r4-d2");
    await dir.beginDeleteAccount(d1Tokens.subject, "tok-d1");
    await dir.beginDeleteAccount(d2Tokens.subject, "tok-d2");
    const beforeWs = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as { workspaces: unknown[] }).workspaces.length;
    assert.deepEqual(
      await errOf(await admin("POST", "/v1/admin/workspaces", {
        name: "DualDeletingOwners",
        owners: ["r4-d1@example.test", "r4-d2@example.test"],
        members: 5,
        stations: 5,
      })),
      [409, "account_deleting"],
    );
    const afterWs = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as { workspaces: unknown[] }).workspaces.length;
    assert.equal(afterWs, beforeWs, "failed adminCreateWorkspace must roll back workspace row");
    await dir.releaseDeleteAccount(d1Tokens.subject, "tok-d1", false);
    await dir.releaseDeleteAccount(d2Tokens.subject, "tok-d2", false);

    // 8. R4: requireDeletingToken guards billingApplyStripeSync and billingClearPendingCheckoutBySession at write boundary.
    const gTokens = await h.login("r4-guard");
    const g = h.as(gTokens);
    const gCo = (await (await g("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const gSub = h.stripe!.completeCheckout("live", gCo.session_id);
    const syncGuard = await dir.billingCallOutcome("billingApplyStripeSync", [{
      env: "live",
      eventId: null,
      subscriptionId: gSub.id,
      customerId: gSub.customer,
      metadataSub: gTokens.subject,
      plan: "pro",
      interval: "month",
      status: "canceled",
      currentPeriodEnd: null,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      endedAt: h.now(),
      requireDeletingToken: "wrong-token",
    }]);
    assert.deepEqual(
      { ok: syncGuard.ok, status: syncGuard.status, error: syncGuard.error },
      { ok: false, status: 409, error: "account_deleting" },
    );
    const clearGuard = await dir.billingCallOutcome("billingClearPendingCheckoutBySession", [
      gTokens.subject,
      "live",
      gCo.session_id,
      "wrong-token",
    ]);
    assert.deepEqual(
      { ok: clearGuard.ok, status: clearGuard.status, error: clearGuard.error },
      { ok: false, status: 409, error: "account_deleting" },
    );
    assert.ok(await dir.billingPendingCheckout(gTokens.subject, "live"), "rejected clear must leave pending checkout intact");
  } finally {
    await h.close();
  }
});

test("R5 review fixes: instanceId erase survives single-session logout and re-login before first erase clears stale state", async () => {
  const h = await harness({ stripe: true });
  try {
    const dir = (await h.object("DIRECTORY", "primary")) as any;

    // 1. Single-device logout while DELETE /v1/me is paused must still erase the whole account instance (other session B + prefs).
    const aTokens = await h.login("r5-inst");
    const bTokens = await h.login("r5-inst");
    assert.equal(aTokens.subject, bTokens.subject);
    const a = h.as(aTokens);
    const b = h.as(bTokens);
    assert.equal((await a("PATCH", "/v1/me/classic", { classic: { autoScroll: true } })).status, 200);
    const co = (await (await a("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    h.stripe!.completeCheckout("live", co.session_id);
    await a("POST", "/v1/billing/sync", { session_id: co.session_id });

    let enteredGet!: () => void;
    let releaseGet!: () => void;
    const getEntered = new Promise<void>((r) => { enteredGet = r; });
    const getGate = new Promise<void>((r) => { releaseGet = r; });
    let pausedOnce = false;
    h.stripe!.setInterceptor(async (env, method, path) => {
      if (!pausedOnce && env === "live" && method === "GET" && path === "/v1/subscriptions") {
        pausedOnce = true;
        enteredGet();
        await getGate;
      }
      return null;
    });

    const delPromise = a("DELETE", "/v1/me");
    await getEntered;
    const logoutRes = await h.fetch("/v1/auth/logout", {
      method: "POST",
      headers: {
        authorization: `Bearer ${aTokens.refresh_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ all: false }),
    });
    assert.equal(logoutRes.status, 200);
    releaseGet();
    h.stripe!.setInterceptor(null);

    const delRes = await delPromise;
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { deleted: true });
    assert.equal((await b("GET", "/v1/auth/session")).status, 401, "other session B must be erased even after A logged out");

    const reTokens = await h.login("r5-inst");
    assert.equal(reTokens.subject, aTokens.subject);
    const reUser = h.as(reTokens);
    const classicAfter = (await (await reUser("GET", "/v1/me/classic")).json()) as { classic: Record<string, unknown>; rev: number };
    assert.equal(classicAfter.rev, 0, "recreated account must not inherit old preferences");
    assert.deepEqual(classicAfter.classic, {});
    assert.equal((await b("GET", "/v1/auth/session")).status, 401, "old session B must remain dead after re-login");

    // 2. Re-login after Directory deleteAccount committed but BEFORE first erase(oldInstanceId) runs:
    //    old session B immediately becomes 401, and late erase(oldInstanceId) leaves new session C intact.
    const xATokens = await h.login("r5-relogin");
    const xBTokens = await h.login("r5-relogin");
    assert.equal(xATokens.subject, xBTokens.subject);
    const xB = h.as(xBTokens);
    const xASid = (JSON.parse(Buffer.from(xATokens.access_token.split(".")[1]!, "base64url").toString("utf8")) as { sid: string }).sid;
    const xAcc = (await h.object("ACCOUNTS", xATokens.subject)) as {
      instanceIdForSession(sid: string): Promise<string | null>;
      erase(expectedInstanceId?: string): Promise<void>;
    };
    const oldInstanceId = await xAcc.instanceIdForSession(xASid);
    assert.ok(oldInstanceId);
    // Simulate Directory deleteAccount committed before first erase ran.
    await dir.deleteAccount(xATokens.subject);
    // User re-logs in BEFORE erase(oldInstanceId) runs.
    const xCTokens = await h.login("r5-relogin");
    assert.equal(xCTokens.subject, xATokens.subject);
    const xC = h.as(xCTokens);
    assert.equal((await xB("GET", "/v1/auth/session")).status, 401, "old session B must be invalidated immediately on re-login");
    assert.equal((await xC("GET", "/v1/me")).status, 200);
    // Late erase(oldInstanceId) must be a no-op and leave C untouched.
    await xAcc.erase(oldInstanceId);
    assert.equal((await xC("GET", "/v1/me")).status, 200, "late erase(oldInstanceId) must not wipe recreated account");
  } finally {
    await h.close();
  }
});

test("R6 review fixes: users.instance_id single source of truth across ensureIdentityUser, stale beginDeleteAccount, and legacy backfill", async () => {
  const h = await harness({ stripe: true });
  try {
    const dir = (await h.object("DIRECTORY", "primary")) as any;

    // 1. After deleteAccount (before first erase), ensureIdentityUser recreates users row with a new instance_id;
    //    subsequent login sees mismatch vs old Account DO -> invalidates old session B, clears prefs, and late erase no-ops.
    const aTokens = await h.login("r6-ensure");
    const bTokens = await h.login("r6-ensure");
    const a = h.as(aTokens);
    const b = h.as(bTokens);
    assert.equal((await a("PATCH", "/v1/me/classic", { classic: { autoScroll: true } })).status, 200);
    const aSid = (JSON.parse(Buffer.from(aTokens.access_token.split(".")[1]!, "base64url").toString("utf8")) as { sid: string }).sid;
    const acc = (await h.object("ACCOUNTS", aTokens.subject)) as {
      instanceIdForSession(sid: string): Promise<string | null>;
      erase(expectedInstanceId?: string): Promise<void>;
      clearAccountInstanceId(): Promise<void>;
      identityStatus(): Promise<{ blocked: boolean; name: string; picture: string; instanceId?: string } | null>;
    };
    const oldInstanceId = await acc.instanceIdForSession(aSid);
    assert.ok(oldInstanceId);

    await dir.deleteAccount(aTokens.subject);
    // Recreate users row via monoid.link's ensureIdentityUser path (not upsertUser).
    await dir.ensureIdentityUser(
      { sub: aTokens.subject, email: "r6-ensure@example.test", name: "New R6", picture: "" },
      { matchEmail: false },
    );
    const ensuredProfile = await dir.identityProfile(aTokens.subject);
    assert.ok(ensuredProfile?.instanceId);
    assert.notEqual(ensuredProfile.instanceId, oldInstanceId, "ensureIdentityUser must mint a fresh users.instance_id");

    // Stale delete retry carrying oldInstanceId must be rejected 401 unauthorized before touching the new row.
    const staleBegin = await dir.billingCallOutcome("beginDeleteAccount", [aTokens.subject, "stale-tok", oldInstanceId]);
    assert.deepEqual(
      { ok: staleBegin.ok, status: staleBegin.status, error: staleBegin.error },
      { ok: false, status: 401, error: "unauthorized" },
    );

    // Normal login after ensureIdentityUser detects stale Account DO via instance_id mismatch.
    const cTokens = await h.login("r6-ensure");
    const c = h.as(cTokens);
    assert.equal((await b("GET", "/v1/auth/session")).status, 401, "old session B must be invalidated immediately");
    const cClassic = (await (await c("GET", "/v1/me/classic")).json()) as { classic: Record<string, unknown>; rev: number };
    assert.equal(cClassic.rev, 0, "recreated account must not inherit old preferences after ensureIdentityUser");
    assert.deepEqual(cClassic.classic, {});
    // Late erase(oldInstanceId) must be a no-op and leave C completely untouched.
    await acc.erase(oldInstanceId);
    assert.equal((await c("GET", "/v1/me")).status, 200);

    // 2. Legacy account (users.instance_id IS NULL and AccountData.instanceId undefined) backfills smoothly
    //    while keeping existing sessions and preferences intact.
    const l1Tokens = await h.login("r6-legacy");
    const l1 = h.as(l1Tokens);
    assert.equal((await l1("PATCH", "/v1/me/classic", { classic: { autoScroll: true } })).status, 200);
    const lAcc = (await h.object("ACCOUNTS", l1Tokens.subject)) as {
      clearAccountInstanceId(): Promise<void>;
      identityStatus(): Promise<{ blocked: boolean; name: string; picture: string; instanceId?: string } | null>;
    };
    await dir.clearUserInstanceId(l1Tokens.subject);
    await lAcc.clearAccountInstanceId();
    assert.equal((await dir.identityProfile(l1Tokens.subject))?.instanceId, undefined);
    assert.equal((await lAcc.identityStatus())?.instanceId, undefined);

    // Login on legacy account keeps existing session l1 and prefs, and binds both sides to one instance_id.
    const l2Tokens = await h.login("r6-legacy");
    assert.equal(l2Tokens.subject, l1Tokens.subject);
    assert.equal((await l1("GET", "/v1/auth/session")).status, 200, "legacy login must preserve existing session");
    const lClassic = (await (await l1("GET", "/v1/me/classic")).json()) as { classic: Record<string, unknown>; rev: number };
    assert.equal(lClassic.rev, 1, "legacy login must preserve preferences");
    const dirId = (await dir.identityProfile(l1Tokens.subject))?.instanceId;
    const accId = (await lAcc.identityStatus())?.instanceId;
    assert.ok(dirId);
    assert.equal(accId, dirId);

    // Also test legacy delete path (NULL users.instance_id + undefined AccountData.instanceId).
    await dir.clearUserInstanceId(l1Tokens.subject);
    await lAcc.clearAccountInstanceId();
    const lDel = await l1("DELETE", "/v1/me");
    assert.equal(lDel.status, 200);
    assert.deepEqual(await lDel.json(), { deleted: true });
    assert.equal((await l1("GET", "/v1/me")).status, 401);
  } finally {
    await h.close();
  }
});

test("R7 review fixes: handover rejected across instances and full 16 sessions on stale instance never block new login", async () => {
  const h = await harness({ stripe: true });
  try {
    const dir = (await h.object("DIRECTORY", "primary")) as any;

    // 1. Handover cross-instance rejection (both initial claim and duplicate claim):
    //    approve handover on old instance, delete user + recreate via ensureIdentityUser without erasing DO,
    //    then handover create() returns 401 and leaves new users row untouched.
    const hTokens = await h.login("r7-handover");
    const hSub = hTokens.subject;
    const hApproverSid = (JSON.parse(Buffer.from(hTokens.access_token.split(".")[1]!, "base64url").toString("utf8")) as { sid: string }).sid;
    const hAcc = (await h.object("ACCOUNTS", hSub)) as {
      create(identity: { sub: string; email: string; name: string; picture: string }, id: string, name: string, shared?: boolean, proof?: string, handover?: { approvedBy: string; issue: number }): Promise<Response>;
      instanceIdForSession(sid: string): Promise<string | null>;
    };
    const oldInstanceId = await hAcc.instanceIdForSession(hApproverSid);
    assert.ok(oldInstanceId);
    const hIdentity = { sub: hSub, email: "r7-handover@example.test", name: "Old Name", picture: "" };
    const claimSid = "01ARZ3NDEKTSV4RRFFQ69G5F0A";
    const firstClaim = await hAcc.create(hIdentity, claimSid, "Tablet", false, undefined, { approvedBy: hApproverSid, issue: 1 });
    assert.equal(firstClaim.status, 200);

    // Delete user in Directory and recreate with new instance_id (without erasing old Account DO).
    await dir.deleteAccount(hSub);
    await dir.ensureIdentityUser({ sub: hSub, email: "r7-handover@example.test", name: "Fresh Name", picture: "" }, { matchEmail: false });
    const freshProfile = await dir.identityProfile(hSub);
    assert.ok(freshProfile?.instanceId);
    assert.notEqual(freshProfile.instanceId, oldInstanceId);

    // Direct upsertUser with stale expectedInstanceId fails 401 unauthorized without mutating new row.
    const staleUpsert = await dir.billingCallOutcome("upsertUser", [hIdentity, undefined, oldInstanceId]);
    assert.deepEqual(
      { ok: staleUpsert.ok, status: staleUpsert.status, error: staleUpsert.error },
      { ok: false, status: 401, error: "unauthorized" },
    );
    assert.equal((await dir.identityProfile(hSub))?.name, "Fresh Name");

    // Duplicate handover retry (issue: 2) on stale Account DO must be rejected 401.
    const dupHandover = await hAcc.create(hIdentity, claimSid, "Tablet", false, undefined, { approvedBy: hApproverSid, issue: 2 });
    assert.equal(dupHandover.status, 401);
    // Fresh handover claim (new sid) on stale Account DO must also be rejected 401.
    const newHandover = await hAcc.create(hIdentity, "01ARZ3NDEKTSV4RRFFQ69G5F0B", "Laptop", false, undefined, { approvedBy: hApproverSid, issue: 1 });
    assert.equal(newHandover.status, 401);
    assert.equal((await dir.identityProfile(hSub))?.name, "Fresh Name", "rejected stale handover must not overwrite new users row");

    // Also test handover when Directory row is deleted (profile === null) before recreate.
    await dir.deleteAccount(hSub);
    const deletedHandover = await hAcc.create(hIdentity, "01ARZ3NDEKTSV4RRFFQ69G5F0C", "Phone2", false, undefined, { approvedBy: hApproverSid, issue: 1 });
    assert.equal(deletedHandover.status, 401);

    // 2. Full 16 sessions on stale old instance must NOT block fresh login (200, not 429);
    //    while 16 sessions on the same live instance still return 429 too_many_sessions.
    const mTokens = await h.login("r7-max");
    const mSub = mTokens.subject;
    const mIdentity = { sub: mSub, email: "r7-max@example.test", name: "Max", picture: "" };
    const mAcc = (await h.object("ACCOUNTS", mSub)) as {
      create(identity: { sub: string; email: string; name: string; picture: string }, id: string, name: string): Promise<Response>;
    };
    const mFirst = h.as(mTokens);
    for (let i = 1; i < 16; i++) {
      const sid = `01ARZ3NDEKTSV4RRFFQ69G5M${String(i).padStart(2, "0")}`;
      const res = await mAcc.create(mIdentity, sid, `Device ${i}`);
      assert.equal(res.status, 200, `expected session #${i + 1} to succeed`);
    }
    const seventeenth = await mAcc.create(mIdentity, "01ARZ3NDEKTSV4RRFFQ69G5M99", "Device 17");
    assert.deepEqual(await errOf(seventeenth), [429, "too_many_sessions"]);

    // Delete in Directory without erasing Account DO; fresh login must clear stale 16 sessions and succeed with 200.
    await dir.deleteAccount(mSub);
    const freshMax = await h.login("r7-max");
    assert.equal(freshMax.subject, mSub);
    assert.equal((await h.as(freshMax)("GET", "/v1/me")).status, 200);
    assert.equal((await mFirst("GET", "/v1/auth/session")).status, 401, "old session from full stale instance must be invalidated");
  } finally {
    await h.close();
  }
});

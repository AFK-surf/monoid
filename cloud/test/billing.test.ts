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
    assert.equal(before.offers.length, 2);
    assert.deepEqual(before.offers[0], { plan: "pro", interval: "month", amount_cents: 1500, currency: "usd", limits: { ...PLANS.pro } });
    assert.deepEqual(before.offers[1], { plan: "pro", interval: "year", amount_cents: 14400, currency: "usd", limits: { ...PLANS.pro } });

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

    // Create 10 workspaces without invite codes; 11th refused.
    const wsIds: string[] = [];
    for (let i = 1; i <= PLANS.pro.workspaces; i++) {
      const id = await createWorkspace(bob, `Pro${i}`);
      assert.equal(typeof id, "string", `workspace ${i} created`);
      wsIds.push(id as string);
    }
    assert.deepEqual(await createWorkspace(bob, "Pro11"), [429, "too_many_workspaces"]);

    // Add 9 more people (10 total including owner); 11th refused.
    const ws = wsIds[0]!;
    const addRes = await bob("POST", `/v1/workspaces/${ws}/members`, {
      role: "member",
      emails: ["m1@example.test", "m2@example.test", "m3@example.test", "m4@example.test", "m5@example.test", "m6@example.test", "m7@example.test", "m8@example.test", "m9@example.test"],
    });
    assert.equal(addRes.status, 200);
    assert.deepEqual(
      await errOf(await bob("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["m10@example.test"] })),
      [429, "too_many_members"],
    );

    // Enroll 11th station and up to 30; 31st refused.
    const directory = (await h.object("DIRECTORY", "primary")) as { fillStations(workspace: string, n: number): Promise<void> };
    await directory.fillStations(ws, 10);
    assert.equal(await enrollStation(h, bob, ws), 200, "11th station allowed on pro");
    await directory.fillStations(wsIds[1]!, PLANS.pro.stations - 1);
    assert.equal(await enrollStation(h, bob, wsIds[1]!), 200, "30th station allowed on pro");
    assert.deepEqual(await enrollStation(h, bob, wsIds[1]!), [429, "too_many_stations"]);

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
    assert.deepEqual(await errOf(await carol("DELETE", "/v1/me")), [409, "active_subscription"]);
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

    // Blocked on DELETE /v1/me and both direct/federated can-delete queries.
    assert.deepEqual(await errOf(await bob("DELETE", "/v1/me")), [409, "active_subscription"]);
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    assert.deepEqual(await (await canDelete(externalSub)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });

    // Cancel and allow deletion.
    h.stripe!.setSubscription("live", { ...sub, status: "canceled", ended_at: h.now() });
    await sendWebhook(h, "live", { id: "evt_del_cancel", type: "customer.subscription.deleted", data: { object: { id: sub.id } } });

    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), { allowed: true });
    assert.deepEqual(await (await canDelete(externalSub)).json(), { allowed: true });
    assert.deepEqual(await (await bob("DELETE", "/v1/me")).json(), { deleted: true });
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

    // Clear override back to default live env: test subscription no longer grants Pro or blocks deletion.
    assert.equal((await admin("POST", `/v1/admin/users/${bobTokens.subject}/billing-env`, { env: null })).status, 200);
    const liveStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(liveStatus.test_mode, false);
    assert.equal(liveStatus.can_manage, false);
    assert.equal(liveStatus.plan, "free");
    assert.deepEqual(await (await bob("DELETE", "/v1/me")).json(), { deleted: true });

    // Real live subscription blocks switching user to test env (409 active_subscription) and still blocks deletion.
    const daveTokens = await h.login("dave");
    const dave = h.as(daveTokens);
    const daveCheckout = (await (await dave("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    h.stripe!.completeCheckout("live", daveCheckout.session_id);
    await dave("POST", "/v1/billing/sync", { session_id: daveCheckout.session_id });
    assert.deepEqual(
      await errOf(await admin("POST", `/v1/admin/users/${daveTokens.subject}/billing-env`, { env: "test" })),
      [409, "active_subscription"],
    );
    assert.equal(((await (await dave("GET", "/v1/billing/status")).json()) as any).plan, "pro");
    assert.deepEqual(await errOf(await dave("DELETE", "/v1/me")), [409, "active_subscription"]);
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

    // If paid in Stripe before webhook arrives, checkout returns 409 and both delete paths block.
    h.stripe!.completeCheckout("live", switched.session_id);
    assert.deepEqual(await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "year" })), [409, "already_subscribed"]);
    assert.deepEqual(await errOf(await bob("DELETE", "/v1/me")), [409, "active_subscription"]);
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });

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

    // Price changing to unknown immediately revokes Pro while keeping active billing status and blocking deletion.
    h.stripe!.setSubscription("live", { ...sub, status: "active", price_id: "price_unknown_changed" });
    await sendWebhook(h, "live", { id: "evt_price_unk", type: "customer.subscription.updated", data: { object: { id: sub.id } } });
    const downgraded = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(downgraded.plan, "free");
    assert.equal(downgraded.subscription.plan, "unknown");
    assert.equal(downgraded.subscription.status, "active");
    assert.deepEqual(await errOf(await bob("DELETE", "/v1/me")), [409, "active_subscription"]);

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

    // 2. Direct DELETE /v1/me and can-delete after payment (without calling checkout again).
    const firstSessId = [...h.stripe!.stores.get("live")!.sessions.keys()][0]!;
    h.stripe!.completeCheckout("live", firstSessId);
    assert.deepEqual(await (await canDelete(bobTokens.subject)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/account`,
    });
    assert.deepEqual(await errOf(await bob("DELETE", "/v1/me")), [409, "active_subscription"]);

    // 3. Active 'creating' lease blocks concurrent checkout and both deletion paths.
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    const dir = (await h.object("DIRECTORY", "primary")) as any;
    const lease = await dir.billingReserveCheckout(carolTokens.subject, "live", "month");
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
    await dir.billingReleasePendingCheckout(carolTokens.subject, "live", lease.attemptId);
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
    const reserveDeleted = await dir.billingCallOutcome("billingReserveCheckout", [carolTokens.subject, "live", "month"]);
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
    const staleReserve = await dir.billingCallOutcome("billingReserveCheckout", [bobTokens.subject, "live", "month"]);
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
        interval: "month",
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
    prices: { pro_monthly: "price_live_m", pro_yearly: "price_live_y" },
  };
  const baseTest = {
    secret_key: "sk_test_abc",
    webhook_secret: "whsec_test_1",
    prices: { pro_monthly: "price_test_m", pro_yearly: "price_test_y" },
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
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, prices: { pro_monthly: "price_same", pro_yearly: "price_same" } } } }), null);
  assert.equal(parse({ default_env: "live", envs: { live: { ...baseLive, prices: { pro_monthly: "prod_1", pro_yearly: "price_2" } } } }), null);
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

    // Valid checkout writes /account?billing=success&session_id={CHECKOUT_SESSION_ID} and /account?billing=cancel.
    const checkout = (await (await bob("POST", "/v1/billing/checkout", {
      plan: "pro",
      interval: "month",
      expected_env: "live",
      expected_amount_cents: 1500,
      expected_currency: "usd",
    })).json()) as any;
    const storedSess = hRk.stripe!.stores.get("live")!.sessions.get(checkout.session_id)!;
    assert.equal(storedSess.success_url, `${hRk.origin}/account?billing=success&session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(storedSess.cancel_url, `${hRk.origin}/account?billing=cancel`);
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
    assert.deepEqual(
      await errOf(await bob("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })),
      [503, "billing_not_configured"],
    );

    assert.equal((await admin("POST", `/v1/admin/users/${carolTokens.subject}/billing-env`, { env: "test" })).status, 200);
    const carolTestStatus = (await (await carol("GET", "/v1/billing/status")).json()) as any;
    assert.equal(carolTestStatus.enabled, true);
    assert.equal(carolTestStatus.test_mode, true);
    assert.equal(carolTestStatus.offers.length, 2);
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
      assert.deepEqual(await errOf(await user("DELETE", "/v1/me")), [409, "active_subscription"]);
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
    assert.deepEqual(st1.pending_checkout, { attempt_id: attemptId, interval: "month", expires_at: sess.expires_at });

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
    assert.deepEqual(cancelMissing.pending_checkout, { attempt_id: attemptId, interval: "month", expires_at: sess.expires_at });

    h.stripe!.requests.length = 0;
    const cancelStale = (await (await user("POST", "/v1/billing/sync", { cancel: true, attempt_id: "stale_attempt_id" })).json()) as any;
    assert.equal(h.stripe!.requests.length, 0);
    assert.equal(store.sessions.get(co.session_id)!.status, "open");
    assert.deepEqual(cancelStale.pending_checkout, { attempt_id: attemptId, interval: "month", expires_at: sess.expires_at });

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

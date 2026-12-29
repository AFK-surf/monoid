import assert from "node:assert/strict";
import test from "node:test";
import { PLANS } from "../src/directory/types.ts";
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

async function enrollStation(h: Harness, who: As, workspace: string) {
  const issued = await who("POST", `/v1/workspaces/${workspace}/enrollments`, { name: "box" });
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
    body: JSON.stringify({ token, station, signature, version: "0.5.0" }),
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

    // Portal session works once customer exists.
    const portalRes = await bob("POST", "/v1/billing/portal", { return_url: `${h.origin}/?settings=account` });
    assert.equal(portalRes.status, 200);
    assert.ok(((await portalRes.json()) as any).url.startsWith("https://billing.stripe.example/portal/"));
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

    // Unknown price fails closed.
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    const carolCheckout = (await (await carol("POST", "/v1/billing/checkout", { plan: "pro", interval: "month" })).json()) as any;
    const unknownSub = h.stripe!.completeCheckout("live", carolCheckout.session_id, { price_id: "price_unknown_999" });
    const unkRes = await sendWebhook(h, "live", {
      id: "evt_unknown_price",
      type: "checkout.session.completed",
      data: { object: { id: carolCheckout.session_id, subscription: unknownSub.id } },
    });
    assert.deepEqual(await unkRes.json(), { ok: true, ignored: true, reason: "unknown_price" });
    assert.equal(((await (await carol("GET", "/v1/billing/status")).json()) as any).plan, "free");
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
      billing_portal_url: `${h.origin}/?settings=account`,
    });
    assert.deepEqual(await (await canDelete(externalSub)).json(), {
      allowed: false,
      billing_portal_url: `${h.origin}/?settings=account`,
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

    // Clear override back to default live env.
    assert.equal((await admin("POST", `/v1/admin/users/${bobTokens.subject}/billing-env`, { env: null })).status, 200);
    const liveStatus = (await (await bob("GET", "/v1/billing/status")).json()) as any;
    assert.equal(liveStatus.test_mode, false);
    assert.equal(liveStatus.can_manage, false);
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

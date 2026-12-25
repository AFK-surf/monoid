import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { featherlessApiBase, featherlessCreditsUrl, featherlessQuotaOf } from "../src/accounts/quota.ts";
import { providerFaviconOrigins } from "../src/accounts/favicon.ts";

describe("featherless quota", () => {
  it("normalizes api base and credits balance url", () => {
    assert.equal(featherlessApiBase(undefined), "https://api.featherless.ai/v1");
    assert.equal(featherlessApiBase("https://api.featherless.ai/v1///"), "https://api.featherless.ai/v1");
    assert.equal(featherlessCreditsUrl("https://api.featherless.ai/v1"), "https://api.featherless.ai/credits/balance");
    assert.equal(featherlessCreditsUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/credits/balance");
  });

  it("parses Pay-As-You-Go /v1/plan credits string and /credits/balance available_usd", () => {
    const fromPlan = featherlessQuotaOf(
      { id: "feather_request_pricing", name: "Pay-As-You-Go", concurrency: 100, credits: "50.00" },
      "en",
    );
    assert.equal(fromPlan.state, "ok");
    assert.equal(fromPlan.plan, "Pay-As-You-Go");
    assert.equal(fromPlan.detail, "100 concurrency");
    assert.deepEqual(fromPlan.credits, { hasCredits: true, unlimited: false, balance: "$50.00" });

    const fromBalance = featherlessQuotaOf(
      { id: "feather_request_pricing", name: "Pay-As-You-Go", concurrency: 100, credits: null },
      "en",
      { balance_usd: "42.500000000", reserved_usd: "0.012000000", available_usd: "42.488000000", currency: "usd" },
    );
    assert.equal(fromBalance.state, "ok");
    assert.equal(fromBalance.plan, "Pay-As-You-Go");
    assert.equal(fromBalance.detail, "100 concurrency");
    assert.deepEqual(fromBalance.credits, { hasCredits: true, unlimited: false, balance: "$42.49" });
  });

  it("parses credit balance PAYG plan", () => {
    const q = featherlessQuotaOf(
      { plan_type: "pay_as_you_go", concurrency_units: 4, credit_balance: { balance: 12.5, currency: "USD" } },
      "en",
    );
    assert.equal(q.state, "ok");
    assert.equal(q.plan, "pay_as_you_go");
    assert.equal(q.detail, "4 concurrency");
    assert.deepEqual(q.credits, { hasCredits: true, unlimited: false, balance: "$12.50" });
  });

  it("parses zero numeric credit balance", () => {
    const q = featherlessQuotaOf({ plan_type: "developer", credit_balance: 0 }, "en");
    assert.equal(q.state, "ok");
    assert.equal(q.plan, "developer");
    assert.deepEqual(q.credits, { hasCredits: false, unlimited: false, balance: "$0.00" });
  });

  it("parses flat-rate subscription plan without credit balance", () => {
    const q = featherlessQuotaOf({ plan_type: "premium", concurrency_units: 8 }, "en");
    assert.equal(q.state, "ok");
    assert.equal(q.plan, "premium");
    assert.equal(q.detail, "8 concurrency");
    assert.deepEqual(q.credits, { hasCredits: true, unlimited: true, balance: null });
  });

  it("returns unsupported for empty plan object", () => {
    const q = featherlessQuotaOf({}, "en");
    assert.equal(q.state, "unsupported");
  });
});

describe("providerFaviconOrigins", () => {
  it("falls back from api subdomain to apex domain", () => {
    assert.deepEqual(providerFaviconOrigins("https://api.featherless.ai/v1"), [
      "https://api.featherless.ai",
      "https://featherless.ai",
    ]);
    assert.deepEqual(providerFaviconOrigins("https://inference.example.com/openai/v1"), [
      "https://inference.example.com",
      "https://example.com",
    ]);
  });

  it("keeps non-api hosts and IPs as single origin", () => {
    assert.deepEqual(providerFaviconOrigins("https://example.com/v1"), ["https://example.com"]);
    assert.deepEqual(providerFaviconOrigins("http://127.0.0.1:8080/v1"), ["http://127.0.0.1:8080"]);
    assert.deepEqual(providerFaviconOrigins("not-a-url"), []);
  });
});

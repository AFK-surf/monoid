import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bf16ApiBase, bf16QuotaOf } from "../src/accounts/quota.ts";
import { providerFaviconOrigins } from "../src/accounts/favicon.ts";
import { endpoints, find, groupOf, runtimesOf } from "../src/agents/providers.ts";

describe("bf16 provider", () => {
  it("registers hosted multi-protocol endpoints and runtimes", () => {
    const src = find("bf16");
    assert.ok(src);
    assert.equal(src.name, "bf16.ai");
    assert.equal(groupOf("bf16"), "hosted");
    const at = endpoints(src, undefined, undefined);
    assert.deepEqual(at, {
      chat: "https://api.bf16.ai/v1",
      responses: "https://api.bf16.ai/v1",
      anthropic: "https://api.bf16.ai",
      decision: undefined,
    });
    assert.deepEqual(runtimesOf(at!), ["claude", "codex", "dsh", "pi", "mar"]);
  });

  it("normalizes api base", () => {
    assert.equal(bf16ApiBase(undefined), "https://api.bf16.ai/v1");
    assert.equal(bf16ApiBase("  "), "https://api.bf16.ai/v1");
    assert.equal(bf16ApiBase("https://api.bf16.ai/v1///"), "https://api.bf16.ai/v1");
  });

  it("parses /v1/me balance, tier, and concurrency", () => {
    const q = bf16QuotaOf(
      {
        object: "account",
        balance: { available_usd: 42.488, reserved_usd: 0.012 },
        tier: { id: "L1", name: "Tier 1", max_concurrent_requests: 10, requests_per_minute: 600 },
        concurrency: { limit: 10, in_use: 1 },
      },
      "en",
    );
    assert.equal(q.state, "ok");
    assert.equal(q.plan, "Tier 1");
    assert.equal(q.detail, "10 concurrency");
    assert.deepEqual(q.credits, { hasCredits: true, unlimited: false, balance: "$42.49" });
  });

  it("parses zero balance and tier max_concurrent_requests fallback", () => {
    const q = bf16QuotaOf(
      {
        balance: { available_usd: 0, reserved_usd: 0 },
        tier: { id: "L0", name: "Free", max_concurrent_requests: 3 },
      },
      "en",
    );
    assert.equal(q.state, "ok");
    assert.equal(q.plan, "Free");
    assert.equal(q.detail, "3 concurrency");
    assert.deepEqual(q.credits, { hasCredits: false, unlimited: false, balance: "$0.00" });
  });

  it("returns unsupported for empty object and unavailable for non-object", () => {
    assert.equal(bf16QuotaOf({}, "en").state, "unsupported");
    assert.equal(bf16QuotaOf(null, "en").state, "unavailable");
  });

  it("derives bf16.ai favicon origins", () => {
    assert.deepEqual(providerFaviconOrigins("https://api.bf16.ai/v1"), [
      "https://api.bf16.ai",
      "https://bf16.ai",
    ]);
  });
});

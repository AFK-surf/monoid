import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { URLS } from "../src/accounts/profiles.ts";
import { checkQuota, openrouterApiBase, openrouterQuotaOf } from "../src/accounts/quota.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { provider } from "./accounts-fakes.ts";

describe("OpenRouter balance and key limit quota", { concurrency: true }, () => {
  test("openrouterApiBase normalizes default and trailing slashes", () => {
    assert.equal(openrouterApiBase(undefined), "https://openrouter.ai/api/v1");
    assert.equal(openrouterApiBase("http://127.0.0.1:9999/api/v1///"), "http://127.0.0.1:9999/api/v1");
  });

  test("unrestricted key falls back to /credits and reports remaining balance", async (t) => {
    const p = await provider((req) => {
      if (req.url === "/api/v1/key") {
        return { status: 200, body: { data: { label: "main", limit: null, limit_remaining: null, usage: 12.5 } } };
      }
      if (req.url === "/api/v1/credits") {
        return { status: 200, body: { data: { total_credits: 50, total_usage: 12.345 } } };
      }
      return { status: 404, body: {} };
    });
    t.after(p.close);
    const urls = { ...URLS, openrouter: p.base + "/api/v1" };
    const profile = {
      id: "openrouter",
      runtime: "pi",
      home: "homes/openrouter",
      access: { kind: "api-provider", provider: "openrouter", key: "sk-or-test" },
    } as const;

    const result = await checkQuota(hubConfig({ profiles: [profile] }, "/x").profiles[0]!, {}, undefined, urls, "en");
    assert.equal(result.state, "ok");
    assert.deepEqual(result.windows, []);
    assert.deepEqual(result.credits, { hasCredits: true, unlimited: false, balance: "$37.66" });
    assert.deepEqual(
      p.asked.map((r) => [r.method, r.url, r.headers.authorization]),
      [
        ["GET", "/api/v1/key", "Bearer sk-or-test"],
        ["GET", "/api/v1/credits", "Bearer sk-or-test"],
      ],
    );
  });

  test("capped key reports limit window and remaining balance without querying /credits", async (t) => {
    const p = await provider((req) => {
      if (req.url === "/api/v1/key") {
        return { status: 200, body: { data: { label: "team", limit: 20, limit_remaining: 5, limit_reset: "monthly", usage: 15 } } };
      }
      return { status: 500, body: {} };
    });
    t.after(p.close);
    const urls = { ...URLS, openrouter: p.base + "/api/v1" };
    const profile = {
      id: "openrouter",
      runtime: "pi",
      home: "homes/openrouter",
      access: { kind: "api-provider", provider: "openrouter", key: "sk-or-capped" },
    } as const;

    const result = await checkQuota(hubConfig({ profiles: [profile] }, "/x").profiles[0]!, {}, undefined, urls, "en");
    assert.equal(result.state, "ok");
    assert.deepEqual(result.windows, [
      { label: "每月", kind: "monthly", usedPercent: 75, resetsAt: null, minutes: 43200 },
    ]);
    assert.deepEqual(result.credits, { hasCredits: true, unlimited: false, balance: "$5.00" });
    assert.equal(p.asked.length, 1);
  });

  test("openrouterQuotaOf returns unsupported when neither limit_remaining nor credits are present", () => {
    const q = openrouterQuotaOf({ data: { limit: null, limit_remaining: null } }, null, "en");
    assert.equal(q.state, "unsupported");
  });
});

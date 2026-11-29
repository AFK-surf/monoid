// API key priority ordering and 402 / insufficient-credits anti-flapping failover.
import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf, isCreditFailure } from "../src/agents/runtime.ts";
import { pickProfile } from "../src/sessions/pool.ts";
import type { Profile } from "../src/sessions/config.ts";
import { Rig, message, settle, testClock } from "./hub-fakes.ts";

function apiKeyProfile(id: string, provider: string, priority: number | undefined, models: string[], runtime: Profile["runtime"] = "claude"): Profile {
  return {
    id,
    name: id,
    runtime,
    runtimes: [runtime],
    access: { kind: "api-provider", provider, key: `sk-${id}` },
    home: `/tmp/${id}`,
    env: {},
    models,
    named: [],
    backgroundOnMessage: true,
    ...(priority !== undefined ? { priority } : {}),
  };
}

test("failureOf and isCreditFailure classify 402 and credit exhaustion ahead of auth", () => {
  const creditErrors = [
    "HTTP 402 Payment Required",
    "402: This request requires more credits, or fewer max_tokens. You can afford up to 512 tokens.",
    "Error: API key has insufficient credits to complete this request",
    "Your account has insufficient balance; please add credits",
    "You exceeded your current quota, please check your plan and billing details",
    "Billing hard limit has been reached",
  ];
  for (const msg of creditErrors) {
    assert.equal(failureOf(msg), "rate_limit", `expected rate_limit for: ${msg}`);
    assert.equal(isCreditFailure(msg), true, `expected isCreditFailure for: ${msg}`);
  }
  assert.equal(failureOf("401 Unauthorized: invalid API key"), "auth");
  assert.equal(isCreditFailure("401 Unauthorized: invalid API key"), false);
  assert.equal(failureOf("429 Too Many Requests: rate limit exceeded"), "rate_limit");
  assert.equal(isCreditFailure("429 Too Many Requests: rate limit exceeded"), false);
});

test("pickProfile strictly respects API key priority over load and recency while keeping subscriptions first", () => {
  const sub: Profile = {
    id: "sub",
    name: "Claude Sub",
    runtime: "claude",
    runtimes: ["claude"],
    access: { kind: "subscription" },
    home: "/tmp/sub",
    env: {},
    models: ["claude-sonnet-4"],
    named: [],
    backgroundOnMessage: true,
  };
  const keyA = apiKeyProfile("deepseek", "deepseek", 2, ["claude-sonnet-4"]);
  const keyB = apiKeyProfile("vertex", "google-vertex", 0, ["claude-sonnet-4"]);
  const keyC = apiKeyProfile("openrouter", "openrouter", 1, ["claude-sonnet-4"]);
  const keyUnset = apiKeyProfile("unset", "custom", undefined, ["claude-sonnet-4"]);

  const ok = () => ({ check: { state: "ok" as const }, quota: { state: "unsupported" as const, windows: [], checkedAt: 0 } });
  const loads = new Map([["vertex", 20], ["openrouter", 0], ["deepseek", 0], ["unset", 0], ["sub", 5]]);
  const picked = new Map([["vertex", 9999], ["openrouter", 1], ["deepseek", 1], ["unset", 1], ["sub", 9999]]);

  // Subscription still beats API keys when healthy.
  const withSub = pickProfile([keyA, keyB, keyC, sub], "claude-sonnet-4", {
    health: ok,
    load: (id) => loads.get(id) ?? 0,
    lastPicked: (id) => picked.get(id) ?? 0,
    now: () => 10_000,
  }, true);
  assert.equal(withSub.id, "sub");

  // Among API keys, priority 0 beats 1 beats 2 beats unset despite higher load & recency on priority 0.
  const keysOnly = pickProfile([keyUnset, keyA, keyC, keyB], "claude-sonnet-4", {
    health: ok,
    load: (id) => loads.get(id) ?? 0,
    lastPicked: (id) => picked.get(id) ?? 0,
    now: () => 10_000,
  }, true);
  assert.equal(keysOnly.id, "vertex");

  // If priority 0 is spent, next is priority 1 (openrouter), not priority 2 or unset.
  const fallback = pickProfile([keyUnset, keyA, keyC, keyB], "claude-sonnet-4", {
    health: (id) => ({ ...ok(), spent: id === "vertex" }),
    load: (id) => loads.get(id) ?? 0,
    lastPicked: (id) => picked.get(id) ?? 0,
    now: () => 10_000,
  }, true);
  assert.equal(fallback.id, "openrouter");
});

test("Accounts.spend retries transient 402/credit failures with debounce before failing over and cools down temporarily", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles = [
        {
          id: "or",
          name: "OpenRouter",
          runtime: "claude",
          access: { kind: "api-provider", provider: "openrouter", key: "sk-or" },
          home: "homes/or",
          env: {},
          models: ["claude-sonnet-4"],
          priority: 0,
        },
        {
          id: "ant",
          name: "Anthropic API",
          runtime: "claude",
          access: { kind: "anthropic-api", key: "sk-ant" },
          home: "homes/ant",
          env: {},
          models: ["claude-sonnet-4"],
          priority: 1,
        },
      ];
    });
    r.hub.accounts.setHealth(() => ({ check: { state: "ok" }, quota: { state: "unsupported", windows: [], checkedAt: 0 } }));

    const m = message();
    await r.accept(m);
    await settle();
    const agent = r.claude.last();
    const key = agent.options.route;
    assert.equal(r.session(key).profile, "or", "starts on priority 0 API key");

    const err402 = "HTTP 402: This request requires more credits, or fewer max_tokens";

    // Strike 1: returns 15s grace retry without marking spent or failing over.
    const s1 = await r.hub.accounts.spend(key, "or", null, err402);
    assert.deepEqual(s1, { retry: 15, credit: true });
    assert.equal(r.session(key).profile, "or");
    assert.equal(Boolean(r.hub.accounts.healthOf("or").spent), false);

    // Burst within 10s debounce window: stays at strike 1 (15s retry), does not count as strike 2.
    await time.adjust(3_000);
    const burst = await r.hub.accounts.spend(key, "or", null, err402);
    assert.deepEqual(burst, { retry: 15, credit: true });
    assert.equal(r.session(key).profile, "or");

    // Strike 2 (>= 10s later): returns 30s grace retry, still stays on priority 0.
    await time.adjust(15_000);
    const s2 = await r.hub.accounts.spend(key, "or", null, err402);
    assert.deepEqual(s2, { retry: 30, credit: true });
    assert.equal(r.session(key).profile, "or");
    assert.equal(Boolean(r.hub.accounts.healthOf("or").spent), false);

    // If the provider recovers (e.g. top-up finished) and a turn completes, strikes reset.
    r.hub.accounts.noteTurnSucceeded(key);
    await time.adjust(15_000);
    const afterRecovery = await r.hub.accounts.spend(key, "or", null, err402);
    assert.deepEqual(afterRecovery, { retry: 15, credit: true }, "successful turn resets credit strike counter");

    // Now simulate persistent exhaustion: strike 2 -> strike 3 -> failover to priority 1 ("ant").
    await time.adjust(15_000);
    assert.deepEqual(await r.hub.accounts.spend(key, "or", null, err402), { retry: 30, credit: true });
    await time.adjust(30_000);
    const moved = await r.hub.accounts.spend(key, "or", null, err402);
    assert.deepEqual(moved, ["OpenRouter", "Anthropic API"], "3rd persistent credit error fails over to next priority API key");
    assert.equal(r.session(key).profile, "ant");
    assert.equal(r.hub.accounts.healthOf("or").spent, true, "exhausted API key enters temporary cooldown");

    // After 15 min cooldown expires, priority 0 key automatically becomes usable again.
    await time.adjust(15 * 60_000 + 1_000);
    assert.equal(Boolean(r.hub.accounts.healthOf("or").spent), false, "cooldown expires automatically");
    const picked = r.hub.accounts.pick(r.config.profiles, "claude-sonnet-4", false);
    assert.equal(picked.id, "or", "recovered priority 0 key is preferred again");
  } finally {
    await r.close();
  }
});

test("subscription with 100% used window and usable overage credits stays usable after included subscriptions and ahead of API keys", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles = [
        {
          id: "cx-overage",
          name: "Codex Pro (Overage Credits)",
          runtime: "codex",
          access: { kind: "subscription" },
          home: "homes/cx-overage",
          env: {},
          models: ["gpt-6.2-astra"],
        },
        {
          id: "cx-included",
          name: "Codex Pro (Included)",
          runtime: "codex",
          access: { kind: "subscription" },
          home: "homes/cx-included",
          env: {},
          models: ["gpt-6.2-astra"],
        },
        {
          id: "or-codex",
          name: "OpenRouter",
          runtime: "codex",
          access: { kind: "api-provider", provider: "openrouter", key: "sk-or" },
          home: "homes/or-codex",
          env: {},
          models: ["gpt-6.2-astra"],
          priority: 0,
        },
      ];
      raw.apps = [{ id: "gpt", bind: { runtime: "codex", model: "gpt-6.2-astra" } }];
    });

    let includedUsed = 20;
    let checkedAt = 1_000;
    r.hub.accounts.setHealth((id) => {
      if (id === "cx-overage") {
        return {
          check: { state: "ok" },
          quota: {
            state: "ok",
            windows: [{ label: "每周", usedPercent: 100, resetsAt: 9_000_000_000, minutes: 10080 }],
            credits: { hasCredits: true, unlimited: false, balance: "60822.8163200000" },
            checkedAt,
          },
        };
      }
      if (id === "cx-included") {
        return {
          check: { state: "ok" },
          quota: {
            state: "ok",
            windows: [{ label: "每周", usedPercent: includedUsed, resetsAt: 9_000_000_000, minutes: 10080 }],
            checkedAt,
          },
        };
      }
      return { check: { state: "ok" }, quota: { state: "unsupported", windows: [], checkedAt } };
    });

    // 1. Included subscription allowance beats overage-credit subscription.
    assert.equal(r.hub.accounts.pick(r.config.profiles, "gpt-6.2-astra", true).id, "cx-included");

    // 2. When `cx-included` is also at 100% (no credits), `cx-overage` stays usable and beats the API key.
    includedUsed = 100;
    assert.equal(r.hub.accounts.pick(r.config.profiles, "gpt-6.2-astra", true).id, "cx-overage");

    // 3. A session started on `cx-overage` stays on `cx-overage` across turns instead of moving to an API key.
    await r.accept(message({ text: "<@UGPT> check overage" }), "gpt");
    await settle();
    const agent = r.codex.last();
    const key = agent.options.route;
    assert.equal(r.session(key).profile, "cx-overage");
    agent.complete();
    await settle();
    assert.equal(r.hub.accounts.runOn(key).id, "cx-overage");

    // 4. If `cx-overage` actually fails a turn with `rate_limit`, a subsequent quota refresh still reporting
    // 100% window + positive credits does NOT prematurely clear `spent` (preventing flapping); an explicit reset does.
    await time.adjust(5_000);
    r.hub.accounts.spend(key, "cx-overage", null, "usage limit reached");
    checkedAt = 20_000;
    assert.equal(r.hub.accounts.healthOf("cx-overage").spent, true);
    assert.equal(r.hub.accounts.pick(r.config.profiles, "gpt-6.2-astra", true).id, "or-codex");

    r.hub.accounts.resetAllowance("cx-overage");
    assert.equal(Boolean(r.hub.accounts.healthOf("cx-overage").spent), false);
    assert.equal(r.hub.accounts.pick(r.config.profiles, "gpt-6.2-astra", true).id, "cx-overage");
  } finally {
    await r.close();
  }
});

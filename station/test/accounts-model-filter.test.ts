import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { filterCommandCodeModels, filterOpenCodeModels, parseCommandCodeBilling } from "../src/accounts/model-filter.ts";
import { checkProfile, URLS } from "../src/accounts/profiles.ts";
import { checkQuota } from "../src/accounts/quota.ts";
import { hubConfig } from "../src/sessions/config.ts";

type Asked = { method: string; url: string; headers: Record<string, string | string[] | undefined> };

async function mockHttp(answer: (req: Asked) => { status: number; body: unknown }) {
  const asked: Asked[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const entry = { method: req.method ?? "", url: req.url ?? "", headers: req.headers };
      asked.push(entry);
      const reply = answer(entry);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${port}`,
    asked,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const base = { runtime: "claude" as const, key: "", via: {}, home: "/tmp/unused", env: {}, machine: false, lang: "zh" as const };

const CC_CATALOG = {
  object: "list",
  data: [
    { id: "deepseek/deepseek-v4.1-flash", category: "opensource", minimumPlan: "individual-go" },
    { id: "claude-sonnet-5-6", category: "opensource", minimumPlan: "individual-goat" },
    { id: "gpt-6.2-sol", category: "premium", minimumPlan: "individual-pro" },
    { id: "claude-opus-5-6", category: "premium", minimumPlan: "individual-provider" },
    { id: "gpt-6.1-sol", category: "premium", minimumPlan: "individual-max" },
    { id: "ultra-only", category: "premium", minimumPlan: null },
    { id: "internal-hidden", category: "opensource", minimumPlan: "individual-go", hidden: true },
    { id: "cat-only-open", category: "opensource" },
    { id: "cat-only-prem", category: "premium" },
    { id: "legacy:batch", category: "opensource", minimumPlan: "individual-go" },
  ],
};

test("Command Code model filter enforces plan hierarchy, extra credits, hidden flag, and fail-open", () => {
  const goat = parseCommandCodeBilling(
    { credits: { purchasedCredits: 0, freeCredits: 0 } },
    { data: { planId: "individual-goat", status: "active" } },
  );
  assert.equal(goat.planId, "individual-goat");
  assert.equal(goat.planName, "GOAT");
  assert.equal(goat.hasExtraCredits, false);
  assert.deepEqual(filterCommandCodeModels(CC_CATALOG, goat), [
    "cat-only-open",
    "claude-sonnet-5-6",
    "deepseek/deepseek-v4.1-flash",
  ]);

  const pro = parseCommandCodeBilling(
    { credits: { purchasedCredits: 0, freeCredits: 0 } },
    { data: { planId: "individual-pro", status: "active" } },
  );
  assert.equal(pro.planName, "Pro");
  assert.deepEqual(filterCommandCodeModels(CC_CATALOG, pro), [
    "cat-only-open",
    "cat-only-prem",
    "claude-sonnet-5-6",
    "deepseek/deepseek-v4.1-flash",
    "gpt-6.2-sol",
  ]);

  const withCredits = parseCommandCodeBilling(
    { credits: { purchasedCredits: 5, freeCredits: 0 } },
    { data: { planId: "individual-goat", status: "active" } },
  );
  assert.equal(withCredits.hasExtraCredits, true);
  assert.deepEqual(filterCommandCodeModels(CC_CATALOG, withCredits), [
    "cat-only-open",
    "cat-only-prem",
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "deepseek/deepseek-v4.1-flash",
    "gpt-6.1-sol",
    "gpt-6.2-sol",
    "ultra-only",
  ]);

  // Billing unavailable -> fail-open, still hides `hidden: true` and `:batch`.
  assert.deepEqual(filterCommandCodeModels(CC_CATALOG, null), [
    "cat-only-open",
    "cat-only-prem",
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "deepseek/deepseek-v4.1-flash",
    "gpt-6.1-sol",
    "gpt-6.2-sol",
    "ultra-only",
  ]);
});

test("checkProfile filters Command Code models using ?view=client and billing context", async (t) => {
  let planId = "individual-goat";
  let extra = 0;
  let billingDown = false;
  const cc = await mockHttp((asked) => {
    if (asked.url === "/provider/v1/chat/completions") return { status: 400, body: { error: "messages required" } };
    if (asked.url === "/provider/v1/models?view=client") return { status: 200, body: CC_CATALOG };
    if (asked.url === "/v1/whoami?limits=1") return billingDown ? { status: 500, body: {} } : { status: 200, body: { org: { id: "org_1" } } };
    if (asked.url === "/v1/billing/credits?orgId=org_1") return { status: 200, body: { credits: { purchasedCredits: extra, freeCredits: 0 } } };
    if (asked.url === "/v1/billing/subscriptions?orgId=org_1") return { status: 200, body: { data: { planId, status: "active" } } };
    return { status: 404, body: {} };
  });
  t.after(cc.close);
  const urls = { ...URLS, commandCode: `${cc.base}/provider/v1` };
  const via = { provider: "command-code" };

  const goat = await checkProfile({ ...base, kind: "api-provider", key: "good", via, urls });
  assert.equal(goat.state, "ok");
  assert.equal(goat.plan, "GOAT");
  assert.deepEqual(goat.models, ["cat-only-open", "claude-sonnet-5-6", "deepseek/deepseek-v4.1-flash"]);

  planId = "individual-pro";
  const pro = await checkProfile({ ...base, kind: "api-provider", key: "good", via, urls });
  assert.equal(pro.plan, "Pro");
  assert.deepEqual(pro.models, ["cat-only-open", "cat-only-prem", "claude-sonnet-5-6", "deepseek/deepseek-v4.1-flash", "gpt-6.2-sol"]);

  planId = "individual-goat";
  extra = 10;
  const credited = await checkProfile({ ...base, kind: "api-provider", key: "good", via, urls });
  assert.equal(credited.models?.includes("claude-opus-5-6"), true);
  assert.equal(credited.models?.includes("internal-hidden"), false);

  extra = 0;
  billingDown = true;
  const failOpen = await checkProfile({ ...base, kind: "api-provider", key: "good", via, urls });
  assert.equal(failOpen.state, "ok");
  assert.equal(failOpen.models?.includes("claude-opus-5-6"), true);
  assert.equal(failOpen.models?.includes("internal-hidden"), false);
});

test("OpenCode model filter drops non-chat, deprecated, and plan-ineligible models", async (t) => {
  const catalog = {
    object: "list",
    data: [
      { id: "deepseek-v4.1-flash", type: "chat", go: { monthly_usage: { go: 100, "go-plus": 200 } } },
      { id: "plus-only-model", type: "chat", go: { monthly_usage: { "go-plus": 60 } } },
      { id: "free-chat", type: "chat", go: { monthly_usage: null } },
      { id: "old-chat", type: "chat", status: "deprecated", go: { monthly_usage: { go: 100, "go-plus": 200 } } },
      { id: "jev-1.16", type: "decision", go: { monthly_usage: { go: 10, "go-plus": 40 } } },
      { id: "text-embedding-3-small", type: "embedding", go: { monthly_usage: { go: 10, "go-plus": 40 } } },
      { id: "veo-3.1", type: "video" },
      { id: "gpt-image-2.5", type: "image" },
      { id: "whisper-large-v3", type: "transcription" },
      { id: "kokoro-82m", type: "speech" },
      { id: "gpt-live-1", type: "realtime" },
    ],
  };

  assert.deepEqual(filterOpenCodeModels(catalog, "go"), ["deepseek-v4.1-flash", "free-chat"]);
  assert.deepEqual(filterOpenCodeModels(catalog, "go-plus"), ["deepseek-v4.1-flash", "free-chat", "plus-only-model"]);
  assert.deepEqual(filterOpenCodeModels(catalog, null), ["deepseek-v4.1-flash", "free-chat", "plus-only-model"]);

  let usageBody: Record<string, unknown> = { plan: "go", usage: { rolling: { percent: 10, resetsAt: "2026-12-24T00:00:00Z" } } };
  const oc = await mockHttp((asked) => {
    if (asked.url === "/zen/go/v1/usage") return { status: 200, body: usageBody };
    if (asked.url === "/zen/go/v1/models") return { status: 200, body: catalog };
    return { status: 404, body: {} };
  });
  t.after(oc.close);
  const urls = { ...URLS, opencode: `${oc.base}/zen/go` };

  const goCheck = await checkProfile({ ...base, kind: "opencode-go", key: "good", urls });
  assert.equal(goCheck.state, "ok");
  assert.equal(goCheck.plan, "go");
  assert.deepEqual(goCheck.models, ["deepseek-v4.1-flash", "free-chat"]);

  const profile = hubConfig({ profiles: [{ id: "oc", runtime: "claude", home: "homes/oc", access: { kind: "opencode-go", key: "good" } }] }, "/x").profiles[0]!;
  const q = await checkQuota(profile, {}, undefined, urls, "en");
  assert.equal(q.state, "ok");
  assert.equal(q.plan, "go");

  usageBody = { plan: "go-plus", usage: { rolling: { percent: 10, resetsAt: "2026-12-24T00:00:00Z" } } };
  const plusCheck = await checkProfile({ ...base, kind: "opencode-go", key: "good", urls });
  assert.equal(plusCheck.plan, "go-plus");
  assert.deepEqual(plusCheck.models, ["deepseek-v4.1-flash", "free-chat", "plus-only-model"]);
});

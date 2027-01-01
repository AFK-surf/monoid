import assert from "node:assert/strict";
import test from "node:test";
import { Response as MFResponse } from "miniflare";
import { harness } from "./harness.ts";
import { catalog, catalogAliases, checkModels, serveModels } from "../src/models.ts";

// GET /v1/models: models.dev's catalog as stations read it (src/models.ts).

/// models.dev as it answers, cut to two makers: a model's canonical entry (models.json) and the providers' (api.json),
/// one of them reselling the other's model at a price of its own.
const CANONICAL = {
  "anthropic/claude-opus-5-5": { name: "Claude Opus 5.5", family: "claude-opus", reasoning: true, modalities: { input: ["text", "image", "pdf"], output: ["text"] }, limit: { context: 1_000_000, output: 128_000 } },
  "deepseek/deepseek-v4-pro": { name: "DeepSeek V4 Pro", reasoning: true, modalities: { input: ["text"], output: ["text"] }, limit: { context: 1_000_000, output: 384_000 } },
  "nowhere/odd": { name: "Odd", modalities: { input: "text" }, limit: { context: -1 } },
};
const PROVIDERS = {
  anthropic: { name: "Anthropic", models: { "claude-opus-5-5": { reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }], cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } } } },
  openrouter: { models: { "deepseek/deepseek-v4-pro": { cost: { input: 9, output: 9 } } } },
};

test("each model is keyed without its maker, with its maker's own prices and effort levels", () => {
  assert.deepEqual(catalog(CANONICAL, PROVIDERS), {
    "claude-opus-5-5": {
      name: "Claude Opus 5.5", maker: "anthropic", makerName: "Anthropic", family: "Claude Opus", input: ["text", "image", "pdf"], reasoning: true, context: 1_000_000, output: 128_000,
      efforts: ["low", "medium", "high", "xhigh", "max"], cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    },
    // A reseller's price is what it charges, not the model's: none.
    "deepseek-v4-pro": { name: "DeepSeek V4 Pro", maker: "deepseek", input: ["text"], reasoning: true, context: 1_000_000, output: 384_000 },
    // What is of no shape known is left out.
    odd: { name: "Odd", maker: "nowhere" },
  });
  assert.deepEqual(catalog(null, null), {});
});

test("a model's maker is its lab, named as its own API is; its series as its name spells it", () => {
  const canonical = {
    "meta/muse-spark-1.3": { name: "Muse Spark 1.3", family: "muse" },
    "stepfun/step-5-preview": { name: "Step 5 Preview" },
    "xiaomi/mimo-v2.6-pro": { name: "MiMo-V2.6-Pro", family: "mimo" },
    "tencent/hy3": { name: "Hy3", family: "Hy" },
    "openai/gpt-6.1-sol": { name: "GPT-6.1 Sol", family: "gpt-sol" },
  };
  const providers = { meta: { name: "Meta", models: {} }, stepfun: { name: "StepFun (China)", models: {} }, xiaomi: { name: "Xiaomi", models: {} } };
  const said = Object.fromEntries(Object.entries(catalog(canonical, providers)).map(([k, f]) => [k, [f.maker, f.makerName ?? null, f.family ?? null]]));
  assert.deepEqual(said, {
    "muse-spark-1.3": ["meta", "Meta", "Muse"],
    "step-5-preview": ["stepfun", "StepFun", null],
    "mimo-v2.6-pro": ["xiaomi", "Xiaomi", "MiMo"],
    // A lab selling no API of its own has no name there.
    hy3: ["tencent", null, "Hy"],
    // A series its name does not spell: none.
    "gpt-6.1-sol": ["openai", null, null],
  });
});

test("a model its maker sells under another name, or by its dated version, has that entry's prices", () => {
  const canonical = {
    "deepseek/deepseek-v4.1-flash-1017": { name: "DeepSeek V4.1 Flash 1017" },
    "deepseek/deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash" },
    "deepseek/deepseek-v4.1-flash-0910": { name: "DeepSeek V4.1 Flash 0910" },
    "cohere/command-a": { name: "Command A" },
    "meta/llama-5": { name: "Llama 5" },
  };
  const flash = { input: 0.15, output: 0.6, cache_read: 0.003 };
  const providers = {
    deepseek: { models: {
      "deepseek-flash": { canonical_model_id: "deepseek/deepseek-v4.1-flash-1017", cost: flash },
      "deepseek-v4-flash": { canonical_model_id: "deepseek/deepseek-v4.1-flash-1017", cost: flash },
    } },
    // Versions not dated, of other prices: not this model's.
    cohere: { models: { "command-a-plus-05-2026": { canonical_model_id: "cohere/command-a-plus-05-2026", cost: { input: 9, output: 9 } } } },
    openrouter: { models: { "meta/llama-5": { canonical_model_id: "meta/llama-5", cost: { input: 1, output: 1 } } } },
  };
  const priced = Object.fromEntries(Object.entries(catalog(canonical, providers)).map(([k, f]) => [k, f.cost ?? null]));
  const cost = { input: 0.15, output: 0.6, cacheRead: 0.003 };
  assert.deepEqual(priced, {
    "deepseek-v4.1-flash-1017": cost,
    "deepseek-v4.1-flash": cost,
    // Its maker sells it no longer.
    "deepseek-v4.1-flash-0910": null,
    "command-a": null,
    // Only resold: no list price of its maker's.
    "llama-5": null,
    // The names it sells it by, which sessions record: that model at those prices.
    "deepseek-flash": cost,
    "deepseek-v4-flash": cost,
  });
  assert.equal(catalog(canonical, providers)["deepseek-flash"]!.name, "DeepSeek V4.1 Flash 1017");
  // Dated versions of different prices: none of them.
  const two = { deepseek: { models: { a: { canonical_model_id: "deepseek/deepseek-v4.1-flash-1017", cost: flash }, b: { canonical_model_id: "deepseek/deepseek-v4.1-flash-1120", cost: { input: 1, output: 1 } } } } };
  assert.equal(catalog({ "deepseek/deepseek-v4.1-flash": {} }, two)["deepseek-v4.1-flash"]!.cost, undefined);
});

test("a name a maker sells only another lab's model by, or under a path, is not that model", () => {
  const canonical = { "mistral/ministral-3": { name: "Ministral 3" }, "zhipuai/glm-5.3": { name: "GLM-5.3" } };
  const providers = {
    mistral: { models: {
      "zai-glm-5-3": { canonical_model_id: "zhipuai/glm-5.3", cost: { input: 9, output: 9 } },
      "ministral-latest": { canonical_model_id: "mistral/ministral-3", cost: { input: 0.1, output: 0.1 } },
      "mistral/ministral-x": { canonical_model_id: "mistral/ministral-3", cost: { input: 0.1, output: 0.1 } },
      "ministral-3": { cost: { input: 0.1, output: 0.1 } },
    } },
  };
  assert.deepEqual(Object.keys(catalog(canonical, providers)).sort(), ["glm-5.3", "ministral-3", "ministral-latest"]);
});

test("Kimi Code coding-plan aliases inherit Moonshot public list prices instead of zero subscription cost", () => {
  const canonical = {
    "moonshotai/kimi-k3.1-pro": { name: "Kimi K3.1 Pro", reasoning: true },
    "moonshotai/kimi-k2.8-preview": { name: "Kimi K2.8 Preview", reasoning: true },
    "moonshotai/kimi-k3.2-flash": { name: "Kimi K3.2 Flash", reasoning: true },
  };
  const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  const providers = {
    moonshotai: {
      name: "Moonshot AI",
      models: {
        "kimi-k3.1-pro": { cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2 } },
      },
    },
    "kimi-code-plan-global": {
      name: "Kimi For Coding (kimi.ai)",
      models: {
        "k3.1-pro": { canonical_model_id: "moonshotai/kimi-k3.1-pro", cost: zero },
        "kimi-for-coding": { canonical_model_id: "moonshotai/kimi-k2.8-preview", cost: zero },
        "k3.2-flash": { canonical_model_id: "moonshotai/kimi-k3.2-flash", cost: zero },
      },
    },
  };
  const got = catalog(canonical, providers);
  assert.deepEqual(got["k3.1-pro"]?.cost, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 });
  assert.deepEqual(got["kimi-for-coding"]?.cost, { input: 1, output: 4, cacheRead: 0.25 });
  assert.deepEqual(got["k3.2-flash"]?.cost, { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 });
});

test("a model a provider makes and sells by a name of its own has that provider's price, and nothing else of the model it was made from", () => {
  const canonical = {
    "zhipuai/glm-5.3": { name: "GLM-5.3", reasoning: true },
    "deepseek/deepseek-v4.1-flash-1214": { name: "DeepSeek V4.1 Flash 1214" },
  };
  const providers = {
    deepseek: { models: { "deepseek-v4.1-flash-1214": { cost: { input: 0.15, output: 0.6 } } } },
    "abliteration-ai": { name: "abliteration.ai", models: {
      "abliterated-model": { name: "Abliterated Model", cost: { input: 1, output: 3, cache_read: 0.1 } },
      "abliterated-model-large-v2": { canonical_model_id: "zhipuai/glm-5.3", limit: { context: 1_000_000 }, cost: { input: 3, output: 5, cache_read: 0.3 } },
      "abliterated-model-large-flash-v2": { canonical_model_id: "deepseek/deepseek-v4.1-flash-1214", cost: { input: 1, output: 2, cache_read: 0.1 } },
      // Another lab's model by that lab's name: its maker's price stays.
      "deepseek-v4.1-flash-1214": { cost: { input: 9, output: 9 } },
      "abliterated-unpriced": { name: "Unpriced" },
    } },
    // The same model resold: that is what the reseller charges.
    venice: { models: { "abliterated-model-resold": { cost: { input: 0.5, output: 1 } } } },
  };
  assert.deepEqual(catalog(canonical, providers), {
    "glm-5.3": { name: "GLM-5.3", maker: "zhipuai", reasoning: true },
    "deepseek-v4.1-flash-1214": { name: "DeepSeek V4.1 Flash 1214", maker: "deepseek", cost: { input: 0.15, output: 0.6 } },
    "abliterated-model": { cost: { input: 1, output: 3, cacheRead: 0.1 } },
    "abliterated-model-large-v2": { cost: { input: 3, output: 5, cacheRead: 0.3 } },
    "abliterated-model-large-flash-v2": { cost: { input: 1, output: 2, cacheRead: 0.1 } },
  });
});

test("the catalog is made once, and a station that has it is told so", async () => {
  const asked: string[] = [];
  const h = await harness({
    push: (request) => {
      asked.push(request.url);
      if (request.url === "https://models.dev/models.json") return { status: 200, body: JSON.stringify(CANONICAL) };
      if (request.url === "https://models.dev/api.json") return { status: 200, body: JSON.stringify(PROVIDERS) };
      return { status: 404 };
    },
  });
  try {
    const first = await h.fetch("/v1/models");
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag);
    const body = (await first.json()) as { models: Record<string, any> };
    assert.equal(body.models["claude-opus-5-5"].cost.input, 4);

    const again = await h.fetch("/v1/models", { headers: { "if-none-match": etag! } });
    assert.equal(again.status, 304);
    await again.arrayBuffer();
    const other = await h.fetch("/v1/models", { headers: { "if-none-match": '"else"' } });
    assert.deepEqual(await other.json(), body);
    // Made once: each source read once for the three asks.
    assert.deepEqual(asked.sort(), ["https://models.dev/api.json", "https://models.dev/models.json"]);
  } finally {
    await h.close();
  }
});

test("serveModels matches weak, multi-value, and wildcard If-None-Match headers and refreshes stale ?v= entries cleanly", async () => {
  let fetches = 0;
  let failUpstream = false;
  const h = await harness({
    push: (request) => {
      fetches++;
      if (failUpstream) return { status: 502, body: "upstream error" };
      if (request.url === "https://models.dev/models.json") return { status: 200, body: JSON.stringify(CANONICAL) };
      if (request.url === "https://models.dev/api.json") return { status: 200, body: JSON.stringify(PROVIDERS) };
      return { status: 404 };
    },
  });
  try {
    const first = await h.fetch("/v1/models");
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag")!;
    await first.arrayBuffer();

    for (const header of [`W/${etag}`, `"old", ${etag}`, `  ${etag}  `, "*"]) {
      const hit = await h.fetch("/v1/models", { headers: { "if-none-match": header } });
      assert.equal(hit.status, 304, header);
      assert.equal(hit.headers.get("etag"), etag);
      await hit.arrayBuffer();
    }
    assert.equal(fetches, 2);

    // Mismatched ?v= cancels the cached body and refreshes from upstream.
    const refreshed = await h.fetch("/v1/models?v=%22stale%22");
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.headers.get("etag"), etag);
    await refreshed.arrayBuffer();
    assert.equal(fetches, 4);

    // Non-OK upstream response body is cancelled before returning 502.
    failUpstream = true;
    const failed = await h.fetch("/v1/models?v=%22stale2%22");
    assert.equal(failed.status, 502);
    await failed.arrayBuffer();
  } finally {
    await h.close();
  }
});

test("serveModels matches weakened PoP W/ ETags for ?v= without refetching upstream and still refreshes stale or wildcard ?v=", async (t) => {
  const origin = "https://models.zone.example";
  const popKey = `${origin}/__internal/models-cache`;
  let fetches = 0;
  const h = await harness({
    origin,
    push: (request) => {
      if (!request.url.startsWith("https://models.dev/")) return { status: 404 };
      fetches++;
      if (request.url === "https://models.dev/models.json") return { status: 200, body: JSON.stringify(CANONICAL) };
      if (request.url === "https://models.dev/api.json") return { status: 200, body: JSON.stringify(PROVIDERS) };
      return { status: 404 };
    },
  });
  const pop = ((await h.mf.getCaches()) as unknown as {
    default: {
      match(url: string): Promise<Response | undefined>;
      put(url: string, response: MFResponse): Promise<void>;
      delete(url: string): Promise<boolean>;
    };
  }).default;
  t.after(async () => {
    await pop.delete(popKey).catch(() => {});
    await h.close();
  });

  const first = await h.fetch("/v1/models");
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag")!;
  assert.ok(etag.startsWith('"') && etag.endsWith('"'), `expected strong etag, got ${etag}`);
  const bodyText = await first.text();
  assert.equal(fetches, 2);

  const stored = await pop.match(popKey);
  assert.ok(stored, "cached under the Worker zone origin");
  await stored.arrayBuffer();
  assert.equal(await pop.match("https://models.cache.still.fail/v1/models"), undefined, "never cached under hardcoded still.fail host");

  // Simulate Cloudflare weakening the cached ETag header to W/"..." on compressed JSON.
  await pop.put(popKey, new MFResponse(bodyText, {
    headers: { "content-type": "application/json", etag: `W/${etag}`, "cache-control": "public, max-age=3600" },
  }));
  const hitWeak = await h.fetch(`/v1/models?v=${encodeURIComponent(etag)}`);
  assert.equal(hitWeak.status, 200);
  assert.equal(hitWeak.headers.get("etag"), etag, "normalizes weakened PoP ETag back to strong ETag");
  assert.equal(await hitWeak.text(), bodyText);
  assert.equal(fetches, 2, "zero upstream fetches when cached ETag was weakened");

  const hit304 = await h.fetch(`/v1/models?v=${encodeURIComponent(etag)}`, { headers: { "if-none-match": etag } });
  assert.equal(hit304.status, 304);
  assert.equal(hit304.headers.get("etag"), etag);
  await hit304.arrayBuffer();
  assert.equal(fetches, 2, "304 hits weakened PoP entry with zero upstream fetches");

  const hitWeakWanted = await h.fetch(`/v1/models?v=${encodeURIComponent(`W/${etag}`)}`);
  assert.equal(hitWeakWanted.status, 200);
  assert.equal(hitWeakWanted.headers.get("etag"), etag);
  await hitWeakWanted.arrayBuffer();
  assert.equal(fetches, 2, "weak ?v= also matches cached ETag");

  // Stale ?v= and wildcard ?v=* must still bypass cache and refresh from upstream.
  const stale = await h.fetch(`/v1/models?v=${encodeURIComponent('"old"')}`);
  assert.equal(stale.status, 200);
  await stale.arrayBuffer();
  assert.equal(fetches, 4, "stale ?v= refreshes from upstream");

  const wildcard = await h.fetch("/v1/models?v=*");
  assert.equal(wildcard.status, 200);
  await wildcard.arrayBuffer();
  assert.equal(fetches, 6, "wildcard ?v=* must not bypass refresh");
});

test("checkModels and serveModels share the Worker zone cache key across PUBLIC_ORIGIN and forwarded guest requests", async (t) => {
  const SECRET = "s".repeat(40);
  const zoneOrigin = "https://app.monoid.build";
  const popKey = `${zoneOrigin}/__internal/models-cache`;
  let fetches = 0;
  const h = await harness({
    origin: zoneOrigin,
    guests: [{ origin: "https://app.still.fail" }],
    forwardSecret: SECRET,
    push: (request) => {
      if (!request.url.startsWith("https://models.dev/")) return { status: 200, body: "{}" };
      fetches++;
      if (request.url === "https://models.dev/models.json") return { status: 200, body: JSON.stringify(CANONICAL) };
      if (request.url === "https://models.dev/api.json") return { status: 200, body: JSON.stringify(PROVIDERS) };
      return { status: 404 };
    },
  });
  const pop = ((await h.mf.getCaches()) as unknown as {
    default: {
      match(url: string): Promise<Response | undefined>;
      delete(url: string): Promise<boolean>;
    };
  }).default;
  t.after(async () => {
    await pop.delete(popKey).catch(() => {});
    await h.close();
  });

  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  const cron = await api.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 7)) });
  assert.equal(cron.outcome, "ok");
  assert.equal(fetches, 2, "checkModels fetched both upstream feeds once");

  const kept = await pop.match(popKey);
  assert.ok(kept, "checkModels populated the Worker zone cache key");
  const etag = kept.headers.get("etag");
  assert.ok(etag);
  await kept.arrayBuffer();
  assert.equal(await pop.match("https://models.cache.still.fail/v1/models"), undefined);

  const direct = await h.fetch(`/v1/models?v=${encodeURIComponent(etag!)}`);
  assert.equal(direct.status, 200);
  assert.equal(direct.headers.get("etag"), etag);
  await direct.arrayBuffer();
  assert.equal(fetches, 2, "serveModels hit checkModels cache on PUBLIC_ORIGIN");

  const guest = { "x-stillfail-forwarded-origin": "https://app.still.fail", "x-stillfail-forward-secret": SECRET, "x-stillfail-forwarded-for": "203.0.113.7" };
  const forwarded = await h.fetch(`/v1/models?v=${encodeURIComponent(etag!)}`, { headers: guest });
  assert.equal(forwarded.status, 200);
  assert.equal(forwarded.headers.get("etag"), etag);
  await forwarded.arrayBuffer();
  assert.equal(fetches, 2, "forwarded guest request hit Worker zone cache");
  assert.equal(await pop.match("https://app.still.fail/__internal/models-cache"), undefined, "never cached under guest zone");
});

test("checkModels skips PoP caching when PUBLIC_ORIGIN is unset and serveModels falls back to request origin", async (t) => {
  const origFetch = globalThis.fetch;
  const origCaches = (globalThis as unknown as { caches?: unknown }).caches;
  const stored = new Map<string, Response>();
  const fakeCache = {
    async match(key: string) {
      return stored.get(key)?.clone();
    },
    async put(key: string, value: Response) {
      stored.set(key, value.clone());
    },
  };
  let fetches = 0;
  const notified: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    fetches++;
    if (url === "https://models.dev/models.json") return new Response(JSON.stringify(CANONICAL), { status: 200 });
    if (url === "https://models.dev/api.json") return new Response(JSON.stringify(PROVIDERS), { status: 200 });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  (globalThis as unknown as { caches?: unknown }).caches = { default: fakeCache };
  t.after(() => {
    globalThis.fetch = origFetch;
    if (origCaches === undefined) delete (globalThis as unknown as { caches?: unknown }).caches;
    else (globalThis as unknown as { caches?: unknown }).caches = origCaches;
  });

  await checkModels({
    PUBLIC_ORIGIN: "",
    DIRECTORY: { getByName: () => ({ modelsMade: async (etag: string) => { notified.push(etag); } }) },
  } as any);
  assert.equal(fetches, 2);
  const etag = notified[0];
  assert.ok(etag && etag.startsWith('"'), "checkModels still notifies Directory when PUBLIC_ORIGIN is unset");
  assert.equal(stored.size, 0, "checkModels skips PoP cache rather than writing a hardcoded still.fail key");

  const first = await serveModels(new Request("https://selfhost.example/v1/models"));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("etag"), etag);
  await first.arrayBuffer();
  assert.equal(fetches, 4);
  assert.deepEqual([...stored.keys()], ["https://selfhost.example/__internal/models-cache"], "serveModels falls back to request URL origin");

  const hit = await serveModels(new Request(`https://selfhost.example/v1/models?v=${encodeURIComponent(etag)}`));
  assert.equal(hit.status, 200);
  await hit.arrayBuffer();
  assert.equal(fetches, 4, "subsequent request hits fallback request-origin cache key");
});

test("serveModels does not deadlock when cache.put throws before reading the cloned response body", async (t) => {
  const origFetch = globalThis.fetch;
  const origCaches = (globalThis as unknown as { caches?: unknown }).caches;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://models.dev/models.json") return new Response(JSON.stringify(CANONICAL), { status: 200 });
    if (url === "https://models.dev/api.json") return new Response(JSON.stringify(PROVIDERS), { status: 200 });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  (globalThis as unknown as { caches?: unknown }).caches = {
    default: {
      async match() { return undefined; },
      async put() { throw new Error("cache put rejected before reading body"); },
    },
  };
  t.after(() => {
    globalThis.fetch = origFetch;
    if (origCaches === undefined) delete (globalThis as unknown as { caches?: unknown }).caches;
    else (globalThis as unknown as { caches?: unknown }).caches = origCaches;
  });

  const answer = await serveModels(new Request("https://selfhost.example/v1/models"));
  assert.equal(answer.status, 200);
  assert.ok(answer.headers.get("etag")?.startsWith('"'));
  const body = (await answer.json()) as { models?: Record<string, unknown> };
  assert.ok(body.models && Object.keys(body.models).length > 0);
});

test("catalogAliases maps unambiguous provider model IDs to canonical keys while excluding own models and conflicts", () => {
  const canonical = {
    "moonshotai/kimi-k3.2-flash": { name: "Kimi K3.2 Flash", limit: { context: 262_144, output: 262_144 } },
    "moonshotai/kimi-k3.1-pro": { name: "Kimi K3.1 Pro", limit: { context: 1_048_576, output: 1_048_576 } },
    "zhipuai/glm-5.3": { name: "GLM-5.3", limit: { context: 200_000 } },
    "google/gemma-4-31b-it": { name: "Gemma 4 31B" },
    "google/gemma-4-26b-a4b-it": { name: "Gemma 4 26B" },
  };
  const providers = {
    "fireworks-ai": {
      models: {
        "accounts/fireworks/routers/kimi-k3p2-flash-flex": { canonical_model_id: "moonshotai/kimi-k3.2-flash" },
        "accounts/fireworks/models/kimi-latest": { canonical_model_id: "moonshotai/kimi-k3.1-pro" },
        "accounts/fireworks/models/kimi-k3.2-flash": { canonical_model_id: "moonshotai/kimi-k3.2-flash" },
      },
    },
    "provider-a": {
      models: {
        "gemma4": { canonical_model_id: "google/gemma-4-31b-it" },
        "us.moonshot.kimi-k3p2-flash-flex-20261201": { canonical_model_id: "moonshotai/kimi-k3.2-flash" },
      },
    },
    "provider-b": {
      models: {
        "gemma4": { canonical_model_id: "google/gemma-4-26b-a4b-it" },
      },
    },
    "abliteration-ai": {
      models: {
        "abliterated-model-large-v2": { canonical_model_id: "zhipuai/glm-5.3", cost: { input: 3, output: 5 } },
        "abliterated-unpriced": { canonical_model_id: "zhipuai/glm-5.3" },
      },
    },
  };
  const models = catalog(canonical, providers);
  assert.deepEqual(catalogAliases(canonical, providers, models), {
    "kimi-k3p2-flash-flex": "kimi-k3.2-flash",
    "kimi-latest": "kimi-k3.1-pro",
  });
});

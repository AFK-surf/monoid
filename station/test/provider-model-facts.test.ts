import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { clearProviderFacts, extractProviderModelFacts, facts, learn, learnFromProvider, limitsAt } from "../src/accounts/catalog.ts";

describe("provider /v1/models metadata ingestion", () => {
  afterEach(() => {
    learn({});
    clearProviderFacts();
  });

  it("extracts context, output, vision, and pricing across Featherless, OpenRouter, OpenCode, HF, Groq, and vLLM", () => {
    const extracted = extractProviderModelFacts({
      data: [
        // Featherless: context_length, max_completion_tokens, features.image_input, pricing.{input,output}
        {
          id: "meta-models/Muse-Glimmer-1.5-30B",
          context_length: 131072,
          max_completion_tokens: 32768,
          features: { image_input: true },
          pricing: { prompt: "0.0000003", completion: "0.0000011", input: 0.3, output: 1.1 },
        },
        // OpenRouter: context_length, top_provider.max_completion_tokens, architecture.input_modalities, per-token pricing
        {
          id: "vendor/or-model",
          context_length: 200000,
          top_provider: { max_completion_tokens: 16384 },
          architecture: { input_modalities: ["text", "image"] },
          pricing: { prompt: "0.000002", completion: "0.000008", input_cache_read: "0.0000002" },
        },
        // OpenRouter dynamic-routing negative pricing sentinel must be ignored
        {
          id: "openrouter/auto",
          context_length: 200000,
          pricing: { prompt: "-1", completion: "-1" },
        },
        // OpenRouter :batch entry dropped
        {
          id: "vendor/or-model:batch",
          context_length: 999999,
        },
        // OpenCode Zen: limit.{context,output}, modalities.input, cost.{input,output,cache_read,cache_write}
        {
          id: "big-pickle",
          limit: { context: 262144, output: 65536 },
          modalities: { input: ["text"] },
          cost: { input: 0.5, output: 2.0, cache_read: 0.05, cache_write: 0.625 },
        },
        // Groq: context_window + max_completion_tokens
        {
          id: "groq-fast-70b",
          context_window: 131072,
          max_completion_tokens: 8192,
        },
        // vLLM: max_model_len + Fireworks supports_image_input
        {
          id: "local/vllm-vl",
          max_model_len: 65536,
          supports_image_input: true,
        },
      ],
    });

    assert.equal(extracted["vendor/or-model:batch"], undefined);
    assert.deepEqual(extracted["meta-models/Muse-Glimmer-1.5-30B"], {
      context: 131072,
      output: 32768,
      input: ["text", "image"],
      cost: { input: 0.3, output: 1.1 },
    });
    assert.deepEqual(extracted["vendor/or-model"], {
      context: 200000,
      output: 16384,
      input: ["text", "image"],
      cost: { input: 2, output: 8, cacheRead: 0.2 },
    });
    assert.deepEqual(extracted["openrouter/auto"], { context: 200000 });
    assert.deepEqual(extracted["big-pickle"], {
      context: 262144,
      output: 65536,
      input: ["text"],
      cost: { input: 0.5, output: 2.0, cacheRead: 0.05, cacheWrite: 0.625 },
    });
    assert.deepEqual(extracted["groq-fast-70b"], { context: 131072, output: 8192 });
    assert.deepEqual(extracted["local/vllm-vl"], { context: 65536, input: ["text", "image"] });

    learnFromProvider(extracted);
    assert.deepEqual(facts("meta-models/Muse-Glimmer-1.5-30B")?.cost, { input: 0.3, output: 1.1 });
    assert.equal(facts("muse-glimmer-1.5-30b")?.context, 131072);
    assert.equal(facts("vendor/or-model")?.output, 16384);
  });

  it("keeps cloud catalog authoritative while filling missing fields from provider metadata", () => {
    learnFromProvider({
      "meta-models/Muse-Glimmer-1.5-30B": {
        context: 131072,
        output: 32768,
        input: ["text", "image"],
        cost: { input: 0.3, output: 1.1 },
      },
    });
    learn({
      "muse-glimmer-1.5-30b": {
        context: 262144,
        cost: { input: 0.5, output: 1.5 },
      },
    });

    const f = facts("meta-models/Muse-Glimmer-1.5-30B");
    assert.equal(f?.context, 262144, "cloud catalog context wins");
    assert.deepEqual(f?.cost, { input: 0.5, output: 1.5 }, "cloud catalog cost wins");
    assert.equal(f?.output, 32768, "missing output filled from provider metadata");
    assert.deepEqual(f?.input, ["text", "image"], "missing input filled from provider metadata");
  });

  it("holds a provider's own smaller limits on its route alone", () => {
    const feather = "https://api.featherless.ai/v1";
    const id = "moonshotai/Kimi-K3.1-Pro";
    learn({ "kimi-k3.1-pro": { context: 1_048_576, output: 1_048_576 }, small: { context: 1000 } });
    learnFromProvider({ [id]: { context: 262_144 }, "x/small": { context: 9000 }, "x/open": { context: 32_000 } }, [feather, undefined]);
    learnFromProvider({ "y/open": { context: 8000 } }, ["https://b.example/v1"]);
    assert.deepEqual(limitsAt(id, feather), { context: 262_144, output: 1_048_576 });
    assert.equal(limitsAt("x/small", feather).context, 1000, "the catalog's smaller context");
    for (const other of [undefined, "https://api.moonshot.ai/v1"]) assert.equal(limitsAt(id, other).context, 1_048_576);
    assert.equal(limitsAt("x/open", feather).context, 32_000, "each provider keeps its own");
  });
});

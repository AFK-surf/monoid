import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheWritePrice, price, PRICES } from "../src/read/usage.ts";
import { learn } from "../src/accounts/catalog.ts";

const EXPECTED: [string, number, number, number][] = [
  ["gpt-6.3-astra", 8.0, 40.0, 0.4],
  ["gpt-6.2-astra", 8.0, 40.0, 0.4],
  ["gemini-3.1-pro-preview", 2.0, 12.0, 0.2],
  ["gemini-4-hydrogen", 1.5, 7.5, 0.075],
  ["gemini-2.5-flash", 0.3, 2.5, 0.03],
  ["gemini-4-carbon", 4.0, 20.0, 0.2],
  ["gemini-4-argon", 4.0, 20.0, 0.2],
  ["gemini-2.5-pro", 1.5, 7.5, 0.15],
  ["gemini-4-neon", 3.0, 15.0, 0.15],
  ["gemini-helium", 1.5, 7.5, 0.075],
];

test("PRICES includes GPT-6.2/6.3 Astra and Gemini fallback prices without a catalog", () => {
  learn(null);
  const byKey = new Map(PRICES);
  for (const [model, input, output, cacheRead] of EXPECTED) {
    assert.deepEqual(byKey.get(model), { input, output, cacheRead }, model);
    const p = price(model);
    assert.deepEqual(p, { input, output, cacheRead }, model);
    assert.equal(cacheWritePrice(p!), input * 1.25, `${model} cacheWritePrice`);
  }
  assert.deepEqual(price("google/gemini-4-neon-high"), { input: 3.0, output: 15.0, cacheRead: 0.15 });
  assert.deepEqual(price("gemini-helium-medium"), { input: 1.5, output: 7.5, cacheRead: 0.075 });
  assert.deepEqual(price("openai/gpt-6.3-astra-2026-10-01[1m]"), { input: 8.0, output: 40.0, cacheRead: 0.4 });
  assert.equal(price("gemini-pro-orchestrator-neon"), null);
  assert.equal(price("gemini-pro-orchestrator-argon"), null);
  assert.equal(price("gpt-6.3-astra-unknown"), null);
  const geminiIndices = EXPECTED.filter(([m]) => m.startsWith("gemini-")).map(([m]) => PRICES.findIndex(([k]) => k === m));
  assert.deepEqual(geminiIndices, [...geminiIndices].sort((a, b) => a - b), "gemini entries kept in descending length order");
});

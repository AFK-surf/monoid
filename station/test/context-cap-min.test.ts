import assert from "node:assert/strict";
import { test } from "node:test";
import { modelOf } from "../../shared/preset-records.ts";
import { contextOfRun } from "../src/sessions/context-cap.ts";
import { CHAT_CREATE } from "../src/tools/chat.ts";

test("a stale context cap falls back to a valid profile default or the whole window", () => {
  for (const bad of [12_000, 0, -1, 100_000.5, 10_000_001]) {
    assert.equal(contextOfRun("codex", bad, 120_000), 120_000);
    assert.equal(contextOfRun("codex", bad, null), undefined);
    assert.equal(contextOfRun("codex", null, bad), undefined);
  }
  assert.equal(contextOfRun("claude", 100_000, 120_000), 100_000);
  assert.equal(contextOfRun("pi", 120_000, 120_000), undefined);
});

test("presets keep only whole context caps in range", () => {
  for (const context of [12_000, 100_000.5, 10_000_001, "120000", true]) {
    assert.equal(modelOf({ model: "example", context })?.context, undefined);
  }
  for (const context of [100_000, 120_000, 10_000_000]) {
    assert.equal(modelOf({ model: "example", context })?.context, context);
  }
});

test("chat_create advertises the minimum context cap", () => {
  assert.equal(CHAT_CREATE.inputSchema.properties.context.minimum, 100_000);
});

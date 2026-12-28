// An experimental feature that is on by default (shared/features.ts), as every part that reads the registry has it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { experimentalItemsOf, experimentalOf, featureEnabled, type FeatureSpec } from "../../shared/features.ts";

test("an_experimental_feature_on_by_default_is_on_until_the_device_turns_it_off", () => {
  const registry: Record<string, FeatureSpec> = { board: { stage: "experimental" }, look: { stage: "experimental", defaultOn: true } };
  const on = (prefs: unknown, id: string) => featureEnabled(id as never, prefs, false, registry);
  // none said, or the default said: on; the device's false: off, kept as the one override
  for (const prefs of [{}, { experimental: {} }, { experimental: { look: true } }, null]) assert.equal(on(prefs, "look"), true);
  assert.equal(on({ experimental: { look: false } }, "look"), false);
  assert.deepEqual(experimentalOf({ experimental: { look: true, board: false } }, registry), {});
  assert.deepEqual(experimentalOf({ experimental: { look: false, board: true } }, registry), { look: false, board: true });
  // one off by default as before: only true turns it on
  assert.equal(on({ experimental: { board: false } }, "board"), false);
  assert.equal(on({ experimental: { board: true } }, "board"), true);
  assert.deepEqual(experimentalItemsOf({}, false, registry), [{ id: "board", enabled: false }, { id: "look", enabled: true }]);
  // one a workspace's managers decide is no person's to switch
  assert.deepEqual(experimentalItemsOf({}, false, { ...registry, team: { stage: "experimental", workspace: true } }).map((i) => i.id), ["board", "look"]);
  assert.deepEqual(experimentalItemsOf({ experimental: { look: false } }, false, registry), [{ id: "board", enabled: false }, { id: "look", enabled: false }]);
  // the registry's own: commaLook on by default
  assert.equal(featureEnabled("commaLook", {}, false), true);
  assert.equal(featureEnabled("commaLook", { experimental: { commaLook: false } }, true), false);
});

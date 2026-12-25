// The station's `beta` features (src/features.ts): on as the station is updated on the test channel (config.json's
// `updateChannel`, else the CHANNEL its installer wrote), off on stable, nothing said over it; the overview's `features`
// says those on.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { experimentalItemsOf, experimentalOf, featureEnabled, type FeatureSpec } from "../../shared/features.ts";
import { GRADUATED_SAID, stationFeature, stationFeatures } from "../src/features.ts";

const REGISTRY: Record<string, FeatureSpec> = {
  board: { stage: "experimental" },
  selectionIntent: { stage: "experimental" },
  sampleBeta: { stage: "beta", station: true },
};

/// An app directory whose installer wrote `channel` (none: an install from before channels).
function app(channel: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "features-"));
  if (channel !== null) writeFileSync(join(dir, "CHANNEL"), channel);
  return dir;
}

test("a_beta_feature_follows_the_station_s_channel", () => {
  const beta = app("beta");
  const stable = app("stable");
  const before = app(null);
  assert.equal(stationFeature("sampleBeta" as never, {}, beta, REGISTRY), true);
  assert.equal(stationFeature("sampleBeta" as never, {}, stable, REGISTRY), false);
  // an install from before channels is stable
  assert.equal(stationFeature("sampleBeta" as never, {}, before, REGISTRY), false);
  // config.json's updateChannel said over what the installer wrote
  assert.equal(stationFeature("sampleBeta" as never, { updateChannel: "beta" }, stable, REGISTRY), true);
  assert.equal(stationFeature("sampleBeta" as never, { updateChannel: "stable" }, beta, REGISTRY), false);
  // what is no station's beta feature is never one here
  assert.equal(stationFeature("board", {}, beta, REGISTRY), false);
  assert.equal(stationFeature("selectionIntent" as never, { updateChannel: "beta" }, beta, REGISTRY), false);
});

test("the_overview_says_what_is_on_and_graduated_features_on_every_channel", () => {
  const beta = app("beta");
  const stable = app("stable");
  const before = app(null);
  assert.deepEqual(GRADUATED_SAID, ["terminal", "projects", "folders", "stationMove", "memberMentions", "mergedEntry", "moveSkipModules"]);
  assert.deepEqual(stationFeatures({}, beta), ["stationBackupSlowTiming", "terminal", "projects", "folders", "stationMove", "memberMentions", "mergedEntry", "moveSkipModules"]);
  assert.deepEqual(stationFeatures({}, stable), ["terminal", "projects", "folders", "stationMove", "memberMentions", "mergedEntry", "moveSkipModules"]);
  assert.deepEqual(stationFeatures({}, before), ["terminal", "projects", "folders", "stationMove", "memberMentions", "mergedEntry", "moveSkipModules"]);
  assert.deepEqual(stationFeatures({ updateChannel: "beta" }, stable), ["stationBackupSlowTiming", "terminal", "projects", "folders", "stationMove", "memberMentions", "mergedEntry", "moveSkipModules"]);
  assert.deepEqual(stationFeatures({}, beta, REGISTRY), ["sampleBeta", "terminal", "projects", "folders", "stationMove", "memberMentions", "mergedEntry", "moveSkipModules"]);
  assert.deepEqual(stationFeatures({}, stable, REGISTRY), ["terminal", "projects", "folders", "stationMove", "memberMentions", "mergedEntry", "moveSkipModules"]);
});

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

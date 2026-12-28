// A rig's settings as every part that reads them takes them (shared/rig-form.ts, the cloud among them).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type SettingsBody, wellFormed } from "../../shared/rig-form.ts";

const WS = "01WORKSPACE";
const RIG = "aa".repeat(32);

test("shared/rig-form validates rig-wide offline flag and rejects device-level or null offline", () => {
  // (the form alone: whose signature it is, is checked apart)
  const sig = { key: `ed25519:${"11".repeat(32)}`, sig: "22".repeat(64) };
  const mk = (extra: Partial<SettingsBody>) =>
    ({ body: { v: 1, sub: "pat", ws: WS, rig: RIG, open: false, seq: 1, at: 1_800_000_000, ...extra }, sig });

  assert.equal(wellFormed("settings", mk({ offline: true })), true);
  assert.equal(wellFormed("settings", mk({ offline: false })), true);
  assert.equal(wellFormed("settings", mk({ device: "dev-1", offline: true })), false);
  assert.equal(wellFormed("settings", mk({ offline: null as unknown as boolean })), false);
});

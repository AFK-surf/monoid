#!/usr/bin/env node
// The sparse launcher CI checkout omits the updater. Exercise its CLI and
// signature contract here. Full checkouts also run the compiled updater.
import assert from "node:assert/strict";
import { createHash, verify } from "node:crypto";
const { HOME: data, TEST_ORIGIN: origin, STILLFAIL_RELEASE_KEYS: trusted } = process.env;
const platform = (process.platform === "darwin" ? "darwin-" : "linux-") + process.arch;
const script = data + "/app/bin/install.en.sh";
assert.deepEqual(process.argv.slice(2), ["station-plan", "--origin", origin, "--platform", platform,
  "--channel", "stable", "--lang", "en", "--current-build", "16818", "--script", script,
  "--work-dir", data + "/run/updater-work", "--state-dir", data + "/run/updater-state",
  "--bad-builds", "16817"]);
const feed = await (await fetch(origin + "/releases/station.json")).json();
const raw = Buffer.from(trusted, "base64");
assert.equal(feed.key, createHash("sha256").update(raw).digest("hex").slice(0, 16));
const bytes = Buffer.from(feed.release, "base64");
const key = { format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") } };
if (!verify(null, bytes, key, Buffer.from(feed.signature, "base64"))) process.exit(1);
const { build, version, builds } = JSON.parse(bytes);
const { sha256, nodeSha256 } = builds[platform];
console.log(JSON.stringify(build <= 16818 ? { ok: true, update: false, reason: "up_to_date" } :
  { ok: true, update: true, version, script, env: { STILLFAIL_ORIGIN: origin,
    STILLFAIL_CHANNEL: "stable", STILLFAIL_RELEASE_BUILD: String(build),
    STILLFAIL_RELEASE_SHA256: sha256, STILLFAIL_NODE_SHA256: nodeSha256, STILLFAIL_INSTALL_LANG: "en" } }));

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PLIST, refused, versionOf } from "../scripts/helper-version.ts";

test("a changed Helper goes in with a higher version alone", () => {
  assert.equal(versionOf(readFileSync(new URL(`../${PLIST}`, import.meta.url), "utf8")) > 1, true);
  assert.match(refused(["station/native/helper/Sources/StillfailHelper/Qcc.swift"], 2, 2)!, /raise CFBundleVersion .* to 3/);
  assert.match(refused(["vendor/PermissionFlow/Sources/PermissionFlow/PermissionFlow.swift"], 2, 2)!, /still 2/);
  assert.equal(refused(["station/native/helper/Sources/StillfailHelper/Qcc.swift", PLIST], 2, 3), null);
  assert.match(refused([PLIST], 3, 2)!, /only goes up/);
});

test("what does not reach the Helper asks nothing", () => {
  assert.equal(refused(["station/native/helper/Tests/StillfailHelperTests/QccTests.swift", "vendor/serve-sim/README.md", "station/src/helper/app.ts"], 2, 2), null);
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dropAppleDouble } from "../scripts/native.ts";

// A Mac-made archive unpacked elsewhere (scripts/native.ts dropAppleDouble): the AppleDouble files its tar wrote for
// extended attributes go, in nested directories too; a file merely named `._…`, or any other, stays.
test("AppleDouble files are dropped, and only they", () => {
  const dir = mkdtempSync(join(tmpdir(), "appledouble-"));
  try {
    const app = join(dir, "still.fail Helper.app", "Contents");
    mkdirSync(join(app, "MacOS"), { recursive: true });
    const double = Buffer.alloc(163);
    double.writeUInt32BE(0x00051607, 0);
    double.writeUInt32BE(0x00020000, 4);
    for (const f of [join(dir, "._still.fail Helper.app"), join(app, "._Info.plist"), join(app, "MacOS", "._stillfail-helper")]) {
      writeFileSync(f, double);
    }
    writeFileSync(join(app, "Info.plist"), "<plist/>");
    writeFileSync(join(app, "MacOS", "stillfail-helper"), "binary");
    writeFileSync(join(app, "._not-appledouble"), "a file of its own, named so");
    dropAppleDouble(dir);
    assert.equal(existsSync(join(dir, "._still.fail Helper.app")), false);
    assert.equal(existsSync(join(app, "._Info.plist")), false);
    assert.equal(existsSync(join(app, "MacOS", "._stillfail-helper")), false);
    assert.equal(existsSync(join(app, "Info.plist")), true);
    assert.equal(existsSync(join(app, "MacOS", "stillfail-helper")), true);
    assert.equal(existsSync(join(app, "._not-appledouble")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

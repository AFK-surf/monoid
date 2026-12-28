// pion/app/scripts/mac-info-plist.py: the Mac app's Info.plist and InfoPlist.strings for each of variants.json's
// variants, as mac-app.sh builds them. The preview's plist keeps the file name bundles installed before had as its
// unlocalized display name (Finder shows the localized one only where that matches), every language naming it as now.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const variants = JSON.parse(readFileSync(join(root, "pion/app/variants.json"), "utf8")) as {
  name: string;
  variants: Record<string, { name?: string }>;
};
const LOCALES = ["en", "zh-Hans", "zh_CN", "zh-Hant", "zh_TW", "ja", "ko"];

function build(variant: string, name: string) {
  const dir = mkdtempSync(join(tmpdir(), "mac-info-plist-"));
  try {
    execFileSync("python3", [join(root, "pion/app/scripts/mac-info-plist.py"), dir, "stillfail"], {
      env: { ...process.env, ID: "fail.still.x", NAME: name, VARIANT: variant, EXE: "x", N: "7", MINOS: "13.0", FEED: "mac/x", ENV_KV: "" },
    });
    const plist = JSON.parse(
      execFileSync("python3", ["-c", "import json,plistlib,sys;print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))))", join(dir, "Contents/Info.plist")], {
        encoding: "utf8",
      }),
    ) as Record<string, unknown>;
    const strings = new Map<string, string>();
    for (const l of LOCALES) {
      const f = join(dir, "Contents/Resources", `${l}.lproj`, "InfoPlist.strings");
      if (existsSync(f)) strings.set(l, readFileSync(f, "utf8"));
    }
    return { plist, strings };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("every variant's plist names it; only the preview's keeps the old file name, each language its name now", () => {
  assert.deepEqual(Object.keys(variants.variants).sort(), ["beta", "monoid", "monoid-beta", "preview", "stable"]);
  for (const [variant, v] of Object.entries(variants.variants)) {
    const name = v.name ?? variants.name;
    const { plist, strings } = build(variant, name);
    assert.equal(plist.CFBundleName, name, variant);
    assert.deepEqual(plist.CFBundleURLTypes, [{ CFBundleURLName: name, CFBundleURLSchemes: ["stillfail"] }], variant);
    if (variant === "preview") {
      assert.equal(plist.CFBundleDisplayName, "still.fail mbui");
      assert.deepEqual([...strings.keys()], LOCALES);
      for (const s of strings.values()) assert.equal(s, `"CFBundleName" = "${name}";\n"CFBundleDisplayName" = "${name}";\n`);
    } else {
      assert.equal(plist.CFBundleDisplayName, name, variant);
      assert.equal(strings.size, 0, variant);
    }
  }
});

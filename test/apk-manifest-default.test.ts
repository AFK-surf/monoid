// The APK packer's default manifest (an apk.json naming none, or "@mbui"): pion/app/tools/apk resolves it as
// APK_HOME/../android/app/src/main/AndroidManifest.xml, APK_HOME being what pion/app/scripts/platform/apk gives it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");

test("the APK packer's default manifest is the app's", () => {
  const main = readFileSync(join(root, "pion/app/tools/apk/main.mbt"), "utf8");
  assert.match(main, /if raw == "" \|\| raw == "@mbui" \{\n\s*@sys\.join\(apk_home, "\.\.\/android\/app\/src\/main\/AndroidManifest\.xml"\)/);
  const line = readFileSync(join(root, "pion/app/scripts/platform/apk"), "utf8").split("\n").find((l) => l.startsWith("APK_HOME="));
  assert.ok(line, "platform/apk sets APK_HOME");
  const home = execFileSync("bash", ["-c", `D=${JSON.stringify(join(root, "pion/app/scripts/platform"))}; ${line.replace(/ tool_exec .*$/, "")}; echo "$APK_HOME"`], { encoding: "utf8" }).trim();
  const manifest = join(home, "../android/app/src/main/AndroidManifest.xml");
  assert.ok(existsSync(manifest), `${manifest} is not there`);
  assert.equal(resolve(manifest), join(root, "pion/app/android/app/src/main/AndroidManifest.xml"));
});

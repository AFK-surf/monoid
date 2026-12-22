import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

const app = "pion/app/scripts/";
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "android release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = (name: string) => join(dir, name);
  function file(name: string, data = "") {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), data, { mode: 0o755 });
  }
  const copy = (name: string) => file(name, readFileSync(join(import.meta.dirname, "..", name), "utf8"));
  const read = (name: string) => readFileSync(path(name), "utf8");
  // Each FIFO blocks until both ends arrive. Bound a broken serial build.
  execFileSync("mkfifo", ["shell", "ghostty-vt", "symbols"], { cwd: dir });
  file("meet", `#!/usr/bin/env python3
import os, signal, sys
signal.alarm(10)
for name in sys.argv[2:]:
    with open(os.path.join(os.environ["HOME"], name), sys.argv[1]) as pipe:
        if sys.argv[1] == "w": pipe.write("ok")
        else: assert pipe.read() == "ok"
`);
  function run(args: string[], extra: Record<string, string>, ok = true) {
    file("events");
    const r = spawnSync("bash", args, { cwd: dir, encoding: "utf8", env: {
      HOME: dir, PATH: dir + ":" + process.env.PATH, ANDROID_HOME: dir, ...extra,
    } });
    assert.ifError(r.error);
    assert.equal(r.signal, null);
    assert.equal(r.status === 0, ok, r.stdout + r.stderr + read("events"));
    return { events: read("events").trim().split("\n").filter(Boolean), stderr: r.stderr };
  }
  return { path, file, copy, read, run };
}

function android(t: TestContext) {
  const { path, file, copy, read, run } = fixture(t);
  copy(app + "android-pion.sh");
  file(app + "env.sh", 'A="$HOME"');
  file("android/app/src/main/java/dev/mbui/StillfailApp.java", "package dev.mbui;\n");
  file("android/app/proguard-rules.pro", "-keep class dev.mbui.**\n");
  file("android/delta/dev/mbui/Delta.java", "package dev.mbui;\n");
  file("android/mimalloc_android.c", "original");
  file("android/apk.json", JSON.stringify({ manifest: "manifest", lock: "lock", res: [] }));
  file("android/manifest", `<application android:name=".StillfailApp">
<meta-data android:name="dev.invar.env"/>
<activity android:name=".MainActivity"><intent-filter></intent-filter></activity></application>`);
  file("android/lock");
  file("invar/android/app/src/main/java/dev/invar/MainActivity.java");
  file("invar/android/app/src/main/java/dev/invar/Delta.java", "package dev.invar;\n");
  file("invar/android/app/src/main/res/values/app.xml");
  file("native/libstillfail_shell.so", "shell");
  file("cache/mimalloc-2.1.7/src/static.c");
  const bin = "ndk/toolchains/llvm/prebuilt/" + (process.platform === "darwin" ? "darwin" : "linux") + "-x86_64/bin/";
  file(bin + "aarch64-linux-android30-clang", `#!/bin/bash
if [ "$1" = --version ]; then echo clang; exit; fi
echo compile >> events
for last; do :; done
echo object > "$last"
`);
  file(app + "link-stillfail.sh", `set -e
test -s "$3"
echo link >> events
mkdir -p "$STILLFAIL_UI_WORK"
echo runtime > "$STILLFAIL_UI_WORK/pion_rt.o"
echo library > "$2"
`);
  file(app + "check-zero-hermes.sh", `case "$2" in
  */apk-libs) step=packed ;;
  *) step=unstripped ;;
esac
echo "$step" >> events
[ "$FAIL" != "$step" ]
`);
  file(bin + "llvm-nm", `#!/bin/bash
set -e
if [ "$1" = --undefined-only ]; then
  echo runtime >> events
  [ "$FAIL" != runtime ]
  echo ' U mi_malloc'
else
  [ "$FAIL" != symbols ]
  meet w symbols
  echo '123 T function'
fi
`);
  file(app + "platform/apk", `#!/bin/bash
set -e
echo pack >> events
if [ -n "$STILLFAIL_SYMBOLS" ] && [ "$FAIL" != symbols ]; then meet r symbols; fi
cd "$ANDROID_PION_OUT/apk"
cp -R jniLibs lib
for last; do :; done
zip -q "$last" lib/arm64-v8a/*.so
`);
  const save = { ANDROID_PION_SAVE_JNI: path("saved") };
  const reuse = { ANDROID_PION_PREBUILT_JNI: path("saved"), STILLFAIL_SHELL_DIR: path("missing") };
  const build = (extra: Record<string, string>, ok = true) => run([app + "android-pion.sh"], {
    ANDROID_NDK_HOME: path("ndk"), ANDROID_PION_OUT: path("out"), ANDROID_PION_INVAR: path("invar"),
    STILLFAIL_BUILD_CACHE: path("cache"), STILLFAIL_SHELL_DIR: path("native"), ...extra,
  }, ok);
  return { path, file, read, build, save, reuse };
}

test("the second APK reuses verified JNI and still checks the packed libraries", t => {
  const { path, file, read, build, save, reuse } = android(t);
  assert.deepEqual(build(save).events, ["compile", "link", "unstripped", "runtime", "pack", "packed"]);
  const manifest = "saved/.verified.sha256";
  const original = read(manifest);
  assert.equal(original.trim().split("\n").length, 3);
  assert.deepEqual(build(reuse).events, ["pack", "packed"]);
  assert.deepEqual(build({ ...reuse, FAIL: "packed" }, false).events, ["pack", "packed"]);
  for (const bad of [original.split("\n").slice(0, 2).join("\n") + "\n", original + original,
    original.replace("pion_rt.o", "./pion_rt.o"), original.replace(/^.{64}/, "0".repeat(64)), ""]) {
    file(manifest, bad);
    assert.deepEqual(build(reuse, false).events, []);
  }
  file(manifest, original);
  for (const bad of ["libhermes.so", "libstillfail_hermes.so", "libjsi.so", "libfbjni.so", "libc++_shared.so", "core.hbc"]) {
    file("saved/" + bad);
    assert.match(build(reuse, false).stderr, /must not ship/);
    rmSync(path("saved/" + bad));
  }
  for (const name of ["libinvar_android.so", "libstillfail_shell.so", "pion_rt.o"]) {
    const f = "saved/" + name;
    const content = read(f);
    for (const data of ["tampered", ""]) {
      file(f, data);
      assert.deepEqual(build(reuse, false).events, []);
    }
    rmSync(path(f));
    assert.deepEqual(build(reuse, false).events, []);
    file(f, content);
  }
  rmSync(path(manifest));
  assert.deepEqual(build(reuse).events, ["unstripped", "runtime", "pack", "packed"]);
  for (const FAIL of ["unstripped", "runtime"]) {
    assert.ok(!build({ ...reuse, FAIL }, false).events.includes("pack"));
    build({ ...save, FAIL }, false);
    assert.ok(!existsSync(path(manifest)));
  }
  assert.match(build({ ANDROID_PION_PREBUILT_JNI: path("missing") }, false).stderr, /missing JNI directory/);
  assert.deepEqual(build({ ...reuse, ANDROID_PION_STAGE_ONLY: "1" }).events, []);
});

test("mimalloc rebuilds only on input changes and symbols overlap packaging", t => {
  const { path, file, build } = android(t);
  const symbols = { STILLFAIL_SYMBOLS: path("result.xz") };
  const objects = () => readdirSync(path("cache")).filter(f => f.endsWith(".o"));
  assert.ok(build(symbols).events.includes("compile"));
  assert.equal(execFileSync("xz", ["-dc", symbols.STILLFAIL_SYMBOLS], { encoding: "utf8" }), "123 function\n");
  const before = objects();
  assert.equal(before.length, 1);
  const failed = build({ ...symbols, FAIL: "symbols" });
  assert.match(failed.stderr, /warning: no symbols/);
  assert.ok(!failed.events.includes("compile"));
  assert.ok(!existsSync(symbols.STILLFAIL_SYMBOLS));
  file("android/mimalloc_android.c", "changed");
  assert.ok(build({ ...symbols, FAIL: "packed" }, false).events.includes("compile"));
  assert.ok(existsSync(symbols.STILLFAIL_SYMBOLS));
  assert.equal(objects().length, 1);
  assert.notDeepEqual(objects(), before);
});

for (const fail of ["", "tools", "shell", "ghostty-vt", "verify", "certificate", "reuse"]) {
  test("Android prepares tools and native inputs together and verifies once: " + (fail || "success"), t => {
    const { file, copy, path, run } = fixture(t);
    copy("scripts/release.sh");
    file("git", "#!/bin/sh\nexit 0\n");
    file(app + "beta.sh", `set -e
if [ "$1" = tools ]; then
  if [ -z "$ANDROID_PION_PREBUILT_JNI" ]; then meet r shell ghostty-vt; fi
  echo tools >> events
  [ "$FAIL" != tools ]
else
  echo build >> events
  mkdir -p "$RELEASE_DIR/android"
  echo apk > "$RELEASE_DIR/android/app-$STILLFAIL_VARIANT.apk"
fi
`);
    file("node", `#!/bin/sh
set -e
[ "$2" = fetch ] && [ "$4" = android-arm64 ] || exit 2
[ -z "$ANDROID_PION_PREBUILT_JNI" ] || exit 3
meet w "$3"
echo "$3" >> events
[ "$FAIL" != "$3" ]
`);
    file("build-tools/36.0.0/apksigner", `#!/bin/sh
echo "$1 $2" >> events
cert=a01a48b5e1a6d2abfbea3457b6c71d1257bc429793bd8b3ebef6be8ee155b56a
if [ "$FAIL" = certificate ]; then cert=wrong; fi
echo "Signer #1 certificate SHA-256 digest: $cert"
[ "$FAIL" != verify ]
`);
    const reuse = fail === "reuse";
    const ok = !fail || reuse;
    const { events, stderr } = run(["scripts/release.sh", "--beta", "android"], {
      RELEASE_DIR: path("release"), STILLFAIL_BUILD: "1", FAIL: fail,
      ANDROID_PION_PREBUILT_JNI: reuse ? path("saved") : "",
    }, ok);
    const inputs = reuse ? ["tools"] : ["ghostty-vt", "shell", "tools"];
    assert.deepEqual(events.slice(0, inputs.length).sort(), inputs);
    assert.deepEqual(events.slice(inputs.length), inputs.includes(fail) ? [] : ["build", "verify --print-certs"]);
    assert.equal(existsSync(path("release/android/beta/latest.json")), ok);
    assert.equal(existsSync(path("release/android/stillfail-beta-1.apk")), ok);
    if (fail === "verify") assert.match(stderr, /does not verify/);
    if (fail === "certificate") assert.match(stderr, /signed with wrong/);
  });
}

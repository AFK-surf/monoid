#!/bin/bash
# STILLFAIL_UI=pion's Android APK (scripts/android.sh build): the pure-Pion UI (pion/app/packages/stillfail_host_ts) on
# the same Hermes core, identity and variants as mbui's APK (android/apk.json), into out/pion-ui/android/app-$VARIANT.apk.
#
# The UI's host is invar's (invar/packages/host's android_host.c, at pion/app's pinned rev): its Java is invar's
# (dev.invar.*, its android/app/src/main/java and jzlib), whose classes still.fail's own (android/app/src/main/java:
# StillfailApp, CoreHost, Reports, Crashes, BarTiming, Push, Adb*, ...) reach package-private, so these are built into
# invar's package (their `package dev.invar;`, nothing else of them changed: their keys, files and Keystore aliases the
# app's as before). The JNI library is the one invar's dev.invar.Native loads, libinvar_android.so: the UI's library,
# Pion's runtime and src/host/android_core.c built for that package (-DMB_CORE_JAVA_INVAR), linked by
# pion/app/scripts/link-stillfail-ts.sh android with the engine (libstillfail_hermes.so), beside which go the core's
# other .so files and core.hbc as mbui's APK has them (scripts/android-core.sh app_libs, app_assets). The APK is packed
# by mbui's scripts/apk from out/pion-ui/android/apk.json: android/apk.json with invar's namespace, these Java sources
# and resources (invar's first, then mbui's and the app's over them), the app's manifest with its dev.mbui.* meta-data
# said again as invar's MainActivity reads them (dev.invar.*), and its R8 rules keeping dev.invar.** as they kept
# dev.mbui.**. No delta repack (scripts/apk's is dev.mbui.Delta's): this APK is not a release's.
#
#   VARIANT  android/apk.json's variant (default debug); MBUI_BUILD its number (default 1)
#   PIONC, PION_RT_SRC, ANDROID_NDK_HOME: as pion/app/scripts/link-stillfail-ts.sh takes them
set -e
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
cd "$A"
export VARIANT=${VARIANT:-debug}
# (mbui's tools it runs, scripts/apk among them, built in this module's out/mbui-tools where mbui has none built from
# these sources: mbui left as it is, as its scripts/android.sh does for an app of another module)
export MBUI_TOOLS_OUT=${MBUI_TOOLS_OUT:-$A/out/mbui-tools}
SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}
NDK=${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-$SDK/ndk/28.2.13676358}}
[ -d "$NDK" ] || NDK=$(ls -d "$SDK"/ndk/* 2>/dev/null | sort -V | tail -1)
[ -d "$NDK" ] || { echo "android-pion.sh: no Android NDK (ANDROID_NDK_HOME)" >&2; exit 1; }
export ANDROID_NDK_HOME=$NDK ANDROID_HOME=$SDK
HOST_TAG=$([ "$(uname)" = Darwin ] && echo darwin-x86_64 || echo linux-x86_64)
CC="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/aarch64-linux-android30-clang"
[ -z "${JAVA_HOME:-}" ] && [ -x /usr/libexec/java_home ] && export JAVA_HOME=$(/usr/libexec/java_home -v 20 2>/dev/null || /usr/libexec/java_home)
size() { wc -c < "$1" | tr -d ' '; }
now() { node -p "Date.now() / 1000"; }
secs() { node -p "($2 - $1).toFixed(1)"; }

OUT=$A/out/pion-ui/android
apk=$OUT/apk
jni=$apk/jniLibs/arm64-v8a
APK_FILE=$OUT/app-$VARIANT.apk
T0=$(now)
rm -rf "${apk:?}" "$OUT/java" "$OUT/res-invar"
mkdir -p "$jni" "$apk/assets"

# the core's parts (the engine, the shell, Hermes, fbjni) and its bytecode, as mbui's APK has them, beside the rest
# shellcheck source=android-core.sh
. "$D/android-core.sh"
app_libs > "$OUT/app-libs.log" 2>&1 &
LIBS=$!
app_assets > "$OUT/app-assets.log" 2>&1 &
HBC=$!

# invar's checkout at pion/app's pin (its host package's, as pionc fetch resolves it)
PIONC_BIN="${PIONC:-$(command -v pionc || echo "$HOME/.pion/bin/pionc")}"
HOST_DIR=$(cd "$SF_SRC" && "$PIONC_BIN" fetch pion/app | node -e '
let s = ""; process.stdin.on("data", d => (s += d)).on("end", () =>
  console.log(JSON.parse(s).packages.find(p => p.name === "host").dir))')
INVAR=$(cd "$HOST_DIR/../.." && pwd)
[ -d "$INVAR/android/app/src/main/java/dev/invar" ] || { echo "android-pion.sh: no invar Java at $INVAR/android" >&2; exit 1; }

# the Java: invar's, and still.fail's built into invar's package
mkdir -p "$OUT/java/dev/invar"
cp -R "$INVAR/android/app/src/main/java/." "$OUT/java/"
cp -R "$INVAR/android/jzlib/src/." "$OUT/java/"
for f in android/app/src/main/java/dev/mbui/*.java; do
  n=$(basename "$f")
  [ ! -e "$OUT/java/dev/invar/$n" ] || { echo "android-pion.sh: $n is both invar's and the app's" >&2; exit 1; }
  # (its crash reports' own frames: the app's Java, in invar's package here; the app's JNI library, android_core.c in
  # it, is the one invar's Native loads)
  sed -e 's/^package dev\.mbui;$/package dev.invar;/' -e 's/startsWith("dev\.mbui\.")/startsWith("dev.invar.")/' \
    -e 's/System\.loadLibrary("mbui");/System.loadLibrary("invar_android");/' "$f" > "$OUT/java/dev/invar/$n"
  grep -q '^package dev\.invar;$' "$OUT/java/dev/invar/$n" || { echo "android-pion.sh: $f has no package dev.mbui" >&2; exit 1; }
  ! grep -n 'loadLibrary("mbui")\|"libmbui' "$OUT/java/dev/invar/$n" || { echo "android-pion.sh: $f loads mbui's library" >&2; exit 1; }
done
cp -R "$INVAR/android/app/src/main/res" "$OUT/res-invar"

# android_core.c for invar's package, linked into the JNI library with the UI (the engine's .so files there first)
"$CC" -O2 -fPIC -DMB_CORE_JAVA_INVAR -I"$A/engine" -I"$A/src/host" -c src/host/android_core.c -o "$OUT/android_core.o"
wait $LIBS || { cat "$OUT/app-libs.log"; exit 1; }
cat "$OUT/app-libs.log"
STILLFAIL_UI_WORK=$OUT/ui sh "$SF_SRC/pion/app/scripts/link-stillfail-ts.sh" android "$jni/libinvar_android.so" \
  "$OUT/android_core.o" -L"$jni" -lstillfail_hermes
T1=$(now)

# apk.json for this APK: android/apk.json's, its paths from here, with the sources and libraries above
sed -e 's/dev\.mbui\.\*\*/dev.invar.**/g' android/app/proguard-rules.pro > "$OUT/proguard-rules.pro"
node - "$A/android" "$OUT" << 'NODE'
const fs = require("fs"), path = require("path");
const [android, out] = process.argv.slice(2);
const rel = p => path.relative(out, path.resolve(android, p));
const cfg = JSON.parse(fs.readFileSync(path.join(android, "apk.json"), "utf8"));
// (dev.mbui.env, .ground, .edge said again for invar's MainActivity, which reads dev.invar.*; the app's own Java reads
// dev.mbui.env as before)
const man = fs.readFileSync(path.resolve(android, cfg.manifest), "utf8").replace(
  /^(\s*)(<meta-data android:name="dev\.mbui\.(env|ground|edge)"[^>]*\/>)$/gm,
  (m, sp, tag) => `${m}\n${sp}${tag.replace('"dev.mbui.', '"dev.invar.')}`);
if (!man.includes('"dev.invar.env"')) throw new Error("android-pion.sh: the manifest has no dev.mbui.env");
fs.writeFileSync(path.join(out, "AndroidManifest.xml"), man);
cfg["//"] = "made by scripts/android-pion.sh from android/apk.json (STILLFAIL_UI=pion): do not edit";
cfg.namespace = "dev.invar";
cfg.manifest = "AndroidManifest.xml";
cfg.java = ["java"];
cfg.res = ["res-invar", ...cfg.res.map(rel)];
cfg.assets = ["apk/assets"];
cfg.jniLibs = ["apk/jniLibs"];
cfg.rules = ["proguard-rules.pro"];
cfg.lock = rel(cfg.lock);
for (const v of Object.values(cfg.variants || {})) if (v.res) v.res = v.res.map(rel);
fs.writeFileSync(path.join(out, "apk.json"), JSON.stringify(cfg, null, 2) + "\n");
NODE
wait $HBC || { cat "$OUT/app-assets.log"; exit 1; }
cat "$OUT/app-assets.log"
T2=$(now)
n=${MBUI_BUILD:-1}
rm -f "$APK_FILE"
"$MBUI_DIR/scripts/apk" build "$OUT/apk.json" --variant "$VARIANT" --version-code "$n" --version-name "0.1.$n" \
  --abi arm64-v8a --out "$APK_FILE"
ls -la "$APK_FILE"
echo "android-pion.sh: STILLFAIL_UI=pion APK in $(secs $T0 $(now)) s (libinvar_android.so $(size "$jni/libinvar_android.so") B:$(secs $T0 $T1) s, packed $(secs $T2 $(now)) s)"

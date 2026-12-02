#!/bin/bash
# STILLFAIL_UI=pion's Android APK (scripts/android.sh build): the pure-Pion UI (pion/app/packages/stillfail_host_ts) on
# the same Hermes core, identity and variants as mbui's APK (android/apk.json), into out/pion-ui/android/app-$VARIANT.apk.
#
# The UI's host is invar's (invar/packages/host's android_host.c, at pion/app's pinned rev): its Java is invar's
# (dev.invar.*, its android/app/src/main/java and jzlib). still.fail's own Java (android/app/src/main/java: StillfailApp,
# CoreHost, Reports, Crashes, BarTiming, Push, Adb*, ...) stays in its own package, dev.mbui, as in mbui's APK, and
# reaches invar's host through its public API (dev.invar.Host, MainActivity, Native, Natives, NativeViews, Notices,
# Keeps, Picks, Loopback): each file built with `import dev.invar.*;` after its package line, and CoreHost loading the
# JNI library invar's Native loads (libinvar_android.so) in mbui's libmbui.so's place; nothing else of it changed. So an
# installed APK of mbui's updates to this one in place: its classes, keys, files, Keystore aliases and preferences the
# app's as before. The JNI library is the UI's library, Pion's runtime and src/host/android_core.c (still.fail's
# dev.mbui.CoreHost natives), linked by pion/app/scripts/link-stillfail-ts.sh android with the engine
# (libstillfail_hermes.so), beside which go the core's other .so files and core.hbc as mbui's APK has them
# (scripts/android-core.sh app_libs, app_assets). The APK is packed by mbui's scripts/apk from
# out/pion-ui/android/apk.json: android/apk.json with invar's namespace (R in dev.invar, which the app's Java sees
# through its import), these Java sources and resources (invar's first, then mbui's and the app's over them), the app's
# manifest with its components named whole (still.fail's dev.mbui.*, the host's dev.invar.*; each of the host's
# activities under its old name too, dev.mbui.<name>, an <activity-alias> carrying its intent filters, so the launcher's
# icon, links and shares an installed app had keep reaching it) and its dev.mbui.* meta-data said again as invar's
# MainActivity reads them (dev.invar.*), and R8 rules keeping dev.invar.** beside dev.mbui.**. Repacked by mbui's Delta
# (scripts/apk), the deflater installed apps apply deltas with and invar's the same, so a release's deltas to it apply.
#
#   VARIANT  android/apk.json's variant (default debug); MBUI_BUILD its number (default 1)
#   MBUI_SYMBOLS=<file>: libinvar_android.so's function symbols written there, as mbui's scripts/android.sh writes
#            libmbui.so's (still.fail's release keeps them: scripts/crash-symbols.ts)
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

# the Java: invar's, and still.fail's in its own package over invar's public API
mkdir -p "$OUT/java/dev/mbui"
cp -R "$INVAR/android/app/src/main/java/." "$OUT/java/"
cp -R "$INVAR/android/jzlib/src/." "$OUT/java/"
for f in android/app/src/main/java/dev/mbui/*.java; do
  n=$(basename "$f")
  # (a class of the app's named as one of invar's would hide it from the app's other files: their import is on demand)
  [ ! -e "$OUT/java/dev/invar/$n" ] || { echo "android-pion.sh: $n is both invar's and the app's" >&2; exit 1; }
  sed -e 's/^package dev\.mbui;$/package dev.mbui;\
\
import dev.invar.*;/' -e 's/System\.loadLibrary("mbui");/System.loadLibrary("invar_android");/' "$f" > "$OUT/java/dev/mbui/$n"
  grep -q '^import dev\.invar\.\*;$' "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $f has no package dev.mbui" >&2; exit 1; }
  ! grep -n 'loadLibrary("mbui")\|"libmbui' "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $f loads mbui's library" >&2; exit 1; }
done
# (scripts/apk repacks the APK with the deflater an installed app applies its update's delta with: mbui's dev.mbui.Delta
# and JZlib, which it finds among the Java, so the release's deltas to this APK apply; carried for that alone, invar's
# own Delta, which this app's updates use from then on, the same but for its package)
DELTA=$MBUI_DIR/android/app/src/main/java/dev/mbui/Delta.java
sed 's/dev\.invar/dev.mbui/g' "$INVAR/android/app/src/main/java/dev/invar/Delta.java" | cmp -s - "$DELTA" \
  || { echo "android-pion.sh: invar's Delta.java is not mbui's ($DELTA): an update's delta would not apply" >&2; exit 1; }
cp "$DELTA" "$OUT/java/dev/mbui/Delta.java"
cp -R "$INVAR/android/app/src/main/res" "$OUT/res-invar"

# android_core.c (still.fail's dev.mbui.CoreHost), linked into the JNI library with the UI (the engine's .so files
# there first)
"$CC" -O2 -fPIC -I"$A/engine" -I"$A/src/host" -c src/host/android_core.c -o "$OUT/android_core.o"

# Pion's runtime allocates with mimalloc, as MoonBit's does in mbui's libmbui.so (libs/ui/scripts/android.sh
# mimalloc_obj: the same release by its checksum, built the same way through src/host/mimalloc_android.c): pion_rt.c
# built with PION_RT_MALLOC/CALLOC/REALLOC/FREE naming mimalloc's, for what the runtime owns alone (its slabs, objects
# and backings; pion_ptr_alloc/pion_ptr_free and libc's own buffers stay libc's, as C on either side frees them). No
# override of malloc: the JVM, Hermes, the shell and the host's C keep scudo, and mimalloc's symbols stay hidden.
MI_VERSION=2.1.7
MI=$OUT/mimalloc-$MI_VERSION
if [ ! -f "$MI/src/static.c" ]; then
  rm -rf "$OUT/mimalloc-tmp" && mkdir -p "$OUT/mimalloc-tmp"
  curl -fsSL --retry 3 -o "$OUT/mimalloc-tmp/mimalloc.tar.gz" \
    "https://github.com/microsoft/mimalloc/archive/refs/tags/v$MI_VERSION.tar.gz"
  [ "$(shasum -a 256 "$OUT/mimalloc-tmp/mimalloc.tar.gz" | awk '{print $1}')" = 0eed39319f139afde8515010ff59baf24de9e47ea316a315398e8027d198202d ] \
    || { echo "android-pion.sh: mimalloc: not the release asked for" >&2; exit 1; }
  tar xzf "$OUT/mimalloc-tmp/mimalloc.tar.gz" -C "$OUT/mimalloc-tmp"
  rm -rf "$MI" && mv "$OUT/mimalloc-tmp/mimalloc-$MI_VERSION" "$MI" && rm -rf "$OUT/mimalloc-tmp"
fi
"$CC" -O3 -fPIC -DNDEBUG -DMI_SECURE=0 -fvisibility=hidden -I"$MI/include" -I"$MI/src" \
  -c "$MBUI_DIR/src/host/mimalloc_android.c" -o "$OUT/mimalloc.o"

wait $LIBS || { cat "$OUT/app-libs.log"; exit 1; }
cat "$OUT/app-libs.log"
# (PION_RT_LIB emptied: a libpionrt.a the environment names, the host's or one built without these flags, would be
# linked in place of the runtime built here for Android with mimalloc)
rm -f "$OUT/ui/pion_rt.o"
PION_RT_LIB= \
PION_RT_CFLAGS="-I$MI/include -DPION_RT_ALLOC_HEADER=\"mimalloc.h\" -DPION_RT_MALLOC=mi_malloc -DPION_RT_CALLOC=mi_calloc -DPION_RT_REALLOC=mi_realloc -DPION_RT_FREE=mi_free" \
STILLFAIL_UI_WORK=$OUT/ui sh "$SF_SRC/pion/app/scripts/link-stillfail-ts.sh" android "$jni/libinvar_android.so" \
  "$OUT/android_core.o" "$OUT/mimalloc.o" -L"$jni" -lstillfail_hermes
# (the runtime itself calls mimalloc: its object asks for mi_malloc. The library's own mi_malloc proves nothing, as
# mimalloc.o's initializers keep it whether or not the runtime calls it)
[ -f "$OUT/ui/pion_rt.o" ] || { echo "android-pion.sh: link-stillfail-ts.sh built no runtime at $OUT/ui/pion_rt.o" >&2; exit 1; }
"$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm" --undefined-only "$OUT/ui/pion_rt.o" | grep -q '^ *U mi_malloc$' \
  || { echo "android-pion.sh: the Pion runtime (pion_rt.o) does not allocate with mimalloc" >&2; exit 1; }
T1=$(now)
# (its function symbols, as mbui's scripts/android.sh writes libmbui.so's: read from the library as linked, before the
# APK's packing strips it; never the build's failure)
if [ -n "${MBUI_SYMBOLS:-}" ]; then
  rm -f "$MBUI_SYMBOLS"
  NM="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm"
  if mkdir -p "$(dirname "$MBUI_SYMBOLS")" && "$NM" -n --defined-only "$jni/libinvar_android.so" > "$OUT/symbols.nm" \
    && awk '$2 ~ /^[tTwW]$/ { print $1, $3 }' "$OUT/symbols.nm" | xz -6 > "$MBUI_SYMBOLS.part" \
    && [ -s "$MBUI_SYMBOLS.part" ] && mv "$MBUI_SYMBOLS.part" "$MBUI_SYMBOLS"; then
    echo "android-pion.sh: symbols $(size "$MBUI_SYMBOLS") bytes ($(awk '$2 ~ /^[tTwW]$/' "$OUT/symbols.nm" | wc -l | tr -d ' ') functions): $MBUI_SYMBOLS"
  else
    rm -f "$MBUI_SYMBOLS.part"
    echo "android-pion.sh: warning: no symbols written to $MBUI_SYMBOLS" >&2
  fi
fi

# apk.json for this APK: android/apk.json's, its paths from here, with the sources and libraries above
# (the app's rules, and the same kept of invar's host as of the app's own Java)
{ cat android/app/proguard-rules.pro; grep 'dev\.mbui\.\*\*' android/app/proguard-rules.pro | sed 's/dev\.mbui\.\*\*/dev.invar.**/g'; } \
  > "$OUT/proguard-rules.pro"
grep -q 'dev\.invar\.\*\*' "$OUT/proguard-rules.pro" || { echo "android-pion.sh: the R8 rules keep nothing of dev.mbui.**" >&2; exit 1; }
node - "$A/android" "$OUT" "$INVAR/android/app/src/main/java/dev/invar" << 'NODE'
const fs = require("fs"), path = require("path");
const [android, out, invarJava] = process.argv.slice(2);
const rel = p => path.relative(out, path.resolve(android, p));
const cfg = JSON.parse(fs.readFileSync(path.join(android, "apk.json"), "utf8"));
// (dev.mbui.env, .ground, .edge said again for invar's MainActivity, which reads dev.invar.*; the app's own Java reads
// dev.mbui.env as before)
let man = fs.readFileSync(path.resolve(android, cfg.manifest), "utf8").replace(
  /^(\s*)(<meta-data android:name="dev\.mbui\.(env|ground|edge)"[^>]*\/>)$/gm,
  (m, sp, tag) => `${m}\n${sp}${tag.replace('"dev.mbui.', '"dev.invar.')}`);
if (!man.includes('"dev.invar.env"')) throw new Error("android-pion.sh: the manifest has no dev.mbui.env");
// Its components named whole: the app's own Java's (dev.mbui, as before), else invar's host's (dev.invar).
const appJava = path.join(android, "app/src/main/java/dev/mbui");
const whole = name => {
  const cls = name.split("$")[0];
  if (fs.existsSync(path.join(appJava, cls + ".java"))) return "dev.mbui." + name;
  if (fs.existsSync(path.join(invarJava, cls + ".java"))) return "dev.invar." + name;
  throw new Error(`android-pion.sh: the manifest's .${name} is neither the app's nor invar's`);
};
// A host's activity is invar's class, kept under its old name too: an <activity-alias> dev.mbui.<name>, exported, with
// its intent filters (the launcher's icon, links, shares), the activity itself keeping its attributes and none of them.
man = man.replace(/^(\s*)<activity\b([^>]*?)android:name="\.([A-Za-z0-9_$]+)"([^>]*?)(?<!\/)>([\s\S]*?)<\/activity>/gm,
  (m, sp, before, name, after, body) => {
    const cls = whole(name);
    if (cls.startsWith("dev.mbui.")) return m;
    const filters = body.match(/^\s*<intent-filter[\s\S]*?<\/intent-filter>\n?/gm) || [];
    const rest = filters.reduce((b, f) => b.replace(f, ""), body);
    if (!filters.length) return `${sp}<activity${before}android:name="${cls}"${after}>${rest}</activity>`;
    return `${sp}<activity${before}android:name="${cls}"${after}>${rest}</activity>\n` +
      `${sp}<activity-alias android:name="dev.mbui.${name}" android:targetActivity="${cls}" android:exported="true">\n` +
      filters.join("") + `${sp}</activity-alias>`;
  });
man = man.replace(/(<(?:application|activity|service|receiver|provider)\b[^>]*?android:name=")\.([A-Za-z0-9_$]+)"/g,
  (m, head, name) => `${head}${whole(name)}"`);
if (/android:name="\.[A-Za-z]/.test(man)) throw new Error("android-pion.sh: a component of the manifest is not named whole");
for (const n of ["dev.mbui.StillfailApp", "dev.invar.MainActivity", "dev.mbui.MainActivity"])
  if (!man.includes(`"${n}"`)) throw new Error(`android-pion.sh: the manifest has no ${n}`);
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

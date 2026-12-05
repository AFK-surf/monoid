#!/usr/bin/env bash
# The watch app's native parts (README.md): the client core's engine for each ABI asked (armeabi-v7a by default: OPPO's
# watches are 32-bit; x86_64 for an emulator), and the core's bytecode with the watch's entry
# (client/hermes-host/core/watch-hermes.ts).
#
#   scripts/native.sh [ABI…]      → app/src/main/jniLibs/<ABI>/*.so, app/src/main/assets/core.hbc
#
# As the Android host makes its own (scripts/native.ts `engine` android-arm64), for any ABI: the Rust shell
# (client/shell, its SONAME set), React Native 0.81.4's Hermes and fbjni from their AARs, the engine
# (client/hermes-host/engine/android, the SDK's CMake with the NDK's toolchain), and the NDK's libc++_shared.so.
# Needs: ANDROID_HOME with an NDK and cmake, rustup with the ABIs' targets, cargo-ndk, node and pnpm, python3, unzip, curl.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
root=$(cd "$here/../.." && pwd)
: "${ANDROID_HOME:?set ANDROID_HOME}"
ndk=${ANDROID_NDK_HOME:-$(ls -d "$ANDROID_HOME"/ndk/* | sort -V | tail -1)}
cmake_bin=$(ls -d "$ANDROID_HOME"/cmake/*/bin | sort -V | tail -1)
api=29
work=${WATCH_BUILD:-$here/build/native}
abis=("$@")
[ ${#abis[@]} -gt 0 ] || abis=(armeabi-v7a)
mkdir -p "$work"

aar() { # name url → path of the AAR, downloaded once
  [ -f "$work/$1" ] || curl -sSfLo "$work/$1" "$2"
  echo "$work/$1"
}
hermes_aar=$(aar hermes-android-0.81.4-release.aar https://repo1.maven.org/maven2/com/facebook/react/hermes-android/0.81.4/hermes-android-0.81.4-release.aar)
fbjni_aar=$(aar fbjni-0.7.0.aar https://repo1.maven.org/maven2/com/facebook/fbjni/fbjni/0.7.0/fbjni-0.7.0.aar)
[ -d "$work/hermes/prefab" ] || unzip -q -o "$hermes_aar" 'prefab/modules/libhermes/include/*' -d "$work/hermes"

for abi in "${abis[@]}"; do
  case $abi in
    armeabi-v7a) triple=armv7-linux-androideabi; sysroot_lib=arm-linux-androideabi ;;
    arm64-v8a) triple=aarch64-linux-android; sysroot_lib=aarch64-linux-android ;;
    x86_64) triple=x86_64-linux-android; sysroot_lib=x86_64-linux-android ;;
    *) echo "no ABI $abi"; exit 1 ;;
  esac
  out=$here/app/src/main/jniLibs/$abi
  mkdir -p "$out"
  # the shell, named so the engine's NEEDED is its name and not its path
  (cd "$root/client" && ANDROID_NDK_HOME=$ndk CARGO_PROFILE_RELEASE_STRIP=true \
    cargo ndk -t "$abi" -P $api rustc -p stillfail-shell --release --crate-type cdylib -- -C link-arg=-Wl,-soname,libstillfail_shell.so)
  shell=${CARGO_TARGET_DIR:-$root/client/target}/$triple/release/libstillfail_shell.so
  cp "$shell" "$out/"
  unzip -q -o -j "$hermes_aar" "jni/$abi/libhermes.so" -d "$out"
  unzip -q -o -j "$fbjni_aar" "jni/$abi/libfbjni.so" -d "$out"
  build=$work/engine-$abi
  rm -rf "$build"
  "$cmake_bin/cmake" -S "$root/client/hermes-host/engine/android" -B "$build" -G Ninja -DANDROID_ABI=$abi -DANDROID_STL=c++_shared \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_MAKE_PROGRAM="$cmake_bin/ninja" -DCMAKE_TOOLCHAIN_FILE="$ndk/build/cmake/android.toolchain.cmake" \
    -DANDROID_PLATFORM=android-$api -DHERMES_SO="$out/libhermes.so" -DHERMES_INCLUDE="$work/hermes/prefab/modules/libhermes/include" \
    -DSHELL_SO="$out/libstillfail_shell.so" > "$work/cmake-$abi.log"
  "$cmake_bin/cmake" --build "$build" > "$work/build-$abi.log"
  cp "$build/libstillfail_hermes.so" "$build/libjsi.so" "$out/"
  cp "$ndk/toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib/$sysroot_lib/libc++_shared.so" "$out/"
  echo "$abi: $(du -ch "$out"/*.so | tail -1)"
done

# the core, its watch entry, built by pion/app/scripts/core.sh hermes
(cd "$root/pion/app" && SF_SRC=$root ENTRY=$root/client/hermes-host/core/watch-hermes.ts MBUI_CORE_OUT=$work/core scripts/core.sh hermes)
mkdir -p "$here/app/src/main/assets"
cp "$work/core/core.hbc" "$here/app/src/main/assets/core.hbc"
ls -l "$here/app/src/main/assets/core.hbc"

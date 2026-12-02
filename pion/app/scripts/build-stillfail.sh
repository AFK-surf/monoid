#!/bin/sh
# Build pure-Pion + Invar `still.fail` client (`pion/app/packages/stillfail_host`)
# with zero MoonBit and zero Hermes dependencies across macOS, iOS, Linux, Windows,
# Android, and Web (wasm32).
#
# Usage:
#   sh pion/app/scripts/build-stillfail.sh <macos|ios-sim|ios|linux|windows|android|web> [out_path]
#
# `web` writes a directory (default out/web) ready for a browser or still.fail's web (/mbui/).
#
# Environment overrides:
#   PIONC              Path to pionc binary (default: pionc on PATH or ~/.pion/bin/pionc)
#   STILLFAIL_SHELL_DIR Directory containing prebuilt libstillfail_shell.{a,so,lib}
#   BUILD_MODE         --release (default) or --dev
#   PIONC_JOBS         pionc --jobs (default: pionc's own)
set -eu
# shellcheck disable=SC2086 # BUILD_MODE carries pionc flags

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"
BUILD_MODE="${BUILD_MODE:---release}"
if [ -n "${PIONC_JOBS:-}" ]; then
  BUILD_MODE="$BUILD_MODE --jobs $PIONC_JOBS"
fi

usage() {
  echo "usage: $0 <macos|ios-sim|ios|linux|windows|android|web> [out_path]" >&2
  exit 2
}

[ "$#" -ge 1 ] || usage
PLATFORM="$1"
OUT_ARG="${2:-}"

find_pionc() {
  if [ -n "${PIONC:-}" ]; then
    printf '%s\n' "$PIONC"
  elif command -v pionc >/dev/null 2>&1; then
    command -v pionc
  elif [ -x "$HOME/.pion/bin/pionc" ]; then
    printf '%s\n' "$HOME/.pion/bin/pionc"
  else
    echo "build-stillfail.sh: pionc not found (set PIONC)" >&2
    exit 1
  fi
}

PIONC_BIN="$(find_pionc)"
OUT_ROOT="${OUT_ROOT:-$APP_DIR/out}"

resolve_shell_dir() {
  kind="$1"
  target="$2"
  if [ -n "${STILLFAIL_SHELL_DIR:-}" ]; then
    printf '%s\n' "$STILLFAIL_SHELL_DIR"
    return 0
  fi
  (cd "$REPO_ROOT" && node scripts/native.ts path "$kind" "$target")
}

case "$PLATFORM" in
  macos)
    ARCH="$(uname -m)"
    case "$ARCH" in
      arm64|aarch64) SHELL_TARGET="darwin-arm64" ;;
      x86_64|amd64)  SHELL_TARGET="darwin-x64" ;;
      *) echo "build-stillfail.sh: unsupported macOS arch: $ARCH" >&2; exit 1 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/stillfail-macos}"
    mkdir -p "$(dirname "$OUT")"
    SHELL_DIR="$(resolve_shell_dir shell-apple "$SHELL_TARGET")"
    LIBRARY_PATH="$SHELL_DIR${LIBRARY_PATH:+:$LIBRARY_PATH}" \
      "$PIONC_BIN" build $BUILD_MODE "$APP_DIR/packages/stillfail_host" \
      -l stillfail_shell \
      -o "$OUT"
    echo "Built pure-Pion macOS client: $OUT"
    ;;

  ios-sim|ios)
    if [ "$PLATFORM" = "ios-sim" ]; then
      SDK="iphonesimulator"
      PION_TARGET="ios_sim_arm64"
      DEFAULT_OUT="$OUT_ROOT/libstillfail_ios_sim.a"
    else
      SDK="iphoneos"
      PION_TARGET="ios_arm64"
      DEFAULT_OUT="$OUT_ROOT/libstillfail_ios.a"
    fi
    OUT="${OUT_ARG:-$DEFAULT_OUT}"
    mkdir -p "$(dirname "$OUT")"
    SDK_PATH="$(xcrun --sdk "$SDK" --show-sdk-path)"
    "$PIONC_BIN" build $BUILD_MODE \
      --target "$PION_TARGET" \
      --sysroot "$SDK_PATH" \
      --emit-staticlib "$OUT" \
      "$APP_DIR/packages/stillfail_host"
    echo "Built pure-Pion $PLATFORM staticlib: $OUT (link with libstillfail_shell.a in Xcode app target)"
    ;;

  linux)
    ARCH="$(uname -m)"
    case "$ARCH" in
      x86_64|amd64)  SHELL_TARGET="linux-x64" ;;
      arm64|aarch64) SHELL_TARGET="linux-arm64" ;;
      *) echo "build-stillfail.sh: unsupported Linux arch: $ARCH" >&2; exit 1 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/stillfail-linux}"
    mkdir -p "$(dirname "$OUT")"
    SHELL_DIR="$(resolve_shell_dir shell "$SHELL_TARGET")"
    LIBRARY_PATH="$SHELL_DIR${LIBRARY_PATH:+:$LIBRARY_PATH}" \
      "$PIONC_BIN" build $BUILD_MODE "$APP_DIR/packages/stillfail_host" \
      -l stillfail_shell \
      -o "$OUT"
    echo "Built pure-Pion Linux client: $OUT (run with LD_LIBRARY_PATH=$SHELL_DIR)"
    ;;

  windows)
    OUT="${OUT_ARG:-$OUT_ROOT/libstillfail_win_x64.a}"
    mkdir -p "$(dirname "$OUT")"
    # invar's Windows host is MSVC-ABI C++ (WRL, WebView2): compile everything with clang for x86_64-pc-windows-msvc
    # (MinGW gcc lacks those headers) after invar's packages/host/tools/fetch-webview2.sh.
    CC="${CC:-clang}" CXX="${CXX:-clang++}" "$PIONC_BIN" build $BUILD_MODE \
      --target amd64_win \
      --emit-staticlib "$OUT" \
      "$APP_DIR/packages/stillfail_host"
    echo "Built pure-Pion Windows staticlib: $OUT (link with stillfail_shell.lib + WebView2LoaderStatic.lib)"
    ;;

  android)
    OUT="${OUT_ARG:-$OUT_ROOT/libstillfail_android_arm64.a}"
    mkdir -p "$(dirname "$OUT")"
    SYSROOT_ARGS=""
    if [ -n "${ANDROID_NDK_SYSROOT:-}" ]; then
      SYSROOT_ARGS="--sysroot $ANDROID_NDK_SYSROOT"
    fi
    # shellcheck disable=SC2086
    # invar's android_host.c starts the app through `invar_main` (`Java_dev_invar_Native_start`).
    "$PIONC_BIN" build $BUILD_MODE \
      --target android_arm64 \
      --entry-symbol invar_main \
      $SYSROOT_ARGS \
      --emit-staticlib "$OUT" \
      "$APP_DIR/packages/stillfail_host"
    echo "Built pure-Pion Android arm64 staticlib: $OUT (link into the JNI library with libpionrt, libstillfail_shell.so and -Wl,-Bsymbolic: scripts/check-native-host.sh android)"
    ;;

  web)
    # A directory the browser loads as it is (or still.fail's web serves as /mbui/, web/src/mbui/core.ts loading its
    # host.js and app.js): Invar's browser host and runtime from the pinned invar checkout, this app's bridge and loader
    # (pion/app/web), and packages/stillfail_web built to wasm32.
    OUT="${OUT_ARG:-$OUT_ROOT/web}"
    mkdir -p "$OUT"
    "$PIONC_BIN" build $BUILD_MODE \
      --target wasm32 \
      "$APP_DIR/packages/stillfail_web" \
      -o "$OUT/stillfail_web.wasm"
    if [ -z "${INVAR_WEB_DIR:-}" ]; then
      INVAR_REV="$(awk '/^name = "host_web"$/ {f=1} f && /^rev = / {gsub(/"/, "", $3); print $3; exit}' "$APP_DIR/pion.lock")"
      INVAR_WEB_DIR="${PION_CACHE_DIR:-$HOME/.cache/pion}/git/checkouts/$INVAR_REV/web"
    fi
    for f in host.js pion_host_bridge.mjs pion_wasm_rt_web.mjs; do
      if [ ! -f "$INVAR_WEB_DIR/$f" ]; then
        echo "build-stillfail.sh: $INVAR_WEB_DIR/$f not found (set INVAR_WEB_DIR to the pinned invar checkout's web/)" >&2
        exit 1
      fi
      cp -f "$INVAR_WEB_DIR/$f" "$OUT/$f"
      chmod u+w "$OUT/$f"
    done
    for f in pion_mbcore_bridge.mjs stillfail_web.mjs app.js index.html; do
      cp -f "$APP_DIR/web/$f" "$OUT/$f"
    done
    echo "Built pure-Pion web bundle: $OUT (stillfail_web.wasm + Invar host.js/pion_host_bridge.mjs/pion_wasm_rt_web.mjs + pion_mbcore_bridge.mjs/stillfail_web.mjs/app.js/index.html)"
    ;;

  *)
    usage
    ;;
esac

#!/bin/sh
# Link the pure-Pion still.fail UI (`STILLFAIL_CORE=ts`, `packages/stillfail_host_ts`) into an app's program with the
# app's own `apps/mbui/src/host/core_api.h` core: what `apps/mbui/scripts/{mac-app,ios-core,linux,win}.sh` run for
# `STILLFAIL_UI=pion`. It builds the UI's static library (`build-stillfail.sh`), holds it to the symbol gate
# (`check-ui-ts-symbols.sh`), builds Pion's runtime for the target and links the three with the system libraries the
# UI's native code takes (`invar/packages/host` and `packages/stillfail_host_ts` `[link.<os>]`, below) and the core's
# own parts, given after the output path as the linker takes them (the core's archives, Hermes, the shell, rpaths).
# The link leaves no symbol unresolved, or fails.
#
# Usage:
#   sh pion/app/scripts/link-stillfail-ts.sh <macos|ios-sim|ios|linux|windows> <out_program> [core link args...]
#
# Environment:
#   PIONC              pionc (as build-stillfail.sh)
#   STILLFAIL_UI_LIB   the UI library already built for this platform (default: built in STILLFAIL_UI_WORK)
#   STILLFAIL_UI_WORK  where the UI library and the runtime are built (default: beside the program; an app bundle's
#                      program gives another, outside the bundle)
#   PION_RT_LIB        Pion's runtime already built for this target, else built from
#   PION_RT_SRC        pion_rt.c (default <pionc>/../share/pion/runtime/pion_rt.c; on macOS the libpionrt.a beside a
#                      bootstrapped pionc when there is no source)
#   MACOSX_DEPLOYMENT_TARGET  macOS: the oldest macOS the program runs on (the UI and the runtime are built for it too)
#   CC / CXX           linux: the C compiler (default cc); windows: clang++ for x86_64-pc-windows-msvc (lld-link)
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"

[ "$#" -ge 2 ] || { echo "usage: $0 <macos|ios-sim|ios|linux|windows> <out_program> [core link args...]" >&2; exit 2; }
PLATFORM="$1"
OUT="$2"
shift 2
mkdir -p "$(dirname "$OUT")" "${STILLFAIL_UI_WORK:-$(dirname "$OUT")}"
WORK="$(CDPATH= cd -- "${STILLFAIL_UI_WORK:-$(dirname "$OUT")}" && pwd)"

PIONC_BIN="${PIONC:-$(command -v pionc || echo "$HOME/.pion/bin/pionc")}"
export PIONC="$PIONC_BIN"

case "$PLATFORM" in
  macos)
    CC_CMD="xcrun --sdk macosx clang -arch arm64${MACOSX_DEPLOYMENT_TARGET:+ -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET}"
    NM=nm
    ;;
  ios-sim)
    export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-17.0}"
    CC_CMD="xcrun --sdk iphonesimulator clang -arch arm64 -mios-simulator-version-min=$IPHONEOS_DEPLOYMENT_TARGET -isysroot $(xcrun --sdk iphonesimulator --show-sdk-path)"
    NM=nm
    ;;
  ios)
    export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-17.0}"
    CC_CMD="xcrun --sdk iphoneos clang -arch arm64 -miphoneos-version-min=$IPHONEOS_DEPLOYMENT_TARGET -isysroot $(xcrun --sdk iphoneos --show-sdk-path)"
    NM=nm
    ;;
  linux)
    CC_CMD="${CC:-cc}"
    NM=nm
    ;;
  windows)
    export CC="${CC:-clang}" CXX="${CXX:-clang++}"
    CC_CMD="$CC"
    NM=llvm-nm
    ;;
  *) echo "link-stillfail-ts.sh: no platform $PLATFORM" >&2; exit 2 ;;
esac

# The UI's library, held to its symbol gate: it leaves the core's names alone to the core passed below.
LIB="${STILLFAIL_UI_LIB:-}"
if [ -z "$LIB" ]; then
  case "$PLATFORM" in
    windows) LIB="$WORK/libstillfail_ui_ts_win_x64.a" ;;
    *) LIB="$WORK/libstillfail_ui_ts_$(echo "$PLATFORM" | tr - _).a" ;;
  esac
  STILLFAIL_CORE=ts sh "$SCRIPT_DIR/build-stillfail.sh" "$PLATFORM" "$LIB"
fi
sh "$SCRIPT_DIR/check-ui-ts-symbols.sh" "$LIB" "$NM"

# Pion's runtime, built for this target (and this macOS) from its source when there is one.
RT="${PION_RT_LIB:-}"
if [ -z "$RT" ]; then
  PIONC_DIR="$(CDPATH= cd -- "$(dirname "$PIONC_BIN")" && pwd)"
  # (a bootstrapped pionc keeps its libpionrt.a beside it, where a link such as ~/.pion/bin/pionc points)
  PIONC_REAL_DIR="$PIONC_DIR"
  if [ -L "$PIONC_BIN" ]; then
    case "$(readlink "$PIONC_BIN")" in
      /*) PIONC_REAL_DIR="$(dirname "$(readlink "$PIONC_BIN")")" ;;
      *) PIONC_REAL_DIR="$PIONC_DIR/$(dirname "$(readlink "$PIONC_BIN")")" ;;
    esac
  fi
  RT_SRC="${PION_RT_SRC:-$PIONC_DIR/../share/pion/runtime/pion_rt.c}"
  if [ -f "$RT_SRC" ]; then
    case "$PLATFORM" in windows) RT="$WORK/pion_rt.obj" ;; *) RT="$WORK/pion_rt.o" ;; esac
    # shellcheck disable=SC2086
    $CC_CMD -O2 -c "$RT_SRC" -o "$RT"
  elif [ "$PLATFORM" = macos ] && [ -f "$PIONC_REAL_DIR/libpionrt.a" ]; then
    RT="$PIONC_REAL_DIR/libpionrt.a"
  elif [ "$PLATFORM" = macos ] && [ -f "$PIONC_DIR/../lib/libpionrt.a" ]; then
    RT="$PIONC_DIR/../lib/libpionrt.a"
  else
    echo "link-stillfail-ts.sh: no Pion runtime for $PLATFORM (set PION_RT_SRC to pion_rt.c, or PION_RT_LIB)" >&2
    exit 1
  fi
fi

# What the UI's native code takes of the system: `invar/packages/host` and `packages/stillfail_host_ts`'s
# `[link.<os>]` (frameworks, libs) at the pinned invar, which the link below checks: a name missing fails it.
case "$PLATFORM" in
  macos)
    # shellcheck disable=SC2086 # CC_CMD is a command and its flags
    $CC_CMD -o "$OUT" "$LIB" "$RT" "$@" \
      -framework Foundation -framework AppKit -framework Cocoa -framework Metal -framework QuartzCore \
      -framework CoreText -framework CoreGraphics -framework ImageIO -framework CoreFoundation -framework AVFoundation \
      -framework CoreMedia -framework CoreVideo -framework VideoToolbox -framework WebKit -framework Security \
      -framework Network -framework AuthenticationServices -framework UniformTypeIdentifiers \
      -framework UserNotifications -framework GameController -framework Photos -framework SystemConfiguration \
      -framework LocalAuthentication -weak_framework MetricKit -liconv -lresolv -lz -Wl,-dead_strip
    ;;
  ios-sim|ios)
    # shellcheck disable=SC2086
    $CC_CMD -o "$OUT" "$LIB" "$RT" "$@" \
      -framework Foundation -framework UIKit -framework Metal -framework QuartzCore -framework CoreText \
      -framework CoreGraphics -framework CoreImage -framework ImageIO -framework CoreFoundation -framework AVFoundation \
      -framework CoreMedia -framework CoreVideo -framework VideoToolbox -framework WebKit -framework Security \
      -framework Network -framework AuthenticationServices -framework UniformTypeIdentifiers \
      -framework UserNotifications -framework GameController -framework Photos -framework PhotosUI \
      -framework SafariServices -framework LocalAuthentication -framework MetricKit -liconv -lresolv -lz -Wl,-dead_strip
    ;;
  linux)
    # (GNU ld reads archives once in order: the core's parts call back into the UI's library, mb_post)
    # shellcheck disable=SC2086
    $CC_CMD -o "$OUT" -Wl,--start-group "$LIB" "$RT" "$@" -Wl,--end-group \
      -lgtk-4 -lcairo-gobject -lgraphene-1.0 -lepoxy -lpangocairo-1.0 -lcairo -lpangoft2-1.0 -lpango-1.0 -lharfbuzz \
      -lfontconfig -lfreetype -lgdk_pixbuf-2.0 -lsoup-3.0 -lgmodule-2.0 -lgio-2.0 -lgobject-2.0 -lglib-2.0 -lz -lm \
      -lpthread -ldl -Wl,--gc-sections
    ;;
  windows)
    # invar's Windows host links WebView2's static loader from its own checkout (packages/host/tools/fetch-webview2.sh,
    # which build-stillfail.sh's compile needed already).
    HOST_DIR="$(cd "$REPO_ROOT" && "$PIONC_BIN" fetch pion/app | python3 -c '
import json, sys
print(next(p["dir"] for p in json.load(sys.stdin)["packages"] if p["name"] == "host"))')"
    WV2_LIB="$(ls "$HOST_DIR"/native/webview2/*/build/native/x64/WebView2LoaderStatic.lib | head -n 1)"
    "$CXX" -fuse-ld=lld -o "$OUT" "$RT" "$LIB" "$WV2_LIB" "$@" \
      -ld3d11 -ldxgi -ld3dcompiler -ldwrite -ld2d1 -lwindowscodecs -lole32 -loleaut32 -luser32 -lgdi32 \
      -lshell32 -ldwmapi -lshlwapi -lws2_32 -lwinhttp -lbcrypt -lwebauthn -luiautomationcore -lmfplat \
      -lmfreadwrite -lmfuuid -lxinput -lkernel32 -ladvapi32 -luserenv -lntdll -ltaskschd -lruntimeobject -lcrypt32 \
      -Wl,/STACK:16777216
    ;;
esac
echo "Linked the pure-Pion $PLATFORM UI with its core_api.h core (STILLFAIL_UI=pion): $OUT ($(wc -c < "$OUT" | tr -d ' ') B)"

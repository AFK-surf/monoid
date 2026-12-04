#!/bin/sh
# Native build gate for `pion/app/packages/stillfail_host` on Android arm64 and Windows x64 / ARM64: builds the staticlib
# with `build-stillfail.sh`, checks the host / core / JNI symbols it must define, and links it whole (with a
# target-built `libpionrt`, a stand-in `sf_shell_*` and the platform's system libraries) so that no symbol is left
# unresolved.
#
# Usage:
#   sh pion/app/scripts/check-native-host.sh <android|windows> [out_dir]
#
# Environment:
#   PIONC          pionc (as build-stillfail.sh)
#   PION_RT_SRC    pion_rt.c to build the target's libpionrt from (default: <pionc>/../share/pion/runtime/pion_rt.c)
#   android: ANDROID_NDK_HOME / ANDROID_NDK_LATEST_HOME / ANDROID_NDK_ROOT (or an NDK under ~/Library/Android/sdk/ndk)
#   windows: MBUI_WIN_ARCH x64 (default) or arm64; CC / CXX clang for x86_64-pc-windows-msvc, or aarch64-pc-windows-msvc
#            for arm64 (Windows SDK + MSVC headers and that machine's libraries; default clang / clang++)
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"

[ "$#" -ge 1 ] || { echo "usage: $0 <android|windows> [out_dir]" >&2; exit 2; }
PLATFORM="$1"
OUT_DIR="${2:-$APP_DIR/out/native-$PLATFORM}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(CDPATH= cd -- "$OUT_DIR" && pwd)"

PIONC_BIN="${PIONC:-$(command -v pionc)}"
export PIONC="$PIONC_BIN"
RT_SRC="${PION_RT_SRC:-$(dirname "$PIONC_BIN")/../share/pion/runtime/pion_rt.c}"
[ -f "$RT_SRC" ] || { echo "check-native-host.sh: pion_rt.c not found at $RT_SRC (set PION_RT_SRC)" >&2; exit 1; }

# The ABI of the Rust shell (`client/shell/src/ffi.rs`) as the host calls it, answering nothing.
write_shell_stub() {
  cat > "$1" << 'STUB'
#include <stddef.h>
#include <stdint.h>
void *sf_shell_start(const char *d, void (*c)(void *, uint64_t, const uint8_t *, size_t, const uint8_t *, size_t), void *x) { (void)d; (void)c; (void)x; return NULL; }
void sf_shell_stop(void *s) { (void)s; }
void sf_shell_set_say(const void *s, void (*f)(void *, const uint8_t *, size_t, const uint8_t *, size_t), void *x) { (void)s; (void)f; (void)x; }
void sf_shell_set_media(const void *s, uint8_t (*f)(void *, uint64_t, uint8_t, uint8_t, uint64_t, uint64_t, const uint8_t *, size_t), void *x) { (void)s; (void)f; (void)x; }
void sf_shell_call(const void *s, uint64_t i, const uint8_t *o, size_t ol, const uint8_t *j, size_t jl, const uint8_t *b, size_t bl) { (void)s; (void)i; (void)o; (void)ol; (void)j; (void)jl; (void)b; (void)bl; }
uint8_t *sf_shell_call_sync(const void *s, const uint8_t *o, size_t ol, const uint8_t *j, size_t jl, size_t *out) { (void)s; (void)o; (void)ol; (void)j; (void)jl; if (out) *out = 0; return NULL; }
uint8_t sf_shell_screen_ack(const void *s, uint64_t c, double t) { (void)s; (void)c; (void)t; return 0; }
uint8_t sf_shell_screen_ack_wait(const void *s, uint64_t c, double t, uint32_t w) { (void)s; (void)c; (void)t; (void)w; return 0; }
uint8_t sf_shell_screen_input(const void *s, uint64_t c, const uint8_t *j, size_t l) { (void)s; (void)c; (void)j; (void)l; return 0; }
void sf_free(uint8_t *p, size_t l) { (void)p; (void)l; }
STUB
}

# check_syms <nm> <archive> <symbol>...: each symbol is defined (and global) in the archive.
check_syms() {
  nm_bin="$1"
  lib="$2"
  shift 2
  "$nm_bin" -g --defined-only "$lib" 2>/dev/null | awk '{print $NF}' | sort -u > "$OUT_DIR/defined.txt"
  missing=""
  for sym in "$@"; do
    grep -qx "$sym" "$OUT_DIR/defined.txt" || missing="$missing $sym"
  done
  if [ -n "$missing" ]; then
    echo "check-native-host.sh: $lib lacks:$missing" >&2
    exit 1
  fi
  echo "OK: $# symbols defined in $(basename "$lib") ($(wc -l < "$OUT_DIR/defined.txt" | tr -d ' ') global)"
}

size_of() {
  wc -c < "$1" | tr -d ' '
}

case "$PLATFORM" in
  android)
    NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_ROOT:-}}}"
    if [ -z "$NDK" ]; then
      for cand in "$HOME/Library/Android/sdk/ndk"/* "$HOME/Android/Sdk/ndk"/*; do
        [ -d "$cand/toolchains/llvm/prebuilt" ] && NDK="$cand"
      done
    fi
    [ -n "$NDK" ] || { echo "check-native-host.sh: no Android NDK (set ANDROID_NDK_HOME)" >&2; exit 1; }
    export ANDROID_NDK_HOME="$NDK"
    BIN="$(ls -d "$NDK/toolchains/llvm/prebuilt"/*/bin | head -n 1)"
    NDK_CC="$BIN/aarch64-linux-android24-clang"
    LIB="$OUT_DIR/libstillfail_android_arm64.a"

    sh "$SCRIPT_DIR/build-stillfail.sh" android "$LIB"
    check_syms "$BIN/llvm-nm" "$LIB" \
      invar_main JNI_OnLoad Java_dev_invar_Native_start \
      pion_stillfail_host_attach stillfail_host_android_init stillfail_host_android_data_dir \
      pion_sf_android_tell pion_core_runtime_start pion_core_secure_get pion_core_secure_take pion_core_secure_android_use \
      mb_core_start mb_core_send mb_core_stop mb_core_screen_ack mb_core_screen_ack_wait mb_core_route_media \
      mb_post mb_host_run mb_host_web_auth mb_host_app_scheme mb_stream_route_take mb_stream_route_acks mb_stream_route_acks_wait \
      bsh_start bsh_random

    "$NDK_CC" -O2 -fPIC -c "$RT_SRC" -o "$OUT_DIR/pion_rt.o"
    "$BIN/llvm-ar" rcs "$OUT_DIR/libpionrt.a" "$OUT_DIR/pion_rt.o"
    write_shell_stub "$OUT_DIR/sf_shell_stub.c"
    "$NDK_CC" -O2 -fPIC -shared -o "$OUT_DIR/libstillfail_shell.so" "$OUT_DIR/sf_shell_stub.c"
    # QBE addresses Pion's own globals PC-relatively, so the app's JNI library binds its own definitions
    # (`-Bsymbolic`) instead of leaving them preemptible.
    "$NDK_CC" -shared -o "$OUT_DIR/libstillfail.so" \
      -Wl,-Bsymbolic -Wl,--no-undefined -Wl,--gc-sections \
      -Wl,--whole-archive "$LIB" -Wl,--no-whole-archive "$OUT_DIR/libpionrt.a" \
      -L"$OUT_DIR" -lstillfail_shell -lEGL -lGLESv3 -landroid -llog -ljnigraphics -ldl -lz -lm
    "$BIN/llvm-nm" -D --defined-only "$OUT_DIR/libstillfail.so" | awk '{print $NF}' > "$OUT_DIR/dynsym.txt"
    for sym in JNI_OnLoad Java_dev_invar_Native_start invar_main; do
      grep -qx "$sym" "$OUT_DIR/dynsym.txt" || { echo "check-native-host.sh: libstillfail.so does not export $sym" >&2; exit 1; }
    done
    "$BIN/llvm-strip" -o "$OUT_DIR/libstillfail.stripped.so" "$OUT_DIR/libstillfail.so"
    echo "OK: Android arm64 staticlib $(size_of "$LIB") B; JNI library linked with no undefined symbols:" \
      "$(size_of "$OUT_DIR/libstillfail.so") B ($(size_of "$OUT_DIR/libstillfail.stripped.so") B stripped)"
    ;;

  windows)
    export CC="${CC:-clang}"
    export CXX="${CXX:-clang++}"
    case "${MBUI_WIN_ARCH:-x64}" in
      x64) WIN_ARCH=x64 WIN_TRIPLE=x86_64 ;;
      arm64) WIN_ARCH=arm64 WIN_TRIPLE=aarch64 ;;
      *) echo "check-native-host.sh: MBUI_WIN_ARCH is x64 or arm64, not $MBUI_WIN_ARCH" >&2; exit 2 ;;
    esac
    case "$("$CC" -dumpmachine | tr -d '\r')" in
      "$WIN_TRIPLE"-*-windows-msvc) ;;
      *) echo "check-native-host.sh: $CC targets $("$CC" -dumpmachine | tr -d '\r'), not $WIN_TRIPLE-pc-windows-msvc" >&2; exit 1 ;;
    esac
    # invar's Windows host includes WebView2's SDK from its own checkout (packages/host/tools/fetch-webview2.sh).
    HOST_DIR="$(cd "$REPO_ROOT" && "$PIONC_BIN" fetch pion/app | python3 -c '
import json, sys
print(next(p["dir"] for p in json.load(sys.stdin)["packages"] if p["name"] == "host"))')"
    sh "$HOST_DIR/tools/fetch-webview2.sh"
    LIB="$OUT_DIR/libstillfail_win_$WIN_ARCH.a"

    sh "$SCRIPT_DIR/build-stillfail.sh" windows "$LIB"
    check_syms llvm-nm "$LIB" \
      main pion_stillfail_host_attach pion_sf_win_tell pion_core_runtime_start pion_core_secure_get pion_core_secure_take \
      mb_core_start mb_core_send mb_core_stop mb_core_screen_ack mb_core_screen_ack_wait mb_core_route_media \
      mb_post mb_host_run mb_stream_route_take mb_stream_route_acks mb_stream_route_acks_wait \
      stillfail_host_station_win_init invar_host_app_calls_utf8 bsh_start bsh_random

    # Link-only symbol gate (never executed): skip -O2 optimization on the runtime and no-op stub
    # so slow Windows runners do not spend ~20 s optimizing unexecuted C before lld-link.
    # shellcheck disable=SC2086 # PION_RT_CFLAGS may hold multiple compiler flags
    "$CC" ${PION_RT_CFLAGS:--O0} -c "$RT_SRC" -o "$OUT_DIR/pion_rt.obj"
    write_shell_stub "$OUT_DIR/sf_shell_stub.c"
    "$CC" -O0 -c "$OUT_DIR/sf_shell_stub.c" -o "$OUT_DIR/sf_shell_stub.obj"
    WV2_LIB="$(ls "$HOST_DIR"/native/webview2/*/build/native/$WIN_ARCH/WebView2LoaderStatic.lib | head -n 1)"
    # `main` comes from the archive; lld-link pulls the rest by reference and fails on any unresolved symbol. (Never
    # run, so no identical-code folding: /OPT:NOICF spares lld-link that pass over the whole program.)
    "$CXX" -fuse-ld=lld -o "$OUT_DIR/stillfail.exe" \
      "$OUT_DIR/pion_rt.obj" "$OUT_DIR/sf_shell_stub.obj" "$LIB" "$WV2_LIB" \
      -ld3d11 -ldxgi -ld3dcompiler -ldwrite -ld2d1 -lwindowscodecs -lole32 -loleaut32 -luser32 -lgdi32 \
      -lshell32 -ldwmapi -lshlwapi -lws2_32 -lwinhttp -lbcrypt -lwebauthn -luiautomationcore -lmfplat \
      -lmfreadwrite -lmfuuid -lxinput -lkernel32 -ladvapi32 -luserenv -lntdll -ltaskschd -lruntimeobject -lcrypt32 \
      -Wl,/STACK:16777216 -Wl,/OPT:NOICF
    # (the program is the machine's asked for: an x64 object or library linked in would have failed above)
    llvm-readobj --file-headers "$OUT_DIR/stillfail.exe" | tr -d '\r' | grep -E '^ *Machine: ' | tee "$OUT_DIR/machine.txt"
    grep -qi "IMAGE_FILE_MACHINE_$(echo "$WIN_ARCH" | sed 's/x64/AMD64/' | tr a-z A-Z)" "$OUT_DIR/machine.txt" ||
      { echo "check-native-host.sh: stillfail.exe is not $WIN_ARCH" >&2; exit 1; }
    echo "OK: Windows $WIN_ARCH staticlib $(size_of "$LIB") B; stillfail.exe linked with no unresolved symbols: $(size_of "$OUT_DIR/stillfail.exe") B"
    ;;

  *)
    echo "usage: $0 <android|windows> [out_dir]" >&2
    exit 2
    ;;
esac

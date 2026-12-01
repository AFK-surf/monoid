#!/usr/bin/env bash
# Build `stillfail-station-test-harness` (`pion/station-test-harness/packages/station_test_harness`)
# linked against real `libstillfail_shell.a`, `station_sqlite.o`, and `station_sys.o`.
# Test-only binary; never shipped in release bundles.
#
# Usage:
#   bash pion/station-test-harness/build.sh [target] [out]
set -euo pipefail

HARNESS_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HARNESS_DIR/../.." && pwd)"
MAIN_DIR="$ROOT/pion/station-main"
STATION_PION_DIR="$ROOT/pion/station"

default_target="darwin-arm64"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) default_target="linux-x64" ;;
  Linux-aarch64|Linux-arm64) default_target="linux-arm64" ;;
esac

target="${1:-$default_target}"
default_ext=""
[ "$target" = "win32-x64" ] && default_ext=".exe"
out="${2:-$HARNESS_DIR/_build/stillfail-station-test-harness-$target$default_ext}"

ENV_OUT="$(sh "$STATION_PION_DIR/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"
PION_SHA="$PION_BUILD_SHA"

with_lock() {
  local lock_file="$1"
  shift
  mkdir -p "$(dirname "$lock_file")"
  if command -v flock >/dev/null 2>&1; then
    (
      exec 9>"$lock_file" && flock 9 && exec "$@"
    )
  else
    "$@"
  fi
}

ensure_zig() {
  local zver="0.16.0"
  if [ -n "${ZIG_BIN:-}" ] && [ -x "$ZIG_BIN" ]; then
    printf '%s\n' "$ZIG_BIN"
    return 0
  fi
  if command -v zig >/dev/null 2>&1; then
    command -v zig
    return 0
  fi
  local zbase="${XDG_CACHE_HOME:-$HOME/.cache}/pion-station-zig/$zver"
  local zbin="$zbase/zig-x86_64-linux-$zver/zig"
  if [ -x "$zbin" ]; then
    printf '%s\n' "$zbin"
    return 0
  fi
  echo "station-test-harness/build.sh: zig $zver not found (run pion/station-main/scripts/build.sh first or set ZIG_BIN)" >&2
  return 1
}

case "$target" in
  darwin-arm64)
    qbe_target="arm64_apple"
    cc=(cc -arch arm64 -mmacosx-version-min=11.0)
    cc_extra=(-ffunction-sections -fdata-sections)
    part="shell-apple-station"
    libs=(-framework CoreServices -framework SystemConfiguration -framework Security -framework CoreFoundation -framework Foundation -liconv -lobjc -Wl,-dead_strip)
    ;;
  linux-x64)
    zig_exe="$(ensure_zig)"
    qbe_target="amd64_sysv"
    cc=("$zig_exe" cc -target x86_64-linux-gnu.2.28)
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    part="shell-station"
    libs=(-lunwind -lutil -lrt -lpthread -lm -ldl -lc -Wl,--gc-sections -s)
    ;;
  linux-arm64)
    zig_exe="$(ensure_zig)"
    qbe_target="arm64"
    cc=("$zig_exe" cc -target aarch64-linux-gnu.2.28)
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    part="shell-station"
    libs=(-lunwind -lutil -lrt -lpthread -lm -ldl -lc -Wl,--gc-sections -s)
    ;;
  win32-x64)
    zig_exe="$(ensure_zig)"
    qbe_target="amd64_win"
    cc=("$zig_exe" cc -target x86_64-windows-gnu)
    cc_extra=(-fno-sanitize=undefined -ffunction-sections -fdata-sections)
    part="shell-station"
    libs=(-lshell32 -liphlpapi -lbcrypt -ladvapi32 -lkernel32 -lntdll -luserenv -lws2_32 -ldbghelp -lunwind -Wl,--gc-sections -Wl,--stack,16777216 -s)
    ;;
  *)
    echo "station-test-harness/build.sh: unsupported target '$target'" >&2
    exit 2
    ;;
esac

if [ -n "${SHELL_LIB:-}" ]; then
  shell_lib="$SHELL_LIB"
else
  shell_dir="$(node "$ROOT/scripts/native.ts" path "$part" "$target")"
  shell_lib="$shell_dir/libstillfail_shell.a"
fi
if [ ! -f "$shell_lib" ]; then
  echo "station-test-harness/build.sh: missing shell static library: $shell_lib" >&2
  exit 1
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/pion-station-harness-build-$target.XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir -p "$(dirname "$out")"

cat > "$work/target-cc.sh" <<EOF
#!/bin/sh
exec $(printf '%q ' "${cc[@]}" "${cc_extra[@]}") "\$@"
EOF
chmod +x "$work/target-cc.sh"

PION_BUILD_LOCK="${XDG_CACHE_HOME:-$HOME/.cache}/pion-station-build.flock"
with_lock "$PION_BUILD_LOCK" env CC="$work/target-cc.sh" "$PIONC" build --release --target "$qbe_target" \
  --emit-staticlib "$work/libstation_test_harness.a" \
  "$HARNESS_DIR/packages/station_test_harness"

rt_extra=()
if [ "$target" = "linux-x64" ] || [ "$target" = "win32-x64" ]; then
  rt_extra+=('-D__builtin_cpu_supports(x)=0')
fi

"${cc[@]}" -std=c11 -O2 "${cc_extra[@]}" ${rt_extra[@]+"${rt_extra[@]}"} -I"$PION_RT_DIR" \
  -c "$PION_RT_DIR/pion_rt.c" -o "$work/pion_rt.o"
"${cc[@]}" -std=c11 -O2 "${cc_extra[@]}" -Wall -Wextra -Werror \
  -DSTH_TARGET_NAME="\"$target\"" \
  -DSTH_PION_SHA="\"$PION_SHA\"" \
  -c "$STATION_PION_DIR/packages/host_shim/native/station_host.c" -o "$work/station_host.o"
"${cc[@]}" -std=c11 -O2 "${cc_extra[@]}" -Wall -Wextra -Werror \
  -c "$STATION_PION_DIR/packages/sqlite_ffi/native/station_sqlite.c" -o "$work/station_sqlite.o"
"${cc[@]}" -std=c11 -O2 "${cc_extra[@]}" -Wall -Wextra -Werror \
  -c "$MAIN_DIR/packages/station_sys/native/station_sys.c" -o "$work/station_sys.o"
"${cc[@]}" -std=c11 -O2 "${cc_extra[@]}" -Wall -Wextra -Werror \
  -c "$MAIN_DIR/packages/station_sys/native/station_sqlite_ext.c" -o "$work/station_sqlite_ext.o"
"${cc[@]}" -std=c11 -O2 "${cc_extra[@]}" -Wall -Wextra -Werror \
  -c "$STATION_PION_DIR/packages/builders_replica/native/carry_fs.c" -o "$work/carry_fs.o"

"${cc[@]}" -O2 "${cc_extra[@]}" -o "$out" \
  "$work/libstation_test_harness.a" \
  "$work/pion_rt.o" \
  "$work/station_host.o" \
  "$work/station_sqlite.o" \
  "$work/station_sys.o" \
  "$work/station_sqlite_ext.o" \
  "$work/carry_fs.o" \
  "$shell_lib" \
  "${libs[@]}"

echo "$out"

#!/usr/bin/env sh
# Build and run `live_shell_smoke` linked against real Rust `libstillfail_shell` (`rusqlite` WAL + Tokio), twice: its
# SQLite answered in the process as the apps answer it (`sql_native`, over the shell's own `sf_sqlite3_*`), then asked of
# the shell (`--sqlite=shell`).
# Usage: sh pion/client-core/packages/live_shell_smoke/run_live.sh [target_dir]
#   STILLFAIL_SHELL_LIB=<libstillfail_shell.a|.so|.dylib> names the shell to link (its `.libs` beside it, where there is
#   one); otherwise a Cargo build's under [target_dir], then the one `scripts/native.ts` keeps for this machine.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname "$0")/../../../.." && pwd)"
TARGET_DIR="${1:-${CARGO_TARGET_DIR:-$ROOT/client/target}}"
LIB_DIR="$TARGET_DIR/debug"
PIONC="${PIONC:-$(command -v pionc 2>/dev/null || echo "$HOME/.pion/bin/pionc")}"
PION_RT_DIR="${PION_RT_DIR:-$(dirname "$(dirname "$PIONC")")/share/pion/runtime}"
[ -f "$PION_RT_DIR/pion_rt.c" ] || PION_RT_DIR="$HOME/.pion/share/pion/runtime"
OUT_DIR="${TMPDIR:-/tmp}/pion_live_shell_smoke_build"
rm -rf "$OUT_DIR" && mkdir -p "$OUT_DIR"

SHELL_LIB="${STILLFAIL_SHELL_LIB:-}"
EXTRA_LIBS=""
if [ -z "$SHELL_LIB" ]; then
  if [ -f "$LIB_DIR/libstillfail_shell.so" ]; then
    SHELL_LIB="$LIB_DIR/libstillfail_shell.so"
  elif [ -f "$LIB_DIR/libstillfail_shell.dylib" ]; then
    SHELL_LIB="$LIB_DIR/libstillfail_shell.dylib"
  elif [ -f "$ROOT/pion/app/out/core/aarch64-apple-darwin/libstillfail_shell.a" ]; then
    SHELL_LIB="$ROOT/pion/app/out/core/aarch64-apple-darwin/libstillfail_shell.a"
    if [ -f "$ROOT/pion/app/out/core/shell-aarch64-apple-darwin.libs" ]; then
      EXTRA_LIBS="$(tr '\n' ' ' < "$ROOT/pion/app/out/core/shell-aarch64-apple-darwin.libs")"
    fi
  else
    case "$(uname -s)-$(uname -m)" in
      Darwin-arm64) KIND=shell-apple TARGET=darwin-arm64 ;;
      Darwin-x86_64) KIND=shell-apple TARGET=darwin-x64 ;;
      Linux-aarch64) KIND=shell TARGET=linux-arm64 ;;
      *) KIND=shell TARGET=linux-x64 ;;
    esac
    CACHED="$(cd "$ROOT" && node scripts/native.ts path "$KIND" "$TARGET" | tail -n 1)"
    for f in libstillfail_shell.a libstillfail_shell.so; do
      if [ -f "$CACHED/$f" ]; then SHELL_LIB="$CACHED/$f"; break; fi
    done
  fi
fi
if [ -z "$EXTRA_LIBS" ] && [ "${SHELL_LIB%.a}" != "$SHELL_LIB" ]; then
  LIBS_FILE="${SHELL_LIB%.a}.libs"
  if [ -f "$LIBS_FILE" ]; then
    EXTRA_LIBS="$(tr '\n' ' ' < "$LIBS_FILE")"
  elif [ "$(uname -s)" = Darwin ]; then
    EXTRA_LIBS="-framework Security -framework CoreFoundation -framework SystemConfiguration -liconv -lresolv"
  fi
fi
SHELL_DIR="$(dirname "$SHELL_LIB")"

# (`sql_native`'s C, `station_sqlite.c` and `sql_native_os.c`, comes with the package: its `[link.<os>]`)
cc -O2 -Wall -Wextra -Werror -c "$ROOT/pion/base/packages/shell/native/shell_pion.c" -o "$OUT_DIR/shell_pion.o"
if [ "${SHELL_LIB%.a}" != "$SHELL_LIB" ]; then
  "$PIONC" build --emit-staticlib "$OUT_DIR/liblive_shell_smoke.a" "$ROOT/pion/client-core/packages/live_shell_smoke"
  cc -O2 -c -I"$PION_RT_DIR" "$PION_RT_DIR/pion_rt.c" -o "$OUT_DIR/pion_rt.o"
  # shellcheck disable=SC2086
  cc -O2 "$OUT_DIR/liblive_shell_smoke.a" "$OUT_DIR/shell_pion.o" "$OUT_DIR/pion_rt.o" "$SHELL_LIB" $EXTRA_LIBS -lpthread -lm -ldl -o "$OUT_DIR/live_shell_smoke"
else
  "$PIONC" build "$ROOT/pion/client-core/packages/live_shell_smoke" \
    -l "$OUT_DIR/shell_pion.o" \
    -l "$SHELL_LIB" \
    -o "$OUT_DIR/live_shell_smoke"
fi
for MODE in direct shell; do
  DYLD_LIBRARY_PATH="$SHELL_DIR${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}" LD_LIBRARY_PATH="$SHELL_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$OUT_DIR/live_shell_smoke" "--sqlite=$MODE"
done

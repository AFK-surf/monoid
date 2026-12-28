#!/bin/sh
# Build the native Pion Core E2E stdio driver (`core_runtime_e2e_stdio`) linking:
# - Pion `packages/core_runtime_direct` (real `ClientCore` + `shell_native::open`)
# - `packages/core_abi/native/core_pion.c` (`pion/client-core/packages/core_abi/native/core_api.h` C ABI)
# - `pion/base/packages/shell/native/shell_pion.c` + real Rust `libstillfail_shell`
# - `packages/core_runtime/native/core_secure_e2e.c` (file-backed sealer + `asked.log`, no OS Keychain/libsecret)
# - `packages/core_runtime/native/core_runtime_stdio.c` (JSONL stdin/stdout host driver)
#
# Usage: sh pion/client-core/scripts/build-e2e-stdio.sh <out_bin>
#        sh pion/client-core/scripts/build-e2e-stdio.sh --compile-only <obj_dir>
#        sh pion/client-core/scripts/build-e2e-stdio.sh --link-from <obj_dir> <out_bin>
# The first builds and links at once. `--compile-only` builds the Pion library and the C objects into <obj_dir> and
# never reads the shell library, so a caller can start it before that library is fetched; `--link-from` then links
# what it left there with the shell library alone (no compiler needed).
# Linking prints `SHELL_LIB_DIR=<dir>` on stdout as its last line so callers can set LD_LIBRARY_PATH / DYLD_LIBRARY_PATH.
set -eu

usage() {
  echo "usage: $0 <out_bin> | --compile-only <obj_dir> | --link-from <obj_dir> <out_bin>" >&2
  exit 2
}
MODE=all
OBJ_DIR=""
OUT_BIN=""
case "${1:-}" in
  --compile-only) [ $# -eq 2 ] || usage; MODE=compile; OBJ_DIR="$2" ;;
  --link-from) [ $# -eq 3 ] || usage; MODE=link; OBJ_DIR="$2"; OUT_BIN="$3" ;;
  ""|-*) usage ;;
  *) OUT_BIN="$1" ;;
esac
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)"

UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"
if [ "$UNAME_S" = Darwin ]; then export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-12.0}"; fi
case "$UNAME_M" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *) echo "build-e2e-stdio.sh: unsupported arch $UNAME_M" >&2; exit 1 ;;
esac

# The compiler and its runtime: PIONC and PION_RT_DIR / PION_RT_SRC as given, else pion/app/TOOLCHAIN's.
resolve_compiler() {
  if [ -n "${PION_RT_SRC:-}" ] && [ -f "$PION_RT_SRC" ]; then
    PION_RT_FILE="$PION_RT_SRC"
    PION_RT_DIR="$(dirname -- "$PION_RT_SRC")"
  elif [ -n "${PION_RT_DIR:-}" ]; then
    PION_RT_FILE="$PION_RT_DIR/pion_rt.c"
  elif [ -n "${PION_RT_SRC:-}" ] && [ -d "$PION_RT_SRC" ]; then
    PION_RT_DIR="$PION_RT_SRC"
    PION_RT_FILE="$PION_RT_SRC/pion_rt.c"
  else
    PION_RT_DIR=""
    PION_RT_FILE=""
  fi
  if [ -z "${PIONC:-}" ] || [ -z "$PION_RT_FILE" ] || [ ! -f "$PION_RT_FILE" ]; then
    eval "$(PION_TOOLCHAIN_FILE="$ROOT/pion/app/TOOLCHAIN" sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)"
    if [ -n "${PION_RT_SRC:-}" ] && [ -f "$PION_RT_SRC" ]; then
      PION_RT_FILE="$PION_RT_SRC"
      PION_RT_DIR="$(dirname -- "$PION_RT_SRC")"
    else
      PION_RT_DIR="${PION_RT_DIR:-$PION_RT_SRC}"
      PION_RT_FILE="$PION_RT_DIR/pion_rt.c"
    fi
  fi
}

# The Rust shell library the driver links (SHELL_LIB, SHELL_LIB_DIR, and on macOS what it needs besides).
resolve_shell() {
  SHELL_LIB=""
  SHELL_LIB_DIR=""
  EXTRA_LIBS=""
  if [ -f "$ROOT/client/target/debug/libstillfail_shell.so" ]; then
    SHELL_LIB="$ROOT/client/target/debug/libstillfail_shell.so"
    SHELL_LIB_DIR="$ROOT/client/target/debug"
  elif [ -f "$ROOT/client/target/debug/libstillfail_shell.dylib" ]; then
    SHELL_LIB="$ROOT/client/target/debug/libstillfail_shell.dylib"
    SHELL_LIB_DIR="$ROOT/client/target/debug"
  else
    if [ "$UNAME_S" = "Darwin" ]; then
      KIND="shell-apple"
      TARGET="darwin-$ARCH"
      LIB_NAME="libstillfail_shell.a"
    else
      KIND="shell"
      TARGET="linux-$ARCH"
      LIB_NAME="libstillfail_shell.so"
    fi
    SHELL_LIB_DIR="$(cd "$ROOT" && node scripts/native.ts path "$KIND" "$TARGET")"
    SHELL_LIB="$SHELL_LIB_DIR/$LIB_NAME"
    if [ "$UNAME_S" = "Darwin" ]; then
      if [ -f "$SHELL_LIB_DIR/libstillfail_shell.libs" ]; then
        EXTRA_LIBS="$(tr '\n' ' ' < "$SHELL_LIB_DIR/libstillfail_shell.libs")"
      else
        EXTRA_LIBS="-framework Security -framework CoreFoundation -framework SystemConfiguration -liconv -lresolv"
      fi
    fi
  fi

  if [ ! -f "$SHELL_LIB" ]; then
    echo "build-e2e-stdio.sh: missing shell library at $SHELL_LIB" >&2
    exit 1
  fi
  if [ "$UNAME_S" = "Darwin" ]; then
    EXTRA_LIBS="$EXTRA_LIBS -Wl,-final_output,core_runtime_e2e_stdio -Wl,-U,_mb_perf_on -Wl,-U,_mb_perf_note"
  fi
}

# Builds the Pion library and the 6 C objects into $1.
compile_into() {
  out="$1"
  HOST_INC="-I$ROOT/pion/client-core/packages/core_abi/native -I$ROOT/pion/app/native"
  STRICT="-Wall -Wextra -Werror"

  # Overlap the 6 independent C object compiles with `pionc build --no-main` (none reads its output).
  pids=""
  "$PIONC" build --no-main \
    --emit-staticlib "$out/libpion_core_runtime.a" \
    "$ROOT/pion/client-core/packages/core_runtime_direct" & pids="$pids $!"
  # shellcheck disable=SC2086
  cc -O2 -I"$PION_RT_DIR" -DPION_RT_WITH_MATH -c "$PION_RT_FILE" -o "$out/pion_rt.o" & pids="$pids $!"
  # shellcheck disable=SC2086
  cc -O2 $STRICT -c "$ROOT/pion/base/packages/shell/native/shell_pion.c" -o "$out/shell_pion.o" & pids="$pids $!"
  # shellcheck disable=SC2086
  cc -O2 $STRICT $HOST_INC -I"$PION_RT_DIR" -c "$ROOT/pion/client-core/packages/core_abi/native/core_pion.c" -o "$out/core_pion.o" & pids="$pids $!"
  # shellcheck disable=SC2086
  cc -O2 $STRICT -DPION_CORE_E2E_HOOKS $HOST_INC -c "$ROOT/pion/client-core/packages/core_runtime/native/core_runtime_bridge.c" -o "$out/core_runtime_bridge.o" & pids="$pids $!"
  # shellcheck disable=SC2086
  cc -O2 $STRICT $HOST_INC -c "$ROOT/pion/client-core/packages/core_runtime/native/core_secure_e2e.c" -o "$out/core_secure_e2e.o" & pids="$pids $!"
  # shellcheck disable=SC2086
  cc -O2 $STRICT $HOST_INC -c "$ROOT/pion/client-core/packages/core_runtime/native/core_runtime_stdio.c" -o "$out/core_runtime_stdio.o" & pids="$pids $!"

  build_rc=0
  for pid in $pids; do
    wait "$pid" || build_rc=1
  done
  if [ "$build_rc" -ne 0 ]; then
    exit 1
  fi
}

# Links what compile_into left in $1 into $OUT_BIN.
link_from() {
  objs="$1"
  for f in core_runtime_stdio.o core_runtime_bridge.o core_secure_e2e.o core_pion.o shell_pion.o libpion_core_runtime.a pion_rt.o; do
    if [ ! -f "$objs/$f" ]; then
      echo "build-e2e-stdio.sh: missing $objs/$f (run --compile-only first)" >&2
      exit 1
    fi
  done
  mkdir -p "$(dirname -- "$OUT_BIN")"
  TMP_OUT="$OUT_BIN.tmp.$$"
  # shellcheck disable=SC2086
  cc -O2 \
    "$objs/core_runtime_stdio.o" \
    "$objs/core_runtime_bridge.o" \
    "$objs/core_secure_e2e.o" \
    "$objs/core_pion.o" \
    "$objs/shell_pion.o" \
    "$objs/libpion_core_runtime.a" \
    "$objs/pion_rt.o" \
    "$SHELL_LIB" \
    $EXTRA_LIBS \
    -lpthread -lm -ldl \
    -o "$TMP_OUT"
  mv -f "$TMP_OUT" "$OUT_BIN"

  printf 'SHELL_LIB_DIR=%s\n' "$SHELL_LIB_DIR"
}

case "$MODE" in
  compile)
    resolve_compiler
    mkdir -p "$OBJ_DIR"
    compile_into "$OBJ_DIR"
    ;;
  link)
    resolve_shell
    link_from "$OBJ_DIR"
    ;;
  all)
    resolve_compiler
    resolve_shell
    BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pion-core-e2e-stdio.XXXXXX")"
    trap 'rm -rf "$BUILD_DIR"' EXIT
    compile_into "$BUILD_DIR"
    link_from "$BUILD_DIR"
    ;;
esac

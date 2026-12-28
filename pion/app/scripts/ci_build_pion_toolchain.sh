#!/bin/sh
# Fast CI builder for a pinned `AFK-surf/pion` release toolchain.
# Prefer the pinned CI release unless PION_BUILD_FROM_SOURCE=1. The fallback
# parallelizes QBE + libpionrt.a + libpionrt_cli.a compilation (and seed gzip
# decompression) and builds seed -> stage 1 -> stage 2 (`pionc --release`)
# without repeating the Stage-2b fixed-point self-rebuild that AFK-surf/pion's
# own CI already verifies on every commit. Installs the exact relocatable
# layout expected by `pionc`.
#
# Prebuilt installs ignore `--use-seed`. For the source fallback, pass it only when
# `pion/app/TOOLCHAIN == pion/app/TOOLCHAIN_SEED`, i.e., the pinned
# `AFK-surf/pion` commit is itself a seed-refresh commit whose checked-in
# `bootstrap/pionc-seed.ssa.gz` is the verified Stage-2 == Stage-3 fixed point
# of that exact commit's compiler sources.
#
# Usage:
#   sh pion/app/scripts/ci_build_pion_toolchain.sh <pion-src> <prefix> [--use-seed]
set -eu

if [ $# -lt 2 ]; then
  echo "usage: $0 <pion-src> <prefix> [--use-seed]" >&2
  exit 64
fi

SCRIPT_DIR="$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)"
PION_SRC="$(CDPATH="" cd -- "$1" && pwd)"
PREFIX="$2"
shift 2
USE_SEED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --use-seed) USE_SEED=1 ;;
    *)
      echo "unknown flag: $1" >&2
      exit 64
      ;;
  esac
  shift
done

# The pinned release gives all runners on a platform identical compiler bytes.
# A source build can differ, so switching images costs one cold executable CAS
# even on a toolchain cache hit. Keep fallback builds consistent by picking
# the compiler and linker here, independently of the job's CC.
unset CC
# (this script's own directory for the linker's wrapper, never one a caller's environment named: only what it made is
# removed)
_pion_tc_cc_dir=""
_active_tmp=""
linux_cc() {
  for ld_name in lld gold; do
    if printf 'int main(void){return 0;}\n' | cc -x c - -fuse-ld="$ld_name" -o "$_pion_tc_cc_dir/ld_probe" 2>/dev/null; then
      rm -f "$_pion_tc_cc_dir/ld_probe"
      printf '#!/bin/sh\nexec cc -fuse-ld=%s "$@"\n' "$ld_name" > "$_pion_tc_cc_dir/cc"
      chmod +x "$_pion_tc_cc_dir/cc"
      echo "$_pion_tc_cc_dir/cc"
      return 0
    fi
  done
  echo cc
}

UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"
LINK_LIBS="-lm -lpthread"
STRIP_CMD="strip --strip-unneeded"
AR_FLAGS="rcsD"
SEED_OBJ=0
STAGE1_TARGET=""
EXE=""
AS_FLAGS=""
SEED_RELEASE=0
RT_PROBE_FLAGS=""
case "$UNAME_S:$UNAME_M" in
  Darwin:arm64)
    CC=clang
    RT_FLAGS="-O2 -fno-asynchronous-unwind-tables"
    RT_PROBE_FLAGS="-mno-outline -fno-jump-tables"
    STRIP_CMD="strip -x"
    AR_FLAGS="rcs"
    QBE_TARGET="arm64_apple"
    ;;
  Linux:x86_64|Linux:amd64)
    _pion_tc_cc_dir="$(mktemp -d)"
    CC="$(linux_cc)"
    RT_FLAGS="-O2 -fPIC -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident"
    RT_PROBE_FLAGS="-fno-semantic-interposition -fno-jump-tables -falign-functions=1 -falign-jumps=1 -falign-loops=1"
    QBE_TARGET="amd64_sysv"
    SEED_OBJ=1
    ;;
  Linux:aarch64|Linux:arm64)
    CC=cc
    RT_FLAGS="-Os -mbranch-protection=none -fno-stack-protector -fPIC -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident"
    RT_PROBE_FLAGS="-fno-semantic-interposition -fno-jump-tables"
    QBE_TARGET="arm64"
    STAGE1_TARGET="arm64"
    ;;
  MINGW*:x86_64|MSYS*:x86_64)
    # MinGW-w64 gcc (Git Bash / MSYS2 on Windows), as AFK-surf/pion's scripts/test-windows.sh bootstraps.
    CC=gcc
    RT_FLAGS="-O2 -fno-asynchronous-unwind-tables"
    QBE_TARGET="amd64_win"
    LINK_LIBS="-lm -lws2_32 -Wl,--stack,16777216"
    AS_FLAGS="-Wa,-mbig-obj"
    EXE=".exe"
    # One compiler build instead of two on the slower Windows runner: the seed builds `--release` straight away.
    # What pionc emits follows from its sources, not from which compiler built it. Its amd64_win objects written
    # directly and in parallel: the seed is linked here against the pinned runtime, whose files are opened
    # uninheritable since pion#318 (the "failed to write CAS unit ssa" of pion#313's parallel writes on GitHub's runners).
    SEED_RELEASE=1
    ;;
  *)
    echo "FAIL: unsupported CI host $UNAME_S/$UNAME_M" >&2
    exit 1
    ;;
esac

# (the stages below link through pionc, which reads `CC` from the environment)
export CC
echo "toolchain compiler: $CC $(tail -n 1 "${_pion_tc_cc_dir:-/nonexistent}/cc" 2>/dev/null || true)"
trap 'rm -rf ${_active_tmp:+"$_active_tmp"} ${_pion_tc_cc_dir:+"$_pion_tc_cc_dir"}' EXIT

is_regular_nonempty() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]
}

run_check_toolchain() {
  if [ -n "$EXE" ]; then
    sh "$SCRIPT_DIR/check-toolchain.sh" "$1" "$PREFIX" --exe "$EXE"
  else
    sh "$SCRIPT_DIR/check-toolchain.sh" "$1" "$PREFIX"
  fi
}

safe_install_file() {
  _sif_src="$1"
  _sif_dst="$2"
  _sif_tmp="${_sif_dst}.tmp.$$"
  _active_tmp="$_sif_tmp"
  rm -rf "$_sif_tmp" || { _active_tmp=""; return 1; }
  if ! cp -p "$_sif_src" "$_sif_tmp"; then
    rm -rf "$_sif_tmp"
    _active_tmp=""
    return 1
  fi
  if [ -d "$_sif_dst" ] && [ ! -L "$_sif_dst" ]; then
    if ! rm -rf "$_sif_dst"; then
      rm -rf "$_sif_tmp"
      _active_tmp=""
      return 1
    fi
  elif [ -L "$_sif_dst" ]; then
    if ! rm -f "$_sif_dst"; then
      rm -rf "$_sif_tmp"
      _active_tmp=""
      return 1
    fi
  fi
  if ! mv -f "$_sif_tmp" "$_sif_dst"; then
    rm -rf "$_sif_tmp"
    _active_tmp=""
    return 1
  fi
  _active_tmp=""
  is_regular_nonempty "$_sif_dst" || return 1
  return 0
}

safe_install_dir() {
  _sid_src="$1"
  _sid_dst="$2"
  _sid_tmp="${_sid_dst}.tmp.$$"
  _active_tmp="$_sid_tmp"
  rm -rf "$_sid_tmp" || { _active_tmp=""; return 1; }
  if ! cp -Rp "$_sid_src" "$_sid_tmp"; then
    rm -rf "$_sid_tmp"
    _active_tmp=""
    return 1
  fi
  if ! rm -rf "$_sid_dst"; then
    rm -rf "$_sid_tmp"
    _active_tmp=""
    return 1
  fi
  if ! mv "$_sid_tmp" "$_sid_dst"; then
    rm -rf "$_sid_tmp"
    _active_tmp=""
    return 1
  fi
  _active_tmp=""
  [ -d "$_sid_dst/proc" ] && [ ! -L "$_sid_dst/proc" ] || return 1
  return 0
}

collect_simd_files() {
  if ! is_regular_nonempty "$PION_SRC/runtime/pion_simd.c"; then
    return 0
  fi
  {
    printf '%s\n' "lib/libpionrt_simd.a"
    printf '%s\n' "share/pion/runtime/pion_simd.c"
    for _csf_path in "$PION_SRC"/runtime/pion_simd_*.c; do
      is_regular_nonempty "$_csf_path" || continue
      _csf_base="${_csf_path##*/}"
      _csf_sfx="${_csf_base#pion_simd_}"
      _csf_sfx="${_csf_sfx%.c}"
      case "$_csf_sfx" in
        ''|*[!a-z0-9_]*) continue ;;
      esac
      printf 'share/pion/runtime/%s\n' "$_csf_base"
    done
  } | LC_ALL=C sort -u
}

write_simd_manifest() {
  _wsm_list="$1"
  _wsm_dst="$PREFIX/share/pion/runtime/.simd-files"
  _wsm_tmp="${_wsm_dst}.tmp.$$"
  mkdir -p "$PREFIX/share/pion/runtime" || return 1
  _active_tmp="$_wsm_tmp"
  rm -rf "$_wsm_tmp" || { _active_tmp=""; return 1; }
  if [ -n "$_wsm_list" ]; then
    printf '%s\n' "$_wsm_list" > "$_wsm_tmp" || { rm -rf "$_wsm_tmp"; _active_tmp=""; return 1; }
  else
    : > "$_wsm_tmp" || { rm -rf "$_wsm_tmp"; _active_tmp=""; return 1; }
  fi
  if [ -d "$_wsm_dst" ] && [ ! -L "$_wsm_dst" ]; then
    if ! rm -rf "$_wsm_dst"; then
      rm -rf "$_wsm_tmp"
      _active_tmp=""
      return 1
    fi
  elif [ -L "$_wsm_dst" ]; then
    if ! rm -f "$_wsm_dst"; then
      rm -rf "$_wsm_tmp"
      _active_tmp=""
      return 1
    fi
  fi
  if ! mv -f "$_wsm_tmp" "$_wsm_dst"; then
    rm -rf "$_wsm_tmp"
    _active_tmp=""
    return 1
  fi
  _active_tmp=""
  [ -f "$_wsm_dst" ] && [ ! -L "$_wsm_dst" ] || return 1
  return 0
}

for _rt_flag in $RT_PROBE_FLAGS; do
  if printf 'int x;\n' | "$CC" -Werror "$_rt_flag" -x c -c - -o /dev/null 2>/dev/null; then
    RT_FLAGS="$RT_FLAGS $_rt_flag"
  fi
done

prebuilt_get() {
  curl -fsSL --connect-timeout 10 --max-time 30 -o "$pb_dir/$1" "$pb_base/$1" && return 0
  [ -n "${PION_TOKEN:-}" ] || return 1
  printf 'header = "Authorization: Bearer %s"\n' "$PION_TOKEN" |
    curl -fsSL --connect-timeout 10 --max-time 30 -K - -o "$pb_dir/$1" "$pb_base/$1"
}

# Keep staging and its exit trap separate from the source build. A missing or
# incomplete release must never leave an executable cache hit behind.
try_prebuilt() (
  PINNED_SHA="$(git -C "$PION_SRC" rev-parse HEAD 2>/dev/null || true)"
  [ "${#PINNED_SHA}" -eq 40 ] || return 1
  case "$PINNED_SHA" in *[!0-9a-f]*) return 1 ;; esac
  pb_ext=tar.gz
  case "$UNAME_S:$UNAME_M" in
    Darwin:arm64) pb_plat=darwin-arm64 ;;
    Linux:x86_64|Linux:amd64) pb_plat=linux-x86_64 ;;
    Linux:aarch64|Linux:arm64) pb_plat=linux-arm64 ;;
    MINGW*:x86_64|MSYS*:x86_64) pb_plat=windows-x86_64; pb_ext=zip ;;
    *) return 1 ;;
  esac
  pb_repo="${PION_PREBUILT_REPO:-AFK-surf/pion}"
  case "$pb_repo" in
    /*|*/|*/*/*|*[!A-Za-z0-9._/-]*) return 1 ;;
    */*) ;;
    *) return 1 ;;
  esac
  pb_tag="ci-toolchains-$(printf '%s' "$PINNED_SHA" | cut -c1)"
  pb_asset="pion-$PINNED_SHA-$pb_plat.$pb_ext"
  pb_base="https://github.com/$pb_repo/releases/download/$pb_tag"
  pb_dir="$(mktemp -d)" || return 1
  trap 'rm -rf "$pb_dir" ${_active_tmp:+"$_active_tmp"}' EXIT
  # Overlap the two GitHub redirects. Reap both downloads before cleanup.
  prebuilt_get "$pb_asset" &
  pb_pid=$!
  pb_checksum_ok=1
  prebuilt_get "$pb_asset.sha256" || pb_checksum_ok=0
  wait "$pb_pid" || return 1
  [ "$pb_checksum_ok" = 1 ] || return 1
  pb_want="$(awk -v asset="$pb_asset" '
    { sub(/^\*/, "", $2); sub(/\r$/, "", $2) }
    $2 == asset && length($1) == 64 && $1 ~ /^[[:xdigit:]]+$/ { print tolower($1); exit }
  ' "$pb_dir/$pb_asset.sha256")" || return 1
  [ -n "$pb_want" ] || return 1
  if command -v sha256sum >/dev/null 2>&1; then
    pb_sum="$(sha256sum < "$pb_dir/$pb_asset")" || return 1
  else
    pb_sum="$(shasum -a 256 < "$pb_dir/$pb_asset")" || return 1
  fi
  [ "${pb_sum%% *}" = "$pb_want" ] || return 1

  if [ "$pb_ext" = zip ]; then
    if command -v unzip >/dev/null 2>&1; then
      unzip -q "$pb_dir/$pb_asset" -d "$pb_dir/unpacked" || return 1
    else
      pb_python="$(command -v python3 || command -v python)" || return 1
      "$pb_python" -m zipfile -e "$pb_dir/$pb_asset" "$pb_dir/unpacked" || return 1
    fi
    pb_root=""
    for pb_entry in "$pb_dir/unpacked"/* "$pb_dir/unpacked"/.[!.]* "$pb_dir/unpacked"/..?*; do
      [ -e "$pb_entry" ] || continue
      [ -z "$pb_root" ] && [ -d "$pb_entry" ] && [ ! -L "$pb_entry" ] || return 1
      pb_root="$pb_entry"
    done
    [ -n "$pb_root" ] || return 1
  else
    pb_stage="$pb_dir/stage"
    mkdir "$pb_stage" || return 1
    tar -xzf "$pb_dir/$pb_asset" -C "$pb_stage" --strip-components=1 || return 1
    pb_root="$pb_stage"
  fi

  set -- "bin/qbe$EXE" lib/libpionrt.a share/pion/pion_wasm_rt.mjs share/pion/pion_wasm_rt_web.mjs \
    share/pion/runtime/pion_rt.c share/pion/runtime/pion_rt.h share/pion/runtime/pion_prof.c share/pion/runtime/pion_prof.h
  for pb_extra in share/pion/runtime/pion_math.c share/pion/runtime/pion_budget_stub.c; do
    if [ -f "$PION_SRC/${pb_extra#share/pion/}" ] || [ -f "$pb_root/$pb_extra" ]; then
      set -- "$@" "$pb_extra"
    fi
  done
  for pb_simd in $SIMD_LIST; do
    set -- "$@" "$pb_simd"
  done
  if [ -z "$SIMD_LIST" ]; then
    if [ -f "$pb_root/lib/libpionrt_simd.a" ] || [ -f "$pb_root/share/pion/runtime/pion_simd.c" ]; then
      set -- "$@" lib/libpionrt_simd.a share/pion/runtime/pion_simd.c
      for pb_path in "$pb_root"/share/pion/runtime/pion_simd_*.c; do
        is_regular_nonempty "$pb_path" || continue
        pb_base="${pb_path##*/}"
        pb_sfx="${pb_base#pion_simd_}"
        pb_sfx="${pb_sfx%.c}"
        case "$pb_sfx" in
          ''|*[!a-z0-9_]*) continue ;;
        esac
        set -- "$@" "share/pion/runtime/$pb_base"
      done
    fi
  fi
  set -- "$@" "bin/pionc$EXE"
  for pb_file do
    is_regular_nonempty "$pb_root/$pb_file" || return 1
  done
  chmod +x "$pb_root/bin/pionc$EXE" "$pb_root/bin/qbe$EXE" || return 1
  "$pb_root/bin/pionc$EXE" --version >/dev/null 2>&1 || return 1
  mkdir -p "$PREFIX/bin" "$PREFIX/lib" "$PREFIX/share/pion/runtime" || return 1
  if [ -d "$pb_root/share/pion/std/proc" ] && [ ! -L "$pb_root/share/pion/std/proc" ]; then
    safe_install_dir "$pb_root/share/pion/std" "$PREFIX/share/pion/std" || return 1
  fi
  pb_fresh=0
  if ! is_regular_nonempty "$PREFIX/bin/pionc$EXE" || [ ! -x "$PREFIX/bin/pionc$EXE" ]; then
    pb_fresh=1
  fi
  pb_repaired=""
  for pb_file do
    pb_ok=0
    if is_regular_nonempty "$PREFIX/$pb_file"; then
      case "$pb_file" in
        "bin/pionc$EXE"|"bin/qbe$EXE") [ -x "$PREFIX/$pb_file" ] && pb_ok=1 ;;
        *) pb_ok=1 ;;
      esac
    fi
    if [ "$pb_ok" -eq 0 ]; then
      safe_install_file "$pb_root/$pb_file" "$PREFIX/$pb_file" || return 1
      pb_repaired="${pb_repaired:+$pb_repaired, }$pb_file"
    fi
  done
  write_simd_manifest "$SIMD_LIST" || return 1
  run_check_toolchain --prefix-ready || return 1
  if [ "$pb_fresh" -eq 1 ]; then
    echo "Installed prebuilt $pb_asset from $pb_tag"
  elif [ -n "$pb_repaired" ]; then
    echo "Installed prebuilt share/pion/std and missing files ($pb_repaired) from $pb_asset ($pb_tag)"
  else
    echo "Installed prebuilt share/pion/std from $pb_asset ($pb_tag)"
  fi
  "$PREFIX/bin/pionc$EXE" doctor --json || true
)

SIMD_LIST="$(collect_simd_files)"
need_simd_install=0
for _simd_rel in $SIMD_LIST; do
  if ! is_regular_nonempty "$PREFIX/$_simd_rel"; then
    need_simd_install=1
    break
  fi
done

base_ready=0
if run_check_toolchain --base-ready; then
  base_ready=1
fi

if [ "$base_ready" -eq 1 ] && [ "$need_simd_install" -eq 0 ]; then
  if ! run_check_toolchain --prefix-ready; then
    write_simd_manifest "$SIMD_LIST"
    run_check_toolchain --prefix-ready
  fi
  exit 0
fi

if [ "$base_ready" -eq 0 ] || [ "$need_simd_install" -eq 1 ]; then
  if [ "${PION_BUILD_FROM_SOURCE:-0}" != 1 ]; then
    if try_prebuilt; then
      exit 0
    fi
    echo "No usable prebuilt Pion toolchain for $UNAME_S/$UNAME_M, bootstrapping from source" >&2
  fi
  OUT_DIR="$PION_SRC/out"
  RT_DIR="$PION_SRC/runtime"
  mkdir -p "$OUT_DIR"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR" ${_active_tmp:+"$_active_tmp"} ${_pion_tc_cc_dir:+"$_pion_tc_cc_dir"}' EXIT

  # Only enter SIMD-only source repair when every base artifact is already healthy.
  if [ "$base_ready" -eq 1 ] && [ "$need_simd_install" -eq 1 ]; then
    if [ ! -f "$PION_SRC/scripts/build-runtime.sh" ]; then
      echo "FAIL: cannot repair SIMD artifacts without scripts/build-runtime.sh in $PION_SRC" >&2
      exit 1
    fi
    if ! CC="$CC" sh "$PION_SRC/scripts/build-runtime.sh" --out-dir "$TMP_DIR/rt" --simd >"$TMP_DIR/rt.log" 2>&1; then
      cat "$TMP_DIR/rt.log" >&2
      echo "FAIL: SIMD-only runtime build failed" >&2
      exit 1
    fi
    cat "$TMP_DIR/rt.log"
    [ -s "$TMP_DIR/rt/libpionrt_simd.a" ] || { echo "FAIL: build-runtime.sh did not produce libpionrt_simd.a" >&2; exit 1; }
    mkdir -p "$PREFIX/lib" "$PREFIX/share/pion/runtime"
    repair_copy() {
      _rc_src="$1"
      _rc_dst="$PREFIX/$2"
      if ! is_regular_nonempty "$_rc_dst"; then
        safe_install_file "$_rc_src" "$_rc_dst" || exit 1
      fi
    }
    repair_copy "$TMP_DIR/rt/libpionrt_simd.a" "lib/libpionrt_simd.a"
    for _simd_rel in $SIMD_LIST; do
      case "$_simd_rel" in
        lib/libpionrt_simd.a) continue ;;
        share/pion/runtime/*)
          _simd_src="${_simd_rel#share/pion/runtime/}"
          repair_copy "$RT_DIR/$_simd_src" "$_simd_rel"
          ;;
      esac
    done
    write_simd_manifest "$SIMD_LIST"
    run_check_toolchain --prefix-ready
    echo "Repaired missing SIMD runtime artifacts from source without overwriting bin/pionc"
    "$PREFIX/bin/pionc$EXE" doctor --json || true
    exit 0
  fi

  QBE="$OUT_DIR/qbe$EXE"
  RT_LIB="$OUT_DIR/libpionrt.a"
  RT_CLI_LIB="$OUT_DIR/libpionrt_cli.a"
  RT_SIMD_LIB="$OUT_DIR/libpionrt_simd.a"
  RELEASE_BIN="$OUT_DIR/pionc_release$EXE"

  # 1. Build QBE, libpionrt.a (+ libpionrt_cli.a), and decompress seed.ssa in parallel.
  # Delegate runtime compilation to pion's canonical `scripts/build-runtime.sh` when present
  # (pion >= b37d036617) so flags, stripping, deterministic `ar`, and the 64 KB gate never drift.
  CC="$CC" sh "$PION_SRC/scripts/build-qbe.sh" "$QBE" >"$TMP_DIR/qbe.log" 2>&1 &
  PID_QBE=$!
  if [ -f "$PION_SRC/scripts/build-runtime.sh" ]; then
    CC="$CC" sh "$PION_SRC/scripts/build-runtime.sh" --out-dir "$OUT_DIR" --cli >"$TMP_DIR/rt.log" 2>&1 &
    PID_RT=$!
    PID_CLI=""
  else
    (
      # shellcheck disable=SC2086
      "$CC" -std=c11 $RT_FLAGS -Wall -Wextra -Werror -DPION_RT_WITH_MATH -c "$RT_DIR/pion_rt.c" -o "$OUT_DIR/pion_rt.o"
      if [ -n "$STRIP_CMD" ]; then
        $STRIP_CMD "$OUT_DIR/pion_rt.o"
      fi
      rm -f "$RT_LIB"
      ZERO_AR_DATE=1 ar "$AR_FLAGS" "$RT_LIB" "$OUT_DIR/pion_rt.o"
      LIB_SIZE="$(wc -c < "$RT_LIB" | tr -d ' ')"
      if [ "$LIB_SIZE" -ge 65536 ]; then
        echo "FAIL: libpionrt.a (${LIB_SIZE} bytes) exceeds 65536-byte budget" >&2
        exit 1
      fi
    ) >"$TMP_DIR/rt.log" 2>&1 &
    PID_RT=$!
    # shellcheck disable=SC2086
    "$CC" -std=c11 $RT_FLAGS -Wall -Wextra -Werror -c "$RT_DIR/pion_cli.c" -o "$OUT_DIR/pion_cli.o" >"$TMP_DIR/cli.log" 2>&1 &
    PID_CLI=$!
  fi
  gzip -dc "$PION_SRC/bootstrap/pionc-seed.ssa.gz" > "$TMP_DIR/seed.ssa" 2>"$TMP_DIR/gzip.log" &
  PID_GZIP=$!

  RC_QBE=0; RC_RT=0; RC_CLI=0; RC_GZIP=0
  wait "$PID_QBE" || RC_QBE=$?
  wait "$PID_RT" || RC_RT=$?
  if [ -n "$PID_CLI" ]; then
    wait "$PID_CLI" || RC_CLI=$?
  fi
  wait "$PID_GZIP" || RC_GZIP=$?
  cat "$TMP_DIR/qbe.log" "$TMP_DIR/rt.log" "$TMP_DIR/gzip.log"
  if [ -f "$TMP_DIR/cli.log" ]; then
    cat "$TMP_DIR/cli.log"
  fi
  if [ "$RC_QBE" -ne 0 ] || [ "$RC_RT" -ne 0 ] || [ "$RC_CLI" -ne 0 ] || [ "$RC_GZIP" -ne 0 ]; then
    echo "FAIL: parallel QBE/runtime/seed build failed (qbe=$RC_QBE rt=$RC_RT cli=$RC_CLI gzip=$RC_GZIP)" >&2
    exit 1
  fi
  if [ -n "$PID_CLI" ]; then
    rm -f "$RT_CLI_LIB"
    ZERO_AR_DATE=1 ar "$AR_FLAGS" "$RT_CLI_LIB" "$OUT_DIR/pion_rt.o" "$OUT_DIR/pion_cli.o"
  fi

  # 2. Seed -> pionc_seed
  SEED_BIN="$TMP_DIR/pionc_seed$EXE"
  if [ "$SEED_OBJ" -eq 1 ]; then
    "$QBE" -t "$QBE_TARGET" --obj -o "$TMP_DIR/seed.o" "$TMP_DIR/seed.ssa"
  else
    "$QBE" -t "$QBE_TARGET" -o "$TMP_DIR/seed.s" "$TMP_DIR/seed.ssa"
    # shellcheck disable=SC2086
    "$CC" $AS_FLAGS -c "$TMP_DIR/seed.s" -o "$TMP_DIR/seed.o"
  fi
  # shellcheck disable=SC2086
  "$CC" "$TMP_DIR/seed.o" "$RT_CLI_LIB" $LINK_LIBS -o "$SEED_BIN"

  # 3. Either reuse exact fixed-point seed (--use-seed, verified by AFK-surf/pion CI
  #    Stage 2 == Stage 3 cross-host SSA parity) or run Stage 1 (dev) -> Stage 2 (--release)
  if [ "$USE_SEED" -eq 1 ]; then
    cp "$SEED_BIN" "$RELEASE_BIN"
  elif [ "$SEED_RELEASE" -eq 1 ]; then
    (
      cd "$PION_SRC"
      unset PION_TARGET PION_SRC PION_REGISTRY || true
      PION_QBE="$QBE" PION_RT_LIB="$RT_CLI_LIB" PION_CACHE_DIR="$TMP_DIR/cas_rel" "$SEED_BIN" build --release \
        -o "$RELEASE_BIN" compiler/src/core compiler/src/cli
    )
  else
    S1_BIN="$TMP_DIR/pionc_s1$EXE"
    (
      cd "$PION_SRC"
      export PION_QBE="$QBE"
      export PION_RT_LIB="$RT_CLI_LIB"
      unset PION_TARGET PION_SRC PION_REGISTRY || true
      if [ -n "$STAGE1_TARGET" ]; then
        PION_TARGET="$STAGE1_TARGET" PION_CACHE_DIR="$TMP_DIR/cas_s1" "$SEED_BIN" build \
          -o "$S1_BIN" compiler/src/core compiler/src/cli
      else
        PION_CACHE_DIR="$TMP_DIR/cas_s1" "$SEED_BIN" build \
          -o "$S1_BIN" compiler/src/core compiler/src/cli
      fi
      PION_CACHE_DIR="$TMP_DIR/cas_rel" "$S1_BIN" build --release \
        -o "$RELEASE_BIN" compiler/src/core compiler/src/cli
    )
  fi

  # 4. Install relocatable toolchain layout
  mkdir -p "$PREFIX/bin" "$PREFIX/lib" "$PREFIX/share/pion/runtime"
  safe_install_file "$RELEASE_BIN" "$PREFIX/bin/pionc$EXE"
  safe_install_file "$QBE" "$PREFIX/bin/qbe$EXE"
  chmod +x "$PREFIX/bin/pionc$EXE" "$PREFIX/bin/qbe$EXE"
  safe_install_file "$RT_LIB" "$PREFIX/lib/libpionrt.a"
  if [ -n "$SIMD_LIST" ]; then
    [ -s "$RT_SIMD_LIB" ] || { echo "FAIL: build-runtime.sh did not produce libpionrt_simd.a" >&2; exit 1; }
    safe_install_file "$RT_SIMD_LIB" "$PREFIX/lib/libpionrt_simd.a"
  fi
  safe_install_file "$RT_DIR/pion_wasm_rt.mjs" "$PREFIX/share/pion/pion_wasm_rt.mjs"
  safe_install_file "$RT_DIR/pion_wasm_rt_web.mjs" "$PREFIX/share/pion/pion_wasm_rt_web.mjs"
  safe_install_file "$RT_DIR/pion_rt.c" "$PREFIX/share/pion/runtime/pion_rt.c"
  [ ! -f "$RT_DIR/pion_math.c" ] || safe_install_file "$RT_DIR/pion_math.c" "$PREFIX/share/pion/runtime/pion_math.c"
  [ ! -f "$RT_DIR/pion_budget_stub.c" ] || safe_install_file "$RT_DIR/pion_budget_stub.c" "$PREFIX/share/pion/runtime/pion_budget_stub.c"
  for _simd_rel in $SIMD_LIST; do
    case "$_simd_rel" in
      lib/libpionrt_simd.a) continue ;;
      share/pion/runtime/*)
        _simd_src="${_simd_rel#share/pion/runtime/}"
        safe_install_file "$RT_DIR/$_simd_src" "$PREFIX/$_simd_rel"
        ;;
    esac
  done
  safe_install_file "$RT_DIR/pion_rt.h" "$PREFIX/share/pion/runtime/pion_rt.h"
  safe_install_file "$RT_DIR/pion_prof.c" "$PREFIX/share/pion/runtime/pion_prof.c"
  safe_install_file "$RT_DIR/pion_prof.h" "$PREFIX/share/pion/runtime/pion_prof.h"
  if [ -d "$PION_SRC/std/proc" ] && [ ! -L "$PION_SRC/std/proc" ]; then
    safe_install_dir "$PION_SRC/std" "$PREFIX/share/pion/std"
  fi
  write_simd_manifest "$SIMD_LIST"
  run_check_toolchain --prefix-ready
  # (what this build keys its CAS on, `cache_fp`, said in the log of the run that built it; never fatal)
  "$PREFIX/bin/pionc$EXE" doctor --json || true
fi


#!/bin/sh
# pion/app/TOOLCHAIN (the AFK-surf/pion commit every pure-Pion UI build's pionc is bootstrapped at) and
# pion/app/TOOLCHAIN_SEED (the commit whose seed may stand in for its stage-2 build when it is the same one): each one
# line holding a 40-hex lowercase commit and nothing else: the file 40 bytes, or 41 ending in one LF. What reads them
# goes through --read, so nothing but such a commit ever reaches a step's outputs or a shell line.
#   sh pion/app/scripts/check-toolchain.sh               both files
#   sh pion/app/scripts/check-toolchain.sh --read FILE     FILE's commit on stdout, or nothing and exit 1
#   sh pion/app/scripts/check-toolchain.sh --github-output [FILE [SEED_FILE]]
#                                                        write pion_sha and use_seed to $GITHUB_OUTPUT
#   sh pion/app/scripts/check-toolchain.sh --base-ready PREFIX [--exe EXE]
#                                                        exit 0 only when PREFIX holds healthy base artifacts
#                                                        (bin/pionc[EXE], bin/qbe[EXE], lib/libpionrt.a,
#                                                        share/pion/runtime/pion_rt.c, pion_rt.h, std/proc)
#   sh pion/app/scripts/check-toolchain.sh --prefix-ready PREFIX [--exe EXE]
#                                                        exit 0 only when PREFIX holds healthy base artifacts
#                                                        and required SIMD files (.simd-files or current default)
#   sh pion/app/scripts/check-toolchain.sh --self-test     the reader and prefix check refuse invalid inputs
set -eu
# (bytes, not characters: a locale that reads multibyte text counts a pin's length otherwise)
LC_ALL=C
export LC_ALL
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
DEFAULT_SIMD_FILES="lib/libpionrt_simd.a share/pion/runtime/pion_simd.c share/pion/runtime/pion_simd_bytes.c share/pion/runtime/pion_simd_crc32.c share/pion/runtime/pion_simd_crc32c.c share/pion/runtime/pion_simd_f32.c share/pion/runtime/pion_simd_strip.c"
is_regular_nonempty() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]
}
is_real_dir() {
  [ -d "$1" ] && [ ! -L "$1" ]
}
is_valid_simd_rel() {
  case "$1" in
    lib/libpionrt_simd.a|share/pion/runtime/pion_simd.c) return 0 ;;
    share/pion/runtime/pion_simd_*.c)
      ivs_sfx="${1#share/pion/runtime/pion_simd_}"
      ivs_sfx="${ivs_sfx%.c}"
      case "$ivs_sfx" in
        ''|*[!a-z0-9_]*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}
base_prefix_ready() {
  bpr_dir="$1"
  bpr_exe="$2"
  is_regular_nonempty "$bpr_dir/bin/pionc$bpr_exe" && [ -x "$bpr_dir/bin/pionc$bpr_exe" ] || return 1
  is_regular_nonempty "$bpr_dir/bin/qbe$bpr_exe" && [ -x "$bpr_dir/bin/qbe$bpr_exe" ] || return 1
  is_regular_nonempty "$bpr_dir/lib/libpionrt.a" || return 1
  is_regular_nonempty "$bpr_dir/share/pion/runtime/pion_rt.c" || return 1
  is_regular_nonempty "$bpr_dir/share/pion/runtime/pion_rt.h" || return 1
  is_real_dir "$bpr_dir/share/pion/std/proc" || return 1
  return 0
}
prefix_ready() {
  pr_dir="$1"
  pr_exe="$2"
  base_prefix_ready "$pr_dir" "$pr_exe" || return 1
  pr_manifest="$pr_dir/share/pion/runtime/.simd-files"
  if [ -e "$pr_manifest" ] || [ -L "$pr_manifest" ]; then
    [ -f "$pr_manifest" ] && [ ! -L "$pr_manifest" ] || return 1
    [ "$(tr -d '\000' < "$pr_manifest" | wc -c | tr -d ' ')" = "$(wc -c < "$pr_manifest" | tr -d ' ')" ] || return 1
    pr_count=0
    pr_has_lib=0
    pr_has_main=0
    pr_seen=" "
    while IFS= read -r pr_line || [ -n "$pr_line" ]; do
      is_valid_simd_rel "$pr_line" || return 1
      case "$pr_seen" in
        *" $pr_line "*) return 1 ;;
      esac
      pr_seen="$pr_seen$pr_line "
      is_regular_nonempty "$pr_dir/$pr_line" || return 1
      pr_count=$((pr_count + 1))
      case "$pr_line" in
        lib/libpionrt_simd.a) pr_has_lib=1 ;;
        share/pion/runtime/pion_simd.c) pr_has_main=1 ;;
      esac
    done < "$pr_manifest"
    if [ "$pr_count" -gt 0 ]; then
      [ "$pr_has_lib" -eq 1 ] && [ "$pr_has_main" -eq 1 ] || return 1
    fi
    return 0
  fi
  for pr_rel in $DEFAULT_SIMD_FILES; do
    is_regular_nonempty "$pr_dir/$pr_rel" || return 1
  done
  return 0
}
# (by its bytes: 40, or 41 whose last is LF, so a second line, a blank one after it, or a NUL, which $(cat) would
# drop, is refused; then the 40 bytes all lowercase hex)
read_pin() {
  [ -f "$1" ] || { echo "check-toolchain.sh: no $1" >&2; return 1; }
  n=$(wc -c < "$1" | tr -d ' ')
  ok=
  case "$n" in
    40) ok=1 ;;
    41) [ "$(tail -c 1 "$1" | od -An -tx1 | tr -d ' \n')" = 0a ] && ok=1 ;;
  esac
  if [ -n "$ok" ] && [ "$(head -c 40 "$1" | tr -d '0-9a-f' | wc -c | tr -d ' ')" = 0 ]; then
    v=$(head -c 40 "$1")
    if [ "${#v}" -eq 40 ]; then printf '%s\n' "$v"; return 0; fi
  fi
  echo "check-toolchain.sh: $1 is not one line of a 40-hex lowercase commit" >&2
  return 1
}
case "${1:-}" in
  --read)
    [ $# -eq 2 ] || { echo "usage: $0 --read FILE" >&2; exit 2; }
    read_pin "$2"
    exit 0
    ;;
  --github-output)
    [ $# -ge 1 ] && [ $# -le 3 ] || { echo "usage: $0 --github-output [FILE [SEED_FILE]]" >&2; exit 2; }
    [ -n "${GITHUB_OUTPUT:-}" ] || { echo "check-toolchain.sh: GITHUB_OUTPUT is not set" >&2; exit 1; }
    sha=$(read_pin "${2:-$ROOT/pion/app/TOOLCHAIN}")
    seed_sha=$(read_pin "${3:-$ROOT/pion/app/TOOLCHAIN_SEED}")
    test "${#sha}" -eq 40
    echo "pion_sha=$sha" >> "$GITHUB_OUTPUT"
    if [ "$sha" = "$seed_sha" ]; then
      echo "use_seed=true" >> "$GITHUB_OUTPUT"
    else
      echo "use_seed=false" >> "$GITHUB_OUTPUT"
    fi
    exit 0
    ;;
  --base-ready)
    [ $# -eq 2 ] || [ $# -eq 4 ] || { echo "usage: $0 --base-ready PREFIX [--exe EXE]" >&2; exit 2; }
    bpr_dir="$2"
    bpr_exe=""
    if [ $# -eq 4 ]; then
      [ "$3" = "--exe" ] || { echo "usage: $0 --base-ready PREFIX [--exe EXE]" >&2; exit 2; }
      bpr_exe="$4"
    fi
    base_prefix_ready "$bpr_dir" "$bpr_exe"
    exit $?
    ;;
  --prefix-ready)
    [ $# -eq 2 ] || [ $# -eq 4 ] || { echo "usage: $0 --prefix-ready PREFIX [--exe EXE]" >&2; exit 2; }
    pr_dir="$2"
    pr_exe=""
    if [ $# -eq 4 ]; then
      [ "$3" = "--exe" ] || { echo "usage: $0 --prefix-ready PREFIX [--exe EXE]" >&2; exit 2; }
      pr_exe="$4"
    fi
    prefix_ready "$pr_dir" "$pr_exe"
    exit $?
    ;;
  --self-test)
    t=$(mktemp -d)
    trap 'rm -rf "$t"' EXIT
    good=ce3bdf885bf5ac4f30e140ed823c07f091782021
    printf '%s\n' "$good" > "$t/good"
    [ "$(read_pin "$t/good")" = "$good" ] || { echo "check-toolchain.sh: a good pin was refused" >&2; exit 1; }
    printf '%s' "$good" > "$t/bare"
    [ "$(read_pin "$t/bare")" = "$good" ] || { echo "check-toolchain.sh: a good pin without its newline was refused" >&2; exit 1; }
    printf '%s\n%s\n' ce3bdf885bf5ac4f30e1 40e140ed823c07f09102 > "$t/split"
    printf '%s\n' 'ce3bdf885bf5ac4f30e140ed823c07f09$(id)xx' > "$t/meta"
    printf '%s\n%s\n' "$good" "$good" > "$t/twice"
    printf '%s\n' CE3BDF885BF5AC4F30E140ED823C07F091782021 > "$t/upper"
    printf ' %s\n' "$good" > "$t/space"
    printf '%s\n' "${good}0" > "$t/long"
    : > "$t/empty"
    printf '%s\n\n' "$good" > "$t/blank"
    printf '%s\r\n' "$good" > "$t/crlf"
    printf 'ce3bdf885bf5ac4f30e1\00040e140ed823c07f0910\n' > "$t/nul"
    printf 'ce3bdf885bf5ac4f30e140ed823c07f09178202\000\n' > "$t/nultail"
    for f in split meta twice upper space long empty blank crlf nul nultail missing; do
      if read_pin "$t/$f" > "$t/out" 2>/dev/null || [ -s "$t/out" ]; then
        echo "check-toolchain.sh: --read took $f" >&2
        exit 1
      fi
    done
    if env -u GITHUB_OUTPUT sh "$0" --github-output >/dev/null 2>&1; then
      echo "check-toolchain.sh: --github-output accepted unset GITHUB_OUTPUT" >&2
      exit 1
    fi
    : > "$t/gh_out"
    GITHUB_OUTPUT="$t/gh_out" sh "$0" --github-output
    want_sha=$(read_pin "$ROOT/pion/app/TOOLCHAIN")
    want_seed=$(read_pin "$ROOT/pion/app/TOOLCHAIN_SEED")
    want_use=false
    [ "$want_sha" = "$want_seed" ] && want_use=true
    printf 'pion_sha=%s\nuse_seed=%s\n' "$want_sha" "$want_use" > "$t/gh_want"
    cmp -s "$t/gh_out" "$t/gh_want" || { echo "check-toolchain.sh: --github-output mismatch" >&2; exit 1; }
    : > "$t/gh_arg"
    GITHUB_OUTPUT="$t/gh_arg" sh "$0" --github-output "$t/good" "$t/bare"
    printf 'pion_sha=%s\nuse_seed=true\n' "$good" > "$t/gh_arg_want"
    cmp -s "$t/gh_arg" "$t/gh_arg_want" || { echo "check-toolchain.sh: --github-output FILE SEED_FILE mismatch" >&2; exit 1; }
    if GITHUB_OUTPUT="$t/gh_bad" sh "$0" --github-output "$t/missing" "$t/good" >/dev/null 2>&1; then
      echo "check-toolchain.sh: --github-output accepted missing pin" >&2
      exit 1
    fi
    make_good_prefix() {
      rm -rf "$1"
      mkdir -p "$1/bin" "$1/lib" "$1/share/pion/runtime" "$1/share/pion/std/proc"
      for mgp_exec in bin/pionc bin/qbe; do
        printf '#!/bin/sh\n' > "$1/$mgp_exec$2"
        chmod +x "$1/$mgp_exec$2"
      done
      for mgp_base in lib/libpionrt.a share/pion/runtime/pion_rt.c share/pion/runtime/pion_rt.h; do
        printf 'x\n' > "$1/$mgp_base"
      done
      for mgp_rel in $DEFAULT_SIMD_FILES; do
        printf 'x\n' > "$1/$mgp_rel"
      done
    }
    make_good_prefix "$t/pfx_ok" ""
    sh "$0" --base-ready "$t/pfx_ok" || { echo "check-toolchain.sh: --base-ready refused good prefix" >&2; exit 1; }
    sh "$0" --prefix-ready "$t/pfx_ok" || { echo "check-toolchain.sh: --prefix-ready refused good prefix" >&2; exit 1; }
    make_good_prefix "$t/pfx_win" ".exe"
    sh "$0" --base-ready "$t/pfx_win" --exe .exe || { echo "check-toolchain.sh: --base-ready refused good Windows prefix" >&2; exit 1; }
    sh "$0" --prefix-ready "$t/pfx_win" --exe .exe || { echo "check-toolchain.sh: --prefix-ready refused good Windows prefix" >&2; exit 1; }
    rm -f "$t/pfx_win/bin/qbe.exe"
    if sh "$0" --base-ready "$t/pfx_win" --exe .exe >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_win" --exe .exe >/dev/null 2>&1; then
      echo "check-toolchain.sh: accepted missing qbe.exe" >&2
      exit 1
    fi
    make_good_prefix "$t/pfx_nosimd_base" ""
    for pr_rel in $DEFAULT_SIMD_FILES; do
      rm -f "$t/pfx_nosimd_base/$pr_rel"
    done
    sh "$0" --base-ready "$t/pfx_nosimd_base" || { echo "check-toolchain.sh: --base-ready rejected prefix missing only SIMD" >&2; exit 1; }
    if sh "$0" --prefix-ready "$t/pfx_nosimd_base" >/dev/null 2>&1; then
      echo "check-toolchain.sh: --prefix-ready accepted prefix missing SIMD without manifest" >&2
      exit 1
    fi
    printf 'real\n' > "$t/real_file"
    printf '#!/bin/sh\n' > "$t/real_exec"
    chmod +x "$t/real_exec"
    for pr_rel in $DEFAULT_SIMD_FILES; do
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_rel"
      if sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: --prefix-ready accepted missing $pr_rel" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      : > "$t/pfx_case/$pr_rel"
      if sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: --prefix-ready accepted empty $pr_rel" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_rel"
      ln -s "$t/real_file" "$t/pfx_case/$pr_rel"
      if sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: --prefix-ready accepted symlink $pr_rel" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_rel"
      mkdir "$t/pfx_case/$pr_rel"
      if sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: --prefix-ready accepted directory $pr_rel" >&2
        exit 1
      fi
    done
    for pr_exec in bin/pionc bin/qbe; do
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_exec"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted missing $pr_exec" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      chmod -x "$t/pfx_case/$pr_exec"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted non-executable $pr_exec" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      : > "$t/pfx_case/$pr_exec"
      chmod +x "$t/pfx_case/$pr_exec"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted empty $pr_exec" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_exec"
      ln -s "$t/real_exec" "$t/pfx_case/$pr_exec"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted symlink $pr_exec" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_exec"
      mkdir "$t/pfx_case/$pr_exec"
      chmod +x "$t/pfx_case/$pr_exec"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted directory $pr_exec" >&2
        exit 1
      fi
    done
    for pr_base in lib/libpionrt.a share/pion/runtime/pion_rt.c share/pion/runtime/pion_rt.h; do
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_base"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted missing $pr_base" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      : > "$t/pfx_case/$pr_base"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted empty $pr_base" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_base"
      ln -s "$t/real_file" "$t/pfx_case/$pr_base"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted symlink $pr_base" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_case" ""
      rm -f "$t/pfx_case/$pr_base"
      mkdir "$t/pfx_case/$pr_base"
      if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted directory $pr_base" >&2
        exit 1
      fi
    done
    make_good_prefix "$t/pfx_nostd" ""
    rm -rf "$t/pfx_nostd/share/pion/std"
    if sh "$0" --base-ready "$t/pfx_nostd" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_nostd" >/dev/null 2>&1; then
      echo "check-toolchain.sh: accepted missing std/proc" >&2
      exit 1
    fi
    make_good_prefix "$t/pfx_case" ""
    mkdir -p "$t/real_proc"
    rm -rf "$t/pfx_case/share/pion/std/proc"
    ln -s "$t/real_proc" "$t/pfx_case/share/pion/std/proc"
    if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
      echo "check-toolchain.sh: accepted symlink std/proc" >&2
      exit 1
    fi
    make_good_prefix "$t/pfx_case" ""
    rm -rf "$t/pfx_case/share/pion/std/proc"
    printf 'not a dir\n' > "$t/pfx_case/share/pion/std/proc"
    if sh "$0" --base-ready "$t/pfx_case" >/dev/null 2>&1 || sh "$0" --prefix-ready "$t/pfx_case" >/dev/null 2>&1; then
      echo "check-toolchain.sh: accepted file std/proc" >&2
      exit 1
    fi
    # Historical pin manifests: empty 0-SIMD pin and single-C pin.
    make_good_prefix "$t/pfx_hist0" ""
    for pr_rel in $DEFAULT_SIMD_FILES; do
      rm -f "$t/pfx_hist0/$pr_rel"
    done
    : > "$t/pfx_hist0/share/pion/runtime/.simd-files"
    sh "$0" --prefix-ready "$t/pfx_hist0" || { echo "check-toolchain.sh: --prefix-ready refused 0-SIMD manifest" >&2; exit 1; }
    make_good_prefix "$t/pfx_hist1" ""
    for pr_rel in $DEFAULT_SIMD_FILES; do
      case "$pr_rel" in
        lib/libpionrt_simd.a|share/pion/runtime/pion_simd.c) ;;
        *) rm -f "$t/pfx_hist1/$pr_rel" ;;
      esac
    done
    printf 'lib/libpionrt_simd.a\nshare/pion/runtime/pion_simd.c\n' > "$t/pfx_hist1/share/pion/runtime/.simd-files"
    sh "$0" --prefix-ready "$t/pfx_hist1" || { echo "check-toolchain.sh: --prefix-ready refused single-C SIMD manifest" >&2; exit 1; }
    # Invalid manifests must be refused.
    make_good_prefix "$t/pfx_m" ""
    printf 'lib/libpionrt_simd.a\nshare/pion/runtime/pion_simd.c\n' > "$t/real_manifest"
    ln -s "$t/real_manifest" "$t/pfx_m/share/pion/runtime/.simd-files"
    if sh "$0" --prefix-ready "$t/pfx_m" >/dev/null 2>&1; then
      echo "check-toolchain.sh: accepted symlink .simd-files" >&2
      exit 1
    fi
    make_good_prefix "$t/pfx_m" ""
    mkdir "$t/pfx_m/share/pion/runtime/.simd-files"
    if sh "$0" --prefix-ready "$t/pfx_m" >/dev/null 2>&1; then
      echo "check-toolchain.sh: accepted directory .simd-files" >&2
      exit 1
    fi
    for pr_bad_name in blank bad_path bad_test bad_empty_sfx bad_upper bad_bin dup crlf nul only_lib only_main missing_listed; do
      make_good_prefix "$t/pfx_m" ""
      pr_mf="$t/pfx_m/share/pion/runtime/.simd-files"
      case "$pr_bad_name" in
        blank) printf '\n' > "$pr_mf" ;;
        bad_path) printf 'share/pion/runtime/pion_simd_../x.c\n' > "$pr_mf" ;;
        bad_test) printf 'lib/libpionrt_simd.a\nshare/pion/runtime/pion_simd.c\nshare/pion/runtime/test_simd.c\n' > "$pr_mf" ;;
        bad_empty_sfx) printf 'lib/libpionrt_simd.a\nshare/pion/runtime/pion_simd.c\nshare/pion/runtime/pion_simd_.c\n' > "$pr_mf" ;;
        bad_upper) printf 'lib/libpionrt_simd.a\nshare/pion/runtime/pion_simd.c\nshare/pion/runtime/pion_simd_BAD.c\n' > "$pr_mf" ;;
        bad_bin) printf 'bin/pionc\n' > "$pr_mf" ;;
        dup) printf 'lib/libpionrt_simd.a\nshare/pion/runtime/pion_simd.c\nshare/pion/runtime/pion_simd.c\n' > "$pr_mf" ;;
        crlf) printf 'lib/libpionrt_simd.a\r\nshare/pion/runtime/pion_simd.c\r\n' > "$pr_mf" ;;
        nul) printf 'lib/libpionrt_simd.a\000\nshare/pion/runtime/pion_simd.c\n' > "$pr_mf" ;;
        only_lib) printf 'lib/libpionrt_simd.a\n' > "$pr_mf" ;;
        only_main) printf 'share/pion/runtime/pion_simd.c\n' > "$pr_mf" ;;
        missing_listed) printf 'lib/libpionrt_simd.a\nshare/pion/runtime/pion_simd.c\nshare/pion/runtime/pion_simd_extra.c\n' > "$pr_mf" ;;
      esac
      if sh "$0" --prefix-ready "$t/pfx_m" >/dev/null 2>&1; then
        echo "check-toolchain.sh: accepted invalid .simd-files ($pr_bad_name)" >&2
        exit 1
      fi
    done
    if sh "$0" --base-ready "$t/pfx_ok" --bad .exe >/dev/null 2>&1; then
      echo "check-toolchain.sh: --base-ready accepted unknown flag" >&2
      exit 1
    fi
    if sh "$0" --prefix-ready "$t/pfx_ok" --bad .exe >/dev/null 2>&1; then
      echo "check-toolchain.sh: --prefix-ready accepted unknown flag" >&2
      exit 1
    fi
    echo "check-toolchain.sh: self-test passed"
    exit 0
    ;;
  '') ;;
  *) echo "usage: $0 [--read FILE | --github-output [FILE [SEED_FILE]] | --base-ready PREFIX [--exe EXE] | --prefix-ready PREFIX [--exe EXE] | --self-test]" >&2; exit 2 ;;
esac
sha=$(read_pin "$ROOT/pion/app/TOOLCHAIN")
seed=$(read_pin "$ROOT/pion/app/TOOLCHAIN_SEED")
echo "check-toolchain.sh: pion $sha (seed $seed)"

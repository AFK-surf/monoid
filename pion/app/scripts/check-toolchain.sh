#!/bin/sh
# pion/app/TOOLCHAIN (the AFK-surf/pion commit every pure-Pion UI build's pionc is bootstrapped at) and
# pion/app/TOOLCHAIN_SEED (the commit whose seed may stand in for its stage-2 build when it is the same one): each one
# line holding a 40-hex lowercase commit and nothing else: the file 40 bytes, or 41 ending in one LF. What reads them
# goes through --read, so nothing but such a commit ever reaches a step's outputs or a shell line.
#   sh pion/app/scripts/check-toolchain.sh               both files
#   sh pion/app/scripts/check-toolchain.sh --read FILE     FILE's commit on stdout, or nothing and exit 1
#   sh pion/app/scripts/check-toolchain.sh --github-output [FILE [SEED_FILE]]
#                                                        write pion_sha and use_seed to $GITHUB_OUTPUT
#   sh pion/app/scripts/check-toolchain.sh --prefix-ready PREFIX [--exe EXE]
#                                                        exit 0 only when PREFIX holds a complete toolchain
#                                                        (non-symlink non-empty executable bin/pionc[EXE],
#                                                        share/pion/std/proc, libpionrt_simd.a, and pion_simd*.c)
#   sh pion/app/scripts/check-toolchain.sh --self-test     the reader and prefix check refuse invalid inputs
set -eu
# (bytes, not characters: a locale that reads multibyte text counts a pin's length otherwise)
LC_ALL=C
export LC_ALL
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
SIMD_FILES="lib/libpionrt_simd.a share/pion/runtime/pion_simd.c share/pion/runtime/pion_simd_strip.c share/pion/runtime/pion_simd_f32.c share/pion/runtime/pion_simd_bytes.c share/pion/runtime/pion_simd_crc32.c share/pion/runtime/pion_simd_crc32c.c"
is_regular_nonempty() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]
}
prefix_ready() {
  pr_dir="$1"
  pr_exe="$2"
  pr_bin="$pr_dir/bin/pionc$pr_exe"
  is_regular_nonempty "$pr_bin" && [ -x "$pr_bin" ] || return 1
  [ -d "$pr_dir/share/pion/std/proc" ] || return 1
  for pr_rel in $SIMD_FILES; do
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
      printf '#!/bin/sh\n' > "$1/bin/pionc$2"
      chmod +x "$1/bin/pionc$2"
      for pr_rel in $SIMD_FILES; do
        printf 'x\n' > "$1/$pr_rel"
      done
    }
    make_good_prefix "$t/pfx_ok" ""
    sh "$0" --prefix-ready "$t/pfx_ok" || { echo "check-toolchain.sh: --prefix-ready refused good prefix" >&2; exit 1; }
    make_good_prefix "$t/pfx_win" ".exe"
    sh "$0" --prefix-ready "$t/pfx_win" --exe .exe || { echo "check-toolchain.sh: --prefix-ready refused good Windows prefix" >&2; exit 1; }
    for pr_rel in $SIMD_FILES; do
      make_good_prefix "$t/pfx_miss" ""
      rm -f "$t/pfx_miss/$pr_rel"
      if sh "$0" --prefix-ready "$t/pfx_miss" >/dev/null 2>&1; then
        echo "check-toolchain.sh: --prefix-ready accepted missing $pr_rel" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_empty" ""
      : > "$t/pfx_empty/$pr_rel"
      if sh "$0" --prefix-ready "$t/pfx_empty" >/dev/null 2>&1; then
        echo "check-toolchain.sh: --prefix-ready accepted empty $pr_rel" >&2
        exit 1
      fi
      make_good_prefix "$t/pfx_sym" ""
      printf 'real\n' > "$t/real_simd"
      rm -f "$t/pfx_sym/$pr_rel"
      ln -s "$t/real_simd" "$t/pfx_sym/$pr_rel"
      if sh "$0" --prefix-ready "$t/pfx_sym" >/dev/null 2>&1; then
        echo "check-toolchain.sh: --prefix-ready accepted symlink $pr_rel" >&2
        exit 1
      fi
    done
    make_good_prefix "$t/pfx_nobin" ""
    chmod -x "$t/pfx_nobin/bin/pionc"
    if sh "$0" --prefix-ready "$t/pfx_nobin" >/dev/null 2>&1; then
      echo "check-toolchain.sh: --prefix-ready accepted non-executable pionc" >&2
      exit 1
    fi
    make_good_prefix "$t/pfx_emptybin" ""
    : > "$t/pfx_emptybin/bin/pionc"
    chmod +x "$t/pfx_emptybin/bin/pionc"
    if sh "$0" --prefix-ready "$t/pfx_emptybin" >/dev/null 2>&1; then
      echo "check-toolchain.sh: --prefix-ready accepted empty pionc" >&2
      exit 1
    fi
    make_good_prefix "$t/pfx_symbin" ""
    mv "$t/pfx_symbin/bin/pionc" "$t/real_pionc"
    ln -s "$t/real_pionc" "$t/pfx_symbin/bin/pionc"
    if sh "$0" --prefix-ready "$t/pfx_symbin" >/dev/null 2>&1; then
      echo "check-toolchain.sh: --prefix-ready accepted symlink pionc" >&2
      exit 1
    fi
    make_good_prefix "$t/pfx_nostd" ""
    rm -rf "$t/pfx_nostd/share/pion/std"
    if sh "$0" --prefix-ready "$t/pfx_nostd" >/dev/null 2>&1; then
      echo "check-toolchain.sh: --prefix-ready accepted missing std/proc" >&2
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
  *) echo "usage: $0 [--read FILE | --github-output [FILE [SEED_FILE]] | --prefix-ready PREFIX [--exe EXE] | --self-test]" >&2; exit 2 ;;
esac
sha=$(read_pin "$ROOT/pion/app/TOOLCHAIN")
seed=$(read_pin "$ROOT/pion/app/TOOLCHAIN_SEED")
echo "check-toolchain.sh: pion $sha (seed $seed)"

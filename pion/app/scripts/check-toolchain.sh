#!/bin/sh
# pion/app/TOOLCHAIN (the AFK-surf/pion commit every pure-Pion UI build's pionc is bootstrapped at) and
# pion/app/TOOLCHAIN_SEED (the commit whose seed may stand in for its stage-2 build when it is the same one): each one
# line holding a 40-hex lowercase commit and nothing else: the file 40 bytes, or 41 ending in one LF. What reads them
# goes through --read, so nothing but such a commit ever reaches a step's outputs or a shell line.
#   sh pion/app/scripts/check-toolchain.sh               both files
#   sh pion/app/scripts/check-toolchain.sh --read FILE     FILE's commit on stdout, or nothing and exit 1
#   sh pion/app/scripts/check-toolchain.sh --github-output [FILE [SEED_FILE]]
#                                                        write pion_sha and use_seed to $GITHUB_OUTPUT
#   sh pion/app/scripts/check-toolchain.sh --self-test     the reader refuses what is not one such line
set -eu
# (bytes, not characters: a locale that reads multibyte text counts a pin's length otherwise)
LC_ALL=C
export LC_ALL
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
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
    echo "check-toolchain.sh: self-test passed"
    exit 0
    ;;
  '') ;;
  *) echo "usage: $0 [--read FILE | --github-output [FILE [SEED_FILE]] | --self-test]" >&2; exit 2 ;;
esac
sha=$(read_pin "$ROOT/pion/app/TOOLCHAIN")
seed=$(read_pin "$ROOT/pion/app/TOOLCHAIN_SEED")
echo "check-toolchain.sh: pion $sha (seed $seed)"

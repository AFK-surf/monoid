#!/bin/sh
# pion/app/TOOLCHAIN (the AFK-surf/pion commit every pure-Pion UI build's pionc is bootstrapped at) and
# pion/app/TOOLCHAIN_SEED (the commit whose seed may stand in for its stage-2 build when it is the same one): each one
# line holding a 40-hex lowercase commit and nothing else (a trailing newline aside). What reads them goes through
# --read, so nothing but such a commit ever reaches a step's outputs or a shell line.
#   sh pion/app/scripts/check-toolchain.sh               both files, and while pion/tools/mbt2pion-monoid/manifest.toml
#                                                       is still there, its mbt2pion_commit and mbt2pion_seed_commit
#   sh pion/app/scripts/check-toolchain.sh --read FILE  FILE's commit on stdout, or nothing and exit 1
#   sh pion/app/scripts/check-toolchain.sh --self-test  the reader refuses what is not one such line
set -eu
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
# (one line: $(cat) drops only trailing newlines, so a newline left inside is a second line, refused as not hex)
read_pin() {
  [ -f "$1" ] || { echo "check-toolchain.sh: no $1" >&2; return 1; }
  v=$(cat "$1")
  case "$v" in
    *[!0-9a-f]* | '') ;;
    *) if [ "${#v}" -eq 40 ]; then printf '%s\n' "$v"; return 0; fi ;;
  esac
  echo "check-toolchain.sh: $1 is not one line of a 40-hex lowercase commit" >&2
  return 1
}
case "${1:-}" in
  --read)
    [ $# -eq 2 ] || { echo "usage: $0 --read FILE" >&2; exit 2; }
    read_pin "$2"
    exit 0
    ;;
  --self-test)
    t=$(mktemp -d)
    trap 'rm -rf "$t"' EXIT
    good=ce3bdf885bf5ac4f30e140ed823c07f091782021
    printf '%s\n' "$good" > "$t/good"
    [ "$(read_pin "$t/good")" = "$good" ] || { echo "check-toolchain.sh: a good pin was refused" >&2; exit 1; }
    printf '%s\n%s\n' ce3bdf885bf5ac4f30e1 40e140ed823c07f09102 > "$t/split"
    printf '%s\n' 'ce3bdf885bf5ac4f30e140ed823c07f09$(id)xx' > "$t/meta"
    printf '%s\n%s\n' "$good" "$good" > "$t/twice"
    printf '%s\n' CE3BDF885BF5AC4F30E140ED823C07F091782021 > "$t/upper"
    printf ' %s\n' "$good" > "$t/space"
    printf '%s\n' "${good}0" > "$t/long"
    : > "$t/empty"
    for f in split meta twice upper space long empty missing; do
      if read_pin "$t/$f" > "$t/out" 2>/dev/null || [ -s "$t/out" ]; then
        echo "check-toolchain.sh: --read took $f" >&2
        exit 1
      fi
    done
    echo "check-toolchain.sh: self-test passed"
    exit 0
    ;;
  '') ;;
  *) echo "usage: $0 [--read FILE | --self-test]" >&2; exit 2 ;;
esac
sha=$(read_pin "$ROOT/pion/app/TOOLCHAIN")
seed=$(read_pin "$ROOT/pion/app/TOOLCHAIN_SEED")
manifest="$ROOT/pion/tools/mbt2pion-monoid/manifest.toml"
if [ -f "$manifest" ]; then
  m_sha=$(sed -n 's/^mbt2pion_commit *= *"\([0-9a-f]\{40\}\)".*/\1/p' "$manifest" | head -n 1)
  m_seed=$(sed -n 's/^mbt2pion_seed_commit *= *"\([0-9a-f]\{40\}\)".*/\1/p' "$manifest" | head -n 1)
  if [ "$m_sha" != "$sha" ] || [ "$m_seed" != "$seed" ]; then
    echo "check-toolchain.sh: pion/app/TOOLCHAIN{,_SEED} ($sha, $seed) differ from manifest.toml's mbt2pion_commit and mbt2pion_seed_commit ($m_sha, $m_seed)" >&2
    exit 1
  fi
fi
echo "check-toolchain.sh: pion $sha (seed $seed)"

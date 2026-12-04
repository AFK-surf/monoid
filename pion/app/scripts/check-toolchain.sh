#!/bin/sh
# pion/app/TOOLCHAIN (the AFK-surf/pion commit every pure-Pion UI build's pionc is bootstrapped at) and
# pion/app/TOOLCHAIN_SEED (the commit whose seed may stand in for its stage-2 build when it is the same one): each one
# 40-hex commit alone. While pion/tools/mbt2pion-monoid/manifest.toml is still there, its mbt2pion_commit and
# mbt2pion_seed_commit must say the same (its generators stamp what they transpile with them).
#   sh pion/app/scripts/check-toolchain.sh
set -eu
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
read_pin() {
  v=$(tr -d '[:space:]' < "$ROOT/pion/app/$1")
  if ! printf '%s\n' "$v" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "check-toolchain.sh: pion/app/$1 is not one 40-hex commit: '$v'" >&2
    exit 1
  fi
  printf '%s' "$v"
}
sha=$(read_pin TOOLCHAIN)
seed=$(read_pin TOOLCHAIN_SEED)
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

#!/usr/bin/env bash
# Prepare Lean, Aeneas, Mathlib and the PionLean of the pinned compiler. No local proof is built here.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd)
pin=$scripts/../proofs/TOOLCHAIN
cache=${RULES_LEAN_CACHE:-"$scripts/../proofs/.deps"}
key=$(cat "$pin" "$scripts/prepare-lean.sh" "$scripts/lean_build.py" | sha256sum | cut -d' ' -f1)
if [[ ${1:-} == --key ]]; then echo "$key"; exit 0; fi
mkdir -p "$cache"
cd "$cache"
if [[ -d "$key" ]]; then
  "$key/bin/lean" --version
  exit 0
fi
work=$(mktemp -d "$PWD/.prepare.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
unset LEAN_PATH LEAN_SRC_PATH LEAN_SYSROOT LAKE_HOME

# Lean and the compiled upstream libraries, as Pion checks its own proofs with them.
curl -fsSL --retry 5 --retry-all-errors \
  https://github.com/AFK-surf/pion/releases/download/lean-seed-v2/lean-aeneas-seed-linux-x86_64.tar.zst -o seed.tar.zst
echo "51c6864dc0c77f8b399bf322d9029abb1fbe7f19f81a5c0504dce3637da9ba55  seed.tar.zst" | sha256sum --check
mkdir seed
tar --zstd -xf seed.tar.zst -C seed
rm seed.tar.zst
# PionLean gives the extracted code its meaning, so it has to come from the compiler's own commit.
git init -q pion
git -C pion remote add origin https://github.com/AFK-surf/pion.git
git -C pion fetch -q --depth=1 --filter=blob:none origin "$(cat "$pin")"
git -C pion checkout -q FETCH_HEAD -- lean
# The seed is for one Lean, one Aeneas and one Mathlib. Another set needs another seed.
(cd seed && grep ' lean/lean-toolchain$\| lean/lake-manifest.json$' inputs.sha256) > inputs.sha256
test "$(wc -l < inputs.sha256)" = 2
(cd pion && sha256sum --check ../inputs.sha256)

mkdir -p runtime/bin runtime/lib/lean runtime/upstream
lean=(seed/elan/toolchains/*)
test "${#lean[@]}" = 1
cp "${lean[0]}/bin/lean" runtime/bin/
cp -al "${lean[0]}/lib/lean/." runtime/lib/lean/
for dir in seed/aeneas/backends/lean seed/packages/* seed/packages/iris/Iris; do
  if [[ -d $dir/.lake/build/lib/lean ]]; then cp -al "$dir/.lake/build/lib/lean/." runtime/upstream/; fi
done
find runtime/lib/lean runtime/upstream -type f ! -name '*.olean' ! -name '*.olean.private' \
  ! -name '*.olean.server' ! -name '*.ir*' ! -name '*.so' -delete
export PATH="$PWD/runtime/bin:$PATH"
lean --version
(cd pion/lean && LEAN_PATH="$work/runtime/upstream" python3 -B "$scripts/lean_build.py" "$work/runtime/upstream" PionLean)
du -sh runtime
mv -T runtime "../$key"

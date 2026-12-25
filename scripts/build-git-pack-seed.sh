#!/usr/bin/env bash
# Build a portable union Git object-pack seed (.git-pack-seed/*.{pack,idx}) on push: main.
# Stores only immutable pack+idx pairs (zero config, refs, HEAD, index, promisor, or credentials).
set -euo pipefail

left=$(( JOB_END - $(date +%s) ))
if [ "$left" -lt 15 ]; then
  echo "Skipping git-pack-seed build (${left}s left, 15 s reserve required)"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

work="$RUNNER_TEMP/git-pack-seed-work"
out=".git-pack-seed"
cleanup() {
  if [ -e "$work" ]; then
    chmod -R u+w "$work" 2>/dev/null || true
    rm -rf "$work"
  fi
}
trap cleanup EXIT
cleanup
if [ -e "$out" ]; then
  chmod -R u+w "$out" 2>/dev/null || true
  rm -rf "$out"
fi
mkdir -p "$work" "$out"

[ -s .git/info/sparse-checkout ] || { echo "git-pack-seed: missing workspace sparse-checkout"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }
git -C "$work" init -q
git -C "$work" config gc.auto 0
git -C "$work" remote add origin "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git"

shopt -s nullglob
ws_packs=(.git/objects/pack/*.pack)
shopt -u nullglob
seeded=0
for p in "${ws_packs[@]}"; do
  idx="${p%.pack}.idx"
  [ -f "$p" ] && [ -f "$idx" ] || continue
  base="$(basename "$p")"
  cp "$p" "$work/.git/objects/pack/$base"
  cp "$idx" "$work/.git/objects/pack/${base%.pack}.idx"
  : > "$work/.git/objects/pack/${base%.pack}.promisor"
  seeded=$((seeded + 1))
done
[ "$seeded" -gt 0 ] || { echo "git-pack-seed: no workspace pack+idx pairs"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }

auth_b64="$(printf 'x-access-token:%s' "$INPUT_TOKEN" | base64 | tr -d '\n\r')"
GIT_CONFIG_COUNT=1 \
GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader" \
GIT_CONFIG_VALUE_0="Authorization: Basic $auth_b64" \
  git -C "$work" -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules --filter=blob:none --depth=1 origin "$GITHUB_SHA"
git -C "$work" config core.sparseCheckout true
{
  cat .git/info/sparse-checkout
  cat <<'SPARSE'
/.github/workflows/pion-station-main.yml
/bin/**
/client/i18n/**
/client/whitespace.ts
/cloud/pnpm-lock.yaml
/cloud/src/**
/pion/app/scripts/check-hygiene.sh
/pion/client-core/packages/sync/src/vault_safe_reason.pion
/station/**
SPARSE
} > "$work/.git/info/sparse-checkout"
GIT_CONFIG_COUNT=1 \
GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader" \
GIT_CONFIG_VALUE_0="Authorization: Basic $auth_b64" \
  git -C "$work" checkout --force --detach FETCH_HEAD

got_head="$(git -C "$work" rev-parse HEAD)"
[ "$got_head" = "$GITHUB_SHA" ] || { echo "git-pack-seed: HEAD $got_head != $GITHUB_SHA"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }
[ -n "$(git -C "$work" ls-files | head -n 1)" ] || { echo "git-pack-seed: empty index"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }

# Copy only immutable pack+idx pairs (zero config, refs, HEAD, index, promisor, or credentials).
shopt -s nullglob
out_packs=("$work/.git/objects/pack"/*.pack)
shopt -u nullglob
pairs=0
total_bytes=0
for p in "${out_packs[@]}"; do
  idx="${p%.pack}.idx"
  [ -f "$p" ] && [ -f "$idx" ] || continue
  base="$(basename "$p")"
  cp "$p" "$out/$base"
  cp "$idx" "$out/${base%.pack}.idx"
  ps="$(wc -c < "$out/$base")"
  is="$(wc -c < "$out/${base%.pack}.idx")"
  total_bytes=$((total_bytes + ps + is))
  pairs=$((pairs + 1))
done
max_bytes=83886080
if [ "$pairs" -lt 1 ] || [ "$total_bytes" -le 0 ] || [ "$total_bytes" -gt "$max_bytes" ]; then
  echo "git-pack-seed: invalid pack set (pairs=$pairs bytes=$total_bytes max=$max_bytes)"
  chmod -R u+w "$out" 2>/dev/null || true
  rm -rf "$out"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi
echo "git-pack-seed: built $pairs pack+idx pair(s), ${total_bytes} B for ${PACK_SEED_KEY} (${left}s left)"
echo "ok=true" >> "$GITHUB_OUTPUT"

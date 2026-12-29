#!/usr/bin/env bash
# Build a portable full HEAD-tree Git object-pack seed (.git-pack-seed/*.{pack,idx}) on main schedule.
# Stores only immutable pack+idx pairs (zero config, refs, HEAD, index, promisor, or credentials).
set -euo pipefail

left=$(( ${JOB_END:-$(( $(date +%s) + 280 ))} - $(date +%s) ))
if [ "$left" -lt 20 ]; then
  echo "Skipping full-pack-seed build (${left}s left, 20 s reserve required)"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

work="$RUNNER_TEMP/full-pack-seed-work"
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

git -C "$work" init -q
git -C "$work" config gc.auto 0
git -C "$work" remote add origin "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git"

auth_b64="$(printf 'x-access-token:%s' "$INPUT_TOKEN" | base64 | tr -d '\n\r')"
fetch_ok=0
for i in 1 2; do
  rc=0
  GIT_CONFIG_COUNT=1 \
  GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader" \
  GIT_CONFIG_VALUE_0="Authorization: Basic $auth_b64" \
    timeout -k 5 45 git -C "$work" -c protocol.version=2 -c fetch.unpackLimit=1 -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 \
      fetch -q --no-tags --prune --no-recurse-submodules --depth=1 origin "$GITHUB_SHA" || rc=$?
  if [ "$rc" -eq 0 ]; then
    fetch_ok=1
    break
  fi
  echo "full-pack-seed: fetch attempt $i of 2 failed (exit $rc)"
  [ "$i" -lt 2 ] && sleep 2
done
if [ "$fetch_ok" -ne 1 ]; then
  chmod -R u+w "$out" 2>/dev/null || true
  rm -rf "$out"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

got_sha="$(git -C "$work" rev-parse --verify FETCH_HEAD)"
[ "$got_sha" = "$GITHUB_SHA" ] || { echo "full-pack-seed: FETCH_HEAD $got_sha != $GITHUB_SHA"; rm -rf "$out"; echo "ok=false" >> "$GITHUB_OUTPUT"; exit 0; }

missing="$(GIT_NO_LAZY_FETCH=1 git -C "$work" rev-list --objects --missing=print --no-object-names "${GITHUB_SHA}^{tree}" | grep -c '^?' || true)"
if [ "$missing" -ne 0 ]; then
  echo "full-pack-seed: tree has $missing missing object(s); skipping save"
  rm -rf "$out"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

# Copy only immutable pack+idx pairs (zero config, refs, HEAD, index, promisor, or credentials).
shopt -s nullglob
out_packs=("$work/.git/objects/pack"/*.pack)
shopt -u nullglob
pairs=0
total_bytes=0
for p in "${out_packs[@]}"; do
  idx="${p%.pack}.idx"
  if [ ! -f "$p" ] || [ ! -f "$idx" ]; then
    continue
  fi
  base="$(basename "$p")"
  cp "$p" "$out/$base"
  cp "$idx" "$out/${base%.pack}.idx"
  ps="$(wc -c < "$out/$base")"
  is="$(wc -c < "$out/${base%.pack}.idx")"
  total_bytes=$((total_bytes + ps + is))
  pairs=$((pairs + 1))
done
max_bytes=125829120
if [ "$pairs" -lt 1 ] || [ "$total_bytes" -le 0 ] || [ "$total_bytes" -gt "$max_bytes" ]; then
  echo "full-pack-seed: invalid pack set (pairs=$pairs bytes=$total_bytes max=$max_bytes)"
  chmod -R u+w "$out" 2>/dev/null || true
  rm -rf "$out"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi
echo "full-pack-seed: built $pairs pack+idx pair(s), ${total_bytes} B for ${PACK_SEED_KEY} (${left}s left)"
echo "ok=true" >> "$GITHUB_OUTPUT"

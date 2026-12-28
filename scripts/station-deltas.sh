#!/usr/bin/env bash
# Downloads one beta-station shard's verified packages from handoffs, uploads content-addressed archives to R2 while
# an unprivileged worker generates deltas (without CLOUDFLARE_API_TOKEN), and uploads the generated delta files.
set -euo pipefail

mkdir -p "$RUNNER_TEMP/deltas" "$RUNNER_TEMP/release/beta"
deadline_end=$(( $(date +%s) + 230 ))
read -ra platforms <<< "${PLATFORMS:?missing PLATFORMS}"
restore() {
  STILLFAIL_HAND_EXPECT_SHA256="${2:?missing handoff digest}" bash scripts/with-timeout.sh "@$((deadline_end - 45))" sh scripts/release-put.sh --unhand "$RUNNER_TEMP/$1" "${3:?missing handoff}"
}
hands=()
if [[ " $PLATFORMS " == *" darwin-arm64 "* ]]; then
  restore mac "${MAC_DIGEST:-}" "${MAC_HAND:-}" &
  hands+=("$!")
fi
if [[ "$PLATFORMS" != darwin-arm64 ]]; then
  restore other "${OTHER_DIGEST:-}" "${OTHER_HAND:-}" &
  hands+=("$!")
fi
for pid in "${hands[@]}"; do wait "$pid"; done
declare -A hashes=(
  [darwin-arm64]="${STATION_MAC_SHA256:-}"
  [linux-x64]="${STATION_LINUX_X64_SHA256:-}"
  [linux-arm64]="${STATION_LINUX_ARM64_SHA256:-}"
  [win32-x64]="${STATION_WIN32_X64_SHA256:-}"
  [win32-arm64]="${STATION_WIN32_ARM64_SHA256:-}"
)
pids=()
extensions=()
for p in "${platforms[@]}"; do
  case "$p" in win32-*) ext=zip ;; *) ext=tar.gz ;; esac
  extensions+=("$ext")
  dir="$RUNNER_TEMP/other"
  if [[ "$p" == darwin-arm64 ]]; then dir="$RUNNER_TEMP/mac"; fi
  (
    STILLFAIL_UNSTAGE_MATCH="stillfail-station-$p.$ext" bash scripts/with-timeout.sh "@$((deadline_end - 45))" sh scripts/release-put.sh --unstage "$dir" &&
      mv "$dir/beta/stillfail-station-$p.$ext" "$RUNNER_TEMP/release/beta/"
  ) &
  pids+=("$!")
done
platform_args=()
archives=()
mkdir -p "$RUNNER_TEMP/archives/station/archive/beta"
for i in "${!pids[@]}"; do
  if wait "${pids[i]}"; then
    p=${platforms[i]}
    ext=${extensions[i]}
    pkg="$RUNNER_TEMP/release/beta/stillfail-station-$p.$ext"
    digest=$(sha256sum "$pkg")
    if [[ ${digest%% *} != "${hashes[$p]}" ]]; then
      echo "::warning::deltas-station: wrong archive hash for $p"
      continue
    fi
    key="station/archive/beta/${BUILD_NUMBER}-${hashes[$p]}-$p.$ext"
    ln "$pkg" "$RUNNER_TEMP/archives/$key" || cp "$pkg" "$RUNNER_TEMP/archives/$key"
    archives+=("$key")
    platform_args+=(--platform "$p" --expect-sha256 "$p=${hashes[$p]}")
  else
    echo "::warning::deltas-station: could not download ${platforms[i]}"
  fi
done
delta_budget=$(( deadline_end - $(date +%s) - 25 ))
if (( ${#platform_args[@]} == 0 || delta_budget < 10 )); then
  echo "::warning::deltas-station: no packages or too little time left"
  exit 0
fi
# Upload verified archives while the unprivileged worker makes the deltas.
bash scripts/with-timeout.sh "@$deadline_end" sh scripts/release-put.sh --files "$RUNNER_TEMP/archives" &
archive_put_pid=$!
delta_status=0
(unset CLOUDFLARE_API_TOKEN; bash scripts/with-timeout.sh "@$deadline_end" node scripts/release-deltas.ts "$RUNNER_TEMP/release" --into "$RUNNER_TEMP/deltas" --station-build "$BUILD_NUMBER" --channel beta --deadline "$delta_budget" "${platform_args[@]}") || delta_status=$?
# --files takes the files it put. Keep the worker's copies for a retry on failure.
if wait "$archive_put_pid"; then
  for key in "${archives[@]}"; do rm -f "$RUNNER_TEMP/deltas/$key"; done
fi
if (( delta_status )); then exit "$delta_status"; fi
bash scripts/with-timeout.sh "@$deadline_end" sh scripts/release-put.sh --files "$RUNNER_TEMP/deltas"

#!/usr/bin/env bash
# The Apple natives job's matrix (pipeline.yml natives-mac, main-natives-linux.yml publish-mac), from plan's
# runs-on JSON and the missing Apple parts: `mac_matrix=<json>` and `natives_mac_manifests=<names>` for GITHUB_OUTPUT.
#
# On GitHub's 4-core macos-26 each 200-crate Rust tree (shell-apple per target, mesh, rescue) gets a VM of its own,
# as natives-build does for Linux: two shell-apple targets cold on one VM, fighting over cargo's package lock, never
# met the job's 5 minutes (main 50116735034, 50117348032). The lighter parts share the `default` entry. A self-hosted
# runner (Mini1, warm target) keeps one entry with every part. Each entry's branch manifest is natives-mac for
# `default`, natives-mac-<slot> otherwise (.github/actions/natives matches natives-mac-*-<sha>).
#
# Usage: bash scripts/mac-natives-matrix.sh '<runs-on JSON>' [part:target ...]
set -euo pipefail

runner="${1:-}"
shift || true
parts=()
for p in "$@"; do
  for q in $p; do parts+=("$q"); done
done

entry() {
  jq -cn --arg slot "$1" --arg label "$2" --arg family "$3" --arg lockfile "$4" --arg cache_part "$5" --arg parts "$6" --arg target "${7:-}" \
    '{slot: $slot, label: $label, family: $family, lockfile: $lockfile, cache_part: $cache_part, parts: $parts, target: $target}'
}

entries=()
if [ "${#parts[@]}" -gt 0 ]; then
  if [ "$runner" != '"macos-26"' ]; then
    entries+=("$(entry default mac client client/Cargo.lock "" "${parts[*]}")")
  else
    rest=()
    for spec in "${parts[@]}"; do
      case "$spec" in
        shell-apple:darwin-arm64|shell-apple:ios-arm64|shell-apple:ios-sim-arm64)
          t=${spec#*:}
          entries+=("$(entry "shell-$t" "$t · shell" client client/Cargo.lock "shell-apple-$t" "$spec" "$t")") ;;
        mesh:darwin-arm64)
          entries+=("$(entry mesh-darwin-arm64 "darwin-arm64 · mesh" mesh station/native/mesh/Cargo.lock mesh-darwin-arm64 "$spec" darwin-arm64)") ;;
        rescue:darwin-arm64)
          entries+=("$(entry rescue-darwin-arm64 "darwin-arm64 · rescue" rescue station/native/rescue/Cargo.lock rescue-darwin-arm64 "$spec" darwin-arm64)") ;;
        *)
          rest+=("$spec") ;;
      esac
    done
    # (the light parts' crates are station/native's, not client's: their registry never stands in for the shells')
    if [ "${#rest[@]}" -gt 0 ]; then
      entries+=("$(entry default darwin-arm64 other 'station/native/*/Cargo.lock' "" "${rest[*]}")")
    fi
  fi
fi

matrix=$(printf '%s\n' "${entries[@]+"${entries[@]}"}" | jq -cs '{include: map(select(. != null))}')
manifests=$(printf '%s' "$matrix" | jq -r '[.include[] | if .slot == "default" then "natives-mac" else "natives-mac-\(.slot)" end] | join(" ")')
echo "mac_matrix=$matrix"
echo "natives_mac_manifests=$manifests"

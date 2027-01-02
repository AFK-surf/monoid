#!/usr/bin/env bash
# The latest stable pure-Pion station release (Linux x64), unpacked as it was released: what the upgrade tests start
# and hand over to the candidate Pion station (STILLFAIL_PREV_PION_RELEASE,
# pion/station-host/tests/e2e/cross-engine-harness.ts).
#   last-pion-release.sh DIR   unpack it into DIR (unless it is there) and print the release's directory
set -euo pipefail
dir=${1:?usage: last-pion-release.sh DIR}
manifest_url=${STILLFAIL_STABLE_MANIFEST_URL:-https://app.still.fail/releases/station.json}
tarball_url=${STILLFAIL_STABLE_TARBALL_URL:-https://app.still.fail/releases/stillfail-station-linux-x64.tar.gz}
retry_delay=${STILLFAIL_RELEASE_RETRY_DELAY_SECS:-2}
[[ "$retry_delay" =~ ^[0-9]+$ ]] || { echo "last-pion-release: invalid retry delay: $retry_delay" >&2; exit 1; }
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "last-pion-release: Linux x64 only" >&2; exit 1; }

valid_layout() {
  local root=$1
  [ -f "$root/station/stillfail-station-pion" ] && [ -x "$root/station/stillfail-station-pion" ] \
    && [ -f "$root/station/stillfail-runner" ] && [ -x "$root/station/stillfail-runner" ] \
    && [ -f "$root/station/stillfail-pion" ] && [ -x "$root/station/stillfail-pion" ] \
    && [ ! -e "$root/station/main.js" ] && [ ! -L "$root/station/main.js" ]
}

mkdir -p "$dir"
work=$(mktemp -d "$dir/.new.XXXXXX")
trap 'rm -rf "$work"' EXIT

at=""
version=""
sha256=""
for attempt in 1 2 3; do
  rm -rf "$work/station.json" "$work/release.json" "$work/a.tar.gz" "$work/out"
  curl -fsSL --connect-timeout 5 --max-time 25 --retry 2 --retry-all-errors "$manifest_url" -o "$work/station.json"
  release_b64=$(jq -er '.release | if type == "string" and length > 0 then . else error("missing release payload") end' "$work/station.json")
  printf '%s' "$release_b64" | base64 -d > "$work/release.json"
  sha256=$(jq -er '
    if (.version | type) != "string" or (.version | length) == 0 then error("empty release version")
    elif .node != "" then error("expected pure-Pion release with empty node field")
    elif (.builds["linux-x64"].sha256 | type) != "string" or ((.builds["linux-x64"].sha256 | test("^[0-9a-f]{64}\\z")) | not) then error("invalid linux-x64 sha256")
    else .builds["linux-x64"].sha256
    end
  ' "$work/release.json")
  version=$(jq -er '.version' "$work/release.json")
  [[ "$sha256" =~ ^[0-9a-f]{64}$ ]] || { echo "last-pion-release: invalid linux-x64 sha256 for $version" >&2; exit 1; }
  at=$dir/$sha256
  if [ -e "$at" ] || [ -L "$at" ]; then
    if valid_layout "$at/stillfail"; then
      echo "$at/stillfail"
      exit 0
    fi
    echo "last-pion-release: existing cache entry at $at is incomplete or invalid" >&2
    exit 1
  fi
  curl -fsSL --connect-timeout 5 --max-time 25 --retry 2 --retry-all-errors "$tarball_url" -o "$work/a.tar.gz"
  if echo "$sha256  $work/a.tar.gz" | sha256sum --check --quiet >&2; then
    break
  fi
  if [ "$attempt" -eq 3 ]; then
    echo "last-pion-release: sha256 mismatch for $version after 3 attempts ($sha256)" >&2
    exit 1
  fi
  echo "last-pion-release: sha256 mismatch for $version (attempt $attempt/3; release may have rotated); retrying" >&2
  [ "$retry_delay" -eq 0 ] || sleep "$retry_delay"
done

mkdir "$work/out"
tar -xzf "$work/a.tar.gz" -C "$work/out"
if ! valid_layout "$work/out/stillfail"; then
  echo "last-pion-release: unpacked release for $version failed layout check" >&2
  exit 1
fi
# Put in place whole by one rename (-T: never into a directory already there). Where another run put it first, its
# own stays: what is in place is never taken away, since a test may run from it.
if ! mv -T "$work/out" "$at" 2>/dev/null; then
  if ! valid_layout "$at/stillfail"; then
    echo "last-pion-release: concurrent cache entry at $at is incomplete or invalid" >&2
    exit 1
  fi
fi
echo "$at/stillfail"

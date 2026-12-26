#!/usr/bin/env bash
# The last station release that ran on Node (0.1.17960, Linux x64), unpacked as it was released: what the upgrade tests
# start and hand over to the Pion station (STILLFAIL_LAST_NODE_RELEASE, pion/station-host/tests/e2e/cross-engine-harness.ts).
# The stable channel's own archive is written over by each release, so a pre-release of this repository holds these bytes;
# the SHA-256 is the one the release's signed station.json said.
#   last-node-release.sh DIR   unpack it into DIR (unless it is there) and print the release's directory
set -euo pipefail
dir=${1:?usage: last-node-release.sh DIR}
sha256=1997ebf23294677c11b86bfaf2626770ff9ece5f8a3369e497363d620bff442e
url=https://github.com/AFK-surf/monoid/releases/download/station-node-0.1.17960-cache/stillfail-station-linux-x64-0.1.17960.tar.gz
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "last-node-release: Linux x64 only" >&2; exit 1; }
at=$dir/$sha256
if [ ! -d "$at" ]; then
  mkdir -p "$dir"
  work=$(mktemp -d "$dir/.new.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  curl -fsSL --connect-timeout 5 --max-time 60 --retry 3 --retry-all-errors "$url" -o "$work/a.tar.gz"
  echo "$sha256  $work/a.tar.gz" | sha256sum --check --quiet >&2
  mkdir "$work/out"
  tar -xzf "$work/a.tar.gz" -C "$work/out"
  [ -d "$work/out/stillfail" ]
  # Put in place whole by one rename (-T: never into a directory already there). Where another run put it first, its
  # own stays: what is in place is never taken away, since a test may run from it.
  mv -T "$work/out" "$at" 2>/dev/null || [ -d "$at/stillfail" ]
fi
echo "$at/stillfail"

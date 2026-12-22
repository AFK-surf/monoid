#!/bin/bash
# The Mac app's own station for real, by hand on a Mac (not in CI): station_host_mac_test.m built with the host's native
# file, run in a home of its own with RELEASE (a directory holding stillfail/, a station's release with a door) carried.
#   station_host_mac_test.sh RELEASE
set -euo pipefail
A=$(cd "$(dirname "$0")/.." && pwd)
release=$(cd "${1:?usage: station_host_mac_test.sh RELEASE}" && pwd)
t=$(mktemp -d "${TMPDIR:-/tmp}/sf-host.XXXXXX")
trap 'rm -rf "$t"' EXIT
clang -fobjc-arc -O1 -I"$A/native" -I"$A/packages/stillfail_host/native" "$A/native/station_host_mac_test.m" \
  "$A/packages/stillfail_host/native/stillfail_station_apple.m" -framework Cocoa -o "$t/host"
mkdir -p "$t/home" "$t/carried"
tar -cJf "$t/carried/station.tar.xz" -C "$release" stillfail
cp "$release/stillfail/BUILD" "$t/carried/station.build"
run() { env -i HOME="$t/home" CFFIXED_USER_HOME="$t/home" PATH=/usr/bin:/bin SHELL=/bin/zsh TMPDIR="${TMPDIR:-/tmp}" STILLFAIL_STATION_ID=monoid STILLFAIL_CARRIED_STATION="$t/carried" "$t/host"; }
run
data=$t/home/.monoid
pid=$(sed -n 's/.*"pid":[ ]*\([0-9][0-9]*\).*/\1/p' "$data/run/station.json")
[ "$pid" -gt 1 ]
for i in $(seq 1 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$pid" 2>/dev/null; then echo "the station outlived its app" >&2; kill "$pid"; exit 1; fi
[ ! -e "$data/run/app.json" ] || { echo "its door is still said" >&2; exit 1; }
echo "ended with the app after about ${i}00 ms"
run
tail -5 "$data/stillfail.log"

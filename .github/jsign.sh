#!/bin/sh
# Prints the path of jsign (ebourg/jsign, the release pinned below), fetched afresh into a directory of its own under
# $RUNNER_TEMP (or /tmp) and kept only once its sha256 matches the pinned one: .github/sign-station-win.sh signs the
# station's Windows PE parts (.exe, .dll, .node) with it on any platform (macos-26, ubuntu-24.04 or windows-2025) via
# Azure Artifact Signing (--storetype TRUSTEDSIGNING).
#   jsign.sh
set -eu
version=7.7
sha=61045bff112a523422fc0a8aa90b45c3606666608ad07b180809adc25dea4db1
name=jsign-$version.jar
sha256_of() { (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1; }
if [ -n "${STILLFAIL_JSIGN_JAR:-}" ]; then
  [ -f "$STILLFAIL_JSIGN_JAR" ] || { echo "jsign.sh: STILLFAIL_JSIGN_JAR does not exist: $STILLFAIL_JSIGN_JAR" >&2; exit 1; }
  got=$(sha256_of "$STILLFAIL_JSIGN_JAR")
  [ "$got" = "$sha" ] || { echo "jsign.sh: STILLFAIL_JSIGN_JAR is not the pinned $name (sha256 $got)" >&2; exit 1; }
  echo "$STILLFAIL_JSIGN_JAR"
  exit 0
fi
dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/jsign.XXXXXX")
trap 'rm -rf "$dir"' EXIT
jar="$dir/$name"
curl -fsSL --retry 3 --connect-timeout 15 --max-time 120 -o "$jar" "https://github.com/ebourg/jsign/releases/download/$version/$name"
got=$(sha256_of "$jar")
[ "$got" = "$sha" ] || { echo "jsign.sh: $name is not the pinned one (sha256 $got)" >&2; exit 1; }
trap - EXIT
echo "$jar"

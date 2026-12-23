#!/bin/sh
# The APK cache's directory, end to end with the program the scripts build (apptools.yml): a home whose cache is
# only where it was before (~/.cache/mbui-apk, until 2026-12-30) has it moved to ~/.cache/stillfail-apk and read there,
# nothing fetched; both there, the new one is read and the old one left; $APK_CACHE said, it alone.
#   sh pion/tools/apptools/test-apk-cache.sh
set -eu
apk=$(sh "$(dirname "$0")/../../app/scripts/platform/apk" path)
t=$(mktemp -d "${TMPDIR:-/tmp}/apk-cache-test.XXXXXX")
trap 'rm -rf "$t"' EXIT
f=org/example/x/1/x-1.jar
name=$(echo "$f" | tr / _)
printf 'kept' > "$t/kept"
sha=$(sha256sum "$t/kept" 2>/dev/null | cut -c1-64 || shasum -a 256 "$t/kept" | cut -c1-64)
fail() { echo "test-apk-cache: $*" >&2; exit 1; }
# (no repository reachable: a file not in the cache fails, never fetched)
run() { env -u APK_CACHE HOME="$1" https_proxy=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 "$apk" fetch "$f" "$sha"; }
old=.cache/mbui-apk
# the old one alone: moved over, read there
h=$t/a; mkdir -p "$h/$old/m2"; cp "$t/kept" "$h/$old/m2/$name"
got=$(run "$h") || fail "the old cache was not read"
[ "$got" = "$h/.cache/stillfail-apk/m2/$name" ] || fail "read at $got"
[ ! -e "$h/$old" ] || fail "the old cache was not moved"
# both: the new one read, the old one left
h=$t/b; mkdir -p "$h/$old/m2" "$h/.cache/stillfail-apk/m2"; cp "$t/kept" "$h/$old/m2/$name"; cp "$t/kept" "$h/.cache/stillfail-apk/m2/$name"
got=$(run "$h") || fail "the new cache was not read"
[ "$got" = "$h/.cache/stillfail-apk/m2/$name" ] || fail "read at $got"
[ -e "$h/$old/m2/$name" ] || fail "the old cache was taken though the new one was there"
# $APK_CACHE said: it alone, the old one at home left
h=$t/c; mkdir -p "$h/$old/m2" "$t/said/m2"; cp "$t/kept" "$h/$old/m2/$name"; cp "$t/kept" "$t/said/m2/$name"
got=$(APK_CACHE=$t/said HOME=$h "$apk" fetch "$f" "$sha") || fail "APK_CACHE was not read"
[ "$got" = "$t/said/m2/$name" ] || fail "read at $got"
[ -e "$h/$old/m2/$name" ] && [ ! -e "$h/.cache/stillfail-apk" ] || fail "the home's cache was touched though APK_CACHE was said"
echo "test-apk-cache: ok"

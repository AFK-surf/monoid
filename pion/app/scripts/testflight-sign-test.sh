#!/bin/bash
# Offline signing-contract regression: no real keys, codesign or security calls.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
. "$D/testflight-sign.sh"
case ${1:-test} in
  cleanup-*)
    T=$(mktemp -d); KEYCHAIN=$T/unused
    security() { :; }
    TESTFLIGHT_UPLOADED=no
    trap testflight_cleanup EXIT
    case "$1" in
      cleanup-success) TESTFLIGHT_UPLOADED=yes ;;
      cleanup-nounset) unset missing; printf '%s' "$missing" ;;
    esac
    exit 0
    ;;
esac
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
T="$ROOT/with spaces"; mkdir "$T"
APPDIR="$T/MBUI.app"; SHARE="$APPDIR/PlugIns/Share.appex"
KEYCHAIN="$T/signing.keychain-db"; IOS_SIGNING_SHA1=test-fingerprint
mkdir -p "$SHARE"
printf 'app' > "$APPDIR/mbui"
printf 'share' > "$SHARE/Share"
TESTFLIGHT_SYMBOLS_DIR="$ROOT/symbols"
app_binary="$APPDIR/mbui"
share_binary="$SHARE/Share"
activity_binary="$APPDIR/PlugIns/ChatActivity.appex/ChatActivity"
activity_uuid=01234567-ABCD-4321-DCBA-987654321ABC
app_uuid=12345678-ABCD-1234-ABCD-123456789ABC
share_uuid=87654321-DCBA-4321-DCBA-ABCDEF123456
otool() {
  [ "$1" = -l ] || exit 1
  case "$2" in
    "$app_binary") printf '    uuid %s\n' "$app_uuid" ;;
    "$share_binary") printf '    uuid %s\n' "$share_uuid" ;;
    "$activity_binary") printf '    uuid %s\n' "$activity_uuid" ;;
    *) exit 1 ;;
  esac
}
nm() {
  [ "$1" = -n ] || exit 1
  case "$2" in "$app_binary"|"$share_binary"|"$activity_binary") cat "$2" ;; *) exit 1 ;; esac
}
strip() {
  [ "$(gzip -dc "$TESTFLIGHT_SYMBOLS_DIR/${app_binary##*/}-$app_uuid.syms.gz")" = app ] || exit 1
  [ "$(gzip -dc "$TESTFLIGHT_SYMBOLS_DIR/Share-$share_uuid.syms.gz")" = share ] || exit 1
  [ "$#" = "$((4 + STILLFAIL_IOS_ACTIVITY))" ] && [ "$1" = -S ] && [ "$2" = -x ] || exit 1
  if [ "$STILLFAIL_IOS_ACTIVITY" = 1 ]; then
    [ "$(gzip -dc "$TESTFLIGHT_SYMBOLS_DIR/ChatActivity-$activity_uuid.syms.gz")" = activity ] || exit 1
    printf 'stripped' >> "$5"
  fi
  printf 'stripped' >> "$3"
  printf 'stripped' >> "$4"
}
codesign() {
  local arg last= ent= expected=
  for arg in "$@"; do last=$arg; done
  [ "$1" = --force ] || return 0
  case "$last" in
    "$SHARE") [ "$(cat "$last/Share")" = sharestripped ] || exit 1; expected="$T/share.entitlements" ;;
    "$ACTIVITY") [ "$(cat "$last/ChatActivity")" = activitystripped ] || exit 1; expected="$T/activity.entitlements" ;;
    "$APPDIR") [ "$(cat "$APPDIR/mbui")" = appstripped ] || exit 1; expected="$T/app.entitlements" ;;
    *) echo 'unexpected signing target' >&2; exit 1 ;;
  esac
  while [ "$#" -gt 0 ]; do
    if [ "$1" = --entitlements ]; then shift; ent=$1; fi
    shift
  done
  [ "$ent" = "$expected" ] || { echo 'wrong signing entitlements' >&2; exit 1; }
  printf '%s\n' "$last" >> "$ROOT/signed"
}
STILLFAIL_IOS_ACTIVITY=0
testflight_package "$APPDIR"
[ "$(cat "$APPDIR/mbui")" = app ]
[ "$(cat "$SHARE/Share")" = share ]
[ "$(unzip -p "$T/app.ipa" "Payload/MBUI.app/${app_binary##*/}")" = appstripped ]
printf '%s\n' "$T/Payload/MBUI.app/PlugIns/Share.appex" "$T/Payload/MBUI.app" > "$ROOT/expected"
cmp "$ROOT/expected" "$ROOT/signed"
[ ! -d "$T/Payload/MBUI.app/PlugIns/ChatActivity.appex" ]
STILLFAIL_IOS_ACTIVITY=1
T="$ROOT/with activity"; mkdir "$T"
: > "$ROOT/signed"
mkdir -p "${activity_binary%/*}"
printf 'activity' > "$activity_binary"
testflight_package "$APPDIR"
[ "$(cat "$activity_binary")" = activity ]
[ "$(unzip -p "$T/app.ipa" 'Payload/MBUI.app/PlugIns/ChatActivity.appex/ChatActivity')" = activitystripped ]
printf '%s\n' "$T/Payload/MBUI.app/PlugIns/Share.appex" "$T/Payload/MBUI.app/PlugIns/ChatActivity.appex" "$T/Payload/MBUI.app" > "$ROOT/expected"
cmp "$ROOT/expected" "$ROOT/signed"
for mode in cleanup-early cleanup-nounset; do
  if "$BASH" "$0" "$mode" >/dev/null 2>&1; then
    echo "unexpected successful exit: $mode" >&2; exit 1
  fi
done
"$BASH" "$0" cleanup-success
echo 'TestFlight signing and cleanup contracts: passed (offline only)'

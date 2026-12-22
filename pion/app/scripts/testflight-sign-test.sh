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
notify_binary="$APPDIR/PlugIns/Notify.appex/Notify"
activity_uuid=01234567-ABCD-4321-DCBA-987654321ABC
app_uuid=12345678-ABCD-1234-ABCD-123456789ABC
share_uuid=87654321-DCBA-4321-DCBA-ABCDEF123456
notify_uuid=0F1E2D3C-4B5A-4978-8695-A4B3C2D1E0F9
otool() {
  [ "$1" = -l ] || exit 1
  case "$2" in
    "$app_binary") printf '    uuid %s\n' "$app_uuid" ;;
    "$share_binary") printf '    uuid %s\n' "$share_uuid" ;;
    "$activity_binary") printf '    uuid %s\n' "$activity_uuid" ;;
    "$notify_binary") printf '    uuid %s\n' "$notify_uuid" ;;
    *) exit 1 ;;
  esac
}
nm() {
  [ "$1" = -n ] || exit 1
  case "$2" in "$app_binary"|"$share_binary"|"$activity_binary"|"$notify_binary") cat "$2" ;; *) exit 1 ;; esac
}
# (each binary's symbols were kept before it is stripped; the upload copies, which are the ones given, only)
strip() {
  [ "$(gzip -dc "$TESTFLIGHT_SYMBOLS_DIR/${app_binary##*/}-$app_uuid.syms.gz")" = app ] || exit 1
  [ "$(gzip -dc "$TESTFLIGHT_SYMBOLS_DIR/Share-$share_uuid.syms.gz")" = share ] || exit 1
  [ "$#" = "$((4 + STILLFAIL_IOS_ACTIVITY + STILLFAIL_IOS_NOTIFY))" ] && [ "$1" = -S ] && [ "$2" = -x ] || exit 1
  if [ "$STILLFAIL_IOS_ACTIVITY" = 1 ]; then
    [ "$(gzip -dc "$TESTFLIGHT_SYMBOLS_DIR/ChatActivity-$activity_uuid.syms.gz")" = activity ] || exit 1
  fi
  if [ "$STILLFAIL_IOS_NOTIFY" = 1 ]; then
    [ "$(gzip -dc "$TESTFLIGHT_SYMBOLS_DIR/Notify-$notify_uuid.syms.gz")" = notify ] || exit 1
  fi
  shift 2
  local binary
  for binary in "$@"; do printf 'stripped' >> "$binary"; done
}
codesign() {
  local arg last= ent= expected=
  for arg in "$@"; do last=$arg; done
  [ "$1" = --force ] || return 0
  case "$last" in
    "$SHARE") [ "$(cat "$last/Share")" = sharestripped ] || exit 1; expected="$T/share.entitlements" ;;
    "$ACTIVITY") [ "$(cat "$last/ChatActivity")" = activitystripped ] || exit 1; expected="$T/activity.entitlements" ;;
    "$NOTIFY") [ "$(cat "$last/Notify")" = notifystripped ] || exit 1; expected="$T/notify.entitlements" ;;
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
# (one package, signed in the order the extensions come in, then the app: Share, ChatActivity, Notify, the app)
round() {
  STILLFAIL_IOS_ACTIVITY=$1 STILLFAIL_IOS_NOTIFY=$2
  T="$ROOT/round $1 $2"; mkdir "$T"
  : > "$ROOT/signed"
  : > "$ROOT/expected"
  local P="$T/Payload/MBUI.app/PlugIns"
  # (an optional extension is in the app only where its switch is on, as the build makes it: none left from the round before)
  rm -rf "${activity_binary%/*}" "${notify_binary%/*}"
  if [ "$1" = 1 ]; then
    mkdir -p "${activity_binary%/*}"
    printf 'activity' > "$activity_binary"
  fi
  if [ "$2" = 1 ]; then
    mkdir -p "${notify_binary%/*}"
    printf 'notify' > "$notify_binary"
  fi
  testflight_package "$APPDIR"
  [ "$(cat "$app_binary")" = app ]
  [ "$(cat "$share_binary")" = share ]
  [ "$(unzip -l "$T/app.ipa" | grep -c '\.appex/$')" = "$((1 + $1 + $2))" ] || { echo "round $1 $2: unexpected extensions in the package" >&2; exit 1; }
  if [ "$1" = 0 ]; then
    if unzip -l "$T/app.ipa" | grep -q 'ChatActivity\.appex'; then echo "round $1 $2: a ChatActivity.appex in the package" >&2; exit 1; fi
  fi
  if [ "$2" = 0 ]; then
    if unzip -l "$T/app.ipa" | grep -q 'Notify\.appex'; then echo "round $1 $2: a Notify.appex in the package" >&2; exit 1; fi
  fi
  [ "$(unzip -p "$T/app.ipa" "Payload/MBUI.app/${app_binary##*/}")" = appstripped ]
  printf '%s\n' "$P/Share.appex" >> "$ROOT/expected"
  if [ "$1" = 1 ]; then
    [ "$(cat "$activity_binary")" = activity ]
    printf '%s\n' "$P/ChatActivity.appex" >> "$ROOT/expected"
    [ "$(unzip -p "$T/app.ipa" 'Payload/MBUI.app/PlugIns/ChatActivity.appex/ChatActivity')" = activitystripped ]
  fi
  if [ "$2" = 1 ]; then
    [ "$(cat "$notify_binary")" = notify ]
    printf '%s\n' "$P/Notify.appex" >> "$ROOT/expected"
    [ "$(unzip -p "$T/app.ipa" 'Payload/MBUI.app/PlugIns/Notify.appex/Notify')" = notifystripped ]
  fi
  printf '%s\n' "$T/Payload/MBUI.app" >> "$ROOT/expected"
  cmp "$ROOT/expected" "$ROOT/signed"
}
round 0 0
round 1 0
round 0 1
round 1 1
for mode in cleanup-early cleanup-nounset; do
  if "$BASH" "$0" "$mode" >/dev/null 2>&1; then
    echo "unexpected successful exit: $mode" >&2; exit 1
  fi
done
"$BASH" "$0" cleanup-success
echo 'TestFlight signing and cleanup contracts: passed (offline only)'

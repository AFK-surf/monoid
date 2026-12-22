#!/bin/bash
# Sourced signing lifecycle, compatible with macOS's Bash 3.2.
testflight_cleanup() {
  local status=$?
  security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  rm -rf "$T"
  # Bash 3.2 can report status 0 for nounset errors when an EXIT trap succeeds.
  # Only the explicit post-upload state permits a successful exit.
  [ "$status" -ne 0 ] || [ "${TESTFLIGHT_UPLOADED:-no}" = yes ] || status=1
  trap - EXIT
  exit "$status"
}

testflight_sign_bundles() {
  local bundle
  local bundles=("$SHARE")
  if [ "${STILLFAIL_IOS_ACTIVITY:-0}" = 1 ]; then bundles+=("$ACTIVITY"); fi
  if [ "${STILLFAIL_IOS_NOTIFY:-0}" = 1 ]; then bundles+=("$NOTIFY"); fi
  for bundle in "${bundles[@]}" "$APPDIR"; do
    set -- --force --sign "$IOS_SIGNING_SHA1" --keychain "$KEYCHAIN" --generate-entitlement-der
    case "$bundle" in
      "$SHARE") set -- "$@" --entitlements "$T/share.entitlements" ;;
      "$ACTIVITY") set -- "$@" --entitlements "$T/activity.entitlements" ;;
      "$NOTIFY") set -- "$@" --entitlements "$T/notify.entitlements" ;;
      "$APPDIR") set -- "$@" --entitlements "$T/app.entitlements" ;;
    esac
    codesign "$@" "$bundle"
    codesign --verify --strict "$bundle"
  done
  codesign --verify --deep --strict "$APPDIR"
}

testflight_save_symbols() {
  local binary=$1 uuid
  uuid=$(otool -l "$binary" | awk '$1 == "uuid" { print $2 }')
  [[ "$uuid" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]] || {
    echo "testflight: expected one Mach-O UUID for $binary" >&2
    return 1
  }
  nm -n "$binary" | gzip -c > "$TESTFLIGHT_SYMBOLS_DIR/${binary##*/}-$uuid.syms.gz"
}

testflight_package() {
  local APPDIR=$1
  if [ -n "${TESTFLIGHT_SYMBOLS_DIR:-}" ]; then
    mkdir -p "$TESTFLIGHT_SYMBOLS_DIR"
    testflight_save_symbols "$APPDIR/mbui"
    testflight_save_symbols "$APPDIR/PlugIns/Share.appex/Share"
    if [ "${STILLFAIL_IOS_ACTIVITY:-0}" = 1 ]; then
      testflight_save_symbols "$APPDIR/PlugIns/ChatActivity.appex/ChatActivity"
    fi
    if [ "${STILLFAIL_IOS_NOTIFY:-0}" = 1 ]; then
      testflight_save_symbols "$APPDIR/PlugIns/Notify.appex/Notify"
    fi
  fi
  APPDIR="$T/Payload/MBUI.app"
  local SHARE="$APPDIR/PlugIns/Share.appex"
  local ACTIVITY="$APPDIR/PlugIns/ChatActivity.appex"
  local NOTIFY="$APPDIR/PlugIns/Notify.appex"
  mkdir "$T/Payload"
  cp -R "$1" "$APPDIR"
  # Keep the build's symbols for diagnostics. Strip only the upload copies, preserving dynamic exports.
  local binaries=("$APPDIR/mbui" "$SHARE/Share")
  if [ "${STILLFAIL_IOS_ACTIVITY:-0}" = 1 ]; then binaries+=("$ACTIVITY/ChatActivity"); fi
  if [ "${STILLFAIL_IOS_NOTIFY:-0}" = 1 ]; then binaries+=("$NOTIFY/Notify"); fi
  strip -S -x "${binaries[@]}"
  testflight_sign_bundles
  (cd "$T" && zip -qry app.ipa Payload)
}

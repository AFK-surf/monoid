#!/bin/bash
# The Android app: mbui's scripts/android.sh (its commands: build | emu | run [script] | shot NAME | record NAME SECONDS
# [drive] | log | stop | delete) on this module's apps, packed by this module's Gradle project (android/: the still.fail
# mbui app, fail.still.mbui; the debug build fail.still.android.dev, still.fail dev), with the still.fail core in coredemo and stillfail
# (scripts/android-core.sh; listen-test, its own command). APP=stillfail by default; VARIANT=release the build of every push (still.fail mbui, fail.still.mbui);
# VARIANT=stable and beta still.fail's Android app's own (fail.still.android, fail.still.android.beta: android/apk.json);
# monoid and monoid-beta monoid's (build.monoid.android, .beta: the same app on monoid's cloud).
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
export APP=${APP:-stillfail}
export MBUI_ANDROID=$A/android
case "${VARIANT:-debug}" in
  release) export MBUI_APP_ID=${MBUI_APP_ID:-fail.still.mbui} ;;
  stable) export MBUI_APP_ID=${MBUI_APP_ID:-fail.still.android} ;;
  beta) export MBUI_APP_ID=${MBUI_APP_ID:-fail.still.android.beta} ;;
  monoid) export MBUI_APP_ID=${MBUI_APP_ID:-build.monoid.android} ;;
  monoid-beta) export MBUI_APP_ID=${MBUI_APP_ID:-build.monoid.android.beta} ;;
  *) export MBUI_APP_ID=${MBUI_APP_ID:-fail.still.android.dev} ;;
esac
case $APP in coredemo | stillfail) export MBUI_ANDROID_HOOK=$D/android-core.sh ;; esac
# STILLFAIL_UI=pion: the pure-Pion UI on invar's host instead of mbui's build (STILLFAIL_CORE=ts by default, using
# packages/stillfail_host_ts on the Hermes core; STILLFAIL_CORE=pion uses packages/stillfail_host + libstillfail_shell.so
# with zero Hermes): `build` is scripts/android-pion.sh's (out/pion-ui/android/app-$VARIANT.apk), the rest mbui's
# commands on that APK and invar's activity. mbui (the default): as it always was.
case ${STILLFAIL_UI:-mbui} in
  mbui) ;;
  pion)
    [ "$APP" = stillfail ] || { echo "android.sh: STILLFAIL_UI=pion builds APP=stillfail alone" >&2; exit 1; }
    [ "${ABI:-arm64-v8a}" = arm64-v8a ] || { echo "android.sh: STILLFAIL_UI=pion builds arm64-v8a alone" >&2; exit 1; }
    [ "${1:-build}" != build ] || exec bash "$D/android-pion.sh"
    export MBUI_ACTIVITY=dev.invar.MainActivity APK=${APK:-$A/out/pion-ui/android/app-${VARIANT:-debug}.apk} ;;
  *) echo "android.sh: STILLFAIL_UI is mbui or pion, not $STILLFAIL_UI" >&2; exit 1 ;;
esac
# (`log`: the core's own lines beside mbui's, src/host/android_core.c)
export MBUI_LOG_TAGS=${MBUI_LOG_TAGS:-StillFailCore:*}
exec bash "$MBUI_DIR/scripts/android.sh" "$@"

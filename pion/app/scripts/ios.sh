#!/bin/bash
# The iOS app: the pure-Pion UI on the pure-Pion core (pion/app/packages/stillfail_host, STILLFAIL_CORE=pion), linked by
# link-stillfail.sh with the core's Rust shell's .a alone (scripts/core.sh shell-apple: the simulator's
# aarch64-apple-ios-sim, a device's aarch64-apple-ios), packed as still.fail's (ios/Info.plist), with its share extension
# (ios/ios_share.m as PlugIns/Share.appex: what another app shares, kept for the app in the app group the two share,
# group.<its id>, InvarAppGroup in both Info.plists) and its notification service extension (ios/notify as
# PlugIns/Notify.appex, which reads the language the app puts in that group) and its asset catalog: no engine, no framework, no core.hbc, nothing
# of Hermes, held to that by check-zero-hermes.sh. Its files are where the Hermes core kept its (Application
# Support/<its id>/core: stillfail_host_apple.m), so an installed app's data, sign-in and keys stay put.
#   scripts/ios.sh [build]
#   scripts/ios.sh run     the simulator's app (built first when there is none) installed on a simulator of its own
#                          (STILLFAIL_IOS_DEVICE, default ios-stillfail-sf: made when missing, never another's), booted, and
#                          launched; ENV="K=V;K2=V2" its environment, its stderr out/ios/app.log; says "<id>: <pid>"
#   scripts/ios.sh log [N] that log's last N lines (40)    scripts/ios.sh stop   the app ended
# STILLFAIL_IOS_SDK      iphonesimulator (the default: the simulator's app in out/ios, ad hoc signed) or iphoneos: a device's,
#                   in out/ios-device, its Info.plist saying iPhoneOS, left unsigned (its packer signs it: testflight.sh)
# STILLFAIL_IOS_ID       its bundle id (default fail.still.mbui.debug); STILLFAIL_IOS_BUILD its CFBundleVersion (default the
#                   checkout's commits), STILLFAIL_IOS_VERSION its marketing version (default 0.1.<build>)
# STILLFAIL_IOS_PRODUCT  stillfail (the default) or monoid: one monoid identity for TestFlight and the App Store (its names,
#                   and the cloud and product its Info.plist's StillfailEnvironment says before the core starts)
# STILLFAIL_IOS_ACTIVITY=0 omits the widget and its menu when a release lacks the extension profile.
# STILLFAIL_IOS_NOTIFY=0 omits the notification service extension (ios/notify: a station's push said in the person's
#                   language) when a release lacks its profile; the push then shows the text the cloud sent.
# STILLFAIL_CORE    pion, the only core (anything else refused)
set -eE
trap 'echo "ios.sh: line $LINENO: \`$BASH_COMMAND\` failed ($?)" >&2' ERR
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
. "$D/ios-notify-gate.sh"
case ${1:-build} in build | run | log | stop) ;; *) echo "ios.sh: build, run, log or stop, not $1" >&2; exit 1 ;; esac
case ${STILLFAIL_UI:-pion} in pion) ;; *) echo "ios.sh: the UI is pion's alone, not $STILLFAIL_UI" >&2; exit 1 ;; esac
export STILLFAIL_CORE=${STILLFAIL_CORE:-pion}
case $STILLFAIL_CORE in pion) ;; *) echo "ios.sh: the core is pion's alone (STILLFAIL_CORE=pion), not $STILLFAIL_CORE" >&2; exit 1 ;; esac
cd "$A"
IOS_SDK=${STILLFAIL_IOS_SDK:-iphonesimulator}
case $IOS_SDK in
  iphonesimulator)
    OUT=out/ios MIN=-mios-simulator-version-min=17.0 PLAT=ios-sim CORE_TARGET=aarch64-apple-ios-sim ;;
  iphoneos)
    OUT=out/ios-device MIN=-miphoneos-version-min=17.0 PLAT=ios CORE_TARGET=aarch64-apple-ios ;;
  *) echo "ios.sh: STILLFAIL_IOS_SDK $IOS_SDK: iphonesimulator or iphoneos" >&2; exit 1 ;;
esac
APPDIR=$OUT/MBUI.app
BID=${STILLFAIL_IOS_ID:-fail.still.mbui.debug}
if [ -z "${STILLFAIL_IOS_BUILD:-}" ] && n=$(git -C "$A" rev-list --count HEAD 2>/dev/null); then STILLFAIL_IOS_BUILD=$n; fi
if [ "${1:-build}" != build ]; then
  [ $IOS_SDK = iphonesimulator ] || { echo "ios.sh: $1 is the simulator's (STILLFAIL_IOS_SDK=$IOS_SDK)" >&2; exit 1; }
  DEV_NAME=${STILLFAIL_IOS_DEVICE:-ios-stillfail-sf} LOG=$A/$OUT/app.log
  # the simulator's id when it exists, booted or not (nothing made)
  device_id() {
    xcrun simctl list devices -j | python3 -c "
import json,sys
for ds in json.load(sys.stdin)['devices'].values():
  for x in ds:
    if x['name']=='$DEV_NAME' and x.get('isAvailable'): print(x['udid']); sys.exit()"
  }
  # it booted, made first where missing: an iPhone Pro of the newest runtime that supports one (else its first iPhone)
  device() {
    local id rt_dt
    id=$(device_id)
    if [ -z "$id" ]; then
      rt_dt=$(xcrun simctl list runtimes -j | python3 -c "
import json,re,sys
for r in reversed([x for x in json.load(sys.stdin)['runtimes'] if x['platform']=='iOS' and x['isAvailable']]):
  s=r.get('supportedDeviceTypes',[])
  t=[x for x in s if re.fullmatch(r'iPhone \\d+ Pro',x['name'])] or [x for x in s if x.get('productFamily')=='iPhone']
  if t: print(r['identifier'],t[0]['identifier']); sys.exit()
sys.exit(1)") || { echo "ios.sh: no iOS runtime supports an iPhone" >&2; return 1; }
      id=$(xcrun simctl create "$DEV_NAME" "${rt_dt#* }" "${rt_dt% *}")
    fi
    xcrun simctl boot "$id" 2>/dev/null || true
    # (until it has booted: simctl's own wait, no time guessed)
    xcrun simctl bootstatus "$id" -b > /dev/null || { echo "ios.sh: $DEV_NAME did not boot" >&2; return 1; }
    echo "$id"
  }
  case $1 in
    log) tail -"${2:-40}" "$LOG"; exit ;;
    stop) ID=$(device_id); [ -z "$ID" ] || xcrun simctl terminate "$ID" "$BID" 2>/dev/null || true; exit 0 ;;
  esac
  [ -x "$A/$APPDIR/mbui" ] || bash "$D/ios.sh" build
  ID=$(device)
  xcrun simctl install "$ID" "$A/$APPDIR"
  mkdir -p "$(dirname "$LOG")"
  # the app's environment: SIMCTL_CHILD_<name> for each of ENV's
  IFS=';' read -ra kv <<< "${ENV:-}"
  for x in "${kv[@]}"; do [ -z "$x" ] || export "SIMCTL_CHILD_$x"; done
  : > "$LOG"; : > "$LOG.launch"
  # (`simctl launch` says "<id>: <pid>" once the app is up, then can sit on for minutes on a loaded Mac: its line
  # waited for, not its end)
  xcrun simctl launch --terminate-running-process --stdout="$LOG.stdout" --stderr="$LOG" "$ID" "$BID" > "$LOG.launch" 2>&1 &
  node "$D/waitfor.mjs" --deadline 120 --what "$BID launched" --log "$LOG.launch" --line "^$BID: [0-9]+|rror" > /dev/null || true
  grep -E "^$BID: [0-9]+" "$LOG.launch" || { cat "$LOG.launch" >&2; echo "ios.sh: $BID did not start" >&2; exit 1; }
  exit 0
fi
SDK=$(xcrun --sdk $IOS_SDK --show-sdk-path)
CC="$(xcrun --sdk $IOS_SDK -f clang) -arch arm64 $MIN -isysroot $SDK"
# the asset catalog: the icon (scripts/mac-icon.swift, still.fail's black face and, for a dark Home Screen, its white
# one; made once for each version of its script) and the launch screen's ground (Paper: the page's paper, light and
# dark, as Android's windowBackground is, so opening does not flash white or black)
ASSETS=$A/out/ios-assets-$(cat "$D/mac-icon.swift" "$D/ios.sh" | shasum -a 256 | cut -c1-12)/Assets.xcassets
if [ ! -f "$ASSETS/AppIcon.appiconset/icon.png" ]; then
  mkdir -p "$ASSETS/AppIcon.appiconset" "$ASSETS/Paper.colorset"
  echo '{"info":{"author":"xcode","version":1}}' > "$ASSETS/Contents.json"
  echo '{"images":[{"filename":"icon.png","idiom":"universal","platform":"ios","size":"1024x1024"},{"appearances":[{"appearance":"luminosity","value":"dark"}],"filename":"icon-dark.png","idiom":"universal","platform":"ios","size":"1024x1024"}],"info":{"author":"xcode","version":1}}' \
    > "$ASSETS/AppIcon.appiconset/Contents.json"
  paper() { echo "{\"color\":{\"color-space\":\"srgb\",\"components\":{\"red\":\"0x$1\",\"green\":\"0x$2\",\"blue\":\"0x$3\",\"alpha\":\"1.000\"}},\"idiom\":\"universal\"$4}"; }
  echo "{\"colors\":[$(paper F5 F3 EF),$(paper 1B 1C 1F ',"appearances":[{"appearance":"luminosity","value":"dark"}]')],\"info\":{\"author\":\"xcode\",\"version\":1}}" \
    > "$ASSETS/Paper.colorset/Contents.json"
  swift "$D/mac-icon.swift" --ios "$ASSETS/AppIcon.appiconset/icon.png" > /dev/null
  swift "$D/mac-icon.swift" --ios stable-dark "$ASSETS/AppIcon.appiconset/icon-dark.png" > /dev/null
fi
T0=$(python3 -c 'import time;print(time.time())')
rm -rf "$APPDIR" && mkdir -p "$APPDIR/PlugIns"
# Match link-stillfail.sh so build-stillfail.sh shares its deployment target and CAS keys.
export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-17.0}"
# what the app is signed with: the app group it shares with its share extension; the simulator reads it from the
# binary itself (its __TEXT,__entitlements, as Xcode puts them there), a device from the signature
ENT=$OUT/app.entitlements SECT=
plutil -create xml1 "$ENT"
/usr/libexec/PlistBuddy -c "Add :com.apple.security.application-groups array" \
  -c "Add :com.apple.security.application-groups:0 string group.$BID" "$ENT"
[ "$IOS_SDK" != iphonesimulator ] || SECT="-Wl,-sectcreate,__TEXT,__entitlements,$ENT"
cp ios/Info.plist "$APPDIR/Info.plist"
plutil -replace CFBundleIdentifier -string "$BID" "$APPDIR/Info.plist"
# the host's display link asks for up to 120 frames a second: an iPhone with ProMotion lets an app have more than 60
# only where its Info.plist says so
plutil -replace CADisableMinimumFrameDurationOnPhone -bool YES "$APPDIR/Info.plist"
if [ -n "${STILLFAIL_IOS_BUILD:-}" ]; then
  plutil -replace CFBundleVersion -string "$STILLFAIL_IOS_BUILD" "$APPDIR/Info.plist"
  plutil -replace CFBundleShortVersionString -string "${STILLFAIL_IOS_VERSION:-0.1.$STILLFAIL_IOS_BUILD}" "$APPDIR/Info.plist"
fi
plutil -replace InvarAppGroup -string "group.$BID" "$APPDIR/Info.plist"
APP_BUILD_VER=$(/usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$APPDIR/Info.plist")
APP_SHORT_VER=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APPDIR/Info.plist")

# Track background task PIDs so failure or interruption stops only jobs started here.
LOGDIR=$(mktemp -d "${TMPDIR:-/tmp}/ios-build.XXXXXX")
BG_PIDS=()
BG_NAMES=()
BG_LOGS=()
BG_ECHO=()
stop_job_tree() {
  local pid=$1 child
  [ -n "$pid" ] && [ "$pid" -gt 0 ] || return 0
  if command -v pgrep >/dev/null 2>&1; then
    for child in $(pgrep -P "$pid" 2>/dev/null || true); do
      [ -n "$child" ] && [ "$child" -gt 0 ] && stop_job_tree "$child"
    done
  fi
  kill "$pid" 2>/dev/null || true
}

cleanup_bg() {
  local rc=$? pid
  trap - EXIT ERR INT TERM
  set +e
  if [ "${#BG_PIDS[@]}" -gt 0 ]; then
    for pid in "${BG_PIDS[@]}"; do
      stop_job_tree "$pid"
    done
    for pid in "${BG_PIDS[@]}"; do
      if [ -n "$pid" ] && [ "$pid" -gt 0 ]; then
        wait "$pid" 2>/dev/null || true
      fi
    done
  fi
  [ -z "${LOGDIR:-}" ] || rm -rf "$LOGDIR"
  exit "$rc"
}
trap cleanup_bg EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

spawn_job() {
  local name=$1 log=$2 echo_ok=$3
  shift 3
  "$@" > "$log" 2>&1 &
  BG_PIDS+=("$!")
  BG_NAMES+=("$name")
  BG_LOGS+=("$log")
  BG_ECHO+=("$echo_ok")
}

wait_job_idx() {
  local idx=$1 pid name log echo_ok rc=0
  pid=${BG_PIDS[$idx]}
  name=${BG_NAMES[$idx]}
  log=${BG_LOGS[$idx]}
  echo_ok=${BG_ECHO[$idx]}
  [ -n "$pid" ] || return 0
  wait "$pid" || rc=$?
  BG_PIDS[$idx]=""
  if [ "$rc" -ne 0 ]; then
    echo "ios.sh: $name failed ($rc):" >&2
    [ ! -f "$log" ] || cat "$log" >&2
    return "$rc"
  fi
  if [ "$echo_ok" = 1 ] && [ -s "$log" ]; then
    cat "$log"
  fi
  return 0
}

build_share_appex() {
  mkdir -p "$EXT"
  $CC -fobjc-arc -O2 -fapplication-extension -Wl,-e,_NSExtensionMain -Wl,-application_extension $SECT \
    ios/ios_share.m ios/share_said.m -o "$EXT/Share" -framework Foundation -framework UIKit -framework UniformTypeIdentifiers -framework ImageIO
  cp ios/Share-Info.plist "$EXT/Info.plist"
  plutil -replace CFBundleIdentifier -string "$BID.share" "$EXT/Info.plist"
  plutil -replace CFBundleVersion -string "$APP_BUILD_VER" "$EXT/Info.plist"
  plutil -replace CFBundleShortVersionString -string "$APP_SHORT_VER" "$EXT/Info.plist"
  plutil -replace InvarAppGroup -string "group.$BID" "$EXT/Info.plist"
}

build_notify_appex() {
  mkdir -p "$NOTIFY"
  $CC -fobjc-arc -O2 -fapplication-extension -Wl,-e,_NSExtensionMain -Wl,-application_extension $SECT -Inative \
    ios/notify/ios_notify.m ios/notify/notify_said.m -o "$NOTIFY/Notify" -framework Foundation -framework UserNotifications
  # (what it is linked to is held to what it may refer to, and it carries no test seam)
  if nm -u "$NOTIFY/Notify" | grep -Eq "$NOTIFY_FORBIDDEN"; then
    echo "ios.sh: the notification extension refers to $(nm -u "$NOTIFY/Notify" | grep -E "$NOTIFY_FORBIDDEN" | head -3 | tr '\n' ' ')" >&2
    return 1
  fi
  if nm -gU "$NOTIFY/Notify" | grep -q 'sf_notify_[a-z_]*_hook'; then
    echo "ios.sh: the notification extension carries test seams" >&2
    return 1
  fi
  cp ios/Notify-Info.plist "$NOTIFY/Info.plist"
  plutil -replace CFBundleIdentifier -string "$BID.notify" "$NOTIFY/Info.plist"
  plutil -replace CFBundleVersion -string "$APP_BUILD_VER" "$NOTIFY/Info.plist"
  plutil -replace CFBundleShortVersionString -string "$APP_SHORT_VER" "$NOTIFY/Info.plist"
  plutil -replace InvarAppGroup -string "group.$BID" "$NOTIFY/Info.plist"
}

# the shell (and what it needs of the system: scripts/core.sh shell's native-static-libs for iOS)
SYSTEM=(-framework AuthenticationServices -framework Security -framework LocalAuthentication -framework SystemConfiguration
  -framework Network -framework CoreFoundation -framework MetricKit -liconv -Wl,-dead_strip)
. "$D/ios-activity.sh"
activity_swiftc_init
activity_host_link_args

EXT=$APPDIR/PlugIns/Share.appex
NOTIFY=$APPDIR/PlugIns/Notify.appex
ACTIVITY=$APPDIR/PlugIns/ChatActivity.appex
UI_WORK=out/pion-ui/$PLAT
if [ -n "${STILLFAIL_UI_LIB:-}" ]; then
  UI_LIB="$STILLFAIL_UI_LIB"
  UI_LIB_EXTERNAL=1
else
  UI_LIB="$A/$UI_WORK/libstillfail_$(echo "$PLAT" | tr - _).a"
  UI_LIB_EXTERNAL=0
fi

# Overlap independent work (Rust shell check, Swift host/widget, asset catalog, extensions) with pionc staticlib.
PREREQ_IDXS=()
spawn_job core "$OUT.core.log" 1 bash "$D/core.sh" shell-apple "$CORE_TARGET"
PREREQ_IDXS+=("$((${#BG_PIDS[@]} - 1))")
spawn_job activity_host "$LOGDIR/activity_host.log" 1 activity_host_compile
PREREQ_IDXS+=("$((${#BG_PIDS[@]} - 1))")
if [ "$UI_LIB_EXTERNAL" = 0 ]; then
  spawn_job ui_lib "$LOGDIR/ui_lib.log" 1 env STILLFAIL_CORE=pion STILLFAIL_STATICLIB=1 sh "$D/build-stillfail.sh" "$PLAT" "$UI_LIB"
  PREREQ_IDXS+=("$((${#BG_PIDS[@]} - 1))")
fi
case "$PLAT" in
  ios) GVT_TARGET=ios-arm64 ;;
  ios-sim) GVT_TARGET=ios-sim-arm64 ;;
esac
GVT_DIR="${STILLFAIL_GHOSTTY_VT_DIR:-}"
if [ -z "$GVT_DIR" ]; then
  fetch_gvt_dir() {
    (cd "$SF_SRC" && node scripts/native.ts path ghostty-vt "$GVT_TARGET") > "$LOGDIR/gvt.path"
  }
  spawn_job ghostty_vt "$LOGDIR/gvt.log" 1 fetch_gvt_dir
  PREREQ_IDXS+=("$((${#BG_PIDS[@]} - 1))")
fi
LINK_RT_LIB="${PION_RT_LIB:-}"
if [ -z "$LINK_RT_LIB" ]; then
  LINK_RT_LIB="$LOGDIR/pion_rt.o"
  spawn_job pion_rt "$LOGDIR/pion_rt_job.log" 1 env STILLFAIL_UI_WORK="$LOGDIR/rt-work" sh "$D/link-stillfail.sh" --compile-rt "$PLAT" "$LINK_RT_LIB"
  PREREQ_IDXS+=("$((${#BG_PIDS[@]} - 1))")
fi
spawn_job actool "$OUT/actool.log" 0 xcrun actool --compile "$APPDIR" --platform "$IOS_SDK" --minimum-deployment-target 17.0 \
  --target-device iphone --target-device ipad --app-icon AppIcon --output-partial-info-plist "$OUT/assets-info.plist" \
  --errors --warnings "$ASSETS"
# the share extension: its own small program (NSExtensionMain its entry), its Info.plist the app's id and version, the
# app group both name; both signed with that group
spawn_job share "$LOGDIR/share.log" 1 build_share_appex
# the notification service extension: ObjC and Foundation alone (no core, no SQLite), its words the bundle's
if [ "${STILLFAIL_IOS_NOTIFY:-1}" = 1 ]; then
  spawn_job notify "$LOGDIR/notify.log" 1 build_notify_appex
fi
if [ "${STILLFAIL_IOS_ACTIVITY:-1}" = 1 ]; then
  spawn_job activity_bundle "$LOGDIR/activity_bundle.log" 1 activity_bundle_compile
fi

for idx in "${PREREQ_IDXS[@]}"; do
  wait_job_idx "$idx" || exit "$?"
done

if [ -z "$GVT_DIR" ]; then
  GVT_DIR=$(tr -d '\r\n' < "$LOGDIR/gvt.path")
  [ -n "$GVT_DIR" ] || { echo "ios.sh: no libghostty-vt path for $GVT_TARGET" >&2; exit 1; }
fi
shell_libs=$(bash "$D/core.sh" shell-libs "$CORE_TARGET")
# shellcheck disable=SC2086 # the shell's link line, a word each; SECT the entitlements', none or one
STILLFAIL_CORE=pion STILLFAIL_UI_WORK="$UI_WORK" STILLFAIL_UI_LIB="$UI_LIB" \
  STILLFAIL_GHOSTTY_VT_DIR="$GVT_DIR" PION_RT_LIB="$LINK_RT_LIB" \
  sh "$D/link-stillfail.sh" "$PLAT" "$APPDIR/mbui" \
  "out/core/$CORE_TARGET/libstillfail_shell.a" $shell_libs "${SYSTEM[@]}" $SECT

i=0
while [ "$i" -lt "${#BG_PIDS[@]}" ]; do
  wait_job_idx "$i" || exit "$?"
  i=$((i + 1))
done

/usr/libexec/PlistBuddy -c "Merge $OUT/assets-info.plist" "$APPDIR/Info.plist" > /dev/null
. "$D/ios-bundle.sh"
app_bundle
# nothing of Hermes in the bundle, its program (and its extension's) loading and naming none
PROGRAMS=("$APPDIR/mbui" "$EXT/Share")
[ ! -d "$NOTIFY" ] || PROGRAMS+=("$NOTIFY/Notify")
if [ "${STILLFAIL_IOS_ACTIVITY:-1}" = 1 ]; then
  IOS_ACTIVITY_DEFER_METADATA=1 activity_bundle_pack
  PROGRAMS+=("$ACTIVITY/ChatActivity")
fi
if [ "$IOS_SDK" = iphoneos ]; then
  META=("$APPDIR/Info.plist" "$EXT/Info.plist")
  [ ! -d "$NOTIFY" ] || META+=("$NOTIFY/Info.plist")
  [ ! -d "$ACTIVITY" ] || META+=("$ACTIVITY/Info.plist")
  bash "$D/platform/ios-metadata.sh" "${META[@]}"
fi
sh "$D/check-zero-hermes.sh" ios "$APPDIR" "${PROGRAMS[@]}"
# its extension signed first, then the app (ad hoc: the simulator asks no more; a device's: the packer's)
if [ "$IOS_SDK" = iphonesimulator ]; then
  codesign -s - --force --entitlements "$ENT" "$EXT" >/dev/null 2>&1
  [ ! -d "$NOTIFY" ] || codesign -s - --force --entitlements "$ENT" "$NOTIFY" >/dev/null 2>&1
  codesign -s - --force --entitlements "$ENT" "$APPDIR" >/dev/null 2>&1
fi
T1=$(python3 -c 'import time;print(time.time())')
echo "built $A/$APPDIR ($BID) in $(python3 -c "print(round($T1-$T0,2))") s; binary $(stat -f %z $APPDIR/mbui) bytes"

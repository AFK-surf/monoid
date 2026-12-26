#!/bin/bash
# The real bundle hook and its environment reader: the Pion core's app carries no core.hbc and no framework.
# No iOS SDK or network.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
. "$D/ios-notify-gate.sh"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/MBUI.app/PlugIns/Share.appex" "$T/MBUI.app/PlugIns/Notify.appex"
cp "$D/../ios/Info.plist" "$T/MBUI.app/Info.plist"
cp "$D/../ios/Share-Info.plist" "$T/MBUI.app/PlugIns/Share.appex/Info.plist"
cp "$D/../ios/Notify-Info.plist" "$T/MBUI.app/PlugIns/Notify.appex/Info.plist"
(
  cd "$T"
  . "$D/ios-bundle.sh"
  APPDIR=$T/MBUI.app STILLFAIL_IOS_PRODUCT=monoid app_bundle
)
# (nothing of Hermes: no bytecode, no framework)
[ ! -e "$T/MBUI.app/core.hbc" ]
[ ! -e "$T/MBUI.app/Frameworks/hermes.framework" ]
for p in "$T/MBUI.app/Info.plist" "$T/MBUI.app/PlugIns/Share.appex/Info.plist" "$T/MBUI.app/PlugIns/Notify.appex/Info.plist"; do
  [ "$(plutil -extract CFBundleName raw -o - "$p")" = monoid ]
  [ "$(plutil -extract CFBundleDisplayName raw -o - "$p")" = monoid ]
done
# (the notification extension: its own process, so its own product and cloud; its words, one file a language, the app's)
NP=$T/MBUI.app/PlugIns/Notify.appex/Info.plist
[ "$(plutil -extract StillfailEnvironment.STILLFAIL_APP_CLOUD raw -o - "$NP")" = https://app.monoid.build ]
[ "$(plutil -extract StillfailEnvironment.STILLFAIL_PRODUCT raw -o - "$NP")" = monoid ]
[ "$(plutil -extract NSExtension.NSExtensionPointIdentifier raw -o - "$NP")" = com.apple.usernotifications.service ]
[ "$(plutil -extract NSExtension.NSExtensionPrincipalClass raw -o - "$NP")" = SFNotifyService ]
[ "$(plutil -extract CFBundleExecutable raw -o - "$NP")" = Notify ]
if plutil -extract StillfailEnvironment raw -o - "$T/MBUI.app/PlugIns/Share.appex/Info.plist" >/dev/null 2>&1; then exit 1; fi
for lang in en zh zh-TW ja ko; do
  cmp "$T/MBUI.app/PlugIns/Notify.appex/words/$lang.json" "$D/../ios/notify/words/$lang.json"
done
# (the share extension's words: its own, in every language, the app's name put in as it runs)
if plutil -extract InvarShareTaken raw -o - "$T/MBUI.app/PlugIns/Share.appex/Info.plist" >/dev/null 2>&1; then exit 1; fi
[ -n "$(plutil -extract NSLocalNetworkUsageDescription raw -o - "$T/MBUI.app/Info.plist")" ]
[ "$(plutil -extract NSBonjourServices.0 raw -o - "$T/MBUI.app/Info.plist")" = _stillfail._udp ]
for lang in en zh-Hans zh-Hant ja ko; do
  strings="$T/MBUI.app/$lang.lproj/InfoPlist.strings"
  [ -f "$strings" ]
  plutil -lint -s "$strings"
  for key in NSPhotoLibraryAddUsageDescription NSPhotoLibraryUsageDescription NSCameraUsageDescription NSMicrophoneUsageDescription NSSpeechRecognitionUsageDescription NSFaceIDUsageDescription NSLocalNetworkUsageDescription; do
    [ -n "$(plutil -extract "$key" raw -o - "$strings")" ]
  done
  share="$T/MBUI.app/PlugIns/Share.appex/$lang.lproj/Share.strings"
  plutil -lint -s "$share"
  for key in extTaking extTaken extPartial extFailed extDone; do
    [ -n "$(plutil -extract "$key" raw -o - "$share")" ]
  done
  plutil -extract extPartial raw -o - "$share" | grep -q '{names}'
done
clang -fobjc-arc -framework Foundation -framework UniformTypeIdentifiers "$D/ios-product-test.m" "$D/../ios/share_said.m" -o "$T/product-test"
"$T/product-test" "$T/MBUI.app/Info.plist"

# (the notification service extension: its words are the catalog's in five files, its rule is the web's. The words are
# held to client/i18n/push-notice-vectors.json and to what web/src/push-notice.ts says of a fixed-seed corpus, with ASan
# and UBSan on, and its handing over a push once under ThreadSanitizer; and it links no core and no SQLite, being given none)
N="$D/../ios/notify"
for lang in en zh zh-TW ja ko; do
  [ -s "$N/words/$lang.json" ]
done
node "$D/ios-notify-corpus.mjs" --seed 14114 --n 2000 > "$T/notify-corpus.json"
# (-DSF_NOTIFY_TEST gives the extension its test seams: the shipped one has none, checked below)
clang -fobjc-arc -Wall -Wextra -Werror -fsanitize=address,undefined -DSF_NOTIFY_TEST -I"$D/../native" -framework Foundation -framework UserNotifications \
  "$D/ios-notify-test.m" "$N/notify_said.m" "$N/ios_notify.m" -o "$T/notify-test"
"$T/notify-test" "$D/../../../client/i18n/push-notice-vectors.json" "$N/words" "$T/notify-corpus.json"
# (a push is handed over once, whichever of the receipt and the time running out comes first, with no data race)
clang -fobjc-arc -Wall -Wextra -Werror -fsanitize=thread -DSF_NOTIFY_TEST -I"$D/../native" -framework Foundation -framework UserNotifications \
  "$D/ios-notify-test.m" "$N/notify_said.m" "$N/ios_notify.m" -o "$T/notify-test-tsan"
"$T/notify-test-tsan" "$D/../../../client/i18n/push-notice-vectors.json" "$N/words" "$T/notify-corpus.json"
for src in notify_said ios_notify; do
  clang -fobjc-arc -O2 -Wall -Wextra -Werror -I"$D/../native" -c "$N/$src.m" -o "$T/$src.o"
done
nm -u "$T/notify_said.o" "$T/ios_notify.o" > "$T/notify-undefined.txt"
# (the extension links no core and no SQLite, and none of what Apple asks a declared reason for or a network for: the
# shared gate of this and scripts/ios.sh, on the objects here and on the binary there)
if grep -Eq "$NOTIFY_FORBIDDEN" "$T/notify-undefined.txt"; then
  echo "ios-product-test: the notification extension refers to $(grep -E "$NOTIFY_FORBIDDEN" "$T/notify-undefined.txt" | head -3 | tr '\n' ' ')" >&2
  exit 1
fi
if nm -gU "$T/notify_said.o" "$T/ios_notify.o" | grep -q 'sf_notify_[a-z_]*_hook'; then
  echo "ios-product-test: the notification extension carries test seams" >&2
  exit 1
fi
# (the same refusal must hold: an object that does refer to one of them is caught)
printf '#import <Foundation/Foundation.h>\nint main(void) { return NSUserDefaults.standardUserDefaults != nil; }\n' > "$T/forbidden.m"
clang -fobjc-arc -c "$T/forbidden.m" -o "$T/forbidden.o"
nm -u "$T/forbidden.o" > "$T/forbidden.txt"
if ! grep -Eq "$NOTIFY_FORBIDDEN" "$T/forbidden.txt"; then
  echo "ios-product-test: the notification extension's gate misses NSUserDefaults" >&2
  exit 1
fi

A="$D/../ios/activity"
for locale in en zh-Hans zh-Hant ja ko; do
  strings="$A/$locale.lproj/Localizable.strings"
  plutil -lint -s "$strings"
  for key in approval reply attention failed running unavailable done chat more; do
    [ -n "$(plutil -extract "$key" raw -o - "$strings")" ]
    case "$key" in
      chat|more) ;;
      *) grep -q "\"summary\.$key\" = \".*%d" "$strings" ;;
    esac
  done
done
swiftc -parse-as-library "$A/ChatActivity.swift" "$A/FollowedChats.swift" "$D/ios-activity-test.swift" -o "$T/activity-test"
"$T/activity-test"

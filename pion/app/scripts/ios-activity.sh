# Sourced from ios.sh. Swift is needed for ActivityKit and WidgetKit only. The app owns
# the routing table; the extension needs neither an app group nor notification entitlements.
activity_host() {
  local triple=arm64-apple-ios17.0
  [ "$IOS_SDK" != iphonesimulator ] || triple=$triple-simulator
  SWIFTC=(xcrun --sdk "$IOS_SDK" swiftc -sdk "$SDK" -target "$triple" -parse-as-library -O -whole-module-optimization)
  "${SWIFTC[@]}" -emit-object ios/activity/{ChatActivity,FollowedChats,ChatActivityHost}.swift -o "$OUT/activity.o"
  local swift_lib
  swift_lib=$(dirname "$(xcrun --sdk "$IOS_SDK" -f swiftc)")/../lib/swift/$IOS_SDK
  SYSTEM+=("$OUT/activity.o" "-L$SDK/usr/lib/swift" "-L$swift_lib" -Wl,-rpath,/usr/lib/swift)
}

activity_bundle() {
  local plist=$ACTIVITY/Info.plist key
  mkdir -p "$ACTIVITY"
  # ExtensionKit must be the entry point. Swift's main alone exits before chronod can
  # fetch the widget descriptors, even though the system accepted the activity request.
  "${SWIFTC[@]}" -application-extension -Xlinker -e -Xlinker _NSExtensionMain \
    ios/activity/{ChatActivity,ChatWidget}.swift -o "$ACTIVITY/ChatActivity"
  cp ios/activity/Info.plist "$plist"
  plutil -replace CFBundleIdentifier -string "$BID.activity" "$plist"
  for key in CFBundleName CFBundleDisplayName CFBundleVersion CFBundleShortVersionString; do
    plutil -replace "$key" -string "$(plutil -extract "$key" raw -o - "$APPDIR/Info.plist")" "$plist"
  done
  cp -R ios/activity/*.lproj "$ACTIVITY/"
  plutil -replace NSSupportsLiveActivities -bool YES "$APPDIR/Info.plist"
  /usr/libexec/PlistBuddy -c 'Add :CFBundleURLTypes array' -c 'Add :CFBundleURLTypes:0 dict' \
    -c 'Add :CFBundleURLTypes:0:CFBundleURLSchemes array' \
    -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string $BID.activity" "$APPDIR/Info.plist"
  if [ "$IOS_SDK" = iphoneos ]; then
    bash "$D/platform/ios-metadata.sh" "$plist"
  else
    codesign -s - --force "$ACTIVITY"
  fi
}

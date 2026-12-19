# Sourced by ios.sh (and ios-product-test.sh): app_bundle puts what the iOS app carries into $APPDIR, from the
# app's own directory: its words (ios/*.lproj, its share extension's ios/share/*.lproj and its notification extension's
# ios/notify/words/*.json), the
# product's identity (STILLFAIL_IOS_PRODUCT: monoid's names and cloud; iOS has no macOS LSEnvironment, so the app reads the
# signed StillfailEnvironment before the core starts).
IOS_BUNDLE_D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_bundle() {
  for lproj in "$IOS_BUNDLE_D"/../ios/*.lproj; do
    [ -d "$lproj" ] && cp -R "$lproj" "$APPDIR/"
  done
  # the share extension's words, its own (ios_share.m reads them in the person's language, the app's name put in)
  if [ -d "$APPDIR/PlugIns/Share.appex" ]; then
    for lproj in "$IOS_BUNDLE_D"/../ios/share/*.lproj; do
      [ -d "$lproj" ] && cp -R "$lproj" "$APPDIR/PlugIns/Share.appex/"
    done
  fi
  # the notification service extension's words: one file a language, the person's choice found by name
  if [ -d "$APPDIR/PlugIns/Notify.appex" ]; then
    mkdir -p "$APPDIR/PlugIns/Notify.appex/words"
    cp "$IOS_BUNDLE_D"/../ios/notify/words/*.json "$APPDIR/PlugIns/Notify.appex/words/"
  fi
  case ${STILLFAIL_IOS_PRODUCT:-stillfail} in
    stillfail) ;;
    monoid)
      for p in "$APPDIR/Info.plist" "$APPDIR/PlugIns/Share.appex/Info.plist" "$APPDIR/PlugIns/Notify.appex/Info.plist"; do
        [ -f "$p" ] || continue
        plutil -replace CFBundleName -string monoid "$p"
        plutil -replace CFBundleDisplayName -string monoid "$p"
      done
      # (the notification extension is a process of its own: it reads the product from its own Info.plist)
      for p in "$APPDIR/Info.plist" "$APPDIR/PlugIns/Notify.appex/Info.plist"; do
        [ -f "$p" ] || continue
        plutil -replace StillfailEnvironment -json '{"STILLFAIL_APP_CLOUD":"https://app.monoid.build","STILLFAIL_PRODUCT":"monoid"}' "$p"
      done
      ;;
    *) echo 'ios.sh: STILLFAIL_IOS_PRODUCT must be stillfail or monoid' >&2; return 1 ;;
  esac
  echo "the core: the Pion core, linked in (no core.hbc, no framework)"
}

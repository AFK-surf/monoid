# (sourced: mac-app.sh, for the Helper beside the app; mac-sign-station-tar.sh, for the ones in the station it carries)
# What macOS keeps a person's grants by, read back: the station's own Helper says the same (.github/sign-station.sh
# `helper_signature`, the same check), or every grant is asked again. MAC_SIGN_IDENTITY names the team.
helper_signature() {
  local said line team=${MAC_SIGN_IDENTITY##*\(}
  said=$'\n'$(codesign -dvv "$1" 2>&1)$'\n'
  for line in Identifier=fail.still.helper "TeamIdentifier=${team%)}"; do
    case $said in *$'\n'"$line"$'\n'*) ;; *) echo "${0##*/}: $1 does not say $line after signing" >&2; return 1 ;; esac
  done
  case $(codesign -d --entitlements - --xml "$1" 2>/dev/null | tr -d '[:space:]') in
    *"<key>com.apple.security.device.audio-input</key><true/>"*) ;;
    *) echo "${0##*/}: $1 does not say its microphone entitlement after signing" >&2; return 1 ;;
  esac
}

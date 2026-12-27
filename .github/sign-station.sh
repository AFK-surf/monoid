#!/bin/sh
# Signs the station's native parts (scripts/station-bundle.sh, in the station release job: the launcher, the runner
# and the Pion programs) with the desktop app's identity, each under one identifier, so macOS keeps what it granted them
# across releases (the launcher's Local Network grant: an ad hoc one's was its hash's, each new one asked again). With the
# hardened runtime and Apple's timestamp: the Mac app carries the station as an uncompressed station.tar, which Apple's
# notary opens, refusing the whole app for one program without either (pion/app/scripts/mac-sign-station-tar.sh). The
# identity is in the signing keychain .github/mac_signing.py puts on the user's search list, under the lock macos-ci's
# signing jobs share (setting the list under another job left electron-builder without the identity and this codesign
# with errSecInternalComponent, 86b06866). Off a Mac (STILLFAIL_SIGN_P12: a .p12 of the same identity) they are signed
# with rcodesign instead (.github/sign_rcodesign.py). With STILLFAIL_SIGN_RECORD nothing is signed: the pairs are
# written there, NUL-separated, for a later step to sign (workflows/station-sign-parity.yml bundles without the identity).
# The Helper alone has an entitlement, the microphone's: the hardened runtime keeps it from QCC, which the Helper runs,
# unless the app that macOS asks about says it takes it (station/native/helper/entitlements.plist).
# A program given twice (the same bytes under the same identifier, as each Helper's agent-desktop) is signed once and
# copied: a timestamp of its own would make each its own file, and the release holds one (scripts/station-bundle.sh).
#   sign-station.sh FILE IDENTIFIER [FILE IDENTIFIER]…
set -eu
[ $# -ge 2 ] && [ $(($# % 2)) = 0 ] || { echo "usage: sign-station.sh FILE IDENTIFIER [FILE IDENTIFIER]…" >&2; exit 2; }
if [ -n "${STILLFAIL_SIGN_RECORD:-}" ]; then printf '%s\0' "$@" > "$STILLFAIL_SIGN_RECORD"; exit 0; fi
[ -z "${STILLFAIL_SIGN_P12:-}" ] || exec python3 "$(dirname "$0")/sign_rcodesign.py" "$@"
[ -n "${MAC_SIGN_IDENTITY:-}" ] || exec python3 "$(dirname "$0")/mac_signing.py" run -- sh "$0" "$@"
# What macOS keeps a person's grants by, read back: the same for each product's Helper, here, beside the Mac app and in
# the station it carries (pion/app/scripts/helper-signature.sh, the same check), or every grant is asked again.
helper_signature() {
  team=${MAC_SIGN_IDENTITY##*(} team=${team%)}
  said="
$(codesign -dvv "$1" 2>&1)
"
  for line in Identifier=fail.still.helper "TeamIdentifier=$team"; do
    case $said in *"
$line
"*) ;; *) echo "sign-station.sh: $1 does not say $line after signing" >&2; return 1 ;; esac
  done
  case $(codesign -d --entitlements - --xml "$1" 2>/dev/null | tr -d '[:space:]') in
    *"<key>com.apple.security.device.audio-input</key><true/>"*) ;;
    *) echo "sign-station.sh: $1 does not say its microphone entitlement after signing" >&2; return 1 ;;
  esac
}
signed=$(mktemp -d "${TMPDIR:-/tmp}/sign-station.XXXXXX")
trap 'rm -rf "$signed"' EXIT
while [ $# -gt 0 ]; do
  if [ -f "$1" ]; then
    same=$signed/$(shasum -a 256 < "$1" | cut -c1-64)-$2
    if [ -f "$same" ]; then
      cp "$same" "$1"
      codesign --verify --strict "$1"
      shift 2
      continue
    fi
  fi
  if [ "$2" = fail.still.helper ]; then
    codesign --force --options runtime --timestamp --entitlements "$(dirname "$0")/../station/native/helper/entitlements.plist" \
      --sign "$MAC_SIGN_IDENTITY" --identifier "$2" "$1"
    helper_signature "$1"
  else codesign --force --options runtime --timestamp --sign "$MAC_SIGN_IDENTITY" --identifier "$2" "$1"; fi
  codesign --verify --strict "$1"
  [ ! -f "$1" ] || cp "$1" "$same"
  shift 2
done

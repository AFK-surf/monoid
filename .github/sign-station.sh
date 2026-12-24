#!/bin/sh
# Signs the station's native parts (scripts/station-bundle.sh, in the station release job: the launcher, the runner and
# the mesh addon) with the desktop app's identity, each under one identifier, so macOS keeps what it granted them
# across releases (the launcher's Local Network grant: an ad hoc one's was its hash's, each new one asked again). With the
# hardened runtime and Apple's timestamp: the Mac app carries the station as an uncompressed station.tar, which Apple's
# notary opens, refusing the whole app for one program without either (pion/app/scripts/mac-sign-station-tar.sh). The
# identity is in the signing keychain .github/mac_signing.py puts on the user's search list, under the lock macos-ci's
# signing jobs share (setting the list under another job left electron-builder without the identity and this codesign
# with errSecInternalComponent, 86b06866). Off a Mac (STILLFAIL_SIGN_P12: a .p12 of the same identity) they are signed
# with rcodesign instead (.github/sign_rcodesign.py). With STILLFAIL_SIGN_RECORD nothing is signed: the pairs are
# written there, NUL-separated, for a later step to sign (workflows/station-sign-parity.yml bundles without the identity).
# A program given twice (the same bytes under the same identifier, as each Helper's agent-desktop) is signed once and
# copied: a timestamp of its own would make each its own file, and the release holds one (scripts/station-bundle.sh).
#   sign-station.sh FILE IDENTIFIER [FILE IDENTIFIER]…
set -eu
[ $# -ge 2 ] && [ $(($# % 2)) = 0 ] || { echo "usage: sign-station.sh FILE IDENTIFIER [FILE IDENTIFIER]…" >&2; exit 2; }
if [ -n "${STILLFAIL_SIGN_RECORD:-}" ]; then printf '%s\0' "$@" > "$STILLFAIL_SIGN_RECORD"; exit 0; fi
[ -z "${STILLFAIL_SIGN_P12:-}" ] || exec python3 "$(dirname "$0")/sign_rcodesign.py" "$@"
[ -n "${MAC_SIGN_IDENTITY:-}" ] || exec python3 "$(dirname "$0")/mac_signing.py" run -- sh "$0" "$@"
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
  codesign --force --options runtime --timestamp --sign "$MAC_SIGN_IDENTITY" --identifier "$2" "$1"
  codesign --verify --strict "$1"
  [ ! -f "$1" ] || cp "$1" "$same"
  shift 2
done

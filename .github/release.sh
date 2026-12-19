#!/bin/sh
# scripts/release.sh --beta in CI (.github/workflows/pipeline.yml): the test channel's station release (its five
# platforms) or test app (android), uploaded to the releases bucket. What it needs comes from the environment's secrets
# and is removed after: ANDROID_DEBUG_KEYSTORE_B64 (the key
# every Android release is signed with: test station's ~/.android/debug.keystore; another would stop installed apps updating),
# CLOUDFLARE_API_TOKEN (the bucket; without it, the machine's own `wrangler login`).
#   sh .github/release.sh [--product monoid] [--stable] station|android
# --product monoid: monoid's app (scripts/release.sh --product), for monoid's bucket.
set -eu
product=""
if [ "${1:-}" = --product ]; then product="--product $2"; shift 2; fi
beta=--beta
if [ "${1:-}" = --stable ]; then beta=""; shift; fi
cd "$(dirname "$0")/.."
# An Android package needs the core's packages (installed by its build), not the website's; the station's build and
# bundling need station/'s alone (below), none of the root's. Into RELEASE_DIR (the staging jobs) nothing is uploaded
# here, so neither prepares the uploader (cloud's wrangler): its staging job puts what it made after.
[ "${1:-}" = android ] || [ "${1:-}" = station ] || env -u AZURE_TENANT_ID -u AZURE_CLIENT_ID -u AZURE_CLIENT_SECRET pnpm install --frozen-lockfile --prefer-offline > /dev/null
{ { [ "${1:-}" = android ] || [ "${1:-}" = station ]; } && [ -n "${RELEASE_DIR:-}" ]; } || (cd cloud && env -u AZURE_TENANT_ID -u AZURE_CLIENT_ID -u AZURE_CLIENT_SECRET pnpm install --frozen-lockfile --prefer-offline > /dev/null)
dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/stillfail-release.XXXXXX")
trap 'rm -rf "$dir"' EXIT
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || unset CLOUDFLARE_API_TOKEN

case "${1:?usage: release.sh station|android}" in
  station)
    [ -z "${STILLFAIL_SIGN_WIN_RECORD:-}" ] || { echo "release.sh: STILLFAIL_SIGN_WIN_RECORD is test-only and forbidden in release.sh" >&2; exit 1; }
    # The Pion station, bundled for each platform (scripts/station-bundle.sh) with its native parts prebuilt:
    # the natives job before this one built and published those of this commit (all five platforms).
    case "$*" in
      "station --station-merge") sh scripts/release.sh ${beta:+$beta} --station-merge; exit 0 ;;
      "station --station-mac-sign"|"station --station-mac-pack"|"station --station-mac"|"station --station-other"|station) ;;
      *) exit 2 ;;
    esac
    if [ "${2:-}" = --station-mac-sign ]; then
      if [ -n "${MACOS_DEVELOPER_ID_KEYCHAIN_B64_1:-}" ] && [ -n "${KEYCHAIN_PASSWORD_AFK:-}" ]; then export STILLFAIL_SIGN_STATION=1
      else echo "no signing keychain (MACOS_DEVELOPER_ID_KEYCHAIN_B64_1, KEYCHAIN_PASSWORD_AFK): not releasing a station with ad hoc native parts" >&2; exit 1; fi
      sh scripts/release.sh ${beta:+$beta} --station-mac-sign
      exit 0
    fi
    (cd station && env -u AZURE_TENANT_ID -u AZURE_CLIENT_ID -u AZURE_CLIENT_SECRET pnpm install --frozen-lockfile --prefer-offline > /dev/null)
    case "$*" in
      "station --station-other"|station)
        # Windows Authenticode signing via Azure Artifact Signing (.github/sign-station-win.sh): opt-in until the
        # production environment's Azure Artifact Signing vars/secrets are provisioned, fail-closed on partial config or
        # once STILLFAIL_REQUIRE_WIN_SIGN=1 is set.
        win_sign_any="${AZURE_TRUSTED_SIGNING_ENDPOINT:-}${AZURE_TRUSTED_SIGNING_ACCOUNT:-}${AZURE_TRUSTED_SIGNING_CERT_PROFILE:-}${AZURE_TENANT_ID:-}${AZURE_CLIENT_ID:-}${AZURE_CLIENT_SECRET:-}"
        if [ -n "$win_sign_any" ] || [ -n "${STILLFAIL_REQUIRE_WIN_SIGN:-}" ]; then
          for v in AZURE_TRUSTED_SIGNING_ENDPOINT AZURE_TRUSTED_SIGNING_ACCOUNT AZURE_TRUSTED_SIGNING_CERT_PROFILE \
                   AZURE_TENANT_ID AZURE_CLIENT_ID AZURE_CLIENT_SECRET; do
            eval "val=\${$v:-}"
            [ -n "$val" ] || { echo "incomplete Windows signing config: $v is unset" >&2; exit 1; }
          done
          export STILLFAIL_SIGN_WIN_STATION=1
        fi
        ;;
    esac
    if [ "${2:-}" = --station-other ]; then
      sh scripts/release.sh ${beta:+$beta} --station-other
      exit 0
    fi
    if [ "${2:-}" = --station-mac-pack ]; then
      [ -n "${STILLFAIL_MAC_SIGNED_DIR:-}" ] || { echo "STILLFAIL_MAC_SIGNED_DIR is required for --station-mac-pack" >&2; exit 1; }
      sh scripts/release.sh ${beta:+$beta} --station-mac-pack
      exit 0
    fi
    # The native parts signed with the desktop app's identity (.github/sign-station.sh): macOS keeps the launcher's
    # Local Network grant across releases. Without the signing keychain (.github/mac_signing.py) nothing is released: a
    # warning let stable.yml's station job, never given it, put ad hoc parts out (2026-11-02).
    if [ -n "${MACOS_DEVELOPER_ID_KEYCHAIN_B64_1:-}" ] && [ -n "${KEYCHAIN_PASSWORD_AFK:-}" ]; then export STILLFAIL_SIGN_STATION=1
    else echo "no signing keychain (MACOS_DEVELOPER_ID_KEYCHAIN_B64_1, KEYCHAIN_PASSWORD_AFK): not releasing a station with ad hoc native parts" >&2; exit 1; fi
    shift
    sh scripts/release.sh ${beta:+$beta} "$@"
    ;;
  android)
    [ -n "${ANDROID_DEBUG_KEYSTORE_B64:-}" ] || { echo "ANDROID_DEBUG_KEYSTORE_B64 is not set: not releasing an app installed ones could not update to"; exit 1; }
    # The app's APK tool signs with $ANDROID_USER_HOME/debug.keystore (as the Android Gradle plugin did): this one, not the runner's.
    mkdir -p "$dir/android"
    printf '%s' "$ANDROID_DEBUG_KEYSTORE_B64" | base64 -d > "$dir/android/debug.keystore"
    export ANDROID_USER_HOME="$dir/android"
    # (scripts/release.sh verifies the APK, the app's stable or beta, and that it is signed with test station's key
    # before putting it, and prints the certificate)
    # shellcheck disable=SC2086 # --product and its value, two words
    sh scripts/release.sh $product ${beta:+$beta} android
    ;;
  *) echo "no such release: $1"; exit 2 ;;
esac

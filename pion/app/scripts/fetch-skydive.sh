#!/bin/bash
# Fetch and verify the pinned AFK-surf/skydive v0.1.0 native helper archive (fail-closed).
#
# Usage:
#   bash pion/app/scripts/fetch-skydive.sh <darwin-arm64|windows-x64|linux-x64> <dest-dir>
#
# Environment overrides:
#   MONOID_SKYDIVE_DIR   Use a local directory containing the archive (or unpacked helper files).
#   SKYDIVE_RELEASE_TOKEN  Preferred read-only token for private AFK-surf/skydive.
#   SKYDIVE_TOKEN          Fallback token.
#   PION_TOKEN             Fallback token.
#   GH_TOKEN               Fallback token.
#   SKYDIVE_SKIP_DOWNLOAD=1  Fail if local archive is missing (used by tests).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TAG="v0.1.0"
REPO="AFK-surf/skydive"
TARGET="${1:-}"
DEST="${2:-}"

if [ -z "$TARGET" ] || [ -z "$DEST" ]; then
  echo "usage: fetch-skydive.sh <darwin-arm64|windows-x64|linux-x64> <dest-dir>" >&2
  exit 2
fi

case "$TARGET" in
  darwin-arm64)
    ASSET="skydive-v0.1.0-darwin-arm64.tar.gz"
    EXPECTED_SHA256="21a0e1a2b1037159ef4cd2db3c6d7fd4b49ead8d9be5919602fd25c97fca4ce8"
    HOST_BIN="SkydiveHost"
    RTC_LIB="libskydive_rtc.dylib"
    ;;
  windows-x64)
    ASSET="skydive-v0.1.0-windows-x64.zip"
    EXPECTED_SHA256="4f7de6839f8a603b8cfb8bf333ec5ce89412073592eddea387c05596d740d508"
    HOST_BIN="SkydiveHost.exe"
    RTC_LIB="skydive_rtc.dll"
    ;;
  linux-x64)
    ASSET="skydive-v0.1.0-linux-x64.tar.gz"
    EXPECTED_SHA256="4889a9740c2cb7615c7c0be040311f108ec1ea87a46949f5a11b2df2d601a486"
    HOST_BIN="SkydiveHost"
    RTC_LIB="libskydive_rtc.so"
    ;;
  *)
    echo "fetch-skydive.sh: unsupported target '$TARGET' (expected darwin-arm64, windows-x64, linux-x64)" >&2
    exit 2
    ;;
esac

sha256_of() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$file"
  fi
}

verify_sha256() {
  local file="$1"
  local actual
  actual="$(sha256_of "$file")"
  if [ "$actual" != "$EXPECTED_SHA256" ]; then
    echo "fetch-skydive.sh: SHA-256 mismatch for $ASSET (expected $EXPECTED_SHA256, got $actual)" >&2
    return 1
  fi
}

resolve_token() {
  if [ -n "${SKYDIVE_RELEASE_TOKEN:-}" ]; then
    printf '%s' "$SKYDIVE_RELEASE_TOKEN"
  elif [ -n "${SKYDIVE_TOKEN:-}" ]; then
    printf '%s' "$SKYDIVE_TOKEN"
  elif [ -n "${PION_TOKEN:-}" ]; then
    printf '%s' "$PION_TOKEN"
  elif [ -n "${GH_TOKEN:-}" ]; then
    printf '%s' "$GH_TOKEN"
  elif command -v gh >/dev/null 2>&1; then
    gh auth token 2>/dev/null || true
  fi
}

mkdir -p "$DEST"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/skydive-fetch.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

ARCHIVE=""
if [ -n "${MONOID_SKYDIVE_DIR:-}" ]; then
  if [ -f "$MONOID_SKYDIVE_DIR/$ASSET" ]; then
    ARCHIVE="$MONOID_SKYDIVE_DIR/$ASSET"
  elif [ -f "$MONOID_SKYDIVE_DIR/$HOST_BIN" ] && [ -f "$MONOID_SKYDIVE_DIR/$RTC_LIB" ]; then
    cp "$MONOID_SKYDIVE_DIR/$HOST_BIN" "$DEST/$HOST_BIN"
    cp "$MONOID_SKYDIVE_DIR/$RTC_LIB" "$DEST/$RTC_LIB"
    chmod 0755 "$DEST/$HOST_BIN" "$DEST/$RTC_LIB"
    echo "fetch-skydive.sh: copied unpacked $HOST_BIN and $RTC_LIB from MONOID_SKYDIVE_DIR"
    exit 0
  else
    echo "fetch-skydive.sh: MONOID_SKYDIVE_DIR ($MONOID_SKYDIVE_DIR) has neither $ASSET nor $HOST_BIN + $RTC_LIB" >&2
    exit 1
  fi
fi

if [ -z "$ARCHIVE" ]; then
  if [ "${SKYDIVE_SKIP_DOWNLOAD:-}" = "1" ]; then
    echo "fetch-skydive.sh: download disabled and no MONOID_SKYDIVE_DIR archive found for $TARGET" >&2
    exit 1
  fi
  ARCHIVE="$TMP/$ASSET"
  TOKEN="$(resolve_token || true)"
  if [ -n "$TOKEN" ]; then
    # Look up the release asset API URL so private repo release downloads succeed with bearer auth.
    META="$TMP/release.json"
    curl -fsSL \
      -H "Accept: application/vnd.github+json" \
      -H "Authorization: Bearer $TOKEN" \
      "https://api.github.com/repos/$REPO/releases/tags/$TAG" > "$META"
    ASSET_URL="$(python3 -c '
import json, sys
data = json.load(open(sys.argv[1]))
name = sys.argv[2]
for a in data.get("assets", []):
    if a.get("name") == name:
        print(a.get("url", ""))
        break
' "$META" "$ASSET")"
    if [ -z "$ASSET_URL" ]; then
      echo "fetch-skydive.sh: release asset $ASSET not found in $REPO@$TAG" >&2
      exit 1
    fi
    # Two-step download: never follow redirects with Authorization attached (prevents leaking token to CDN/S3).
    HEADERS="$TMP/asset-headers"
    HTTP_STATUS="$(curl -fsS -D "$HEADERS" -w '%{http_code}' -o "$ARCHIVE" \
      -H "Accept: application/octet-stream" \
      -H "Authorization: Bearer $TOKEN" \
      "$ASSET_URL")"
    case "$HTTP_STATUS" in
      301|302|303|307|308)
        SIGNED_URL="$(python3 -c '
import sys
loc = ""
for raw in open(sys.argv[1], "r", encoding="latin-1"):
    if raw.lower().startswith("location:"):
        loc = raw.split(":", 1)[1].strip()
print(loc)
' "$HEADERS")"
        if [ -z "$SIGNED_URL" ]; then
          echo "fetch-skydive.sh: HTTP $HTTP_STATUS missing Location header for $ASSET" >&2
          exit 1
        fi
        case "$SIGNED_URL" in
          https://*) ;;
          *)
            echo "fetch-skydive.sh: refusing non-HTTPS redirect URL for $ASSET" >&2
            exit 1
            ;;
        esac
        rm -f "$ARCHIVE"
        curl -fsSL "$SIGNED_URL" -o "$ARCHIVE"
        ;;
      200) ;;
      *)
        echo "fetch-skydive.sh: unexpected HTTP status $HTTP_STATUS downloading $ASSET" >&2
        exit 1
        ;;
    esac
  elif command -v gh >/dev/null 2>&1; then
    gh release download "$TAG" --repo "$REPO" --pattern "$ASSET" --dir "$TMP"
  else
    echo "fetch-skydive.sh: no GitHub token found (set SKYDIVE_RELEASE_TOKEN, SKYDIVE_TOKEN, PION_TOKEN, GH_TOKEN, or install gh)" >&2
    exit 1
  fi
fi

verify_sha256 "$ARCHIVE" || exit 1

python3 "$SCRIPT_DIR/fetch-skydive-extract.py" "$ARCHIVE" "$HOST_BIN" "$RTC_LIB" "$DEST" || exit 1
echo "fetch-skydive.sh: verified and installed $HOST_BIN + $RTC_LIB ($TAG, $TARGET)"

#!/bin/bash
# Fetch and verify the pinned Skydive v0.2.5 native helper archive anonymously (fail-closed).
#
# Usage:
#   bash pion/app/scripts/fetch-skydive.sh <darwin-arm64|windows-x64|linux-x64> <dest-dir>
#
# Environment overrides:
#   MONOID_SKYDIVE_DIR        Use a local directory containing the archive (or unpacked helper files).
#   SKYDIVE_RELEASE_BASE_URL  Override base URL (default: https://monoid.garden/s3/afk-ai/skydive-releases/v0.2.5).
#   SKYDIVE_ALLOW_HTTP_LOCAL  Set to 1 to allow http://127.0.0.1 or http://localhost in tests.
#   SKYDIVE_SKIP_DOWNLOAD=1   Fail if local archive is missing (used by tests).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TAG="v0.2.5"
DEFAULT_BASE_URL="https://monoid.garden/s3/afk-ai/skydive-releases/v0.2.5"
NOTICES_FILE="THIRD_PARTY_NOTICES"
BASE_URL="${SKYDIVE_RELEASE_BASE_URL:-$DEFAULT_BASE_URL}"
BASE_URL="${BASE_URL%/}"
TARGET="${1:-}"
DEST="${2:-}"

if [ -z "$TARGET" ] || [ -z "$DEST" ]; then
  echo "usage: fetch-skydive.sh <darwin-arm64|windows-x64|linux-x64> <dest-dir>" >&2
  exit 2
fi

case "$TARGET" in
  darwin-arm64)
    ASSET="skydive-v0.2.5-darwin-arm64.tar.gz"
    EXPECTED_SHA256="c1e236a29c53b2cc7bc60768e539d8b425ff9e56e9bf15059f84a9a1184f41b9"
    HOST_BIN="SkydiveHost"
    ;;
  windows-x64)
    ASSET="skydive-v0.2.5-windows-x64.zip"
    EXPECTED_SHA256="652b4b710732aea6e3f17f85d37ce5e2369a689ae4255a0aaf5d5ac636cb17f1"
    HOST_BIN="SkydiveHost.exe"
    ;;
  linux-x64)
    ASSET="skydive-v0.2.5-linux-x64.tar.gz"
    EXPECTED_SHA256="69f8c1af1b787bd399a2d451e2a6516b9dcc7c9f97502fd44d6cbbe3d3becd37"
    HOST_BIN="SkydiveHost"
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

validate_base_url() {
  case "$BASE_URL" in
    https://*) return 0 ;;
    http://127.0.0.1:*|http://127.0.0.1/*|http://localhost:*|http://localhost/*)
      if [ "${SKYDIVE_ALLOW_HTTP_LOCAL:-}" = "1" ]; then
        return 0
      fi
      ;;
  esac
  echo "fetch-skydive.sh: refusing non-HTTPS SKYDIVE_RELEASE_BASE_URL ($BASE_URL)" >&2
  return 1
}

mkdir -p "$DEST"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/skydive-fetch.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

ARCHIVE=""
if [ -n "${MONOID_SKYDIVE_DIR:-}" ]; then
  if [ -f "$MONOID_SKYDIVE_DIR/$ASSET" ]; then
    ARCHIVE="$MONOID_SKYDIVE_DIR/$ASSET"
  elif [ -f "$MONOID_SKYDIVE_DIR/$HOST_BIN" ]; then
    cp "$MONOID_SKYDIVE_DIR/$HOST_BIN" "$DEST/$HOST_BIN"
    chmod 0755 "$DEST/$HOST_BIN"
    if [ -f "$MONOID_SKYDIVE_DIR/$NOTICES_FILE" ]; then
      cp "$MONOID_SKYDIVE_DIR/$NOTICES_FILE" "$DEST/$NOTICES_FILE"
      chmod 0644 "$DEST/$NOTICES_FILE"
      echo "fetch-skydive.sh: copied unpacked $HOST_BIN and $NOTICES_FILE from MONOID_SKYDIVE_DIR"
    else
      echo "fetch-skydive.sh: copied unpacked $HOST_BIN from MONOID_SKYDIVE_DIR"
    fi
    exit 0
  else
    echo "fetch-skydive.sh: MONOID_SKYDIVE_DIR ($MONOID_SKYDIVE_DIR) has neither $ASSET nor $HOST_BIN" >&2
    exit 1
  fi
fi

if [ -z "$ARCHIVE" ]; then
  if [ "${SKYDIVE_SKIP_DOWNLOAD:-}" = "1" ]; then
    echo "fetch-skydive.sh: download disabled and no MONOID_SKYDIVE_DIR archive found for $TARGET" >&2
    exit 1
  fi
  validate_base_url || exit 1
  ARCHIVE="$TMP/$ASSET"
  curl -fsSL --retry 4 --retry-max-time 30 --retry-connrefused --connect-timeout 15 --max-time 60 "$BASE_URL/$ASSET" -o "$ARCHIVE"
fi

verify_sha256 "$ARCHIVE" || exit 1

python3 "$SCRIPT_DIR/fetch-skydive-extract.py" "$ARCHIVE" "$HOST_BIN" "$DEST" "$NOTICES_FILE" || exit 1
if [ -f "$DEST/$NOTICES_FILE" ]; then
  echo "fetch-skydive.sh: verified and installed $HOST_BIN + $NOTICES_FILE ($TAG, $TARGET)"
else
  echo "fetch-skydive.sh: verified and installed $HOST_BIN ($TAG, $TARGET)"
fi

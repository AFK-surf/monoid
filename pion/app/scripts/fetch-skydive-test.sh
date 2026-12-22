#!/bin/bash
# Unit test for pion/app/scripts/fetch-skydive.sh: SHA-256 mismatch MUST fail closed,
# and unpacked MONOID_SKYDIVE_DIR + missing asset rejection behave cleanly.
set -euo pipefail

D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FETCH="$D/fetch-skydive.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/skydive-fetch-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# 1. Tampered archive must be rejected with non-zero status and leave dest empty.
mkdir -p "$TMP/bad-src" "$TMP/bad-dest" "$TMP/payload"
printf 'not-real-host' > "$TMP/payload/SkydiveHost"
printf 'not-real-rtc' > "$TMP/payload/libskydive_rtc.dylib"
tar -czf "$TMP/bad-src/skydive-v0.1.0-darwin-arm64.tar.gz" -C "$TMP/payload" SkydiveHost libskydive_rtc.dylib

if MONOID_SKYDIVE_DIR="$TMP/bad-src" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" darwin-arm64 "$TMP/bad-dest" >"$TMP/err1" 2>&1; then
  echo "FAIL: expected SHA-256 mismatch to exit non-zero for darwin-arm64" >&2
  exit 1
fi
grep -q "SHA-256 mismatch" "$TMP/err1"
[ ! -e "$TMP/bad-dest/SkydiveHost" ]
[ ! -e "$TMP/bad-dest/libskydive_rtc.dylib" ]

# 2. Tampered Windows zip must also fail closed.
mkdir -p "$TMP/win-src" "$TMP/win-dest"
python3 -c '
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as zf:
    zf.writestr("SkydiveHost.exe", b"tampered")
    zf.writestr("skydive_rtc.dll", b"tampered")
' "$TMP/win-src/skydive-v0.1.0-windows-x64.zip"
if MONOID_SKYDIVE_DIR="$TMP/win-src" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" windows-x64 "$TMP/win-dest" >"$TMP/err2" 2>&1; then
  echo "FAIL: expected SHA-256 mismatch to exit non-zero for windows-x64" >&2
  exit 1
fi
grep -q "SHA-256 mismatch" "$TMP/err2"
[ ! -e "$TMP/win-dest/SkydiveHost.exe" ]

# 3. Unpacked MONOID_SKYDIVE_DIR copies both helper files cleanly with executable bits.
mkdir -p "$TMP/unpacked-dest"
MONOID_SKYDIVE_DIR="$TMP/payload" SKYDIVE_SKIP_DOWNLOAD=1 bash "$FETCH" darwin-arm64 "$TMP/unpacked-dest" >"$TMP/ok" 2>&1
[ -x "$TMP/unpacked-dest/SkydiveHost" ]
[ -x "$TMP/unpacked-dest/libskydive_rtc.dylib" ]

# 4. Unsupported target must fail.
if bash "$FETCH" freebsd-x64 "$TMP/bad-dest" >"$TMP/err3" 2>&1; then
  echo "FAIL: expected unsupported target to exit non-zero" >&2
  exit 1
fi

echo "PASS: fetch-skydive-test.sh"

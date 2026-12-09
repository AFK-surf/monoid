#!/bin/sh
set -eu

REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
HELPER="$REPO_ROOT/.github/ensure-win-unzip.sh"
PY="$(command -v python3 || command -v python)"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/test-ensure-win-unzip.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# Build a small test archive matching fetch-webview2.sh's nested layout.
mkdir -p "$TMP/src/build/native/include"
printf '/* WebView2 test header */\n' > "$TMP/src/build/native/include/WebView2.h"
(cd "$TMP/src" && "$PY" -m zipfile -c "$TMP/test.nupkg" build)

# Build a restricted bin dir with sh, mkdir, cat, chmod, python3, and NO unzip.
NO_UNZIP_BIN="$TMP/no-unzip-bin"
mkdir -p "$NO_UNZIP_BIN"
for cmd in sh mkdir cat chmod grep; do
  ln -s "$(command -v "$cmd")" "$NO_UNZIP_BIN/$cmd"
done
ln -s "$PY" "$NO_UNZIP_BIN/python3"

# 1. When unzip is absent, sourcing helper installs shim into RUNNER_TEMP/shim, updates PATH & GITHUB_PATH,
#    and extracts relative archive with `unzip -q` (exact fetch-webview2.sh invocation), `-d`, and `--`.
RUNNER_TEMP="$TMP/rt1"
GITHUB_PATH="$TMP/gh_path_1"
mkdir -p "$RUNNER_TEMP"
: > "$GITHUB_PATH"
(
  export PATH="$NO_UNZIP_BIN"
  export RUNNER_TEMP GITHUB_PATH
  ! command -v unzip >/dev/null 2>&1 || { echo "FAIL: unzip unexpectedly present in stripped PATH" >&2; exit 1; }
  . "$HELPER"
  [ "$(command -v unzip)" = "$RUNNER_TEMP/shim/unzip" ] || { echo "FAIL: shim not first in PATH" >&2; exit 1; }
  grep -qx "$RUNNER_TEMP/shim" "$GITHUB_PATH" || { echo "FAIL: GITHUB_PATH missing shim dir" >&2; exit 1; }

  # Exact fetch-webview2.sh pattern: (cd "$D/$V" && unzip -q ../$V.nupkg)
  mkdir -p "$TMP/out1/1.0"
  (cd "$TMP/out1/1.0" && unzip -q "$TMP/test.nupkg")
  grep -q "WebView2 test header" "$TMP/out1/1.0/build/native/include/WebView2.h"

  # -o -q -d <dir>
  mkdir -p "$TMP/out2"
  unzip -o -q "$TMP/test.nupkg" -d "$TMP/out2"
  grep -q "WebView2 test header" "$TMP/out2/build/native/include/WebView2.h"

  # -- separator
  mkdir -p "$TMP/out3"
  (cd "$TMP/out3" && unzip -- "$TMP/test.nupkg")
  grep -q "WebView2 test header" "$TMP/out3/build/native/include/WebView2.h"

  # Fail-closed on unsupported options and member filters
  if unzip -Z1 "$TMP/test.nupkg" 2>/dev/null; then
    echo "FAIL: -Z1 should fail closed" >&2; exit 1
  fi
  if unzip -p "$TMP/test.nupkg" build/native/include/WebView2.h 2>/dev/null; then
    echo "FAIL: -p should fail closed" >&2; exit 1
  fi
  if unzip -q "$TMP/test.nupkg" "build/*" 2>/dev/null; then
    echo "FAIL: member filter should fail closed" >&2; exit 1
  fi
)

# 2. When real unzip is already on PATH, sourcing helper is a no-op.
WITH_UNZIP_BIN="$TMP/with-unzip-bin"
mkdir -p "$WITH_UNZIP_BIN"
for cmd in sh mkdir cat chmod; do
  ln -s "$(command -v "$cmd")" "$WITH_UNZIP_BIN/$cmd"
done
printf '#!/bin/sh\nexit 0\n' > "$WITH_UNZIP_BIN/unzip"
chmod +x "$WITH_UNZIP_BIN/unzip"
RUNNER_TEMP="$TMP/rt2"
GITHUB_PATH="$TMP/gh_path_2"
mkdir -p "$RUNNER_TEMP"
: > "$GITHUB_PATH"
(
  export PATH="$WITH_UNZIP_BIN"
  export RUNNER_TEMP GITHUB_PATH
  . "$HELPER"
  [ ! -e "$RUNNER_TEMP/shim/unzip" ] || { echo "FAIL: should not create shim when unzip exists" >&2; exit 1; }
  [ ! -s "$GITHUB_PATH" ] || { echo "FAIL: should not touch GITHUB_PATH when unzip exists" >&2; exit 1; }
)

echo "ensure-win-unzip test ok"

#!/usr/bin/env bash
# Unpack a prewarmed cold Windows Pion CAS tarball downloaded by
# `.github/workflows/pion-ui.yml`.
#
# Usage:
#   bash pion/app/scripts/ci-win-unpack-cold-cas.sh <archive-name.tar>
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 <archive-name.tar>" >&2
  exit 64
fi

archive="$RUNNER_TEMP/cold-win-cas/$1"
rm -rf "$HOME/.cache/pion/cas"
mkdir -p "$HOME/.cache/pion"
WIN_TAR="$(cygpath -u "${SystemRoot:-${SYSTEMROOT:-C:/Windows}}/System32/tar.exe" 2>/dev/null || true)"
if [ -n "$WIN_TAR" ] && [ -x "$WIN_TAR" ]; then
  "$WIN_TAR" -xf "$(cygpath -m "$archive")" -C "$(cygpath -m "$HOME/.cache/pion")" cas
else
  tar -xf "$(cygpath -u "$archive")" -C "$HOME/.cache/pion" cas
fi
rm -rf "$RUNNER_TEMP/cold-win-cas"

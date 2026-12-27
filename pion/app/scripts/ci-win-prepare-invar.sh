#!/usr/bin/env bash
# Fetch locked Invar trees and WebView2 SDK while remaining caches restore on
# Windows. Shared by Windows jobs in `.github/workflows/pion-ui.yml`.
set -euo pipefail

if [ -n "${PION_TOKEN:-}" ]; then
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
  GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$PION_TOKEN" | base64 | tr -d '\n\r')"
  export GIT_CONFIG_VALUE_0
fi
python pion/app/scripts/win_git_cache.py start "$(cygpath -w "$BASH")"

#!/bin/sh
# Emit a warning when a CI job exceeds the 60s budget.
# Shared by `.github/workflows/pion-ui.yml`.
#
# Usage:
#   sh pion/app/scripts/ci-warn-slow.sh <label> [--win-warm]
#   JOB_LABEL=... sh pion/app/scripts/ci-warn-slow.sh [--win-warm]
set -eu

win_warm=0
label="${JOB_LABEL:-}"
for arg in "$@"; do
  case "$arg" in
    --win-warm) win_warm=1 ;;
    *) label="$arg" ;;
  esac
done

if [ -z "$label" ]; then
  echo "usage: $0 <label> [--win-warm]" >&2
  exit 64
fi

ELAPSED=$(( $(date +%s) - ${JOB_START_EPOCH:-$(date +%s)} ))
if [ "$win_warm" -eq 1 ]; then
  cat "$RUNNER_TEMP/win-warm.log" 2>/dev/null || true
fi
echo "Job elapsed: ${ELAPSED}s"
if [ "$ELAPSED" -gt 60 ]; then
  echo "::warning title=CI duration > 60s::${label} took ${ELAPSED}s (> 60s budget)"
fi

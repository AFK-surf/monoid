#!/usr/bin/env bash
# Check for freshly compiled CAS rows (optional) and pack `~/.cache/pion/cas`
# via `pionc cache pack-ci`. Shared by Linux save-budget steps in
# `.github/workflows/pion-ui.yml`.
#
# Usage:
#   bash pion/app/scripts/ci-pack-cas.sh [--keep-ssa-bin] [--check-fresh] [--allow-prewarmed]
#                                        [--github-output [KEY]]
#
# Without --github-output, returns 0 when packed and 1 when skipped or failed.
# With --github-output, writes KEY=true|false (default KEY: ok) to $GITHUB_OUTPUT
# and exits 0.
set -euo pipefail

keep_ssa_bin=0
check_fresh=0
allow_prewarmed=0
gh_out=0
gh_key="ok"
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-ssa-bin) keep_ssa_bin=1 ;;
    --check-fresh) check_fresh=1 ;;
    --allow-prewarmed) allow_prewarmed=1 ;;
    --github-output)
      gh_out=1
      if [ $# -ge 2 ] && [ "${2#--}" = "$2" ]; then
        gh_key="$2"
        shift
      fi
      ;;
    *)
      echo "ci-pack-cas.sh: unknown flag: $1" >&2
      exit 64
      ;;
  esac
  shift
done

emit_result() {
  if [ "$gh_out" -eq 1 ]; then
    [ -n "${GITHUB_OUTPUT:-}" ] || { echo "ci-pack-cas.sh: GITHUB_OUTPUT is not set" >&2; exit 1; }
    echo "${gh_key}=$1" >> "$GITHUB_OUTPUT"
    exit 0
  fi
  if [ "$1" = "true" ]; then
    exit 0
  fi
  exit 1
}

if [ "$check_fresh" -eq 1 ]; then
  if [ "$allow_prewarmed" -eq 0 ] || [ "${COLD_CAS_PREWARMED:-}" != "true" ]; then
    if [ "$keep_ssa_bin" -eq 1 ]; then
      fresh="$(find "$HOME/.cache/pion/cas/ssa" "$HOME/.cache/pion/cas/bin" "$HOME/.cache/pion/cas/obj" "$HOME/.cache/pion/cas/sig" "$HOME/.cache/pion/cas/ccver" -type f \
        -newer "$RUNNER_TEMP/pion-ui-cas-start" ! -name '*.osha' -print -quit 2>/dev/null || true)"
    else
      fresh="$(find "$HOME/.cache/pion/cas/obj" "$HOME/.cache/pion/cas/sig" "$HOME/.cache/pion/cas/ccver" -type f \
        -newer "$RUNNER_TEMP/pion-ui-cas-start" ! -name '*.osha' -print -quit 2>/dev/null || true)"
    fi
    if [ -z "$fresh" ]; then
      echo "Skipping the CAS save: no row compiled since the restore"
      emit_result false
    fi
  fi
fi

# (staging dirs first: pack-ci keeps a cut run's fresh ones; no build runs now)
rm -rf "$HOME/.cache/pion/cas/ssa_tmp" "$HOME/.cache/pion/cas/ws_stage" 2>/dev/null || true
if [ "$keep_ssa_bin" -eq 1 ]; then
  pack_args=(--drop-testbin)
else
  pack_args=(--drop-ssa --drop-testbin --drop-bin)
fi
if "$PIONC" cache pack-ci "${pack_args[@]}" --used-since "$JOB_START_EPOCH" \
  --max-mb "$PION_CACHE_MAX_MB" --git-dir "$RUNNER_TEMP/pion-pack-ci-no-git"; then
  emit_result true
fi
echo "::warning title=pionc cache pack-ci failed::skipping the CAS save"
emit_result false

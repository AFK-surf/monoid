#!/usr/bin/env bash
# Check remaining time budget and pack the Windows host-build Pion CAS before
# saving. Shared by Windows host jobs in `.github/workflows/pion-ui.yml`.
#
# Required env: CAS_ARCH (win-x64|win-arm64), BUILD_OUTCOME, PION_SHA,
#               PION_LOCKS, SRC_HASH, JOB_START_EPOCH, PIONC.
# Optional env: PION_PACK_MAX_MB (default 400).
set -euo pipefail

if [ "${BUILD_OUTCOME}" != "success" ]; then
  if [ "${CAS_ARCH}" = "win-arm64" ]; then
    taskkill //F //IM pionc.exe //IM qbe.exe //IM clang.exe //IM clang++.exe //IM aarch64-pc-windows-msvc-clang.exe //IM aarch64-pc-windows-msvc-clang++.exe //IM lld-link.exe > /dev/null 2>&1 || true
  else
    taskkill //F //IM pionc.exe //IM qbe.exe //IM clang.exe //IM clang++.exe //IM lld-link.exe > /dev/null 2>&1 || true
  fi
  sleep 1
  if [ ! -f "$RUNNER_TEMP/cas-build-start" ] || [ -z "$(find ~/.cache/pion/cas -type f -newer "$RUNNER_TEMP/cas-build-start" -print -quit 2>/dev/null)" ]; then
    echo "Skipping CAS save (build failed before writing new CAS entries)"
    echo "ok=false" >> "$GITHUB_OUTPUT"
    exit 0
  fi
fi
left=$(( JOB_START_EPOCH + 174 - $(date +%s) ))
if [ "$left" -lt 15 ] || [ ! -d ~/.cache/pion/cas ]; then
  echo "Skipping CAS save (${left}s left, 15s reserve required)"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi
# `pionc cache pack-ci`: drops testbin/, testmeta/, bin/, ssa/ (its .syms sidecars stay) and killed runs'
# temporaries (pins/, ssa_tmp/, ws_stage/, *.tmp.*, adopting finished unindexed objects), never
# ~/.cache/pion/git (--git-dir names no directory). A build that passed keeps only the rows it used; a failed or
# cut one keeps older rows too, which its next round still needs. Fails closed: no unpacked save.
used_since=()
[ "${BUILD_OUTCOME}" != "success" ] || used_since=(--used-since "$JOB_START_EPOCH")
before="$(du -sh ~/.cache/pion/cas 2>/dev/null | cut -f1)"
# (staging dirs first: pack-ci keeps a cut run's fresh ones; no build runs now)
rm -rf "$HOME/.cache/pion/cas/ssa_tmp" "$HOME/.cache/pion/cas/ws_stage" 2>/dev/null || true
if ! "$PIONC" cache pack-ci --drop-ssa --drop-testbin --drop-bin ${used_since[@]+"${used_since[@]}"} \
  --max-mb "${PION_PACK_MAX_MB:-400}" --git-dir "$(cygpath -m "$RUNNER_TEMP/pion-pack-ci-no-git")"; then
  echo "::warning title=pionc cache pack-ci failed::skipping the CAS save"
  echo "ok=false" >> "$GITHUB_OUTPUT"
  exit 0
fi
after="$(du -sh ~/.cache/pion/cas 2>/dev/null | cut -f1)"
echo "Packed CAS: ${before} -> ${after} (cap ${PION_PACK_MAX_MB:-400} MB)"
left=$(( JOB_START_EPOCH + 174 - $(date +%s) ))
if [ "$left" -ge 15 ]; then
  base_key="pion-ui-cas-host-${CAS_ARCH}-v2-${PION_SHA}-${PION_LOCKS}"
  if [ "${BUILD_OUTCOME}" = "success" ]; then
    save_key="${base_key}-${SRC_HASH}"
  else
    save_key="${base_key}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
  fi
  echo "CAS save eligible (${left}s left; key=${save_key}; uploads on main/workflow_dispatch/schedule or cold same-repo PR)"
  echo "ok=true" >> "$GITHUB_OUTPUT"
  echo "key=$save_key" >> "$GITHUB_OUTPUT"
else
  echo "Skipping CAS save (${left}s left, 15s reserve required)"
  echo "ok=false" >> "$GITHUB_OUTPUT"
fi

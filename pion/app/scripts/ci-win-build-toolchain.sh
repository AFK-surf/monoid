#!/usr/bin/env bash
# Build the pinned Pion toolchain (MinGW-w64) and check out git dependencies on
# Windows cache misses. Shared by Windows jobs in `.github/workflows/pion-ui.yml`.
#
# Required env: PION_SHA, USE_SEED, INVAR_HIT, DEPS_MATCHED_KEY, DEPS_HIT.
# Optional env: PION_TOKEN.
set -euo pipefail

# build-qbe.sh times itself with python3; the image has python.exe only.
if ! command -v python3 >/dev/null 2>&1; then
  mkdir -p "$RUNNER_TEMP/shim"
  printf '#!/bin/sh\nexec python "$@"\n' > "$RUNNER_TEMP/shim/python3"
  chmod +x "$RUNNER_TEMP/shim/python3"
  echo "$RUNNER_TEMP/shim" >> "$GITHUB_PATH"
  export PATH="$RUNNER_TEMP/shim:$PATH"
fi
PREFIX="$HOME/.cache/pion-ui-toolchain-win/${PION_SHA}"
if [ "${INVAR_HIT}" = true ] && [ "${DEPS_HIT}" = true ]; then
  rc_fw=0
  python pion/app/scripts/win_git_cache.py finish-warm \
    --prefix "$PREFIX" --exe .exe --check-prefix \
    --invar-hit true --deps-matched-key "${DEPS_MATCHED_KEY}" \
    --github-env "$GITHUB_ENV" || rc_fw=$?
  if [ "$rc_fw" -eq 0 ]; then
    "$PREFIX/bin/pionc.exe" --version
    exit 0
  fi
  if [ "$rc_fw" -ne 10 ]; then
    exit "$rc_fw"
  fi
fi
. .github/ensure-win-unzip.sh
if [ -n "${PION_TOKEN:-}" ]; then
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
  GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$PION_TOKEN" | base64 | tr -d '\n\r')"
  export GIT_CONFIG_VALUE_0
fi
if ! sh pion/app/scripts/check-toolchain.sh --prefix-ready "$PREFIX" --exe .exe; then
  T_B0="$(date +%s)"
  MINGW_GCC=""
  for g in /c/mingw64/bin/gcc.exe /c/msys64/ucrt64/bin/gcc.exe /c/msys64/mingw64/bin/gcc.exe; do
    if [ -x "$g" ]; then MINGW_GCC="$g"; break; fi
  done
  test -n "$MINGW_GCC"
  export PATH="$(dirname "$MINGW_GCC"):$PATH"
  gcc --version | head -n 1
  PION_SRC="$RUNNER_TEMP/pion-src"
  mkdir -p "$PION_SRC"
  git -C "$PION_SRC" init -q
  git -C "$PION_SRC" remote add origin https://github.com/AFK-surf/pion.git
  git -C "$PION_SRC" fetch -q --depth 1 origin "${PION_SHA}"
  git -C "$PION_SRC" checkout -q FETCH_HEAD
  SEED_FLAG=""
  if [ "${USE_SEED}" = "true" ]; then
    SEED_FLAG="--use-seed"
  fi
  # shellcheck disable=SC2086
  sh pion/app/scripts/ci_build_pion_toolchain.sh "$PION_SRC" "$PREFIX" $SEED_FLAG
  if ! sh pion/app/scripts/check-toolchain.sh --prefix-ready "$PREFIX" --exe .exe; then
    echo "ci-win-build-toolchain.sh: toolchain at $PREFIX is incomplete after install" >&2
    exit 1
  fi
  echo "Phase Windows pionc toolchain build: $(( $(date +%s) - T_B0 ))s"
fi
T_G0="$(date +%s)"
python pion/app/scripts/win_git_cache.py finish-warm \
  --prefix "$PREFIX" --exe .exe \
  --invar-hit "${INVAR_HIT}" --deps-matched-key "${DEPS_MATCHED_KEY}" \
  --github-env "$GITHUB_ENV"
if [ "${INVAR_HIT}" != true ] || [ "${DEPS_HIT}" != true ]; then
  bash scripts/pion-fetch-retry.sh "$PREFIX/bin/pionc.exe" --locked pion/app > /dev/null
  bash scripts/pion-fetch-retry.sh "$PREFIX/bin/pionc.exe" --locked pion/ui > /dev/null
  echo "Phase Windows publish and locked fetch: $(( $(date +%s) - T_G0 ))s"
fi
"$PREFIX/bin/pionc.exe" --version

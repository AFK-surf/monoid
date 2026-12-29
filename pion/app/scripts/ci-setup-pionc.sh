#!/bin/sh
# Configure git auth and build the pinned pionc toolchain on a cache miss.
# Shared by Linux jobs in `.github/workflows/pion-ui.yml`.
#
# Usage:
#   sh pion/app/scripts/ci-setup-pionc.sh <pion_sha> <use_seed> <toolchain_hit> [prefix] [--export-rt-dir]
set -eu

if [ $# -lt 3 ]; then
  echo "usage: $0 <pion_sha> <use_seed> <toolchain_hit> [prefix] [--export-rt-dir]" >&2
  exit 64
fi

pion_sha="$1"
use_seed="$2"
toolchain_hit="$3"
shift 3

prefix="$HOME/.cache/pion-ui-toolchain/$pion_sha"
if [ $# -gt 0 ] && [ "$1" != "--export-rt-dir" ]; then
  prefix="$1"
  shift
fi

export_rt_dir=0
while [ $# -gt 0 ]; do
  case "$1" in
    --export-rt-dir) export_rt_dir=1 ;;
    *)
      echo "ci-setup-pionc.sh: unknown flag: $1" >&2
      exit 64
      ;;
  esac
  shift
done

if [ -n "${PION_TOKEN:-}" ]; then
  auth_b64="$(printf 'x-access-token:%s' "$PION_TOKEN" | base64 | tr -d '\n\r')"
  git config --global http.https://github.com/.extraheader "AUTHORIZATION: basic $auth_b64"
fi
if ! sh pion/app/scripts/check-toolchain.sh --prefix-ready "$prefix"; then
  pion_src="$RUNNER_TEMP/pion-src"
  mkdir -p "$pion_src"
  git -C "$pion_src" init -q
  git -C "$pion_src" remote add origin https://github.com/AFK-surf/pion.git
  git -C "$pion_src" fetch --depth 1 origin "$pion_sha"
  git -C "$pion_src" checkout -q FETCH_HEAD
  seed_flag=""
  if [ "$use_seed" = "true" ]; then
    seed_flag="--use-seed"
  fi
  # shellcheck disable=SC2086
  sh pion/app/scripts/ci_build_pion_toolchain.sh "$pion_src" "$prefix" $seed_flag
  rm -rf "$pion_src"
  if ! sh pion/app/scripts/check-toolchain.sh --prefix-ready "$prefix"; then
    echo "ci-setup-pionc.sh: toolchain at $prefix is incomplete after install" >&2
    exit 1
  fi
fi
if [ "$export_rt_dir" -eq 1 ]; then
  echo "PIONC=$prefix/bin/pionc" >> "$GITHUB_ENV"
  echo "PION_RT_DIR=$prefix/share/pion/runtime" >> "$GITHUB_ENV"
else
  echo "$prefix/bin" >> "$GITHUB_PATH"
  echo "PIONC=$prefix/bin/pionc" >> "$GITHUB_ENV"
fi

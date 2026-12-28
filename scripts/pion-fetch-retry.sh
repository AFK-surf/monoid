#!/usr/bin/env bash
# Retry a networked `pionc fetch` with per-attempt timeout and Git HTTP low-speed bounds so a single stalled
# `git-remote-https` connection (such as a cold `invar` pin bump) cannot hang past a 3-minute job limit.
set -euo pipefail

pionc_bin="${1:-}"
if [ -z "$pionc_bin" ]; then
  echo "pion-fetch-retry.sh: usage: pion-fetch-retry.sh <pionc-bin> [fetch-args...]" >&2
  exit 2
fi
shift

if ! command -v "$pionc_bin" >/dev/null 2>&1; then
  echo "pion-fetch-retry.sh: pionc executable not found: $pionc_bin" >&2
  exit 2
fi

for arg in "$@"; do
  case "$arg" in
    --offline|--offline=*)
      echo "pion-fetch-retry.sh: --offline does not use the network; invoke $pionc_bin fetch directly" >&2
      exit 2
      ;;
  esac
done

export GIT_HTTP_LOW_SPEED_LIMIT="${GIT_HTTP_LOW_SPEED_LIMIT:-1024}"
export GIT_HTTP_LOW_SPEED_TIME="${GIT_HTTP_LOW_SPEED_TIME:-20}"

timeout_sec="${PION_FETCH_TIMEOUT_SEC:-30}"
# Seconds to wait before each retry (a test sets 0s); three attempts in all.
read -r -a delays <<< "${PION_FETCH_RETRY_DELAYS:-2 4}"

has_timeout=0
if command -v timeout >/dev/null 2>&1; then
  has_timeout=1
else
  echo "pion-fetch-retry.sh: warning: timeout command not found; running without per-attempt timeout" >&2
fi

out=""
cleanup() {
  if [ -n "$out" ]; then
    rm -f -- "$out"
  fi
}
trap cleanup EXIT

attempt=1
while :; do
  # Buffer each attempt's stdout separately so a truncated attempt cannot corrupt a later retry's output (e.g. JSON).
  next_out="$(mktemp)"
  if [ -n "$out" ]; then
    rm -f -- "$out"
  fi
  out="$next_out"
  status=0
  if [ "$has_timeout" -eq 1 ]; then
    timeout -k 5 "$timeout_sec" "$pionc_bin" fetch "$@" >"$out" || status=$?
  else
    "$pionc_bin" fetch "$@" >"$out" || status=$?
  fi
  if [ "$status" -eq 0 ]; then
    cat -- "$out"
    exit 0
  fi
  if [ "$attempt" -gt "${#delays[@]}" ]; then
    cat -- "$out"
    echo "pion-fetch-retry.sh: $pionc_bin fetch $* failed (exit $status) after $attempt attempts" >&2
    exit "$status"
  fi
  delay=${delays[$((attempt - 1))]}
  echo "pion-fetch-retry.sh: $pionc_bin fetch $* failed (exit $status), attempt $attempt; retrying in ${delay}s" >&2
  sleep "$delay"
  attempt=$((attempt + 1))
done

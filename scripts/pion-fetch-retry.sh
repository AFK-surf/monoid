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

# Scope read-only credentials strictly to private AFK-surf/skydive.git without polluting global github.com/.
skydive_tok="${SKYDIVE_RELEASE_TOKEN:-${SKYDIVE_TOKEN:-${PION_TOKEN:-}}}"
unset SKYDIVE_RELEASE_TOKEN SKYDIVE_TOKEN
if [ -n "$skydive_tok" ]; then
  [ "${GITHUB_ACTIONS:-}" != "true" ] || echo "::add-mask::$skydive_tok"
  skydive_auth="$(printf 'x-access-token:%s' "$skydive_tok" | base64 | tr -d '\r\n')"
  unset skydive_tok
  [ "${GITHUB_ACTIONS:-}" != "true" ] || echo "::add-mask::$skydive_auth"
  skydive_cfg_idx="${GIT_CONFIG_COUNT:-0}"
  # Empty value clears any less-specific inherited extraheader (e.g., global github.com/ PION_TOKEN) for this URL only.
  export "GIT_CONFIG_KEY_${skydive_cfg_idx}=http.https://github.com/AFK-surf/skydive.git.extraheader"
  export "GIT_CONFIG_VALUE_${skydive_cfg_idx}="
  skydive_cfg_idx="$((skydive_cfg_idx + 1))"
  export "GIT_CONFIG_KEY_${skydive_cfg_idx}=http.https://github.com/AFK-surf/skydive.git.extraheader"
  export "GIT_CONFIG_VALUE_${skydive_cfg_idx}=AUTHORIZATION: basic ${skydive_auth}"
  export GIT_CONFIG_COUNT="$((skydive_cfg_idx + 1))"
  unset skydive_auth skydive_cfg_idx
fi

timeout_sec="${PION_FETCH_TIMEOUT_SEC:-30}"
# Seconds to wait before each retry (a test sets 0s); three attempts in all.
read -r -a delays <<< "${PION_FETCH_RETRY_DELAYS:-2 4}"

has_timeout=0
if command -v timeout >/dev/null 2>&1; then
  has_timeout=1
else
  echo "pion-fetch-retry.sh: warning: timeout command not found; running without per-attempt timeout" >&2
fi

attempt=1
while :; do
  status=0
  if [ "$has_timeout" -eq 1 ]; then
    timeout -k 5 "$timeout_sec" "$pionc_bin" fetch "$@" || status=$?
  else
    "$pionc_bin" fetch "$@" || status=$?
  fi
  [ "$status" -ne 0 ] || exit 0
  if [ "$attempt" -gt "${#delays[@]}" ]; then
    echo "pion-fetch-retry.sh: $pionc_bin fetch $* failed (exit $status) after $attempt attempts" >&2
    exit "$status"
  fi
  delay=${delays[$((attempt - 1))]}
  echo "pion-fetch-retry.sh: $pionc_bin fetch $* failed (exit $status), attempt $attempt; retrying in ${delay}s" >&2
  sleep "$delay"
  attempt=$((attempt + 1))
done

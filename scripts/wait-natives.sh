#!/usr/bin/env bash
# Waits for missing station native archives to appear in the R2 store or GitHub release.
# Optional --ready-dir and --platforms emit <platform>.ready as soon as each platform has no remaining missing entries,
# .done on success, and .failed on any error, signal, liveness failure, or timeout so concurrent packers never hang.
set -euo pipefail

deadline=
ready_dir=
platforms_arg=
poll_interval=2
grace=30
liveness_interval=15

while [ "$#" -gt 0 ]; do
  case "$1" in
    --deadline)
      deadline=${2:?missing value for --deadline}
      shift 2
      ;;
    --ready-dir)
      ready_dir=${2:?missing value for --ready-dir}
      shift 2
      ;;
    --platforms)
      platforms_arg=${2:?missing value for --platforms}
      shift 2
      ;;
    --poll-interval)
      poll_interval=${2:?missing value for --poll-interval}
      shift 2
      ;;
    --grace)
      grace=${2:?missing value for --grace}
      shift 2
      ;;
    --liveness-interval)
      liveness_interval=${2:?missing value for --liveness-interval}
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "wait-natives.sh: unknown option: $1" >&2
      exit 2
      ;;
    *)
      break
      ;;
  esac
done

case "${deadline:-}" in
  ''|*[!0-9]*) echo "wait-natives.sh: --deadline must be a Unix epoch in seconds" >&2; exit 2 ;;
esac
for pair in "poll-interval:$poll_interval" "grace:$grace" "liveness-interval:$liveness_interval"; do
  name=${pair%%:*}
  val=${pair#*:}
  case "$val" in
    ''|*[!0-9]*) echo "wait-natives.sh: --$name must be a non-negative integer" >&2; exit 2 ;;
  esac
done

targets=("$@")
platforms=()
if [ -n "$platforms_arg" ]; then
  read -ra platforms <<< "$platforms_arg"
fi

mark_file() {
  local dest=$1 tmp
  tmp="$ready_dir/.tmp.$$.$RANDOM"
  : > "$tmp"
  mv -f "$tmp" "$dest"
}

done_ok=0
cleanup() {
  local rc=$?
  if [ -n "$ready_dir" ] && [ "$done_ok" != 1 ]; then
    mark_file "$ready_dir/.failed" 2>/dev/null || true
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -n "$ready_dir" ]; then
  mkdir -p "$ready_dir"
  rm -f "$ready_dir/.done" "$ready_dir/.failed"
  for p in ${platforms[@]+"${platforms[@]}"}; do
    rm -f "$ready_dir/$p.ready"
  done
fi

remaining=(${targets[@]+"${targets[@]}"})

mark_ready_platforms() {
  [ -n "$ready_dir" ] || return 0
  local p spec has_missing
  for p in ${platforms[@]+"${platforms[@]}"}; do
    [ -e "$ready_dir/$p.ready" ] && continue
    has_missing=0
    for spec in ${remaining[@]+"${remaining[@]}"}; do
      case "$spec" in
        *:"$p") has_missing=1; break ;;
      esac
    done
    if [ "$has_missing" = 0 ]; then
      mark_file "$ready_dir/$p.ready"
      echo "native archives ready for $p"
    fi
  done
}

read_missing() {
  local out line
  out=$(node scripts/native.ts missing "${remaining[@]}")
  remaining=()
  if [ -n "$out" ]; then
    while IFS= read -r line; do
      line=${line%$'\r'}
      [ -n "$line" ] && remaining+=("$line")
    done <<< "$out"
  fi
}

mark_ready_platforms
if [ "${#remaining[@]}" -eq 0 ]; then
  [ -z "$ready_dir" ] || mark_file "$ready_dir/.done"
  done_ok=1
  echo "all required station native archives are published"
  exit 0
fi

t0=$(date +%s)
last_liveness=0
while :; do
  read_missing
  mark_ready_platforms
  if [ "${#remaining[@]}" -eq 0 ]; then
    [ -z "$ready_dir" ] || mark_file "$ready_dir/.done"
    done_ok=1
    echo "all required station native archives are published"
    exit 0
  fi
  now=$(date +%s)
  if [ $(( now - t0 )) -ge "$grace" ] && [ $(( now - last_liveness )) -ge "$liveness_interval" ]; then
    last_liveness=$now
    pipe_json=$(gh api "repos/${GITHUB_REPOSITORY:?missing GITHUB_REPOSITORY}/actions/workflows/pipeline.yml/runs?branch=main&event=schedule&per_page=5" 2>/dev/null || true)
    mn_json=$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/main-natives-linux.yml/runs?branch=main&per_page=5" 2>/dev/null || true)
    if [ -n "$pipe_json" ] && [ -n "$mn_json" ]; then
      pipe_active=$(printf '%s' "$pipe_json" | jq -r '[.workflow_runs[]? | select(.status == "queued" or .status == "in_progress" or .status == "waiting" or .status == "pending" or .status == "requested")] | length' 2>/dev/null || echo 1)
      mn_active=$(printf '%s' "$mn_json" | jq -r '[.workflow_runs[]? | select(.status == "queued" or .status == "in_progress" or .status == "waiting" or .status == "pending" or .status == "requested")] | length' 2>/dev/null || echo 1)
      if [ "$pipe_active" = 0 ] && [ "$mn_active" = 0 ]; then
        read_missing
        mark_ready_platforms
        if [ "${#remaining[@]}" -eq 0 ]; then
          [ -z "$ready_dir" ] || mark_file "$ready_dir/.done"
          done_ok=1
          echo "all required station native archives are published"
          exit 0
        fi
        pipe_sha=$(printf '%s' "$pipe_json" | jq -r --arg sha "${GITHUB_SHA:-}" '[.workflow_runs[]? | select(.head_sha == $sha) | "\(.id):\(.status)/\(.conclusion // "none")"][0] // "none"' 2>/dev/null || echo unknown)
        mn_sha=$(printf '%s' "$mn_json" | jq -r --arg sha "${GITHUB_SHA:-}" '[.workflow_runs[]? | select(.head_sha == $sha) | "\(.id):\(.status)/\(.conclusion // "none")"][0] // "none"' 2>/dev/null || echo unknown)
        echo "::error::no active main native publisher remains (pipeline=$pipe_sha, main-natives-linux=$mn_sha) and station native archives are still missing: ${remaining[*]}"
        exit 1
      fi
    fi
  fi
  rem=$(( deadline - 10 - $(date +%s) ))
  if [ "$rem" -le 0 ]; then
    echo "::error::timed out waiting for station native archives: ${remaining[*]}"
    exit 1
  fi
  echo "waiting for remaining station native archives (${rem}s left): ${remaining[*]}"
  sleep $(( rem < poll_interval ? rem : poll_interval ))
done

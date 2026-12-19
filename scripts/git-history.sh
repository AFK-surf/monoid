#!/usr/bin/env bash
# Deepen a normal shallow checkout with commit and tree objects only. Its HEAD blobs are already local, so checkout
# never has to fetch them through Git's unbounded promisor path. Pass --tags when tags (e.g. deployed/beta) are needed.
set -euo pipefail
tags=--no-tags
refs=("HEAD")
for r in "$@"; do
  if [ "$r" = --tags ]; then tags=--tags; continue; fi
  refs+=("+refs/heads/$r:refs/remotes/origin/$r")
done
git_bin="${GIT_BIN:-git}"
timeout_sec="${GIT_HISTORY_TIMEOUT_SEC:-45}"
script_dir="$(cd "$(dirname "$0")" && pwd)"
with_timeout=""
if [ -f "$script_dir/with-timeout.sh" ]; then
  with_timeout="script"
elif command -v timeout >/dev/null 2>&1; then
  with_timeout="cmd"
else
  echo "git-history.sh: warning: neither with-timeout.sh nor timeout found; running without per-attempt timeout" >&2
fi
run_git() {
  if [ "$with_timeout" = "script" ]; then
    bash "$script_dir/with-timeout.sh" "$timeout_sec" "$git_bin" -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 "$@"
  elif [ "$with_timeout" = "cmd" ]; then
    timeout -k 5 "$timeout_sec" "$git_bin" -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 "$@"
  else
    "$git_bin" -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 "$@"
  fi
}
# Seconds to wait before each retry (a test sets 0s); three attempts in all.
delays_raw="${GIT_HISTORY_RETRY_DELAYS:-2 4}"
delays=()
delay_count=0
for d in $delays_raw; do
  delays+=("$d")
  delay_count=$((delay_count + 1))
done
attempt=1
while :; do
  shallow=()
  [ ! -f "$("$git_bin" rev-parse --git-dir)/shallow" ] || shallow=(--unshallow)
  status=0
  # Bash 3.2 with nounset treats an empty array expansion as unbound.
  run_git fetch -q ${shallow[@]+"${shallow[@]}"} --filter=blob:none "$tags" origin "${refs[@]}" || status=$?
  if [ "$status" -eq 0 ]; then
    # A queue base can be outside the history of the current main ref.
    if [[ "${PLAN_RANGE:-}" != *..* ]] || "$git_bin" cat-file -e "${PLAN_RANGE%%..*}^{commit}" 2>/dev/null; then
      exit 0
    fi
    run_git fetch -q --no-tags --depth=1 origin "${PLAN_RANGE%%..*}" || status=$?
    if [ "$status" -eq 0 ]; then
      exit 0
    fi
  fi
  if [ "$attempt" -gt "$delay_count" ]; then
    echo "git-history.sh: git fetch failed (exit $status) after $attempt attempts" >&2
    exit "$status"
  fi
  delay="${delays[$((attempt - 1))]}"
  echo "git-history.sh: git fetch failed (exit $status), attempt $attempt; retrying in ${delay}s" >&2
  sleep "$delay"
  attempt=$((attempt + 1))
done

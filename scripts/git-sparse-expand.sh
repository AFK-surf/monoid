#!/usr/bin/env bash
# Widen (or drop) a sparse checkout of a blobless clone: `git sparse-checkout set|add|disable` fetches the newly
# included blobs through Git's lazy promisor path, which has no retries of its own, so one GitHub reset
# (`curl 56 ... recv error`) fails the job. Retry it the way scripts/git-history.sh retries its fetch.
set -euo pipefail
case "${1:-}" in
  set|add|disable) ;;
  *) echo "git-sparse-expand.sh: usage: git-sparse-expand.sh set|add|disable [path...]" >&2; exit 2 ;;
esac
git_bin="${GIT_BIN:-git}"
timeout_sec="${GIT_SPARSE_TIMEOUT_SEC:-45}"
script_dir="$(cd "$(dirname "$0")" && pwd)"
with_timeout=""
if [ -f "$script_dir/with-timeout.sh" ]; then
  with_timeout="script"
elif command -v timeout >/dev/null 2>&1; then
  with_timeout="cmd"
else
  echo "git-sparse-expand.sh: warning: neither with-timeout.sh nor timeout found; running without per-attempt timeout" >&2
fi
# Seconds to wait before each retry (a test sets 0s); three attempts in all.
delays_raw="${GIT_SPARSE_RETRY_DELAYS:-2 4}"
delays=()
delay_count=0
for d in $delays_raw; do
  delays+=("$d")
  delay_count=$((delay_count + 1))
done
attempt=1
while :; do
  status=0
  if [ "$with_timeout" = "script" ]; then
    bash "$script_dir/with-timeout.sh" "$timeout_sec" "$git_bin" -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 sparse-checkout "$@" || status=$?
  elif [ "$with_timeout" = "cmd" ]; then
    timeout -k 5 "$timeout_sec" "$git_bin" -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 sparse-checkout "$@" || status=$?
  else
    "$git_bin" -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 sparse-checkout "$@" || status=$?
  fi
  [ "$status" -ne 0 ] || exit 0
  if [ "$attempt" -gt "$delay_count" ]; then
    echo "git-sparse-expand.sh: git sparse-checkout $1 failed (exit $status) after $attempt attempts" >&2
    exit "$status"
  fi
  delay="${delays[$((attempt - 1))]}"
  echo "git-sparse-expand.sh: git sparse-checkout $1 failed (exit $status), attempt $attempt; retrying in ${delay}s" >&2
  sleep "$delay"
  attempt=$((attempt + 1))
done

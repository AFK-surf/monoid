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
# Seconds to wait before each retry (a test sets 0s); three attempts in all.
read -r -a delays <<< "${GIT_SPARSE_RETRY_DELAYS:-2 4}"
attempt=1
while :; do
  status=0
  "$git_bin" -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 sparse-checkout "$@" || status=$?
  [ "$status" -ne 0 ] || exit 0
  if [ "$attempt" -gt "${#delays[@]}" ]; then
    echo "git-sparse-expand.sh: git sparse-checkout $1 failed (exit $status) after $attempt attempts" >&2
    exit "$status"
  fi
  delay=${delays[$((attempt - 1))]}
  echo "git-sparse-expand.sh: git sparse-checkout $1 failed (exit $status), attempt $attempt; retrying in ${delay}s" >&2
  sleep "$delay"
  attempt=$((attempt + 1))
done

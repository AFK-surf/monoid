#!/usr/bin/env bash
# Linux signal tests only. Never fall back to the host PID namespace.
set -euo pipefail
uid=$(id -u)
gid=$(id -g)
check='
  test "$$" = 1
  test "$(id -u)" = "$1"
  test "$(id -g)" = "$2"
  shift 2
  id -u
  ps -ef
  "$@"
  :
'
if [[ ${GITHUB_ACTIONS:-} == true && ${CI_RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  # Ubuntu hosted runners restrict uid_map. Mount before dropping privileges.
  exec sudo -n -E unshare --pid --fork --mount-proc --mount bash -euc '
    mount -t tmpfs -o mode=1777 tmpfs /tmp
    uid=$1 gid=$2 path=$3 home=$4 check=$5
    shift 5
    exec setpriv --reuid="$uid" --regid="$gid" --clear-groups \
      env PATH="$path" HOME="$home" TMPDIR=/tmp bash -euc "$check" -- "$uid" "$gid" "$@"
  ' -- "$uid" "$gid" "$PATH" "$HOME" "$check" "$@"
fi
exec unshare --user --map-current-user --pid --fork --mount-proc bash -euc "$check" -- "$uid" "$gid" "$@"

#!/usr/bin/env bash
# Print a private directory for SQLite scratch files only if parity_cli can run there.
# The caller removes it. No output means to keep the original TMPDIR.
#
# `ci-node-tmp.sh --leave DIR PID...` is a step's way out (its EXIT trap). A PID is taken only while it is still a
# child of the calling shell; it and everything under it are each known by (PID, start time) from /proc, and a signal
# goes only to one whose start time still matches, so a PID that ended and was given to another process is never hit.
# Each is sent TERM (descendants forked meanwhile are found again and sent it too), those left after 2 s KILL, and DIR
# is removed once none is left to write in it. What could not be stopped or removed is warned about; the step's own
# exit status stands. A step ending normally has waited for all its PIDs, so nothing is waited for then. An empty DIR
# only stops them.
set -euo pipefail
if [ "${1:-}" = --leave ]; then
  dir="${2:-}"
  shift 2 || shift $#
  declare -A born=()
  fresh=()
  # "state ppid starttime" of a process (/proc/<pid>/stat fields 3, 4 and 22).
  stat_of() {
    local s
    s="$(cat /proc/"$1"/stat 2>/dev/null)" || return 1
    s="${s##*) }"
    # shellcheck disable=SC2086 # (split into the stat fields)
    set -- $s
    [ $# -ge 20 ] || return 1
    printf '%s %s %s\n' "$1" "$2" "${20}"
  }
  alive() {
    local st pp t
    read -r st pp t < <(stat_of "$1") || return 1
    [ "$st" != Z ] && [ "$t" = "${born[$1]}" ]
  }
  # Takes in the children of every known process still alive, to its leaves; the new ones are left in fresh.
  rescan() {
    local p c st pp t again=1
    fresh=()
    while [ "$again" = 1 ]; do
      again=0
      for p in "${!born[@]}"; do
        alive "$p" || continue
        # shellcheck disable=SC2013 # (space-separated PIDs, one line per thread)
        for c in $(cat /proc/"$p"/task/*/children 2>/dev/null); do
          [ -z "${born[$c]+x}" ] && [ "$c" -gt 1 ] 2>/dev/null || continue
          read -r st pp t < <(stat_of "$c") || continue
          [ "$pp" = "$p" ] && [ "$st" != Z ] || continue
          born[$c]=$t
          fresh+=("$c")
          again=1
        done
      done
    done
  }
  signal() {
    local sig=$1 p
    shift
    for p in "$@"; do alive "$p" && kill -"$sig" "$p" 2>/dev/null || true; done
  }
  running() {
    local p
    for p in "${!born[@]}"; do alive "$p" && return 0; done
    return 1
  }
  for p in "$@"; do
    [ "$p" -gt 1 ] 2>/dev/null || continue
    read -r st pp t < <(stat_of "$p") || continue
    [ "$pp" = "$PPID" ] && [ "$st" != Z ] && born[$p]=$t
  done
  # Children are read before anyone is signalled: a parent ending first would hand them to init.
  rescan
  signal TERM "${!born[@]}"
  [ -n "$dir" ] || exit 0
  deadline=$((SECONDS + 2))
  while running && [ "$SECONDS" -lt "$deadline" ]; do
    sleep 0.1
    rescan
    signal TERM ${fresh[@]+"${fresh[@]}"}
  done
  if running; then
    rescan
    signal KILL "${!born[@]}"
    deadline=$((SECONDS + 1))
    while running && [ "$SECONDS" -lt "$deadline" ]; do
      sleep 0.1
      rescan
      signal KILL ${fresh[@]+"${fresh[@]}"}
    done
  fi
  left=()
  for p in "${!born[@]}"; do alive "$p" && left+=("$p"); done
  [ ${#left[@]} -eq 0 ] || echo "::warning::ci-node-tmp.sh --leave: still running: ${left[*]}"
  rm -rf "$dir" 2>/dev/null || { sleep 0.2; rm -rf "$dir" 2>/dev/null || true; }
  [ ! -e "$dir" ] || echo "::warning::ci-node-tmp.sh --leave: could not remove $dir"
  exit 0
fi
[ -d /dev/shm ] || exit 0
[ "$(df -Pk /dev/shm 2>/dev/null | awk 'NR == 2 { print $4 }')" -ge 1048576 ] 2>/dev/null || exit 0
dir="$(mktemp -d /dev/shm/pion-client-core-node.XXXXXX 2>/dev/null)" || exit 0
if cp /bin/true "$dir/exec-probe" 2>/dev/null && "$dir/exec-probe" 2>/dev/null; then
  rm -f "$dir/exec-probe" 2>/dev/null || true
  printf '%s\n' "$dir"
else
  rm -rf "$dir" 2>/dev/null || true
fi

#!/usr/bin/env bash
# Deepen a normal shallow checkout with commit and tree objects only. Its HEAD blobs are already local, so checkout
# never has to fetch them through Git's unbounded promisor path. Pass --tags when tags (e.g. deployed/beta) are needed.
set -euo pipefail
# --bounded main is only for temporary checkouts that compare endpoints. --undone main fetches enough shallow history
# for scripts/undone.sh (strictly older than base_ct - 2d at every boundary reachable from the merge base) and falls
# back to full history when that proof fails or changelog inputs changed. Counts, path logs and history scans need the
# default full history. PLAN_RANGE names the exact endpoints when a plan supplied them.
bounded=false
undone=false
if [ "${1:-}" = --bounded ]; then
  shift
  if [ "$#" = 1 ] && [ "$1" = main ]; then bounded=true; fi
elif [ "${1:-}" = --undone ]; then
  shift
  if [ "$#" = 1 ] && [ "$1" = main ]; then undone=true; fi
fi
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
# Exit 124 means the timeout already killed git's whole process tree, so a shallow.lock it held is stale and would
# fail every retry with "File exists". Any other status may come from a lock another live git holds: leave it.
run_fetch() {
  local status=0 lock
  run_git fetch "$@" || status=$?
  if [ "$status" -eq 124 ] && lock=$("$git_bin" rev-parse --git-path shallow.lock 2>/dev/null) && [ -e "$lock" ]; then
    rm -f "$lock" 2>/dev/null || echo "git-history.sh: warning: could not remove stale $lock" >&2
  fi
  return "$status"
}
# A hidden parent can change the merge base only if its shallow tip is reachable from either side
# outside the base's own ancestry. Walk both sides, including second parents, before trusting the base.
check_diff() {
  "$git_bin" cat-file -e "$1^{commit}" && "$git_bin" cat-file -e "$1^{tree}" &&
    "$git_bin" diff --no-renames --name-only "$1" "$head" > /dev/null
}
check_history() {
  local base outside tip
  "$git_bin" cat-file -e "$head^{tree}" || return 1
  base=$("$git_bin" merge-base origin/main "$head") || return 1
  if [ -s "$boundary" ]; then
    outside=$("$git_bin" rev-list origin/main "$head" "^$base") || return 1
    while read -r tip; do
      case "$outside" in *"$tip"*) return 1 ;; esac
    done < "$boundary"
  fi
  check_diff "$base" || return 1
  if [ -n "$left" ]; then
    [ "$("$git_bin" rev-parse --verify "$right^{commit}")" = "$head" ] && check_diff "$left"
  fi
}
check_undone_history() {
  local base base_ct cutoff base_revs reachable rc tip_meta tip tip_ct diff_files left_files
  check_history || return 1
  base=$("$git_bin" merge-base origin/main "$head") || return 1
  diff_files=$("$git_bin" diff --no-renames --name-only "$base" "$head") || return 1
  if printf '%s\n' "$diff_files" | grep -qE '^(docs/releases/|scripts/changelog\.ts$)'; then return 1; fi
  if [ -n "$left" ] && [ "$left" != HEAD^1 ]; then
    left_files=$("$git_bin" diff --no-renames --name-only "$left" "$head") || return 1
    if printf '%s\n' "$left_files" | grep -qE '^(docs/releases/|scripts/changelog\.ts$)'; then return 1; fi
  fi
  [ -s "$boundary" ] || return 0
  base_ct=$("$git_bin" log -1 --format=%ct "$base") || return 1
  case "$base_ct" in ''|*[!0-9-]*) return 1 ;; esac
  cutoff=$(( base_ct - 2 * 86400 ))
  base_revs=$("$git_bin" rev-list "$base") || return 1
  if reachable=$(grep -Fxf "$boundary" <<< "$base_revs"); then
    :
  else
    rc=$?
    [ "$rc" -eq 1 ] || return 1
    return 0
  fi
  tip_meta=$("$git_bin" log --no-walk=unsorted --format='%H %ct' --stdin <<< "$reachable") || return 1
  while read -r tip tip_ct; do
    [ -n "$tip" ] || continue
    case "$tip_ct" in ''|*[!0-9-]*) return 1 ;; esac
    [ "$tip_ct" -lt "$cutoff" ] || return 1
    "$git_bin" cat-file -e "$tip^{tree}" || return 1
  done <<< "$tip_meta"
}
if "$bounded" || "$undone"; then
  head=$("$git_bin" rev-parse --verify HEAD)
  refs[0]=$head
  boundary=$("$git_bin" rev-parse --git-path shallow)
  left= right=
  case "${PLAN_RANGE:-}" in
    all|'') ;;
    *..*) left=${PLAN_RANGE%%..*}; right=${PLAN_RANGE#*..}
      [[ ( "$left" = HEAD^1 || "$left" =~ ^[0-9a-f]{40}$ ) && ( "$right" = HEAD || "$right" =~ ^[0-9a-f]{40}$ ) ]] || exit 1 ;;
    *) exit 1 ;;
  esac
  if "$bounded"; then
    # Word checks compare the range via its merge base. A visible left tree alone is insufficient.
    if [ -s "$boundary" ]; then
      if run_fetch -q --depth=64 --filter=blob:none --no-tags origin "${refs[@]}" &&
         GIT_NO_LAZY_FETCH=1 check_history 2>/dev/null &&
         { [ "${GIT_HISTORY_REQUIRE_ANCESTOR:-}" != 1 ] || GIT_NO_LAZY_FETCH=1 "$git_bin" merge-base --is-ancestor "$left" "$head" 2>/dev/null; }; then
        echo "git-history.sh: verified endpoints at depth 64 (${SECONDS}s)"
        exit 0
      fi
      echo "git-history.sh: depth 64 insufficient, fetching full history" >&2
    fi
  elif [ "${GITHUB_REF:-}" != refs/heads/main ] && [ "${PLAN_RANGE:-}" != all ] && [ -s "$boundary" ]; then
    shallow_since="${GIT_HISTORY_UNDONE_SINCE:-5 days ago}"
    if run_fetch -q --shallow-since="$shallow_since" --filter=blob:none --no-tags origin "${refs[@]}" &&
       GIT_NO_LAZY_FETCH=1 check_undone_history 2>/dev/null; then
      echo "git-history.sh: verified undone window since $shallow_since (${SECONDS}s)"
      exit 0
    fi
    echo "git-history.sh: shallow window insufficient for undone, fetching full history" >&2
  fi
fi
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
  run_fetch -q ${shallow[@]+"${shallow[@]}"} --filter=blob:none "$tags" origin "${refs[@]}" || status=$?
  if [ "$status" -eq 0 ] && { "$bounded" || "$undone"; }; then
    if [ -n "$left" ] && [ "$left" != HEAD^1 ] && ! "$git_bin" cat-file -e "$left^{commit}" 2>/dev/null; then
      run_fetch -q --no-tags --filter=blob:none --depth=1 origin "$left" || status=$?
    fi
    if [ "$status" -eq 0 ]; then
      GIT_NO_LAZY_FETCH=1 check_history || exit 1
      exit 0
    fi
  elif [ "$status" -eq 0 ]; then
    # A queue base can be outside the history of the current main ref.
    if [[ "${PLAN_RANGE:-}" != *..* ]] || "$git_bin" cat-file -e "${PLAN_RANGE%%..*}^{commit}" 2>/dev/null; then
      exit 0
    fi
    run_fetch -q --no-tags --depth=1 origin "${PLAN_RANGE%%..*}" || status=$?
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

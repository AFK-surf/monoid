#!/usr/bin/env bash
# Sourced by pipeline.yml's plan job (id: natives) to overlap full-tree fetch and check-base's
# git-only inline guards with `scripts/native.ts missing`. `sparse-checkout disable` and check.sh
# stay in plan_guards_finish so neither mutates the index or working tree while native.ts or the
# check-base guards are reading it.

_ig_pids=""
_ig_tree=""
_ig_stable=""
_ig_undone=""
_ig_changelog=""
_ig_cleaned=0

_ig_kill_pid() {
  local pid="$1"
  case "$pid" in ''|*[!0-9]*|0) return 0 ;; esac
  kill "$pid" 2>/dev/null || true
}

plan_guards_cleanup() {
  local pid
  if [ "${_ig_cleaned:-0}" -eq 1 ]; then return 0; fi
  _ig_cleaned=1
  for pid in $_ig_pids; do
    _ig_kill_pid "$pid"
  done
  for pid in $_ig_pids; do
    case "$pid" in ''|*[!0-9]*|0) continue ;; esac
    wait "$pid" 2>/dev/null || true
  done
  _ig_pids="" _ig_tree="" _ig_stable="" _ig_undone="" _ig_changelog=""
}

plan_guards_start() {
  local check_base="${1:-true}" check_linux="${2:-true}" base=""
  _ig_cleaned=0 _ig_pids="" _ig_tree="" _ig_stable="" _ig_undone="" _ig_changelog=""
  # Fetch only the tree's missing objects into .git/objects/ while natives runs (no index, ref,
  # HEAD, FETCH_HEAD or working-tree writes). sparse-checkout disable waits for plan_guards_finish.
  if [ "$check_linux" = "false" ]; then
    (
      cpid=""
      trap 'if [ -n "$cpid" ]; then case "$cpid" in ""|*[!0-9]*|0) ;; *) kill "$cpid" 2>/dev/null || true; wait "$cpid" 2>/dev/null || true ;; esac; fi; exit 143' TERM INT
      for i in 1 2 3; do
        tree_sha=$(git rev-parse 'HEAD^{tree}') || exit 1
        git -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --refetch --no-filter --no-auto-maintenance --no-tags --no-write-fetch-head origin "$tree_sha" &
        cpid=$!
        if wait "$cpid"; then
          cpid=""
          exit 0
        fi
        cpid=""
        [ "$i" -lt 3 ] || exit 1
        sleep $((i * 2)) &
        cpid=$!
        wait "$cpid" || exit 1
        cpid=""
      done
    ) > "$RUNNER_TEMP/plan-guard-tree.log" 2>&1 &
    _ig_tree=$!
    _ig_pids="${_ig_pids:+$_ig_pids }$_ig_tree"
  fi
  if [ "$check_base" = "false" ]; then
    base=$(git merge-base HEAD origin/main)
    python3 -m unittest discover -s .github -p 'test_stable_plan.py' > "$RUNNER_TEMP/plan-guard-stable.log" 2>&1 &
    _ig_stable=$!
    _ig_pids="${_ig_pids:+$_ig_pids }$_ig_stable"
    sh scripts/undone.sh "$base" HEAD > "$RUNNER_TEMP/plan-guard-undone.log" 2>&1 &
    _ig_undone=$!
    _ig_pids="${_ig_pids:+$_ig_pids }$_ig_undone"
    node scripts/changelog.ts --refuse "$base..HEAD" > "$RUNNER_TEMP/plan-guard-changelog.log" 2>&1 &
    _ig_changelog=$!
    _ig_pids="${_ig_pids:+$_ig_pids }$_ig_changelog"
  fi
}

_ig_collect() {
  local name="$1" pid="$2" log="$3" rc=0
  [ -n "$pid" ] || return 0
  wait "$pid" || rc=$?
  if [ -s "$log" ]; then
    echo "=== $name (exit $rc) ==="
    cat "$log"
  fi
  [ "$rc" -eq 0 ] || _ig_failed=1
}

plan_guards_finish() {
  local range="${1:-}" _ig_failed=0 rc=0
  # Finish check-base guards before sparse-checkout disable mutates the working tree.
  _ig_collect stable-plan "$_ig_stable" "$RUNNER_TEMP/plan-guard-stable.log"
  _ig_collect changelog "$_ig_changelog" "$RUNNER_TEMP/plan-guard-changelog.log"
  _ig_collect undone "$_ig_undone" "$RUNNER_TEMP/plan-guard-undone.log"
  if [ -n "$_ig_tree" ]; then
    rc=0
    wait "$_ig_tree" || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "=== tree-fetch (exit $rc) ==="
      cat "$RUNNER_TEMP/plan-guard-tree.log"
      _ig_failed=1
    else
      rc=0
      GIT_NO_LAZY_FETCH=1 git -c checkout.workers=0 sparse-checkout disable >> "$RUNNER_TEMP/plan-guard-tree.log" 2>&1 || rc=$?
      if [ "$rc" -ne 0 ]; then
        echo "=== sparse-checkout (exit $rc) ==="
        cat "$RUNNER_TEMP/plan-guard-tree.log"
        _ig_failed=1
      else
        rc=0
        sh scripts/check.sh full "$range" > "$RUNNER_TEMP/plan-guard-check.log" 2>&1 || rc=$?
        if [ -s "$RUNNER_TEMP/plan-guard-check.log" ]; then
          echo "=== check-ts (exit $rc) ==="
          cat "$RUNNER_TEMP/plan-guard-check.log"
        fi
        [ "$rc" -eq 0 ] || _ig_failed=1
      fi
    fi
  fi
  _ig_cleaned=1
  _ig_pids="" _ig_tree="" _ig_stable="" _ig_undone="" _ig_changelog=""
  return "$_ig_failed"
}

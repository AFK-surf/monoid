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
  # Each attempt has a limit of its own: now and then git waits for GitHub's answer for minutes, its low-speed limit
  # not ending it, and held plan until its job was cut. The whole step takes some 25 s, its fetch less.
  if [ "$check_linux" = "false" ]; then
    (
      cpid=""
      trap 'if [ -n "$cpid" ]; then case "$cpid" in ""|*[!0-9]*|0) ;; *) kill "$cpid" 2>/dev/null || true; wait "$cpid" 2>/dev/null || true ;; esac; fi; exit 143' TERM INT
      for i in 1 2 3; do
        rc=0
        tree_sha=$(git rev-parse 'HEAD^{tree}') || exit 1
        timeout -k 5 45 git -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --refetch --no-filter --no-auto-maintenance --no-tags --no-write-fetch-head origin "$tree_sha" &
        cpid=$!
        wait "$cpid" || rc=$?
        cpid=""
        [ "$rc" -ne 0 ] || exit 0
        if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
          echo "tree-fetch: attempt $i of 3 was still running after 45 s: stopped"
        else
          echo "tree-fetch: attempt $i of 3 failed (exit $rc)"
        fi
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

# Says what plan waits for, so that the log of a job that is cut ends with its name.
_ig_waiting() {
  if kill -0 "$2" 2>/dev/null; then echo "plan guards: waiting for $1"; fi
}

_ig_collect() {
  local name="$1" pid="$2" log="$3" rc=0
  [ -n "$pid" ] || return 0
  _ig_waiting "$name" "$pid"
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
    _ig_waiting tree-fetch "$_ig_tree"
    wait "$_ig_tree" || rc=$?
    # (one that came only at a later attempt says so too)
    if [ "$rc" -ne 0 ] || [ -s "$RUNNER_TEMP/plan-guard-tree.log" ]; then
      echo "=== tree-fetch (exit $rc) ==="
      cat "$RUNNER_TEMP/plan-guard-tree.log"
    fi
    if [ "$rc" -ne 0 ]; then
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
        echo "plan guards: running check-ts"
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

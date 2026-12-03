#!/usr/bin/env bash
# What a run on main that failed says of whose it is (mbui-check.yml's and mbui-ci.yml's rates-said): the rates run on
# main after a merge, not before (the user, 2026-11-11: 「直接合，帧率在 main 上合并后跑」), and red there is mended
# forward by whoever brought it. So it names what merged since the last run of WORKFLOW on main that went through, the
# tests that failed in this run (their words), and of those merges the ones that touched a failing test's file or what
# it is in first (the likeliest), in the run's summary and as an error on it.
#
# scripts/rates-said.sh WORKFLOW (GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA, GH_TOKEN with actions: read)
set -uo pipefail
wf=$1
repo=$GITHUB_REPOSITORY
# (the last that went through before this one began)
began=$(gh api "repos/$repo/actions/runs/$GITHUB_RUN_ID" --jq .created_at)
last=$(gh run list -R "$repo" -w "$wf" -b main -s success -L 40 --json headSha,createdAt,event \
  --jq "[.[] | select((.event == \"push\" or .event == \"schedule\") and .createdAt < \"$began\")][0].headSha // \"\"")
# (what failed in this run: each failed job's name and the tests it says failed)
jobs=$(gh api "repos/$repo/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" --paginate \
  --jq '.jobs[] | select(.conclusion == "failure") | "\(.id)\t\(.name)"')
tests=""
while IFS=$'\t' read -r id name; do
  [ -n "$id" ] || continue
  t=$(gh api "repos/$repo/actions/jobs/$id/logs" 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' |
    grep -aoE '\] test [^ ]+\.mbt:[0-9]+ \([^)]*\)( failed)?|test [^ ]+_(wb)?test\.mbt[^ ]* .*failed' | sed 's/^\] test //' | sort -u | head -20)
  tests+="$name"$'\n'"${t:-  (no test named: see the job log)}"$'\n'
done <<< "$jobs"
files=$(printf '%s\n' "$tests" | grep -oE '[A-Za-z0-9_]+_(wb)?test\.mbt' | sort -u)
file_dirs=""
for f in $files; do
  dir=$(git ls-files "*/$f" 2>/dev/null | head -1 | xargs -r dirname)
  [ -n "$dir" ] && file_dirs+="$dir"$'\n'
done
file_dirs=$(printf '%s' "$file_dirs" | sort -u)
{
  echo "### $wf failed on main at ${GITHUB_SHA:0:9}: mend it forward"
  echo
  echo '```'
  printf '%s' "${tests:-(no failed job found)}"
  echo '```'
  if [ -z "$last" ]; then
    echo "No run of $wf on main went through before: what merged is not said."
  else
  echo "What merged since its last run that went through (${last:0:9}):"
  echo
  # Inspect commit history locally via a blobless shallow fetch (0 GitHub REST API calls instead of 1 /compare + up to
  # 250 /commits/<sha> calls per run, which exhausted the repo's 1,000 req/hr GITHUB_TOKEN installation REST quota when
  # main stayed red across hundreds of commits). Pass --no-renames to git log so rename detection never triggers
  # per-commit lazy blob fetches on the promisor remote and moved files match both old and new paths.
  if ! git merge-base --is-ancestor "$last" "$GITHUB_SHA" 2>/dev/null; then
    git fetch --no-tags --filter=blob:none --depth=251 origin "$GITHUB_SHA" >/dev/null 2>&1 || true
  fi
  if git merge-base --is-ancestor "$last" "$GITHUB_SHA" 2>/dev/null; then
    log_range="$last..$GITHUB_SHA"
  else
    log_range="$GITHUB_SHA"
    echo "(showing the newest 250 commits; ${last:0:9} is more than 250 commits behind)"
    echo
  fi
  likely=""
  rest=""
  cur_sha=""
  cur_subject=""
  cur_changed=""
  flush_commit() {
    [ -n "$cur_sha" ] || return 0
    local hit="" path="" f="" dir="" line=""
    for f in $files; do
      # (the failing test's file itself, or another file of its package's directory)
      path=$(printf '%s' "$cur_changed" | grep -m1 "/$f\$")
      [ -n "$path" ] && { hit="touched $f"; break; }
    done
    if [ -z "$hit" ]; then
      while IFS= read -r dir; do
        [ -n "$dir" ] || continue
        printf '%s' "$cur_changed" | grep -q "^$dir/" && { hit="changed $dir"; break; }
      done <<< "$file_dirs"
    fi
    line="- ${cur_sha:0:9} $cur_subject"
    if [ -n "$hit" ]; then likely+="$line (likeliest: $hit)"$'\n'; else rest+="$line"$'\n'; fi
  }
  while IFS= read -r entry; do
    case "$entry" in
      __RATES_COMMIT__$'\t'*)
        flush_commit
        entry="${entry#__RATES_COMMIT__$'\t'}"
        cur_sha="${entry%%$'\t'*}"
        cur_subject="${entry#*$'\t'}"
        cur_changed="" ;;
      "") ;;
      *)
        cur_changed+="$entry"$'\n' ;;
    esac
  done < <(git log -n 250 --first-parent -m --no-renames --name-only --format='__RATES_COMMIT__%x09%H%x09%s' "$log_range" 2>/dev/null)
  flush_commit
  printf '%s%s' "$likely" "$rest"
  fi
} >> "$GITHUB_STEP_SUMMARY"
echo "::error title=$wf failed on main at ${GITHUB_SHA:0:9}::mend it forward: the run's summary says what merged since ${last:0:9} and which is likeliest"

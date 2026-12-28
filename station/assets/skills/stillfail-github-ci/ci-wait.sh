#!/bin/bash
# Waits for a pull request's checks: exit 0 when all passed, 1 at the first failure (printing the check and its link),
# 3 when the PR got a new commit, 4 when a PR from a fork has no run yet (it needs approval), 2 when GitHub cannot be read
# (at the first look, or at CI_WAIT_UNREAD looks in a row, 20 by default: 10 minutes at CI_WAIT_EVERY's 30 s).
# Usage: bash ci-wait.sh [--watch] <PR number> [owner/name, default the current directory's GitHub repository]
# With --watch, exit 0 means the station received a result, not that CI passed.
# Run it in the background; when it ends, look at the checks yourself before merging.
#
# - Each look is one GraphQL query (a point of GraphQL's own 5000 an hour): the REST calls it made before (gh pr view,
#   gh pr checks' pages, gh run list), every 30 s from every session on a machine sharing one token, spent REST's 5000
#   an hour in twenty minutes for every tool of theirs. Where GraphQL fails, or a commit has more check runs or suites
#   than one query reads, that look is made as before by REST.
# - When pending and `gh event listen` is available (gh >= 2.105 on github.com; set CI_WAIT_EVENTS=0 to disable), the
#   waiter subscribes to check_suite.status.changed and head.changed over SSE, reads once after attach (no replay), reads
#   on each event or reconnect (coalescing bursts), and reconciles every CI_WAIT_FALLBACK_EVERY s (300 by default).
#   If event streams are unavailable (older gh, 403, non-github.com, attach failure, or 422 after cleaning closed/merged
#   PR subscriptions), it falls back to GraphQL polling.
# - Checks are judged by the buckets of `gh pr checks` (pass/fail/pending/skipping/cancel), not by grepping text (a
#   repository or link with "fail" in it matches every line).
# - Done means this commit's workflow runs appeared and all completed. Runs of one push are created together: one that
#   has not appeared was not triggered, so no names are waited for.
# - The first failure exits at once, without waiting for the rest, with what the failed check said of it (its failure
#   annotations: scripts/check.sh puts the failing tests there). A running job is now and then reported failed and then
#   in progress again: look at that job before concluding.
# - GitHub's limits are not "GitHub cannot be read": an answer that says the quota is spent (GraphQL's RATE_LIMIT error,
#   none of it left, Retry-After, a secondary limit) sends no look to REST instead and counts toward no CI_WAIT_UNREAD.
#   The script says once until when (UTC) and waits for it. The same where REST's own quota is spent.
# - Each GraphQL look reads the quota left (`rateLimit`, in the same query: `gh api rate_limit`'s graphql figure has
#   said 4798 left where GraphQL itself said 0) and looks less often as it falls: see pace.
set -u
watch=false
if [ "${1-}" = --watch ]; then watch=true; shift; fi
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo 'usage: ci-wait.sh [--watch] <PR number> [owner/name]' >&2
  exit 2
fi
pr=${1-}
repo=
# Both are checked before GitHub is asked anything (see run-wait.sh): a number caught from a failed `gh api` is its error.
valid_repo() {
  [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  case "${1%%/*}" in . | ..) return 1 ;; esac
  case "${1#*/}" in . | ..) return 1 ;; esac
}
[[ "$pr" =~ ^[0-9]+$ ]] || { echo "not a PR number: ${pr:0:40}" >&2; exit 2; }
if [ "$#" -eq 2 ]; then
  repo=${2-}
  valid_repo "$repo" || { echo "not owner/name: ${repo:0:40}" >&2; exit 2; }
fi
every=${CI_WAIT_EVERY:-30}
# (the interval in whole seconds, rounded up and at least 1, for arithmetic; sleep takes it as given, 1.5 too)
secs=${every%%.*}
case "$secs" in '' | *[!0-9]*) secs=0 ;; esac
secs=$((10#$secs))
case "$every" in *.*[1-9]*) secs=$((secs + 1)) ;; esac
[ "$secs" -ge 1 ] || secs=1
most=${CI_WAIT_UNREAD:-20}
ev_mode=${CI_WAIT_EVENTS:-auto}
ev_every=${CI_WAIT_FALLBACK_EVERY:-300}
ev_secs=${ev_every%%.*}
case "$ev_secs" in '' | *[!0-9]*) ev_secs=300 ;; esac
ev_secs=$((10#$ev_secs))
[ "$ev_secs" -ge 1 ] || ev_secs=300
ev_start_timeout=${CI_WAIT_EVENT_START_TIMEOUT:-30}
case "$ev_start_timeout" in '' | *[!0-9]*) ev_start_timeout=30 ;; esac
ev_start_timeout=$((10#$ev_start_timeout))
[ "$ev_start_timeout" -ge 1 ] || ev_start_timeout=30
ev_types='com.github.pull_request.check_suite.status.changed.v1,com.github.pull_request.head.changed.v1'
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ci-wait.XXXXXX") || exit 2
ev_active=0
ev_pid=""
ev_fd_open=0
ev_cleaned=0
ev_remote_ok=1
ev_fifo=""
ev_err_log=""
ev_stop() {
  if [ "$ev_fd_open" = 1 ]; then
    exec 3<&- 2>/dev/null || true
    ev_fd_open=0
  fi
  if [ -n "$ev_pid" ] && [[ "$ev_pid" =~ ^[0-9]+$ ]] && [ "$ev_pid" -gt 0 ]; then
    kill "$ev_pid" 2>/dev/null || true
    wait "$ev_pid" 2>/dev/null || true
  fi
  ev_pid=""
  ev_active=0
}
trap 'ev_stop; rm -rf "$tmp"' EXIT
trap 'ev_stop; exit 143' TERM
trap 'ev_stop; exit 130' INT
trap 'ev_stop; exit 129' HUP

# ---- GitHub's quota (the same in run-wait.sh) ----
now() { date +%s; }
utc() { jq -rn --argjson t "$1" '$t | todate'; }
# A `gh api` call with its answer's headers: the body on stdout, the status line and headers in $tmp/head.
ask_api() {
  local raw
  raw=$(gh api "$@" -i 2>/dev/null)
  raw=${raw//$'\r'/}
  case "$raw" in
    HTTP/*$'\n\n'*) printf '%s\n' "${raw%%$'\n\n'*}" > "$tmp/head"; printf '%s' "${raw#*$'\n\n'}" ;;
    HTTP/*) printf '%s\n' "$raw" > "$tmp/head" ;;
    *) : > "$tmp/head"; printf '%s' "$raw" ;;
  esac
}
ask() { ask_api graphql "$@"; }
# Parse status code and rate-limit headers from $tmp/head in one pure-bash pass (bash 3.2+ safe, no awk forks).
parse_head() {
  _h_code= _h_ra= _h_left= _h_reset=
  [ -r "$tmp/head" ] || return 0
  local _ln=0 _line _k _v _sp _ncm=0
  shopt -q nocasematch && _ncm=1 || shopt -s nocasematch
  while IFS= read -r _line || [ -n "$_line" ]; do
    _ln=$((_ln + 1))
    if [ "$_ln" -eq 1 ]; then
      read -r _ _h_code _ <<< "$_line"
      continue
    fi
    case "$_line" in *:*) ;; *) continue ;; esac
    _k=${_line%%:*}
    _v=${_line#*:}
    _sp=${_v%%[![:space:]]*}
    _v=${_v#"$_sp"}
    _v=${_v%%:*}
    if [ -z "$_h_ra" ] && [[ "$_k" == retry-after ]]; then _h_ra=$_v
    elif [ -z "$_h_left" ] && [[ "$_k" == x-ratelimit-remaining ]]; then _h_left=$_v
    elif [ -z "$_h_reset" ] && [[ "$_k" == x-ratelimit-reset ]]; then _h_reset=$_v
    fi
  done < "$tmp/head"
  [ "$_ncm" -eq 1 ] || shopt -u nocasematch
}
# Whether an answer that did not read says a limit was reached, and if so when to ask again, on stdout: primary (an
# error of type RATE_LIMIT, or no quota left in its headers) at the quota's reset; secondary (Retry-After, status 429 or
# its message) after Retry-After, else a minute (what GitHub asks where it gives none). Never sooner than the interval.
# $1 is optional pre-classified body limit kind: "primary", "secondary", or "".
limited_wake() {
  local lkind=${1-} t ra reset rl= wake
  parse_head
  [ -n "$_h_ra" ] || [ "$lkind" = primary ] || [ "$_h_code" = 429 ] || [ "$_h_left" = 0 ] || [ "$lkind" = secondary ] ||
    return 1
  [ "$lkind" != primary ] || rl=1
  t=$(now)
  ra=$_h_ra
  reset=$_h_reset
  case "$ra" in *[!0-9]*) ra= ;; esac
  case "$reset" in *[!0-9]*) reset= ;; esac
  if [ -n "$ra" ]; then
    wake=$((t + ra))
  elif [ -n "$reset" ] && [ -n "$rl" ] || [ "$_h_left" = 0 ]; then
    wake=${reset:-$((t + 60))}
  else
    wake=$((t + 60))
  fi
  [ "$wake" -gt $((t + secs)) ] || wake=$((t + secs))
  [ "$wake" -gt "$t" ] || wake=$((t + 1))
  echo "$wake"
}
# Where gh's own commands said a limit was reached (their words in $tmp/rest.err: a rate limit, or 429), when to ask
# again and which quota: GraphQL's where they named it (gh repo view, pr view and pr checks ask GraphQL), else REST's.
# For GraphQL the reset is what `gh api rate_limit` (free) says; for REST, one token can hold separate `core`
# counters across endpoints, so probe the failed endpoint ($1) once with `gh api -i` for its own headers
# (Retry-After, or X-RateLimit-Reset when X-RateLimit-Remaining is 0), falling back to `gh api rate_limit`, else a minute.
rest_limited() {
  local ep=${1-} t core_left core_reset gq_reset kind wake=
  grep -Eqi 'rate limit|HTTP 429|too many requests' "$tmp/rest.err" 2>/dev/null || return 1
  t=$(now)
  if grep -qi graphql "$tmp/rest.err"; then
    kind=GraphQL
    read -r _ _ gq_reset <<< "$(gh api rate_limit \
      --jq '"\(.resources.core.remaining) \(.resources.core.reset) \(.resources.graphql.reset)"' 2>/dev/null)" || true
    wake=${gq_reset:-}
  else
    kind=REST
    if [ -n "$ep" ]; then
      ask_api "$ep" > /dev/null
      parse_head
      if [[ "$_h_ra" =~ ^[0-9]+$ ]] || { [ "$_h_left" = 0 ] && [[ "$_h_reset" =~ ^[0-9]+$ ]]; }; then
        wake=$(limited_wake) || wake=
      fi
    fi
    if [ -z "$wake" ]; then
      read -r core_left core_reset _ <<< "$(gh api rate_limit \
        --jq '"\(.resources.core.remaining) \(.resources.core.reset) \(.resources.graphql.reset)"' 2>/dev/null)" || true
      [ "${core_left:-}" != 0 ] || wake=${core_reset:-}
    fi
  fi
  case "$wake" in '' | *[!0-9]*) wake=$((t + 60)) ;; esac
  [ "$wake" -gt $((t + secs)) ] || wake=$((t + secs))
  echo "$wake $kind"
}
# Waits out a limit until $1 (epoch) of quota $2, saying so once until a look reads again (waiting).
waiting=
wait_out() {
  local t
  if [ -z "$waiting" ]; then
    echo "GitHub's $2 quota is spent until $(utc "$1") (UTC): waiting until then (this is not a failure)"
    waiting=1
  fi
  t=$(now)
  sleep $(($1 > t ? $1 - t : 1))
}
# How often to look, by the GraphQL quota the last look found left ($tmp/rate: remaining and reset, epoch): every
# interval while 2500 (half) or more is left, twice it under 2500, four times under 1000, and under 300 not until the
# reset. One look is one point of 5000 an hour that every session of the token shares: a waiter every 30 s spends 120
# an hour, so twenty waiters spend half by themselves, and gh's own commands (pr view, pr create, pr merge) are GraphQL
# too. Slower from half on keeps tens of waiters to about a quarter, then an eighth; the last 300 (some minutes of
# twenty waiters) are kept for those commands. The first line after it slowed says so.
level=0
low_reset=0
pace() {
  local r reset f
  [ -s "$tmp/rate" ] && read -r r reset < "$tmp/rate" || return 0
  case "$r$reset" in '' | *[!0-9]*) return 0 ;; esac
  if [ "$r" -lt 300 ]; then f=3; elif [ "$r" -lt 1000 ]; then f=2; elif [ "$r" -lt 2500 ]; then f=1; else f=0; fi
  low_reset=$reset
  if [ "$f" -gt "$level" ]; then
    level=$f
    if [ "$f" = 3 ]; then
      echo "GitHub's GraphQL quota is low ($r left until $(utc "$reset")): the next look after that"
    elif [ "$ev_active" = 1 ]; then
      echo "GitHub's GraphQL quota is low ($r left until $(utc "$reset")): fallback check every $(ev_gap) s"
    else
      echo "GitHub's GraphQL quota is low ($r left until $(utc "$reset")): looking every $(gap) s"
    fi
  fi
  level=$f
}
# Seconds until the next look.
gap() {
  local g
  case "$level" in
    0) echo "$every" ;;
    1) echo $((secs * 2)) ;;
    2) echo $((secs * 4)) ;;
    *) g=$((low_reset - $(now)))
      [ "$g" -gt $((secs * 4)) ] || g=$((secs * 4))
      echo "$g" ;;
  esac
}
# Seconds until the next reconciliation look while event mode is active.
ev_gap() {
  case "$level" in
    0) echo "$ev_secs" ;;
    1) echo $((ev_secs * 2)) ;;
    *) echo $((ev_secs * 4)) ;;
  esac
}

# ---- GitHub event stream (the same helpers in mq-wait.sh) ----
ev_host_ok() {
  local h=${GH_HOST:-github.com}
  [ "$ev_remote_ok" = 1 ] || return 1
  h=$(printf '%s' "$h" | tr '[:upper:]' '[:lower:]')
  [ "$h" = github.com ]
}
ev_enabled() {
  case "$ev_mode" in
    0 | false | FALSE | off | OFF | no | NO) return 1 ;;
  esac
  ev_host_ok || return 1
  valid_repo "$repo" || return 1
  gh event listen --help >/dev/null 2>&1
}
_ev_err_line() {
  local line="" first=""
  [ -r "$ev_err_log" ] || { printf 'unknown error'; return 0; }
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line//$'\r'/}
    case "$line" in
      "" | "To free a slot,"* | "To keep listening,"*) continue ;;
      *) first=$line; break ;;
    esac
  done < "$ev_err_log"
  [ -n "$first" ] || first='unknown error'
  printf '%s' "${first:0:160}"
}
_ev_flush_sub_chunk() {
  local chunk_q=$1 chunk_map=$2 resp del_ids id
  [ -n "$chunk_q" ] || return 0
  resp=$(ask -f query="query { $chunk_q }")
  [ -n "$resp" ] || return 0
  del_ids=$(jq -r --arg map "$chunk_map" '
    ($map | split("\n") | map(select(. != "") | split("\t") | {(.[0]): .[1]}) | add // {}) as $m
    | (.data // {} | to_entries[]?)
    | select(.value != null and (.value.pullRequest.state == "CLOSED" or .value.pullRequest.state == "MERGED"))
    | $m[.key] // empty' <<< "$resp" 2>/dev/null) || return 0
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    if gh event subscription delete "$id" >/dev/null 2>&1; then
      _ev_deleted=$((_ev_deleted + 1))
    fi
  done <<< "$del_ids"
}
# When the account hits its 100-subscription cap (HTTP 422), delete only CLOSED/MERGED PR subscriptions so active
# listeners on OPEN PRs are never stopped.
cleanup_closed_subs() {
  local raw rows chunk_q="" chunk_map="" chunk_n=0 id owner name num alias
  _ev_deleted=0
  raw=$(gh event subscription list --limit 200 --json id,resourceUrl 2>/dev/null) || return 1
  rows=$(jq -sr '
    select(length == 1 and (.[0] | type) == "array") | .[0][]
    | select((.id | type) == "string" and (.resourceUrl | type) == "string")
    | (.id | select(test("^[A-Za-z0-9_-]+$"))) as $id
    | (.resourceUrl | capture("^https://github\\.com/(?<o>[A-Za-z0-9_.-]+)/(?<r>[A-Za-z0-9_.-]+)/pull/(?<n>[0-9]+)/?$"))
    | "\($id)\t\(.o)\t\(.r)\t\(.n)"' <<< "$raw" 2>/dev/null) || return 1
  [ -n "$rows" ] || return 1
  while IFS=$'\t' read -r id owner name num; do
    [ -n "$id" ] || continue
    valid_repo "$owner/$name" || continue
    alias="p$chunk_n"
    chunk_q+=" $alias: repository(owner: \"$owner\", name: \"$name\") { pullRequest(number: $num) { state } }"
    chunk_map+="$alias"$'\t'"$id"$'\n'
    chunk_n=$((chunk_n + 1))
    if [ "$chunk_n" -ge 50 ]; then
      _ev_flush_sub_chunk "$chunk_q" "$chunk_map"
      chunk_q=""
      chunk_map=""
      chunk_n=0
    fi
  done <<< "$rows"
  _ev_flush_sub_chunk "$chunk_q" "$chunk_map"
  [ "$_ev_deleted" -gt 0 ] || return 1
  echo "Freed $_ev_deleted closed/merged PR event subscription(s); retrying event listener"
}
ev_spawn() {
  ev_stop
  ev_fifo="$tmp/ev.fifo"
  ev_err_log="$tmp/ev.err"
  rm -f "$ev_fifo"
  : > "$ev_err_log"
  mkfifo "$ev_fifo" || return 1
  # Keep FD 3 pure O_RDONLY in the parent and pass O_WRONLY FD 4 only to the child so EOF arrives immediately when
  # writers exit, while closing FD 3 first in ev_stop unblocks any writer stalled on a full pipe.
  exec 3<>"$ev_fifo" && exec 4>"$ev_fifo" && exec 3<"$ev_fifo" || { exec 3<&- 4>&- 2>/dev/null || true; return 1; }
  ev_fd_open=1
  (
    exec 3<&- 4>&-
    _c=""
    trap 'for _p in ${_c:-$(jobs -p 2>/dev/null)}; do if [[ "$_p" =~ ^[0-9]+$ ]] && [ "$_p" -gt 0 ]; then kill "$_p" 2>/dev/null || true; wait "$_p" 2>/dev/null || true; fi; done; exit 143' TERM INT HUP
    gh event listen --follow --resource "https://github.com/$repo/pull/$pr" --event "$ev_types" &
    _c=$!
    _rc=0
    wait "$_c" || _rc=$?
    printf '\n__EV_EXIT__\t%s\n' "$_rc"
  ) >&4 2>&1 &
  ev_pid=$!
  exec 4>&-
}
ev_start() {
  local dl rem _line _ev_rc _msg
  ev_enabled || return 1
  while :; do
    ev_spawn || { ev_stop; return 1; }
    dl=$((SECONDS + ev_start_timeout))
    while :; do
      rem=$((dl - SECONDS))
      if [ "$rem" -le 0 ]; then
        ev_stop
        echo "Event stream did not attach in ${ev_start_timeout} s: falling back to polling"
        return 1
      fi
      if IFS= read -r -t "$rem" -u 3 _line; then
        _line=${_line//$'\r'/}
        case "$_line" in
          "Listening for events"*)
            ev_active=1
            ev_cleaned=0
            return 0 ;;
          "__EV_EXIT__"$'\t'*)
            _ev_rc=${_line#__EV_EXIT__$'\t'}
            ev_stop
            if [ "$ev_cleaned" = 0 ] && grep -Eqi 'subscription limit|HTTP 422' "$ev_err_log" 2>/dev/null; then
              ev_cleaned=1
              if cleanup_closed_subs; then
                break
              fi
            fi
            _msg=$(_ev_err_line)
            echo "Event stream unavailable (exit ${_ev_rc}: ${_msg}): falling back to polling"
            return 1 ;;
          "" | "{"* | "Changes made "*) ;;
          *) printf '%s\n' "$_line" >> "$ev_err_log" ;;
        esac
      else
        if [ -z "$ev_pid" ] || ! kill -0 "$ev_pid" 2>/dev/null; then
          ev_stop
          echo "Event stream stopped before attaching: falling back to polling"
          return 1
        fi
      fi
    done
  done
}
# Wait up to $1 seconds for an event, a reconnect, or listener exit; coalesce a brief burst into one read.
ev_wait() {
  local max_w=$1 dl rem _line _ev_rc _i _d0 _drain
  [ "$ev_active" = 1 ] || return 2
  [ "$max_w" -ge 1 ] || max_w=1
  dl=$((SECONDS + max_w))
  while :; do
    rem=$((dl - SECONDS))
    [ "$rem" -gt 0 ] || return 1
    # If the listener already exited, do a brief read so any queued event or exit sentinel is drained first.
    if [ -z "$ev_pid" ] || ! kill -0 "$ev_pid" 2>/dev/null; then
      rem=1
    fi
    if IFS= read -r -t "$rem" -u 3 _line; then
      _line=${_line//$'\r'/}
      case "$_line" in
        "Listening for events"* | "{"*)
          _d0=$SECONDS
          _i=0
          while [ "$_i" -lt 64 ] && [ $((SECONDS - _d0)) -lt 3 ]; do
            if IFS= read -r -t 1 -u 3 _drain; then
              _drain=${_drain//$'\r'/}
              _i=$((_i + 1))
              case "$_drain" in
                "__EV_EXIT__"$'\t'*)
                  _ev_rc=${_drain#__EV_EXIT__$'\t'}
                  ev_stop
                  echo "Event stream stopped (exit ${_ev_rc}): falling back to polling"
                  return 2 ;;
              esac
            else
              break
            fi
          done
          return 0 ;;
        "__EV_EXIT__"$'\t'*)
          _ev_rc=${_line#__EV_EXIT__$'\t'}
          ev_stop
          echo "Event stream stopped (exit ${_ev_rc}): falling back to polling"
          return 2 ;;
      esac
    else
      if [ -z "$ev_pid" ] || ! kill -0 "$ev_pid" 2>/dev/null; then
        ev_stop
        echo "Event stream stopped unexpectedly: falling back to polling"
        return 2
      fi
    fi
  done
}

# The repository: the current directory's, else gh's; a limit gh met is waited out, any other failure is 2 as before.
if [ -z "$repo" ]; then
  origin_url=$(git remote get-url origin 2>/dev/null || true)
  repo=$(printf '%s\n' "$origin_url" | sed -nE 's#.*github\.com[:/]([^/]+/[^/]+)$#\1#p' | sed 's/\.git$//')
  if [ -z "$repo" ]; then
    [ -z "$origin_url" ] || ev_remote_ok=0
    while [ -z "$repo" ]; do
      repo=$(gh repo view --json nameWithOwner -q .nameWithOwner 2> "$tmp/rest.err") && break
      w=$(rest_limited user) || { cat "$tmp/rest.err" >&2; exit 2; }
      wait_out $w
    done
    waiting=
    valid_repo "$repo" || { echo "not owner/name: ${repo:0:40}" >&2; exit 2; }
  fi
fi

# A look, as one JSON: {sha, cross, more, checks: [{name, bucket, link, id}], runs: [{name, status, conclusion, url}]},
# status and conclusion as REST says them (lower case).
query='query($owner: String!, $name: String!, $pr: Int!) { rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) { isCrossRepository headRefOid
    commits(last: 1) { nodes { commit { oid
      status { contexts { context state targetUrl } }
      checkSuites(first: 30) { pageInfo { hasNextPage } nodes { status conclusion
        workflowRun { databaseId url workflow { name } }
        checkRuns(first: 100, filterBy: { checkType: LATEST }) { pageInfo { hasNextPage }
          nodes { id name status conclusion detailsUrl } } } } } } } } } }'

# Single-pass jq evaluator: emits RATE, then either OK + precomputed fields/lines, MORE, LIMIT, or BAD.
# Preserves exact validation of `whole` (one JSON doc, no errors, typed checks/runs/conclusions) and `limited` precedence.
jq_eval='
  def emit_look:
    (.checks | map(select(.bucket == "fail" or .bucket == "cancel"))) as $bad |
    ([.runs[] | select(.status == "completed" and .conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral")]) as $br |
    ((.runs | length) > 0 and ([.runs[] | select(.status != "completed")] | length) == 0 and ([.checks[] | select(.bucket == "pending")] | length) == 0 and (.checks | length) > 0) as $ok |
    "OK",
    "SHA\t\(.sha)",
    "CROSS\t\(.cross)",
    "RUNS_LEN\t\(.runs | length)",
    "PASSED\t\($ok)",
    (if ($bad | length) > 0 then
      "BAD_IDS\t\([$bad[] | select(.id != null) | .id] | @json)",
      ($bad[] | "BAD_CHK\t\(.id // "")\u001f\(.name)\u001f\(.link)")
    else empty end),
    (if ($br | length) > 0 then "RUN_RESULTS\t\($br | map(.conclusion) | unique | join(", "))" else empty end),
    ($br[] | "BAD_RUN\t\(.name)\t\(.conclusion)\t\(.url)"),
    (if $ok then
      "SUMMARY\t\([.checks[] | .bucket] | group_by(.) | map("\(.[0]) \(length)") | join(", ")); runs: \([.runs[].name] | join(" "))"
    else empty end);
  def is_whole:
    type == "object" and (.sha | type) == "string" and .sha != ""
    and (.cross | type) == "boolean" and (.more | type) == "boolean"
    and (.checks | type) == "array" and all(.checks[]; type == "object" and (.bucket | type) == "string")
    and (.runs | type) == "array" and all(.runs[]; type == "object" and (.status | type) == "string"
      and (.status != "completed" or ((.conclusion | type) == "string" and .conclusion != "")));
  def shaped:
    select((.errors // []) == []) | .data.repository.pullRequest as $p | ($p.commits.nodes[0].commit) as $c | {
      sha: $p.headRefOid, cross: $p.isCrossRepository,
      more: ($c.checkSuites.pageInfo.hasNextPage or ([$c.checkSuites.nodes[].checkRuns.pageInfo.hasNextPage] | any)),
      checks: ([$c.checkSuites.nodes[].checkRuns.nodes[] | {name, link: .detailsUrl, id, bucket: (
          if .status != "COMPLETED" then "pending"
          elif .conclusion == null then null
          elif .conclusion == "SUCCESS" then "pass"
          elif .conclusion == "SKIPPED" or .conclusion == "NEUTRAL" then "skipping"
          elif .conclusion == "CANCELLED" then "cancel"
          else "fail" end)}]
        + [($c.status.contexts // [])[] | {name: .context, link: .targetUrl, id: null, bucket: (
          if .state == "PENDING" or .state == "EXPECTED" then "pending"
          elif .state == "SUCCESS" then "pass"
          else "fail" end)}]),
      runs: [$c.checkSuites.nodes[] | select(.workflowRun != null) | {name: .workflowRun.workflow.name,
        status: (.status | ascii_downcase), conclusion: ((.conclusion // "") | ascii_downcase), url: .workflowRun.url}]};
  def limit_kind:
    if any(.[]; any(.errors[]?; .type == "RATE_LIMIT")) then "primary"
    elif any(.[] | objects; [.message, .errors[]?.message] | any(strings | test("secondary rate limit"; "i"))) then "secondary"
    else empty end;'

gql_eval="$jq_eval"'
  ((try (first(.[] | objects | .data.rateLimit | select(. != null)) | "\(.remaining) \(.resetAt | fromdate)") catch "") // "") as $rl |
  (if $rl != null and $rl != "" then "RATE\t\($rl)" else empty end),
  (if length == 1 then
    ((try (.[0] | shaped | select(is_whole)) catch empty) // null) as $obj |
    if $obj != null then
      if $obj.more then "MORE" else ($obj | emit_look) end
    else
      ((limit_kind // null) as $lk | if $lk != null then "LIMIT\t\($lk)" else "BAD" end)
    end
  else
    ((limit_kind // null) as $lk | if $lk != null then "LIMIT\t\($lk)" else "BAD" end)
  end)'

rest_eval="$jq_eval"'
  if length == 1 and (.[0] | is_whole) then (.[0] | emit_look) else "BAD" end'

parse_look() {
  _l_status= _l_sha= _l_cross= _l_runs_len=0 _l_passed=false _l_bad_ids= _l_bad_chks= _l_bad_runs= _l_run_results= _l_summary= _l_lkind=
  local _line _val
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      RATE$'\t'*)
        _val=${_line#RATE$'\t'}
        if [ -n "$_val" ]; then printf '%s\n' "$_val" > "$tmp/rate"; else rm -f "$tmp/rate"; fi ;;
      OK) _l_status=OK ;;
      MORE) _l_status=MORE ;;
      BAD) _l_status=BAD ;;
      LIMIT$'\t'*) _l_status=LIMIT; _l_lkind=${_line#LIMIT$'\t'} ;;
      SHA$'\t'*) _l_sha=${_line#SHA$'\t'} ;;
      CROSS$'\t'*) _l_cross=${_line#CROSS$'\t'} ;;
      RUNS_LEN$'\t'*) _l_runs_len=${_line#RUNS_LEN$'\t'} ;;
      PASSED$'\t'*) _l_passed=${_line#PASSED$'\t'} ;;
      BAD_IDS$'\t'*) _l_bad_ids=${_line#BAD_IDS$'\t'} ;;
      BAD_CHK$'\t'*)
        _val=${_line#BAD_CHK$'\t'}
        if [ -n "$_l_bad_chks" ]; then _l_bad_chks+=$'\n'"$_val"; else _l_bad_chks=$_val; fi ;;
      RUN_RESULTS$'\t'*) _l_run_results=${_line#RUN_RESULTS$'\t'} ;;
      BAD_RUN$'\t'*)
        _val=${_line#BAD_RUN$'\t'}
        if [ -n "$_l_bad_runs" ]; then _l_bad_runs+=$'\n'"$_val"; else _l_bad_runs=$_val; fi ;;
      SUMMARY$'\t'*) _l_summary=${_line#SUMMARY$'\t'} ;;
    esac
  done < "$1"
}

# (each call as it answered: a call that failed is no empty list nor a PR from no fork, only gh pr checks' status is
# not read, being 8 with a check pending and 1 with one failed, its JSON said all the same)
by_rest() {
  local sha cross c runs
  rest_ep="repos/$repo/pulls/$pr"
  sha=$(gh pr view "$pr" -R "$repo" --json headRefOid -q .headRefOid 2>>"$tmp/rest.err") && [ -n "$sha" ] || return 1
  cross=$(gh pr view "$pr" -R "$repo" --json isCrossRepository -q .isCrossRepository 2>>"$tmp/rest.err") || return 1
  case "$cross" in true|false) ;; *) return 1 ;; esac
  rest_ep="repos/$repo/commits/$sha/check-runs?per_page=1"
  c=$(gh pr checks "$pr" -R "$repo" --json name,bucket,link 2>>"$tmp/rest.err")
  # (it says nothing, exiting 1, both where the commit has no check yet and where it could not read them: the
  # commit's check runs and statuses, counted, say which; only on this way, once a look at most)
  if [ -z "$c" ]; then
    # (a limit it met says nothing too: no more calls, the look met a limit)
    ! grep -Eqi 'rate limit|HTTP 429|too many requests' "$tmp/rest.err" 2>/dev/null || return 1
    [ "$(gh api "$rest_ep" --jq .total_count 2>>"$tmp/rest.err")" = 0 ] || return 1
    rest_ep="repos/$repo/commits/$sha/status?per_page=1"
    [ "$(gh api "$rest_ep" --jq .total_count 2>>"$tmp/rest.err")" = 0 ] || return 1
    c='[]'
  fi
  rest_ep="repos/$repo/actions/runs?head_sha=$sha&per_page=1"
  runs=$(gh run list -R "$repo" --commit "$sha" --limit 50 --json name,status,conclusion,url 2>>"$tmp/rest.err") || return 1
  jq -cn --arg sha "$sha" --argjson cross "$cross" --argjson c "$c" --argjson runs "$runs" \
    'select(($c | type) == "array") | {sha: $sha, cross: $cross, more: false, checks: [$c[] | . + {id: null}], runs: $runs}' |
    jq -sr "$rest_eval" > "$tmp/look" 2>/dev/null
}

# One look: 0 with parsed _l_* fields loaded, 3 where a limit was reached ($tmp/wake: when to ask again, and which quota),
# else 1. A limit GraphQL's answer says (whatever part of a look came with it) sends no look to REST.
look() {
  local w rest_ep=
  rm -f "$tmp/rate" "$tmp/wake" "$tmp/rest.err" "$tmp/look"
  ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -F pr="$pr" > "$tmp/body"
  _l_status= _l_lkind=
  if jq -sr "$gql_eval" "$tmp/body" > "$tmp/look" 2>/dev/null; then
    parse_look "$tmp/look"
    [ "$_l_status" != OK ] || return 0
  fi
  if w=$(limited_wake "$_l_lkind"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  if by_rest 2>>"$tmp/rest.err"; then
    parse_look "$tmp/look"
    [ "$_l_status" != OK ] || return 0
  fi
  if w=$(rest_limited "$rest_ep"); then
    echo "$w" > "$tmp/wake"
    return 3
  fi
  return 1
}
# A look read into _l_*: 0; 1 where it could not be read. A limit reached is waited out, said once until when, and is
# no look unread.
read_look() {
  local rc w kind
  while :; do
    look
    rc=$?
    [ "$rc" = 3 ] || break
    read -r w kind < "$tmp/wake"
    wait_out "$w" "$kind"
  done
  waiting=
  [ "$rc" = 0 ] && pace
  return "$rc"
}
# What the failed check runs said of their failure (their annotations at level failure), indented under each.
notes() {
  local ids=${1-}
  [ -n "$ids" ] && [ "$ids" != '[]' ] || return 0
  jq -cn --argjson ids "$ids" '{variables: {ids: $ids}, query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckRun { id annotations(first: 5) { nodes { annotationLevel title message } } } } }"}' |
    gh api graphql --input - 2>/dev/null |
    jq -r '.data.nodes[] | select(. != null) | .id as $id
      | [.annotations.nodes[] | select(.annotationLevel == "FAILURE" and (.message // "") != ""
          and .message != "Process completed with exit code 1.")][:3][]
      | ((if (.title // "") != "" then "\(.title): " else "" end) + .message) as $m
      | "\($id)\t\((if ($m | length) > 600 then $m[:600] + " …" else $m end) | gsub("\n"; "\n      "))"' 2>/dev/null
}

# A watch treats a nonzero exit as a broken monitor. Only a complete GitHub reading belongs here.
finish_ci() {
  if ! "$watch"; then exit "$1"; fi
  stillfail-job report --outcome "$2" "$repo PR #$pr: $3" || {
    echo "Could not report the CI result to the station" >&2
    exit 2
  }
  exit 0
}

check_ci_state() {
  if [ -n "$_l_sha" ] && [ "$_l_sha" != "$sha" ]; then
    echo "The PR got a new commit $_l_sha (was $sha): run this again"
    finish_ci 3 changed "new commit $_l_sha, check again"
  fi
  if [ -n "$_l_bad_chks" ]; then
    local failed=0
    echo "Failed:"
    said=$(notes "$_l_bad_ids")
    # (fields apart by US, not a tab: read joins empty tab-separated fields, and REST's checks have no id)
    while IFS=$'\x1f' read -r id name link; do
      failed=$((failed + 1))
      printf '%s\t%s\n' "$name" "$link"
      if [ -n "$id" ] && [ -n "$said" ]; then
        while IFS= read -r _sl; do
          case "$_sl" in "$id"$'\t'*) printf '    %s\n' "${_sl#"$id"$'\t'}" ;; esac
        done <<< "$said"
      fi
    done <<< "$_l_bad_chks"
    finish_ci 1 changed "failed or cancelled checks: $failed"
  fi
  # A run dispatched by hand is not always among the PR's checks; completed can still be failed or cancelled.
  if [ -n "$_l_bad_runs" ]; then
    if "$watch"; then echo "Workflow results: $_l_run_results"; else echo "Runs failed:"; fi
    printf '%s\n' "$_l_bad_runs"
    finish_ci 1 changed "workflow results: $_l_run_results"
  fi
  if [ "$_l_passed" = true ]; then
    echo "All passed: $_l_summary"
    finish_ci 0 ok "all checks passed"
  fi
}

read_look || exit 2
read_at=$SECONDS
sha=$_l_sha
echo "PR #$pr $repo at $sha"

# A PR from a fork has no run at all until the repository approves it: waiting would last until a timeout.
if [ "$_l_cross" = true ] && [ "$_l_runs_len" = 0 ]; then
  echo "This PR comes from a fork and its commit has no run yet: approve its runs (gh api -X POST repos/$repo/actions/runs/<id>/approve) or as the project does, then run this again"
  finish_ci 4 changed "no runs yet, check whether approval is required"
fi

check_ci_state

retry_unread() {
  local unread=0
  while ! read_look; do
    unread=$((unread + 1))
    if [ "$unread" -ge "$most" ]; then
      echo "GitHub could not be read for $unread looks in a row ($((SECONDS - read_at)) s since the last one read): see that gh auth status is signed in and the repository is there, then run this again" >&2
      exit 2
    fi
    sleep "$(gap)"
  done
  read_at=$SECONDS
}

# Only open a subscription once we know the PR is still pending and quota is not reserved; re-read immediately after
# attach because events before "Listening for events" are not replayed.
if [ "$level" -lt 3 ] && ev_start; then
  echo "Listening for PR #$pr events (fallback check every $(ev_gap) s)"
  retry_unread
  check_ci_state
fi

while :; do
  if [ "$ev_active" = 1 ]; then
    if [ "$level" -ge 3 ]; then
      # Pause the listener during low-quota sleep so stale events do not pile up while waiting for reset.
      ev_stop
      sleep "$(gap)"
      retry_unread
      check_ci_state
      if [ "$level" -lt 3 ] && ev_start; then
        echo "Listening for PR #$pr events (fallback check every $(ev_gap) s)"
        retry_unread
        check_ci_state
      fi
      continue
    fi
    ev_wait "$(ev_gap)" || true
    retry_unread
    check_ci_state
    continue
  fi
  sleep "$(gap)"
  # (a look that fails is tried again at the next, as before, but not for ever: a token gone or GitHub down would leave
  # whoever waits on this waiting with no word)
  retry_unread
  check_ci_state
done

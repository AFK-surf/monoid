#!/bin/bash
# Waits for a pull request in a merge queue: exit 0 once it merged (printing its merge commit), 1 when it was closed
# without merging, 3 when it is open but not in the merge queue (never queued, taken out, or UNMERGEABLE: re-queue or
# look at why), 4 when it is still queued after MQ_WAIT_MAX_SECS (7200 by default, 0 for no limit), 2 when the
# arguments are wrong, the PR or repository does not exist, or GitHub cannot be read (at the first look, or at
# MQ_WAIT_UNREAD looks in a row, 20 by default: 10 minutes at MQ_WAIT_EVERY's 30 s).
# Usage: bash mq-wait.sh <PR number> [owner/name, default the current directory's GitHub repository]
# Run it in the background after `gh pr merge --auto` (or the project's way of queuing), instead of a loop asking
# whether the PR merged: such a loop never sees the PR taken out of the queue and waits for ever.
#
# - Each look is one GraphQL query (a point of GraphQL's own 5000 an hour), with the quota left in the same query, and
#   never falls back to REST: ci-wait.sh says why.
# - When queued and `gh event listen` is available (gh >= 2.105 on github.com; set MQ_WAIT_EVENTS=0 to disable), the
#   waiter subscribes to pull_request.state.changed, merge_conflict, and head.changed over SSE to wake at once on
#   merge, close, conflict, or push, reads once after attach (no replay), and reconciles every MQ_WAIT_FALLBACK_EVERY s
#   (120 by default) because failed merge_group eviction sends no event. If event streams are unavailable, it falls back
#   to GraphQL polling.
# - Only a whole answer is judged: one JSON document with no errors, the PR's state, merged and url as GraphQL gives
#   them and its queue entry an object or null. A gh that said nothing, no JSON or a partial answer is a look unread.
# - GitHub's limits are waited out as in ci-wait.sh (said once, until when), and count toward no MQ_WAIT_UNREAD.
set -u
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo 'usage: mq-wait.sh <PR number> [owner/name]' >&2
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
every=${MQ_WAIT_EVERY:-30}
# (the interval in whole seconds, rounded up and at least 1, for arithmetic; sleep takes it as given, 1.5 too)
secs=${every%%.*}
case "$secs" in '' | *[!0-9]*) secs=0 ;; esac
secs=$((10#$secs))
case "$every" in *.*[1-9]*) secs=$((secs + 1)) ;; esac
[ "$secs" -ge 1 ] || secs=1
most=${MQ_WAIT_UNREAD:-20}
case "$most" in '' | *[!0-9]*) echo "MQ_WAIT_UNREAD is not a number: ${most:0:40}" >&2; exit 2 ;; esac
max=${MQ_WAIT_MAX_SECS:-7200}
case "$max" in '' | *[!0-9]*) echo "MQ_WAIT_MAX_SECS is not a number: ${max:0:40}" >&2; exit 2 ;; esac
max=$((10#$max))
ev_mode=${MQ_WAIT_EVENTS:-auto}
ev_every=${MQ_WAIT_FALLBACK_EVERY:-120}
ev_secs=${ev_every%%.*}
case "$ev_secs" in '' | *[!0-9]*) ev_secs=120 ;; esac
ev_secs=$((10#$ev_secs))
[ "$ev_secs" -ge 1 ] || ev_secs=120
ev_start_timeout=${MQ_WAIT_EVENT_START_TIMEOUT:-30}
case "$ev_start_timeout" in '' | *[!0-9]*) ev_start_timeout=30 ;; esac
ev_start_timeout=$((10#$ev_start_timeout))
[ "$ev_start_timeout" -ge 1 ] || ev_start_timeout=30
ev_types='com.github.pull_request.state.changed.v1,com.github.pull_request.merge_conflict.v1,com.github.pull_request.head.changed.v1'
tmp=$(mktemp -d "${TMPDIR:-/tmp}/mq-wait.XXXXXX") || exit 2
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

# ---- GitHub's quota (the same in ci-wait.sh and run-wait.sh) ----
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

# ---- GitHub event stream (the same helpers in ci-wait.sh) ----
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
  local max_t=${1:-$ev_start_timeout} dl rem _line _ev_rc _msg
  ev_enabled || return 1
  [ "$max_t" -ge 1 ] || max_t=1
  while :; do
    ev_spawn || { ev_stop; return 1; }
    dl=$((SECONDS + max_t))
    while :; do
      rem=$((dl - SECONDS))
      if [ "$rem" -le 0 ]; then
        ev_stop
        echo "Event stream did not attach in ${max_t} s: falling back to polling"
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

# A look: the PR's state, whether it merged, its merge commit, its queue entry and why it last left the queue.
query='query($owner: String!, $name: String!, $pr: Int!) { rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) { state merged url mergeCommit { oid }
    mergeQueueEntry { state position }
    timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
      nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } } } } } }'

# Single-pass jq evaluator: emits RATE, then either OK + precomputed fields, LIMIT, MISSING, or BAD.
# Preserves exact validation of `whole` and precedence: limit before NOT_FOUND.
gql_eval='
  def limit_kind:
    if any(.[]; any(.errors[]?; .type == "RATE_LIMIT")) then "primary"
    elif any(.[] | objects; [.message, .errors[]?.message] | any(strings | test("secondary rate limit"; "i"))) then "secondary"
    else empty end;
  def not_found:
    [.[0].errors[]? | select(.type == "NOT_FOUND") | .message] | select(length > 0) | join("; ");
  ((try (first(.[] | objects | .data.rateLimit | select(. != null)) | "\(.remaining) \(.resetAt | fromdate)") catch "") // "") as $rl |
  (if $rl != null and $rl != "" then "RATE\t\($rl)" else empty end),
  (if length == 1 then
    ((try (.[0] | select(type == "object" and (.errors // []) == [])
      | .data.repository.pullRequest | select(type == "object"
        and (.state == "OPEN" or .state == "CLOSED" or .state == "MERGED") and (.merged | type) == "boolean"
        and ((.state == "MERGED") == .merged) and (.url | type) == "string" and .url != ""
        and (.mergeQueueEntry == null or (.mergeQueueEntry | type == "object" and (.state | type) == "string")))
      | {state, merged, url, oid: (.mergeCommit.oid // ""), entry: .mergeQueueEntry,
         removed: ((.timelineItems.nodes // [])[-1] // null)}) catch empty) // null) as $obj |
    if $obj != null then
      "OK",
      "S\t\($obj.state)",
      "M\t\($obj.merged)",
      "O\t\($obj.oid)",
      "U\t\($obj.url)",
      "Q\t\($obj.entry.state // "")",
      "E\t\(if $obj.entry == null then "none" else "\($obj.entry.state)\(if $obj.entry.position == null then "" else " at position \($obj.entry.position)" end)" end)",
      (if $obj.removed != null and $obj.removed.createdAt != null then
        "R\t  last taken out of the merge queue at \($obj.removed.createdAt)\(if ($obj.removed.reason // "") != "" then ": \($obj.removed.reason)" else "" end)"
      else empty end)
    else
      ((limit_kind // null) as $lk |
       if $lk != null then "LIMIT\t\($lk)"
       else ((not_found // null) as $nf | if $nf != null then "MISSING\t\($nf)" else "BAD" end)
       end)
    end
  else
    ((limit_kind // null) as $lk | if $lk != null then "LIMIT\t\($lk)" else "BAD" end)
  end)'

parse_look() {
  _m_status= _m_state= _m_merged= _m_oid= _m_url= _m_queued= _m_entry= _m_removed= _m_lkind= _m_missing=
  local _line _in_r=0
  while IFS= read -r _line || [ -n "$_line" ]; do
    if [ "$_in_r" -eq 1 ]; then
      _m_removed+=$'\n'"$_line"
      continue
    fi
    case "$_line" in
      RATE$'\t'*)
        local _val=${_line#RATE$'\t'}
        if [ -n "$_val" ]; then printf '%s\n' "$_val" > "$tmp/rate"; else rm -f "$tmp/rate"; fi ;;
      OK) _m_status=OK ;;
      BAD) _m_status=BAD ;;
      LIMIT$'\t'*) _m_status=LIMIT; _m_lkind=${_line#LIMIT$'\t'} ;;
      MISSING$'\t'*) _m_status=MISSING; _m_missing=${_line#MISSING$'\t'} ;;
      S$'\t'*) _m_state=${_line#S$'\t'} ;;
      M$'\t'*) _m_merged=${_line#M$'\t'} ;;
      O$'\t'*) _m_oid=${_line#O$'\t'} ;;
      U$'\t'*) _m_url=${_line#U$'\t'} ;;
      Q$'\t'*) _m_queued=${_line#Q$'\t'} ;;
      E$'\t'*) _m_entry=${_line#E$'\t'} ;;
      R$'\t'*) _m_removed=${_line#R$'\t'}; _in_r=1 ;;
    esac
  done < "$1"
}

# One look: 0 with parsed _m_* loaded, 3 where a limit was reached ($tmp/wake: when to ask again, and which quota), 5
# where GitHub said the repository or PR does not exist ($tmp/missing: its words), else 1.
look() {
  local w
  rm -f "$tmp/rate" "$tmp/wake" "$tmp/missing" "$tmp/look"
  ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -F pr="$pr" > "$tmp/body"
  _m_status= _m_lkind= _m_missing=
  if jq -sr "$gql_eval" "$tmp/body" > "$tmp/look" 2>/dev/null; then
    parse_look "$tmp/look"
    [ "$_m_status" != OK ] || return 0
  fi
  if w=$(limited_wake "$_m_lkind"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  if [ "$_m_status" = MISSING ]; then
    printf '%s\n' "$_m_missing" > "$tmp/missing"
    return 5
  fi
  return 1
}
# A look read into _m_*: 0; 1 where it could not be read; 5 where the PR is not there. A limit reached is waited out,
# said once until when, and is no look unread.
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
missing() {
  echo "PR #$pr in $repo cannot be found: $(cat "$tmp/missing")" >&2
  exit 2
}

check_mq_state() {
  if [ "$_m_merged" = true ]; then
    echo "PR #$pr merged ($_m_oid) $_m_url"
    exit 0
  fi
  case "$_m_state" in
    CLOSED) echo "PR #$pr closed without merge $_m_url"; exit 1 ;;
  esac
  if [ -z "$_m_queued" ] || [ "$_m_queued" = UNMERGEABLE ]; then
    if [ -z "$_m_queued" ]; then
      echo "PR #$pr is open and not in the merge queue $_m_url"
    else
      echo "PR #$pr is UNMERGEABLE in the merge queue (it will be taken out) $_m_url"
    fi
    [ -z "$_m_removed" ] || printf '%s\n' "$_m_removed"
    echo "  queue it again (gh pr merge $pr --auto, or as the project does) once its cause is fixed, then run this again"
    exit 3
  fi
  [ "$_m_entry" = "$said" ] || { echo "PR #$pr $repo: merge queue $_m_entry"; said=$_m_entry; }
  if [ "$max" -gt 0 ] && [ $((read_at - start)) -ge "$max" ]; then
    echo "PR #$pr is still in the merge queue ($_m_entry) after $max s (MQ_WAIT_MAX_SECS) $_m_url"
    exit 4
  fi
}

retry_unread() {
  local unread=0 _t
  while :; do
    read_look
    rc=$?
    [ "$rc" = 0 ] && break
    [ "$rc" = 5 ] && missing
    unread=$((unread + 1))
    _t=$(now)
    if [ "$unread" -ge "$most" ]; then
      echo "GitHub could not be read for $unread looks in a row ($((_t - read_at)) s since the last one read): see that gh auth status is signed in and the repository is there, then run this again" >&2
      exit 2
    fi
    if [ "$max" -gt 0 ] && [ $((_t - start)) -ge "$max" ]; then
      echo "PR #$pr was last seen in the merge queue ($said) and GitHub could not be read until $max s (MQ_WAIT_MAX_SECS) passed $_m_url"
      exit 4
    fi
    sleep "$(gap)"
  done
  read_at=$(now)
}

start=$(now)
read_look
rc=$?
[ "$rc" = 5 ] && missing
if [ "$rc" != 0 ]; then
  echo "GitHub could not be read for PR #$pr in $repo: see that gh auth status is signed in and the repository is there, then run this again" >&2
  exit 2
fi
read_at=$(now)
echo "PR #$pr $repo: merge queue $_m_entry"
said=$_m_entry
check_mq_state

# Only open a subscription once we know the PR is in the queue and quota is not reserved; re-read immediately after
# attach because events before "Listening for events" are not replayed.
_ev_init_t=$ev_start_timeout
if [ "$max" -gt 0 ]; then
  _left=$((max - (read_at - start)))
  [ "$_left" -lt "$_ev_init_t" ] && _ev_init_t=$_left
fi
if [ "$level" -lt 3 ] && ev_start "$_ev_init_t"; then
  echo "Listening for PR #$pr state events (reconcile every $(ev_gap) s)"
  retry_unread
  check_mq_state
fi

while :; do
  if [ "$ev_active" = 1 ]; then
    if [ "$level" -ge 3 ]; then
      # Pause the listener during low-quota sleep so stale events do not pile up while waiting for reset.
      ev_stop
      sleep "$(gap)"
      retry_unread
      check_mq_state
      _ev_init_t=$ev_start_timeout
      if [ "$max" -gt 0 ]; then
        _left=$((max - (read_at - start)))
        [ "$_left" -lt "$_ev_init_t" ] && _ev_init_t=$_left
      fi
      if [ "$level" -lt 3 ] && ev_start "$_ev_init_t"; then
        echo "Listening for PR #$pr state events (reconcile every $(ev_gap) s)"
        retry_unread
        check_mq_state
      fi
      continue
    fi
    _w=$(ev_gap)
    if [ "$max" -gt 0 ]; then
      _left=$((max - (read_at - start)))
      [ "$_left" -lt 1 ] && _left=1
      [ "$_w" -le "$_left" ] || _w=$_left
    fi
    ev_wait "$_w" || true
    retry_unread
    check_mq_state
    continue
  fi
  sleep "$(gap)"
  # (a look that fails is tried again at the next, but not for ever: a token gone or GitHub down would leave whoever
  # waits on this waiting with no word)
  retry_unread
  check_mq_state
done

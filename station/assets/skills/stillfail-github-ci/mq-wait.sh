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
tmp=$(mktemp -d "${TMPDIR:-/tmp}/mq-wait.XXXXXX") || exit 2
trap 'rm -rf "$tmp"' EXIT
trap 'exit 143' TERM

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

# The repository: the current directory's, else gh's; a limit gh met is waited out, any other failure is 2 as before.
if [ -z "$repo" ]; then
  repo=$(git remote get-url origin 2>/dev/null | sed -nE 's#.*github\.com[:/]([^/]+/[^/]+)$#\1#p' | sed 's/\.git$//')
  while [ -z "$repo" ]; do
    repo=$(gh repo view --json nameWithOwner -q .nameWithOwner 2> "$tmp/rest.err") && break
    w=$(rest_limited user) || { cat "$tmp/rest.err" >&2; exit 2; }
    wait_out $w
  done
  waiting=
  valid_repo "$repo" || { echo "not owner/name: ${repo:0:40}" >&2; exit 2; }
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
while :; do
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
  # (a look that fails is tried again at the next, but not for ever: a token gone or GitHub down would leave whoever
  # waits on this waiting with no word)
  unread=0
  while :; do
    sleep "$(gap)"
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
  done
  read_at=$(now)
done

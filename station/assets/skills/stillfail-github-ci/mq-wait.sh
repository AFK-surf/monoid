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
# A GraphQL query with its answer's headers: the body on stdout, the status line and headers in $tmp/head.
ask() {
  local raw
  raw=$(gh api graphql -i "$@" 2>/dev/null | tr -d '\r')
  case "$raw" in
    HTTP/*$'\n\n'*) printf '%s\n' "${raw%%$'\n\n'*}" > "$tmp/head"; printf '%s' "${raw#*$'\n\n'}" ;;
    HTTP/*) printf '%s\n' "$raw" > "$tmp/head" ;;
    *) : > "$tmp/head"; printf '%s' "$raw" ;;
  esac
}
header() { awk -F': *' -v k="$1" 'NR > 1 && tolower($1) == k { print $2; exit }' "$tmp/head" 2> /dev/null; }
# Whether an answer that did not read says a limit was reached, and if so when to ask again, on stdout: primary (an
# error of type RATE_LIMIT, or no quota left in its headers) at the quota's reset; secondary (Retry-After, status 429 or
# its message) after Retry-After, else a minute (what GitHub asks where it gives none). Never sooner than the interval.
limited() {
  local t code ra left reset rl wake
  t=$(now)
  code=$(awk 'NR == 1 { print $2 }' "$tmp/head" 2> /dev/null)
  ra=$(header retry-after)
  left=$(header x-ratelimit-remaining)
  reset=$(header x-ratelimit-reset)
  jq -se 'any(.[]; any(.errors[]?; .type == "RATE_LIMIT"))' <<< "$1" > /dev/null 2>&1 && rl=1 || rl=
  [ -n "$ra$rl" ] || [ "$code" = 429 ] || [ "$left" = 0 ] || jq -se 'any(.[] | objects; [.message, .errors[]?.message] | any(strings | test("secondary rate limit"; "i")))' <<< "$1" > /dev/null 2>&1 ||
    return 1
  case "$ra" in *[!0-9]*) ra= ;; esac
  case "$reset" in *[!0-9]*) reset= ;; esac
  if [ -n "$ra" ]; then
    wake=$((t + ra))
  elif [ -n "$reset" ] && [ -n "$rl" ] || [ "$left" = 0 ]; then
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
# The reset is what `gh api rate_limit` (free) says of that quota (REST's only where none of it is left), else a minute.
rest_limited() {
  local t core_left core_reset gq_reset kind wake=
  grep -Eqi 'rate limit|HTTP 429|too many requests' "$tmp/rest.err" 2>/dev/null || return 1
  t=$(now)
  read -r core_left core_reset gq_reset <<< "$(gh api rate_limit \
    --jq '"\(.resources.core.remaining) \(.resources.core.reset) \(.resources.graphql.reset)"' 2>/dev/null)"
  if grep -qi graphql "$tmp/rest.err"; then
    kind=GraphQL
    wake=${gq_reset:-}
  else
    kind=REST
    [ "${core_left:-}" != 0 ] || wake=${core_reset:-}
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
    w=$(rest_limited) || { cat "$tmp/rest.err" >&2; exit 2; }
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
# A look read whole: exactly one JSON object with no errors, a PR whose state and merged agree, a url, and a queue entry
# null or with its state; else nothing, and a look unread.
whole='select(length == 1) | .[0] | select(type == "object" and (.errors // []) == [])
  | .data.repository.pullRequest | select(type == "object"
    and (.state == "OPEN" or .state == "CLOSED" or .state == "MERGED") and (.merged | type) == "boolean"
    and ((.state == "MERGED") == .merged) and (.url | type) == "string" and .url != ""
    and (.mergeQueueEntry == null or (.mergeQueueEntry | type == "object" and (.state | type) == "string")))
  | {state, merged, url, oid: (.mergeCommit.oid // ""), entry: .mergeQueueEntry,
    removed: ((.timelineItems.nodes // [])[-1] // null)}'
# One look: 0 with the look on stdout, 3 where a limit was reached ($tmp/wake: when to ask again, and which quota), 5
# where GitHub said the repository or PR does not exist ($tmp/missing: its words), else 1.
look() {
  local l w
  rm -f "$tmp/rate" "$tmp/wake" "$tmp/missing"
  ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -F pr="$pr" > "$tmp/body"
  jq -r '.data.rateLimit | select(. != null) | "\(.remaining) \(.resetAt | fromdate)"' "$tmp/body" > "$tmp/rate" 2>/dev/null ||
    rm -f "$tmp/rate"
  [ -s "$tmp/rate" ] || rm -f "$tmp/rate"
  if l=$(jq -sce "$whole" "$tmp/body" 2>/dev/null); then
    printf '%s\n' "$l"
    return 0
  fi
  if w=$(limited "$(cat "$tmp/body" 2>/dev/null)"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  if jq -sre 'select(length == 1) | [.[0].errors[]? | select(.type == "NOT_FOUND") | .message]
    | select(length > 0) | join("; ")' "$tmp/body" > "$tmp/missing" 2>/dev/null; then
    return 5
  fi
  return 1
}
# A look read into $got: 0; 1 where it could not be read; 5 where the PR is not there. A limit reached is waited out,
# said once until when, and is no look unread.
read_look() {
  local rc w kind
  while :; do
    got=$(look)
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
entry() { jq -r 'if .entry == null then "none" else "\(.entry.state)\(if .entry.position == null then "" else " at position \(.entry.position)" end)" end' <<< "$1"; }

start=$(now)
read_look
rc=$?
[ "$rc" = 5 ] && missing
if [ "$rc" != 0 ]; then
  echo "GitHub could not be read for PR #$pr in $repo: see that gh auth status is signed in and the repository is there, then run this again" >&2
  exit 2
fi
l=$got
read_at=$(now)
echo "PR #$pr $repo: merge queue $(entry "$l")"
said=$(entry "$l")
while :; do
  url=$(jq -r .url <<< "$l")
  if [ "$(jq -r .merged <<< "$l")" = true ]; then
    echo "PR #$pr merged ($(jq -r .oid <<< "$l")) $url"
    exit 0
  fi
  case "$(jq -r .state <<< "$l")" in
    CLOSED) echo "PR #$pr closed without merge $url"; exit 1 ;;
  esac
  queued=$(jq -r '.entry.state // ""' <<< "$l")
  if [ -z "$queued" ] || [ "$queued" = UNMERGEABLE ]; then
    if [ -z "$queued" ]; then
      echo "PR #$pr is open and not in the merge queue $url"
    else
      echo "PR #$pr is UNMERGEABLE in the merge queue (it will be taken out) $url"
    fi
    jq -r 'select(.removed != null and .removed.createdAt != null)
      | "  last taken out of the merge queue at \(.removed.createdAt)\(if (.removed.reason // "") != "" then ": \(.removed.reason)" else "" end)"' <<< "$l"
    echo "  queue it again (gh pr merge $pr --auto, or as the project does) once its cause is fixed, then run this again"
    exit 3
  fi
  now_said=$(entry "$l")
  [ "$now_said" = "$said" ] || { echo "PR #$pr $repo: merge queue $now_said"; said=$now_said; }
  if [ "$max" -gt 0 ] && [ $(($(now) - start)) -ge "$max" ]; then
    echo "PR #$pr is still in the merge queue ($now_said) after $max s (MQ_WAIT_MAX_SECS) $url"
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
    if [ "$unread" -ge "$most" ]; then
      echo "GitHub could not be read for $unread looks in a row ($(($(now) - read_at)) s since the last one read): see that gh auth status is signed in and the repository is there, then run this again" >&2
      exit 2
    fi
    if [ "$max" -gt 0 ] && [ $(($(now) - start)) -ge "$max" ]; then
      echo "PR #$pr was last seen in the merge queue ($said) and GitHub could not be read until $max s (MQ_WAIT_MAX_SECS) passed $url"
      exit 4
    fi
  done
  l=$got
  read_at=$(now)
done

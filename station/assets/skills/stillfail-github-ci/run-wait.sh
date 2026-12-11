#!/usr/bin/env bash
# Waits for given workflow runs (a release, a deploy): exit 1 as soon as a job fails, 0 when all succeeded, 2 when a
# run cannot be read at the first look or at RUN_WAIT_UNREAD looks in a row (30 by default: 10 minutes at
# RUN_WAIT_EVERY's 20 s; a later look that cannot read one is made again at the next until then).
# Usage: bash run-wait.sh <owner/name> <run id> [run id ...]
#
# Each run's commit is read once by REST; after that a look at a run is one GraphQL query of its commit's check suites
# (a point of GraphQL's own quota, not REST's 5000 an hour that every session sharing a token spends: ci-wait.sh says
# why). A run its commit's suites do not show, one with more jobs than a query reads, or GraphQL failing is read by
# REST as before (`gh run view`). RUN_WAIT_EVERY: seconds between looks, 20.
#
# As ci-wait.sh: a limit reached is waited out (said once, until when) and is no look unread; the waiters slow down as
# GraphQL's quota falls; the waiters of one commit on a machine (and the runs of one commit here) share one look a
# period.
set -eu

repo=${1:?usage: run-wait.sh <owner/name> <run id> [run id ...]}
shift
if [ "$#" -eq 0 ]; then
  echo 'at least one run id is needed' >&2
  exit 2
fi
every=${RUN_WAIT_EVERY:-20}
most=${RUN_WAIT_UNREAD:-30}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/run-wait.XXXXXX") || exit 2
trap 'rm -rf "$tmp"' EXIT
trap 'exit 143' TERM

# ---- GitHub's quota (the same in ci-wait.sh) ----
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
header() { awk -F': *' -v k="$1" 'NR > 1 && tolower($1) == k { print $2; exit }' "$tmp/head"; }
# Whether an answer that did not read says a limit was reached, and if so when to ask again, on stdout: primary (an
# error of type RATE_LIMIT, or no quota left in its headers) at the quota's reset; secondary (Retry-After, status 429 or
# its message) after Retry-After, else a minute (what GitHub asks where it gives none). Never sooner than the interval.
limited() {
  local t code ra left reset rl wake
  t=$(now)
  code=$(awk 'NR == 1 { print $2 }' "$tmp/head")
  ra=$(header retry-after)
  left=$(header x-ratelimit-remaining)
  reset=$(header x-ratelimit-reset)
  jq -se 'any(.[]; any(.errors[]?; .type == "RATE_LIMIT"))' <<< "$1" > /dev/null 2>&1 && rl=1 || rl=
  [ -n "$ra$rl" ] || [ "$code" = 429 ] || [ "$left" = 0 ] || grep -qi 'secondary rate limit' <<< "$1" || return 1
  case "$ra" in *[!0-9]*) ra= ;; esac
  case "$reset" in *[!0-9]*) reset= ;; esac
  if [ -n "$ra" ]; then
    wake=$((t + ra))
  elif [ -n "$reset" ] && [ -n "$rl" ] || [ "$left" = 0 ]; then
    wake=${reset:-$((t + 60))}
  else
    wake=$((t + 60))
  fi
  [ "$wake" -gt $((t + every)) ] || wake=$((t + every))
  [ "$wake" -gt "$t" ] || wake=$((t + 1))
  echo "$wake"
}
# Where gh's own REST (or GraphQL) calls said a limit was reached (its words in $tmp/rest.err), when to ask again:
# REST's reset where `gh api rate_limit` (free) says none of REST's quota is left, else a minute.
rest_limited() {
  local t core wake
  grep -qi 'rate limit' "$tmp/rest.err" 2>/dev/null || return 1
  t=$(now)
  core=$(gh api rate_limit --jq '.resources.core | "\(.remaining) \(.reset)"' 2>/dev/null)
  case "$core" in "0 "[0-9]*) wake=${core#0 } ;; *) wake=$((t + 60)) ;; esac
  [ "$wake" -gt $((t + every)) ] || wake=$((t + every))
  echo "$wake"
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
# Seconds until the next look, and how old a look of another waiter may be to be read instead (fresh).
gap() {
  local g
  case "$level" in
    0) echo "$every" ;;
    1) echo $((every * 2)) ;;
    2) echo $((every * 4)) ;;
    *) g=$((low_reset - $(now)))
      [ "$g" -gt $((every * 4)) ] || g=$((every * 4))
      echo "$g" ;;
  esac
}
fresh() { case "$level" in 0) echo "$every" ;; 1) echo $((every * 2)) ;; *) echo $((every * 4)) ;; esac; }

# ---- Looks shared by the waiters of a commit on this machine (as ci-wait.sh: one JSON a commit, its GraphQL answer
# or the limit reached; a directory not written changes nothing) ----
store=${XDG_CACHE_HOME:-$HOME/.cache}/stillfail-github-ci
mkdir -p "$store" 2> /dev/null || store=
# (a PR's or a commit's look a day old, or a lock an hour old, is no one's any more)
[ -z "$store" ] || find "$store" -mindepth 1 -maxdepth 1 \( -name '*.json*' -mtime +1 -o -name '*.lock' -mmin +60 \) \
  -exec rm -rf {} + 2> /dev/null || :

# (each run's commit by its place among the arguments: macOS's bash 3.2 has no associative array)
shas=()
for id in "$@"; do
  shas+=("$(gh api "repos/$repo/actions/runs/$id" --jq .head_sha 2>/dev/null ||
    gh run view "$id" -R "$repo" --json headSha -q .headSha 2>/dev/null || true)")
done

query='query($owner: String!, $name: String!, $sha: GitObjectID!) { rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) { object(oid: $sha) { ... on Commit {
    checkSuites(first: 30) { nodes { status conclusion workflowRun { databaseId url }
      checkRuns(first: 100, filterBy: { checkType: LATEST }) { pageInfo { hasNextPage }
        nodes { id name status conclusion detailsUrl } } } } } } } }'
# The commit $sha's suites, its GraphQL answer whole, as ci-wait.sh's ask_github says it (GraphQL alone: where it cannot
# be read the run is read by REST).
ask_github() {
  local w
  rm -f "$tmp/rate" "$tmp/wake"
  ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -f sha="$sha" > "$tmp/body"
  jq -r '.data.rateLimit | select(. != null) | "\(.remaining) \(.resetAt | fromdate)"' "$tmp/body" > "$tmp/rate" 2>/dev/null ||
    rm -f "$tmp/rate"
  [ -s "$tmp/rate" ] || rm -f "$tmp/rate"
  jq -sce 'select(length == 1) | .[0] | select((.errors // []) == [] and .data.repository.object != null)' "$tmp/body" 2>/dev/null &&
    return 0
  if w=$(limited "$(cat "$tmp/body" 2>/dev/null)"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  return 1
}
# A look another waiter of this commit kept, if younger than $1 s, or its limit while it lasts: as ask_github says it.
kept() {
  local k
  [ -n "$store" ] && k=$(jq -ce --argjson t "$(now)" --argjson f "$1" '
    if (.until | type) == "number" and .until > $t then {wake: "\(.until) \(.kind)"}
    elif .look != null and $t - .at < $f then {look, rate} else empty end' "$key.json" 2>/dev/null) || return 1
  if jq -e .wake <<< "$k" > /dev/null; then
    jq -r .wake <<< "$k" > "$tmp/wake"
    return 3
  fi
  jq -r '.rate // empty' <<< "$k" > "$tmp/rate"
  [ -s "$tmp/rate" ] || rm -f "$tmp/rate"
  jq -c .look <<< "$k"
}
# Whether this waiter asks GitHub now (0), or another is asking (1): one at a time by a lock directory, which a waiter
# that died left and is older than a minute is taken over (held says this one made it). A directory not written is no
# lock: ask.
hold() {
  local at
  [ -n "$store" ] || return 0
  if mkdir "$key.lock" 2> /dev/null; then
    held=1
    now > "$key.lock/at" 2> /dev/null
    return 0
  fi
  [ -d "$key.lock" ] || return 0
  at=$(cat "$key.lock/at" 2> /dev/null)
  case "$at" in '' | *[!0-9]*) at=0 ;; esac
  [ $(($(now) - at)) -gt 60 ] || return 1
  rm -rf "$key.lock"
  mkdir "$key.lock" 2> /dev/null && held=1 && now > "$key.lock/at" 2> /dev/null
  return 0
}
# A look: another waiter's kept look when fresh (younger than $1 s), else this one asks GitHub and keeps its look.
look() {
  local l rc t i w kind held=
  rm -f "$tmp/rate" "$tmp/wake"
  l=$(kept "$1") && { printf '%s\n' "$l"; return 0; }
  [ -s "$tmp/wake" ] && return 3
  if ! hold; then
    # (another waiter is asking: its look, in a moment)
    for i in 1 2 3 4 5 6 7 8 9 10; do
      sleep 1
      l=$(kept "$1") && { printf '%s\n' "$l"; return 0; }
      [ -s "$tmp/wake" ] && return 3
      [ -d "$key.lock" ] || break
    done
    hold
  fi
  t=$(now)
  l=$(ask_github)
  rc=$?
  if [ -n "$store" ]; then
    case "$rc" in
      0) jq -cn --argjson at "$t" --argjson look "$l" --arg rate "$(cat "$tmp/rate" 2> /dev/null)" \
          '{at: $at, look: $look, rate: (if $rate == "" then null else $rate end)}' ;;
      3) read -r w kind < "$tmp/wake"
        jq -cn --argjson at "$t" --argjson until "$w" --arg kind "$kind" '{at: $at, until: $until, kind: $kind}' ;;
    esac > "$key.json.$$" 2> /dev/null && [ -s "$key.json.$$" ] && mv -f "$key.json.$$" "$key.json" 2> /dev/null
    rm -f "$key.json.$$" 2> /dev/null
  fi
  [ -z "$held" ] || rm -rf "$key.lock" 2> /dev/null
  [ "$rc" = 0 ] && printf '%s\n' "$l"
  return "$rc"
}
# A run as `gh run view --json status,conclusion,jobs` gives it (lower case, jobs with name, status, conclusion, url),
# from its commit's suites; nothing where GraphQL cannot say it whole (3 where it said a limit was reached).
by_graphql() {
  local sha=${shas[$2]:-} key b rc=0
  [ -n "$sha" ] || sha=$(gh api "repos/$repo/actions/runs/$1" --jq .head_sha 2>>"$tmp/rest.err") || return 1
  [ -n "$sha" ] || return 1
  key=$store/commit-${repo%%/*}@${repo#*/}-$sha
  b=$(look "$(fresh)") || rc=$?
  [ "$rc" = 0 ] || return "$rc"
  jq -ce --argjson id "$1" '[.data.repository.object.checkSuites.nodes[] | select(.workflowRun.databaseId == $id)]
      | select(length == 1 and (.[0].checkRuns.pageInfo.hasNextPage | not)) | .[0]
      | {status: (.status | ascii_downcase), conclusion: ((.conclusion // "") | ascii_downcase),
         jobs: [.checkRuns.nodes[] | {id, name, url: .detailsUrl, status: (.status | ascii_downcase),
           conclusion: ((.conclusion // "") | ascii_downcase)}]}' <<< "$b" 2>/dev/null
}
# A run read whole: exactly one JSON object with its status, its conclusion (null or "" until it completed, said once it
# did) and its jobs as a list of objects, each so too; else nothing, and a failed read. A GraphQL answer with errors is
# none. Nothing else is judged: a gh that said
# nothing, no JSON or two documents read as "a job failed" before.
whole='def said: (.status | type) == "string" and (.conclusion == null or (.conclusion | type) == "string")
    and (.status != "completed" or (.conclusion // "") != "");
  select(length == 1) | .[0] | select(type == "object" and said
    and (.jobs | type) == "array" and all(.jobs[]; type == "object" and said))'
# 0 with the run on stdout; 3 where a limit was reached ($tmp/wake), sending no read to REST for GraphQL's; else 1.
read_run() {
  local g rc=0 w
  rm -f "$tmp/rest.err" "$tmp/rate" "$tmp/wake"
  g=$(by_graphql "$1" "$2") || rc=$?
  [ "$rc" != 3 ] || return 3
  if [ "$rc" = 0 ] && g=$(jq -sce "$whole" <<< "$g" 2>/dev/null); then
    printf '%s\n' "$g"
    return 0
  fi
  gh run view "$1" -R "$repo" --json status,conclusion,jobs 2>>"$tmp/rest.err" | jq -sce "$whole" 2>/dev/null && return 0
  if w=$(rest_limited); then
    echo "$w REST" > "$tmp/wake"
    return 3
  fi
  return 1
}
# What the failed jobs said of their failure (their annotations at level failure: scripts/check.sh puts the failing
# tests there), indented under each.
notes() {
  local ids
  ids=$(jq -c '[.[] | .id // empty]' <<< "$1")
  [ "$ids" = '[]' ] && return 0
  jq -cn --argjson ids "$ids" '{variables: {ids: $ids}, query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckRun { name annotations(first: 5) { nodes { annotationLevel title message } } } } }"}' |
    gh api graphql --input - 2>/dev/null |
    jq -r '.data.nodes[] | select(. != null) | .name as $name
      | [.annotations.nodes[] | select(.annotationLevel == "FAILURE" and (.message // "") != ""
          and .message != "Process completed with exit code 1.")][:3][]
      | ((if (.title // "") != "" then "\(.title): " else "" end) + .message) as $m
      | "  \($name): \((if ($m | length) > 600 then $m[:600] + " …" else $m end) | gsub("\n"; "\n      "))"' 2>/dev/null || true
}

# (each run's looks not read in a row, and when it was last read, by its place among the arguments)
unread=()
read_at=()
first=1
waiting=
while :; do
  pending=0
  wake=
  k=0
  for id in "$@"; do
    k=$((k + 1))
    rc=0
    run=$(read_run "$id" $((k - 1))) || rc=$?
    if [ "$rc" = 3 ]; then
      # (a limit reached: no look unread; this round waits until it ends)
      read -r w kind < "$tmp/wake"
      if [ -z "$wake" ] || [ "$w" -lt "$wake" ]; then wake=$w; fi
      pending=1
      continue
    fi
    pace
    if [ "$rc" != 0 ]; then
      if [ "$first" = 1 ]; then
        echo "cannot read run $id" >&2
        exit 2
      fi
      unread[k]=$((${unread[k]:-0} + 1))
      if [ "${unread[k]}" -ge "$most" ]; then
        echo "cannot read run $id for ${unread[k]} looks in a row ($((SECONDS - ${read_at[k]})) s since it was last read): see that gh auth status is signed in and the run is there, then run this again" >&2
        exit 2
      fi
      pending=1
      continue
    fi
    unread[k]=0
    read_at[k]=$SECONDS
    failed=$(printf '%s' "$run" | jq -c '[.jobs[] | select(.status == "completed" and (.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled" or .conclusion == "action_required"))]')
    if [ "$failed" != '[]' ]; then
      printf 'run %s failed:\n%s\n' "$id" "$(jq -r '.[] | "\(.name)\t\(.url)"' <<< "$failed")" >&2
      notes "$failed" >&2
      exit 1
    fi
    status=$(printf '%s' "$run" | jq -r .status)
    if [ "$status" = completed ]; then
      conclusion=$(printf '%s' "$run" | jq -r .conclusion)
      if [ "$conclusion" != success ]; then
        printf 'run %s ended: %s\n' "$id" "$conclusion" >&2
        exit 1
      fi
    else
      pending=1
    fi
  done
  if [ "$pending" -eq 0 ]; then
    printf 'all runs succeeded: %s\n' "$*"
    exit 0
  fi
  first=0
  if [ -n "$wake" ]; then
    if [ -z "$waiting" ]; then
      echo "GitHub's $kind quota is spent until $(utc "$wake") (UTC): waiting until then (this is not a failure)"
      waiting=1
    fi
    t=$(now)
    sleep $((wake > t ? wake - t : 1))
  else
    waiting=
    sleep "$(gap)"
  fi
done

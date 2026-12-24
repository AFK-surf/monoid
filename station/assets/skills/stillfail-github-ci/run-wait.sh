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
# As ci-wait.sh: a limit reached is waited out (said once, until when) and is no look unread, and the waiter looks less
# often as GraphQL's quota falls.
set -eu

if [ "$#" -eq 0 ]; then
  echo 'usage: run-wait.sh <owner/name> <run id> [run id ...]' >&2
  exit 2
fi
repo=${1-}
shift
if [ "$#" -eq 0 ]; then
  echo 'at least one run id is needed' >&2
  exit 2
fi
# Every argument is checked before GitHub is asked anything: `gh api` that fails writes its error to stdout, so
# `ids=$(gh api …)` with the quota spent handed each word of the error here as a run id, and each was read by REST at
# every look (from a spent quota, keeping it spent).
valid_repo() {
  [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  case "${1%%/*}" in . | ..) return 1 ;; esac
  case "${1#*/}" in . | ..) return 1 ;; esac
}
valid_repo "$repo" || { echo "not owner/name: ${repo:0:40}" >&2; exit 2; }
for id in "$@"; do
  [[ "$id" =~ ^[0-9]+$ ]] || { echo "not a run id: ${id:0:40}" >&2; exit 2; }
done
every=${RUN_WAIT_EVERY:-20}
# (the interval in whole seconds, rounded up and at least 1, for arithmetic; sleep takes it as given, 1.5 too)
secs=${every%%.*}
case "$secs" in '' | *[!0-9]*) secs=0 ;; esac
secs=$((10#$secs))
case "$every" in *.*[1-9]*) secs=$((secs + 1)) ;; esac
[ "$secs" -ge 1 ] || secs=1
most=${RUN_WAIT_UNREAD:-30}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/run-wait.XXXXXX") || exit 2
trap 'rm -rf "$tmp"' EXIT
trap 'exit 143' TERM

# ---- GitHub's quota (the same in ci-wait.sh) ----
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

# Single-pass jq evaluator: emits RATE, then either OK + precomputed fields, LIMIT, or BAD.
jq_eval='
  def said: (.status | type) == "string" and (.conclusion == null or (.conclusion | type) == "string")
    and (.status != "completed" or (.conclusion // "") != "");
  def is_whole:
    type == "object" and said
    and (.jobs | type) == "array" and all(.jobs[]; type == "object" and said);
  def emit_run:
    ([.jobs[] | select(.status == "completed" and (.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled" or .conclusion == "action_required"))]) as $bad |
    "OK",
    "S\t\(.status)",
    "C\t\(.conclusion // "")",
    (if ($bad | length) > 0 then
      "F_IDS\t\([$bad[] | .id // empty] | @json)",
      ($bad[] | "F_JOB\t\(.name)\t\(.url)")
    else empty end);
  def limit_kind:
    if any(.[]; any(.errors[]?; .type == "RATE_LIMIT")) then "primary"
    elif any(.[] | objects; [.message, .errors[]?.message] | any(strings | test("secondary rate limit"; "i"))) then "secondary"
    else empty end;'

gql_eval="$jq_eval"'
  ((try (first(.[] | objects | .data.rateLimit | select(. != null)) | "\(.remaining) \(.resetAt | fromdate)") catch "") // "") as $rl |
  (if $rl != null and $rl != "" then "RATE\t\($rl)" else empty end),
  (if length == 1 then
    ((try (.[0] | select((.errors // []) == [] and .data.repository.object != null)
      | [.data.repository.object.checkSuites.nodes[] | select(.workflowRun.databaseId == $id)]
      | select(length == 1 and (.[0].checkRuns.pageInfo.hasNextPage | not)) | .[0]
      | {status: (.status | ascii_downcase), conclusion: ((.conclusion // "") | ascii_downcase),
         jobs: [.checkRuns.nodes[] | {id, name, url: .detailsUrl, status: (.status | ascii_downcase),
           conclusion: ((.conclusion // "") | ascii_downcase)}]}
      | select(is_whole)) catch empty) // null) as $obj |
    if $obj != null then ($obj | emit_run)
    else ((limit_kind // null) as $lk | if $lk != null then "LIMIT\t\($lk)" else "BAD" end)
    end
  else
    ((limit_kind // null) as $lk | if $lk != null then "LIMIT\t\($lk)" else "BAD" end)
  end)'

rest_eval="$jq_eval"'
  if length == 1 and (.[0] | is_whole) then (.[0] | emit_run) else "BAD" end'

parse_run() {
  _r_status= _r_rstatus= _r_rconc= _r_f_ids= _r_f_jobs= _r_lkind=
  local _line _val
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      RATE$'\t'*)
        _val=${_line#RATE$'\t'}
        if [ -n "$_val" ]; then printf '%s\n' "$_val" > "$tmp/rate"; else rm -f "$tmp/rate"; fi ;;
      OK) _r_status=OK ;;
      BAD) _r_status=BAD ;;
      LIMIT$'\t'*) _r_status=LIMIT; _r_lkind=${_line#LIMIT$'\t'} ;;
      S$'\t'*) _r_rstatus=${_line#S$'\t'} ;;
      C$'\t'*) _r_rconc=${_line#C$'\t'} ;;
      F_IDS$'\t'*) _r_f_ids=${_line#F_IDS$'\t'} ;;
      F_JOB$'\t'*)
        _val=${_line#F_JOB$'\t'}
        if [ -n "$_r_f_jobs" ]; then _r_f_jobs+=$'\n'"$_val"; else _r_f_jobs=$_val; fi ;;
    esac
  done < "$1"
}

# 0 with parsed _r_* loaded; 3 where a limit was reached ($tmp/wake), sending no read to REST for GraphQL's; else 1.
read_run() {
  local sha=${shas[$2]:-} w
  rm -f "$tmp/rest.err" "$tmp/rate" "$tmp/wake" "$tmp/body" "$tmp/head" "$tmp/look"
  _r_status= _r_lkind=
  if [ -z "$sha" ]; then
    sha=$(gh api "repos/$repo/actions/runs/$1" --jq .head_sha 2>>"$tmp/rest.err") || sha=
  fi
  if [ -n "$sha" ]; then
    ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -f sha="$sha" > "$tmp/body"
    if jq -sr --argjson id "$1" "$gql_eval" "$tmp/body" > "$tmp/look" 2>/dev/null; then
      parse_run "$tmp/look"
      [ "$_r_status" != OK ] || return 0
    fi
    # (an answer that cannot say this run whole, a limit beside it: a limit, not REST's turn)
    if w=$(limited_wake "$_r_lkind"); then
      echo "$w GraphQL" > "$tmp/wake"
      return 3
    fi
  fi
  if gh run view "$1" -R "$repo" --json status,conclusion,jobs 2>>"$tmp/rest.err" | jq -sr "$rest_eval" > "$tmp/look" 2>/dev/null; then
    parse_run "$tmp/look"
    [ "$_r_status" != OK ] || return 0
  fi
  if w=$(rest_limited "repos/$repo/actions/runs/$1"); then
    echo "$w" > "$tmp/wake"
    return 3
  fi
  return 1
}
# What the failed jobs said of their failure (their annotations at level failure: scripts/check.sh puts the failing
# tests there), indented under each.
notes() {
  local ids=${1-}
  [ -n "$ids" ] && [ "$ids" != '[]' ] || return 0
  jq -cn --argjson ids "$ids" '{variables: {ids: $ids}, query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckRun { name annotations(first: 5) { nodes { annotationLevel title message } } } } }"}' |
    gh api graphql --input - 2>/dev/null |
    jq -r '.data.nodes[] | select(. != null) | .name as $name
      | [.annotations.nodes[] | select(.annotationLevel == "FAILURE" and (.message // "") != ""
          and .message != "Process completed with exit code 1.")][:3][]
      | ((if (.title // "") != "" then "\(.title): " else "" end) + .message) as $m
      | "  \($name): \((if ($m | length) > 600 then $m[:600] + " …" else $m end) | gsub("\n"; "\n      "))"' 2>/dev/null || true
}

# (each run's looks not read in a row, and when it was last read, by its place among the arguments: none for one whose
# first look met a limit, then 0, the script's start)
unread=()
read_at=()
first=1
while :; do
  pending=0
  wake=
  k=0
  for id in "$@"; do
    k=$((k + 1))
    # (a quota found spent this round is asked nothing more before its reset)
    if [ -n "$wake" ]; then
      pending=1
      continue
    fi
    rc=0
    read_run "$id" $((k - 1)) || rc=$?
    if [ "$rc" = 3 ]; then
      # (a limit reached: no look unread; this round waits until it ends)
      read -r w kind < "$tmp/wake"
      wake=$w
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
        echo "cannot read run $id for ${unread[k]} looks in a row ($((SECONDS - ${read_at[k]:-0})) s since it was last read): see that gh auth status is signed in and the run is there, then run this again" >&2
        exit 2
      fi
      pending=1
      continue
    fi
    unread[k]=0
    read_at[k]=$SECONDS
    if [ -n "$_r_f_jobs" ]; then
      printf 'run %s failed:\n%s\n' "$id" "$_r_f_jobs" >&2
      notes "$_r_f_ids" >&2
      exit 1
    fi
    if [ "$_r_rstatus" = completed ]; then
      if [ "$_r_rconc" != success ]; then
        printf 'run %s ended: %s\n' "$id" "$_r_rconc" >&2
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
    wait_out "$wake" "$kind"
  else
    waiting=
    sleep "$(gap)"
  fi
done

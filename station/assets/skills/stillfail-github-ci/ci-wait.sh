#!/bin/bash
# Waits for a pull request's checks: exit 0 when all passed, 1 at the first failure (printing the check and its link),
# 3 when the PR got a new commit, 4 when a PR from a fork has no run yet (it needs approval), 2 when GitHub cannot be read
# (at the first look, or at CI_WAIT_UNREAD looks in a row, 20 by default: 10 minutes at CI_WAIT_EVERY's 30 s).
# Usage: bash ci-wait.sh <PR number> [owner/name, default the current directory's GitHub repository]
# Run it in the background; when it ends, look at the checks yourself before merging.
#
# - Each look is one GraphQL query (a point of GraphQL's own 5000 an hour): the REST calls it made before (gh pr view,
#   gh pr checks' pages, gh run list), every 30 s from every session on a machine sharing one token, spent REST's 5000
#   an hour in twenty minutes for every tool of theirs. Where GraphQL fails, or a commit has more check runs or suites
#   than one query reads, that look is made as before by REST.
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
# - The waiters of one PR on a machine share their looks (see look): one asks GitHub a period, the rest read its look.
set -u
pr=${1:?usage: ci-wait.sh <PR number> [owner/name]}
repo=${2:-}
if [ -z "$repo" ]; then
  repo=$(git remote get-url origin 2>/dev/null | sed -nE 's#.*github\.com[:/]([^/]+/[^/]+)$#\1#p' | sed 's/\.git$//')
  [ -n "$repo" ] || repo=$(gh repo view --json nameWithOwner -q .nameWithOwner) || exit 2
fi
every=${CI_WAIT_EVERY:-30}
most=${CI_WAIT_UNREAD:-20}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ci-wait.XXXXXX") || exit 2
trap 'rm -rf "$tmp"' EXIT
trap 'exit 143' TERM

# ---- GitHub's quota (the same in run-wait.sh) ----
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

# ---- Looks shared by the waiters of this PR on this machine ----
# One JSON a PR, written by rename: {at, look, rate} (a look read whole, when it was asked, the quota it found) or
# {at, until, kind} (a limit reached, and when to ask again). Nothing secret: what the checks say. A directory that
# cannot be written changes nothing but that each waiter asks itself.
store=${XDG_CACHE_HOME:-$HOME/.cache}/stillfail-github-ci
mkdir -p "$store" 2> /dev/null || store=
# (a PR's or a commit's look a day old, or a lock an hour old, is no one's any more)
[ -z "$store" ] || find "$store" -mindepth 1 -maxdepth 1 \( -name '*.json*' -mtime +1 -o -name '*.lock' -mmin +60 \) \
  -exec rm -rf {} + 2> /dev/null || :
key=$store/pr-${repo%%/*}@${repo#*/}-$pr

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
# (an answer with errors is not taken whole, whatever data it has: a suite it left out is no run that passed)
shape='select((.errors // []) == []) | .data.repository.pullRequest as $p | ($p.commits.nodes[0].commit) as $c | {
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
    status: (.status | ascii_downcase), conclusion: ((.conclusion // "") | ascii_downcase), url: .workflowRun.url}]}'
by_graphql() {
  ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -F pr="$pr" > "$tmp/body"
  jq -r '.data.rateLimit | select(. != null) | "\(.remaining) \(.resetAt | fromdate)"' "$tmp/body" > "$tmp/rate" 2>/dev/null ||
    rm -f "$tmp/rate"
  [ -s "$tmp/rate" ] || rm -f "$tmp/rate"
  jq -ce "$shape" "$tmp/body" 2>/dev/null
}
# (each call as it answered: a call that failed is no empty list nor a PR from no fork, only gh pr checks' status is
# not read, being 8 with a check pending and 1 with one failed, its JSON said all the same)
by_rest() {
  local sha cross c runs
  sha=$(gh pr view "$pr" -R "$repo" --json headRefOid -q .headRefOid 2>>"$tmp/rest.err") && [ -n "$sha" ] || return 1
  cross=$(gh pr view "$pr" -R "$repo" --json isCrossRepository -q .isCrossRepository 2>>"$tmp/rest.err") || return 1
  case "$cross" in true|false) ;; *) return 1 ;; esac
  c=$(gh pr checks "$pr" -R "$repo" --json name,bucket,link 2>>"$tmp/rest.err")
  # (it says nothing, exiting 1, both where the commit has no check yet and where it could not read them: the
  # commit's check runs and statuses, counted, say which; only on this way, once a look at most)
  if [ -z "$c" ]; then
    [ "$(gh api "repos/$repo/commits/$sha/check-runs?per_page=1" --jq .total_count 2>>"$tmp/rest.err")/$(
      gh api "repos/$repo/commits/$sha/status?per_page=1" --jq .total_count 2>>"$tmp/rest.err")" = 0/0 ] || return 1
    c='[]'
  fi
  runs=$(gh run list -R "$repo" --commit "$sha" --limit 50 --json name,status,conclusion,url 2>>"$tmp/rest.err") || return 1
  jq -cn --arg sha "$sha" --argjson cross "$cross" --argjson c "$c" --argjson runs "$runs" \
    'select(($c | type) == "array") | {sha: $sha, cross: $cross, more: false, checks: [$c[] | . + {id: null}], runs: $runs}'
}
# A look read whole: exactly one JSON object with its commit, the checks and the runs as lists of objects, each check
# with its bucket and each run with its status (and its conclusion once completed); else nothing, and a failed look.
# Nothing else is judged: a gh that said nothing, no JSON, two documents or a partial answer (a REST call failing in a
# look) read as "a check failed" before.
whole='select(length == 1) | .[0] | select(type == "object" and (.sha | type) == "string" and .sha != ""
  and (.cross | type) == "boolean" and (.more | type) == "boolean"
  and (.checks | type) == "array" and all(.checks[]; type == "object" and (.bucket | type) == "string")
  and (.runs | type) == "array" and all(.runs[]; type == "object" and (.status | type) == "string"
    and (.status != "completed" or ((.conclusion | type) == "string" and .conclusion != ""))))'
# One look at GitHub: 0 with the look on stdout, 3 where a limit was reached ($tmp/wake: when to ask again, and which
# quota), else 1. GraphQL's limit sends no look to REST.
ask_github() {
  local l w
  rm -f "$tmp/rate" "$tmp/wake" "$tmp/rest.err"
  if l=$(by_graphql | jq -sce "$whole" 2>/dev/null) && [ "$(jq -r .more <<< "$l")" = false ]; then
    printf '%s\n' "$l"
    return 0
  fi
  if [ -z "${l:-}" ] && w=$(limited "$(cat "$tmp/body" 2>/dev/null)"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  l=$(by_rest 2>>"$tmp/rest.err" | jq -sce "$whole" 2>/dev/null) && { printf '%s\n' "$l"; return 0; }
  if w=$(rest_limited); then
    echo "$w REST" > "$tmp/wake"
    return 3
  fi
  return 1
}
# A look another waiter of this PR kept, if younger than $1 s, or its limit while it lasts: as ask_github says it.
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
# A look read into $got: 0; 1 where it could not be read. A limit reached is waited out, said once until when, and is
# no look unread.
waiting=
read_look() {
  local rc w kind t
  while :; do
    got=$(look "$(fresh)")
    rc=$?
    [ "$rc" = 3 ] || break
    read -r w kind < "$tmp/wake"
    if [ -z "$waiting" ]; then
      echo "GitHub's $kind quota is spent until $(utc "$w") (UTC): waiting until then (this is not a failure)"
      waiting=1
    fi
    t=$(now)
    sleep $((w > t ? w - t : 1))
  done
  waiting=
  [ "$rc" = 0 ] && pace
  return "$rc"
}
# What the failed check runs said of their failure (their annotations at level failure), indented under each.
notes() {
  local ids
  ids=$(jq -c '[.[] | select(.id != null) | .id]' <<< "$1")
  [ "$ids" = '[]' ] && return 0
  jq -cn --argjson ids "$ids" '{variables: {ids: $ids}, query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckRun { id annotations(first: 5) { nodes { annotationLevel title message } } } } }"}' |
    gh api graphql --input - 2>/dev/null |
    jq -r '.data.nodes[] | select(. != null) | .id as $id
      | [.annotations.nodes[] | select(.annotationLevel == "FAILURE" and (.message // "") != ""
          and .message != "Process completed with exit code 1.")][:3][]
      | ((if (.title // "") != "" then "\(.title): " else "" end) + .message) as $m
      | "\($id)\t\((if ($m | length) > 600 then $m[:600] + " …" else $m end) | gsub("\n"; "\n      "))"' 2>/dev/null
}

read_look || exit 2
l=$got
read_at=$SECONDS
sha=$(jq -r .sha <<< "$l")
echo "PR #$pr $repo at $sha"

# A PR from a fork has no run at all until the repository approves it: waiting would last until a timeout.
if [ "$(jq -r .cross <<< "$l")" = true ] && [ "$(jq '.runs | length' <<< "$l")" = 0 ]; then
  echo "This PR comes from a fork and its commit has no run yet: approve its runs (gh api -X POST repos/$repo/actions/runs/<id>/approve) or as the project does, then run this again"
  exit 4
fi

while :; do
  now=$(jq -r .sha <<< "$l")
  if [ -n "$now" ] && [ "$now" != "$sha" ]; then
    echo "The PR got a new commit $now (was $sha): run this again"
    exit 3
  fi
  bad=$(jq -c '[.checks[] | select(.bucket == "fail" or .bucket == "cancel")]' <<< "$l")
  if [ "$bad" != '[]' ]; then
    echo "Failed:"
    said=$(notes "$bad")
    # (fields apart by US, not a tab: read joins empty tab-separated fields, and REST's checks have no id)
    jq -r '.[] | "\(.id // "")\u001f\(.name)\u001f\(.link)"' <<< "$bad" | while IFS=$'\x1f' read -r id name link; do
      printf '%s\t%s\n' "$name" "$link"
      [ -n "$id" ] && [ -n "$said" ] && awk -F'\t' -v id="$id" '$1 == id { sub(/^[^\t]*\t/, ""); print "    " $0 }' <<< "$said"
    done
    exit 1
  fi
  # A run dispatched by hand is not always among the PR's checks; completed can still be failed or cancelled.
  bad_runs=$(jq -r '.runs[] | select(.status == "completed" and .conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral") | "\(.name)\t\(.conclusion)\t\(.url)"' <<< "$l")
  if [ -n "$bad_runs" ]; then
    echo "Runs failed:"
    printf '%s\n' "$bad_runs"
    exit 1
  fi
  if [ "$(jq '(.runs | length) > 0 and ([.runs[] | select(.status != "completed")] | length) == 0 and ([.checks[] | select(.bucket == "pending")] | length) == 0 and (.checks | length) > 0' <<< "$l")" = true ]; then
    echo "All passed: $(jq -r '[.checks[] | .bucket] | group_by(.) | map("\(.[0]) \(length)") | join(", ")' <<< "$l"); runs: $(jq -r '[.runs[].name] | join(" ")' <<< "$l")"
    exit 0
  fi
  # (a look that fails is tried again at the next, as before, but not for ever: a token gone or GitHub down would leave
  # whoever waits on this waiting with no word)
  unread=0
  until sleep "$(gap)"; read_look; do
    unread=$((unread + 1))
    if [ "$unread" -ge "$most" ]; then
      echo "GitHub could not be read for $unread looks in a row ($((SECONDS - read_at)) s since the last one read): see that gh auth status is signed in and the repository is there, then run this again" >&2
      exit 2
    fi
  done
  l=$got
  read_at=$SECONDS
done

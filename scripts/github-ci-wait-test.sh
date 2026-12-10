#!/bin/bash
# Offline: the stillfail-github-ci skill's ci-wait.sh and run-wait.sh, over a gh that stands in for GitHub, look after
# look. Each says a failure (exit 1) only from one whole reading that has a failed check or job in it: a look that reads
# nothing, no JSON, two documents or a partial answer is not seen, and the next look is made (the first one unread, or
# the last of too many in a row: 2).
set -u
D=$(cd "$(dirname "$0")/.." && pwd)/station/assets/skills/stillfail-github-ci
fail() { echo "github-ci-wait-test: $*" >&2; exit 1; }
T=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/github-ci-wait-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
# What gh says is $S/<look>.<what> (else $S/all.<what>), exiting with $S/<look>.<what>.code (else 0); nothing there
# fails as GitHub out of reach does. A look begins with its GraphQL query (one a look), the REST calls after it in the
# same look; the failed checks' annotations (`--input -`) are no look.
cat > "$T/bin/gh" <<'EOF'
#!/bin/bash
n=$(cat "$S/n" 2>/dev/null || echo 0)
serve() {
  local f=$S/$n.$1
  [ -f "$f" ] || f=$S/all.$1
  [ -f "$f" ] || { echo "gh: $1: unreachable" >&2; exit 1; }
  cat "$f"
  exit "$(cat "$f.code" 2>/dev/null || echo 0)"
}
case "$1 $2" in
  "api graphql")
    case " $* " in *" --input - "*) cat > /dev/null; serve notes ;; esac
    n=$((n + 1)); echo "$n" > "$S/n"; serve graphql ;;
  "api repos/"*)
    case "$2" in */check-runs*) serve checkruns ;; */status*) serve statuses ;; *) serve head ;; esac ;;
  "pr view") case " $* " in *headRefOid*) serve sha ;; *) serve cross ;; esac ;;
  "pr checks") serve checks ;;
  "run list") serve runs ;;
  "run view") serve view ;;
esac
echo "gh: not stood in for: $*" >&2
exit 1
EOF
chmod +x "$T/bin/gh"

# put <look|all> <what> <stdout> [exit code]
put() { printf '%s' "$3" > "$S/$1.$2"; [ -z "${4:-}" ] || echo "$4" > "$S/$1.$2.code"; }
fresh() { S=$T/s$((++case_no)); mkdir "$S"; }
case_no=0
# A PR's GraphQL answer at commit $1 with its check runs given as name:STATUS:CONCLUSION.
pr() {
  local sha=$1 c runs=() n s k
  shift
  for c in "$@"; do
    IFS=: read -r n s k <<< "$c"
    runs+=("$(jq -cn --arg n "$n" --arg s "$s" --arg k "$k" '{id: "CR_\($n)", name: $n, status: $s,
      conclusion: (if $k == "" then null else $k end), detailsUrl: "https://github.test/o/r/runs/\($n)"}')")
  done
  jq -cn --arg sha "$sha" --argjson runs "[$(IFS=,; echo "${runs[*]}")]" '{data: {repository: {pullRequest: {
    isCrossRepository: false, headRefOid: $sha, commits: {nodes: [{commit: {oid: $sha, status: null, checkSuites: {
      pageInfo: {hasNextPage: false}, nodes: [{
        status: (if all($runs[]; .status == "COMPLETED") then "COMPLETED" else "IN_PROGRESS" end),
        conclusion: (if any($runs[]; .status != "COMPLETED") then null
          elif any($runs[]; .conclusion == "FAILURE") then "FAILURE" else "SUCCESS" end),
        workflowRun: {databaseId: 7, url: "https://github.test/o/r/actions/runs/7", workflow: {name: "pipeline"}},
        checkRuns: {pageInfo: {hasNextPage: false}, nodes: $runs}}]}}}]}}}}}'
}
GREEN=$(pr aaa build:COMPLETED:SUCCESS test:COMPLETED:SUCCESS)
PENDING=$(pr aaa build:COMPLETED:SUCCESS test:IN_PROGRESS:)
RED=$(pr aaa build:COMPLETED:FAILURE test:COMPLETED:SUCCESS)
PARTIAL='{"data":{"repository":{"pullRequest":null}},"errors":[{"type":"SERVICE_UNAVAILABLE","message":"timeout"}]}'

# Runs the script given with its arguments, CI_WAIT_EVERY and RUN_WAIT_EVERY 0 (no wait between looks), 3 looks in a
# row unread ending it (CI_WAIT_UNREAD, RUN_WAIT_UNREAD), cut in 5 s (142: perl's own status, its process group killed)
# where it would wait on.
run() {
  S=$S PATH="$T/bin:$PATH" CI_WAIT_EVERY=0 RUN_WAIT_EVERY=0 CI_WAIT_UNREAD=3 RUN_WAIT_UNREAD=3 perl -e '
    my $pid = fork // die; if (!$pid) { setpgrp; exec @ARGV or die }
    $SIG{ALRM} = sub { kill "KILL", -$pid; waitpid $pid, 0; exit 142 }; alarm 5;
    waitpid $pid, 0; exit($? >> 8)' bash "$@" > "$T/out" 2>&1
}
# ends <exit code> <name of the case> <script and arguments...>
ends() {
  local want=$1 what=$2 code=0
  shift 2
  run "$@" || code=$?
  [ "$code" = "$want" ] || { cat "$T/out" >&2; fail "$what: exit $code, not $want"; }
  ! grep -q '^jq: ' "$T/out" || { cat "$T/out" >&2; fail "$what: jq complained"; }
}
said() { grep -qF -- "$2" "$T/out" || { cat "$T/out" >&2; fail "$1: did not say '$2'"; }; }
not_said() { ! grep -qF -- "$2" "$T/out" || { cat "$T/out" >&2; fail "$1: said '$2'"; }; }
ci() { ends "$1" "ci-wait: $2" "$D/ci-wait.sh" 5 o/r; }

# ci-wait.sh: what a whole look says
fresh; put all graphql "$GREEN"
ci 0 "all passed"; said "all passed" $'All passed: pass 2; runs: pipeline'
fresh; put all graphql "$RED"; put all notes '{"data":{"nodes":[{"id":"CR_build","annotations":{"nodes":[{"annotationLevel":"FAILURE","title":"t.test","message":"expected 1"}]}}]}}'
ci 1 "a failed check"; said "a failed check" $'Failed:\nbuild\thttps://github.test/o/r/runs/build\n    t.test: expected 1'
not_said "a failed check" $'test\thttps'
fresh; put 1 graphql "$PENDING"; put 2 graphql "$(pr bbb build:COMPLETED:SUCCESS)"
ci 3 "a new commit"; said "a new commit" "The PR got a new commit bbb (was aaa)"
# (read by REST where GraphQL fails: gh pr checks' buckets, gh run list's runs)
fresh; put all sha aaa; put all cross false
put all checks '[{"name":"build","bucket":"pass","link":"l"},{"name":"test","bucket":"pass","link":"l"}]'
put all runs '[{"name":"pipeline","status":"completed","conclusion":"success","url":"u"}]'
ci 0 "all passed, by REST"; said "all passed, by REST" "All passed: pass 2"

# ci-wait.sh: the first look unread is 2, not a failure
fresh
ci 2 "nothing read at first"; not_said "nothing read at first" "Failed:"
fresh; put all graphql 'Bad Gateway'
ci 2 "no JSON at first"; not_said "no JSON at first" "Failed:"
fresh; put all graphql "$PARTIAL" 1
ci 2 "a partial answer at first"

# ci-wait.sh: a look unread after the first is not seen; the next whole one is judged
unread() { # <name> then sets look 2 as that name says
  case "$1" in
    "nothing read") ;;
    "no JSON") put 2 graphql '<html>502 Bad Gateway</html>' ;;
    "two documents") put 2 graphql "$PENDING$PENDING" ;;
    "a partial answer") put 2 graphql "$PARTIAL" 1 ;;
    "REST's checks no JSON") put 2 sha aaa; put 2 cross false; put 2 checks 'rate limited'; put 2 runs '[]' ;;
    "REST's runs not a list") put 2 sha aaa; put 2 cross false; put 2 checks '[]'; put 2 runs '{"message":"Bad credentials"}' ;;
  esac
}
for how in "nothing read" "no JSON" "two documents" "a partial answer" "REST's checks no JSON" "REST's runs not a list"; do
  fresh; put 1 graphql "$PENDING"; unread "$how"; put 3 graphql "$PENDING"; put 4 graphql "$GREEN"
  ci 0 "$how, then passed"; not_said "$how, then passed" "Failed:"; said "$how, then passed" "All passed: pass 2"
  fresh; put 1 graphql "$PENDING"; unread "$how"; put 3 graphql "$RED"
  ci 1 "$how, then failed"; said "$how, then failed" $'Failed:\nbuild\thttps://github.test/o/r/runs/build'
done
# ci-wait.sh: by REST, a call that failed is a look not seen, never an empty list or a PR from no fork; gh pr checks
# exits 8 with a check pending and 1 with one failed, and what it says then is read
RUNNING='[{"name":"pipeline","status":"in_progress","conclusion":"","url":"u"}]'
DONE='[{"name":"pipeline","status":"completed","conclusion":"success","url":"u"}]'
rest() { # <look|all> <checks> <checks' exit code> [runs, else RUNNING]
  put "$1" sha aaa; put "$1" cross false; put "$1" checks "$2" "$3"; put "$1" runs "${4:-$RUNNING}"
}
fresh; put all sha aaa; put all cross true; put all checks '[]'; put all runs '' 1
ci 2 "a fork's runs unread"; not_said "a fork's runs unread" "comes from a fork"
fresh; put all sha aaa; put all cross '' 1; put all checks '[]'; put all runs '[]'
ci 2 "whether from a fork unread"
fresh; put 1 graphql "$PENDING"; rest all '' 1
ci 2 "gh pr checks failing, saying nothing"; said "gh pr checks failing, saying nothing" "could not be read for 3 looks"
# (gh pr checks says nothing and exits 1 where the commit has no check yet: none counted, that is an empty list)
fresh; put all sha aaa; put all cross true; put all checks '' 1; put all runs '[]'; put all checkruns 0; put all statuses 0
ci 4 "a fork's PR with no check nor run yet"; said "a fork's PR with no check nor run yet" "comes from a fork"
fresh; rest 1 '' 1; put 1 checkruns 0; put 1 statuses 0; put 2 graphql "$GREEN"
ci 0 "no check yet, then passed"; said "no check yet, then passed" "All passed: pass 2"
fresh; rest all '' 1; put all checkruns 0; put all statuses 0
ci 142 "no check yet, waited for"
fresh; put 1 graphql "$PENDING"; rest all '' 1; put all checkruns 2; put all statuses 0
ci 2 "gh pr checks saying nothing, its commit with checks"; said "gh pr checks saying nothing, its commit with checks" "could not be read for 3 looks"
fresh; put 1 graphql "$PENDING"; rest all '' 1; put all checkruns 0
ci 2 "gh pr checks saying nothing, statuses unread"
fresh; rest 1 '[{"name":"build","bucket":"pass","link":"l"},{"name":"test","bucket":"pending","link":"l"}]' 8
rest 2 '[{"name":"build","bucket":"pass","link":"l"},{"name":"test","bucket":"pass","link":"l"}]' 0 "$DONE"
ci 0 "gh pr checks exiting 8 with one pending"; said "gh pr checks exiting 8 with one pending" "All passed: pass 2"
fresh; rest 1 '[{"name":"build","bucket":"fail","link":"https://github.test/b"},{"name":"test","bucket":"pending","link":"l"}]' 1
ci 1 "gh pr checks exiting 1 with one failed"; said "gh pr checks exiting 1 with one failed" $'Failed:\nbuild\thttps://github.test/b'

# ci-wait.sh: a GraphQL answer with errors is not taken, though what data it has passes; a run or check completed with
# no conclusion yet is not read whole
fresh; put 1 graphql "$PENDING"; put 2 graphql "$(jq -c '. + {errors: [{message: "timeout"}]}' <<< "$GREEN")" 1
put 3 graphql "$RED"
ci 1 "GraphQL's errors beside data that passes"; not_said "GraphQL's errors beside data that passes" "All passed"
fresh; put 1 graphql "$PENDING"; rest 2 '[{"name":"build","bucket":"pass","link":"l"}]' 0 '[{"name":"pipeline","status":"completed","conclusion":null,"url":"u"}]'
put 3 graphql "$GREEN"
ci 0 "a run completed with no conclusion, then passed"; not_said "a run completed with no conclusion, then passed" "Runs failed"
fresh; put 1 graphql "$PENDING"; put 2 graphql "$(pr aaa build:COMPLETED:SUCCESS test:COMPLETED:)"; put 3 graphql "$RED"
ci 1 "a check completed with no conclusion, then failed"
said "a check completed with no conclusion, then failed" $'Failed:\nbuild\thttps://github.test/o/r/runs/build'
not_said "a check completed with no conclusion, then failed" $'test\thttps'

# ci-wait.sh: 3 looks in a row unread end it (2, saying so); 2 do not, and a look read counts again from none
fresh; put 1 graphql "$PENDING"
ci 2 "3 looks unread"; said "3 looks unread" "GitHub could not be read for 3 looks in a row"
not_said "3 looks unread" "Failed:"
fresh; put 1 graphql "$PENDING"; put 4 graphql "$GREEN"
ci 0 "2 looks unread, then passed"; said "2 looks unread, then passed" "All passed: pass 2"
fresh; put 1 graphql "$PENDING"; put 4 graphql "$RED"
ci 1 "2 looks unread, then failed"; said "2 looks unread, then failed" $'Failed:\nbuild\thttps://github.test/o/r/runs/build'
fresh; put 1 graphql "$PENDING"; put 4 graphql "$PENDING"; put 7 graphql "$GREEN"
ci 0 "2 unread, 1 read, 2 unread, then passed"; said "2 unread, 1 read, 2 unread, then passed" "All passed: pass 2"

# run-wait.sh: <run id> on commit aaa, its suite through GraphQL, gh run view where GraphQL cannot say it
suite() { # <run id> <job:STATUS:CONCLUSION...>
  local id=$1 c jobs=() n s k
  shift
  for c in "$@"; do
    IFS=: read -r n s k <<< "$c"
    jobs+=("$(jq -cn --arg n "$n" --arg s "$s" --arg k "$k" '{id: "CR_\($n)", name: $n, status: $s,
      conclusion: (if $k == "" then null else $k end), detailsUrl: "https://github.test/o/r/job/\($n)"}')")
  done
  jq -cn --argjson id "$id" --argjson jobs "[$(IFS=,; echo "${jobs[*]}")]" '{data: {repository: {object: {checkSuites: {
    nodes: [{status: (if all($jobs[]; .status == "COMPLETED") then "COMPLETED" else "IN_PROGRESS" end),
      conclusion: (if any($jobs[]; .status != "COMPLETED") then null
        elif any($jobs[]; .conclusion == "FAILURE") then "FAILURE" else "SUCCESS" end),
      workflowRun: {databaseId: $id, url: "https://github.test/o/r/actions/runs/\($id)"},
      checkRuns: {pageInfo: {hasNextPage: false}, nodes: $jobs}}]}}}}}'
}
rw() { ends "$1" "run-wait: $2" "$D/run-wait.sh" o/r 9; }
RGREEN=$(suite 9 deploy:COMPLETED:SUCCESS)
RPENDING=$(suite 9 deploy:IN_PROGRESS:)
RRED=$(suite 9 deploy:COMPLETED:FAILURE)

fresh; put all head aaa; put all graphql "$RGREEN"
rw 0 "succeeded"; said "succeeded" "all runs succeeded: 9"
fresh; put all head aaa; put all graphql "$RRED"
rw 1 "a failed job"; said "a failed job" $'run 9 failed:\ndeploy\thttps://github.test/o/r/job/deploy'
fresh; put all head aaa; put all view '{"status":"completed","conclusion":"success","jobs":[{"name":"deploy","status":"completed","conclusion":"success","url":"u"}]}'
rw 0 "succeeded, by gh run view"
fresh; put all head aaa
rw 2 "nothing read at first"; said "nothing read at first" "cannot read run 9"
fresh; put all head aaa; put all view ''
rw 2 "gh run view saying nothing at first"; not_said "gh run view saying nothing at first" "failed"
runread() {
  case "$1" in
    "nothing read") ;;
    "no JSON") put 2 view 'Bad Gateway' ;;
    "empty") put 2 view '' ;;
    "two documents") put 2 graphql "$RPENDING$RPENDING" ;;
    "a partial answer") put 2 graphql '{"data":{"repository":{"object":null}},"errors":[{"message":"timeout"}]}' 1 ;;
    "jobs not a list") put 2 view '{"status":"in_progress","conclusion":"","jobs":null}' ;;
  esac
}
for how in "nothing read" "no JSON" "empty" "two documents" "a partial answer" "jobs not a list"; do
  fresh; put all head aaa; put 1 graphql "$RPENDING"; runread "$how"; put 3 graphql "$RGREEN"
  rw 0 "$how, then succeeded"; not_said "$how, then succeeded" "failed"
  fresh; put all head aaa; put 1 graphql "$RPENDING"; runread "$how"; put 3 graphql "$RRED"
  rw 1 "$how, then failed"; said "$how, then failed" $'run 9 failed:\ndeploy\thttps://github.test/o/r/job/deploy'
done
# run-wait.sh: a GraphQL answer with errors is not taken; a run or job completed with no conclusion is not read whole
fresh; put all head aaa; put 1 graphql "$RPENDING"; put 2 graphql "$(jq -c '. + {errors: [{message: "timeout"}]}' <<< "$RGREEN")" 1
put 3 graphql "$RRED"
rw 1 "GraphQL's errors beside data that succeeded"; not_said "GraphQL's errors beside data that succeeded" "all runs succeeded"
fresh; put all head aaa; put 1 graphql "$RPENDING"; put 2 view '{"status":"completed","conclusion":null,"jobs":[]}'
put 3 graphql "$RGREEN"
rw 0 "a run completed with no conclusion, then succeeded"; not_said "a run completed with no conclusion, then succeeded" "ended"
fresh; put all head aaa; put 1 graphql "$RPENDING"
put 2 graphql "$(jq -c '.data.repository.object.checkSuites.nodes[0].conclusion = null' <<< "$RGREEN")"; put 3 graphql "$RRED"
rw 1 "a suite completed with no conclusion, then failed"; not_said "a suite completed with no conclusion, then failed" "ended"
said "a suite completed with no conclusion, then failed" $'run 9 failed:\ndeploy'
fresh; put all head aaa; put 1 graphql "$RPENDING"
put 2 view '{"status":"completed","conclusion":"success","jobs":[{"name":"deploy","status":"completed","conclusion":null,"url":"u"}]}'
put 3 graphql "$RRED"
rw 1 "a job completed with no conclusion, then failed"; not_said "a job completed with no conclusion, then failed" "all runs succeeded"

# run-wait.sh: 3 looks in a row unread end it (2, saying so); 2 do not, and a look read counts again from none
fresh; put all head aaa; put 1 graphql "$RPENDING"
rw 2 "3 looks unread"; said "3 looks unread" "cannot read run 9 for 3 looks in a row"
fresh; put all head aaa; put 1 graphql "$RPENDING"; put 4 graphql "$RGREEN"
rw 0 "2 looks unread, then succeeded"; said "2 looks unread, then succeeded" "all runs succeeded: 9"
fresh; put all head aaa; put 1 graphql "$RPENDING"; put 4 graphql "$RRED"
rw 1 "2 looks unread, then failed"; said "2 looks unread, then failed" $'run 9 failed:\ndeploy\thttps://github.test/o/r/job/deploy'
fresh; put all head aaa; put 1 graphql "$RPENDING"; put 4 graphql "$RPENDING"; put 7 graphql "$RGREEN"
rw 0 "2 unread, 1 read, 2 unread, then succeeded"; said "2 unread, 1 read, 2 unread, then succeeded" "all runs succeeded: 9"
echo "github-ci-wait-test: ok"

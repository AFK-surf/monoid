#!/bin/bash
# Offline: the stillfail-github-ci skill's ci-wait.sh, run-wait.sh and mq-wait.sh, over a gh that stands in for GitHub, look after
# look. Each says a failure (exit 1) only from one whole reading that has a failed check or job in it: a look that reads
# nothing, no JSON, two documents or a partial answer is not seen, and the next look is made (the first one unread, or
# the last of too many in a row: 2).
set -u
D=$(cd "$(dirname "$0")/.." && pwd)/station/assets/skills/stillfail-github-ci
fail() { echo "github-ci-wait-test: $*" >&2; exit 1; }
T=""
if [ "$(uname -s)" = Linux ] && [ -d /dev/shm ] && [ -w /dev/shm ]; then
  shm_kb=$(df -Pk /dev/shm 2>/dev/null | awk 'NR==2 {print $4}')
  if [[ "$shm_kb" =~ ^[0-9]+$ ]] && [ "$shm_kb" -ge 262144 ]; then
    cand=$(mktemp -d /dev/shm/github-ci-wait-test.XXXXXX 2>/dev/null || true)
    if [ -n "$cand" ]; then
      printf '#!/bin/bash\nexit 0\n' > "$cand/.exec-check"
      chmod +x "$cand/.exec-check"
      if "$cand/.exec-check" 2>/dev/null; then
        rm -f "$cand/.exec-check"
        T=$cand
      else
        rm -rf "$cand"
      fi
    fi
  fi
fi
[ -n "$T" ] || T=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/github-ci-wait-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
W=$T
mkdir "$T/bin" "$T/count"
printf '#!/bin/bash\necho "$*" >> "$S/calls"\nexit 1\n' > "$T/count/gh"
chmod +x "$T/count/gh"
# What gh says is $S/<look>.<what> (else $S/all.<what>), exiting with $S/<look>.<what>.code (else 0), on stderr
# $S/<look>.<what>.err; nothing there fails as GitHub out of reach does. A look begins with its GraphQL query (one a
# look), the REST calls after it in the same look (each written in $S/rest); the failed checks' annotations
# (`--input -`) are no look. With -i a GraphQL answer comes after its status line and headers ($S/<look>.graphql.head,
# else 200 and none).
cat > "$T/bin/gh" <<'EOF'
#!/bin/sh
# (a case with no clock is cut by its calls: past 60, three times the most any case that ends makes, it waits on,
# whatever the machine's speed)
if [ ! -f "$S/clock" ]; then
  c=0
  [ ! -f "$S/ghcalls" ] || IFS= read -r c < "$S/ghcalls" || true
  c=$((${c:-0} + 1))
  printf '%s\n' "$c" > "$S/ghcalls"
  [ "$c" -le 60 ] || : > "$S/cut"
fi
n=0
[ ! -f "$S/n" ] || IFS= read -r n < "$S/n" || true
n=${n:-0}
serve() {
  _f=$S/$n.$1
  [ -f "$_f" ] || _f=$S/all.$1
  [ -f "$_f" ] || { printf 'gh: %s: unreachable\n' "$1" >&2; exit 1; }
  [ ! -f "$_f.err" ] || cat "$_f.err" >&2
  if [ -f "$_f.code" ]; then
    IFS= read -r _code < "$_f.code" || true
    cat "$_f"
    exit "${_code:-0}"
  fi
  exec cat "$_f"
}
case "$1 $2" in
  "api graphql")
    case " $* " in *" --input - "*) cat > /dev/null; serve notes ;; esac
    n=$((n + 1)); printf '%s\n' "$n" > "$S/n"
    case " $* " in *" -i "*)
      if [ -f "$S/$n.graphql.head" ]; then cat "$S/$n.graphql.head"; else printf 'HTTP/2.0 200 OK\r\n'; fi
      printf '\r\n' ;;
    esac
    serve graphql ;;
esac
serve_head() {
  _h=$S/$n.$1.head
  [ -f "$_h" ] || _h=$S/all.$1.head
  if [ -f "$_h" ]; then
    cat "$_h"
    printf '\r\n'
  fi
  exit 1
}
printf '%s\n' "$*" >> "$S/rest"
case "$1 $2" in
  "repo view")
    _rn=0
    [ ! -f "$S/rn" ] || IFS= read -r _rn < "$S/rn" || true
    _rn=$((${_rn:-0} + 1))
    n=r$_rn
    printf '%s\n' "$_rn" > "$S/rn"
    serve repo ;;
  "api rate_limit") serve ratelimit ;;
  "api user")
    if [ "$n" = 0 ] && [ -f "$S/rn" ]; then
      IFS= read -r _rn < "$S/rn" || true
      n=r${_rn:-0}
    fi
    case " $* " in *" -i "*) serve_head user ;; esac
    serve user ;;
  "api repos/"*)
    case " $* " in *" -i "*)
      case "$2" in
        */pulls/*) serve_head pulls ;;
        */check-runs*) serve_head checkruns ;;
        */status*) serve_head statuses ;;
        */actions/runs\?*) serve_head runs ;;
        *) serve_head head ;;
      esac ;;
    esac
    case "$2" in */check-runs*) serve checkruns ;; */status*) serve statuses ;; *) serve head ;; esac ;;
  "pr view") case " $* " in *headRefOid*) serve sha ;; *) serve cross ;; esac ;;
  "pr checks") serve checks ;;
  "run list") serve runs ;;
  "run view") serve view ;;
esac
printf 'gh: not stood in for: %s\n' "$*" >&2
exit 1
EOF
chmod +x "$T/bin/gh"
# A clock that only sleeping moves, where a case sets one ($S/clock, seconds, from $S/clock0): date +%s says it, and
# sleep adds to it (each sleep written in $S/slept); past two days of it the case is cut, as waiting on.
real_sleep=$(command -v sleep)
real_date=$(command -v date)
cat > "$T/bin/sleep" <<EOF
#!/bin/sh
[ -f "\$S/clock" ] || exec '$real_sleep' "\$@"
printf '%s\n' "\$1" >> "\$S/slept"
_now=0; IFS= read -r _now < "\$S/clock" || true
_c0=0; IFS= read -r _c0 < "\$S/clock0" || true
_d=\${1%%.*}
while [ "\${_d#0}" != "\$_d" ] && [ "\$_d" != 0 ]; do _d=\${_d#0}; done
_now=\$((\${_now:-0} + \${_d:-0}))
printf '%s\n' "\$_now" > "\$S/clock"
[ "\$_now" -le \$((\${_c0:-0} + 172800)) ] || : > "\$S/cut"
EOF
cat > "$T/bin/date" <<EOF
#!/bin/sh
if [ -f "\$S/clock" ]; then
  case " \$* " in *" +%s "*)
    IFS= read -r _clk < "\$S/clock" || true
    printf '%s\n' "\$_clk"
    exit 0 ;;
  esac
fi
exec '$real_date' "\$@"
EOF
chmod +x "$T/bin/sleep" "$T/bin/date"

# put <look|all> <what> <stdout> [exit code]
put() { printf '%s' "$3" > "$S/$1.$2"; [ -z "${4:-}" ] || echo "$4" > "$S/$1.$2.code"; }
fresh() { S=$W/s$((++case_no)); mkdir "$S"; }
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
RUNNING='[{"name":"pipeline","status":"in_progress","conclusion":"","url":"u"}]'
DONE='[{"name":"pipeline","status":"completed","conclusion":"success","url":"u"}]'

# Runs the script given with its arguments, CI_WAIT_EVERY, RUN_WAIT_EVERY and MQ_WAIT_EVERY 0 (no wait between looks), 3 looks in a
# row unread ending it (CI_WAIT_UNREAD, RUN_WAIT_UNREAD, MQ_WAIT_UNREAD), cut where it would wait on (142: perl's own
# status, its process group killed): by its clock past two days, or with none past 60 calls of gh ($S/cut), never by
# how long it took, which is the machine's (a case cut in 5 s of it failed on a busy runner). 120 s of the wall clock
# is a hang (143), not waiting on.
# One persistent perl watchdog per group: eliminates per-case perl startup while preserving exact process-group kill
# on $S/cut (142) and the 120 s wall hang bound (143).
wd_start() {
  mkfifo "$W/wd.in" "$W/wd.out"
  PATH="$T/bin:$PATH" perl -MPOSIX=:sys_wait_h -MTime::HiRes=sleep -e '
    my ($in_path, $out_path) = @ARGV;
    open my $in, "<", $in_path or die $!;
    open my $out, ">", $out_path or die $!;
    select((select($out), $| = 1)[0]);
    while (defined(my $hdr = <$in>)) {
      chomp $hdr;
      last if $hdr eq "";
      my $n = $hdr + 0;
      local $/ = "\0";
      my @fields;
      for (1 .. $n) {
        my $v = <$in>;
        defined $v or exit 0;
        chop $v;
        push @fields, $v;
      }
      my ($s, $every, $max_set, $max_v, $git_set, $git_v, $cwd, $log, @argv) = @fields;
      my $pid = fork // die $!;
      if (!$pid) {
        close $in;
        close $out;
        $ENV{S} = $s;
        $ENV{CI_WAIT_EVERY} = $ENV{RUN_WAIT_EVERY} = $ENV{MQ_WAIT_EVERY} = $every;
        $ENV{CI_WAIT_UNREAD} = $ENV{RUN_WAIT_UNREAD} = $ENV{MQ_WAIT_UNREAD} = 3;
        if ($max_set eq "1") { $ENV{MQ_WAIT_MAX_SECS} = $max_v } else { delete $ENV{MQ_WAIT_MAX_SECS} }
        if ($git_set eq "1") { $ENV{GIT_DIR} = $git_v } else { delete $ENV{GIT_DIR} }
        chdir $cwd or die $!;
        open STDOUT, ">", $log or die $!;
        open STDERR, ">&STDOUT" or die $!;
        setpgrp;
        exec @argv or die $!;
      }
      my ($cut, $hang, $rc) = ("$s/cut", time + 120, 0);
      while (1) {
        if (waitpid($pid, WNOHANG) == $pid) { $rc = (-e $cut ? 142 : ($? >> 8)); last }
        if (-e $cut) { kill "KILL", -$pid; waitpid $pid, 0; $rc = 142; last }
        if (time > $hang) { kill "KILL", -$pid; waitpid $pid, 0; $rc = 143; last }
        sleep 0.01;
      }
      print $out "$rc\n";
    }
  ' "$W/wd.in" "$W/wd.out" &
  WD_PID=$!
  exec 7>"$W/wd.in"
  exec 8<"$W/wd.out"
}
wd_stop() {
  exec 7>&- 2>/dev/null || true
  exec 8<&- 2>/dev/null || true
  [ -z "${WD_PID:-}" ] || { wait "$WD_PID" 2>/dev/null || true; WD_PID=""; }
}
WD_PID=""
_out=""
run() {
  local _every=${EVERY:-0} _max_set=0 _max_v="" _git_set=0 _git_v="" _rc
  if [ "${MQ_WAIT_MAX_SECS+x}" = x ]; then _max_set=1; _max_v=$MQ_WAIT_MAX_SECS; fi
  if [ "${GIT_DIR+x}" = x ]; then _git_set=1; _git_v=$GIT_DIR; fi
  printf '%s\n' $((9 + $#)) >&7
  printf '%s\0' "$S" "$_every" "$_max_set" "$_max_v" "$_git_set" "$_git_v" "$PWD" "$W/out" bash "$@" >&7
  IFS= read -r _rc <&8 || fail "watchdog exited unexpectedly"
  return "$_rc"
}
# ends <exit code> <name of the case> <script and arguments...>
ends() {
  local want=$1 what=$2 code=0
  shift 2
  run "$@" || code=$?
  _out=""
  [ ! -f "$W/out" ] || IFS= read -rd '' _out < "$W/out" || true
  [ "$code" = "$want" ] || { printf '%s' "$_out" >&2; fail "$what: exit $code, not $want"; }
  case "$_out" in "jq: "* | *$'\njq: '*) printf '%s' "$_out" >&2; fail "$what: jq complained" ;; esac
}
said() { [[ $_out == *"$2"* ]] || { printf '%s' "$_out" >&2; fail "$1: did not say '$2'"; }; }
not_said() { [[ $_out != *"$2"* ]] || { printf '%s' "$_out" >&2; fail "$1: said '$2'"; }; }
ci() { ends "$1" "ci-wait: $2" "$D/ci-wait.sh" 5 o/r; }
T0=$(jq -n '"2026-12-11T02:00:00Z" | fromdate')
clocked() { fresh; printf '%s\n' "$T0" > "$S/clock"; printf '%s\n' "$T0" > "$S/clock0"; }
slept() { # <name> <seconds slept, in order>
  local _s=""
  [ ! -f "$S/slept" ] || IFS= read -rd '' _s < "$S/slept" || true
  _s=${_s//$'\n'/ }
  [ "$_s" = "$2 " ] || { printf '%s' "$_out" >&2; fail "$1: slept ${_s}not $2"; }
}
looks() {
  local _n=""
  [ ! -f "$S/n" ] || IFS= read -r _n < "$S/n" || true
  [ "$_n" = "$2" ] || fail "$1: ${_n} GraphQL looks, not $2"
}
no_rest() { # <name> [a REST call allowed]
  [ ! -s "$S/rest" ] && return 0
  local _rest=""
  IFS= read -rd '' _rest < "$S/rest" || true
  ! printf '%s' "$_rest" | grep -v "${2:-^$}" | grep -q . || fail "$1: asked REST: $_rest"
}
once() {
  local _line _cnt=0
  while IFS= read -r _line || [ -n "$_line" ]; do
    [[ $_line == *"$2"* ]] && _cnt=$((_cnt + 1))
  done <<< "$_out"
  [ "$_cnt" = 1 ] || { printf '%s' "$_out" >&2; fail "$1: did not say '$2' once"; }
}
# GraphQL's answer once its quota is spent, as GitHub gave it (200, an error of type RATE_LIMIT, gh exiting 1)
SPENT='{"errors":[{"type":"RATE_LIMIT","code":"graphql_rate_limit","message":"API rate limit already exceeded for user ID 1."}]}'
spent() { # <look> <reset, epoch>
  put "$1" graphql "$SPENT" 1
  printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: %s\r\nX-Ratelimit-Used: 5000\r\n' "$2" > "$S/$1.graphql.head"
}
# <answer> <remaining> [reset, epoch]: the answer with the quota its query read
rated() { jq -c --argjson r "$2" --argjson at "${3:-$((T0 + 3600))}" '.data.rateLimit = {remaining: $r, resetAt: ($at | todate)}' <<< "$1"; }

group_ci_basic() {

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
}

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

group_run_basic() {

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
}

# GitHub's quota. Cases on the clock above: looks EVERY s apart, from T0.
group_quota() {
# A spent GraphQL quota: no look by REST, none counted unread (3 end it), said once; then passed
clocked; put 1 graphql "$PENDING"; for i in 2 3 4 5 6; do spent $i $((T0 + 600)); done; put 7 graphql "$GREEN"
EVERY=30 ci 0 "GraphQL's quota spent, then passed"; said "GraphQL's quota spent, then passed" "All passed: pass 2"
once "GraphQL's quota spent" "GitHub's GraphQL quota is spent until 2026-12-11T02:10:00Z (UTC): waiting until then"
no_rest "GraphQL's quota spent"; slept "GraphQL's quota spent" "30 570 30 30 30 30"
# (a secondary limit: Retry-After)
clocked; put 1 graphql "$PENDING"; put 2 graphql '{"message":"You have exceeded a secondary rate limit."}' 1
printf 'HTTP/2.0 403 Forbidden\r\nRetry-After: 90\r\n' > "$S/2.graphql.head"; put 3 graphql "$RED"
EVERY=30 ci 1 "a secondary limit, then failed"; said "a secondary limit, then failed" $'Failed:\nbuild'
once "a secondary limit" "GitHub's GraphQL quota is spent until 2026-12-11T02:02:00Z"; no_rest "a secondary limit"
slept "a secondary limit" "30 90"
# A limit beside part of a look (more check runs than one query reads, the quota then spent): a limit, not REST's turn
clocked; put 1 graphql "$PENDING"
put 2 graphql "$(jq -c '.data.repository.pullRequest.commits.nodes[0].commit.checkSuites.pageInfo.hasNextPage = true' <<< "$PENDING")"
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: %s\r\n' $((T0 + 600)) > "$S/2.graphql.head"
put 3 graphql "$GREEN"
EVERY=30 ci 0 "a limit beside part of a look, then passed"; no_rest "a limit beside part of a look"
once "a limit beside part of a look" "GitHub's GraphQL quota is spent until 2026-12-11T02:10:00Z"
# REST's 429 with no words of a rate limit: a limit too
clocked; put 1 graphql "$PENDING"; put all ratelimit "4000 $((T0 + 300))"
for i in 2 3 4 5; do put $i graphql 'Bad Gateway' 1; put $i sha '' 1; echo 'gh: HTTP 429: Too Many Requests' > "$S/$i.sha.err"; done
put 6 graphql "$GREEN"
EVERY=30 ci 0 "REST's 429, then passed"; once "REST's 429" "GitHub's REST quota is spent until 2026-12-11T02:01:30Z (UTC)"
slept "REST's 429" "30 60 60 60 60"
# gh pr checks meeting GraphQL's limit says nothing: a limit, and no more calls in that look
clocked; put 1 graphql "$PENDING"; put all ratelimit "4000 $((T0 + 300)) $((T0 + 900))"
put 2 graphql 'Bad Gateway' 1; put 2 sha aaa; put 2 cross false; put 2 checks '' 1; put 2 checkruns 0; put 2 statuses 0
put 2 runs "$RUNNING"; echo 'GraphQL: API rate limit already exceeded for user ID 1.' > "$S/2.checks.err"; put 3 graphql "$GREEN"
EVERY=30 ci 0 "gh pr checks at a limit, then passed"; slept "gh pr checks at a limit" "30 870"
once "gh pr checks at a limit" "GitHub's GraphQL quota is spent until 2026-12-11T02:15:00Z (UTC)"
! grep -qE 'check-runs|/status|run list' "$S/rest" || fail "gh pr checks at a limit: asked on: $(cat "$S/rest")"
# A check named after a secondary limit, in an answer that reads (more check runs than one query reads): no limit
clocked; put all graphql "$(jq -c '.data.repository.pullRequest.commits.nodes[0].commit.checkSuites.pageInfo.hasNextPage = true' <<< "$(pr aaa 'secondary rate limit tests:COMPLETED:SUCCESS')")"
put all sha aaa; put all cross false; put all checks '[{"name":"secondary rate limit tests","bucket":"pass","link":"l"}]'; put all runs "$DONE"
EVERY=30 ci 0 "a check named after a secondary limit"; not_said "a check named after a secondary limit" "quota is spent"
# The repository from gh (no clone here: GIT_DIR as a hook sets it would find one), which met a limit: waited out,
# then asked again; another failure is 2 as before
clocked; put all ratelimit "4000 $((T0 + 300)) $((T0 + 600))"; put r1 repo '' 1
echo 'GraphQL: API rate limit already exceeded for user ID 1.' > "$S/r1.repo.err"; put all repo o/r; put all graphql "$GREEN"
cd "$S"; GIT_DIR=$S/no-git EVERY=30 ends 0 "ci-wait: the repository at a limit" "$D/ci-wait.sh" 5; cd - > /dev/null
once "the repository at a limit" "GitHub's GraphQL quota is spent until 2026-12-11T02:10:00Z (UTC)"; said "the repository at a limit" "PR #5 o/r at aaa"
clocked; put all repo '' 1; echo 'gh: Not Found (HTTP 404)' > "$S/all.repo.err"
cd "$S"; GIT_DIR=$S/no-git EVERY=30 ends 2 "ci-wait: the repository not found" "$D/ci-wait.sh" 5; cd - > /dev/null
said "the repository not found" "Not Found (HTTP 404)"
# A spent REST quota, where GraphQL failed otherwise: none counted unread either; it waits for REST's reset
clocked; put 1 graphql "$PENDING"; put all ratelimit "0 $((T0 + 300))"
for i in 2 3 4 5; do put $i graphql 'Bad Gateway' 1; put $i sha '' 1; echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' > "$S/$i.sha.err"; done
put 6 graphql "$GREEN"
EVERY=30 ci 0 "REST's quota spent, then passed"; said "REST's quota spent, then passed" "All passed: pass 2"
once "REST's quota spent" "GitHub's REST quota is spent until 2026-12-11T02:05:00Z (UTC)"; slept "REST's quota spent" "30 270 30 30 30"
# REST 403 with endpoint header remaining=0 beats stale /rate_limit that still reports remaining > 0
clocked; put 1 graphql "$PENDING"; put all ratelimit "4000 $((T0 + 300))"
put 2 graphql 'Bad Gateway' 1; put 2 sha '' 1; echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' > "$S/2.sha.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: %s\r\n' $((T0 + 900)) > "$S/2.pulls.head"
put 3 graphql "$GREEN"
EVERY=30 ci 0 "REST header reset beats stale /rate_limit"
once "ci-wait: REST header reset beats stale /rate_limit" "GitHub's REST quota is spent until 2026-12-11T02:15:00Z (UTC)"
slept "ci-wait: REST header reset beats stale /rate_limit" "30 870"
! grep -q '^api rate_limit ' "$S/rest" || fail "ci-wait: REST header reset called /rate_limit"
# REST 403 with Retry-After in endpoint header uses Retry-After
clocked; put 1 graphql "$PENDING"; put all ratelimit "4000 $((T0 + 300))"
put 2 graphql 'Bad Gateway' 1; put 2 sha '' 1; echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' > "$S/2.sha.err"
printf 'HTTP/2.0 403 Forbidden\r\nRetry-After: 120\r\n' > "$S/2.pulls.head"
put 3 graphql "$GREEN"
EVERY=30 ci 0 "REST header Retry-After"
once "ci-wait: REST header Retry-After" "GitHub's REST quota is spent until 2026-12-11T02:02:30Z (UTC)"
slept "ci-wait: REST header Retry-After" "30 120"
! grep -q '^api rate_limit ' "$S/rest" || fail "ci-wait: REST header Retry-After called /rate_limit"
# REST 403 with missing rate-limit headers falls back to /rate_limit
clocked; put 1 graphql "$PENDING"; put all ratelimit "0 $((T0 + 300))"
put 2 graphql 'Bad Gateway' 1; put 2 sha '' 1; echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' > "$S/2.sha.err"
printf 'HTTP/2.0 403 Forbidden\r\n' > "$S/2.pulls.head"
put 3 graphql "$GREEN"
EVERY=30 ci 0 "REST missing headers falls back to /rate_limit"
once "ci-wait: REST missing headers falls back to /rate_limit" "GitHub's REST quota is spent until 2026-12-11T02:05:00Z (UTC)"
slept "ci-wait: REST missing headers falls back to /rate_limit" "30 270"
grep -q '^api rate_limit ' "$S/rest" || fail "ci-wait: REST missing headers did not fall back to /rate_limit"

# Less GraphQL quota left, longer between looks: twice under 2500, four times under 1000, under 300 until the reset
clocked; put 1 graphql "$(rated "$PENDING" 4000)"; put 2 graphql "$(rated "$PENDING" 2000)"
put 3 graphql "$(rated "$PENDING" 800)"; put 4 graphql "$(rated "$PENDING" 100)"; put 5 graphql "$(rated "$GREEN" 4999)"
EVERY=30 ci 0 "a falling quota"; slept "a falling quota" "30 60 120 3390"
said "a falling quota" "GitHub's GraphQL quota is low (2000 left until 2026-12-11T03:00:00Z): looking every 60 s"
said "a falling quota" "GitHub's GraphQL quota is low (800 left until 2026-12-11T03:00:00Z): looking every 120 s"
said "a falling quota" "GitHub's GraphQL quota is low (100 left until 2026-12-11T03:00:00Z): the next look after that"

# run-wait.sh: the same
clocked; put all head aaa; put 1 graphql "$RPENDING"; for i in 2 3 4 5 6; do spent $i $((T0 + 600)); done; put 7 graphql "$RGREEN"
EVERY=30 rw 0 "GraphQL's quota spent, then succeeded"; said "GraphQL's quota spent, then succeeded" "all runs succeeded: 9"
once "GraphQL's quota spent" "GitHub's GraphQL quota is spent until 2026-12-11T02:10:00Z (UTC)"
no_rest "run-wait: GraphQL's quota spent" "^api repos/o/r/actions/runs/9 "; slept "run-wait: GraphQL's quota spent" "30 570 30 30 30 30"
clocked; put all head aaa; put 1 graphql "$(rated "$RPENDING" 2000)"; put 2 graphql "$(rated "$RPENDING" 800)"
put 3 graphql "$(rated "$RPENDING" 100)"; put 4 graphql "$(rated "$RGREEN" 4999)"
EVERY=30 rw 0 "a falling quota"; slept "run-wait: a falling quota" "60 120 3420"
said "run-wait: a falling quota" "GitHub's GraphQL quota is low (2000 left until 2026-12-11T03:00:00Z): looking every 60 s"
# (more jobs than one query reads, the quota then spent: a limit, not gh run view's turn)
clocked; put all head aaa; put 1 graphql "$RPENDING"
put 2 graphql "$(jq -c '.data.repository.object.checkSuites.nodes[0].checkRuns.pageInfo.hasNextPage = true' <<< "$RPENDING")"
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: %s\r\n' $((T0 + 600)) > "$S/2.graphql.head"
put 3 graphql "$RGREEN"
EVERY=30 rw 0 "a limit beside part of a run"; no_rest "run-wait: a limit beside part of a run" "^api repos/o/r/actions/runs/9 "
once "run-wait: a limit beside part of a run" "GitHub's GraphQL quota is spent until 2026-12-11T02:10:00Z"
# (two runs, the first meeting a limit: the second is not asked before the reset)
TWO_G=$(jq -c --argjson s "$(suite 10 test:COMPLETED:SUCCESS | jq .data.repository.object.checkSuites.nodes[0])" \
  '.data.repository.object.checkSuites.nodes += [$s]' <<< "$RGREEN")
clocked; put all head aaa; spent 1 $((T0 + 600)); put all graphql "$TWO_G"
EVERY=30 ends 0 "run-wait: two runs, a limit at the first" "$D/run-wait.sh" o/r 9 10
said "run-wait: two runs, a limit at the first" "all runs succeeded: 9 10"; looks "run-wait: two runs, a limit at the first" 3
# (an interval of 1.5 s, or with a leading zero, as sleep takes it, and a limit at the first look: waited out, in whole
# seconds)
for e in 1.5 08 08.5; do
  clocked; spent 1 $((T0 + 600)); put all graphql "$GREEN"
  EVERY=$e ci 0 "an interval of $e s and a limit"; once "an interval of $e s and a limit" "GitHub's GraphQL quota is spent until"
  slept "an interval of $e s and a limit" "600"
  clocked; put all head aaa; spent 1 $((T0 + 600)); put all graphql "$RGREEN"
  EVERY=$e rw 0 "an interval of $e s and a limit"; slept "run-wait: an interval of $e s and a limit" "600"
done
# (a run whose first look met a limit, then unread too often: 2 as ever, saying so)
clocked; put all head aaa; spent 1 $((T0 + 600))
EVERY=30 rw 2 "a limit at first, then 3 unread"; said "run-wait: a limit at first, then 3 unread" "cannot read run 9 for 3 looks in a row"
# run-wait.sh: REST 403 with endpoint header remaining=0 beats stale /rate_limit
clocked; put all head aaa; put 1 graphql "$RPENDING"; put all ratelimit "4000 $((T0 + 300))"
put 2 graphql 'Bad Gateway' 1; put 2 view '' 1; echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' > "$S/2.view.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: %s\r\n' $((T0 + 900)) > "$S/2.head.head"
put 3 graphql "$RGREEN"
EVERY=30 rw 0 "REST header reset beats stale /rate_limit"
once "run-wait: REST header reset beats stale /rate_limit" "GitHub's REST quota is spent until 2026-12-11T02:15:00Z (UTC)"
slept "run-wait: REST header reset beats stale /rate_limit" "30 870"
! grep -q '^api rate_limit ' "$S/rest" || fail "run-wait: REST header reset called /rate_limit"
}

# mq-wait.sh: PR 5 in a merge queue, one GraphQL look at a time and never REST. mqpr <state> <merged> <queue entry
# state, or - for none> [position] [why it was last taken out]
mqpr() {
  jq -cn --arg st "$1" --argjson m "$2" --arg q "$3" --arg pos "${4:-}" --arg why "${5:-}" '{data: {repository: {pullRequest: {
    state: $st, merged: $m, url: "https://github.test/o/r/pull/5",
    mergeCommit: (if $m then {oid: "mmm"} else null end),
    mergeQueueEntry: (if $q == "-" then null else {state: $q, position: (if $pos == "" then null else ($pos | tonumber) end)} end),
    timelineItems: {nodes: (if $why == "" then [] else [{createdAt: "2026-12-11T01:59:00Z", reason: $why}] end)}}}}}'
}
mq() { ends "$1" "mq-wait: $2" "$D/mq-wait.sh" 5 o/r; }
QUEUED=$(mqpr OPEN false QUEUED 2)
CHECKING=$(mqpr OPEN false AWAITING_CHECKS 1)
MERGED=$(mqpr MERGED true -)
OUT=$(mqpr OPEN false - "" "The merge group failed its checks")

group_mq_and_refused() {

fresh; put 1 graphql "$QUEUED"; put 2 graphql "$CHECKING"; put 3 graphql "$MERGED"
mq 0 "queued, checked, merged"; said "queued, checked, merged" "PR #5 merged (mmm) https://github.test/o/r/pull/5"
said "queued, checked, merged" "merge queue QUEUED at position 2"; said "queued, checked, merged" "merge queue AWAITING_CHECKS at position 1"
looks "mq-wait: queued, checked, merged" 3; no_rest "mq-wait: queued, checked, merged"
fresh; put 1 graphql "$QUEUED"; put 2 graphql "$OUT"; put all graphql "$MERGED"
mq 3 "taken out of the queue"; said "taken out of the queue" "PR #5 is open and not in the merge queue https://github.test/o/r/pull/5"
said "taken out of the queue" "last taken out of the merge queue at 2026-12-11T01:59:00Z: The merge group failed its checks"
looks "mq-wait: taken out of the queue" 2; no_rest "mq-wait: taken out of the queue"
fresh; put all graphql "$(mqpr OPEN false -)"
mq 3 "never queued"; said "never queued" "not in the merge queue"; not_said "never queued" "last taken out"; looks "mq-wait: never queued" 1
fresh; put 1 graphql "$QUEUED"; put all graphql "$(mqpr OPEN false UNMERGEABLE)"
mq 3 "unmergeable"; said "unmergeable" "PR #5 is UNMERGEABLE in the merge queue"; looks "mq-wait: unmergeable" 2
fresh; put 1 graphql "$QUEUED"; put all graphql "$(mqpr CLOSED false -)"
mq 1 "closed"; said "closed" "PR #5 closed without merge https://github.test/o/r/pull/5"
fresh; put all graphql "$MERGED"
mq 0 "merged at the first look"; looks "mq-wait: merged at the first look" 1
# mq-wait.sh: a look unread is not judged (nothing, no JSON, empty, two documents, errors beside data, a PR whose state
# and merged disagree, a queue entry with no state); the next whole one is
mqread() {
  case "$1" in
    "nothing read") ;;
    "no JSON") put 2 graphql 'Bad Gateway' 1 ;;
    "empty") put 2 graphql '' ;;
    "two documents") put 2 graphql "$OUT$OUT" ;;
    "errors beside data") put 2 graphql "$(jq -c '. + {errors: [{type: "SERVICE_UNAVAILABLE", message: "timeout"}]}' <<< "$OUT")" 1 ;;
    "a partial answer") put 2 graphql "$PARTIAL" 1 ;;
    "state and merged disagree") put 2 graphql "$(mqpr OPEN true -)" ;;
    "an entry with no state") put 2 graphql '{"data":{"repository":{"pullRequest":{"state":"OPEN","merged":false,"url":"u","mergeQueueEntry":{}}}}}' ;;
  esac
}
for how in "nothing read" "no JSON" "empty" "two documents" "errors beside data" "a partial answer" \
  "state and merged disagree" "an entry with no state"; do
  fresh; put 1 graphql "$QUEUED"; mqread "$how"; put 3 graphql "$MERGED"
  mq 0 "$how, then merged"; not_said "$how, then merged" "not in the merge queue"; looks "mq-wait: $how, then merged" 3
done
fresh; mq 2 "nothing read at first"; said "nothing read at first" "GitHub could not be read for PR #5 in o/r"
fresh; put all graphql 'Bad Gateway' 1; mq 2 "no JSON at first"
fresh; put 1 graphql "$PARTIAL" 1; put all graphql "$MERGED"; mq 2 "a partial answer at first"
fresh; put 1 graphql "$QUEUED"
mq 2 "3 looks unread"; said "3 looks unread" "GitHub could not be read for 3 looks in a row"; looks "mq-wait: 3 looks unread" 4
fresh; put 1 graphql "$QUEUED"; put 4 graphql "$QUEUED"; put 7 graphql "$MERGED"
mq 0 "2 unread, 1 read, 2 unread, then merged"
# mq-wait.sh: a PR or repository GitHub says is not there is 2 at once
NOPR='{"data":{"repository":{"pullRequest":null}},"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a PullRequest with the number of 5."}]}'
fresh; put all graphql "$NOPR" 1
mq 2 "no such PR"; said "no such PR" "Could not resolve to a PullRequest with the number of 5."; looks "mq-wait: no such PR" 1
fresh; put 1 graphql "$QUEUED"; put all graphql "$NOPR" 1; mq 2 "the PR gone later"; looks "mq-wait: the PR gone later" 2
# mq-wait.sh: a spent GraphQL quota is waited out, said once, no REST, none counted unread (3 would end it)
clocked; put 1 graphql "$QUEUED"; for i in 2 3 4 5 6; do spent $i $((T0 + 600)); done; put 7 graphql "$MERGED"
EVERY=30 mq 0 "GraphQL's quota spent, then merged"; no_rest "mq-wait: GraphQL's quota spent"
once "mq-wait: GraphQL's quota spent" "GitHub's GraphQL quota is spent until 2026-12-11T02:10:00Z (UTC): waiting until then"
slept "mq-wait: GraphQL's quota spent" "30 570 30 30 30 30"
clocked; put 1 graphql "$(rated "$QUEUED" 2000)"; put 2 graphql "$(rated "$QUEUED" 100)"; put 3 graphql "$MERGED"
EVERY=30 mq 0 "a falling quota"; slept "mq-wait: a falling quota" "60 3540"
said "mq-wait: a falling quota" "GitHub's GraphQL quota is low (2000 left until 2026-12-11T03:00:00Z): looking every 60 s"
# mq-wait.sh: still queued at MQ_WAIT_MAX_SECS is 4, saying where it stands; 0 waits on; unread looks end it too
clocked; put all graphql "$CHECKING"
MQ_WAIT_MAX_SECS=90 EVERY=30 mq 4 "still queued at the limit"; looks "mq-wait: still queued at the limit" 4
said "still queued at the limit" "PR #5 is still in the merge queue (AWAITING_CHECKS at position 1) after 90 s (MQ_WAIT_MAX_SECS) https://github.test/o/r/pull/5"
clocked; put all graphql "$CHECKING"; put 4 graphql "$MERGED"
MQ_WAIT_MAX_SECS=0 EVERY=3600 mq 0 "no limit, 3 hours queued"; looks "mq-wait: no limit, 3 hours queued" 4
clocked; put all graphql "$CHECKING"; put 4 graphql "$MERGED"
EVERY=3600 mq 4 "the default limit, 2 hours"; looks "mq-wait: the default limit, 2 hours" 3
clocked; put 1 graphql "$CHECKING"
MQ_WAIT_MAX_SECS=60 EVERY=30 MQ_WAIT_UNREAD=50 mq 4 "unread until the limit"
said "unread until the limit" "PR #5 was last seen in the merge queue (AWAITING_CHECKS at position 1)"
# mq-wait.sh: the repository from gh where no clone says it
fresh; put all repo o/r; put all graphql "$MERGED"
cd "$S"; GIT_DIR=$S/no-git ends 0 "mq-wait: the repository from gh" "$D/mq-wait.sh" 5; cd - > /dev/null
fresh; put all repo '' 1; echo 'gh: Not Found (HTTP 404)' > "$S/all.repo.err"
cd "$S"; GIT_DIR=$S/no-git ends 2 "mq-wait: the repository not found" "$D/mq-wait.sh" 5; cd - > /dev/null
[ ! -f "$S/n" ] || fail "mq-wait: the repository not found: looked $(cat "$S/n") times"
# mq-wait.sh: REST 403 on repo view with endpoint header remaining=0 beats stale /rate_limit
clocked; put all ratelimit "4000 $((T0 + 300))"; put r1 repo '' 1
echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' > "$S/r1.repo.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: %s\r\n' $((T0 + 900)) > "$S/r1.user.head"
put all repo o/r; put all graphql "$MERGED"
cd "$S"; GIT_DIR=$S/no-git EVERY=30 ends 0 "mq-wait: REST header reset beats stale /rate_limit" "$D/mq-wait.sh" 5; cd - > /dev/null
once "mq-wait: REST header reset beats stale /rate_limit" "GitHub's REST quota is spent until 2026-12-11T02:15:00Z (UTC)"
slept "mq-wait: REST header reset beats stale /rate_limit" "900"
! grep -q '^api rate_limit ' "$S/rest" || fail "mq-wait: REST header reset called /rate_limit"
# Arguments that are not a run id, PR number or owner/name (the words of an error a failed `gh api` wrote to stdout,
# taken as run ids): 2 before any gh call at all.
ERR='{ "message": "API rate limit exceeded for installation ID 1234567. (But here is the good news: Authenticated requests get a higher rate limit.)",'
refused() { # <name> <said> <script and arguments...>
  local what=$1 says=$2 code=0
  shift 2
  fresh
  S=$S PATH="$T/count:$PATH" bash "$@" > "$W/stdout" 2> "$W/out" || code=$?
  _out=""
  [ ! -f "$W/out" ] || IFS= read -rd '' _out < "$W/out" || true
  [ "$code" = 2 ] || { cat "$W/stdout" "$W/out" >&2; fail "$what: exit $code, not 2"; }
  [ ! -s "$S/calls" ] || fail "$what: called gh $(wc -l < "$S/calls" | tr -d ' ') times: $(head -1 "$S/calls")"
  [ ! -s "$W/stdout" ] || fail "$what: wrote stdout: $(head -1 "$W/stdout")"
  said "$what" "$says"
}
# shellcheck disable=SC2086 # (the error split into words, as the caller's $IDS was)
refused "run-wait: an error's words as run ids" "not a run id: {" "$D/run-wait.sh" o/r $ERR
refused "run-wait: a good id, then an error's" "not a run id: API rate limit exceeded for installation" \
  "$D/run-wait.sh" o/r 9 "${ERR#*\"message\": \"}"
not_said "run-wait: an error's first 40 characters" "installation ID"
refused "run-wait: a repository not owner/name" "not owner/name: o/r/x" "$D/run-wait.sh" o/r/x 9
refused "run-wait: no arguments" "usage: run-wait.sh" "$D/run-wait.sh"
refused "run-wait: empty repository" "not owner/name: " "$D/run-wait.sh" "" 9
refused "run-wait: empty run id" "not a run id: " "$D/run-wait.sh" o/r ""
refused "run-wait: dot-dot owner" "not owner/name: ../r" "$D/run-wait.sh" ../r 9
refused "run-wait: dot owner" "not owner/name: ./r" "$D/run-wait.sh" ./r 9
refused "run-wait: dot-dot repo" "not owner/name: o/.." "$D/run-wait.sh" o/.. 9
refused "run-wait: dot repo" "not owner/name: o/." "$D/run-wait.sh" o/. 9
refused "ci-wait: an error as the PR number" "not a PR number: {" "$D/ci-wait.sh" "{" o/r
refused "ci-wait: a repository not owner/name" "not owner/name: o r" "$D/ci-wait.sh" 5 "o r"
refused "ci-wait: no arguments" "usage: ci-wait.sh" "$D/ci-wait.sh"
refused "ci-wait: empty PR number" "not a PR number: " "$D/ci-wait.sh" "" o/r
refused "ci-wait: explicit empty repository" "not owner/name: " "$D/ci-wait.sh" 5 ""
refused "ci-wait: extra argument" "usage: ci-wait.sh" "$D/ci-wait.sh" 5 o/r junk
refused "ci-wait: dot-dot owner" "not owner/name: ../r" "$D/ci-wait.sh" 5 ../r
refused "ci-wait: dot owner" "not owner/name: ./r" "$D/ci-wait.sh" 5 ./r
refused "ci-wait: dot-dot repo" "not owner/name: o/.." "$D/ci-wait.sh" 5 o/..
refused "ci-wait: dot repo" "not owner/name: o/." "$D/ci-wait.sh" 5 o/.
refused "mq-wait: an error as the PR number" "not a PR number: {" "$D/mq-wait.sh" "{" o/r
refused "mq-wait: a repository not owner/name" "not owner/name: o r" "$D/mq-wait.sh" 5 "o r"
refused "mq-wait: no arguments" "usage: mq-wait.sh" "$D/mq-wait.sh"
refused "mq-wait: empty PR number" "not a PR number: " "$D/mq-wait.sh" "" o/r
refused "mq-wait: explicit empty repository" "not owner/name: " "$D/mq-wait.sh" 5 ""
refused "mq-wait: extra argument" "usage: mq-wait.sh" "$D/mq-wait.sh" 5 o/r junk
refused "mq-wait: dot-dot owner" "not owner/name: ../r" "$D/mq-wait.sh" 5 ../r
refused "mq-wait: dot repo" "not owner/name: o/." "$D/mq-wait.sh" 5 o/.
MQ_WAIT_MAX_SECS=soon refused "mq-wait: a limit not a number" "MQ_WAIT_MAX_SECS is not a number: soon" "$D/mq-wait.sh" 5 o/r
}

# Run the four independent groups in parallel, each with its own scratch directory under $T.
pids=()
groups=(group_ci_basic group_run_basic group_quota group_mq_and_refused)
for idx in "${!groups[@]}"; do
  g=${groups[$idx]}
  (
    W="$T/p$idx"
    mkdir "$W"
    case_no=0
    wd_start
    trap wd_stop EXIT
    "$g"
  ) > "$T/p$idx.log" 2>&1 &
  pids+=("$!")
done
rc=0
for idx in "${!pids[@]}"; do
  if ! wait "${pids[$idx]}"; then
    rc=1
    echo "github-ci-wait-test: ${groups[$idx]} failed:" >&2
    cat "$T/p$idx.log" >&2
  fi
done
[ "$rc" = 0 ] || exit "$rc"
echo "github-ci-wait-test: ok"

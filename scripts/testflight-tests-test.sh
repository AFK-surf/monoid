#!/bin/bash
# Offline: testflight-tests.sh reads the tests of the UI the release carries, mbui-check.yml's for STILLFAIL_UI=mbui and
# pion-ui.yml's for pion, passing only once they are all over and none failed (gh stands in for GitHub's jobs).
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
fail() { echo "testflight-tests-test: $*" >&2; exit 1; }
T=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/testflight-tests-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
# (gh api <path> -q <filter>: the run's jobs, $T/jobs.json, through the filter as gh's own jq)
cat > "$T/bin/gh" <<'EOF'
#!/bin/bash
while [ "$#" -gt 0 ] && [ "$1" != -q ]; do shift; done
jq -c "$2" "$JOBS"
EOF
chmod +x "$T/bin/gh"
job() { printf '{"name":"%s","status":"%s","conclusion":%s}' "$1" "$2" "$([ -n "${3:-}" ] && printf '"%s"' "$3" || echo null)"; }
# Runs testflight-tests.sh over the jobs given as name:status:conclusion; cut in 2 s (142) where it waits on,
# its 10 s between reads.
tests() {
  local ui=$1; shift
  local list=() j
  for j in "$@"; do IFS=: read -r n s c <<< "$j"; list+=("$(job "$n" "$s" "$c")"); done
  printf '{"jobs":[%s]}' "$(IFS=,; echo "${list[*]}")" > "$T/jobs.json"
  # (its process group stopped, its sleep among it, and 142 said by perl itself: no shell's note of a signal)
  JOBS=$T/jobs.json PATH="$T/bin:$PATH" GITHUB_RUN_ID=1 GITHUB_REPOSITORY=o/r STILLFAIL_UI=$ui perl -e '
    my $pid = fork // die; if (!$pid) { setpgrp; exec @ARGV or die }
    $SIG{ALRM} = sub { kill "KILL", -$pid; waitpid $pid, 0; exit 142 }; alarm 2;
    waitpid $pid, 0; exit($? >> 8)' bash "$D/testflight-tests.sh" > "$T/out" 2>&1
}
passes() { tests "$@" || { cat "$T/out" >&2; fail "refused: $*"; }; }
refuses() { if tests "$@"; then fail "passed: $*"; fi; grep -q 'tests did not pass' "$T/out" || { cat "$T/out" >&2; fail "did not say why: $*"; }; }
waits() { local code=0; tests "$@" || code=$?; [ "$code" = 142 ] || { cat "$T/out" >&2; fail "did not wait ($code): $*"; }; }

# pion: pion-ui.yml's jobs, the mbui call skipped beside them
passes pion 'tests:completed:skipped' 'tests / pion-ui-check:completed:success' 'tests / pion-app-host-build:completed:success' \
  'tests / pion-app-host-windows:completed:skipped'
refuses pion 'tests / pion-ui-check:completed:success' 'tests / pion-app-host-build:completed:failure'
refuses pion 'tests / pion-ui-check:completed:cancelled'
waits pion 'tests / pion-ui-check:completed:success' 'tests / pion-app-host-build:in_progress:'
waits pion 'tests:completed:skipped'
# (mbui-check.yml's jobs are not the pure-Pion UI's tests)
waits pion 'tests / native (app 1/1):completed:success'
# mbui: mbui-check.yml's, its app's groups all there
passes mbui 'tests / native (app build):completed:success' 'tests / native (app 1/2):completed:success' \
  'tests / native (app 2/2):completed:success'
refuses mbui 'tests / native (app 1/2):completed:success' 'tests / native (app 2/2):completed:failure'
waits mbui 'tests / native (app build):completed:success' 'tests / native (app 1/2):completed:success'
# (pion-ui.yml's jobs are not mbui's app's tests)
waits mbui 'tests / pion-ui-check:completed:success'
echo 'TestFlight tests gate: passed (offline only)'

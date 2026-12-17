#!/bin/bash
# scripts/station-host-macos-cleanup.sh's job TMPDIR: a hosted Mac's is an APFS RAM disk, made unindexed and
# checked to run programs, and detached at the end; a self-hosted Mac's, or one whose disk any step fails to make,
# is /private/tmp's, with no device left attached; nothing is detached or removed while stop_tree says a process
# still has it. hdiutil, diskutil and mktemp's /private/tmp are stand-ins here (this runs on Linux too).
set -u
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d)
trap 'chmod -R u+rwx "$t" 2>/dev/null; rm -rf "$t"' EXIT
fail() { echo "station-host-macos-cleanup-test: $*" >&2; exit 1; }

real_mktemp=$(command -v mktemp)
real_cp=$(command -v cp)
mkdir -p "$t/bin" "$t/private-tmp"
cat > "$t/bin/hdiutil" <<'EOF'
#!/bin/bash
echo "hdiutil $*" >> "$MOCK/calls"
case "$1" in
  attach)
    [ "$*" = "attach -nomount ram://2097152" ] || { echo "unexpected: $*" >&2; exit 2; }
    [ -z "${MOCK_ATTACH:-}" ] || { printf '%s\n' "$MOCK_ATTACH"; exit "${MOCK_ATTACH_RC:-0}"; }
    printf '/dev/disk9          \t\n' ;;
  detach)
    if [ "$2" != -force ] && [ -e "$MOCK/busy" ]; then echo "hdiutil: couldn't eject disk9 - Resource busy" >&2; exit 16; fi
    if [ -s "$MOCK/mounted" ]; then chmod -R u+rwx "$(cat "$MOCK/mounted")"; rm -rf "$(cat "$MOCK/mounted")"; : > "$MOCK/mounted"; fi ;;
  *) exit 2 ;;
esac
EOF
cat > "$t/bin/diskutil" <<'EOF'
#!/bin/bash
echo "diskutil $*" >> "$MOCK/calls"
[ "$1 $2 $3" = "apfs create /dev/disk9" ] || exit 2
[ -z "${MOCK_APFS_FAIL:-}" ] || { echo "Error: -69888: Couldn't create APFS container" >&2; exit 1; }
mkdir "$STATION_HOST_MACOS_VOLUMES/$4" && echo "$STATION_HOST_MACOS_VOLUMES/$4" > "$MOCK/mounted"
EOF
cat > "$t/bin/mktemp" <<EOF
#!/bin/bash
if [ "\$1" = -d ] && [ "\${2#/private/tmp/}" != "\$2" ]; then exec "$real_mktemp" -d "\$MOCK/private-tmp/\${2#/private/tmp/}"; fi
exec "$real_mktemp" "\$@"
EOF
# (a volume mounted noexec: the probe copies, but cannot run)
cat > "$t/bin/cp" <<EOF
#!/bin/bash
"$real_cp" "\$@" || exit
if [ -n "\${MOCK_NOEXEC:-}" ]; then chmod -x "\${@: -1}"; fi
EOF
chmod +x "$t/bin/"*

# run CASE [VAR=VALUE...]: a job's own shell (set -euo pipefail) making its TMPDIR, writing into it, then cleaning up
# as pipeline.yml's cleanup() does, after a stop_tree that succeeds (or fails, with STOP_FAILS=1: the job fails too).
run() {
  local name=$1
  shift
  chmod -R u+rwx "$t/case" 2>/dev/null; rm -rf "$t/case"
  mkdir -p "$t/case/volumes" "$t/case/private-tmp"
  : > "$t/case/calls"
  : > "$t/case/mounted"
  env -u RUNNER_ENVIRONMENT PATH="$t/bin:$PATH" MOCK="$t/case" STATION_HOST_MACOS_VOLUMES="$t/case/volumes" "$@" \
    bash -c '
      set -euo pipefail
      source "$1"
      if [ -n "${STOP_FAILS:-}" ]; then stop_tree() { return 1; }; fi
      make_macos_job_tmp
      cleanup() {
        trap "" INT TERM
        stop_tree "" || return 1
        cleanup_macos_job_tmp
      }
      trap cleanup EXIT
      echo "$job_tmp" > "$MOCK/job_tmp"
      echo "$job_tmp_dev" > "$MOCK/job_tmp_dev"
      mkdir "$job_tmp/locked"
      echo data > "$job_tmp/locked/f"
      chmod 0500 "$job_tmp/locked"
      ' _ "$here/station-host-macos-cleanup.sh" > "$t/case/out" 2> "$t/case/err"
  local rc=$?
  # (a stop_tree that failed fails the job, as before)
  case " $* " in
    *" STOP_FAILS=1 "*) [ "$rc" != 0 ] || fail "$name: passed with processes left" ;;
    *) [ "$rc" = 0 ] || fail "$name: exit $rc ($(cat "$t/case/out" "$t/case/err"))" ;;
  esac
  job_tmp=$(cat "$t/case/job_tmp")
  job_tmp_dev=$(cat "$t/case/job_tmp_dev")
  calls=$(cat "$t/case/calls")
  out=$(cat "$t/case/out")
  err=$(cat "$t/case/err")
}
# fallback CASE WHY: /private/tmp's directory, said with its reason, removed whole, and no device left attached.
fallback() {
  [ -z "$job_tmp_dev" ] || fail "$1: a device kept: $job_tmp_dev"
  case $job_tmp in "$t/case/private-tmp/sf-ci-"??????) ;; *) fail "$1: TMPDIR $job_tmp, not /private/tmp's" ;; esac
  [ ! -e "$job_tmp" ] || fail "$1: $job_tmp left behind"
  case $out in "station-host-macos tmp: disk fallback $job_tmp ($2"*) ;; *) fail "$1: said '$out'" ;; esac
  ! [ -s "$t/case/mounted" ] || fail "$1: a volume left mounted"
}

# 1. A hosted Mac: an APFS volume on a 1 GiB RAM disk, unindexed, programs run from it, detached at the end.
run hosted
[ "$job_tmp_dev" = /dev/disk9 ] || fail "hosted: device '$job_tmp_dev'"
case $job_tmp in "$t/case/volumes/sfci-"??????) ;; *) fail "hosted: TMPDIR $job_tmp" ;; esac
expected="hdiutil attach -nomount ram://2097152
diskutil apfs create /dev/disk9 ${job_tmp##*/}
hdiutil detach /dev/disk9"
[ "$calls" = "$expected" ] || fail "hosted: calls
$calls"
[ "$out" = "station-host-macos tmp: ramdisk $job_tmp (/dev/disk9)
station-host-macos tmp: detached /dev/disk9 ($(echo "$out" | sed -n '2s/.*(\(.*\) KiB used)$/\1/p') KiB used)" ] \
  || fail "hosted: said '$out'"
[ -z "$err" ] || fail "hosted: warned '$err'"
[ ! -e "$job_tmp" ] || fail "hosted: volume left mounted"
# (Spotlight's marker and no probe left: checked before the volume goes, as the job ends)
run hosted-files STOP_FAILS=1
[ -f "$job_tmp/.metadata_never_index" ] || fail "hosted: no .metadata_never_index"
[ ! -e "$job_tmp/.exec-probe" ] || fail "hosted: the exec probe left behind"

# 2. A busy RAM disk at the end: tried three times, then forced off with a warning, the job still passing.
chmod -R u+rwx "$t/case"; rm -rf "$t/case"; mkdir -p "$t/case/volumes" "$t/case/private-tmp"; : > "$t/case/calls"; : > "$t/case/mounted"
env -u RUNNER_ENVIRONMENT PATH="$t/bin:$PATH" MOCK="$t/case" STATION_HOST_MACOS_VOLUMES="$t/case/volumes" \
  bash -c 'set -euo pipefail; source "$1"; make_macos_job_tmp > /dev/null; touch "$MOCK/busy"; cleanup_macos_job_tmp' \
  _ "$here/station-host-macos-cleanup.sh" > "$t/case/out" 2> "$t/case/err" || fail "busy: exit $?"
[ "$(grep -c '^hdiutil detach /dev/disk9$' "$t/case/calls")" = 3 ] || fail "busy: detach tries: $(cat "$t/case/calls")"
grep -qx 'hdiutil detach -force /dev/disk9' "$t/case/calls" || fail "busy: not forced off"
grep -q '^station-host-macos tmp: warning: forced /dev/disk9 off' "$t/case/err" || fail "busy: no warning: $(cat "$t/case/err")"

# 3. A self-hosted Mac (several jobs at once): /private/tmp, hdiutil never run.
run self-hosted RUNNER_ENVIRONMENT=self-hosted
fallback self-hosted "self-hosted)"
[ -z "$calls" ] || fail "self-hosted: ran $calls"

# 4. hdiutil attach fails, or says no disk: /private/tmp, nothing to detach.
run attach-fails MOCK_ATTACH="hdiutil: attach failed - no space" MOCK_ATTACH_RC=1
fallback attach-fails "hdiutil attach: hdiutil: attach failed - no space)"
[ "$calls" = "hdiutil attach -nomount ram://2097152" ] || fail "attach-fails: calls $calls"
run attach-garbled MOCK_ATTACH="/dev/disk9s1 garbled"
fallback attach-garbled "hdiutil attach said: /dev/disk9s1 garbled)"
[ "$calls" = "hdiutil attach -nomount ram://2097152" ] || fail "attach-garbled: calls $calls"

# 5. diskutil apfs create fails: the attached RAM disk is let go, then /private/tmp.
run apfs-fails MOCK_APFS_FAIL=1
fallback apfs-fails "diskutil apfs create: Error: -69888: Couldn't create APFS container)"
case $calls in *"diskutil apfs create /dev/disk9 sfci-"*"
hdiutil detach -force /dev/disk9") ;; *) fail "apfs-fails: calls $calls" ;; esac

# 6. The volume cannot run programs (noexec): the RAM disk is let go, then /private/tmp.
run noexec MOCK_NOEXEC=1
fallback noexec ""
case $out in *"cannot run programs)") ;; *) fail "noexec: said '$out'" ;; esac
case $calls in *"
hdiutil detach -force /dev/disk9") ;; *) fail "noexec: calls $calls" ;; esac

# 7. stop_tree failed (a process still has the directory): neither the RAM disk nor /private/tmp's directory goes.
run stop-fails-ramdisk STOP_FAILS=1
[ -d "$job_tmp/locked" ] || fail "stop-fails: the RAM disk's files went"
! grep -q detach <<< "$calls" || fail "stop-fails: detached: $calls"
run stop-fails-disk STOP_FAILS=1 RUNNER_ENVIRONMENT=self-hosted
[ -f "$job_tmp/locked/f" ] || fail "stop-fails: /private/tmp's files went"
chmod -R u+rwx "$t/case"

# pipeline.yml's three jobs clean up only after their stop_tree succeeded, and make no TMPDIR of their own.
wf="$here/../.github/workflows/pipeline.yml"
[ "$(grep -c '^ *make_macos_job_tmp$' "$wf")" = 3 ] || fail "pipeline.yml: make_macos_job_tmp not in the three jobs"
[ "$(grep -c '^ *cleanup_macos_job_tmp$' "$wf")" = 3 ] || fail "pipeline.yml: cleanup_macos_job_tmp not in the three jobs"
! grep -q 'sf-ci-XXXXXX' "$wf" || fail "pipeline.yml: a job still makes its own /private/tmp directory"
bad=$(awk '/^ *stop_tree .*\|\| return 1$/ { stopped = NR } /^ *cleanup_macos_job_tmp$/ { if (!stopped || NR - stopped > 3) print NR; stopped = 0 }' "$wf")
[ -z "$bad" ] || fail "pipeline.yml: cleanup_macos_job_tmp without stop_tree || return 1 before it (line $bad)"
echo "station-host-macos-cleanup-test: ok"

#!/bin/bash
# mac-dmg.sh over a stand-in hdiutil, swift, tiffutil, ditto and codesign (no disk image, signing or Apple call; macOS
# or Linux): an eject that fails after the unmount, Spotlight kept off the volume, converts answered EAGAIN, an image detached though hdiutil said it failed, an attach that
# failed yet attached, a run failing with its image attached, two runs at once (create to detach one at a time, each
# letting go before it compresses), a holder killed, and one never letting go.
#   bash pion/app/scripts/mac-dmg-test.sh [mac-dmg.sh to test]
# Ordered by FIFOs, never by time; a run not done in WATCHDOG_S (60) fails as hung.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
SUBJECT=${1:-$D/mac-dmg.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/mac-dmg-test.XXXXXX")
T=$(cd "$T" && pwd -P)
HOLDER=""
trap '[ -z "$HOLDER" ] || kill -9 "$HOLDER" 2>/dev/null; rm -rf "$T"' EXIT
fail() { echo "mac-dmg-test: $*" >&2; exit 1; }

mkdir -p "$T/scripts" "$T/bin" "$T/app/Test.app/Contents/Resources"
BIN="$T/bin"
cp "$SUBJECT" "$T/scripts/mac-dmg.sh"
printf '// background\n' > "$T/scripts/mac-dmg-bg.swift"
cat > "$T/scripts/mac-dmg-layout.py" <<'EOF'
import os, sys
if os.environ.get("LAYOUT_FAIL") == "1":
    sys.exit("layout: failed")
mount = sys.argv[sys.argv.index("--mount") + 1]
open(os.path.join(mount, ".DS_Store"), "w").write("layout")
EOF
printf 'app\n' > "$T/app/Test.app/Contents/Info.plist"
printf 'icns\n' > "$T/app/Test.app/Contents/Resources/AppIcon.icns"

# Whether the hdiutil lock is held by an ancestor of the caller (held) or by none of them (free).
cat > "$T/bin/lockcheck.py" <<'EOF'
import fcntl, os, subprocess, sys
mode, path = sys.argv[1], sys.argv[2]
ancestors, pid = set(), os.getppid()
while pid > 1:
    ancestors.add(pid)
    try:  # (Linux: the parent from /proc, not a ps that reads every process's)
        with open(f"/proc/{pid}/stat") as stat:
            pid = int(stat.read().rsplit(")", 1)[1].split()[1])
    except (OSError, IndexError, ValueError):
        pid = int(subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True).stdout.strip() or 1)
try:
    owner = int(open(path).read().split()[0])
except (OSError, IndexError, ValueError):
    owner = None
with open(path, "a") as f:
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        locked = False
        fcntl.flock(f, fcntl.LOCK_UN)
    except BlockingIOError:
        locked = True
mine = locked and owner in ancestors
if (mode == "held") != mine:
    print(f"lock {mode}? locked={locked} owner={owner}")
    sys.exit(1)
EOF

FLOCK_BIN=$(command -v flock || true)
HAS_FLOCK=
if [ -n "$FLOCK_BIN" ] && [ -r /proc/self/stat ]; then
  HAS_FLOCK=1
fi
cat > "$T/bin/lockcheck.sh" <<'EOF'
lockcheck() {
  _mode=$1 _path=$2
  if [ -n "${HAS_FLOCK:-}" ] && [ -r /proc/self/stat ]; then
    _owner=""
    if [ -f "$_path" ]; then
      IFS=' 	' read -r _owner _ < "$_path" 2>/dev/null || _owner=""
      case $_owner in ''|*[!0-9]*) _owner="" ;; esac
    fi
    _rc=0
    "$FLOCK_BIN" -n -E 75 "$_path" true 2>/dev/null || _rc=$?
    if [ "$_rc" = 0 ]; then
      _locked=0
    elif [ "$_rc" = 75 ]; then
      _locked=1
    else
      python3 "$BIN/lockcheck.py" "$_mode" "$_path"
      return $?
    fi
    _mine=0
    if [ "$_locked" = 1 ] && [ -n "$_owner" ]; then
      _p=$$
      _first=1
      while [ "$_p" -gt 1 ] 2>/dev/null; do
        if [ "$_first" = 0 ] && [ "$_p" = "$_owner" ]; then _mine=1; break; fi
        _first=0
        IFS= read -r _stat < "/proc/$_p/stat" 2>/dev/null || break
        _rest=${_stat##*) }
        _rest=${_rest#* }
        _p=${_rest%% *}
        case $_p in ''|*[!0-9]*) break ;; esac
      done
    fi
    if { [ "$_mode" = held ] && [ "$_mine" = 1 ]; } || { [ "$_mode" = free ] && [ "$_mine" = 0 ]; }; then
      return 0
    fi
    _lstr=False; [ "$_locked" = 1 ] && _lstr=True
    printf 'lock %s? locked=%s owner=%s\n' "$_mode" "$_lstr" "${_owner:-None}"
    return 1
  fi
  python3 "$BIN/lockcheck.py" "$_mode" "$_path"
}
EOF
. "$T/bin/lockcheck.sh"

cat > "$T/bin/umount" <<'EOF'
#!/bin/sh
echo "${ROLE:-x} umount $*" >> "$STATE/events"
[ "${UMOUNT_BUSY:-0}" = 0 ]
EOF

# hdiutil: images attached are files in $STATE/images (path, device, mount point), devices taken by mkdir.
cat > "$T/bin/hdiutil" <<'EOF'
#!/bin/sh
cmd=$1; shift
echo "${ROLE:-x} $cmd $*" >> "$STATE/events"
case "$cmd" in create|attach|detach|convert|verify)
  case "$cmd" in convert|verify) mode=free ;; *) mode=held ;; esac
  if [ "${CHECK_LOCK:-0}" = 1 ]; then
    . "$BIN/lockcheck.sh"
    if ! why=$(lockcheck "$mode" "$LOCKFILE"); then
      echo "${ROLE:-x} hdiutil $cmd expected lock $mode: $why" >> "$STATE/violations"
    fi
  fi ;;
esac
last() { for a do :; done; printf '%s' "$a"; }
entry_of() {  # image path, device or mount point -> entry file
  for e in "$STATE"/images/*; do
    [ -f "$e" ] || continue
    if [ "$(sed -n 1p "$e")" = "$1" ] || [ "$(sed -n 2p "$e")" = "$1" ] || [ "$(sed -n 3p "$e")" = "$1" ]; then echo "$e"; return 0; fi
  done
  return 1
}
case "$cmd" in
  create)
    [ "${ROLE:-}" != a ] || echo locked > "$SYNC/a-locked"
    if [ "${CREATE_FAIL:-0}" = 1 ]; then
      echo "hdiutil: create failed - simulated failure" >&2
      exit 1
    fi
    : > "$(last "$@")" ;;
  attach)
    img=$(last "$@")
    ! entry_of "$img" >/dev/null || { echo "hdiutil: attach failed - Resource busy" >&2; exit 16; }
    n=7; while ! mkdir "$STATE/dev-$n" 2>/dev/null; do n=$((n + 1)); done
    mnt="$VOLUMES/$(basename "$(dirname "$img")")"
    mkdir -p "$mnt"
    printf '%s\n%s\n%s\n' "$img" "/dev/disk$n" "$mnt" > "$STATE/images/disk$n"
    if [ "${ATTACH_PARTIAL:-0}" = 1 ] && [ ! -e "$STATE/attach-partial" ]; then
      : > "$STATE/attach-partial"; echo "hdiutil: attach failed - Resource temporarily unavailable" >&2; exit 35
    fi
    [ "${ROLE:-}" != a ] || read -r _ < "$SYNC/b-waiting"
    printf '/dev/disk%s          \tGUID_partition_scheme          \t\n/dev/disk%ss1        \tApple_HFS                      \t%s\n' "$n" "$n" "$mnt" ;;
  info)
    printf 'framework       : 710\ndriver          : 710\n'
    for e in "$STATE"/images/*; do
      [ -f "$e" ] || continue
      dev=$(sed -n 2p "$e"); mnt=$(sed -n 3p "$e"); [ -d "$mnt" ] || mnt=
      printf '================================================\nimage-path      : %s\nimage-alias     : %s\n%s\tGUID_partition_scheme\t\n%ss1\tApple_HFS\t%s\n' \
        "$(sed -n 1p "$e")" "$(sed -n 1p "$e")" "$dev" "$dev" "$mnt"
    done ;;
  detach)
    target=$1
    e=$(entry_of "$target") || { echo "hdiutil: detach failed - No such file or directory" >&2; exit 1; }
    mnt=$(sed -n 3p "$e")
    case "$target" in /dev/*) ;; *) [ -d "$mnt" ] || { echo "hdiutil: detach failed - No such file or directory" >&2; exit 1; } ;; esac
    if [ "${DETACH_FLAKY:-0}" = 1 ] && [ ! -e "$e.flaked" ]; then
      : > "$e.flaked"; rm -rf "$mnt"
      echo "hdiutil: couldn't eject \"$(basename "$(sed -n 2p "$e")")\" - Resource busy" >&2; exit 16
    fi
    rm -rf "$mnt"; rm -f "$e" "$e.flaked"
    if [ "${DETACH_GONE:-0}" = 1 ] && [ ! -e "$STATE/gone" ]; then
      : > "$STATE/gone"; echo "hdiutil: detach failed - No such file or directory" >&2; exit 1
    fi
    echo "\"$target\" ejected." ;;
  convert)
    # (CONVERT_EAGAIN: as many converts, this one counted, answered EAGAIN whatever is attached)
    if [ "${CONVERT_EAGAIN:-0}" -ge "$(grep -c ' convert ' "$STATE/events")" ]; then
      echo "hdiutil: convert failed - Resource temporarily unavailable" >&2; exit 35
    fi
    ! entry_of "$1" >/dev/null || { echo "hdiutil: convert failed - Resource temporarily unavailable" >&2; exit 35; }
    [ "$2 $3 $4 $5" = "-format ULMO -ov -o" ] || { echo "unexpected conversion: $*" >&2; exit 2; }
    if [ -n "${CONVERT_IN_FIFO:-}" ]; then printf 'in_convert\n' 1<>"$CONVERT_IN_FIFO"; fi
    if [ -n "${CONVERT_GO_FIFO:-}" ]; then read -r _ < "$CONVERT_GO_FIFO"; fi
    printf 'ulmo\n' > "$6" ;;
  verify)
    [ "${ROLE:-}" != b ] || echo verified > "$SYNC/b-verified" ;;
  *) echo "hdiutil: $cmd unknown" >&2; exit 2 ;;
esac
EOF
cat > "$T/bin/codesign" <<'EOF'
#!/bin/sh
echo "${ROLE:-x} codesign $*" >> "$STATE/events"
case "$1" in --force)
  if [ "${CHECK_LOCK:-0}" = 1 ]; then
    . "$BIN/lockcheck.sh"
    if ! why=$(lockcheck free "$LOCKFILE"); then
      echo "${ROLE:-x} codesign inside the lock: $why" >> "$STATE/violations"
    fi
  fi
  [ "${ROLE:-}" != a ] || read -r _ < "$SYNC/b-verified" ;;
esac
EOF
cat > "$T/bin/ditto" <<'EOF'
#!/bin/sh
[ -f "$(dirname "$2")/.metadata_never_index" ] && echo "${ROLE:-x} ditto unindexed" >> "$STATE/events"
cp -R "$1" "$2"
EOF
cat > "$T/bin/swift" <<'EOF'
#!/bin/sh
# Let b approach the lock only after a holds it.
[ "${ROLE:-}" != b ] || read -r _ < "$SYNC/a-locked"
echo swift >> "$STATE/events"
printf 'png\n' > "$2"; printf 'png2\n' > "$3"
EOF
cat > "$T/bin/tiffutil" <<'EOF'
#!/bin/sh
while [ "$#" -gt 0 ]; do [ "$1" != -out ] || { shift; printf 'tiff\n' > "$1"; }; shift; done
EOF
for tool in chflags xattr; do printf '#!/bin/sh\n' > "$T/bin/$tool"; done
REAL_DU=$(command -v du)
cat > "$T/bin/du" <<'EOF'
#!/bin/sh
out=$("$REAL_DU" "$@") || exit $?
if [ -n "${DU_DONE_FIFO:-}" ] && [ "${1:-}" = -sk ]; then
  case "${2:-}" in *.tiff) printf 'du\n' 1<>"$DU_DONE_FIFO" ;; esac
fi
printf '%s\n' "$out"
EOF
chmod +x "$T/bin"/*

# start NAME [ENV=VALUE...]: mac-dmg.sh in the background in a case of its own (PID in $PID, stderr in $T/NAME/err
# or ERR); finish NAME PID: its status in $T/NAME/status. SHARED_STATE, SHARED_VOLUMES and LOCKFILE share them.
start() {
  local name=$1; shift
  local at="$T/$name"
  mkdir -p "$at/state/images" "$at/Volumes" "$at/out"
  env PATH="$T/bin:$PATH" BIN="$T/bin" FLOCK_BIN="$FLOCK_BIN" HAS_FLOCK="$HAS_FLOCK" REAL_DU="$REAL_DU" STATE="${SHARED_STATE:-$at/state}" VOLUMES="${SHARED_VOLUMES:-$at/Volumes}" \
    SYNC="$T/sync" LOCKFILE="${LOCKFILE:-$at/hdiutil.lock}" SF_MAC_DMG_LOCK="${LOCKFILE:-$at/hdiutil.lock}" \
    TMPDIR="$at" MAC_SIGN_IDENTITY= SF_MAC_DMG_RETRY_SLEEPS="0 0 0 0 0" "$@" \
    bash "$T/scripts/mac-dmg.sh" "$T/app/Test.app" "$at/out/Test.dmg" "Test $name" > "$at/out.log" 2> "${ERR:-$at/err}" &
  PID=$!
}
finish() {
  local status=0 dog_fifo="$T/$1/watchdog.fifo" dog
  # (a watchdog alone: every case ends by its own FIFOs long before it; woken via FIFO, zero sleep/pkill)
  rm -f "$dog_fifo"
  mkfifo "$dog_fifo"
  exec 7<>"$dog_fifo"
  ( if ! read -r -t "${WATCHDOG_S:-60}" _ <&7; then kill -9 "$2" 2>/dev/null || true; fi ) &
  dog=$!
  wait "$2" || status=$?
  printf 'done\n' >&7 || true
  exec 7>&-
  wait "$dog" 2>/dev/null || true
  echo "$status" > "$T/$1/status"
}
run() { local name=$1; shift; start "$name" "$@"; finish "$name" "$PID"; }
status() { cat "$T/$1/status"; }
attached() { ls "${2:-$T/$1/state}/images" | grep -c . || true; }
ok() {  # NAME: exited 0, a DMG made, nothing left attached
  [ "$(status "$1")" = 0 ] || fail "$1: exit $(status "$1"): $(cat "$T/$1/err")"
  [ -s "$T/$1/out/Test.dmg" ] || fail "$1: no DMG"
  [ "$(attached "$1")" = 0 ] || fail "$1: an image left attached"
  [ ! -e "$T/$1/state/violations" ] || fail "$1: $(cat "$T/$1/state/violations")"
}
mkdir -p "$T/sync"

# Warm once without touching hdiutil, then consume the TIFF from another output directory.
export SF_MAC_DMG_BG_CACHE_DIR="$T/shared background"
unset SF_MAC_DMG_SKIP_PRE_VERIFY
PATH="$T/bin:$PATH" STATE="$T" bash "$T/scripts/mac-dmg.sh" --render-bg "$SF_MAC_DMG_BG_CACHE_DIR"
PATH="$T/bin:$PATH" STATE="$T" bash "$T/scripts/mac-dmg.sh" --render-bg
[ "$(cat "$T/events")" = swift ] || fail "render: expected just one Swift invocation"
run cached CHECK_LOCK=1 SF_MAC_DMG_SKIP_PRE_VERIFY=1
ok cached
grep -q '^x umount /dev/disk7s1$' "$T/cached/state/events" || fail "cached: did not unmount the staging partition"
[ "$(cat "$T/cached/out/Test.dmg")" = ulmo ] || fail "cached: wrong format"
grep -Eq '^swift$|^x verify ' "$T/cached/state/events" && fail "cached: repeated render or verify"
grep -q '^x codesign --verify' "$T/cached/state/events" || fail "cached: no signature check"
unset SF_MAC_DMG_BG_CACHE_DIR

# An eject failing after the unmount: the device detached again, never the mount point it no longer has.
run flaky UMOUNT_BUSY=1 DETACH_FLAKY=1 CHECK_LOCK=1
ok flaky
[ "$(grep -c ' umount ' "$T/flaky/state/events")" = 1 ] || fail "flaky: expected one normal unmount attempt"
grep -q "hdiutil detach /dev/disk7 failed (attempt 1/6): hdiutil: couldn't eject \"disk7\" - Resource busy" "$T/flaky/err" \
  || fail "flaky: hdiutil's own words not said: $(cat "$T/flaky/err")"
grep -q 'No such file or directory' "$T/flaky/err" && fail "flaky: detached by a mount point gone: $(cat "$T/flaky/err")"
[ "$(grep -c ' detach ' "$T/flaky/state/events")" = 2 ] || fail "flaky: not detached twice: $(cat "$T/flaky/state/events")"

# Create an empty image and keep Spotlight off the volume before copying the app.
grep -q '^x create .* -type UDIF ' "$T/flaky/state/events" || fail "flaky: expected a UDIF image"
grep -q '^x create .* -srcfolder ' "$T/flaky/state/events" && fail "flaky: created from a folder"
grep -q '^x ditto unindexed' "$T/flaky/state/events" || fail "flaky: copied without .metadata_never_index: $(cat "$T/flaky/state/events")"

# diskimagesiod answering EAGAIN to four converts (three tries gave up): made at the fifth, each try after a detach.
run eagain CONVERT_EAGAIN=4 CHECK_LOCK=1
ok eagain
[ "$(grep -c ' convert ' "$T/eagain/state/events")" = 5 ] || fail "eagain: not converted five times: $(cat "$T/eagain/state/events")"
grep -q 'hdiutil convert failed (attempt 4/6); retrying in 0s' "$T/eagain/err" || fail "eagain: tries not said: $(cat "$T/eagain/err")"

# EAGAIN to all six: a failure, what hdiutil has attached said, nothing left attached.
run eagain6 CONVERT_EAGAIN=6 CHECK_LOCK=1
[ "$(status eagain6)" != 0 ] || fail "eagain6: six failed converts succeeded"
[ "$(grep -c ' convert ' "$T/eagain6/state/events")" = 6 ] || fail "eagain6: not converted six times: $(cat "$T/eagain6/state/events")"
grep -q 'hdiutil convert failed 6 times; hdiutil info:' "$T/eagain6/err" || fail "eagain6: no diagnosis: $(cat "$T/eagain6/err")"
grep -q '^framework' "$T/eagain6/err" || fail "eagain6: hdiutil info not said: $(cat "$T/eagain6/err")"
[ "$(attached eagain6)" = 0 ] || fail "eagain6: an image left attached"
[ ! -e "$T/eagain6/state/violations" ] || fail "eagain6: $(cat "$T/eagain6/state/violations")"

# hdiutil saying a detach failed that did detach: done, not tried again.
run gone DETACH_GONE=1 CHECK_LOCK=1
ok gone
[ "$(grep -c ' detach ' "$T/gone/state/events")" = 1 ] || fail "gone: detached again: $(cat "$T/gone/state/events")"

# An attach failing that attached: detached before the next attach.
run partial ATTACH_PARTIAL=1 CHECK_LOCK=1
ok partial
grep -q 'attach failed (attempt 1/3)' "$T/partial/err" || fail "partial: no second attach: $(cat "$T/partial/err")"

# A run failing with its image attached detaches it and lets the lock go.
run broken LAYOUT_FAIL=1
[ "$(status broken)" != 0 ] || fail "broken: a failed layout succeeded"
[ "$(attached broken)" = 0 ] || fail "broken: its image left attached"
lockcheck free "$T/broken/hdiutil.lock" > /dev/null || fail "broken: the lock still held"

# Two at once on one lock and one hdiutil: a holds it from create to detach while b waits on it; a signs only once b
# has verified (so a let it go before signing).
mkfifo "$T/sync/a-locked" "$T/sync/b-waiting" "$T/sync/b-verified"
mkdir -p "$T/pair/state/images" "$T/pair/Volumes"
export SHARED_STATE="$T/pair/state" SHARED_VOLUMES="$T/pair/Volumes" LOCKFILE="$T/pair/hdiutil.lock"
mkdir -p "$T/a" "$T/b"
mkfifo "$T/b/errpipe"
# (b's stderr read as it comes: its saying it waits on the lock is what lets a's attach end)
( while IFS= read -r line; do
    printf '%s\n' "$line" >> "$T/b/err.seen"
    case $line in *"waiting up to"*) echo waiting > "$T/sync/b-waiting" ;; esac
  done < "$T/b/errpipe" ) &
watcher=$!
start a ROLE=a CHECK_LOCK=1
pid_a=$PID
ERR="$T/b/errpipe" start b ROLE=b CHECK_LOCK=1
pid_b=$PID
finish a "$pid_a"
finish b "$pid_b"
wait "$watcher" 2>/dev/null || true
cp "$T/b/err.seen" "$T/b/err" 2>/dev/null || : > "$T/b/err"
cp -R "$SHARED_STATE" "$T/a/state"; cp -R "$SHARED_STATE" "$T/b/state"
unset SHARED_STATE SHARED_VOLUMES LOCKFILE
ok a
ok b
grep -q 'waiting up to 90 s' "$T/b/err" || fail "pair: b never waited on the lock: $(cat "$T/b/err")"
events=$T/pair/state/events
last_a_detach=$(grep -n '^a detach' "$events" | tail -1 | cut -d: -f1)
first_b_create=$(grep -n '^b create' "$events" | head -1 | cut -d: -f1)
[ "$last_a_detach" -lt "$first_b_create" ] || fail "pair: b's create before a's detach: $(cat "$events")"
# (a's signing waits on b's verify: had a kept the lock into signing, b could never have verified, and both hang)
grep -q '^a codesign --force' "$events" || fail "pair: a never signed: $(cat "$events")"

# A holder killed with the lock held leaves nothing to wait for.
mkdir -p "$T/killed"
python3 -c '
import fcntl, os, signal, sys
pid = os.fork()
if pid == 0:
    f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX)
    open(sys.argv[1], "w").write(f"{os.getpid()} killed\n")
    os.kill(os.getpid(), signal.SIGKILL)
_, status = os.waitpid(pid, 0)
sys.exit(0 if os.WIFSIGNALED(status) else 1)' "$T/killed/hdiutil.lock" || fail "killed: the holder not killed"
grep -q killed "$T/killed/hdiutil.lock" || fail "killed: the holder never held it"
run killed CHECK_LOCK=1
ok killed
grep -q 'waiting up to' "$T/killed/err" && fail "killed: waited on a dead holder: $(cat "$T/killed/err")"

# One never letting go: past SF_MAC_DMG_LOCK_WAIT_S, made without it.
mkdir -p "$T/stuck"
mkfifo "$T/stuck/holder"
python3 -c '
import fcntl, os, signal, sys
f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX)
open(sys.argv[1], "w").write(f"{os.getpid()} stuck\n")
print("held", flush=True)
signal.pause()' "$T/stuck/hdiutil.lock" > "$T/stuck/holder" &
HOLDER=$!
read -r _ < "$T/stuck/holder"
run stuck SF_MAC_DMG_LOCK_WAIT_S=1
ok stuck
grep -q "held by $HOLDER stuck" "$T/stuck/err" || fail "stuck: the holder not named: $(cat "$T/stuck/err")"
grep -q 'still held after 1 s; going on without it' "$T/stuck/err" || fail "stuck: $(cat "$T/stuck/err")"

kill "$HOLDER"
wait "$HOLDER" 2>/dev/null || true
HOLDER=""

# Primary/secondary gate: B starts first and waits on SF_MAC_DMG_WAIT_FIFO while A is blocked in convert.
# B must not enter create or take the hdiutil lock until A finishes codesign --verify and signals SF_MAC_DMG_NOTIFY_FIFO.
mkdir -p "$T/gate1/state/images" "$T/gate1/Volumes"
mkfifo "$T/gate1/gate_fifo" "$T/gate1/b_du_done" "$T/gate1/a_in_convert" "$T/gate1/a_convert_go"
exec 8<>"$T/gate1/gate_fifo"
export SF_MAC_DMG_BG_CACHE_DIR="$T/shared background"
export SHARED_STATE="$T/gate1/state" SHARED_VOLUMES="$T/gate1/Volumes" LOCKFILE="$T/gate1/hdiutil.lock"
start gb ROLE=gb CHECK_LOCK=1 DU_DONE_FIFO="$T/gate1/b_du_done" SF_MAC_DMG_WAIT_FIFO="$T/gate1/gate_fifo" SF_MAC_DMG_WAIT_S=30 8>&-
pid_gb=$PID
read -r _ < "$T/gate1/b_du_done"
start ga ROLE=ga CHECK_LOCK=1 SF_MAC_DMG_NOTIFY_FIFO="$T/gate1/gate_fifo" \
  CONVERT_IN_FIFO="$T/gate1/a_in_convert" CONVERT_GO_FIFO="$T/gate1/a_convert_go" 8>&-
pid_ga=$PID
read -r _ < "$T/gate1/a_in_convert"
if grep -q '^gb create' "$SHARED_STATE/events"; then
  printf 'release\n' 1<>"$T/gate1/a_convert_go"
  exec 8>&-
  finish ga "$pid_ga" || true
  finish gb "$pid_gb" || true
  fail "gate1: b entered create before a finished codesign: $(cat "$SHARED_STATE/events")"
fi
lockcheck free "$LOCKFILE" > /dev/null || {
  printf 'release\n' 1<>"$T/gate1/a_convert_go"
  exec 8>&-
  finish ga "$pid_ga" || true
  finish gb "$pid_gb" || true
  fail "gate1: lock held while a was in convert"
}
printf 'go\n' 1<>"$T/gate1/a_convert_go"
finish ga "$pid_ga"
finish gb "$pid_gb"
exec 8>&-
cp -R "$SHARED_STATE" "$T/ga/state"; cp -R "$SHARED_STATE" "$T/gb/state"
unset SHARED_STATE SHARED_VOLUMES LOCKFILE
ok ga
ok gb
! grep -q 'not signaled after' "$T/gb/err" || fail "gate1: b timed out instead of receiving a's signal: $(cat "$T/gb/err")"
events=$T/gate1/state/events
last_ga_verify=$(grep -n '^ga codesign --verify' "$events" | tail -1 | cut -d: -f1)
first_gb_create=$(grep -n '^gb create' "$events" | head -1 | cut -d: -f1)
if ! { [ -n "$last_ga_verify" ] && [ -n "$first_gb_create" ] && [ "$last_ga_verify" -lt "$first_gb_create" ]; }; then
  fail "gate1: b's create did not follow a's codesign --verify: $(cat "$events")"
fi

# Fail-open negative case: A fails during create, so cleanup signals SF_MAC_DMG_NOTIFY_FIFO while the parent still
# holds the RW fd open; B proceeds immediately without waiting for timeout.
mkdir -p "$T/gate2/state/images" "$T/gate2/Volumes"
mkfifo "$T/gate2/gate_fifo" "$T/gate2/b_du_done"
exec 8<>"$T/gate2/gate_fifo"
export SHARED_STATE="$T/gate2/state" SHARED_VOLUMES="$T/gate2/Volumes" LOCKFILE="$T/gate2/hdiutil.lock"
start gb2 ROLE=gb2 CHECK_LOCK=1 DU_DONE_FIFO="$T/gate2/b_du_done" SF_MAC_DMG_WAIT_FIFO="$T/gate2/gate_fifo" SF_MAC_DMG_WAIT_S=30 8>&-
pid_gb2=$PID
read -r _ < "$T/gate2/b_du_done"
start ga2 ROLE=ga2 CHECK_LOCK=1 CREATE_FAIL=1 SF_MAC_DMG_NOTIFY_FIFO="$T/gate2/gate_fifo" 8>&-
pid_ga2=$PID
finish ga2 "$pid_ga2"
finish gb2 "$pid_gb2"
exec 8>&-
cp -R "$SHARED_STATE" "$T/ga2/state"; cp -R "$SHARED_STATE" "$T/gb2/state"
unset SHARED_STATE SHARED_VOLUMES LOCKFILE SF_MAC_DMG_BG_CACHE_DIR
[ "$(status ga2)" != 0 ] || fail "gate2: failing create succeeded"
[ "$(attached ga2)" = 0 ] || fail "gate2: an image left attached"
lockcheck free "$T/gate2/hdiutil.lock" > /dev/null || fail "gate2: lock still held after create failure"
ok gb2
! grep -q 'not signaled after' "$T/gb2/err" || fail "gate2: b timed out instead of being woken by cleanup: $(cat "$T/gb2/err")"
echo "mac-dmg-test: ok"

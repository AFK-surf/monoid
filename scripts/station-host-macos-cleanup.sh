# Sourced by the three macOS station host jobs. Capture descendants before signaling
# any wrapper, since its children can outlive it and lose their original parent.
collect_tree() {
  local p=$1 child children
  [[ $p =~ ^[1-9][0-9]*$ ]] || return 0
  [[ $seen == *" $p "* ]] && return 0
  seen+="$p "
  children=$(pgrep -P "$p") || [ "$?" = 1 ] || return 1
  for child in $children; do collect_tree "$child" || return 1; done
  pids+=("$p")
}

# All roots share one grace period. Keep the directory if a process still has it open.
stop_tree() {
  local root p tick st seen=" "
  local -a pids=() alive=()
  for root in "$@"; do collect_tree "$root" || return 1; done
  [ "${#pids[@]}" -gt 0 ] || return 0
  kill -TERM "${pids[@]}" 2>/dev/null || true
  for ((tick = 0; tick <= 25; tick++)); do
    alive=()
    for p in "${pids[@]}"; do
      # A zombie can still answer kill -0, but it can no longer write to TMPDIR.
      st=$(ps -o stat= -p "$p" 2>/dev/null) || st=""
      case ${st//[[:space:]]/} in ""|Z*) ;; *) alive+=("$p") ;; esac
    done
    [ "${#alive[@]}" -gt 0 ] || break
    if [ "$tick" = 20 ]; then
      # A TERM handler may have started more children during the grace period.
      pids=()
      seen=" "
      for p in "${alive[@]}"; do collect_tree "$p" || return 1; done
      kill -KILL "${pids[@]}" 2>/dev/null || true
    else
      pids=("${alive[@]}")
    fi
    if [ "$tick" -lt 25 ]; then sleep 0.1; fi
  done
  for root in "$@"; do
    [[ $root =~ ^[1-9][0-9]*$ ]] || continue
    wait "$root" 2>/dev/null || true
  done
  if [ "${#alive[@]}" -gt 0 ]; then
    echo "Station host processes still present after cancellation: ${alive[*]}. Keeping temporary files." >&2
    return 1
  fi
}

# The jobs' TMPDIR (their SQLite WALs and checkpoints, F_FULLFSYNC, sockets) on a hosted Mac is a 1 GiB APFS RAM disk:
# the VM's disk is virtual and slow to sync. APFS, not HFS+, keeps nanosecond mtimes and clonefile, and
# /Volumes/sfci-XXXXXX is shorter than /private/tmp/sf-ci-XXXXXX for sockets' 104-byte paths. A self-hosted Mac runs
# several jobs at once and hdiutil takes one image at a time there (pion/app/scripts/mac-dmg.sh), so it keeps
# /private/tmp, as does any step that fails here. Sets job_tmp, and job_tmp_dev to the RAM disk's device or "".
# (STATION_HOST_MACOS_VOLUMES stands in for /Volumes in scripts/station-host-macos-cleanup-test.sh.)
make_macos_job_tmp() {
  local out dev="" vol mnt why=""
  job_tmp=
  job_tmp_dev=
  if [ "${RUNNER_ENVIRONMENT:-}" = self-hosted ]; then
    why="self-hosted"
  elif ! out=$(hdiutil attach -nomount ram://2097152 2>&1); then
    why="hdiutil attach: $out"
  else
    dev=$(printf '%s\n' "$out" | awk 'NR == 1 { print $1 }')
    vol=$(mktemp -u sfci-XXXXXX) || vol=sfci-$$
    mnt=${STATION_HOST_MACOS_VOLUMES:-/Volumes}/$vol
    if ! [[ $dev =~ ^/dev/disk[0-9]+$ ]]; then
      why="hdiutil attach said: $out"
      dev=""
    elif ! out=$(diskutil apfs create "$dev" "$vol" 2>&1); then
      why="diskutil apfs create: $(printf '%s\n' "$out" | tail -n 1)"
    elif ! [ -d "$mnt" ] || ! [ -w "$mnt" ] || ! : > "$mnt/.metadata_never_index"; then
      why="$mnt not writable"
    elif ! cp /usr/bin/true "$mnt/.exec-probe" || ! "$mnt/.exec-probe" || ! rm -f "$mnt/.exec-probe"; then
      why="$mnt cannot run programs"
    else
      job_tmp=$mnt
      job_tmp_dev=$dev
      echo "station-host-macos tmp: ramdisk $job_tmp ($job_tmp_dev)"
      return 0
    fi
  fi
  if [ -n "$dev" ]; then hdiutil detach -force "$dev" > /dev/null 2>&1 || true; fi
  job_tmp=$(mktemp -d /private/tmp/sf-ci-XXXXXX) || return 1
  echo "station-host-macos tmp: disk fallback $job_tmp ($why)"
}

# Only after stop_tree succeeded: nothing may still have the directory open. A RAM disk that stays busy is forced
# off and warned about, never failing a job whose tests passed.
cleanup_macos_job_tmp() {
  local used try
  [ -n "${job_tmp:-}" ] || return 0
  if [ -z "${job_tmp_dev:-}" ]; then
    find "$job_tmp" -type d ! -perm -0700 -exec chmod u+rwx {} \; 2>/dev/null || true
    rm -rf "$job_tmp"
    return 0
  fi
  used=$(df -k "$job_tmp" 2>/dev/null | awk 'NR == 2 { print $3 }') || used=""
  for try in 1 2 3; do
    if hdiutil detach "$job_tmp_dev" > /dev/null 2>&1; then
      echo "station-host-macos tmp: detached $job_tmp_dev (${used:-?} KiB used)"
      return 0
    fi
    if [ "$try" -lt 3 ]; then sleep 1; fi
  done
  if hdiutil detach -force "$job_tmp_dev" > /dev/null 2>&1; then
    echo "station-host-macos tmp: warning: forced $job_tmp_dev off (${used:-?} KiB used)" >&2
  else
    echo "station-host-macos tmp: warning: $job_tmp_dev ($job_tmp) still attached" >&2
  fi
}

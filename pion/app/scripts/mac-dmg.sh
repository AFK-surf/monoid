#!/bin/bash
# Build, layout, compress, sign, and (when Developer ID signed) notarize + best-effort staple
# a macOS drag-to-Applications .dmg from an already-signed .app bundle.
# Zero AppleScript / Finder GUI dependency so headless CI runners never hang.
#
# Usage: mac-dmg.sh --render-bg [cache_dir]
#        mac-dmg.sh <path/to/App.app> <path/to/output.dmg> [VolumeName]
set -euo pipefail

D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SF_SRC="${SF_SRC:-$(cd "$D/../../.." && pwd)}"

# Both brands read the same completed TIFF. Publish by rename, even on a cold cache.
render_bg() {
  local BG_CACHE_DIR=$1 BG_HASH
  BG_HASH="$(shasum -a 256 "$D/mac-dmg-bg.swift" | cut -c1-12)"
  BG_CACHE="$BG_CACHE_DIR/dmg-bg-$BG_HASH.tiff"
  [ ! -f "$BG_CACHE" ] || return 0
  (
    WORK="$(mktemp -d "${TMPDIR:-/tmp}/sf-dmg-bg.XXXXXX")"
    trap 'rm -rf "$WORK"; rm -f "$BG_CACHE.tmp.$$"' EXIT
    swift "$D/mac-dmg-bg.swift" "$WORK/bg.png" "$WORK/bg@2x.png"
    mkdir -p "$BG_CACHE_DIR"
    tiffutil -cathidpicheck "$WORK/bg.png" "$WORK/bg@2x.png" -out "$BG_CACHE.tmp.$$" >/dev/null
    mv -f "$BG_CACHE.tmp.$$" "$BG_CACHE"
  )
}

if [ "${1:-}" = --render-bg ]; then
  render_bg "${2:-${SF_MAC_DMG_BG_CACHE_DIR:-.}}"
  exit 0
fi

APP_PATH="${1:?usage: mac-dmg.sh <App.app> <output.dmg> [VolumeName]}"
DMG_OUT="${2:?usage: mac-dmg.sh <App.app> <output.dmg> [VolumeName]}"
VOLNAME="${3:-$(basename "$APP_PATH" .app)}"

[ -d "$APP_PATH" ] || { echo "mac-dmg.sh: app bundle not found: $APP_PATH" >&2; exit 1; }
APP_BASENAME="$(basename "$APP_PATH")"

# hdiutil tried again over SF_MAC_DMG_RETRY_SLEEPS' waits (seconds, one try after each: 2 4 6 8 10, six tries over 30 s,
# as long as diskimagesiod on a macos-26 runner was seen to take to let an image go). A convert tried again first
# detaches rw.dmg, should one EAGAIN have left it attached; the last failure says what hdiutil has attached.
RETRY_SLEEPS="${SF_MAC_DMG_RETRY_SLEEPS:-2 4 6 8 10}"
retry_hdiutil() {
  local attempt=1 tries wait
  # shellcheck disable=SC2086 # (one word a wait)
  tries=$(( $(printf '%s\n' $RETRY_SLEEPS | grep -c .) + 1 ))
  # shellcheck disable=SC2086
  for wait in $RETRY_SLEEPS ""; do
    if hdiutil "$@"; then
      return 0
    fi
    [ -n "$wait" ] || break
    echo "mac-dmg.sh: hdiutil $1 failed (attempt $attempt/$tries); retrying in ${wait}s" >&2
    [ "$1" != convert ] || detach_image || true
    sleep "$wait"
    attempt=$((attempt + 1))
  done
  echo "mac-dmg.sh: hdiutil $1 failed $tries times; hdiutil info:" >&2
  hdiutil info >&2 || true
  return 1
}

phase_now() { python3 -c 'import time; print(f"{time.monotonic():.3f}")'; }
phase_fmt() {
  python3 -c '
import sys
items = []
for a in sys.argv[1:]:
    k, t0, t1 = a.split("=", 1)[0], *a.split("=", 1)[1].split(":")
    items.append(f"{k}={max(0.0, float(t1) - float(t0)):.2f}s")
print(" ".join(items))
' "$@"
}
T_START="$(phase_now)"
render_bg "${SF_MAC_DMG_BG_CACHE_DIR:-$(dirname "$DMG_OUT")}"
T_AFTER_BG="$(phase_now)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sf-dmg.XXXXXX")"
RW_DMG="$WORK/rw.dmg"

# Keep create through detach serial across brands to avoid diskimagesiod EAGAIN and incomplete ejects.
# Once detached, each brand can compress and verify its own image while the other mounts its volume.
# The kernel releases fd 9 on exit. After SF_MAC_DMG_LOCK_WAIT_S (90), proceed without the lock.
# SF_MAC_DMG_LOCK names another lock file (a test's own).
HDIUTIL_LOCK="${SF_MAC_DMG_LOCK:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/sf-mac-dmg-hdiutil.lock}"
HDIUTIL_LOCK_WAIT_S="${SF_MAC_DMG_LOCK_WAIT_S:-90}"
LOCKED=""
lock_hdiutil() {
  # (read and write: the holder writes itself into the lock file the moment it has it, through fd 9, so one waiting
  # names it rather than finding the file still empty)
  exec 9<>"$HDIUTIL_LOCK"
  if python3 -c '
import fcntl, os, signal, sys
wait, path, volname = max(1, int(sys.argv[1])), sys.argv[2], sys.argv[3]
def mine():
    os.ftruncate(9, 0)
    os.lseek(9, 0, os.SEEK_SET)
    os.write(9, f"{os.getppid()} {volname}\n".encode())
    sys.exit(0)
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
    mine()
except BlockingIOError:
    pass
try:
    holder = open(path).read().strip() or "another run"
except OSError:
    holder = "another run"
print(f"mac-dmg.sh: waiting up to {wait} s for {path} (held by {holder})", file=sys.stderr, flush=True)
def late(*_):
    sys.exit(1)
signal.signal(signal.SIGALRM, late)
signal.alarm(wait)
fcntl.flock(9, fcntl.LOCK_EX)
signal.alarm(0)
mine()
' "$HDIUTIL_LOCK_WAIT_S" "$HDIUTIL_LOCK" "$VOLNAME"; then
    LOCKED=1
  else
    echo "mac-dmg.sh: $HDIUTIL_LOCK still held after ${HDIUTIL_LOCK_WAIT_S} s; going on without it" >&2
    exec 9>&-
  fi
}
unlock_hdiutil() {
  if [ -n "$LOCKED" ]; then
    : > "$HDIUTIL_LOCK"
    LOCKED=""
  fi
  exec 9>&-
}

# The whole disk (/dev/diskN) and, if mounted, its partition from hdiutil info (not the device or mount point
# attach said, which may since be another image's), empty when it is attached nowhere; status 2 when hdiutil info
# itself did not answer.
image_dev() {
  local info
  info="$(hdiutil info 2>/dev/null)" || return 2
  printf '%s\n' "$info" | awk -v p="/${WORK##*/}/rw.dmg" '
    /^image-path/ { ours = length($0) >= length(p) && substr($0, length($0) - length(p) + 1) == p; next }
    /^=+$/ { ours = 0; next }
    ours && $1 ~ /^\/dev\/disk[0-9]+(s[0-9]+)?$/ {
      if (!d) { d = $1; sub(/s[0-9]+$/, "", d) }
      if ($1 ~ ("^" d "s[0-9]+$") && /\t\//) { part = $1; exit }
    }
    END { if (d) print d (part ? " " part : "") }'
}

# Detach rw.dmg by its device until hdiutil no longer has it. An eject that fails after the unmount (diskimagesiod
# busy) leaves the device attached and the mount point gone, so the mount point is never what is detached again, and
# an image found attached nowhere is detached, whatever hdiutil said. Every failure says hdiutil's own words.
detach_image() {
  local attempt dev target out force=""
  for attempt in 1 2 3 4 5 6; do
    if dev="$(image_dev)"; then
      [ -n "$dev" ] || return 0
      target=${dev%% *}
      # Disk Arbitration can wait 10 s for an unmount approval. Try a normal unmount of our
      # staging partition first. If it is busy, let hdiutil handle the mounted disk as before.
      if [ "$attempt" = 1 ] && [ "$dev" != "$target" ]; then
        umount "${dev#* }" || true
      fi
    else
      target=${ATTACH_DEV:-$MOUNT_POINT}
      [ -n "$target" ] && [ -e "$target" ] || return 0
    fi
    [ "$attempt" -lt 6 ] || force=-force
    local diag_mount="${MOUNT_POINT:-}"
    local detach_py='
import os, re, subprocess, sys
target, mount, force = sys.argv[1], sys.argv[2], sys.argv[3]
cmd = ["hdiutil", "detach", target] + ([force] if force else [])
p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
try:
    out, _ = p.communicate(timeout=2.0)
except subprocess.TimeoutExpired:
    label = mount or "unmounted"
    sys.stderr.write(f"mac-dmg.sh: slow detach (>2s) for {target} ({label})\n")
    if mount and os.path.isdir(mount):
        try:
            lr = subprocess.run(["lsof", "+f", "--", mount], capture_output=True, text=True, timeout=2.0)
            lines = (lr.stdout or "").splitlines()[:30]
            if lines:
                sys.stderr.write("mac-dmg.sh: lsof:\n" + "\n".join(lines) + "\n")
        except (OSError, subprocess.SubprocessError):
            pass
    try:
        pr = subprocess.run(["ps", "-Ao", "pid,ppid,stat,etime,comm"], capture_output=True, text=True, timeout=2.0)
        pat = re.compile(r"(mds|fsevent|disk|hdiutil|spotlight|syspolicy|XProtect|revision|ditto)", re.I)
        hits = [ln for ln in (pr.stdout or "").splitlines() if pat.search(ln)][:30]
        if hits:
            sys.stderr.write("mac-dmg.sh: daemons:\n" + "\n".join(hits) + "\n")
    except (OSError, subprocess.SubprocessError):
        pass
    out, _ = p.communicate()
sys.stdout.write(out or "")
sys.exit(p.returncode)
'
    if out="$(python3 -c "$detach_py" "$target" "$diag_mount" "$force")"; then
      return 0
    fi
    echo "mac-dmg.sh: hdiutil detach $target${force:+ $force} failed (attempt $attempt/6): $out" >&2
    [ "$attempt" -eq 6 ] || sleep 1
  done
  dev="$(image_dev)" && [ -z "$dev" ]
}

ATTACHED=""
ATTACH_DEV=""
MOUNT_POINT=""
COMPRESS_SIGNALED=0
NOTIFY_SIGNALED=0
signal_compress_done() {
  local fifo=${SF_MAC_DMG_COMPRESS_DONE_FIFO:-}
  if [ "$COMPRESS_SIGNALED" = 0 ] && [ -n "$fifo" ] && [ -p "$fifo" ]; then
    COMPRESS_SIGNALED=1
    # Open both ends so even a stale FIFO without a reader cannot block a standalone run.
    printf 'go\n' 1<>"$fifo" || true
  fi
  local notify_fifo=${SF_MAC_DMG_NOTIFY_FIFO:-}
  if [ "$NOTIFY_SIGNALED" = 0 ] && [ -n "$notify_fifo" ] && [ -p "$notify_fifo" ]; then
    NOTIFY_SIGNALED=1
    # Open both ends so even a stale FIFO without a reader cannot block a standalone run.
    printf 'go\n' 1<>"$notify_fifo" || true
  fi
}
# Optional fail-open gate so the secondary brand starts hdiutil/ULMO only after the primary finishes codesign.
wait_dmg_gate() {
  local fifo=${SF_MAC_DMG_WAIT_FIFO:-}
  local wait_s=${SF_MAC_DMG_WAIT_S:-60}
  [ -n "$fifo" ] && [ -p "$fifo" ] || return 0
  python3 -c '
import math, os, select, sys, time
path = sys.argv[1]
try:
    timeout = float(sys.argv[2])
    if not math.isfinite(timeout):
        timeout = 60.0
    timeout = max(0.0, timeout)
except ValueError:
    timeout = 60.0
deadline = time.monotonic() + timeout
fd = None
try:
    # The parent holds an RW fd so EOF only happens once the writer closes; non-blocking open never stalls past wait_s.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    while True:
        try:
            os.read(fd, 4096)
            break
        except BlockingIOError:
            pass
        left = deadline - time.monotonic()
        if left <= 0:
            print(f"mac-dmg.sh: {path} not signaled after {timeout:g} s; going on without it", file=sys.stderr, flush=True)
            break
        ready, _, _ = select.select([fd], [], [], left)
        if not ready:
            print(f"mac-dmg.sh: {path} not signaled after {timeout:g} s; going on without it", file=sys.stderr, flush=True)
            break
except OSError as exc:
    print(f"mac-dmg.sh: failed waiting on {path} ({exc}); going on without it", file=sys.stderr, flush=True)
finally:
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
' "$fifo" "$wait_s" || echo "mac-dmg.sh: wait gate failed on $fifo; going on without it" >&2
}
cleanup() {
  signal_compress_done
  if [ -n "$ATTACHED" ]; then
    detach_image || echo "mac-dmg.sh: $RW_DMG left attached" >&2
  fi
  unlock_hdiutil
  rm -rf "$WORK"
}
trap cleanup EXIT

# Size the empty HFS+ image before taking the lock. Leave room for the catalog and layout.
APP_KB="$(du -sk "$APP_PATH" | awk '{print $1}')"
BG_KB="$(du -sk "$BG_CACHE" | awk '{print $1}')"
STAGE_KB=$(( APP_KB + BG_KB ))
IMAGE_KB=$(( STAGE_KB + STAGE_KB / 4 + 32768 ))
wait_dmg_gate
T_LOCK_START="$(phase_now)"
lock_hdiutil
T_LOCK_END="$(phase_now)"
retry_hdiutil create -quiet -ov -volname "$VOLNAME" -fs HFS+ -size "${IMAGE_KB}k" -type UDIF "$RW_DMG"
T_CREATE_END="$(phase_now)"

# Copy the app and write the layout in one mount to avoid a second eject under the lock.
# The mount point stays /Volumes/<VOLNAME>: the background's alias names it (mac-dmg-layout.py).
ATTACHED=1
for attempt in 1 2 3; do
  if ATTACH_OUT="$(hdiutil attach -readwrite -noverify -noautoopen -nobrowse "$RW_DMG")"; then
    break
  fi
  # (a failed attach may still have attached it: detached before the next, which would find it busy)
  detach_image || true
  if [ "$attempt" -eq 3 ]; then
    echo "mac-dmg.sh: hdiutil attach failed 3 times" >&2
    exit 1
  fi
  echo "mac-dmg.sh: hdiutil attach failed (attempt $attempt/3); retrying in 2s" >&2
  sleep 2
done
ATTACH_DEV="$(printf '%s\n' "$ATTACH_OUT" | awk '$1 ~ /^\/dev\/disk[0-9]+/ { d = $1; sub(/s[0-9]+$/, "", d); print d; exit }')"
MOUNT_POINT="$(printf '%s\n' "$ATTACH_OUT" | awk -F'\t' '$1 ~ /^\/dev\/disk/ && $NF ~ /^\// { print $NF; exit }')"
[ -n "$MOUNT_POINT" ] && [ -d "$MOUNT_POINT" ] || {
  echo "mac-dmg.sh: failed to determine mount point from hdiutil attach" >&2
  printf '%s\n' "$ATTACH_OUT" >&2
  exit 1
}

T_ATTACH_END="$(phase_now)"
# Keep Spotlight and fseventsd off the volume before copying the app. Indexing or open logs can delay the eject.
: > "$MOUNT_POINT/.metadata_never_index"
chflags hidden "$MOUNT_POINT/.metadata_never_index" 2>/dev/null || true
mkdir -p "$MOUNT_POINT/.fseventsd" 2>/dev/null || true
: > "$MOUNT_POINT/.fseventsd/no_log" 2>/dev/null || true
if command -v mdutil >/dev/null 2>&1; then
  python3 -c '
import subprocess, sys
mnt = sys.argv[1]
for cmd in (["sudo", "-n", "mdutil", "-i", "off", mnt], ["mdutil", "-i", "off", mnt]):
    try:
        r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2.0)
        if r.returncode == 0:
            break
    except (OSError, subprocess.SubprocessError):
        break
' "$MOUNT_POINT" || true
fi
mkdir -p "$MOUNT_POINT/.background"
cp "$BG_CACHE" "$MOUNT_POINT/.background/background.tiff"
chflags hidden "$MOUNT_POINT/.background" "$MOUNT_POINT/.background/background.tiff" 2>/dev/null || true
ditto "$APP_PATH" "$MOUNT_POINT/$APP_BASENAME"
ln -s /Applications "$MOUNT_POINT/Applications"
if [ -f "$APP_PATH/Contents/Resources/AppIcon.icns" ]; then
  cp "$APP_PATH/Contents/Resources/AppIcon.icns" "$MOUNT_POINT/.VolumeIcon.icns"
  chflags hidden "$MOUNT_POINT/.VolumeIcon.icns" 2>/dev/null || true
  # Set kHasCustomIcon (0x0400) in the volume root's 32-byte FinderInfo xattr (bytes 8..9).
  xattr -wx com.apple.FinderInfo \
    "0000000000000000040000000000000000000000000000000000000000000000" \
    "$MOUNT_POINT" 2>/dev/null || true
fi

python3 "$D/mac-dmg-layout.py" \
  --mount "$MOUNT_POINT" \
  --volname "$VOLNAME" \
  --app "$APP_BASENAME" \
  --bg-rel ".background/background.tiff"

# Prevent Spotlight/fsevents clutter inside the read-only image.
rm -rf "$MOUNT_POINT/.fseventsd" "$MOUNT_POINT/.Trashes" 2>/dev/null || true

T_LAYOUT_END="$(phase_now)"
detach_image || { echo "mac-dmg.sh: $RW_DMG is still attached after 6 detaches" >&2; exit 1; }
T_DETACH_END="$(phase_now)"
ATTACHED=""
MOUNT_POINT=""
ATTACH_DEV=""
unlock_hdiutil
echo "mac-dmg.sh: phases(lock) $(phase_fmt "render_bg=$T_START:$T_AFTER_BG" "lock_wait=$T_LOCK_START:$T_LOCK_END" "create=$T_LOCK_END:$T_CREATE_END" "attach=$T_CREATE_END:$T_ATTACH_END" "copy_layout=$T_ATTACH_END:$T_LAYOUT_END" "detach=$T_LAYOUT_END:$T_DETACH_END" "total=$T_START:$T_DETACH_END")"

# 5. Compress the read-only image with LZMA (ULMO) before signing.
mkdir -p "$(dirname "$DMG_OUT")"
rm -f "$DMG_OUT"
T_CONV_START="$(phase_now)"
retry_hdiutil convert "$RW_DMG" -format ULMO -ov -o "$DMG_OUT" >/dev/null
T_CONV_END="$(phase_now)"
# release.sh verifies the final signed image.
T_VERIFY_START="$T_CONV_END"
if [ "${SF_MAC_DMG_SKIP_PRE_VERIFY:-}" != 1 ]; then
  retry_hdiutil verify "$DMG_OUT" >/dev/null
fi
T_VERIFY_END="$(phase_now)"

# 6. Sign DMG (Developer ID + timestamp when releasing, else ad-hoc) and single-pass notarize + best-effort staple.
SIGN_HOW=(--timestamp=none)
case "${MAC_SIGN_IDENTITY:-}" in
  "Developer ID Application:"*) SIGN_HOW=(--timestamp) ;;
esac
codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${SIGN_HOW[@]}" "$DMG_OUT"
codesign --verify --verbose=2 "$DMG_OUT" 2>&1 | sed 's/^/dmg-codesign: /'
signal_compress_done
T_CODESIGN_END="$(phase_now)"

case "${MAC_SIGN_IDENTITY:-}" in
  "Developer ID Application:"*)
    python3 "$SF_SRC/.github/mac_signing.py" notarize "$DMG_OUT" --best-effort-staple
    ;;
esac
T_NOTARIZE_END="$(phase_now)"
echo "mac-dmg.sh: phases(pack) $(phase_fmt "convert=$T_CONV_START:$T_CONV_END" "verify=$T_VERIFY_START:$T_VERIFY_END" "codesign=$T_VERIFY_END:$T_CODESIGN_END" "notarize=$T_CODESIGN_END:$T_NOTARIZE_END" "total=$T_START:$T_NOTARIZE_END")"

echo "mac-dmg.sh: $(basename "$DMG_OUT") $(wc -c < "$DMG_OUT" | tr -d ' ') bytes"

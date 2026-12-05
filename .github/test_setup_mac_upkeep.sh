#!/bin/sh
# Deterministic tests for .github/actions/setup-mac/upkeep.sh.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
upkeep="$repo/.github/actions/setup-mac/upkeep.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/test-setup-mac-upkeep.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

fake_home="$tmp/home"
fake_checkout="$tmp/checkout"
fake_tmpdir="$tmp/tmpdir"
fake_systmp="$tmp/systmp"
fake_simtmp="$tmp/simtmp"
mkdir -p "$fake_home" "$fake_checkout/pion/station" "$fake_checkout/pion/app" "$fake_tmpdir" "$fake_systmp" "$fake_simtmp"

active_station_sha="1111111111111111111111111111111111111111"
active_app_sha="2222222222222222222222222222222222222222"
stale_tc_sha="3333333333333333333333333333333333333333"
active_lock_rev="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
stale_lock_rev="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

printf '%s\n' "$active_station_sha" > "$fake_checkout/pion/station/TOOLCHAIN"
printf '%s\n' "$active_app_sha" > "$fake_checkout/pion/app/TOOLCHAIN"
cat > "$fake_checkout/pion/station/pion.lock" <<EOF
[[package]]
name = "example"
rev = "$active_lock_rev"
EOF

# 1. Pion CAS: stale obj (> 2d) and abandoned staging dir (> 1h) removed; fresh obj and active staging dir kept.
mkdir -p "$fake_home/.cache/pion/cas/obj" "$fake_home/.cache/pion/cas/ssa_tmp" "$fake_home/.cache/pion/cas/ws_stage"
: > "$fake_home/.cache/pion/cas/obj/stale.o"
: > "$fake_home/.cache/pion/cas/obj/fresh.o"
: > "$fake_home/.cache/pion/cas/ssa_tmp/old.ssa"
: > "$fake_home/.cache/pion/cas/ws_stage/active.tmp"
touch -t 202001010000 "$fake_home/.cache/pion/cas/obj/stale.o" "$fake_home/.cache/pion/cas/ssa_tmp/old.ssa" "$fake_home/.cache/pion/cas/ssa_tmp"

# 2. Pion toolchains: pinned active SHAs and flock files stay even if old; stale unpinned SHA removed; recent unpinned kept.
mkdir -p "$fake_home/.cache/pion-station-toolchain/$active_station_sha" \
         "$fake_home/.cache/pion-station-toolchain/$stale_tc_sha" \
         "$fake_home/.cache/pion-ui-toolchain-mac/$active_app_sha" \
         "$fake_home/.cache/pion-ui-toolchain-mac/recent-tc"
: > "$fake_home/.cache/pion-station-toolchain/$stale_tc_sha.flock"
touch -t 202001010000 \
  "$fake_home/.cache/pion-station-toolchain/$active_station_sha" \
  "$fake_home/.cache/pion-station-toolchain/$stale_tc_sha" \
  "$fake_home/.cache/pion-station-toolchain/$stale_tc_sha.flock" \
  "$fake_home/.cache/pion-ui-toolchain-mac/$active_app_sha"

# 3. Pion git checkouts: lockfile-pinned rev and recently written rev stay even if dir mtime is old; unpinned stale checkout removed (even if read-only).
in_use_lock_rev="cccccccccccccccccccccccccccccccccccccccc"
mkdir -p "$fake_home/.cache/pion/git/checkouts/$active_lock_rev" \
         "$fake_home/.cache/pion/git/checkouts/$stale_lock_rev" \
         "$fake_home/.cache/pion/git/checkouts/$in_use_lock_rev"
: > "$fake_home/.cache/pion/git/checkouts/$stale_lock_rev/file.txt"
: > "$fake_home/.cache/pion/git/checkouts/$in_use_lock_rev/fresh.txt"
touch -t 202001010000 \
  "$fake_home/.cache/pion/git/checkouts/$active_lock_rev" \
  "$fake_home/.cache/pion/git/checkouts/$stale_lock_rev/file.txt" \
  "$fake_home/.cache/pion/git/checkouts/$stale_lock_rev" \
  "$fake_home/.cache/pion/git/checkouts/$in_use_lock_rev"
chmod 444 "$fake_home/.cache/pion/git/checkouts/$stale_lock_rev/file.txt"

# 4. Build cache: stale file (> 3d) removed, fresh file kept.
mkdir -p "$fake_home/Library/Caches/stillfail-build/station-ts"
: > "$fake_home/Library/Caches/stillfail-build/station-ts/old.bin"
: > "$fake_home/Library/Caches/stillfail-build/station-ts/fresh.bin"
touch -t 202001010000 "$fake_home/Library/Caches/stillfail-build/station-ts/old.bin"

# 5. Timed-out /tmp/sft-* (outside $TMPDIR) and $TMPDIR/selfhost-side-*: old (> 4h) removed, fresh kept.
mkdir -p "$fake_systmp/sft-old" "$fake_systmp/sft-fresh" "$fake_tmpdir/selfhost-side-old" "$fake_tmpdir/selfhost-side-fresh"
touch -t 202001010000 "$fake_systmp/sft-old" "$fake_tmpdir/selfhost-side-old"

HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
UPKEEP_TMP_ROOT="$fake_systmp" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
  sh "$upkeep" "$fake_checkout" >/dev/null

fail() { echo "FAIL: $*" >&2; exit 1; }
[ ! -e "$fake_home/.cache/pion/cas/obj/stale.o" ] || fail "stale CAS obj should be removed"
[ -e "$fake_home/.cache/pion/cas/obj/fresh.o" ] || fail "fresh CAS obj should be kept"
[ ! -e "$fake_home/.cache/pion/cas/ssa_tmp" ] || fail "abandoned ssa_tmp should be removed"
[ -e "$fake_home/.cache/pion/cas/ws_stage/active.tmp" ] || fail "active ws_stage should be kept"

[ -d "$fake_home/.cache/pion-station-toolchain/$active_station_sha" ] || fail "pinned station toolchain should be kept"
[ -d "$fake_home/.cache/pion-ui-toolchain-mac/$active_app_sha" ] || fail "pinned app toolchain should be kept"
[ -d "$fake_home/.cache/pion-ui-toolchain-mac/recent-tc" ] || fail "recent unpinned toolchain should be kept"
[ ! -e "$fake_home/.cache/pion-station-toolchain/$stale_tc_sha" ] || fail "stale unpinned toolchain should be removed"
[ -f "$fake_home/.cache/pion-station-toolchain/$stale_tc_sha.flock" ] || fail "toolchain flock file must not be deleted"

[ -d "$fake_home/.cache/pion/git/checkouts/$active_lock_rev" ] || fail "pinned pion.lock checkout should be kept"
[ -d "$fake_home/.cache/pion/git/checkouts/$in_use_lock_rev" ] || fail "checkout with recent file inside should be kept"
[ ! -e "$fake_home/.cache/pion/git/checkouts/$stale_lock_rev" ] || fail "stale unpinned pion git checkout should be removed"

[ ! -e "$fake_home/Library/Caches/stillfail-build/station-ts/old.bin" ] || fail "stale stillfail-build file should be removed"
[ -e "$fake_home/Library/Caches/stillfail-build/station-ts/fresh.bin" ] || fail "fresh stillfail-build file should be kept"

[ ! -e "$fake_systmp/sft-old" ] || fail "old /tmp/sft-* should be removed"
[ -e "$fake_systmp/sft-fresh" ] || fail "fresh /tmp/sft-* should be kept"
[ ! -e "$fake_tmpdir/selfhost-side-old" ] || fail "old selfhost-side-* should be removed"
[ -e "$fake_tmpdir/selfhost-side-fresh" ] || fail "fresh selfhost-side-* should be kept"

echo "setup-mac upkeep test ok"

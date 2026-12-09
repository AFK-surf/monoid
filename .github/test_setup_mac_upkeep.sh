#!/bin/sh
# Deterministic tests for .github/actions/setup-mac/upkeep.sh.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
upkeep="$repo/.github/actions/setup-mac/upkeep.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/test-setup-mac-upkeep.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

fake_home="$tmp/home"
fake_checkout="$tmp/checkout"
fake_tmpdir="$tmp/tmpdir"
fake_systmp_real="$tmp/private-tmp"
fake_systmp_link="$tmp/tmp-link"
fake_simtmp="$tmp/simtmp"
mkdir -p "$fake_home" "$fake_checkout" "$fake_tmpdir" "$fake_systmp_real" "$fake_simtmp"
ln -s "$fake_systmp_real" "$fake_systmp_link"

# 1. Pion cache (~/.cache/pion/{cas,git}): upkeep delegates exclusively to `pionc cache prune`
#    with PION_CACHE_DIR unset (so pionc prunes both cas/ and sibling git/) and never unlinks lock files or objects directly.
mkdir -p "$fake_home/.cache/pion/cas/obj" "$fake_home/.cache/pion/cas/pins" \
         "$fake_home/.cache/pion/cas/ssa_tmp" "$fake_home/.cache/pion/cas/ws_stage" \
         "$fake_home/.cache/pion/git/trash"
: > "$fake_home/.cache/pion/cas/index.tsv.lock"
: > "$fake_home/.cache/pion/cas/obj/pinned.o"
: > "$fake_home/.cache/pion/cas/ssa_tmp/.gc.lock"
: > "$fake_home/.cache/pion/cas/ws_stage/.gc.lock"
: > "$fake_home/.cache/pion/git/trash/.gc.lock"
touch -t 202001010000 \
  "$fake_home/.cache/pion/cas/index.tsv.lock" \
  "$fake_home/.cache/pion/cas/obj/pinned.o" \
  "$fake_home/.cache/pion/cas/ssa_tmp/.gc.lock" \
  "$fake_home/.cache/pion/cas/ws_stage/.gc.lock" \
  "$fake_home/.cache/pion/git/trash/.gc.lock"
prune_log="$tmp/pionc-prune.log"
fake_pionc="$tmp/fake-pionc"
cat > "$fake_pionc" <<EOF
#!/bin/sh
printf '%s|%s|%s|%s\n' "\${PION_CACHE_DIR-<unset>}" "\${PION_CACHE_MAX_MB:-}" "\${PION_GIT_CACHE_MAX_MB:-}" "\$*" >> "$prune_log"
EOF
chmod +x "$fake_pionc"

# 2. Shared versioned toolchains, git checkouts/sparse, and completed Hermes frameworks are untouched by job-start upkeep
#    even when old (and even if TMPDIR is unwritable), preventing cross-runner TOCTOU deletion.
sha_old="3333333333333333333333333333333333333333"
rev_old="cccccccccccccccccccccccccccccccccccccccc"
mkdir -p "$fake_home/.cache/pion-station-toolchain/$sha_old" \
         "$fake_home/.cache/pion/git/checkouts/$rev_old" \
         "$fake_home/.cache/pion/git/sparse/$rev_old" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/A" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ef3456" \
         "$fake_home/Library/Caches/stillfail-build/station-ts/node"
: > "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h"
ln -s A "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
: > "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"
touch -h -t 202001010000 "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
touch -t 202001010000 \
  "$fake_home/.cache/pion-station-toolchain/$sha_old" \
  "$fake_home/.cache/pion/git/checkouts/$rev_old" \
  "$fake_home/.cache/pion/git/sparse/$rev_old" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
  "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"

# 3. Timed-out /tmp/sft-* behind a Darwin-style symlink root (UPKEEP_TMP_ROOT -> private-tmp) and $TMPDIR/selfhost-side-*.
mkdir -p "$fake_systmp_real/sft-old" "$fake_systmp_real/sft-fresh" \
         "$fake_tmpdir/selfhost-side-old" "$fake_tmpdir/selfhost-side-fresh"
touch -t 202001010000 "$fake_systmp_real/sft-old" "$fake_tmpdir/selfhost-side-old"

HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
PION_CACHE_DIR="$tmp/poisoned-pion-cache-dir" \
UPKEEP_TMP_ROOT="$fake_systmp_link" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null

[ -f "$fake_home/.cache/pion/cas/index.tsv.lock" ] || fail "upkeep must never delete Pion CAS index.tsv.lock"
[ -f "$fake_home/.cache/pion/cas/obj/pinned.o" ] || fail "upkeep must never directly delete Pion CAS objects"
[ -f "$fake_home/.cache/pion/cas/ssa_tmp/.gc.lock" ] || fail "upkeep must never delete ssa_tmp/.gc.lock"
[ -f "$fake_home/.cache/pion/cas/ws_stage/.gc.lock" ] || fail "upkeep must never delete ws_stage/.gc.lock"
[ -f "$fake_home/.cache/pion/git/trash/.gc.lock" ] || fail "upkeep must never delete git/trash/.gc.lock"
grep -qxF "<unset>|1536|1024|cache prune" "$prune_log" || fail "upkeep must unset PION_CACHE_DIR and pass PION_CACHE_MAX_MB + PION_GIT_CACHE_MAX_MB to pionc cache prune"

[ -d "$fake_home/.cache/pion-station-toolchain/$sha_old" ] || fail "shared Pion toolchain dir must stay untouched during job-start upkeep"
[ -d "$fake_home/.cache/pion/git/checkouts/$rev_old" ] || fail "shared Pion git checkout dir must stay untouched during job-start upkeep"
[ -d "$fake_home/.cache/pion/git/sparse/$rev_old" ] || fail "shared Pion git sparse dir must stay untouched during job-start upkeep"

# 4. Lockfile-based pionc discovery: picks rev of `name = "net"` from pion/station-host/pion.lock over a newer non-target toolchain.
sha_lock="4444444444444444444444444444444444444444"
sha_newer="5555555555555555555555555555555555555555"
mkdir -p "$fake_checkout/pion/station-host" \
         "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin" \
         "$fake_home/.cache/pion-station-toolchain/$sha_newer/bin"
cat > "$fake_checkout/pion/station-host/pion.lock" <<EOF
[[package]]
name = "net"
rev = "$sha_lock"
EOF
lock_log="$tmp/lock-pionc.log"
wrong_log="$tmp/wrong-pionc.log"
cat > "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin/pionc" <<EOF
#!/bin/sh
printf 'lock:%s|%s|%s|%s\n' "\${PION_CACHE_DIR-<unset>}" "\${PION_CACHE_MAX_MB:-}" "\${PION_GIT_CACHE_MAX_MB:-}" "\$*" >> "$lock_log"
EOF
cat > "$fake_home/.cache/pion-station-toolchain/$sha_newer/bin/pionc" <<EOF
#!/bin/sh
printf 'wrong:%s|%s|%s|%s\n' "\${PION_CACHE_DIR-<unset>}" "\${PION_CACHE_MAX_MB:-}" "\${PION_GIT_CACHE_MAX_MB:-}" "\$*" >> "$wrong_log"
EOF
chmod +x "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin/pionc" \
         "$fake_home/.cache/pion-station-toolchain/$sha_newer/bin/pionc"
touch -t 202001010000 "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin/pionc"
HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
PION_CACHE_DIR="$tmp/poisoned-pion-cache-dir" \
UPKEEP_TMP_ROOT="$fake_systmp_link" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
  sh "$upkeep" "$fake_checkout" >/dev/null
grep -qxF "lock:<unset>|1536|1024|cache prune" "$lock_log" || fail "upkeep must discover pionc from pion/station-host/pion.lock with PION_CACHE_DIR unset"
[ ! -e "$wrong_log" ] || fail "upkeep fell back to newer non-target pionc instead of pion.lock rev"
[ -f "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" ] || fail "completed Hermes framework must remain intact"
[ -f "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin" ] || fail "station-ts build cache must remain intact"
[ ! -e "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" ] || fail "old abandoned hermes-apple mktemp dir should be removed"
[ -d "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ef3456" ] || fail "fresh hermes-apple mktemp dir should be kept"

[ ! -e "$fake_systmp_real/sft-old" ] || fail "old sft-* behind symlinked /tmp root should be removed"
[ -e "$fake_systmp_real/sft-fresh" ] || fail "fresh sft-* should be kept"
[ ! -e "$fake_tmpdir/selfhost-side-old" ] || fail "old selfhost-side-* should be removed"
[ -e "$fake_tmpdir/selfhost-side-fresh" ] || fail "fresh selfhost-side-* should be kept"

# 5. Single-flight lock: active live-PID lock skips cleanly; fresh pid-less lock is NOT stolen;
#    dead-PID stale lock IS reclaimed and executes upkeep.
lock_dir="$fake_home/stillfail-ci/.upkeep.lock"
: > "$prune_log"
mkdir -p "$lock_dir"
printf '%s\n' "$$" > "$lock_dir/pid"
out_live=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_PIONC="$fake_pionc" sh "$upkeep" "$fake_checkout")
echo "$out_live" | grep -q "upkeep: skipped" || fail "live lock must skip upkeep: $out_live"
[ ! -s "$prune_log" ] || fail "live lock must not invoke pionc cache prune"
[ -d "$lock_dir" ] || fail "live lock dir must not be deleted by skipped runner"

# Fresh lock without pid file yet (owner just ran mkdir) must NOT be stolen.
rm -f "$lock_dir/pid"
out_fresh=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_PIONC="$fake_pionc" sh "$upkeep" "$fake_checkout")
echo "$out_fresh" | grep -q "upkeep: skipped" || fail "fresh pid-less lock must not be stolen: $out_fresh"
[ ! -s "$prune_log" ] || fail "fresh pid-less lock must not invoke pionc cache prune"

# Stale lock pointing to a dead PID must be reclaimed and run upkeep cleanly.
sh -c 'exit 0' &
dead_pid=$!
wait "$dead_pid"
printf '%s\n' "$dead_pid" > "$lock_dir/pid"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_PIONC="$fake_pionc" sh "$upkeep" "$fake_checkout" >/dev/null
grep -qxF "<unset>|1536|1024|cache prune" "$prune_log" || fail "dead-PID stale lock must be reclaimed and run upkeep"
[ ! -d "$lock_dir" ] || fail "upkeep must release its lock dir on exit"

# 6. Low-disk diagnostic du breakdown fires once below 25 GiB, skips while .upkeep-diag is < 30m old, and honors UPKEEP_FORCE_DIAG=1.
rm -f "$fake_home/stillfail-ci/.upkeep-diag"
out_diag1=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 sh "$upkeep" "$fake_checkout")
echo "$out_diag1" | grep -q "upkeep low-disk breakdown:" || fail "first low-disk run must emit breakdown"
[ -f "$fake_home/stillfail-ci/.upkeep-diag" ] || fail "low-disk diagnostic run must touch .upkeep-diag stamp"
out_diag2=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 sh "$upkeep" "$fake_checkout")
if echo "$out_diag2" | grep -q "upkeep low-disk breakdown:"; then fail "fresh .upkeep-diag must suppress repeated low-disk du breakdown"; fi
out_diag3=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 UPKEEP_FORCE_DIAG=1 sh "$upkeep" "$fake_checkout")
echo "$out_diag3" | grep -q "upkeep low-disk breakdown:" || fail "UPKEEP_FORCE_DIAG=1 must override .upkeep-diag rate limit"

echo "setup-mac upkeep test ok"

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
UPKEEP_FORCE=1 \
UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null

[ -f "$fake_home/.cache/pion/cas/index.tsv.lock" ] || fail "upkeep must never delete Pion CAS index.tsv.lock"
[ -f "$fake_home/.cache/pion/cas/obj/pinned.o" ] || fail "upkeep must never directly delete Pion CAS objects"
[ -f "$fake_home/.cache/pion/cas/ssa_tmp/.gc.lock" ] || fail "upkeep must never delete ssa_tmp/.gc.lock"
[ -f "$fake_home/.cache/pion/cas/ws_stage/.gc.lock" ] || fail "upkeep must never delete ws_stage/.gc.lock"
[ -f "$fake_home/.cache/pion/git/trash/.gc.lock" ] || fail "upkeep must never delete git/trash/.gc.lock"
grep -qxF "<unset>|1280|512|cache prune" "$prune_log" || fail "upkeep must unset PION_CACHE_DIR and pass PION_CACHE_MAX_MB + PION_GIT_CACHE_MAX_MB to pionc cache prune"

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
UPKEEP_FORCE=1 \
  sh "$upkeep" "$fake_checkout" >/dev/null
grep -qxF "lock:<unset>|1280|512|cache prune" "$lock_log" || fail "upkeep must discover pionc from pion/station-host/pion.lock with PION_CACHE_DIR unset"
[ ! -e "$wrong_log" ] || fail "upkeep fell back to newer non-target pionc instead of pion.lock rev"
[ -f "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" ] || fail "completed Hermes framework must remain intact"
[ -f "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin" ] || fail "station-ts build cache must remain intact"
[ ! -e "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" ] || fail "old abandoned hermes-apple mktemp dir should be removed"
[ -d "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ef3456" ] || fail "fresh hermes-apple mktemp dir should be kept"

[ ! -e "$fake_systmp_real/sft-old" ] || fail "old sft-* behind symlinked /tmp root should be removed"
[ -e "$fake_systmp_real/sft-fresh" ] || fail "fresh sft-* should be kept"
[ ! -e "$fake_tmpdir/selfhost-side-old" ] || fail "old selfhost-side-* should be removed"
[ -e "$fake_tmpdir/selfhost-side-fresh" ] || fail "fresh selfhost-side-* should be kept"

# 5a. Kernel file lock (lockf/flock): a live holder is NEVER stolen even if the lockfile mtime is 20+ minutes old.
lock_file="$fake_home/stillfail-ci/.upkeep.lock"
entered_fifo="$tmp/holder.entered"
release_fifo="$tmp/holder.release"
mkfifo "$entered_fifo" "$release_fifo"
blocking_log="$tmp/blocking-pionc.log"
blocking_pionc="$tmp/blocking-pionc"
cat > "$blocking_pionc" <<EOF
#!/bin/sh
printf 'run\n' >> "$blocking_log"
printf 'entered\n' > "$entered_fifo"
read _ < "$release_fifo"
EOF
chmod +x "$blocking_pionc"
: > "$blocking_log"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$blocking_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null &
holder_pid=$!
read entered_msg < "$entered_fifo"
[ "$entered_msg" = "entered" ] || fail "holder did not enter blocking pionc"
# Backdate the lockfile mtime to 2020 while the holder is still alive: contender must STILL skip.
touch -t 202001010000 "$lock_file"
out_contend=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$blocking_pionc" \
  sh "$upkeep" "$fake_checkout")
echo "$out_contend" | grep -q "upkeep: skipped (already running)" || fail "contender must skip while live holder runs even with old lockfile mtime: $out_contend"
printf 'go\n' > "$release_fifo"
wait "$holder_pid"
[ "$(wc -l < "$blocking_log" | tr -d ' ')" = "1" ] || fail "blocking pionc must run exactly once across live holder + contender"

# 5b. In-lock cadence check: two starters that both saw an expired stamp outside the lock run upkeep at most once.
rm -f "$fake_home/stillfail-ci/.upkeep"
: > "$prune_log"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FREE_KB=10000000 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null
[ "$(wc -l < "$prune_log" | tr -d ' ')" = "1" ] || fail "first starter must run pionc cache prune once"
out_second=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FREE_KB=10000000 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout")
echo "$out_second" | grep -q "upkeep: skipped (ran within 10m)" || fail "second low-disk starter must skip under 10m in-lock cadence: $out_second"
[ "$(wc -l < "$prune_log" | tr -d ' ')" = "1" ] || fail "second starter must not invoke a duplicate pionc cache prune"
out_second_hi=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FREE_KB=40000000 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout")
echo "$out_second_hi" | grep -q "upkeep: skipped (ran within 60m)" || fail "second above-25GiB starter must skip under 60m in-lock cadence: $out_second_hi"

# 6. Low-disk diagnostic du breakdown fires once below 25 GiB, skips while .upkeep-diag is < 30m old, and honors UPKEEP_FORCE_DIAG=1.
rm -f "$fake_home/stillfail-ci/.upkeep-diag"
out_diag1=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 sh "$upkeep" "$fake_checkout")
echo "$out_diag1" | grep -q "upkeep low-disk breakdown:" || fail "first low-disk run must emit breakdown"
[ -f "$fake_home/stillfail-ci/.upkeep-diag" ] || fail "low-disk diagnostic run must touch .upkeep-diag stamp"
out_diag2=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 sh "$upkeep" "$fake_checkout")
if echo "$out_diag2" | grep -q "upkeep low-disk breakdown:"; then fail "fresh .upkeep-diag must suppress repeated low-disk du breakdown"; fi
out_diag3=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 UPKEEP_FORCE_DIAG=1 sh "$upkeep" "$fake_checkout")
echo "$out_diag3" | grep -q "upkeep low-disk breakdown:" || fail "UPKEEP_FORCE_DIAG=1 must override .upkeep-diag rate limit"

# 7. Idle sccache server reload: reloads when live max size mismatches and no cargo/rustc runs; skips when busy or already matching.
mkdir -p "$fake_home/stillfail-ci/sccache"
sc_log="$tmp/sccache.log"
sc_state="$tmp/sccache.max"
fake_sccache="$tmp/fake-sccache"
cat > "$fake_sccache" <<EOF
#!/bin/sh
printf '%s|%s\n' "\${SCCACHE_CACHE_SIZE:-}" "\$*" >> "$sc_log"
case "\$1" in
  --show-stats)
    printf 'Max cache size                  %s\n' "\$(cat "$sc_state")"
    ;;
  --start-server)
    case "\${SCCACHE_CACHE_SIZE:-}" in
      *G) printf '%s GiB\n' "\${SCCACHE_CACHE_SIZE%G}" > "$sc_state" ;;
      *) printf '%s\n' "\${SCCACHE_CACHE_SIZE:-}" > "$sc_state" ;;
    esac
    ;;
esac
EOF
chmod +x "$fake_sccache"

# 7a. Busy cargo/rustc must NEVER stop sccache.
printf '6 GiB\n' > "$sc_state"
: > "$sc_log"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" \
  UPKEEP_SCCACHE="$fake_sccache" UPKEEP_SCCACHE_RUNNING=1 UPKEEP_RUST_BUSY=1 SCCACHE_CACHE_SIZE=4G \
  sh "$upkeep" "$fake_checkout" >/dev/null
[ ! -s "$sc_log" ] || fail "busy rust build must skip sccache reload: $(cat "$sc_log")"

# 7b. Idle sccache at 6 GiB with target 4G must stop & start with SCCACHE_CACHE_SIZE=4G.
printf '6 GiB\n' > "$sc_state"
: > "$sc_log"
out_sc=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" \
  UPKEEP_SCCACHE="$fake_sccache" UPKEEP_SCCACHE_RUNNING=1 UPKEEP_RUST_BUSY=0 SCCACHE_CACHE_SIZE=4G \
  sh "$upkeep" "$fake_checkout")
grep -q -- "|--stop-server$" "$sc_log" || fail "idle mismatched sccache must be stopped: $(cat "$sc_log")"
grep -qxF "4G|--start-server" "$sc_log" || fail "idle mismatched sccache must restart with SCCACHE_CACHE_SIZE=4G: $(cat "$sc_log")"
echo "$out_sc" | grep -q "upkeep: reloaded idle sccache server (target=4G, active=4 GiB)" || fail "missing reload log: $out_sc"

# 7c. Idle sccache already at 4 GiB must NOT restart.
: > "$sc_log"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" \
  UPKEEP_SCCACHE="$fake_sccache" UPKEEP_SCCACHE_RUNNING=1 UPKEEP_RUST_BUSY=0 SCCACHE_CACHE_SIZE=4G \
  sh "$upkeep" "$fake_checkout" >/dev/null
if grep -q -- "--stop-server" "$sc_log"; then fail "already-matching sccache must not restart: $(cat "$sc_log")"; fi

echo "setup-mac upkeep test ok"

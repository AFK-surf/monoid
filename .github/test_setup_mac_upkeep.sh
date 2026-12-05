#!/bin/sh
# Deterministic tests for .github/actions/setup-mac/upkeep.sh.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
upkeep="$repo/.github/actions/setup-mac/upkeep.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/test-setup-mac-upkeep.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

fake_home="$tmp/home"
checkout_a="$fake_home/actions-runner-ember/_work/monoid/monoid"
checkout_b="$fake_home/actions-runner-ember-2/_work/monoid/monoid"
fake_tmpdir="$tmp/tmpdir"
fake_systmp_real="$tmp/private-tmp"
fake_systmp_link="$tmp/tmp-link"
fake_simtmp="$tmp/simtmp"
mkdir -p \
  "$checkout_a/pion/station" "$checkout_a/pion/app/scripts" \
  "$checkout_b/pion/station" "$checkout_b/pion/app/scripts" \
  "$fake_tmpdir" "$fake_systmp_real" "$fake_simtmp"
ln -s "$fake_systmp_real" "$fake_systmp_link"

sha_a="1111111111111111111111111111111111111111"
sha_b="2222222222222222222222222222222222222222"
sha_stale="3333333333333333333333333333333333333333"
rev_a="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
rev_b="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
rev_stale="cccccccccccccccccccccccccccccccccccccccc"
rev_in_use="dddddddddddddddddddddddddddddddddddddddd"

printf '%s\n' "$sha_a" > "$checkout_a/pion/station/TOOLCHAIN"
printf '%s\n' "$sha_b" > "$checkout_b/pion/station/TOOLCHAIN"
printf 'HERMES_RN=0.81.4\n' > "$checkout_a/pion/app/scripts/core.sh"
printf 'HERMES_RN=0.81.2\n' > "$checkout_b/pion/app/scripts/core.sh"
cat > "$checkout_a/pion/station/pion.lock" <<EOF
[[package]]
name = "a"
rev = "$rev_a"
EOF
cat > "$checkout_b/pion/station/pion.lock" <<EOF
[[package]]
name = "b"
rev = "$rev_b"
EOF

# 1. Pion CAS: upkeep delegates exclusively to `pionc cache prune` and never directly unlinks index.tsv.lock or objects.
mkdir -p "$fake_home/.cache/pion/cas/obj" "$fake_home/.cache/pion/cas/pins"
: > "$fake_home/.cache/pion/cas/index.tsv.lock"
: > "$fake_home/.cache/pion/cas/obj/pinned.o"
touch -t 202001010000 "$fake_home/.cache/pion/cas/index.tsv.lock" "$fake_home/.cache/pion/cas/obj/pinned.o"
prune_log="$tmp/pionc-prune.log"
fake_pionc="$tmp/fake-pionc"
cat > "$fake_pionc" <<EOF
#!/bin/sh
printf '%s|%s|%s\n' "\${PION_CACHE_DIR:-}" "\${PION_CACHE_MAX_MB:-}" "\$*" >> "$prune_log"
EOF
chmod +x "$fake_pionc"

# 2. Pion toolchains: pins from BOTH checkout A and sibling checkout B stay even if old; stale unpinned SHA removed;
#    .flock files untouched.
mkdir -p "$fake_home/.cache/pion-station-toolchain/$sha_a" \
         "$fake_home/.cache/pion-station-toolchain/$sha_b" \
         "$fake_home/.cache/pion-station-toolchain/$sha_stale" \
         "$fake_home/.cache/pion-ui-toolchain-mac/recent-tc"
: > "$fake_home/.cache/pion-station-toolchain/$sha_stale.flock"
touch -t 202001010000 \
  "$fake_home/.cache/pion-station-toolchain/$sha_a" \
  "$fake_home/.cache/pion-station-toolchain/$sha_b" \
  "$fake_home/.cache/pion-station-toolchain/$sha_stale" \
  "$fake_home/.cache/pion-station-toolchain/$sha_stale.flock"

# 3. Pion git checkouts: revs from BOTH A and B plus active recently written dirs stay; stale unpinned removed.
mkdir -p "$fake_home/.cache/pion/git/checkouts/$rev_a" \
         "$fake_home/.cache/pion/git/checkouts/$rev_b" \
         "$fake_home/.cache/pion/git/checkouts/$rev_stale" \
         "$fake_home/.cache/pion/git/checkouts/$rev_in_use"
: > "$fake_home/.cache/pion/git/checkouts/$rev_stale/file.txt"
: > "$fake_home/.cache/pion/git/checkouts/$rev_in_use/fresh.txt"
touch -t 202001010000 \
  "$fake_home/.cache/pion/git/checkouts/$rev_a" \
  "$fake_home/.cache/pion/git/checkouts/$rev_b" \
  "$fake_home/.cache/pion/git/checkouts/$rev_stale/file.txt" \
  "$fake_home/.cache/pion/git/checkouts/$rev_stale" \
  "$fake_home/.cache/pion/git/checkouts/$rev_in_use"
chmod 444 "$fake_home/.cache/pion/git/checkouts/$rev_stale/file.txt"

# 4. Apple Hermes caches under ~/Library/Caches/stillfail-build:
#    - active 0.81.4 (A) and 0.81.2 (B) frameworks stay completely intact (including old files and Versions/Current symlinks)
#    - unpinned 0.80.0 framework is removed as a WHOLE directory (leaving nothing behind for core.sh's `[ -d $cache ]`)
#    - abandoned mktemp staging dir is removed; station-ts is untouched.
for ver in 0.81.4 0.81.2 0.80.0; do
  fw="$fake_home/Library/Caches/stillfail-build/hermes-apple-$ver"
  mkdir -p "$fw/destroot/include/hermes" "$fw/destroot/Library/Frameworks/macosx/hermes.framework/Versions/A"
  : > "$fw/destroot/include/hermes/hermes.h"
  ln -s A "$fw/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
  touch -h -t 202001010000 "$fw/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
  touch -t 202001010000 \
    "$fw/destroot/include/hermes/hermes.h" \
    "$fw/destroot/include/hermes" \
    "$fw/destroot/include" \
    "$fw/destroot/Library/Frameworks/macosx/hermes.framework/Versions/A" \
    "$fw/destroot/Library/Frameworks/macosx/hermes.framework/Versions" \
    "$fw/destroot/Library/Frameworks/macosx/hermes.framework" \
    "$fw/destroot/Library/Frameworks/macosx" \
    "$fw/destroot/Library/Frameworks" \
    "$fw/destroot/Library" \
    "$fw/destroot" \
    "$fw"
done
mkdir -p "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
         "$fake_home/Library/Caches/stillfail-build/station-ts/node"
: > "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"
touch -t 202001010000 \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
  "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"

# 5. Timed-out /tmp/sft-* behind a Darwin-style symlink root (UPKEEP_TMP_ROOT -> private-tmp) and $TMPDIR/selfhost-side-*.
mkdir -p "$fake_systmp_real/sft-old" "$fake_systmp_real/sft-fresh" \
         "$fake_tmpdir/selfhost-side-old" "$fake_tmpdir/selfhost-side-fresh"
touch -t 202001010000 "$fake_systmp_real/sft-old" "$fake_tmpdir/selfhost-side-old"

# Pass 1: while pionc is running (UPKEEP_PIONC_BUSY=1), stale toolchains and git checkouts are NOT touched.
HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
UPKEEP_TMP_ROOT="$fake_systmp_link" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
UPKEEP_PIONC="$fake_pionc" \
UPKEEP_PIONC_BUSY=1 \
  sh "$upkeep" "$checkout_a" >/dev/null

[ -d "$fake_home/.cache/pion-station-toolchain/$sha_stale" ] || fail "stale toolchain must not be removed while pionc is busy"
[ -d "$fake_home/.cache/pion/git/checkouts/$rev_stale" ] || fail "stale git checkout must not be removed while pionc is busy"

# Pass 2: with pionc idle (UPKEEP_PIONC_BUSY=0), upkeep prunes unreferenced stale items while keeping sibling B's.
HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
UPKEEP_TMP_ROOT="$fake_systmp_link" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
UPKEEP_PIONC="$fake_pionc" \
UPKEEP_PIONC_BUSY=0 \
  sh "$upkeep" "$checkout_a" >/dev/null

[ -f "$fake_home/.cache/pion/cas/index.tsv.lock" ] || fail "upkeep must never delete Pion CAS index.tsv.lock"
[ -f "$fake_home/.cache/pion/cas/obj/pinned.o" ] || fail "upkeep must never directly delete Pion CAS objects"
grep -qxF "$fake_home/.cache/pion/cas|2048|cache prune" "$prune_log" || fail "upkeep must invoke pionc cache prune with PION_CACHE_DIR and PION_CACHE_MAX_MB"

[ -d "$fake_home/.cache/pion-station-toolchain/$sha_a" ] || fail "checkout A pinned toolchain should be kept"
[ -d "$fake_home/.cache/pion-station-toolchain/$sha_b" ] || fail "sibling checkout B pinned toolchain should be kept"
[ -d "$fake_home/.cache/pion-ui-toolchain-mac/recent-tc" ] || fail "recent unpinned toolchain should be kept"
[ ! -e "$fake_home/.cache/pion-station-toolchain/$sha_stale" ] || fail "stale unpinned toolchain should be removed when pionc is idle"
[ -f "$fake_home/.cache/pion-station-toolchain/$sha_stale.flock" ] || fail "toolchain flock file must not be deleted"

[ -d "$fake_home/.cache/pion/git/checkouts/$rev_a" ] || fail "checkout A pion.lock rev should be kept"
[ -d "$fake_home/.cache/pion/git/checkouts/$rev_b" ] || fail "sibling checkout B pion.lock rev should be kept"
[ -d "$fake_home/.cache/pion/git/checkouts/$rev_in_use" ] || fail "checkout with recent file inside should be kept"
[ ! -e "$fake_home/.cache/pion/git/checkouts/$rev_stale" ] || fail "stale unpinned pion git checkout should be removed when pionc is idle"

[ -f "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" ] || fail "active Hermes 0.81.4 header must remain intact"
[ -f "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.2/destroot/include/hermes/hermes.h" ] || fail "sibling checkout B Hermes 0.81.2 header must remain intact"
[ ! -e "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.80.0" ] || fail "unpinned Hermes 0.80.0 must be removed as a whole directory so reinstall works"
[ ! -e "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" ] || fail "abandoned hermes-apple mktemp dir should be removed"
[ -f "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin" ] || fail "station-ts build cache must not have individual files stripped"

# Simulate core.sh reinstall after whole-dir eviction: `[ -d $cache ]` must be false so `mv $tmp $cache` succeeds.
evicted_cache="$fake_home/Library/Caches/stillfail-build/hermes-apple-0.80.0"
reinstall_tmp="$tmp/hermes-reinstall"
mkdir -p "$reinstall_tmp/destroot/include/hermes"
: > "$reinstall_tmp/destroot/include/hermes/hermes.h"
if [ -d "$evicted_cache" ]; then
  fail "evicted Hermes dir must not exist before reinstall"
fi
mv "$reinstall_tmp" "$evicted_cache"
[ -f "$evicted_cache/destroot/include/hermes/hermes.h" ] || fail "reinstalled Hermes header must exist"

[ ! -e "$fake_systmp_real/sft-old" ] || fail "old sft-* behind symlinked /tmp root should be removed"
[ -e "$fake_systmp_real/sft-fresh" ] || fail "fresh sft-* should be kept"
[ ! -e "$fake_tmpdir/selfhost-side-old" ] || fail "old selfhost-side-* should be removed"
[ -e "$fake_tmpdir/selfhost-side-fresh" ] || fail "fresh selfhost-side-* should be kept"

echo "setup-mac upkeep test ok"

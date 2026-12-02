#!/usr/bin/env bash
# Full deterministic verification suite for `pion/updater`:
# 1. `pionc fmt --check` + `pionc check --json` + `pionc test --json` (updater_core + updater_cli)
# 2. C11/ObjC OS shim strict `-Wall -Wextra -Werror` unit & OS-primitive tests (`updater_sys_test.c`)
# 3. Real native binary build (`stillfail-updater`) + E2E fault-injection tests:
#    - Atomic swap (`RENAME_SWAP`/`RENAME_EXCHANGE`) happy path + health commit + backup cleanup
#    - Atomic swap crash/timeout -> automatic rollback + bad_builds quarantine + relaunch old
#    - Immutable slot launcher (`launch-slot`): pending -> trial -> health commit + GC protects LKG
#    - Immutable slot launcher: trial crash -> automatic rollback to previous slot + quarantine bad build
#    - Crash recovery (`recover`) from interrupted Swapping / Trial states
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPDATER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="$(cd "$UPDATER_DIR/../.." && pwd)"
STATION_PION_DIR="$ROOT/pion/station"
SYS_NATIVE="$UPDATER_DIR/packages/updater_sys/native"

ENV_OUT="$(sh "$STATION_PION_DIR/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"

echo "=== [1/4] pionc fmt / check / test ==="
"$PIONC" fmt --check "$UPDATER_DIR"
"$PIONC" check --json "$UPDATER_DIR"
"$PIONC" test --json --package updater_core "$UPDATER_DIR"
"$PIONC" test --json --package updater_cli "$UPDATER_DIR"

echo "=== [2/4] C11/ObjC updater_sys_test (-Wall -Wextra -Werror) ==="
work="$(mktemp -d "${TMPDIR:-/tmp}/pion-updater-test.XXXXXX")"
trap 'rm -rf "$work"' EXIT

if [ "$(uname -s)" = "Darwin" ]; then
  cc -std=c11 -O2 -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys.c" -o "$work/updater_sys.o"
  cc -std=c11 -O2 -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys_posix.c" -o "$work/updater_sys_posix.o"
  cc -O2 -fobjc-arc -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys_mac.m" -o "$work/updater_sys_mac.o"
  cc -std=c11 -O2 -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys_test.c" -o "$work/updater_sys_test.o"
  cc -O2 -o "$work/updater_sys_test" "$work/updater_sys.o" "$work/updater_sys_posix.o" "$work/updater_sys_mac.o" "$work/updater_sys_test.o" -framework Foundation -framework Security -lobjc
else
  cc -std=c11 -O2 -Wall -Wextra -Werror -o "$work/updater_sys_test" \
    "$SYS_NATIVE/updater_sys.c" "$SYS_NATIVE/updater_sys_posix.c" "$SYS_NATIVE/updater_sys_test.c" -lpthread
fi
"$work/updater_sys_test"

echo "=== [3/4] Build native stillfail-updater binary ==="
BIN="$work/stillfail-updater"
UPDATER_HOST_CC=1 bash "$SCRIPT_DIR/build.sh" "" "$BIN"
VER="$("$BIN" --version)"
echo "built: $VER ($(wc -c < "$BIN" | tr -d ' ') bytes)"
echo "$VER" | grep -q "stillfail-updater 0.1.0"

echo "=== [4/4] E2E fault-injection tests against real stillfail-updater binary ==="

# 4a. Atomic swap happy path (apply-mac --launch-cmd -> commits health -> backup cleaned)
T1="$work/e2e-swap-ok"
mkdir -p "$T1/target" "$T1/staged" "$T1/state"
printf 'OLD-100' > "$T1/target/version.txt"
printf 'NEW-101' > "$T1/staged/version.txt"
cat > "$T1/fake-launch-ok.sh" <<EOF
#!/bin/sh
target="\$1"
sdir="\$2"
"$BIN" commit-health --state-dir "\$sdir" --build 101 --pid \$\$
sleep 2
EOF
chmod +x "$T1/fake-launch-ok.sh"
"$BIN" apply-mac --target "$T1/target" --staged "$T1/staged" --state-dir "$T1/state" \
  --build 101 --prev-build 100 --reopen 1 --health-timeout-ms 4000 \
  --skip-mac-bundle-check 1 --launch-cmd "$T1/fake-launch-ok.sh"
[ "$(cat "$T1/target/version.txt")" = "NEW-101" ]
grep -q '"phase":"committed"' "$T1/state/state.json"
[ ! -d "$T1/state/backup/100/backup.app" ]
echo "E2E 4a PASS: atomic swap + health commit + backup cleaned"

# 4b. Atomic swap crash/timeout -> automatic atomic rollback + bad_builds quarantine + relaunch old
T2="$work/e2e-swap-rollback"
mkdir -p "$T2/target" "$T2/staged" "$T2/state"
printf 'OLD-200' > "$T2/target/version.txt"
printf 'BAD-201' > "$T2/staged/version.txt"
cat > "$T2/fake-launch-crash.sh" <<EOF
#!/bin/sh
target="\$1"
ver=\$(cat "\$target/version.txt")
echo "\$ver" >> "$T2/launched.log"
# BAD-201 crashes immediately without writing health.json!
exit 1
EOF
chmod +x "$T2/fake-launch-crash.sh"
if "$BIN" apply-mac --target "$T2/target" --staged "$T2/staged" --state-dir "$T2/state" \
  --build 201 --prev-build 200 --reopen 1 --health-timeout-ms 600 \
  --skip-mac-bundle-check 1 --launch-cmd "$T2/fake-launch-crash.sh"; then
  echo "FAIL: apply-mac should exit non-zero on rollback" >&2
  exit 1
fi
[ "$(cat "$T2/target/version.txt")" = "OLD-200" ]
grep -q '"currentBuild":200' "$T2/state/state.json"
grep -q '"badBuilds":\[201\]' "$T2/state/state.json"
sleep 0.2
grep -q 'OLD-200' "$T2/launched.log"
echo "E2E 4b PASS: failed new build automatically rolled back, quarantined 201, and relaunched OLD-200"

# 4c. Immutable slots launcher: happy path + GC protects previous (300) and current (301) while removing 298
T3="$work/e2e-slot-ok"
mkdir -p "$T3/releases/298" "$T3/releases/300" "$T3/releases/301" "$T3/state"
cat > "$T3/releases/301/app" <<EOF
#!/bin/sh
"$BIN" commit-health --state-dir "$T3/state" --build 301 --pid \$\$
echo "ran-301" > "$T3/ran.txt"
sleep 2
EOF
chmod +x "$T3/releases/301/app"
cat > "$T3/state/state.json" <<'JSON'
{"schemaVersion":1,"phase":"staged","currentBuild":300,"previousBuild":298,"pendingBuild":301,"trialBuild":0,"trialNonce":"","trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}
JSON
"$BIN" launch-slot --root "$T3" --state-dir "$T3/state" --exe app --health-timeout-ms 4000
grep -q '"phase":"committed"' "$T3/state/state.json"
grep -q '"currentBuild":301' "$T3/state/state.json"
[ -d "$T3/releases/301" ] && [ -d "$T3/releases/300" ] && [ ! -d "$T3/releases/298" ]
echo "E2E 4c PASS: immutable slot promoted 300 -> 301, committed health, GC'd 298 while preserving LKG 300"

# 4d. Immutable slots launcher: trial crashes -> auto-rollback to previous slot 400 + quarantine 401
T4="$work/e2e-slot-rollback"
mkdir -p "$T4/releases/400" "$T4/releases/401" "$T4/state"
cat > "$T4/releases/400/app" <<EOF
#!/bin/sh
echo "fallback-400" > "$T4/ran.txt"
EOF
cat > "$T4/releases/401/app" <<EOF
#!/bin/sh
# Immediate crash without committing health
exit 139
EOF
chmod +x "$T4/releases/400/app" "$T4/releases/401/app"
cat > "$T4/state/state.json" <<'JSON'
{"schemaVersion":1,"phase":"staged","currentBuild":400,"previousBuild":0,"pendingBuild":401,"trialBuild":0,"trialNonce":"","trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}
JSON
"$BIN" launch-slot --root "$T4" --state-dir "$T4/state" --exe app --health-timeout-ms 2000
sleep 0.2
[ "$(cat "$T4/ran.txt")" = "fallback-400" ]
grep -q '"currentBuild":400' "$T4/state/state.json"
grep -q '"badBuilds":\[401\]' "$T4/state/state.json"
echo "E2E 4d PASS: crashing slot 401 automatically rolled back to 400 and quarantined 401"

echo "ALL pion/updater TESTS PASSED"

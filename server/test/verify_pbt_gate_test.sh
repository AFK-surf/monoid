#!/usr/bin/env bash
set -euo pipefail

# Deterministic self-test for server/scripts/verify_node_test_output.sh.
# Covers false-green `tests 0`, failures, skips, cancelled/todo, mismatched pass,
# missing/2-engine/failed PBT lines, duplicate/missing summary lines, empty input,
# realistic full pass, and contrasts with the retired `! grep` false green bug.

SERVER_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERIFIER="$SERVER_DIR/scripts/verify_node_test_output.sh"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

PBT_PASS_LINE='✔ 6-seed 3-engine parity: TS Directory, Miniflare HTTP, and Gleam+PG17 (4120.55ms)'
PBT_FAIL_LINE='✖ 6-seed 3-engine parity: TS Directory, Miniflare HTTP, and Gleam+PG17 (120.12ms)'
PBT_2ENG_LINE='✔ 6-seed 2-engine parity: TS Directory and Miniflare HTTP (Gleam+PG17 not configured) (900.1ms)'

PASS_COUNT=0

expect_fail() {
  local name="$1"
  local file="$2"
  if bash "$VERIFIER" "$file" >"$TMP_DIR/${name}.out" 2>"$TMP_DIR/${name}.err"; then
    echo "verify_pbt_gate_test: FAIL [$name]: expected non-zero exit, got 0" >&2
    cat "$TMP_DIR/${name}.out" >&2
    exit 1
  fi
  PASS_COUNT=$((PASS_COUNT + 1))
}

expect_pass() {
  local name="$1"
  local file="$2"
  if ! bash "$VERIFIER" "$file" >"$TMP_DIR/${name}.out" 2>"$TMP_DIR/${name}.err"; then
    echo "verify_pbt_gate_test: FAIL [$name]: expected exit 0, got non-zero" >&2
    cat "$TMP_DIR/${name}.err" >&2
    exit 1
  fi
  PASS_COUNT=$((PASS_COUNT + 1))
}

# 1. Zero tests (with and without PBT pass line)
cat >"$TMP_DIR/tests_0.txt" <<'EOF'
ℹ tests 0
ℹ suites 0
ℹ pass 0
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1.23
EOF
expect_fail "tests_0" "$TMP_DIR/tests_0.txt"

# Demonstrate retired `! grep -q 'tests 0'` followed by step_done under `set -euo pipefail`
# does NOT abort and exits 0 (false green).
if ! bash -euo pipefail -c '
  f="$1"
  grep -q "fail 0" "$f"
  grep -q "skipped 0" "$f"
  ! grep -q "tests 0" "$f"
  : # represents step_done in server/check.sh
' _ "$TMP_DIR/tests_0.txt"; then
  echo "verify_pbt_gate_test: FAIL: expected legacy ! grep + trailing command to demonstrate false green" >&2
  exit 1
fi
echo "    LEGACY_BANG_GREP_FALSE_GREEN_CONFIRMED (exited 0 on tests 0)"
PASS_COUNT=$((PASS_COUNT + 1))

cat >"$TMP_DIR/tests_0_with_pbt.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 0
ℹ pass 0
ℹ fail 0
ℹ skipped 0
EOF
expect_fail "tests_0_with_pbt" "$TMP_DIR/tests_0_with_pbt.txt"

# 2. fail 1
cat >"$TMP_DIR/fail_1.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 16
ℹ pass 15
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
EOF
expect_fail "fail_1" "$TMP_DIR/fail_1.txt"

# 3. skipped 1
cat >"$TMP_DIR/skipped_1.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 16
ℹ pass 15
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
EOF
expect_fail "skipped_1" "$TMP_DIR/skipped_1.txt"

# 4. cancelled 1 and todo 1
cat >"$TMP_DIR/cancelled_1.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 16
ℹ pass 16
ℹ fail 0
ℹ cancelled 1
ℹ skipped 0
ℹ todo 0
EOF
expect_fail "cancelled_1" "$TMP_DIR/cancelled_1.txt"

cat >"$TMP_DIR/todo_1.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 16
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 1
EOF
expect_fail "todo_1" "$TMP_DIR/todo_1.txt"

# 5. pass != tests
cat >"$TMP_DIR/pass_mismatch.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 16
ℹ pass 15
ℹ fail 0
ℹ skipped 0
EOF
expect_fail "pass_mismatch" "$TMP_DIR/pass_mismatch.txt"

# 6. Missing PBT pass line
cat >"$TMP_DIR/missing_pbt.txt" <<'EOF'
✔ shrinking keeps just the two ordered commands needed for a failure (12.3ms)
ℹ tests 16
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
EOF
expect_fail "missing_pbt" "$TMP_DIR/missing_pbt.txt"

# 7. 2-engine fallback only
cat >"$TMP_DIR/two_engine_only.txt" <<EOF
$PBT_2ENG_LINE
ℹ tests 16
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
EOF
expect_fail "two_engine_only" "$TMP_DIR/two_engine_only.txt"

# 8. Failed 3-engine line
cat >"$TMP_DIR/pbt_failed.txt" <<EOF
$PBT_FAIL_LINE
ℹ tests 16
ℹ pass 16
ℹ fail 0
ℹ skipped 0
EOF
expect_fail "pbt_failed" "$TMP_DIR/pbt_failed.txt"

# 9. Empty input
: >"$TMP_DIR/empty.txt"
expect_fail "empty" "$TMP_DIR/empty.txt"

# 10. Duplicate summary lines
cat >"$TMP_DIR/dup_tests.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 16
ℹ tests 16
ℹ pass 16
ℹ fail 0
ℹ skipped 0
EOF
expect_fail "dup_tests" "$TMP_DIR/dup_tests.txt"

# 11. Missing skipped summary line
cat >"$TMP_DIR/missing_skipped.txt" <<EOF
$PBT_PASS_LINE
ℹ tests 16
ℹ pass 16
ℹ fail 0
EOF
expect_fail "missing_skipped" "$TMP_DIR/missing_skipped.txt"

# 12. Realistic full-pass output (exit 0)
cat >"$TMP_DIR/full_pass.txt" <<EOF
✔ shrinking keeps just the two ordered commands needed for a failure (14.21ms)
✔ RBAC follows parents, retains an owner and bounds every delegation (521.40ms)
$PBT_PASS_LINE
ℹ tests 16
ℹ suites 0
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 7890.12
EOF
expect_pass "full_pass" "$TMP_DIR/full_pass.txt"

echo "VERIFY_PBT_GATE_TEST_OK checks=$PASS_COUNT"

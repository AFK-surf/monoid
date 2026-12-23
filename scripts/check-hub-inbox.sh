#!/usr/bin/env bash
# Verification entrypoint for durable Hub mailbox, ordered cumulative ACK,
# SQLite same-transaction deduplication, and typed `too_large` error codes (Contract C).
# Always runs in non-release mode so `debug_assert` checks remain active.
#
# Usage:
#   bash scripts/check-hub-inbox.sh quick   # station_store + station_mesh + hub-filtered host_mesh
#   bash scripts/check-hub-inbox.sh full    # station_store + station_mesh + full host_mesh (incl. Hub -> Plane -> SQLite)
set -euo pipefail

MODE="${1:-full}"
case "$MODE" in
  quick|full) ;;
  *)
    echo "usage: $0 [quick|full]" >&2
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PIONC="$(bash pion/station/scripts/ensure-pionc.sh --print-path)"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  PLATFORM="linux-x64" ;;
  Linux-aarch64) PLATFORM="linux-arm64" ;;
  Darwin-arm64)  PLATFORM="darwin-arm64" ;;
  Darwin-x86_64) PLATFORM="darwin-x64" ;;
  *)
    echo "unsupported host platform: $(uname -s)-$(uname -m)" >&2
    exit 2
    ;;
esac

LIBRARY_PATH="$(node scripts/native.ts path shell-station "$PLATFORM")"
export LIBRARY_PATH

TOTAL_PASS=0
TOTAL_FAIL=0
TOTAL_SKIP=0
TOTAL_MS=0

now_ms() {
  node -e 'process.stdout.write(String(Date.now()))'
}

run_pkg() {
  local label="$1"
  shift
  local start_ms end_ms elapsed_ms out status summary pass fail skip
  start_ms="$(now_ms)"
  set +e
  out="$("$PIONC" test "$@" 2>&1)"
  status=$?
  set -e
  end_ms="$(now_ms)"
  elapsed_ms=$((end_ms - start_ms))
  TOTAL_MS=$((TOTAL_MS + elapsed_ms))

  summary="$(printf '%s\n' "$out" | grep -E 'test result:' | tail -n 1 || true)"
  if [ "$status" -ne 0 ] || [ -z "$summary" ]; then
    echo "[FAIL] $label (${elapsed_ms} ms, exit=$status)"
    printf '%s\n' "$out" | tail -n 60
    exit 1
  fi

  pass="$(printf '%s\n' "$summary" | sed -nE 's/.* ([0-9]+) passed.*/\1/p')"
  fail="$(printf '%s\n' "$summary" | sed -nE 's/.* ([0-9]+) failed.*/\1/p')"
  skip="$(printf '%s\n' "$summary" | sed -nE 's/.* ([0-9]+) (ignored|skipped).*/\1/p')"
  pass="${pass:-0}"
  fail="${fail:-0}"
  skip="${skip:-0}"

  if [ "$fail" -ne 0 ] || [ "$skip" -ne 0 ] || [ "$pass" -le 0 ]; then
    echo "[FAIL] $label: pass=$pass fail=$fail skip=$skip (${elapsed_ms} ms)"
    printf '%s\n' "$out" | tail -n 40
    exit 1
  fi

  TOTAL_PASS=$((TOTAL_PASS + pass))
  TOTAL_FAIL=$((TOTAL_FAIL + fail))
  TOTAL_SKIP=$((TOTAL_SKIP + skip))
  echo "[PASS] $label: pass=$pass fail=$fail skip=$skip (${elapsed_ms} ms)"
}

echo "=== check-hub-inbox ($MODE, non-release) ==="
echo "pionc: $PIONC"

run_pkg "station_store" --package station_store pion/station-main
run_pkg "station_mesh" --package station_mesh pion/station-main

if [ "$MODE" = "quick" ]; then
  run_pkg "host_mesh(hub)" --package host_mesh --filter hub pion/station-host
else
  run_pkg "host_mesh(full)" --package host_mesh pion/station-host
fi

echo "=== TOTAL ($MODE): pass=$TOTAL_PASS fail=$TOTAL_FAIL skip=$TOTAL_SKIP (${TOTAL_MS} ms) ==="

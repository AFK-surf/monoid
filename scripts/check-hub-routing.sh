#!/usr/bin/env bash
# Verification gate for W4: Pion Client-Core peer TrustMode / Transport ports,
# SSOT Hub routing table, full-duplex Hub streams (`duplex_k` / `screen_k`),
# EnterpriseHubOnly / PersonalLocked / cross-workspace isolation, Contract C,
# and `org_exp` proactive token refresh.
#
# Usage:
#   bash scripts/check-hub-routing.sh quick   # structure + HubWrappedStation + PII + parity + W4 tests
#   bash scripts/check-hub-routing.sh full    # quick + full sync, core_runtime, and sffullstack suites
set -euo pipefail

MODE="${1:-full}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PIONC="$(PION_TOOLCHAIN_FILE=pion/app/TOOLCHAIN sh pion/station/scripts/ensure-pionc.sh --print-path)"
echo "[check-hub-routing] mode=$MODE pionc=$PIONC"

# 1. Verify HubWrappedStation decorator is deleted from pion/client-core and pion/fullstack
if git grep -n "HubWrappedStation" -- pion/client-core/ pion/fullstack/; then
  echo "[check-hub-routing] FAIL: HubWrappedStation still referenced in pion/client-core/ or pion/fullstack/" >&2
  exit 1
fi
echo "[check-hub-routing] ok: zero HubWrappedStation references in pion/client-core/ and pion/fullstack/"

# 2. Verify no real employee emails in W4 owned paths
if git grep -n "@cue\.surf" -- \
  pion/client-core/packages/sync/src/hub_routing.pion \
  pion/client-core/packages/sync/src/hub_config.pion \
  pion/client-core/packages/sync/src/hub_duplex.pion \
  pion/client-core/packages/sync/src/hub_station_port.pion \
  pion/client-core/packages/sync/src/hub_token_refresh.pion \
  pion/client-core/packages/sync/src/hub_routing_w4_test.pion \
  pion/client-core/packages/sync/src/hub_routing_w4_r1_test.pion \
  pion/client-core/packages/sync/src/cc_autodial.pion \
  pion/client-core/packages/core_runtime/src/hub_transport.pion \
  pion/client-core/packages/core_runtime/src/hub_cross_workspace_w4_test.pion \
  scripts/check-hub-routing.sh; then
  echo "[check-hub-routing] FAIL: forbidden email domain found in W4 files" >&2
  exit 1
fi
echo "[check-hub-routing] ok: zero forbidden email domains in W4 files"

# 3. Verify machine parity between shared/hub-stream-routes.ts and Pion SSOT HUB_ROUTE_RULES
#    (explicitly documenting the baseline `/adb` difference: Pion marks `/adb` IrohOnly; legacy TS omits it).
node -e '
const fs = require("fs");
const ts = fs.readFileSync("shared/hub-stream-routes.ts", "utf8");
const pion = fs.readFileSync("pion/client-core/packages/sync/src/hub_routing.pion", "utf8");

// Extract DEVICE_PROVED_WRITES from TS
const dpMatch = ts.match(/DEVICE_PROVED_WRITES\s*=\s*new Set\(\[([^\]]+)\]\)/);
if (!dpMatch) throw new Error("missing DEVICE_PROVED_WRITES in shared/hub-stream-routes.ts");
const tsWrites = [...dpMatch[1].matchAll(/"([^"]+)"/g)].map(m => m[1]).sort();

// Extract exact/prefix IrohOnly checks from TS
const tsExact = [...ts.matchAll(/route\s*===\s*"([^"]+)"/g)].map(m => m[1]);
const tsPrefix = [...ts.matchAll(/route\.startsWith\("([^"]+)"\)/g)].map(m => m[1]);

// Extract HUB_ROUTE_RULES from Pion
const pExactIroh = [...pion.matchAll(/Exact\("([^"]+)"\),\s*class:\s*HubRouteClass::IrohOnly\b/g)].map(m => m[1]);
const pPrefixIroh = [...pion.matchAll(/Prefix\("([^"]+)"\),\s*class:\s*HubRouteClass::IrohOnly\b/g)].map(m => m[1]);
const pExactWrite = [...pion.matchAll(/Exact\("([^"]+)"\),\s*class:\s*HubRouteClass::IrohOnlyWrite\b/g)].map(m => m[1]).sort();

const documentedPionOnly = new Set(["/adb"]);
const missingExact = tsExact.filter(r => !pExactIroh.includes(r));
const extraExact = pExactIroh.filter(r => !tsExact.includes(r) && !documentedPionOnly.has(r));
const missingPrefix = tsPrefix.filter(r => !pPrefixIroh.includes(r));
const extraPrefix = pPrefixIroh.filter(r => !tsPrefix.includes(r));
const writeDiff = JSON.stringify(tsWrites) !== JSON.stringify(pExactWrite);

if (missingExact.length || extraExact.length || missingPrefix.length || extraPrefix.length || writeDiff) {
  console.error("PARITY MISMATCH:", { missingExact, extraExact, missingPrefix, extraPrefix, tsWrites, pExactWrite });
  process.exit(1);
}
console.log("[check-hub-routing] ok: route SSOT matches shared/hub-stream-routes.ts (documented Pion-only baseline diff: /adb)");
'

# 4. Structural checks (line limits, RC cycles, debug_assert bans)
node pion/client-core/scripts/check-structure.mjs

run_suite() {
  local label="$1"
  shift
  local start_s end_s elapsed log summary passed failed skipped
  log="$(mktemp "${TMPDIR:-/tmp}/check-hub-routing.XXXXXX")"
  start_s="$(date +%s)"
  if ! "$@" >"$log" 2>&1; then
    cat "$log"
    rm -f "$log"
    echo "[check-hub-routing] FAIL: $label" >&2
    exit 1
  fi
  end_s="$(date +%s)"
  elapsed="$((end_s - start_s))"
  summary="$(grep -E '^test result:' "$log" | tail -n 1 || true)"
  echo "[check-hub-routing] $label (${elapsed}s): $summary"
  if [ -z "$summary" ]; then
    cat "$log"
    rm -f "$log"
    echo "[check-hub-routing] FAIL: missing test result summary for $label" >&2
    exit 1
  fi
  passed="$(printf '%s\n' "$summary" | sed -n 's/.* \([0-9][0-9]*\) passed.*/\1/p')"
  failed="$(printf '%s\n' "$summary" | sed -n 's/.* \([0-9][0-9]*\) failed.*/\1/p')"
  skipped="$(printf '%s\n' "$summary" | sed -n 's/.* \([0-9][0-9]*\) skipped.*/\1/p')"
  passed="${passed:-0}"
  failed="${failed:-0}"
  skipped="${skipped:-0}"
  if [ "$passed" -eq 0 ] || [ "$failed" -ne 0 ] || [ "$skipped" -ne 0 ]; then
    cat "$log"
    rm -f "$log"
    echo "[check-hub-routing] FAIL: $label invalid counts (passed=$passed failed=$failed skipped=$skipped)" >&2
    exit 1
  fi
  rm -f "$log"
}

case "$MODE" in
  quick)
    run_suite "sync (w4 filter)" "$PIONC" test --package sync --filter "w4 " pion/client-core
    ;;
  full)
    run_suite "sync (w4 filter)" "$PIONC" test --package sync --filter "w4 " pion/client-core
    run_suite "sync (all)" "$PIONC" test --package sync pion/client-core
    run_suite "core_runtime (all)" "$PIONC" test pion/client-core/packages/core_runtime
    run_suite "sffullstack (all)" "$PIONC" test --package sffullstack pion/fullstack
    ;;
  *)
    echo "usage: bash scripts/check-hub-routing.sh [quick|full]" >&2
    exit 2
    ;;
esac

echo "[check-hub-routing] ALL GREEN ($MODE)"

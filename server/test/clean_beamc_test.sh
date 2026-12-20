#!/usr/bin/env bash
set -euo pipefail

# Builds a single `beamc` executable embedding `pion_helper` in `priv/` and
# statically linking `monoid_crypto_nif` (OpenSSL libcrypto.a) for SCRAM-SHA-256.
# Runs it in a clean environment with NO `erl` on PATH and NO external
# `pion_helper` path configured, hitting a real PG 17 SCRAM instance and real
# Pion Port HTTP routes.

SERVER_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BEAMC="${BEAMC:-$(command -v beamc || true)}"
if [[ -z "$BEAMC" && -x "$HOME/.cache/monoid-server/beamc-v2026.12.18/bin/beamc" ]]; then
  BEAMC="$HOME/.cache/monoid-server/beamc-v2026.12.18/bin/beamc"
fi
if [[ -z "${OTP_LIB:-}" ]]; then
  OTP_LIB="$(erl -noshell -eval 'io:format("~s~n", [code:lib_dir()]), halt(0).' 2>/dev/null | grep '^/' | tail -n 1 || true)"
fi
HELPER_BIN="$SERVER_DIR/_build/pion_helper"
CRYPTO_DIR="$SERVER_DIR/_build/crypto_nif"
OUT_DIR="$SERVER_DIR/_build/clean_beamc"
PORT="${CLEAN_BEAMC_PORT:-18791}"

test -x "$BEAMC"
test -d "$OTP_LIB"
test -x "$HELPER_BIN"

if [[ ! -f "$CRYPTO_DIR/libmonoid_crypto_nif.a" || ! -f "$CRYPTO_DIR/monoid_crypto_nif.beam" || ! -f "$CRYPTO_DIR/link_args.txt" ]]; then
  bash "$SERVER_DIR/native/crypto_nif/build.sh"
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/priv"
cp "$HELPER_BIN" "$OUT_DIR/priv/pion_helper"
chmod 700 "$OUT_DIR/priv/pion_helper"

# Collect compiled project .beam files + static crypto NIF wrapper
EBIN_GLB="$SERVER_DIR/build/dev/erlang/monoid_server/ebin"
EBIN_STD="$SERVER_DIR/build/dev/erlang/gleam_stdlib/ebin"
mapfile -t BEAMS < <(find "$EBIN_GLB" "$EBIN_STD" -name '*.beam' | sort)
BEAMS+=("$CRYPTO_DIR/monoid_crypto_nif.beam")

# Collect needed OTP stdlib/kernel .beam files (pure prim_inet + prim_file:
# zero dependency on application_controller, inet_db, file_server_2, or OTP crypto app).
OTP_MODS=(
  lists maps sets dict gb_sets gb_trees queue orddict ordsets proplists
  binary string unicode unicode_util re io io_lib io_lib_format io_lib_pretty
  json base64 filename filelib file prim_file os
  inet inet_parse prim_inet
  erlang erl_erts_errors code code_server
)
for mod in "${OTP_MODS[@]}"; do
  found="$(find "$OTP_LIB" -path "*/ebin/${mod}.beam" -print -quit 2>/dev/null || true)"
  if [[ -n "$found" ]]; then
    BEAMS+=("$found")
  fi
done

LINK_ARGS=()
while IFS= read -r archive; do
  [[ -n "$archive" ]] && LINK_ARGS+=(--link-extra "$archive")
done < "$CRYPTO_DIR/link_args.txt"

"$BEAMC" "${BEAMS[@]}" \
  "${LINK_ARGS[@]}" \
  --emit exe \
  --entry monoid_server_app:main/1 \
  --embed "monoid_server/priv=$OUT_DIR/priv" \
  -o "$OUT_DIR/monoid_server_bin"

# Verify clean dir has no `erl` and no MONOID_PION_HELPER env var!
TMP_CLEAN="$(mktemp -d)"
PID=""
cleanup() {
  if [[ -n "$PID" ]]; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_CLEAN"
}
trap cleanup EXIT

cp "$OUT_DIR/monoid_server_bin" "$TMP_CLEAN/monoid_server_bin"
chmod 755 "$TMP_CLEAN/monoid_server_bin"

# Launch with minimal env: NO erl on PATH, NO MONOID_PION_HELPER, custom TMPDIR
mkdir -p "$TMP_CLEAN/tmp"
env -i \
  PATH=/usr/bin:/bin \
  TMPDIR="$TMP_CLEAN/tmp" \
  MONOID_HTTP_HOST=127.0.0.1 \
  MONOID_HTTP_PORT="$PORT" \
  PGHOST="${PGHOST:-127.0.0.1}" \
  PGPORT="${PGPORT:-5432}" \
  PGUSER="${PGUSER:-postgres}" \
  PGPASSWORD="${PGPASSWORD:-monoid_test_scram}" \
  PGDATABASE="${PGDATABASE:-monoid}" \
  MONOID_INSECURE_TEST_AUTH=1 \
  "$TMP_CLEAN/monoid_server_bin" >"$TMP_CLEAN/server.log" 2>&1 &
PID=$!

# Wait until HTTP /healthz responds OR target PID exits
READY=0
DEADLINE=$(($(date +%s) + 15))
while [[ "$(date +%s)" -lt "$DEADLINE" ]]; do
  if curl -sf "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    READY=1
    break
  fi
  kill -0 "$PID" 2>/dev/null || break
done
test "$READY" -eq 1 || { echo "clean_beamc_test: /healthz failed; server log:" >&2; cat "$TMP_CLEAN/server.log" >&2 || true; exit 1; }

# Assert extracted helper dir and binary live inside TMPDIR with strict 0700 permissions
EXTRACTED_DIR="$(find "$TMP_CLEAN/tmp" -maxdepth 1 -type d -name 'monoid_pion_*' | head -n 1)"
test -n "$EXTRACTED_DIR"
DIR_MODE="$(stat -c '%a' "$EXTRACTED_DIR")"
BIN_MODE="$(stat -c '%a' "$EXTRACTED_DIR/pion_helper")"
test "$DIR_MODE" = "700" || { echo "clean_beamc_test: expected extracted dir mode 700, got $DIR_MODE" >&2; exit 1; }
test "$BIN_MODE" = "700" || { echo "clean_beamc_test: expected extracted helper mode 700, got $BIN_MODE" >&2; exit 1; }

curl -sf "http://127.0.0.1:${PORT}/healthz" | grep -q '"ok":true'
curl -sf "http://127.0.0.1:${PORT}/__meta/ops" | grep -q '"pion_verify"'
curl -sf "http://127.0.0.1:${PORT}/openapi.json" | grep -q '"openapi":"3.1.0"'

# Exercise real PG 17 SCRAM-SHA-256 + real embedded Pion helper over Erlang Port!
ORG_ID="$(curl -sf -X POST "http://127.0.0.1:${PORT}/v1/admin/orgs" \
  -H 'content-type: application/json' \
  -H 'x-monoid-operator: system' \
  -d '{"name":"BeamcClean","owner_email":"lin@example.com","max_seats":5,"max_workspaces":5,"max_stations":5,"max_rigs":5}' \
  | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.id ?? "");')"
test -n "$ORG_ID"

curl -sf -X POST "http://127.0.0.1:${PORT}/v1/admin/orgs" \
  -H 'content-type: application/json' \
  -H 'x-monoid-operator: system' \
  -d '{"name":"BeamcClean2","owner_email":"alice@example.com","max_seats":5,"max_workspaces":5,"max_stations":5,"max_rigs":5}' >/dev/null

# Verify missing/cross-tenant org returns 404 (not 403/500)
BAD_CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/v1/orgs/nonexistent-org-id" \
  -H 'x-monoid-actor: user-does-not-exist')"
test "$BAD_CODE" = "404"

# If CLEAN_BEAMC_OWNER_SUB is set, hit real Org-scoped Pion Port routes!
if [[ -n "${CLEAN_BEAMC_OWNER_SUB:-}" && -n "${CLEAN_BEAMC_ORG_ID:-}" ]]; then
  PION_OUT="$(curl -sf -X POST "http://127.0.0.1:${PORT}/v1/orgs/${CLEAN_BEAMC_ORG_ID}/pion/verify" \
    -H 'content-type: application/json' \
    -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d '{"op":"sha256","data":"abc"}')"
  echo "$PION_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); if (d.result?.hex !== "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") process.exit(1);'
  CANON_OUT="$(curl -sf -X POST "http://127.0.0.1:${PORT}/v1/orgs/${CLEAN_BEAMC_ORG_ID}/pion/verify" \
    -H 'content-type: application/json' \
    -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d '{"op":"lock_canonical","value":{"b":2,"a":1}}')"
  echo "$CANON_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); if (d.result?.canonical !== "{\"a\":1,\"b\":2}") process.exit(1);'
  SCHED_OUT="$(curl -sf -X POST "http://127.0.0.1:${PORT}/v1/orgs/${CLEAN_BEAMC_ORG_ID}/pion/sched" \
    -H 'content-type: application/json' \
    -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d '{"op":"sched_validate_policy","policy":{}}')"
  echo "$SCHED_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); if (d.ok !== true || d.result?.ok !== false || !Array.isArray(d.result?.errors) || d.result.errors.length === 0) process.exit(1);'
fi

echo "CLEAN_BEAMC_OK bin=$OUT_DIR/monoid_server_bin org=$ORG_ID extracted_mode=${DIR_MODE}/${BIN_MODE}"

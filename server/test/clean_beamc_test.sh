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
curl -sf "http://127.0.0.1:${PORT}/openapi.json" >"$TMP_CLEAN/openapi.json"
node -e '
  const doc = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (doc.openapi !== "3.1.0") throw new Error("unexpected openapi version");
  const hz = doc.paths?.["/healthz"]?.get?.summary;
  if (hz !== "Process liveness check") throw new Error("unexpected healthz summary: " + hz);
  for (const [p, methods] of Object.entries(doc.paths ?? {})) {
    const want = [...p.matchAll(/\{([^}]+)\}/g)].map(m => m[1]);
    for (const [m, op] of Object.entries(methods)) {
      const params = op.parameters ?? [];
      if (params.length !== want.length) throw new Error(`${m} ${p}: expected ${want.length} params, got ${params.length}`);
      want.forEach((name, i) => {
        const param = params[i];
        if (param?.name !== name || param?.in !== "path" || param?.required !== true || param?.schema?.type !== "string") {
          throw new Error(`${m} ${p}: invalid path param ${i}: ${JSON.stringify(param)}`);
        }
      });
    }
  }
' "$TMP_CLEAN/openapi.json"

openapi_status() {
  local oa_path="$1" method="$2"
  node -e '
    const doc = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const keys = Object.keys(doc.paths?.[process.argv[2]]?.[process.argv[3]]?.responses ?? {});
    if (keys.length !== 1) process.exit(1);
    console.log(keys[0]);
  ' "$TMP_CLEAN/openapi.json" "$oa_path" "$method"
}

assert_http_matches_openapi() {
  local oa_path="$1" method="$2" url_path="$3" out_file="$4"
  shift 4
  local want got
  want="$(openapi_status "$oa_path" "$method")"
  got="$(curl -sS -o "$out_file" -w '%{http_code}' -X "${method^^}" "http://127.0.0.1:${PORT}${url_path}" "$@")"
  if [[ "$got" != "$want" ]]; then
    echo "clean_beamc_test: status drift on ${method^^} ${url_path}: expected OpenAPI ${want}, got HTTP ${got}" >&2
    cat "$out_file" >&2 || true
    exit 1
  fi
}

assert_http_matches_openapi "/healthz" "get" "/healthz" "$TMP_CLEAN/r_hz.json"

# Exercise real PG 17 SCRAM-SHA-256 + real embedded Pion helper over Erlang Port!
assert_http_matches_openapi "/v1/admin/orgs" "post" "/v1/admin/orgs" "$TMP_CLEAN/r_org1.json" \
  -H 'content-type: application/json' \
  -H 'x-monoid-operator: system' \
  -d '{"name":"BeamcClean","owner_email":"lin@example.com","max_seats":5,"max_workspaces":5,"max_stations":5,"max_rigs":5}'
ORG_ID="$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(d.id ?? "");' "$TMP_CLEAN/r_org1.json")"
test -n "$ORG_ID"

assert_http_matches_openapi "/v1/admin/orgs/{org}" "get" "/v1/admin/orgs/${ORG_ID}" "$TMP_CLEAN/r_org1_get.json" \
  -H 'x-monoid-operator: system'

assert_http_matches_openapi "/v1/admin/orgs" "post" "/v1/admin/orgs" "$TMP_CLEAN/r_org2.json" \
  -H 'content-type: application/json' \
  -H 'x-monoid-operator: system' \
  -d '{"name":"BeamcClean2","owner_email":"alice@example.com","max_seats":5,"max_workspaces":5,"max_stations":5,"max_rigs":5}'

# Verify missing/cross-tenant org returns 404 (not 403/500)
BAD_CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/v1/orgs/nonexistent-org-id" \
  -H 'x-monoid-actor: user-does-not-exist')"
test "$BAD_CODE" = "404"

# If CLEAN_BEAMC_OWNER_SUB is set, hit all remaining 201 creation routes, non-201 routes, and Pion Port routes!
if [[ -n "${CLEAN_BEAMC_OWNER_SUB:-}" && -n "${CLEAN_BEAMC_ORG_ID:-}" ]]; then
  TAG="oacheck_$$"
  assert_http_matches_openapi "/v1/orgs/{org}/teams" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/teams" "$TMP_CLEAN/r_team.json" \
    -H 'content-type: application/json' -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d "{\"name\":\"${TAG}_team\"}"
  assert_http_matches_openapi "/v1/orgs/{org}/teams" "get" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/teams" "$TMP_CLEAN/r_teams.json" \
    -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}"
  assert_http_matches_openapi "/v1/orgs/{org}/roles" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/roles" "$TMP_CLEAN/r_role.json" \
    -H 'content-type: application/json' -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d "{\"name\":\"${TAG}_role\",\"permissions\":[\"audit.read\"],\"scope_kinds\":[\"org\"]}"
  ROLE_ID="$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(d.id ?? "");' "$TMP_CLEAN/r_role.json")"
  test -n "$ROLE_ID"
  assert_http_matches_openapi "/v1/orgs/{org}/bindings" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/bindings" "$TMP_CLEAN/r_bind.json" \
    -H 'content-type: application/json' -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d "{\"principal_type\":\"user\",\"principal_id\":\"${CLEAN_BEAMC_OWNER_SUB}\",\"role_id\":\"${ROLE_ID}\",\"scope_type\":\"org\"}"
  assert_http_matches_openapi "/v1/orgs/{org}/workspaces" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/workspaces" "$TMP_CLEAN/r_ws.json" \
    -H 'content-type: application/json' -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d "{\"name\":\"${TAG}_ws\"}"
  WS_ID="$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(d.id ?? "");' "$TMP_CLEAN/r_ws.json")"
  test -n "$WS_ID"
  assert_http_matches_openapi "/v1/orgs/{org}/workspaces/{ws}/access" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/workspaces/${WS_ID}/access" "$TMP_CLEAN/r_acc.json" \
    -H 'content-type: application/json' -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d "{\"principal_type\":\"user\",\"principal_id\":\"${CLEAN_BEAMC_OWNER_SUB}\",\"role\":\"member\"}"
  assert_http_matches_openapi "/v1/orgs/{org}/pools" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/pools" "$TMP_CLEAN/r_pool.json" \
    -H 'content-type: application/json' -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d "{\"name\":\"${TAG}_pool\"}"
  assert_http_matches_openapi "/v1/orgs/{org}/stations/enrollments" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/stations/enrollments" "$TMP_CLEAN/r_enr.json" \
    -H 'content-type: application/json' -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d "{\"name\":\"${TAG}_st\",\"mode\":\"agent\"}"
  assert_http_matches_openapi "/v1/orgs/{org}/pion/verify" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/pion/verify" "$TMP_CLEAN/r_pion.json" \
    -H 'content-type: application/json' \
    -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d '{"op":"sha256","data":"abc"}'
  node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if (d.result?.hex !== "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") process.exit(1);' "$TMP_CLEAN/r_pion.json"
  CANON_OUT="$(curl -sf -X POST "http://127.0.0.1:${PORT}/v1/orgs/${CLEAN_BEAMC_ORG_ID}/pion/verify" \
    -H 'content-type: application/json' \
    -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d '{"op":"lock_canonical","value":{"b":2,"a":1}}')"
  echo "$CANON_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); if (d.result?.canonical !== "{\"a\":1,\"b\":2}") process.exit(1);'
  assert_http_matches_openapi "/v1/orgs/{org}/pion/sched" "post" "/v1/orgs/${CLEAN_BEAMC_ORG_ID}/pion/sched" "$TMP_CLEAN/r_sched.json" \
    -H 'content-type: application/json' \
    -H "x-monoid-actor: ${CLEAN_BEAMC_OWNER_SUB}" \
    -d '{"op":"sched_validate_policy","policy":{}}'
  node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if (d.ok !== true || d.result?.ok !== false || !Array.isArray(d.result?.errors) || d.result.errors.length === 0) process.exit(1);' "$TMP_CLEAN/r_sched.json"
fi

echo "CLEAN_BEAMC_OK bin=$OUT_DIR/monoid_server_bin org=$ORG_ID extracted_mode=${DIR_MODE}/${BIN_MODE}"

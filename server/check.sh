#!/usr/bin/env bash
set -euo pipefail

# Verification entrypoint for the Gleam + OTP 29 / beamc Org control plane.
# Usage:
#   bash server/check.sh quick   # fast gate (PG 17 SCRAM races, Port faults, opacity, dual-runtime parity)
#   bash server/check.sh full    # full gate (quick + clean beamc + NIF PoC build/fuzz + 6-seed 3-engine PBT)

MODE="${1:-quick}"
if [[ "$MODE" != "quick" && "$MODE" != "full" ]]; then
  echo "usage: $0 [quick|full]" >&2
  exit 2
fi

SERVER_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SERVER_DIR/.." && pwd)"

# Resolve tools strictly from PATH/env (plus fetch-beamc.sh's $HOME/.cache/monoid-server/).
if [[ -n "${GLEAM_BIN:-}" ]]; then
  :
elif command -v gleam >/dev/null 2>&1; then
  GLEAM_BIN="$(command -v gleam)"
else
  GLEAM_BIN="gleam"
fi
if command -v "$GLEAM_BIN" >/dev/null 2>&1; then
  export PATH="$(dirname "$(command -v "$GLEAM_BIN")"):$PATH"
fi

if [[ -n "${BEAMC:-}" ]]; then
  :
elif command -v beamc >/dev/null 2>&1; then
  BEAMC="$(command -v beamc)"
elif [[ -x "$HOME/.cache/monoid-server/beamc-v2026.12.18/bin/beamc" ]]; then
  BEAMC="$HOME/.cache/monoid-server/beamc-v2026.12.18/bin/beamc"
else
  BEAMC="beamc"
fi

# Verify mandatory toolchain (no silent skips!)
for bin in "$GLEAM_BIN" erl erlc "$BEAMC" node curl gcc ar nm; do
  if ! command -v "$bin" >/dev/null 2>&1 && [[ ! -x "$bin" ]]; then
    echo "server/check.sh: required tool missing: $bin" >&2
    exit 1
  fi
done

OTP_REL="$(erl -noshell -eval 'io:format("~s~n", [erlang:system_info(otp_release)]), halt(0).' 2>/dev/null | grep -E '^[0-9]+$' | tail -n 1)"
if [[ "$OTP_REL" != "29" ]]; then
  echo "server/check.sh: expected OTP 29, got $OTP_REL" >&2
  exit 1
fi

if [[ -z "${OTP_LIB:-}" ]]; then
  OTP_LIB="$(erl -noshell -eval 'io:format("~s~n", [code:lib_dir()]), halt(0).' 2>/dev/null | grep '^/' | tail -n 1)"
fi
test -d "$OTP_LIB"
export OTP_LIB BEAMC

step_start() {
  STEP_NAME="$1"
  STEP_T0="$(date +%s%3N)"
  echo "==> [$MODE] $STEP_NAME"
}

step_done() {
  local t1
  t1="$(date +%s%3N)"
  local dt=$((t1 - STEP_T0))
  echo "    done: $STEP_NAME (${dt}ms)"
}

PG_NAME=""
CONTAINER_CLI=""
SRV_PID=""
TMP_DIR="$(mktemp -d)"
# Each subshell owns its output directory and log. Join only these children,
# never the long-lived HTTP server. Drain siblings before removing fixtures.
declare -A checks=()
join_checks() {
  local pid status
  while (( ${#checks[@]} )); do
    status=0
    wait -n -p pid "${!checks[@]}" || status=$?
    cat "$TMP_DIR/${checks[$pid]}.log"
    unset 'checks[$pid]'
    if (( status )); then return "$status"; fi
  done
}
cleanup() {
  local pid
  for pid in "${!checks[@]}"; do
    wait "$pid" || true
    if [[ -f "$TMP_DIR/${checks[$pid]}.log" ]]; then
      cat "$TMP_DIR/${checks[$pid]}.log" >&2
    fi
  done
  if [[ -n "$SRV_PID" ]]; then
    kill "$SRV_PID" 2>/dev/null || true
    wait "$SRV_PID" 2>/dev/null || true
  fi
  if [[ -n "$PG_NAME" && -n "$CONTAINER_CLI" ]]; then
    "$CONTAINER_CLI" rm -f "$PG_NAME" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

TOTAL_T0="$(date +%s%3N)"

HELPER_BIN="$SERVER_DIR/_build/pion_helper"
BEAMC_VER="$("$BEAMC" --version 2>&1 | head -n 1 || true)"
EBIN_GLB="$SERVER_DIR/build/dev/erlang/monoid_server/ebin"
EBIN_STD="$SERVER_DIR/build/dev/erlang/gleam_stdlib/ebin"
mkdir -p "$SERVER_DIR/_build"

# 1. Build pion_helper if missing or content/toolchain stamp changed
(
step_start "pion_helper build"
HELPER_STAMP_FILE="$SERVER_DIR/_build/pion_helper.stamp"
GCC_VER="$(gcc --version | head -n 1)"
PIONC="$(sh "$REPO_DIR/pion/station/scripts/ensure-pionc.sh" --print-path)"
WANT_HELPER_STAMP="$(
  {
    printf 'PIONC=%s\nGCC_VER=%s\n' "$PIONC" "$GCC_VER"
    cd "$REPO_DIR"
    find \
      server/pion_helper \
      pion/rules \
      pion/sched/packages/sched_core \
      pion/base/packages/base_codec \
      pion/station-main/packages/station_common \
      pion/station-main/packages/station_rules_bridge \
      pion/station/packages/{js_json,host_shim,sql_db,sqlite_ffi,station_fs_ops} \
      pion/station/TOOLCHAIN \
      pion/station/scripts/ensure-pionc.sh \
      -type f ! -path '*/target/*' ! -path '*/_build/*' ! -path '*/.pion/*' ! -path '*/build/*' \
      | LC_ALL=C sort \
      | xargs -r sha256sum
  } | sha256sum | awk '{print $1}'
)"
NEED_HELPER=0
if [[ ! -x "$HELPER_BIN" || ! -f "$HELPER_STAMP_FILE" ]] || [[ "$(cat "$HELPER_STAMP_FILE")" != "$WANT_HELPER_STAMP" ]]; then
  NEED_HELPER=1
fi
if [[ "$NEED_HELPER" -eq 1 ]]; then
  gcc -O2 -c "$SERVER_DIR/pion_helper/packages/pion_helper/native/port_io.c" -o "$SERVER_DIR/_build/port_io.o"
  ar rcs "$SERVER_DIR/_build/libport_io.a" "$SERVER_DIR/_build/port_io.o"
  (
    cd "$SERVER_DIR/pion_helper"
    LIBRARY_PATH="$SERVER_DIR/_build" "$PIONC" build --release --package pion_helper -o "$HELPER_BIN" -lport_io
  )
  printf '%s\n' "$WANT_HELPER_STAMP" > "$HELPER_STAMP_FILE"
else
  echo "    PION_HELPER_BUILD_SKIPPED (up to date)"
fi
test -x "$HELPER_BIN"
step_done
) >"$TMP_DIR/helper.log" 2>&1 &
checks[$!]=helper

# 2. PBT gate verifier self-test (runs in both quick and full) + Gleam build/test
(
step_start "verify_pbt_gate_test.sh"
bash "$SERVER_DIR/test/verify_pbt_gate_test.sh"
step_done

# 3. Gleam build + unit tests (incl. non-tautological dispatch_handlers 3-way consistency & mutation red)
step_start "gleam build & test"
(
  cd "$SERVER_DIR"
  "$GLEAM_BIN" build
  "$GLEAM_BIN" test
)
step_done
) >"$TMP_DIR/gleam.log" 2>&1 &
checks[$!]=gleam

# 3. Negative compile red checks: external packages MUST NOT construct opaque OrgScope or pass raw String to org_repo
(
step_start "negative_compile opacity checks (OrgScope & org_repo)"
NEG_OUT="$TMP_DIR/neg.out"
if (cd "$SERVER_DIR/fixtures/negative_compile" && "$GLEAM_BIN" build >"$NEG_OUT" 2>&1); then
  echo "ERROR: negative_compile unexpectedly succeeded!" >&2
  cat "$NEG_OUT" >&2
  exit 1
fi
grep -q "OrgScope" "$NEG_OUT" || { echo "ERROR: negative_compile failed for unexpected reason:" >&2; cat "$NEG_OUT" >&2; exit 1; }
echo "    NEGATIVE_COMPILE_RED_OK (OrgScope rejected outside auth)"

NEG_REPO_OUT="$TMP_DIR/neg_repo.out"
if (cd "$SERVER_DIR/fixtures/negative_compile_repo" && "$GLEAM_BIN" build >"$NEG_REPO_OUT" 2>&1); then
  echo "ERROR: negative_compile_repo unexpectedly succeeded!" >&2
  cat "$NEG_REPO_OUT" >&2
  exit 1
fi
grep -q "OrgScope" "$NEG_REPO_OUT" || { echo "ERROR: negative_compile_repo failed for unexpected reason:" >&2; cat "$NEG_REPO_OUT" >&2; exit 1; }
echo "    NEGATIVE_COMPILE_REPO_RED_OK (raw String rejected by org_repo)"
step_done
) >"$TMP_DIR/opacity.log" 2>&1 &
checks[$!]=opacity

# 4. Compile Erlang test suites + static OpenSSL NIF for standalone beamc SCRAM-SHA-256
(
step_start "compile erlang test suites & static crypto NIF"
erlc -o "$SERVER_DIR/_build" \
  "$SERVER_DIR/test/pg_race_test.erl" \
  "$SERVER_DIR/test/port_fault_test.erl" \
  "$SERVER_DIR/test/dual_runtime_test.erl"
bash "$SERVER_DIR/native/crypto_nif/build.sh"
step_done
) >"$TMP_DIR/erlang.log" 2>&1 &
checks[$!]=erlang

join_checks

# 5. Connect to external PG 17 (if PGHOST is set) or start isolated ephemeral SCRAM-SHA-256 container
PG_SQL_EXEC() {
  local sql_file="$1"
  if [[ -n "$PG_NAME" ]]; then
    "$CONTAINER_CLI" exec -e PGPASSWORD="$PG_PASS" -i "$PG_NAME" psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 < "$sql_file" >/dev/null
  elif command -v psql >/dev/null 2>&1; then
    PGPASSWORD="$PG_PASS" psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 < "$sql_file" >/dev/null
  else
    erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" -eval "
      {ok, Bin} = file:read_file(\"${sql_file}\"),
      {ok, C} = monoid_pg_ffi:connect(<<\"${PG_HOST}\">>, ${PG_PORT}, <<\"${PG_USER}\">>, <<\"${PG_PASS}\">>, <<\"${PG_DB}\">>),
      {ok, _} = monoid_pg_ffi:exec_simple(C, Bin),
      ok = monoid_pg_ffi:close(C),
      halt(0)." >/dev/null
  fi
}

PG_SQL_CMD() {
  local sql_str="$1"
  if [[ -n "$PG_NAME" ]]; then
    "$CONTAINER_CLI" exec -e PGPASSWORD="$PG_PASS" -i "$PG_NAME" psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "$sql_str" >/dev/null
  elif command -v psql >/dev/null 2>&1; then
    PGPASSWORD="$PG_PASS" psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "$sql_str" >/dev/null
  else
    printf '%s\n' "$sql_str" > "$TMP_DIR/cmd.sql"
    PG_SQL_EXEC "$TMP_DIR/cmd.sql"
  fi
}

if [[ -n "${PGHOST:-}" ]]; then
  step_start "connect external postgres:17 (${PGHOST}:${PGPORT:-5432})"
  PG_HOST="$PGHOST"
  PG_PORT="${PGPORT:-5432}"
  PG_USER="${PGUSER:-postgres}"
  PG_PASS="${PGPASSWORD:-monoid_test_scram}"
  PG_DB="${PGDATABASE:-monoid}"
  PG_READY=0
  PG_DEADLINE=$(($(date +%s) + 30))
  while [[ "$(date +%s)" -lt "$PG_DEADLINE" ]]; do
    if erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" -eval "
      case monoid_pg_ffi:connect(<<\"${PG_HOST}\">>, ${PG_PORT}, <<\"${PG_USER}\">>, <<\"${PG_PASS}\">>, <<\"${PG_DB}\">>) of
        {ok, C} -> monoid_pg_ffi:close(C), halt(0);
        _ -> halt(1)
      end." >/dev/null 2>&1; then
      PG_READY=1
      break
    fi
  done
  if [[ "$PG_READY" -ne 1 ]]; then
    echo "server/check.sh: external postgres at ${PG_HOST}:${PG_PORT} not reachable (SCRAM auth required)" >&2
    exit 1
  fi
  PG_VER="$(erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" -eval "
    {ok, C} = monoid_pg_ffi:connect(<<\"${PG_HOST}\">>, ${PG_PORT}, <<\"${PG_USER}\">>, <<\"${PG_PASS}\">>, <<\"${PG_DB}\">>),
    io:format(\"~B~n\", [monoid_pg_ffi:server_version_num(C)]),
    monoid_pg_ffi:close(C),
    halt(0)." 2>/dev/null | grep -E '^[0-9]+$' | tail -n 1)"
  if [[ -z "$PG_VER" || "$PG_VER" -lt 170000 || "$PG_VER" -ge 180000 ]]; then
    echo "server/check.sh: expected external PG 17, got server_version_num=${PG_VER:-unknown}" >&2
    exit 1
  fi
  # Assert SCRAM-SHA-256 is active via monoid_pg_ffi (no psql dependency required)
  AUTH_METHOD="$(erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" -eval "
    {ok, C} = monoid_pg_ffi:connect(<<\"${PG_HOST}\">>, ${PG_PORT}, <<\"${PG_USER}\">>, <<\"${PG_PASS}\">>, <<\"${PG_DB}\">>),
    {ok, [Row | _]} = monoid_pg_ffi:query(C, <<\"SELECT auth_method FROM pg_hba_file_rules WHERE type = 'host' AND address = 'all' LIMIT 1\">>, []),
    io:format(\"~s~n\", [maps:get(<<\"auth_method\">>, Row, <<>>)]),
    monoid_pg_ffi:close(C),
    halt(0)." 2>/dev/null | grep -E '^[a-z0-9-]+$' | tail -n 1)"
  if [[ "$AUTH_METHOD" != "scram-sha-256" ]]; then
    echo "server/check.sh: expected scram-sha-256 in external pg_hba_file_rules, got '${AUTH_METHOD}'" >&2
    exit 1
  fi
  PG_SQL_EXEC "$SERVER_DIR/sql/schema.sql"
  echo "    external PG ready: server_version_num=$PG_VER auth_method=$AUTH_METHOD"
  step_done
else
  if command -v podman >/dev/null 2>&1; then
    CONTAINER_CLI="podman"
  elif command -v docker >/dev/null 2>&1; then
    CONTAINER_CLI="docker"
  else
    echo "server/check.sh: PGHOST unset and neither podman nor docker found" >&2
    exit 1
  fi
  step_start "start ephemeral postgres:17 SCRAM-SHA-256 (${CONTAINER_CLI})"
  PG_NAME="monoid-server-check-${MODE}-$$"
  PG_HOST="127.0.0.1"
  PG_PORT="$((20000 + ($$ % 20000)))"
  PG_USER="postgres"
  PG_PASS="${PGPASSWORD:-monoid_test_scram}"
  PG_DB="monoid"
  PG_IMAGE="${PG_IMAGE:-docker.io/library/postgres:17}"
  "$CONTAINER_CLI" run -d --name "$PG_NAME" -p "127.0.0.1:${PG_PORT}:5432" \
    -e POSTGRES_INITDB_ARGS="--auth-host=scram-sha-256 --auth-local=scram-sha-256" \
    -e POSTGRES_PASSWORD="$PG_PASS" \
    -e POSTGRES_DB="$PG_DB" \
    "$PG_IMAGE" >/dev/null
  # Wait until PG accepts TCP SCRAM-authenticated connections OR container exits
  PG_READY=0
  PG_DEADLINE=$(($(date +%s) + 30))
  while [[ "$(date +%s)" -lt "$PG_DEADLINE" ]]; do
    if "$CONTAINER_CLI" exec -e PGPASSWORD="$PG_PASS" "$PG_NAME" psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -c 'SELECT 1' >/dev/null 2>&1; then
      PG_READY=1
      break
    fi
    STATE="$("$CONTAINER_CLI" inspect -f '{{.State.Running}}' "$PG_NAME" 2>/dev/null || echo false)"
    [[ "$STATE" == "true" ]] || break
  done
  if [[ "$PG_READY" -ne 1 ]]; then
    echo "server/check.sh: postgres:17 failed to become ready" >&2
    "$CONTAINER_CLI" logs "$PG_NAME" >&2 || true
    exit 1
  fi
  PG_VER="$("$CONTAINER_CLI" exec -e PGPASSWORD="$PG_PASS" "$PG_NAME" psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -tAc 'SHOW server_version_num;' | tr -d '[:space:]')"
  if [[ -z "$PG_VER" || "$PG_VER" -lt 170000 || "$PG_VER" -ge 180000 ]]; then
    echo "server/check.sh: expected PG 17, got server_version_num=${PG_VER:-unknown}" >&2
    exit 1
  fi
  # Assert SCRAM-SHA-256 is active (no trust rule allowed for TCP)
  AUTH_METHOD="$("$CONTAINER_CLI" exec -e PGPASSWORD="$PG_PASS" "$PG_NAME" psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -tAc "SELECT auth_method FROM pg_hba_file_rules WHERE type = 'host' AND address = 'all' LIMIT 1;" | tr -d '[:space:]')"
  if [[ "$AUTH_METHOD" != "scram-sha-256" ]]; then
    echo "server/check.sh: expected scram-sha-256 in pg_hba_file_rules, got '${AUTH_METHOD}'" >&2
    exit 1
  fi
  PG_SQL_EXEC "$SERVER_DIR/sql/schema.sql"
  step_done
fi

# 6. Full PG 17 race PBT (>=2 distinct backend PIDs, composite FK 23503, audit trigger rollback,
#    credential_limit vs revoke barrier race, commit disconnect outcome_unknown) — folded into quick!
step_start "pg_race_test:run_full"
erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" "$SERVER_DIR/_build" \
  -eval "ok = pg_race_test:run_full(#{host => <<\"${PG_HOST}\">>, port => ${PG_PORT}, user => <<\"${PG_USER}\">>, pass => <<\"${PG_PASS}\">>, db => <<\"${PG_DB}\">>}), halt(0)."
step_done

# 7. Erlang Port fault injection & recovery (stale, crash, truncated, hang -> outcome_unknown + exact PID kill)
step_start "port_fault_test"
erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" "$SERVER_DIR/_build" \
  -eval "ok = port_fault_test:run(<<\"${HELPER_BIN}\">>), halt(0)."
step_done

# 8. Dual-runtime parity vector: OTP 29 vs beamc (same .beam inputs, static OpenSSL NIF, clean env for beamc)
(
step_start "dual_runtime parity (OTP 29 vs beamc)"
DUAL_DIR="$SERVER_DIR/_build/dual_beamc"
CRYPTO_DIR="$SERVER_DIR/_build/crypto_nif"
mkdir -p "$DUAL_DIR/priv"
cp "$HELPER_BIN" "$DUAL_DIR/priv/pion_helper"
chmod 700 "$DUAL_DIR/priv/pion_helper"

OTP_VEC="$(MONOID_PION_HELPER="$HELPER_BIN" erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" "$SERVER_DIR/_build" \
  -eval "dual_runtime_test:run(), halt(0)." | grep '^<<"VECTOR ' | tr -d '\r')"

DUAL_STAMP_FILE="$DUAL_DIR/.build_stamp"
WANT_DUAL_STAMP="$(
  {
    printf 'OTP_REL=%s\nOTP_LIB=%s\nBEAMC=%s\nBEAMC_VER=%s\n' "$OTP_REL" "$OTP_LIB" "$BEAMC" "$BEAMC_VER"
    cd "$REPO_DIR"
    {
      find \
        server/build/dev/erlang/monoid_server/ebin \
        server/build/dev/erlang/gleam_stdlib/ebin \
        -type f -name '*.beam'
      printf '%s\n' \
        server/test/dual_runtime_test.erl \
        server/_build/pion_helper \
        server/_build/crypto_nif/libmonoid_crypto_nif.a \
        server/_build/crypto_nif/monoid_crypto_nif.beam \
        server/_build/crypto_nif/link_args.txt
    } | LC_ALL=C sort | xargs -r sha256sum
  } | sha256sum | awk '{print $1}'
)"
if [[ ! -x "$DUAL_DIR/dual_runtime_bin" || ! -f "$DUAL_STAMP_FILE" ]] || [[ "$(cat "$DUAL_STAMP_FILE")" != "$WANT_DUAL_STAMP" ]]; then
  mapfile -t DUAL_BEAMS < <(find "$EBIN_GLB" "$EBIN_STD" -name '*.beam' | sort)
  DUAL_BEAMS+=("$CRYPTO_DIR/monoid_crypto_nif.beam")
  if ! printf '%s\n' "${DUAL_BEAMS[@]}" | grep -q '/dual_runtime_test\.beam$'; then
    DUAL_BEAMS+=("$SERVER_DIR/_build/dual_runtime_test.beam")
  fi
  OTP_MODS=(
    lists maps sets dict gb_sets gb_trees queue orddict ordsets proplists
    binary string unicode unicode_util re io io_lib io_lib_format io_lib_pretty
    json base64 filename filelib file prim_file os
    inet inet_parse prim_inet
    erlang erl_erts_errors code code_server
  )
  for mod in "${OTP_MODS[@]}"; do
    found="$(find "$OTP_LIB" -path "*/ebin/${mod}.beam" -print -quit 2>/dev/null || true)"
    [[ -n "$found" ]] && DUAL_BEAMS+=("$found")
  done
  LINK_ARGS=()
  while IFS= read -r archive; do
    [[ -n "$archive" ]] && LINK_ARGS+=(--link-extra "$archive")
  done < "$CRYPTO_DIR/link_args.txt"
  "$BEAMC" "${DUAL_BEAMS[@]}" \
    "${LINK_ARGS[@]}" \
    --emit exe \
    --entry dual_runtime_test:main/1 \
    --embed "monoid_server/priv=$DUAL_DIR/priv" \
    -o "$DUAL_DIR/dual_runtime_bin"
  printf '%s\n' "$WANT_DUAL_STAMP" > "$DUAL_STAMP_FILE"
else
  echo "    DUAL_BEAMC_BUILD_SKIPPED (up to date)"
fi

mkdir -p "$TMP_DIR/clean_tmp"
BEAMC_VEC="$(env -i PATH=/usr/bin:/bin TMPDIR="$TMP_DIR/clean_tmp" "$DUAL_DIR/dual_runtime_bin" | grep '^<<"VECTOR ' | tr -d '\r')"
test -n "$OTP_VEC"
if [[ "$OTP_VEC" != "$BEAMC_VEC" ]]; then
  echo "ERROR: OTP 29 vs beamc vector mismatch!" >&2
  echo "  OTP:   $OTP_VEC" >&2
  echo "  BEAMC: $BEAMC_VEC" >&2
  exit 1
fi
echo "    OTP:   $OTP_VEC"
echo "    BEAMC: $BEAMC_VEC"
echo "    DUAL_RUNTIME_PARITY_OK"
step_done
) >"$TMP_DIR/dual.log" 2>&1 &
checks[$!]=dual

if [[ "$MODE" == "full" ]]; then
  # 9. Clean standalone beamc executable (no erl, no external helper) with live PG 17 SCRAM + Pion routes
  (
  step_start "clean_beamc_test.sh"
  PG_SQL_CMD "INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u_beamc_owner', 'beamc-owner@example.com', 'beamc-owner@example.com', 'BeamcOwner', 1) ON CONFLICT DO NOTHING;
     INSERT INTO orgs (id, name, status, max_seats, max_workspaces, max_stations, max_rigs, created_by, created_at) VALUES ('org_beamc_1', 'BeamcOrg', 'active', 5, 5, 5, 5, 'system', 1) ON CONFLICT DO NOTHING;
     INSERT INTO org_members (org_id, sub, status, added_by, added_at) VALUES ('org_beamc_1', 'u_beamc_owner', 'active', 'system', 1) ON CONFLICT DO NOTHING;
     INSERT INTO org_role_bindings (org_id, id, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at) VALUES ('org_beamc_1', 'b_beamc_1', 'user', 'u_beamc_owner', 'owner', 'org', 'org_beamc_1', 'system', 'seed', 1) ON CONFLICT DO NOTHING;"
  PGHOST="$PG_HOST" PGPORT="$PG_PORT" PGUSER="$PG_USER" PGPASSWORD="$PG_PASS" PGDATABASE="$PG_DB" \
    CLEAN_BEAMC_OWNER_SUB=u_beamc_owner CLEAN_BEAMC_ORG_ID=org_beamc_1 \
    CLEAN_BEAMC_PORT="$((18800 + ($$ % 1000)))" \
    bash "$SERVER_DIR/test/clean_beamc_test.sh"
  step_done
  ) >"$TMP_DIR/clean.log" 2>&1 &
  checks[$!]=clean

  # 10. Clean-checkout isolated NIF PoC build + concurrent fuzz (OTP 29 .so, beamc .so, beamc static .a)
  (
  step_start "pion_nif isolated PoC build & fuzz"
  bash "$SERVER_DIR/native/pion_nif/build.sh"
  NIF_DIR="$SERVER_DIR/_build/nif_poc"
  test -x "$NIF_DIR/pion_nif_fuzz_beamc"
  test -x "$NIF_DIR/pion_nif_fuzz_beamc_static"
  test -f "$NIF_DIR/pion_nif_poc.so"
  (
    cd "$NIF_DIR"
    erl +S 4:4 +SDcpu 4:4 -noshell -pa "$NIF_DIR" -eval "pion_nif_fuzz:main([\"./pion_nif_poc\"])."
    LD_LIBRARY_PATH="$NIF_DIR" ./pion_nif_fuzz_beamc
    ./pion_nif_fuzz_beamc_static
  )
  step_done
  ) >"$TMP_DIR/nif.log" 2>&1 &
  checks[$!]=nif

fi
join_checks

if [[ "$MODE" == "full" ]]; then
  # 11. 6-seed 3-engine PBT: TS real Directory + Miniflare HTTP + live Gleam+PG17 (REQUIRE_GLEAM=1)
  step_start "6-seed 3-engine PBT (TS Directory + Miniflare HTTP + Gleam+PG17)"
  PG_SQL_CMD "INSERT INTO users (sub, email, email_lower, name, created_at) VALUES
      ('u_pbt_owner',    'lin@example.com',      'lin@example.com',      'Lin',      1),
      ('u_pbt_admin',    'admin@example.com',    'admin@example.com',    'Admin',    1),
      ('u_pbt_hr',       'hr@example.com',       'hr@example.com',       'HR',       1),
      ('u_pbt_audit',    'audit@example.com',    'audit@example.com',    'Audit',    1),
      ('u_pbt_member',   'member@example.com',   'member@example.com',   'Member',   1),
      ('u_pbt_outsider', 'outsider@example.com', 'outsider@example.com', 'Outsider', 1)
     ON CONFLICT DO NOTHING;"
  HTTP_PORT="$((19000 + ($$ % 1000)))"
  MONOID_PION_HELPER="$HELPER_BIN" \
  MONOID_HTTP_HOST=127.0.0.1 \
  MONOID_HTTP_PORT="$HTTP_PORT" \
  PGHOST="$PG_HOST" PGPORT="$PG_PORT" PGUSER="$PG_USER" PGPASSWORD="$PG_PASS" PGDATABASE="$PG_DB" \
  MONOID_INSECURE_TEST_AUTH=1 \
    erl -noshell -pa "$EBIN_GLB" "$EBIN_STD" -eval "monoid_server_app:main([])." \
    >"$TMP_DIR/gleam_srv.log" 2>&1 &
  SRV_PID=$!
  SRV_READY=0
  SRV_DEADLINE=$(($(date +%s) + 15))
  while [[ "$(date +%s)" -lt "$SRV_DEADLINE" ]]; do
    if curl -sf "http://127.0.0.1:${HTTP_PORT}/healthz" >/dev/null 2>&1; then
      SRV_READY=1
      break
    fi
    kill -0 "$SRV_PID" 2>/dev/null || break
  done
  if [[ "$SRV_READY" -ne 1 ]]; then
    echo "server/check.sh: Gleam HTTP server failed to start:" >&2
    cat "$TMP_DIR/gleam_srv.log" >&2 || true
    exit 1
  fi
  PBT_OUT="$TMP_DIR/pbt.out"
  (
    cd "$REPO_DIR/cloud"
    REQUIRE_GLEAM=1 GLEAM_SERVER_URL="http://127.0.0.1:${HTTP_PORT}" node test/run.ts test/org-pbt.test.ts
  ) | tee "$PBT_OUT"
  bash "$SERVER_DIR/scripts/verify_node_test_output.sh" "$PBT_OUT"
  step_done
fi

TOTAL_T1="$(date +%s%3N)"
TOTAL_DT=$((TOTAL_T1 - TOTAL_T0))
echo "SERVER_CHECK_${MODE^^}_OK total=${TOTAL_DT}ms"

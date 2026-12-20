#!/usr/bin/env bash
set -euo pipefail

# Clean-checkout builder for the isolated Pion NIF PoC (`server/native/pion_nif/`).
# Produces:
#   - libpion_nif_core.a   (Pion --emit-staticlib)
#   - libpion_nif_core.so  (Pion --emit-cdylib)
#   - pion_nif_poc.so      (OTP 29 dynamic NIF)
#   - pion_nif_poc.beam & pion_nif_fuzz.beam
#   - pion_nif_fuzz_beamc        (beamc exe linked against dynamic libpion_nif_core.so)
#   - pion_nif_fuzz_beamc_static (beamc exe linked statically against libpion_nif_core.a)

NIF_SRC="$(cd "$(dirname "$0")" && pwd)"
SERVER_DIR="$(cd "$NIF_SRC/../.." && pwd)"
REPO_DIR="$(cd "$SERVER_DIR/.." && pwd)"
OUT_DIR="$SERVER_DIR/_build/nif_poc"

# Resolve tools from env / PATH (no hardcoded station paths)
if [[ -n "${BEAMC:-}" ]]; then
  :
elif command -v beamc >/dev/null 2>&1; then
  BEAMC="$(command -v beamc)"
elif [[ -x "$HOME/.cache/monoid-server/beamc-v2026.12.18/bin/beamc" ]]; then
  BEAMC="$HOME/.cache/monoid-server/beamc-v2026.12.18/bin/beamc"
else
  echo "pion_nif/build.sh: beamc not found (set BEAMC or add to PATH)" >&2
  exit 1
fi

for tool in erl erlc gcc ar; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "pion_nif/build.sh: required tool missing: $tool" >&2
    exit 1
  fi
done

PIONC_BIN="${PIONC:-}"
if [[ -z "$PIONC_BIN" ]]; then
  PIONC_BIN="$(sh "$REPO_DIR/pion/station/scripts/ensure-pionc.sh" --print-path)"
fi
test -x "$PIONC_BIN"

ERTS_INCLUDE="$(erl -noshell -eval 'io:format("~s~n", [filename:join(code:root_dir(), "usr/include")]), halt(0).' 2>/dev/null | grep '^/' | tail -n 1)"
OTP_LIB="${OTP_LIB:-$(erl -noshell -eval 'io:format("~s~n", [code:lib_dir()]), halt(0).' 2>/dev/null | grep '^/' | tail -n 1)}"
test -d "$ERTS_INCLUDE"
test -d "$OTP_LIB"

mkdir -p "$OUT_DIR"

STAMP_FILE="$OUT_DIR/.build_stamp"
OTP_REL="$(erl -noshell -eval 'io:format("~s~n", [erlang:system_info(otp_release)]), halt(0).' 2>/dev/null | grep -E '^[0-9]+$' | tail -n 1)"
BEAMC_VER="$("$BEAMC" --version 2>&1 | head -n 1 || true)"
GCC_VER="$(gcc --version | head -n 1)"
OUTPUTS=(
  "$OUT_DIR/libpion_nif_core.a"
  "$OUT_DIR/libpion_nif_core.so"
  "$OUT_DIR/pion_nif_poc.so"
  "$OUT_DIR/libpion_nif_poc_static.a"
  "$OUT_DIR/pion_nif_poc.beam"
  "$OUT_DIR/pion_nif_fuzz.beam"
  "$OUT_DIR/pion_nif_fuzz_beamc"
  "$OUT_DIR/pion_nif_fuzz_beamc_static"
)
WANT_STAMP="$(
  {
    printf 'OTP_REL=%s\nERTS_INCLUDE=%s\nOTP_LIB=%s\nBEAMC=%s\nBEAMC_VER=%s\nPIONC=%s\nGCC_VER=%s\n' \
      "$OTP_REL" "$ERTS_INCLUDE" "$OTP_LIB" "$BEAMC" "$BEAMC_VER" "$PIONC_BIN" "$GCC_VER"
    cd "$REPO_DIR"
    find \
      server/native/pion_nif \
      pion/rules \
      pion/sched/packages/sched_core \
      pion/base/packages/base_codec \
      pion/station-main/packages/station_common \
      pion/station-main/packages/station_rules_bridge \
      pion/station/TOOLCHAIN \
      pion/station/scripts/ensure-pionc.sh \
      -type f ! -path '*/target/*' ! -path '*/_build/*' ! -path '*/.pion/*' ! -path '*/build/*' \
      | LC_ALL=C sort \
      | xargs -r sha256sum
  } | sha256sum | awk '{print $1}'
)"
NEED_BUILD=0
if [[ ! -f "$STAMP_FILE" ]] || [[ "$(cat "$STAMP_FILE")" != "$WANT_STAMP" ]]; then
  NEED_BUILD=1
else
  for out in "${OUTPUTS[@]}"; do
    if [[ ! -e "$out" ]]; then
      NEED_BUILD=1
      break
    fi
  done
fi

if [[ "$NEED_BUILD" -eq 0 ]]; then
  echo "PION_NIF_BUILD_SKIPPED (up to date) out=$OUT_DIR"
  exit 0
fi

# 1. Build Pion core as both staticlib and cdylib
(
  cd "$NIF_SRC"
  "$PIONC_BIN" build --release --package pion_nif_core --emit-staticlib "$OUT_DIR/libpion_nif_core.a" >/dev/null
  "$PIONC_BIN" build --release --package pion_nif_core --emit-cdylib "$OUT_DIR/libpion_nif_core.so" >/dev/null
)

# 2. Build dynamic OTP 29 NIF .so and static NIF .a (for beamc static linking)
gcc -O2 -fPIC -shared -I"$ERTS_INCLUDE" \
  "$NIF_SRC/c_src/pion_nif.c" \
  -L"$OUT_DIR" -Wl,-rpath,'$ORIGIN' -lpion_nif_core -lpthread -ldl -lm \
  -o "$OUT_DIR/pion_nif_poc.so"

gcc -O2 -fPIC -DSTATIC_ERLANG_NIF -I"$ERTS_INCLUDE" \
  -c "$NIF_SRC/c_src/pion_nif.c" -o "$OUT_DIR/pion_nif_static.o"
ar rcs "$OUT_DIR/libpion_nif_poc_static.a" "$OUT_DIR/pion_nif_static.o"

# 3. Compile Erlang wrapper & fuzz harness
erlc -o "$OUT_DIR" "$NIF_SRC/erlang/pion_nif_poc.erl" "$NIF_SRC/erlang/pion_nif_fuzz.erl"

# 4. Collect minimal OTP stdlib .beam files for beamc fuzz executables
BEAMS=("$OUT_DIR/pion_nif_poc.beam" "$OUT_DIR/pion_nif_fuzz.beam")
for mod in lists maps binary erlang erl_erts_errors io io_lib io_lib_format os rand; do
  found="$(find "$OTP_LIB" -path "*/ebin/${mod}.beam" -print -quit 2>/dev/null || true)"
  [[ -n "$found" ]] && BEAMS+=("$found")
done

# 5. Build beamc fuzz executable against dynamic .so (wrapper calls erlang:load_nif)
"$BEAMC" "${BEAMS[@]}" \
  --emit exe \
  --entry pion_nif_fuzz:main/1 \
  -o "$OUT_DIR/pion_nif_fuzz_beamc"

# 6. Build beamc fuzz executable with static NIF archive + static Pion core + libpionrt.a
LIBPIONRT="$(cd "$(dirname "$PIONC_BIN")/.." && pwd)/lib/libpionrt.a"
test -f "$LIBPIONRT"
"$BEAMC" "${BEAMS[@]}" \
  --emit exe \
  --entry pion_nif_fuzz:main/1 \
  --link-extra "$OUT_DIR/libpion_nif_poc_static.a" \
  --link-extra "$OUT_DIR/libpion_nif_core.a" \
  --link-extra "$LIBPIONRT" \
  -o "$OUT_DIR/pion_nif_fuzz_beamc_static"

printf '%s\n' "$WANT_STAMP" > "$STAMP_FILE"
echo "PION_NIF_BUILD_OK out=$OUT_DIR"

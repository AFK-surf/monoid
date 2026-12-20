#!/usr/bin/env bash
set -euo pipefail

# Builds the minimal static OpenSSL-backed Erlang NIF (`monoid_crypto_nif`)
# for standalone `beamc` executables where OTP's `application_controller` /
# `crypto` app is not booted.
# Outputs into `$SERVER_DIR/_build/crypto_nif/`:
#   - monoid_crypto_nif.beam
#   - libmonoid_crypto_nif.a
#   - link_args.txt  (newline-separated archive paths for `beamc --link-extra`)

NIF_SRC="$(cd "$(dirname "$0")" && pwd)"
SERVER_DIR="$(cd "$NIF_SRC/../.." && pwd)"
OUT_DIR="$SERVER_DIR/_build/crypto_nif"

for tool in erl erlc gcc ar nm; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "crypto_nif/build.sh: required tool missing: $tool" >&2
    exit 1
  fi
done

ERTS_INCLUDE="$(erl -noshell -eval 'io:format("~s~n", [filename:join(code:root_dir(), "usr/include")]), halt(0).' 2>/dev/null | grep '^/' | tail -n 1)"
test -d "$ERTS_INCLUDE"

LIBCRYPTO="$(gcc -print-file-name=libcrypto.a)"
if [[ -z "$LIBCRYPTO" || ! -f "$LIBCRYPTO" ]]; then
  echo "crypto_nif/build.sh: libcrypto.a not found (install libssl-dev)" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

STAMP_FILE="$OUT_DIR/.build_stamp"
GCC_VER="$(gcc --version | head -n 1)"
OTP_REL="$(erl -noshell -eval 'io:format("~s~n", [erlang:system_info(otp_release)]), halt(0).' 2>/dev/null | grep -E '^[0-9]+$' | tail -n 1)"
REPO_DIR="$(cd "$SERVER_DIR/.." && pwd)"
WANT_STAMP="$(
  {
    printf 'OTP_REL=%s\nERTS_INCLUDE=%s\nLIBCRYPTO=%s\nGCC_VER=%s\n' "$OTP_REL" "$ERTS_INCLUDE" "$LIBCRYPTO" "$GCC_VER"
    cd "$REPO_DIR"
    sha256sum \
      server/native/crypto_nif/monoid_crypto_nif.c \
      server/native/crypto_nif/monoid_crypto_nif.erl \
      server/native/crypto_nif/build.sh
  } | sha256sum | awk '{print $1}'
)"
NEED_BUILD=0
if [[ ! -f "$OUT_DIR/libmonoid_crypto_nif.a" || ! -f "$OUT_DIR/monoid_crypto_nif.beam" || ! -f "$OUT_DIR/link_args.txt" || ! -f "$STAMP_FILE" ]]; then
  NEED_BUILD=1
elif [[ "$(cat "$STAMP_FILE")" != "$WANT_STAMP" ]]; then
  NEED_BUILD=1
fi

if [[ "$NEED_BUILD" -eq 0 ]]; then
  echo "CRYPTO_NIF_BUILD_SKIPPED (up to date) out=$OUT_DIR"
  exit 0
fi

gcc -O2 -fPIC -DSTATIC_ERLANG_NIF -I"$ERTS_INCLUDE" \
  -c "$NIF_SRC/monoid_crypto_nif.c" -o "$OUT_DIR/monoid_crypto_nif.o"
ar rcs "$OUT_DIR/libmonoid_crypto_nif.a" "$OUT_DIR/monoid_crypto_nif.o"
erlc -o "$OUT_DIR" "$NIF_SRC/monoid_crypto_nif.erl"

# Record static archives in link order; detect transitive OpenSSL deps via nm.
{
  echo "$OUT_DIR/libmonoid_crypto_nif.a"
  echo "$LIBCRYPTO"
  UNDEFS="$(nm -u "$LIBCRYPTO" 2>/dev/null || true)"
  check_add_lib() {
    local pattern="$1"
    local libname="$2"
    if grep -E "$pattern" >/dev/null <<< "$UNDEFS"; then
      local p
      p="$(gcc -print-file-name="$libname")"
      if [[ -n "$p" && -f "$p" ]]; then
        echo "$p"
      else
        echo "crypto_nif/build.sh: libcrypto.a references $pattern but $libname not found" >&2
        exit 1
      fi
    fi
  }
  check_add_lib ' ZSTD_' 'libzstd.a'
  check_add_lib ' (deflate|inflate)' 'libz.a'
  check_add_lib ' BrotliEncoder' 'libbrotlienc.a'
  check_add_lib ' BrotliDecoder' 'libbrotlidec.a'
  if grep -E ' Brotli(Encoder|Decoder)' >/dev/null <<< "$UNDEFS"; then
    p="$(gcc -print-file-name=libbrotlicommon.a)"
    if [[ -n "$p" && -f "$p" ]]; then
      echo "$p"
    fi
  fi
  check_add_lib ' jent_' 'libjitterentropy.a'
} > "$OUT_DIR/link_args.txt"

printf '%s\n' "$WANT_STAMP" > "$STAMP_FILE"
echo "CRYPTO_NIF_BUILD_OK out=$OUT_DIR"

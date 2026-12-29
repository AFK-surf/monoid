#!/bin/sh
# Ensure the pinned Pion toolchain (pionc, qbe, libpionrt.a, pion_rt.c/h) is installed and verified.
# Reads the pinned AFK-surf/pion commit SHA from pion/station/TOOLCHAIN and verifies local cache
# integrity with SHA256SUMS across all 5 required toolchain artifacts.
#
# Environment:
#   PIONC              Override path to an existing pionc binary (PION_BUILD_SHA is tagged
#                      override(...) unless ALL 5 artifacts — pionc, qbe, libpionrt.a, pion_rt.c/h —
#                      come from the exact same SHA256SUMS-verified pinned TOOLCHAIN_DIR).
#   PION_QBE           Override path to qbe binary (forces PION_BUILD_SHA=override(qbe=...) if
#                      different from the verified TOOLCHAIN_DIR/bin/qbe).
#   PION_TOOLCHAIN_FILE Override the file containing the pinned compiler revision.
#   PION_TOOLCHAIN_DIR Override install/cache directory (default: $XDG_CACHE_HOME/pion-station-toolchain/<sha>).
#   PION_RT_DIR        Override runtime source/header directory (forces PION_BUILD_SHA=override(rt=...) if
#                      different from the verified TOOLCHAIN_DIR/share/pion/runtime).
#   PION_REPO_URL      Override upstream git URL (default: https://github.com/AFK-surf/pion.git).
#   PION_DEPLOY_KEY    Optional SSH private key for private AFK-surf/pion.
#   PION_TOKEN         Optional GitHub token for private AFK-surf/pion.
#   PION_BUILD_FROM_SOURCE=1 Skip the release's prebuilt archive (a `v*` tag of the pinned commit on GitHub,
#                      checked against its SHA256SUMS, else the `ci-toolchains-<first hex digit>` archive of the
#                      commit, checked against its .sha256) and always bootstrap from source.
#
# Usage:
#   sh pion/station/scripts/ensure-pionc.sh [--print-path | --print-env | --env]
#   sh pion/station/scripts/ensure-pionc.sh --with-cc WRAPPER COMMAND [ARG...]
#   sh pion/station/scripts/ensure-pionc.sh --verify-provenance BINARY TARGET
set -eu

# Check the final binary after strip and signing. Cross builds can otherwise record the host runtime.
if [ "${1:-}" = --verify-provenance ]; then
  manifest=$("$PIONC" provenance --json -- "$2") || exit 1
  printf '%s' "$manifest" | python3 -c '
import hashlib, json, sys
m = json.load(sys.stdin)
target, runtime = sys.argv[1:]
kind = "ld64" if target == "arm64_apple" else "lld"
if m["target"] != target or m["link"]["linker_kind"] != kind:
    sys.exit("unexpected provenance target or linker")
if m["link"]["rt_sha256"] != hashlib.sha256(open(runtime, "rb").read()).hexdigest():
    sys.exit("provenance does not match the linked runtime")
' "$3" "$PION_RT_LIB"
  exit $?
fi

# pionc keys C objects by CC. Keep the wrapper private, but give the same
# compiler command the same name on every build, including cross builds.
if [ "${1:-}" = --with-cc ]; then
  wrapper=$2
  shift 2
  if command -v sha256sum >/dev/null; then
    digest=$(sha256sum < "$wrapper")
  else
    digest=$(shasum -a 256 < "$wrapper")
  fi
  driver="station-cc-${digest%% *}"
  dir=${wrapper%/*}
  # PATH cannot encode a colon in a directory name.
  case "$dir" in
    *:*) dir=$(mktemp -d /tmp/station-cc.XXXXXX); trap 'rm -rf "$dir"' EXIT ;;
  esac
  chmod +x "$wrapper"
  mv "$wrapper" "$dir/$driver"
  PATH="$dir:$PATH" CC="$driver" "$@"
  exit 0
fi

MODE="summary"
MODE_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --print-path) MODE="path"; MODE_ARG="--print-path"; shift ;;
    --print-env|--env) MODE="env"; MODE_ARG="--print-env"; shift ;;
    -h|--help)
      echo "usage: sh pion/station/scripts/ensure-pionc.sh [--print-path | --print-env | --env]"
      exit 0
      ;;
    *)
      echo "ensure-pionc.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
STATION_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
TOOLCHAIN_FILE="${PION_TOOLCHAIN_FILE:-$STATION_DIR/TOOLCHAIN}"
PINNED_SHA="$(sed -n 's/[[:space:]]*#.*$//; /^[[:space:]]*$/d; p; q' "$TOOLCHAIN_FILE" | tr -d '[:space:]')"
if [ "${#PINNED_SHA}" -ne 40 ]; then
  echo "ensure-pionc.sh: invalid commit SHA in $TOOLCHAIN_FILE: '$PINNED_SHA'" >&2
  exit 1
fi

REQUIRED_FILES="bin/pionc bin/qbe lib/libpionrt.a share/pion/runtime/pion_rt.c share/pion/runtime/pion_rt.h"
SIMD_COMPANIONS="share/pion/runtime/pion_simd_strip.c share/pion/runtime/pion_simd_f32.c share/pion/runtime/pion_simd_bytes.c share/pion/runtime/pion_simd_crc32.c share/pion/runtime/pion_simd_crc32c.c"
OPTIONAL_SIMD_FILES="lib/libpionrt_simd.a share/pion/runtime/pion_simd.c $SIMD_COMPANIONS"

is_regular_nonempty() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]
}

sum_lookup() {
  sl_sums="$1"
  sl_target="$2"
  awk -v target="$sl_target" '
    BEGIN { count = 0; bad = 0 }
    $2 == target {
      count++
      if (NF != 2 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/) {
        bad = 1
      }
      val = $1
    }
    END {
      if (count > 1 || bad) exit 1
      if (count == 1) print val
    }
  ' "$sl_sums"
}

canon_dir() {
  CDPATH= cd -- "$1" 2>/dev/null && pwd -P
}

canon_file() {
  f_dir="$(canon_dir "$(dirname -- "$1")" || true)"
  [ -n "$f_dir" ] || return 1
  printf '%s/%s\n' "$f_dir" "$(basename -- "$1")"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

verify_sums() {
  dir="$1"
  sums="$dir/SHA256SUMS"
  [ -s "$sums" ] || return 1
  for req in $REQUIRED_FILES; do
    [ -f "$dir/$req" ] || return 1
    if ! want="$(sum_lookup "$sums" "$req")"; then
      echo "ensure-pionc.sh: duplicate or malformed checksum entry for $req in $sums" >&2
      return 1
    fi
    if [ "${#want}" -ne 64 ]; then
      echo "ensure-pionc.sh: missing or malformed checksum entry for $req in $sums" >&2
      return 1
    fi
    got="$(sha256_file "$dir/$req")"
    if [ "$got" != "$want" ]; then
      echo "ensure-pionc.sh: checksum mismatch for $dir/$req (got $got, expected $want)" >&2
      return 1
    fi
  done
  has_any_simd=0
  for opt in $OPTIONAL_SIMD_FILES; do
    if ! want="$(sum_lookup "$sums" "$opt")"; then
      echo "ensure-pionc.sh: duplicate or malformed checksum entry for $opt in $sums" >&2
      return 1
    fi
    if [ -n "$want" ] || [ -e "$dir/$opt" ] || [ -L "$dir/$opt" ]; then
      has_any_simd=1
      if ! is_regular_nonempty "$dir/$opt"; then
        echo "ensure-pionc.sh: invalid SIMD artifact $dir/$opt" >&2
        return 1
      fi
      if [ "${#want}" -ne 64 ]; then
        echo "ensure-pionc.sh: missing or malformed checksum entry for $opt in $sums" >&2
        return 1
      fi
      got="$(sha256_file "$dir/$opt")"
      if [ "$got" != "$want" ]; then
        echo "ensure-pionc.sh: checksum mismatch for $dir/$opt (got $got, expected $want)" >&2
        return 1
      fi
    fi
  done
  if [ "$has_any_simd" -eq 1 ]; then
    for req_simd in lib/libpionrt_simd.a share/pion/runtime/pion_simd.c; do
      if ! is_regular_nonempty "$dir/$req_simd"; then
        echo "ensure-pionc.sh: incomplete SIMD runtime group (missing $dir/$req_simd)" >&2
        return 1
      fi
    done
  fi
  return 0
}

write_sums() {
  dir="$1"
  tmp="$dir/SHA256SUMS.tmp.$$"
  : > "$tmp"
  for rel in $REQUIRED_FILES; do
    if [ ! -f "$dir/$rel" ]; then
      rm -f "$tmp"
      echo "ensure-pionc.sh: missing installed artifact $dir/$rel" >&2
      return 1
    fi
    printf '%s  %s\n' "$(sha256_file "$dir/$rel")" "$rel" >> "$tmp"
  done
  for rel in $OPTIONAL_SIMD_FILES; do
    if [ -e "$dir/$rel" ] || [ -L "$dir/$rel" ]; then
      if ! is_regular_nonempty "$dir/$rel"; then
        rm -f "$tmp"
        echo "ensure-pionc.sh: invalid SIMD artifact $dir/$rel" >&2
        return 1
      fi
      printf '%s  %s\n' "$(sha256_file "$dir/$rel")" "$rel" >> "$tmp"
    fi
  done
  mv -f "$tmp" "$dir/SHA256SUMS"
}

emit_result() {
  pionc_bin="$1"
  qbe_bin="$2"
  tc_dir="$3"
  rt_dir="$4"
  build_sha="$5"
  case "$MODE" in
    path)
      printf '%s\n' "$pionc_bin"
      ;;
    env)
      printf 'export PIONC=%s\n' "'$pionc_bin'"
      printf 'export PION_QBE=%s\n' "'$qbe_bin'"
      printf 'export PION_TOOLCHAIN_DIR=%s\n' "'$tc_dir'"
      printf 'export PION_RT_DIR=%s\n' "'$rt_dir'"
      printf 'export PION_PINNED_SHA=%s\n' "'$PINNED_SHA'"
      printf 'export PION_BUILD_SHA=%s\n' "'$build_sha'"
      printf 'export PATH="%s:%s"\n' "$(dirname "$pionc_bin")" '$PATH'
      ;;
    summary)
      echo "pionc=$pionc_bin qbe=$qbe_bin build_sha=$build_sha rt=$rt_dir" >&2
      "$pionc_bin" --version >&2 || true
      ;;
  esac
}

if [ -n "${PIONC:-}" ]; then
  if [ ! -x "$PIONC" ]; then
    echo "ensure-pionc.sh: PIONC=$PIONC is not executable" >&2
    exit 1
  fi
  bin_dir="$(canon_dir "$(dirname -- "$PIONC")")"
  pionc_base="$(basename -- "$PIONC")"
  tc_dir_raw="${PION_TOOLCHAIN_DIR:-$(dirname -- "$bin_dir")}"
  tc_dir="$(canon_dir "$tc_dir_raw")"
  rt_dir_raw="${PION_RT_DIR:-$tc_dir/share/pion/runtime}"
  rt_dir="$(canon_dir "$rt_dir_raw" || true)"
  if [ -n "${PION_QBE:-}" ]; then
    if [ ! -x "$PION_QBE" ]; then
      echo "ensure-pionc.sh: PION_QBE=$PION_QBE is not executable" >&2
      exit 1
    fi
    qbe_bin="$(canon_file "$PION_QBE")"
  elif [ -x "$bin_dir/qbe" ]; then
    qbe_bin="$bin_dir/qbe"
  elif [ -x "$tc_dir/bin/qbe" ]; then
    qbe_bin="$tc_dir/bin/qbe"
  else
    echo "ensure-pionc.sh: PIONC override missing sibling qbe in $bin_dir or $tc_dir/bin" >&2
    exit 1
  fi
  if [ ! -f "$tc_dir/lib/libpionrt.a" ]; then
    echo "ensure-pionc.sh: PIONC override missing $tc_dir/lib/libpionrt.a" >&2
    exit 1
  fi
  if [ -z "$rt_dir" ] || [ ! -f "$rt_dir/pion_rt.c" ] || [ ! -f "$rt_dir/pion_rt.h" ]; then
    echo "ensure-pionc.sh: PIONC override missing runtime headers/source in $rt_dir_raw" >&2
    exit 1
  fi
  expected_bin_dir="$(canon_dir "$tc_dir/bin" || true)"
  expected_rt_dir="$(canon_dir "$tc_dir/share/pion/runtime" || true)"
  expected_qbe="$expected_bin_dir/qbe"
  if [ "$pionc_base" = "pionc" ] && \
     [ "$bin_dir" = "$expected_bin_dir" ] && \
     [ "$rt_dir" = "$expected_rt_dir" ] && \
     [ "$qbe_bin" = "$expected_qbe" ] && \
     [ "$(cat "$tc_dir/TOOLCHAIN_SHA" 2>/dev/null || true)" = "$PINNED_SHA" ] && \
     verify_sums "$tc_dir"; then
    emit_result "$tc_dir/bin/pionc" "$expected_qbe" "$tc_dir" "$expected_rt_dir" "$PINNED_SHA"
  elif [ "$qbe_bin" != "$expected_qbe" ]; then
    emit_result "$PIONC" "$qbe_bin" "$tc_dir" "$rt_dir" "override(qbe=$qbe_bin)"
  elif [ "$rt_dir" != "$expected_rt_dir" ]; then
    emit_result "$PIONC" "$qbe_bin" "$tc_dir" "$rt_dir" "override(rt=$rt_dir)"
  else
    emit_result "$PIONC" "$qbe_bin" "$tc_dir" "$rt_dir" "override($PIONC)"
  fi
  exit 0
fi

CACHE_BASE="${XDG_CACHE_HOME:-$HOME/.cache}/pion-station-toolchain"
TOOLCHAIN_DIR="${PION_TOOLCHAIN_DIR:-$CACHE_BASE/$PINNED_SHA}"
REPO_URL="${PION_REPO_URL:-https://github.com/AFK-surf/pion.git}"

check_verified_dir() {
  dir="$1"
  [ -x "$dir/bin/pionc" ] || return 1
  [ -x "$dir/bin/qbe" ] || return 1
  [ "$(cat "$dir/TOOLCHAIN_SHA" 2>/dev/null || true)" = "$PINNED_SHA" ] || return 1
  verify_sums "$dir" || return 1
  c_dir="$(canon_dir "$dir")"
  expected_rt="$(canon_dir "$c_dir/share/pion/runtime")"
  expected_qbe="$c_dir/bin/qbe"
  c_rt="$(canon_dir "${PION_RT_DIR:-$expected_rt}" || true)"
  if [ -z "$c_rt" ] || [ ! -f "$c_rt/pion_rt.c" ] || [ ! -f "$c_rt/pion_rt.h" ]; then
    echo "ensure-pionc.sh: PION_RT_DIR=$c_rt missing runtime sources" >&2
    exit 1
  fi
  if [ -n "${PION_QBE:-}" ]; then
    if [ ! -x "$PION_QBE" ]; then
      echo "ensure-pionc.sh: PION_QBE=$PION_QBE is not executable" >&2
      exit 1
    fi
    c_qbe="$(canon_file "$PION_QBE")"
  else
    c_qbe="$expected_qbe"
  fi
  if [ "$c_rt" = "$expected_rt" ] && [ "$c_qbe" = "$expected_qbe" ]; then
    emit_result "$c_dir/bin/pionc" "$expected_qbe" "$c_dir" "$expected_rt" "$PINNED_SHA"
  elif [ "$c_qbe" != "$expected_qbe" ]; then
    emit_result "$c_dir/bin/pionc" "$c_qbe" "$c_dir" "$c_rt" "override(qbe=$c_qbe)"
  else
    emit_result "$c_dir/bin/pionc" "$c_qbe" "$c_dir" "$c_rt" "override(rt=$c_rt)"
  fi
  return 0
}

if check_verified_dir "$TOOLCHAIN_DIR"; then
  exit 0
fi

if [ -z "${PION_TOOLCHAIN_DIR:-}" ] && check_verified_dir "$HOME/.pion"; then
  exit 0
fi

# Serialize concurrent bootstraps for the same TOOLCHAIN_DIR using kernel-managed flock.
# In perl/python3 fallback modes, clear FD_CLOEXEC and exec directly into this script so the
# bootstrap process itself owns the lock fd until exit (zero wrapper-kill or stale-PID races).
mkdir -p "$(dirname "$TOOLCHAIN_DIR")"
FLOCK_FILE="${TOOLCHAIN_DIR}.flock"

if [ "${PION_ENSURE_UNDER_LOCK:-0}" != "1" ]; then
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$FLOCK_FILE"
    flock 9
  elif command -v perl >/dev/null 2>&1; then
    PION_ENSURE_UNDER_LOCK=1 exec perl -MFcntl=:flock,F_SETFD -e '
      my $lf = shift @ARGV;
      open my $fh, ">>", $lf or die "open $lf: $!";
      fcntl($fh, F_SETFD, 0) or die "fcntl F_SETFD $lf: $!";
      flock($fh, LOCK_EX) or die "flock $lf: $!";
      exec @ARGV or die "exec $ARGV[0]: $!";
    ' "$FLOCK_FILE" sh "$0" ${MODE_ARG:+"$MODE_ARG"}
  elif command -v python3 >/dev/null 2>&1; then
    PION_ENSURE_UNDER_LOCK=1 exec python3 -c '
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o666)
fcntl.flock(fd, fcntl.LOCK_EX)
os.set_inheritable(fd, True)
os.execvp(sys.argv[2], sys.argv[2:])
' "$FLOCK_FILE" sh "$0" ${MODE_ARG:+"$MODE_ARG"}
  else
    echo "ensure-pionc.sh: flock, perl, or python3 is required to serialize toolchain bootstrap" >&2
    exit 1
  fi
fi

WORK_DIR=""
STAGE_DIR=""
cleanup() {
  [ -n "$WORK_DIR" ] && rm -rf "$WORK_DIR" || true
  [ -n "$STAGE_DIR" ] && [ -e "$STAGE_DIR" ] && rm -rf "$STAGE_DIR" || true
}
trap cleanup EXIT

# Re-check after acquiring lock: another process may have finished installing cleanly.
if check_verified_dir "$TOOLCHAIN_DIR"; then
  exit 0
fi

echo "ensure-pionc.sh: bootstrapping AFK-surf/pion @ $PINNED_SHA into $TOOLCHAIN_DIR" >&2
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pion-bootstrap.XXXXXX")"
SRC_DIR="$WORK_DIR/pion-src"
STAGE_DIR="$(mktemp -d "$(dirname "$TOOLCHAIN_DIR")/.stage-$PINNED_SHA.XXXXXX")"
mkdir -p "$SRC_DIR"

# The release's prebuilt archive for this machine, when a `v*` tag names the pinned commit (else the CI archive pion
# publishes for each main commit under ci-toolchains-<first hex digit>): downloaded, checked against its sums and
# unpacked into $STAGE_DIR. Any failure says so and leaves $STAGE_DIR empty for the source bootstrap below.
prebuilt_plat() {
  case "$(uname -s):$(uname -m)" in
    Darwin:arm64) echo darwin-arm64 ;;
    Linux:x86_64|Linux:amd64) echo linux-x86_64 ;;
    Linux:aarch64|Linux:arm64) echo linux-arm64 ;;
    *) return 1 ;;
  esac
}

prebuilt_ls_remote() {
  if GIT_TERMINAL_PROMPT=0 git ls-remote --tags "$REPO_URL" 2>/dev/null; then
    return 0
  fi
  [ -n "${PION_TOKEN:-}" ] || return 1
  pb_auth="$(printf 'x-access-token:%s' "$PION_TOKEN" | base64 | tr -d '\n\r')"
  GIT_TERMINAL_PROMPT=0 git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $pb_auth" ls-remote --tags "$REPO_URL" 2>/dev/null
}

prebuilt_get() {
  if curl -fsSL --connect-timeout 10 --max-time 60 -o "$2" "$1" 2>/dev/null; then
    return 0
  fi
  [ -n "${PION_TOKEN:-}" ] || return 1
  curl -fsSL --connect-timeout 10 --max-time 60 -H "Authorization: Bearer $PION_TOKEN" -o "$2" "$1" 2>/dev/null
}

try_prebuilt() {
  [ "${PION_BUILD_FROM_SOURCE:-0}" != "1" ] || return 1
  command -v curl >/dev/null 2>&1 || return 1
  command -v tar >/dev/null 2>&1 || return 1
  case "$REPO_URL" in
    https://github.com/*/*) ;;
    *) return 1 ;;
  esac
  gh_slug="${REPO_URL#https://github.com/}"
  gh_slug="${gh_slug%.git}"
  case "$gh_slug" in
    */*/*|*/|/*) return 1 ;;
  esac
  plat="$(prebuilt_plat)" || return 1
  pb_dir="$WORK_DIR/prebuilt"
  mkdir -p "$pb_dir" || return 1
  refs="$(prebuilt_ls_remote)" || refs=""
  tag="$(printf '%s\n' "$refs" | awk -v sha="$PINNED_SHA" '
    $1 == sha && $2 ~ /^refs\/tags\/v.*\^\{\}$/ { t = $2; sub(/^refs\/tags\//, "", t); sub(/\^\{\}$/, "", t); print t; found = 1; exit }
    $1 == sha && $2 ~ /^refs\/tags\/v/ && $2 !~ /\^\{\}$/ && light == "" { light = $2; sub(/^refs\/tags\//, "", light) }
    END { if (!found && light != "") print light }
  ')"
  if [ -n "$tag" ]; then
    ver="${tag#v}"
    asset="pion-${ver}-${plat}.tar.gz"
    base="https://github.com/${gh_slug}/releases/download/${tag}"
    echo "ensure-pionc.sh: fetching prebuilt $asset ($tag)" >&2
    prebuilt_get "$base/SHA256SUMS" "$pb_dir/SHA256SUMS" || return 1
    prebuilt_get "$base/$asset" "$pb_dir/$asset" || return 1
    want="$(awk -v target="$asset" '{ f = $2; sub(/^\*/, "", f) } f == target { print $1; exit }' "$pb_dir/SHA256SUMS")"
  else
    # A commit on main with no release tag: pion's CI publishes its archive under ci-toolchains-<first hex digit>,
    # each with its own .sha256.
    tag="ci-toolchains-$(printf '%s' "$PINNED_SHA" | cut -c1)"
    asset="pion-${PINNED_SHA}-${plat}.tar.gz"
    base="https://github.com/${gh_slug}/releases/download/${tag}"
    echo "ensure-pionc.sh: fetching prebuilt $asset ($tag)" >&2
    prebuilt_get "$base/$asset.sha256" "$pb_dir/$asset.sha256" || return 1
    prebuilt_get "$base/$asset" "$pb_dir/$asset" || return 1
    want="$(awk -v target="$asset" '{ f = $2; sub(/^\*/, "", f) } f == target { print $1; exit }' "$pb_dir/$asset.sha256")"
  fi
  [ "${#want}" -eq 64 ] || return 1
  [ "$(sha256_file "$pb_dir/$asset")" = "$want" ] || return 1
  tar -xzf "$pb_dir/$asset" -C "$STAGE_DIR" --strip-components=1 || return 1
  for req in $REQUIRED_FILES; do
    [ -f "$STAGE_DIR/$req" ] || return 1
  done
  pb_has_simd=0
  for opt in $OPTIONAL_SIMD_FILES; do
    if [ -e "$STAGE_DIR/$opt" ] || [ -L "$STAGE_DIR/$opt" ]; then
      pb_has_simd=1
      is_regular_nonempty "$STAGE_DIR/$opt" || return 1
    fi
  done
  if [ "$pb_has_simd" -eq 1 ]; then
    is_regular_nonempty "$STAGE_DIR/lib/libpionrt_simd.a" || return 1
    is_regular_nonempty "$STAGE_DIR/share/pion/runtime/pion_simd.c" || return 1
  fi
  [ -x "$STAGE_DIR/bin/pionc" ] && [ -x "$STAGE_DIR/bin/qbe" ] || return 1
  "$STAGE_DIR/bin/pionc" --version >/dev/null 2>&1 || return 1
  return 0
}

PREBUILT=0
if try_prebuilt; then
  PREBUILT=1
  echo "ensure-pionc.sh: installed prebuilt $asset" >&2
else
  echo "ensure-pionc.sh: no usable prebuilt release for $PINNED_SHA here; bootstrapping from source" >&2
  rm -rf "$STAGE_DIR" && mkdir -p "$STAGE_DIR"
fi

if [ "$PREBUILT" -ne 1 ]; then
  git -C "$SRC_DIR" init -q
  if [ -n "${PION_DEPLOY_KEY:-}" ]; then
    umask 077
    printf '%s\n' "$PION_DEPLOY_KEY" > "$WORK_DIR/pion_deploy_key"
    export GIT_SSH_COMMAND="ssh -i '$WORK_DIR/pion_deploy_key' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10"
    FETCHED=0
    for url in "git@github.com:AFK-surf/pion.git" "ssh://git@ssh.github.com:443/AFK-surf/pion.git"; do
      git -C "$SRC_DIR" remote remove origin 2>/dev/null || true
      git -C "$SRC_DIR" remote add origin "$url"
      if git -C "$SRC_DIR" fetch --depth 1 origin "$PINNED_SHA" >&2; then
        FETCHED=1
        break
      fi
    done
    if [ "$FETCHED" -ne 1 ]; then
      echo "ensure-pionc.sh: failed to fetch $PINNED_SHA via PION_DEPLOY_KEY" >&2
      exit 1
    fi
  elif [ -n "${PION_TOKEN:-}" ] && [ "${REPO_URL#https://}" != "$REPO_URL" ]; then
    AUTH_B64="$(printf 'x-access-token:%s' "$PION_TOKEN" | base64 | tr -d '\n\r')"
    git -C "$SRC_DIR" remote add origin "$REPO_URL"
    git -C "$SRC_DIR" -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $AUTH_B64" \
      fetch --depth 1 origin "$PINNED_SHA" >&2
  else
    git -C "$SRC_DIR" remote add origin "$REPO_URL"
    git -C "$SRC_DIR" fetch --depth 1 origin "$PINNED_SHA" >&2
  fi
  git -C "$SRC_DIR" checkout -q FETCH_HEAD

  GOT_SHA="$(git -C "$SRC_DIR" rev-parse HEAD)"
  if [ "$GOT_SHA" != "$PINNED_SHA" ]; then
    echo "ensure-pionc.sh: checked out SHA $GOT_SHA != pinned $PINNED_SHA" >&2
    exit 1
  fi

  (
    cd "$SRC_DIR"
    PION_EMBED_GIT_REV=1 sh scripts/install.sh --prefix "$STAGE_DIR" >&2
  )
fi

printf '%s\n' "$PINNED_SHA" > "$STAGE_DIR/TOOLCHAIN_SHA"
write_sums "$STAGE_DIR"

if [ -e "$TOOLCHAIN_DIR" ]; then
  mv "$TOOLCHAIN_DIR" "${TOOLCHAIN_DIR}.old.$$"
  mv "$STAGE_DIR" "$TOOLCHAIN_DIR"
  STAGE_DIR=""
  rm -rf "${TOOLCHAIN_DIR}.old.$$"
else
  mv "$STAGE_DIR" "$TOOLCHAIN_DIR"
  STAGE_DIR=""
fi

check_verified_dir "$TOOLCHAIN_DIR"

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
#   sh pion/station/scripts/ensure-pionc.sh --build-simd TARGET WORK CC [ARG...]
#   sh pion/station/scripts/ensure-pionc.sh --build-staticlib TARGET QBE_TARGET LIB PKG CC_FLAGS CC [ARG...]
#   sh pion/station/scripts/ensure-pionc.sh --linux-x64-cpu CC [ARG...]
#   sh pion/station/scripts/ensure-pionc.sh --verify-staticlib TARGET BINARY PION_ARCHIVE RUNTIME [OBJ...]
#   sh pion/station/scripts/ensure-pionc.sh --verify-linux-x64 BINARY [ARCHIVE_OR_OBJ...]
set -eu

is_zig_cc() {
  [ "${2:-}" = cc ] && { [ "${1##*/}" = zig ] || [ "${3:-}" = -target ]; }
}

# Zig spells the baseline CPU differently and otherwise defaults to the host
# for a native build. Use the same flag for the runtime and the app's C code.
linux_x64_cpu() {
  if is_zig_cc "$@"; then echo -mcpu=baseline; else echo -march=x86-64; fi
}

if [ "${1:-}" = --linux-x64-cpu ]; then
  shift
  linux_x64_cpu "$@"
  exit 0
fi

# A pinned compiler may have been built on a newer CPU than the release
# target. pionc otherwise takes its own SIMD archive even with PION_RT_LIB set.
# It refuses an archive that lacks one of its own SIMD sources, and then makes
# scalar code with only a warning. A new compiler can add a source, so take
# each one its runtime has instead of a list of names.
build_simd() {
  target=$1 work=$2
  shift 2
  if [ ! -f "$PION_RT_DIR/pion_simd.c" ]; then
    # Older toolchains have only pion_rt.c. Never search the host for SIMD.
    echo none
    return
  fi
  mkdir "$work/simd"
  if [ "$target" = linux-x64 ]; then
    set -- "$@" "$(linux_x64_cpu "$@")"
  fi
  for src in "$PION_RT_DIR"/pion_simd*.c; do
    name=${src##*/}
    # Zig 0.16 Clang requires crc32 explicitly for the CRC32C intrinsics.
    # Limit it to crc32c_hw, behind the existing SSE4.2 check.
    if [ "$name" = pion_simd_crc32c.c ] && grep -Fq 'target("sse4.2")' "$src"; then
      sed '/^#define CRC32C_TARGET /s/target("sse4[.]2")/target("sse4.2,crc32")/' "$src" > "$work/simd/$name"
      src="$work/simd/$name"
    fi
    sections=
    case "$target/$name" in linux-*/pion_simd_bytes.c | linux-*/pion_simd_teddy.c) sections="-ffunction-sections -fdata-sections" ;; esac
    # shellcheck disable=SC2086
    "$@" -std=c11 -O2 -g0 -ffp-contract=off -fno-sanitize=undefined $sections -I"$PION_RT_DIR" -c "$src" -o "$work/simd/${name%.c}.o"
  done
  if is_zig_cc "$@"; then set -- "$1" ar; else set -- ar; fi
  "$@" rcs "$work/libpionrt_simd.a" "$work/simd/"*.o
  printf '%s\n' "$work/libpionrt_simd.a"
}

if [ "${1:-}" = --build-simd ]; then
  shift
  build_simd "$@"
  exit 0
fi

# The small station programs link the runtime themselves. Have pionc hash
# that same object for Linux x64 releases. It recognizes Zig by name, which
# selects lld and zig ar and keys C objects by the compiler and target flags.
if [ "${1:-}" = --build-staticlib ]; then
  target=$2 qbe_target=$3 lib=$4 pkg=$5 cc_flags=$6
  work=${lib%/*}
  shift 6
  PION_RT_SIMD_LIB=$(build_simd "$target" "$work" "$@")
  export PION_RT_SIMD_LIB PION_NO_PREBUILT_STD_C=1 PION_RT_LIB="$work/pion_rt.o"
  if [ "$target" = linux-x64 ] && is_zig_cc "$@"; then
    # CC splits on whitespace. Keep overrides with spaces or another name.
    driver=$1
    shift
    case "$work" in *:*) echo "ensure-pionc.sh: PATH cannot contain a directory with a colon: $work" >&2; exit 1 ;; esac
    case "$driver" in zig) driver=$(command -v zig) ;; esac
    case "$driver" in /*) ;; *) driver="$PWD/$driver" ;; esac
    # pionc appends -Os after CC. Keep the requested optimization in the
    # cache key and repeat it last for cc, leaving zig ar and version alone.
    case "${cc_flags##* }" in
      -O*)
        export PION_CC_DRIVER="$driver" PION_CC_OPT="${cc_flags##* }"
        cat > "$work/zig" <<'EOF'
#!/bin/sh
if [ "$1" = cc ]; then set -- "$@" "$PION_CC_OPT"; fi
exec "$PION_CC_DRIVER" "$@"
EOF
        chmod +x "$work/zig"
        ;;
      *) ln -s "$driver" "$work/zig" ;;
    esac
    export PATH="$work:$PATH"
    CC="zig $* $cc_flags" "$PIONC" build --release --target "$qbe_target" \
      --emit-provenance-input "$work/provenance.o" --strip --emit-staticlib "$lib" "$pkg"
    exit 0
  fi
  # The CC wrapper hides Zig. ARM64 COFF needs Zig's archiver for its index.
  if [ "$target" = win32-arm64 ]; then export AR="$1"; fi
  set -- --with-cc "$work/cc.sh" "$PIONC" build --release --target "$qbe_target" --emit-staticlib "$lib" "$pkg"
fi

# Companion to --build-staticlib. Only Zig releases emit a manifest.
if [ "${1:-}" = --verify-staticlib ]; then
  [ "$2" = linux-x64 ] || exit 0
  work=${4%/*}
  if [ -f "$work/provenance.o" ]; then
    PION_RT_LIB="$5" sh "$0" --verify-provenance "$3" amd64_sysv
  fi
  shift 2
  set -- --verify-linux-x64 "$@"
fi

# Check the final ELF requirements. For instructions, inspect the Pion inputs
# before strip removes function names. The Rust shell and other third-party
# libraries have their own CPU dispatch.
if [ "${1:-}" = --verify-linux-x64 ]; then
  shift
  LC_ALL=C python3 - "$@" <<'PY'
import mmap, os, re, struct, subprocess, sys, tempfile

binary, *inputs = sys.argv[1:]
isa = re.compile(rb"x86 ISA needed:.*x86-64-v[34]")
# F2 0F 38 F0/F1 is CRC32, not MOVBE.
forbidden = re.compile(
    rb"\s*[0-9a-f]+:\s+(?:(?:26|2e|36|3e|64|65|66|67)\s+)*"
    rb"(?:(c4|c5|62)|(?:4[0-9a-f] )?0f 38 f[01]) ")

# crypto_accel (0.1.17 and updater's 0.1.20) dispatches to these local
# functions after use_wide, use_fe64, use_avx2, use_avx512 or mk_use_avx2.
# Only name helpers that can emit VEX/EVEX out of line.
dispatched = {
    b"aes_gcm.c": {
        b"wide_counters", b"wide_ghash8", b"wide_open", b"wide_powers", b"wide_reduce", b"wide_seal",
    },
    b"chacha20.c": {b"chacha_xor_avx2_8", b"chacha_xor_avx512"},
    b"mlkem768.c": {
        b"butterfly", b"keccakx4_absorb", b"keccakx4_f1600", b"keccakx4_squeezeblock",
        b"poly_getnoise_x4", b"poly_uniform_x4", b"short_layers", b"v_barrett",
    },
    b"curve25519.c": {
        b"ed64_verify_core", b"ed64_verify_digest", b"ed64_verify_msg", b"ed64_vk_prepare", b"ed25519_base_fe64",
        b"fe64_invert", b"fe64_iszero", b"fe64_mul_call", b"fe64_sqn", b"fe64_tobytes",
        b"ge64_add", b"ge64_frombytes_strict", b"ge64_odd_multiples", b"ge64_p1p1_to_p2", b"ge64_p1p1_to_p3",
        b"ge64_p2_dbl", b"ge64_p3_dbl", b"ge64_p3_to_cached", b"ge64_scalarmult_base",
        b"x25519_base_fe64", b"x25519_fe64",
    },
}

# GCC can clone a function more than once, e.g. wide_open.constprop.0.isra.1.
# Match the entire suffix and keep the original symbol for the address lookup.
clone_suffix = re.compile(rb"(?:\.(?:constprop|isra|part|clone|llvm)\.\d+|\.cold(?:\.\d+)?)*")

def original_name(name):
    base = name.partition(b".")[0]
    return base if clone_suffix.fullmatch(name[len(base):]) else b""

def avx2_path(name):
    base = original_name(name)
    return base.endswith(b"_avx2") and not base.endswith((b"probe_avx2", b"has_avx2", b"use_avx2"))

def lines(*args):
    with subprocess.Popen(args, stdout=subprocess.PIPE) as proc:
        yield from proc.stdout
        if proc.wait():
            sys.exit(f"{args[0]} failed for {args[-1]}")

# QBE's amd64/elf.c emitjtbl embeds 32-bit offsets in the instruction stream.
# objdump decodes them as AVX and can lose sync past the last entry. Recognize
# the bounds check (including REX.B %r8d..%r15d) or a byte index (including
# REX.R/REX.B, disp8/disp32 and SIB addressing) into the same index register,
# followed by RIP-relative lea, optional mov to %r10d, scaled load and jump.
dispatch = re.compile(
    rb"\x4c\x8d\x1d([\x0a-\x10]\0\0\0)((?:[\x41\x45]\x89[\xc2\xca\xd2\xda\xe2\xea\xf2\xfa])?)"
    rb"([\x4d\x4f])\x63\x14([\x83\x8b\x93\x9b\xa3\xab\xb3\xbb])\x4d\x01\xd3\x41\xff\xe3", re.S)

def movzbl_len(data, pos, limit):
    rex = data[pos] if data[pos] in (0x40, 0x41, 0x44, 0x45) else 0
    off = pos + (1 if rex else 0)
    if off + 3 > limit or data[off] != 0x0f or data[off + 1] != 0xb6:
        return None
    modrm = data[off + 2]
    mod, reg, rm = modrm >> 6, ((modrm >> 3) & 7) | (8 if rex & 4 else 0), modrm & 7
    if mod == 3:
        n = 3
    elif mod == 1:
        n = 5 if rm == 4 else 4
    elif mod == 2:
        n = 8 if rm == 4 else 7
    elif rm == 4:
        if off + 4 > limit:
            return None
        n = 8 if (data[off + 3] & 7) == 5 else 4
    elif rm == 5:
        n = 7
    else:
        n = 3
    end = off + n
    return (end - pos, reg) if end <= limit else None

def dispatch_count(data, start, pos, idx_hw):
    for jae_len in (2, 6):
        c = pos - jae_len
        if c < start:
            continue
        if (jae_len == 2 and data[c] != 0x73) or (jae_len == 6 and data[c:c + 2] != b"\x0f\x83"):
            continue
        if idx_hw < 8 and c - 3 >= start and data[c - 3] == 0x83 and data[c - 2] == (0xf8 | idx_hw):
            return data[c - 1] if 0 < data[c - 1] < 128 else 0
        if idx_hw >= 8 and c - 4 >= start and data[c - 4:c - 2] == bytes((0x41, 0x83)) and data[c - 2] == (0xf8 | (idx_hw & 7)):
            return data[c - 1] if 0 < data[c - 1] < 128 else 0
        if idx_hw == 0 and c - 5 >= start and data[c - 5] == 0x3d:
            return struct.unpack_from("<I", data, c - 4)[0]
        if idx_hw < 8 and c - 6 >= start and data[c - 6] == 0x81 and data[c - 5] == (0xf8 | idx_hw):
            return struct.unpack_from("<I", data, c - 4)[0]
        if idx_hw >= 8 and c - 7 >= start and data[c - 7:c - 5] == bytes((0x41, 0x81)) and data[c - 5] == (0xf8 | (idx_hw & 7)):
            return struct.unpack_from("<I", data, c - 4)[0]
    for mov_start in range(max(start, pos - 9), pos - 2):
        hit = movzbl_len(data, mov_start, pos)
        if hit and mov_start + hit[0] == pos and hit[1] == idx_hw:
            return 256
    return None

def executable_sections(data, start, size):
    # ELF64 little-endian. All offsets in a member are relative to its start.
    if size < 64 or start + size > len(data) or data[start:start+6] != b"\x7fELF\x02\x01":
        sys.exit("invalid QBE ELF64 member")
    table, stride, count = struct.unpack_from("<Q10xHH", data, start + 40)
    if stride != 64 or table < 64 or table + stride > size:
        sys.exit("invalid QBE section table")
    if not count:  # Extended section count in section zero's sh_size.
        count, = struct.unpack_from("<Q", data, start + table + 32)
    if table + count * stride > size:
        sys.exit("truncated QBE section table")
    for pos in range(start + table, start + table + count * stride, stride):
        kind, flags, offset, length = struct.unpack_from("<4xIQ8xQQ", data, pos)
        if kind == 1 and flags & 4 and length:  # SHT_PROGBITS, SHF_EXECINSTR
            if offset < 64 or offset + length > size:
                sys.exit("invalid QBE code section")
            yield start + offset, start + offset + length

def mask_tables(data, start, limit):
    for m in dispatch.finditer(data, start, limit):
        if m[2]:
            idx_hw = ((m[2][2] >> 3) & 7) | (8 if m[2][0] & 4 else 0)
        else:
            idx_hw = ((m[4][0] >> 3) & 7) | (8 if m[3][0] & 2 else 0)
        count = dispatch_count(data, start, m.start(), idx_hw)
        if count is None:
            continue
        base = m.end(1) + m[1][0]
        end = base + 4 * count
        padding = base - m.end()
        if not count or end > limit or not 0 <= padding <= 3 or data[m.end():base] != bytes(padding):
            return m.start()
        # Every signed offset from the table base must stay in this section.
        if not all(start <= base + struct.unpack_from("<i", data, p)[0] < limit for p in range(base, end, 4)):
            return m.start()
        data[m.end():end] = b"\x90" * (end - m.end())

def disassembly_copy(path, work, qbe, keep):
    # GNU objdump's symbol lookup across thousands of zero-based QBE sections
    # is quadratic. Their section names already name the functions. Preserve
    # native function boundaries and disassemble every member in one pass.
    dest = os.path.join(work, "code")
    args = ["objcopy", "-S"]
    if keep:
        with open(dest + ".sym", "wb") as out:
            out.writelines(name + b"\n" for name in keep)
        args.append("--keep-symbols=" + dest + ".sym")
    subprocess.run([*args, path, dest], check=True)
    os.chmod(dest, 0o600)
    unresolved = {}
    with open(dest, "r+b") as obj, mmap.mmap(obj.fileno(), 0) as data:
        offsets = [0]
        if data[:8] == b"!<arch>\n":
            offsets += [int(line.split()[-1], 16) for line in lines("ar", "tO", dest)]
        for index in qbe:
            start = offsets[index]
            # ar tO gives the data offset. The preceding ar header ends with
            # the 10-byte decimal member size and a two-byte terminator.
            size = int(data[start-12:start-2]) if start else len(data)
            for lo, hi in executable_sections(data, start, size):
                bad = mask_tables(data, lo, hi)
                if bad is not None:
                    unresolved.setdefault(index, bad - start)
    return dest, unresolved

def verify(path, work):
    member = 0
    relocatable = False
    source = b""
    qbe, keep, allowed = set(), set(), {}
    for line in lines("readelf", "-Wnsh", path):
        if isa.search(line):
            sys.exit(f"{path}: requires x86-64-v3 or newer")
        if line.startswith(b"File: "):
            member += 1
            source = b""
        if line.startswith(b"  Type:"):
            relocatable = line.split()[1] == b"REL"
        fields = line.split(None, 7)
        if len(fields) != 8 or not fields[0].endswith(b":"):
            continue
        _, address, size, kind, binding, _, section, name = fields
        name = name.strip()
        if kind == b"FILE":
            source = name
            if relocatable and source == b"pion":
                qbe.add(member)
        elif kind in (b"FUNC", b"NOTYPE", b"IFUNC") and section not in (b"UND", b"ABS"):
            if member not in qbe:
                keep.add(name)
            # STT_FILE owns only local symbols. Include the address and size
            # to distinguish same-named functions in a linked ELF.
            if kind == b"FUNC" and binding == b"LOCAL" and original_name(name) in dispatched.get(source, ()):
                start = int(address, 16)
                allowed[member, name, start] = start + int(size, 0)

    code, unresolved = disassembly_copy(path, work, qbe, keep) if qbe else (path, {})
    error = None
    archive = member != 0
    index = end = 0
    function = b""
    label = path
    for line in lines("objdump", "-dw", code):
        if b"file format " in line:
            if archive:
                index += 1
                label = path + "(" + os.fsdecode(line.rsplit(b":", 1)[0]) + ")"
            if index in unresolved:
                # Leave malformed tables intact for objdump. Prefer an exact
                # instruction diagnostic, but it can lose sync on the data.
                error = f"{label}: cannot verify instructions after invalid QBE jump table at {unresolved[index]:#x}"
            function, end = b"", 0
        elif line.endswith(b">:\n"):
            address, function = line[:-3].split(b"<", 1)
            end = allowed.get((index, function, int(address, 16)), 0)
        elif hit := forbidden.match(line):
            if hit[1] and index not in qbe and (int(line.split(b":", 1)[0], 16) < end or avx2_path(function)):
                continue
            instruction = "VEX/EVEX" if hit[1] else "MOVBE"
            sys.exit(f"{binary}: {instruction} in {label} {os.fsdecode(function)}: {os.fsdecode(line.strip())}")
    if index != member:
        sys.exit(f"{path}: objdump read {index} of {member} archive members")
    if error:
        sys.exit(error)

if isa.search(subprocess.check_output(["readelf", "-n", binary])):
    sys.exit(f"{binary}: requires x86-64-v3 or newer")
with tempfile.TemporaryDirectory() as work:
    for path in inputs:
        if path != "none":
            verify(path, work)
PY
  exit 0
fi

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

# The SIMD archive and sources that a toolchain has or that its checksums name.
simd_files() {
  {
    echo lib/libpionrt_simd.a
    for sf in "$1"/share/pion/runtime/pion_simd*.c; do
      if [ -e "$sf" ] || [ -L "$sf" ]; then echo "share/pion/runtime/${sf##*/}"; fi
    done
    if [ -f "$1/SHA256SUMS" ]; then
      awk '$2 ~ /^share\/pion\/runtime\/pion_simd/ { print $2 }' "$1/SHA256SUMS"
    fi
  } | sort -u
}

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
  for opt in $(simd_files "$dir"); do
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
  for rel in $(simd_files "$dir"); do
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
  for opt in $(simd_files "$STAGE_DIR"); do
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

#!/bin/bash
# The programs in the station a Mac app carries (Contents/Resources/station/station.tar), signed as Apple's notary asks:
# it opens the tar and refuses the whole app for one macOS Mach-O in it without a Developer ID, the hardened runtime or
# Apple's timestamp. .github/sign-station.sh signs a station's so; the one carried is the channel's last published
# release (scripts/app-station.ts), which may be from before that, and is signed again here.
#   MAC_SIGN_IDENTITY="Developer ID Application: …" mac-sign-station-tar.sh [--check-only] STATION_TAR
# With --check-only, nothing is replaced; with SF_STATION_TAR_VERIFIED_SHA_FILE set, a verified tar's SHA-256 is saved
# there atomically and a later invocation matching that SHA-256 skips unpacking and re-verifying.
# Where every program is signed so already, not one byte of the tar changes (an app's delta then holds nothing of its
# station). Else each is signed again under the identifier it has, a bundle after what is in it (it seals that), and the
# tar is replaced whole once all of them verify: a failure leaves it as it was. A Helper is signed as the station's
# release signs it (.github/sign-station.sh): fail.still.helper, with its microphone entitlement, read back; one that
# does not say so is signed again too, though the notary would take it. What is not macOS's (the Helper's
# stillfail-duo-hid, for the iOS simulator) and the symlinks stay as they are.
# (macOS's bash 3.2: no heredoc inside $( ), no bash 4 syntax)
set -euo pipefail
export LC_ALL=C
# (no ._* files beside what has extended attributes: bsdtar)
export COPYFILE_DISABLE=1
D=$(cd "$(dirname "$0")" && pwd)
. "$D/helper-signature.sh"
check_only=0
if [ "${1:-}" = --check-only ]; then
  check_only=1
  shift
fi
TAR=${1:?usage: mac-sign-station-tar.sh [--check-only] STATION_TAR}
: "${MAC_SIGN_IDENTITY:?mac-sign-station-tar.sh: MAC_SIGN_IDENTITY names the Developer ID to sign with}"
[ -f "$TAR" ] || { echo "mac-sign-station-tar.sh: no station at $TAR" >&2; exit 1; }

sha_file=${SF_STATION_TAR_VERIFIED_SHA_FILE:-}
work='' next='' sha_next=''
cleanup() {
  [ -z "$work" ] || rm -rf "$work"
  [ -z "$next" ] || rm -f "$next"
  [ -z "$sha_next" ] || rm -f "$sha_next"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

tar_sha256() {
  python3 -c '
import hashlib, sys
h = hashlib.sha256()
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
print(h.hexdigest())
' "$1"
}
write_verified_sha() {
  [ -n "$sha_file" ] || return 0
  sha_next=$(mktemp "${sha_file}.XXXXXX")
  printf '%s\n' "$1" > "$sha_next"
  mv -f "$sha_next" "$sha_file"
  sha_next=''
}

have_sha=''
if [ "$check_only" = 0 ] && [ -n "$sha_file" ] && [ -f "$sha_file" ]; then
  want_sha=$(cat "$sha_file" 2>/dev/null || true)
  case "$want_sha" in
    ''|*[!0-9a-f]*) want_sha='' ;;
  esac
  if [ "${#want_sha}" = 64 ]; then
    have_sha=$(tar_sha256 "$TAR")
    if [ "$have_sha" = "$want_sha" ]; then
      echo "mac-sign-station-tar.sh: the station's programs match verified sha256: left as they are"
      exit 0
    fi
  fi
fi

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/mac-sign-station.XXXXXX")
mkdir "$work/root"
tar -C "$work/root" -xpf "$TAR"
[ "$(ls -A "$work/root")" = stillfail ] || { echo "mac-sign-station-tar.sh: $TAR holds more than stillfail/, or not it" >&2; exit 1; }

# What to sign, in order, each a path and the identifier for one that has none, NUL-ended: every file before every
# bundle, the deepest first. A bundle's main program is signed with its bundle.
python3 - "$work/root/stillfail" > "$work/targets" <<'PY'
import os, plistlib, struct, sys

THIN = {b"\xce\xfa\xed\xfe": ("<", 28), b"\xcf\xfa\xed\xfe": ("<", 32),
        b"\xfe\xed\xfa\xce": (">", 28), b"\xfe\xed\xfa\xcf": (">", 32)}
FAT = {b"\xca\xfe\xba\xbe": (">IIIII", 20), b"\xca\xfe\xba\xbf": (">IIQQII", 32)}
MACOS, CATALYST = 1, 6
# LC_VERSION_MIN_{MACOSX,IPHONEOS,TVOS,WATCHOS}, from before LC_BUILD_VERSION, as its platforms
VERSION_MIN = {0x24: MACOS, 0x25: 2, 0x2F: 3, 0x30: 4}
LC_BUILD_VERSION = 0x32
UNSIGNED_TYPES = (0x1, 0xA)  # MH_OBJECT, MH_DSYM: nothing that runs


def macos_slice(f, at):
    """Whether the Mach-O at `at` is a macOS program or library. One that names no platform is taken for macOS's."""
    f.seek(at)
    head = f.read(32)
    if head[:4] not in THIN:
        return False
    end, size = THIN[head[:4]]
    filetype, ncmds, sizeofcmds = struct.unpack_from(end + "III", head, 12)
    f.seek(at + size)
    cmds = f.read(sizeofcmds)
    platforms, pos = set(), 0
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from(end + "II", cmds, pos)
        if cmdsize < 8:
            raise ValueError(f"{f.name}: a load command of {cmdsize} bytes")
        if cmd == LC_BUILD_VERSION:
            platforms.add(struct.unpack_from(end + "I", cmds, pos + 8)[0])
        elif cmd in VERSION_MIN:
            platforms.add(VERSION_MIN[cmd])
        pos += cmdsize
    return filetype not in UNSIGNED_TYPES and (not platforms or bool(platforms & {MACOS, CATALYST}))


def macos(path):
    with open(path, "rb") as f:
        head = f.read(8)
        if head[:4] not in FAT:
            return macos_slice(f, 0)
        arch, size = FAT[head[:4]]
        count = struct.unpack(">I", head[4:])[0]
        if count > 30:  # (a Java class has the same magic, its version, 45 or more, here)
            return False
        table = f.read(count * size)
        return any([macos_slice(f, struct.unpack_from(arch, table, i * size)[2]) for i in range(count)])


root = sys.argv[1]
mains, files, bundles = {}, [], []
for d, dirs, names in os.walk(root):
    plist = os.path.join(d, "Contents", "Info.plist")
    if d.endswith(".app") and os.path.isfile(plist):
        with open(plist, "rb") as f:
            info = plistlib.load(f)
        mains[os.path.join(d, "Contents", "MacOS", info["CFBundleExecutable"])] = (d, info.get("CFBundleIdentifier"))
    for name in names:
        path = os.path.join(d, name)
        if os.path.islink(path) or not os.path.isfile(path) or not macos(path):
            continue
        fallback = "fail.still." + name
        if path in mains:
            bundle, identifier = mains[path]
            bundles.append((bundle, identifier or fallback))
        else:
            files.append((path, fallback))
deepest = lambda target: (-target[0].count(os.sep), target[0])
for target in sorted(files, key=deepest) + sorted(bundles, key=deepest):
    sys.stdout.write("".join(field + "\0" for field in target))
PY

targets=() fallbacks=()
while IFS= read -r -d '' target && IFS= read -r -d '' fallback; do
  targets+=("$target")
  fallbacks+=("$fallback")
done < "$work/targets"
[ "${#targets[@]}" -gt 0 ] || { echo "mac-sign-station-tar.sh: no macOS program in $TAR" >&2; exit 1; }

# Whether TARGET, a path and the identifier for one that has none, is a Helper's bundle.
is_helper() { [ -d "$1" ] && [ "$2" = fail.still.helper ]; }
# Whether TARGET, of which `codesign -dvvv` said SAID, is signed as the notary asks.
notarizable() {
  local target=$1 said=$2 flags
  flags=$(printf '%s\n' "$said" | sed -n 's/^CodeDirectory .* flags=\(0x[0-9a-fA-F]*\).*/\1/p' | sed -n 1p)
  [ -n "$flags" ] && [ $((flags & 0x10000)) -ne 0 ] || return 1
  case $'\n'$said in *$'\nTimestamp='*) ;; *) return 1 ;; esac
  case $'\n'$said$'\n' in *$'\nTimestamp=none\n'* | *$'\nTimestamp=\n'*) return 1 ;; esac
  case $'\n'$said in *$'\nAuthority=Developer ID Application:'*) ;; *) return 1 ;; esac
  codesign --verify --strict "$target" > /dev/null 2>&1
}

identifiers=() again=0
for i in "${!targets[@]}"; do
  # (one not signed at all exits non-zero and says no identifier)
  said=$(codesign -dvvv "${targets[$i]}" 2>&1) || true
  identifier=$(printf '%s\n' "$said" | sed -n 's/^Identifier=//p' | sed -n 1p)
  if is_helper "${targets[$i]}" "${fallbacks[$i]}"; then
    identifiers+=(fail.still.helper)
    notarizable "${targets[$i]}" "$said" && helper_signature "${targets[$i]}" 2> /dev/null || again=$((again + 1))
    continue
  fi
  identifiers+=("${identifier:-${fallbacks[$i]}}")
  notarizable "${targets[$i]}" "$said" || again=$((again + 1))
done
if [ "$again" = 0 ]; then
  if [ -n "$sha_file" ]; then
    [ -n "$have_sha" ] || have_sha=$(tar_sha256 "$TAR")
    write_verified_sha "$have_sha"
  fi
  echo "mac-sign-station-tar.sh: the station's ${#targets[@]} programs are signed for notarization: left as they are"
  exit 0
fi
if [ "$check_only" = 1 ]; then
  echo "mac-sign-station-tar.sh: the station's ${#targets[@]} programs need signing for notarization ($again are not signed for it)"
  exit 0
fi

for i in "${!targets[@]}"; do
  if is_helper "${targets[$i]}" "${fallbacks[$i]}"; then
    codesign --force --options runtime --timestamp --entitlements "$D/../../../station/native/helper/entitlements.plist" \
      --sign "$MAC_SIGN_IDENTITY" --identifier fail.still.helper "${targets[$i]}"
  else
    codesign --force --options runtime --timestamp --sign "$MAC_SIGN_IDENTITY" --identifier "${identifiers[$i]}" "${targets[$i]}"
  fi
  codesign --verify --strict "${targets[$i]}"
  ! is_helper "${targets[$i]}" "${fallbacks[$i]}" || helper_signature "${targets[$i]}" || exit 1
done
next=$(mktemp "$TAR.XXXXXX")
tar -C "$work/root" -cf "$next" stillfail
# (mktemp's is its owner's alone)
python3 -c 'import shutil, sys; shutil.copymode(sys.argv[1], sys.argv[2])' "$TAR" "$next"
mv -f "$next" "$TAR"
next=''
if [ -n "$sha_file" ]; then
  write_verified_sha "$(tar_sha256 "$TAR")"
fi
echo "mac-sign-station-tar.sh: the station's ${#targets[@]} programs signed again for notarization ($again were not signed for it)"

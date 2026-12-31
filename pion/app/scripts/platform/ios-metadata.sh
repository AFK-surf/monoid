#!/bin/bash
# Device bundles are linked directly, so stamp the metadata Xcode normally adds.
# Always describe the toolchain actually used; never substitute another SDK build.
set -euo pipefail
[ "$#" -gt 0 ] || { echo 'ios-metadata: expected Info.plist paths' >&2; exit 1; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ios-metadata.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
xcrun --sdk iphoneos --show-sdk-version > "$tmp/sdk_version" & p1=$!
xcrun --sdk iphoneos --show-sdk-build-version > "$tmp/sdk_build" & p2=$!
xcodebuild -version > "$tmp/xcode" & p3=$!
sw_vers -buildVersion > "$tmp/os_build" & p4=$!
rc=0
wait "$p1" || rc=$?
wait "$p2" || rc=$?
wait "$p3" || rc=$?
wait "$p4" || rc=$?
[ "$rc" -eq 0 ] || exit "$rc"
sdk_version=$(cat "$tmp/sdk_version")
sdk_build=$(cat "$tmp/sdk_build")
xcode=$(cat "$tmp/xcode")
os_build=$(cat "$tmp/os_build")
xcode_version=$(printf '%s\n' "$xcode" | awk '/^Xcode / {print $2}')
xcode_build=$(printf '%s\n' "$xcode" | awk '/^Build version / {print $3}')
[[ "$sdk_version" =~ ^[0-9]+\.[0-9]+ && "$xcode_version" =~ ^[0-9]+\.[0-9]+ ]] || exit 1
[ -n "$sdk_build" ] && [ -n "$xcode_build" ] && [ -n "$os_build" ] || exit 1
xcode_number=$(printf '%s\n' "$xcode_version" | awk -F. '{printf "%02d%d%d", $1, $2, $3}')
python3 - "$sdk_version" "$sdk_build" "$xcode_number" "$xcode_build" "$os_build" "$@" <<'PY'
import os, plistlib, sys, tempfile
sdk_version, sdk_build, xcode_number, xcode_build, os_build = sys.argv[1:6]
updates = {
    "CFBundleSupportedPlatforms": ["iPhoneOS"],
    "DTPlatformName": "iphoneos",
    "DTPlatformVersion": sdk_version,
    "DTPlatformBuild": sdk_build,
    "DTSDKName": "iphoneos" + sdk_version,
    "DTSDKBuild": sdk_build,
    "DTXcode": xcode_number,
    "DTXcodeBuild": xcode_build,
    "DTCompiler": "com.apple.compilers.llvm.clang.1_0",
    "BuildMachineOSBuild": os_build,
}
for path in sys.argv[6:]:
    st = os.stat(path)
    with open(path, "rb") as f:
        raw = f.read()
    fmt = plistlib.FMT_BINARY if raw.startswith(b"bplist00") else plistlib.FMT_XML
    data = plistlib.loads(raw)
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected plist dict, got {type(data).__name__}")
    data.update(updates)
    payload = plistlib.dumps(data, fmt=fmt, sort_keys=False)
    parent = os.path.dirname(os.path.abspath(path))
    fd, tmp_path = tempfile.mkstemp(prefix=".ios-metadata.", dir=parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(payload)
        os.chmod(tmp_path, st.st_mode & 0o7777)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
PY
echo "Device metadata: iOS $sdk_version ($sdk_build), Xcode $xcode_version ($xcode_build), macOS $os_build"

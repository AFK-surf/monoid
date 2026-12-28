#!/bin/bash
# still.fail preview on macOS as an app: out/mac/still.fail preview.app (fail.still.mbui; arm64, as still.fail's desktop app
# ships), its zip beside it. The app is the pure-Pion UI on the pure-Pion core (pion/app/packages/stillfail_host,
# STILLFAIL_CORE=pion), linked by link-stillfail.sh macos with the shell's .a (core.sh shell-apple) into
# out/pion-ui/macos/stillfail, carrying nothing of Hermes (no framework, no core.hbc: every program of it held to that
# by check-zero-hermes.sh, at its build, `sign` and STILLFAIL_MAC_FROM), with its icon (scripts/mac-icon.swift, its
# variant's) and an Info.plist of its own. Signed with MAC_SIGN_IDENTITY (CI: still.fail's,
# imported by .github/mac_signing.py), else ad hoc; checked with codesign's strict verify. Signed with a Developer ID,
# it is notarized together with its DMG in a single pass (mac-dmg.sh -> mac_signing.py notarize --best-effort-staple,
# or mac_signing.py notarize --no-staple on the app when STILLFAIL_SKIP_DMG=1): Apple notarizes both the DMG and inner .app
# by CDHash in one round-trip, and stapling the DMG is best-effort (retried then downgraded to a warning on transient
# CloudKit errors so Gatekeeper falls back to online ticket lookup without breaking releases).
#   pion/app/scripts/mac-app.sh            build and bundle it, then sign it (below)
#   pion/app/scripts/mac-app.sh build      build and bundle it only (signed ad hoc)
#   pion/app/scripts/mac-app.sh sign       sign it (MAC_SIGN_IDENTITY, else ad hoc), check it, zip it:
#                                           out/mac/stillfail-mbui-<n>-arm64-mac.zip (CI: under .github/mac_signing.py,
#                                           which holds the signing lock only for this)
# The oldest macOS it runs on: still.fail's desktop app's (Electron's: 12.0), MACOSX_DEPLOYMENT_TARGET for clang and
# cargo alike, and its Info.plist's LSMinimumSystemVersion; an object built for a newer one fails the build.
# INVAR_BUILD: the build's number (default git rev-list --count HEAD of still.fail). The core's one part is
# scripts/core.sh's shell-apple: the shell as still.fail's natives have it for its sources.
set -eo pipefail
# (a command that fails with nothing said, said by where it was: main 199e1d03's desktop stopped between the build and
# the signing with no word, 41399442984, 2026-11-02)
trap 'echo "mac-app.sh: line $LINENO failed ($?): $BASH_COMMAND" >&2' ERR
D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$D/env.sh"
cd "$A"
now() { python3 -c 'import time;print(time.time())'; }
secs() { python3 -c "print(f'{$(now)-$1:.1f}')"; }
N=${INVAR_BUILD:-$(git -C "$SF_SRC" rev-list --count HEAD 2>/dev/null || echo 1)}
# STILLFAIL_VARIANT, which app it is built as (as Android's apk.json variants are): preview (the default) still.fail preview, an app
# beside still.fail's desktop app (fail.still.mbui, its feed mac/mbui); stable and beta still.fail's desktop app itself,
# to take its place: Electron's ids, names and links (apps/desktop/package.json, build.sh), so that app's updater takes
# it and it keeps that app's data, sign-in and sealed keys where they were (pion/app/packages/stillfail_host
# stillfail_host_apple.m, core_secure_apple.m, pion/app/native/electron_sealed.h); their feed mac (the beta's core asks mac/beta, as still.fail's beta builds do). The
# beta's core and still.fail preview's are a beta's (STILLFAIL_APP_BETA): builds of every commit, the test channel's.
VARIANT=${STILLFAIL_VARIANT:-preview}
case ${STILLFAIL_UI:-pion} in pion) ;; *) echo "mac-app.sh: the UI is pion's alone, not $STILLFAIL_UI" >&2; exit 1 ;; esac
# STILLFAIL_CORE: pion alone. Its files where stillfail_host_apple.m says: the app's id's own (Application
# Support/<id>/core), still.fail's desktop app's ids at that app's (still.fail, youdid.wtf), so an installed app's data,
# sign-in and sealed keys stay where they were.
STILLFAIL_CORE=${STILLFAIL_CORE:-pion}
[ "$STILLFAIL_CORE" = pion ] || { echo "mac-app.sh: STILLFAIL_CORE is pion alone, not $STILLFAIL_CORE" >&2; exit 1; }
load_variant() {
  local meta meta_py VARIANT_APP_ID VARIANT_APP_NAME STILLFAIL_EXECUTABLE STILLFAIL_APP_VERSION STILLFAIL_VARIANT \
    STILLFAIL_RUNTIME STILLFAIL_MODULE_DIR STILLFAIL_ENTRY VARIANT_SCHEMES STILLFAIL_UPDATE_FEED STILLFAIL_UPDATE_CHANNEL \
    STILLFAIL_ENV_KV STILLFAIL_MAC_MIN_VERSION STILLFAIL_WIN_INSTALL_DIR STILLFAIL_WIN_COMPANY
  # (variants.json read as its packager read it: the variant deep-merged over the top level, the same defaults, env sorted
  # into k=v;k=v, schemes joined by commas, for the fields read below; the program in a file of its own, as macOS's bash
  # 3.2 cannot parse a heredoc inside $( ): check-shell-syntax.py)
  meta_py=$(mktemp "${TMPDIR:-/tmp}/mac-app-variant.XXXXXX")
  cat > "$meta_py" <<'PY'
import json, shlex, sys
root = json.load(open(sys.argv[1]))
v = root.get("variants", {}).get(sys.argv[2])
if not isinstance(v, dict):
    sys.exit(1)
def merge(b, o):
    if isinstance(b, dict) and isinstance(o, dict):
        out = dict(b)
        for k, x in o.items():
            out[k] = merge(out[k], x) if k in out else x
        return out
    return o
m = merge({k: x for k, x in root.items() if k != "variants"}, v)
def obj(k):
    return m.get(k) or {}
env = m.get("env") or {}
for k, x in [
    ("VARIANT_APP_ID", m.get("appId", "")),
    ("VARIANT_APP_NAME", m.get("name", "")),
    ("STILLFAIL_EXECUTABLE", m.get("executable", "")),
    ("VARIANT_SCHEMES", ",".join(m.get("urlSchemes") or [])),
    ("STILLFAIL_UPDATE_FEED", obj("updater").get("feed", "")),
    ("STILLFAIL_ENV_KV", ";".join(f"{k}={env[k]}" for k in sorted(env))),
    ("STILLFAIL_MAC_MIN_VERSION", obj("macos").get("minVersion", "13.0")),
    ("STILLFAIL_WIN_INSTALL_DIR", obj("windows").get("installDir", "")),
]:
    print(f"{k}={shlex.quote(x)}")
PY
  meta=$(python3 "$meta_py" "$A/variants.json" "$VARIANT") || {
    rm -f "$meta_py"
    echo "mac-app.sh: STILLFAIL_VARIANT is preview, stable, beta, monoid or monoid-beta, not $VARIANT" >&2
    exit 1
  }
  rm -f "$meta_py"
  eval "$meta"
  ID=$VARIANT_APP_ID
  NAME=$VARIANT_APP_NAME
  # its program: built in the Electron app's place, named as that app's is (its name): the Electron app's updater
  # (Squirrel.Mac) names the bundle it puts in place after the new one's program, and would leave the app renamed
  EXE=$STILLFAIL_EXECUTABLE
  FEED=$STILLFAIL_UPDATE_FEED
  ZIP_NAME=$STILLFAIL_WIN_INSTALL_DIR
  ENV_KV=$STILLFAIL_ENV_KV
  MAC_MIN_VERSION=$STILLFAIL_MAC_MIN_VERSION
  OWN=
  case ";$ENV_KV;" in *";INVAR_OWN=1;"*) OWN=1 ;; esac
  # (its Helper is named as its product's stations name theirs: scripts/native.ts HELPER_APPS)
  case $VARIANT in monoid*) HELPER_NAME="monoid Helper" ;; *) HELPER_NAME="still.fail Helper" ;; esac
  SCHEMES=()
  if [ -n "$VARIANT_SCHEMES" ]; then
    IFS=, read -r -a SCHEMES <<< "$VARIANT_SCHEMES"
  fi
}
# (sourced with STILLFAIL_IN_MAC_APP_SH=1, test/app-nomoon-fallbacks.test.ts: load_variant alone, nothing built)
if [ "${STILLFAIL_IN_MAC_APP_SH:-}" = 1 ]; then return 0 2>/dev/null || exit 0; fi
load_variant
# STILLFAIL_MAC_OUT: another directory in out/mac's place, for a second variant signed beside the first
# on one machine at once (pipeline.yml's desktop: monoid's beside still.fail's), sharing none of their files.
OUT=${STILLFAIL_MAC_OUT:-$A/out/mac}
OUT=${OUT%/}
APPDIR="$OUT/$NAME.app"
ZIP=$OUT/$ZIP_NAME-$N-arm64-mac.zip
DMG=$OUT/$ZIP_NAME-$N-arm64-mac.dmg
mkdir -p "$OUT"
t0=$(now)
export MACOSX_DEPLOYMENT_TARGET=${MACOSX_DEPLOYMENT_TARGET:-$MAC_MIN_VERSION}
# newer_macos: what the link said was built for a newer macOS than the app's (the build's log), but libghostty-vt's
# objects (link-stillfail.sh: the app's terminals), which zig builds for macOS 13.0 whatever older target it is given
# (its floor; native.ts asks 11.0) and which call only what macOS 12's libSystem has (getenv, mmap, sysctlbyname, ...)
newer_macos() {
  grep -E "built for newer '?macOS'? version" "$OUT/build.log" | grep -v '/libghostty-vt\.a\[' | head -5
}
# what was built for another one goes (the core's objects, the shell's .a: their keys do not hold it), and the Rust
# shell builds in a target of its own for it; only by a build of its own (not `sign`, nor STILLFAIL_MAC_FROM's renaming, which
# read none of it: two of those at once write nothing they share)
if [ "${1:-build}" != sign ] && [ -z "${STILLFAIL_MAC_FROM:-}" ] && [ "$(cat out/.macos-min 2>/dev/null)" != "$MACOSX_DEPLOYMENT_TARGET" ]; then
  rm -rf out/core/aarch64-apple-darwin out/pion-ui/macos
  mkdir -p out && echo "$MACOSX_DEPLOYMENT_TARGET" > out/.macos-min
fi
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$A/out/core-target}-macos$MACOSX_DEPLOYMENT_TARGET

# the app's core, as its bundle has it: the Pion core's, nothing of Hermes in any of its programs
core_of_bundle() {
  local app=$1 f progs=()
  # (every program it carries, its name whole: the bundle's own has a space in it)
  while IFS= read -r f; do progs+=("$f"); done < <(find "$app/Contents/MacOS" "$app/Contents/Helpers" "$app/Contents/Frameworks" -type f -perm -u+x 2>/dev/null)
  [ "${#progs[@]}" -gt 0 ] || { echo "mac-app.sh: $app carries no program" >&2; return 1; }
  sh "$D/check-zero-hermes.sh" macos "$app" "${progs[@]}" || return 1
}
skydive_entitlements() {
  local out_plist=$1
  # (plistlib writes the dotted entitlement key literally; plutil -insert splits dots into a nested key path)
  python3 -c 'import plistlib, sys
with open(sys.argv[1], "wb") as f:
    plistlib.dump({"com.apple.security.device.audio-input": True}, f)
' "$out_plist"
}
sign() {
  local t=$(now)
  core_of_bundle "$APPDIR" || exit 1
  # signed: still.fail's identity, else ad hoc; what it carries first. A Developer ID's signature
  # is what notarization takes: the hardened runtime and Apple's timestamp.
  local how=(--timestamp=none)
  case "${MAC_SIGN_IDENTITY:-}" in "Developer ID Application:"*) how=(--options runtime --timestamp) ;; esac
  local app=("${how[@]}")
  local skydive_sign=("${how[@]}")
  case "${MAC_SIGN_IDENTITY:-}" in "Developer ID Application:"*)
    skydive_entitlements "$OUT/entitlements.plist"
    app+=(--entitlements "$OUT/entitlements.plist")
    skydive_sign+=(--entitlements "$OUT/entitlements.plist") ;;
  esac
  [ ! -d "$APPDIR/Contents/Frameworks/Squirrel.framework" ] ||
    codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${how[@]}" "$APPDIR/Contents/Frameworks/Squirrel.framework"
  [ ! -x "$APPDIR/Contents/Helpers/stillfail-updater" ] ||
    codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${how[@]}" "$APPDIR/Contents/Helpers/stillfail-updater"
  # (AirDrop's OpenDropKit, as the updater: the hardened runtime and the timestamp notarization takes, nothing more)
  [ ! -x "$APPDIR/Contents/Resources/opendropkit" ] ||
    codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${how[@]}" "$APPDIR/Contents/Resources/opendropkit"
  # Sign standalone SkydiveHost (audio-input entitlement on Developer ID).
  [ ! -x "$APPDIR/Contents/Helpers/SkydiveHost" ] ||
    codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${skydive_sign[@]}" "$APPDIR/Contents/Helpers/SkydiveHost"
  # still.fail Helper as the station's release signs its own (.github/sign-station.sh): one identity, so what macOS
  # granted the one copy they share stays whichever of them put it there.
  local helper="$APPDIR/Contents/Helpers/$HELPER_NAME.app" hs=("${how[@]}")
  case "${MAC_SIGN_IDENTITY:-}" in "Developer ID Application:"*) hs+=(--entitlements "$SF_SRC/station/native/helper/entitlements.plist") ;; esac
  if [ -d "$helper" ]; then
    codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${how[@]}" --identifier fail.still.agent-desktop "$helper/Contents/MacOS/agent-desktop"
    codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${how[@]}" --identifier fail.still.agent-desktop-macos-helper "$helper/Contents/MacOS/agent-desktop-macos-helper"
    codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${hs[@]}" --identifier fail.still.helper "$helper"
    case "${MAC_SIGN_IDENTITY:-}" in "Developer ID Application:"*) . "$D/helper-signature.sh" && helper_signature "$helper" || exit 1 ;; esac
  fi
  # (what the notary opens of its Resources: the station's own programs)
  case "${MAC_SIGN_IDENTITY:-}" in "Developer ID Application:"*)
    [ ! -f "$APPDIR/Contents/Resources/station/station.tar" ] ||
      bash "$D/mac-sign-station-tar.sh" "$APPDIR/Contents/Resources/station/station.tar"
    ;;
  esac
  # (the hardened runtime keeps the microphone from the app unless it says it takes it: a screen's 麦克风)
  codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${app[@]}" "$APPDIR"
  codesign --verify --deep --strict --verbose=2 "$APPDIR" 2>&1 | sed 's/^/codesign: /'
  codesign -dvv "$APPDIR" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Signature|Format)=' | sed 's/^/codesign: /'
  rm -f "$ZIP" "$DMG"
  # Keep ZIP compression off the DMG's cores until notarization. Neither path staples the app.
  local zip_pid zip_status=0 dmg_status=0 zip_gate_dir= zip_gate=
  if [ -z "${STILLFAIL_SKIP_DMG:-}" ]; then
    zip_gate_dir=$(mktemp -d "$OUT/.zip-go.XXXXXX")
    zip_gate=$zip_gate_dir/go
    mkfifo "$zip_gate"
    # Hold both ends so neither the early signal nor the fallback waits for a reader.
    exec 7<>"$zip_gate"
  fi
  (
    if [ -n "$zip_gate" ]; then
      IFS= read -r _ <&7 || true
      exec 7<&-
    fi
    cd "$OUT" && ditto -c -k --sequesterRsrc --keepParent "$NAME.app" "$(basename "$ZIP")"
  ) &
  zip_pid=$!
  if [ -z "${STILLFAIL_SKIP_DMG:-}" ]; then
    # Single-pass Apple notarization: mac-dmg.sh builds, signs, and submits the .dmg (containing the signed .app)
    # to notarytool once, which notarizes both the .dmg and inner .app by CDHash in one round-trip, then staples the .dmg.
    SF_MAC_DMG_COMPRESS_DONE_FIFO="$zip_gate" SF_SRC="$SF_SRC" bash "$D/mac-dmg.sh" "$APPDIR" "$DMG" "$NAME" || dmg_status=$?
    printf 'go\n' >&7  # Also release the ZIP if the helper exited before signaling.
  else
    case "${MAC_SIGN_IDENTITY:-}" in "Developer ID Application:"*) python3 "$SF_SRC/.github/mac_signing.py" notarize "$APPDIR" --no-staple || dmg_status=$? ;; esac
  fi
  # release.sh checks Gatekeeper on the extracted app in zip_pid beside dmg_pid when STILLFAIL_DEFER_APP_SPCTL=1.
  [ "${STILLFAIL_DEFER_APP_SPCTL:-}" = 1 ] || spctl --assess --type execute -vv "$APPDIR" 2>&1 | sed 's/^/spctl: /' || true
  wait "$zip_pid" || zip_status=$?
  if [ -n "$zip_gate" ]; then
    exec 7<&-
    rm -rf "$zip_gate_dir"
  fi
  if [ "$zip_status" != 0 ]; then
    rm -f "$ZIP"
    return "$zip_status"
  fi
  [ "$dmg_status" = 0 ] || return "$dmg_status"
  echo "mac-app.sh: $(basename "$ZIP") $(wc -c < "$ZIP" | tr -d ' ') bytes, signed and zipped in $(secs $t) s"
}
if [ "${1:-build}" = sign ]; then
  [ -d "$APPDIR" ] || { echo "mac-app.sh: no app (mac-app.sh build)" >&2; exit 1; }
  sign
  exit 0
fi

case $VARIANT in beta | monoid-beta) FACE=beta ;; *) FACE=stable ;; esac
if [ -n "${STILLFAIL_MAC_FROM:-}" ]; then
  # Another variant's app of this build, signed or not (its .app, or its zip), made this one: the program, its helpers
  # and the icon are the same bytes whichever app they are in (what a variant is, is its Info.plist,
  # its program's name and its updater's id, below), so monoid's apps are still.fail's, renamed, not built again. Its
  # face (stable or beta) has to be this one's: the icon is not made again.
  t2=$(now)
  from=$STILLFAIL_MAC_FROM
  if [ -f "$from" ]; then
    rm -rf "$OUT/from" && mkdir -p "$OUT/from" && ditto -x -k "$from" "$OUT/from"
    from=$(find "$OUT/from" -maxdepth 1 -name '*.app' | head -1)
  fi
  [ -d "$from/Contents" ] || { echo "mac-app.sh: no app in $STILLFAIL_MAC_FROM" >&2; exit 1; }
  if [ "${STILLFAIL_SKIP_BUILD_HERMES_CHECK:-}" != 1 ]; then
    core_of_bundle "$from" || { echo "mac-app.sh: $STILLFAIL_MAC_FROM is not an app on the Pion core" >&2; exit 1; }
  fi
  their_id=$(plutil -extract CFBundleIdentifier raw "$from/Contents/Info.plist")
  their_build=$(plutil -extract CFBundleVersion raw "$from/Contents/Info.plist")
  [ "$their_build" = "$N" ] || { echo "mac-app.sh: $STILLFAIL_MAC_FROM is build $their_build, not $N" >&2; exit 1; }
  case $their_id in *.beta) their_face=beta ;; *) their_face=stable ;; esac
  [ "$their_face" = "$FACE" ] || { echo "mac-app.sh: $STILLFAIL_MAC_FROM ($their_id) has the $their_face face, not $FACE" >&2; exit 1; }
  rm -rf "$APPDIR" "$ZIP" "$DMG"
  if ! cp -cR "$from" "$APPDIR" 2>/dev/null; then
    rm -rf "$APPDIR"
    ditto "$from" "$APPDIR"
  fi
  rm -rf "$OUT/from" "$APPDIR/Contents/_CodeSignature"
  their_exe=$(plutil -extract CFBundleExecutable raw "$APPDIR/Contents/Info.plist")
  [ "$their_exe" = "$EXE" ] || mv "$APPDIR/Contents/MacOS/$their_exe" "$APPDIR/Contents/MacOS/$EXE"
  BIN=$APPDIR/Contents/MacOS/$EXE
  SQUIRREL=$APPDIR/Contents/Frameworks/Squirrel.framework
  if [ -n "$OWN" ] && [ -d "$SQUIRREL" ]; then
    plutil -replace CFBundleIdentifier -string "$ID.shipit" "$SQUIRREL/Versions/A/Resources/Info.plist"
  else
    [ -z "$OWN" ] || { echo "mac-app.sh: $STILLFAIL_MAC_FROM has no updater (Squirrel.framework)" >&2; exit 1; }
    rm -rf "$SQUIRREL"
  fi
  [ -x "$APPDIR/Contents/Helpers/stillfail-updater" ] || { echo "mac-app.sh: $STILLFAIL_MAC_FROM has no Contents/Helpers/stillfail-updater" >&2; exit 1; }
  # Its Helper renamed too, as native.ts makes each product's: the same but for the names in its Info.plist, its
  # identifier kept (what macOS keeps grants by); `sign` signs it again.
  for theirs in "$APPDIR/Contents/Helpers/"*" Helper.app"; do
    [ -d "$theirs" ] && [ "$(basename "$theirs")" != "$HELPER_NAME.app" ] || continue
    python3 -c 'import sys
p, old, new = sys.argv[1:]
text = open(p, encoding="utf-8").read()
assert old in text, p + " does not say " + old
open(p, "w", encoding="utf-8").write(text.replace(old, new))' "$theirs/Contents/Info.plist" "$(basename "$theirs" " Helper.app")" "${HELPER_NAME% Helper}"
    mv "$theirs" "$APPDIR/Contents/Helpers/$HELPER_NAME.app"
  done
  echo "mac-app.sh: $NAME.app from $their_id's ($(basename "$STILLFAIL_MAC_FROM"))"
else
  # the app with the core's one part: its Rust shell (linked in).
  # (Not `core.sh shell` first when the .a was missing: that built the shell with cargo, past its prebuilt part, on
  # every CI run whose Actions cache of out/core missed: 253 s of 427, 2026-10-24, 40069429045.)
  BIN=$A/out/pion-ui/macos/stillfail
  # (STILLFAIL_BUILT: the app this job's build made just before, taken as it is)
  if [ "${STILLFAIL_BUILT:-}" = 1 ] && [ -f "$BIN" ]; then
    echo "mac-app.sh: the app as this job's build made it (STILLFAIL_BUILT), not built again"
  else
    # the shell's .a and what it links of the system, nothing of Hermes
    { bash "$D/core.sh" shell-apple aarch64-apple-darwin &&
      shell_libs=$(bash "$D/core.sh" shell-libs aarch64-apple-darwin) &&
      # shellcheck disable=SC2086 # the shell's link line, a word each
      STILLFAIL_CORE=pion sh "$A/scripts/link-stillfail.sh" macos "$BIN" out/core/aarch64-apple-darwin/libstillfail_shell.a $shell_libs
    } > "$OUT/build.log" 2>&1 || { tail -40 "$OUT/build.log"; exit 1; }
    if [ -n "$(newer_macos)" ]; then
      newer_macos >&2
      echo "mac-app.sh: something was built for a newer macOS than $MACOSX_DEPLOYMENT_TARGET" >&2; exit 1
    fi
    grep -E '^(shell|OK|Built|Linked)' "$OUT/build.log" | cut -c1-220 | head -20 || true
  fi
  t2=$(now)

  # the icon, the app's own (still.fail's face; youdid.wtf's under its tape; still.fail preview's still.fail's), made once
  # for each version of its script: an Icon Composer document whose tile and face are each appearance's own (the black
  # face, the white one on a dark system), compiled by actool into the app's Assets.car, which macOS 26 draws as the
  # system's appearance is, the app open or not; and the black face's .icns for the macOS before (CFBundleIconFile).
  # actool knows .icon from Xcode 26: the newest Xcode's that does, whichever is selected.
  ICON=$OUT/AppIcon-$(shasum -a 256 "$D/mac-icon.swift" | cut -c1-12)-$FACE
  [ -f "$ICON.icns" ] || swift "$D/mac-icon.swift" "$FACE" "$ICON.icns" > /dev/null
  if [ ! -f "$ICON.assets/Assets.car" ]; then
    ACTOOL=
    for dev in "$(xcode-select -p)" $(ls -d /Applications/Xcode*.app/Contents/Developer 2>/dev/null | sort -rV); do
      v=$(DEVELOPER_DIR=$dev xcrun actool --version 2>/dev/null | awk -F'[<>.]' '/short-bundle-version/ { getline; print $3 }') || true
      if [ "${v:-0}" -ge 26 ] 2>/dev/null; then ACTOOL=$dev; break; fi
    done
    [ -n "$ACTOOL" ] || { echo "mac-app.sh: no Xcode 26 or later's actool here, to compile the app's icon" >&2; exit 1; }
    # (the document named as the icon it is: actool compiles nothing for a name it is not)
    rm -rf "$ICON.assets" && mkdir -p "$ICON.assets"
    swift "$D/mac-icon.swift" --icon "$FACE" "$ICON.assets/AppIcon.icon" > /dev/null
    DEVELOPER_DIR=$ACTOOL xcrun actool "$ICON.assets/AppIcon.icon" --compile "$ICON.assets" --app-icon AppIcon --platform macosx \
      --target-device mac --minimum-deployment-target "$MACOSX_DEPLOYMENT_TARGET" \
      --output-partial-info-plist "$ICON.assets/partial.plist" > "$ICON.assets/actool.log" 2>&1 \
      && [ -f "$ICON.assets/Assets.car" ] || { cat "$ICON.assets/actool.log" >&2; rm -rf "$ICON.assets"; exit 1; }
  fi

  rm -rf "$APPDIR" "$ZIP" "$DMG"
  mkdir -p "$APPDIR/Contents/MacOS" "$APPDIR/Contents/Resources" "$APPDIR/Contents/Frameworks" "$APPDIR/Contents/Helpers"
  cp "$BIN" "$APPDIR/Contents/MacOS/$EXE"
  if [ -n "${DESKTOP_MAC_SYMMAP_DIR:-}" ]; then
    symmap="$DESKTOP_MAC_SYMMAP_DIR/desktop-mac-$VARIANT-darwin-arm64.nm.gz"
    # Chain with && inside the subshell because bash ignores set -e inside `if ! ( ... )`.
    if ! (
      set -euo pipefail
      mkdir -p "$DESKTOP_MAC_SYMMAP_DIR" &&
        LC_ALL=C nm -n "$BIN" | gzip -n -c > "$symmap.tmp" &&
        mv -f "$symmap.tmp" "$symmap"
    ); then
      rm -f "$symmap.tmp" || true
      echo "mac-app.sh: warning: failed to generate symbol map $symmap; continuing build" >&2
    fi
    uuidfile="$DESKTOP_MAC_SYMMAP_DIR/desktop-mac-$VARIANT-darwin-arm64.uuid"
    # Keep UUID capture in its own subshell so a missing or failing dwarfdump does not affect the symbol map.
    # Run dwarfdump on the basename from its directory so the output omits runner absolute paths.
    if ! (
      set -euo pipefail
      mkdir -p "$DESKTOP_MAC_SYMMAP_DIR" &&
        bin_dir=$(dirname "$BIN") &&
        bin_base=$(basename "$BIN") &&
        (cd "$bin_dir" && dwarfdump --uuid "$bin_base") > "$uuidfile.tmp" &&
        mv -f "$uuidfile.tmp" "$uuidfile"
    ); then
      rm -f "$uuidfile.tmp" || true
      echo "mac-app.sh: warning: failed to capture binary UUID $uuidfile; continuing build" >&2
    fi
  fi
  # Only the copies in the app are trimmed, before signing: the build keeps its symbols for diagnostics.
  strip -S -x "$APPDIR/Contents/MacOS/$EXE"
  # Bundled crash-safe Pion updater helper (pion/updater -> Contents/Helpers/stillfail-updater), cached by input hash.
  # CI restores the helper inline in `desktop-build` (or prebuilds it in `desktop-updater-mac` when updater or
  # station-toolchain inputs change) and passes `INVAR_UPDATER_BIN` to skip local hashing.
  if [ -n "${INVAR_UPDATER_BIN:-}" ] && [ -x "$INVAR_UPDATER_BIN" ]; then
    UPDATER_BIN="$INVAR_UPDATER_BIN"
  else
    UPDATER_HASH=$({
      printf '%s\n' "$MACOSX_DEPLOYMENT_TARGET"
      cat "$SF_SRC/pion/station/TOOLCHAIN" "$SF_SRC/pion/station/scripts/ensure-pionc.sh" \
        "$SF_SRC/pion/updater/pion.toml" "$SF_SRC/pion/updater/pion.lock" \
        "$SF_SRC/pion/updater/scripts/build.sh" \
        "$SF_SRC/pion/updater/packages/updater_cli/pion.toml" \
        "$SF_SRC/pion/base/packages/base_codec/pion.toml" \
        "$SF_SRC/pion/base/packages/base_codec/src"/*.pion \
        "$SF_SRC/pion/updater/packages/updater_cli/src"/*.pion
    } | shasum -a 256 | cut -c1-12)
    UPDATER_BIN="$OUT/stillfail-updater-$UPDATER_HASH"
    if [ ! -x "$UPDATER_BIN" ]; then
      # The updater has its own compiler (pion/station/TOOLCHAIN): the app's, which CI exports, refuses its natives.
      env -u PIONC -u PION_QBE -u PION_RT_SRC -u PION_RT_DIR -u PION_RT_LIB -u PION_TOOLCHAIN_DIR -u PION_TOOLCHAIN_FILE \
        PION_REQUIRE_PINNED=1 \
        bash "$SF_SRC/pion/updater/scripts/build.sh" darwin-arm64 "$UPDATER_BIN.tmp" > "$OUT/updater-build.log" 2>&1 \
        || { tail -40 "$OUT/updater-build.log" >&2; rm -f "$UPDATER_BIN.tmp"; exit 1; }
      mv "$UPDATER_BIN.tmp" "$UPDATER_BIN"
    fi
  fi
  UPDATER_MINOS=$(otool -l "$UPDATER_BIN" | awk '/LC_BUILD_VERSION/ { b = 1 } b && $1 == "minos" && m == "" { m = $2 } END { print m }')
  [ "$UPDATER_MINOS" = "$MACOSX_DEPLOYMENT_TARGET" ] || {
    echo "mac-app.sh: stillfail-updater linked for macOS $UPDATER_MINOS, not $MACOSX_DEPLOYMENT_TARGET" >&2
    exit 1
  }
  cp "$UPDATER_BIN" "$APPDIR/Contents/Helpers/stillfail-updater"
  # The station it carries (Contents/Resources/station), run where the machine has none (native/station_own.h):
  # its channel's published release. A preview's is the test channel's. STILLFAIL_NO_STATION=1: none (a check's app).
  if [ "${STILLFAIL_NO_STATION:-}" != 1 ]; then
    case $VARIANT in stable | monoid) channel=stable ;; *) channel=beta ;; esac
    (cd "$SF_SRC" && node scripts/app-station.ts "$APPDIR/Contents/Resources/station" darwin-arm64 "$channel") || exit 1
  fi
  chmod 0755 "$APPDIR/Contents/Helpers/stillfail-updater"
  # Bundle pinned Skydive helper (v0.2.4) anonymously into Contents/Helpers unless opted out.
  if [ "${STILLFAIL_NO_SKYDIVE:-}" != 1 ]; then
    skydive_stage=$(mktemp -d "$OUT/.skydive.XXXXXX")
    if ! bash "$D/fetch-skydive.sh" darwin-arm64 "$skydive_stage"; then
      rm -rf "$skydive_stage"
      exit 1
    fi
    mv "$skydive_stage/SkydiveHost" "$APPDIR/Contents/Helpers/SkydiveHost"
    chmod 0755 "$APPDIR/Contents/Helpers/SkydiveHost"
    # Keep non-code notices in Contents/Resources/ so Contents/Helpers/ passes `codesign --verify --strict`.
    if [ -f "$skydive_stage/THIRD_PARTY_NOTICES" ]; then
      mkdir -p "$APPDIR/Contents/Resources/skydive"
      mv "$skydive_stage/THIRD_PARTY_NOTICES" "$APPDIR/Contents/Resources/skydive/THIRD_PARTY_NOTICES"
      chmod 0644 "$APPDIR/Contents/Resources/skydive/THIRD_PARTY_NOTICES"
    fi
    rm -rf "$skydive_stage"
    # (its release keeps local symbols; signed again below)
    strip -S -x "$APPDIR/Contents/Helpers/SkydiveHost"
  fi
  # still.fail Helper (station/native/helper), which runs QCC with what macOS grants it: the app puts this copy where a
  # person's programs share one (its Install.swift) and never runs it here, inside itself. None beside no Skydive.
  if [ "${STILLFAIL_NO_SKYDIVE:-}" != 1 ]; then
    HELPER_DIR=$(cd "$SF_SRC" && node scripts/native.ts path helper darwin-arm64) || exit 1
    ditto "$HELPER_DIR/$HELPER_NAME.app" "$APPDIR/Contents/Helpers/$HELPER_NAME.app"
  fi
  # Built in the Electron app's place: what that app's updater runs out of the app it has put in place to open it
  # (pion/app/macos/shipit.c), where it runs it: Frameworks/Squirrel.framework/Resources/ShipIt, here the framework's program
  SQUIRREL=$APPDIR/Contents/Frameworks/Squirrel.framework
  if [ -n "$OWN" ]; then
    mkdir -p "$SQUIRREL/Versions/A/Resources"
    clang -O2 -mmacosx-version-min="$MACOSX_DEPLOYMENT_TARGET" -o "$SQUIRREL/Versions/A/Squirrel" macos/shipit.c
    ln -s ../Squirrel "$SQUIRREL/Versions/A/Resources/ShipIt"
    # (written in one go, as the app's below)
    python3 -c 'import plistlib, sys; id, n, out = sys.argv[1:]
plistlib.dump({"CFBundleIdentifier": id + ".shipit", "CFBundleExecutable": "Squirrel", "CFBundleName": "Squirrel",
  "CFBundlePackageType": "FMWK", "CFBundleInfoDictionaryVersion": "6.0", "CFBundleShortVersionString": "0.1." + n,
  "CFBundleVersion": n}, open(out, "wb"), fmt=plistlib.FMT_XML)' "$ID" "$N" "$SQUIRREL/Versions/A/Resources/Info.plist"
    ln -s A "$SQUIRREL/Versions/Current"
    ln -s Versions/Current/Squirrel "$SQUIRREL/Squirrel"
    ln -s Versions/Current/Resources "$SQUIRREL/Resources"
  fi
  cp "$ICON.icns" "$APPDIR/Contents/Resources/AppIcon.icns"
  cp "$ICON.assets/Assets.car" "$APPDIR/Contents/Resources/Assets.car"
  # AirDrop (packages/stillfail_host/native/stillfail_airdrop_mac.m): the OpenDropKit release macos/opendropkit-release.json
  # pins (scripts/opendropkit.py, held to its SHA-256; OPENDROPKIT_RELEASE_TOKEN reads the private repo's release), its
  # program and licence in Resources, signed with the app (sign: no entitlement of its own, its anonymous mode needs
  # none). Without it the app shows no AirDrop at all: refused where the token is given (CI's builds) or
  # STILLFAIL_OPENDROPKIT=required, left out with STILLFAIL_OPENDROPKIT=off.
  if [ "${STILLFAIL_OPENDROPKIT:-}" != off ]; then
    if odk=$(python3 "$D/opendropkit.py" fetch "$OUT/opendropkit"); then
      cp "$odk/opendropkit" "$APPDIR/Contents/Resources/opendropkit"
      cp "$odk/OpenDropKit-LICENSE" "$APPDIR/Contents/Resources/OpenDropKit-LICENSE"
      chmod 0755 "$APPDIR/Contents/Resources/opendropkit"
      lipo -archs "$APPDIR/Contents/Resources/opendropkit" | grep -qw arm64 ||
        { echo "mac-app.sh: OpenDropKit's opendropkit is no arm64 program" >&2; exit 1; }
    elif [ -n "${OPENDROPKIT_RELEASE_TOKEN:-}" ] || [ "${STILLFAIL_OPENDROPKIT:-}" = required ]; then
      echo "mac-app.sh: no OpenDropKit release to carry (macos/opendropkit-release.json)" >&2
      exit 1
    else
      echo "mac-app.sh: no OpenDropKit release to carry (no OPENDROPKIT_RELEASE_TOKEN for AFK-surf/OpenDropKit): built without AirDrop" >&2
    fi
  fi
fi
# the oldest macOS the program runs on, as it was linked: the one asked for
# (awk reads otool's output to its end: one that stopped at the first minos left otool writing into a closed pipe,
# which pipefail took for a failure now and then: main 199e1d03 and 40c02d09's desktop, 41408771483, 2026-11-02)
MINOS=$(otool -l "$BIN" | awk '/LC_BUILD_VERSION/ { b = 1 } b && $1 == "minos" && m == "" { m = $2 } END { print m }')
[ "$MINOS" = "$MACOSX_DEPLOYMENT_TARGET" ] || { echo "mac-app.sh: linked for macOS $MINOS, not $MACOSX_DEPLOYMENT_TARGET" >&2; exit 1; }
PLIST=$APPDIR/Contents/Info.plist
# Info.plist and each language's InfoPlist.strings (mac-info-plist.py, tested by test/mac-info-plist.test.ts).
rm -f "$PLIST"
ID=$ID NAME=$NAME VARIANT=$VARIANT EXE=$EXE N=$N MINOS=$MINOS FEED=$FEED ENV_KV=$ENV_KV \
  python3 "$D/mac-info-plist.py" "$APPDIR" "${SCHEMES[@]}"
plutil -lint "$PLIST" > /dev/null
# the Pion core's app: nothing of Hermes in the bundle, its program loading and naming none
if [ "${STILLFAIL_SKIP_BUILD_HERMES_CHECK:-}" != 1 ]; then
  core_of_bundle "$APPDIR" || exit 1
fi

# A standalone build can be opened ad hoc. beta.sh immediately runs `sign` on its release bundle: do not first
# sign the same frameworks and app ad hoc only to replace those signatures there.
if [ "${STILLFAIL_SIGN_AFTER_BUILD:-}" != 1 ]; then
  [ -z "$OWN" ] || codesign --force --sign - --timestamp=none "$SQUIRREL"
  [ ! -x "$APPDIR/Contents/Helpers/stillfail-updater" ] ||
    codesign --force --sign - --timestamp=none "$APPDIR/Contents/Helpers/stillfail-updater"
  [ ! -x "$APPDIR/Contents/Resources/opendropkit" ] ||
    codesign --force --sign - --timestamp=none "$APPDIR/Contents/Resources/opendropkit"
  [ ! -x "$APPDIR/Contents/Helpers/SkydiveHost" ] ||
    codesign --force --sign - --timestamp=none "$APPDIR/Contents/Helpers/SkydiveHost"
  codesign --force --sign - --timestamp=none "$APPDIR"
fi
echo "mac-app.sh: $NAME.app 0.1.$N in $(secs $t0) s: the app and the core's parts $(python3 -c "print(f'{$t2-$t0:.1f}')") s," \
  "the bundle $(secs $t2) s"
[ "${1:-}" = build ] || sign

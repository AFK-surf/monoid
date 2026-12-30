#!/bin/bash
# pion/app's packages (the pure-Pion UI on the pure-Pion core, nothing of Hermes): still.fail preview's (fail.still.mbui: the Windows and Linux apps, the build of every push to
# main), built, signed and put in the releases bucket as .github/workflows/preview.yml does; and the released and beta
# Android and Mac apps' builds for scripts/release.sh (STILLFAIL_VARIANT=stable or beta):
#   pion/app/scripts/beta.sh tools      the APK's packer (platform/apk, built where none is from its sources)
#   pion/app/scripts/beta.sh tools mac  nothing (the Mac app needs no tools of its own)
#   pion/app/scripts/beta.sh build      the APK (scripts/android.sh, VARIANT=$STILLFAIL_VARIANT: stable or beta, still.fail's
#                                        Android app's own): versionCode the build (git rev-list --count HEAD), signed
#                                        with ANDROID_DEBUG_KEYSTORE_B64 (the release key),
#                                        into $RELEASE_DIR as
#                                        android/app-<variant>.apk (scripts/android-pion.sh); stable's and beta's with
#                                        their libinvar_android.so's function symbols beside it,
#                                        android/app-<variant>.syms.xz
#   pion/app/scripts/beta.sh mac        the macOS app (scripts/mac-app.sh, STILLFAIL_VARIANT stable or beta: still.fail's
#                                        Mac app itself, in the Electron app's place), signed with still.fail's identity
#                                        (.github/mac_signing.py), zipped, into $RELEASE_DIR as mac/app-<variant>.zip
#   pion/app/scripts/beta.sh win        the Windows app's installer (scripts/win.sh setup: the build, its shell and
#                                        ghostty-vt.dll packed in it), signed, into $RELEASE_DIR as
#                                        win/stillfail-mbui-<n>-x64-win.exe and win/mbui/latest.json (carrying its .sig),
#                                        its raw form beside it (.raw.zst: what its deltas make, scripts/release.sh's);
#                                        STILLFAIL_WIN_ARCH=arm64: Windows on ARM64's (win.sh's out/setup-arm64), as
#                                        win/stillfail-mbui-<n>-arm64-win.exe on its own feed, win-arm64/mbui/latest.json
#                                        (its part, win-arm64: changed and publish below)
#   pion/app/scripts/beta.sh linux      the Linux app (scripts/linux.sh's build, its shell beside it),
#                                        with its icon and linux/install.sh, in still.fail-mbui/, into $RELEASE_DIR as
#                                        linux/stillfail-mbui-<n>-<x64|arm64>-linux.tar.gz and its machine's feed: x64's
#                                        linux/mbui/latest.json, arm64's linux-arm64/mbui/latest.json (its part, below)
#   pion/app/scripts/beta.sh changed win|win-arm64|linux|linux-arm64|ios [BEFORE_SHA]
#                                        yes when what the app is made of (APP_SRC + APP_BUILD_SCRIPTS: its code and
#                                        build scripts, not its tests, docs, CI planners or CI) changed since the build
#                                        that feed names now (or BEFORE_SHA for ios), else no: main's push makes and
#                                        puts a package only then
#   pion/app/scripts/beta.sh put-files win|win-arm64     upload and check the installer, leave the feed and receipt in $C/hand
#   pion/app/scripts/beta.sh publish-windows win|win-arm64 [JOBS]   verify that handoff on Linux, make deltas and publish
#   pion/app/scripts/beta.sh publish win|win-arm64|linux|linux-arm64
#                                        what `win` or `linux` made put (scripts/release-put.sh) with the deltas to it
#                                        from the builds before (scripts/release-deltas.ts, STILLFAIL_DELTAS_SECONDS: 60 s
#                                        at most, and no later than 35 s before the job's end, JOB_END, when it is
#                                        set; none at all when that leaves none: never a reason not to put it),
#                                        fetched back from where it is served and checked (size, SHA-256), then its
#                                        feed: https://app.still.fail/releases/latest/win-mbui (linux-mbui) is the
#                                        newest from then on
#   pion/app/scripts/beta.sh deltas-deadline [NOW]
#                                        the seconds publish gives the deltas at NOW (epoch seconds; now when none),
#                                        0 or less: none (scripts/beta-deadline-test.sh)
# Built in this checkout (WORK: pion/app): what stays between runs is the Actions cache's or the machine's (APK_CACHE:
# the APK's dependencies' dex, platform/apk's; pionc's CAS), the release in
# STILLFAIL_CACHE.
set -eo pipefail
A=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$A/../.." && pwd)
C=${STILLFAIL_CACHE:-$HOME/stillfail-ci/app}
WORK=$A
RELEASE_DIR=${RELEASE_DIR:-$C/release}
# Which core the apps run (STILLFAIL_CORE): pion alone, the Pion core's, nothing of Hermes in any app it makes or puts
# (check-zero-hermes.sh; iOS is not made here).
CORE=${STILLFAIL_CORE:-pion}
[ "$CORE" = pion ] || { echo "beta: STILLFAIL_CORE is pion alone, not $CORE" >&2; exit 1; }
# (the platform scripts this runs build the core asked)
export STILLFAIL_CORE=$CORE
ORIGIN=${STILLFAIL_ORIGIN:-https://app.still.fail}
mkdir -p "$C"
now() {
  local t
  t=$(date +%s%N 2>/dev/null || true)
  case "$t" in
    ''|*[!0-9]*) python3 -c 'import time;print(time.time())' ;;
    *)
      if [ "${#t}" -ge 16 ]; then
        echo "$t"
      else
        python3 -c 'import time;print(time.time())'
      fi ;;
  esac
}
secs() {
  local t1 t0=$1 s1 f1 s0 f0 diff_ns abs tenths
  case "$t0" in
    ''|*[!0-9]*)
      python3 -c "import time;print(f'{time.time()-$t0:.1f}')"
      return ;;
  esac
  if [ "${#t0}" -lt 16 ]; then
    python3 -c "import time;print(f'{time.time()-$t0:.1f}')"
    return
  fi
  t1=$(date +%s%N 2>/dev/null || true)
  case "$t1" in
    ''|*[!0-9]*)
      python3 -c "import time;print(f'{time.time()-$t0/1e9:.1f}')"
      return ;;
  esac
  if [ "${#t1}" -lt 16 ]; then
    python3 -c "import time;print(f'{time.time()-$t0/1e9:.1f}')"
    return
  fi
  # Nanoseconds from GNU date +%s%N: split seconds and 9-digit ns, forcing base 10 against octal leading zeros.
  s1=${t1:0:${#t1}-9}; f1=${t1:${#t1}-9}
  s0=${t0:0:${#t0}-9}; f0=${t0:${#t0}-9}
  diff_ns=$(( (10#${s1:-0} - 10#${s0:-0}) * 1000000000 + 10#${f1:-0} - 10#${f0:-0} ))
  if [ "$diff_ns" -lt 0 ]; then
    abs=$(( -diff_ns ))
    tenths=$(( (abs + 50000000) / 100000000 ))
    if [ "$tenths" -eq 0 ]; then
      printf '0.0\n'
    else
      printf -- '-%d.%d\n' $(( tenths / 10 )) $(( tenths % 10 ))
    fi
  else
    tenths=$(( (diff_ns + 50000000) / 100000000 ))
    printf '%d.%d\n' $(( tenths / 10 )) $(( tenths % 10 ))
  fi
}
summary() { [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$*" >> "$GITHUB_STEP_SUMMARY"; echo "$*"; }
setenv() { export "$1=$2"; [ -z "${GITHUB_ENV:-}" ] || echo "$1=$2" >> "$GITHUB_ENV"; }
SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}
BT=$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1 || true)
# STILLFAIL_BUILD avoids requiring full git history for build_number() in signing-only jobs (desktop);
# released() and changed() still walk commit history and require full history.
build_number() {
  if [ -n "${STILLFAIL_BUILD:-}" ]; then
    case "$STILLFAIL_BUILD" in ''|*[!0-9]*|0*) echo "beta.sh: invalid STILLFAIL_BUILD: $STILLFAIL_BUILD" >&2; return 1 ;; esac
    echo "$STILLFAIL_BUILD"
  else
    git -C "$REPO" rev-list --count HEAD
  fi
}
# What the app is made of: its code, what it is built with (the pure-Pion UI, pion/app and pion/ui, their invar pin and
# the pionc they are built with; the Wasm VM its mini-programs run on, pion/wasm_vm's package; its platforms' files, the Android host's Java and resources among them:
# pion/app/android/apk.json; the core, pion/client-core, its shell and what else of client/ and the checkout it takes;
# media's, vendor's crates), not their tests, docs, the scripts or CI (a push of those alone is no new package:
# 2026-10-21).
APP_SRC=(pion/app/packages pion/app/native pion/app/android pion/app/ios pion/app/windows pion/app/linux pion/app/macos
  pion/app/variants.json pion/app/pion.toml pion/app/pion.lock pion/app/TOOLCHAIN pion/app/TOOLCHAIN_SEED
  pion/client-core pion/base pion/rules pion/sched
  pion/ui/packages pion/ui/pion.toml pion/ui/pion.lock
  pion/plugin_registry/packages/plugin_registry pion/plugin_sdk/packages/plugin_proto
  client/shell client/i18n client/Cargo.toml client/Cargo.lock
  libs/mesh-transport media vendor
  pion/updater/packages pion/updater/scripts/build.sh pion/updater/pion.toml pion/updater/pion.lock pion/base/packages/base_codec pion/station/TOOLCHAIN pion/station/scripts/ensure-pionc.sh
  web/public/avatars/index.json
  ':(exclude,glob)**/test/**' ':(exclude,glob)**/tests/**' ':(exclude,glob)**/*_test.pion' ':(exclude,glob)**/*_wbtest.pion' ':(exclude,glob)**/*_test.c' ':(exclude,glob)**/*.test.*'
  ':(exclude,glob)**/*.md'
  ':(exclude,glob)pion/app/packages/app_state/**'
  ':(exclude,glob)pion/app/packages/sf_smoke/**'
  ':(exclude,glob)pion/app/packages/sfapp_pages_test/**'
  ':(exclude,glob)pion/app/packages/sfapp_realsize/**'
  ':(exclude,glob)pion/app/packages/sfapptest/**'
  ':(exclude,glob)pion/app/packages/sfbench/**'
  ':(exclude,glob)pion/app/packages/sffilm/**'
  ':(exclude,glob)pion/app/packages/sffixture/**'
  ':(exclude,glob)pion/app/packages/sfkept/**'
  ':(exclude,glob)pion/app/packages/sfplugin_fixture/**'
  ':(exclude,glob)pion/app/packages/sfrealsize/**'
  ':(exclude,glob)pion/app/packages/sfreplay/**'
  ':(exclude,glob)pion/app/packages/sfreplay_flows/**'
  ':(exclude,glob)pion/app/packages/sfscreens/**'
  ':(exclude,glob)pion/app/packages/sfstorybook/**'
  ':(exclude,glob)pion/app/packages/stillfail_host_rerecord/**'
  ':(exclude,glob)pion/client-core/packages/alloc_gate/**'
  ':(exclude,glob)pion/client-core/packages/live_shell_smoke/**'
  ':(exclude,glob)pion/client-core/packages/core_gate/**'
  ':(exclude,glob)pion/client-core/packages/gate_session/**'
  ':(exclude,glob)pion/client-core/packages/pc_alloc_gate/**'
  ':(exclude,glob)pion/client-core/packages/sqlite_shell/**')
# Build and packaging scripts under pion/app/scripts invoked by preview.yml and release builds
# (excludes CI planners, test runners, and weight files).
APP_BUILD_SCRIPTS=(
  pion/app/scripts/beta.sh
  pion/app/scripts/build-stillfail.sh
  pion/app/scripts/link-stillfail.sh
  pion/app/scripts/env.sh
  pion/app/scripts/core.sh
  pion/app/scripts/core-init-sym.sh
  pion/app/scripts/win.sh
  pion/app/scripts/win-compiler.sh
  pion/app/scripts/linux.sh
  pion/app/scripts/ios.sh
  pion/app/scripts/ios-bundle.sh
  pion/app/scripts/mac-app.sh
  pion/app/scripts/mac-icon.swift
  pion/app/scripts/android.sh
  pion/app/scripts/android-pion.sh
  pion/app/scripts/check-zero-hermes.sh
  pion/app/scripts/pion_git_checkouts.sh
  pion/app/scripts/waitfor.mjs
  pion/app/scripts/platform
)
# the commit PART's feed names now (versionCode n is main's nth commit); nothing when it has none
released() {
  local n
  n=$(curl -fsS --max-time 10 "$ORIGIN/releases/$1/mbui/latest.json" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["versionCode"])' 2>/dev/null || true)
  [ -z "$n" ] || git -C "$REPO" rev-list --reverse HEAD | sed -n "${n}p"
}
changed() {
  local part=$1 before=${2:-} prev
  if [ "$part" = ios ]; then
    local ios_src=(
      "${APP_SRC[@]}" "${APP_BUILD_SCRIPTS[@]}" .github/workflows/preview.yml .github/actions/pion-ui
      ':(exclude,glob)pion/app/android/**'
      ':(exclude,glob)pion/app/windows/**'
      ':(exclude,glob)pion/app/linux/**'
      ':(exclude,glob)pion/app/macos/**'
      ':(exclude,glob)pion/updater/**'
      ':(exclude,literal)pion/station/TOOLCHAIN'
      ':(exclude,literal)pion/station/scripts/ensure-pionc.sh'
      ':(exclude,literal)pion/app/scripts/win.sh'
      ':(exclude,literal)pion/app/scripts/win-compiler.sh'
      ':(exclude,literal)pion/app/scripts/linux.sh'
      ':(exclude,literal)pion/app/scripts/mac-app.sh'
      ':(exclude,literal)pion/app/scripts/android.sh'
      ':(exclude,literal)pion/app/scripts/android-pion.sh'
    )
    if [ -n "$before" ] && [ "$before" != "0000000000000000000000000000000000000000" ] \
      && git -C "$REPO" cat-file -e "${before}^{commit}" 2>/dev/null \
      && git -C "$REPO" diff --quiet --no-renames "$before" HEAD -- "${ios_src[@]}"; then
      echo no
    else
      echo yes
    fi
    return
  fi
  # (Windows' and Linux's packages are signed as they are made, by scripts/release-sign.ts with the keys and words of
  # shared/release-keys.ts, shared/release-signed.ts and the release's words, and put with deltas to them,
  # scripts/release-deltas.ts's: iOS's are neither, so these are theirs alone)
  local src=("${APP_SRC[@]}" "${APP_BUILD_SCRIPTS[@]}" scripts/release-sign.ts scripts/release-included.ts scripts/changelog.ts
    shared/release-keys.ts shared/release-signed.ts scripts/release-deltas.ts scripts/delta.ts scripts/delta-fast.c shared/delta.ts)
  case $part in win|win-arm64) src+=(pion/app/scripts/preview-win.mjs) ;; esac
  prev=$(released "$part")
  if [ -n "$prev" ] && git -C "$REPO" diff --quiet --no-renames "$prev" HEAD -- "${src[@]}"; then echo no; else echo yes; fi
}

tools() {
  local t0=$(now)
  if [ "${1:-}" = mac ]; then
    summary "- nothing for the Mac app (the Pion core needs no packages); in $(secs $t0) s"
    return
  fi
  # (the APK's packer, pion/tools/apptools' apk, built now by pionc at pion/app/TOOLCHAIN, kept by its sources)
  sh "$A/scripts/platform/apk" path > /dev/null
  summary "- the APK's packer (Pion); in $(secs $t0) s"
}

# feed PART N NAME FILE [SIGNED]: $RELEASE_DIR/PART/PART/mbui/latest.json (still.fail's AppRelease) for FILE, put as
# NAME; news: what came since the build the feed names now (versionCode n is main's nth commit), of what the app is made
# of; SIGNED: FILE's .sig, carried as `signed` (the Windows app's: the core offers it only as its signed words say it)
feed() {
  local part=$1 n=$2 name=$3 file=$4 signed=${5:-} prev_sha
  prev_sha=$(released "$part")
  mkdir -p "$RELEASE_DIR/$part/$part/mbui"
  git -C "$REPO" log --format=%s ${prev_sha:+$prev_sha..}HEAD -n 30 -- "${APP_SRC[@]}" \
    | python3 -c '
import json, sys
n, name, sha, size, out, signed = sys.argv[1:7]
news = [l.strip() for l in sys.stdin if l.strip()]
feed = {"versionCode": int(n), "versionName": "0.1." + n, "file": name, "sha256": sha, "size": int(size), "news": news}
if signed: feed["signed"] = json.load(open(signed))
json.dump(feed, open(out, "w"), ensure_ascii=False)' "$n" "$name" "$(shasum -a 256 "$file" | cut -d' ' -f1)" "$(wc -c < "$file" | tr -d ' ')" \
      "$RELEASE_DIR/$part/$part/mbui/latest.json" "$signed"
}

build() {
  local t0=$(now) n apk badging cert
  # (STILLFAIL_VARIANT=stable or beta: still.fail's Android app's own, fail.still.android(.beta), for scripts/release.sh, which
  # puts it on that app's feed; the APK alone, in $RELEASE_DIR/android/app-<variant>.apk)
  local variant=${STILLFAIL_VARIANT:-} id
  case $variant in
    stable) id=fail.still.android ;; beta) id=fail.still.android.beta ;;
    monoid) id=build.monoid.android ;; monoid-beta) id=build.monoid.android.beta ;;
    *) echo "beta: build: STILLFAIL_VARIANT is stable, beta, monoid or monoid-beta, not '$variant'" >&2; exit 1 ;;
  esac
  n=$(build_number)
  rm -rf "$RELEASE_DIR/android" && mkdir -p "$RELEASE_DIR/android"
  # every still.fail Android release's key (the debug keystore $ANDROID_USER_HOME holds, as the Android Gradle plugin's
  # signingConfigs.debug had it: platform/apk signs with it)
  if [ -n "${ANDROID_DEBUG_KEYSTORE_B64:-}" ]; then
    export ANDROID_USER_HOME=$(mktemp -d "${RUNNER_TEMP:-/tmp}/release-key.XXXXXX")
    printf '%s' "$ANDROID_DEBUG_KEYSTORE_B64" | base64 -d > "$ANDROID_USER_HOME/debug.keystore"
  fi
  # still.fail's own app's libinvar_android.so function symbols beside its APK, android/app-<variant>.syms.xz
  # (android-pion.sh's STILLFAIL_SYMBOLS: none when they could not be made), for scripts/release.sh to keep (monoid's: none)
  local syms=
  case $variant in stable|beta) syms=$RELEASE_DIR/android/app-$variant.syms.xz ;; esac
  local r=0
  env APP=stillfail VARIANT=$variant SF_SRC="$REPO" INVAR_BUILD=$n \
    STILLFAIL_CORE=pion STILLFAIL_SYMBOLS="$syms" bash "$WORK/scripts/android.sh" build 2>&1 | tee "$C/build.log" || r=$?
  [ -z "${ANDROID_DEBUG_KEYSTORE_B64:-}" ] || rm -rf "$ANDROID_USER_HOME"
  [ $r = 0 ] || exit $r
  apk=$WORK/out/pion-ui/android/app-$variant.apk
  # (the Pion core's APK carries no core.hbc: android-pion.sh holds its whole to check-zero-hermes.sh)
  ! unzip -Z1 "$apk" | grep -qx 'assets/core.hbc' || { echo "beta: $apk carries core.hbc: no APK of the Pion core's" >&2; exit 1; }
  badging=$("$BT/aapt2" dump badging "$apk" | sed -n '1p')
  echo "$badging" | grep -q "name='$id' versionCode='$n' " || { echo "beta: not this build's APK: $badging" >&2; exit 1; }
  cert=$("$BT/apksigner" verify --print-certs "$apk" | sed -n '/certificate SHA-256 digest/{s/.*: //;p;}' | sed -n '1p')
  cp "$apk" "$RELEASE_DIR/android/app-$variant.apk"
  summary "- $id 0.1.$n: $(wc -c < "$apk" | tr -d ' ') bytes, signed by $cert; built in $(secs $t0) s"
}

# The macOS app, built in WORK (the core's shell is still.fail's natives, scripts/core.sh shell-apple), signed under .github/mac_signing.py (still.fail's identity, its signing
# lock held for the signing only; a caller holding it already, .github/release-desktop.sh, signs in its keychain:
# MAC_SIGN_IDENTITY set). STILLFAIL_VARIANT=stable or beta: still.fail's Mac app itself, in the Electron app's place
# (mac-app.sh's variants: fail.still.desktop(.beta)), for scripts/release.sh, which puts it on that app's feeds: the
# signed app's zip alone, in $RELEASE_DIR/mac/app-<variant>.zip.
mac() {
  local t0=$(now) n zip tb variant=${STILLFAIL_VARIANT:-} sign
  case $variant in stable|beta|monoid|monoid-beta) ;; *) echo "beta: mac: STILLFAIL_VARIANT is stable, beta, monoid or monoid-beta, not '$variant'" >&2; exit 1 ;; esac
  n=$(build_number)
  rm -rf "$RELEASE_DIR/mac" && mkdir -p "$RELEASE_DIR/mac"
  env INVAR_BUILD="$n" SF_SRC="$REPO" STILLFAIL_SIGN_AFTER_BUILD=1 STILLFAIL_SKIP_BUILD_HERMES_CHECK=1 bash "$WORK/scripts/mac-app.sh" build 2>&1 \
    | tee "$C/mac-build.log"
  tb=$(secs $t0)
  sign=(python3 "$REPO/.github/mac_signing.py" run --)
  [ -z "${MAC_SIGN_IDENTITY:-}" ] || sign=()
  INVAR_BUILD=$n SF_SRC="$REPO" "${sign[@]}" bash "$WORK/scripts/mac-app.sh" sign 2>&1 | tee "$C/mac-sign.log"
  # (mac-app.sh's: out/mac, or STILLFAIL_MAC_OUT)
  local macout=${STILLFAIL_MAC_OUT:-$WORK/out/mac}
  macout=${macout%/}
  case $variant in
    stable) zip=$macout/stillfail-$n-arm64-mac.zip ;;
    beta) zip=$macout/stillfail-beta-$n-arm64-mac.zip ;;
    monoid) zip=$macout/monoid-$n-arm64-mac.zip ;;
    monoid-beta) zip=$macout/monoid-beta-$n-arm64-mac.zip ;;
  esac
  [ -f "$zip" ] || { echo "beta: no zip of the app" >&2; exit 1; }
  # (UNSIGNED=1, as scripts/release.sh's: trying it out, signed ad hoc; never put)
  grep -q '^codesign: Authority=' "$C/mac-sign.log" || [ -n "${UNSIGNED:-}" ] || { echo "beta: the app is not signed with an identity" >&2; exit 1; }
  cp -cp "$zip" "$RELEASE_DIR/mac/app-$variant.zip" 2>/dev/null || cp -p "$zip" "$RELEASE_DIR/mac/app-$variant.zip"
  local dmg="${zip%.zip}.dmg"
  local dmg_note=""
  if [ -f "$dmg" ]; then
    cp -cp "$dmg" "$RELEASE_DIR/mac/app-$variant.dmg" 2>/dev/null || cp -p "$dmg" "$RELEASE_DIR/mac/app-$variant.dmg"
    dmg_note=", dmg $(wc -c < "$dmg" | tr -d ' ') bytes"
  fi
  summary "- macOS app ($variant) 0.1.$n: $(wc -c < "$zip" | tr -d ' ') bytes${dmg_note}, $(grep '^codesign: Authority=' "$C/mac-sign.log" | head -1 | sed 's/^codesign: //'); built in $tb s, signed and packaged in $(secs $t0) s"
}

# The Windows app's installer as win.sh setup made it (windows/setup.c: the program, the shell's DLL and
# ghostty-vt.dll packed after it, put into %LOCALAPPDATA%\Programs\stillfail-mbui), signed (RELEASE_SIGNING_KEY: its
# .sig, which the feed carries; the app updates itself to it as still.fail's desktop app did)
win() {
  local t0=$(now) n setup exe name arch=${STILLFAIL_WIN_ARCH:-x64} part=win out=$A/out/setup
  case $arch in x64) ;; arm64) part=win-arm64 out=$A/out/setup-arm64 ;; *) echo "beta: win: STILLFAIL_WIN_ARCH is x64 or arm64, not $arch" >&2; exit 1 ;; esac
  n=$(build_number)
  setup=$out/stillfail-setup-0.1.$n.exe
  [ -f "$setup" ] || { echo "beta: no $setup (win.sh setup)" >&2; exit 1; }
  # (what it packed, beside it: nothing of Hermes)
  sh "$WORK/scripts/check-zero-hermes.sh" windows "$out/files" "$out/files/"*.exe "$out/files/"*.dll || exit 1
  # (signed in a directory of this run's own: two runs on one STILLFAIL_CACHE never write over each other)
  local sig
  sig=$(mktemp -d "$C/$part-sig.XXXXXX")
  local cleanup
  printf -v cleanup 'rm -rf -- %q' "$sig"
  trap "$cleanup" EXIT
  rm -rf "$RELEASE_DIR/$part" && mkdir -p "$RELEASE_DIR/$part/win"
  name=win/stillfail-mbui-$n-$arch-win.exe
  exe=$sig/$(basename "$name")
  cp "$setup" "$exe"
  # its raw form (setup.c --raw), its hash in the signed words, beside it zstd'd, as scripts/release.sh desktop-win's;
  # without it, put all the same, with no deltas. Reuse what win.sh setup wrote beside the installer (STILLFAIL_SETUP_RAW)
  # on both x64 and arm64 so x64 skips re-decompressing the LZMS payload; fall back to --raw on x64 only when absent.
  local raw=
  if [ -s "$setup.raw" ]; then
    cp "$setup.raw" "$exe.raw" && raw=$exe.raw
  elif [ "$arch" = x64 ] && "$exe" --raw "$exe.raw" && [ -s "$exe.raw" ]; then
    raw=$exe.raw
  fi
  [ -n "$raw" ] || echo "beta: warning: $name: no raw form: no deltas to it" >&2
  local zst_pid= sign_rc=0 zst_rc=0 cp_rc=0
  if [ -n "$raw" ]; then
    node "$REPO/scripts/release-deltas.ts" --zst "$raw" "$RELEASE_DIR/$part/$name.raw.zst" &
    zst_pid=$!
    printf -v cleanup 'kill %q 2>/dev/null || true; wait %q 2>/dev/null || true; rm -rf -- %q' "$zst_pid" "$zst_pid" "$sig"
    trap "$cleanup" EXIT
  fi
  node "$REPO/scripts/release-sign.ts" file "$exe" --kind stillfail-desktop-win --build "$n" ${raw:+--raw "$raw"} || sign_rc=$?
  if [ "$sign_rc" = 0 ]; then
    cp "$exe" "$RELEASE_DIR/$part/$name" || cp_rc=$?
  fi
  if [ -n "$zst_pid" ]; then
    wait "$zst_pid" || zst_rc=$?
    printf -v cleanup 'rm -rf -- %q' "$sig"
    trap "$cleanup" EXIT
  fi
  [ "$sign_rc" = 0 ] || exit "$sign_rc"
  [ "$cp_rc" = 0 ] || exit "$cp_rc"
  [ "$zst_rc" = 0 ] || exit "$zst_rc"
  [ -z "$raw" ] || rm -f "$raw"
  feed "$part" "$n" "$name" "$exe" "$exe.sig"
  summary "- Windows app ($arch) 0.1.$n: its installer $(wc -c < "$exe" | tr -d ' ') bytes, signed in $(secs $t0) s"
}

# The Linux app as linux.sh built and put it (the program and the shell's library), with its
# icon (linux/AppIcon-<mac-icon.swift's hash>.png: drawn on a Mac) and the script that installs it for the person who
# unpacks it (linux/install.sh), in one folder, still.fail-mbui/, tarred
linux() {
  local t0=$(now) n dir arch name tgz stage icon
  n=$(build_number)
  # (linux.sh's program, out/pion-ui/linux/stillfail, with what is beside it: no core.hbc, held by check-zero-hermes.sh,
  # its CORE saying so to install.sh)
  local exe core=$CORE dir=$A/out/pion-ui/linux
  exe=$dir/stillfail
  [ -f "$exe" ] || { echo "beta: no $exe (linux.sh build, put)" >&2; exit 1; }
  icon=$A/linux/AppIcon-$(sha256sum "$A/scripts/mac-icon.swift" | cut -c1-12).png
  [ -f "$icon" ] || { echo "beta: no $icon (scripts/mac-icon.swift changed: swift scripts/mac-icon.swift --png $icon, on a Mac)" >&2; exit 1; }
  arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
  # (each machine's its own feed, so an app is offered only its own machine's builds: x64's the part linux, as it was)
  local part=linux
  [ "$arch" = x64 ] || part=linux-$arch
  # (staged in a directory of this run's own: two runs on one STILLFAIL_CACHE never write over each other)
  local stage_root
  stage_root=$(mktemp -d "$C/linux-stage.XXXXXX")
  local cleanup
  printf -v cleanup 'rm -rf -- %q' "$stage_root"
  trap "$cleanup" EXIT
  stage=$stage_root/still.fail-mbui
  mkdir -p "$stage"
  cp "$exe" "$stage/stillfail"
  cp "$dir"/lib*.so* "$A/linux/install.sh" "$stage/"
  echo "$core" > "$stage/CORE"
  # Bundle `stillfail-updater` (linux-x64 / linux-arm64): prefer CI-prebuilt `INVAR_UPDATER_BIN`, else build via Pion.
  local updater_bin="${INVAR_UPDATER_BIN:-}"
  if [ -z "$updater_bin" ] || [ ! -x "$updater_bin" ]; then
    local cached_updater="$C/linux-updater/stillfail-updater-linux-$arch"
    mkdir -p "$C/linux-updater"
    bash "$REPO/pion/updater/scripts/build.sh" "linux-$arch" "$cached_updater"
    updater_bin="$cached_updater"
  fi
  cp "$updater_bin" "$stage/stillfail-updater"
  chmod +x "$stage/stillfail-updater"
  # The station it carries (native/station_own.h), the test channel's as the app is. STILLFAIL_NO_STATION=1: none.
  [ "${STILLFAIL_NO_STATION:-}" = 1 ] || (cd "$REPO" && node scripts/app-station.ts "$stage" "linux-$arch" beta) || exit 1
  cp "$icon" "$stage/icon.png"
  echo "0.1.$n" > "$stage/VERSION"
  sh "$A/scripts/check-zero-hermes.sh" linux "$stage" "$stage/stillfail" "$stage/stillfail-updater" "$stage"/lib*.so* || exit 1
  rm -rf "$RELEASE_DIR/$part" && mkdir -p "$RELEASE_DIR/$part/linux"
  name=linux/stillfail-mbui-$n-$arch-linux.tar.gz
  tgz=$RELEASE_DIR/$part/$name
  tar -C "$stage_root" -czf "$tgz" still.fail-mbui
  local linux_sig=""
  # Fail closed on main (production publish) so Linux releases never ship unsigned; bind the gunzipped tar hash
  # (--raw-archive) and 90-day expiry into the Ed25519 signature so delta reconstruction cannot be tampered with.
  if [ -n "${RELEASE_SIGNING_KEY:-}" ] || [ "${GITHUB_REF:-}" = refs/heads/main ]; then
    local linux_expires=$(( $(date +%s) + 7776000 ))
    node "$REPO/scripts/release-sign.ts" file "$tgz" --kind stillfail-desktop-linux --build "$n" \
      --expires "$linux_expires" --raw-archive
    linux_sig="$tgz.sig"
  fi
  feed "$part" "$n" "$name" "$tgz" "$linux_sig"
  summary "- Linux app 0.1.$n ($arch): $(wc -c < "$tgz" | tr -d ' ') bytes, tarred in $(secs $t0) s"
}

# fetched back and the same bytes as made: from R2 itself through Cloudflare's API when there is a token (R2 reads what
# was written, at once: no waiting for it to show), else from the public URL; a request the network drops is
# tried again by curl itself (--retry: its network errors, not a wait for the object)
# (into a file, and its bytes read only once curl said it got them all: piped to shasum, a fetch cut off by --max-time
# was hashed as it stood, and the retries' bytes after it, linux x64's 36 MB taking 74 s from GitHub's runner on main
# 57dd8b8e, said "not as made" of what was put whole. A fetch that stalls gives up by its speed, not a fixed time)
# (and a connection not made in 15 s given up and tried again, as scripts/release-put.sh's: curl's own wait for one is
# 300 s, and the Windows installer's check said nothing for the 150 s its step waits after the put, main d2791c4f,
# 41379568722, 2026-11-02)
md5_of() { if command -v md5sum > /dev/null; then md5sum "$1" | cut -d' ' -f1; else md5 -q "$1"; fi; }
check_put() {
  local name=$1 file=$2 want got= account back limits="--connect-timeout 15 --speed-limit 1024 --speed-time 30"
  # (R2 said it wrote these very bytes: scripts/release-put.sh's receipt)
  local receipt="$C/put-receipts/$(printf %s "$name" | tr / _)"
  if [ -f "$receipt" ] && [ "$(cat "$receipt")" = "$(md5_of "$file")" ]; then echo "beta: $name as made, by R2's own answer"; return 0; fi
  want=$(shasum -a 256 "$file" | cut -d' ' -f1)
  back=$(mktemp)
  if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
    account=${CLOUDFLARE_ACCOUNT_ID:-$(curl -fsS $limits --retry 4 --retry-all-errors -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/accounts | grep -o '"id":"[0-9a-f]\{32\}"' | head -1 | cut -d'"' -f4)}
    curl -fsS $limits --retry 4 --retry-all-errors -o "$back" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$account/r2/buckets/stillfail-releases/objects/$name" 2>/dev/null \
      && got=$(shasum -a 256 "$back" | cut -d' ' -f1)
  else
    curl -fsS $limits --retry 4 --retry-all-errors -o "$back" "$ORIGIN/releases/$name" 2>/dev/null \
      && got=$(shasum -a 256 "$back" | cut -d' ' -f1)
  fi
  rm -f "$back"
  [ "$got" = "$want" ] && return 0
  echo "beta: $name is not as made in the bucket (sha256 ${got:-not fetched}, made $want)" >&2
  return 1
}

# The seconds the deltas may take at NOW ($1, epoch seconds; now when none): STILLFAIL_DELTAS_SECONDS (60), and no
# more than leaves 35 s of the job (JOB_END, written by its first step) for the put after them (release-put.sh --files
# ~5 s, check_put, --feeds ~2 s: 10-12 s in all) and the job's end (upload-artifact ~2 s; on Windows its post steps
# ~5 s more). 0 or less: no deltas, the package put without them.
# (main 44efbac9, preview 43981921907, 2026-11-17: linux x64 began its put with 60 s of the job left, gave them all to
# its deltas and was cancelled 11 ms after its feed was put; the Windows app's, 24 s left, spent them on its deltas
# and its signed installer never went out. With 25 s: the Windows app's put, 12 s, its upload and post steps, 7 s, all
# done and the job cancelled at its 300 s as it completed, main bd0f01ab, 43990130513, 2026-11-17)
deltas_deadline() {
  local dl=${STILLFAIL_DELTAS_SECONDS:-60} t=${1:-} room
  [ -n "$t" ] || t=$(date +%s)
  if [ -n "${JOB_END:-}" ]; then
    room=$(( JOB_END - t - 35 ))
    [ "$room" -ge "$dl" ] || dl=$room
  fi
  echo "$dl"
}

# --files removes each uploaded file. Keep a link for check_put, including
# retries where release-put found the same bytes and issued no new ETag.
put_checked() {
  local dir=$1 f
  shift
  mkdir -p "$C/check/win"
  rm -rf "$C/put-receipts"
  for f in "$@"; do ln -f "$dir/$f" "$C/check/$f"; done
  STILLFAIL_PUT_RECEIPTS="$C/put-receipts" sh "$REPO/scripts/release-put.sh" --files "$dir"
  for f in "$@"; do check_put "$f" "$C/check/$f"; done
}

put_files() {
  local part=$1 dir hand=$C/hand f
  dir=$(cd "$RELEASE_DIR/$part" && pwd)
  local files=()
  for f in "$dir"/win/*.exe "$dir"/win/*.exe.raw.zst; do
    if [ -f "$f" ]; then files+=("win/${f##*/}"); fi
  done
  [ "${#files[@]}" -gt 0 ]
  put_checked "$dir" "${files[@]}"
  rm -rf "$hand"
  mkdir -p "$hand"
  cp "$dir/$part/mbui/latest.json" "$hand/latest.json"
  {
    shasum -a 256 "$hand/latest.json"
    for f in "${files[@]}"; do shasum -a 256 "$C/check/$f"; done
  } | cut -d' ' -f1 > "$hand/receipt"
}

publish_windows() {
  local part=$1 dir dl f
  local files=()
  dir=$(mktemp -d "$C/publish.XXXXXX")
  (cd "$REPO" && node pion/app/scripts/preview-win.mjs "$part" "$C/hand" "$dir")
  dl=$(deltas_deadline)
  if [ "$dl" -gt 0 ]; then
    node "$REPO/scripts/release-deltas.ts" "$dir" --releases "$ORIGIN/releases" --deadline "$dl" --jobs "${2:-2}" || echo "beta: no deltas" >&2
  fi
  # The installer and raw form are already in R2. Only the new deltas go up.
  rm -f "$dir"/win/*.exe "$dir"/win/*.exe.raw.zst
  for f in "$dir"/win/*.delta; do
    if [ -f "$f" ]; then files+=("win/${f##*/}"); fi
  done
  if [ "${#files[@]}" -gt 0 ]; then put_checked "$dir" "${files[@]}"; fi
  sh "$REPO/scripts/release-put.sh" --feeds "$dir"
  summary "- published $ORIGIN/releases/$part/mbui/latest.json, $ORIGIN/releases/latest/$part-mbui"
}

publish() {
  local part=${1:-} t0=$(now) name n dir dl
  dir=$RELEASE_DIR/$part
  n=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["versionCode"])' "$dir/$part/mbui/latest.json")
  name=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["file"])' "$dir/$part/mbui/latest.json")
  cp "$dir/$name" "$C/last-$part"
  # (a Linux archive says its core: the Pion core's alone goes on, never one from before that says none)
  case $name in
    *.tar.gz)
      local core
      core=$(tar -xzOf "$dir/$name" still.fail-mbui/CORE 2>/dev/null || echo none)
      [ "$core" = pion ] || { echo "beta: publish: $name runs the $core core, not pion" >&2; exit 1; } ;;
  esac
  # (wrangler's, when Cloudflare's API cannot be used: without the token)
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || (cd "$REPO/cloud" && pnpm install --frozen-lockfile --prefer-offline > /dev/null)
  rm -rf "$C/put-receipts"
  dl=$(deltas_deadline)
  if [ "$dl" -gt 0 ]; then
    node "$REPO/scripts/release-deltas.ts" "$dir" --releases "$ORIGIN/releases" --deadline "$dl" || echo "beta: no deltas" >&2
  else
    echo "::warning::beta: ${JOB_END:+$(( JOB_END - $(date +%s) )) s of the job left: }no deltas, so that $name goes out" >&2
  fi
  STILLFAIL_PUT_RECEIPTS="$C/put-receipts" sh "$REPO/scripts/release-put.sh" --files "$dir"
  local tp=$(secs $t0)
  check_put "$name" "$C/last-$part" || { echo "beta: $name did not come back as made: the feed stays as it was" >&2; exit 1; }
  local tc=$(secs $t0)
  sh "$REPO/scripts/release-put.sh" --feeds "$dir"
  summary "- put $name (${tp} s), checked (${tc} s), the feed: $ORIGIN/releases/$part/mbui/latest.json, $ORIGIN/releases/latest/$part-mbui ($(secs $t0) s)"
}

case "${1:-}" in
  tools) tools "${2:-}" ;;
  build) build ;;
  mac) mac ;;
  win) win ;;
  linux) linux ;;
  changed) changed "$2" "${3:-}" ;;
  put-files|publish-windows)
    case $2 in win|win-arm64) ;; *) exit 1 ;; esac
    C=$(cd "$C" && pwd)
    if [ "$1" = put-files ]; then put_files "$2"; else publish_windows "$2" "${3:-2}"; fi ;;
  publish) publish "$2" ;;
  deltas-deadline) deltas_deadline "${2:-}" ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac

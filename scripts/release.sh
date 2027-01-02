#!/bin/sh
# Builds the still.fail station's releases (the Pion station, laid out by scripts/station-bundle.sh) and puts
# them in the cloud's releases bucket, where install.sh (cloud/src/install.ts) gets them: darwin-arm64, linux-x64 and
# linux-arm64 (tar.gz) and win32-x64 and win32-arm64 (zip, which install.ps1 gets, cloud/src/install-windows.ts),
# with their native parts (prebuilt for that platform: scripts/native.ts) and no bundled Node runtime or NODE_VERSION.
# The apps too, for their updaters: `desktop` (the Mac app: pion/app's in the Electron app's place, scripts/beta.sh mac
# STILLFAIL_VARIANT=stable: its zip in desktop/, its feeds mac/latest.json and stillfail-mac.yml, below),
# `desktop-win` (the Windows app: pion/app's in the Electron app's place, built on Windows, scripts/win.sh
# STILLFAIL_VARIANT=stable: its installer stillfail-<version>-x64-win.exe in desktop/, not code-signed yet, its feeds
# win/latest.json and stillfail.yml, below), `desktop-win-arm64` (the same app for Windows on ARM64, built on x64
# Windows for it: STILLFAIL_WIN_ARCH=arm64, its installer stillfail-<version>-arm64-win.exe, its feed win-arm64/latest.json
# alone: no Electron app was made for that machine, so no .yml moves one over) and
# `android` (the Android app: pion/app's in the Kotlin one's place, scripts/beta.sh build, STILLFAIL_VARIANT=stable or
# beta: its APK and latest.json, in android/; still.fail's with its native library's symbols, symbols/android/). Their
# version is the commits in the history, so a release is made from a new commit; the latest is put last, once its files
# are there.
#   release.sh [--beta] [PLATFORM…]   (default: the station's five; desktop, desktop-win(-arm64) and android only when named)
#   release.sh promote [station]
# --beta: to the test channel instead (cloud/src/install.ts): the station's tarballs in beta/ and station-beta.json; the
# beta apps, apps of their own beside the released ones (fail.still.desktop.beta: pion/app's STILLFAIL_VARIANT=beta, its
# stillfail-beta-<version> zip, its feeds mac/beta/latest.json and desktop/stillfail-beta-mac.yml, electron-updater's
# channel stillfail-beta; the Windows one STILLFAIL_VARIANT=beta, win/beta/latest.json and desktop/stillfail-beta.yml (ARM64's
# win-arm64/beta/latest.json);
# fail.still.android.beta: pion/app's,
# STILLFAIL_VARIANT=beta, android/stillfail-beta-<n>.apk and android/beta/latest.json).
# promote: the test channel's station release becomes the stable one: its tarballs and station.json copied to the
# stable names, nothing built (the signed words name no channel: they hold for both). (The beta apps are other apps: a released app is released by release.sh desktop/android.
# The web app is promoted by cloud/deploy.py promote-web.)
# Current station releases carry no NODE_VERSION and publish no bundled Node. Legacy archives that still contain
# stillfail/NODE_VERSION have that Node put beside the releases, once per version
# (node/node-v<version>-<platform>.tar.gz and its .sha256: scripts/node-dist.sh), when they lack it.
# RELEASE_DIR=dir: into that directory instead of the bucket (the dev cloud serves them from dist/releases: cloud/test/dev.ts).
# RELEASES=<url>: where the releases are read from, to see whether a Node is there already (still.fail cloud's; "" with
# RELEASE_DIR: only that directory is looked in).
# A feed put straight into the bucket (not into RELEASE_DIR, whose put makes them: .github/workflows/pipeline.yml deltas)
# is put with the deltas from the builds before it (put_feed, scripts/release-deltas.ts; STILLFAIL_DELTAS_SECONDS: how
# long they may take, 90 s), which never hold a release back. The Windows installer goes with its raw form (`--raw`,
# <exe>.raw.zst: what later releases' deltas are made from), its hash in the signed words.
set -eu
# The feeds installed apps update from carry pion/app's apps on the Pion core alone (STILLFAIL_CORE=pion, the default:
# nothing of Hermes, pion/app/scripts/check-zero-hermes.sh). An environment that asks for another core is refused
# before anything is built, signed or put, whatever is asked of this script.
case "${STILLFAIL_CORE:-pion}" in
  pion) ;;
  *) echo "release.sh: the release feeds ship STILLFAIL_CORE=pion alone, not ${STILLFAIL_CORE}" >&2; exit 1 ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

# r2 <get|put> <key> <wrangler's other arguments>: the bucket's object, tried again twice when Cloudflare's API fails on
# the way (a 502, "fetch failed": three releases stopped on one on 2026-10-02); putting or getting it again is harmless.
r2() {
  verb=$1 key=$2; shift 2
  for try in 1 2 3; do
    (cd "$root/cloud" && pnpm exec wrangler r2 object "$verb" "stillfail-releases/$key" "$@" --remote >/dev/null) && return 0
    [ $try = 3 ] || { echo "r2 $verb $key failed (try $try), trying again" >&2; sleep 15; }
  done
  return 1
}

# copy <name in the bucket> <new name> <content type>: within the bucket (or RELEASE_DIR).
copy() {
  if [ -n "${RELEASE_DIR:-}" ]; then
    mkdir -p "$RELEASE_DIR/$(dirname "$2")" && cp "$RELEASE_DIR/$1" "$RELEASE_DIR/$2" && echo "copied $1 to $2 in $RELEASE_DIR"
  else
    r2 get "$1" --file "$out/copy"
    r2 put "$2" --file "$out/copy" --content-type "$3"
    rm -f "$out/copy"
    echo "copied $1 to $2"
  fi
}

# put <file> <name in the bucket> <content type>
put() {
  if [ -n "${RELEASE_DIR:-}" ]; then
    mkdir -p "$RELEASE_DIR/$(dirname "$2")" && { cp -cp "$1" "$RELEASE_DIR/$2" 2>/dev/null || cp -p "$1" "$RELEASE_DIR/$2"; } && echo "put $2 in $RELEASE_DIR"
  else
    # (its failure returned: a caller that goes on without it, as the symbols' below, runs it outside set -e)
    r2 put "$2" --file "$1" --content-type "$3" || return 1
    echo "uploaded $2 ($(du -h "$1" | cut -f1))"
  fi
}

# feed_forward <station.json | station-beta.json | rescue.json> <file>: fails, said why, when that feed in the bucket is of
# a newer build, of another commit's same build, or not read (scripts/release-put.sh, the one rule for CI's puts and
# these). Into RELEASE_DIR nothing is asked: its put looks. A look, then a put: nothing keeps a release by hand from
# running beside CI's, so it is asked at the start and again just before the put (put_feed; rescue's own).
feed_forward() {
  [ -z "${RELEASE_DIR:-}" ] || return 0
  sh "$root/scripts/release-put.sh" --check-feed "$1" "$2"
}

# Where the releases are now, for the deltas from the builds before (monoid's: its own cloud's, below).
deltas_from=${RELEASES:-https://app.still.fail/releases}
# put_feed <file> <name in the bucket> <content type> [<a package's name in the bucket>=<its file>…]: a feed, after the
# files it names. Into RELEASE_DIR as it is; into the bucket with the deltas to it from the builds before (made in a
# directory of their own holding the feed and its packages: scripts/release-deltas.ts), put before it. Without them
# (none made, or one not put) the feed is put as it was: a delta only spares a download.
put_feed() {
  feed_file=$1 feed_name=$2 feed_type=$3
  shift 3
  if [ -n "${RELEASE_DIR:-}" ]; then put "$feed_file" "$feed_name" "$feed_type"; return; fi
  rm -rf "$out/deltas" "$out/deltas-made" && mkdir -p "$out/deltas/$(dirname "$feed_name")" "$out/deltas-made"
  cp "$feed_file" "$out/deltas/$feed_name"
  for package in "$@"; do
    mkdir -p "$out/deltas/$(dirname "${package%%=*}")"
    ln -s "${package#*=}" "$out/deltas/${package%%=*}" 2>/dev/null || cp "${package#*=}" "$out/deltas/${package%%=*}"
  done
  node "$root/scripts/release-deltas.ts" "$out/deltas" --into "$out/deltas-made" --releases "$deltas_from" \
    --deadline "${STILLFAIL_DELTAS_SECONDS:-90}" || echo "release.sh: no deltas for $feed_name (scripts/release-deltas.ts failed)" >&2
  whole=yes
  for name in $(cd "$out/deltas-made" && find . -type f | sed 's|^\./||' | sort); do
    [ "$name" != "$feed_name" ] || continue
    case $name in *.zip) ctype=application/zip ;; *.tar.gz) ctype=application/gzip ;; *.tar.xz) ctype=application/x-xz ;; *) ctype=application/octet-stream ;; esac
    if r2 put "$name" --file "$out/deltas-made/$name" --content-type "$ctype"; then echo "uploaded $name ($(du -h "$out/deltas-made/$name" | cut -f1))"
    else whole=""; echo "release.sh: $name not put: $feed_name is put without its deltas" >&2; fi
  done
  case $feed_name in station.json | station-beta.json)
    feed_forward "$feed_name" "$feed_file" || {
      # (promote's: a newer release went out while it copied)
      [ -n "${feed_packages:-}" ] || echo "release.sh: the packages promoted are in the bucket under the feed of the release now out: put that release again (re-run its put job)" >&2
      exit 2; } ;;
  esac
  # (the station's packages, named the same each release (feed_packages=yes): put only now, side by side, after the
  # deltas and archives to them and just before the feed naming them, so that a release cut while it was built or its
  # deltas made leaves the packages and the feed of the release before as they were)
  if [ -n "${feed_packages:-}" ]; then
    pids=""
    for package in "$@"; do
      case ${package%%=*} in *.zip) ctype=application/zip ;; *.tar.gz) ctype=application/gzip ;; *.tar.xz) ctype=application/x-xz ;; *.json) ctype=application/json ;; *) ctype=application/octet-stream ;; esac
      put "${package#*=}" "${package%%=*}" "$ctype" &
      pids="$pids $!"
    done
    for pid in $pids; do wait "$pid" || { echo "release.sh: not every package of $feed_name was put: $feed_name not put" >&2; exit 1; }; done
  fi
  if [ -n "$whole" ] && [ -f "$out/deltas-made/$feed_name" ]; then put "$out/deltas-made/$feed_name" "$feed_name" "$feed_type"
  else put "$feed_file" "$feed_name" "$feed_type"; fi
  rm -rf "$out/deltas" "$out/deltas-made"
}

if [ "${1:-}" = promote ]; then
  shift
  for what in ${*:-station}; do
    case $what in
      # The tarballs first, the feed that says they are out last: the test channel's without its deltas (from the test
      # channel's builds), with the deltas from the stable channel's own builds before it (put_feed). It is read and
      # looked at before any tarball is copied: they go over the stable ones under the same names.
      station)
        if [ -n "${RELEASE_DIR:-}" ]; then cp "$RELEASE_DIR/station-beta.json" "$out/station.json"; else r2 get station-beta.json --file "$out/station.json"; fi
        node -e 'const fs = require("fs"), f = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); delete f.deltas; fs.writeFileSync(process.argv[1], JSON.stringify(f) + "\n")' "$out/station.json"
        feed_forward station.json "$out/station.json" || exit 2
        for platform in darwin-arm64 linux-x64 linux-arm64; do
          copy "beta/stillfail-station-$platform.tar.gz" "stillfail-station-$platform.tar.gz" application/gzip
          if [ -n "${RELEASE_DIR:-}" ]; then
            if [ -f "$RELEASE_DIR/beta/stillfail-station-$platform.tar.xz" ]; then
              copy "beta/stillfail-station-$platform.tar.xz" "stillfail-station-$platform.tar.xz" application/x-xz
            else
              rm -f "$RELEASE_DIR/stillfail-station-$platform.tar.xz"
            fi
          elif (cd "$root/cloud" && pnpm exec wrangler r2 object get "stillfail-releases/beta/stillfail-station-$platform.tar.xz" --file "$out/copy-xz" --remote >/dev/null 2>"$out/copy-xz.err"); then
            r2 put "stillfail-station-$platform.tar.xz" --file "$out/copy-xz" --content-type application/x-xz
            rm -f "$out/copy-xz" "$out/copy-xz.err"
            echo "copied beta/stillfail-station-$platform.tar.xz to stillfail-station-$platform.tar.xz"
          else
            rm -f "$out/copy-xz"
            if grep -qF 'The specified key does not exist.' "$out/copy-xz.err"; then
              rm -f "$out/copy-xz.err"
              (cd "$root/cloud" && pnpm exec wrangler r2 object delete "stillfail-releases/stillfail-station-$platform.tar.xz" --remote >/dev/null)
            else
              cat "$out/copy-xz.err" >&2
              rm -f "$out/copy-xz.err"
              exit 1
            fi
          fi
        done
        for platform in win32-x64 win32-arm64; do copy "beta/stillfail-station-$platform.zip" "stillfail-station-$platform.zip" application/zip; done
        put_feed "$out/station.json" station.json application/json
        ;;
      *) echo "promote what? only the station (the beta apps are apps of their own: release.sh desktop or android releases the stable ones), not $what" >&2; exit 2 ;;
    esac
  done
  exit 0
fi

# --product monoid: monoid's apps (the same apps on monoid's cloud: pion/app's monoid and monoid-beta variants), for
# monoid's bucket (in the company's Cloudflare account: CLOUDFLARE_API_TOKEN its), named monoid(-beta)-…; its stations
# install still.fail's releases (cloud/src/install.ts sharedRelease), so only the apps.
product=stillfail
if [ "${1:-}" = --product ]; then product=$2; shift 2; fi
case $product in stillfail | monoid) ;; *) echo "release.sh: --product is stillfail or monoid, not $product" >&2; exit 2 ;; esac
[ "$product" = stillfail ] || deltas_from=${RELEASES:-https://app.$product.build/releases}
beta=""
if [ "${1:-}" = --beta ]; then beta=yes; shift; fi
# Only beta staging jobs can split a release. None can publish directly.
split=
case "${1:-}" in
  --station-mac|--station-mac-sign|--station-mac-pack|--station-other|--station-merge)
    if [ "$#" != 1 ] || [ "$beta" != yes ] || [ -z "${RELEASE_DIR:-}" ]; then
      echo "split station jobs require --beta and RELEASE_DIR without other targets" >&2; exit 2
    fi
    split=$1
    shift ;;
esac
platforms=${*:-darwin-arm64 linux-x64 linux-arm64 win32-x64 win32-arm64}
case "$split" in --station-mac|--station-mac-sign|--station-mac-pack) platforms=darwin-arm64 ;; esac
[ "$split" != --station-other ] || platforms=${platforms#darwin-arm64 }
build_platforms=$platforms
if [ "$split" = --station-merge ]; then
  build_platforms=
  # Keep every marker for put retries. Move only the signing inputs out of --stage's directory.
  take_archive() {
    name=stillfail-station-$1
    case $1 in win32-*) extensions=zip; primary=zip ;; *) extensions="tar.gz tar.xz"; primary=tar.gz ;; esac
    for ext in $extensions; do
      [ -s "$RELEASE_DIR/beta/$name.$ext.staged" ] || { echo "missing $name.$ext.staged" >&2; exit 1; }
    done
    mv "$RELEASE_DIR/beta/$name.$primary" "$out/$name.$primary"
    digest=$(sha256sum "$out/$name.$primary")
    [ "${digest%% *}" = "$2" ] || { echo "$1 archive digest mismatch" >&2; exit 1; }
  }
  take_archive darwin-arm64 "${STATION_MAC_SHA256:?missing Mac archive digest}"
  take_archive linux-x64 "${STATION_LINUX_X64_SHA256:?missing Linux x64 archive digest}"
  take_archive linux-arm64 "${STATION_LINUX_ARM64_SHA256:?missing Linux arm64 archive digest}"
  take_archive win32-x64 "${STATION_WIN32_X64_SHA256:?missing Windows x64 archive digest}"
  take_archive win32-arm64 "${STATION_WIN32_ARM64_SHA256:?missing Windows arm64 archive digest}"
fi
for platform in $build_platforms; do
  case "$product $platform" in
    "monoid android" | "monoid desktop" | "monoid desktop-win" | "monoid desktop-win-arm64") ;;
    monoid\ *) echo "release.sh: monoid releases its apps alone (android, desktop, desktop-win, desktop-win-arm64), not $platform" >&2; exit 2 ;;
  esac
  # (the Windows app is Invar's, built on Windows: below; ARM64's too, cross-built on x64 Windows)
  if [ "$platform" = desktop-win ] || [ "$platform" = desktop-win-arm64 ]; then
    case "$(uname -s)" in MINGW* | MSYS*) continue ;; esac
    echo "the Windows app's release requires Windows (Git Bash, MSVC's environment: pion/app/scripts/win.sh)" >&2; exit 1
  fi
  [ "$split" != --station-other ] && [ "$split" != --station-mac-pack ] || continue
  if [ "$platform" != android ] && [ "$(uname -s)-$(uname -m)" != Darwin-arm64 ]; then
    echo "$platform releases require a Mac with Apple silicon" >&2; exit 1
  fi
done

if [ "$split" != --station-mac-sign ]; then
  if [ -n "${STILLFAIL_BUILD:-}" ]; then
    case "$STILLFAIL_BUILD" in ''|*[!0-9]*|0*) echo "release.sh: invalid STILLFAIL_BUILD: $STILLFAIL_BUILD" >&2; exit 1 ;; esac
    build=$STILLFAIL_BUILD
  else
    build=$(git -C "$root" rev-list --count HEAD)
  fi
  # A station or a rescue daemon that would be refused is refused before anything is built or put (looked at again just
  # before its feed is put).
  looked_at=
  for platform in $platforms; do
    case $platform in
      android | desktop | desktop-win | desktop-win-arm64) continue ;;
      rescue) next=rescue.json ;;
      *) next="station${beta:+-beta}.json" ;;
    esac
    case " $looked_at " in *" $next "*) continue ;; esac
    looked_at="$looked_at $next"
    printf '{"build":%s,"commit":"%s"}\n' "$build" "$(git -C "$root" rev-parse HEAD)" > "$out/next.json"
    feed_forward "$next" "$out/next.json" || exit 2
  done
  [ -z "$(git -C "$root" status --porcelain)" ] || echo "note: the working tree has changes; the apps are numbered by the commit ($build) all the same" >&2
fi
releases=${RELEASES-https://app.still.fail/releases}
# Whether the releases have <name> already: in RELEASE_DIR, or where they are read from.
released() {
  # Its first byte asked for: the releases answer GET (ranges too), not HEAD.
  { [ -n "${RELEASE_DIR:-}" ] && [ -f "$RELEASE_DIR/$1" ]; } || { [ -n "$releases" ] && curl -fs -r 0-0 -o /dev/null "$releases/$1"; }
}

# Fetch the native archives while we build the station once for all platforms.
# station-bundle.sh gets or builds any part that the fetch missed.
# When STILLFAIL_NATIVE_READY_DIR is set, skip STILLFAIL_MISSING_NATIVES entries in the initial prefetch so already
# published archives download alongside the station's build while unpublished entries wait for their platform's .ready marker.
fetch_specs=
build_station=
for platform in $build_platforms; do
  case $platform in desktop | desktop-win | desktop-win-arm64 | android | rescue) continue ;; esac
  [ "$split" = --station-mac-sign ] || build_station=yes
  [ "$split" != --station-mac-pack ] || continue
  parts="launcher runner rescue cli updater station-pion mar"
  [ "$platform" = darwin-arm64 ] && parts="$parts helper"
  case $platform in win32-*) parts="$parts screen agent-desktop" ;; esac
  case $platform in linux-*) parts="$parts screen-linux" ;; esac
  for part in $parts; do
    spec="$part:$platform"
    if [ -n "${STILLFAIL_NATIVE_READY_DIR:-}" ] && [ -n "${STILLFAIL_MISSING_NATIVES:-}" ]; then
      case " $STILLFAIL_MISSING_NATIVES " in
        *" $spec "*) continue ;;
      esac
    fi
    fetch_specs="$fetch_specs $spec"
  done
done
if [ -n "$build_station" ]; then
  fetch_pid=
  if [ -n "$fetch_specs" ]; then
    # shellcheck disable=SC2086 # <part>:<target> tokens, one word each
    node "$root/scripts/native.ts" fetch-many $fetch_specs > /dev/null || : &
    fetch_pid=$!
  fi
  (cd "$root/station" && rm -rf dist && pnpm run build >&2)
  export STILLFAIL_STATION_BUILT=1
  [ -z "$fetch_pid" ] || wait "$fetch_pid" || :
elif [ -n "$fetch_specs" ]; then
  # shellcheck disable=SC2086 # <part>:<target> tokens, one word each
  node "$root/scripts/native.ts" fetch-many $fetch_specs > /dev/null || :
fi

for platform in $platforms; do
  case $platform in
    desktop)
      # The Mac app (fail.still.desktop) on its feeds; with --beta the beta app (fail.still.desktop.beta). Both are
      # the pure-Pion app (pion/app) in the Electron app's place: mac-app.sh's stable or beta variant, with the Electron
      # app's ids, name, program and links, signed by the same team, so an installed Electron app's updater takes it
      # (Squirrel.Mac installs an update only if it meets the running app's designated requirement, which the Electron
      # app's builds made AFK's team, not one certificate) and it keeps that app's data, sign-in and sealed keys where
      # they were (pion/app/packages/stillfail_host/native/stillfail_host_apple.m). Built by pion/app/scripts/beta.sh mac (the core's shell
      # prebuilt). Its zip is named as the
      # Electron app's were (the site's download, /releases/latest/mac, prefers mac/(beta/)latest.json's dmg when present and falls back to file; release-prune.ts keeps both zip and dmg), on two
      # feeds (scripts/mac-feeds.sh): the app's own updater's (mac/latest.json, mac/beta/latest.json, an AppRelease: what
      # the core's app.update reads) and electron-updater's (stillfail(-beta)-mac.yml), which moves an installed
      # Electron app over.
      variant=${beta:+beta}
      variant=${variant:-stable}
      # (monoid's: build.monoid.desktop, .beta, its own name and links; no Electron app of its own to move over)
      [ "$product" = stillfail ] || variant=$product${beta:+-beta}
      app_cache=${STILLFAIL_MAC_CACHE:-${STILLFAIL_CACHE:-$HOME/stillfail-ci/app-mac-$variant}}
      # Verify the signed DMG below, once, after notarization.
      skip_pre_verify=0
      dmg_staple_state=
      if [ -z "${STILLFAIL_SKIP_DMG:-}" ]; then
        dmg_staple_state="$out/dmg-staple-state"
        rm -f "$dmg_staple_state"
      fi
      [ -n "${STILLFAIL_SKIP_DMG:-}" ] || skip_pre_verify=1
      SF_MAC_DMG_SKIP_PRE_VERIFY=$skip_pre_verify STILLFAIL_DEFER_APP_SPCTL=$skip_pre_verify STILLFAIL_DEFER_DMG_SPCTL=$skip_pre_verify STILLFAIL_STAPLED_MARKER="$dmg_staple_state" STILLFAIL_CACHE=$app_cache STILLFAIL_VARIANT=$variant RELEASE_DIR="$out/app" \
        bash "$root/pion/app/scripts/beta.sh" mac
      app_dmg="$out/app/mac/app-$variant.dmg"
      [ -n "${STILLFAIL_SKIP_DMG:-}" ] || [ -f "$app_dmg" ] || { echo "release.sh: missing $app_dmg" >&2; exit 1; }
      app_zip="$out/app/mac/app-$variant.zip"
      id=fail.still.desktop${beta:+.beta}
      [ "$product" = stillfail ] || id=build.$product.desktop${beta:+.beta}
      zip="$product${beta:+-beta}-0.1.$build-arm64-mac.zip"
      # Each package must pass its own checks. Wait for both before cleanup or feeds.
      (
        # what is in it checked before anything is uploaded: the app it replaces (its id), signed by still.fail's team
        # (an installed app takes nothing else; UNSIGNED=1, as build.sh's: for trying it out, never put), its build
        rm -rf "$out/mac-check" && mkdir -p "$out/mac-check" && ditto -x -k "$app_zip" "$out/mac-check"
        app=$(find "$out/mac-check" -maxdepth 1 -name '*.app' | head -1)
        [ -n "$app" ] || { echo "release.sh: no app in $app_zip" >&2; exit 1; }
        codesign --verify --deep --strict "$app" || { echo "release.sh: $app does not verify (codesign): not released" >&2; exit 1; }
        [ "$skip_pre_verify" != 1 ] || spctl --assess --type execute -vv "$app" 2>&1 | sed 's/^/spctl: /' || true
        signed=$(codesign -dvv "$app" 2>&1)
        have_id=$(printf '%s\n' "$signed" | sed -n 's/^Identifier=//p')
        have_team=$(printf '%s\n' "$signed" | sed -n 's/^TeamIdentifier=//p')
        have_build=$(plutil -extract CFBundleVersion raw "$app/Contents/Info.plist")
        have_min_os=$(plutil -extract LSMinimumSystemVersion raw "$app/Contents/Info.plist" 2>/dev/null || echo 12.0)
        [ "$have_id" = "$id" ] && [ "$have_build" = "$build" ] || { echo "release.sh: $app is $have_id $have_build, not $id $build: not released" >&2; exit 1; }
        [ "$have_team" = D9AAN3VJK8 ] || [ -n "${UNSIGNED:-}" ] || { echo "release.sh: $app is signed by ${have_team:-no team}, not still.fail's (D9AAN3VJK8): not released" >&2; exit 1; }
        echo "$app: $have_id $have_build (min macOS $have_min_os), signed by team $have_team"
        rm -f "$app_zip.sig"
        # Fail closed for signed releases (when UNSIGNED is unset, CI requires RELEASE_SIGNING_KEY).
        # Also bind the stored-zip raw hash (--raw-archive) and manifest expiry (90d beta, 365d stable) under Ed25519.
        if [ -z "${UNSIGNED:-}" ] || [ -n "${RELEASE_SIGNING_KEY:-}" ]; then
          mac_ttl=31536000
          [ -z "$beta" ] || mac_ttl=7776000
          mac_expires=$(( $(date +%s) + mac_ttl ))
          node "$root/scripts/release-sign.ts" file "$app_zip" --kind stillfail-desktop-mac --build "$build" \
            --name "$zip" --min-os "$have_min_os" --expires "$mac_expires" --raw-archive ${RELEASE_DIR:+--unsigned-ok}
        fi
        put "$app_zip" "desktop/$zip" application/zip
        [ ! -f "$app_zip.sig" ] || put "$app_zip.sig" "desktop/$zip.sig" application/json
      ) &
      zip_pid=$!
      dmg_pid=
      dmg=""
      if [ -f "$app_dmg" ]; then
        dmg="$product${beta:+-beta}-0.1.$build-arm64-mac.dmg"
        (
          (
            verified=
            attempt=1
            for wait in ${SF_MAC_DMG_RETRY_SLEEPS:-2 4 6 8 10} ""; do
              if hdiutil verify "$app_dmg" >/dev/null; then verified=1; break; fi
              [ -n "$wait" ] || break
              echo "release.sh: hdiutil verify $app_dmg failed (attempt $attempt); again in $wait s" >&2
              sleep "$wait"
              attempt=$((attempt + 1))
            done
            [ -n "$verified" ] || { echo "release.sh: $app_dmg failed hdiutil verify: not released" >&2; exit 1; }
          ) &
          hv_pid=$!
          sig_rc=0
          (
            codesign --verify --verbose=2 "$app_dmg" || { echo "release.sh: $app_dmg does not verify (codesign): not released" >&2; exit 1; }
            dmg_signed=$(codesign -dvv "$app_dmg" 2>&1) || { echo "release.sh: $app_dmg failed codesign -dvv: not released" >&2; exit 1; }
            dmg_team=$(printf '%s\n' "$dmg_signed" | sed -n 's/^TeamIdentifier=//p')
            [ "$dmg_team" = D9AAN3VJK8 ] || [ -n "${UNSIGNED:-}" ] || { echo "release.sh: $app_dmg is signed by ${dmg_team:-no team}, not still.fail's (D9AAN3VJK8): not released" >&2; exit 1; }
            need_spctl=
            if [ -z "${UNSIGNED:-}" ]; then
              staple_state=
              [ -z "$dmg_staple_state" ] || [ ! -f "$dmg_staple_state" ] || staple_state=$(cat "$dmg_staple_state")
              case "$staple_state" in
                stapled) need_spctl=1 ;;
                unstapled) ;;
                *) xcrun stapler validate "$app_dmg" >/dev/null 2>&1 && need_spctl=1 || true ;;
              esac
            fi
            if [ -n "$need_spctl" ]; then
              spctl --assess --type open --context context:primary-signature -vv "$app_dmg" || { echo "release.sh: $app_dmg failed Gatekeeper assessment: not released" >&2; exit 1; }
            fi
          ) || sig_rc=$?
          hv_rc=0
          wait "$hv_pid" || hv_rc=$?
          [ "$sig_rc" = 0 ] || exit "$sig_rc"
          [ "$hv_rc" = 0 ] || exit "$hv_rc"
          put "$app_dmg" "desktop/$dmg" application/x-apple-diskimage
        ) &
        dmg_pid=$!
      fi
      zip_rc=0 dmg_rc=0
      wait "$zip_pid" || zip_rc=$?
      if [ -n "$dmg_pid" ]; then wait "$dmg_pid" || dmg_rc=$?; fi
      [ -z "$dmg_staple_state" ] || rm -f "$dmg_staple_state"
      [ "$zip_rc" = 0 ] || exit "$zip_rc"
      [ "$dmg_rc" = 0 ] || exit "$dmg_rc"
      if [ -z "${RELEASE_DIR:-}" ]; then
        macout=${STILLFAIL_MAC_OUT:-$root/pion/app/out/mac}
        sh "$root/scripts/release-put.sh" --clean-uploaded "desktop/$zip" "${macout%/}/$product${beta:+-beta}-$build-arm64-mac.zip"
        [ -z "$dmg" ] || sh "$root/scripts/release-put.sh" --clean-uploaded "desktop/$dmg" "${macout%/}/$product${beta:+-beta}-$build-arm64-mac.dmg"
      fi
      sh "$root/scripts/mac-feeds.sh" "$app_zip" "$zip" "$build" "$out/mac-latest.json" "$out/mac.yml" "$app_zip.sig" "$dmg"
      put_feed "$out/mac-latest.json" "mac/${beta:+beta/}latest.json" application/json "desktop/$zip=$app_zip"
      # (electron-updater's, which moves an installed Electron app over: still.fail's alone had one)
      [ "$product" != stillfail ] || put "$out/mac.yml" "desktop/stillfail${beta:+-beta}-mac.yml" "text/yaml; charset=utf-8"
      ;;
    desktop-win | desktop-win-arm64)
      # The Windows app (fail.still.desktop; with --beta the beta app, fail.still.desktop.beta) is the pure-Pion app
      # (pion/app) in the Electron app's place, as the Mac one is: pion/app/scripts/win.sh's stable or beta variant (the
      # Electron app's id, name, program and links, its data, sign-in and sealed keys where they were:
      # pion/app/packages/stillfail_host/native/stillfail_host_win_dir.h), packed in its installer (pion/app/windows/setup.c), which an
      # installed Electron app's updater runs as it ran its own (--updated /S --force-run). Named as the Electron app's
      # were (the site's download, /releases/latest/win(-beta), and release-prune.ts go by the yml's), signed (its .sig,
      # which that app checks before it runs it), on two feeds (scripts/win-feeds.sh): the app's own updater's
      # (win/latest.json, win/beta/latest.json, an AppRelease carrying the signed words: what the core's app.update
      # takes) and electron-updater's (stillfail(-beta).yml), which moves an installed Electron app over.
      variant=${beta:+beta}
      variant=${variant:-stable}
      id=fail.still.desktop${beta:+.beta}
      program=still.fail
      [ -z "$beta" ] || program=youdid.wtf
      # (monoid's: build.monoid.desktop, .beta, its program monoid or monoid.zone: pion/app/scripts/win.sh)
      if [ "$product" = monoid ]; then
        variant=monoid${beta:+-beta} id=build.monoid.desktop${beta:+.beta} program=monoid
        [ -z "$beta" ] || program=monoid.zone
      fi
      # (Windows on ARM64's: the same app for that machine, STILLFAIL_WIN_ARCH=arm64, on its own feed, win-arm64/; its
      # installer named so, its build's own directory, pion/app/scripts/win.sh)
      arch=x64 feed=win
      [ "$platform" = desktop-win ] || arch=arm64 feed=win-arm64
      exe="$product${beta:+-beta}-0.1.$build-$arch-win.exe"
      # (STILLFAIL_WIN_BUILT, <variant>:<build>: the app built so already, the shell and ghostty-vt.dll put beside it
      # (CI's desktop-win, its build begun in the background before this): not built again)
      [ "${STILLFAIL_WIN_BUILT:-}" = "$variant:$build" ] || STILLFAIL_WIN_ARCH=$arch STILLFAIL_VARIANT=$variant INVAR_BUILD=$build bash "$root/pion/app/scripts/win.sh" build
      if [ -n "${STILLFAIL_SETUP_OUT:-}" ]; then
        setup_out=${STILLFAIL_SETUP_OUT%/}
      else
        setup_out=$root/pion/app/out/setup
        [ "$arch" = x64 ] || setup_out=$root/pion/app/out/setup-$arch
      fi
      # (its raw form written as it is packed, from the files as read: win.sh setup's STILLFAIL_SETUP_RAW; setup takes
      # out/setup away first, so no raw form of before is left there)
      STILLFAIL_WIN_ARCH=$arch STILLFAIL_SETUP_OUT=$setup_out STILLFAIL_VARIANT=$variant INVAR_BUILD=$build STILLFAIL_SETUP_NAME=$exe STILLFAIL_SETUP_RAW="$setup_out/$exe.raw" bash "$root/pion/app/scripts/win.sh" setup
      # what is in it checked before anything is uploaded: the app it replaces (its id, its program), its build
      grep -qx "APP_ID=$id" "$setup_out/setup.env" && grep -qx "EXE=$program" "$setup_out/setup.env" &&
        grep -qx "VERSION=0.1.$build" "$setup_out/setup.env" || { echo "release.sh: $exe is not $id 0.1.$build: not released" >&2; cat "$setup_out/setup.env" >&2; exit 1; }
      rm -f "$setup_out/$exe.sig" "$setup_out/$exe.raw.zst"
      # its raw form (what it carries stored: setup.c --raw), what deltas to it make and later ones are made from; its hash
      # in the signed words (the apps' core takes it from there alone), it beside the installer zstd'd (a few seconds of
      # this job's: the deltas are made after, elsewhere). Made by setup above; by --raw, which unpacks the installer
      # again, where an older setup.c made none. Without it the release goes out all the same, with no deltas.
      raw=""
      # (an ARM64 installer is not run here, on x64: its raw form is setup's own, made as it packed)
      if [ -s "$setup_out/$exe.raw" ] || { [ "$arch" = x64 ] && "$setup_out/$exe" --raw "$setup_out/$exe.raw" && [ -s "$setup_out/$exe.raw" ]; }; then raw="$setup_out/$exe.raw"
      else echo "release.sh: warning: $exe --raw made nothing: released without its raw form (no deltas to it)" >&2; fi
      zst_pid=
      if [ -n "$raw" ]; then
        node "$root/scripts/release-deltas.ts" --zst "$raw" "$raw.zst" &
        zst_pid=$!
      fi
      sign_rc=0 zst_rc=0
      node "$root/scripts/release-sign.ts" file "$setup_out/$exe" --kind stillfail-desktop-win --build "$build" ${raw:+--raw "$raw"} ${RELEASE_DIR:+--unsigned-ok} || sign_rc=$?
      if [ -n "$zst_pid" ]; then wait "$zst_pid" || zst_rc=$?; fi
      [ "$sign_rc" = 0 ] || exit "$sign_rc"
      [ "$zst_rc" = 0 ] || exit "$zst_rc"
      [ -z "$raw" ] || rm -f "$raw"
      put "$setup_out/$exe" "desktop/$exe" application/vnd.microsoft.portable-executable
      [ ! -f "$setup_out/$exe.sig" ] || put "$setup_out/$exe.sig" "desktop/$exe.sig" application/json
      if [ -n "$raw" ]; then
        put "$raw.zst" "desktop/$exe.raw.zst" application/zstd
      fi
      yml=; [ "$product" != stillfail ] || [ "$arch" != x64 ] || yml=$out/win.yml
      sh "$root/scripts/win-feeds.sh" "$setup_out/$exe" "desktop/$exe" "$build" "$setup_out/$exe.sig" "$out/win-latest.json" $yml
      put_feed "$out/win-latest.json" "$feed/${beta:+beta/}latest.json" application/json "desktop/$exe=$setup_out/$exe" ${raw:+"desktop/$exe.raw.zst=$raw.zst"}
      [ -z "$yml" ] || put "$yml" "desktop/stillfail${beta:+-beta}.yml" "text/yaml; charset=utf-8"
      ;;
    android)
      # fail.still.android on android/latest.json; with --beta fail.still.android.beta on android/beta/latest.json. The
      # beta app is the pure-Pion app (pion/app) in the place of the one in Kotlin: the same package, signed with
      # the same key, so an installed beta updates to it, its files and sign-ins taken as they are (its CoreHost);
      # built by pion/app/scripts/beta.sh build (its APK's packer in Pion, the shell prebuilt). The
      # stable app is too (the Kotlin one stopped at 0.1.4520): apk.json's `stable` variant, fail.still.android, the
      # same key, updating the Kotlin app in place.
      variant=${beta:+beta}
      variant=${variant:-stable}
      # (monoid's: build.monoid.android, .beta, the same key)
      [ "$product" = stillfail ] || variant=$product${beta:+-beta}
      app_cache=${STILLFAIL_CACHE:-$HOME/stillfail-ci/app-beta}
      # Serialize builds sharing work/out. A host without either lock needs a private workspace.
      mkdir -p "$app_cache"
      android_build() {
        if command -v lockf >/dev/null 2>&1; then lockf -k "$app_cache/.build.lock" "$@"
        elif command -v flock >/dev/null 2>&1; then flock "$app_cache/.build.lock" "$@"
        else "$@"
        fi
      }
      android_build env STILLFAIL_CACHE="$app_cache" STILLFAIL_VARIANT="$variant" RELEASE_DIR="$out/app" \
        root="$root" sh -c '
          set -e
          bash "$root/pion/app/scripts/beta.sh" tools &
          jobs=$!
          if [ -z "${ANDROID_PION_PREBUILT_JNI:-}" ]; then
            for part in shell ghostty-vt; do
              node "$root/scripts/native.ts" fetch "$part" android-arm64 > /dev/null &
              jobs="$jobs $!"
            done
          fi
          rc=0
          for pid in $jobs; do wait "$pid" || rc=$?; done
          [ "$rc" = 0 ] || exit "$rc"
          bash "$root/pion/app/scripts/beta.sh" build
        '
      apk="$out/app/android/app-$variant.apk"
      # its signature verified before anything is uploaded: one that does not verify is not released (it was, printed
      # and passed over, until 2026-10-20)
      tools="${ANDROID_HOME:-$HOME/Library/Android/sdk}/build-tools"
      apksigner="$tools/36.0.0/apksigner"
      # Hosted builds use the newest installed signer, matching beta.sh. Keep the local release pin when available.
      if [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || [ ! -x "$apksigner" ]; then
        apksigner=$(for signer in "$tools"/*/apksigner; do
          if [ -x "$signer" ]; then printf '%s\n' "$signer"; fi
        done | sort -V | tail -1)
        [ -n "$apksigner" ] || { echo "release.sh: no apksigner under $tools" >&2; exit 1; }
      fi
      # and signed with our key, not merely a key: an installed app updates only to an APK of the same certificate.
      # The certificate expected for releases (ANDROID_DEBUG_KEYSTORE_B64), checked against an earlier release.
      want=a01a48b5e1a6d2abfbea3457b6c71d1257bc429793bd8b3ebef6be8ee155b56a
      # Newer build tools can report the same signer once per SDK range. Every signer must match.
      report=$("$apksigner" verify --print-certs "$apk") || {
        rc=$?
        echo "release.sh: $apk does not verify (apksigner): not released" >&2
        exit "$rc"
      }
      certs=$(printf '%s\n' "$report" | sed -n '/Source Stamp/d; /certificate SHA-256 digest/{s/.*: //;p;}' | tr -d '\r')
      have=$(printf '%s\n' "$certs" | sort -u)
      [ "$have" = "$want" ] || {
        echo "release.sh: $apk is signed with ${have:-no certificate}, not $want (apksigner: $apksigner): not released" >&2
        printf '%s\n' "$report" >&2
        exit 1
      }
      echo "$apk: signed with $have (SHA-256), release key"
      name="$product${beta:+-beta}-$build.apk"
      put "$apk" "android/$name" application/vnd.android.package-archive
      printf '{"versionCode":%s,"versionName":"0.1.%s","file":"android/%s","sha256":"%s","size":%s}\n' \
        "$build" "$build" "$name" "$(shasum -a 256 "$apk" | cut -d' ' -f1)" "$(wc -c < "$apk" | tr -d ' ')" > "$out/latest.json"
      put_feed "$out/latest.json" "android/${beta:+beta/}latest.json" application/json "android/$name=$apk"
      # Its libinvar_android.so's function symbols (beta.sh build: the library as linked, before the APK stripped it), to name the
      # frames of its crash reports (scripts/crash-symbols.ts), kept 30 days (scripts/release-prune.ts; the owner,
      # 2026-11-11) and never served (cloud/src/install.ts releaseType). Put after the feed, and never a reason to fail
      # or hold back the release: a warning. still.fail's own app's only (monoid's: none made).
      syms="$out/app/android/app-$variant.syms.xz"
      if [ "$product" = stillfail ]; then
        if [ ! -s "$syms" ]; then echo "release.sh: warning: no symbols of $name (beta.sh build made none)" >&2
        elif ! put "$syms" "symbols/android/${name%.apk}.syms.xz" application/x-xz; then
          echo "release.sh: warning: the symbols of $name were not put" >&2
        fi
      fi
      ;;
    rescue)
      # Independent slow release channel for `stillfail-rescue` (rescue.json): explicitly cut when `rescue` is named,
      # never coupled to daily station beta/stable releases.
      mkdir -p "$out/rescue"
      rescue_signing=""
      for rp in darwin-arm64 linux-x64 linux-arm64 win32-x64 win32-arm64; do
        rsrc=$(node "$root/scripts/native.ts" file rescue "$rp")
        rext=; case $rp in win32-*) rext=.exe ;; esac
        rlocal="$out/rescue/stillfail-rescue-0.1.$build-$rp$rext"
        cp "$rsrc" "$rlocal"
        if [ "$rp" = darwin-arm64 ] && [ -n "${STILLFAIL_SIGN_STATION:-}" ]; then
          sh "$root/.github/sign-station.sh" "$rlocal" fail.still.rescue >&2 || { echo "release.sh: failed to sign $rlocal" >&2; exit 1; }
        fi
        case $rp in
          win32-*)
            if [ -n "${STILLFAIL_SIGN_WIN_STATION:-}" ]; then
              node "$root/scripts/native.ts" sign-win "$rlocal" "$root/.github/sign-station-win.sh" >&2 || { echo "release.sh: failed to sign $rlocal" >&2; exit 1; }
              if [ -z "${STILLFAIL_SIGN_WIN_RECORD:-}" ]; then
                node "$root/scripts/native.ts" check-win "$rlocal" "$rp" --signed >&2
              fi
            fi
            ;;
        esac
        rkey="rescue/stillfail-rescue-0.1.$build-$rp$rext"
        rtype=application/octet-stream; case $rp in win32-*) rtype=application/vnd.microsoft.portable-executable ;; esac
        put "$rlocal" "$rkey" "$rtype"
        # (win32-arm64's put but left out of the signed words until STILLFAIL_RESCUE_WIN_ARM64=1: a station from before
        # shared/release-signed.ts named it refuses a rescue.json naming a file it does not know, every platform's
        # upgrade with it. Turned on 7 days after the stations that take it ship, by the root AGENTS.md's rule.)
        [ "$rp" != win32-arm64 ] || [ "${STILLFAIL_RESCUE_WIN_ARM64:-}" = 1 ] || continue
        rescue_signing="$rescue_signing $rp=$rlocal,$rkey"
      done
      # shellcheck disable=SC2086
      node "$root/scripts/release-sign.ts" rescue "$out/rescue.json" --build "$build" --commit "$(git -C "$root" rev-parse HEAD)" ${RELEASE_DIR:+--unsigned-ok} $rescue_signing
      # (a newer one out meanwhile: the files put here are named by this build, and no feed names them)
      feed_forward rescue.json "$out/rescue.json" || exit 2
      put "$out/rescue.json" rescue.json application/json
      ;;
    *)
      # Each platform side by side (bundled, packed, its Node got), each in directories of its own ($out/$platform,
      # $out/node-$platform) on the station built once above, its words to sign in $out/signing-$platform, gathered
      # below in the platforms' order. Windows' a zip (install.ps1 opens it with Expand-Archive). Into RELEASE_DIR at
      # once; into the bucket only with the feed, once every platform is packed (put_feed): put here, one by one, a
      # release cut on the way left the new packages beside the old feed's hashes and signatures (stable.yml's station,
      # cut at its 10 minutes, 2026-11-19).
      if [ "${platform#win32-}" != "$platform" ]; then
        file="stillfail-station-$platform.zip"
        station_files="${station_files:-} ${beta:+beta/}$file=$out/$file"
      else
        file="stillfail-station-$platform.tar.gz"
        xz_file="stillfail-station-$platform.tar.xz"
        station_files="${station_files:-} ${beta:+beta/}$file=$out/$file ${beta:+beta/}$xz_file=$out/$xz_file"
      fi
      platform_missing=
      if [ -n "${STILLFAIL_NATIVE_READY_DIR:-}" ] && [ -n "${STILLFAIL_MISSING_NATIVES:-}" ]; then
        parts="launcher runner rescue cli updater station-pion mar"
        [ "$platform" = darwin-arm64 ] && parts="$parts helper"
        case $platform in win32-*) parts="$parts screen agent-desktop" ;; esac
        case $platform in linux-*) parts="$parts screen-linux" ;; esac
        for spec in $STILLFAIL_MISSING_NATIVES; do
          case "$spec" in *:"$platform") ;; *) continue ;; esac
          part=${spec%:"$platform"}
          case " $parts " in
            *" $part "*) platform_missing="${platform_missing:+$platform_missing }$spec" ;;
          esac
        done
      fi
      (
        if [ "$split" != --station-merge ]; then
          if [ -n "${STILLFAIL_NATIVE_READY_DIR:-}" ]; then
            while [ ! -f "$STILLFAIL_NATIVE_READY_DIR/$platform.ready" ] && [ ! -f "$STILLFAIL_NATIVE_READY_DIR/.failed" ]; do
              sleep 0.2
            done
            if [ -f "$STILLFAIL_NATIVE_READY_DIR/.failed" ]; then
              echo "release.sh: native wait failed before bundling $platform" >&2
              exit 1
            fi
          fi
          if [ -n "$platform_missing" ]; then
            # shellcheck disable=SC2086 # <part>:<target> tokens, one word each
            node "$root/scripts/native.ts" fetch-many $platform_missing > /dev/null || {
              echo "release.sh: failed to fetch missing native archives for $platform: $platform_missing" >&2
              exit 1
            }
          fi
          if [ "$split" = --station-mac-sign ]; then
            mkdir -p "$RELEASE_DIR"
            STILLFAIL_MAC_SIGN_ONLY=1 sh "$root/scripts/station-bundle.sh" "$RELEASE_DIR" "$platform"
            exit 0
          fi
          sh "$root/scripts/station-bundle.sh" "$out/$platform" "$platform"
          if [ "${platform#win32-}" != "$platform" ]; then
            rm -f "$out/$file" && (cd "$out/$platform" && zip -6qr "$out/$file" stillfail)
            [ -z "${RELEASE_DIR:-}" ] || put "$out/$file" "${beta:+beta/}$file" application/zip
          else
            archive="$out/stillfail-station-$platform.tar"
            tar -cf "$archive" -C "$out/$platform" stillfail
            compressor=gzip
            case "$split" in --station-other|--station-mac-pack) ! command -v pigz >/dev/null 2>&1 || compressor=pigz ;; esac
            "$compressor" -6 -c "$archive" > "$out/$file" &
            gzip_pid=$!
            if command -v xz >/dev/null 2>&1; then
              xz_threads=2
              case "$split" in --station-mac|--station-mac-pack|--station-other) xz_threads=0 ;; esac
              xz -6 -T"$xz_threads" -c "$archive" > "$out/$xz_file" &
            else
              tar -cJf "$out/$xz_file" -C "$out/$platform" stillfail &
            fi
            xz_pid=$!
            # Reap both readers before removing the tar or reporting either failure.
            failed=
            wait "$gzip_pid" || failed=1
            wait "$xz_pid" || failed=1
            [ -z "$failed" ] || exit 1
            rm -f "$archive"
            [ -z "${RELEASE_DIR:-}" ] || { put "$out/$file" "${beta:+beta/}$file" application/gzip; put "$out/$xz_file" "${beta:+beta/}$xz_file" application/x-xz; }
          fi
        fi
        # Only publish and sign Node distributions when the release actually carries stillfail/NODE_VERSION.
        case "$split" in --station-mac|--station-mac-sign|--station-mac-pack|--station-other) exit 0 ;; esac
        has_node_version=
        if [ "$split" = --station-merge ]; then
          case "$file" in
            *.zip) unzip -Z1 "$out/$file" > "$out/entries-$platform" || exit 1 ;;
            *) tar -tzf "$out/$file" > "$out/entries-$platform" || exit 1 ;;
          esac
          ! grep -Eq '^(\./)?stillfail/NODE_VERSION$' "$out/entries-$platform" || has_node_version=yes
          rm -f "$out/entries-$platform"
        elif [ -f "$out/$platform/stillfail/NODE_VERSION" ]; then
          has_node_version=yes
        fi
        if [ -n "$has_node_version" ]; then
          # Its Node (cached by node-dist.sh; nodejs.org's own zip on Windows): its binary's hash is in the signed words;
          # put unless the releases have that version already.
          case $platform in
            win32-*) node_file="node/node-v$(cat "$root/.node-version")-win-${platform#win32-}.zip" ;;
            *) node_file="node/node-v$(cat "$root/.node-version")-$platform.tar.gz" ;;
          esac
          dist=$(sh "$root/scripts/node-dist.sh" "$out/node-$platform" "$platform")
          if ! released "$node_file"; then
            node_type=application/gzip; [ "${platform#win32-}" = "$platform" ] || node_type=application/zip
            put "$dist" "$node_file" "$node_type"
            put "$dist.sha256" "$node_file.sha256" "text/plain; charset=utf-8"
          fi
          echo "$platform=$out/$file,$dist" > "$out/signing-$platform"
        else
          # No Node: the signed words name none (release-sign.ts: a node hash of zeros, as stations from before take).
          echo "$platform=$out/$file" > "$out/signing-$platform"
        fi
      ) &
      putting="${putting:-} $!"
      station=yes
      ;;
  esac
done
for pid in ${putting:-}; do wait "$pid" || { echo "a station release was not bundled, packed or put" >&2; exit 1; }; done
case "$split" in --station-mac|--station-mac-sign|--station-mac-pack|--station-other) exit 0 ;; esac
signing=""
if [ -n "${station:-}" ]; then
  for platform in $platforms; do
    if [ "$split" = --station-merge ]; then
      [ -s "$out/signing-$platform" ] || { echo "missing signing input for $platform" >&2; exit 1; }
    fi
    [ ! -f "$out/signing-$platform" ] || signing="$signing $(cat "$out/signing-$platform")"
  done
fi
# What stations read to say a newer release is out (station/src/updates/updates.ts), once its files are there: its
# version, and the words naming each archive and its Node (where it has one), signed with $RELEASE_SIGNING_KEY (scripts/release-sign.ts,
# scripts/release-sign.ts). Not signing is an error but into RELEASE_DIR outside CI (a dev cloud's), where it warns.
if [ -n "${station:-}" ]; then
  mkdir -p "$out/included"
  # shellcheck disable=SC2086 # one argument per platform
  node "$root/scripts/release-sign.ts" station "$out/station.json" --build "$build" --commit "$(git -C "$root" rev-parse HEAD)" \
    --node "$(cat "$root/.node-version")" --included-dir "$out/included" --repo "$root" ${RELEASE_DIR:+--unsigned-ok} $signing
  for inc_file in "$out/included"/station/included/*.json; do
    [ -f "$inc_file" ] || continue
    inc_key="station/included/$(basename "$inc_file")"
    if [ -n "${RELEASE_DIR:-}" ]; then
      put "$inc_file" "$inc_key" application/json
    else
      station_files="${station_files:-} $inc_key=$inc_file"
    fi
  done
  # (into the bucket: the packages with the feed, after its deltas: put_feed's feed_packages)
  feed_packages=yes
  # shellcheck disable=SC2086 # name=file pairs, one word each
  put_feed "$out/station.json" "station${beta:+-beta}.json" application/json $station_files
  feed_packages=""
fi

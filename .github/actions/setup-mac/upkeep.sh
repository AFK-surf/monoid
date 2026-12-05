#!/bin/sh
# Disk cleanup for persistent self-hosted runners on macos-ci (Mini1).
# Removes stale Pion caches/toolchains, native cache versions over budget, old runner logs, timed-out temp directories
# (including /tmp/sft-*), old Xcode/Homebrew/Hermes caches, and Shutdown iOS Simulator wallpaper caches.
# setup-mac runs it once an hour, or at each job start below 25 GiB free.
# Mini1 ran out of space in a burst of merges (ENOSPC, 44253499545 and 44252522547, 2026-11-18).
#   upkeep.sh [checkout]      (default: the current directory; its scripts/native.ts trims the native cache)
set -u
checkout=${1:-.}
echo "disk before upkeep: $(df -h / | awk 'NR==2 {print $4 " free of " $2}')"

# Collect all checkouts sharing this HOME (current checkout plus every sibling actions-runner workspace) so upkeep
# never deletes toolchains, pion.lock checkouts, or Hermes versions in use by another runner on Mini1.
checkouts_file=$(mktemp "${TMPDIR:-/tmp}/upkeep-checkouts.XXXXXX" 2>/dev/null || true)
trap '[ -n "${checkouts_file:-}" ] && rm -f "$checkouts_file"' EXIT
if [ -n "$checkouts_file" ]; then
  [ -d "$checkout" ] && printf '%s\n' "$checkout" >> "$checkouts_file"
  for work in "$HOME"/actions-runner*/_work/*/*; do
    [ -d "$work" ] || continue
    case "$(basename "$(dirname "$work")")" in
      _actions|_temp|_tool|_PipelineMapping) continue ;;
    esac
    printf '%s\n' "$work" >> "$checkouts_file"
  done
  if [ -n "${UPKEEP_EXTRA_CHECKOUTS:-}" ]; then
    printf '%s\n' "$UPKEEP_EXTRA_CHECKOUTS" | tr ':' '\n' >> "$checkouts_file"
  fi
fi

# Old Cargo targets (target-*, check-*, linux-*): no job reads them now.
find "$HOME/stillfail-ci" -mindepth 1 -maxdepth 1 -type d \( -name 'target*' -o -name 'check-*' -o -name 'linux*' \) -mmin +240 -exec rm -rf {} + 2>/dev/null || true

# The station's reader's compiled MoonBit units, from before it was Pion's alone: gone.
rm -rf "$HOME/stillfail-ci/reader-mbc-store" "$HOME/stillfail-ci/reader-mbc-prepped" 2>/dev/null || true

# The native cache (scripts/native.ts). Delete the .tmp-<pid>-* directories of processes that are gone, after 30
# minutes. Then trim the versions over STILLFAIL_NATIVE_CACHE_MAX_BYTES (native.ts trim: only versions unused for 15
# minutes or more).
find "$HOME/Library/Caches/stillfail-native" -mindepth 2 -maxdepth 2 -type d -name '.tmp-*' -mmin +30 2>/dev/null |
  while IFS= read -r tmp; do
    pid=$(basename "$tmp" | sed -n 's/^\.tmp-\([0-9][0-9]*\)-.*/\1/p')
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
    rm -rf "$tmp" 2>/dev/null || true
  done
if [ -f "$checkout/scripts/native.ts" ]; then
  node="$(sh "$checkout/scripts/node-here.sh" 2>/dev/null)/node"
  if [ -x "$node" ]; then
    STILLFAIL_NATIVE_CACHE_MAX_BYTES=${STILLFAIL_NATIVE_CACHE_MAX_BYTES:-5368709120} "$node" "$checkout/scripts/native.ts" trim || true
  fi
fi

# Gather active Pion toolchain pins, pion.lock revs, and Hermes RN versions across all checkouts sharing HOME.
active_pins=""
active_revs=""
active_hermes=""
if [ -n "$checkouts_file" ] && [ -f "$checkouts_file" ]; then
  while IFS= read -r co; do
    [ -d "$co" ] || continue
    for pin_file in "$co/pion/station/TOOLCHAIN" "$co/pion/app/TOOLCHAIN" "$co/pion/app/TOOLCHAIN_SEED"; do
      [ -f "$pin_file" ] || continue
      pin=$(tr -d ' \t\r\n' < "$pin_file" 2>/dev/null || true)
      [ -n "$pin" ] && active_pins="${active_pins}${pin}
"
    done
    if [ -d "$co/pion" ]; then
      co_revs=$(find "$co/pion" -name 'pion.lock' -type f -exec sed -n 's/^rev = "\([0-9a-f]\{40\}\)"$/\1/p' {} + 2>/dev/null || true)
      [ -n "$co_revs" ] && active_revs="${active_revs}${co_revs}
"
    fi
    for core_sh in "$co/pion/app/scripts/core.sh" "$co/apps/mbui/scripts/core.sh"; do
      [ -f "$core_sh" ] || continue
      rn=$(sed -n 's/^HERMES_RN=\([^[:space:]#]*\).*/\1/p' "$core_sh" 2>/dev/null | head -n 1)
      [ -n "$rn" ] && active_hermes="${active_hermes}${rn}
"
    done
  done < "$checkouts_file"
fi

# Pion CAS (~/.cache/pion/cas): delegate exclusively to pionc's own lock- and pin-aware `cache prune`
# (never delete files directly under cas/, which breaks index.tsv.lock flock coordination and live pins).
pion_cas="$HOME/.cache/pion/cas"
if [ -d "$pion_cas" ]; then
  pionc_bin=""
  if [ -n "${UPKEEP_PIONC:-}" ] && [ -x "${UPKEEP_PIONC}" ]; then
    pionc_bin="$UPKEEP_PIONC"
  else
    for pin_file in "$checkout/pion/station/TOOLCHAIN" "$checkout/pion/app/TOOLCHAIN"; do
      [ -f "$pin_file" ] || continue
      pin=$(tr -d ' \t\r\n' < "$pin_file" 2>/dev/null || true)
      [ -n "$pin" ] || continue
      for tc_root in "$HOME/.cache/pion-station-toolchain" "$HOME/.cache/pion-ui-toolchain-mac" "$HOME/.cache/pion-ui-toolchain"; do
        if [ -x "$tc_root/$pin/bin/pionc" ]; then
          pionc_bin="$tc_root/$pin/bin/pionc"
          break 2
        fi
      done
    done
    if [ -z "$pionc_bin" ]; then
      pionc_bin=$(ls -t "$HOME"/.cache/pion-station-toolchain/*/bin/pionc \
                        "$HOME"/.cache/pion-ui-toolchain-mac/*/bin/pionc \
                        "$HOME"/.cache/pion-ui-toolchain/*/bin/pionc 2>/dev/null | head -n 1 || true)
    fi
  fi
  if [ -n "$pionc_bin" ] && [ -x "$pionc_bin" ]; then
    PION_CACHE_DIR="$pion_cas" PION_CACHE_MAX_MB="${UPKEEP_PION_CACHE_MAX_MB:-2048}" "$pionc_bin" cache prune >/dev/null 2>&1 || true
  fi
fi

# Old Pion toolchains and git checkouts: skip while any pionc process is running on this host so no concurrent
# build loses a read-only toolchain or checkout mid-compile. Otherwise keep everything pinned by any sibling
# checkout or touched within a day.
pionc_busy=0
if [ "${UPKEEP_PIONC_BUSY:-0}" = 1 ]; then
  pionc_busy=1
elif [ "${UPKEEP_PIONC_BUSY:-auto}" != 0 ]; then
  if ps -axo comm= 2>/dev/null | awk '{ n=split($0, a, "/"); if (a[n] == "pionc") found=1 } END { exit(found ? 0 : 1) }'; then
    pionc_busy=1
  fi
fi

if [ "$pionc_busy" = 0 ]; then
  for tc_root in "$HOME/.cache/pion-station-toolchain" "$HOME/.cache/pion-ui-toolchain" "$HOME/.cache/pion-ui-toolchain-mac"; do
    [ -d "$tc_root" ] || continue
    find "$tc_root" -mindepth 1 -maxdepth 1 -type d -mtime +1 2>/dev/null |
      while IFS= read -r old; do
        base=$(basename "$old")
        if [ -n "$active_pins" ] && printf '%s' "$active_pins" | grep -qxF -- "$base"; then
          continue
        fi
        [ -z "$(find "$old" -mmin -60 -print 2>/dev/null | head -n 1)" ] || continue
        rm -rf "$old" 2>/dev/null || true
      done
  done

  pion_checkouts="$HOME/.cache/pion/git/checkouts"
  if [ -d "$pion_checkouts" ]; then
    find "$pion_checkouts" -mindepth 1 -maxdepth 1 -type d -mtime +1 2>/dev/null |
      while IFS= read -r old; do
        base=$(basename "$old")
        if [ -n "$active_revs" ] && printf '%s' "$active_revs" | grep -qxF -- "$base"; then
          continue
        fi
        [ -z "$(find "$old" -mmin -60 -print 2>/dev/null | head -n 1)" ] || continue
        chmod -R u+w "$old" 2>/dev/null || true
        rm -rf "$old" 2>/dev/null || true
      done
  fi
fi

# Versioned Apple Hermes caches under ~/Library/Caches/stillfail-build: remove ONLY whole unpinned version dirs
# (or abandoned mktemp staging dirs) so core.sh's `[ -d $cache ]` check can never see a half-deleted framework.
build_cache="$HOME/Library/Caches/stillfail-build"
if [ -d "$build_cache" ]; then
  # Abandoned `mktemp -d "$cache.XXXXXX"` dirs from interrupted hermes_apple downloads (> 4 h old).
  find "$build_cache" -mindepth 1 -maxdepth 1 -type d -name 'hermes-apple-*.*.*.??????' -mmin +240 2>/dev/null |
    while IFS= read -r stale_tmp; do
      [ -z "$(find "$stale_tmp" -mmin -60 -print 2>/dev/null | head -n 1)" ] || continue
      rm -rf "$stale_tmp" 2>/dev/null || true
    done
  # Whole superseded hermes-apple-<ver> / hermesc-<ver> directories not referenced by any checkout sharing HOME.
  if [ -n "$active_hermes" ]; then
    find "$build_cache" -mindepth 1 -maxdepth 1 -type d \( -name 'hermes-apple-*' -o -name 'hermesc-*' \) -mtime +1 2>/dev/null |
      while IFS= read -r old; do
        base=$(basename "$old")
        ver=${base#hermes-apple-}
        [ "$ver" = "$base" ] && ver=${base#hermesc-}
        if printf '%s' "$active_hermes" | grep -qxF -- "$ver"; then
          continue
        fi
        [ -z "$(find "$old" -mmin -60 -print 2>/dev/null | head -n 1)" ] || continue
        rm -rf "$old" 2>/dev/null || true
      done
  fi
fi

# Delete Xcode builds, Homebrew downloads and simulator logs untouched for a day. Delete a directory only when nothing
# in it changed in the last hour: a build keeps its directory's mtime while files under it change.
for top in "$HOME/Library/Developer/Xcode/DerivedData" "$HOME/Library/Caches/Homebrew/downloads" "$HOME/Library/Logs/CoreSimulator"; do
  [ -d "$top" ] || continue
  find "$top" -mindepth 1 -maxdepth 1 -mtime +1 2>/dev/null |
    while IFS= read -r old; do
      [ -z "$(find "$old" -mmin -60 -print 2>/dev/null | head -n 1)" ] || continue
      rm -rf "$old" 2>/dev/null || true
    done
done

# Delete closed Worker_*.log files after 1 day and older runner diagnostic logs after 3 days.
for diag in "$HOME"/actions-runner*/_diag; do
  [ -d "$diag" ] || continue
  find "$diag" -maxdepth 1 -type f -name 'Worker_*.log' -mtime +1 -delete 2>/dev/null || true
  find "$diag" -maxdepth 2 -type f -mtime +3 -delete 2>/dev/null || true
done

# Delete temp directories left behind when a CI job hits its timeout.
# station/test/setup-env.mjs creates /tmp/sft-* directly (ignoring macOS $TMPDIR), and /tmp on Darwin is a symlink
# to private/tmp, so use `find -H` to follow only the command-line root symlink.
sys_tmp=${UPKEEP_TMP_ROOT:-/tmp}
tmp_primary=${TMPDIR:-/tmp}
for tmp_root in "$tmp_primary" "$sys_tmp"; do
  [ -d "$tmp_root" ] || continue
  find -H "$tmp_root" -mindepth 1 -maxdepth 1 \( \
    -name 'sft-*' -o \
    -name 'selfhost-side-*' -o \
    -name 'release-delta-old-*' -o \
    -name 'stillfail-native-*' -o \
    -name 'stillfail-prebuild-*' -o \
    -name 'stillfail-store-sync-*' -o \
    -name 'download-artifact.*' \
  \) -mmin +240 -exec rm -rf {} + 2>/dev/null || true
  [ "${tmp_primary%/}" = "${sys_tmp%/}" ] && break
done

# Delete CoreSimulator temp directories whose simulator UUID no longer exists.
devs="$HOME/Library/Developer/CoreSimulator/Devices"
for simtmp in "${UPKEEP_SIM_VAR_TMP:-/private/var/tmp}"/com.apple.CoreSimulator.SimDevice.*; do
  [ -d "$simtmp" ] || continue
  [ -n "$(find "$simtmp" -maxdepth 0 -mmin +240 2>/dev/null)" ] || continue
  uuid=${simtmp##*.SimDevice.}
  if [ ! -d "$devs/$uuid" ]; then
    rm -rf "$simtmp" 2>/dev/null || true
  fi
done

# Delete unavailable simulator devices and PosterBoard wallpaper caches on Shutdown devices (state == 1).
# Skip without waiting if an iOS test holds ~/.mbui-ios-sim.lock.
lock=${MBUI_IOS_LOCK:-$HOME/.mbui-ios-sim.lock}
if [ "${UPKEEP_SKIP_SIMCTL:-0}" != 1 ] && mkdir "$lock" 2>/dev/null; then
  (
    trap 'rm -rf "$lock" 2>/dev/null || true' EXIT INT TERM
    printf 'setup-mac upkeep\npid %s\n' "$$" > "$lock/owner" 2>/dev/null || true
    xcrun simctl delete unavailable >/dev/null 2>&1 || true
    for dev in "$devs"/*; do
      [ -f "$dev/device.plist" ] || continue
      state=$(plutil -extract state raw -o - "$dev/device.plist" 2>/dev/null || true)
      [ "$state" = 1 ] || continue
      rm -rf "$dev/data/Library/Application Support/PRBPosterExtensionDataStore" \
             "$dev/data/Library/Application Support/com.apple.PosterKit/trash" 2>/dev/null || true
    done
  )
fi

echo "disk after upkeep: $(df -h / | awk 'NR==2 {print $4 " free of " $2}')"
free_kb=$(df -Pk / | awk 'NR==2 {print $4}')
if [ "${free_kb:-0}" -lt 26214400 ]; then
  summary=""
  for d in \
    "$HOME/stillfail-ci" \
    "$HOME/Library/Caches/stillfail-native" \
    "$HOME/Library/Caches/stillfail-build" \
    "$HOME/.cache/pion" \
    "$HOME/.cache/pion-station-toolchain" \
    "$HOME/.cache/pion-ui-toolchain" \
    "$HOME/.cache/pion-ui-toolchain-mac" \
    "$HOME/.cargo" \
    "$HOME/Library/Developer/CoreSimulator" \
    "$HOME/Library/pnpm"; do
    [ -d "$d" ] || continue
    mb=$(du -sm "$d" 2>/dev/null | awk '{print $1}')
    [ -n "$mb" ] && summary="${summary} ${d#"$HOME"/}=${mb}MB"
  done
  [ -n "$summary" ] && echo "upkeep low-disk breakdown:${summary}"
fi

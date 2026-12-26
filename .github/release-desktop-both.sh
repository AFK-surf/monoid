#!/bin/sh
# still.fail's beta Mac app and, with MONOID_CI=on, monoid's beside it (still.fail's unsigned bundle renamed:
# pion/app/scripts/mac-app.sh STILLFAIL_MAC_FROM), signed and notarized at once on one Mac: pipeline.yml's desktop, under
# `.github/mac_signing.py run --`, whose keychain is opened once and stays open until both are done (release-desktop.sh
# signs in it, MAC_SIGN_IDENTITY set). Most of each is Apple's notary service answering, so one Mac does both in the
# time of the longer.
#   sh .github/release-desktop-both.sh STILLFAIL_OUT MONOID_OUT
# still.fail's failing fails this. monoid's warns, its log printed and MONOID_OUT removed, never holding still.fail's
# back (as desktop-win's). Only the DMG background is shared. monoid has its own STILLFAIL_CACHE (beta.sh's logs) and
# STILLFAIL_MAC_OUT (mac-app.sh's bundle and entitlements).
# monoid's is waited for MONOID_BUDGET_S (235) from the start at most, and MONOID_GRACE_S (75) after still.fail's is
# done: past that (Apple's notary slow for it) every process of it is stopped, so the job's 5 minutes still leave
# still.fail's put and hand theirs. Its log (its notary submission's id among it, `notarytool: submitted <id>`) is in
# the job's output only once it ended or was stopped, printed whole here then.
set -u
cd "$(dirname "$0")/.." || exit 1
out=${1:?usage: release-desktop-both.sh STILLFAIL_OUT MONOID_OUT}
monoid_out=${2:?usage: release-desktop-both.sh STILLFAIL_OUT MONOID_OUT}
tmp=${RUNNER_TEMP:-${TMPDIR:-/tmp}}
log=$tmp/monoid-desktop.log
ended=$tmp/monoid-desktop.status
began=$(date +%s)
rm -rf "$monoid_out" "$ended"
export SF_MAC_DMG_BG_CACHE_DIR="${SF_MAC_DMG_BG_CACHE_DIR:-$tmp/dmg-bg-cache}"
if [ -z "${STILLFAIL_SKIP_DMG:-}" ] && command -v swift >/dev/null 2>&1 && command -v tiffutil >/dev/null 2>&1; then
  bash pion/app/scripts/mac-dmg.sh --render-bg "$SF_MAC_DMG_BG_CACHE_DIR" || exit $?
fi
monoid=
dmg_gate=
station_tar_dir=
deltas_pid=
deltas_out=${STILLFAIL_DELTAS_OUT:-}
deltas_log=$tmp/stillfail-deltas.log
deltas_ended=$tmp/stillfail-deltas.status
prefetch_dir=
deltas_work=
prefetch_gate=
sf_ok=$tmp/stillfail-desktop.ok
prefetch_stop=$tmp/stillfail-deltas.stop
sf_status_file=$tmp/stillfail-desktop.status
if [ "${MONOID_CI:-}" = on ]; then
  # Pre-verify the shared station.tar read-only once before forking so neither brand unpacks and verifies it twice.
  case "${MAC_SIGN_IDENTITY:-}" in
    "Developer ID Application:"*)
      if [ -n "${STILLFAIL_MAC_FROM:-}" ] && [ -f "$STILLFAIL_MAC_FROM/Contents/Resources/station/station.tar" ]; then
        station_tar_dir=$(mktemp -d "$tmp/station-tar-sha.XXXXXX") || exit $?
        export SF_STATION_TAR_VERIFIED_SHA_FILE="$station_tar_dir/sha256"
        bash pion/app/scripts/mac-sign-station-tar.sh --check-only "$STILLFAIL_MAC_FROM/Contents/Resources/station/station.tar" || true
      fi
      ;;
  esac
  # Keep a read-write fd open on the gate FIFO so monoid never observes premature EOF before still.fail finishes.
  dmg_gate=$tmp/stillfail-dmg-done.fifo
  rm -f "$dmg_gate"
  mkfifo "$dmg_gate" || { [ -z "$station_tar_dir" ] || rm -rf "$station_tar_dir"; exit 1; }
  exec 8<>"$dmg_gate"
  (
    exec 8>&-
    (
      unset STILLFAIL_MAC_CACHE SF_MAC_DMG_NOTIFY_FIFO
      export STILLFAIL_CACHE="$tmp/app-cache-monoid" STILLFAIL_MAC_OUT="$tmp/mac-monoid"
      export SF_MAC_DMG_WAIT_FIFO="$dmg_gate"
      exec nice -n 10 sh .github/release-desktop.sh --product monoid --out "$monoid_out"
    ) > "$log" 2>&1
    echo "$?" > "$ended"
  ) &
  monoid=$!
fi
if [ -n "$deltas_out" ]; then
  rm -rf "$deltas_out" "$deltas_log" "$deltas_ended" "$sf_ok" "$prefetch_stop" "$sf_status_file"
  prefetch_dir=$(mktemp -d "$tmp/deltas-prefetch.XXXXXX") || prefetch_dir=
  deltas_work=$(mktemp -d "$tmp/deltas-work.XXXXXX") || deltas_work=
  prefetch_gate=$tmp/stillfail-deltas-go.fifo
  rm -f "$prefetch_gate"
  if [ -n "$prefetch_dir" ] && [ -n "$deltas_work" ] && mkfifo "$prefetch_gate"; then
    exec 9<>"$prefetch_gate"
    (
      [ -z "$dmg_gate" ] || exec 8>&-
      (
        exec 9>&-
        unset CLOUDFLARE_API_TOKEN MONOID_CLOUDFLARE_API_TOKEN
        export TMPDIR="$deltas_work"
        IFS= read -r gate_cmd < "$prefetch_gate" || gate_cmd=stop
        [ "$gate_cmd" = prefetch ] && [ ! -f "$prefetch_stop" ] || exit 1
        set -- --prefetch "$prefetch_dir" \
          --releases "${STILLFAIL_DELTAS_RELEASES:-https://app.still.fail/releases}" \
          --bases "${STILLFAIL_DELTAS_BASES:-10}" \
          --deadline "${SF_DELTAS_PREFETCH_S:-60}"
        [ -z "${STILLFAIL_BUILD:-}" ] || set -- "$@" --build "$STILLFAIL_BUILD"
        nice -n 15 node scripts/release-deltas.ts "$@" || exit $?
        # Compute only after still.fail's own zip/DMG finish, never competing with ditto/hdiutil/codesign.
        while [ ! -f "$sf_ok" ] && [ ! -f "$prefetch_stop" ]; do
          sleep 0.2 2>/dev/null || sleep 1
        done
        [ -f "$sf_ok" ] && [ ! -f "$prefetch_stop" ] || exit 1
        dl=${SF_DELTAS_DEADLINE_S:-60}
        if [ -n "${JOB_END:-}" ]; then
          left=$((JOB_END - 75 - $(date +%s)))
          if [ "$left" -le 0 ]; then
            echo "deltas: no job budget left before handoff (${left}s)"
            exit 1
          fi
          [ "$left" -ge "$dl" ] || dl=$left
        fi
        fast_bin=
        [ ! -f "$prefetch_dir/delta-fast-bin" ] || fast_bin=$(cat "$prefetch_dir/delta-fast-bin")
        [ -z "$fast_bin" ] || export STILLFAIL_DELTA_FAST_BIN="$fast_bin"
        exec nice -n 15 node scripts/release-deltas.ts "$out" \
          --releases "$prefetch_dir" \
          --into "$deltas_out" \
          --bases "${STILLFAIL_DELTAS_BASES:-10}" \
          --jobs "${SF_DELTAS_JOBS:-2}" \
          --require-complete \
          --deadline "$dl"
      ) > "$deltas_log" 2>&1
      echo "$?" > "$deltas_ended"
    ) &
    deltas_pid=$!
  else
    echo "::warning::still.fail's beta Mac delta prefetch could not start: left for put-mac"
    rm -f "$prefetch_gate"
    [ -z "$prefetch_dir" ] || rm -rf "$prefetch_dir"
    [ -z "$deltas_work" ] || rm -rf "$deltas_work"
    prefetch_dir=
    deltas_work=
    prefetch_gate=
  fi
fi
status=0
if [ -n "$deltas_pid" ]; then
  (
    [ -z "$dmg_gate" ] || exec 8>&-
    exec 9>&-
    unset SF_MAC_DMG_WAIT_FIFO
    [ -z "$dmg_gate" ] || export SF_MAC_DMG_NOTIFY_FIFO="$dmg_gate"
    sh .github/release-desktop.sh --out "$out"
    echo "$?" > "$sf_status_file"
  ) | {
    notified=0
    while IFS= read -r line || [ -n "$line" ]; do
      printf '%s\n' "$line"
      if [ "$notified" -eq 0 ]; then
        case "$line" in
          *"notarytool: submitted "*)
            notified=1
            printf 'prefetch\n' >&9 || true
            ;;
        esac
      fi
    done
  }
  status=$(cat "$sf_status_file" 2>/dev/null || echo 1)
  if [ "$status" = 0 ]; then
    touch "$sf_ok"
    printf 'prefetch\n' >&9 || true
  else
    touch "$prefetch_stop"
    printf 'stop\n' >&9 || true
  fi
elif [ -n "$dmg_gate" ]; then
  (
    exec 8>&-
    unset SF_MAC_DMG_WAIT_FIFO
    SF_MAC_DMG_NOTIFY_FIFO="$dmg_gate" exec sh .github/release-desktop.sh --out "$out"
  ) || status=$?
else
  sh .github/release-desktop.sh --out "$out" || status=$?
fi
[ "$status" = 0 ] || echo "::error::still.fail's beta Mac app was not signed and notarized (exit $status)"
if [ -n "$dmg_gate" ]; then
  # Always wake monoid if still.fail exited early or skipped DMG creation. Keep fd 8 open until monoid exits
  # so the buffered token is not dropped before monoid opens the FIFO.
  printf 'go\n' >&8 || true
fi

# PID and every process under it, parent first (pgrep -P: macOS's and Linux's alike).
tree() {
  case "$1" in ''|*[!0-9]*|0) return 0 ;; esac
  echo "$1"
  for child in $(pgrep -P "$1" 2>/dev/null); do tree "$child"; done
}
stop_tree() {
  root=$1
  all_pids=""
  # Freeze top-down to a fixpoint using only positive PIDs so no process can fork a child and escape.
  pass=0
  while [ "$pass" -lt 20 ]; do
    pass=$((pass + 1))
    added=0
    for p in $(tree "$root"); do
      case "$p" in ''|*[!0-9]*|0) continue ;; esac
      case " $all_pids " in
        *" $p "*) ;;
        *)
          all_pids="$all_pids $p"
          kill -STOP "$p" 2>/dev/null || true
          added=1
          ;;
      esac
    done
    [ "$added" -eq 0 ] && break
  done
  for p in $all_pids; do
    kill -KILL "$p" 2>/dev/null || true
  done
  # (gone before this returns: the keychain is taken away then)
  wait "$root" 2>/dev/null || true
  # Wait briefly for any reparented grandchild to be reaped before returning.
  tries=0
  while [ "$tries" -lt 40 ]; do
    alive=0
    for p in $all_pids; do
      if kill -0 "$p" 2>/dev/null; then alive=1; break; fi
    done
    [ "$alive" -eq 0 ] && break
    tries=$((tries + 1))
    sleep 0.1 2>/dev/null || sleep 1
  done
}
if [ -n "$monoid" ]; then
  until=$((began + ${MONOID_BUDGET_S:-235}))
  grace=$(($(date +%s) + ${MONOID_GRACE_S:-75}))
  [ "$grace" -ge "$until" ] || until=$grace
  # (by its own status file, not kill -0: a child that ended stays a zombie until waited for)
  while [ ! -s "$ended" ] && [ "$(date +%s)" -lt "$until" ]; do sleep 1; done
  if [ ! -s "$ended" ]; then
    stop_tree "$monoid"
    cat "$log"
    echo "::warning::monoid's beta Mac app was stopped after $(($(date +%s) - began)) s, not done: left for the next release"
    rm -rf "$monoid_out"
  else
    wait "$monoid" 2>/dev/null
    if [ "$(cat "$ended")" = 0 ]; then
      echo "::group::monoid's beta Mac app"; cat "$log"; echo "::endgroup::"
    else
      cat "$log"
      echo "::warning::monoid's beta Mac app was not signed and notarized: left for the next release"
      rm -rf "$monoid_out"
    fi
  fi
  if [ -n "$dmg_gate" ]; then
    exec 8>&-
  fi
  rm -f "$ended" "$dmg_gate"
  [ -z "$station_tar_dir" ] || rm -rf "$station_tar_dir"
fi
if [ -n "$deltas_pid" ]; then
  if [ "$status" != 0 ]; then
    stop_tree "$deltas_pid"
    rm -rf "$deltas_out"
  else
    d_until=$(($(date +%s) + ${SF_DELTAS_GRACE_S:-25}))
    if [ -n "${JOB_END:-}" ]; then
      d_cap=$((JOB_END - 75))
      [ "$d_cap" -ge "$d_until" ] || d_until=$d_cap
    fi
    while [ ! -s "$deltas_ended" ] && [ "$(date +%s)" -lt "$d_until" ]; do sleep 1; done
    if [ ! -s "$deltas_ended" ]; then
      stop_tree "$deltas_pid"
      [ -f "$deltas_log" ] && cat "$deltas_log"
      echo "::warning::still.fail's beta Mac deltas were stopped after $(($(date +%s) - began)) s, not done: left for put-mac"
      rm -rf "$deltas_out"
    else
      wait "$deltas_pid" 2>/dev/null || true
      if [ "$(cat "$deltas_ended")" = 0 ] && [ -s "$deltas_out/mac/beta/latest.json" ]; then
        echo "::group::still.fail's beta Mac deltas"; [ -f "$deltas_log" ] && cat "$deltas_log"; echo "::endgroup::"
      else
        [ -f "$deltas_log" ] && cat "$deltas_log"
        echo "::warning::still.fail's beta Mac deltas were not completed (exit $(cat "$deltas_ended")): left for put-mac"
        rm -rf "$deltas_out"
      fi
    fi
  fi
  exec 9>&-
  rm -f "$deltas_ended" "$prefetch_gate" "$sf_ok" "$prefetch_stop" "$sf_status_file" "$deltas_log"
  [ -z "$prefetch_dir" ] || rm -rf "$prefetch_dir"
  [ -z "$deltas_work" ] || rm -rf "$deltas_work"
fi
exit "$status"

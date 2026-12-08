#!/bin/sh
# What stillfail-cli's `stillfail` (packages/main_cli) is held to on Unix: the commands it took over, word for word as
# bin/stillfail had them in sh (git show 2dee5a1e60:bin/stillfail), which parity-stillfail.sh runs beside it. A command
# meant to change changes here too.
set -eu
# Called through a link (~/.local/bin/stillfail): the app is where the link points.
# Avoid `$(readlink -f ... || echo "$0")`: macOS BSD `readlink -f` prints a partial path to stdout before exiting
# non-zero when a target component is missing or mid-swap, which would concatenate two lines into `self`.
if ! self=$(readlink -f "$0" 2>/dev/null) || [ -z "$self" ]; then
  self=$0
fi
here=${STILLFAIL_REPLACE_APP:-$(cd "$(dirname "$self")/.." && pwd)}
# Whose station this is: its product's data directory beside still.fail's (~/.monoid, client/i18n/brand.ts). Called as
# another product's command (`monoid`: the installer links it so), that product's, whether its data is there now or not
# (on a disk not connected, or taken away): never still.fail's instead. Called as stillfail (ember its name before) from
# a release in such a directory (~/.monoid/app/bin/stillfail, as the app calls it), that directory's, by the path it was
# called by before any link is followed (data moved to another disk is called by its home's name still). `named` when
# either said whose.
own=$HOME/.stillfail
named=""
case "$(basename "$0")" in
  stillfail|stillfail-*|ember)
    for at in "$(cd "$(dirname "$0")/.." 2>/dev/null && pwd -L)" "$here"; do
      case "$at" in "$HOME"/.*/app) ;; *) continue ;; esac
      name=${at#"$HOME"/.}
      name=${name%/app}
      case "$name" in ""|.|..|*/*) continue ;; esac
      own=$HOME/.$name named=yes
      break
    done ;;
  *) own=$HOME/.$(basename "$0") named=yes ;;
esac
data=${STILLFAIL_DATA:-$own}
station=${STILLFAIL_STATION_BIN:-$here/mesh/target/release/stillfail-station}

case "${1:-} ${2:-}" in
  "start "*) shift; exec "$station" run --app "$here" --data "$data" "$@" ;;
  "station enroll") shift 2; exec "$station" enroll "$@" --data "$data" ;;
  "status "*) shift; exec "$station" status "$@" --data "$data" ;;
  "station status") shift 2; exec "$station" status "$@" --data "$data" ;;
  "station id") shift 2; exec "$station" id "$@" --data "$data" ;;
  "lock status"|"lock reset") what=$2; shift 2; exec "$station" lock "$what" "$@" --data "$data" ;;
  "heap "*) shift; exec "$station" heap "$@" --data "$data" ;;
  "worktree "*|"worktree"|"-C "*|"-C"*)
    if [ "${1:-}" = "-C" ]; then
      [ $# -ge 3 ] && [ "${3:-}" = "worktree" ] || { echo "usage: stillfail [-C <repo>] worktree add [--detach|-d|-b <branch>|-B <branch>] <path> [<commit-ish>]" >&2; exit 2; }
      repo_dir=$2
      shift 3
      set -- -C "$repo_dir" "$@"
    elif [ "${1:-}" != "worktree" ]; then
      case "${1:-}" in
        -C?*)
          [ $# -ge 2 ] && [ "${2:-}" = "worktree" ] || { echo "usage: stillfail [-C <repo>] worktree add [--detach|-d|-b <branch>|-B <branch>] <path> [<commit-ish>]" >&2; exit 2; }
          repo_dir=${1#-C}
          shift 2
          set -- -C "$repo_dir" "$@" ;;
        *)
          echo "usage: stillfail [-C <repo>] worktree add [--detach|-d|-b <branch>|-B <branch>] <path> [<commit-ish>]" >&2; exit 2 ;;
      esac
    else
      shift
    fi
    pion_bin=${STILLFAIL_STATION_PION:-$here/station/stillfail-station-pion}
    if [ "${STILLFAIL_STATION_ENGINE:-}" != node ] && [ -x "$pion_bin" ] && [ ! -d "$pion_bin" ]; then
      exec "$pion_bin" worktree "$@"
    fi
    node=""
    for at in "${STILLFAIL_NODE:-}" "$here/node/bin/node"; do
      [ -n "$at" ] && [ -x "$at" ] && [ ! -d "$at" ] && { node=$at; break; }
    done
    [ -n "$node" ] || node=$(command -v node 2>/dev/null || true)
    entry=""
    if [ -f "$here/station/main.js" ]; then entry=$here/station/main.js
    elif [ -f "$here/station/src/main.ts" ]; then entry=$here/station/src/main.ts
    fi
    if [ -n "$node" ] && [ -n "$entry" ]; then
      exec "$node" "$entry" worktree "$@"
    fi
    echo "stillfail worktree: neither $pion_bin nor Node with station entry in $here/station is available; reinstall still.fail" >&2
    exit 1 ;;
  "admin "*)
    # Node's admin CLI (station/admin-cli.js in a release, bin/admin-cli.ts in a clone), told the data as
    # $STILLFAIL_DATA; a --data of the person's own, after it, wins.
    shift
    cmd=${STILLFAIL_CMD:-$(basename "$0")}
    # Node: $STILLFAIL_NODE, else the release's own, else the PATH's.
    node=""
    for at in "${STILLFAIL_NODE:-}" "$here/node/bin/node"; do
      [ -n "$at" ] && [ -x "$at" ] && [ ! -d "$at" ] && { node=$at; break; }
    done
    [ -n "$node" ] || node=$(command -v node 2>/dev/null || true)
    entry=""
    if [ -f "$here/station/admin-cli.js" ]; then entry=$here/station/admin-cli.js
    elif [ -f "$here/bin/admin-cli.ts" ]; then entry=$here/bin/admin-cli.ts
    fi
    if [ -n "$node" ] && [ -n "$entry" ]; then
      STILLFAIL_CMD=$cmd STILLFAIL_DATA=$data exec "$node" "$entry" "$@"
    fi
    echo "stillfail admin: no Node with admin-cli in $here/station or $here/bin; update ($cmd update) or reinstall still.fail" >&2
    exit 1 ;;
  *) echo "usage: stillfail start [--port N] | stillfail move <folder> | stillfail status | stillfail update [--beta|--stable] | stillfail station enroll <cloud-origin> <token> [--provider comma] [--lock <hash>] [--join | --stay] | stillfail station id | stillfail lock status | stillfail lock reset [--workspace <id>] | stillfail heap | stillfail [-C <repo>] worktree <args> | stillfail admin <command>" >&2; exit 2 ;;
esac
